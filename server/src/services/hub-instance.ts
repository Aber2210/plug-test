import type { FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";
import { sendError } from "../lib/errors.js";
import { SseHub } from "./sse-hub.js";
import { assertAccountAccess, replyAccountAccessError } from "./account-access.js";

/**
 * SSE hub 进程内单例（index.ts 装配；auth hooks / routes / admin 共享）。
 * 独立模块避免循环依赖：auth hooks ← hub-instance ← routes/*。
 */
export const sseHub = new SseHub();

/** 共享鉴权助手：登录会话（Bearer/cookie）+ 统一账户状态检查（pending/banned）→ user 或 null（错误响应已发送）。
 *  A-102 起经 assertAccountAccess 统一拦截 pending（403 ACCOUNT_PENDING）与 banned（403 ACCOUNT_DISABLED），
 *  覆盖 sync v2 push/pull 与 SSE（/api/v2/events）等全部消费方，消除「半停用/未审批可用同步」状态。 */
export async function requireUser(
  request: FastifyRequest,
  reply: FastifyReply,
  auth: Auth,
  opts?: { allowPending?: boolean },
): Promise<MooxUserFields | null> {
  const s = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
  if (!s) {
    sendError(request, reply, 401, "UNAUTHORIZED");
    return null;
  }
  // admin 插件的 role/banned 字段不在泛型推断中：结构化窄化（字段见 lib/auth-types.ts）
  const user = s.user as MooxUserFields;
  try {
    return assertAccountAccess(user, opts);
  } catch (err) {
    if (replyAccountAccessError(request, reply, err)) return null;
    throw err;
  }
}

/** 共享鉴权助手：admin 角色守卫（/api/v2/admin/*；401 UNAUTHORIZED / 403 ADMIN_REQUIRED）。
 *  返回 admin 身份（审计 actor 用）；失败时错误响应已发送，调用方直接 return reply。 */
/** 运维/管理员只读通道（2026-11-28）：ops 可读运营数据，写操作仍仅 admin。 */
export async function requireStaff(
  request: FastifyRequest,
  reply: FastifyReply,
  auth: Auth,
): Promise<{ id: string; email: string; role: string } | null> {
  const s = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
  if (!s) {
    sendError(request, reply, 401, "UNAUTHORIZED");
    return null;
  }
  const fields = s.user as MooxUserFields & { role?: string };
  const role = fields.role ?? "user";
  if (role !== "admin" && role !== "ops") {
    sendError(request, reply, 403, "ADMIN_REQUIRED", {
      zh: "需要管理员或运维账号",
      en: "Admin or ops account required",
    });
    return null;
  }
  return { id: fields.id, email: fields.email, role };
}

export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  auth: Auth,
): Promise<{ id: string; email: string } | null> {
  const s = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
  if (!s) {
    sendError(request, reply, 401, "UNAUTHORIZED");
    return null;
  }
  // admin 插件的 role 字段不在泛型推断中：结构化窄化（见 lib/auth-types.ts）
  const fields = s.user as MooxUserFields;
  if ((fields.role ?? "user") !== "admin") {
    sendError(request, reply, 403, "ADMIN_REQUIRED", {
      zh: "需要管理员账号",
      en: "Administrator account required",
    });
    return null;
  }
  return { id: fields.id, email: fields.email };
}
