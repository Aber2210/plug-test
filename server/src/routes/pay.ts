import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { orders } from "../db/schema.js";
import { sendError } from "../lib/errors.js";
import { orderView, settleOrder, sha256 } from "../services/payments.js";
import type { PaymentGateway } from "../services/payments.js";
import { writeAudit } from "../services/audit.js";
import { sandboxPayAllowed } from "../services/mode.js";
import { requireAuth } from "./subscription.js";

/**
 * 支付回调（00 安全红线 1 —— P0-1 根治面 + 改造 B，2026-11）：
 * - POST /api/v2/pay/sandbox/:id/complete：三重校验 + 过期检查。
 *   1) 登录态（Web cookie 或 Bearer；收银台页引导登录）；
 *   2) 订单归属本人（404 不泄露他人订单存在性）；
 *   3) 一次性 sandboxToken（下单响应下发、收银台链接 hash 携带；body 必带，settle 成功即焚）。
 *   已支付订单重复回调 → 幂等 {order, already:true}（订阅只延长一次，settle 事务保证）。
 * - GET /api/v2/pay/sandbox/:id/ticket：收银台页数据源（同样校验 token+登录+归属）。
 * - POST /api/v2/pay/notify/:channel：真实网关异步通知——hyperswitch 驱动为
 *   X-Webhook-Signature-512 验签实装（失败 401 + 审计；成功事件 settleOrder 幂等结算，
 *   过期/金额/归属校验全部复用现有状态机）；其余渠道保留 501 验签骨架占位。
 * - PAY_DRIVER != sandbox：沙箱两路由 404（注册前短路）；hyperswitch 驱动下收银台页不注册。
 */

/** 沙箱驱动守卫：非 sandbox 驱动一律 404（不给探测面） */
function sandboxOnly(request: FastifyRequest, reply: FastifyReply, driver: string): boolean {
  if (driver === "sandbox") return true;
  sendError(request, reply, 404, "NOT_FOUND");
  return false;
}

export function registerPayRoutes(app: FastifyInstance, deps: {
  auth: import("../lib/auth-types.js").Auth;
  db: Db;
  gateway: PaymentGateway;
  payDriver: string;
}): void {
  const { auth, db, gateway, payDriver } = deps;

  // ---- 收银台页数据源（sandboxOnly → 登录鉴权 → 订单/token/归属统一校验防枚举，U-111 ⑥） ----
  app.get("/api/v2/pay/sandbox/:id/ticket", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!sandboxOnly(request, reply, payDriver)) return reply;
    // 先鉴权后验票：未登录一律 401（且不查订单库/比对哈希），有效/无效票据响应完全一致
    const user = await requireAuth(request, reply, auth);
    if (!user) return reply;
    const id = (request.params as { id: string }).id;
    const token = String(request.headers["x-sandbox-token"] ?? "");
    const o = db.select().from(orders).where(eq(orders.id, id)).get();
    if (!o || o.userId !== user.id || !o.sandboxTokenHash || sha256(token) !== o.sandboxTokenHash) {
      return sendError(request, reply, 403, "SANDBOX_TOKEN_INVALID", {
        zh: "支付链接无效或已使用",
        en: "Payment link is invalid or already used",
      });
    }
    return reply.send({
      order: {
        id: o.id, plan: o.plan, period: o.period, amount: Math.round(o.amountCents) / 100,
        channel: o.channel, status: o.status, createdAt: o.createdAt, expiresAt: o.expiresAt, paidAt: o.paidAt ?? 0,
      },
    });
  });

  // ---- 沙箱模拟支付回调（P0 加固核心） ----
  app.post("/api/v2/pay/sandbox/:id/complete", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!sandboxOnly(request, reply, payDriver)) return reply;
    if (!sandboxPayAllowed(db)) {
      return sendError(request, reply, 503, "SANDBOX_PAY_DISABLED_IN_PROD", {
        zh: "生产模式默认禁用沙箱支付（需显式授权或切换真实支付驱动）",
        en: "Sandbox payments are disabled in production mode unless explicitly authorized",
      });
    }
    const id = (request.params as { id: string }).id;

    // 1) 登录态（无凭据 401——浏览器收银台页引导登录后重试）
    const user = await requireAuth(request, reply, auth);
    if (!user) return reply;

    // 2) 归属本人（订单不存在 404；他人订单 403 —— 交付 4「无归属 403」）
    const o = db.select().from(orders).where(eq(orders.id, id)).get();
    if (!o) {
      return sendError(request, reply, 404, "NOT_FOUND", { zh: "订单不存在", en: "Order not found" });
    }
    if (o.userId !== user.id) {
      return sendError(request, reply, 403, "FORBIDDEN", { zh: "无权操作该订单", en: "Not your order" });
    }

    // 3) 状态机前置检查：已支付 → 幂等回显（票据已焚，凭登录+归属即可安全回显）
    if (o.status === "paid") {
      return reply.send({ order: orderView(o), already: true });
    }
    if (o.status !== "pending") {
      return sendError(request, reply, 410, "ORDER_NOT_PAYABLE", {
        zh: `订单状态为 ${o.status}，无法支付`,
        en: `Order is ${o.status} and cannot be paid`,
      });
    }

    // 4) 过期检查（15 分钟窗口）
    if (o.expiresAt < Date.now()) {
      settleOrder(db, id, { source: "sandbox", actor: user.email, ip: request.ip });
      return sendError(request, reply, 410, "ORDER_EXPIRED", {
        zh: "订单已过期，请重新下单",
        en: "Order expired, please create a new one",
      });
    }

    // 5) 一次性票据校验（缺失/不匹配/已焚 → 403）
    const body = (request.body ?? {}) as Record<string, unknown>;
    const token = typeof body.sandboxToken === "string" ? body.sandboxToken : "";
    if (!token || !o.sandboxTokenHash || sha256(token) !== o.sandboxTokenHash) {
      return sendError(request, reply, 403, "SANDBOX_TOKEN_INVALID", {
        zh: "缺少有效支付票据（请从收银台/支付对话框进入）",
        en: "Missing valid sandbox ticket (open via cashier/pay dialog)",
      });
    }

    // 6) 幂等结算（事务内：置 paid + 订阅延期 + payments + 审计 + 焚票据）
    const result = settleOrder(db, id, {
      source: "sandbox",
      gatewayRef: `sandbox_${o.id}`,
      actor: user.email,
      ip: request.ip,
    });
    if (!result.ok) {
      const map: Record<string, number> = { not_found: 404, expired: 410, closed: 410, amount_mismatch: 409, sandbox_pay_disabled: 503, payment_disabled: 403, plan_not_sellable: 400 };
      const code = result.code;
      return sendError(request, reply, map[code] ?? 409, "ORDER_NOT_SETTLED", {
        zh: `订单无法结算（${code}）`,
        en: `Order cannot be settled (${code})`,
      });
    }
    return reply.send({ order: orderView(result.order), already: result.already });
  });

  // ---- 真实网关异步通知（改造 B：Hyperswitch webhook 实装；其余渠道保留 501 占位） ----
  // 验签机制（2026-11 官方文档核实）：Hyperswitch 以业务 profile 的 payment_response_hash_key
  // 为密钥，对**原始序列化 JSON body** 计算 HMAC-SHA512，hex 编码后放入 X-Webhook-Signature-512 头；
  // 接收方必须读原始字节（不可重新序列化）、常量时间比对。
  // 事件体：{merchant_id, event_id, event_type, content:{type:"payment_details", object:{…}}};
  // 结算事件：payment_succeeded / payment_captured（content.object.amount = 最低货币单位分）。
  app.post("/api/v2/pay/notify/:channel", async (request: FastifyRequest, reply: FastifyReply) => {
    const channel = (request.params as { channel: string }).channel;
    if (channel !== payDriver) {
      return sendError(request, reply, 404, "NOT_FOUND");
    }
    // Hyperswitch：gateway.handleNotify 验签 → metadata.orderId 定位订单 → settleOrder 幂等结算
    // （现有状态机复用：过期 expired / 金额 amount_mismatch / 重复 already 全部由 settleOrder 保证）
    if (gateway.driver === "hyperswitch" && gateway.handleNotify) {
      const reqRaw = request as unknown as { rawBody?: unknown };
      const rawBody = typeof reqRaw.rawBody === "string"
        ? reqRaw.rawBody
        : JSON.stringify(request.body ?? {});
      const rawHeaders = request.headers as Record<string, string | string[] | undefined>;
      const verdict = await gateway.handleNotify({
        rawBody,
        payload: (request.body ?? {}) as Record<string, unknown>,
        rawHeaders,
      });
      if (!verdict) {
        // 验签失败：401 + 审计（绝不结算；细节不回显防探测）
        writeAudit(db, {
          action: "pay.notify",
          actor: channel,
          detail: JSON.stringify({ op: "webhook.verify_failed", channel }),
          ip: request.ip,
        });
        return sendError(request, reply, 401, "PAY_NOTIFY_INVALID", {
          zh: "支付回调验签失败",
          en: "Payment webhook signature verification failed",
        });
      }
      // 非结算事件 / 缺 orderId：验签通过但无需结算 → 200 ACK（防渠道无限重试）
      if (!verdict.orderId) {
        return reply.send({ received: true, settled: false });
      }
      const o = db.select().from(orders).where(eq(orders.id, verdict.orderId)).get();
      if (!o || !o.userId) {
        // 订单不存在 / 已匿名化（user_id 置空串）：ACK 不结算 + 审计（归属校验保留——绝不结算未定位/无主订单）
        writeAudit(db, {
          action: "pay.notify",
          actor: channel,
          target: verdict.orderId,
          detail: JSON.stringify({ op: "webhook.order_not_found", channel, eventType: verdict.eventType }),
          ip: request.ip,
        });
        return reply.send({ received: true, settled: false });
      }
      const result = settleOrder(db, verdict.orderId, {
        source: "notify",
        allowClosedGatewayPaid: true, // 真实网关已验签扣款成功：本地曾被并发关单/超 TTL 仍交付订阅；refunded/金额不符仍拒
        amountCents: verdict.amountCents, // settleOrder 内置 amount_mismatch 拒绝（金额核对保留）
        currency: verdict.currency, // R1-security P2-4：币种纵深校验（不符 → currency_mismatch 拒绝）
        gatewayRef: verdict.gatewayRef,
        actor: channel,
        ip: request.ip,
      });
      // 结算拒绝（过期/金额不符/已关闭）也 ACK 200：验签已通过，渠道无需重试；审计由 settleOrder 落
      return reply.send({
        received: true,
        settled: result.ok,
        already: result.ok ? result.already : false,
        ...(result.ok ? { order: { id: result.order.id, status: result.order.status } } : {}),
      });
    }
    // 外部微信 Native Pay / 支付宝 precreate 网关对接属外部商户凭据与环境集成项（EXT-PAYMENT-MERCHANT），
    // 接入正式渠道时在受控生产环境完成验签联调：
    //   1) 按渠道规则验签（证书/密钥 + 时序戳）——验签失败 401 并审计；
    //   2) 幂等定位订单（out_trade_no / gatewayRef）；
    //   3) 金额核对（amount_cents 与通知金额一致，settleOrder 已内置 amount_mismatch 拒绝）；
    //   4) settleOrder(db, id, { source: "notify", amountCents, gatewayRef, actor: channel })；
    //   5) 返回渠道要求的 ACK。
    // 在验签实现之前绝不结算——占位返回 501，杜绝未验签回调置单（P0-1 同型问题）。
    request.log.info({ channel }, "pay notify 占位被调用（未实现验签，拒绝结算）");
    return sendError(request, reply, 501, "NOT_IMPLEMENTED", {
      zh: "该支付渠道尚未接入（验签骨架占位）",
      en: "Payment channel not wired yet (signature verification skeleton)",
    });
  });
}
