// G1 客户端同步与认证回归：WebDAV UTF-8 Basic 鉴权、changePassword 会话 uid 保留。
// 直接加载真实 js/sync.js、js/auth.js、js/common.js；chrome.storage/IndexedDB 为内存替身，HTTP 走本地真实服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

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
      const makeStore = () => ({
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
      });
      const store = makeStore();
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

  const reset = async ({ user, password, session = null } = {}) => {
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
    if (session) storeData.kt_session = session;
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

test('A-203 / A-211：WebDAV Basic UTF-8 编码与 changePassword 保留 uid', async (t) => {
  const f = await startFixture();
  t.after(() => f.close());

  await t.test('A-203 纯 ASCII 账密 Basic 头与标准 btoa 完全一致（push/pull 全链路）', async () => {
    const user = 'dav-unit-user';
    const password = 'unit-test-ascii-pass-123';
    await f.reset({ user, password });
    await assert.doesNotReject(() => f.sync.webdavPush());
    await assert.doesNotReject(() => f.sync.webdavPull());
    assert.equal(f.davSeen.some((x) => x.method === 'MKCOL'), true, 'push 应发起 MKCOL');
    assert.equal(f.davSeen.some((x) => x.method === 'HEAD'), true, 'push 应发起 HEAD');
    assert.equal(f.davSeen.some((x) => x.method === 'PUT'), true, 'push 应发起 PUT');
    assert.equal(f.davSeen.some((x) => x.method === 'GET'), true, 'pull 应发起 GET');
    assert.ok(f.getPutBody().includes('"moox-sync/1"'), 'PUT 上传真实快照');
    const expectedHeader = 'Basic ' + btoa(`${user}:${password}`);
    assert.equal(btoa(`${user}:${password}`), Buffer.from(`${user}:${password}`, 'utf8').toString('base64'));
    for (const entry of f.davSeen) assert.equal(entry.authorization, expectedHeader);
    assertUtf8BasicHeader(f.davSeen[0], user, password);
  });

  await t.test('A-203 中文/日文/emoji 账密不抛错且 UTF-8 字节可无损还原', async () => {
    const cases = [
      ['中文用户', 'unit-test-密码🔑🚀'],
      ['ユーザー日本', 'unit-test-日本語🔐'],
    ];
    for (const [user, password] of cases) {
      await f.reset({ user, password });
      await assert.doesNotReject(() => f.sync.webdavPush(), '非 Latin1 账密 webdavPush 不应抛 InvalidCharacterError');
      await assert.doesNotReject(() => f.sync.webdavPull(), '非 Latin1 账密 webdavPull 不应抛 InvalidCharacterError');
      assert.ok(f.davSeen.length >= 3, 'WebDAV 请求实际到达服务端');
      for (const entry of f.davSeen) assertUtf8BasicHeader(entry, user, password);
    }
  });

  await t.test('A-211 changePassword 轮换 token 后保留 session.uid 及原有会话字段', async () => {
    const uid = 'unit-test-uid-42';
    const initialToken = 'unit-test-initial-token';
    const loginAt = 1700000000123;
    const encInitial = await f.common.encryptSecret(initialToken);
    assert.ok(String(encInitial).startsWith('enc:v1:'), '测试环境加密信封可用');

    // 场景 1：契约标准响应 { token, user }（user.id 与原 uid 相同）
    await f.reset({ user: 'u', password: 'unit-test-pw' });
    await f.common.storageSet({ kt_session: { uid, email: 'unit-test@example.test', token: encInitial, loginAt, mode: 'remote' } });
    f.pwPlan.bearer = initialToken;
    f.pwPlan.nextToken = 'unit-test-rotated-token-1';
    f.pwPlan.uid = uid;
    f.pwPlan.includeUser = true;
    assert.equal(await f.auth.changePassword({ oldPassword: 'unit-test-old1', newPassword: 'unit-test-new2a' }), true);
    let sess = await f.auth.getSession();
    assert.equal(sess.uid, uid);
    assert.equal(f.sync.sessionUidOf(sess), uid);
    assert.equal(sess.token, 'unit-test-rotated-token-1');
    assert.equal(sess.email, 'unit-test@example.test');
    assert.equal(sess.loginAt, loginAt);
    assert.equal(sess.mode, 'remote');
    assert.equal(f.authSeen.at(-1).authorization, 'Bearer ' + initialToken);

    // 场景 2：响应未携带 user 时仍保留原 session.uid，并继续使用轮换后的新 token 鉴权
    const storedAfterFirst = (await f.common.storageGet({ kt_session: null })).kt_session;
    assert.equal(storedAfterFirst.uid, uid, '落盘 kt_session 直接带 uid');
    f.pwPlan.bearer = 'unit-test-rotated-token-1';
    f.pwPlan.nextToken = 'unit-test-rotated-token-2';
    f.pwPlan.includeUser = false;
    assert.equal(await f.auth.changePassword({ oldPassword: 'unit-test-old2', newPassword: 'unit-test-new3b' }), true);
    sess = await f.auth.getSession();
    assert.equal(sess.uid, uid);
    assert.equal(f.sync.sessionUidOf(sess), uid);
    assert.equal(sess.token, 'unit-test-rotated-token-2');
    assert.equal(sess.loginAt, loginAt);
    assert.equal(sess.mode, 'remote');
    assert.equal(f.authSeen.at(-1).authorization, 'Bearer unit-test-rotated-token-1');
  });
});
