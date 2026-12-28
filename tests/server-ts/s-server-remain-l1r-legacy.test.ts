import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { openDb } from "../../server/src/db/index.js";
import { loadConfig } from "../../server/src/config.js";
import { createAuth } from "../../server/src/auth/auth.js";
import { RuntimeConfig } from "../../server/src/services/runtime-config.js";
import { registerLegacyV1 } from "../../server/src/routes/legacy-v1.js";
import { AuthLimiters } from "../../server/src/plugins/rate-limit.js";
import type { Auth } from "../../server/src/lib/auth-types.js";
import type { PaymentGateway } from "../../server/src/services/payments.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const Fastify = requireFromServer("fastify") as typeof import("fastify").default;
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");

type SentOtp = { email: string; otp: string; type: string };
type AuthLike = ReturnType<typeof createAuth>;

function hasHan(s: unknown): boolean {
  return /[一-龥]/.test(String(s || ""));
}

async function postRealAuth(auth: AuthLike, p: string, body: unknown) {
  const res = await auth.handler(new Request(`http://localhost/api/v2/auth${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* keep empty */ }
  return { status: res.status, json, text };
}

async function buildRealLegacyHarness(email: string, password: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-l1r-legacy-"));
  const cfg = loadConfig({
    NODE_ENV: "test",
    MOOX_DB_PATH: path.join(dir, "moox.db"),
    MOOX_AUTH_SECRET: "l1r-legacy-test-secret-0123456789abcdef",
    MOOX_AUTO_APPROVE_SIGNUP: "1",
    MOOX_ORIGIN: "http://localhost:8787",
  });
  const { db, sqlite } = openDb(cfg.dbPath);
  migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
  const sent: SentOtp[] = [];
  const mail = {
    async sendVerificationOTP(p: { email: string; otp: string; type: string }): Promise<void> {
      sent.push({ email: p.email, otp: p.otp, type: p.type });
    },
    async sendMail(): Promise<void> {},
  };
  const auth = createAuth(cfg, db, mail as never);
  const su = await postRealAuth(auth, "/sign-up/email", { email, password, name: "L1R" });
  assert.equal(su.status, 200, `real sign-up failed: ${su.text}`);

  // better-auth 后台异步发码经 FakeMail 落数组，做有界轮询等待（最长 2s）。
  let otp = "";
  for (let i = 0; i < 40; i++) {
    const found = sent.filter((m) => m.email === email && m.type === "email-verification").at(-1);
    if (found) { otp = found.otp; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(otp, "verification OTP delivered to FakeMail");
  const vf = await postRealAuth(auth, "/email-otp/verify-email", { email, otp });
  assert.equal(vf.status, 200, `real verify-email failed: ${vf.text}`);

  // Real better-auth sign-in to capture session Set-Cookie.
  const si = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  assert.equal(si.status, 200, "real sign-in for session cookie succeeded");
  const hdrs = si.headers as unknown as { getSetCookie?: () => string[]; get: (k: string) => string | null };
  const setCookies = typeof hdrs.getSetCookie === "function" ? hdrs.getSetCookie() : (hdrs.get("set-cookie") ? [String(hdrs.get("set-cookie"))] : []);
  const cookieHeader = setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  assert.ok(cookieHeader.length > 0, "real session Set-Cookie captured");

  const runtime = new RuntimeConfig(db, { base: "", key: "", models: [] }, {}, { host: "", port: 0, secure: false, user: "", pass: "", from: "" });
  const gateway = { driver: "off", payKind: "redirect" } as unknown as PaymentGateway;
  const app = Fastify();
  registerLegacyV1(app, {
    auth: auth as unknown as Auth,
    db,
    runtime,
    gateway,
    limiters: new AuthLimiters(60),
    baseUrl: "http://127.0.0.1",
    maxBytes: 2 * 1024 * 1024,
  });
  await app.ready();
  return {
    app,
    cookieHeader,
    close: async () => {
      try { await app.close(); } catch { /* ignore */ }
      try { sqlite.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    },
  };
}

test("A-317 v1 /api/auth/login wrong password returns Chinese zhFallback for zh and English for en", async () => {
  const email = "l1r-legacy-login@moox.test";
  const h = await buildRealLegacyHarness(email, "RightPassw0rd123");
  try {
    const zh = await h.app.inject({
      method: "POST", url: "/api/auth/login",
      payload: { email, password: "WrongPassword999" },
    });
    const zb = zh.json() as { errcode?: number; errmsg?: string };
    assert.ok(zh.statusCode === 400 || zh.statusCode === 401, `expected real 4xx status, got ${zh.statusCode} ${zh.body}`);
    assert.equal(zb.errcode, zh.statusCode);
    assert.equal(zh.headers["x-lang"], "zh");
    assert.ok(zh.headers["deprecation"], "Deprecation header preserved");
    assert.equal(zb.errmsg, "邮箱或密码不正确", `zh errmsg must be Chinese fallback, got: ${zb.errmsg}`);

    const zh2 = await h.app.inject({
      method: "POST", url: "/api/auth/login",
      headers: { "x-lang": "zh-CN" },
      payload: { email, password: "WrongPassword888" },
    });
    assert.equal((zh2.json() as { errmsg?: string }).errmsg, "邮箱或密码不正确");

    const en = await h.app.inject({
      method: "POST", url: "/api/auth/login",
      headers: { "x-lang": "en" },
      payload: { email, password: "WrongPassword999" },
    });
    const eb = en.json() as { errmsg?: string };
    assert.ok(en.statusCode === 400 || en.statusCode === 401, `en status 4xx expected, got ${en.statusCode}`);
    assert.equal(en.headers["x-lang"], "en");
    assert.ok(eb.errmsg && eb.errmsg.length >= 4 && !hasHan(eb.errmsg), `en errmsg should stay English, got: ${eb.errmsg}`);
  } finally {
    await h.close();
  }
});

test("A-317 v1 /api/auth/change-password wrong old password returns 旧密码不正确 for zh and English for en", async () => {
  const email = "l1r-legacy-chpwd@moox.test";
  const h = await buildRealLegacyHarness(email, "RightOldPass123");
  try {
    const zh = await h.app.inject({
      method: "POST", url: "/api/auth/change-password",
      headers: { cookie: h.cookieHeader },
      payload: { oldPassword: "WrongOldPass999", newPassword: "BrandNewPass123" },
    });
    const zb = zh.json() as { errcode?: number; errmsg?: string };
    assert.equal(zh.statusCode, 400, `expected 400 on wrong current password, got ${zh.statusCode} ${zh.body}`);
    assert.equal(zb.errcode, 400);
    assert.equal(zb.errmsg, "旧密码不正确", `zh change-password errmsg must be Chinese fallback, got: ${zb.errmsg}`);

    const en = await h.app.inject({
      method: "POST", url: "/api/auth/change-password",
      headers: { cookie: h.cookieHeader, "x-lang": "en" },
      payload: { oldPassword: "WrongOldPass999", newPassword: "BrandNewPass123" },
    });
    const eb = en.json() as { errmsg?: string };
    assert.equal(en.statusCode, 400);
    assert.ok(eb.errmsg && eb.errmsg.length >= 4 && !hasHan(eb.errmsg), `en change-password errmsg should be English, got: ${eb.errmsg}`);
  } finally {
    await h.close();
  }
});
