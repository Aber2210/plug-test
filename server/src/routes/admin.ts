import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { aiUsage, auditLogs, orders, session, subscriptions, user } from "../db/schema.js";
import { sendError } from "../lib/errors.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { normalizeDomainList } from "../services/runtime-config.js";
import type { AppConfig } from "../config.js";
import type { RuntimeMailProvider } from "../services/mail.js";
import { requireAdmin, requireStaff } from "../services/hub-instance.js";
import { writeAudit } from "../services/audit.js";
import { settleOrder, orderView } from "../services/payments.js";
import { planKeyOf, usageOf } from "../services/entitlements.js";
import { listChannels, listEnabledChannels, parseModelsJson, listEnabledDownstream } from "../services/channels.js";
import { normalizeDownstream } from "../services/runtime-config.js";
import { localToday } from "../lib/date.js";
import { sseHub } from "../services/hub-instance.js";
import { registerAdminConsoleRoutes } from "./admin-console.js";

/**
 * 管理台 API（01 §5.4 六区 / 05 §4 差距清单 R4-R7/R10-R12 / 01 P0-6 密钥治理 / 01 P1-2 用户运营 + 审计）：
 * - 鉴权 = better-auth admin 角色（Web cookie 会话 + 插件 Bearer 双通道；无 X-Admin-Key，
 *   响应体不回显任何密钥 —— P0-3/裁决 14 根治面）；
 * - GET  /api/v2/admin/state      概览数据（过渡保留；控制台切换 R1-R8 后废弃）
 * - GET  /api/v2/admin/metrics/*  控制台指标（R1/R2/R8/R9 → routes/admin-console.ts）
 * - POST /api/v2/admin/config     运行时配置写入（features/plans/payChannels/aiModels/aiUpstream/aiDownstream/smtp/signupDomains，
 *   全部落审计 admin.config；aiUpstream.key / smtp.pass 留空=不变且绝不回显；
 *   signupDomains 走 runtime-config 归一管道——非法条目剔除并在审计 detail 记 dropped 数；
 *   aiDownstream（B43）整表替换语义——归一 id 唯一/上限 200，targets 引用不存在通道软校验计数入审计）
 * - GET  /api/v2/admin/users      用户分页筛选（R4：q/role/status/plan/page/pageSize）
 * - GET  /api/v2/admin/users/:id  用户详情（R5：资料+订阅+设备会话）
 * - POST /api/v2/admin/users/:id/{ban|unban|plan|revoke-sessions}   用户运营
 * - GET  /api/v2/admin/orders     订单分页筛选（R7：status/channel/q/page/pageSize）
 * - POST /api/v2/admin/orders/:id/settle {note}   手动补单（幂等走同一 settleOrder 状态机）
 * - GET  /api/v2/admin/audit      审计分页筛选（R10：action/actor/ip/from/to/page/pageSize）
 */

// ---- 通用工具（新端点共用；zod 入参校验 + SQLite LIKE 转义） ----

/** LIKE 通配转义（% _ \ → 字面量；ESCAPE 子句以绑定参数传单字符 '\'，避免 SQL 文本引号歧义） */
const LIKE_ESC = "\\";
function likePat(kw: string): string {
  return `%${kw.replace(/[\\%_]/g, (m) => LIKE_ESC + m)}%`;
}

/** zod 校验失败 → 400 BAD_REQUEST（v2 错误协议；返回 null 时调用方直接 return reply） */
function parseWith<T>(request: FastifyRequest, reply: FastifyReply, schema: z.ZodType<T>, data: unknown): T | null {
  const r = schema.safeParse(data);
  if (!r.success) {
    sendError(request, reply, 400, "BAD_REQUEST", { zh: "参数校验失败", en: "Invalid parameters" });
    return null;
  }
  return r.data;
}

/** 分页入参（R4/R7/R10 共用；page≥1、pageSize≤100） */
const PagingSchema = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
};

export function registerAdminRoutes(app: FastifyInstance, deps: {
  auth: Auth;
  db: Db;
  runtime: RuntimeConfig;
  config: AppConfig;
  mail: RuntimeMailProvider;
}): void {
  const { auth, db, runtime, config, mail } = deps;

  // ---- 状态（六区共用数据源；无任何密钥字段） ----
  app.get("/api/v2/admin/state", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;

    const today = localToday();
    const users = db.select().from(user).all() as MooxUserFields[];
    const subRows = db.select().from(subscriptions).all();
    const subByUser = new Map(subRows.map((s) => [s.userId, s]));
    const usageRows = db.select().from(aiUsage).where(eq(aiUsage.date, today)).all();
    const usageByUser = new Map(usageRows.map((u) => [u.userId, u.used]));
    const sessionCount = db.select({ id: session.id }).from(session).all().length;

    const accounts = users
      .map((u) => {
        const sub = subByUser.get(u.id);
        const periodEnd = sub?.periodEnd ?? 0;
        return {
          id: u.id,
          email: u.email,
          // 生效档（planKeyOf 单一口径：未知档/已过期 → free；status 列另标 expired）
          plan: planKeyOf(db, runtime, u.id),
          status: u.banned === true ? "banned" : !periodEnd || periodEnd > Date.now() ? "active" : "expired",
          banned: u.banned === true,
          banReason: u.banReason ?? "",
          role: u.role ?? "user",
          created: new Date(u.createdAt ?? 0).getTime(),
          periodEnd,
          aiUsed: usageByUser.get(u.id) ?? 0,
        };
      })
      .sort((a, b) => b.created - a.created);

    const orderRows = db.select().from(orders).orderBy(desc(orders.createdAt)).limit(50).all();
    const ordersView = orderRows.map((o) => {
      const owner = users.find((u) => u.id === o.userId);
      return {
        ...orderView(o),
        email: owner?.email ?? (o.userId ? "(已注销)" : ""),
        note: o.note,
      };
    });

    const aiCallsToday = usageRows.reduce((n, u) => n + u.used, 0);
    return reply.send({
      // 安全红线：响应不含任何密钥（adminKey 已随角色化退出；aiUpstream 只回形态）
      features: runtime.featuresOverride,
      payChannels: runtime.payChannels,
      plans: runtime.plans,
      aiModels: runtime.aiModels,
      aiUpstream: { base: runtime.aiUpstream.base, hasKey: Boolean(runtime.aiUpstream.key) },
      // §3.17 注册域名管控（features.js 管控卡读端点）：归一后形状 {mode,blacklist,whitelist}
      signupDomains: runtime.signupDomains,
      // UI1 登录页「说明」配置（features.js 管控卡读端点）：{enabled,text,textEn}
      loginNote: runtime.loginNote,
      accounts,
      orders: ordersView,
      stats: {
        users: users.length,
        sessions: sessionCount,
        orders: orderRows.length,
        aiCallsToday,
        sseConnections: sseHub.size,
      },
      serverVersion: "5.0.0-s2",
    });
  });

  /**
   * 迭代四（用户需求 2026-11-14）：aiPlanModels 与模型目录交叉校验。
   * 事故面：档位映射指向目录外模型时，生效目录被过滤成空 → 该档全部请求 503 AI_NO_CHANNEL
   * （实测：配置 {pro:["DeepSeek-V4.1-Flash"]} 而目录来源=通道并集（无该模型）即触发）。
   * 规则：①提交数组非空但与目录交集为空 → 400 拒绝（事故形态硬拦截）；
   *       ②部分 id 不在目录 → 允许保存，未知 id 落审计 + 响应 aiPlanModelsUnknown 供前端警示；
   *       ③显式空数组 = 该档置空（既有合法语义），不拦截。
   */
  const aiCatalogBase = (): { ids: Set<string>; source: "downstream" | "channels" | "legacy" } => {
    const ds = listEnabledDownstream(runtime);
    if (ds.length) return { ids: new Set(ds.map((e) => e.id)), source: "downstream" };
    const chs = listEnabledChannels(db).filter((ch) => parseModelsJson(ch.modelsJson).length > 0);
    if (chs.length) {
      const ids = new Set<string>();
      for (const ch of chs) for (const m of parseModelsJson(ch.modelsJson)) ids.add(m.id);
      return { ids, source: "channels" };
    }
    return { ids: new Set(runtime.aiModels), source: "legacy" };
  };

  // ---- 运行时配置写入（即时生效 + 持久化 + 审计；detail 只记键名不记值） ----
  app.post("/api/v2/admin/config", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    // §3.17：signupDomains 非法条目走「剔除」策略——用与 setAdminPatch 同一纯函数复算 dropped 数，
    // 落审计 warn（detail 只记数量，不记原始条目，避免把脏数据写进审计日志）
    let sdDropped = 0;
    if (body.signupDomains && typeof body.signupDomains === "object" && !Array.isArray(body.signupDomains)) {
      const src = body.signupDomains as Record<string, unknown>;
      sdDropped = normalizeDomainList(src.blacklist).dropped + normalizeDomainList(src.whitelist).dropped;
    }
    // B43 下游模型映射：targets 引用存在性**软校验**——引用不存在/已删通道的 target 数落审计
    // （保留落盘：通道可能后续创建；归一剔除的脏条目数一并记录，原始脏数据不入审计）
    let dsDropped = 0;
    let dsUnknown = 0;
    if (Array.isArray(body.aiDownstream)) {
      dsDropped = normalizeDownstream(body.aiDownstream).dropped;
      const known = new Set(listChannels(db).map((c) => c.id));
      dsUnknown = normalizeDownstream(body.aiDownstream).clean.reduce(
        (n, e) => n + e.targets.filter((t) => !known.has(t.channelId)).length,
        0,
      );
    }
    // 形状防护（B41-code P2-1）：setAdminPatch 对 signupDomains 的数组/标量形状抛错 → 400
    // （此前数组会被静默归一为 off/空名单且 saved:true——把关策略一键清空的事故面）
    // 迭代四：aiPlanModels 与模型目录交叉校验（见 aiCatalogBase 注释）
    let pmUnknown: Record<string, string[]> = {};
    if (body.aiPlanModels && typeof body.aiPlanModels === "object" && !Array.isArray(body.aiPlanModels)) {
      const base = aiCatalogBase();
      const src = body.aiPlanModels as Record<string, unknown>;
      const rejects: string[] = [];
      for (const [plan, arr] of Object.entries(src)) {
        if (!Array.isArray(arr)) continue;
        const ids = arr.map((x) => String(x).trim()).filter(Boolean);
        if (!ids.length) continue; // 显式空 = 该档置空（合法语义）
        const unknown = ids.filter((id) => !base.ids.has(id));
        if (unknown.length === ids.length) rejects.push(`${plan}: ${unknown.join(", ")}`);
        else if (unknown.length) pmUnknown[plan] = unknown;
      }
      if (rejects.length) {
        return sendError(request, reply, 400, "BAD_REQUEST", {
          zh: `档位模型映射指向模型目录外的模型（目录来源 ${base.source}）：${rejects.join("；")}。请先在 AI 通道/白名单中加入这些模型。`,
          en: `Plan model mapping references models outside the catalog (source ${base.source}): ${rejects.join("; ")}. Add them to AI channels/whitelist first.`,
        });
      }
    }
    let written: string[];
    try {
      written = runtime.setAdminPatch(body);
    } catch (err) {
      return sendError(request, reply, 400, "BAD_REQUEST", {
        zh: `配置形状不合法：${err instanceof Error ? err.message : String(err)}`,
        en: `Invalid config shape: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!written.length) {
      return sendError(request, reply, 400, "BAD_REQUEST", { zh: "没有可识别的配置项", en: "No recognized config keys" });
    }
    writeAudit(db, {
      action: "admin.config",
      actor: admin.email,
      // 绝不含 aiUpstream.key / smtp.pass 等值；signupDomains/aiDownstream 只记剔除/未知引用计数
      detail: JSON.stringify({
        keys: written,
        ...(sdDropped > 0 ? { signupDomainsDropped: sdDropped } : {}),
        ...(dsDropped > 0 ? { aiDownstreamDropped: dsDropped } : {}),
        ...(dsUnknown > 0 ? { aiDownstreamUnknownChannelTargets: dsUnknown } : {}),
        ...(Object.keys(pmUnknown).length ? { aiPlanModelsUnknownIds: pmUnknown } : {}),
      }),
      ip: request.ip,
    });
    return reply.send({ saved: true, keys: written, ...(Object.keys(pmUnknown).length ? { aiPlanModelsUnknown: pmUnknown } : {}) });
  });

  // ---- 用户分页筛选（R4：q 按邮箱 LIKE、role/status/plan 精确；aiQuota=该用户方案日配额） ----
  const UsersQuery = z.object({
    ...PagingSchema,
    q: z.string().trim().max(200).default(""),
    role: z.union([z.literal(""), z.literal("user"), z.literal("admin")]).default(""),
    status: z.union([z.literal(""), z.literal("active"), z.literal("banned"), z.literal("expired")]).default(""),
    plan: z.string().trim().max(64).default(""),
  });

  app.get("/api/v2/admin/users", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const q = parseWith(request, reply, UsersQuery, request.query ?? {});
    if (!q) return reply;

    const now = Date.now();
    const today = localToday(now);
    const conds: SQL[] = [];
    if (q.q) conds.push(sql`${user.email} LIKE ${likePat(q.q)} ESCAPE ${LIKE_ESC}`);
    if (q.role) conds.push(sql`COALESCE(${user.role}, 'user') = ${q.role}`);
    if (q.plan) conds.push(sql`COALESCE(${subscriptions.plan}, 'free') = ${q.plan}`);
    // 状态口径与 state.accounts 一致：banned 优先；否则按订阅 periodEnd 判 active/expired
    if (q.status === "banned") conds.push(sql`COALESCE(${user.banned}, 0) = 1`);
    else if (q.status === "active") {
      conds.push(sql`(COALESCE(${user.banned}, 0) = 0 AND (COALESCE(${subscriptions.periodEnd}, 0) = 0 OR COALESCE(${subscriptions.periodEnd}, 0) > ${now}))`);
    } else if (q.status === "expired") {
      conds.push(sql`(COALESCE(${user.banned}, 0) = 0 AND COALESCE(${subscriptions.periodEnd}, 0) > 0 AND COALESCE(${subscriptions.periodEnd}, 0) <= ${now})`);
    }
    const where = conds.length ? and(...conds) : undefined;

    const rows = db
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        banned: user.banned,
        banReason: user.banReason,
        emailVerified: user.emailVerified,
        createdAt: user.createdAt,
        subPlan: subscriptions.plan,
        subPeriodEnd: subscriptions.periodEnd,
        aiToday: aiUsage.used,
      })
      .from(user)
      .leftJoin(subscriptions, eq(subscriptions.userId, user.id))
      .leftJoin(aiUsage, and(eq(aiUsage.userId, user.id), eq(aiUsage.date, today)))
      .where(where)
      .orderBy(desc(user.createdAt))
      .limit(q.pageSize ?? 20)
      .offset((q.page - 1) * (q.pageSize ?? 20))
      .all();
    const totalRow = db
      .select({ n: sql<number>`count(*)` })
      .from(user)
      .leftJoin(subscriptions, eq(subscriptions.userId, user.id))
      .where(where)
      .get();

    const pageSize = q.pageSize ?? 20;
    const users = rows.map((r) => {
      const plan = r.subPlan && runtime.plans[r.subPlan] ? r.subPlan : "free";
      const periodEnd = r.subPeriodEnd ?? 0;
      const banned = r.banned === true;
      return {
        id: r.id,
        email: r.email,
        name: r.name,
        role: r.role ?? "user",
        plan,
        status: banned ? "banned" : periodEnd > 0 && periodEnd <= now ? "expired" : "active",
        banned,
        banReason: r.banReason ?? "",
        emailVerified: r.emailVerified === true,
        createdAt: r.createdAt instanceof Date ? r.createdAt.getTime() : Number(r.createdAt ?? 0),
        aiToday: r.aiToday ?? 0,
        aiQuota: runtime.plans[plan]?.entitlements.aiSummariesDaily ?? 0,
      };
    });
    return reply.send({ users, total: Number(totalRow?.n ?? 0), page: q.page, pageSize });
  });

  // ---- 用户详情（R5：资料 + 订阅 + 设备会话列表；供控制台抽屉） ----
  app.get("/api/v2/admin/users/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const u = db.select().from(user).where(eq(user.id, id)).get();
    if (!u) return sendError(request, reply, 404, "NOT_FOUND");

    const today = localToday();
    const now = Date.now();
    const sub = db.select().from(subscriptions).where(eq(subscriptions.userId, id)).get();
    // 生效档（planKeyOf 单一口径：未知档/已过期 → free）；订阅行原档在 subscription.plan 保留展示
    const plan = planKeyOf(db, runtime, id);
    const periodEnd = sub?.periodEnd ?? 0;
    const usedRow = db.select().from(aiUsage).where(and(eq(aiUsage.userId, id), eq(aiUsage.date, today))).get();
    const sessions = db.select().from(session).where(eq(session.userId, id)).orderBy(desc(session.createdAt)).all();

    return reply.send({
      user: {
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role ?? "user",
        plan,
        status: u.banned === true ? "banned" : periodEnd > 0 && periodEnd <= now ? "expired" : "active",
        banned: u.banned === true,
        banReason: u.banReason ?? "",
        emailVerified: u.emailVerified === true,
        createdAt: u.createdAt instanceof Date ? u.createdAt.getTime() : Number(u.createdAt ?? 0),
        aiToday: usedRow?.used ?? 0,
        aiQuota: runtime.plans[plan]?.entitlements.aiSummariesDaily ?? 0,
        // 改造 A：详情抽屉权益/用量（entitlements 五项 + usage 三字段，与我/usage 同口径）
        entitlements: runtime.plans[plan]?.entitlements,
        usage: usageOf(db, runtime, id),
      },
      subscription: sub
        ? { plan, periodEnd, createdAt: sub.createdAt, updatedAt: sub.updatedAt }
        : null,
      // 设备会话（R6 同源）：直查 better-auth session 表，token 绝不回显
      sessions: sessions.map((s) => ({
        id: s.id,
        ipAddress: s.ipAddress ?? "",
        userAgent: s.userAgent ?? "",
        createdAt: s.createdAt instanceof Date ? s.createdAt.getTime() : Number(s.createdAt ?? 0),
        expiresAt: s.expiresAt instanceof Date ? s.expiresAt.getTime() : Number(s.expiresAt ?? 0),
      })),
    });
  });

  // ---- 用户设备会话列表（R6：直查 session 表；只读，吊销走既有 revoke-sessions） ----
  app.get("/api/v2/admin/users/:id/sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const target = db.select({ id: user.id }).from(user).where(eq(user.id, id)).get();
    if (!target) return sendError(request, reply, 404, "NOT_FOUND");
    const sessions = db.select().from(session).where(eq(session.userId, id)).orderBy(desc(session.createdAt)).all();
    return reply.send({
      sessions: sessions.map((s) => ({
        id: s.id,
        ipAddress: s.ipAddress ?? "",
        userAgent: s.userAgent ?? "",
        createdAt: s.createdAt instanceof Date ? s.createdAt.getTime() : Number(s.createdAt ?? 0),
        expiresAt: s.expiresAt instanceof Date ? s.expiresAt.getTime() : Number(s.expiresAt ?? 0),
      })),
    });
  });

  // ---- 用户运营（01 裁决 11：搜索/停用/改档/重置会话） ----
  app.post("/api/v2/admin/users/:id/ban", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { reason?: unknown };
    const target = db.select().from(user).where(eq(user.id, id)).get() as MooxUserFields | undefined;
    if (!target) return sendError(request, reply, 404, "NOT_FOUND");
    const reason = String(body.reason ?? "disabled by admin").slice(0, 200);
    db.update(user).set({ banned: true, banReason: reason }).where(eq(user.id, id)).run();
    // 停用语义（R1-security P1-1 收口，2026-11-04）：ban = 停用 + **吊销该用户全部会话** +
    // 断开其全部 SSE 连接——被停用账号的所有端（插件/Web/Bearer）即刻全端失效；
    // unban 后需重新登录。纵深防御：业务路由（AI/订阅/同步/me/usage/SSE）仍各自检查 banned
    //（requireUser / withAuth / v1Auth / handleChatCompletion disabled 检查），
    // 直改库等方式残留的会话行在下一请求被 403 ACCOUNT_DISABLED 拦截。
    const revoked = db.delete(session).where(eq(session.userId, id)).run().changes;
    sseHub.closeByUser(id);
    writeAudit(db, { action: "admin.user", actor: admin.email, target: target.email, detail: JSON.stringify({ op: "ban", reason, revokedSessions: revoked }) });
    return reply.send({ ok: true, revokedSessions: revoked });
  });

  // ---- 角色设置（2026-11-28）：user / ops（运维）/ admin / pending（待审批打回），仅 admin 可改 ----
  app.post("/api/v2/admin/users/:id/role", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { role?: unknown };
    const next = String(body.role ?? "");
    if (!["user", "ops", "admin", "pending"].includes(next)) return sendError(request, reply, 400, "BAD_ROLE");
    const target = db.select().from(user).where(eq(user.id, id)).get() as MooxUserFields | undefined;
    if (!target) return sendError(request, reply, 404, "NOT_FOUND");
    if (target.id === admin.id && next !== "admin") return sendError(request, reply, 400, "CANNOT_DEMOTE_SELF");
    db.update(user).set({ role: next }).where(eq(user.id, id)).run();
    // 角色变更即时生效：吊销该用户全部会话，下次登录按新角色放行。
    // 例外（ADJ-03 待审核旅程）：pending 审批转正为 user/ops 时保留现有会话（getSession 每次联表读最新 role），
    // 使用户前端「刷新审核状态」后无需重登即可自动进入正常页面；其余角色变更仍吊销全部会话。
    const revoked = target.role === "pending" && next !== "pending" && next !== "admin"
      ? 0
      : db.delete(session).where(eq(session.userId, id)).run().changes;
    sseHub.closeByUser(id);
    writeAudit(db, { action: "admin.user", actor: admin.email, target: target.email, detail: JSON.stringify({ op: "role", role: next, revokedSessions: revoked }) });
    return reply.send({ ok: true, role: next, revokedSessions: revoked });
  });

  app.post("/api/v2/admin/users/:id/unban", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    db.update(user).set({ banned: false, banReason: null }).where(eq(user.id, id)).run();
    writeAudit(db, { action: "admin.user", actor: admin.email, target: id, detail: JSON.stringify({ op: "unban" }) });
    return reply.send({ ok: true });
  });

  app.post("/api/v2/admin/users/:id/plan", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { plan?: unknown };
    const planKey = String(body.plan ?? "");
    if (!runtime.plans[planKey]) {
      return sendError(request, reply, 400, "BAD_REQUEST", { zh: "方案不存在", en: "Plan not found" });
    }
    const target = db.select().from(user).where(eq(user.id, id)).get();
    if (!target) return sendError(request, reply, 404, "NOT_FOUND");
    const now = Date.now();
    const sub = db.select().from(subscriptions).where(eq(subscriptions.userId, id)).get();
    const periodEnd = sub?.periodEnd ?? 0;
    if (sub) {
      db.update(subscriptions).set({ plan: planKey, updatedAt: now }).where(eq(subscriptions.userId, id)).run();
    } else {
      db.insert(subscriptions).values({ userId: id, plan: planKey, periodEnd, createdAt: now, updatedAt: now }).run();
    }
    writeAudit(db, { action: "admin.user", actor: admin.email, target: id, detail: JSON.stringify({ op: "plan", plan: planKey }) });
    return reply.send({ ok: true });
  });

  app.post("/api/v2/admin/users/:id/revoke-sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const target = db.select().from(user).where(eq(user.id, id)).get();
    if (!target) return sendError(request, reply, 404, "NOT_FOUND");
    const n = db.delete(session).where(eq(session.userId, id)).run().changes;
    sseHub.closeByUser(id);
    writeAudit(db, { action: "admin.user", actor: admin.email, target: id, detail: JSON.stringify({ op: "revoke-sessions", revoked: n }) });
    return reply.send({ ok: true, revoked: n });
  });

  // ---- 订单分页筛选（R7：status/channel/q（订单号或邮箱）/page/pageSize；倒序） ----
  const OrdersQuery = z.object({
    ...PagingSchema,
    status: z.union([z.literal(""), z.literal("pending"), z.literal("paid"), z.literal("closed"), z.literal("expired"), z.literal("refunded")]).default(""),
    channel: z.string().trim().max(32).default(""),
    q: z.string().trim().max(200).default(""),
  });

  app.get("/api/v2/admin/orders", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const q = parseWith(request, reply, OrdersQuery, request.query ?? {});
    if (!q) return reply;

    const conds: SQL[] = [];
    if (q.status) conds.push(eq(orders.status, q.status));
    if (q.channel) conds.push(eq(orders.channel, q.channel));
    if (q.q) {
      conds.push(sql`(${orders.id} LIKE ${likePat(q.q)} ESCAPE ${LIKE_ESC} OR ${user.email} LIKE ${likePat(q.q)} ESCAPE ${LIKE_ESC})`);
    }
    const where = conds.length ? and(...conds) : undefined;
    const pageSize = q.pageSize ?? 20;

    const rows = db
      .select()
      .from(orders)
      .leftJoin(user, eq(user.id, orders.userId))
      .where(where)
      .orderBy(desc(orders.createdAt))
      .limit(pageSize)
      .offset((q.page - 1) * pageSize)
      .all();
    const totalRow = db
      .select({ n: sql<number>`count(*)` })
      .from(orders)
      .leftJoin(user, eq(user.id, orders.userId))
      .where(where)
      .get();

    return reply.send({
      orders: rows.map((r) => ({
        ...orderView(r.orders),
        email: r.user?.email ?? (r.orders.userId ? "(已注销)" : ""),
        note: r.orders.note,
      })),
      total: Number(totalRow?.n ?? 0),
      page: q.page,
      pageSize,
    });
  });

  // ---- 订单：手动补单（走同一幂等状态机；备注落 orders.note） ----
  app.post("/api/v2/admin/orders/:id/settle", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { note?: unknown };
    const note = String(body.note ?? "").slice(0, 200);
    const result = settleOrder(db, id, {
      source: "admin",
      note: note || undefined,
      actor: `admin:${admin.email}`,
      ip: request.ip,
    });
    if (!result.ok) {
      const map: Record<string, number> = { not_found: 404, expired: 410, closed: 410, amount_mismatch: 409, currency_mismatch: 409, user_anonymized: 409, sandbox_pay_disabled: 503, payment_disabled: 403, plan_not_sellable: 400 };
      return sendError(request, reply, map[result.code] ?? 409, "ORDER_NOT_SETTLED", {
        zh: `订单无法结算（${result.code}）`,
        en: `Order cannot be settled (${result.code})`,
      });
    }
    return reply.send({ order: orderView(result.order), already: result.already });
  });

  app.post("/api/v2/admin/orders/:id/close", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const o = db.select().from(orders).where(eq(orders.id, id)).get();
    if (!o) return sendError(request, reply, 404, "NOT_FOUND");
    if (o.status === "paid" || o.status === "refunded") {
      return sendError(request, reply, 409, o.status === "refunded" ? "ORDER_ALREADY_REFUNDED" : "ORDER_PAID", {
        zh: o.status === "refunded" ? "已退款订单不可关闭" : "已支付订单不可关闭",
        en: o.status === "refunded" ? "Refunded order cannot be closed" : "Paid order cannot be closed",
      });
    }
    db.update(orders).set({ status: "closed" }).where(eq(orders.id, id)).run();
    writeAudit(db, { action: "admin.config", actor: admin.email, target: id, detail: JSON.stringify({ op: "order.close" }) });
    return reply.send({ ok: true });
  });

  // ---- 退款登记（A-124 状态机闭环）：仅 admin；订单 status → refunded + refundedAt，同事务重算剩余有效付费订阅 ----
  // 资金退款仍需支付渠道后台确认；本接口回收/重算系统内权益，不再把已支付订单混写为 closed。
  // 重算策略：剩余有效订单 = 该用户其余 status='paid' 且 refunded_at IS NULL 的订单（按 paidAt/createdAt 倒序）；
  // 无剩余有效付费单 → plan='free', periodEnd=0；有剩余 → plan 取最近一笔有效付费订单 plan，
  // periodEnd = now + Σ 各剩余有效订单时长（month=30d、year=365d，按剩余订单时长累加，避免误扣未退款周期）。
  app.post("/api/v2/admin/orders/:id/refund", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireAdmin(request, reply, auth);
    if (!admin) return reply;
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { reason?: unknown };
    const reason = String(body.reason ?? "").trim().slice(0, 200);
    if (!reason) return sendError(request, reply, 400, "REASON_REQUIRED", { zh: "请填写退款原因", en: "Refund reason required" });

    const outcome = db.transaction((tx) => {
      const t = tx as unknown as Db;
      const o = t.select().from(orders).where(eq(orders.id, id)).get();
      if (!o) return { kind: "not_found" as const };
      if (o.status === "refunded") return { kind: "already_refunded" as const };
      if (o.status !== "paid") return { kind: "not_paid" as const };

      const now = Date.now();
      const note = `${o.note ? o.note + " | " : ""}退款登记：${reason}`;
      t.update(orders).set({ status: "refunded", refundedAt: now, note }).where(eq(orders.id, id)).run();

      const remaining = t.select().from(orders)
        .where(and(eq(orders.userId, o.userId), eq(orders.status, "paid"), isNull(orders.refundedAt))).all()
        .filter((r) => r.id !== id)
        .sort((a, b) => (b.paidAt ?? b.createdAt) - (a.paidAt ?? a.createdAt));

      let newPlan = "free";
      let newPeriodEnd = 0;
      if (remaining.length > 0) {
        const durMs = remaining.reduce((sum, r) => sum + (r.period === "year" ? 365 : 30) * 24 * 60 * 60 * 1000, 0);
        const topPlan = remaining[0]!.plan;
        newPlan = runtime.plans[topPlan] ? topPlan : "free";
        newPeriodEnd = now + durMs;
      }

      const sub = t.select().from(subscriptions).where(eq(subscriptions.userId, o.userId)).get();
      if (sub) {
        t.update(subscriptions).set({ plan: newPlan, periodEnd: newPeriodEnd, updatedAt: now }).where(eq(subscriptions.userId, o.userId)).run();
      } else {
        t.insert(subscriptions).values({ userId: o.userId, plan: newPlan, periodEnd: newPeriodEnd, createdAt: now, updatedAt: now }).run();
      }

      writeAudit(t, {
        action: "order.refund",
        actor: admin.email,
        target: o.userId,
        detail: JSON.stringify({ op: "order.refund", orderId: id, reason, amountCents: o.amountCents, refundedFromPlan: o.plan, plan: newPlan, periodEnd: newPeriodEnd }),
        ip: request.ip,
      });
      const updated = t.select().from(orders).where(eq(orders.id, id)).get()!;
      return { kind: "ok" as const, order: updated, plan: newPlan, periodEnd: newPeriodEnd };
    });

    if (outcome.kind === "not_found") return sendError(request, reply, 404, "NOT_FOUND");
    if (outcome.kind === "already_refunded") {
      return sendError(request, reply, 409, "ORDER_ALREADY_REFUNDED", { zh: "该订单已登记退款（幂等，不重复回收/重算）", en: "Order already refunded (idempotent)" });
    }
    if (outcome.kind === "not_paid") {
      return sendError(request, reply, 409, "ORDER_NOT_PAID", { zh: "仅已支付订单可登记退款", en: "Only paid orders can be refunded" });
    }
    return reply.send({
      ok: true,
      status: "refunded",
      plan: outcome.plan,
      periodEnd: outcome.periodEnd,
      order: orderView(outcome.order),
    });
  });

  // ---- 审计分页筛选（R10：action 精确 + actor/ip LIKE + from/to 日期范围；只追加只读） ----
  const AuditQuery = z.object({
    ...PagingSchema,
    /** 旧版兼容（state 波次前端传 limit）：pageSize 缺省时作为 pageSize（≤500） */
    limit: z.coerce.number().int().min(1).max(500).optional(),
    action: z.string().trim().max(64).default(""),
    actor: z.string().trim().max(200).default(""),
    ip: z.string().trim().max(64).default(""),
    from: z.string().trim().max(32).default(""),
    to: z.string().trim().max(32).default(""),
  });

  /** 日期边界解析：YYYY-MM-DD（本地零点/当日 23:59:59.999）或 epoch ms（秒值自动 ×1000）；非法 → null */
  function parseDateBound(v: string, endOfDay: boolean): number | null {
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const [y, m, d] = v.split("-").map(Number) as [number, number, number];
      const t = new Date(y, m - 1, d).getTime();
      return endOfDay ? t + 86_400_000 - 1 : t;
    }
    if (/^\d{1,13}$/.test(v)) {
      const n = Number(v);
      return n < 1e12 ? n * 1000 : n;
    }
    return null;
  }

  app.get("/api/v2/admin/audit", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const q = parseWith(request, reply, AuditQuery, request.query ?? {});
    if (!q) return reply;

    const conds: SQL[] = [];
    if (q.action) conds.push(eq(auditLogs.action, q.action));
    if (q.actor) conds.push(sql`${auditLogs.actor} LIKE ${likePat(q.actor)} ESCAPE ${LIKE_ESC}`);
    if (q.ip) conds.push(sql`${auditLogs.ip} LIKE ${likePat(q.ip)} ESCAPE ${LIKE_ESC}`);
    if (q.from) {
      const from = parseDateBound(q.from, false);
      if (from == null) return sendError(request, reply, 400, "BAD_REQUEST", { zh: "from 日期格式非法（YYYY-MM-DD 或毫秒）", en: "Invalid from date (YYYY-MM-DD or epoch ms)" });
      conds.push(sql`${auditLogs.at} >= ${from}`);
    }
    if (q.to) {
      const to = parseDateBound(q.to, true);
      if (to == null) return sendError(request, reply, 400, "BAD_REQUEST", { zh: "to 日期格式非法（YYYY-MM-DD 或毫秒）", en: "Invalid to date (YYYY-MM-DD or epoch ms)" });
      conds.push(sql`${auditLogs.at} <= ${to}`);
    }
    const where = conds.length ? and(...conds) : undefined;
    const pageSize = q.pageSize ?? q.limit ?? 20;

    const rows = db
      .select()
      .from(auditLogs)
      .where(where)
      .orderBy(desc(auditLogs.id))
      .limit(pageSize)
      .offset((q.page - 1) * pageSize)
      .all();
    const totalRow = db.select({ n: sql<number>`count(*)` }).from(auditLogs).where(where).get();

    return reply.send({ logs: rows, total: Number(totalRow?.n ?? 0), page: q.page, pageSize });
  });

  // ---- 今日 AI 调用计数（过渡保留；控制台切换 R1 后废弃） ----
  app.get("/api/v2/admin/ai-today", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requireStaff(request, reply, auth);
    if (!admin) return reply;
    const rows = db.select().from(aiUsage).where(eq(aiUsage.date, localToday())).all();
    return reply.send({ date: localToday(), calls: rows.reduce((n, u) => n + u.used, 0), accounts: rows.length });
  });

  // ---- 控制台指标与邮件域（R1/R2/R8/R9 → routes/admin-console.ts） ----
  registerAdminConsoleRoutes(app, { auth, db, runtime, config, mail });
}
