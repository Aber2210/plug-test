import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { openDb } from "../../server/src/db/index.js";
import { RuntimeConfig } from "../../server/src/services/runtime-config.js";
import { registerLegacyV1 } from "../../server/src/routes/legacy-v1.js";
import { AuthLimiters } from "../../server/src/plugins/rate-limit.js";
import type { Auth } from "../../server/src/lib/auth-types.js";
import type { PaymentGateway } from "../../server/src/services/payments.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const Fastify = requireFromServer("fastify") as typeof import("fastify").default;
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");

type ApiErrorCtor = new (status: string, body?: { message?: string; code?: string }) => Error & { statusCode: number };

async function buildLegacyAuthHarness() {
  // 通过 server/package.json 解析 better-auth/api 的 ESM 入口，确保与 legacy-v1.ts 内部 instanceof APIError 使用同一模块实例
  const resolved = requireFromServer.resolve("better-auth/api");
  const mod = (await import(pathToFileURL(resolved).href)) as { APIError: ApiErrorCtor };
  const APIError = mod.APIError;

  const { db, sqlite } = openDb(":memory:");
  migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
  const now = Date.now();
  const uid = "l1r-legacy-user";
  sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)")
    .run(uid, "L1R", "l1r@moox.test", now, now);

  const auth = {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const cookie = headers.get("cookie") || "";
        if (!cookie.includes("l1r_session=valid")) return null;
        return {
          user: { id: uid, email: "l1r@moox.test", name: "L1R", role: "user", banned: false, createdAt: new Date(now) },
          session: { id: "l1r-sess-1", userId: uid, expiresAt: new Date(now + 3600_000) },
        };
      },
      signInEmail: async () => {
        const e = new APIError("UNAUTHORIZED", { message: "Invalid email or password", code: "INVALID_EMAIL_OR_PASSWORD" });
        Object.defineProperty(e, "statusCode", { value: 401, writable: true, configurable: true, enumerable: true });
        throw e;
      },
      changePassword: async () => {
        const e = new APIError("BAD_REQUEST", { message: "Invalid password", code: "INVALID_PASSWORD" });
        Object.defineProperty(e, "statusCode", { value: 400, writable: true, configurable: true, enumerable: true });
        throw e;
      },
    },
  } as unknown as Auth;

  const runtime = new RuntimeConfig(db, { base: "", key: "", models: [] }, {}, { host: "", port: 0, secure: false, user: "", pass: "", from: "" });
  const gateway = { driver: "off", payKind: "redirect" } as unknown as PaymentGateway;
  const app = Fastify();
  registerLegacyV1(app, {
    auth, db, runtime, gateway,
    limiters: new AuthLimiters(60),
    baseUrl: "http://127.0.0.1",
    maxBytes: 2 * 1024 * 1024,
  });
  await app.ready();
  return {
    app,
    close: async () => {
      try { await app.close(); } catch { /* ignore */ }
      try { sqlite.close(); } catch { /* ignore */ }
    },
  };
}

test("A-317 v1 /api/auth/login wrong credentials returns Chinese zhFallback on zh and English detail on en", async () => {
  const h = await buildLegacyAuthHarness();
  try {
    const zhRes = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "l1r@moox.test", password: "WrongPassword123" },
    });
    const zhBody = zhRes.json() as { errcode?: number; errmsg?: string };
    assert.equal(zhRes.statusCode, 401, `expected 401, got ${zhRes.statusCode} ${zhRes.body}`);
    assert.equal(zhBody.errcode, 401);
    assert.equal(zhRes.headers["x-lang"], "zh");
    assert.ok(zhRes.headers["deprecation"], "Deprecation header must be preserved");
    assert.equal(zhBody.errmsg, "邮箱或密码不正确", `zh errmsg should be Chinese fallback, got: ${zhBody.errmsg}`);

    const zhHeaderRes = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "x-lang": "zh-CN" },
      payload: { email: "l1r@moox.test", password: "WrongPassword123" },
    });
    assert.equal((zhHeaderRes.json() as { errmsg?: string }).errmsg, "邮箱或密码不正确");

    const enRes = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "x-lang": "en" },
      payload: { email: "l1r@moox.test", password: "WrongPassword123" },
    });
    const enBody = enRes.json() as { errcode?: number; errmsg?: string };
    assert.equal(enRes.statusCode, 401);
    assert.equal(enBody.errcode, 401);
    assert.equal(enRes.headers["x-lang"], "en");
    assert.equal(enBody.errmsg, "Invalid email or password", `en errmsg should keep detailed message, got: ${enBody.errmsg}`);
  } finally {
    await h.close();
  }
});

test("A-317 v1 /api/auth/change-password wrong old password returns 旧密码不正确 on zh and Invalid password on en", async () => {
  const h = await buildLegacyAuthHarness();
  try {
    const zhRes = await h.app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: "l1r_session=valid", "content-type": "application/json" },
      payload: { oldPassword: "WrongOldPass1", newPassword: "NewPassw0rd123" },
    });
    const zhBody = zhRes.json() as { errcode?: number; errmsg?: string };
    assert.equal(zhRes.statusCode, 400, `expected 400, got ${zhRes.statusCode} ${zhRes.body}`);
    assert.equal(zhBody.errcode, 400);
    assert.equal(zhBody.errmsg, "旧密码不正确", `zh change-password errmsg should be Chinese fallback, got: ${zhBody.errmsg}`);

    const enRes = await h.app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: "l1r_session=valid", "x-lang": "en", "content-type": "application/json" },
      payload: { oldPassword: "WrongOldPass1", newPassword: "NewPassw0rd123" },
    });
    const enBody = enRes.json() as { errcode?: number; errmsg?: string };
    assert.equal(enRes.statusCode, 400);
    assert.equal(enBody.errmsg, "Invalid password");
  } finally {
    await h.close();
  }
});
