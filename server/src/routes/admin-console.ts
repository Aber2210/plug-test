import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Auth } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { aiUsage, auditLogs, orders, session, subscriptions, user } from "../db/schema.js";
import { sendError } from "../lib/errors.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { APP_VERSION, type AppConfig } from "../config.js";
import type { RuntimeMailProvider } from "../services/mail.js";
import { requireAdmin, requireStaff, sseHub } from "../services/hub-instance.js";
import { writeAudit } from "../services/audit.js";
import { orderView } from "../services/payments.js";
import { localToday } from "../lib/date.js";
import { buildModelsRequest, parseModelsResponse } from "../services/ai-protocols.js";
import {
  aiChannelCount,
  aiChannelReady,
  channelView,
  createChannel,
  createPrompt,
  deleteChannel,
  deletePrompt,
  getChannel,
  listChannels,
  listPrompts,
  normalizeModelsInput,
  promptView,
  saveChannelModels,
  updateChannel,
  updatePrompt,
  usageAggregate,
} from "../services/channels.js";
import type { AiDownstreamEntry } from "../services/runtime-config.js";
import {
  PURGE_CONFIRM,
  auditModeChange,
  effectiveMode,
  envMode,
  modeWarnings,
  purgeUserData,
  readModeStamp,
  setModeStamp,
  userDataOverview,
} from "../services/mode.js";

/**
 * 控制台指标与邮件域（05 §4 差距清单 R1/R2/R8/R9；05 §2.1 总览 / §2.6 邮件）：
 * - GET  /api/v2/admin/metrics/overview    总览聚合（健康卡/计数卡/最近订单/最近审计 + mode/warnings）
 * - GET  /api/v2/admin/metrics/ai-usage    AI 用量趋势 + 当日用户 Top N（数据源 ai_usage）
 * - GET  /api/v2/admin/subscriptions/stats 订单/订阅统计卡
 * - GET/PUT /api/v2/admin/mail + POST /api/v2/admin/mail/test   SMTP 配置读写与真实发信测试
 * - GET/POST /api/v2/admin/mode            模式门控（概况/切换；local→production 单事务销毁用户域数据）
 * 安全红线：响应不含任何密钥（aiUpstream.key / smtp.pass / authSecret 只回形态）；
 * 全部走 requireAdmin（admin 角色 cookie/Bearer 双通道）；写操作落审计 admin.config / mode.change。
 */

/** 与 auth.ts（better-auth session.expiresIn=30d）同源的会话策略常量（05 §3 表 #21，只读展示） */
const SESSION_DAYS = 30;

/** zod 校验失败 → 400 BAD_REQUEST（返回 null 时调用方直接 return reply） */
function parseWith<T>(request: FastifyRequest, reply: FastifyReply, schema: z.ZodType<T>, data: unknown): T | null {
  const r = schema.safeParse(data);
  if (!r.success) {
    sendError(request, reply, 400, "BAD_REQUEST", { zh: "参数校验失败", en: "Invalid parameters" });
    return null;
  }
  return r.data;
}

/** 本地日期键 YYYY-MM-DD（与 lib/date.ts localToday 同口径，支持按天回退） */
function localDateKey(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** 本地当日零点（ms） */
function startOfLocalDay(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function registerAdminConsoleRoutes(app: FastifyInstance, deps: {
  auth: Auth;
  db: Db;
  runtime: RuntimeConfig;
  config: AppConfig;
  mail: RuntimeMailProvider;
}): void {
  const { auth, db, runtime, config, mail } = deps;

  // ---- R1 总览聚合（健康卡 + 计数卡 + 最近订单/审计；复用 /api/v2/health 口径，不新查敏感值） ----
  app.get("/api/v2/admin/metrics/overview", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const now = Date.now();
    const today = localToday(now);
    const startToday = startOfLocalDay(now);

    // DB 形态（与 health.ts 同实现）：select 1 + pragma journal_mode
    let dbOk = true;
    let dbWal = "unknown";
    try {
      db.run(sql`select 1`);
      const row = db.all<{ journal_mode?: string }>(sql`pragma journal_mode`) as { journal_mode?: string }[];
      dbWal = row[0]?.journal_mode ?? "unknown";
    } catch {
      dbOk = false;
    }

    const usersTotal = db.select({ n: sql<number>`count(*)` }).from(user).get();
    const usersToday = db.select({ n: sql<number>`count(*)` }).from(user).where(sql`${user.createdAt} >= ${startToday}`).get();
    const sessionsTotal = db.select({ n: sql<number>`count(*)` }).from(session).get();
    const ordersTotal = db.select({ n: sql<number>`count(*)` }).from(orders).get();
    const byStatus = db
      .select({ status: orders.status, n: sql<number>`count(*)` })
      .from(orders)
      .groupBy(orders.status)
      .all();
    const ordersByStatus: Record<string, number> = { pending: 0, paid: 0, closed: 0, expired: 0 };
    for (const r of byStatus) ordersByStatus[r.status] = Number(r.n);
    const subsActive = db.select({ n: sql<number>`count(*)` }).from(subscriptions).where(sql`${subscriptions.periodEnd} > ${now}`).get();
    const usageRows = db.select().from(aiUsage).where(eq(aiUsage.date, today)).all();

    // 最近 10 笔订单（含邮箱/备注，口径同 R7）
    const recentOrderRows = db
      .select()
      .from(orders)
      .leftJoin(user, eq(user.id, orders.userId))
      .orderBy(desc(orders.createdAt))
      .limit(10)
      .all();
    // 最近 10 条审计（口径同 R10）
    const recentAuditRows = db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(10).all();

    // 模式门控（需求）：overview 携带生效模式与生产警示（与 /api/v2/health 同口径；
    // AI 配置完整化追加 ai-no-channel 警示：production 且无任何可用出口）
    const mode = effectiveMode(db);

    return reply.send({
      mode,
      warnings: modeWarnings(mode, config.payDriver, runtime.smtpConfigured, aiChannelReady(db, runtime)),
      health: {
        status: dbOk ? "ok" : "degraded",
        version: APP_VERSION,
        node: process.version,
        uptimeSec: Math.floor(process.uptime()),
        dbWal,
        sseConnections: sseHub.size,
      },
      pay: { driver: config.payDriver, channels: runtime.payChannels },
      // 上游只回形态：是否配置 + 旧模型白名单 + 通道数 + 档位映射（key/base 绝不出现）
      ai: {
        upstreamConfigured: Boolean(runtime.aiUpstream.base && runtime.aiUpstream.key),
        models: runtime.aiModels,
        channelCount: aiChannelCount(db),
        planModels: runtime.aiPlanModels ?? {},
      },
      // 安全页只读卡（05 §3 表 #1-11；密钥只回「已配置」形态）
      runtime: {
        webOrigins: config.webOrigins,
        extensionIds: config.extensionIds,
        baseUrl: config.baseUrl,
        authSecretConfigured: Boolean(config.authSecret),
        adminBootstrapEmail: config.adminBootstrapEmail,
        globalRateLimitMax: config.globalRateLimitMax,
        otpCooldownSec: config.otpResendCooldownSeconds,
        syncMaxBytes: config.syncMaxBytes,
        syncRetentionDays: config.syncRetentionDays,
        sessionDays: SESSION_DAYS,
      },
      counters: {
        users: Number(usersTotal?.n ?? 0),
        usersToday: Number(usersToday?.n ?? 0),
        sessions: Number(sessionsTotal?.n ?? 0),
        orders: Number(ordersTotal?.n ?? 0),
        ordersByStatus,
        subsActive: Number(subsActive?.n ?? 0),
        aiCallsToday: usageRows.reduce((n, u) => n + u.used, 0),
      },
      recentOrders: recentOrderRows.map((r) => ({
        ...orderView(r.orders),
        email: r.user?.email ?? (r.orders.userId ? "(已注销)" : ""),
        note: r.orders.note,
      })),
      recentAudits: recentAuditRows,
    });
  });

  // ---- R2 AI 用量趋势 + 当日 Top N（数据源 ai_usage；缺日补 0；days>60 钳制） ----
  const AiUsageQuery = z.object({
    days: z.coerce.number().int().min(1).default(14),
    limit: z.coerce.number().int().min(1).default(10),
  });

  app.get("/api/v2/admin/metrics/ai-usage", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const q = parseWith(request, reply, AiUsageQuery, request.query ?? {});
    if (!q) return reply;
    const days = Math.min(60, q.days);
    const limit = Math.min(50, q.limit);

    const now = Date.now();
    const todayKey = localToday(now);
    // 近 N 日本地日期键（含今日，升序）
    const keys: string[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      keys.push(localDateKey(d));
    }
    const fromKey = keys[0] ?? todayKey;

    const agg = db
      .select({
        date: aiUsage.date,
        calls: sql<number>`SUM(${aiUsage.used})`,
        accounts: sql<number>`count(*)`,
      })
      .from(aiUsage)
      .where(sql`${aiUsage.date} >= ${fromKey}`)
      .groupBy(aiUsage.date)
      .all();
    const byDate = new Map(agg.map((r) => [r.date, r]));
    const series = keys.map((date) => ({
      date,
      calls: Number(byDate.get(date)?.calls ?? 0),
      accounts: Number(byDate.get(date)?.accounts ?? 0),
    }));

    // 当日用户 Top N（JOIN user 取邮箱；0 用量用户不入榜）
    const top = db
      .select({ userId: aiUsage.userId, email: user.email, used: aiUsage.used })
      .from(aiUsage)
      .leftJoin(user, eq(user.id, aiUsage.userId))
      .where(eq(aiUsage.date, todayKey))
      .orderBy(desc(aiUsage.used))
      .limit(limit)
      .all();

    return reply.send({
      days,
      range: { from: fromKey, to: todayKey },
      series,
      top: top.map((r) => ({ userId: r.userId, email: r.email ?? "", used: r.used })),
    });
  });

  // ---- R8 订单/订阅统计卡（订单页 A 区 + 总览 C 区） ----
  app.get("/api/v2/admin/subscriptions/stats", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const now = Date.now();
    const startToday = startOfLocalDay(now);

    // 单趟聚合：今日订单数 / pending 数 / 今日收入（分，按 paidAt 落今日）
    const ordersAgg = db
      .select({
        today: sql<number>`SUM(CASE WHEN ${orders.createdAt} >= ${startToday} THEN 1 ELSE 0 END)`,
        pending: sql<number>`SUM(CASE WHEN ${orders.status} = 'pending' THEN 1 ELSE 0 END)`,
        paidCentsToday: sql<number>`SUM(CASE WHEN ${orders.status} = 'paid' AND ${orders.paidAt} IS NOT NULL AND ${orders.paidAt} >= ${startToday} THEN ${orders.amountCents} ELSE 0 END)`,
      })
      .from(orders)
      .get();

    const subRows = db.select().from(subscriptions).all();
    const activeTotal = subRows.filter((s) => s.periodEnd > now).length;
    const expired = subRows.filter((s) => s.periodEnd > 0 && s.periodEnd <= now).length;
    // 各档人数（用户口径）：无订阅行/未知档 → free；只统计运行时方案键
    const planCounts = db
      .select({ plan: sql<string>`COALESCE(${subscriptions.plan}, 'free')`, n: sql<number>`count(*)` })
      .from(user)
      .leftJoin(subscriptions, eq(subscriptions.userId, user.id))
      .groupBy(sql`COALESCE(${subscriptions.plan}, 'free')`)
      .all();
    const byPlan: Record<string, number> = {};
    for (const k of Object.keys(runtime.plans)) byPlan[k] = 0;
    for (const r of planCounts) {
      const key = runtime.plans[r.plan] ? r.plan : "free";
      byPlan[key] = (byPlan[key] ?? 0) + Number(r.n);
    }

    // 权益维度（改造 A）：各档生效权益快照 + 按在册人数加权的全站权益总量（运营概览用）
    const entitlements: Record<string, unknown> = {};
    let totals = { aiSummariesDaily: 0, devices: 0, capacityBytes: 0 };
    for (const [k, p] of Object.entries(runtime.plans)) {
      entitlements[k] = p.entitlements;
      const n = byPlan[k] ?? 0;
      totals = {
        aiSummariesDaily: totals.aiSummariesDaily + p.entitlements.aiSummariesDaily * n,
        devices: totals.devices + p.entitlements.devices * n,
        capacityBytes: totals.capacityBytes + p.entitlements.capacityBytes * n,
      };
    }

    return reply.send({
      orders: {
        today: Number(ordersAgg?.today ?? 0),
        pending: Number(ordersAgg?.pending ?? 0),
        paidCentsToday: Number(ordersAgg?.paidCentsToday ?? 0),
      },
      subs: { activeTotal, expired, byPlan },
      entitlements: { byPlan: entitlements, totals },
    });
  });

  // ---- R9 SMTP 配置读写（app_config 键 smtp；pass 只写不回显） ----
  app.get("/api/v2/admin/mail", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const cfg = runtime.smtpConfig;
    const configured = runtime.smtpConfigured;
    // 摘要形态：host/port/secure/user/from 可回显；pass 绝不出现（含键名）——驱动状态横幅数据源
    return reply.send({
      driver: configured ? "smtp" : "sandbox",
      configured,
      smtp: {
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        user: cfg.user,
        from: cfg.from,
        configured,
      },
    });
  });

  const MailPutSchema = z.object({
    host: z.string().max(255),
    port: z.coerce.number().int().min(1).max(65535).default(587),
    secure: z.boolean().default(false),
    user: z.string().max(255).default(""),
    /** 只写：空串/缺省 = 保留旧值（与 aiUpstream.key「留空=不变」同语义） */
    pass: z.string().max(255).default(""),
    from: z.string().max(255).default(""),
  });

  app.put("/api/v2/admin/mail", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const body = parseWith(request, reply, MailPutSchema, request.body ?? {});
    if (!body) return reply;
    runtime.setAdminPatch({ smtp: body });
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      detail: JSON.stringify({ keys: ["smtp"] }), // 只记键名；host 可记，pass 绝不入审计
      ip: request.ip,
    });
    return reply.send({ saved: true, keys: ["smtp"] });
  });

  // ---- R9 发送测试（真实发一封；未配置 400 / 发送失败 502 SMTP_TEST_FAILED） ----
  const MailTestSchema = z.object({ to: z.email() });

  app.post("/api/v2/admin/mail/test", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const body = parseWith(request, reply, MailTestSchema, request.body ?? {});
    if (!body) return reply;
    if (!runtime.smtpConfigured) {
      return sendError(request, reply, 400, "SMTP_NOT_CONFIGURED", {
        zh: "SMTP 未配置，无法发送测试邮件",
        en: "SMTP is not configured; cannot send test mail",
      });
    }
    try {
      await mail.sendTestMail(body.to);
    } catch (err) {
      // 502 上游（SMTP 服务器）失败：透传 nodemailer 错误文案（不含凭据），就地展示
      const detail = err instanceof Error ? err.message : String(err);
      return sendError(request, reply, 502, "SMTP_TEST_FAILED", {
        zh: `测试邮件发送失败：${detail}`,
        en: `SMTP test failed: ${detail}`,
      });
    }
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: body.to,
      detail: JSON.stringify({ op: "smtp.test" }),
      ip: request.ip,
    });
    return reply.send({ ok: true });
  });

  // ---- 模式门控（需求：local(on｜off) 门控，切换 production 自动销毁测试数据） ----
  // GET：当前生效模式 + 可销毁数据概况（确认框数据源）+ 生产警示。
  const ModePostSchema = z.object({
    mode: z.enum(["local", "production"]),
    /** 双向切换均须逐字 "PURGE"（local→production 执行销毁；production→local 不销毁仅防误触）；错误值一律 400 */
    confirm: z.string().max(32).optional(),
  });

  app.get("/api/v2/admin/mode", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const env = envMode();
    const mode = effectiveMode(db);
    return reply.send({
      mode,
      /** 持久 stamp（可能 ≠ mode：env 显式覆盖时生效模式以 env 为准） */
      stamp: readModeStamp(db) ?? "local",
      /** env 已显式设置 MOOX_MODE：运行时切换锁定（改 env 需重启） */
      envOverride: env.explicit,
      payDriver: config.payDriver,
      smtpConfigured: runtime.smtpConfigured,
      warnings: modeWarnings(mode, config.payDriver, runtime.smtpConfigured, aiChannelReady(db, runtime)),
      /** 可销毁的用户域数据概况（各表行数；确认框/切换前对照用） */
      purgeable: userDataOverview(db),
    });
  });

  app.post("/api/v2/admin/mode", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const body = parseWith(request, reply, ModePostSchema, request.body ?? {});
    if (!body) return reply;
    // env 显式设置 MOOX_MODE 时运行时切换失去意义（env 优先级更高）：409 锁定，提示改 env
    if (envMode().explicit) {
      return sendError(request, reply, 409, "MODE_ENV_LOCKED", {
        zh: "MOOX_MODE 环境变量已显式设置，运行时切换锁定；请修改 env 后重启",
        en: "MOOX_MODE env is set explicitly; runtime switching is locked — change the env and restart",
      });
    }
    const current = effectiveMode(db);
    // 幂等保护：目标与当前一致 → 原样返回不执行（已 production 时重复 POST 绝不销毁真实数据）
    if (body.mode === current) {
      return reply.send({ ok: true, changed: false, mode: current, purged: null });
    }
    if (body.mode === "production") {
      // local→production：销毁动作必须显式确认（confirm 字面量逐字匹配，否则 400 不执行）
      if (body.confirm !== PURGE_CONFIRM) {
        return sendError(request, reply, 400, "MODE_CONFIRM_REQUIRED", {
          zh: `切换为生产模式将销毁用户域全部数据，需在 body.confirm 逐字提供 "${PURGE_CONFIRM}" 确认`,
          en: `Switching to production wipes all user-domain data; provide confirm:"${PURGE_CONFIRM}" verbatim`,
        });
      }
      // 单事务销毁 + 审计（mode.change+purge，事务内落库）+ stamp 置 production
      const purged = purgeUserData(db, { actor: admin.email, ip: request.ip, source: "console" });
      return reply.send({ ok: true, changed: true, mode: "production", purged });
    }
    // production→local：不销毁（数据保留为真实口径），但**同样要求逐字 confirm**——
    // R1-security P2-8（2026-11-04）：切回本地是「生产误操作恢复」的高危动作，双向往返都过
    // 确认模态防手滑（不销毁任何数据，仅提高误触门槛）。
    if (body.confirm !== PURGE_CONFIRM) {
      return sendError(request, reply, 400, "MODE_CONFIRM_REQUIRED", {
        zh: `从生产模式切回本地需在 body.confirm 逐字提供 "${PURGE_CONFIRM}" 确认（不销毁数据，防误触）`,
        en: `Switching back to local from production requires confirm:"${PURGE_CONFIRM}" verbatim (no data is wiped; typo-proof guard)`,
      });
    }
    setModeStamp(db, "local");
    auditModeChange(db, {
      actor: admin.email,
      ip: request.ip,
      target: "runtime",
      detail: { op: "switch", from: "production", to: "local", purged: null },
    });
    return reply.send({ ok: true, changed: true, mode: "local", purged: null });
  });

  // ---- AI 配置完整化（API 中转框架形态）：通道 CRUD / fetch-models / 提示词库 / 用量聚合 ----
  // 安全红线：通道 api_key 只写不回显——响应一律经 channelView（hasKey 形态），审计只记 op+id。

  /** 通道列表（含 aiPlanModels 现值：档位×模型矩阵编辑器同屏取数；空对象=未配置=全量） */
  app.get("/api/v2/admin/ai/channels", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    return reply.send({
      channels: listChannels(db).map(channelView),
      planModels: runtime.aiPlanModels ?? {},
    });
  });

  // ---- B43 下游模型映射（读侧单请求取全编辑所需：映射 + 通道视图 + 档位映射现值） ----
  // 写侧走 POST /api/v2/admin/config {aiDownstream}（setAdminPatch 归一：id 唯一/非空、
  // targets 去重、上限 200；审计 detail 只记键名 + 引用不存在通道的 target 数）。
  app.get("/api/v2/admin/ai/downstream", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const downstream: AiDownstreamEntry[] = runtime.aiDownstream ?? [];
    const channels = listChannels(db).map(channelView);
    // 软校验结果回显：引用了不存在/已删通道的 target 数（不阻断展示，仅警示——通道可能后续创建）
    const known = new Set(channels.map((c) => c.id));
    const unknownTargets = downstream.reduce(
      (n, e) => n + e.targets.filter((t) => !known.has(t.channelId)).length,
      0,
    );
    return reply.send({
      downstream,
      channels,
      planModels: runtime.aiPlanModels ?? {},
      unknownTargets,
    });
  });

  const ChannelCreateSchema = z.object({
    name: z.string().trim().min(1).max(100),
    protocol: z.enum(["openai", "anthropic", "gemini"]).default("openai"),
    baseUrl: z.string().trim().max(500).default(""),
    /** 只写：创建时为初始值；响应永不回显 */
    key: z.string().max(500).default(""),
    enabled: z.boolean().default(true),
    priority: z.coerce.number().int().min(0).max(1_000_000).default(100),
    /** 手录模型（R1-product P0-1）：[{id,label?}] 或字符串数组（"id" / "id|label"）；缺省 = 空 */
    models: z.array(z.union([z.string().max(300), z.object({ id: z.string().max(200), label: z.string().max(200).optional() })])).max(500).optional(),
  });
  // 更新 schema 不能复用 .partial()：create 侧的 .default() 会在 partial+undefined 入参时
  // 仍被应用（zod v4 语义），导致 PUT {enabled} 把 protocol/baseUrl/priority 重置回默认——
  // 这里显式全 optional、无 default：缺省键 = 不改动。
  const ChannelUpdateSchema = z.object({
    name: z.string().trim().min(1).max(100).optional(),
    protocol: z.enum(["openai", "anthropic", "gemini"]).optional(),
    baseUrl: z.string().trim().max(500).optional(),
    key: z.string().max(500).optional(),
    enabled: z.boolean().optional(),
    priority: z.coerce.number().int().min(0).max(1_000_000).optional(),
    /** 手录模型整表替换（与 fetch-models 同语义）；缺省 = 不改动 */
    models: z.array(z.union([z.string().max(300), z.object({ id: z.string().max(200), label: z.string().max(200).optional() })])).max(500).optional(),
  });

  app.post("/api/v2/admin/ai/channels", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const body = parseWith(request, reply, ChannelCreateSchema, request.body ?? {});
    if (!body) return reply;
    const row = createChannel(db, {
      name: body.name,
      protocol: body.protocol,
      baseUrl: body.baseUrl,
      apiKey: body.key.trim(),
      enabled: body.enabled,
      priority: body.priority,
      models: body.models != null ? normalizeModelsInput(body.models) : undefined,
    });
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: row.id,
      detail: JSON.stringify({ op: "ai.channel.create", protocol: row.protocol }), // 不含 key
      ip: request.ip,
    });
    return reply.code(201).send({ channel: channelView(row) });
  });

  app.put("/api/v2/admin/ai/channels/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const body = parseWith(request, reply, ChannelUpdateSchema, request.body ?? {});
    if (!body) return reply;
    const row = updateChannel(db, id, {
      name: body.name,
      protocol: body.protocol,
      baseUrl: body.baseUrl,
      // 「留空=不变」：key 空串/缺省均保留旧值（同 aiUpstream.key / smtp.pass 红线）
      apiKey: body.key?.trim() ?? "",
      enabled: body.enabled,
      priority: body.priority,
      // 手录模型：缺省 = 不改动；显式数组（含空数组）= 整表替换（归一去重，上限 200）
      models: body.models != null ? normalizeModelsInput(body.models) : undefined,
    });
    if (!row) return sendError(request, reply, 404, "NOT_FOUND");
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: id,
      detail: JSON.stringify({ op: "ai.channel.update" }),
      ip: request.ip,
    });
    return reply.send({ channel: channelView(row) });
  });

  app.delete("/api/v2/admin/ai/channels/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    if (!deleteChannel(db, id)) return sendError(request, reply, 404, "NOT_FOUND");
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: id,
      detail: JSON.stringify({ op: "ai.channel.delete" }),
      ip: request.ip,
    });
    return reply.send({ deleted: true });
  });

  /** fetch-models：按协议调上游模型列表归一 [{id,label?}] 并落 models_json；不可达 → 502 双语 */
  app.post("/api/v2/admin/ai/channels/:id/fetch-models", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const ch = getChannel(db, id);
    if (!ch) return sendError(request, reply, 404, "NOT_FOUND");
    if (!ch.baseUrl.trim()) {
      return sendError(request, reply, 400, "BAD_REQUEST", {
        zh: "通道未配置 Base URL，无法拉取模型",
        en: "Channel has no base URL; cannot fetch models",
      });
    }
    const req = buildModelsRequest({ protocol: ch.protocol as "openai" | "anthropic" | "gemini", baseUrl: ch.baseUrl, apiKey: ch.apiKey });
    const failFetch = (detail: string) => sendError(request, reply, 502, "AI_FETCH_FAILED", {
      zh: `上游模型列表拉取失败：${detail}`,
      en: `Failed to fetch models from upstream: ${detail}`,
    });
    let res: Response;
    try {
      res = await fetch(req.url, { headers: req.headers });
    } catch (err) {
      return failFetch(err instanceof Error ? err.message : "network error");
    }
    if (!res.ok) return failFetch(`HTTP ${res.status}`);
    const text = await res.text().catch(() => "");
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return failFetch("invalid JSON response");
    }
    const models = parseModelsResponse(ch.protocol as "openai" | "anthropic" | "gemini", json);
    const fetchedAt = Date.now();
    saveChannelModels(db, id, models, fetchedAt);
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: id,
      detail: JSON.stringify({ op: "ai.channel.fetch-models", count: models.length }), // 只记数量
      ip: request.ip,
    });
    return reply.send({ models, fetchedAt });
  });

  // ---- 提示词库 CRUD（用户侧只读端点 GET /api/v2/ai/prompts 仅返回 enabled） ----
  app.get("/api/v2/admin/ai/prompts", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    return reply.send({ prompts: listPrompts(db).map(promptView) });
  });

  const PromptSchema = z.object({
    title: z.string().trim().min(1).max(200),
    content: z.string().min(1).max(20_000),
    enabled: z.boolean().default(true),
    sort: z.coerce.number().int().min(0).max(1_000_000).default(0),
  });
  // 同 ChannelUpdateSchema：全 optional 无 default（缺省键 = 不改动，防 PUT 单键重置 enabled/sort）
  const PromptUpdateSchema = z.object({
    title: z.string().trim().min(1).max(200).optional(),
    content: z.string().min(1).max(20_000).optional(),
    enabled: z.boolean().optional(),
    sort: z.coerce.number().int().min(0).max(1_000_000).optional(),
  });

  app.post("/api/v2/admin/ai/prompts", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const body = parseWith(request, reply, PromptSchema, request.body ?? {});
    if (!body) return reply;
    const row = createPrompt(db, body);
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: row.id,
      detail: JSON.stringify({ op: "ai.prompt.create" }),
      ip: request.ip,
    });
    return reply.code(201).send({ prompt: promptView(row) });
  });

  app.put("/api/v2/admin/ai/prompts/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const body = parseWith(request, reply, PromptUpdateSchema, request.body ?? {});
    if (!body) return reply;
    const row = updatePrompt(db, id, body);
    if (!row) return sendError(request, reply, 404, "NOT_FOUND");
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: id,
      detail: JSON.stringify({ op: "ai.prompt.update" }),
      ip: request.ip,
    });
    return reply.send({ prompt: promptView(row) });
  });

  app.delete("/api/v2/admin/ai/prompts/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    if (!deletePrompt(db, id)) return sendError(request, reply, 404, "NOT_FOUND");
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      target: id,
      detail: JSON.stringify({ op: "ai.prompt.delete" }),
      ip: request.ip,
    });
    return reply.send({ deleted: true });
  });

  /** 用量聚合（按通道/模型/日 + 每用户代理调用数与会话数；days 1..90 钳制，缺省 14） */
  const AiLogUsageQuery = z.object({
    days: z.coerce.number().int().min(1).default(14),
  });

  app.get("/api/v2/admin/ai/usage", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const q = parseWith(request, reply, AiLogUsageQuery, request.query ?? {});
    if (!q) return reply;
    const days = Math.min(90, q.days);
    return reply.send(usageAggregate(db, days));
  });
}
