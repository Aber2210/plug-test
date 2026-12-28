import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, bearer, emailOTP } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import * as authSchema from "../db/schema.js";
import { writeAudit } from "../services/audit.js";
import { checkDeviceLimit } from "../services/entitlements.js";
import type { MailProvider } from "../services/mail.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { adminBootstrapHook, anonAuditActor, cascadeDeleteUserData } from "./hooks.js";

/** N-107：生产无 SMTP 且未显式允许沙箱落盘时的发验证码端点集合（在 hooks.before 预检抛 503，避开 runInBackgroundOrAwait 吞错） */
export const OTP_SEND_HOOK_PATHS = new Set([
  "/email-otp/send-verification-otp",
  "/email-otp/request-password-reset",
  "/forget-password/email-otp",
  "/email-otp/request-email-change",
]);

/**
 * better-auth 实例（02 §3.1 结论）：
 * - drizzleAdapter + provider:"sqlite"（官方 issue #8256 注意点，显式声明）
 * - bearer()：插件端 Authorization: Bearer（01 §5.1，ADR-11）
 * - admin()：admin 角色（01 裁决 14：密钥门 → 角色化）
 * - emailOTP()：注册验证 + 找回两步验证码（ADR-2：安全问题域整体退役）
 * 安全版本历史（U-110 清理已完成 TODO 标签）：better-auth 2026-11-03 安全发布已于 2026-11-05 升级消化
 * （1.7.15 → 1.7.17，vendor 客户端 bundle 同步重建）。
 * auth-schema.ts 无 schema 变更；emailOTP 新增 disableSignUp:true（B40-product P1-1，
 * OTP 登录不隐式建号——emailOTP disableSignUp 双侧关断：发码侧不投递、验码侧 400 INVALID_OTP）。
 */
export function createAuth(
  config: AppConfig,
  db: Db,
  mail: MailProvider,
  /** 会话删除回调（S2 SSE 吊销联动主路径：sse-hub.closeBySession） */
  onSessionDeleted?: (session: { id: string; userId: string }) => void,
  /** 运行时配置（改造 A 执行点 2：设备数权益在 session.create.before 钩子执行） */
  runtime?: RuntimeConfig,
): ReturnType<typeof betterAuth> {
  const options: BetterAuthOptions = {
    appName: "Moox",
    baseURL: config.baseUrl || undefined,
    basePath: "/api/v2/auth",
    secret: config.authSecret,
    trustedOrigins: config.trustedOrigins,
    advanced: {
      // 非浏览器客户端鉴权策略（2026-11-10，CONTRACT §2.4）：CSRF 防护统一上收到
      // origin-guard 层（浏览器发起的 POST 恒带 Origin → 白名单硬管控；DNS rebinding 由
      // Host 校验覆盖）。关闭 better-auth 内部 CSRF 后，无 Origin 请求（curl/移动端/桌面端
      // 等 Bearer 客户端）可在 /api/v2/auth/** 畅通——登录/找回等凭据流仍受分级限流与
      // 域名管控约束。禁用是安全的：浏览器无法伪造「无 Origin 的跨站 POST」。
      disableCSRFCheck: true,
    },
    database: drizzleAdapter(db, { provider: "sqlite", schema: authSchema }),
    rateLimit: { enabled: false }, // 限流统一在 Fastify 层分级实施（plugins/rate-limit.ts），避免双重计数
    emailAndPassword: {
      enabled: true,
      // 注册即验证目标：未验证邮箱不能登录获得会话（01 P0-1 验收）
      requireEmailVerification: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      // 密码重置成功后吊销该账号全部会话（01 §5.1：找回成功 → 旧设备全失效）
      revokeSessionsOnPasswordReset: true,
    },
    emailVerification: {
      // 注册后自动发验证码（emailOTP override 下走 OTP 而非链接）
      sendOnSignUp: true,
      // 验证成功自动建立会话，插件端免二次输入
      autoSignInAfterVerification: true,
    },
    session: {
      // 30 天滑动过期（01 §5.1）：updateAge=1 天，每次活跃续期
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
    user: {
      deleteUser: {
        enabled: true, // POST /api/v2/auth/delete-user（密码确认）
        beforeDelete: async (u) => {
          await cascadeDeleteUserData(db, u.id, u.email);
        },
        afterDelete: async (u) => {
          // N-105：审计 actor 写不可逆哈希（不写明文邮箱）、ip 留空、detail 不含 email；审计行本身保留
          writeAudit(db, { action: "delete-user", actor: anonAuditActor(u.email), target: u.id, detail: "account deleted with cascade", ip: "" });
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          // 注册即待审批：新账号 role=pending，管理员放行后改 user（引导管理员由 after 钩子提权）
          before: async (user) => {
            const email = String((user as { email?: string }).email ?? "").toLowerCase();
            const role = email && email === config.adminBootstrapEmail
              ? "admin"
              : (config.autoApproveSignup ? "user" : "pending");
            return { data: { ...(user as Record<string, unknown>), role } };
          },
          after: adminBootstrapHook(db, config),
        },
      },
      session: {
        // S2 SSE 吊销联动（00 安全红线 / 02 P1-7）：会话行删除 → 立即关闭以其鉴权的 SSE 连接。
        // 覆盖：sign-out、revoke-session(s)、改密吊销其余、找回吊销全部、注销级联、admin 停用清会话。
        delete: {
          after: async (deleted) => {
            onSessionDeleted?.({ id: deleted.id, userId: deleted.userId });
          },
        },
        // 改造 A 执行点 2（设备数权益）：活跃会话数 ≥ entitlements.devices 时拒绝新会话。
        // - admin 角色豁免（运营账号不设限）；
        // - 同设备重登复用会话（客户端复用有效 token）不触发；旧会话仍在的重登按新设备计数。
        // - 抛 better-auth APIError → 403 平铺 {message, code:"DEVICE_LIMIT_EXCEEDED", kind:"plan"}
        //   （better-auth 原生错误形状，CONTRACT §1 表第二行；X-Lang 双语经钩子第二参 headers 判定）。
        create: {
          before: async (session, ctx) => {
            if (!runtime) return undefined; // 未接运行时配置（防御）：放行不改写
            const u = db.select().from(authSchema.user).where(eq(authSchema.user.id, session.userId)).get();
            if (!u) return undefined;
            const verdict = checkDeviceLimit(db, runtime, { id: u.id, role: (u as { role?: string | null }).role });
            if (!verdict.ok) {
              const lang = (ctx?.headers?.get("x-lang") ?? "").toLowerCase() === "en" ? "en" : "zh";
              const message = lang === "en"
                ? `Device limit reached for your plan (${verdict.active}/${verdict.devices}). Sign out a device or upgrade to Pro`
                : `当前方案设备数已达上限（${verdict.active}/${verdict.devices}），请先退出其他设备或升级 Pro`;
              throw new APIError("FORBIDDEN", {
                message,
                code: "DEVICE_LIMIT_EXCEEDED",
                kind: "plan",
              });
            }
            // 放行不改写会话行（better-auth before 钩子语义：void = 原样继续）
            return undefined;
          },
        },
      },
    },
    hooks: {
      // 密码策略（01 §5.1：≥8 位且同时含字母和数字；better-auth 仅支持长度，复杂度在此补齐）
      before: async (ctx) => {
        // 注：运行时上下文含 path（better-auth dispatch.mjs runBeforeHooks 展开 context 传入），
        // 但 1.7.15 的 TS 类型 MiddlewareInputContext 未声明该字段，这里做结构化窄化（非 any）。
        const path = (ctx as { path?: string }).path ?? "";
        // N-107 生产 SMTP fail-closed 预检：better-auth runInBackgroundOrAwait 会捕获并吞掉发信异常
        // （create-context.mjs:215-225），若只在 mail.sendVerificationOTP 抛错端点仍回 200 假成功。
        // 因此在 before 钩子（异常直接映射 HTTP 状态码，不经后台任务吞错）对发验证码端点预检：
        // prod 且无 SMTP host 且未设 MOOX_ALLOW_OUTBOX_MAIL=1 → 抛 APIError 503 SMTP_NOT_CONFIGURED（非 2xx）。
        if (OTP_SEND_HOOK_PATHS.has(path) && process.env.NODE_ENV === "production" && process.env.MOOX_ALLOW_OUTBOX_MAIL !== "1") {
          const smtpHost = String(runtime?.smtpConfig.host ?? config.smtp.host ?? "").trim();
          if (!smtpHost) {
            throw new APIError("SERVICE_UNAVAILABLE", {
              code: "SMTP_NOT_CONFIGURED",
              message: "SMTP 未配置，验证码邮件发送不可用（生产环境默认禁用沙箱 outbox 落盘）",
            });
          }
        }
        const paths = new Set(["/sign-up/email", "/change-password", "/email-otp/reset-password", "/reset-password"]);
        if (!paths.has(path)) return undefined;
        const pwd =
          strField(ctx.body, "password") ??
          strField(ctx.body, "newPassword");
        if (pwd !== undefined && !isStrongPassword(pwd)) {
          const en = ctx.headers?.get("x-lang")?.toLowerCase() === "en";
          throw new APIError("BAD_REQUEST", {
            message: en
              ? "Password must be at least 8 characters with letters and numbers"
              : "密码至少 8 位，且需同时包含字母和数字",
          });
        }
        return undefined;
      },
    },
    plugins: [
      bearer(),
      admin(),
      emailOTP({
        async sendVerificationOTP(params) {
          // docs 建议：不 await 发送以免时序侧信道——沙箱驱动是本地写盘，直接 await 保证 smoke 可读
          await mail.sendVerificationOTP(params);
        },
        otpLength: 6, // 01 §5.1：6 位数字
        expiresIn: 600, // 10 分钟有效
        overrideDefaultEmailVerification: true, // 邮箱验证走 OTP 而非链接
        // B40-product P1-1 决策（B40-code P1-1 采纳官方选项）：OTP 登录不隐式建号——
        // 未注册邮箱发码不投递（routes.mjs:103）、验码 400 INVALID_OTP（routes.mjs:398），
        // 账号创建只走注册页（密码口径 + registerPerIp 桶），枚举安全口径与发码侧一致
        disableSignUp: true,
      }),
    ],
  };
  return betterAuth(options);
}

/**
 * 设备数上限原子化（A-120）：单进程内按 key（用户 email）串行化「查活跃设备数 + 建会话」整段临界区。
 * 包装整个 sign-in / verify-email(autoSignIn) handler，使 session.create.before 的检查与随后的插入
 * 不会与另一并发登录交错双双通过；队列尾部完成后自动从 Map 清理（无常驻泄漏）。
 * 边界：进程内互斥，适配 README 单实例 SQLite 部署口径（多实例需 DB 触发器/外部锁）。
 */
const sessionIssueChains = new Map<string, Promise<unknown>>();

export function withSessionIssueLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionIssueChains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  sessionIssueChains.set(key, next);
  const cleanup = () => {
    if (sessionIssueChains.get(key) === next) sessionIssueChains.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

/** 密码策略：≥8 位且同时包含字母与数字（与旧契约 js/auth.js validPassword 对齐） */
export function isStrongPassword(p: string): boolean {
  return p.length >= 8 && /[a-zA-Z]/.test(p) && /\d/.test(p);
}

/** 从 unknown 请求体安全取字符串字段（better-auth hooks 的 body 类型较宽，此处收窄） */
function strField(body: unknown, key: string): string | undefined {
  if (body != null && typeof body === "object" && key in body) {
    const v = (body as Record<string, unknown>)[key];
    if (typeof v === "string") return v;
  }
  return undefined;
}
