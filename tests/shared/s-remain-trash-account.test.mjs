// G3 remain (A-202 / A-214 / A-210) unit checks for js/sw/trash.js and js/account.js.
// Runs via `node --test` (cwd may be server/): all paths resolve from import.meta.url.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const trashSrc = fs.readFileSync(new URL('../../js/sw/trash.js', import.meta.url), 'utf8');
const accountSrc = fs.readFileSync(new URL('../../js/account.js', import.meta.url), 'utf8');

// ---------- Minimal in-memory IndexedDB (trash store items keyPath _id + main lists) ----------
function makeFakeIndexedDB() {
  const dbs = new Map();
  const mkReq = () => ({ result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null });

  class FakeDB {
    constructor(rec) {
      this._rec = rec;
      this.name = rec.name;
      this.onversionchange = null;
      this.objectStoreNames = { contains: (n) => rec.stores.has(n) };
    }
    close() {}
    createObjectStore(sname, opts = {}) {
      this._rec.stores.set(sname, { keyPath: opts.keyPath || 'id', rows: new Map() });
      return {};
    }
    transaction(storeName, mode = 'readonly') {
      const storeRec = this._rec.stores.get(storeName);
      if (!storeRec) throw new Error('no store ' + storeName);
      const tx = { error: null, mode, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false };
      const finish = () => {
        if (tx._finished) return;
        tx._finished = true;
        if (mode === 'readwrite' && globalThis.__unitTrashAbort) {
          const err = new Error('unit-test forced trash tx abort');
          tx.error = err;
          for (const row of tx._deletes || []) storeRec.rows.set(row[0], row[1]);
          if (tx.onabort) tx.onabort({ target: tx });
          return;
        }
        if (tx.oncomplete) tx.oncomplete({ target: tx });
      };
      const doneOne = () => {
        tx._pending--;
        if (tx._pending <= 0) setTimeout(finish, 0);
      };
      const store = {
        getAll() {
          const r = mkReq(); tx._pending++;
          setTimeout(() => {
            r.result = [...storeRec.rows.values()].map((v) => structuredClone(v));
            if (r.onsuccess) r.onsuccess({ target: r });
            doneOne();
          }, 0);
          return r;
        },
        put(item) {
          tx._pending++;
          setTimeout(() => {
            storeRec.rows.set(item[storeRec.keyPath], structuredClone(item));
            doneOne();
          }, 0);
          return mkReq();
        },
        delete(key) {
          tx._pending++;
          const prev = storeRec.rows.get(key);
          (tx._deletes || (tx._deletes = [])).push([key, prev]);
          setTimeout(() => {
            storeRec.rows.delete(key);
            doneOne();
          }, 0);
          return mkReq();
        },
        createIndex() {},
      };
      tx.objectStore = () => store;
      tx.abort = () => {
        tx._finished = true;
        const err = new Error('unit-test tx aborted');
        tx.error = err;
        if (tx.onabort) setTimeout(() => tx.onabort({ target: tx }), 0);
      };
      return tx;
    }
  }

  return {
    open(name, version = 1) {
      const r = mkReq();
      setTimeout(() => {
        let rec = dbs.get(name);
        const isNew = !rec;
        if (!rec) { rec = { name, version, stores: new Map() }; dbs.set(name, rec); }
        const db = new FakeDB(rec);
        r.result = db;
        if (isNew && r.onupgradeneeded) r.onupgradeneeded({ target: r, result: db });
        if (r.onsuccess) r.onsuccess({ target: r });
      }, 0);
      return r;
    },
    _dbs: dbs,
  };
}

function makeFakeChrome(initial = {}) {
  const data = structuredClone(initial);
  const listeners = [];
  const local = {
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
      for (const k of (Array.isArray(keys) ? keys : [keys])) delete data[k];
    },
  };
  return {
    chrome: {
      runtime: { getManifest: () => ({}), getURL: (p) => 'chrome-extension://unit-test/' + p, sendMessage: (_m, cb) => cb && cb({}), lastError: null },
      storage: { local, onChanged: { addListener(fn) { listeners.push(fn); }, removeListener() {} } },
    },
    data,
  };
}

const shared = makeFakeChrome({ settings: { mxLang: 'zh', trashAutoPurgeDays: 30 }, mxListTombstones: {} });
globalThis.chrome = shared.chrome;
globalThis.indexedDB = makeFakeIndexedDB();
if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = crypto.webcrypto;
try { Object.defineProperty(globalThis, 'navigator', { value: { locks: { request: (_n, _o, cb) => cb({}) } }, configurable: true }); } catch { /* ignore */ }
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('chrome-extension://')) return { ok: false, status: 404, json: async () => ({}) };
  return realFetch(url, opts);
};

const common = await import('../../js/common.js');
const trash = await import('../../js/sw/trash.js');

const getTrashRows = () => {
  const rec = globalThis.indexedDB._dbs.get('moox-trash');
  return rec && rec.stores.has('items') ? [...rec.stores.get('items').rows.values()] : [];
};

test('G3 A-214/A-210 static invariants: no console.log/debugger/TODO, OTP catch attached, lock recheck present', () => {
  for (const [name, src] of [['trash.js', trashSrc], ['account.js', accountSrc]]) {
    assert.equal(/console\.log\(/.test(src), false, name + ' must not contain console.log(');
    assert.equal(/\b(TODO|FIXME|HACK|XXX)\b/.test(src), false, name + ' must not contain TODO/FIXME/HACK/XXX');
    assert.equal(/debugger\s*;/.test(src), false, name + ' must not contain debugger;');
  }
  const otpIdx = accountSrc.indexOf("sendMsg('auth.signInOtp'");
  assert.ok(otpIdx > 0, 'OTP sign-in call found');
  const slice = accountSrc.slice(otpIdx, otpIdx + 220);
  assert.match(slice, /\)\)\.catch\(/, 'OTP login busy/tryCall chain attaches .catch to consume tryCall rethrow');

  const lockIdx = trashSrc.indexOf('return await withListTombstones(');
  const writeIdx = trashSrc.indexOf('await storageSet({ mxListTombstones: nextTombs })', lockIdx);
  const lockBody = trashSrc.slice(lockIdx, writeIdx);
  assert.match(lockBody, /readTrashRows\(db\)/, 'purge re-reads fresh trash rows inside tombstone lock');
  assert.match(lockBody, /stillExpired/, 'purge filters candidates inside lock before writing tombstones');
  assert.match(trashSrc, /console\.info\('\[trash-purge\]/, 'purge uses console.info');
});

test('G3 A-202 purgeExpiredTrash: concurrent restore between snapshot and lock is not tombstoned; real expired still purged', async () => {
  await common.saveSettings({ trashAutoPurgeDays: 30 });
  const old = Date.now() - 40 * 86400000;
  // Put seed rows directly into fake IDB trash store via helper transaction.
  const seedDb = await new Promise((res) => { const r = indexedDB.open('moox-trash', 1); r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: '_id' }); }; r.onsuccess = () => res(r.result); });
  await new Promise((res, rej) => {
    const tx = seedDb.transaction('items', 'readwrite');
    const s = tx.objectStore('items');
    for (const id of ['unit-test-race-1', 'unit-test-race-2', 'unit-test-keep', 'unit-test-fresh']) {
      s.put({ _id: id, data: { _id: id, title: id }, trashedAt: id === 'unit-test-fresh' ? Date.now() : old });
    }
    tx.oncomplete = res;
    tx.onerror = () => rej(tx.error);
  });
  seedDb.close();
  await chrome.storage.local.set({
    mxListTombstones: {
      'unit-test-race-1': old, 'unit-test-race-2': old, 'unit-test-keep': old, 'unit-test-pre': 777,
    },
  });

  // Hold the tombstone lock first, so purge runs all its outside-lock reads (expired rows +
  // beforeTombs) and blocks on lock acquisition. Then a concurrent restore in a separate JS
  // context (independent lock queue) touches main DB, removes row 1 and clears tombs 1 & 2.
  const origGet = chrome.storage.local.get.bind(chrome.storage.local);
  let tombGets = 0;
  chrome.storage.local.get = async (q) => {
    const r = await origGet(q);
    if (q && typeof q === 'object' && Object.prototype.hasOwnProperty.call(q, 'mxListTombstones')) tombGets++;
    return r;
  };
  let releaseLockSignal;
  const lockHeld = new Promise((r) => { releaseLockSignal = r; });
  let out;
  try {
    const holder = trash.withListTombstones(() => lockHeld);
    const pPurge = trash.purgeExpiredTrash();
    for (let i = 0; i < 100 && tombGets < 1; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(tombGets, 1, 'purge finished outside-lock tomb read and is waiting on held lock');

    const cur = (await origGet({ mxListTombstones: {} })).mxListTombstones;
    delete cur['unit-test-race-1'];
    delete cur['unit-test-race-2'];
    await chrome.storage.local.set({ mxListTombstones: cur });
    const rec = globalThis.indexedDB._dbs.get('moox-trash').stores.get('items');
    rec.rows.delete('unit-test-race-1');

    releaseLockSignal();
    await holder;
    out = await pPurge;
  } finally {
    chrome.storage.local.get = origGet;
    releaseLockSignal();
  }
  const afterTombs = (await origGet({ mxListTombstones: {} })).mxListTombstones;
  const leftIds = getTrashRows().map((r) => String(r._id)).sort();

  assert.equal(out.error, undefined, 'purge succeeded without error');
  assert.equal(out.purged, 1, 'only un-restored expired item purged');
  assert.equal('unit-test-race-1' in afterTombs, false, 'restored item not re-tombstoned');
  assert.equal('unit-test-race-2' in afterTombs, false, 'item with cleared tombstone not re-tombstoned');
  assert.ok(afterTombs['unit-test-keep'] > Date.now() - 60000, 'still-expired item got deletion tombstone');
  assert.equal(afterTombs['unit-test-pre'], 777, 'unrelated tombstone preserved');
  assert.deepEqual(leftIds, ['unit-test-fresh', 'unit-test-race-2'], 'only non-purged rows remain in trash');
});

test('G3 A-121 regression: IDB delete failure rolls back tombstones and keeps rows', async () => {
  await common.saveSettings({ trashAutoPurgeDays: 30 });
  const old = Date.now() - 40 * 86400000;
  const db = await new Promise((res) => { const r = indexedDB.open('moox-trash', 1); r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: '_id' }); }; r.onsuccess = () => res(r.result); });
  await new Promise((res) => {
    const tx = db.transaction('items', 'readwrite');
    tx.objectStore('items').put({ _id: 'unit-test-rollback', data: {}, trashedAt: old });
    tx.oncomplete = res;
  });
  globalThis.__unitTrashAbort = true;
  try {
    const r = await trash.purgeExpiredTrash();
    assert.equal(r.purged, 0);
    assert.ok(r.error, 'rollback returns error');
  } finally {
    globalThis.__unitTrashAbort = false;
  }
  const tombs = (await chrome.storage.local.get({ mxListTombstones: {} })).mxListTombstones;
  assert.equal('unit-test-rollback' in tombs, false, 'rolled-back tomb not left in storage');
  assert.ok(getTrashRows().some((r) => r._id === 'unit-test-rollback'), 'row retained after aborted tx');
});
