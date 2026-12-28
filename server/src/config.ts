import { dirname, join as pathJoin } from "node:path";
import { z } from "zod";

/**
 * 环境配置（02 §3.8 / ADR-12）：zod 校验 + fail-fast。
 * 由 Node 22 原生 `--env-file-if-exists=.env`（start/dev 脚本）注入，无 dotenv 依赖。
 * 非法配置直接抛错拒绝启动，杜绝带病运行。
 */

/** 逗号分隔字符串 → 去空白去空项数组 */
const csv = (s: string): string[] =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /** 监听地址；自托管/Docker 场景需 0.0.0.0 */
  MOOX_HOST: z.string().default("0.0.0.0"),
  /** SQLite 文件路径；目录不存在自动创建 */
  MOOX_DB_PATH: z.string().default("data/moox.db"),
  /** Web 域白名单（逗号分隔），Origin/Host 校验与 better-auth trustedOrigins 共用 */
  MOOX_ORIGIN: z.string().default(""),
  /** 扩展 id 白名单（逗号分隔），对应 chrome-extension://<id> */
  MOOX_EXTENSION_IDS: z.string().default(""),
  /** 管理台页面路径混淆（默认 /console；自托管可改为 /console-<随机串> 之类——
   *  改名后旧路径不注册 = 404。注意这是降低扫描噪音的模糊手段，鉴权仍靠 admin 会话） */
  MOOX_CONSOLE_PATH: z.string().regex(/^\/[\w\-./]{1,100}$/, "must start with / and use [\w-./] only").default("/console"),
  /** 生产环境对外 baseURL（better-auth 链接生成）；空则由 better-auth 从请求推断 */
  MOOX_BASE_URL: z.string().default(""),
  /** 该邮箱注册后自动授予 admin 角色；空则不引导 */
  ADMIN_BOOTSTRAP_EMAIL: z.string().default(""),
  /** better-auth 会话签名密钥：生产必须配置（缺失拒绝启动）；开发用内置占位值 */
  MOOX_AUTH_SECRET: z.string().default(""),
  // ---- SMTP（R9：env 作为运行时层兜底；管理台 app_config 优先） ----
  MOOX_SMTP_HOST: z.string().default(""),
  MOOX_SMTP_PORT: z.string().default(""),
  MOOX_SMTP_USER: z.string().default(""),
  MOOX_SMTP_PASS: z.string().default(""),
  MOOX_SMTP_FROM: z.string().default(""),
  /** 465 直连 SSL 置 true；587 STARTTLS 置 false（缺省 false） */
  MOOX_SMTP_SECURE: z.string().default(""),
  // ---- AI 上游（S2 消费；S1 仅读入） ----
  MOOX_AI_UPSTREAM_BASE: z.string().default(""),
  MOOX_AI_UPSTREAM_KEY: z.string().default(""),
  MOOX_AI_MODELS: z.string().default("moox-lite,moox-pro,moox-max"),
  /** 同一账号两次发码的最小间隔秒数（P0-1：1 分钟内第 2 次请求验证码 → 429） */
  /** 注册自动放行（默认 0=待管理员审批）。仅供 smoke/自托管内部实例使用；生产保持 0。 */
  MOOX_AUTO_APPROVE_SIGNUP: z.string().trim().default("0"),
  MOOX_OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().min(0).default(60),
  /** 全局限流阈值（次/分钟/IP；02 §4.3 默认 300，高并发联调/压测可调高） */
  MOOX_GLOBAL_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
  // ---- 支付（S2）----
  /** 支付驱动：sandbox = 沙箱收银台闭环（仅本地/测试默认；production 模式另受 MOOX_ALLOW_SANDBOX_PAY 门控）；
   *  hyperswitch = Hyperswitch 真实网关；off = 显式关闭支付（装配 DisabledGateway 拒付，绝不回落沙箱）。
   *  未知拼写 zod 直接 fail-fast 拒绝启动。 */
  MOOX_PAY_DRIVER: z.enum(["sandbox", "hyperswitch", "off"]).default("sandbox"),
  /** 生产模式允许沙箱支付显式授权开关：仅字面量 "1" 生效（P-104 fail-closed）。 */
  MOOX_ALLOW_SANDBOX_PAY: z.string().default(""),
  /** 受信反代 IP/CIDR 列表（逗号分隔），默认仅本机回环；空串 = false（不信任何代理，XFF 不生效）。
   *  绝不传布尔 true（A-105：trustProxy:true 会信任任意上游 XFF 伪造来源 IP）。 */
  MOOX_TRUST_PROXY: z.string().default("127.0.0.1,::1"),
  // ---- 支付 · Hyperswitch 驱动（driver=hyperswitch 时必配 URL/_API_KEY；_PROFILE_ID 建议配置） ----
  /** Hyperswitch 服务地址（如 https://app.hyperswitch.io 或自部署 integrations 服务） */
  MOOX_HYPERSWITCH_URL: z.string().trim().default(""),
  /** Hyperswitch API Key（控制中心 Developers → Keys 的 secret key；请求头 api-key） */
  MOOX_HYPERSWITCH_API_KEY: z.string().trim().default(""),
  /** Hyperswitch 业务 profile_id（多 profile 时必填；webhook 验签键 payment_response_hash_key 挂在 profile 上） */
  MOOX_HYPERSWITCH_PROFILE_ID: z.string().trim().default(""),
  /** Hyperswitch webhook 验签键（profile 的 payment_response_hash_key；未配置则 webhook 一律 401 拒绝） */
  MOOX_HYPERSWITCH_WEBHOOK_SECRET: z.string().default(""),
  /** Beta 门控（改造 B 语义更新）：置 1/true 时下单拦截**仅在 driver=sandbox** 生效（403 BETA_LOCKED）；
   *  driver=hyperswitch 即允许真实购买（README 支付段注明）。空串=未开启（一切照旧）。 */
  MOOX_BETA: z.string().default(""),
  /** v1 兼容层退役日期（ISO 日期，如 2026-11-24）。空串 = 不退役；到期后所有 v1 路由 410 + Sunset。
   *  灰度方式：测试环境先设，生产后设；回滚只需清空该值（无需发版）。 */
  MOOX_LEGACY_V1_RETIRE_AT: z.string().trim().default(""),
  // ---- 快照同步（S2）----
  /** 单账号快照体积上限（字节）；同时受全局 bodyLimit 2MB 约束 */
  MOOX_SYNC_MAX_BYTES: z.coerce.number().int().min(1024).max(2 * 1024 * 1024).default(2 * 1024 * 1024),
  /** 快照与墓碑的保留天数（超期 GC，与客户端 90 天墓碑 GC 对齐） */
  MOOX_SYNC_RETENTION_DAYS: z.coerce.number().int().min(7).default(90),
  /** N-117 审计日志 / AI 用量流水保留天数（0 = 关闭该项 GC） */
  MOOX_AUDIT_RETENTION_DAYS: z.coerce.number().int().min(0).default(180),
  MOOX_USAGE_LOG_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
  /** N-107 生产环境允许沙箱邮件落 outbox 的显式逃生门（仅字面量 "1" 生效） */
  MOOX_ALLOW_OUTBOX_MAIL: z.string().default(""),
  /** N-119 正式生产非回环 HTTPS 校验的显式测试豁免开关（仅字面量 "1" 生效） */
  MOOX_ALLOW_INSECURE_PROD_URL: z.string().default(""),
  // ---- 模式门控（需求：切换 production 自动销毁测试数据）----
  /** 运行模式：local=本地/测试口径；production=生产口径（切换时单事务清空用户域数据）。
   *  生效优先级：env 显式设置 > app_config 持久 stamp（services/mode.ts）> 默认 local；
   *  空串（.env 留空占位）视为未设置 → default local。 */
  MOOX_MODE: z.preprocess(
    (v) => (typeof v === "string" && !v.trim() ? undefined : v),
    z.enum(["local", "production"]).default("local"),
  ),
});

export type AppConfig = {
  port: number;
  host: string;
  isProd: boolean;
  dbPath: string;
  /** Web 域白名单（完整 origin） */
  webOrigins: string[];
  /** 白名单内各 origin 的 hostname（Host 头校验用） */
  webHosts: string[];
  /** 扩展 id 列表 */
  extensionIds: string[];
  /** 管理台页面路径（可混淆改名；默认 /console） */
  consolePath: string;
  /** better-auth trustedOrigins（Web 域 + 扩展来源） */
  trustedOrigins: string[];
  /** 对外 baseURL（可空） */
  baseUrl: string;
  adminBootstrapEmail: string;
  /** true = 注册即 user（跳过 pending 审批）；测试/内部部署用 */
  autoApproveSignup: boolean;
  /** better-auth 密钥；生产为空则 loadConfig 直接抛错 */
  authSecret: string;
  smtp: { host: string; port: number; secure: boolean; user: string; pass: string; from: string };
  aiUpstream: { base: string; key: string; models: string[] };
  /** /ai 与 /status 的访问白名单（邮箱，小写）；空数组=仅 admin */
  otpResendCooldownSeconds: number;
  /** 全局限流阈值（次/分钟/IP） */
  globalRateLimitMax: number;
  /** 支付驱动（sandbox = 沙箱闭环；hyperswitch = 真实驱动；off = 显式关闭支付） */
  payDriver: "sandbox" | "hyperswitch" | "off";
  /** Fastify trustProxy 入参：受信代理 IP/CIDR 数组，或 false（空串配置，不信任 XFF）；绝不布尔 true */
  trustProxy: string[] | false;
  /** MOOX_ALLOW_SANDBOX_PAY=1 显式允许生产模式沙箱支付 */
  allowSandboxPay: boolean;
  /** Hyperswitch 驱动配置（driver=hyperswitch 时消费；url/apiKey 只存服务端内存，绝不回显） */
  hyperswitch: { url: string; apiKey: string; profileId: string; webhookSecret: string };
  /** Beta 门控（MOOX_BETA）：下单拦截仅 driver=sandbox 时生效（见 config 注释） */
  isBeta: boolean;
  /** v1 兼容层退役日期（ISO，空串=不退役）；到期后 v1 路由统一 410 */
  legacyV1RetireAt: string;
  /** 快照同步单账号体积上限（字节） */
  syncMaxBytes: number;
  /** 快照保留天数（超期 GC） */
  syncRetentionDays: number;
  /** N-117 审计日志保留天数（0 = 关闭 GC，默认 180） */
  auditRetentionDays: number;
  /** N-117 AI 用量流水保留天数（0 = 关闭 GC，默认 90） */
  usageLogRetentionDays: number;
  /** outbox 落盘目录（沙箱邮件驱动）：与数据库同级的 data/outbox */
  outboxDir: string;
  /** 服务版本（健康检查用） */
  version: string;
  /** 运行模式 env 层取值（zod 枚举校验后；生效判定与 stamp 见 services/mode.ts） */
  mode: "local" | "production";
  /** env 是否显式设置了 MOOX_MODE（显式时优先级高于 app_config stamp，运行时切换锁定） */
  modeEnvExplicit: boolean;
};

/** 服务版本号（S2 里程碑） */
export const APP_VERSION = "5.0.0-s2";

/** 解析并校验环境变量；失败时抛出聚合错误（fail-fast） */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`环境变量校验失败，服务拒绝启动：\n${issues}`);
  }
  const e = parsed.data;

  const port = e.PORT;
  const webOrigins = csv(e.MOOX_ORIGIN);
  // 开发环境始终放行本机源（02 §4.3：开发放行 localhost/127.0.0.1）
  const devLocal = e.NODE_ENV !== "production"
    ? [`http://localhost:${port}`, `http://127.0.0.1:${port}`]
    : [];
  for (const o of devLocal) if (!webOrigins.includes(o)) webOrigins.push(o);

  const webHosts = [...new Set(webOrigins.map((o) => safeHostname(o)).filter((h): h is string => !!h))];
  const extensionIds = csv(e.MOOX_EXTENSION_IDS);
  const consolePath = e.MOOX_CONSOLE_PATH.endsWith("/") ? e.MOOX_CONSOLE_PATH.slice(0, -1) : e.MOOX_CONSOLE_PATH;
  const trustedOrigins = [...webOrigins, ...extensionIds.map((id) => `chrome-extension://${id}`)];

  const smtpPort = Number(e.MOOX_SMTP_PORT) || 0;
  const authSecret = e.MOOX_AUTH_SECRET;
  if (e.NODE_ENV === "production" && authSecret.length < 32) {
    throw new Error("环境变量校验失败，服务拒绝启动：\n  - MOOX_AUTH_SECRET: 生产环境必须配置 ≥32 位 better-auth 会话签名密钥");
  }
  // 模式门控：env 显式性判定（原始值去空白后为合法枚举即「显式」；非法值已被 EnvSchema fail-fast 拦截）
  const modeRaw = (env.MOOX_MODE ?? "").trim();

  // N-119 正式生产 HTTPS 启动校验（不 import mode.ts 避免循环依赖；直接按显式 MOOX_MODE=production 判定，
  // 不误伤 wp1-xff 等 NODE_ENV=production 但未显式设 MOOX_MODE 的实例）：
  // - 非回环 webOrigins（hostname 非 localhost/127.0.0.1/::1/[::1]）必须全部 https:；
  // - MOOX_BASE_URL 非空时非回环必须 https:；MOOX_BASE_URL 为空且存在非回环 webOrigins → 拒绝启动；
  // - 全回环测试实例（如 smoke wp1-prodsb）MOOX_BASE_URL 空或回环 http 均放行；
  // - 显式测试豁免 MOOX_ALLOW_INSECURE_PROD_URL=1 可跳过本校验。
  if (e.NODE_ENV === "production" && modeRaw === "production" && e.MOOX_ALLOW_INSECURE_PROD_URL !== "1") {
    const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
    const badOrigins: string[] = [];
    let hasNonLoopbackOrigin = false;
    for (const o of webOrigins) {
      let u: URL | null = null;
      try { u = new URL(o); } catch { u = null; }
      const host = u ? u.hostname.toLowerCase() : "";
      if (!u || !loopback.has(host)) {
        hasNonLoopbackOrigin = true;
        if (!u || u.protocol !== "https:") badOrigins.push(o);
      }
    }
    if (badOrigins.length) {
      throw new Error(
        `环境变量校验失败，服务拒绝启动：\n  - MOOX_ORIGIN: 正式生产（MOOX_MODE=production）非回环 Origin 必须使用 https:（非法项：${badOrigins.join(", ")}；测试豁免可设 MOOX_ALLOW_INSECURE_PROD_URL=1）`,
      );
    }
    const baseRaw = e.MOOX_BASE_URL.trim();
    if (baseRaw) {
      let bu: URL | null = null;
      try { bu = new URL(baseRaw); } catch { bu = null; }
      const host = bu ? bu.hostname.toLowerCase() : "";
      if (!bu || (!loopback.has(host) && bu.protocol !== "https:")) {
        throw new Error(
          `环境变量校验失败，服务拒绝启动：\n  - MOOX_BASE_URL: 正式生产（MOOX_MODE=production）非回环 MOOX_BASE_URL 必须使用 https:（当前为 ${baseRaw}；测试豁免可设 MOOX_ALLOW_INSECURE_PROD_URL=1）`,
        );
      }
    } else if (hasNonLoopbackOrigin) {
      throw new Error(
        "环境变量校验失败，服务拒绝启动：\n  - MOOX_BASE_URL: 正式生产（MOOX_MODE=production）存在非回环 MOOX_ORIGIN 时，MOOX_BASE_URL 必须配置为 https: 地址（或测试豁免 MOOX_ALLOW_INSECURE_PROD_URL=1）",
      );
    }
  }

  return {
    port,
    host: e.MOOX_HOST,
    isProd: e.NODE_ENV === "production",
    dbPath: e.MOOX_DB_PATH,
    webOrigins,
    webHosts,
    extensionIds,
    consolePath,
    trustedOrigins,
    baseUrl: e.MOOX_BASE_URL,
    adminBootstrapEmail: e.ADMIN_BOOTSTRAP_EMAIL.trim().toLowerCase(),
    autoApproveSignup: /^(1|true|yes)$/i.test(e.MOOX_AUTO_APPROVE_SIGNUP),
    authSecret: authSecret || "insecure-dev-secret-do-not-use-in-production",
    smtp: { host: e.MOOX_SMTP_HOST, port: smtpPort, secure: /^(1|true|yes)$/i.test(e.MOOX_SMTP_SECURE.trim()), user: e.MOOX_SMTP_USER, pass: e.MOOX_SMTP_PASS, from: e.MOOX_SMTP_FROM },
    aiUpstream: { base: e.MOOX_AI_UPSTREAM_BASE, key: e.MOOX_AI_UPSTREAM_KEY, models: csv(e.MOOX_AI_MODELS) },
    otpResendCooldownSeconds: e.MOOX_OTP_RESEND_COOLDOWN_SECONDS,
    globalRateLimitMax: e.MOOX_GLOBAL_RATE_LIMIT_MAX,
    payDriver: e.MOOX_PAY_DRIVER,
    trustProxy: e.MOOX_TRUST_PROXY.trim() === "" ? false : (csv(e.MOOX_TRUST_PROXY).length ? csv(e.MOOX_TRUST_PROXY) : false),
    allowSandboxPay: e.MOOX_ALLOW_SANDBOX_PAY.trim() === "1",
    hyperswitch: {
      url: e.MOOX_HYPERSWITCH_URL.replace(/\/$/, ""),
      apiKey: e.MOOX_HYPERSWITCH_API_KEY,
      profileId: e.MOOX_HYPERSWITCH_PROFILE_ID,
      webhookSecret: e.MOOX_HYPERSWITCH_WEBHOOK_SECRET,
    },
    isBeta: /^(1|true|yes)$/i.test(e.MOOX_BETA.trim()),
    legacyV1RetireAt: e.MOOX_LEGACY_V1_RETIRE_AT,
    syncMaxBytes: e.MOOX_SYNC_MAX_BYTES,
    syncRetentionDays: e.MOOX_SYNC_RETENTION_DAYS,
    auditRetentionDays: e.MOOX_AUDIT_RETENTION_DAYS,
    usageLogRetentionDays: e.MOOX_USAGE_LOG_RETENTION_DAYS,
    outboxDir: pathJoin(dirname(e.MOOX_DB_PATH), "outbox"),
    version: APP_VERSION,
    mode: e.MOOX_MODE,
    modeEnvExplicit: modeRaw === "local" || modeRaw === "production",
  };
}

/** 从 origin 提取 hostname（非法返回 null） */
function safeHostname(origin: string): string | null {
  try {
    return new URL(origin).hostname;
  } catch {
    return null;
  }
}
