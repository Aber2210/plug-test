import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { and, eq } from "drizzle-orm";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { aiMessages, aiSessions } from "../db/schema.js";
import { sendError, langOf } from "../lib/errors.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { entitlementsOf, planKeyOf } from "../services/entitlements.js";
import { AiRateLimiter, handleChatCompletion } from "../services/ai-proxy.js";
import {
  clearSessions,
  deleteSession,
  pullSessions,
  putSession,
} from "../services/ai-sessions.js";
import { listEnabledPrompts, promptView, userAiModels } from "../services/channels.js";
import { extractPageText, extractPerAcc, ExtractError } from "../services/extract.js";
import { effectiveMode } from "../services/mode.js";
import { sseHub } from "../services/hub-instance.js";
import { assertAccountAccess, replyAccountAccessError } from "../services/account-access.js";

/**
 * AI 域（交付 6 + AI 配置完整化 + B43 下游模型映射）：
 * - GET  /api/v2/ai/models               登录 + aiAssistant 门控 → {models:[{id,label}]}
 *                                        （下游映射已配置=下游 id；未配置=enabled 通道并集 +
 *                                        档位过滤 + 模式联动；chat 白名单同源）
 * - POST /api/v2/ai/chat/completions      OpenAI 兼容透传（SSE）/ 通道协议适配 / 沙箱 canned；
 *                                        白名单 + 配额事务 + 限流 + usage 落账
 *                                        （B43：model=下游 id 时按 targets 有序链路由并转发 target.model，
 *                                        usage/配额仍记插件侧 id）
 * - GET  /api/v2/ai/prompts              服务端提示词库（仅 enabled，sort 升序；扩展端消费留待下波）
 * - GET/PUT/DELETE /api/v2/ai/sessions*   会话云同步（LWW+墓碑；js/common.js aiCloud* 逐字段对齐）
 * 会话变更（PUT/DELETE）→ sse-hub 广播 domain:"ai"（B32：助手页实时跟随）。
 */

export function registerAiRoutes(app: FastifyInstance, deps: {
  auth: Auth;
  db: Db;
  runtime: RuntimeConfig;
}): void {
  const { auth, db, runtime } = deps;
  const limiter = new AiRateLimiter();

  /** 公共登录 + 停用检查；返回 user 或 null（已发送错误响应） */
  const withAuth = async (request: FastifyRequest, reply: FastifyReply) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) {
      sendError(request, reply, 401, "UNAUTHORIZED");
      return null;
    }
    const user = session.user as MooxUserFields;
    // A-102：统一 account-access 守卫（pending → ACCOUNT_PENDING，banned → ACCOUNT_DISABLED）
    try {
      return assertAccountAccess(user);
    } catch (err) {
      if (replyAccountAccessError(request, reply, err)) return null;
      throw err;
    }
  };

  // 内部账号（admin/ops）统一按 internal 档：全模型白名单 + 超高配额
  const planFor = (user: { id: string; role?: string | null }) =>
    (user.role === "admin" || user.role === "ops") ? "internal" : planKeyOf(db, runtime, user.id);

  const aiAssistantGate = (request: FastifyRequest, reply: FastifyReply, user: { id: string; role?: string | null }): boolean => {
    // 旧实现同语义：features.aiAssistant=false → 403
    // （生效方案键单一实现 planKeyOf：含过期门——过期=按 free 执行，续费立即恢复）
    const planKey = planFor(user);
    if (runtime.effectiveFeatures(planKey).aiAssistant === false) {
      sendError(request, reply, 403, "AI_DISABLED", {
        zh: "AI 助手未对你开放",
        en: "The AI assistant is not available for your account",
      });
      return false;
    }
    return true;
  };

  app.get("/api/v2/ai/models", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    if (!aiAssistantGate(request, reply, user)) return reply;
    // AI 配置完整化：enabled 且含模型的通道并集（priority 序）+ 档位映射过滤（未配置=全量）+ 模式联动
    // （全部通道空模型 = 视同无通道：local 回落旧白名单、production 目录空）。与 chat 白名单同源。
    const planKey = planFor(user);
    const catalog = userAiModels(db, runtime, planKey, effectiveMode(db));
    return reply.send({ models: catalog.models });
  });

  // ---- 服务端提示词库（用户侧只读：仅 enabled，sort 升序；admin CRUD 见 routes/admin-console.ts） ----
  app.get("/api/v2/ai/prompts", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    if (!aiAssistantGate(request, reply, user)) return reply;
    return reply.send({ prompts: listEnabledPrompts(db).map(promptView) });
  });

  app.post("/api/v2/ai/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    await handleChatCompletion(request, reply, {
      db,
      runtime,
      limiter,
      userId: user.id,
      disabled: false, // 停用检查已在 withAuth 拦截
      planOverride: planFor(user) === 'internal' ? 'internal' : undefined,
    });
    return reply;
  });

  // ---- 页面正文抽取（Phase 2 深化：Web 阅读视图 / AI 总结的抓取底座；SSRF 防护移植扩展端 ai.js） ----
  // 登录即可用（全文阅读是稍后读品类 table stakes，非 AI 域门控）；20 次/min/账号（extractPerAcc）
  app.post("/api/v2/ai/extract", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    const wait = extractPerAcc.check(`extract:${user.id}`);
    if (wait != null) return sendError(request, reply, 429, "RATE_LIMITED", { zh: "抽取过于频繁，请稍后再试", en: "Too many extract requests — retry later" });
    const body = (request.body ?? {}) as { url?: unknown; paragraphs?: unknown; rich?: unknown; limit?: unknown };
    const url = typeof body.url === "string" ? body.url.trim() : "";
    const paragraphs = body.paragraphs === true;
    const rich = body.rich === true;
    const limitRaw = Number(body.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(200, Math.min(40000, limitRaw)) : (paragraphs ? 40000 : 8000);
    if (!url || !/^https?:\/\//i.test(url)) {
      return sendError(request, reply, 400, "EXTRACT_BAD_URL");
    }
    try {
      const out = await extractPageText(url, { limit, keepParagraphs: paragraphs, rich });
      return rich ? reply.send({ text: out.text, bytes: out.bytes, html: out.html ?? "" }) : reply.send({ text: out.text, bytes: out.bytes });
    } catch (e) {
      const err = e as ExtractError & { httpStatus?: number };
      const code = (err.code || "EXTRACT_FAILED") as Parameters<typeof sendError>[3];
      const status = code === "EXTRACT_INTRANET" || code === "EXTRACT_INTRANET_RED" ? 403
        : code === "EXTRACT_BAD_URL" || code === "EXTRACT_NOT_WEB" ? 400
        : err.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500 ? err.httpStatus
        : 502;
      return sendError(request, reply, status, code);
    }
  });

  // ---- AI 会话云同步（契约同 v1；v2 响应去 errcode 包装） ----
  app.get("/api/v2/ai/sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    // full=1 仅为旧客户端兼容参数；本实现始终带正文（会话 ≤512KB 限额兜底体积）
    return reply.send(pullSessions(db, user.id));
  });

  // 单会话读取（AI 配置完整化补显式隔离语义）：按 (user_id, id) 收口——他人会话/不存在一律
  // 404 NOT_FOUND（跨用户同 id 各归各的 0002 语义下，本端点是「读他人会话 → 404」的显式出口）。
  app.get("/api/v2/ai/sessions/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    const id = (request.params as { id: string }).id;
    if (!/^[\w-]{1,64}$/.test(id)) {
      return sendError(request, reply, 400, "BAD_REQUEST", { zh: "会话 id 不合法", en: "Invalid session id" });
    }
    const row = db.select().from(aiSessions)
      .where(and(eq(aiSessions.userId, user.id), eq(aiSessions.id, id))).get();
    if (!row) return sendError(request, reply, 404, "NOT_FOUND");
    const msgs = db.select().from(aiMessages)
      .where(and(eq(aiMessages.userId, user.id), eq(aiMessages.sessionId, id))).all();
    return reply.send({
      session: {
        id: row.id,
        title: row.title,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        messages: msgs.sort((a, b) => a.idx - b.idx).map((m) => ({ role: m.role, content: m.content, at: m.at })),
      },
    });
  });

  app.put("/api/v2/ai/sessions/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    const id = (request.params as { id: string }).id;
    if (!/^[\w-]{1,64}$/.test(id)) {
      return sendError(request, reply, 400, "BAD_REQUEST", { zh: "会话 id 不合法", en: "Invalid session id" });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    // 改造 A 执行点 4：容量校验（entitlements.capacityBytes；超限 413 CAPACITY_EXCEEDED 含 used/limit）
    const capacityBytes = entitlementsOf(runtime, planKeyOf(db, runtime, user.id)).capacityBytes;
    const result = putSession(db, user.id, id, body, Date.now(), capacityBytes);
    if (!result.saved) {
      if (result.reason === "limit") {
        const zhMap = {
          messages: `单会话消息数超限（500）`,
          sessions: `会话数超限（200）`,
          message_size: "单条消息超过 32KB 上限",
          session_size: "单会话正文超过 512KB 上限",
        } as const;
        const enMap = {
          messages: `Session exceeds 500 messages`,
          sessions: `Session count exceeds 200`,
          message_size: "A single message exceeds the 32KB limit",
          session_size: "Session body exceeds the 512KB limit",
        } as const;
        return sendError(request, reply, 413, "AI_SESSION_LIMIT", { zh: zhMap[result.code], en: enMap[result.code] });
      }
      if (result.reason === "capacity") {
        const lang = langOf(request);
        return reply.header("X-Lang", lang).code(413).send({
          error: {
            code: "CAPACITY_EXCEEDED",
            kind: "plan",
            message: lang === "en"
              ? `Cloud storage quota exceeded (${result.used}/${result.limit} bytes)`
              : `云端容量已用满（${result.used}/${result.limit} 字节），请清理数据或升级 Pro`,
          },
          used: result.used,
          limit: result.limit,
        });
      }
      // tombstone / stale：非错误（幂等/LWW 拒绝），返回服务端当前状态
      return reply.send({ saved: false, reason: result.reason, updatedAt: result.updatedAt });
    }
    sseHub.broadcast(user.id, { event: "change", domain: "ai" });
    return reply.send({ saved: true, updatedAt: result.updatedAt });
  });

  app.delete("/api/v2/ai/sessions/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    const id = (request.params as { id: string }).id;
    if (!/^[\w-]{1,64}$/.test(id)) {
      return sendError(request, reply, 400, "BAD_REQUEST", { zh: "会话 id 不合法", en: "Invalid session id" });
    }
    deleteSession(db, user.id, id);
    sseHub.broadcast(user.id, { event: "change", domain: "ai" });
    return reply.send({ deleted: true });
  });

  app.delete("/api/v2/ai/sessions", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    clearSessions(db, user.id);
    sseHub.broadcast(user.id, { event: "change", domain: "ai" });
    return reply.send({ cleared: true });
  });
}
