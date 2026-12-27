import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { Auth } from "../lib/auth-types.js";
import { sendError } from "../lib/errors.js";
import { ipBucketKey, type AuthLimiters } from "../plugins/rate-limit.js";
import { withSessionIssueLock } from "../auth/auth.js";
import { writeAudit } from "../services/audit.js";
import type { Db } from "../db/index.js";
import { session } from "../db/schema.js";
import { and, eq } from "drizzle-orm";
import { signupDomainVerdict } from "../services/runtime-config.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { langOf } from "../lib/errors.js";

/**
 * better-auth 挂载（官方 Fastify 集成方式）：通配 /api/v2/auth/*，
 * 把 Fastify 已解析的请求转换为 Fetch API Request 交给 auth.handler，再把响应拷回。
 * 审计在本层按「端点 + 响应状态」落地（比 better-auth 内部 hook 更可靠：成功/失败都可见）。
 * 审计 detail 只含状态码与验证码类型，绝不写入密码/令牌/验证码本身。
 *
 * 会话令牌治理（R1-product P1-2，2026-11-04；00 §四红线 2「响应体不得出现会话令牌明文」）：
 * - GET /list-sessions 响应**剔除 token 原值**（保留 id/ip/ua/时间 + 服务端标注 current）；
 *   吊销句柄改用 sessionId（revoke-session 桥接接受 {id}，见下）；
 * - POST /revoke-session 兼容双参：body {id}（sessionId，归属本人校验后翻译为 token）
 *   或 {token}（better-auth 原生形态，兼容既有客户端）。
 */

/** 审计端点 → 动作映射（method + 端点路径，path 已去掉 /api/v2/auth 前缀） */
function auditActionFor(path: string, status: number, body: Record<string, unknown>): { action: "register" | "login" | "login-fail" | "otp-request" | "reset-otp-request" | "reset" | "change-password" | "delete-user" | "sessions-revoke"; target?: string } | null {
  const ok = status >= 200 && status < 300;
  switch (path) {
    case "/sign-up/email":
      return ok ? { action: "register", target: str(body, "email") } : null;
    case "/sign-in/email":
    case "/sign-in/email-otp":
      return ok ? { action: "login", target: str(body, "email") } : { action: "login-fail", target: str(body, "email") };
    case "/email-otp/send-verification-otp":
      if (!ok) return null;
      // 找回密码的验证码请求单独记 reset-otp-request；其余（注册验证/OTP 登录）记 otp-request
      return str(body, "type") === "forget-password"
        ? { action: "reset-otp-request", target: str(body, "email") }
        : { action: "otp-request", target: str(body, "email") };
    case "/email-otp/request-password-reset":
      return ok ? { action: "reset-otp-request", target: str(body, "email") } : null;
    case "/email-otp/reset-password":
    case "/reset-password":
      return ok ? { action: "reset", target: str(body, "email") } : null;
    case "/change-password":
      return ok ? { action: "change-password" } : null;
    case "/delete-user":
      return ok ? { action: "delete-user" } : null;
    case "/sign-out":
    case "/revoke-session":
    case "/revoke-sessions":
      return ok ? { action: "sessions-revoke" } : null;
    default:
      return null;
  }
}

function str(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  return typeof v === "string" ? v : undefined;
}

function pathnameOf(request: FastifyRequest): string {
  try {
    return new URL(request.url, "http://localhost").pathname;
  } catch {
    return request.url.split("?")[0] ?? request.url;
  }
}

export function registerAuthRoutes(
  app: FastifyInstance,
  auth: Auth,
  limiters: AuthLimiters,
  db: Db,
  /** §3.17 注册域名管控：读 signupDomains 生效配置（app_config 运行时层，即时生效） */
  runtime: RuntimeConfig,
): void {
  app.route({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
    url: "/api/v2/auth/*",
    async handler(request: FastifyRequest, reply: FastifyReply) {
      const path = pathnameOf(request).slice("/api/v2/auth".length);
      const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;

      // ---- better-auth 端点分级限流（02 §4.3）----
      const ip = request.ip;
      const email = str(body, "email");
      if (request.method === "POST") {
        // 登录限流同桶覆盖密码与 OTP 两种登录方式（CONTRACT §2.3/§3.16；防止 OTP 路径绕过登录限流）
        if (path === "/sign-in/email" || path === "/sign-in/email-otp") {
          const wait = limiters.loginPerIp.check(ipBucketKey("login:", ip));
          if (wait != null) return rateLimited(request, reply, wait, db, email);
        } else if (path === "/sign-up/email") {
          const wait = limiters.registerPerIp.check(ipBucketKey("register:", ip));
          if (wait != null) return rateLimited(request, reply, wait, db, email);
          // ---- §3.17 注册域名管控（门控位置：限流之后、better-auth 转发之前）----
          // 三模式 off/blacklist/whitelist，黑名单恒优先；归一（大小写/前导 @/trim）在配置侧完成。
          // 只拦注册：已存在账号的登录/OTP 登录走 /sign-in/* 路径，不受本门控影响。
          // 被拒：403 {error:{code:'DOMAIN_NOT_ALLOWED',kind:'signup',message 双语含域名}} + 审计 signup.blocked。
          if (email) {
            const sd = runtime.signupDomains;
            const verdict = signupDomainVerdict(sd, email);
            if (!verdict.allowed) {
              writeAudit(db, {
                action: "signup.blocked",
                actor: email,
                target: email,
                detail: JSON.stringify({ domain: verdict.domain, mode: sd.mode, rule: verdict.reason, endpoint: path }),
                ip,
              });
              // kind:'signup' 供客户端机器分支（同 ai.ts CAPACITY_EXCEEDED kind:'plan' 的手拼形状）
              const lang = langOf(request);
              return reply.header("X-Lang", lang).code(403).send({
                error: {
                  code: "DOMAIN_NOT_ALLOWED",
                  kind: "signup",
                  message: lang === "en"
                    ? `This email domain is not allowed to sign up: ${verdict.domain}`
                    : `该邮箱域名不允许注册：${verdict.domain}`,
                },
              });
            }
          }
        } else if (path === "/email-otp/send-verification-otp" || path === "/email-otp/request-password-reset") {
          // P-106：每桶单次 check（无重复双 check），桶自身原子扣减并带惰性 sweep + maxEntries 上界
          const perIp = limiters.otpPerIp.check(ipBucketKey("otp-ip:", ip));
          if (perIp != null) return rateLimited(request, reply, perIp, db, email);
          if (email) {
            // 发送冷却（P0-1：1 分钟内第 2 次 → 429）与 3/10min/账号 双桶
            const cooldown = limiters.otpResendCooldown.check(`otp-cd:${email.toLowerCase()}`);
            if (cooldown != null) return rateLimited(request, reply, cooldown, db, email);
            const perAcc = limiters.otpPerAccount.check(`otp-acc:${email.toLowerCase()}`);
            if (perAcc != null) return rateLimited(request, reply, perAcc, db, email);
          }
        }
      }

      // ---- 转换为 Fetch API Request（官方集成方式）----
      const url = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);
      const headers = fromNodeHeaders(request.headers);
      // 会话 IP 采集（UC-audit P2-3）：better-auth 1.7.17 从 x-forwarded-for 取客户端 IP，
      // 本地直连/socket 场景该头缺失 → session.ip_address 恒空。此处用 fastify 解析后的
      // request.ip（trustProxy 时 = 反代转发 IP）补写，真实 IP 语义不变。
      if (ip) headers.set("x-forwarded-for", ip);
      headers.delete("content-length");
      headers.delete("transfer-encoding");
      const hasBody = request.body !== undefined && request.body !== null;

      // revoke-session 双参桥接（令牌治理）：body {id:sessionId} → 翻译为 {token}（归属本人才翻译；
      // 查无此行/非本人 → 保持原 body 交给 better-auth 走 400 VALIDATION_ERROR，不泄露存在性）
      let outBody: unknown = request.body;
      if (request.method === "POST" && path === "/revoke-session") {
        const b = (request.body ?? {}) as Record<string, unknown>;
        const sid = typeof b.id === "string" ? b.id.trim() : "";
        if (sid && typeof b.token !== "string") {
          const cur = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
          const row = cur
            ? db.select().from(session).where(and(eq(session.id, sid), eq(session.userId, cur.user.id))).get()
            : undefined;
          if (row) outBody = { token: row.token };
        }
      }

      const req = new Request(url, {
        method: request.method,
        headers,
        ...(hasBody && request.method !== "GET" && request.method !== "HEAD"
          ? { body: JSON.stringify(outBody) }
          : {}),
      });

      // A-120：会话语签发放大（sign-in / OTP 验证自动登录）按 email 串行化「查活跃数 + 建会话」，
      // 与 auth.ts session.create.before 的 checkDeviceLimit（已过滤 expiresAt>now）配合杜绝并发超配。
      const response = email && (path === "/sign-in/email" || path === "/sign-in/email-otp" || path === "/email-otp/verify-email")
        ? await withSessionIssueLock(email.trim().toLowerCase(), () => auth.handler(req))
        : await auth.handler(req);

      // ---- list-sessions 令牌脱敏（令牌治理）：剔除 token 原值，服务端标注 current ----
      if (request.method === "GET" && path === "/list-sessions" && response.status === 200) {
        const raw = await response.text();
        let arr: unknown = null;
        try { arr = JSON.parse(raw); } catch { /* 非 JSON：原样透传 */ }
        if (Array.isArray(arr)) {
          const cur = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
          const currentId = cur?.session.id ?? "";
          const safe = arr.map((s) => {
            const o = (s ?? {}) as Record<string, unknown>;
            return {
              id: typeof o.id === "string" ? o.id : "",
              ipAddress: o.ipAddress ?? "",
              userAgent: o.userAgent ?? "",
              createdAt: o.createdAt ?? null,
              updatedAt: o.updatedAt ?? null,
              expiresAt: o.expiresAt ?? null,
              userId: o.userId ?? "",
              // 吊销句柄 = id（revoke-session body {id}）；current 由服务端标注（客户端无需比对 token）
              current: typeof o.id === "string" && o.id === currentId,
            };
          });
          // 头部照常拷回（set-cookie 可能多条；与主路径同规则），仅重写 body
          response.headers.forEach((value, key) => {
            if (key !== "set-cookie" && key !== "content-length") void reply.header(key, value);
          });
          const cookies = response.headers.getSetCookie();
          if (cookies.length > 0) reply.header("set-cookie", cookies.length === 1 ? cookies[0]! : cookies);
          return reply.code(200).send(JSON.stringify(safe));
        }
        return reply.code(response.status).send(raw);
      }

      // ---- 审计（成功与失败都可见；不记录任何敏感字段）----
      const audit = auditActionFor(path, response.status, body);
      if (audit) {
        writeAudit(db, {
          action: audit.action,
          actor: audit.target ?? "",
          target: audit.target ?? "",
          detail: JSON.stringify({ status: response.status, endpoint: path }),
          ip,
        });
      }

      // ---- 响应拷回（set-cookie 可能多条，逐条透传）----
      reply.code(response.status);
      response.headers.forEach((value, key) => {
        if (key !== "set-cookie") void reply.header(key, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) reply.header("set-cookie", cookies.length === 1 ? cookies[0]! : cookies);
      const text = await response.text();
      return reply.send(text || null);
    },
  });
}

function rateLimited(
  request: FastifyRequest,
  reply: FastifyReply,
  waitSec: number,
  db: Db,
  email: string | undefined,
): FastifyReply {
  writeAudit(db, {
    action: "rate-limited",
    actor: email ?? "",
    detail: JSON.stringify({ endpoint: pathnameOf(request), waitSec }),
    ip: request.ip,
  });
  reply.header("Retry-After", String(Math.max(1, waitSec)));
  return sendError(request, reply, 429, "RATE_LIMITED");
}
