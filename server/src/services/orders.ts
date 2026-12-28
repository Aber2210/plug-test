import { and, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { orders, user as userTable, type orders as ordersTable } from "../db/schema.js";
import { writeAudit } from "./audit.js";
import type { RuntimeConfig } from "./runtime-config.js";
import { assertAccountAccess, AccountAccessError } from "./account-access.js";
import { isPlanPubliclySellable } from "./features.js";
import { sandboxPayAllowed } from "./mode.js";
import {
  ORDER_TTL_MS,
  GatewayUnavailableError,
  type PaymentGateway,
  markExpiredIfDue,
  newOrderId,
  newSandboxToken,
  orderView,
} from "./payments.js";

/**
 * 订单域（01 §5.2 / 交付 2 + 改造 B，2026-11）：
 * - POST /api/v2/orders：方案/周期/渠道校验（语义沿用旧实现：plan 必须存在且非 free、
 *   period ∈ month|year、channel 仅 wechat|alipay）。
 * - Beta 门控（改造 B 语义更新）：MOOX_BETA 开启时下单拦截**仅在 driver=sandbox 生效**
 *   （403 BETA_LOCKED，拦截后不建单）；driver=hyperswitch 即允许真实购买；未开启一切照旧
 *   （沙箱演示链路不受影响）。
 * - 网关侧下单：sandbox 同步签票据；hyperswitch 异步 HTTP（POST /v1/payments），成功后将
 *   payment_id 落 orders.gateway_ref；未配置/不可达 → GatewayUnavailableError（route 层 502 双语）。
 * - 沙箱驱动下同人同方案同周期的未支付旧单关闭（防收银台多单歧义）；外部网关（payKind=external）pending 单一律不自动关闭，防误关在途真实支付。
 * - 订单 id = MX + 时间段 + 随机段（不可枚举）；沙箱一次性票据随单签发（external 驱动无票据）。
 */

export type CreateOrderInput = {
  plan: unknown;
  period: unknown;
  channel: unknown;
  /** A-107 客户端下单幂等键（可选；字符串 1..64 字符 ^[A-Za-z0-9_-]+$） */
  clientRequestId?: unknown;
};

/** 订单行 + 支付链接（payUrl 含一次性票据，仅下单响应返回、不落库） */
export type OrderWithLinks = typeof ordersTable.$inferSelect & { payUrl: string; qrContent: string };

export type CreateOrderErrorCode =
  | "plan_not_found"
  | "period_invalid"
  | "channel_invalid"
  | "beta_locked"
  | "gateway_unavailable"
  | "payment_disabled"
  | "sandbox_pay_disabled"
  | "account_pending"
  | "account_disabled"
  | "client_request_id_invalid";

export type CreateOrderResult =
  | { ok: true; order: OrderWithLinks; sandboxToken: string; idempotent?: boolean }
  | { ok: false; code: CreateOrderErrorCode; detail?: string };

const CLIENT_REQ_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 幂等命中已存在订单时的返回构造（sandbox pending 重签票据；external pending 回查网关 checkoutUrl；不新建/关单） */
async function replayExistingOrder(
  db: Db,
  gateway: PaymentGateway,
  existing: typeof ordersTable.$inferSelect,
  publicOrigin: string,
): Promise<CreateOrderResult> {
  const origin = publicOrigin.replace(/\/$/, "");
  if (existing.status === "pending" && existing.expiresAt > Date.now() && gateway.driver === "sandbox") {
    const ticket = newSandboxToken();
    db.update(orders).set({ sandboxTokenHash: ticket.tokenHash }).where(eq(orders.id, existing.id)).run();
    const fresh = db.select().from(orders).where(eq(orders.id, existing.id)).get() ?? existing;
    const payUrl = `${origin}/cashier/${existing.id}#t=${ticket.token}`;
    return {
      ok: true,
      order: { ...fresh, payUrl, qrContent: `${origin}/cashier/${existing.id}?ch=${encodeURIComponent(existing.channel)}#t=${encodeURIComponent(ticket.token)}` },
      sandboxToken: ticket.token,
      idempotent: true,
    };
  }
  if (existing.status === "pending" && existing.expiresAt > Date.now() && gateway.payKind === "external") {
    // 外部网关 pending 单幂等重放必须给出可用收银链接：向网关查单取回 next_action.redirect_to_url
    let checkoutUrl = "";
    if (existing.gatewayRef) {
      try {
        const q = await gateway.queryOrder(existing.gatewayRef);
        checkoutUrl = q.checkoutUrl || "";
      } catch { checkoutUrl = ""; }
    }
    if (checkoutUrl) {
      return {
        ok: true,
        order: { ...existing, payUrl: checkoutUrl, qrContent: checkoutUrl },
        sandboxToken: "",
        idempotent: true,
      };
    }
    return { ok: false, code: "gateway_unavailable", detail: "支付链接暂不可用，请稍后重试或重新发起支付" };
  }
  return {
    ok: true,
    order: { ...existing, payUrl: "", qrContent: "" },
    sandboxToken: "",
    idempotent: true,
  };
}

export async function createOrder(
  db: Db,
  runtime: RuntimeConfig,
  gateway: PaymentGateway,
  ctx: { userId: string; actorEmail: string; input: CreateOrderInput; publicOrigin: string; ip?: string; beta?: boolean },
): Promise<CreateOrderResult> {
  // 账户状态纵深防御（A-102：即使未来新路由漏包装鉴权守卫，领域层仍拒绝 pending/banned）
  const uRow = db.select({ id: userTable.id, role: userTable.role, banned: userTable.banned })
    .from(userTable).where(eq(userTable.id, ctx.userId)).get();
  if (!uRow) return { ok: false, code: "account_disabled" };
  try {
    assertAccountAccess(uRow);
  } catch (err) {
    if (err instanceof AccountAccessError) return { ok: false, code: err.code === "ACCOUNT_PENDING" ? "account_pending" : "account_disabled" };
    throw err;
  }

  const plans = runtime.plans;
  const planKey = String(ctx.input.plan ?? "");
  // A-104 公开售卖白名单：仅 publicSale=true 且非 free 档（排除 internal / free / 非公开内部档）
  if (!isPlanPubliclySellable(planKey, plans[planKey])) return { ok: false, code: "plan_not_found" };
  const period = String(ctx.input.period ?? "");
  if (period !== "month" && period !== "year") return { ok: false, code: "period_invalid" };
  const channel = ctx.input.channel === "alipay" ? "alipay" : ctx.input.channel === "wechat" ? "wechat" : "";
  if (!channel) return { ok: false, code: "channel_invalid" };
  // 渠道须在当前启用渠道内（runtime.payChannels，默认 wechat/alipay）
  const enabledCh = Array.isArray(runtime.payChannels) ? runtime.payChannels : [];
  if (!enabledCh.includes(channel)) return { ok: false, code: "channel_invalid" };

  // A-107 clientRequestId 校验（可选；显式传入非法值直接拒绝而非静默忽略幂等保护）
  let clientReqId: string | null = null;
  if (ctx.input.clientRequestId !== undefined && ctx.input.clientRequestId !== null && ctx.input.clientRequestId !== "") {
    if (typeof ctx.input.clientRequestId !== "string" || !CLIENT_REQ_ID_RE.test(ctx.input.clientRequestId)) {
      return { ok: false, code: "client_request_id_invalid" };
    }
    clientReqId = ctx.input.clientRequestId;
  }

  // A-107 幂等去重：同 user_id + client_request_id 已存在 → 直接返回原单，不关闭旧单、不重复建单
  if (clientReqId) {
    const dup = db.select().from(orders)
      .where(and(eq(orders.userId, ctx.userId), eq(orders.clientRequestId, clientReqId))).get();
    if (dup) return await replayExistingOrder(db, gateway, dup, ctx.publicOrigin);
  }

  // A-101 / ADJ-02 驱动门控：off 显式拒付；沙箱票据仅 payDriver==='sandbox' 且 payKind==='cashier' 签发
  if (gateway.driver === "off") return { ok: false, code: "payment_disabled" };
  const isSandbox = gateway.driver === "sandbox";
  if (isSandbox && !sandboxPayAllowed(db)) {
    return { ok: false, code: "sandbox_pay_disabled" };
  }

  // Beta 门控（改造 B）：仅在沙箱驱动下拦截下单（hyperswitch=真实购买放行；未开启不拦）
  if (ctx.beta && isSandbox) {
    return { ok: false, code: "beta_locked" };
  }

  const priceYuan = plans[planKey]!.price[period];
  const amountCents = Math.round(priceYuan * 100);
  // A-104：0 元/负价单不可由普通用户购买（防管理台价格补丁误清零后免费升级）
  if (!Number.isFinite(amountCents) || amountCents <= 0) return { ok: false, code: "plan_not_found" };

  const now = Date.now();
  const id = newOrderId(now);
  const ticket = isSandbox ? newSandboxToken() : null;
  const row = {
    id,
    userId: ctx.userId,
    plan: planKey,
    period,
    amountCents,
    currency: "CNY",
    channel,
    status: "pending" as const,
    gatewayRef: null,
    createdAt: now,
    expiresAt: now + ORDER_TTL_MS,
    paidAt: null,
    settledAt: null,
    sandboxTokenHash: ticket ? ticket.tokenHash : null,
    note: "",
    refundedAt: null,
    clientRequestId: clientReqId,
  };
  try {
    // 沙箱关同方案同周期旧 pending 单 + 插入新单放同一事务；外部网关 pending 单一律保留不关
    db.transaction((tx) => {
      const pending = tx.select().from(orders).where(and(eq(orders.userId, ctx.userId), eq(orders.status, "pending"))).all();
      for (const o of pending) {
        if (isSandbox && o.plan === planKey && o.period === period && o.expiresAt > now) {
          tx.update(orders).set({ status: "closed" }).where(eq(orders.id, o.id)).run();
        }
      }
      tx.insert(orders).values(row).run();
    });
  } catch (err) {
    // 并发下同 (userId, clientRequestId) 撞唯一部分索引：回查已存在订单幂等返回
    if (clientReqId && /UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
      const dup = db.select().from(orders)
        .where(and(eq(orders.userId, ctx.userId), eq(orders.clientRequestId, clientReqId))).get();
      if (dup) return await replayExistingOrder(db, gateway, dup, ctx.publicOrigin);
    }
    throw err;
  }

  // 网关侧下单（sandbox 同步 / hyperswitch 异步）：external 驱动把 payment_id 落 gateway_ref
  let link: { payUrl: string; qrContent: string; gatewayRef?: string };
  try {
    link = await gateway.createOrder({
      orderId: id,
      amountCents,
      channel,
      publicOrigin: ctx.publicOrigin,
      ...(ticket ? { sandboxToken: ticket.token } : {}),
    });
  } catch (err) {
    // 网关失败：订单行保留 pending（15 分钟 TTL 自动过期），错误上抛由 route 层转 502
    if (err instanceof GatewayUnavailableError) {
      writeAudit(db, {
        action: "order.create",
        actor: ctx.actorEmail,
        target: id,
        detail: JSON.stringify({ plan: planKey, period, channel, amountCents, driver: gateway.driver, gatewayError: "unavailable" }),
        ip: ctx.ip,
      });
      return { ok: false, code: "gateway_unavailable", detail: err.message };
    }
    throw err;
  }
  if (link.gatewayRef) {
    db.update(orders).set({ gatewayRef: link.gatewayRef }).where(eq(orders.id, id)).run();
  }
  const stored = db.select().from(orders).where(eq(orders.id, id)).get();
  if (!stored) return { ok: false, code: "plan_not_found" };
  // payUrl/qrContent 不落库（旧实现落库仅为轮询回显；payUrl 含一次性票据 → 仅在下单响应组合，避免凭据落盘）
  const withLinks: OrderWithLinks = { ...stored, payUrl: link.payUrl, qrContent: link.qrContent };

  writeAudit(db, {
    action: "order.create",
    actor: ctx.actorEmail,
    target: id,
    detail: JSON.stringify({ plan: planKey, period, channel, amountCents, driver: gateway.driver }),
    ip: ctx.ip,
  });
  return { ok: true, order: withLinks, sandboxToken: ticket ? ticket.token : "" };
}

/** 订单查询（登录侧）：归属本人（旧实现 404 不泄露存在性）；惰性过期落库 */
export function getOrderForUser(db: Db, userId: string, orderId: string): typeof ordersTable.$inferSelect | null {
  const o = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!o || o.userId !== userId) return null;
  const fresh = markExpiredIfDue(db, o);
  return fresh;
}

/** v2 订单响应视图（含 payUrl/qrContent 时由调用方补充；payUrl 含一次性票据 → 仅下单响应返回） */
export { orderView };
