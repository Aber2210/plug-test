import type { FastifyReply, FastifyRequest } from "fastify";
import { sendError } from "../lib/errors.js";

/**
 * 单一账户状态守卫（A-102 / ADJ-03）：
 * - role === 'banned' 或 banned === true → 抛 statusCode=403, code='ACCOUNT_DISABLED' 的 AccountAccessError；
 * - role === 'pending' 且未显式 allowPending → 抛 statusCode=403, code='ACCOUNT_PENDING' 的 AccountAccessError；
 * - 通过返回原 user 对象（规范化身份引用，不改写字段）。
 *
 * 白名单端点（/api/v2/auth/get-session 等会话探测、公开 /plans、公开 health）不调用本守卫，
 * 使前端可通过会话探测获知 role==='pending' 并渲染「账号待管理员审核」专属引导卡；
 * 所有业务用量/配额/AI/下单/同步/v1 业务端点统一经本守卫返回 403 ACCOUNT_PENDING / ACCOUNT_DISABLED。
 * WP4 在 ai-proxy.ts 与 routes/ai.ts 直接 import assertAccountAccess 复用。
 */

export type AccountAccessUserLike = {
  id?: string;
  role?: string | null;
  banned?: boolean | null;
};

export class AccountAccessError extends Error {
  readonly statusCode = 403 as const;
  readonly code: "ACCOUNT_PENDING" | "ACCOUNT_DISABLED";

  constructor(code: "ACCOUNT_PENDING" | "ACCOUNT_DISABLED") {
    super(code === "ACCOUNT_PENDING" ? "账号待管理员审批，通过后即可使用" : "账号已被停用，请联系支持");
    this.name = "AccountAccessError";
    this.code = code;
  }
}

export const ACCOUNT_ACCESS_TEXT = {
  ACCOUNT_PENDING: { zh: "账号待管理员审批，通过后即可使用", en: "Account pending approval by an administrator" },
  ACCOUNT_DISABLED: { zh: "账号已被停用，请联系支持", en: "This account has been disabled, contact support" },
} as const;

export function assertAccountAccess<T extends AccountAccessUserLike>(
  userLike: T,
  opts?: { allowPending?: boolean },
): T {
  if (userLike.banned === true || userLike.role === "banned") {
    throw new AccountAccessError("ACCOUNT_DISABLED");
  }
  if (userLike.role === "pending" && opts?.allowPending !== true) {
    throw new AccountAccessError("ACCOUNT_PENDING");
  }
  return userLike;
}

/** 捕获到 AccountAccessError 时按 v2 协议发送 403 并返回 true；其余异常返回 false 由调用方继续抛出/处理。 */
export function replyAccountAccessError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
): boolean {
  if (!(err instanceof AccountAccessError)) return false;
  sendError(request, reply, err.statusCode, err.code, ACCOUNT_ACCESS_TEXT[err.code]);
  return true;
}
