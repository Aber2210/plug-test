import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiMessages, aiSessions, aiTombstones, syncSnapshots } from "../db/schema.js";
import { invalidateUsageCache } from "./entitlements.js";

/**
 * AI 会话云同步（01 裁决 18；契约与 js/common.js aiCloudPull/Push/Delete 逐字段对齐）：
 * - GET /api/v2/ai/sessions?full=1 → { sessions: [{id,title,createdAt,updatedAt,messages:[{role,content,at}]}],
 *   deleted: {<sessionId>: <deletedAt>} }（sessions 按 updatedAt 降序；deleted 为删除墓碑映射）
 * - PUT /api/v2/ai/sessions/:id    body {title, updatedAt, messages} → upsert；
 *   墓碑优先（updatedAt <= deletedAt → {ignored:"tombstone"}）；保存即删墓碑（复活收敛）
 * - DELETE /api/ai/sessions/:id    → 写墓碑（幂等：不存在也写）；DELETE 无 id → 清空全部并全部写墓碑
 * 冲突：整会话 updatedAt LWW（旧 updatedAt 的写入被拒，返回服务端当前 updatedAt）。
 * 会话 id 语义（迁移 0002）：(user_id, id) 复合主键，id 仅用户内唯一——跨用户同 id 各归各，
 * 全部查询/更新/删除按 (user_id, id) 收口。
 * 限额（02 P2-3）：单条消息 ≤32KB、会话正文 ≤512KB、消息 ≤500 条、会话 ≤200 个。
 */

export const MAX_SESSIONS = 200;
export const MAX_MESSAGES = 500;
export const MAX_MESSAGE_BYTES = 32 * 1024;
export const MAX_SESSION_BYTES = 512 * 1024;
export const MAX_UPDATED_AT_SKEW_MS = 5 * 60 * 1000;

export type CloudMessage = { role: string; content: string; at: number };
export type CloudSession = { id: string; title: string; createdAt: number; updatedAt: number; messages: CloudMessage[] };

export type PutResult =
  | { saved: true; updatedAt: number }
  | { saved: false; reason: "tombstone" | "stale"; updatedAt: number }
  | { saved: false; reason: "limit"; code: "messages" | "sessions" | "message_size" | "session_size" }
  /** 改造 A 执行点 4：方案权益容量不足（used = 超限后总字节，limit = capacityBytes） */
  | { saved: false; reason: "capacity"; code: "capacity"; used: number; limit: number };

/** GET：全量拉取（full 参数仅为旧契约兼容占位——本实现始终带正文；固定 ≤3 次 SELECT 消除 N+1） */
export function pullSessions(db: Db, userId: string): { sessions: CloudSession[]; deleted: Record<string, number> } {
  const rows = db.select().from(aiSessions).where(eq(aiSessions.userId, userId)).all();
  const tombRows = db.select().from(aiTombstones).where(eq(aiTombstones.userId, userId)).all();
  const deleted: Record<string, number> = {};
  for (const t of tombRows) deleted[t.sessionId] = t.deletedAt;

  // P-107：批量 1 次查本会话消息（按 user_id + session_id IN 收口），JS 内按 sessionId 分组
  const bySession = new Map<string, Array<typeof aiMessages.$inferSelect>>();
  if (rows.length) {
    const allMsgs = db.select().from(aiMessages)
      .where(and(eq(aiMessages.userId, userId), inArray(aiMessages.sessionId, rows.map((r) => r.id)))).all();
    for (const m of allMsgs) {
      const arr = bySession.get(m.sessionId);
      if (arr) arr.push(m);
      else bySession.set(m.sessionId, [m]);
    }
  }
  const sessions: CloudSession[] = rows.map((row) => ({
    id: row.id,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    messages: (bySession.get(row.id) ?? [])
      .sort((a, b) => a.idx - b.idx)
      .map((m) => ({ role: m.role, content: m.content, at: m.at })),
  }));
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return { sessions, deleted };
}

/** PUT：LWW upsert + 墓碑复活收敛 + 体积/条数限额 + 方案权益容量（改造 A 执行点 4）。
 *  capacityBytes：用户云端占用（AI 消息字节 + 快照字节）上限；缺省/≤0 = 不校验（旧调用兼容）。 */
export function putSession(
  db: Db,
  userId: string,
  id: string,
  body: { title?: unknown; createdAt?: unknown; updatedAt?: unknown; messages?: unknown },
  now = Date.now(),
  capacityBytes?: number,
): PutResult {
  // A-113：钳制到 [0, now + 5min] 容差区间；超过 5min 的未来时间戳钳回服务端 now（在上界内，
  // 既不锁死紧随其后的真实时间更新，也不能越过 deletedAt=now 的墓碑复活），无效值回退 now。
  const rawUpdatedAt = Number(body.updatedAt);
  const maxAllowedUpdatedAt = now + MAX_UPDATED_AT_SKEW_MS;
  const incomingUpdatedAt = !Number.isFinite(rawUpdatedAt)
    ? now
    : rawUpdatedAt > maxAllowedUpdatedAt
      ? now
      : Math.min(Math.max(0, rawUpdatedAt), maxAllowedUpdatedAt);

  // 墓碑优先：客户端携带的 updatedAt 不新于删除时间 → 忽略（幂等；客户端下次拉取收敛）
  const tomb = db.select().from(aiTombstones).where(and(eq(aiTombstones.userId, userId), eq(aiTombstones.sessionId, id))).get();
  if (tomb && incomingUpdatedAt <= tomb.deletedAt) {
    return { saved: false, reason: "tombstone", updatedAt: tomb.deletedAt };
  }

  // LWW：已有会话更新（updatedAt 更大）→ 拒绝旧写入（非错误；客户端下次拉取取回胜出版本）
  const existing = db.select().from(aiSessions).where(and(eq(aiSessions.userId, userId), eq(aiSessions.id, id))).get();
  if (existing && existing.updatedAt > incomingUpdatedAt) {
    return { saved: false, reason: "stale", updatedAt: existing.updatedAt };
  }

  // 消息规范化（旧实现同形：role 截断 16 字、content 字符串化、at 数字）
  const rawMsgs = Array.isArray(body.messages) ? (body.messages as unknown[]) : [];
  if (rawMsgs.length > MAX_MESSAGES) return { saved: false, reason: "limit", code: "messages" };
  const messages: CloudMessage[] = rawMsgs.map((m) => {
    const obj = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
    return {
      role: String(obj.role ?? "user").slice(0, 16),
      content: canonicalContent(String(obj.content ?? "")),
      at: Number(obj.at) || 0,
    };
  });
  // P2-3 加固：单条消息 ≤32KB、会话正文 ≤512KB（字节口径，Buffer.byteLength）
  let totalBytes = 0;
  for (const m of messages) {
    const bytes = Buffer.byteLength(m.content, "utf8");
    if (bytes > MAX_MESSAGE_BYTES) return { saved: false, reason: "limit", code: "message_size" };
    totalBytes += bytes;
  }
  if (totalBytes > MAX_SESSION_BYTES) return { saved: false, reason: "limit", code: "session_size" };

  // 容量执行点（改造 A 执行点 4）：云端占用 = 其他会话消息字节（覆盖写语义下本会话旧字节
  // 不占新容量）+ 本会话新字节 + 快照字节 > capacityBytes → 拒绝（used/limit 回传 413 响应体）
  if (capacityBytes != null && capacityBytes > 0) {
    const snap = db.select({ size: syncSnapshots.size }).from(syncSnapshots).where(eq(syncSnapshots.userId, userId)).get();
    const otherBytes = sessionsBytesExcluding(db, userId, id) + (snap?.size ?? 0);
    const used = otherBytes + totalBytes;
    if (used > capacityBytes) {
      return { saved: false, reason: "capacity", code: "capacity", used, limit: capacityBytes };
    }
  }

  // 会话数上限（仅新建时计数；复活/更新不受限）
  if (!existing && !tomb) {
    const countRow = db.select({ n: sql<number>`COUNT(*)` }).from(aiSessions).where(eq(aiSessions.userId, userId)).get();
    if (Number(countRow?.n ?? 0) >= MAX_SESSIONS) return { saved: false, reason: "limit", code: "sessions" };
  }

  const title = String(body.title ?? "").slice(0, 100) || "新对话";
  // 客户端 push 未带 createdAt 时保留服务端已有创建时间，不被 updatedAt 覆盖
  const createdAt = existing ? (Number(body.createdAt) || Number(existing.createdAt) || incomingUpdatedAt) : (Number(body.createdAt) || incomingUpdatedAt);
  db.transaction(() => {
    if (existing) {
      // 更新/删旧消息都限定 (user_id, id)：id 已非全局唯一，漏 userId 会改到别人的同 id 会话
      db.update(aiSessions).set({ title, createdAt, updatedAt: incomingUpdatedAt })
        .where(and(eq(aiSessions.userId, userId), eq(aiSessions.id, id))).run();
      db.delete(aiMessages).where(and(eq(aiMessages.userId, userId), eq(aiMessages.sessionId, id))).run();
    } else {
      db.insert(aiSessions).values({ id, userId, title, createdAt, updatedAt: incomingUpdatedAt }).run();
    }
    if (messages.length) {
      db.insert(aiMessages)
        .values(messages.map((m, idx) => ({ userId, sessionId: id, idx, role: m.role, content: m.content, at: m.at })))
        .run();
    }
    // 复活收敛：保存即删除墓碑
    if (tomb) db.delete(aiTombstones).where(and(eq(aiTombstones.userId, userId), eq(aiTombstones.sessionId, id))).run();
  });
  // 写路径失效用量缓存（me/usage 的 aiSessions/bytesUsed 30s 缓存，写后须立即可见）
  invalidateUsageCache(userId);
  return { saved: true, updatedAt: incomingUpdatedAt };
}

/** DELETE 单会话：幂等墓碑（不存在也写） */
export function deleteSession(db: Db, userId: string, id: string, now = Date.now()): void {
  db.transaction(() => {
    db.delete(aiSessions).where(and(eq(aiSessions.userId, userId), eq(aiSessions.id, id))).run();
    db.insert(aiTombstones).values({ userId, sessionId: id, deletedAt: now })
      .onConflictDoUpdate({ target: [aiTombstones.userId, aiTombstones.sessionId], set: { deletedAt: now } })
      .run();
  });
  invalidateUsageCache(userId);
}

/** DELETE 全部：清空并全部写墓碑（旧实现 cleared 语义） */
export function clearSessions(db: Db, userId: string, now = Date.now()): void {
  const ids = db.select({ id: aiSessions.id }).from(aiSessions).where(eq(aiSessions.userId, userId)).all().map((r) => r.id);
  db.transaction(() => {
    // ids 虽已按 user 过滤，仍叠加 userId 条件：复合主键下他人同 id 行不可波及
    if (ids.length) db.delete(aiSessions).where(and(eq(aiSessions.userId, userId), inArray(aiSessions.id, ids))).run();
    for (const id of ids) {
      db.insert(aiTombstones).values({ userId, sessionId: id, deletedAt: now })
        .onConflictDoUpdate({ target: [aiTombstones.userId, aiTombstones.sessionId], set: { deletedAt: now } })
        .run();
    }
  });
  invalidateUsageCache(userId);
}

// 孤立 UTF-16 代理项在 better-sqlite3 绑定时会形成 CESU-8 存储，读回 JS 后变成 3 个 U+FFFD，
// 使 SQL LENGTH(CAST(... AS BLOB)) 与 JS Buffer.byteLength 漂移。入库前统一规范为单个 U+FFFD（标准 UTF-8 3 字节），
// 保证落盘 BLOB 字节数与 JS UTF-8 字节数逐字节等价（合法 emoji 代理对不受影响）。
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const canonicalContent = (s: string): string => s.replace(LONE_SURROGATE_RE, "\uFFFD");

const MESSAGE_BYTES_SUM_SQL = sql<number>`COALESCE(SUM(LENGTH(CAST(${aiMessages.content} AS BLOB))), 0)`;

/** 会话占用统计（me/usage 展示：count + 正文字节；SQL COUNT/SUM 聚合不拉正文进 JS） */
export function sessionsUsage(db: Db, userId: string): { count: number; bytes: number } {
  const cnt = db.select({ n: sql<number>`COUNT(*)` }).from(aiSessions).where(eq(aiSessions.userId, userId)).get();
  const b = db.select({ bytes: MESSAGE_BYTES_SUM_SQL }).from(aiMessages).where(eq(aiMessages.userId, userId)).get();
  return { count: Number(cnt?.n ?? 0), bytes: Number(b?.bytes ?? 0) };
}

/** AI 消息字节合计（排除单会话——容量覆盖写语义：被覆盖会话的旧字节不占新容量） */
export function sessionsBytesExcluding(db: Db, userId: string, excludeSessionId: string): number {
  // SQLite LENGTH(CAST(content AS BLOB)) = UTF-8 字节数，与 Buffer.byteLength(content, "utf8") 等价
  const r = db.select({ bytes: MESSAGE_BYTES_SUM_SQL }).from(aiMessages)
    .where(and(eq(aiMessages.userId, userId), ne(aiMessages.sessionId, excludeSessionId))).get();
  return Number(r?.bytes ?? 0);
}
