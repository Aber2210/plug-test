import { inArray, lt } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiUsageLog, auditLogs } from "../db/schema.js";

/**
 * N-117 审计日志与 AI 用量流水保留期 GC（分批删除，单批 ≤5000 行，防长事务锁库）：
 * - MOOX_AUDIT_RETENTION_DAYS（默认 180，0 = 关闭）清理 audit_logs.at 超期行；
 * - MOOX_USAGE_LOG_RETENTION_DAYS（默认 90，0 = 关闭）清理 ai_usage_log.at 超期行；
 * - 定时器 intervalMs 默认 1 小时，unref() 不阻进程退出，返回 { stop() } 句柄。
 */

const BATCH_SIZE = 5000;
const DAY_MS = 86_400_000;

export type RetentionGcResult = { auditDeleted: number; usageLogDeleted: number };

export function runRetentionGcOnce(
  db: Db,
  auditDays: number,
  usageLogDays: number,
  now = Date.now(),
): RetentionGcResult {
  let auditDeleted = 0;
  if (auditDays > 0) {
    const cutoff = now - auditDays * DAY_MS;
    for (;;) {
      const ids = db.select({ id: auditLogs.id }).from(auditLogs).where(lt(auditLogs.at, cutoff)).limit(BATCH_SIZE).all().map((r) => r.id);
      if (!ids.length) break;
      const res = db.delete(auditLogs).where(inArray(auditLogs.id, ids)).run();
      auditDeleted += res.changes;
      if (res.changes === 0) break;
    }
  }

  let usageLogDeleted = 0;
  if (usageLogDays > 0) {
    const cutoff = now - usageLogDays * DAY_MS;
    for (;;) {
      const ids = db.select({ id: aiUsageLog.id }).from(aiUsageLog).where(lt(aiUsageLog.at, cutoff)).limit(BATCH_SIZE).all().map((r) => r.id);
      if (!ids.length) break;
      const res = db.delete(aiUsageLog).where(inArray(aiUsageLog.id, ids)).run();
      usageLogDeleted += res.changes;
      if (res.changes === 0) break;
    }
  }

  return { auditDeleted, usageLogDeleted };
}

export function startRetentionGcTimer(
  db: Db,
  auditDays: number,
  usageLogDays: number,
  intervalMs = 3_600_000,
): { stop: () => void } {
  const timer = setInterval(() => {
    try {
      runRetentionGcOnce(db, auditDays, usageLogDays);
    } catch {
      /* 后台保留清理失败不抛出、不影响服务运行，下个周期重试 */
    }
  }, intervalMs);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}
