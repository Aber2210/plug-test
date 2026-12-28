import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { orders, payments, subscriptions } from "../db/schema.js";
import { writeAudit } from "./audit.js";
import { sandboxPayAllowed } from "./mode.js";

/**
 * PaymentGateway 接缝 + 订单状态机（01 §5.2 / 交付 3、4；00 安全红线 1、4）。
 *
 * 接口（服务端唯一支付接缝）：
 *   payKind             → "cashier"（本站收银台，sandbox）|"external"（网关托管收银页，Hyperswitch）
 *   createOrder(order)  → { payUrl, qrContent, gatewayRef? }   下单（Hyperswitch 为异步 HTTP：可返回 Promise）
 *   handleNotify(req)   → 验签 → settle                        真实渠道异步回调（沙箱走票据端点，不经此）
 *   queryOrder(id)      → 对账轮询（P1 对账任务用）
 *
 * 内置 SandboxGateway：
 *   - 链接 = /cashier/<orderId>#t=<sandboxToken>（token 走 URL hash：不入服务端日志）；
 *   - 「模拟支付成功」= POST /api/v2/pay/sandbox/:id/complete，三重校验
 *     （登录态 + 订单归属本人 + 一次性 sandboxToken）+ 过期检查；
 *   - PAY_DRIVER != sandbox 时收银台路由与沙箱回调一律 404（route 层负责）。
 *
 * HyperswitchGateway（改造 B，2026-11；Apache-2.0，https://github.com/juspay/hyperswitch）：
 *   - createOrder → POST {url}/v1/payments（api-key 头；amount=最低货币单位分、currency、
 *     profile_id、metadata.orderId、return_url）→ 取响应 next_action.redirect_to_url
 *     （托管收银页，**无需客户端 SDK**）作为 payUrl（payKind=external），
 *     订单存 gateway_ref = payment_id（`pay_` 前缀 30 字符）；
 *   - 未配置 URL/API_KEY 或上游不可达 → 抛 GatewayUnavailableError（orders/route 层转 502 双语）；
 *   - handleNotify → POST /api/v2/pay/notify/hyperswitch webhook：
 *     验签 = X-Webhook-Signature-512 头 与 HMAC-SHA512(raw body, webhookSecret) 的 hex 常量时间比对
 *     （Hyperswitch 官方口径：payment_response_hash_key 挂在业务 profile 上；2026-11 官方文档核实），
 *     验签失败 401 + 审计；成功事件（payment_succeeded / payment_captured）→ settleOrder 幂等
 *     （现有状态机复用：过期/金额/归属校验保留）。
 *
 * 订单状态机：created → pending → paid | expired | closed（02 §5 DDL CHECK 同款；
 * 下单即 pending，created 与 pending 在存储层合并——S1 schema CHECK 不含 created）。
 * settleOrder 在 SQLite 事务内幂等完成：订单置 paid + 订阅延期 + payments 流水 + 审计；
 * 重复回调返回同一结果且订阅只延长一次。
 */

export const ORDER_TTL_MS = 15 * 60 * 1000; // pending 超 15 分钟过期（对账兜底语义同旧实现）

/** 网关侧下单失败（未配置/不可达/上游 4xx-5xx）：orders/route 层统一转 502 PAY_GATEWAY_UNAVAILABLE */
export class GatewayUnavailableError extends Error {}

/** MOOX_PAY_DRIVER=off 显式关闭支付（A-101 / ADJ-02）：下单/结算一律拒付，绝不回落沙箱 */
export class PaymentDisabledError extends Error {}

/** 订单支付形态：cashier=本站收银台（sandbox）；external=网关托管收银页（Hyperswitch） */
export type PayKind = "cashier" | "external";

export interface PaymentGateway {
  readonly driver: string;
  /** 订单响应 payKind 标注（external 时无 sandboxToken、不注册收银台路由） */
  readonly payKind: PayKind;
  /** 网关侧下单：返回支付链接与二维码内容（qrContent 供支付对话框复制/展示）；
   *  Hyperswitch 需要同步 HTTP 调用 → 允许 Promise（orders.ts await）。 */
  createOrder(ctx: { orderId: string; amountCents: number; channel: string; publicOrigin: string; sandboxToken?: string }): {
    payUrl: string;
    qrContent: string;
    gatewayRef?: string;
  } | Promise<{ payUrl: string; qrContent: string; gatewayRef?: string }>;
  /** 真实渠道异步通知验签 + 结算前置（沙箱驱动不实现）。
   *  返回 null = 验签失败（route 层 401 + 审计）；eventType 为网关原始事件类型（审计/ACK 用）。 */
  handleNotify?(ctx: { rawBody: string; payload: Record<string, unknown>; rawHeaders: Record<string, string | string[] | undefined> }): Promise<{
    orderId: string;
    amountCents?: number;
    currency?: string;
    gatewayRef?: string;
    eventType?: string;
  } | null>;
  /** 对账查询（外部商户渠道侧查单属外部商户凭据与环境集成边界 EXT-PAYMENT-MERCHANT；沙箱驱动直接读本地状态机） */
  queryOrder(orderId: string): Promise<{ status: string; paidAt?: number; checkoutUrl?: string }>;
}

/** 一次性沙箱票据：下单生成，settle 成功即焚（订单行清空 hash） */
export function newSandboxToken(): { token: string; tokenHash: string } {
  const token = randomBytes(24).toString("base64url");
  return { token, tokenHash: sha256(token) };
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** 支付网关 HTTP 超时（MOOX_PAY_GATEWAY_TIMEOUT_MS，默认 20s，夹取 1s..120s），防上游悬挂永久占用请求 */
export function gatewayHttpTimeoutMs(): number {
  const n = Number(process.env.MOOX_PAY_GATEWAY_TIMEOUT_MS ?? 20000);
  if (!Number.isFinite(n) || n <= 0) return 20000;
  return Math.min(120000, Math.max(1000, Math.floor(n)));
}

/** 订单 id：MX + 时间段(base36) + 随机段（不可枚举；旧实现为自增序号，P0-1 修复面） */
export function newOrderId(now = Date.now()): string {
  return `MX${now.toString(36).toUpperCase()}-${randomBytes(4).toString("hex").toUpperCase()}`;
}

export class SandboxGateway implements PaymentGateway {
  readonly driver = "sandbox";
  readonly payKind: PayKind = "cashier";

  createOrder(ctx: { orderId: string; amountCents: number; channel: string; publicOrigin: string; sandboxToken?: string }): {
    payUrl: string;
    qrContent: string;
    gatewayRef?: string;
  } {
    const host = ctx.publicOrigin.replace(/\/$/, "");
    const base = `${host}/cashier/${ctx.orderId}`;
    // token 放 hash：浏览器打开链接后由页面 JS 读取，不进服务端访问日志
    const hashSuffix = ctx.sandboxToken ? `#t=${encodeURIComponent(ctx.sandboxToken)}` : "";
    const payUrl = `${base}${hashSuffix}`;
    const qrContent = `${base}?ch=${encodeURIComponent(ctx.channel)}${hashSuffix}`;
    return { payUrl, qrContent };
  }

  async queryOrder(orderId: string): Promise<{ status: string; paidAt?: number }> {
    // 沙箱无渠道侧状态：返回本地状态机当前值（外部渠道查单属外部商户集成边界 EXT-PAYMENT-MERCHANT）
    void orderId;
    return { status: "pending" };
  }
}

/**
 * 显式支付关闭网关（MOOX_PAY_DRIVER=off）：payKind 标 cashier 仅为类型占位，
 * createOrder 直接抛 PaymentDisabledError；createOrder 领域层另先行返回 payment_disabled，
 * 路由层对沙箱 complete/ticket/收银台页统一 404。
 */
export class DisabledGateway implements PaymentGateway {
  readonly driver = "off";
  readonly payKind: PayKind = "cashier";

  createOrder(): never {
    throw new PaymentDisabledError("支付已关闭（MOOX_PAY_DRIVER=off）");
  }

  async queryOrder(_orderId: string): Promise<{ status: string; paidAt?: number }> {
    return { status: "closed" };
  }
}

// ---------------------------------------------------------------------------
// Hyperswitch 驱动（改造 B · 主流开源方案，Apache-2.0）
// 选型依据（2026-11 官方文档/API Reference 核实，非记忆）：
// - POST /v1/payments（请求头 `api-key`；body {amount(最低货币单位分), currency, profile_id,
//   metadata, return_url}；amount 缺省 required；metadata ≤50 键）→ 响应必含
//   {payment_id:"pay_…"(30 字符), status, client_secret, next_action}；
// - 重定向流：next_action.type="redirect_to_url"（redirect_to_url 为托管收银页 URL，字符串或
//   {url} 形状兼容解析）→ 无需客户端 SDK，直接作为 payUrl 外跳（payKind=external）；
// - webhook：POST JSON {merchant_id, event_id, event_type, content:{type:"payment_details",
//   object:{payment_id,status,amount,currency,metadata,…}}}；验签头 X-Webhook-Signature-512
//   = hex(HMAC-SHA512(原始 body, payment_response_hash_key))，常量时间比对（官方 Webhooks 文档）。
// 对比理由：Kill Bill 为 Java 订阅账单引擎（需独立 JVM 基建、自身不收单）；Liger 面向移动 SDK；
// Hyperswitch 单 HTTP 服务即可「托管收银页重定向 + webhook 验签 + 多 PSP 编排」，与本接缝最贴合。
// ---------------------------------------------------------------------------

/** Hyperswitch 驱动配置（来自 env：MOOX_HYPERSWITCH_URL/_API_KEY/_PROFILE_ID/_WEBHOOK_SECRET） */
export type HyperswitchConfig = { url: string; apiKey: string; profileId: string; webhookSecret: string };

/** Hyperswitch webhook 事件（content.object 为 payment_details） */
export type HyperswitchWebhook = {
  merchant_id?: string;
  event_id?: string;
  event_type?: string;
  content?: { type?: string; object?: Record<string, unknown> };
};

/** 结算命中的 webhook 事件集（仅这些事件触发 settle；其余事件 200 ACK 不结算） */
export const HS_SETTLE_EVENTS = new Set(["payment_succeeded", "payment_captured"]);

/** X-Webhook-Signature-512 验签：hex(HMAC-SHA512(rawBody, secret)) 常量时间比对（官方机制） */
export function verifyHyperswitchSignature(rawBody: string, signature: string, secret: string): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac("sha512", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature.trim().toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** next_action.redirect_to_url 兼容解析（字符串 / {url} / {redirect:{url}} 三种历史形状） */
function hsRedirectUrl(nextAction: unknown): string {
  if (!nextAction || typeof nextAction !== "object") return "";
  const na = nextAction as Record<string, unknown>;
  const type = String(na.type ?? "redirect_to_url");
  if (type !== "redirect_to_url") return "";
  const r = na.redirect_to_url;
  if (typeof r === "string") return r;
  if (r && typeof r === "object") {
    const url = (r as Record<string, unknown>).url;
    if (typeof url === "string") return url;
  }
  return "";
}

export class HyperswitchGateway implements PaymentGateway {
  readonly driver = "hyperswitch";
  readonly payKind: PayKind = "external";

  constructor(private readonly cfg: HyperswitchConfig) {}

  /** 配置是否完整（未配置 → orders/route 层 502，不给半配置下单面） */
  get configured(): boolean {
    return Boolean(this.cfg.url && this.cfg.apiKey);
  }

  async createOrder(ctx: {
    orderId: string;
    amountCents: number;
    channel: string;
    publicOrigin: string;
    sandboxToken?: string;
  }): Promise<{ payUrl: string; qrContent: string; gatewayRef: string }> {
    if (!this.configured) {
      throw new GatewayUnavailableError("Hyperswitch 未配置（MOOX_HYPERSWITCH_URL/_API_KEY）");
    }
    const base = this.cfg.url.replace(/\/$/, "");
    // 支付回跳指向登录用户可达的用户中心 /account（旧 /status 独立页已下线 404）
    const returnUrl = `${ctx.publicOrigin.replace(/\/$/, "")}/account?pay=${encodeURIComponent(ctx.orderId)}`;
    const body: Record<string, unknown> = {
      amount: ctx.amountCents, // 最低货币单位（分）——官方口径
      currency: "CNY",
      capture_method: "automatic",
      return_url: returnUrl,
      metadata: { orderId: ctx.orderId, source: "moox" }, // webhook 回查订单的归属键（≤50 键）
    };
    if (this.cfg.profileId) body.profile_id = this.cfg.profileId;

    let res: Response;
    try {
      res = await fetch(`${base}/v1/payments`, {
        method: "POST",
        headers: { "api-key": this.cfg.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(gatewayHttpTimeoutMs()),
      });
    } catch (err) {
      throw new GatewayUnavailableError(`Hyperswitch 不可达：${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text().catch(() => "");
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON */ }
    if (!res.ok) {
      throw new GatewayUnavailableError(`Hyperswitch 下单失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
    }
    const paymentId = String(json.payment_id ?? "");
    const payUrl = hsRedirectUrl(json.next_action);
    if (!paymentId || !payUrl) {
      throw new GatewayUnavailableError("Hyperswitch 响应缺少 payment_id / next_action.redirect_to_url");
    }
    // 二维码内容 = 支付链接（客户端支付对话框可复制展示）；gatewayRef 由 orders.ts 落库 orders.gateway_ref
    return { payUrl, qrContent: payUrl, gatewayRef: paymentId };
  }

  /**
   * webhook 验签 + 结算前置（不直接 settle——状态机在 pay.ts 路由层走 settleOrder，
   * 过期/金额/归属校验全部复用现有逻辑）。验签失败返回 null（路由层 401 + 审计）。
   */
  async handleNotify(ctx: {
    rawBody: string;
    payload: Record<string, unknown>;
    rawHeaders: Record<string, string | string[] | undefined>;
  }): Promise<{ orderId: string; amountCents?: number; currency?: string; gatewayRef?: string; eventType: string } | null> {
    const sigHeader = ctx.rawHeaders["x-webhook-signature-512"];
    const signature = Array.isArray(sigHeader) ? sigHeader[0] ?? "" : sigHeader ?? "";
    if (!verifyHyperswitchSignature(ctx.rawBody, signature, this.cfg.webhookSecret)) return null;
    const evt = ctx.payload as unknown as HyperswitchWebhook;
    const eventType = String(evt.event_type ?? "");
    if (!HS_SETTLE_EVENTS.has(eventType)) {
      return { orderId: "", amountCents: undefined, gatewayRef: String(evt.event_id ?? ""), eventType };
    }
    const obj = evt.content?.object ?? {};
    const metadata = (obj.metadata ?? {}) as Record<string, unknown>;
    const orderId = String(metadata.orderId ?? "");
    const amount = Number(obj.amount);
    const currency = typeof obj.currency === "string" ? obj.currency : "";
    return {
      orderId,
      amountCents: Number.isFinite(amount) ? amount : undefined,
      currency: currency || undefined, // R1-security P2-4：币种随事件透传，settleOrder 与订单核对
      gatewayRef: String(obj.payment_id ?? ""),
      eventType,
    };
  }

  /** 对账查单：GET /v1/payments/{payment_id}（api-key 头）→ {status, checkoutUrl?}；带超时，失败回落 pending */
  async queryOrder(gatewayRef: string): Promise<{ status: string; paidAt?: number; checkoutUrl?: string }> {
    if (!this.configured || !gatewayRef || !gatewayRef.startsWith("pay_")) {
      return { status: "pending" };
    }
    const base = this.cfg.url.replace(/\/$/, "");
    try {
      const res = await fetch(`${base}/v1/payments/${encodeURIComponent(gatewayRef)}`, {
        headers: { "api-key": this.cfg.apiKey },
        signal: AbortSignal.timeout(gatewayHttpTimeoutMs()),
      });
      if (!res.ok) return { status: "pending" };
      const json = (await res.json()) as { status?: string; next_action?: unknown };
      const status = String(json.status ?? "pending");
      const checkoutUrl = hsRedirectUrl(json.next_action);
      return { status: status === "succeeded" || status === "captured" ? "paid" : "pending", ...(checkoutUrl ? { checkoutUrl } : {}) };
    } catch {
      return { status: "pending" }; // 对账尽力而为：查询失败不视为订单失败
    }
  }
}

export type SettleSource = "sandbox" | "admin" | "notify";

export type SettleResult =
  | { ok: true; already: boolean; order: typeof orders.$inferSelect }
  | {
      ok: false;
      code: "not_found" | "expired" | "closed" | "amount_mismatch" | "currency_mismatch" | "user_anonymized" | "payment_disabled" | "sandbox_pay_disabled" | "driver_not_sandbox" | "plan_not_sellable";
      order?: typeof orders.$inferSelect;
    };

/**
 * 幂等结算（SQLite 事务）：置 paid + 订阅延期 + payments 流水 + 审计（审计在事务内，R1-code P2-5）。
 * - 重复回调（status 已为 paid）→ {ok:true, already:true}，订阅不重复延长；
 * - 过期单（expires_at < now）→ 事务内标记 expired 并拒绝（amount 不落）；
 * - 网关侧金额/币种校验：notify 传入 amountCents/currency 与订单不符 → 拒绝并审计
 *   （P0-1 修复面 + R1-security P2-4 currency 纵深）；
 * - 匿名化订单（注销级联置 user_id=''）一律拒结算（R1-security P2-4：webhook 不得给幽灵订单续费）。
 */
export function settleOrder(
  db: Db,
  orderId: string,
  opts: { source: SettleSource; amountCents?: number; currency?: string; gatewayRef?: string; note?: string; actor: string; ip?: string; allowClosedGatewayPaid?: boolean },
): SettleResult {
  // A-101 / P-104 沙箱结算纵深门（在事务外读取 process.env 与 effectiveMode，拒绝时不进状态机）：
  // 非 sandbox 驱动禁止 source='sandbox' 结算；production 模式未授权沙箱同样拒绝（不毁库、不置 paid）。
  if (opts.source === "sandbox") {
    const drv = (process.env.MOOX_PAY_DRIVER ?? "sandbox").trim() || "sandbox";
    if (drv !== "sandbox") {
      return { ok: false, code: drv === "off" ? "payment_disabled" : "driver_not_sandbox" };
    }
    if (!sandboxPayAllowed(db)) {
      writeAudit(db, {
        action: "order.settle",
        actor: opts.actor,
        target: orderId,
        detail: JSON.stringify({ source: opts.source, rejected: "sandbox_pay_disabled" }),
        ip: opts.ip,
      });
      return { ok: false, code: "sandbox_pay_disabled" };
    }
  }
  return db.transaction((tx): SettleResult => {
    // drizzle 事务回调连接与 Db 同构（mode.ts purgeUserData 同模式断言先例）
    const t = tx as unknown as Db;
    const o = tx.select().from(orders).where(eq(orders.id, orderId)).get();
    if (!o) {
      writeAudit(t, { action: "order.settle", actor: opts.actor, target: orderId, detail: JSON.stringify({ source: opts.source, rejected: "not_found" }), ip: opts.ip });
      return { ok: false, code: "not_found" };
    }
    if (o.status === "paid") return { ok: true, already: true, order: o };
    // A-104 ③ 状态机兜底：free 与 internal（非 admin 显式运营授权）绝不通过普通支付结算赋权
    if (o.plan === "free" || (o.plan === "internal" && opts.source !== "admin")) {
      writeAudit(t, { action: "order.settle", actor: opts.actor, target: orderId, detail: JSON.stringify({ source: opts.source, rejected: "plan_not_sellable", plan: o.plan }), ip: opts.ip });
      return { ok: false, code: "plan_not_sellable", order: o };
    }
    // 真实网关已验签扣款成功的 notify（source=notify 且显式 allowClosedGatewayPaid）允许结算本地被并发关闭/过期的 pending 单；
    // 退款 refunded、无主匿名单、金额/币种不符、不可售方案仍一律拒绝；沙箱 complete 不传该标志。
    const allowGatewayClosed = Boolean(opts.allowClosedGatewayPaid) && opts.source === "notify";
    if (o.status === "refunded" || (o.status === "closed" && !allowGatewayClosed)) {
      writeAudit(t, { action: "order.settle", actor: opts.actor, target: orderId, detail: JSON.stringify({ source: opts.source, rejected: "closed" }), ip: opts.ip });
      return { ok: false, code: "closed", order: o };
    }
    const now = Date.now();
    if (!allowGatewayClosed && (o.status === "expired" || o.expiresAt < now)) {
      if (o.status !== "expired") {
        tx.update(orders).set({ status: "expired" }).where(eq(orders.id, orderId)).run();
        o.status = "expired";
      }
      writeAudit(t, { action: "order.settle", actor: opts.actor, target: orderId, detail: JSON.stringify({ source: opts.source, rejected: "expired" }), ip: opts.ip });
      return { ok: false, code: "expired", order: o };
    }
    // 匿名化订单（注销级联 user_id 置空串；null 同拒）——绝不给无主订单延长订阅
    if (!o.userId) {
      writeAudit(t, { action: "order.settle", actor: opts.actor, target: orderId, detail: JSON.stringify({ source: opts.source, rejected: "user_anonymized" }), ip: opts.ip });
      return { ok: false, code: "user_anonymized", order: o };
    }
    if (opts.amountCents != null && opts.amountCents !== o.amountCents) {
      writeAudit(t, { action: "order.settle", actor: opts.actor, target: orderId, detail: JSON.stringify({ source: opts.source, rejected: "amount_mismatch" }), ip: opts.ip });
      return { ok: false, code: "amount_mismatch", order: o };
    }
    // 币种校验（R1-security P2-4 纵深）：网关通知携带 currency 时与订单不符 → 拒绝
    if (opts.currency != null && opts.currency !== "" && o.currency && opts.currency !== o.currency) {
      writeAudit(t, { action: "order.settle", actor: opts.actor, target: orderId, detail: JSON.stringify({ source: opts.source, rejected: "currency_mismatch" }), ip: opts.ip });
      return { ok: false, code: "currency_mismatch", order: o };
    }

    const paidAt = o.paidAt ?? now;
    tx.update(orders)
      .set({
        status: "paid",
        paidAt,
        settledAt: now,
        sandboxTokenHash: null, // 用后即焚：一次性票据作废
        gatewayRef: opts.gatewayRef ?? o.gatewayRef,
        note: opts.note ? opts.note : o.note,
      })
      .where(eq(orders.id, orderId)).run();

    // 订阅延期：现有 periodEnd 未过期则在旧值上续期，否则自当下起算（旧实现 activatePlan 同语义）
    const sub = tx.select().from(subscriptions).where(eq(subscriptions.userId, o.userId)).get();
    const base = sub && sub.periodEnd > now ? sub.periodEnd : now;
    const periodEnd = base + (o.period === "year" ? 365 : 30) * 24 * 60 * 60 * 1000;
    if (sub) {
      tx.update(subscriptions).set({ plan: o.plan, periodEnd, updatedAt: now }).where(eq(subscriptions.userId, o.userId)).run();
    } else {
      tx.insert(subscriptions).values({ userId: o.userId, plan: o.plan, periodEnd, createdAt: now, updatedAt: now }).run();
    }

    // 支付流水（幂等：同订单只允许一条——上面 already 分支已挡住重复进入）
    const payId = `pay_${o.id}_${opts.source}`;
    tx.insert(payments)
      .values({
        id: payId,
        orderId: o.id,
        gateway: opts.source,
        amountCents: o.amountCents,
        currency: o.currency,
        paidAt,
        rawRef: opts.gatewayRef ?? "",
      })
      .onConflictDoNothing()
      .run();

    o.status = "paid";
    o.paidAt = paidAt;
    o.settledAt = now;

    // 审计与结算同事务（R1-code P2-5：对齐 mode.ts 先例——涉钱审计绝不因提交后崩溃而丢失）
    writeAudit(t, {
      action: "order.settle",
      actor: opts.actor,
      target: orderId,
      detail: JSON.stringify({
        source: opts.source,
        already: false,
        plan: o.plan,
        period: o.period,
        amountCents: o.amountCents,
      }),
      ip: opts.ip,
    });
    return { ok: true, already: false, order: o };
  });
}

/** 订单可见形状（任何响应都不含 sandboxTokenHash / userId 全量；v2 订单查询返回） */
export function orderView(o: typeof orders.$inferSelect): {
  id: string;
  plan: string;
  period: string;
  amount: number;
  amountCents: number;
  currency: string;
  channel: string;
  status: string;
  createdAt: number;
  expiresAt: number;
  paidAt: number;
  payUrl?: string;
  qrContent?: string;
} {
  return {
    id: o.id,
    plan: o.plan,
    period: o.period,
    amount: Math.round(o.amountCents) / 100,
    amountCents: o.amountCents,
    currency: o.currency,
    channel: o.channel,
    status: o.status,
    createdAt: o.createdAt,
    expiresAt: o.expiresAt,
    paidAt: o.paidAt ?? 0,
  };
}

/** 惰性过期：pending 且已过期的订单在读取时落库为 expired（旧实现同语义） */
export function markExpiredIfDue(db: Db, o: typeof orders.$inferSelect, now = Date.now()): typeof orders.$inferSelect {
  if (o.status === "pending" && o.expiresAt < now) {
    db.update(orders).set({ status: "expired" }).where(and(eq(orders.id, o.id), eq(orders.status, "pending"))).run();
    return { ...o, status: "expired" };
  }
  return o;
}
