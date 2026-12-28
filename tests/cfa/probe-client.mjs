// Independent non-fixer probe for A-203 (WebDAV UTF-8 Basic auth) and A-211 (changePassword uid retention).
// Runs ONLY in GitHub Actions. Writes structured JSON to process.argv[2] and always exits 0.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const outPath = process.argv[2];
const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
// cwd is repository root in run-all.mjs spawn
const cwdRoot = process.cwd();
const requireFromRoot = createRequire(path.join(cwdRoot, 'noop.js'));
requireFromRoot('fake-indexeddb/auto');

function makeArea() {
  const data = new Map();
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  return {
    _data: data,
    async get(keys) {
      if (keys == null) return Object.fromEntries([...data.entries()].map(([k, v]) => [k, clone(v)]));
      if (typeof keys === 'string') return data.has(keys) ? { [keys]: clone(data.get(keys)) } : {};
      if (Array.isArray(keys)) { const o = {}; for (const k of keys) if (data.has(k)) o[k] = clone(data.get(k)); return o; }
      const o = {}; for (const [k, dv] of Object.entries(keys)) o[k] = data.has(k) ? clone(data.get(k)) : dv; return o;
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) data.set(k, clone(v)); },
    async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) data.delete(k); },
    async clear() { data.clear(); },
  };
}

globalThis.chrome = {
  storage: {
    local: makeArea(), session: makeArea(), sync: makeArea(),
    onChanged: { addListener() {}, removeListener() {} },
  },
  runtime: {
    id: 'moox-confirm-a-probe', getURL: (p) => 'https://client-probe.invalid/' + String(p).replace(/^\//, ''),
    getManifest: () => ({ version: '5.0.0' }), lastError: null,
  },
  i18n: { getMessage: (k) => k, getUILanguage: () => 'zh-CN' },
};

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const u = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (u.startsWith('https://client-probe.invalid/')) {
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input, init);
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
const closeServer = (srv) => new Promise((r) => { try { srv.closeAllConnections?.(); } catch {} try { srv.close(() => r()); } catch { r(); } });

async function runCheck(list, name, fn) {
  try {
    const detail = await fn();
    list.push({ name, pass: true, detail: detail ?? 'ok' });
  } catch (err) {
    list.push({ name, pass: false, detail: String(err && err.message ? err.message : err) });
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

async function main() {
  const { encryptSecret, saveSettings, getSettings } = await import(pathToFileURL(path.join(cwdRoot, 'js/common.js')).href);
  const { changePassword, getSession } = await import(pathToFileURL(path.join(cwdRoot, 'js/auth.js')).href);
  const syncMod = await import(pathToFileURL(path.join(cwdRoot, 'js/sync.js')).href);
  const { webdavPush, webdavPull, sessionUidOf } = syncMod;

  const items = {
    'A-203': { checks: [], metrics: {} },
    'A-211': { checks: [], metrics: {} },
  };

  // ---- A-203: real WebDAV HTTP server enforcing RFC 7617 UTF-8 Basic credentials ----
  const davSeen = [];
  let expectedBasic = '';
  const davSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    davSeen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, bodyLen: body.length });
    if (req.headers.authorization !== expectedBasic) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Basic realm="dav"' });
      res.end('{"error":"bad basic auth"}');
      return;
    }
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
    if (req.method === 'HEAD') { res.writeHead(200, { etag: '"cf-a-etag-1"' }); res.end(); return; }
    if (req.method === 'PUT') { res.writeHead(201, { etag: '"cf-a-etag-2"' }); res.end('{}'); return; }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json', etag: '"cf-a-etag-1"' });
      res.end(JSON.stringify({ format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: {} }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const davPort = await listen(davSrv);

  await runCheck(items['A-203'].checks, '中文+emoji 账密 webdavPush 与 webdavPull 全链路通过服务端 Basic 校验且头字节正确', async () => {
    const user = '中文用户🦊';
    const pass = '密码🔑Ω123';
    expectedBasic = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
    await chrome.storage.local.clear();
    await saveSettings({ webdavUrl: `http://127.0.0.1:${davPort}/dav/deep/moox.json`, webdavUser: user, webdavPassword: pass });
    davSeen.length = 0;
    const pushRes = await webdavPush();
    const pullRes = await webdavPull();
    const methods = davSeen.map((d) => d.method);
    const authSet = new Set(davSeen.map((d) => d.auth));
    items['A-203'].metrics.cjkPushPull = { pushRes, pullCount: Object.keys(pullRes || {}).length, methods, distinctAuthHeaders: authSet.size, expectedPrefix: expectedBasic.slice(0, 18) };
    assert(davSeen.length >= 3, 'expected MKCOL/HEAD/PUT/GET requests, got ' + davSeen.length);
    assert(authSet.size === 1 && authSet.has(expectedBasic), `auth headers mismatch: ${JSON.stringify([...authSet])} expected ${expectedBasic}`);
    assert(methods.includes('PUT') && methods.includes('GET') && methods.includes('MKCOL'), 'expected MKCOL/HEAD/PUT/GET methods: ' + methods.join(','));
    return `requests=${davSeen.length} methods=${methods.join(',')} basicBytesMatch=true`;
  });

  await runCheck(items['A-203'].checks, '变体：纯 ASCII 账密与 Latin1 扩展字符账密的 Basic 头与 UTF-8 字节编码完全一致', async () => {
    const cases = [
      ['alice.ops', 'PlainAsciiPass123'],
      ['zoé.müller', 'pässwörter:ü'],
      ['用户:冒号', 'emoji🚀尾'],
    ];
    const matched = [];
    for (const [user, pass] of cases) {
      expectedBasic = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
      await chrome.storage.local.clear();
      await saveSettings({ webdavUrl: `http://127.0.0.1:${davPort}/dav/u.json`, webdavUser: user, webdavPassword: pass });
      const before = davSeen.length;
      await webdavPush();
      const seg = davSeen.slice(before);
      assert(seg.length > 0 && seg.every((d) => d.auth === expectedBasic), `variant user=${user} auth mismatch`);
      const decoded = Buffer.from(expectedBasic.slice(6), 'base64').toString('utf8');
      assert(decoded === `${user}:${pass}`, `decoded credentials mismatch: ${decoded}`);
      matched.push({ user, requests: seg.length });
    }
    items['A-203'].metrics.variantCases = matched;
    return `variantCases=${matched.length} allExact=true`;
  });
  await closeServer(davSrv);

  // ---- A-211: real better-auth client SDK changePassword against local mock HTTP server ----
  let changeMode = 1;
  const changeCalls = [];
  const authSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url.endsWith('/change-password') && req.method === 'POST') {
      changeCalls.push({ authorization: req.headers.authorization || '', body: raw ? JSON.parse(raw) : {} });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (changeMode === 1) {
        res.end(JSON.stringify({ token: 'tok-rotated-A1-xyz', user: { id: 'uid-keep-7788', email: 'carol@moox.test' } }));
      } else if (changeMode === 2) {
        // variant: response carries no user object -> must fall back to pre-change session.uid
        res.end(JSON.stringify({ token: 'tok-rotated-B2-nouser' }));
      } else {
        res.end(JSON.stringify({ token: 'tok-rotated-C3', user: { id: '' } }));
      }
      return;
    }
    if (req.url.includes('/get-session')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('null');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const authPort = await listen(authSrv);
  const authOrigin = `http://127.0.0.1:${authPort}`;

  const seedSession = async (token, uid) => {
    const enc = await encryptSecret(token);
    await chrome.storage.local.set({
      kt_session: { email: 'carol@moox.test', token: enc, uid, loginAt: 1712345678901, mode: 'remote' },
    });
  };

  await runCheck(items['A-211'].checks, 'changePassword 轮换 token 后落盘保留 uid/loginAt/mode 且新 token 可解密用于后续请求', async () => {
    changeMode = 1;
    await chrome.storage.local.clear();
    await saveSettings({ accountServer: authOrigin });
    await seedSession('tok-old-initial-0', 'uid-keep-7788');
    const before = changeCalls.length;
    const ret = await changePassword({ oldPassword: 'OldPass1234', newPassword: 'NewPass5678x' });
    const s = await getSession();
    const uid = sessionUidOf(s);
    const rawStored = (await chrome.storage.local.get('kt_session')).kt_session || {};
    items['A-211'].metrics.scenario1 = { ret, uid, sessionUidOf: uid, tokenMatch: s && s.token === 'tok-rotated-A1-xyz', loginAt: s && s.loginAt, mode: s && s.mode, rawTokenPrefix: String(rawStored.token).slice(0, 7), serverAuth: changeCalls[before]?.authorization, serverBodyKeys: Object.keys(changeCalls[before]?.body || {}) };
    assert(ret === true, 'changePassword should return true, got ' + ret);
    assert(s && s.token === 'tok-rotated-A1-xyz', 'decrypted rotated token mismatch: ' + (s && s.token));
    assert(s.uid === 'uid-keep-7788' && uid === 'uid-keep-7788', `uid not preserved: stored=${s && s.uid} sessionUidOf=${uid}`);
    assert(uid !== '' && !uid.startsWith('email:'), 'sessionUidOf fell back to email pseudo-uid: ' + uid);
    assert(s.loginAt === 1712345678901 && s.mode === 'remote' && s.email === 'carol@moox.test', 'session metadata changed');
    assert(String(rawStored.token).startsWith('enc:v1'), 'stored token is not encrypted envelope');
    assert(changeCalls[before] && changeCalls[before].authorization === 'Bearer tok-old-initial-0', 'old token bearer not sent by SDK');
    return `uid=${s.uid} tokenRotatedDecrypted=true loginAt=${s.loginAt} serverAuth=${changeCalls[before].authorization}`;
  });

  await runCheck(items['A-211'].checks, '变体：改密响应缺 user 字段或 user.id 为空串时回退保留原 session.uid', async () => {
    for (const [modeNum, expectedTok] of [[2, 'tok-rotated-B2-nouser'], [3, 'tok-rotated-C3']]) {
      changeMode = modeNum;
      await seedSession(`tok-prev-mode-${modeNum}`, 'uid-fallback-5566');
      await changePassword({ oldPassword: 'OldPass1234', newPassword: 'AnotherPass99z' });
      const s = await getSession();
      assert(s && s.token === expectedTok, `mode ${modeNum} token mismatch: ${s && s.token}`);
      assert(s.uid === 'uid-fallback-5566' && sessionUidOf(s) === 'uid-fallback-5566', `mode ${modeNum} uid fallback failed: stored=${s && s.uid} sessionUidOf=${sessionUidOf(s)}`);
    }
    items['A-211'].metrics.fallbackScenarios = ['no-user-field', 'empty-user-id'];
    return 'fallback variants (no user field, empty user.id) both preserved uid-fallback-5566';
  });

  await closeServer(authSrv);

  const out = {};
  for (const [id, v] of Object.entries(items)) {
    v.pass = v.checks.length > 0 && v.checks.every((c) => c.pass);
    out[id] = v;
  }
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');
}

main().catch((err) => {
  const out = {
    'A-203': { pass: false, harnessError: true, checks: [], metrics: {}, error: String(err?.stack || err) },
    'A-211': { pass: false, harnessError: true, checks: [], metrics: {}, error: String(err?.stack || err) },
  };
  try { fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8'); } catch {}
}).finally(() => process.exit(0));
