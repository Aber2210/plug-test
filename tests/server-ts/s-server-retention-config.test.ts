import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { openDb } from "../../server/src/db/index.js";
import { loadConfig } from "../../server/src/config.js";
import { RuntimeConfig } from "../../server/src/services/runtime-config.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");
const DAY = 86_400_000;

function makeDb() {
  const { db, sqlite } = openDb(":memory:");
  migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
  return { db, sqlite };
}

test("N-117 runRetentionGcOnce purges expired audit/usage rows in <=5000 batches and keeps recent/0-disabled", async () => {
  const mod = await import("../../server/src/services/retention.js").catch(() => null) as null | {
    runRetentionGcOnce: (db: unknown, a: number, u: number, now?: number) => { auditDeleted: number; usageLogDeleted: number };
    startRetentionGcTimer: (db: unknown, a: number, u: number, ms?: number) => { stop: () => void };
  };
  assert.ok(mod, "services/retention.ts must exist and export GC functions");
  const { db, sqlite } = makeDb();
  try {
    const now = Date.now();
    sqlite.exec("BEGIN");
    const insA = sqlite.prepare("INSERT INTO audit_logs (at, actor, action, target, detail, ip) VALUES (?, 'sys', 'login', '', '', '')");
    for (let i = 0; i < 12000; i++) insA.run(now - 200 * DAY - i);
    sqlite.exec("COMMIT");
    db.insert; // keep db typed
    sqlite.prepare("INSERT INTO audit_logs (at, actor, action, target, detail, ip) VALUES (?, 'sys', 'login', '', '', '')").run(now - DAY);
    mod!.runRetentionGcOnce(db, 0, 90, now);
    const cntA0 = (sqlite.prepare("SELECT count(*) n FROM audit_logs").get() as { n: number }).n;
    assert.equal(cntA0, 12001, "auditDays=0 disables audit GC");

    sqlite.prepare("INSERT INTO ai_usage_log (user_id, channel_id, model, at, status) VALUES ('u-old', '', 'm', ?, 'ok')").run(now - 100 * DAY);
    sqlite.prepare("INSERT INTO ai_usage_log (user_id, channel_id, model, at, status) VALUES ('u-new', '', 'm', ?, 'ok')").run(now - 10 * DAY);
    const res = mod!.runRetentionGcOnce(db, 180, 90, now);
    assert.ok(res.auditDeleted >= 12000, `deleted expired audit rows: ${JSON.stringify(res)}`);
    assert.equal((sqlite.prepare("SELECT count(*) n FROM audit_logs").get() as { n: number }).n, 1, "recent audit row kept");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM ai_usage_log").get() as { n: number }).n, 1, "only recent usage log kept");

    const h = mod!.startRetentionGcTimer(db, 180, 90, 50);
    assert.equal(typeof h.stop, "function");
    h.stop();
  } finally {
    sqlite.close();
  }
});

test("N-117 config exposes retention defaults and AppConfig fields", () => {
  const cfg = loadConfig({ NODE_ENV: "development" });
  assert.equal(cfg.auditRetentionDays, 180);
  assert.equal(cfg.usageLogRetentionDays, 90);
  const cfg0 = loadConfig({ NODE_ENV: "development", MOOX_AUDIT_RETENTION_DAYS: "0", MOOX_USAGE_LOG_RETENTION_DAYS: "30" });
  assert.equal(cfg0.auditRetentionDays, 0);
  assert.equal(cfg0.usageLogRetentionDays, 30);
});

test("N-118 app_config encrypts aiUpstream.key & smtp.pass at rest, decrypts on load, empty=unchanged no double-encrypt", () => {
  const { db, sqlite } = makeDb();
  const oldSecret = process.env.MOOX_AUTH_SECRET;
  process.env.MOOX_AUTH_SECRET = "unit-test-moox-auth-secret-0123456789abcdef";
  const getVal = (k: string) => (sqlite.prepare("SELECT value FROM app_config WHERE key = ?").get(k) as { value: string }).value;
  try {
    const plainKey = "sk-plain-super-secret-key-987654";
    const plainPass = "smtp-plain-pass-abc123xyz";
    const envSmtp = { host: "", port: 0, secure: false, user: "", pass: "", from: "" };
    const rc = new RuntimeConfig(db, { base: "", key: "", models: ["moox-lite"] }, {}, envSmtp);
    rc.setAdminPatch({
      aiUpstream: { base: "https://api.example.invalid/v1", key: plainKey },
      smtp: { host: "smtp.example.invalid", port: 465, secure: true, user: "mailer", pass: plainPass, from: "mailer@example.invalid" },
    });

    const valUp = getVal("aiUpstream");
    const valSmtp = getVal("smtp");
    assert.ok(!valUp.includes(plainKey), "DB aiUpstream.value must not contain plaintext key");
    assert.ok(!valSmtp.includes(plainPass), "DB smtp.value must not contain plaintext pass");
    assert.ok((JSON.parse(valUp) as { key: string }).key.startsWith("enc-cfg:v1:"));
    assert.ok((JSON.parse(valSmtp) as { pass: string }).pass.startsWith("enc-cfg:v1:"));

    assert.equal(rc.aiUpstream.key, plainKey);
    assert.equal(rc.smtpConfig.pass, plainPass);
    rc.setAdminPatch({ aiUpstream: { key: "" }, smtp: { host: "smtp.example.invalid", pass: "" } });
    assert.ok(!getVal("smtp").includes(plainPass));
    assert.ok(!getVal("aiUpstream").includes(plainKey));

    const rc2 = new RuntimeConfig(db, { base: "", key: "", models: ["moox-lite"] }, {}, envSmtp);
    assert.equal(rc2.aiUpstream.key, plainKey, "restart reads exact plaintext key");
    assert.equal(rc2.smtpConfig.pass, plainPass, "restart reads exact plaintext pass");
    assert.equal(rc2.aiUpstream.base, "https://api.example.invalid/v1");

    sqlite.prepare("UPDATE app_config SET value = ? WHERE key = 'aiUpstream'").run(JSON.stringify({ base: "https://legacy.example.invalid", key: "sk-legacy-plain" }));
    const rc3 = new RuntimeConfig(db, { base: "", key: "", models: ["moox-lite"] }, {}, envSmtp);
    assert.equal(rc3.aiUpstream.key, "sk-legacy-plain", "legacy plaintext read compatibility");
    rc3.setAdminPatch({ aiUpstream: { base: "https://legacy.example.invalid" } });
    assert.ok(!getVal("aiUpstream").includes("sk-legacy-plain"), "legacy plaintext encrypted after next save");

    sqlite.prepare("UPDATE app_config SET value = ? WHERE key = 'aiUpstream'").run(JSON.stringify({ base: "https://x.invalid", key: "enc-cfg:v1:bad.corrupt.envelope" }));
    const rc4 = new RuntimeConfig(db, { base: "", key: "", models: ["moox-lite"] }, {}, envSmtp);
    assert.equal(rc4.aiUpstream.key, "enc-cfg:v1:bad.corrupt.envelope", "decrypt failure keeps original string");
  } finally {
    if (oldSecret === undefined) delete process.env.MOOX_AUTH_SECRET;
    else process.env.MOOX_AUTH_SECRET = oldSecret;
    sqlite.close();
  }
});

test("N-119 loadConfig HTTPS validation for explicit production only (loopback & escape hatch pass)", () => {
  const baseEnv = {
    NODE_ENV: "production",
    MOOX_MODE: "production",
    MOOX_AUTH_SECRET: "s".repeat(40),
  };
  assert.throws(() => loadConfig({ ...baseEnv, MOOX_ORIGIN: "http://moox.example.com", MOOX_BASE_URL: "https://moox.example.com" }), /MOOX_ORIGIN/);
  assert.throws(() => loadConfig({ ...baseEnv, MOOX_ORIGIN: "https://moox.example.com", MOOX_BASE_URL: "http://moox.example.com" }), /MOOX_BASE_URL/);
  assert.throws(() => loadConfig({ ...baseEnv, MOOX_ORIGIN: "https://moox.example.com", MOOX_BASE_URL: "" }), /MOOX_BASE_URL/);
  assert.ok(loadConfig({ ...baseEnv, MOOX_ORIGIN: "http://localhost:8787,http://127.0.0.1:8787", MOOX_BASE_URL: "" }).port > 0);
  assert.ok(loadConfig({ ...baseEnv, MOOX_ORIGIN: "http://127.0.0.1:8787", MOOX_BASE_URL: "http://127.0.0.1:8787" }).port > 0);
  assert.ok(loadConfig({ ...baseEnv, MOOX_ORIGIN: "https://moox.example.com", MOOX_BASE_URL: "https://moox.example.com" }).port > 0);
  assert.ok(loadConfig({ ...baseEnv, MOOX_ORIGIN: "http://moox.example.com", MOOX_BASE_URL: "http://moox.example.com", MOOX_ALLOW_INSECURE_PROD_URL: "1" }).port > 0);
  assert.ok(loadConfig({ NODE_ENV: "production", MOOX_MODE: "", MOOX_AUTH_SECRET: "s".repeat(40), MOOX_ORIGIN: "http://moox.example.com", MOOX_BASE_URL: "http://moox.example.com" }).port > 0);
});
