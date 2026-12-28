import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

import { openDb, type Db } from "../../server/src/db/index.js";
import { loadConfig, type AppConfig } from "../../server/src/config.js";
import { createAuth } from "../../server/src/auth/auth.js";
import { cascadeDeleteUserData } from "../../server/src/auth/hooks.js";
import type { MailProvider, OtpType } from "../../server/src/services/mail.js";
import { registerContentTypeGuard } from "../../server/src/plugins/content-type.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const Fastify = requireFromServer("fastify") as typeof import("fastify").default;
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");

function expectedAnon(email: string): string {
  return "anon-" + createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 16);
}

class FakeMail implements MailProvider {
  sent: Array<{ email: string; otp: string; type: OtpType }> = [];
  async sendVerificationOTP(p: { email: string; otp: string; type: OtpType }): Promise<void> {
    this.sent.push(p);
  }
  async sendMail(): Promise<void> {}
}

function makeAuthEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-pii-test-"));
  const cfg: AppConfig = loadConfig({
    NODE_ENV: "test",
    MOOX_DB_PATH: path.join(dir, "moox.db"),
    MOOX_AUTH_SECRET: "pii-test-secret-key-0123456789abcdef",
    MOOX_AUTO_APPROVE_SIGNUP: "1",
    MOOX_ORIGIN: "http://localhost:8787",
  });
  const { db, sqlite } = openDb(cfg.dbPath);
  migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
  const mail = new FakeMail();
  const auth = createAuth(cfg, db, mail);
  return { dir, cfg, db, sqlite, mail, auth, close() {
    try { sqlite.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } };
}

async function postAuth(auth: ReturnType<typeof createAuth>, p: string, body: unknown, token?: string) {
  const res = await auth.handler(new Request(`http://localhost/api/v2/auth${p}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

type Raw = ReturnType<typeof openDb>["sqlite"];

async function seedRealUser(auth: ReturnType<typeof createAuth>, mail: FakeMail, db: Db, sqlite: Raw, email: string, tag: string) {
  const pwd = `Passw0rd-${tag}`;
  const su = await postAuth(auth, "/sign-up/email", { email, password: pwd, name: tag });
  assert.equal(su.status, 200, `sign-up ${tag} failed: ${su.text}`);
  await postAuth(auth, "/email-otp/send-verification-otp", { email, type: "sign-in" });
  await postAuth(auth, "/email-otp/send-verification-otp", { email, type: "forget-password" });

  const uRow = sqlite.prepare("SELECT id FROM user WHERE email = ?").get(email) as { id: string };
  const now = Date.now();
  sqlite.prepare("INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(`v-bare-${tag}`, email, `tok-${tag}`, now + 600000, now, now);
  sqlite.prepare("INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(`v-uidval-${tag}`, `reset-password:tok-${tag}`, uRow.id, now + 600000, now, now);
  sqlite.prepare("INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(`v-ce-${tag}`, `change-email-otp-${uRow.id}:next-${tag}@moox.test`, "123456:0", now + 600000, now, now);

  const verifyOtp = mail.sent.filter((m) => m.email === email && m.type === "email-verification").at(-1)!.otp;
  const ver = await postAuth(auth, "/email-otp/verify-email", { email, otp: verifyOtp });
  assert.equal(ver.status, 200, `verify-email failed: ${ver.text}`);
  const li = await postAuth(auth, "/sign-in/email", { email, password: pwd });
  assert.equal(li.status, 200, `sign-in failed: ${li.text}`);
  const token = String(li.json.token);

  sqlite.prepare("INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, 'pro', ?, ?, ?)").run(uRow.id, now + 30 * 86400000, now, now);
  sqlite.prepare("INSERT INTO ai_sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, 't', ?, ?)").run(`sess-${tag}`, uRow.id, now, now);
  sqlite.prepare("INSERT INTO ai_messages (user_id, session_id, idx, role, content, at) VALUES (?, ?, 0, 'user', 'hello', ?)").run(uRow.id, `sess-${tag}`, now);
  sqlite.prepare("INSERT INTO orders (id, user_id, plan, period, amount_cents, currency, channel, status, created_at, expires_at, note) VALUES (?, ?, 'pro', 'month', 990, 'CNY', 'wechat', 'paid', ?, ?, '')").run(`ord-${tag}`, uRow.id, now, now + 600000);
  sqlite.prepare("INSERT INTO ai_usage_log (user_id, channel_id, model, at, status) VALUES (?, '', 'moox-lite', ?, 'ok')").run(uRow.id, now);
  sqlite.prepare("INSERT INTO audit_logs (at, actor, action, target, detail, ip) VALUES (?, ?, 'login', ?, ?, ?)").run(now, email, email, JSON.stringify({ status: 200, endpoint: "/sign-in/email" }), `203.0.113.${tag.length}`);
  sqlite.prepare("INSERT INTO audit_logs (at, actor, action, target, detail, ip) VALUES (?, ?, 'otp-request', '', ?, ?)").run(now, email.toUpperCase(), `requested by ${email}`, `198.51.100.${tag.length}`);

  return { uid: uRow.id, pwd, token, email, tag };
}

test("N-105 delete-user scrubs verification, ai_usage_log, audit PII & hashes; other users untouched", async () => {
  const env = makeAuthEnv();
  const { db, sqlite, mail, auth } = env;
  try {
    const b = await seedRealUser(auth, mail, db, sqlite, "other-user@moox.test", "userB-other");
    const emailA = "delete-me@moox.test";
    const a = await seedRealUser(auth, mail, db, sqlite, emailA, "userA-del");

    const preVer = sqlite.prepare("SELECT identifier, value FROM verification").all() as Array<{ identifier: string; value: string }>;
    const preVerA = preVer.filter((r) => r.identifier.toLowerCase().includes(emailA) || r.value === a.uid || r.identifier.includes(a.uid));
    assert.ok(preVerA.length >= 5, `precondition: multiple real verification rows exist for A, got ${preVerA.length}`);

    const del = await postAuth(auth, "/delete-user", { password: a.pwd }, a.token);
    assert.equal(del.status, 200, `delete-user status: ${del.status} body=${del.text}`);

    assert.equal((sqlite.prepare("SELECT count(*) n FROM user WHERE id = ?").get(a.uid) as { n: number }).n, 0);
    const allVer = sqlite.prepare("SELECT identifier, value FROM verification").all() as Array<{ identifier: string; value: string }>;
    const leftoverVer = allVer.filter((r) => r.identifier.toLowerCase().includes(emailA) || r.value === a.uid || r.identifier.includes(a.uid));
    assert.deepEqual(leftoverVer, [], "all verification rows of deleted user removed");
    assert.ok(allVer.some((r) => r.identifier.toLowerCase().includes(b.email)), "other user's verification rows preserved");

    const aUsageLeft = (sqlite.prepare("SELECT count(*) n FROM ai_usage_log WHERE user_id = ?").get(a.uid) as { n: number }).n;
    assert.equal(aUsageLeft, 0, "ai_usage_log no original userId left");
    const aUsageAnon = (sqlite.prepare("SELECT count(*) n FROM ai_usage_log WHERE user_id = ''").get() as { n: number }).n;
    assert.ok(aUsageAnon >= 1, "ai_usage_log rows kept anonymized with user_id=''");
    const aOrd = sqlite.prepare("SELECT user_id FROM orders WHERE id = ?").get("ord-userA-del") as { user_id: string };
    assert.equal(aOrd.user_id, "");

    const allAudit = sqlite.prepare("SELECT actor, action, detail, ip FROM audit_logs").all() as Array<{ actor: string; action: string; detail: string; ip: string }>;
    const blob = JSON.stringify(allAudit).toLowerCase();
    assert.ok(!blob.includes(emailA), `audit_logs must not contain deleted email`);
    const anon = expectedAnon(emailA);
    assert.ok(allAudit.some((r) => r.actor === anon && r.action === "delete-user"), "delete-user audit actor is anon hash");
    assert.ok(allAudit.some((r) => r.actor === anon && r.action === "login" && r.ip === ""), "historical login audit actor hashed and ip cleared");
    assert.ok(allAudit.some((r) => r.action === "delete-user" && r.ip === ""), "delete-user audit ip cleared");
    assert.ok(allAudit.some((r) => r.actor === b.email), "other user audit rows untouched");
  } finally {
    env.close();
  }
});

test("N-106 cascadeDeleteUserData mid-transaction failure rolls back ALL cascade ops (no half-clean state)", async () => {
  const env = makeAuthEnv();
  const { db, sqlite, mail, auth } = env;
  try {
    const c = await seedRealUser(auth, mail, db, sqlite, "atomic-check@moox.test", "userC-atomic");
    sqlite.exec(`CREATE TRIGGER fail_sub_del BEFORE DELETE ON subscriptions WHEN OLD.user_id = '${c.uid}' BEGIN SELECT RAISE(ABORT, 'injected cascade fault'); END;`);

    await assert.rejects(cascadeDeleteUserData(db, c.uid, c.email), /injected cascade fault/);

    assert.equal((sqlite.prepare("SELECT count(*) n FROM user WHERE id = ?").get(c.uid) as { n: number }).n, 1, "user row intact");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM subscriptions WHERE user_id = ?").get(c.uid) as { n: number }).n, 1, "subscriptions intact");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM ai_sessions WHERE user_id = ?").get(c.uid) as { n: number }).n, 1, "ai_sessions rolled back");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM ai_messages WHERE user_id = ?").get(c.uid) as { n: number }).n, 1, "ai_messages rolled back (deleted first, restored)");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM orders WHERE user_id = ?").get(c.uid) as { n: number }).n, 1, "orders userId not left anonymized");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM ai_usage_log WHERE user_id = ?").get(c.uid) as { n: number }).n, 1, "ai_usage_log userId not left half-anonymized");
    assert.ok((sqlite.prepare("SELECT count(*) n FROM verification WHERE identifier LIKE ?").get(`%${c.email}%`) as { n: number }).n > 0, "verification rows not left deleted");
    assert.ok((sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE actor = ?").get(c.email) as { n: number }).n > 0, "audit_logs not left half-scrubbed");

    const del = await postAuth(auth, "/delete-user", { password: c.pwd }, c.token);
    assert.ok(del.status >= 400, `delete-user must fail non-2xx on cascade fault, got ${del.status}`);
    assert.equal((sqlite.prepare("SELECT count(*) n FROM user WHERE id = ?").get(c.uid) as { n: number }).n, 1, "user row still present after failed delete");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM ai_messages WHERE user_id = ?").get(c.uid) as { n: number }).n, 1, "messages still present after failed delete");
  } finally {
    env.close();
  }
});

test("N-120 content-type guard: bodyless non-whitelist POST 415, auth/csrf allowed, DELETE body JSON enforced", async () => {
  const app = Fastify();
  registerContentTypeGuard(app);
  app.route({ method: ["POST", "PUT", "PATCH", "DELETE"], url: "/*", handler: async () => ({ ok: true }) });
  await app.ready();
  try {
    const r1 = await app.inject({ method: "POST", url: "/api/v2/orders", headers: {} });
    assert.equal(r1.statusCode, 415, `empty non-auth POST without CT should be 415, got ${r1.statusCode}`);
    const r2 = await app.inject({ method: "POST", url: "/api/v2/orders", headers: { "x-moox-csrf": "1" } });
    assert.equal(r2.statusCode, 200);
    const r3 = await app.inject({ method: "POST", url: "/api/v2/auth/sign-out" });
    assert.equal(r3.statusCode, 200);
    const r4 = await app.inject({ method: "POST", url: "/api/v2/auth/sign-out?foo=1" });
    assert.equal(r4.statusCode, 200);
    const r5 = await app.inject({ method: "DELETE", url: "/api/v2/ai/sessions/s1", headers: { "content-type": "text/plain" }, payload: "{}" });
    assert.equal(r5.statusCode, 415, `DELETE with body non-JSON CT should be 415, got ${r5.statusCode}`);
    const r6 = await app.inject({ method: "DELETE", url: "/api/v2/ai/sessions/s1", headers: { "content-length": "2" }, payload: "{}" });
    assert.equal(r6.statusCode, 415, `DELETE with body no CT should be 415, got ${r6.statusCode}`);
    const r7 = await app.inject({ method: "DELETE", url: "/api/v2/ai/sessions/s1" });
    assert.equal(r7.statusCode, 200);
    const r8 = await app.inject({ method: "POST", url: "/api/v2/orders", headers: { "content-type": "application/json" }, payload: "{}" });
    assert.equal(r8.statusCode, 200);
    const r9 = await app.inject({ method: "POST", url: "/api/v2/orders", headers: { "content-type": "text/plain" }, payload: "{}" });
    assert.equal(r9.statusCode, 415);
  } finally {
    await app.close();
  }
});
