import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { APIError } from "better-auth/api";
import { and, eq, gt } from "drizzle-orm";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { orders, session } from "../db/schema.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { settleOrder, sha256 } from "../services/payments.js";
import type { PaymentGateway } from "../services/payments.js";
import { createOrder, getOrderForUser } from "../services/orders.js";
import { assertAccountAccess, AccountAccessError, ACCOUNT_ACCESS_TEXT } from "../services/account-access.js";
import { isPlanListedPublicly } from "../services/features.js";
import { sandboxPayAllowed, effectiveMode } from "../services/mode.js";
import { userAiModels } from "../services/channels.js";
import { withSessionIssueLock } from "../auth/auth.js";
import { subView } from "../services/subscription-view.js";
import { entitlementsOf, planKeyOf, syncDomains, usageBreakdown } from "../services/entitlements.js";
import { handleChatCompletion, AiRateLimiter } from "../services/ai-proxy.js";
import { clearSessions, deleteSession, pullSessions, putSession } from "../services/ai-sessions.js";
import { syncPull, syncPush } from "../services/sync.js";
import { sseHead } from "../services/sse-hub.js";
import { sseHub } from "../services/hub-instance.js";
import { writeAudit } from "../services/audit.js";
import { ipBucketKey, type AuthLimiters } from "../plugins/rate-limit.js";
import { publicOriginOf } from "./subscription.js";
import { APP_VERSION } from "../config.js";
import { signupDomainVerdict } from "../services/runtime-config.js";

/**
 * v1 兼容薄壳（02 §4.2 ADR-10 / 交付 9）：旧路径 → 同一 service → 翻译成旧响应形状。
 * 形状（旧实现 ok/fail）：成功 {errcode:0, ...}；失败 HTTP 状态 + {errcode:status, errmsg}。
 * 全部响应带 Deprecation 头（M4 后保留 1 个发布周期再下线）。
 *
 * 已退役域（01 P0-2）：安全问题找回（/api/auth/question、/api/auth/reset、
 * /api/auth/change-security）→ 410 Gone + 双语说明；邀请码字段被注册忽略。
 *
 * 已知兼容缺口（文档化，README/CONTRACT 同步）：
 * - v2 注册不建会话（token:null）+ 需邮箱验证码 → 旧客户端注册后处于未登录态，属预期降级；
 * - v2 改密轮换当前会话（响应携带新 token）→ 旧客户端不读响应体，改密后需重新登录；
 * - 沙箱支付回调要求一次性票据 → 旧内嵌收银台页 POST 空 body 会 403，
 *   支付对话框「打开收银台」新开 v5 收银台页（payUrl 带 #t=token）不受影响。
 */

/** v1 失败响应（旧 fail() 形状 {errcode,errmsg}；可选携带机器 code 供前端识别 ACCOUNT_PENDING 等分支） */
function fail(request: FastifyRequest, reply: FastifyReply, status: number, zh: string, en: string, code?: string): FastifyReply {
  const lang = String(request.headers["x-lang"] ?? "").toLowerCase() === "en" ? "en" : "zh";
  return reply.header("X-Lang", lang).header("Deprecation", 'version="v1"').code(status).send({
    errcode: status,
    errmsg: lang === "en" ? en : zh,
    ...(code ? { code } : {}),
  });
}

/** v1 成功响应（旧 ok() 形状 + Deprecation 头） */
function ok(reply: FastifyReply, body: Record<string, unknown>, status = 200): FastifyReply {
  return reply.header("Deprecation", 'version="v1"').code(status).send({ errcode: 0, ...body });
}

const GONE_MSG = {
  zh: "安全问题找回已退役（低熵答案属安全隐患）。请使用邮箱验证码找回：新版客户端 用户中心 → 找回密码，或 Web 端 /ai 登录门 → 忘记密码",
  en: "Security-question recovery is retired (low-entropy answers are unsafe). Use email OTP recovery in the new client or the /ai web login",
};

export function registerLegacyV1(app: FastifyInstance, deps: {
  auth: Auth;
  db: Db;
  runtime: RuntimeConfig;
  gateway: PaymentGateway;
  limiters: AuthLimiters;
  baseUrl: string;
  /** 快照体积上限（与 v2 sync 路由同源） */
  maxBytes: number;
  /** Beta 门控（改造 B）：MOOX_BETA 开启时下单拦截仅 sandbox 驱动生效 */
  isBeta?: boolean;
  /** v1 退役日期（ISO，空串=不退役）：到期后本层所有路由 410 + Sunset（A-07） */
  legacyV1RetireAt?: string;
}): void {
  const { auth, db, runtime, gateway, limiters, baseUrl, maxBytes } = deps;
  const betaOn = deps.isBeta ?? false;
  const aiLimiter = new AiRateLimiter();

  // A-07：v1 退役（配置驱动、可逆）。到点后本上下文内所有 /api/*（v2 除外）统一 410，
  // 并在响应头给出 Sunset。已在下游单独 410 的安全问题三兄弟保留各自文案，不在此拦截。
  const retireAtMs = Date.parse(deps.legacyV1RetireAt || "");
  if (Number.isFinite(retireAtMs)) {
    const OWN_410 = ["/api/auth/question", "/api/auth/reset", "/api/auth/change-security"];
    app.addHook("onRequest", async (request, reply) => {
      if (Date.now() < retireAtMs) return;
      const u = request.url || "";
      if (!u.startsWith("/api/") || u.startsWith("/api/v2/")) return;
      if (OWN_410.some((p) => u.startsWith(p))) return;
      const zh = String(request.headers["x-lang"] ?? "").toLowerCase() !== "en";
      return reply
        .header("Deprecation", 'version="v1"')
        .header("Sunset", new Date(retireAtMs).toUTCString())
        .code(410)
        .send({ errcode: 410, errmsg: zh ? "该接口已退役，请升级扩展后使用" : "This API is retired. Please upgrade the extension." });
    });
  }

  /** v1 鉴权：Bearer → better-auth 会话；失败 → 401 {errcode}（v1 形状） */
  const v1Auth = async (request: FastifyRequest, reply: FastifyReply): Promise<MooxUserFields | null> => {
    const s = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!s) {
      fail(request, reply, 401, "未登录", "Not signed in");
      return null;
    }
    // 统一账户状态守卫（A-102）：pending → 403 ACCOUNT_PENDING，banned → 403 ACCOUNT_DISABLED（v1 形状 + code）
    const fields = s.user as MooxUserFields;
    try {
      assertAccountAccess(fields);
    } catch (err) {
      if (err instanceof AccountAccessError) {
        const m = ACCOUNT_ACCESS_TEXT[err.code];
        fail(request, reply, 403, m.zh, m.en, err.code);
        return null;
      }
      throw err;
    }
    return fields;
  };

  const str = (v: unknown): string => (typeof v === "string" ? v : "");

  // ---------------- /api/auth/* ----------------

  // 注册：转 v2 sign-up（注册不建会话 + 邮箱验证码流，旧客户端登录态降级为未登录——文档化）。
  // R1-security P1-2（2026-11-04）：v1 注册与 v2 sign-up 同挂 registerPerIp 桶（5/h/IP，同键同参），
  // 堵住「旧路径绕过注册限流 → 验证码邮件轰炸/用户表灌库」的旁路面。
  app.post("/api/auth/register", async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const email = str(body.email).trim().toLowerCase();
    const password = str(body.password);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(request, reply, 400, "邮箱格式不正确", "Invalid email address");
    const wait = limiters.registerPerIp.check(ipBucketKey("register:", request.ip));
    if (wait != null) {
      writeAudit(db, { action: "rate-limited", actor: email, detail: JSON.stringify({ endpoint: "/api/auth/register", waitSec: wait }), ip: request.ip });
      reply.header("Retry-After", String(Math.max(1, wait)));
      return fail(request, reply, 429, "请求过于频繁，请稍后再试", "Too many requests, please retry later");
    }
    // ---- §3.17 注册域名管控（与 v2 sign-up 同一判定：signupDomainVerdict，黑名单恒优先）----
    // 位置同 v2：限流之后、转发之前；v1 错误形状 errcode/errmsg（fail() 双语 + X-Lang 协商），
    // audit signup.blocked 带 via:v1（与 v2 审计同动作、detail 区分入口）。
    {
      const sd = runtime.signupDomains;
      const verdict = signupDomainVerdict(sd, email);
      if (!verdict.allowed) {
        writeAudit(db, {
          action: "signup.blocked",
          actor: email,
          target: email,
          detail: JSON.stringify({ domain: verdict.domain, mode: sd.mode, rule: verdict.reason, endpoint: "/api/auth/register", via: "v1" }),
          ip: request.ip,
        });
        return fail(request, reply, 403,
          `该邮箱域名不允许注册：${verdict.domain}`,
          `This email domain is not allowed to sign up: ${verdict.domain}`);
      }
    }
    try {
      const r = await auth.api.signUpEmail({ body: { email, password, name: email.split("@")[0] ?? "user" } });
      writeAudit(db, { action: "register", actor: email, detail: JSON.stringify({ via: "v1" }), ip: request.ip });
      return ok(reply, { token: r.token ?? null, user: { email: r.user?.email ?? email } });
    } catch (err) {
      return authError(request, reply, err, "注册失败", "Sign-up failed");
    }
  });

  // 登录：转 v2 sign-in（保留 10/min/IP 登录限流）
  app.post("/api/auth/login", async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const email = str(body.email).trim().toLowerCase();
    const wait = limiters.loginPerIp.check(ipBucketKey("login:", request.ip));
    if (wait != null) {
      writeAudit(db, { action: "rate-limited", actor: email, detail: JSON.stringify({ endpoint: "/api/auth/login", waitSec: wait }), ip: request.ip });
      reply.header("Retry-After", String(Math.max(1, wait)));
      return fail(request, reply, 429, "请求过于频繁，请稍后再试", "Too many requests, please retry later");
    }
    try {
      // A-120：与 v2 sign-in 共用同一把 per-email 会话签发串行锁，避免 v1 登录绕过并发设备上限保护
      const r = await withSessionIssueLock(email || `ip:${request.ip}`, () =>
        auth.api.signInEmail({ body: { email, password: str(body.password) } }));
      writeAudit(db, { action: "login", actor: email, detail: JSON.stringify({ via: "v1" }), ip: request.ip });
      return ok(reply, { token: r.token ?? "", user: { email: r.user?.email ?? email } });
    } catch (err) {
      writeAudit(db, { action: "login-fail", actor: email, detail: JSON.stringify({ via: "v1" }), ip: request.ip });
      if (err instanceof APIError && err.message === "Email not verified") {
        return fail(request, reply, 403, "邮箱未验证：请用新版客户端完成邮箱验证码验证", "Email not verified: complete OTP verification in the new client");
      }
      return authError(request, reply, err, "邮箱或密码不正确", "Incorrect email or password");
    }
  });

  // me：会话 + 档位（旧形状 {user:{email,created,plan}}）
  app.get("/api/auth/me", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    return ok(reply, {
      user: {
        email: u.email,
        created: Math.floor(new Date(u.createdAt ?? 0).getTime() / 1000),
        // 生效方案键（planKeyOf 单一实现：未知档/过期 → free）
        plan: planKeyOf(db, runtime, u.id),
      },
    });
  });

  // 改密：转 v2 change-password（吊销其余会话语义保留；会话轮换缺口文档化）
  app.post("/api/auth/change-password", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      await auth.api.changePassword({
        headers: fromNodeHeaders(request.headers),
        body: { currentPassword: str(body.oldPassword), newPassword: str(body.newPassword), revokeOtherSessions: true },
      });
      writeAudit(db, { action: "change-password", actor: u.email, detail: JSON.stringify({ via: "v1" }) });
      return ok(reply, { ok: true });
    } catch (err) {
      return authError(request, reply, err, "旧密码不正确", "Old password is incorrect");
    }
  });

  // 会话列表：直接映射 better-auth session 表（旧形状 id/ua/created/last_used/current）
  app.get("/api/auth/sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const rows = db.select().from(session).where(and(eq(session.userId, u.id), gt(session.expiresAt, new Date()))).all();
    const s = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    const currentId = s?.session.id ?? "";
    return ok(reply, {
      sessions: rows.map((r) => ({
        id: r.id,
        ua: String(r.userAgent ?? "").slice(0, 60),
        created: new Date(r.createdAt).getTime(),
        last_used: new Date(r.updatedAt).getTime(),
        current: r.id === currentId,
      })),
    });
  });

  // 会话吊销：?hash=<session.id> 单吊销（排除当前）；无 hash 全吊销（含当前，旧语义）
  app.delete("/api/auth/sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const hash = new URL(request.url, "http://localhost").searchParams.get("hash") ?? "";
    const currentId = (await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.session.id ?? "";
    let revoked = 0;
    if (hash) {
      const row = db.select().from(session).where(and(eq(session.userId, u.id), eq(session.id, hash))).get();
      if (row && row.id !== currentId) {
        db.delete(session).where(eq(session.id, row.id)).run();
        sseHub.closeBySession(row.id);
        revoked = 1;
      }
    } else {
      revoked = db.delete(session).where(eq(session.userId, u.id)).run().changes;
      sseHub.closeByUser(u.id);
    }
    if (revoked > 0) writeAudit(db, { action: "sessions-revoke", actor: u.email, detail: JSON.stringify({ via: "v1", revoked }) });
    return ok(reply, { revoked });
  });

  // usage：旧形状（securityQuestion 恒空——域已退役）。
  // R1-code P2-7（2026-11-04）：快照/AI 会话/quotaBytes 改接真实口径（原为硬编码假数据 0/100MB）
  // ——aiSessions/snapshots 与 me/usage 同源（usageBreakdown 缓存扫描）；quotaBytes=权益容量。
  app.get("/api/auth/usage", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const view = subView(db, runtime, u.id);
    const tokens = db.select().from(session).where(and(eq(session.userId, u.id), gt(session.expiresAt, new Date()))).all().length;
    const breakdown = usageBreakdown(db, u.id);
    return ok(reply, {
      snapshots: breakdown.snapshots,
      aiSessions: breakdown.aiSessions,
      davBytes: 0,
      tokens,
      quotaBytes: view.entitlements.capacityBytes,
      createdAt: Math.floor(new Date(u.createdAt ?? 0).getTime() / 1000),
      serverVersion: APP_VERSION,
      securityQuestion: "",
      ai: view.ai,
      features: view.features,
    });
  });

  // 找回三兄弟：安全问题域整体退役（410 Gone + 双语说明）
  app.get("/api/auth/question", async (request: FastifyRequest, reply: FastifyReply) => fail(request, reply, 410, GONE_MSG.zh, GONE_MSG.en));
  app.post("/api/auth/reset", async (request: FastifyRequest, reply: FastifyReply) => fail(request, reply, 410, GONE_MSG.zh, GONE_MSG.en));
  app.post("/api/auth/change-security", async (request: FastifyRequest, reply: FastifyReply) => fail(request, reply, 410, GONE_MSG.zh, GONE_MSG.en));

  // 注销：转 v2 delete-user（密码确认 + 级联清理）
  app.post("/api/auth/delete", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      await auth.api.deleteUser({ headers: fromNodeHeaders(request.headers), body: { password: str(body.password) } });
      return ok(reply, { ok: true });
    } catch (err) {
      return authError(request, reply, err, "密码不正确", "Incorrect password");
    }
  });

  // ---------------- 订阅 / 支付 ----------------

  app.get("/api/subscription", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    return ok(reply, { subscription: subView(db, runtime, u.id) });
  });

  app.get("/api/plans", async (_request: FastifyRequest, reply: FastifyReply) => {
    const plans: Record<string, unknown> = {};
    for (const [k, p] of Object.entries(runtime.plans)) {
      // A-104：公开目录过滤 internal 等非公开内部档
      if (!isPlanListedPublicly(k)) continue;
      // v1 兼容：aiDailyQuota 保留（权益模型映射别名）；entitlements 增量下发
      plans[k] = {
        name: p.name,
        price: p.price,
        entitlements: p.entitlements,
        aiDailyQuota: p.entitlements.aiSummariesDaily,
        features: runtime.effectiveFeatures(k),
      };
    }
    return ok(reply, { plans, paymentChannels: runtime.payChannels });
  });

  app.post("/api/subscription/order", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const created = await createOrder(db, runtime, gateway, {
      userId: u.id,
      actorEmail: u.email,
      input: { plan: body.plan, period: body.period, channel: body.channel, clientRequestId: body.clientRequestId },
      publicOrigin: publicOriginOf(request, baseUrl),
      ip: request.ip,
      beta: betaOn,
    });
    if (!created.ok) {
      if (created.code === "beta_locked") {
        return fail(request, reply, 403, "Beta 期间暂不开放购买（沙箱演示链路）", "Purchases are locked during beta (sandbox demo only)");
      }
      if (created.code === "gateway_unavailable") {
        return fail(request, reply, 502, "支付网关暂不可用，请稍后重试", "Payment gateway is unavailable, please retry later");
      }
      if (created.code === "payment_disabled") {
        return fail(request, reply, 403, "支付功能当前已关闭", "Payments are currently disabled", "PAYMENT_DISABLED");
      }
      if (created.code === "sandbox_pay_disabled") {
        return fail(request, reply, 503, "生产模式默认禁用沙箱支付", "Sandbox payments are disabled in production mode", "SANDBOX_PAY_DISABLED_IN_PROD");
      }
      if (created.code === "account_pending") {
        return fail(request, reply, 403, ACCOUNT_ACCESS_TEXT.ACCOUNT_PENDING.zh, ACCOUNT_ACCESS_TEXT.ACCOUNT_PENDING.en, "ACCOUNT_PENDING");
      }
      if (created.code === "account_disabled") {
        return fail(request, reply, 403, ACCOUNT_ACCESS_TEXT.ACCOUNT_DISABLED.zh, ACCOUNT_ACCESS_TEXT.ACCOUNT_DISABLED.en, "ACCOUNT_DISABLED");
      }
      if (created.code === "client_request_id_invalid") {
        return fail(request, reply, 400, "clientRequestId 格式不合法", "Invalid clientRequestId", "BAD_REQUEST");
      }
      const msgs = {
        plan_not_found: ["方案不存在", "Plan not found"],
        period_invalid: ["周期不合法", "Invalid billing period"],
        channel_invalid: ["支付渠道不合法", "Invalid payment channel"],
      } as const;
      if (created.code === "plan_not_found" || created.code === "period_invalid" || created.code === "channel_invalid") {
        const m = msgs[created.code];
        return fail(request, reply, 400, m[0], m[1]);
      }
      return fail(request, reply, 400, "参数不合法", "Invalid parameters");
    }
    const o = created.order;
    // 旧形状：payUrl 带 #t=token（新收银台页读取）；qrContent 为收银台地址；
    // external 驱动（hyperswitch）：payUrl=网关托管收银页，无票据、payKind=external
    return ok(reply, {
      order: {
        id: o.id, email: u.email, plan: o.plan, period: o.period,
        amount: Math.round(o.amountCents) / 100, channel: o.channel, status: o.status,
        createdAt: o.createdAt, expiresAt: o.expiresAt,
        payKind: gateway.payKind,
        payUrl: o.payUrl, qrContent: o.qrContent,
        ...(gateway.driver === "sandbox" ? { sandboxToken: created.sandboxToken } : {}),
      },
      ...(created.idempotent ? { already: true } : {}),
    });
  });

  app.get("/api/subscription/order/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const id = (request.params as { id: string }).id;
    const o = getOrderForUser(db, u.id, id);
    if (!o) return fail(request, reply, 404, "订单不存在", "Order not found");
    // 轮询响应不携带一次性票据（票据 payUrl 仅在下单响应出现）；链接退化为收银台地址
    const base = publicOriginOf(request, baseUrl).replace(/\/$/, "");
    return ok(reply, {
      order: {
        id: o.id, status: o.status, amount: Math.round(o.amountCents) / 100, channel: o.channel,
        plan: o.plan, period: o.period, expiresAt: o.expiresAt,
        payUrl: o.status === "pending" ? `${base}/cashier/${o.id}` : "",
        qrContent: o.status === "pending" ? `${base}/cashier/${o.id}?ch=${o.channel}` : "",
      },
    });
  });

  // 沙箱回调：与 v2 同一守卫链（票据必带；旧内嵌收银台页空 body → 403，见头注释）
  app.post("/api/pay/sandbox/:id/complete", async (request: FastifyRequest, reply: FastifyReply) => {
    // A-101：v1 沙箱 complete 补齐与 v2 一致的 sandboxOnly 守卫（非 sandbox 驱动一律 404）+ 生产沙箱 fail-closed
    if (gateway.driver !== "sandbox") return fail(request, reply, 404, "接口不存在", "Endpoint not found");
    if (!sandboxPayAllowed(db)) {
      return fail(request, reply, 503, "生产模式默认禁用沙箱支付", "Sandbox payments are disabled in production mode", "SANDBOX_PAY_DISABLED_IN_PROD");
    }
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const id = (request.params as { id: string }).id;
    const o = db.select().from(orders).where(eq(orders.id, id)).get();
    if (!o || o.userId !== u.id) return fail(request, reply, 404, "订单不存在", "Order not found");
    if (o.status === "paid") return ok(reply, { order: { id: o.id, status: o.status }, already: true });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const token = str(body.sandboxToken);
    if (!token || !o.sandboxTokenHash || sha256(token) !== o.sandboxTokenHash) {
      return fail(request, reply, 403, "缺少有效支付票据（请从支付对话框打开新收银台）", "Missing valid sandbox ticket (open the cashier via the pay dialog)");
    }
    const result = settleOrder(db, id, { source: "sandbox", gatewayRef: `sandbox_${o.id}`, actor: u.email, ip: request.ip });
    if (!result.ok) {
      if (result.code === "sandbox_pay_disabled") return fail(request, reply, 503, "生产模式默认禁用沙箱支付", "Sandbox payments are disabled in production mode", "SANDBOX_PAY_DISABLED_IN_PROD");
      if (result.code === "plan_not_sellable") return fail(request, reply, 400, "该方案不可通过支付购买", "Plan is not purchasable via payment", "PLAN_NOT_SELLABLE");
      return fail(request, reply, 410, "订单已过期或不可支付", "Order expired or not payable");
    }
    return ok(reply, { order: { id: result.order.id, status: result.order.status }, already: result.already });
  });

  // ---------------- AI ----------------

  app.get("/api/ai/models", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const planKey = planKeyOf(db, runtime, u.id);
    if (runtime.effectiveFeatures(planKey).aiAssistant === false) {
      return fail(request, reply, 403, "AI 助手未对你开放", "The AI assistant is not available for your account");
    }
    // 与 chat 白名单同源（handleChatCompletion 无 planOverride → catalogPlanKey=planKeyOf、userAiModels 同参数）
    const catalog = userAiModels(db, runtime, planKey, effectiveMode(db));
    return ok(reply, { models: catalog.models });
  });

  app.post("/api/ai/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    await handleChatCompletion(request, reply, { db, runtime, limiter: aiLimiter, userId: u.id, disabled: false, v1Shape: true });
    return reply;
  });

  // AI 会话云同步（v1 包 errcode；形状与 js/common.js aiCloud* 对齐）
  app.get("/api/ai/sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    return ok(reply, pullSessions(db, u.id));
  });

  app.put("/api/ai/sessions/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const id = (request.params as { id: string }).id;
    // 改造 A 执行点 4：容量校验同 v2（entitlements.capacityBytes）
    const capacityBytes = entitlementsOf(runtime, planKeyOf(db, runtime, u.id)).capacityBytes;
    const result = putSession(db, u.id, id, (request.body ?? {}) as Record<string, unknown>, Date.now(), capacityBytes);
    if (!result.saved) {
      if (result.reason === "limit") {
        const zhMap = { messages: "单会话消息数超限（500）", sessions: "会话数超限（200）", message_size: "单条消息超过 32KB 上限", session_size: "单会话正文超过 512KB 上限" } as const;
        const enMap = { messages: "Session exceeds 500 messages", sessions: "Session count exceeds 200", message_size: "A single message exceeds the 32KB limit", session_size: "Session body exceeds the 512KB limit" } as const;
        return fail(request, reply, 413, zhMap[result.code], enMap[result.code]);
      }
      if (result.reason === "capacity") {
        return fail(request, reply, 413,
          `云端容量已用满（${result.used}/${result.limit} 字节），请清理数据或升级 Pro`,
          `Cloud storage quota exceeded (${result.used}/${result.limit} bytes)`);
      }
      return ok(reply, { saved: false, reason: result.reason, updatedAt: result.updatedAt });
    }
    sseHub.broadcast(u.id, { event: "change", domain: "ai" });
    return ok(reply, { saved: true, updatedAt: result.updatedAt });
  });

  app.delete("/api/ai/sessions/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    deleteSession(db, u.id, (request.params as { id: string }).id);
    sseHub.broadcast(u.id, { event: "change", domain: "ai" });
    return ok(reply, { deleted: true });
  });

  app.delete("/api/ai/sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    clearSessions(db, u.id);
    sseHub.broadcast(u.id, { event: "change", domain: "ai" });
    return ok(reply, { cleared: true });
  });

  // ---------------- SSE / 快照同步 ----------------

  app.get("/api/events", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const s = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!s) return fail(request, reply, 401, "未登录", "Not signed in");
    reply.hijack();
    sseHead(reply);
    reply.raw.write(`data: ${JSON.stringify({ event: "hello", version: 1 })}\n\n`);
    const sessionId = s.session.id;
    const userId = u.id;
    sseHub.attach(reply, userId, sessionId, () =>
      db.select({ id: session.id }).from(session).where(eq(session.id, sessionId)).get() != null);
    return reply;
  });

  // 快照同步（v1 翻译层）：权益门控（改造 A 执行点 3）与容量（执行点 4）同 v2 语义，
  // 错误翻译为 v1 {errcode, errmsg} 形状（js/sync.js 读 errmsg）。
  app.post("/api/sync", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    const planKey = planKeyOf(db, runtime, u.id);
    const domains = syncDomains(entitlementsOf(runtime, planKey));
    if (!domains.length) {
      return fail(request, reply, 403,
        "当前方案不含云同步权益，升级 Pro 解锁标签页与稍后读同步",
        "Cloud sync is not included in your plan; upgrade to Pro to enable tabs and read-later sync");
    }
    const url = new URL(request.url, "http://localhost");
    const base = parseInt(url.searchParams.get("base_version") ?? "0", 10) || 0;
    const result = syncPush(db, {
      userId: u.id,
      body: request.body,
      baseVersion: base,
      maxBytes,
      capacityBytes: entitlementsOf(runtime, planKey).capacityBytes,
    });
    if (!result.ok) {
      if (result.code === "owner_mismatch") return fail(request, reply, 403, "同步快照归属与当前账号不一致", "Snapshot owner does not match the signed-in account");
      if (result.code === "conflict") return fail(request, reply, 409, "云端已有更新的版本，请先拉取合并", "Cloud has a newer version — pull and merge first");
      if (result.code === "too_large") return fail(request, reply, 413, "快照体积超限", "Snapshot too large");
      if (result.code === "capacity") {
        return fail(request, reply, 413,
          `云端容量已用满（${result.used}/${result.limit} 字节），请清理数据或升级 Pro`,
          `Cloud storage quota exceeded (${result.used}/${result.limit} bytes)`);
      }
      return fail(request, reply, 400, "同步文件格式不正确", "Invalid sync file format");
    }
    if (result.changed !== false) sseHub.broadcast(u.id, { event: "change", version: result.version, domain: "snapshot", ownerId: u.id });
    return ok(reply, { version: result.version });
  });

  app.get("/api/sync", async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await v1Auth(request, reply);
    if (!u) return reply;
    // 执行点 3：pull 同受权益门控（free 双 false → 403）
    if (!syncDomains(entitlementsOf(runtime, planKeyOf(db, runtime, u.id))).length) {
      return fail(request, reply, 403,
        "当前方案不含云同步权益，升级 Pro 解锁标签页与稍后读同步",
        "Cloud sync is not included in your plan; upgrade to Pro to enable tabs and read-later sync");
    }
    const ifVersion = parseInt(String(request.headers["if-moox-version"] ?? ""), 10) || 0;
    const result = syncPull(db, u.id, ifVersion);
    if (!result.ok) {
      if (result.code === "not_modified") {
        reply.header("X-Moox-Version", String(result.version));
        return reply.code(304).send();
      }
      return fail(request, reply, 404, "云端暂无备份数据", "No backup data in the cloud yet");
    }
    // 快照原文直出（客户端 mergeSnapshot 校验 format 字段；不包 errcode）
    reply.header("X-Moox-Version", String(result.version));
    reply.header("Deprecation", 'version="v1"');
    reply.header("Content-Type", "application/json; charset=utf-8");
    return reply.code(200).send(result.data);
  });
}

/** better-auth APIError → v1 {errcode, errmsg}（保状态码，文案给双语兜底） */
function authError(request: FastifyRequest, reply: FastifyReply, err: unknown, zhFallback: string, enFallback: string): FastifyReply {
  const status = err instanceof APIError && typeof err.statusCode === "number" ? err.statusCode : 500;
  const msg = err instanceof Error && err.message && status < 500 ? err.message : "";
  return fail(request, reply, status, msg || zhFallback, msg || enFallback);
}
