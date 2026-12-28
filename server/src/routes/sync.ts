import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { subscriptions } from "../db/schema.js";
import { sendError, langOf } from "../lib/errors.js";
import { syncPull, syncPush } from "../services/sync.js";
import { entitlementsOf, planKeyOf, syncDomains } from "../services/entitlements.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { sseHub } from "../services/hub-instance.js";
import { requireUser } from "../services/hub-instance.js";

/**
 * 快照同步 v2（交付 8 + 改造 A 执行点 3，2026-11；契约 = js/sync.js 账号通道）：
 * - 权益门控：plan 无同步权益（entitlements.syncTabs 与 syncReadlater 均为 false）→
 *   403 SYNC_NOT_IN_PLAN（双语，kind=plan，push/pull 全部端点统一拦截）。
 *   当前快照含双域（tab + 稍后读），**任一 true 即放行**；放行时响应头
 *   X-Moox-Sync-Domains 标注允许域（如 "tabs,readlater"）。
 * - POST /api/v2/sync?base_version=N  push（409 乐观锁冲突 / 413 容量 / 200 {version}）
 * - GET  /api/v2/sync（If-Moox-Version）pull（304 / 404 / 200 快照原文 + X-Moox-Version）
 * push 成功 → sse-hub 广播 domain:"snapshot" + version（实时跟随）。
 * legacy v1 /api/sync 转发同一 service 并翻译 errcode 形状（routes/legacy-v1.ts）。
 */
export function registerSyncRoutes(app: FastifyInstance, deps: {
  auth: Auth;
  db: Db;
  runtime: RuntimeConfig;
  maxBytes: number;
  retentionDays: number;
}): void {
  const { auth, db, runtime, maxBytes } = deps;

  /**
   * 执行点 3：同步权益门控。放行 → 标注允许域响应头；无权益 → 403 SYNC_NOT_IN_PLAN（kind=plan）。
   * N-103 只读宽限：曾经是付费订阅且已过期（plan 字段随行保留原套餐，periodEnd 保留原到期时间戳、
   * periodEnd > 0；planKeyOf 过期回落 free 使 domains 为空）且 now <= periodEnd + 30 天的账号，
   * 仅 GET 放行正常只读拉取并回 `X-Moox-Sync-Readonly-Grace: 1`；POST 不豁免、纯 Free（periodEnd=0）
   * 与超 30 天宽限 GET 仍 403。
   */
  const gateSync = (request: FastifyRequest, reply: FastifyReply, user: MooxUserFields, opts?: { readOnlyGet?: boolean }): boolean => {
    const planKey = planKeyOf(db, runtime, user.id);
    const domains = syncDomains(entitlementsOf(runtime, planKey));
    if (!domains.length) {
      if (opts?.readOnlyGet) {
        const sub = db.select().from(subscriptions).where(eq(subscriptions.userId, user.id)).get();
        const now = Date.now();
        if (sub && sub.periodEnd > 0 && sub.periodEnd <= now && now <= sub.periodEnd + 30 * 86_400_000) {
          reply.header("X-Moox-Sync-Readonly-Grace", "1");
          const paidDomains = runtime.plans[sub.plan] ? syncDomains(entitlementsOf(runtime, sub.plan)) : [];
          if (paidDomains.length) reply.header("X-Moox-Sync-Domains", paidDomains.join(","));
          return true;
        }
      }
      const lang = langOf(request);
      reply.header("X-Lang", lang).code(403).send({
        error: {
          code: "SYNC_NOT_IN_PLAN",
          kind: "plan",
          message: lang === "en"
            ? "Cloud sync is not included in your plan; upgrade to Pro to enable tabs and read-later sync"
            : "当前方案不含云同步权益，升级 Pro 解锁标签页与稍后读同步",
        },
      });
      return false;
    }
    reply.header("X-Moox-Sync-Domains", domains.join(","));
    return true;
  };

  app.post("/api/v2/sync", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await requireUser(request, reply, auth);
    if (!user) return reply;
    if (!gateSync(request, reply, user)) return reply;
    const url = new URL(request.url, "http://localhost");
    const base = parseInt(url.searchParams.get("base_version") ?? "0", 10) || 0;
    const result = syncPush(db, {
      userId: user.id,
      body: request.body,
      baseVersion: base,
      maxBytes,
      // 执行点 4：容量口径 = entitlements.capacityBytes（AI 消息字节 + 快照字节）
      capacityBytes: entitlementsOf(runtime, planKeyOf(db, runtime, user.id)).capacityBytes,
    });
    // 保留期 GC 由进程级定时器执行（services/sync.ts startSyncGcTimer，index.ts 启动）
    if (!result.ok) {
      if (result.code === "owner_mismatch") {
        return sendError(request, reply, 403, "SYNC_OWNER_MISMATCH", {
          zh: "同步快照归属与当前账号不一致",
          en: "Snapshot owner does not match the signed-in account",
        });
      }
      if (result.code === "conflict") {
        // R1-code P2-8：409 文案双语（X-Lang 协商，与同文件 413/403 分支对齐；v1 层本就双语）
        const lang = langOf(request);
        return reply.header("X-Lang", lang).code(409).send({
          error: {
            code: "SYNC_CONFLICT",
            message: lang === "en"
              ? "Cloud has a newer version — pull and merge first"
              : "云端已有更新的版本，请先拉取合并",
          },
          cloudVersion: result.cloudVersion,
        });
      }
      if (result.code === "too_large") {
        return sendError(request, reply, 413, "SYNC_TOO_LARGE", {
          zh: `快照超过 ${Math.floor(result.maxBytes! / 1024)}KB 上限`,
          en: `Snapshot exceeds the ${Math.floor(result.maxBytes! / 1024)}KB limit`,
        });
      }
      if (result.code === "capacity") {
        return reply.header("X-Lang", langOf(request)).code(413).send({
          error: {
            code: "CAPACITY_EXCEEDED",
            kind: "plan",
            message: langOf(request) === "en"
              ? `Cloud storage quota exceeded (${result.used}/${result.limit} bytes)`
              : `云端容量已用满（${result.used}/${result.limit} 字节），请清理数据或升级 Pro`,
          },
          used: result.used,
          limit: result.limit,
        });
      }
      return sendError(request, reply, 400, "SYNC_BAD_FORMAT", {
        zh: "同步文件格式不正确",
        en: "Invalid sync file format",
      });
    }
    // A-127：同内容去重（changed=false）不广播，切断 pull→push→change 自激环
    if (result.changed) sseHub.broadcast(user.id, { event: "change", version: result.version, domain: "snapshot", ownerId: user.id });
    return reply.send({ version: result.version });
  });

  app.get("/api/v2/sync", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await requireUser(request, reply, auth);
    if (!user) return reply;
    if (!gateSync(request, reply, user, { readOnlyGet: true })) return reply;
    // 同上：GC 由进程级定时器执行
    const ifVersion = parseInt(String(request.headers["if-moox-version"] ?? ""), 10) || 0;
    const result = syncPull(db, user.id, ifVersion);
    if (!result.ok) {
      if (result.code === "not_modified") {
        reply.header("X-Moox-Version", String(result.version));
        return reply.code(304).send();
      }
      return sendError(request, reply, 404, "SYNC_EMPTY", {
        zh: "云端暂无备份数据",
        en: "No backup data in the cloud yet",
      });
    }
    // 快照原文直出（客户端 mergeSnapshot 双格式校验：moox-sync/1 + 历史 keptab-sync/1；不包裹）
    reply.header("X-Moox-Version", String(result.version));
    reply.header("Content-Type", "application/json; charset=utf-8");
    return reply.code(200).send(result.data);
  });
}
