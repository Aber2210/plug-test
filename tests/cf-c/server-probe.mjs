// Independent non-fixer A-241 server-side verification (runs ONLY on GitHub Actions ubuntu-latest via tsx).
// Pure JS ESM (.mjs) so tsx resolves TS source imports; uses real Fastify listen + HTTP fetch + SQLite.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../server/src/db/index.ts';
import { RuntimeConfig } from '../../server/src/services/runtime-config.ts';
import { registerSyncRoutes } from '../../server/src/routes/sync.ts';
import { registerLegacyV1 } from '../../server/src/routes/legacy-v1.ts';
import { syncPush } from '../../server/src/services/sync.ts';
import { sseHub } from '../../server/src/services/hub-instance.ts';
import { AuthLimiters } from '../../server/src/plugins/rate-limit.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SERVER_DIR = path.join(ROOT, 'server');
const requireFromServer = createRequire(path.join(SERVER_DIR, 'package.json'));
const Fastify = requireFromServer('fastify');
const { migrate } = requireFromServer('drizzle-orm/better-sqlite3/migrator');

const MODE = process.env.CF_MODE || 'fixed';
const OUT_DIR = process.env.CF_OUT_DIR || '.';
const MAX_BYTES = 2 * 1024 * 1024;
const UID_A = 'cf-uid-alpha';
const UID_B = 'cf-uid-beta';

const state = { mode: MODE, checks: [], startedAt: new Date().toISOString() };

async function runCheck(name, targetMismatch, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    const entry = { name, targetMismatch: Boolean(targetMismatch), pass: Boolean(r.ok), harnessError: false, actual: r.actual, durationMs: Date.now() - t0 };
    state.checks.push(entry);
    console.log(`CF_SRV_CHECK ${name} pass=${entry.pass} actual=${JSON.stringify(r.actual).slice(0, 600)}`);
  } catch (e) {
    const entry = { name, targetMismatch: Boolean(targetMismatch), pass: false, harnessError: true, error: String((e && (e.stack || e.message)) || e).slice(0, 800), durationMs: Date.now() - t0 };
    state.checks.push(entry);
    console.log(`CF_SRV_CHECK ${name} HARNESS_ERROR ${entry.error.slice(0, 300)}`);
  }
}

function makeSnap(ownerId, title, format = 'moox-sync/1') {
  const now = Date.now();
  return {
    format,
    ...(ownerId !== undefined ? { ownerId } : {}),
    exportedAt: now,
    lists: [{ _id: 4242, title, tabs: [{ _id: 4243, url: 'https://cf-c.test/' + encodeURIComponent(title), title }], time: now, updatedAt: now }],
    readlater: [],
    settings: { mxListTombstones: {}, mxRlTombstones: {} },
  };
}

function seedUsersAndSessions(sqlite) {
  const now = Date.now();
  for (const uid of [UID_A, UID_B]) {
    sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)").run(uid, uid, `${uid}@cf-c.test`, now, now);
    sqlite.prepare("INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, 'pro', ?, ?, ?)").run(uid, now + 30 * 86400000, now, now);
  }
  const insS = sqlite.prepare('INSERT INTO session (id, expires_at, token, created_at, updated_at, user_agent, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insS.run('sess-cf-a1', now + 3600000, 'tok-cf-a-live', now, now, 'ua-cf-a', UID_A);
  insS.run('sess-cf-b1', now + 3600000, 'tok-cf-b-live', now, now, 'ua-cf-b', UID_B);
  insS.run('sess-cf-aexp', now - 3600000, 'tok-cf-a-expired', now - 7200000, now - 3600000, 'ua-cf-exp', UID_A);
}

function makeAuthMock(sqlite) {
  return {
    api: {
      getSession: async ({ headers }) => {
        const cookie = headers.get('cookie') || '';
        let token = '';
        for (const part of cookie.split(';')) {
          const [k, ...rest] = part.trim().split('=');
          if (k === 'cf_session') token = decodeURIComponent(rest.join('='));
        }
        if (!token) return null;
        const row = sqlite.prepare('SELECT id, token, expires_at, user_id FROM session WHERE token = ?').get(token);
        if (!row || Number(row.expires_at) <= Date.now()) return null;
        const u = sqlite.prepare('SELECT id, email, role FROM user WHERE id = ?').get(row.user_id);
        if (!u) return null;
        return { user: { id: u.id, email: u.email, role: u.role || 'user', banned: false }, session: { id: row.id, userId: u.id } };
      },
    },
  };
}

async function buildHttpHarness() {
  const { db, sqlite } = openDb(':memory:');
  migrate(db, { migrationsFolder: path.join(SERVER_DIR, 'migrations') });
  seedUsersAndSessions(sqlite);
  const auth = makeAuthMock(sqlite);
  const runtime = new RuntimeConfig(db, { base: '', key: '', models: [] }, {}, { host: '', port: 0, secure: false, user: '', pass: '', from: '' });
  const gateway = { driver: 'sandbox', payKind: 'cashier' };
  const app = Fastify({ logger: false });
  registerSyncRoutes(app, { auth, db, runtime, maxBytes: MAX_BYTES, retentionDays: 90 });
  registerLegacyV1(app, { auth, db, runtime, gateway, limiters: new AuthLimiters(600), baseUrl: 'http://127.0.0.1', maxBytes: MAX_BYTES });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return {
    db, sqlite, app, base,
    close: async () => { try { await app.close(); } catch { /* ignore */ } try { sqlite.close(); } catch { /* ignore */ } },
  };
}

function readCloud(sqlite, uid) {
  const r = sqlite.prepare('SELECT version, data FROM sync_snapshots WHERE user_id = ?').get(uid);
  return r ? { version: Number(r.version), data: JSON.parse(String(r.data)) } : null;
}

async function httpJson(base, method, p, body, token, extraHeaders = {}) {
  const headers = { Origin: base, ...extraHeaders };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Cookie = `cf_session=${token}`;
  const res = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text: text.slice(0, 300), headers: Object.fromEntries(res.headers.entries()) };
}

async function main() {
  // Spy SSE broadcast singleton (shared by v2 and v1 sync routes via module singleton)
  const broadcastCalls = [];
  const origBroadcast = sseHub.broadcast;
  sseHub.broadcast = function (...args) {
    broadcastCalls.push({ at: Date.now(), args: args.map((a) => (typeof a === 'object' ? JSON.parse(JSON.stringify(a)) : a)) });
    return origBroadcast.apply(this, args);
  };

  try {
    // 1. Direct service syncPush checks
    await runCheck('service syncPush rejects foreign ownerId without changing version/data', true, async () => {
      const { db, sqlite } = openDb(':memory:');
      try {
        migrate(db, { migrationsFolder: path.join(SERVER_DIR, 'migrations') });
        const now = Date.now();
        for (const uid of [UID_A, UID_B]) sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)").run(uid, uid, `${uid}@cf-c.test`, now, now);
        const own = syncPush(db, { userId: UID_A, body: makeSnap(UID_A, 'CF_OWN_V1'), baseVersion: 0, maxBytes: MAX_BYTES });
        const before = readCloud(sqlite, UID_A);
        const foreign = syncPush(db, { userId: UID_A, body: makeSnap(UID_B, 'CF_FOREIGN_SVC'), baseVersion: 1, maxBytes: MAX_BYTES });
        const after = readCloud(sqlite, UID_A);
        const unchanged = Boolean(after && before && after.version === before.version && after.data.lists[0].title === 'CF_OWN_V1');
        return {
          ok: own.ok && own.version === 1 && !foreign.ok && foreign.code === 'owner_mismatch' && unchanged,
          actual: { own, foreign, beforeVersion: before && before.version, afterVersion: after && after.version, afterTitle: after && after.data.lists[0].title, unchanged },
        };
      } finally { try { sqlite.close(); } catch { /* ignore */ } }
    });

    await runCheck('variant: numeric foreign ownerId rejected; legacy format without ownerId still accepted', true, async () => {
      const { db, sqlite } = openDb(':memory:');
      try {
        migrate(db, { migrationsFolder: path.join(SERVER_DIR, 'migrations') });
        const now = Date.now();
        for (const uid of [UID_A, UID_B]) sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)").run(uid, uid, `${uid}@cf-c.test`, now, now);
        syncPush(db, { userId: UID_A, body: makeSnap(UID_A, 'CF_NUM_BASE'), baseVersion: 0, maxBytes: MAX_BYTES });
        const numForeign = syncPush(db, { userId: UID_A, body: makeSnap(987654321, 'CF_NUM_FOREIGN'), baseVersion: 1, maxBytes: MAX_BYTES });
        const noOwnerLegacy = syncPush(db, { userId: UID_A, body: makeSnap(undefined, 'CF_LEGACY_NO_OWNER', 'keptab-sync/1'), baseVersion: 1, maxBytes: MAX_BYTES });
        return {
          ok: !numForeign.ok && numForeign.code === 'owner_mismatch' && noOwnerLegacy.ok && noOwnerLegacy.version === 2,
          actual: { numForeign, noOwnerLegacy },
        };
      } finally { try { sqlite.close(); } catch { /* ignore */ } }
    });

    // 2. HTTP v2/v1 route + cookie cross-injection + SSE + version/data integrity
    const h = await buildHttpHarness();
    try {
      // Baseline valid own push as A
      const basePush = await httpJson(h.base, 'POST', '/api/v2/sync?base_version=0', makeSnap(UID_A, 'CF_HTTP_OWN_BASE'), 'tok-cf-a-live');
      broadcastCalls.length = 0;

      await runCheck('HTTP v2 POST /api/v2/sync foreign ownerId -> 403 SYNC_OWNER_MISMATCH, no SSE, no version/data mutation', true, async () => {
        const foreign = makeSnap(UID_B, 'CF_HTTP_ATTACK_V2');
        const r = await httpJson(h.base, 'POST', '/api/v2/sync?base_version=1', foreign, 'tok-cf-a-live', { 'X-Lang': 'en' });
        const after = readCloud(h.sqlite, UID_A);
        const pulls = await httpJson(h.base, 'GET', '/api/v2/sync', undefined, 'tok-cf-a-live');
        return {
          ok: basePush.status === 200 && r.status === 403 && r.json && r.json.error && r.json.error.code === 'SYNC_OWNER_MISMATCH' &&
            broadcastCalls.length === 0 && after && after.version === 1 && after.data.lists[0].title === 'CF_HTTP_OWN_BASE' &&
            pulls.status === 200 && pulls.json.lists[0].title === 'CF_HTTP_OWN_BASE',
          actual: { baselineStatus: basePush.status, status: r.status, bodyCode: r.json && r.json.error && r.json.error.code, broadcastCount: broadcastCalls.length, versionAfter: after && after.version, cloudTitleAfter: after && after.data.lists[0].title, pullVersionHeader: pulls.headers['x-moox-version'] },
        };
      });

      await runCheck('variant: cross-cookie user B session pushing ownerId A snapshot rejected on v2, B cloud stays empty', true, async () => {
        const bcastBefore = broadcastCalls.length;
        const r = await httpJson(h.base, 'POST', '/api/v2/sync', makeSnap(UID_A, 'CF_B_PUSHES_A_OWNER'), 'tok-cf-b-live');
        const bRow = readCloud(h.sqlite, UID_B);
        return {
          ok: r.status === 403 && r.json?.error?.code === 'SYNC_OWNER_MISMATCH' && broadcastCalls.length === bcastBefore && bRow === null,
          actual: { status: r.status, code: r.json?.error?.code, newBroadcasts: broadcastCalls.length - bcastBefore, bCloudRow: bRow },
        };
      });

      await runCheck('HTTP v1 POST /api/sync foreign ownerId -> 403 legacy shape, no SSE, cloud version unchanged', true, async () => {
        const bcastBefore = broadcastCalls.length;
        const r = await httpJson(h.base, 'POST', '/api/sync?base_version=0', makeSnap(UID_B, 'CF_V1_ATTACK'), 'tok-cf-a-live');
        const after = readCloud(h.sqlite, UID_A);
        return {
          ok: r.status === 403 && r.json && Number(r.json.errcode) === 403 && broadcastCalls.length === bcastBefore && after && after.version === 1 && after.data.lists[0].title === 'CF_HTTP_OWN_BASE',
          actual: { status: r.status, errcode: r.json?.errcode, explicitCode: r.json?.code ?? null, errmsg: r.json?.errmsg, newBroadcasts: broadcastCalls.length - bcastBefore, versionAfter: after && after.version, deprecation: r.headers['deprecation'] },
        };
      });

      // Positive & boundary controls (expected to pass on BOTH fixed and base)
      await runCheck('control: own matching ownerId push succeeds and DOES broadcast SSE with ownerId (positive spy control)', false, async () => {
        const bcastBefore = broadcastCalls.length;
        const r = await httpJson(h.base, 'POST', '/api/v2/sync?base_version=0', makeSnap(UID_B, 'CF_B_OWN_VALID'), 'tok-cf-b-live');
        const newBcasts = broadcastCalls.slice(bcastBefore);
        return {
          ok: r.status === 200 && newBcasts.length >= 1,
          actual: { status: r.status, version: r.json?.version, newBroadcastCount: newBcasts.length, lastBroadcastArgs: newBcasts.length ? newBcasts[newBcasts.length - 1].args : null },
        };
      });

      await runCheck('variant: legacy HTTP snapshot without ownerId accepted; expired session cookie rejected 401 without write', false, async () => {
        const legacy = await httpJson(h.base, 'POST', '/api/sync?base_version=0', makeSnap(undefined, 'CF_HTTP_LEGACY_NO_OWNER', 'keptab-sync/1'), 'tok-cf-a-live');
        const exp = await httpJson(h.base, 'POST', '/api/v2/sync?base_version=2', makeSnap(UID_A, 'CF_EXP_WRITE'), 'tok-cf-a-expired');
        const after = readCloud(h.sqlite, UID_A);
        return {
          ok: legacy.status === 200 && exp.status === 401 && after && after.data.lists[0].title === 'CF_HTTP_LEGACY_NO_OWNER',
          actual: { legacyStatus: legacy.status, legacyBody: legacy.json, expiredStatus: exp.status, expiredBody: exp.json, afterTitle: after && after.data.lists[0].title },
        };
      });
    } finally {
      await h.close();
    }
  } finally {
    sseHub.broadcast = origBroadcast;
  }

  const harnessErrors = state.checks.filter((c) => c.harnessError).length;
  const targetChecks = state.checks.filter((c) => c.targetMismatch);
  state.passAll = state.checks.every((c) => c.pass) && harnessErrors === 0;
  state.expectedBaseRedOk = targetChecks.every((c) => !c.pass && !c.harnessError) && state.checks.some((c) => !c.targetMismatch && c.pass);
  state.items = {
    'A-241-server': {
      pass: targetChecks.every((c) => c.pass) && harnessErrors === 0,
      total: state.checks.length,
      passed: state.checks.filter((c) => c.pass).length,
      targetMismatchTotal: targetChecks.length,
      targetMismatchFailed: targetChecks.filter((c) => !c.pass && !c.harnessError).length,
      harnessErrors,
    },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'cf-c-server-results.json'), JSON.stringify(state, null, 2));
  console.log(`CF_ITEM A-241-server pass=${state.items['A-241-server'].pass} detail=${JSON.stringify(state.items['A-241-server'])}`);
  console.log('CF_SERVER_SUMMARY ' + JSON.stringify({ mode: MODE, passAll: state.passAll, expectedBaseRedOk: state.expectedBaseRedOk, harnessErrors }));

  if (MODE === 'base-red') process.exit(state.expectedBaseRedOk ? 0 : 1);
  process.exit(state.passAll ? 0 : 1);
}

main().catch((e) => {
  console.error('CF_SERVER_FATAL ' + String((e && (e.stack || e.message)) || e));
  process.exit(2);
});
