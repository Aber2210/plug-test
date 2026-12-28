// S-REMAIN L1 sync 探针（A-303 / A-304 / A-305）：真实 js/sync.js 走内存 chrome.storage + IndexedDB + 127.0.0.1 HTTP mock。
// 退出码契约：fixed 全过 exit 0；base 产品断言失败 exit 1（不走 harness exit 2）。不访问外网。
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
const hooks = { onCursorSet: null, onMergedSettingsSet: null };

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
    if (obj && Object.prototype.hasOwnProperty.call(obj, 'mxAccountSyncCursors') && typeof hooks.onCursorSet === 'function') {
      const fn = hooks.onCursorSet;
      hooks.onCursorSet = null;
      fn();
    }
    if (obj && obj.settings && obj.settings.rlDefaultFilter === 'unread' && typeof hooks.onMergedSettingsSet === 'function') {
      const fn = hooks.onMergedSettingsSet;
      hooks.onMergedSettingsSet = null;
      fn();
    }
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

const simErr = (msg) => { throw new Error(msg); };

async function main() {
  const checks = [];
  const davState = { mkcolMode: 'ok', putCount: 0, requests: [] };
  const apiState = { pullStatus: 200, pullVersion: 7, pullBody: null, pushVersion: 6 };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (status, obj, extraHeaders = {}) => {
        res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extraHeaders));
        res.end(obj === undefined ? '' : JSON.stringify(obj));
      };
      if (u.pathname === '/api/v2/sync') {
        if (req.method === 'GET') {
          if (apiState.pullStatus === 304) { res.writeHead(304); res.end(); return; }
          send(apiState.pullStatus, apiState.pullBody || {}, { 'X-Moox-Version': String(apiState.pullVersion) });
          return;
        }
        if (req.method === 'POST') { send(200, { version: apiState.pushVersion }); return; }
      }
      if (u.pathname.startsWith('/dav')) {
        davState.requests.push({ method: req.method, path: u.pathname });
        if (req.method === 'MKCOL') {
          if (davState.mkcolMode === 'hang') return;   // 故意挂起：不响应 MKCOL
          if (davState.mkcolMode === 'err507') { send(507, {}); return; }
          send(u.pathname === '/dav' ? 201 : 405, {});
          return;
        }
        if (req.method === 'HEAD') { res.writeHead(200, { ETag: '"unit-etag"' }); res.end(); return; }
        if (req.method === 'PUT') { davState.putCount++; send(200, { ok: true }); return; }
        if (req.method === 'GET') { send(200, { format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: { updatedAt: 0 } }); return; }
      }
      send(404, { error: 'not found' });
    });
  });
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  server.keepAliveTimeout = 60000;
  const base = `http://127.0.0.1:${server.address().port}`;

  const common = await import('../../js/common.js');
  const sync = await import('../../js/sync.js');

  const switchToB = () => {
    storeData.kt_session = { uid: 'userB', token: 'tok-B', email: 'b@example.test' };
    storeData.mxAccountEpoch = (Number(storeData.mxAccountEpoch) || 0) + 1;
    storeData.mxLocalDataOwner = 'userB';
  };

  const reset = async () => {
    hooks.onCursorSet = null;
    hooks.onMergedSettingsSet = null;
    davState.mkcolMode = 'ok';
    davState.putCount = 0;
    davState.requests.length = 0;
    apiState.pullStatus = 200;
    apiState.pullVersion = 7;
    apiState.pushVersion = 6;
    apiState.pullBody = { format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: { updatedAt: 0 } };
    const all = await common.dbGetAll();
    if (all && all.length) await common.dbDeleteMany(all.map((x) => x._id));
    for (const k of Object.keys(storeData)) delete storeData[k];
    Object.assign(storeData, {
      settings: {
        accountServer: base,
        webdavUrl: base + '/dav/sub/backup.json',
        webdavUser: 'davuser',
        webdavPassword: '',
        mxLang: 'zh',
        accountAutoSync: 'off',
        lastSyncVersion: 0,
        rlDefaultFilter: 'all',
        updatedAt: 1000,
        settingsKeyAt: {},
      },
      mxListTombstones: {},
      mxRlTombstones: {},
      readlater: [],
      mxLocalDataOwner: 'userA',
      mxAccountEpoch: 0,
      mxAccountSyncCursors: { userA: 5 },
      kt_session: { uid: 'userA', token: 'tok-A', email: 'a@example.test' },
    });
  };

  const closeAllSockets = async () => {
    try { server.closeAllConnections?.(); } catch { /* 忽略 */ }
    for (const s of sockets) { try { s.destroy(); } catch { /* 忽略 */ } }
    await new Promise((r) => setTimeout(r, 100));
  };

  const runCheck = async (name, fn) => {
    try {
      await fn();
      checks.push({ name, pass: true });
    } catch (e) {
      checks.push({ name, pass: false, error: String((e && e.message) || e).slice(0, 500) });
    }
  };

  await runCheck('A-304 MKCOL 非 2xx 非 405（507）告警并中止 push 不再 PUT', async () => {
    await reset();
    davState.mkcolMode = 'err507';
    let err = null;
    try { await sync.webdavPush(); } catch (e) { err = e; }
    assert.ok(err, 'MKCOL 返回 507 时 webdavPush 必须抛错而非忽略继续');
    assert.equal(err.status, 507, '错误携带 HTTP 507 状态码');
    assert.equal(davState.putCount, 0, 'MKCOL 失败后不得继续 PUT 覆盖云端');
  });

  await runCheck('A-304 MKCOL 201 与 405 均视为就绪后 push 成功（正向对照）', async () => {
    await reset();
    davState.mkcolMode = 'ok';
    const res = await sync.webdavPush();
    assert.equal(res && res.pushed, true, 'MKCOL 201/405 后 push 成功');
    assert.equal(davState.requests.filter((x) => x.method === 'MKCOL').length, 2, '逐层发出 2 次 MKCOL');
    assert.equal(davState.putCount, 1, '随后正常 PUT 上传快照');
  });

  await runCheck('A-303 切号 guard 失效时 mergeSnapshot 异常不回滚覆盖 OWNER_KEY 与新清单', async () => {
    await reset();
    await common.dbPutMany([{ _id: 'L0', title: 'local-before', time: 10, updatedAt: 10, urls: [] }]);
    const guard = { epoch: sync.getSyncEpoch(), storageEpoch: 0, sessionKey: 'userA' };
    const nowMs = Date.now();
    hooks.onMergedSettingsSet = () => switchToB();
    const remote = {
      format: 'moox-sync/1', exportedAt: nowMs,
      lists: [{ _id: 'R1', title: 'remote-A', time: nowMs, updatedAt: nowMs, urls: [] }],
      readlater: [],
      settings: { rlDefaultFilter: 'unread', updatedAt: nowMs, settingsKeyAt: { rlDefaultFilter: nowMs } },
    };
    let thrown = null;
    try { await sync.mergeSnapshot(remote, guard); } catch (e) { thrown = e; }
    assert.ok(thrown && thrown.mxAccountSwitch === true, 'guard 失效触发切号异常进入 catch');
    assert.equal(storeData.mxLocalDataOwner, 'userB', '切号后旧流程不得把归属写回旧账号 A');
    const ids = (await common.dbGetAll()).map((x) => x._id);
    assert.ok(ids.includes('R1'), '切号后不得用旧快照清空/盖回数据库抹掉已合入数据');
  });

  await runCheck('A-303 无 guard 回滚同时还原 saveSettings 已写入的设置键', async () => {
    await reset();
    await common.dbPutMany([{ _id: 'L0', title: 'local-before', time: 10, updatedAt: 10, urls: [] }]);
    hooks.onMergedSettingsSet = () => simErr('simulated storage failure after settings persisted');
    const nowMs = Date.now();
    const remote = {
      format: 'moox-sync/1', exportedAt: nowMs,
      lists: [{ _id: 'R2', title: 'remote-A', time: nowMs, updatedAt: nowMs, urls: [] }],
      readlater: [],
      settings: { rlDefaultFilter: 'unread', updatedAt: nowMs, settingsKeyAt: { rlDefaultFilter: nowMs } },
    };
    let thrown = null;
    try { await sync.mergeSnapshot(remote); } catch (e) { thrown = e; }
    assert.ok(thrown && /simulated storage failure/.test(thrown.message || ''), 'mergeSnapshot 应抛出底层保存异常');
    const st = await common.storageGet({ settings: {} });
    assert.equal(st.settings.rlDefaultFilter, 'all', '回滚必须把已落库的 rlDefaultFilter 设置一并还原');
    const ids = (await common.dbGetAll()).map((x) => x._id);
    assert.ok(ids.includes('L0') && !ids.includes('R2'), '无 guard 时清单回滚兼容性保持');
  });

  await runCheck('A-305 accountPush 写 OWNER_KEY 前异步窗口切号被拦截', async () => {
    await reset();
    hooks.onCursorSet = () => switchToB();
    const res = await sync.accountPush({ manual: true });
    assert.equal(res && res.aborted, true, '切号窗口内返回 aborted 结果');
    assert.equal(res && res.pushed, false, '不得返回 pushed:true');
    assert.equal(storeData.mxLocalDataOwner, 'userB', '不得把 mxLocalDataOwner 写回旧账号 userA');
  });

  await runCheck('A-305 accountPull 304 分支写 OWNER_KEY 前异步窗口切号被拦截', async () => {
    await reset();
    apiState.pullStatus = 304;
    hooks.onCursorSet = () => switchToB();
    const res = await sync.accountPull({ manual: true });
    assert.equal(res && res.aborted, true, '304 窗口切号返回 aborted');
    assert.equal(res && res.unchanged, false, '返回 unchanged:false');
    assert.equal(storeData.mxLocalDataOwner, 'userB', '304 分支不得把归属写回旧账号');
  });

  await runCheck('A-305 accountPull 200 分支合并后写 OWNER_KEY 前窗口切号被拦截', async () => {
    await reset();
    apiState.pullStatus = 200;
    apiState.pullVersion = 7;
    hooks.onCursorSet = () => switchToB();
    const res = await sync.accountPull({ manual: true });
    assert.equal(res && res.aborted, true, '200 合并后窗口切号返回 aborted');
    assert.equal(res && res.postMerge, true, '返回 postMerge:true 形状一致');
    assert.equal(storeData.mxLocalDataOwner, 'userB', '200 分支不得把归属写回旧账号');
  });

  // 放最后：fixed 下 MKCOL 15s 超时 reject；base 下裸 fetch 永久挂起由 19s 竞速兜底并正常断言失败（exit 1）。
  await runCheck('A-304 MKCOL 挂起必须在有界时间内超时中止 push 且不继续 PUT', async () => {
    await reset();
    davState.mkcolMode = 'hang';
    let timer = null;
    let outcome = null;
    try {
      outcome = await Promise.race([
        sync.webdavPush().then(
          (value) => ({ kind: 'ok', value }),
          (error) => ({ kind: 'err', error }),
        ),
        new Promise((r) => { timer = setTimeout(() => r({ kind: 'harness-still-hanging' }), 19000); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      await closeAllSockets();
    }
    assert.equal(outcome.kind === 'harness-still-hanging', false, 'MKCOL 挂起时 push 在 19s 内仍无任何响应（无超时中止）');
    assert.equal(outcome.kind, 'err', 'MKCOL 超时必须让 webdavPush reject，而不是 resolve 成功');
    assert.equal(davState.putCount, 0, 'MKCOL 超时后不得继续 PUT');
  });

  let closeErr = null;
  try {
    server.close();
    await closeAllSockets();
    globalThis.fetch = nativeFetch;
  } catch (e) { closeErr = e; }
  if (closeErr) throw closeErr;

  const allPass = checks.length === 8 && checks.every((c) => c.pass);
  emitResult({ id: 'l1r-sync-unit', ledgerIds: ['A-303', 'A-304', 'A-305'], checks }, allPass, 1);
}

main().catch((e) => emitHarnessError(e));
