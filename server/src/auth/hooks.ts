import { createHash } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiMessages, aiSessions, aiTombstones, aiUsage, aiUsageLog, auditLogs, orders, subscriptions, user } from "../db/schema.js";
import { verification } from "../db/auth-schema.js";
import { writeAudit } from "../services/audit.js";
import type { AppConfig } from "../config.js";

/**
 * better-auth 生命周期钩子（02 §4.1：src/auth/hooks.ts）。
 */

/** N-105 审计不可逆匿名标识：'anon-' + sha256(lowercase(email)) 前 16 位十六进制（不回写明文邮箱） */
export function anonAuditActor(email: string): string {
  return "anon-" + createHash("sha256").update(String(email).toLowerCase()).digest("hex").slice(0, 16);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 注销级联清理（01 P1-4 / 02 安全红线第 4 条；N-105 PII 清理 + N-106 原子事务）：
 * - 挂在 user.deleteUser.beforeDelete；所有删改包进单个显式 db.transaction，钩子内部任一步失败
 *   （含 SQLite 约束/trigger 故障注入）全部回滚，不留半清理状态。
 *   （better-auth 1.7.x 源码 `dist/api/routes/update-user.mjs:330-336` 中 beforeDelete 与随后的
 *    internalAdapter.deleteUser 分步 await、不在同一 better-auth 事务内；此处保证钩子自身原子性。）
 * - 订单不删除：匿名化（user_id 置空串）；ai_usage_log 流水保留但 user_id 置空串匿名化。
 * - verification：按实测格式精准清理该用户行（better-auth emailOTP 的 identifier 为
 *   `${type}-otp-${emailLower}`，另有 change-email `change-email-otp-<uid>:<newEmail>`、
 *   重置链接 token value=userId、历史裸 email identifier），不误删他人行。
 * - audit_logs：保留审计行（不整行删除），将 actor/target 等于该邮箱（含大小写变体）的值与
 *   detail 中出现的明文邮箱替换为 anon- 哈希，并将这些行 ip 置 ''。
 */
export async function cascadeDeleteUserData(db: Db, userId: string, email?: string): Promise<void> {
  const fallbackEmail = email === undefined
    ? db.select({ email: user.email }).from(user).where(eq(user.id, userId)).get()?.email
    : undefined;
  const rawEmail = email ?? fallbackEmail ?? "";
  const emailTrimmed = rawEmail.trim();
  const emailLower = emailTrimmed.toLowerCase();

  db.transaction((tx) => {
    const t = tx as unknown as Db; // drizzle 事务回调连接与 Db 同构（与 mode.ts/payments.ts 同模式）
    const sessionRows = t.select({ id: aiSessions.id }).from(aiSessions).where(eq(aiSessions.userId, userId)).all();
    const sessionIds = sessionRows.map((r) => r.id);
    if (sessionIds.length > 0) {
      // 删消息同样限定 userId：复合主键（迁移 0002）下他人可能持有相同 session id，不可级联误伤
      t.delete(aiMessages).where(and(eq(aiMessages.userId, userId), inArray(aiMessages.sessionId, sessionIds))).run();
    }
    t.delete(aiSessions).where(eq(aiSessions.userId, userId)).run();
    t.delete(aiTombstones).where(eq(aiTombstones.userId, userId)).run();
    t.delete(aiUsage).where(eq(aiUsage.userId, userId)).run();
    t.delete(subscriptions).where(eq(subscriptions.userId, userId)).run();
    // 订单匿名化（02 P1-4）：user_id 置空串；匿名化订单保留金额/渠道/状态供运营核对
    t.update(orders).set({ userId: "" }).where(eq(orders.userId, userId)).run();
    // N-105：AI 用量流水保留行、user_id 匿名化置空串
    t.update(aiUsageLog).set({ userId: "" }).where(eq(aiUsageLog.userId, userId)).run();

    // N-105：精准删除该用户的 verification 行（覆盖实测全部前缀形式 + 绑定 userId 的 token + 裸邮箱）
    const verConds = [];
    if (userId) {
      verConds.push(eq(verification.value, userId));
      verConds.push(sql`${verification.identifier} LIKE 'change-email-otp-' || ${userId} || ':%'`);
    }
    const emailVariants = [...new Set([emailTrimmed, emailLower, rawEmail.trim()].filter(Boolean))];
    if (emailVariants.length) {
      const prefixes = ["sign-in-otp-", "email-verification-otp-", "forget-password-otp-", "change-email-otp-"];
      const identifiers: string[] = [];
      for (const v of emailVariants) {
        identifiers.push(v);
        for (const p of prefixes) identifiers.push(`${p}${v}`);
      }
      verConds.push(inArray(verification.identifier, identifiers));
    }
    if (verConds.length) {
      t.delete(verification).where(or(...verConds)).run();
    }

    // N-105：历史 audit_logs PII 脱敏（保留审计行本身，替换邮箱明文、清 IP）
    if (emailLower) {
      const anon = anonAuditActor(emailLower);
      const re = new RegExp(escapeRegExp(emailTrimmed), "gi");
      const scrub = (s: string) => s.replace(re, anon);
      const rows = t.select({ id: auditLogs.id, actor: auditLogs.actor, target: auditLogs.target, detail: auditLogs.detail })
        .from(auditLogs)
        .where(or(
          sql`lower(${auditLogs.actor}) = ${emailLower}`,
          sql`lower(${auditLogs.target}) = ${emailLower}`,
          sql`instr(lower(${auditLogs.actor}), ${emailLower}) > 0`,
          sql`instr(lower(${auditLogs.target}), ${emailLower}) > 0`,
          sql`instr(lower(${auditLogs.detail}), ${emailLower}) > 0`,
        ))
        .all();
      for (const row of rows) {
        const actor = row.actor.toLowerCase() === emailLower ? anon : scrub(row.actor);
        const target = row.target.toLowerCase() === emailLower ? anon : scrub(row.target);
        t.update(auditLogs).set({ actor, target, detail: scrub(row.detail), ip: "" }).where(eq(auditLogs.id, row.id)).run();
      }
    }
  });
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
