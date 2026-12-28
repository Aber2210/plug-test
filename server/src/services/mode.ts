import { eq, sql } from "drizzle-orm";
import { existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Db } from "../db/index.js";
import {
  account,
  aiMessages,
  aiSessions,
  aiTombstones,
  aiUsage,
  aiUsageLog,
  appConfig,
  auditLogs,
  orders,
  payments,
  session,
  subscriptions,
  syncSnapshots,
  user,
  verification,
} from "../db/schema.js";

/**
 * 模式门控（需求：添加门控 local(on｜off)，切换为 production 模式时自动销毁测试数据）：
 * - 模式两层：env 层（MOOX_MODE，config.ts zod 枚举校验）+ app_config 持久 stamp（键 "mode"）。
 *   生效优先级：env 显式设置 > app_config stamp > 默认 local。
 * - 切换 production（控制台 POST 或启动 env=production 而 stamp=local）→ 单个 SQLite 事务内
 *   清空「用户域全部数据」，保留 app_config（运营配置不是测试数据）与 audit_logs（事务内先落
 *   mode.change+purge 审计再继续）。
 * - stamp 写入与销毁同事务：崩溃不会留下「已清空但 stamp 仍 local」的中间态。
 * 审计说明：action="mode.change" 直接插入 audit_logs（services/audit.ts 的 AuditAction 联合
 * 类型不在本波次所有权内，直插不改动既有联合类型，审计红线不变——detail 只记行数统计，无敏感值）。
 */

export type MooxMode = "local" | "production";

/** app_config 键：模式持久 stamp（value 为 JSON 字符串 "local"|"production"） */
const MODE_KEY = "mode";

/** 销毁确认字面量（POST /admin/mode body.confirm 必须逐字匹配才执行销毁，防误触） */
export const PURGE_CONFIRM = "PURGE";

/** 用户域各表销毁行数统计（行数口径：DELETE 影响行数 / 计数查询） */
export type PurgeStats = {
  user: number;
  session: number;
  account: number;
  verification: number;
  subscriptions: number;
  orders: number;
  payments: number;
  aiUsage: number;
  aiUsageLog: number;
  aiSessions: number;
  aiMessages: number;
  aiTombstones: number;
  syncSnapshots: number;
};

// ---- env 层 / stamp / 生效模式 ----

/**
 * env 层模式（读 process.env.MOOX_MODE 原始值）。config.ts 已在启动期对非法值 fail-fast，
 * 此处只需识别「显式设置」（local/production 字面量）；空/未设置 → 非显式 + 默认 local。
 * 不经 AppConfig 传参：health/admin-console 均只持有 db+runtime，保持 mode 判定自洽。
 */
export function envMode(): { mode: MooxMode; explicit: boolean } {
  const raw = (process.env.MOOX_MODE ?? "").trim();
  if (raw === "local" || raw === "production") return { mode: raw, explicit: true };
  return { mode: "local", explicit: false };
}

/** 读 app_config 持久 stamp（缺失/脏值 → null） */
export function readModeStamp(db: Db): MooxMode | null {
  const row = db.select().from(appConfig).where(eq(appConfig.key, MODE_KEY)).get();
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as unknown;
    return v === "local" || v === "production" ? v : null;
  } catch {
    return null;
  }
}

/** 写 app_config 持久 stamp（upsert；事务路径请用事务连接调用） */
export function setModeStamp(db: Db, mode: MooxMode): void {
  const json = JSON.stringify(mode);
  const now = Date.now();
  db.insert(appConfig)
    .values({ key: MODE_KEY, value: json, updatedAt: now })
    .onConflictDoUpdate({ target: appConfig.key, set: { value: json, updatedAt: now } })
    .run();
}

/** 生效模式：env 显式设置 > app_config stamp > 默认 local */
export function effectiveMode(db: Db): MooxMode {
  const env = envMode();
  if (env.explicit) return env.mode;
  return readModeStamp(db) ?? "local";
}

// ---- 数据概况 / 生产警示 ----

/** 用户域数据概况（GET /admin/mode 确认框 + 销毁前后对比用；count(*) 口径） */
export function userDataOverview(db: Db): PurgeStats {
  return {
    user: cnt(db, user),
    session: cnt(db, session),
    account: cnt(db, account),
    verification: cnt(db, verification),
    subscriptions: cnt(db, subscriptions),
    orders: cnt(db, orders),
    payments: cnt(db, payments),
    aiUsage: cnt(db, aiUsage),
    aiUsageLog: cnt(db, aiUsageLog),
    aiSessions: cnt(db, aiSessions),
    aiMessages: cnt(db, aiMessages),
    aiTombstones: cnt(db, aiTombstones),
    syncSnapshots: cnt(db, syncSnapshots),
  };
}

/** 单表 count(*)（SQLiteTable 基类接 drizzle 表对象；标识符为代码常量，无注入面） */
function cnt(db: Db, table: SQLiteTable): number {
  const rows = db.select({ n: sql<number>`count(*)` }).from(table).all() as { n: number }[];
  return Number(rows[0]?.n ?? 0);
}

/** 概况是否存在任何用户域数据（启动门控的「有数据才销毁」判定） */
export function hasUserData(o: PurgeStats): boolean {
  return Object.values(o).some((n) => n > 0);
}

/** production 运行警示：sandbox 支付驱动 / SMTP 未配置 / AI 无可用出口（health + overview + 控制台红徽标同源）。
 *  aiChannelReady 为 AI 配置完整化追加项（默认 true 保持既有调用方 health.ts 语义零变更）：
 *  production 且无 enabled 通道、旧 env 上游也未配置 → 追加 "ai-no-channel"。
 *  N-104：mode==='production' 集合严格不变（smoke 17.15/17.c.5 断言长度=2）；
 *  mode!=='production' 且 NODE_ENV==='production'（裸生产进程跑在 local 模式）→
 *  返回 ['local-mode-in-prod', ...相同规则的配置告警]；非 prod NODE_ENV 且 local 仍 []。 */
export function modeWarnings(mode: MooxMode, payDriver: string, smtpConfigured: boolean, aiChannelReady = true): string[] {
  if (mode !== "production") {
    if (process.env.NODE_ENV !== "production") return [];
    const w: string[] = ["local-mode-in-prod"];
    pushConfigWarnings(w, payDriver, smtpConfigured, aiChannelReady, mode);
    return w;
  }
  const w: string[] = [];
  pushConfigWarnings(w, payDriver, smtpConfigured, aiChannelReady, mode);
  return w;
}

/** 纯环境判据的「沙箱支付是否允许」：与 sandboxPayAllowed 完全同规则，供健康告警与门控共用不漂移 */
function sandboxAllowedForMode(mode: MooxMode): boolean {
  if (process.env.MOOX_ALLOW_SANDBOX_PAY === "1") return true;
  if (mode === "production") return false;
  if (process.env.NODE_ENV === "production") {
    const env = envMode();
    return env.explicit && env.mode === "local";
  }
  return true;
}

function pushConfigWarnings(w: string[], payDriver: string, smtpConfigured: boolean, aiChannelReady: boolean, mode: MooxMode): void {
  if (payDriver === "sandbox") {
    w.push("sandbox-pay");
    // 仅在沙箱实际被门控拒绝时才告警 sandbox-pay-blocked（官方 MOOX_MODE=local 演示栈不误报）
    if (!sandboxAllowedForMode(mode)) w.push("sandbox-pay-blocked");
  }
  if (!smtpConfigured) w.push("smtp-missing");
  if (!aiChannelReady) w.push("ai-no-channel");
}

/**
 * 沙箱支付是否允许（P-104 / ADJ-01 非破坏 fail-closed；N-104 裸 prod 门控）：
 * - MOOX_ALLOW_SANDBOX_PAY === "1" 显式放行（测试/沙箱演示闭环）；
 * - effectiveMode(db) === 'production' → 拒绝；
 * - effectiveMode 为 local 且 process.env.NODE_ENV === 'production'（非 compose 裸 prod 进程）：
 *   仅当显式 MOOX_MODE=local（如官方 docker-compose.yml 本地演示）才放行；未显式设 MOOX_MODE
 *   靠默认回落 local 的 prod 进程拒绝沙箱（但 bootModeGate 不因本项清库，数据零破坏）。
 * 不改动 envMode()/bootModeGate 的显式清库联锁语义。
 */
export function sandboxPayAllowed(db: Db): boolean {
  return sandboxAllowedForMode(effectiveMode(db));
}

// ---- 审计（mode.change；直插 audit_logs，detail 只记统计不含敏感值） ----

/** mode.change 审计（控制台切换 / 启动门控共用；purge 路径在事务内调用保证原子绑定） */
export function auditModeChange(
  db: Db,
  params: { actor: string; ip?: string; target?: string; detail: Record<string, unknown> },
): void {
  db.insert(auditLogs)
    .values({
      at: Date.now(),
      actor: params.actor,
      action: "mode.change",
      target: params.target ?? "",
      detail: JSON.stringify(params.detail),
      ip: params.ip ?? "",
    })
    .run();
}

// ---- 销毁（核心） ----

/**
 * 单事务清空用户域全部数据 + 落 mode.change+purge 审计 + stamp 置 production。
 * 清空范围（用户域）：better-auth 四表（user/session/account/verification）+ subscriptions +
 * orders + payments + ai_usage + **ai_usage_log**（R1-code P2-6，2026-11-04：无外键用户域流水，
 * 原先漏清会留幽灵用户统计）+ ai_sessions/ai_messages/ai_tombstones + sync_snapshots。
 * 保留：app_config（运营配置/运行时配置/模式 stamp 本体）、ai_channels/ai_prompts（运营配置）
 * 与 audit_logs（只追加，事务内先写 purge 记录再继续，保证「销毁必有审计」原子成立）。
 * 删除顺序：先子表后 user（foreign_keys=ON 下逐表显式清空以取得精确行数；级联兜底）。
 */
export function purgeUserData(
  db: Db,
  opts: { actor: string; ip?: string; source: "console" | "boot" },
): PurgeStats {
  return db.transaction((tx): PurgeStats => {
    const t = tx as unknown as Db; // drizzle 事务回调连接与 Db 同构（payments.ts settleOrder 同模式）
    const stats: PurgeStats = {
      aiMessages: t.delete(aiMessages).run().changes,
      aiTombstones: t.delete(aiTombstones).run().changes,
      aiUsage: t.delete(aiUsage).run().changes,
      aiUsageLog: t.delete(aiUsageLog).run().changes,
      aiSessions: t.delete(aiSessions).run().changes,
      syncSnapshots: t.delete(syncSnapshots).run().changes,
      subscriptions: t.delete(subscriptions).run().changes,
      session: t.delete(session).run().changes,
      account: t.delete(account).run().changes,
      verification: t.delete(verification).run().changes,
      payments: t.delete(payments).run().changes,
      orders: t.delete(orders).run().changes,
      user: t.delete(user).run().changes,
    };
    // 审计先落（同事务）：销毁与审计原子绑定，崩溃也不会出现「清了库没记审计」
    auditModeChange(t, {
      actor: opts.actor,
      ip: opts.ip,
      target: opts.source,
      detail: { op: "purge", source: opts.source, to: "production", purged: stats },
    });
    // stamp 同事务置 production：重启后不会因 stamp 滞后而二次误销毁
    const json = JSON.stringify("production" as const);
    const now = Date.now();
    t.insert(appConfig)
      .values({ key: MODE_KEY, value: json, updatedAt: now })
      .onConflictDoUpdate({ target: appConfig.key, set: { value: json, updatedAt: now } })
      .run();
    return stats;
  });
}

// ---- 启动门控 ----

/** 主库文件路径（PRAGMA database_list 的 'main'.file；内存库/未持久化返回空串） */
function mainDbFile(db: Db): string {
  // drizzle 的 db.all(sql`pragma …`) 不可靠：pragma database_list 列名是 name（非 database），
  // 上一版按 database 匹配恒不中 → 返回 "" → 备份静默跳过（smoke 17.25b 实测）。改走 $client 原生实例。
  const raw = (db as unknown as {
    $client?: { prepare(s: string): { all(): Array<{ name?: string; file?: string }> } };
  }).$client;
  if (!raw?.prepare) return "";
  const rows = raw.prepare("pragma database_list").all();
  return rows.find((r) => r.name === "main")?.file ?? "";
}

/** 备份可选扩展依赖（vacuum 仅用于测试注入模拟磁盘满等失败；生产默认走原生 VACUUM INTO） */
export type BootBackupOpts = {
  vacuum?: (sql: string, tmpPath: string) => void;
};

/**
 * 销毁前 DB 备份（R1-security P2-8 纵深，A-204 原子化加固）：
 * 先写临时文件再 renameSync 原子替换旧 `<dbfile>.bak`，绝不在新快照写好前删除旧备份；
 * 文件库备份失败默认中止销毁保护数据（抛错上抛，保留旧备份与原始数据），如内存库无文件备份需求则跳过。
 */
export function backupBeforeBootPurge(db: Db, opts?: BootBackupOpts): string {
  const file = mainDbFile(db);
  if (!file || file === ":memory:") return "";
  const dest = `${file}.bak`;
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    const vacuum = opts?.vacuum ?? ((sql: string, target: string) => {
      (db as unknown as { $client: { prepare(s: string): { run(...a: unknown[]): unknown } } }).$client
        .prepare(sql)
        .run(target);
    });
    vacuum("VACUUM INTO ?", tmp);
    if (!existsSync(tmp) || statSync(tmp).size <= 0) {
      throw new Error(`备份临时快照缺失或为空（${tmp}）`);
    }
    renameSync(tmp, dest);
    console.info(`[mode-gate] 已先备份当前库 → ${dest}（销毁前快照，临时文件原子替换）`);
    return dest;
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* 临时文件未生成或已改名 */ }
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[mode-gate] 备份失败（中止本次销毁，保留原数据与旧备份）：${detail}`);
    throw new Error(`销毁前备份失败，已中止销毁以保护用户数据（旧备份保留）：${detail}`);
  }
}

/**
 * 启动路径（index.ts 装配期调用，早于任何路由/鉴权装配）：
 * env=production 而 stamp≠production 且存在用户域数据 → 大字警告 + 原子备份 + 单事务自动销毁；
 * 文件库备份失败抛错中止（不清库、不改 stamp）；无数据则仅同步 stamp。env 非显式或 env=local 时不做任何事。
 */
export function bootModeGate(db: Db, opts?: BootBackupOpts): { mode: MooxMode; purged: PurgeStats | null } {
  const env = envMode();
  if (!env.explicit || env.mode !== "production") {
    return { mode: effectiveMode(db), purged: null };
  }
  const stamp = readModeStamp(db);
  if (stamp === "production") return { mode: "production", purged: null };

  // env=production 且持久 stamp=local（或缺失）：数据为测试口径，启动即清
  const overview = userDataOverview(db);
  if (!hasUserData(overview)) {
    setModeStamp(db, "production");
    console.info("[mode-gate] MOOX_MODE=production 且无用户域数据：持久 stamp 同步为 production（无需销毁）");
    return { mode: "production", purged: null };
  }
  console.info("##################################################################");
  console.info("#  [mode-gate] 警告 WARNING：MOOX_MODE=production 而持久 stamp=local");
  console.info("#  检测到用户域测试数据 —— 启动自动销毁（先备份 .bak，再单事务清空）");
  console.info("##################################################################");
  backupBeforeBootPurge(db, opts);
  const stats = purgeUserData(db, { actor: "system:boot", ip: "", source: "boot" });
  console.info(`[mode-gate] 用户域数据已清空（local→production）：${JSON.stringify(stats)}`);
  return { mode: "production", purged: stats };
}
