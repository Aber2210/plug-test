// sa-ext N-102（扩展侧）/ N-121：账号游标隔离、owner 守卫、replaceLocal 无墓碑替换、epoch 换号竞态防线、RL 共享合并纯函数。
// 纯 Node 运行：真实 js/sync.js + js/auth.js + js/common.js，chrome.storage 与 IndexedDB 用共享内存替身，网络走可控延迟 global fetch mock。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mergeReadLaterSets } from '../../shared/sync-list-merge.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 最小内存 IndexedDB ----------
function makeFakeIndexedDB() {
  const dbs = new Map();
  const mkReq = () => ({ result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null });
  class FakeDB {
    constructor(rec) { this._rec = rec; this.objectStoreNames = { contains: (n) => rec.stores.has(n) }; }
    close() {}
    transaction(storeName) {
      const storeRec = this._rec.stores.get(storeName);
      if (!storeRec) throw new Error('no store ' + storeName);
      const tx = { error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0 };
      const doneOne = () => { tx._pending--; if (tx._pending <= 0) setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0); };
      const store = {
        get(key) { const r = mkReq(); tx._pending++; queueMicrotask(() => { r.result = storeRec.rows.has(key) ? structuredClone(storeRec.rows.get(key)) : undefined; r.onsuccess && r.onsuccess({ target: r }); doneOne(); }); return r; },
        getAll() { const r = mkReq(); tx._pending++; queueMicrotask(() => { r.result = [...storeRec.rows.values()].map((v) => structuredClone(v)); r.onsuccess && r.onsuccess({ target: r }); doneOne(); }); return r; },
        put(item) { const k = item[storeRec.keyPath]; tx._pending++; queueMicrotask(() => { storeRec.rows.set(k, structuredClone(item)); doneOne(); }); return mkReq(); },
        add(item) { const k = item[storeRec.keyPath]; const r = mkReq(); tx._pending++; queueMicrotask(() => { if (storeRec.rows.has(k)) { r.error = { name: 'ConstraintError' }; r.onerror && r.onerror({ preventDefault() {}, stopPropagation() {} }); } else storeRec.rows.set(k, item); doneOne(); }); return r; },
        delete(key) { tx._pending++; queueMicrotask(() => { storeRec.rows.delete(key); doneOne(); }); return mkReq(); },
        clear() { tx._pending++; queueMicrotask(() => { storeRec.rows.clear(); doneOne(); }); return mkReq(); },
        createIndex() {},
      };
      tx.objectStore = () => store;
      return tx;
    }
  }
  return {
    _dbs: dbs,
    async databases() { return [...dbs.keys()].map((name) => ({ name, version: 1 })); },
    open(name, version = 1) {
      const r = mkReq();
      setTimeout(() => {
        let rec = dbs.get(name);
        const isNew = !rec;
        if (rec && rec.version > version) { r.error = { name: 'VersionError' }; r.onerror && r.onerror({ target: r }); return; }
        if (!rec) { rec = { version, stores: new Map() }; dbs.set(name, rec); }
        rec.version = version;
        const db = new FakeDB(rec);
        r.result = db;
        if (isNew && r.onupgradeneeded) {
          db.createObjectStore = (sname, opts = {}) => { rec.stores.set(sname, { keyPath: opts.keyPath || 'id', rows: new Map() }); return {}; };
          r.onupgradeneeded({ target: r });
          delete db.createObjectStore;
        }
        r.onsuccess && r.onsuccess({ target: r });
      }, 0);
      return r;
    },
  };
}

const _lockQueues = new Map();
const sharedLocks = {
  request(name, opts, cb) {
    if (typeof opts === 'function') { cb = opts; }
    const prev = _lockQueues.get(name) || Promise.resolve();
    const next = prev.then(() => cb({ name }), () => cb({ name }));
    _lockQueues.set(name, next.catch(() => {}));
    return next;
  },
};
try { Object.defineProperty(globalThis, 'navigator', { value: { locks: sharedLocks }, configurable: true }); } catch { globalThis.navigator.locks = sharedLocks; }
if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = crypto.webcrypto;
globalThis.indexedDB = makeFakeIndexedDB();

const storeData = {};
const changeListeners = [];
const storageBackend = {
  async get(query) {
    await Promise.resolve();
    const cp = (v) => (v === undefined ? v : structuredClone(v));
    if (query == null) return cp(storeData);
    if (typeof query === 'string') return { [query]: cp(storeData[query]) };
    if (Array.isArray(query)) { const o = {}; for (const k of query) if (storeData[k] !== undefined) o[k] = cp(storeData[k]); return o; }
    const out = {};
    for (const [k, def] of Object.entries(query)) out[k] = Object.prototype.hasOwnProperty.call(storeData, k) ? cp(storeData[k]) : cp(def);
    return out;
  },
  async set(obj) {
    await Promise.resolve();
    const changes = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      const old = storeData[k];
      storeData[k] = structuredClone(v);
      changes[k] = { oldValue: old, newValue: storeData[k] };
    }
    for (const fn of [...changeListeners]) queueMicrotask(() => fn(changes, 'local'));
  },
  async remove(keys) {
    const arr = Array.isArray(keys) ? keys : [keys];
    const changes = {};
    for (const k of arr) { if (k in storeData) { changes[k] = { oldValue: storeData[k], newValue: undefined }; delete storeData[k]; } }
    for (const fn of [...changeListeners]) queueMicrotask(() => fn(changes, 'local'));
  },
};

globalThis.chrome = {
  runtime: { getManifest: () => ({}), getURL: (p) => 'chrome-extension://test/' + p, sendMessage: (_m, cb) => cb && cb({}), lastError: null },
  storage: { local: storageBackend, onChanged: { addListener(fn) { changeListeners.push(fn); }, removeListener() {} } },
};

// ---------- 可控 fetch mock ----------
let fetchImpl = async () => { throw new Error('unexpected fetch'); };
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('chrome-extension://')) return { status: 404, ok: false, headers: { get: () => null }, text: async () => '' };
  return fetchImpl(u, opts);
};
const mkHttpRes = (status, body, headers = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (k) => { const key = Object.keys(headers).find((hk) => hk.toLowerCase() === String(k).toLowerCase()); return key ? String(headers[key]) : null; } },
  text: async () => JSON.stringify(body ?? {}),
});
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

const common = await import('../../js/common.js?sa-ext-sync-test=1');
const sync = await import('../../js/sync.js?sa-ext-sync-test=1');

async function resetEnv({ settings = {}, owner = null, cursors = {}, session = null, lists = [], readlater = [] } = {}) {
  for (const k of Object.keys(storeData)) delete storeData[k];
  Object.assign(storeData, {
    settings: Object.assign({ accountServer: 'https://srv.test', mxLang: 'zh', lastSyncVersion: 0, accountAutoSync: 'off' }, settings),
    mxLocalDataOwner: owner,
    mxAccountSyncCursors: cursors,
    mxListTombstones: {},
    mxRlTombstones: {},
    readlater,
    mxAccountEpoch: 1000,
  });
  if (session) storeData.kt_session = session;
  await common.dbGetAll(); // 确保库与表已由 openDb 建好
  const existing = await common.dbGetAll();
  if (existing.length) await common.dbDeleteMany(existing.map((x) => x._id));
  if (lists.length) await common.dbPutMany(lists);
  await new Promise((r) => setTimeout(r, 5));
}

test('N-102 exportSnapshot 写 ownerId 且不导出 lastSyncVersion；mergeSnapshot 不用文件 version 覆盖本地游标', async () => {
  const nowTs = Date.now();
  await resetEnv({
    owner: 'A', session: { uid: 'A', email: 'a@x.test', token: 'tokA', mode: 'remote' },
    settings: { lastSyncVersion: 33, webdavPassword: 'dav-secret' },
    lists: [{ _id: 1, title: 'L1', time: 100, updatedAt: 100 }],
  });
  const snap = await sync.exportSnapshot();
  assert.equal(snap.ownerId, 'A');
  assert.equal(snap.format, 'moox-sync/1');
  assert.equal('lastSyncVersion' in snap.settings, false);
  assert.equal('lastSyncTime' in snap.settings, false);
  assert.equal(snap.settings.webdavPassword, '***', '凭据打码不外泄');

  await sync.mergeSnapshot({ format: 'moox-sync/1', version: 999, ownerId: 'OTHER-UID', exportedAt: nowTs, lists: [], readlater: [], settings: { updatedAt: 1 } });
  assert.equal(storeData.settings.lastSyncVersion, 33, 'mergeSnapshot 不写 settings.lastSyncVersion');
  assert.equal(await sync.getAccountCursor('A'), 33, '本机数据属于 A 时游标只从 owner=A 继承');
});

test('N-102 游标按 uid 隔离：owner=A 的 lastSyncVersion 绝不作为 B 的基准；A 的本地数据在 B 下不 push 不自动合并', async () => {
  await resetEnv({
    owner: 'A', settings: { lastSyncVersion: 42 }, cursors: {},
    session: { uid: 'B', email: 'b@x.test', token: 'tokB', mode: 'remote' },
    lists: [{ _id: 'a1', title: 'A-private-list', time: 10, updatedAt: 10 }],
  });
  assert.equal(await sync.getAccountCursor('B'), 0, 'B 游标初始 0，不继承 A 的 lastSyncVersion=42');
  assert.equal(await sync.getAccountCursor('A'), 42);

  const netCalls = [];
  fetchImpl = async (url, opts) => { netCalls.push({ url, method: opts.method || 'GET' }); return mkHttpRes(200, { version: 50 }, { 'X-Moox-Version': '50' }); };
  const manualPush = await sync.accountPush({ manual: true });
  assert.equal(manualPush.code, 'LOCAL_OWNER_MISMATCH');
  assert.equal(manualPush.conflict, true);
  assert.equal(manualPush.prevOwner, 'A');
  const manualSync = await sync.accountSync({ manual: true });
  assert.equal(manualSync.code, 'LOCAL_OWNER_MISMATCH');
  const autoSync = await sync.accountSync({ manual: false, source: 'sse' });
  assert.equal(autoSync.code, 'LOCAL_OWNER_MISMATCH');
  assert.equal(autoSync.skipped, true);
  assert.equal(netCalls.length, 0, '归属不匹配时自动与手动常规同步都不发任何云端 push/pull 请求');
  assert.deepEqual((await common.dbGetAll()).map((l) => l._id), ['a1'], '本机 A 数据未被覆盖或删除');
});

test('N-102 匿名本机数据：owner=null 手动同步绑定 owner；后台自动同步仅在显式开启 accountAutoSync 时绑定', async () => {
  await resetEnv({
    owner: null, settings: { accountAutoSync: 'off' },
    session: { uid: 'B', email: 'b@x.test', token: 'tokB', mode: 'remote' },
    lists: [{ _id: 'anon1', title: 'Anon', time: 10, updatedAt: 10 }],
  });
  const calls = [];
  fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (opts.method === 'POST') return mkHttpRes(200, { version: 5 });
    return mkHttpRes(200, { format: 'moox-sync/1', exportedAt: Date.now(), lists: [{ _id: 'cloudB', title: 'CB', time: 20, updatedAt: 20 }], readlater: [], settings: { updatedAt: 1 } }, { 'X-Moox-Version': '4' });
  };
  const autoRes = await sync.accountSync({ manual: false });
  assert.equal(autoRes.code, 'LOCAL_OWNER_UNBOUND');
  assert.equal(calls.length, 0, '未开启 accountAutoSync 的后台自动同步不上传匿名本地数据');

  const manualRes = await sync.accountSync({ manual: true });
  assert.equal(manualRes.pushed.pushed, true);
  assert.equal(storeData.mxLocalDataOwner, 'B');
  assert.equal(storeData.mxAccountSyncCursors.B, 5, '游标写入 mxAccountSyncCursors[B]');
  assert.equal(storeData.settings.lastSyncVersion, 5, 'settings.lastSyncVersion 同步镜像更新');
  assert.deepEqual((await common.dbGetAll()).map((l) => l._id).sort(), ['anon1', 'cloudB']);
});

test('N-102 epoch 防线：A 的慢 pull 在切换 B 会话后迟到返回，绝不写入 A 数据也不改游标', async () => {
  await resetEnv({
    owner: 'A', settings: { lastSyncVersion: 1 }, cursors: { A: 1 },
    session: { uid: 'A', email: 'a@x.test', token: 'tokA', mode: 'remote' },
    lists: [{ _id: 'keepA', title: 'A-local', time: 1, updatedAt: 1 }],
  });
  const gate = deferred();
  const started = deferred();
  fetchImpl = async (url, opts) => {
    if ((opts.method || 'GET') === 'GET' && url.endsWith('/api/v2/sync')) {
      started.resolve();
      await gate.promise;
      return mkHttpRes(200, { format: 'moox-sync/1', exportedAt: Date.now(), lists: [{ _id: 'A-POISON', title: 'A cloud list', time: 99, updatedAt: 99 }], readlater: [], settings: { updatedAt: 1 } }, { 'X-Moox-Version': '77' });
    }
    throw new Error('unexpected url ' + url);
  };
  const pPull = sync.accountPull({ manual: true });
  await started.promise;
  await new Promise((r) => setTimeout(r, 20));
  // 中途登 A 登 B（storage 变化触发 onChanged -> syncEpoch 递增 + mxAccountEpoch 递增）
  await storageBackend.set({ kt_session: { uid: 'B', email: 'b@x.test', token: 'tokB', mode: 'remote' }, mxAccountEpoch: 2000 });
  await new Promise((r) => setTimeout(r, 20));
  gate.resolve();
  const out = await pPull;
  assert.equal(out.aborted, true);
  assert.equal(out.code, 'ACCOUNT_SWITCHED');
  assert.deepEqual((await common.dbGetAll()).map((l) => l._id), ['keepA'], '迟到的 A pull 未污染当前本地库');
  assert.equal((await sync.getAccountCursor('A')) === 77, false, '未用迟到响应更新游标');

  // accountPush 迟到响应同样不写游标
  await resetEnv({
    owner: 'A', settings: { lastSyncVersion: 2 }, cursors: { A: 2 },
    session: { uid: 'A', email: 'a@x.test', token: 'tokA', mode: 'remote' },
    lists: [{ _id: 'keepA', title: 'A-local', time: 1, updatedAt: 1 }],
  });
  const pg = deferred(); const ps = deferred();
  fetchImpl = async (url, opts) => {
    if (opts.method === 'POST') { ps.resolve(); await pg.promise; return mkHttpRes(200, { version: 99 }); }
    throw new Error('unexpected fetch');
  };
  const pPush = sync.accountPush({ manual: true });
  await ps.promise;
  await storageBackend.set({ kt_session: { uid: 'B', email: 'b@x.test', token: 'tokB', mode: 'remote' }, mxAccountEpoch: 3000 });
  await new Promise((r) => setTimeout(r, 20));
  pg.resolve();
  const pOut = await pPush;
  assert.equal(pOut.code, 'ACCOUNT_SWITCHED');
  assert.equal(storeData.mxAccountSyncCursors.A, 2, 'A 游标未被迟到响应改写');
});

test('N-102 B 主动「以云端为准重置本机」：replaceLocal 直接按远端落库，A 清单不产生墓碑回推给 B', async () => {
  const t0 = Date.now();
  await resetEnv({
    owner: 'A', cursors: { A: 11 }, settings: { lastSyncVersion: 11 },
    session: { uid: 'B', email: 'b@x.test', token: 'tokB', mode: 'remote' },
    lists: [{ _id: 501, title: 'A-local-only', time: 10, updatedAt: 10 }, { _id: 777, title: 'A-old-copy', time: 10, updatedAt: 10 }],
    readlater: [{ id: 'aRl', url: 'https://a.example/', addedAt: 100 }],
  });
  storeData.mxListTombstones = { 499: t0 - 10000 }; // A 本地原有墓碑
  const seenHeaders = [];
  const seenUrls = [];
  let postedBody = null;
  fetchImpl = async (url, opts) => {
    seenHeaders.push(opts.headers || {});
    seenUrls.push(url);
    if (opts.method === 'POST') { postedBody = JSON.parse(opts.body); return mkHttpRes(200, { version: 10 }); }
    return mkHttpRes(200, {
      format: 'moox-sync/1', ownerId: 'B', exportedAt: t0,
      lists: [{ _id: 777, title: 'B-cloud-777', time: 50, updatedAt: 50 }],
      readlater: [{ id: 'bRl', url: 'https://b.example/', addedAt: 300, updatedAt: 400 }],
      settings: { updatedAt: t0, mxListTombstones: { 888: t0 - 5000 }, mxRlTombstones: { bDel: t0 - 5000 } },
    }, { 'X-Moox-Version': '9' });
  };
  const rep = await sync.pullAccountCloudReplace();
  assert.equal(rep.replaced, true);
  assert.equal(rep.cloudVersion, 9);
  const listsNow = await common.dbGetAll();
  assert.equal(listsNow.length, 1);
  assert.equal(listsNow[0].title, 'B-cloud-777');
  assert.deepEqual(storeData.mxListTombstones, { 888: t0 - 5000 }, '本机墓碑清空，仅保留远端带来的墓碑（A 的 501/499 不成墓碑）');
  assert.deepEqual(storeData.mxRlTombstones, { bDel: t0 - 5000 });
  assert.deepEqual(storeData.readlater.map((x) => x.id), ['bRl']);
  assert.equal(storeData.mxLocalDataOwner, 'B');
  assert.equal(storeData.mxAccountSyncCursors.B, 9);
  assert.equal(storeData.mxAccountSyncCursors.A, 11, 'A 的游标保留供登回 A 时继续使用');
  assert.equal(storeData.settings.lastSyncVersion, 9);
  assert.equal('If-Moox-Version' in seenHeaders[0], false, '重置拉取不带旧游标版本头，强制全量');

  const pushRes = await sync.accountPush({ manual: true });
  assert.equal(pushRes.pushed, true);
  assert.ok(seenUrls[1].includes('base_version=9'), '回推带 B 游标 base_version=9（非 A 的 11）：' + seenUrls[1]);
  assert.equal(postedBody.lists.length, 1);
  assert.equal(postedBody.lists[0]._id, 777);
  assert.equal('501' in postedBody.settings.mxListTombstones, false, '回推 B 快照中无 A 删除墓碑');
});

test('N-121 mergeReadLaterSets 共享纯函数：rlVer 规则、墓碑 t>=rlVer 抑制、validateUrl 注入与排序', () => {
  const t = 1000000000000;
  const local = [
    { id: '1', url: 'https://a/1', addedAt: t, updatedAt: t + 10, note: 'local-new' },
    { id: '2', url: 'https://a/2', addedAt: t, updatedAt: t },
  ];
  const remote = [
    { id: '1', url: 'https://a/1', addedAt: t, updatedAt: t + 5, note: 'remote-old' },
    { id: '2', url: 'https://a/2', addedAt: t, updatedAt: t + 50, note: 'remote-wins' },
    { id: '3', url: 'javascript:alert(1)', addedAt: t, updatedAt: t + 60 },
    { id: '4', url: 'https://a/4', addedAt: t, updatedAt: t },
  ];
  const res = mergeReadLaterSets(local, remote, {}, { 4: t }, { now: t + 1000, exportedAt: t + 900 });
  assert.deepEqual(res.items.map((x) => x.id).sort(), ['1', '2'], '墓碑 t>=rlVer 抑制远端 4 与 javascript URL 3');
  assert.equal(res.items.find((x) => x.id === '1').note, 'local-new', '平局/远端较旧保留本地项');
  assert.equal(res.items.find((x) => x.id === '2').note, 'remote-wins', '远端 updatedAt 更新胜出');
  assert.deepEqual(res.tombstones, { 4: t });
  assert.ok(res.items[0].updatedAt >= res.items[res.items.length - 1].updatedAt, '默认按 rlVer 倒序');
  const custom = mergeReadLaterSets([], [{ id: 'x', url: 'custom:1', addedAt: 5 }], {}, {}, { now: t, validateUrl: (r) => String(r.url).startsWith('custom:') });
  assert.equal(custom.items.length, 1, 'validateUrl 可注入端差异协议过滤');
});
