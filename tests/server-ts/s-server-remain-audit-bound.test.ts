import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { openDb } from "../../server/src/db/index.js";
import { writeAudit } from "../../server/src/services/audit.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const rootDir = path.resolve(serverDir, "..");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");

test("A-324 writeAudit bounds oversized attacker-controlled actor/target/detail/ip while preserving normal values", () => {
  // 期望上限字面量直接写在测试里（不从被测模块取常量，确保 base 缺少常量导出时仍表现为普通断言失败而非加载崩溃）
  const EXPECTED = { actor: 256, target: 256, detail: 4096, ip: 64 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-audit-bound-"));
  try {
    const { db, sqlite } = openDb(path.join(dir, "t.db"));
    try {
      migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
      // 1. Normal values (incl. 254-char standard max email) are never altered.
      const normalEmail = "a".repeat(246) + "@ex.test"; // length 254
      assert.equal(normalEmail.length, 254);
      writeAudit(db, { action: "login", actor: normalEmail, target: normalEmail, detail: JSON.stringify({ status: 200 }), ip: "203.0.113.10" });
      const r1 = sqlite.prepare("SELECT actor, target, detail, ip FROM audit_logs ORDER BY rowid DESC LIMIT 1").get() as { actor: string; target: string; detail: string; ip: string };
      assert.equal(r1.actor, normalEmail, "normal 254-char email actor must be preserved verbatim");
      assert.equal(r1.target, normalEmail);

      // 2. Multi-MB attacker payload is capped at the storage choke point.
      const huge = "B".repeat(2 * 1024 * 1024);
      writeAudit(db, { action: "rate-limited", actor: huge, target: huge, detail: huge, ip: "127.0.0.1," + huge });
      const r2 = sqlite.prepare("SELECT actor, target, detail, ip FROM audit_logs ORDER BY rowid DESC LIMIT 1").get() as { actor: string; target: string; detail: string; ip: string };
      assert.equal(r2.actor.length, EXPECTED.actor, `actor length ${r2.actor.length} must equal cap ${EXPECTED.actor}`);
      assert.equal(r2.target.length, EXPECTED.target);
      assert.equal(r2.detail.length, EXPECTED.detail);
      assert.equal(r2.ip.length, EXPECTED.ip);

      // 3. Auth route modules must write audits through writeAudit (no direct insert(auditLogs) bypass).
      for (const rel of ["server/src/routes/auth.ts", "server/src/routes/legacy-v1.ts"]) {
        const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
        assert.ok(!src.includes("insert(auditLogs)"), `${rel} must use writeAudit rather than direct audit_logs insert`);
      }
    } finally {
      try { sqlite.close(); } catch { /* ignore */ }
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
