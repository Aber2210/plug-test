import { and, eq, gt, inArray } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiMessages, aiSessions, aiUsage, session, subscriptions, syncSnapshots } from "../db/schema.js";
import type { Entitlements, PlanDef } from "./features.js";
import type { RuntimeConfig } from "./runtime-config.js";
import { writeAudit } from "./audit.js";
import { localToday } from "../lib/date.js";

/**
 * 权益域（改造 A，2026-11；R1-code P0-1/P1-3 修复，2026-11-04）：
 * - planKeyOf：**全服务唯一「生效方案键」实现**（路由/权益/配额/目录全部走它）：
 *   无订阅行 → free；订阅行 plan 不在运行时方案表 → free + 审计 warn（进程内去重）；
 *   **periodEnd 已过期 → free**（R1-code P0-1：过期=按 free 执行，续费立即恢复——
 *   四个执行点 AI 配额/设备数/同步门控/容量因此全部随 planKeyOf 过期回落）；
 * - entitlementsOf：方案键 → 权益五项（未知键回落 free）；
 * - devicesActive：活跃会话数（session 表未过期行 expiresAt > now，设备数上限口径）；
 * - usageScan / bytesUsed：云端占用 = ai_messages content 字节 + sync snapshot 字节
 *   （R1-code P2-2：user 级 30s 缓存——me/usage 单请求内只扫一遍消息正文，aiSessions/
 *   snapshots 统计与 bytesUsed 共用同一缓存，不再双扫）；
 * - checkDeviceLimit：session.create 钩子用（admin 角色豁免）；
 * - usageOf：me/usage 与 subscription 视图的 usage 三字段单一数据源。
 *
 * 过期口径（统一三处矛盾注释为同一句话）：**过期 = 按 free 执行，续费立即恢复。**
 * - 订阅行 plan 字段随行保留（管理台/续费可见原档），生效档一律经 planKeyOf 判定；
 * - 无定时降档任务：过期与否逐请求现读 periodEnd，续费（settleOrder 延长 periodEnd）
 *   或管理台改档即时恢复 pro 口径。
 */

/** 订阅行 → 生效方案键（单一实现；无行/未知档/已过期 → free；未知档审计 warn 一次） */
export function planKeyOf(db: Db, runtime: RuntimeConfig, userId: string, now = Date.now()): string {
  const sub = db.select().from(subscriptions).where(eq(subscriptions.userId, userId)).get();
  if (!sub || !sub.plan) return "free";
  // 方案存在性校验（R1-code P1-3：管理台删除/改名方案键时不再「未知档原样返回」）
  if (!runtime.plans[sub.plan]) {
    warnUnknownPlan(db, userId, sub.plan);
    return "free";
  }
  // periodEnd 过期门（R1-code P0-1）：0 = 无限期（历史兼容/管理台改档未设期）；>0 且 ≤now = 过期
  if (sub.periodEnd > 0 && sub.periodEnd <= now) return "free";
  return sub.plan;
}

/** 未知档审计去重（进程内：同 user+plan 只 warn 一次，防逐请求刷审计） */
const unknownPlanWarned = new Set<string>();
function warnUnknownPlan(db: Db, userId: string, plan: string): void {
  const key = `${userId}:${plan}`;
  if (unknownPlanWarned.has(key)) return;
  unknownPlanWarned.add(key);
  try {
    writeAudit(db, {
      action: "plan.fallback",
      actor: "system",
      target: userId,
      detail: JSON.stringify({ reason: "plan_not_found", plan }),
    });
  } catch {
    // 审计失败不阻塞权益判定
  }
}

/** 生效权益五项（内置方案 ← config.json/管理台层已并入 runtime.plans） */
export function entitlementsOf(runtime: RuntimeConfig, planKey: string): Entitlements {
  const plan: PlanDef = runtime.plans[planKey] ?? runtime.plans["free"]!;
  return plan.entitlements;
}

/** 活跃会话数（设备数口径：仅统计 expiresAt > now 的未过期会话；已过期未物理删除的行不计入，A-120） */
export function devicesActive(db: Db, userId: string, now = Date.now()): number {
  return db.select({ id: session.id }).from(session)
    .where(and(eq(session.userId, userId), gt(session.expiresAt, new Date(now)))).all().length;
}

// ---- 云端占用扫描（user 级 30s 缓存：me/usage 单请求只扫一遍消息正文，R1-code P2-2） ----

type UsageScan = { at: number; sessionCount: number; aiBytes: number; snapCount: number; snapBytes: number };
const usageCache = new Map<string, UsageScan>();
const USAGE_CACHE_TTL = 30_000;

/** 清空某用户用量缓存（写路径可调用；当前 TTL 30s 已够小，保留扩展点） */
export function invalidateUsageCache(userId: string): void {
  usageCache.delete(userId);
}

/** 清空全部用量缓存（跨用户批量写路径调用：快照 GC 可能清理任意用户的过期快照） */
export function invalidateAllUsageCaches(): void {
  usageCache.clear();
}

/** 单趟扫描：AI 会话数/消息字节 + 快照数/字节（缓存 30s；容量执行点不经此——见下注） */
function usageScan(db: Db, userId: string, now: number): UsageScan {
  const hit = usageCache.get(userId);
  if (hit && now - hit.at < USAGE_CACHE_TTL) return hit;
  const sessionIds = db.select({ id: aiSessions.id }).from(aiSessions).where(eq(aiSessions.userId, userId)).all().map((r) => r.id);
  let aiBytes = 0;
  if (sessionIds.length) {
    const msgs = db.select({ content: aiMessages.content }).from(aiMessages)
      .where(and(eq(aiMessages.userId, userId), inArray(aiMessages.sessionId, sessionIds))).all();
    for (const m of msgs) aiBytes += Buffer.byteLength(m.content, "utf8");
  }
  const snap = db.select({ size: syncSnapshots.size }).from(syncSnapshots).where(eq(syncSnapshots.userId, userId)).get();
  const scan: UsageScan = { at: now, sessionCount: sessionIds.length, aiBytes, snapCount: snap ? 1 : 0, snapBytes: snap?.size ?? 0 };
  usageCache.set(userId, scan);
  return scan;
}

/** 云端占用字节 = AI 消息字节 + 快照字节（展示口径；走 30s 缓存）。
 *  容量执行点（ai-sessions putSession / syncPush）不用本函数——它们需要写入即生效的精确值，
 *  各自用 sessionsBytesExcluding / syncPush 内部口径（见 R1-code P2-2 分工注）。 */
export function bytesUsed(db: Db, userId: string, now = Date.now()): number {
  const s = usageScan(db, userId, now);
  return s.aiBytes + s.snapBytes;
}

/** usage 三字段（me/usage 与 subscription 视图共用；一次拿全，插件端直接渲染看板） */
export function usageOf(db: Db, runtime: RuntimeConfig, userId: string, now = Date.now()): {
  aiUsedToday: number;
  devicesActive: number;
  bytesUsed: number;
} {
  void runtime;
  const row = db.select().from(aiUsage).where(and(eq(aiUsage.userId, userId), eq(aiUsage.date, localToday(now)))).get();
  return {
    aiUsedToday: row?.used ?? 0,
    devicesActive: devicesActive(db, userId),
    bytesUsed: bytesUsed(db, userId, now),
  };
}

/** me/usage 旧字段同源统计（与 usageOf 同一趟缓存扫描；R1-code P2-2：不再各自全量扫消息正文） */
export function usageBreakdown(db: Db, userId: string, now = Date.now()): {
  aiSessions: { count: number; bytes: number };
  snapshots: { count: number; bytes: number };
} {
  const s = usageScan(db, userId, now);
  return {
    aiSessions: { count: s.sessionCount, bytes: s.aiBytes },
    snapshots: { count: s.snapCount, bytes: s.snapBytes },
  };
}

/**
 * 设备数执行点（session.create.before 钩子调用）：
 * - admin 角色豁免（运营账号不设限）；
 * - devices ≤ 0 视为未设限（防御）；
 * - 活跃会话数 ≥ devices → 拒绝新会话（kind=plan，双语由调用方渲染）。
 * 说明：生效档经 planKeyOf（含过期门）——过期订阅按 free.devices 执行，续费立即恢复。
 */
export function checkDeviceLimit(
  db: Db,
  runtime: RuntimeConfig,
  user: { id: string; role?: string | null },
): { ok: true } | { ok: false; devices: number; active: number } {
  if (user.role === "admin") return { ok: true };
  const ent = entitlementsOf(runtime, planKeyOf(db, runtime, user.id));
  if (ent.devices <= 0) return { ok: true };
  const active = devicesActive(db, user.id);
  if (active >= ent.devices) return { ok: false, devices: ent.devices, active };
  return { ok: true };
}

/** 快照同步门控（执行点 3）：任一同步域为 true 即放行；返回放行的域列表（响应头标注用） */
export function syncDomains(ent: Entitlements): string[] {
  const domains: string[] = [];
  if (ent.syncTabs) domains.push("tabs");
  if (ent.syncReadlater) domains.push("readlater");
  return domains;
}

/** 容量执行点（执行点 4）：currentBytes + delta > capacityBytes（capacityBytes ≤0 视为 0 容量） */
export function checkCapacity(capacityBytes: number, currentBytes: number, deltaBytes: number): { ok: true } | { ok: false; used: number; limit: number } {
  const used = currentBytes + deltaBytes;
  if (used > capacityBytes) return { ok: false, used, limit: capacityBytes };
  return { ok: true };
}
