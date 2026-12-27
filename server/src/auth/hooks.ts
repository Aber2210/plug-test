import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiMessages, aiSessions, aiTombstones, aiUsage, orders, subscriptions, user } from "../db/schema.js";
import { writeAudit } from "../services/audit.js";
import type { AppConfig } from "../config.js";

/**
 * better-auth 生命周期钩子（02 §4.1：src/auth/hooks.ts）。
 */

/**
 * 注销级联清理（01 P1-4 / 02 安全红线第 4 条）：
 * 挂在 user.deleteUser.beforeDelete —— better-auth 随后删除 user 行，
 * 外键 ON DELETE CASCADE 兜底（subscriptions/ai_usage/ai_sessions/ai_tombstones）。
 * 订单不删除：匿名化（user_id 置空串，无外键约束），保留对账与运营痕迹。
 */
export async function cascadeDeleteUserData(db: Db, userId: string): Promise<void> {
  const sessionRows = db.select({ id: aiSessions.id }).from(aiSessions).where(eq(aiSessions.userId, userId)).all();
  const sessionIds = sessionRows.map((r) => r.id);
  if (sessionIds.length > 0) {
    // 删消息同样限定 userId：复合主键（迁移 0002）下他人可能持有相同 session id，不可级联误伤
    db.delete(aiMessages).where(and(eq(aiMessages.userId, userId), inArray(aiMessages.sessionId, sessionIds))).run();
  }
  db.delete(aiSessions).where(eq(aiSessions.userId, userId)).run();
  db.delete(aiTombstones).where(eq(aiTombstones.userId, userId)).run();
  db.delete(aiUsage).where(eq(aiUsage.userId, userId)).run();
  db.delete(subscriptions).where(eq(subscriptions.userId, userId)).run();
  // 订单匿名化（02 P1-4）：user_id 置空串；匿名化订单保留金额/渠道/状态供运营核对
  db.update(orders).set({ userId: "" }).where(eq(orders.userId, userId)).run();
}

/**
 * ADMIN_BOOTSTRAP_EMAIL 引导（02 §4.3 第 6 条）：该邮箱注册后自动授予 admin 角色。
 * 机制：better-auth databaseHooks.user.create.after（注册事务后触发）。
 */
export function adminBootstrapHook(db: Db, config: AppConfig) {
  return async (created: { id: string; email: string }): Promise<void> => {
    if (!config.adminBootstrapEmail) return;
    if (created.email.trim().toLowerCase() !== config.adminBootstrapEmail) return;
    db.update(user).set({ role: "admin" }).where(eq(user.id, created.id)).run();
  };
}

/**
 * 启动期补授：管理员邮箱可能在配置该 env 之前已注册（或上一次授予被中断），
 * 启动时检查一次并补授 admin 角色，保证「配置即生效」。
 */
export function ensureAdminBootstrap(db: Db, config: AppConfig): { granted: boolean; email: string } {
  if (!config.adminBootstrapEmail) return { granted: false, email: "" };
  const row = db.select().from(user).where(eq(user.email, config.adminBootstrapEmail)).get();
  if (!row || row.role === "admin") return { granted: false, email: config.adminBootstrapEmail };
  db.update(user).set({ role: "admin" }).where(eq(user.id, row.id)).run();
  writeAudit(db, { action: "register", actor: row.email, detail: "startup admin bootstrap granted" });
  return { granted: true, email: config.adminBootstrapEmail };
}
