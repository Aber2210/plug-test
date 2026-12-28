import { and, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiUsage } from "../db/schema.js";
import { localToday } from "../lib/date.js";

/**
 * AI 配额（01 P1-3 / 02 P1-6 根治面）：请求级计数事务化。
 * - 受理时在 SQLite 事务内「预留」used+1（检查与累加原子，杜绝并发超扣）；
 * - 上游失败回滚 used-1——「上游 5xx 也扣次数」不再发生；
 * - 超配 429 响应体携带 {used, quota, resetAt}（01 §5.3：三处展示同源）。
 * 说明：SQLite 同步事务天然串行，better-sqlite3 同步 API 保证检查+写入原子。
 * 配额数值统一口径（与 features.ts Entitlements.aiSummariesDaily 注释一致）：
 *   quota < 0（如 -1）= 不限次数；quota === 0 = 禁用（0 次，任何请求均 429）；quota > 0 = 每日上限。
 */

export type QuotaReserveResult =
  | { ok: true; used: number; date: string }
  | { ok: false; used: number; quota: number; resetAt: number };

/** 本地当日配额预留；quota 为该账号方案当日上限（<0 不限、===0 禁用、>0 上限次数）；返回预留日期 date */
export function reserveAiQuota(db: Db, userId: string, quota: number, now = Date.now()): QuotaReserveResult {
  const date = localToday(now);
  const resetAt = nextLocalMidnight(now);
  return db.transaction((tx) => {
    const row = tx.select().from(aiUsage).where(and(eq(aiUsage.userId, userId), eq(aiUsage.date, date))).get();
    const used = row?.used ?? 0;
    if (quota >= 0 && used >= quota) {
      return { ok: false as const, used, quota, resetAt };
    }
    if (row) {
      tx.update(aiUsage).set({ used: used + 1 }).where(and(eq(aiUsage.userId, userId), eq(aiUsage.date, date))).run();
    } else {
      tx.insert(aiUsage).values({ userId, date, used: 1 }).run();
    }
    return { ok: true as const, used: used + 1, date };
  });
}

/**
 * 上游失败回滚预留（N-129：按预留日期 date 回滚，防跨午夜误扣次日；已为 0 时忽略——防御性）。
 * 兼容签名：第三参可传 now 毫秒数（date 第四参指定预留日）或直接传预留日字符串（第三参），
 * 缺省 date 时回落 localToday(now) 保持旧调用方行为。
 */
export function rollbackAiQuota(db: Db, userId: string, nowOrDate: number | string = Date.now(), date?: string): void {
  const targetDate = typeof nowOrDate === "string" ? nowOrDate : (date ?? localToday(nowOrDate));
  db.transaction((tx) => {
    const row = tx.select().from(aiUsage).where(and(eq(aiUsage.userId, userId), eq(aiUsage.date, targetDate))).get();
    if (!row || row.used <= 0) return;
    tx.update(aiUsage).set({ used: row.used - 1 }).where(and(eq(aiUsage.userId, userId), eq(aiUsage.date, targetDate))).run();
  });
}

/** 次日本地零点（resetAt，毫秒） */
function nextLocalMidnight(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/** 当日已用量（不预留；展示用） */
export function aiUsedToday(db: Db, userId: string, now = Date.now()): number {
  const row = db.select().from(aiUsage).where(and(eq(aiUsage.userId, userId), eq(aiUsage.date, localToday(now)))).get();
  return row?.used ?? 0;
}
