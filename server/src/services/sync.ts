import { eq, lt } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { syncSnapshots } from "../db/schema.js";
import { bytesUsed, checkCapacity, invalidateAllUsageCaches, invalidateUsageCache } from "./entitlements.js";

/**
 * 快照同步 v2（01 裁决 16 / 00 冲突裁决 2：实施 P1）——对齐 js/sync.js 账号通道契约
 * （读透实装的客户端形状，服务端按其既定行为实现）：
 *
 * push（POST /api/v2/sync?base_version=N，Authorization Bearer，body=同步快照 JSON（batch-06 C1 后 moox-sync/1；历史 keptab-sync/1））：
 *   - 乐观锁：base_version > 0 且云端 version > base → 409（客户端提示「云端已有更新的版本，请先拉取合并」；
 *     客户端读 res.json.errmsg —— v1 形状；v2 形状为 {error:{code:"SYNC_CONFLICT",...}}）；
 *   - base_version >= 云端 version（含从未同步 base=0）→ 接受，version = 云端+1；
 *     响应 {version:N}（客户端 saveSettings lastSyncVersion = j.version）。
 * pull（GET /api/v2/sync，header If-Moox-Version:N）：
 *   - 云端 version === N → 304（客户端跳过合并）；
 *   - 无快照 → 404（客户端按「云端暂无备份数据」处理并继续 push）；
 *   - 200：body = 快照 JSON 原文（**不包裹**——客户端 mergeSnapshot 校验 remote.format === 'moox-sync/1'（历史 keptab-sync/1）），
 *     header X-Moox-Version = 云端 version。
 * GC：90 天未更新的快照行删除（与客户端墓碑 90 天 GC 对齐；MOOX_SYNC_RETENTION_DAYS）。
 * 体积：单账号快照 ≤ MOOX_SYNC_MAX_BYTES（默认 2MB，与全局 bodyLimit 一致）。
 */

/** changed=true 表示真实写入新版本；同内容去重未落库为 false（调用方仅在 changed 时广播） */
export type PushResult =
  | { ok: true; version: number; changed: boolean }
  | { ok: false; code: "conflict"; cloudVersion: number }
  | { ok: false; code: "bad_format" | "too_large"; maxBytes?: number }
  | { ok: false; code: "owner_mismatch" }
  | { ok: false; code: "capacity"; used: number; limit: number };

// batch-06 C1：客户端写 moox-sync/1（新），历史快照为 keptab-sync/1——push 双格式兼容读；
// 快照原文直出（format 字段随原文返回），客户端侧自行双格式校验。
const SYNC_FORMAT = "moox-sync/1";
const SYNC_FORMAT_LEGACY = "keptab-sync/1";

/** 快照比对归一：剔除易变时间戳（exportedAt=导出时刻；settings.updatedAt=客户端每次
 * saveSettings 都刷新）。其余字段键序由客户端构造顺序保证稳定。两个易变字段不剔除时，
 * SSE 触发的客户端回推永远与云端不同 → 无限 ping-pong 虚增版本（波次 V 实测）。 */
function withoutExportedAt(data: string): string {
  try {
    const o = JSON.parse(data) as Record<string, unknown>;
    delete o.exportedAt;
    if (o.settings && typeof o.settings === "object") {
      const st = { ...(o.settings as Record<string, unknown>) };
      delete st.updatedAt;
      o.settings = st;
    }
    return JSON.stringify(o);
  } catch {
    return data;
  }
}

/** push：base_version 乐观锁 + 全量覆盖写（同内容幂等去重——v1 语义，防 SSE 回推 ping-pong 虚增）。
 *  capacityBytes（改造 A 执行点 4）：用户云端占用（AI 消息字节 + 快照字节）超出方案权益 → capacity 拒绝。 */
export function syncPush(
  db: Db,
  ctx: { userId: string; body: unknown; baseVersion: number; maxBytes: number; capacityBytes?: number },
): PushResult {
  const remote = ctx.body;
  if (!remote || typeof remote !== "object" || (remote as Record<string, unknown>).format !== SYNC_FORMAT && (remote as Record<string, unknown>).format !== SYNC_FORMAT_LEGACY) {
    return { ok: false, code: "bad_format" };
  }
  // RESID-MULTITAB-COOKIE（A-241）：显式携带非空 ownerId 时必须与当前会话账号一致；
  // 缺省（旧客户端）向后兼容放行且不改写快照原文，避免版本/去重漂移。
  const oid = (remote as Record<string, unknown>).ownerId;
  const hasOwner = (typeof oid === "string" && oid.trim() !== "") || (typeof oid === "number" && Number.isFinite(oid));
  if (hasOwner && String(oid) !== String(ctx.userId)) {
    return { ok: false, code: "owner_mismatch" };
  }
  const data = JSON.stringify(remote);
  const size = Buffer.byteLength(data, "utf8");
  if (size > ctx.maxBytes) return { ok: false, code: "too_large", maxBytes: ctx.maxBytes };
  // 容量执行点：云端总占用（AI 消息字节 + 本次快照字节）> capacityBytes → capacity 拒绝（≤0 视为未设限）
  if (ctx.capacityBytes != null && ctx.capacityBytes > 0) {
    const row0 = db.select({ size: syncSnapshots.size }).from(syncSnapshots).where(eq(syncSnapshots.userId, ctx.userId)).get();
    const otherBytes = bytesUsed(db, ctx.userId) - (row0?.size ?? 0); // 非 AI 消息字节（快照按覆盖写替换）
    const verdict = checkCapacity(ctx.capacityBytes, otherBytes, size);
    if (!verdict.ok) return { ok: false, code: "capacity", used: verdict.used, limit: verdict.limit };
  }

  const now = Date.now();
  const row = db.select().from(syncSnapshots).where(eq(syncSnapshots.userId, ctx.userId)).get();
  const cloudVersion = row?.version ?? 0;
  // 同内容去重（v1 契约：客户端合并后回推与云端一致 → 不落库不增版本、不再广播）。
  // 缺失时 SSE change → 客户端 pull → autoSync 回推 → change… 形成无限 ping-pong（波次 V 实测回归）。
  // 比较剔除 exportedAt（客户端每次导出都取 now()，属易变字段；v1 比较同样忽略它）。
  if (row && withoutExportedAt(row.data) === withoutExportedAt(data)) {
    return { ok: true, version: cloudVersion, changed: false };
  }
  // 乐观锁：客户端基准落后于云端 → 409（先拉取合并）；基准超前（服务端曾重置）→ 接受自愈
  if (ctx.baseVersion > 0 && cloudVersion > ctx.baseVersion) {
    return { ok: false, code: "conflict", cloudVersion };
  }
  const version = cloudVersion + 1;
  if (row) {
    db.update(syncSnapshots).set({ version, data, size, updatedAt: now }).where(eq(syncSnapshots.userId, ctx.userId)).run();
  } else {
    db.insert(syncSnapshots).values({ userId: ctx.userId, version, data, size, createdAt: now, updatedAt: now }).run();
  }
  // 写路径失效用量缓存（30s TTL：否则 push 后 me/usage 的 snapshots 统计读到旧值）
  invalidateUsageCache(ctx.userId);
  return { ok: true, version, changed: true };
}

export type PullResult =
  | { ok: true; data: string; version: number }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "not_modified"; version: number };

/** pull：If-Moox-Version 条件拉取（一致 → 304） */
export function syncPull(db: Db, userId: string, ifVersion: number): PullResult {
  const row = db.select().from(syncSnapshots).where(eq(syncSnapshots.userId, userId)).get();
  if (!row) return { ok: false, code: "not_found" };
  if (ifVersion > 0 && row.version === ifVersion) return { ok: false, code: "not_modified", version: row.version };
  return { ok: true, data: row.data, version: row.version };
}

/** 保留期 GC：超期快照删除（push/pull 时惰性执行； tombstones 在快照体内随 GC 语义由客户端处理） */
export function gcSyncSnapshots(db: Db, retentionDays: number, now = Date.now()): number {
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  const gone = db.delete(syncSnapshots).where(lt(syncSnapshots.updatedAt, cutoff)).run();
  // GC 跨用户删除（无法逐个定位），行数>0 时整体失效用量缓存：避免 30s 窗口内
  // bytesUsed 含已被 GC 的幻影字节 → 容量算术假 413（R3-code N3）
  if (gone.changes > 0) invalidateAllUsageCaches();
  return gone.changes;
}

/** batch-07 F-13：保留期 GC 的进程级调度。
 *  F-05 之前是每次 push/pull 全表 DELETE；F-05 改为 1% 概率（仍把清理时点绑在请求上）。
 *  这里改为固定间隔后台执行（默认 1 小时），路由不再触发 GC：
 *  - 清理成本与请求量解耦，单次仍走 idx_sync_snapshots_updated；
 *  - unref() 让定时器不阻止进程退出（CLI/测试场景友好）；
 *  - GC 失败只吞掉本次，不影响请求路径。 */
export function startSyncGcTimer(
  db: Db,
  retentionDays: number,
  intervalMs = 60 * 60 * 1000,
): NodeJS.Timeout {
  const timer = setInterval(() => {
    try { gcSyncSnapshots(db, retentionDays); } catch { /* 维护任务失败不抛出 */ }
  }, intervalMs);
  timer.unref?.();
  return timer;
}
