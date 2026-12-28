import type { FastifyInstance, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { and, count, eq, gt } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { session } from "../db/schema.js";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";
import { sendError } from "../lib/errors.js";
import { assertAccountAccess, replyAccountAccessError } from "../services/account-access.js";
import { subView } from "../services/subscription-view.js";
import { planKeyOf, usageBreakdown } from "../services/entitlements.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { APP_VERSION } from "../config.js";

/**
 * GET /api/v2/me/usage —— 合并旧 /api/auth/usage + /api/subscription 的登录侧信息（02 §4.2）。
 * 登录态探测也用它（无凭据 401）。S2：plan/features/ai 配额走运行时配置；
 * aiSessions/snapshots 为真实占用。停用用户 403（P1-2）。
 * 生效方案键走 planKeyOf 单一实现（R1-code P1-3）：**过期订阅按 free 口径下发**，
 * status 字段标注 "expired"（过期=按 free 执行，续费立即恢复——R1-code P0-1 统一口径）。
 * R1-code P2-2：aiSessions/snapshots 统计与 bytesUsed 共用同一趟 30s 缓存扫描，单请求只扫一遍。
 */
export function registerMeUsageRoute(app: FastifyInstance, auth: Auth, db: Db, runtime: RuntimeConfig): void {
  app.get("/api/v2/me/usage", async (request: FastifyRequest, reply) => {
    const authSession = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!authSession) return sendError(request, reply, 401, "UNAUTHORIZED");
    // 统一账户状态守卫（A-102：pending → 403 ACCOUNT_PENDING，banned → 403 ACCOUNT_DISABLED）
    try {
      assertAccountAccess(authSession.user as MooxUserFields);
    } catch (err) {
      if (replyAccountAccessError(request, reply, err)) return reply;
      throw err;
    }

    const u = authSession.user;

    // 订阅档 + 当日 AI + 权益 + 支付渠道（单一数据源：subView；改造 A 增 entitlements + usage）
    const planKey = planKeyOf(db, runtime, u.id);
    const view = subView(db, runtime, u.id);

    // 活跃会话数 / AI 会话占用 / 快照占用（旧 usage 契约字段延续；与 usage.bytesUsed 同一趟缓存扫描）
    const tokenRow = db.select({ n: count() }).from(session)
      .where(and(eq(session.userId, u.id), gt(session.expiresAt, new Date()))).get();
    const breakdown = usageBreakdown(db, u.id);

    const periodEnd = view.periodEnd;
    return reply.send({
      user: {
        id: u.id,
        email: u.email,
        name: u.name,
        emailVerified: u.emailVerified,
        createdAt: Math.floor(new Date(u.createdAt).getTime() / 1000),
      },
      plan: planKey,
      planName: view.planName,
      status: !periodEnd || periodEnd > Date.now() ? "active" : "expired",
      periodEnd,
      ai: view.ai,
      features: view.features,
      // 改造 A：权益五项 + 用量三字段（一次拿全，插件端直接渲染看板）
      entitlements: view.entitlements,
      usage: view.usage,
      // 旧 /api/auth/usage 字段延续（S2：快照域真实计数；quotaBytes 口径升级为权益容量）
      tokens: tokenRow?.n ?? 0,
      aiSessions: breakdown.aiSessions,
      snapshots: breakdown.snapshots,
      davBytes: 0,
      quotaBytes: view.entitlements.capacityBytes,
      paymentChannels: view.paymentChannels,
      createdAt: Math.floor(new Date(u.createdAt).getTime() / 1000),
      serverVersion: APP_VERSION,
    });
  });
}
