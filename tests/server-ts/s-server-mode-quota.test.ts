import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { openDb } from "../../server/src/db/index.js";
import { RuntimeConfig } from "../../server/src/services/runtime-config.js";
import { bootModeGate, modeWarnings, sandboxPayAllowed, userDataOverview } from "../../server/src/services/mode.js";
import { reserveAiQuota, rollbackAiQuota } from "../../server/src/services/quota.js";
import { handleChatCompletion } from "../../server/src/services/ai-proxy.js";
import { localToday } from "../../server/src/lib/date.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");

type RawDb = ReturnType<typeof openDb>["sqlite"];

function makeDb() {
  const { db, sqlite } = openDb(":memory:");
  migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
  return { db, sqlite };
}

function saveEnv(keys: string[]): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of keys) snap[k] = process.env[k];
  return snap;
}
function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const MODE_ENV = ["NODE_ENV", "MOOX_MODE", "MOOX_ALLOW_SANDBOX_PAY"];

test("N-104 sandboxPayAllowed: bare prod (MOOX_MODE unset) fail-closed, compose explicit local allowed", () => {
  const { db, sqlite } = makeDb();
  const snap = saveEnv(MODE_ENV);
  try {
    delete process.env.MOOX_ALLOW_SANDBOX_PAY;
    delete process.env.MOOX_MODE;
    process.env.NODE_ENV = "production";
    assert.equal(sandboxPayAllowed(db), false, "bare NODE_ENV=production without MOOX_MODE must reject sandbox pay");

    process.env.MOOX_MODE = "local";
    assert.equal(sandboxPayAllowed(db), true, "explicit MOOX_MODE=local (compose demo) in prod may use sandbox");

    process.env.MOOX_MODE = "production";
    assert.equal(sandboxPayAllowed(db), false, "effective production rejects sandbox");

    process.env.MOOX_ALLOW_SANDBOX_PAY = "1";
    assert.equal(sandboxPayAllowed(db), true, "MOOX_ALLOW_SANDBOX_PAY=1 always allows");

    delete process.env.MOOX_ALLOW_SANDBOX_PAY;
    process.env.NODE_ENV = "development";
    delete process.env.MOOX_MODE;
    assert.equal(sandboxPayAllowed(db), true, "non-prod NODE_ENV local still allows sandbox");
  } finally {
    restoreEnv(snap);
    sqlite.close();
  }
});

test("N-104 sandboxPayAllowed: never implicitly purges local user data in bare prod", () => {
  const { db, sqlite } = makeDb();
  const snap = saveEnv(MODE_ENV);
  try {
    process.env.NODE_ENV = "production";
    delete process.env.MOOX_MODE;
    delete process.env.MOOX_ALLOW_SANDBOX_PAY;
    sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES ('u-keep', 'Keep', 'keep@moox.test', 'user', ?, ?)").run(Date.now(), Date.now());
    const res = bootModeGate(db);
    assert.equal(res.purged, null, "bootModeGate must not purge when MOOX_MODE not explicit");
    assert.equal(userDataOverview(db).user, 1, "user data must remain intact");
  } finally {
    restoreEnv(snap);
    sqlite.close();
  }
});

test("N-104 modeWarnings: prod NODE_ENV + non-prod mode emits local-mode-in-prod; production set unchanged", () => {
  const snap = saveEnv(MODE_ENV);
  try {
    process.env.NODE_ENV = "production";
    delete process.env.MOOX_ALLOW_SANDBOX_PAY;
    const wLocal = modeWarnings("local", "sandbox", false);
    assert.ok(wLocal.includes("local-mode-in-prod"), `expected local-mode-in-prod in ${JSON.stringify(wLocal)}`);
    assert.ok(wLocal.includes("sandbox-pay"));
    assert.ok(wLocal.includes("sandbox-pay-blocked"));
    assert.ok(wLocal.includes("smtp-missing"));

    const wProd = modeWarnings("production", "sandbox", true, true);
    assert.deepEqual(wProd, ["sandbox-pay", "sandbox-pay-blocked"], "production warning set must stay exact length-2 compatible");
    assert.deepEqual(modeWarnings("production", "sandbox", false, false), ["sandbox-pay", "sandbox-pay-blocked", "smtp-missing", "ai-no-channel"], "production full legacy set unchanged");

    process.env.NODE_ENV = "development";
    assert.deepEqual(modeWarnings("local", "sandbox", false), [], "non-prod NODE_ENV local has no warnings");
  } finally {
    restoreEnv(snap);
  }
});

test("N-129 quota rollback uses original reservation date across midnight", () => {
  const { db, sqlite } = makeDb();
  try {
    const uid = "u-quota-cross";
    sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, 'Q', 'q@moox.test', 'user', ?, ?)").run(uid, Date.now(), Date.now());
    const d1 = new Date(2026, 5, 10, 23, 59, 50).getTime();
    const d2 = new Date(2026, 5, 11, 0, 0, 10).getTime();
    const r = reserveAiQuota(db, uid, 5, d1);
    assert.equal(r.ok, true);
    assert.equal((r as { date?: string }).date, localToday(d1), "reserveAiQuota returns reservation date");

    rollbackAiQuota(db, uid, d2, (r as { date: string }).date);
    const rows = sqlite.prepare("SELECT date, used FROM ai_usage WHERE user_id = ?").all(uid) as Array<{ date: string; used: number }>;
    assert.equal(rows.find((x) => x.date === localToday(d1))?.used ?? 0, 0, "yesterday used decremented");
    assert.ok(!rows.some((x) => x.date === localToday(d2) && x.used !== 0), "today usage must not be wrongly decremented");

    // Backward compatibility: legacy 3-arg (now) still rolls back that day's row
    reserveAiQuota(db, uid, 5, d2);
    rollbackAiQuota(db, uid, d2);
    const rows2 = sqlite.prepare("SELECT date, used FROM ai_usage WHERE user_id = ?").all(uid) as Array<{ date: string; used: number }>;
    assert.equal(rows2.find((x) => x.date === localToday(d2))?.used ?? 0, 0);
  } finally {
    sqlite.close();
  }
});

test("N-128 AI 429 Retry-After reflects dynamic seconds until resetAt (not fixed 3600)", async () => {
  const { db, sqlite } = makeDb();
  const snap = saveEnv(["MOOX_MODE", "MOOX_AI_UPSTREAM_BASE", "MOOX_AI_UPSTREAM_KEY"]);
  const origNow = Date.now;
  try {
    process.env.MOOX_MODE = "local";
    delete process.env.MOOX_AI_UPSTREAM_BASE;
    delete process.env.MOOX_AI_UPSTREAM_KEY;
    const uid = "u-ai-429";
    sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, 'AI', 'ai429@moox.test', 'user', ?, ?)").run(uid, origNow(), origNow());
    const fixedNow = new Date(2026, 5, 10, 12, 0, 0).getTime();
    Date.now = () => fixedNow;
    sqlite.prepare("INSERT INTO ai_usage (user_id, date, used) VALUES (?, ?, 30)").run(uid, localToday(fixedNow));

    const runtime = new RuntimeConfig(
      db,
      { base: "https://up.example.invalid/v1", key: "sk-test-key", models: ["moox-lite"] },
      {},
      { host: "", port: 0, secure: false, user: "", pass: "", from: "" },
    );
    const headers: Record<string, string> = {};
    let status = 0;
    let sentBody: unknown = null;
    const reply = {
      header(k: string, v: string) { headers[k.toLowerCase()] = String(v); return reply; },
      code(c: number) { status = c; return reply; },
      send(b: unknown) { sentBody = b; return reply; },
    };
    const req = {
      headers: {},
      body: { model: "moox-lite", messages: [{ role: "user", content: "hi" }] },
      log: { warn() {}, info() {}, error() {} },
    };
    const limiter = { perAccount: { check: () => null } };
    await handleChatCompletion(req as never, reply as never, {
      db,
      runtime,
      limiter: limiter as never,
      userId: uid,
      disabled: false,
    });
    assert.equal(status, 429, `expected 429 got ${status} body=${JSON.stringify(sentBody)}`);
    const resetAt = (sentBody as { resetAt: number }).resetAt;
    assert.ok(resetAt > fixedNow);
    const ra = Number(headers["retry-after"]);
    assert.ok(Number.isFinite(ra), `Retry-After present: ${headers["retry-after"]}`);
    assert.notEqual(ra, 3600, "Retry-After must not be hardcoded 3600");
    assert.ok(Math.abs(ra - 43200) <= 2, `Retry-After ~43200 for noon fixed clock, got ${ra}`);
  } finally {
    Date.now = origNow;
    restoreEnv(snap);
    sqlite.close();
  }
});

void (0 as unknown as RawDb);
