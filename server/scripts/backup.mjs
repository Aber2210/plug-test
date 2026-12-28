#!/usr/bin/env node
/**
 * Moox SQLite 在线一致性备份与恢复自检（N-109）。
 *
 * 使用 better-sqlite3 官方在线备份 API `db.backup(dest)`（WAL 安全、含未 checkpoint 的 WAL 页），
 * 先写同目录临时 `.tmp` 文件再原子 rename 为正式 `moox-YYYYMMDD-HHmmss-<seq>.db`，
 * 随后做 `PRAGMA integrity_check` 与关键表行数审计、按 `--keep` 保留代数清理旧 `.db`，
 * 可选 `--restore-check <全新目录>` 把本次备份复制到独立目录再次打开校验可用性。
 *
 * 用法（cwd 通常为 server/）：
 *   npm run backup -- --keep 14
 *   node scripts/backup.mjs --db data/moox.db --out data/backups --keep 14 --restore-check /tmp/moox-restore-test
 *
 * 参数：
 *   --db <路径>              源库路径（默认 process.env.MOOX_DB_PATH || path.resolve('data/moox.db')）
 *   --out <目录>             备份输出目录（默认 <源库所在目录>/backups）
 *   --keep <N>               保留最新 N 代（默认 14，须为 ≥1 整数）
 *   --verify                 强制完整性自检（默认开启）
 *   --skip-verify            跳过完整性自检（不推荐，仅调试用）
 *   --restore-check <目录>   额外把本次备份复制到该全新（或空）目录并再次 integrity_check 验证
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const BACKUP_RE = /^moox-.*\.db$/;
const AUDIT_TABLES = ["user", "subscriptions", "orders", "sync_snapshots"];

export function parseBackupArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    db: path.resolve(env.MOOX_DB_PATH || "data/moox.db"),
    out: "",
    keep: 14,
    verify: true,
    restoreCheck: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--verify") opts.verify = true;
    else if (a === "--skip-verify") opts.verify = false;
    else if (a === "--db" || a === "--out" || a === "--keep" || a === "--restore-check") {
      const val = argv[++i];
      if (val === undefined) throw new Error(`missing value for ${a}`);
      if (a === "--db") opts.db = path.resolve(val);
      else if (a === "--out") opts.out = path.resolve(val);
      else if (a === "--keep") opts.keep = Number(val);
      else opts.restoreCheck = path.resolve(val);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!Number.isInteger(opts.keep) || opts.keep < 1) {
    throw new Error(`--keep must be an integer >= 1 (got ${opts.keep})`);
  }
  if (!opts.out) opts.out = path.join(path.dirname(opts.db), "backups");
  return opts;
}

function formatStamp(d) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function uniqueBackupPath(outDir, now = new Date()) {
  const stamp = formatStamp(now);
  let seq = now.getMilliseconds();
  for (;;) {
    const file = path.join(outDir, `moox-${stamp}-${String(seq++).padStart(4, "0")}.db`);
    if (!fs.existsSync(file)) return file;
  }
}

function tableCounts(db) {
  const out = {};
  for (const t of AUDIT_TABLES) {
    const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(t);
    if (exists) out[t] = Number(db.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n);
  }
  return out;
}

function verifyBackupFile(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = db.pragma("integrity_check");
    const ok = Array.isArray(rows) && rows.length === 1 && rows[0]?.integrity_check === "ok";
    if (!ok) throw new Error(`integrity_check failed: ${JSON.stringify(rows)}`);
    return { integrity: "ok", counts: tableCounts(db) };
  } finally {
    db.close();
  }
}

function pruneOldBackups(outDir, keep) {
  const entries = fs.readdirSync(outDir)
    .filter((name) => BACKUP_RE.test(name))
    .map((name) => {
      const full = path.join(outDir, name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(full).mtimeMs; } catch { return null; }
      return { name, full, mtimeMs };
    })
    .filter(Boolean)
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  const excess = entries.slice(keep);
  let pruned = 0;
  for (const item of excess) {
    try {
      fs.unlinkSync(item.full);
      for (const sfx of ["-wal", "-shm"]) {
        try { if (fs.existsSync(item.full + sfx)) fs.unlinkSync(item.full + sfx); } catch { /* 容错 */ }
      }
      pruned++;
    } catch (err) {
      throw new Error(`failed to prune old backup ${item.name}: ${err?.message ?? err}`);
    }
  }
  return { pruned, kept: entries.length - pruned };
}

export async function runBackup(opts) {
  if (!fs.existsSync(opts.db)) throw new Error(`source database not found: ${opts.db}`);
  fs.mkdirSync(opts.out, { recursive: true });
  try { fs.chmodSync(opts.out, 0o700); } catch { /* Windows/受限文件系统容错 */ }

  const finalPath = uniqueBackupPath(opts.out);
  const tmpPath = path.join(opts.out, `${path.basename(finalPath)}.${process.pid}.tmp`);
  let renamed = false;
  let srcDb = null;
  try {
    srcDb = new Database(opts.db, { readonly: true, fileMustExist: true });
    const srcCountsBefore = tableCounts(srcDb);
    await srcDb.backup(tmpPath);
    // 把备份副本日志模式归一为 DELETE（绝不触碰源库），确保单文件独立可用且不留 -wal/-shm 旁车文件
    const normDb = new Database(tmpPath);
    try { normDb.pragma("journal_mode = DELETE"); } finally { normDb.close(); }
    for (const sfx of ["-wal", "-shm"]) {
      try { if (fs.existsSync(tmpPath + sfx)) fs.unlinkSync(tmpPath + sfx); } catch { /* 容错 */ }
    }
    fs.renameSync(tmpPath, finalPath);
    renamed = true;
    try { fs.chmodSync(finalPath, 0o600); } catch { /* 容错 */ }

    let integrity = "skipped";
    let dstCounts = {};
    if (opts.verify !== false) {
      const v = verifyBackupFile(finalPath);
      integrity = v.integrity;
      dstCounts = v.counts;
    }

    let restoreInfo = null;
    if (opts.restoreCheck) {
      const targetDir = path.resolve(opts.restoreCheck);
      if (fs.existsSync(targetDir)) {
        const items = fs.readdirSync(targetDir);
        if (items.length > 0) throw new Error(`restore-check directory not empty: ${targetDir}`);
      } else {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      const dstFile = path.join(targetDir, path.basename(finalPath));
      fs.copyFileSync(finalPath, dstFile, fs.constants.COPYFILE_EXCL);
      const rv = verifyBackupFile(dstFile);
      restoreInfo = { path: dstFile, integrity: rv.integrity };
    }

    const { pruned, kept } = pruneOldBackups(opts.out, opts.keep);
    const bytes = fs.statSync(finalPath).size;
    let srcCountsAfter = {};
    try { srcCountsAfter = tableCounts(srcDb); } catch { srcCountsAfter = srcCountsBefore; }

    const line = `BACKUP_OK path=${finalPath} bytes=${bytes} kept=${kept} pruned=${pruned} integrity=${integrity}`;
    console.log(line);
    console.log(`BACKUP_COUNTS ${JSON.stringify({ source: srcCountsAfter, backup: dstCounts, restoreCheck: restoreInfo })}`);
    return { ok: true, path: finalPath, bytes, kept, pruned, integrity, sourceCounts: srcCountsAfter, backupCounts: dstCounts, restoreCheck: restoreInfo, line };
  } catch (err) {
    if (renamed) {
      try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    try { if (srcDb) srcDb.close(); } catch { /* ignore */ }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    for (const sfx of ["-wal", "-shm"]) {
      try { if (fs.existsSync(tmpPath + sfx)) fs.unlinkSync(tmpPath + sfx); } catch { /* ignore */ }
    }
  }
}

async function main() {
  try {
    const opts = parseBackupArgs();
    await runBackup(opts);
  } catch (err) {
    const reason = String(err?.message ?? err).replace(/\s+/g, " ").slice(0, 500);
    console.error(`BACKUP_FAIL reason=${reason}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
