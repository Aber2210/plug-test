import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { sendError } from "../lib/errors.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { subView } from "../services/subscription-view.js";
import { createOrder, getOrderForUser } from "../services/orders.js";
import { orderView } from "../services/payments.js";
import type { PaymentGateway } from "../services/payments.js";
import { assertAccountAccess, replyAccountAccessError } from "../services/account-access.js";
import { isPlanListedPublicly } from "../services/features.js";

/**
 * 订阅与订单域（02 §4.2 / 交付 2 + 改造 A/B，2026-11）：
 * - GET  /api/v2/plans        公开（entitlements 权益五项 + 旧字段兼容别名；不含 internal 内部档）
 * - GET  /api/v2/subscription 登录且已审批（plan/periodEnd/features/ai/paymentChannels + entitlements + usage；
 *   pending 统一 403 ACCOUNT_PENDING，与 /me/usage 口径一致，不再 200/403 矛盾）
 * - POST /api/v2/orders       登录下单（sandbox→payKind=cashier+票据；hyperswitch→payKind=external 外跳收银页；off→403）
 * - GET  /api/v2/orders/:id   登录轮询（归属本人；轮询响应不回带票据）
 */

export function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  auth: Auth,
  opts?: { allowPending?: boolean },
): Promise<MooxUserFields | null> {
  return (async () => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) {
      sendError(request, reply, 401, "UNAUTHORIZED");
      return null;
    }
    // admin 插件 role/banned 字段不在泛型推断中：结构化窄化（见 lib/auth-types.ts）
    const user = session.user as MooxUserFields;
    try {
      return assertAccountAccess(user, opts);
    } catch (err) {
      if (replyAccountAccessError(request, reply, err)) return null;
      throw err;
    }
  })();
}

/** 从请求推导对外 origin（收银台/二维码链接用；MOOX_BASE_URL 优先） */
export function publicOriginOf(request: FastifyRequest, baseUrl: string): string {
  if (baseUrl) return baseUrl.replace(/\/$/, "");
  const proto = String(request.headers["x-forwarded-proto"] ?? "http").split(",")[0]?.trim() ?? "http";
  const host = request.headers.host ?? `127.0.0.1`;
  return `${proto}://${host}`;
}

export function registerSubscriptionRoutes(app: FastifyInstance, deps: {
  auth: Auth;
  db: Db;
  runtime: RuntimeConfig;
  gateway: PaymentGateway;
  baseUrl: string;
  /** Beta 门控（改造 B）：MOOX_BETA 开启时下单拦截仅 sandbox 驱动生效 */
  isBeta?: boolean;
}): void {
  const { auth, db, runtime, gateway, baseUrl } = deps;
  const isBeta = deps.isBeta ?? false;

  // 公开方案价目（门户页用；v1 曾需登录，02 §4.2 裁决差异）。
  // 权益模型：plans[k].entitlements 五项；aiDailyQuota 保留为旧客户端兼容别名（同源映射）。
  app.get("/api/v2/plans", async (_request: FastifyRequest, reply: FastifyReply) => {
    const plans: Record<string, unknown> = {};
    for (const [k, p] of Object.entries(runtime.plans)) {
      // A-104：公开目录过滤 internal 等非公开内部档（admin state 仍下发全量 runtime.plans）
      if (!isPlanListedPublicly(k)) continue;
      plans[k] = {
        name: p.name,
        price: p.price,
        entitlements: p.entitlements,
        aiDailyQuota: p.entitlements.aiSummariesDaily, // 兼容别名（权益模型前的旧字段）
        features: runtime.effectiveFeatures(k),
      };
    }
    // UI1（2026-11-13）：公开端点附带登录页「说明」配置（服务侧开关 + 自定义文案），
    // 插件登录页免登录即可取到；挂在 ui 键下，后续同类 UI 配置统一归此
    return reply.send({ plans, paymentChannels: runtime.payChannels, ui: { loginNote: runtime.loginNote } });
  });

  // 登录订阅视图（ai.used/quota + features + entitlements + usage + paymentChannels）
  app.get("/api/v2/subscription", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(request, reply, auth);
    if (!user) return reply;
    return reply.send(subView(db, runtime, user.id));
  });

  // 下单（登录；响应 = {order:{...,payUrl,payKind,sandboxToken?}}）：
  // - sandbox：payKind=cashier，带一次性 sandboxToken（收银台「模拟支付」必带，用后即焚）；
  // - hyperswitch：payKind=external，payUrl=网关托管收银页（无 sandboxToken、无收银台路由）；
  // - 网关未配置/不可达 → 502 PAY_GATEWAY_UNAVAILABLE（双语，不泄露上游细节到客户端日志层）。
  app.post("/api/v2/orders", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(request, reply, auth);
    if (!user) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const created = await createOrder(db, runtime, gateway, {
      userId: user.id,
      actorEmail: user.email,
      input: { plan: body.plan, period: body.period, channel: body.channel, clientRequestId: body.clientRequestId },
      publicOrigin: publicOriginOf(request, baseUrl),
      ip: request.ip,
      beta: isBeta,
    });
    if (!created.ok) {
      if (created.code === "beta_locked") {
        return sendError(request, reply, 403, "BETA_LOCKED", {
          zh: "Beta 期间暂不开放购买（沙箱演示链路）；真实支付即将上线",
          en: "Purchases are locked during beta (sandbox demo only); real payments are coming",
        });
      }
      if (created.code === "gateway_unavailable") {
        return sendError(request, reply, 502, "PAY_GATEWAY_UNAVAILABLE", {
          zh: "支付网关暂不可用，请稍后重试",
          en: "Payment gateway is unavailable, please retry later",
        });
      }
      if (created.code === "payment_disabled") {
        return sendError(request, reply, 403, "PAYMENT_DISABLED", {
          zh: "支付功能当前已关闭", en: "Payments are currently disabled",
        });
      }
      if (created.code === "sandbox_pay_disabled") {
        return sendError(request, reply, 503, "SANDBOX_PAY_DISABLED_IN_PROD", {
          zh: "生产模式默认禁用沙箱支付（需显式授权或切换真实支付驱动）",
          en: "Sandbox payments are disabled in production mode unless explicitly authorized",
        });
      }
      if (created.code === "account_pending") {
        return sendError(request, reply, 403, "ACCOUNT_PENDING", { zh: "账号待管理员审批，通过后即可使用", en: "Account pending approval by an administrator" });
      }
      if (created.code === "account_disabled") {
        return sendError(request, reply, 403, "ACCOUNT_DISABLED", { zh: "账号已被停用，请联系支持", en: "This account has been disabled, contact support" });
      }
      if (created.code === "client_request_id_invalid") {
        return sendError(request, reply, 400, "BAD_REQUEST", {
          zh: "clientRequestId 须为 1..64 位字母、数字、下划线或连字符",
          en: "clientRequestId must match ^[A-Za-z0-9_-]{1,64}$",
        });
      }
      if (created.code === "plan_not_found" || created.code === "period_invalid" || created.code === "channel_invalid") {
        const messages = {
          plan_not_found: { zh: "方案不存在", en: "Plan not found" },
          period_invalid: { zh: "周期不合法", en: "Invalid billing period" },
          channel_invalid: { zh: "支付渠道不合法", en: "Invalid payment channel" },
        } as const;
        return sendError(request, reply, 400, created.code.toUpperCase(), messages[created.code]);
      }
      return sendError(request, reply, 400, "BAD_REQUEST");
    }
    const o = created.order;
    const isSandbox = gateway.driver === "sandbox";
    return reply.code(created.idempotent ? 200 : 201).send({
      order: {
        ...orderView(o),
        payUrl: o.payUrl,
        qrContent: o.qrContent,
        payKind: gateway.payKind,
        // 一次性票据仅沙箱驱动下发（external / off 均无票据概念）
        ...(isSandbox ? { sandboxToken: created.sandboxToken } : {}),
      },
      ...(created.idempotent ? { already: true } : {}),
    });
  });

  // 订单轮询（登录 + 归属本人；不回带票据）
  app.get("/api/v2/orders/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(request, reply, auth);
    if (!user) return reply;
    const id = (request.params as { id: string }).id;
    const o = getOrderForUser(db, user.id, id);
    if (!o) return sendError(request, reply, 404, "NOT_FOUND", { zh: "订单不存在", en: "Order not found" });
    return reply.send({ order: orderView(o) });
  });
}
