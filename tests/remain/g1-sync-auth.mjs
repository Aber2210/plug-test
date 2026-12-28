// G1 行为探针（A-203 / A-211）：真实 js/sync.js、js/auth.js 调用本地真实 HTTP WebDAV 与认证服务。
// exit 0=全过；exit 1=产品断言失败；exit 2=探针/环境自身异常。无需浏览器，跨平台。
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { emitResult, emitHarnessError } from '../ci/remain-lib.mjs';

function makeFakeIndexedDB() {
  const dbs = new Map();
  const mkReq = () => ({ result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null });
  class FakeDB {
    constructor(rec) {
      this._rec = rec;
      this.objectStoreNames = {
        contains: (n) => rec.stores.has(n),
        [Symbol.iterator]: () => rec.stores.keys(),
      };
    }
    close() {}
    createObjectStore(name, opts = {}) {
      const rec = { keyPath: opts.keyPath || 'id', autoIncrement: !!opts.autoIncrement, rows: new Map(), indexes: new Map() };
      this._rec.stores.set(name, rec);
      return {
        keyPath: rec.keyPath,
        indexNames: [],
        createIndex(idxName, keyPath, options = {}) { rec.indexes.set(idxName, { keyPath, ...options }); return {}; },
      };
    }
    transaction(storeName) {
      const storeRec = this._rec.stores.get(storeName);
      if (!storeRec) throw new Error('missing object store ' + storeName);
      const tx = { error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _done: false };
      const doneOne = () => {
        tx._pending--;
        if (tx._pending <= 0 && !tx._done) {
          setTimeout(() => { if (!tx._done) { tx._done = true; if (tx.oncomplete) tx.oncomplete(); } }, 0);
        }
      };
      const store = {
        get(key) {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { r.result = storeRec.rows.get(key); if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        getAll() {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { r.result = [...storeRec.rows.values()]; if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        put(item) {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { storeRec.rows.set(item[storeRec.keyPath], item); r.result = item[storeRec.keyPath]; if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        add(item) {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => {
            const k = item[storeRec.keyPath];
            if (storeRec.rows.has(k)) {
              r.error = { name: 'ConstraintError' };
              const ev = { preventDefault() {}, stopPropagation() {} };
              if (r.onerror) r.onerror(ev);
            } else {
              storeRec.rows.set(k, item); r.result = k;
              if (r.onsuccess) r.onsuccess({ target: r });
            }
            doneOne();
          });
          return r;
        },
        delete(key) {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { storeRec.rows.delete(key); if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        clear() {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { storeRec.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        createIndex() {},
      };
      tx.objectStore = () => store;
      tx.abort = () => { if (!tx._done) { tx._done = true; if (tx.onabort) tx.onabort(); } };
      return tx;
    }
  }
  return {
    async databases() { return [...dbs.entries()].map(([name, rec]) => ({ name, version: rec.version })); },
    deleteDatabase(name) {
      const r = mkReq();
      setTimeout(() => { dbs.delete(name); if (r.onsuccess) r.onsuccess({ target: r }); }, 0);
      return r;
    },
    open(name, version = 1) {
      const r = mkReq();
      setTimeout(() => {
        let rec = dbs.get(name);
        const isNew = !rec;
        if (rec && rec.version > version) { r.error = { name: 'VersionError' }; if (r.onerror) r.onerror({ target: r }); return; }
        if (!rec) { rec = { version, stores: new Map() }; dbs.set(name, rec); }
        rec.version = version;
        r.result = new FakeDB(rec);
        if (isNew && r.onupgradeneeded) r.onupgradeneeded({ target: r });
        if (r.onsuccess) r.onsuccess({ target: r });
      }, 0);
      return r;
    },
  };
}

const storeData = {};
const storageBackend = {
  async get(query) {
    const cp = (v) => (v === undefined ? v : structuredClone(v));
    if (query == null) return cp(storeData);
    if (typeof query === 'string') return { [query]: cp(storeData[query]) };
    if (Array.isArray(query)) {
      const out = {};
      for (const k of query) if (storeData[k] !== undefined) out[k] = cp(storeData[k]);
      return out;
    }
    const out = {};
    for (const [k, def] of Object.entries(query)) {
      out[k] = Object.prototype.hasOwnProperty.call(storeData, k) ? cp(storeData[k]) : cp(def);
    }
    return out;
  },
  async set(obj) {
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) storeData[k] = structuredClone(v);
  },
  async remove(keys) {
    for (const k of (Array.isArray(keys) ? keys : [keys])) delete storeData[k];
  },
};

if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = crypto.webcrypto;
globalThis.indexedDB = makeFakeIndexedDB();
try { Object.defineProperty(globalThis.navigator, 'locks', { value: undefined, configurable: true }); } catch { /* 可选 */ }
globalThis.chrome = {
  runtime: { getManifest: () => ({}), getURL: (p) => 'chrome-extension://unit-test/' + p, lastError: null },
  storage: { local: storageBackend, onChanged: { addListener() {}, removeListener() {} } },
};

const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (url.startsWith('chrome-extension://')) return Promise.resolve(new Response('', { status: 404 }));
  return nativeFetch(input, init);
};

async function startFixture() {
  const davSeen = [];
  const authSeen = [];
  const davExpected = { user: '', password: '' };
  const pwPlan = { bearer: 'unit-test-old-token', nextToken: 'unit-test-rotated-token', uid: 'unit-test-uid-42', email: 'unit-test@example.test', includeUser: true };
  let putBody = '';

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(obj === undefined ? '' : JSON.stringify(obj));
      };
      if (u.pathname === '/api/v2/auth/change-password') {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
        authSeen.push({ method: req.method, path: u.pathname, authorization: req.headers.authorization || '', body });
        if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + pwPlan.bearer) {
          send(401, { message: 'bad token', code: 'INVALID_TOKEN' });
          return;
        }
        send(200, Object.assign({ token: pwPlan.nextToken }, pwPlan.includeUser ? { user: { id: pwPlan.uid, email: pwPlan.email } } : {}));
        return;
      }
      if (u.pathname === '/dav' || u.pathname.startsWith('/dav/')) {
        const authorization = req.headers.authorization || '';
        const expected = 'Basic ' + Buffer.from(`${davExpected.user}:${davExpected.password}`, 'utf8').toString('base64');
        davSeen.push({ method: req.method, path: u.pathname, authorization });
        if (authorization !== expected) { send(401, { error: 'unauthorized' }); return; }
        if (req.method === 'MKCOL') { send(201, {}); return; }
        if (req.method === 'HEAD') { res.writeHead(200, { ETag: '"unit-test-etag"' }); res.end(); return; }
        if (req.method === 'PUT') { putBody = raw; send(200, { ok: true }); return; }
        if (req.method === 'GET') {
          send(200, { format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: { updatedAt: 0 } });
          return;
        }
      }
      send(404, { error: 'not found' });
    });
  });
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const common = await import('../../js/common.js');
  const sync = await import('../../js/sync.js');
  const auth = await import('../../js/auth.js');

  const reset = async ({ user, password } = {}) => {
    for (const k of Object.keys(storeData)) delete storeData[k];
    Object.assign(storeData, {
      settings: {
        accountServer: base,
        webdavUrl: base + '/dav/backup.json',
        webdavUser: user,
        webdavPassword: password,
        mxLang: 'zh',
        accountAutoSync: 'off',
        lastSyncVersion: 0,
      },
      mxListTombstones: {},
      mxRlTombstones: {},
      readlater: [],
      mxLocalDataOwner: null,
      mxAccountSyncCursors: {},
    });
    davSeen.length = 0;
    authSeen.length = 0;
    davExpected.user = user || '';
    davExpected.password = password || '';
    putBody = '';
    await common.dbGetAll();
  };

  return {
    base, davSeen, authSeen, pwPlan, common, sync, auth, reset,
    getPutBody: () => putBody,
    async close() {
      globalThis.fetch = nativeFetch;
      server.closeAllConnections?.();
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
    },
  };
}

function assertUtf8BasicHeader(entry, user, password) {
  assert.ok(entry, '服务端应收到请求');
  const rawExpected = Buffer.from(`${user}:${password}`, 'utf8');
  assert.ok(entry.authorization.startsWith('Basic '), 'Authorization 使用 Basic');
  const bytes = Buffer.from(entry.authorization.slice('Basic '.length), 'base64');
  assert.deepEqual(bytes, rawExpected, 'Base64 解码后的字节必须等于凭证 UTF-8 字节');
  assert.equal(bytes.toString('utf8'), `${user}:${password}`, 'UTF-8 解码还原原文');
}

let fixture = null;
let fatal = null;
const checks = [];
let allPass = false;

try {
  fixture = await startFixture();
  const runCheck = async (name, fn) => {
    try {
      await fn();
      checks.push({ name, pass: true });
    } catch (e) {
      checks.push({ name, pass: false, error: String((e && e.message) || e).slice(0, 500) });
    }
  };

  await runCheck('A-203 ASCII 账密 Basic 头与标准 btoa 一致（MKCOL/HEAD/PUT/GET）', async () => {
    const user = 'dav-unit-user';
    const password = 'unit-test-ascii-pass-123';
    await fixture.reset({ user, password });
    await fixture.sync.webdavPush();
    await fixture.sync.webdavPull();
    for (const method of ['MKCOL', 'HEAD', 'PUT', 'GET']) {
      assert.equal(fixture.davSeen.some((x) => x.method === method), true, `缺少 ${method} 请求`);
    }
    assert.ok(fixture.getPutBody().includes('"moox-sync/1"'), 'PUT 上传真实快照');
    const expected = 'Basic ' + btoa(`${user}:${password}`);
    assert.equal(btoa(`${user}:${password}`), Buffer.from(`${user}:${password}`, 'utf8').toString('base64'));
    for (const entry of fixture.davSeen) assert.equal(entry.authorization, expected);
  });

  await runCheck('A-203 中文/emoji 账密 webdavPush/webdavPull 不抛错且 UTF-8 字节正确还原', async () => {
    for (const [user, password] of [['中文用户', 'unit-test-密码🔑🚀'], ['ユーザー日本', 'unit-test-日本語🔐']]) {
      await fixture.reset({ user, password });
      await fixture.sync.webdavPush();
      await fixture.sync.webdavPull();
      assert.ok(fixture.davSeen.length >= 3, 'WebDAV 请求实际到达服务端');
      for (const entry of fixture.davSeen) assertUtf8BasicHeader(entry, user, password);
    }
  });

  await runCheck('A-211 changePassword 轮换 token 后保留 uid、loginAt、mode 并继续使用新 token', async () => {
    const uid = 'unit-test-uid-42';
    const initialToken = 'unit-test-initial-token';
    const loginAt = 1700000000123;
    const encInitial = await fixture.common.encryptSecret(initialToken);
    assert.ok(String(encInitial).startsWith('enc:v1:'), '初始 token 加密成功');
    await fixture.reset({ user: 'u', password: 'unit-test-pw' });
    await fixture.common.storageSet({ kt_session: { uid, email: 'unit-test@example.test', token: encInitial, loginAt, mode: 'remote' } });

    fixture.pwPlan.bearer = initialToken;
    fixture.pwPlan.nextToken = 'unit-test-rotated-token-1';
    fixture.pwPlan.uid = uid;
    fixture.pwPlan.includeUser = true;
    assert.equal(await fixture.auth.changePassword({ oldPassword: 'unit-test-old1', newPassword: 'unit-test-new2a' }), true);

    let raw = (await fixture.common.storageGet({ kt_session: null })).kt_session;
    assert.equal(raw.uid, uid, '落盘 kt_session 保留 uid');
    assert.ok(String(raw.token).startsWith('enc:v1:'), '新 token 仍以加密信封落盘');
    let sess = await fixture.auth.getSession();
    assert.equal(sess.uid, uid);
    assert.equal(fixture.sync.sessionUidOf(sess), uid);
    assert.equal(sess.token, 'unit-test-rotated-token-1');
    assert.equal(sess.loginAt, loginAt);
    assert.equal(sess.mode, 'remote');
    assert.equal(fixture.authSeen.at(-1).authorization, 'Bearer ' + initialToken);

    fixture.pwPlan.bearer = 'unit-test-rotated-token-1';
    fixture.pwPlan.nextToken = 'unit-test-rotated-token-2';
    fixture.pwPlan.includeUser = false;
    assert.equal(await fixture.auth.changePassword({ oldPassword: 'unit-test-old2', newPassword: 'unit-test-new3b' }), true);
    sess = await fixture.auth.getSession();
    assert.equal(sess.uid, uid);
    assert.equal(fixture.sync.sessionUidOf(sess), uid);
    assert.equal(sess.token, 'unit-test-rotated-token-2');
    assert.equal(sess.loginAt, loginAt);
    assert.equal(sess.mode, 'remote');
    assert.equal(fixture.authSeen.at(-1).authorization, 'Bearer unit-test-rotated-token-1');
  });

  allPass = checks.length === 3 && checks.every((c) => c.pass);
} catch (e) {
  fatal = e;
}
if (fixture) {
  try { await fixture.close(); } catch (e) { if (!fatal) fatal = e; }
}
if (fatal) emitHarnessError(fatal);
emitResult({ id: 'g1-sync-auth', ledgerIds: ['A-203', 'A-211'], checks }, allPass, 1);
