import Fastify, { type FastifyError } from "fastify";
import helmet from "@fastify/helmet";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { loadConfig, APP_VERSION } from "./config.js";
import { computeAssetVer } from "./lib/asset-ver.js";
import { openDb } from "./db/index.js";
import { createAuth } from "./auth/auth.js";
import { ensureAdminBootstrap } from "./auth/hooks.js";
import { createMailProvider } from "./services/mail.js";
import { RuntimeConfig, loadConfigFileLayer } from "./services/runtime-config.js";
import { initConfigSecret } from "./services/config-secret.js";
import { DisabledGateway, HyperswitchGateway, SandboxGateway, type PaymentGateway } from "./services/payments.js";
import { bootModeGate } from "./services/mode.js";
import { sseHub } from "./services/hub-instance.js";
import { registerOriginGuard } from "./plugins/origin-guard.js";
import { registerContentTypeGuard } from "./plugins/content-type.js";
import { AuthLimiters, registerGlobalRateLimit } from "./plugins/rate-limit.js";
import { registerHealthRoute } from "./routes/health.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerMeUsageRoute } from "./routes/me.js";
import { registerSubscriptionRoutes } from "./routes/subscription.js";
import { registerPayRoutes } from "./routes/pay.js";
import { registerAiRoutes } from "./routes/ai.js";
import { registerRlRoutes } from "./routes/rl.js";
import { registerEventsRoute } from "./routes/events.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerConsolePages } from "./routes/console.js";
import { registerSyncRoutes } from "./routes/sync.js";
import { startSyncGcTimer } from "./services/sync.js";
import { startRetentionGcTimer } from "./services/retention.js";
import { registerLegacyV1 } from "./routes/legacy-v1.js";
import { sendError } from "./lib/errors.js";

/**
 * Moox v5 服务端装配（02 §4.1）：config → fastify/logger → db+迁移 → better-auth → 安全基线
 * → 运行时配置 → 业务域路由 → Web 静态页 → listen。
 * S2：订阅订单/支付网关/AI 代理/SSE hub/管理台/快照同步/v1 兼容壳 全量接入。
 */

async function main(): Promise<void> {
  // 1. 配置（fail-fast：非法环境变量拒绝启动）
  const config = loadConfig();

  // 2. Fastify（pino 选项对象形式：类型自洽；脱敏 Authorization/Cookie；02 §3.8）
  const app = Fastify({
    logger: {
      level: config.isProd ? "info" : "debug",
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie"],
        censor: "[REDACTED]",
      },
      base: { svc: "moox-server", version: APP_VERSION },
    },
    bodyLimit: 2 * 1024 * 1024, // 与旧服务 2MB 兜底一致（快照上限受 config.syncMaxBytes 二次约束）
    // A-105：绝不布尔 true；仅信任 MOOX_TRUST_PROXY 配置的 IP/CIDR（默认 127.0.0.1,::1；空串=false 不信 XFF）
    trustProxy: config.trustProxy,
    // B42 静态资源版本化：/web/v-<stamp>/** 在路由匹配前重写回 /web/**（rewriteUrl 在
    // 路由之前执行——onRequest 钩子晚于路由，改 raw.url 对静态文件 404 无效，已实测）。
    // 部署戳在 HTML 入口注入（page()/serveWebFile），此处只做前缀剥离，与戳值解耦。
    rewriteUrl: (req) => {
      const m = /^\/web\/v-[^/]+(\/.*)$/.exec(req.url ?? "");
      return m ? `/web${m[1]}` : (req.url ?? "/");
    },
  });
  const logger = app.log;

  // 3. 数据库 + 启动迁移（幂等）
  const { db, sqlite } = openDb(config.dbPath);
  const migrationsFolder = resolveMigrationsFolder();
  mkdirSync(config.outboxDir, { recursive: true });
  migrate(db, { migrationsFolder });
  logger.info({ dbPath: config.dbPath }, "数据库就绪（WAL + busy_timeout 5s）");

  // 3.5 模式门控（需求：切换 production 自动销毁测试数据）：env=production 而 stamp=local 且存在
  //     用户域数据 → 启动即在单事务内清空（大字警告 + mode.change 审计），stamp 同步 production；
  //     必须先于运行时配置/路由装配执行，保证任何请求到达前完成口径切换。
  bootModeGate(db);

  // 4. 运行时配置三层（内置默认 ← config.json ← app_config 表；R9 起含 smtp 键，env 兜底）+ 支付网关
  initConfigSecret(config.authSecret);
  const runtime = new RuntimeConfig(db, config.aiUpstream, loadConfigFileLayer(process.cwd()), config.smtp);
  // 5. 邮件驱动（R9 接线：RuntimeMailProvider 每次发信按运行时配置选驱动——
  //    管理台保存 SMTP 即时生效；未配置 host 回落沙箱落盘驱动）+ better-auth + 管理员引导补授
  const mail = createMailProvider(config, logger, () => runtime.smtpConfig);
  // 改造 A 执行点 2：设备数权益在 better-auth session.create.before 钩子执行（需 runtime）
  const auth = createAuth(config, db, mail, ({ id }) => sseHub.closeBySession(id), runtime);
  const boot = ensureAdminBootstrap(db, config);
  if (boot.granted) logger.info({ email: boot.email }, "ADMIN_BOOTSTRAP_EMAIL 已补授 admin 角色");
  // 改造 B：支付驱动选择——sandbox=沙箱收银台闭环（payKind=cashier）；
  // hyperswitch=真实驱动（Apache-2.0 开源编排，托管收银页外跳 + webhook 验签，payKind=external）；
  // 配置不完整时保持实例（下单时 502 PAY_GATEWAY_UNAVAILABLE，不在启动期硬失败——便于先部署后配置）
  let gateway: PaymentGateway;
  if (config.payDriver === "hyperswitch") {
    const hs = new HyperswitchGateway(config.hyperswitch);
    gateway = hs;
    logger.info({ url: config.hyperswitch.url, profileConfigured: Boolean(config.hyperswitch.profileId), webhookConfigured: Boolean(config.hyperswitch.webhookSecret) }, "支付驱动 hyperswitch 已装配");
  } else if (config.payDriver === "sandbox") {
    gateway = new SandboxGateway();
  } else if (config.payDriver === "off") {
    // ADJ-02：off 显式装配 DisabledGateway（下单/结算拒绝 PAYMENT_DISABLED，绝不回落沙箱）
    gateway = new DisabledGateway();
    logger.info("支付驱动 off：支付显式关闭（装配 DisabledGateway，不签发任何沙箱票据）");
  } else {
    throw new Error(`未知支付驱动：${String(config.payDriver)}`);
  }

  // 6. 安全基线（02 §4.3）：helmet（CSP 禁内联脚本——S2 静态页全部外链 JS/CSS，P0-3 根治面之一）
  //    → CORS 白名单 → 全局限流 → Origin/Host 守卫 → Content-Type 守卫
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"], // 允许同源内嵌（控制台 #/chat iframe）；外站仍禁止
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: null, // 本机沙箱/反代 TLS 由部署方决定，不在应用层强跳
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "same-site" },
  });
  await app.register(cors, {
    origin: (origin, cb) => {
      // 非浏览器请求（无 Origin）放行；白名单命中回显 origin；否则不回显 ACAO（由 origin-guard 硬拒）
      if (!origin) return cb(null, true);
      if (config.trustedOrigins.includes(origin)) return cb(null, true);
      if (!config.isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
      return cb(null, false);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "X-Lang", "X-Sandbox-Token", "If-Moox-Version"],
    credentials: true,
    maxAge: 86400,
  });
  await registerGlobalRateLimit(app, logger, config.globalRateLimitMax);
  registerOriginGuard(app, config);
  registerContentTypeGuard(app);

  // 宽容 JSON 解析：空体（content-type: application/json 但 body 为空）按 {} 处理，
  // 避免 better-auth 空体 POST（sign-out 等）被 FST_ERR_CTP_EMPTY_JSON_BODY 拒掉。
  // 同时把原始字符串暂存 request.rawBody——改造 B 的 Hyperswitch webhook 验签要求
  // 对「原始序列化 body」做 HMAC-SHA512（重新序列化会因键序/空白差异验签失败）。
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const s = typeof body === "string" ? body : "";
    (req as unknown as { rawBody?: string }).rawBody = s;
    if (s.trim() === "") return done(null, {});
    try {
      done(null, JSON.parse(s) as unknown);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // 7. 路由（分层：route 协议/校验/鉴权 → service 业务/状态机 → db）
  registerHealthRoute(app, db, runtime, config.payDriver, () => sseHub.connectionCount, () => sseHub.sessionCount);
  // 限流桶全局单例（R1-security P1-2 收口）：v2 与 v1 必须共享同一批桶，否则旧路径
  // 用独立实例注册 → 计数互不可见 → v1 register 绕过注册限流（smoke 16.b 实测）
  const authLimiters = new AuthLimiters(config.otpResendCooldownSeconds);
  registerAuthRoutes(app, auth, authLimiters, db, runtime); // runtime：§3.17 注册域名门控读 signupDomains
  registerMeUsageRoute(app, auth, db, runtime);
  registerSubscriptionRoutes(app, { auth, db, runtime, gateway, baseUrl: config.baseUrl, isBeta: config.isBeta });
  registerPayRoutes(app, { auth, db, gateway, payDriver: config.payDriver });
  registerAiRoutes(app, { auth, db, runtime });
  registerRlRoutes(app, { auth, db, authSecret: config.authSecret, baseUrl: config.baseUrl });
  registerEventsRoute(app, { auth, db });
  registerAdminRoutes(app, { auth, db, runtime, config, mail });
  registerSyncRoutes(app, { auth, db, runtime, maxBytes: config.syncMaxBytes, retentionDays: config.syncRetentionDays });
  // batch-07 F-13：保留期 GC 由进程级定时器执行（不再挂在每个 push/pull 请求上）
  const syncGcTimer = startSyncGcTimer(db, config.syncRetentionDays);
  const retentionGcTimer = startRetentionGcTimer(db, config.auditRetentionDays, config.usageLogRetentionDays);
  registerLegacyV1(app, { auth, db, runtime, gateway, limiters: authLimiters, baseUrl: config.baseUrl, maxBytes: config.syncMaxBytes, isBeta: config.isBeta, legacyV1RetireAt: config.legacyV1RetireAt });

  // 8. Web 静态页（src/web；@fastify/static；CSP 已禁内联脚本——页面全部外链 JS/CSS）
  const webDir = resolveWebDir();
  const assetVer = computeAssetVer(webDir ?? ""); // webDir 缺失时退化为纯版本号戳
  if (webDir) {
    // B42 静态资源部署版本化：版本化 URL /web/v-<stamp>/** 由 rewriteUrl（工厂选项，
    // 路由前执行）重写回 /web/**——每次部署（任何 web 文件变更）生成新命名空间，
    // 浏览器侧历史缓存（含 max-age=NaN 时代永不重验的中毒条目，曾致控制台切语言
    // 后加载崩溃）对新 URL 整体失效；HTML 入口（page()/serveWebFile）恒 no-cache。
    await app.register(fastifyStatic, {
      root: webDir,
      prefix: "/web/",
      index: false,
      // 缓存策略：cacheControl:false 关闭底层 send 的自动 Cache-Control（maxAge:"0"
      // 会产出无效的 max-age=NaN 头，浏览器退化为无限启发式缓存，联调拿旧 JS），
      // 改由 setHeaders 显式设置——生产 1h 强缓存 / 开发 no-cache 协商缓存（改文件即生效）。
      cacheControl: false,
      setHeaders: (res) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", config.isProd ? "public, max-age=3600" : "no-cache");
      },
    });
    // 页面入口（显式路由；cashier 仅 sandbox 驱动注册——00 安全红线 1）
    // R11/D1：/ 由 registerConsolePages 按登录态重定向（admin→/console、普通用户→/account、未登录→/login）；
    // /console/* 服务端登录墙与 /login 公开页同在 registerConsolePages；
    // /admin 旧单页已删除 → 302 /console（05 §5.1：admin/index.html 不保留）。
    // 非 admin 访问 /console 由服务端托管壳页、前端 shell.js 渲染壳内 403 视图。

    // /status 独立页已下线（2026-11-28）：状态并入 /console#/status，公开健康检查走 /api/v2/health API
    // /ai 与 /ai/* 302 重定向到 /assistant（Web 助手页由 /assistant 承载），另提供 AI API
    if (config.payDriver === "sandbox") {
      app.get("/cashier/:orderId", async (_req, reply) => {
        return reply.type("text/html; charset=utf-8").send(createReadStreamSafe(join(webDir, "cashier/index.html")));
      });
    }
    logger.info({ webDir }, "Web 静态页已托管（/cashier；/admin→302 " + config.consolePath + "；/ 与 " + config.consolePath + "/* 走登录墙守卫）");
  } else {
    logger.warn("未找到 src/web 静态资源目录——Web 页面不可用（API 不受影响）");
  }

  // 8.5 控制台页面守卫（R11）：/login 公开 + /console/* 登录墙 + / D1 重定向
  //     （webDir 为 null 时占位页兜底，守卫语义不变）
  registerConsolePages(app, { auth, webDir, assetVer, consolePath: config.consolePath });

  // 9. 兜底：404 与错误统一 v2 协议（HTTP 状态码 + {error:{code,message}} + X-Lang）
  app.setNotFoundHandler((request, reply) => {
    sendError(request, reply, 404, "NOT_FOUND");
  });
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    const rawCode = typeof (error as { code?: unknown }).code === "string" ? String((error as { code?: unknown }).code) : "";
    const customCode = rawCode && !rawCode.startsWith("FST_") && /^[A-Z][A-Z0-9_]{2,64}$/.test(rawCode) && status < 500 ? rawCode : "";
    const code =
      customCode ||
      (status === 400 ? "BAD_REQUEST" :
      status === 401 ? "UNAUTHORIZED" :
      status === 403 ? "FORBIDDEN" :
      status === 404 ? "NOT_FOUND" :
      status === 413 ? "PAYLOAD_TOO_LARGE" : "INTERNAL");
    if (status >= 500) logger.error({ err: error, url: request.url }, "未处理异常");
    const lang = String(request.headers["x-lang"] ?? "").toLowerCase() === "en" ? "en" : "zh";
    // INTERNAL 不透传内部细节；其余（fastify 框架错误，如 JSON 解析失败）原样透传文案
    const message = code === "INTERNAL" ? (lang === "en" ? "Internal server error" : "服务内部错误") : error.message;
    return reply.header("X-Lang", lang).code(status).send({ error: { code, message } });
  });

  // 10. 监听
  await app.listen({ port: config.port, host: config.host });
  logger.info(`Moox v5 服务端已启动：http://${config.host}:${config.port}（/api/v2/health）`);

  // 11. graceful shutdown（SIGINT/SIGTERM：停收请求 → 关 DB）
  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, "收到退出信号，开始优雅停机");
    try {
      clearInterval(syncGcTimer);   // batch-07 F-13：停掉维护定时器
      retentionGcTimer.stop();      // N-117：停掉审计/AI 流水保留期 GC 定时器
      await app.close();
      sqlite.close();
      logger.info("已退出");
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "停机异常");
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

/** 读取文件为流（页面入口用；HTML 独立文件，不内嵌进代码——P0-3 工程化要求） */
function createReadStreamSafe(file: string): NodeJS.ReadableStream {
  return createReadStream(file);
}

/** 迁移目录解析：优先 cwd/migrations（npm script 场景），兜底 dist 相邻的 migrations */
function resolveMigrationsFolder(): string {
  const cwdPath = resolve("migrations");
  if (existsSync(cwdPath)) return cwdPath;
  const here = fileURLToPath(import.meta.url); // dist/index.js
  const sibling = resolve(here, "..", "..", "migrations");
  if (existsSync(sibling)) return sibling;
  return cwdPath;
}

/** Web 资源目录解析：cwd/src/web（dev/npm script）→ dist 相邻的 src/web（裸 node dist 跑法） */
function resolveWebDir(): string | null {
  const candidates = [
    resolve("src", "web"),
    (() => {
      const here = fileURLToPath(import.meta.url);
      return resolve(dirname(here), "..", "src", "web");
    })(),
  ];
  for (const dir of candidates) {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
    } catch {
      /* 尝试下一个 */
    }
  }
  return null;
}

main().catch((err: unknown) => {
  // 配置/迁移失败等启动期错误：直接裸输出并退出（logger 可能尚未建立）
  console.error("[moox-server] 启动失败:", err instanceof Error ? err.message : err);
  process.exit(1);
});
