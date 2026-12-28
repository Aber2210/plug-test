import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { openDb } from "../../server/src/db/index.js";
import { RuntimeConfig } from "../../server/src/services/runtime-config.js";
import { registerSyncRoutes } from "../../server/src/routes/sync.js";
import { registerLegacyV1 } from "../../server/src/routes/legacy-v1.js";
import { syncPush, syncPull } from "../../server/src/services/sync.js";
import { sseHub } from "../../server/src/services/hub-instance.js";
import { AuthLimiters } from "../../server/src/plugins/rate-limit.js";
import type { Auth } from "../../server/src/lib/auth-types.js";
import type { PaymentGateway } from "../../server/src/services/payments.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const Fastify = requireFromServer("fastify") as typeof import("fastify").default;
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");

const HOUR = 3_600_000;
const MAX_BYTES = 2 * 1024 * 1024;
const UID_A = "user-a-g9";
const UID_B = "user-b-g9";

function cookieFor(uid: string, sid: string): string {
  return `unit-test-uid=${uid}; unit-test-sid=${sid}`;
}

function cookieValue(cookieHeader: string, key: string): string {
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === key) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function makeSnapshot(ownerId: string | undefined, title: string) {
  return {
    format: "moox-sync/1",
    ...(ownerId !== undefined ? { ownerId } : {}),
    exportedAt: Date.now(),
    lists: [{ _id: 1001, title, tabs: [], time: Date.now(), updatedAt: Date.now() }],
    readlater: [],
    settings: { mxListTombstones: {}, mxRlTombstones: {} },
  };
}

async function buildHarness() {
  const { db, sqlite } = openDb(":memory:");
  migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
  const now = Date.now();
  for (const uid of [UID_A, UID_B]) {
    sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)").run(uid, uid, `${uid}@moox.test`, now, now);
    sqlite.prepare("INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, 'pro', ?, ?, ?)").run(uid, now + 30 * 24 * HOUR, now, now);
  }

  // 会话夹具：A 有 2 个未过期 + 1 个已过期；B 有 1 个未过期 + 1 个已过期
  const insSess = sqlite.prepare("INSERT INTO session (id, expires_at, token, created_at, updated_at, user_agent, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const sessions = [
    { id: "sess-a-live-1", uid: UID_A, exp: now + HOUR, ua: "ua-a-live-1" },
    { id: "sess-a-live-2", uid: UID_A, exp: now + 2 * HOUR, ua: "ua-a-live-2" },
    { id: "sess-a-expired", uid: UID_A, exp: now - HOUR, ua: "ua-a-expired" },
    { id: "sess-b-live-1", uid: UID_B, exp: now + HOUR, ua: "ua-b-live-1" },
    { id: "sess-b-expired", uid: UID_B, exp: now - 2 * HOUR, ua: "ua-b-expired" },
  ];
  for (const s of sessions) insSess.run(s.id, s.exp, `unit-test-token-${s.id}`, now, now, s.ua, s.uid);
  const validSessionIds = new Set(sessions.map((s) => s.id));

  const auth = {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const cookie = headers.get("cookie") || "";
        const uid = cookieValue(cookie, "unit-test-uid") || headers.get("x-test-uid") || "";
        const sid = cookieValue(cookie, "unit-test-sid") || `sess-default-${uid}`;
        if (!uid || (sid && !validSessionIds.has(sid) && !sid.startsWith("sess-default-"))) return null;
        if (sid === "sess-a-expired" || sid === "sess-b-expired") return null;
        return {
          user: { id: uid, email: `${uid}@moox.test`, role: "user", banned: false, createdAt: new Date(now) },
          session: { id: sid, userId: uid, expiresAt: new Date(now + HOUR) },
        };
      },
    },
  } as unknown as Auth;

  const runtime = new RuntimeConfig(db, { base: "", key: "", models: [] }, {}, { host: "", port: 0, secure: false, user: "", pass: "", from: "" });
  const gateway = { driver: "off", payKind: "redirect" } as unknown as PaymentGateway;
  const app = Fastify();
  registerSyncRoutes(app, { auth, db, runtime, maxBytes: MAX_BYTES, retentionDays: 90 });
  registerLegacyV1(app, {
    auth, db, runtime, gateway,
    limiters: new AuthLimiters(60),
    baseUrl: "http://127.0.0.1",
    maxBytes: MAX_BYTES,
  });
  await app.ready();
  return { app, db, sqlite };
}

test("A-241 service syncPush: owner_mismatch rejects mismatched ownerId without mutating version/data; legacy without ownerId allowed", () => {
  const { db, sqlite } = openDb(":memory:");
  try {
    migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
    const nowU = Date.now();
    for (const uid of [UID_A, UID_B]) {
      sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)").run(uid, uid, `${uid}@moox.test`, nowU, nowU);
    }
    const own = makeSnapshot(UID_A, "A-service-own");
    const r1 = syncPush(db, { userId: UID_A, body: own, baseVersion: 0, maxBytes: MAX_BYTES });
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.version, 1);

    const foreign = makeSnapshot(UID_B, "B-should-not-overwrite");
    const rBad = syncPush(db, { userId: UID_A, body: foreign, baseVersion: 1, maxBytes: MAX_BYTES });
    assert.equal(rBad.ok, false);
    if (!rBad.ok) assert.equal(rBad.code, "owner_mismatch");

    const pullA = syncPull(db, UID_A, 0);
    assert.equal(pullA.ok, true);
    if (pullA.ok) {
      assert.equal(pullA.version, 1, "rejected push must not bump cloud version");
      assert.equal(pullA.data, JSON.stringify(own), "rejected push must not change stored snapshot");
    }

    // 缺省 ownerId（旧客户端）向后兼容放行
    const legacyBody = makeSnapshot(undefined, "A-legacy-no-owner");
    const rLegacy = syncPush(db, { userId: UID_A, body: legacyBody, baseVersion: 1, maxBytes: MAX_BYTES });
    assert.equal(rLegacy.ok, true, "snapshot without ownerId stays backward-compatible");
  } finally {
    sqlite.close();
  }
});

test("A-241 routes + cookie cross-injection: v2/v1 return 403 SYNC_OWNER_MISMATCH, never broadcast SSE, and keep each user's snapshot isolated", async () => {
  const { app, sqlite } = await buildHarness();
  const broadcasts: Array<{ userId: string; payload: Record<string, unknown> }> = [];
  const origBroadcast = sseHub.broadcast;
  sseHub.broadcast = (userId: string, payload: Record<string, unknown>) => {
    broadcasts.push({ userId, payload });
  };
  try {
    const ckA = { cookie: cookieFor(UID_A, "sess-a-live-1") };
    const ckB = { cookie: cookieFor(UID_B, "sess-b-live-1") };
    const jsonHdr = { "content-type": "application/json" };

    // ① A 推 ownerId=A 成功
    const snapA = makeSnapshot(UID_A, "A-cloud-original");
    const pA = await app.inject({ method: "POST", url: "/api/v2/sync", headers: { ...ckA, ...jsonHdr }, payload: JSON.stringify(snapA) });
    assert.equal(pA.statusCode, 200, pA.body);
    assert.equal((pA.json() as { version: number }).version, 1);
    assert.equal(broadcasts.length, 1, "successful changed push broadcasts once");
    assert.equal(broadcasts[0]!.userId, UID_A);
    assert.equal(broadcasts[0]!.payload.ownerId, UID_A, "SSE change payload carries ownerId marker");

    // ② 同一 Cookie A 推 ownerId=B → v2 403 + 不广播 + 云端版本/内容不变
    const badA = await app.inject({ method: "POST", url: "/api/v2/sync", headers: { ...ckA, ...jsonHdr }, payload: JSON.stringify(makeSnapshot(UID_B, "evil-from-B")) });
    assert.equal(badA.statusCode, 403, badA.body);
    assert.equal((badA.json() as { error: { code: string } }).error.code, "SYNC_OWNER_MISMATCH");
    assert.equal(broadcasts.length, 1, "owner_mismatch must never broadcast SSE");

    const v1BadA = await app.inject({ method: "POST", url: "/api/sync", headers: { ...ckA, ...jsonHdr }, payload: JSON.stringify(makeSnapshot(UID_B, "evil-v1-from-B")) });
    assert.equal(v1BadA.statusCode, 403, v1BadA.body);
    assert.equal((v1BadA.json() as { errcode: number }).errcode, 403);
    assert.equal(broadcasts.length, 1, "v1 owner_mismatch must never broadcast SSE");

    const gA = await app.inject({ method: "GET", url: "/api/v2/sync", headers: ckA });
    assert.equal(gA.statusCode, 200);
    assert.equal(gA.headers["x-moox-version"], "1", "A cloud version unchanged after rejected pushes");
    assert.equal(JSON.parse(gA.body).lists[0].title, "A-cloud-original", "A cloud content unchanged");

    // ③ 携带 B Cookie 但提交 ownerId=A → 同样 403，B 拉取的仍只有 B 自己的数据
    const spoofB = await app.inject({ method: "POST", url: "/api/v2/sync", headers: { ...ckB, ...jsonHdr }, payload: JSON.stringify(makeSnapshot(UID_A, "forged-as-A")) });
    assert.equal(spoofB.statusCode, 403);
    assert.equal((spoofB.json() as { error: { code: string } }).error.code, "SYNC_OWNER_MISMATCH");
    const spoofBv1 = await app.inject({ method: "POST", url: "/api/sync", headers: { ...ckB, ...jsonHdr }, payload: JSON.stringify(makeSnapshot(UID_A, "forged-as-A-v1")) });
    assert.equal(spoofBv1.statusCode, 403);

    const ownB = makeSnapshot(UID_B, "B-own-snapshot");
    const pB = await app.inject({ method: "POST", url: "/api/v2/sync", headers: { ...ckB, ...jsonHdr }, payload: JSON.stringify(ownB) });
    assert.equal(pB.statusCode, 200, pB.body);
    const gB = await app.inject({ method: "GET", url: "/api/v2/sync", headers: ckB });
    assert.equal(gB.statusCode, 200);
    assert.equal(JSON.parse(gB.body).lists[0].title, "B-own-snapshot", "B sees only B's own data");
    const gA2 = await app.inject({ method: "GET", url: "/api/v2/sync", headers: ckA });
    assert.equal(gA2.headers["x-moox-version"], "1");
    assert.equal(JSON.parse(gA2.body).lists[0].title, "A-cloud-original", "B's activity never touches A's snapshot");
  } finally {
    sseHub.broadcast = origBroadcast;
    await app.close();
    sqlite.close();
  }
});

test("A-219 legacy /api/auth/sessions and /api/auth/usage exclude expired sessions (expiresAt <= now) and count only live sessions", async () => {
  const { app, sqlite } = await buildHarness();
  try {
    const ckA = { cookie: cookieFor(UID_A, "sess-a-live-1") };
    const r = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: ckA });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json() as { errcode: number; sessions: Array<{ id: string; current: boolean; ua: string }> };
    assert.equal(body.errcode, 0);
    const ids = body.sessions.map((s) => s.id).sort();
    assert.deepEqual(ids, ["sess-a-live-1", "sess-a-live-2"], "expired session must not appear in v1 session list");
    assert.equal(body.sessions.find((s) => s.id === "sess-a-live-1")?.current, true, "current session still flagged");

    const u = await app.inject({ method: "GET", url: "/api/auth/usage", headers: ckA });
    assert.equal(u.statusCode, 200, u.body);
    assert.equal((u.json() as { tokens: number }).tokens, 2, "tokens count excludes expired sessions");

    // 用户 B 的过期会话同样不计入 B 的列表
    const rB = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: { cookie: cookieFor(UID_B, "sess-b-live-1") } });
    const idsB = (rB.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id);
    assert.deepEqual(idsB, ["sess-b-live-1"]);
  } finally {
    await app.close();
    sqlite.close();
  }
});
