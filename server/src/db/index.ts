import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as schema from "./schema.js";

export type Db = BetterSQLite3Database<typeof schema>;

/**
 * 打开 SQLite（02 §3.3 / P0-2 根治面）：
 * - journal_mode=WAL：崩溃/断电不丢已提交事务
 * - busy_timeout=5000：写锁竞争等待 5s 而非立刻抛错
 * - foreign_keys=ON：业务表级联删除依赖（better-auth 表亦然）
 */
export function openDb(dbPath: string): { db: Db; sqlite: Database.Database } {
  mkdirSync(dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite, { schema });
  return { db, sqlite };
}
