// sa-ext N-108 / N-121：跨 JS 上下文 saveSettings 并发合并 + 明文迁移写回 + LEGACY_TOP_KEYS 一次性迁移。
// 纯 Node 运行（node --test），用共享内存 storage 后端 + 最小内存 IndexedDB 支撑真实 WebCrypto AES-GCM 信封加解密，
// 通过 query string 加载两份独立的 js/common.js 模块实例（各自独立的 _settingsQueue 锁）模拟页面与 SW 两个上下文。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// ---------- 最小内存 IndexedDB（支持 common.js 密钥库 moox-secrets 与列表库 moox） ----------
function makeFakeIndexedDB() {
  const dbs = new Map();
  const mkReq = () => ({ result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null });

  class FakeDB {
    constructor(rec) { this._rec = rec; this.onversionchange = null; this.onclose = null; this.objectStoreNames = { contains: (n) => rec.stores.has(n) }; }
    close() {}
    transaction(storeName) {
      const rec = this._rec;
      const storeRec = rec.stores.get(storeName);
      if (!storeRec) throw new Error('no store ' + storeName);
      const tx = { error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0 };
      const doneOne = () => { tx._pending--; if (tx._pending <= 0) setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0); };
      const store = {
        get(key) {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { r.result = storeRec.rows.has(key) ? structuredClone(storeRec.rows.get(key)) : undefined; if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        getAll() {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { r.result = [...storeRec.rows.values()].map((v) => structuredClone(v)); if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        put(item) {
          const key = item[storeRec.keyPath];
          tx._pending++;
          queueMicrotask(() => { storeRec.rows.set(key, structuredClone(item)); doneOne(); });
          return mkReq();
        },
        add(item) {
          const key = item[storeRec.keyPath];
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => {
            if (storeRec.rows.has(key)) {
              r.error = { name: 'ConstraintError' };
              const ev = { preventDefault() {}, stopPropagation() {} };
              if (r.onerror) r.onerror(ev);
            } else storeRec.rows.set(key, item); // 保留 CryptoKey 非克隆引用（或原样存）
            doneOne();
          });
          return r;
        },
        delete(key) { tx._pending++; queueMicrotask(() => { storeRec.rows.delete(key); doneOne(); }); return mkReq(); },
        clear() { tx._pending++; queueMicrotask(() => { storeRec.rows.clear(); doneOne(); }); return mkReq(); },
        count() {
          const r = mkReq(); tx._pending++;
          queueMicrotask(() => { r.result = storeRec.rows.size; if (r.onsuccess) r.onsuccess({ target: r }); doneOne(); });
          return r;
        },
        createIndex() {},
      };
      tx.objectStore = () => store;
      return tx;
    }
  }

  return {
    async databases() { return [...dbs.keys()].map((name) => ({ name, version: 1 })); },
    open(name, version = 1) {
      const r = mkReq();
      setTimeout(() => {
        let rec = dbs.get(name);
        const isNew = !rec;
        const oldVersion = rec ? rec.version : 0;
        if (rec && rec.version > version) { r.error = { name: 'VersionError' }; if (r.onerror) r.onerror({ target: r }); return; }
        if (!rec) { rec = { version, stores: new Map() }; dbs.set(name, rec); }
        rec.version = version;
        const db = new FakeDB(rec);
        r.result = db;
        if (isNew || version > oldVersion) {
          if (r.onupgradeneeded) {
            // onupgradeneeded 里同步 createObjectStore
            db.createObjectStore = (sname, opts = {}) => { rec.stores.set(sname, { keyPath: opts.keyPath || 'id', rows: new Map() }); return {}; };
            r.onupgradeneeded({ target: r, result: db });
            delete db.createObjectStore;
          }
        }
        if (r.onsuccess) r.onsuccess({ target: r });
      }, 0);
      return r;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSharedChrome(initial = {}) {
  const data = structuredClone(initial);
  const listeners = [];
  const local = {
    _data: data,
    async get(query) {
      await Promise.resolve();
      const cp = (v) => (v === undefined ? v : structuredClone(v));
      if (query == null) return cp(data);
      if (typeof query === 'string') return { [query]: cp(data[query]) };
      if (Array.isArray(query)) { const o = {}; for (const k of query) if (data[k] !== undefined) o[k] = cp(data[k]); return o; }
      const out = {};
      for (const [k, def] of Object.entries(query)) out[k] = Object.prototype.hasOwnProperty.call(data, k) ? cp(data[k]) : cp(def);
      return out;
    },
    async set(obj) {
      await Promise.resolve();
      const changes = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined) continue;
        const old = data[k];
        data[k] = structuredClone(v);
        changes[k] = { oldValue: old, newValue: data[k] };
      }
      for (const fn of [...listeners]) queueMicrotask(() => fn(changes, 'local'));
    },
    async remove(keys) {
      await Promise.resolve();
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) delete data[k];
    },
  };
  return {
    chrome: {
      runtime: { getManifest: () => ({}), getURL: (p) => 'chrome-extension://test/' + p, sendMessage: (_m, cb) => cb && cb({}), lastError: null },
      storage: { local, onChanged: { addListener(fn) { listeners.push(fn); }, removeListener() {} } },
    },
    data,
  };
}

const storeBox = makeSharedChrome({
  settings: { mxLang: 'zh' },
  startupLaunch: 'none',
  browserAction: 'show-lists',
  showFavicon: 'default',   // 顶层旧值；settings 内已有 settingsKeyAt 戳的 showFavicon='reject' 应优先保留 settings 值
});
storeBox.data.settings = { mxLang: 'zh', showFavicon: 'reject', settingsKeyAt: { showFavicon: Date.now() } };
globalThis.chrome = storeBox.chrome;
globalThis.indexedDB = makeFakeIndexedDB();
// 同源跨上下文 Web Locks 测试替身（Node 无 navigator.locks；Chrome 扩展页与 SW 原生具备）
const _lockQueues = new Map();
const sharedLocks = {
  request(name, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const prev = _lockQueues.get(name) || Promise.resolve();
    const next = prev.then(() => cb({ name, mode: (opts && opts.mode) || 'exclusive' }), () => cb({ name }));
    _lockQueues.set(name, next.catch(() => {}));
    return next;
  },
};
try { Object.defineProperty(globalThis, 'navigator', { value: { locks: sharedLocks }, configurable: true }); }
catch { globalThis.navigator.locks = sharedLocks; }
if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = crypto.webcrypto;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('chrome-extension://')) return { ok: false, status: 404, json: async () => ({}) };
  return realFetch(url, opts);
};

// 两份独立模块实例 = 两个独立 JS 上下文（各自 _settingsQueue、_legacyMigratedPromise）
const ctxA = await import('../../js/common.js?sa-ext-ctx=A');
const ctxB = await import('../../js/common.js?sa-ext-ctx=B');

test('N-121 LEGACY_TOP_KEYS：一次性迁移进 settings、settings 有修改戳的键优先保留、顶层键删除且后续不再覆盖', async () => {
  const s = await ctxA.getSettings();
  assert.equal(s.startupLaunch, 'none', '顶层 startupLaunch 迁入 getSettings 结果');
  assert.equal(s.browserAction, 'show-lists');
  assert.equal(s.showFavicon, 'reject', 'settings 内有 settingsKeyAt 修改戳的键不被顶层旧值覆盖');
  for (const k of ctxA.LEGACY_TOP_KEYS) assert.equal(k in storeBox.data, false, `顶层键 ${k} 已删除`);
  assert.equal(storeBox.data.mxLegacyTopKeysMigratedV1, true);
  assert.equal(storeBox.data.settings.startupLaunch, 'none', 'settings 对象内已持久化迁移值');

  // 迁移后 saveSettings 允许把这 10 个键保存在 settings 内（不再 delete）
  await ctxB.saveSettings({ colorTheme: 'dark-n1' });
  assert.equal(storeBox.data.settings.colorTheme, 'dark-n1');
  assert.equal('colorTheme' in storeBox.data, false, '不写回 storage 顶层');

  // 迁移完成后即使外部再塞同名顶层脏值，getSettings 也绝不从顶层覆盖 settings
  storeBox.data.startupLaunch = 'dirty-top-should-be-ignored';
  const s2 = await ctxB.getSettings();
  assert.equal(s2.startupLaunch, 'none', 'getSettings 不再读取顶层旧键覆盖 settings');
  delete storeBox.data.startupLaunch;
});

test('N-108 saveSettings：双上下文并发 ≥300 轮不相交键压测 + 加密凭据信封不丢不二次加密', async () => {
  const ROUNDS = 320;
  for (let i = 0; i < ROUNDS; i += 16) {
    const batch = [];
    for (let j = i; j < Math.min(ROUNDS, i + 16); j++) {
      batch.push(ctxA.saveSettings({ [`mxTestA_${j}`]: `va-${j}` }));
      batch.push(ctxB.saveSettings({ [`mxTestB_${j}`]: `vb-${j}` }));
    }
    await Promise.all(batch);
  }
  const raw = storeBox.data.settings || {};
  for (let j = 0; j < ROUNDS; j++) {
    assert.equal(raw[`mxTestA_${j}`], `va-${j}`, `丢失 A_${j} 键`);
    assert.equal(raw[`mxTestB_${j}`], `vb-${j}`, `丢失 B_${j} 键`);
  }
  // 测试结束后清理测试键，避免膨胀（逐个删除会串行，直接保留不影响后续测试）
  await Promise.all([ctxA.saveSettings({ webdavPassword: 'my-dav-pw-123' }), ctxB.saveSettings({ aiTemperature: 0.42 })]);
  assert.equal(storeBox.data.settings.aiTemperature, 0.42);
  const env = storeBox.data.settings.webdavPassword;
  assert.ok(String(env).startsWith('enc:v1:'), 'webdavPassword 已加密落盘');
  // 再跨上下文保存别的键：密文信封原样保留，不能被当明文二次加密或冲掉
  await ctxB.saveSettings({ mxLang: 'en' });
  assert.equal(await ctxB.decryptSecret(storeBox.data.settings.webdavPassword), 'my-dav-pw-123', '并发其它键写入后凭据仍解出同一明文');
  assert.equal(await ctxA.decryptSecret(storeBox.data.settings.webdavPassword), 'my-dav-pw-123', '信封仍可解出原明文（未二次加密）');
  assert.equal(storeBox.data.settings.aiTemperature, 0.42, '密码保存未冲掉上下文 B 刚写入的键');
});

test('N-108 明文迁移写回：基于锁内最新 raw 仅加密明文字段，不冲掉并发写入的新键、不丢坏密文信封', async () => {
  const badEnv = await ctxA.encryptSecret('will-be-tampered');
  const badTampered = badEnv.slice(0, -2) + 'AA';
  let injected = false;
  let releaseFirstRead;
  const firstReadGate = new Promise((r) => { releaseFirstRead = r; });
  let markFirstReadDone;
  const firstReadDone = new Promise((r) => { markFirstReadDone = r; });
  const origGet = storeBox.chrome.storage.local.get;
  // getSettings 首次读（锁外）返回后暂停返回，让上下文 B 完成一次并发 saveSettings，再让 A 进入迁移临界区
  storeBox.chrome.storage.local.get = async (q) => {
    const res = await origGet(q);
    if (!injected && q && q.settings && typeof q.settings === 'object' && 'aiApiKey' in q.settings && Array.isArray(q.settings.aiProviderList)) {
      injected = true;
      markFirstReadDone();
      await firstReadGate;
    }
    return res;
  };
  storeBox.data.settings = Object.assign({}, storeBox.data.settings, {
    aiApiKey: badTampered,
    aiProviderList: [
      { id: 'bad', name: 'B', apiKey: badTampered },
      { id: 'plain1', name: 'P1', apiKey: 'plain-list-secret' },
    ],
  });
  const pGet = ctxA.getSettings();
  await firstReadDone;
  await ctxB.saveSettings({ concurrentKeyDuringMigration: 'KEEP_ME' });
  releaseFirstRead();
  const got = await pGet;
  storeBox.chrome.storage.local.get = origGet;
  assert.ok(injected, '已触发并发交错注入');
  const afterRaw = storeBox.data.settings;
  assert.equal(afterRaw.concurrentKeyDuringMigration, 'KEEP_ME', '迁移写回基于最新 raw 未覆盖并发键');
  assert.equal(afterRaw.aiApiKey, badTampered, '解密失败信封未被空串覆盖');
  assert.equal(afterRaw.aiProviderList.find((x) => x.id === 'bad').apiKey, badTampered);
  const p1Enc = afterRaw.aiProviderList.find((x) => x.id === 'plain1').apiKey;
  assert.ok(String(p1Enc).startsWith('enc:v1:'), '明文凭据已迁移为密文信封');
  assert.equal(await ctxB.decryptSecret(p1Enc), 'plain-list-secret');
  assert.equal('_undecrypted' in afterRaw, false, '_undecrypted 绝不写入 storage');
  assert.equal(got.aiApiKey, '', '返回给调用方的解密失败字段仍是空串内存态');
});
