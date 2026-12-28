// Independent non-fixer probe for A-219 (L1:2346b3:1eebf7): legacy v1 sessions & usage exclude expired sessions.
// Executed via `node --import tsx tests/cfa/probe-legacy.mts <outJson>` with cwd=server/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const outPath = process.argv[2];
const serverDir = process.cwd();
const requireFromServer = createRequire(path.join(serverDir, 'package.json'));
const { migrate } = requireFromServer('drizzle-orm/better-sqlite3/migrator');
const Fastify = requireFromServer('fastify');

const assert = (cond: boolean, msg: string) => { if (!cond) throw new Error(msg); };

const items: Record<string, any> = { 'A-219': { checks: [], metrics: {} } };
async function check(name: string, fn: () => Promise<string | void> | string | void) {
  try {
    const d = await fn();
    items['A-219'].checks.push({ name, pass: true, detail: d || 'ok' });
  } catch (err: any) {
    items['A-219'].checks.push({ name, pass: false, detail: String(err?.message || err) });
  }
}

async function main() {
  const { openDb } = await import(pathToFileURL(path.join(serverDir, 'src/db/index.ts')).href);
  const { RuntimeConfig } = await import(pathToFileURL(path.join(serverDir, 'src/services/runtime-config.ts')).href);
  const { SandboxGateway } = await import(pathToFileURL(path.join(serverDir, 'src/services/payments.ts')).href);
  const { registerLegacyV1 } = await import(pathToFileURL(path.join(serverDir, 'src/routes/legacy-v1.ts')).href);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-a-legacy-'));
  const { db, sqlite } = openDb(path.join(tmpDir, 'moox.db'));
  migrate(db, { migrationsFolder: path.join(serverDir, 'migrations') });

  const now = Date.now();
  const uA = { id: 'u-legacy-a', name: 'UserA', email: 'ua@moox.test', role: 'user', banned: false, emailVerified: true, createdAt: new Date(now - 86400000), updatedAt: new Date(now) };
  const uB = { id: 'u-legacy-b', name: 'UserB', email: 'ub@moox.test', role: 'user', banned: false, emailVerified: true, createdAt: new Date(now - 86400000), updatedAt: new Date(now) };
  sqlite.prepare("INSERT INTO user (id, name, email, role, email_verified, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, ?, ?)").run(uA.id, uA.name, uA.email, uA.createdAt.getTime(), now);
  sqlite.prepare("INSERT INTO user (id, name, email, role, email_verified, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, ?, ?)").run(uB.id, uB.name, uB.email, uB.createdAt.getTime(), now);

  const sessRows = [
    { id: 'sess-a-live-current', exp: now + 3600_000, uid: uA.id },
    { id: 'sess-a-live-2', exp: now + 600_000, uid: uA.id },
    { id: 'sess-a-boundary-future', exp: now + 90_000, uid: uA.id },
    { id: 'sess-a-expired-old', exp: now - 3600_000, uid: uA.id },
    { id: 'sess-a-expired-just', exp: now - 50, uid: uA.id },
    { id: 'sess-b-live-1', exp: now + 3600_000, uid: uB.id },
    { id: 'sess-b-expired-1', exp: now - 100_000, uid: uB.id },
  ];
  const ins = sqlite.prepare('INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const s of sessRows) ins.run(s.id, s.exp, 'tok-' + s.id, now - 5000, now - 1000, s.uid, 'cf-a-agent/1.0');

  const tokenMap: Record<string, { sid: string; user: any }> = {
    'tok-a-current': { sid: 'sess-a-live-current', user: uA },
    'tok-b-current': { sid: 'sess-b-live-1', user: uB },
  };
  const authMock: any = {
    api: {
      getSession: async ({ headers }: any) => {
        const h = headers instanceof Headers ? headers : new Headers(headers || {});
        const authz = h.get('authorization') || '';
        const tok = authz.replace(/^Bearer\s+/i, '').trim();
        const e = tokenMap[tok];
        if (!e) return null;
        return { session: { id: e.sid, userId: e.user.id, token: tok, expiresAt: new Date(Date.now() + 3600_000) }, user: e.user };
      },
    },
  };
  const runtime = new RuntimeConfig(db, { base: '', key: '', models: [] }, {});
  const app = Fastify({ logger: false });
  registerLegacyV1(app, { auth: authMock, db, runtime, gateway: new SandboxGateway(), limiters: {} as any, baseUrl: 'http://127.0.0.1', maxBytes: 1048576 });
  await app.ready();

  let aIdsBefore: string[] = [];
  await check('A-219 主复现：v1 /api/auth/sessions 只返回本人未过期会话（剔除 1 小时前与 50ms 前过期的未清理会话）', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: { authorization: 'Bearer tok-a-current' } });
    const body = res.json();
    aIdsBefore = (body.sessions || []).map((s: any) => s.id).sort();
    items['A-219'].metrics.sessionsResponseA = { status: res.statusCode, ids: aIdsBefore, currentFlags: (body.sessions || []).filter((s: any) => s.current).map((s: any) => s.id) };
    assert(res.statusCode === 200 && body.errcode === 0, `unexpected status ${res.statusCode}: ${res.body.slice(0, 200)}`);
    const expected = ['sess-a-boundary-future', 'sess-a-live-2', 'sess-a-live-current'].sort();
    assert(JSON.stringify(aIdsBefore) === JSON.stringify(expected), `expected live session ids ${JSON.stringify(expected)}, got ${JSON.stringify(aIdsBefore)}`);
    return `returned=${aIdsBefore.length} ids=${aIdsBefore.join(',')}`;
  });

  await check('A-219 主复现：v1 /api/auth/usage 的 tokens 计数只统计未过期会话且 current 标记正确', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/usage', headers: { authorization: 'Bearer tok-a-current' } });
    const body = res.json();
    items['A-219'].metrics.usageTokensA = body.tokens;
    const sres = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: { authorization: 'Bearer tok-a-current' } });
    const cur = (sres.json().sessions || []).filter((s: any) => s.current).map((s: any) => s.id);
    assert(res.statusCode === 200, 'usage status ' + res.statusCode);
    assert(body.tokens === 3, `expected usage.tokens=3 live sessions, got ${body.tokens} (expired sessions counted)`);
    assert(cur.length === 1 && cur[0] === 'sess-a-live-current', 'current session marker mismatch: ' + JSON.stringify(cur));
    return `usage.tokens=${body.tokens} current=[${cur.join(',')}]`;
  });

  await check('变体1：另一用户 B 会话隔离且同样过滤其过期会话（不串号）', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: { authorization: 'Bearer tok-b-current' } });
    const ures = await app.inject({ method: 'GET', url: '/api/auth/usage', headers: { authorization: 'Bearer tok-b-current' } });
    const ids = (res.json().sessions || []).map((s: any) => s.id);
    items['A-219'].metrics.userB = { ids, tokens: ures.json().tokens };
    assert(JSON.stringify(ids) === JSON.stringify(['sess-b-live-1']), 'user B live session list wrong: ' + JSON.stringify(ids));
    assert(ures.json().tokens === 1, 'user B usage tokens expected 1 got ' + ures.json().tokens);
    return `userB ids=${JSON.stringify(ids)} tokens=${ures.json().tokens}`;
  });

  await check('变体2：会话到期边界动态生效——将原活跃会话 expiresAt 改为过去时间后立即从列表与 tokens 计数消失', async () => {
    sqlite.prepare('UPDATE session SET expires_at = ? WHERE id = ?').run(Date.now() - 5, 'sess-a-live-2');
    const res = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: { authorization: 'Bearer tok-a-current' } });
    const ures = await app.inject({ method: 'GET', url: '/api/auth/usage', headers: { authorization: 'Bearer tok-a-current' } });
    const ids = (res.json().sessions || []).map((s: any) => s.id).sort();
    const expected = ['sess-a-boundary-future', 'sess-a-live-current'].sort();
    items['A-219'].metrics.afterExpiryFlip = { ids, tokens: ures.json().tokens, beforeIds: aIdsBefore };
    assert(JSON.stringify(ids) === JSON.stringify(expected), `after expiry flip expected ${JSON.stringify(expected)} got ${JSON.stringify(ids)}`);
    assert(ures.json().tokens === 2, `after expiry flip expected tokens=2 got ${ures.json().tokens}`);
    return `afterFlipIds=${ids.join(',')} tokens=${ures.json().tokens}`;
  });

  await check('变体3：无效 Bearer 凭据仍返回 401 v1 错误形状（不误放行未认证请求）', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: { authorization: 'Bearer nonexistent-token-xyz' } });
    const body = res.json();
    assert(res.statusCode === 401 && body.errcode === 401, `expected 401 got ${res.statusCode} ${res.body}`);
    return `unauthStatus=${res.statusCode} errcode=${body.errcode}`;
  });

  await app.close();
  sqlite.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}

  items['A-219'].pass = items['A-219'].checks.length > 0 && items['A-219'].checks.every((c: any) => c.pass);
  fs.writeFileSync(outPath, JSON.stringify(items, null, 2), 'utf8');
}

main().catch((err) => {
  const out = { 'A-219': { pass: false, harnessError: true, checks: [], metrics: {}, error: String(err?.stack || err) } };
  try { fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8'); } catch {}
}).finally(() => process.exit(0));
