// L1 外部修复批次纯 Node 单元探针（A-302 / A-314）。
// 真实 import js/common.js 并调用 addReadLater / normalizeUrl / saveSettings / encryptSecret。
// exit 0 = 全部通过；exit 1 = 产品断言失败；exit 2 = 环境/模块加载级异常。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { emitResult, emitHarnessError } from '../ci/remain-lib.mjs';

function makeFakeIndexedDB() {
  const dbs = new Map();
  const mkReq = () => ({ result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null });
  class FakeDB {
    constructor(rec) {
      this._rec = rec;
      this.onversionchange = null;
      this.onclose = null;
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
        keyPath: storeRec.keyPath,
        autoIncrement: storeRec.autoIncrement,
        indexNames: [...storeRec.indexes.keys()],
        index(n) { const def = storeRec.indexes.get(n); return { keyPath: def.keyPath, unique: !!def.unique, multiEntry: !!def.multiEntry }; },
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
              const ev = { target: r, preventDefault() {}, stopPropagation() {} };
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
  const u = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (u.startsWith('chrome-extension://')) return Promise.resolve(new Response('', { status: 404 }));
  return nativeFetch(input, init);
};

const checks = [];
const runCheck = async (name, fn) => {
  try {
    await fn();
    checks.push({ name, pass: true });
  } catch (e) {
    checks.push({ name, pass: false, error: String((e && e.message) || e).slice(0, 600) });
  }
};

const tamper = (s) => {
  const str = String(s || '');
  const i = Math.floor(str.length / 2);
  return str.slice(0, i) + (str[i] === 'A' ? 'B' : 'A') + str.slice(i + 1);
};

let cm = null;
let fatal = null;
let allPass = false;
try {
  cm = await import('../../js/common.js');
} catch (e) {
  fatal = e;
}

if (cm) {
  await runCheck('A-302 addReadLater 入库保留原始 URL（含 hash 路由、fromDate/refId 与原始查询串）', async () => {
    storeData.readlater = [];
    const rawUrl = 'https://ex.test/spa?fromDate=2026&refId=42&utm_source=x#/article/123';
    const r = await cm.addReadLater({ url: rawUrl, title: 'SPA 文章' });
    assert.equal(r.invalid, undefined, '合法 http URL 不应判 invalid');
    assert.equal(r.duplicated, false, '首次入库非重复');
    assert.ok(r.entry && typeof r.entry.id === 'string', '返回 entry');
    assert.equal(r.entry.url, rawUrl, 'entry.url 必须原样保存 rawUrl 而非归一化结果');
    const saved = await cm.getReadLater();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].url, rawUrl, 'storage 落盘的 readlater[0].url 原样保留');
  });

  await runCheck('A-302 去重仍按归一化 URL 比较（utm/hash 差异判重，非追踪参数不同判不重复）', async () => {
    storeData.readlater = [];
    const u1 = 'https://ex.test/article?utm_source=one#/part/1';
    const u2 = 'https://ex.test/article?utm_source=two#/part/2';
    const r1 = await cm.addReadLater({ url: u1, title: 'U1' });
    const r2 = await cm.addReadLater({ url: u2, title: 'U2' });
    assert.equal(r1.duplicated, false);
    assert.equal(r2.duplicated, true, '仅 utm_source 与 hash 不同应判重');
    const r3 = await cm.addReadLater({ url: 'https://ex.test/article?fromDate=2026&utm_source=two', title: 'U3' });
    assert.equal(r3.duplicated, false, '非追踪参数 fromDate 不同不应误判重复');
  });

  await runCheck('A-302 normalizeUrl 剥除 from/ref/si/utm_ 但保留 fromDate/refId', () => {
    const n = cm.normalizeUrl('https://ex.test/a?from=1&fromDate=2&ref=9&refId=7&utm_medium=m&si=abc&spm_id=x');
    const u = new URL(n);
    assert.equal(u.searchParams.has('from'), false, 'from 追踪参数应剥除');
    assert.equal(u.searchParams.has('ref'), false, 'ref 追踪参数应剥除');
    assert.equal(u.searchParams.has('si'), false, 'si 应剥除');
    assert.equal(u.searchParams.has('utm_medium'), false, 'utm_ 家族应剥除');
    assert.equal(u.searchParams.has('spm_id'), false, 'spm 家族前缀保留');
    assert.equal(u.searchParams.get('fromDate'), '2', 'fromDate 业务参数不得被 from 前缀误删');
    assert.equal(u.searchParams.get('refId'), '7', 'refId 业务参数不得被 ref 前缀误删');
  });

  await runCheck('A-314 仅 patch 无关设置（theme 等）时列表坏信封仍回填防丢（F-04/N-04 契约）', async () => {
    const env1 = await cm.encryptSecret('provider-secret-original');
    const env2 = await cm.encryptSecret('mcp-token-original');
    const badP = tamper(env1);
    const badM = tamper(env2);
    storeData.settings = {
      mxLang: 'zh',
      aiProviderList: [{ id: 'p1', name: 'P', apiKey: badP }],
      aiMcpServers: [{ id: 'm1', url: 'https://m.test', token: badM }],
    };
    await cm.saveSettings({ mxTheme: 'dark' });
    const raw = storeData.settings || {};
    assert.equal(raw.aiProviderList?.find((x) => x.id === 'p1')?.apiKey, badP, '无关设置保存不得冲掉坏信封 provider apiKey');
    assert.equal(raw.aiMcpServers?.find((x) => x.id === 'm1')?.token, badM, '无关设置保存不得冲掉坏信封 mcp token');
    assert.equal(Object.prototype.hasOwnProperty.call(raw, '_undecrypted'), false, '_undecrypted 不落盘');
  });

  await runCheck('A-314 patch 列表项显式携带 apiKey:"" / token:"" 时清空生效、不被坏信封回填覆盖', async () => {
    const badP = storeData.settings?.aiProviderList?.find((x) => x.id === 'p1')?.apiKey;
    const badM = storeData.settings?.aiMcpServers?.find((x) => x.id === 'm1')?.token;
    assert.ok(String(badP || '').startsWith('enc:v1:'), '前置条件：p1 坏信封仍在 storage');
    assert.ok(String(badM || '').startsWith('enc:v1:'), '前置条件：m1 坏 token 信封仍在 storage');
    await cm.saveSettings({
      aiProviderList: [{ id: 'p1', name: 'P', apiKey: '' }],
      aiMcpServers: [{ id: 'm1', url: 'https://m.test', token: '' }],
    });
    const raw = storeData.settings || {};
    assert.equal(raw.aiProviderList?.find((x) => x.id === 'p1')?.apiKey, '', '显式清空 apiKey 后不得回填旧坏信封');
    assert.equal(raw.aiMcpServers?.find((x) => x.id === 'm1')?.token, '', '显式清空 token 后不得回填旧坏信封');
  });

  await runCheck('A-314 patch 列表项未携带凭据字段时仍回填；显式传新值时正常加密更新', async () => {
    const env1 = await cm.encryptSecret('provider-secret-original');
    const badP = tamper(env1);
    storeData.settings = {
      mxLang: 'zh',
      aiProviderList: [{ id: 'p1', name: 'P', apiKey: badP }],
    };
    await cm.saveSettings({ aiProviderList: [{ id: 'p1', name: 'P2' }] });
    assert.equal(storeData.settings.aiProviderList[0].apiKey, badP, 'patch 项未携带 apiKey 字段时仍应回填旧坏信封');
    assert.equal(storeData.settings.aiProviderList[0].name, 'P2', '非凭据字段正常更新');
    await cm.saveSettings({ aiProviderList: [{ id: 'p1', name: 'P2', apiKey: 'brand-new-key' }] });
    const encNow = storeData.settings.aiProviderList[0].apiKey;
    assert.ok(String(encNow).startsWith('enc:v1:'), '新明文 key 加密落盘');
    assert.equal(await cm.decryptSecret(encNow), 'brand-new-key', '新 key 可解密还原');
  });
}

allPass = cm !== null && checks.length === 6 && checks.every((c) => c.pass);
if (fatal) emitHarnessError(fatal);
emitResult({ id: 'l1r-ext-unit', ledgerIds: ['A-302', 'A-314'], checks }, allPass, 1);
