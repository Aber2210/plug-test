// Independent non-fixer confirmation probes for js/sync.js (A-303, A-304, A-305).
// Runs ONLY on GitHub Actions. Uses real js/sync.js + js/common.js with in-memory chrome.storage / IndexedDB
// and a local http.createServer on 127.0.0.1 ephemeral port. Writes cf21b-node-results.json and exits 0.
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';

process.on('unhandledRejection', (e) => {
  console.log('[cf21b-node] unhandledRejection caught:', String(e && (e.message || e)));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      this.onversionchange = null;
      this.onclose = null;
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
      const flush = () => {
        if (!tx._done && tx._pending <= 0) {
          tx._done = true;
          if (tx.oncomplete) tx.oncomplete({ target: tx });
        }
      };
      const makeStore = () => ({
        get(key) {
          const r = mkReq(); tx._pending++;
          setTimeout(() => { if (tx._done) return; r.result = storeRec.rows.get(key); if (r.onsuccess) r.onsuccess({ target: r }); tx._pending--; if (tx._pending <= 0) flush(); }, 0);
          return r;
        },
        getAll() {
          const r = mkReq(); tx._pending++;
          setTimeout(() => { if (tx._done) return; r.result = [...storeRec.rows.values()]; if (r.onsuccess) r.onsuccess({ target: r }); tx._pending--; if (tx._pending <= 0) flush(); }, 0);
          return r;
        },
        put(item) {
          const r = mkReq(); tx._pending++;
          setTimeout(() => {
            if (tx._done) return;
            storeRec.rows.set(item[storeRec.keyPath], structuredClone(item));
            r.result = item[storeRec.keyPath];
            if (r.onsuccess) r.onsuccess({ target: r });
            tx._pending--; if (tx._pending <= 0) flush();
          }, 0);
          return r;
        },
        add(item) {
          const r = mkReq(); tx._pending++;
          setTimeout(() => {
            if (tx._done) return;
            const k = item[storeRec.keyPath];
            if (storeRec.rows.has(k)) {
              r.error = { name: 'ConstraintError' };
              const ev = { preventDefault() {}, stopPropagation() {} };
              if (r.onerror) r.onerror(ev);
            } else {
              storeRec.rows.set(k, structuredClone(item)); r.result = k;
              if (r.onsuccess) r.onsuccess({ target: r });
            }
            tx._pending--; if (tx._pending <= 0) flush();
          }, 0);
          return r;
        },
        delete(key) {
          const r = mkReq(); tx._pending++;
          setTimeout(() => { if (tx._done) return; storeRec.rows.delete(key); if (r.onsuccess) r.onsuccess({ target: r }); tx._pending--; if (tx._pending <= 0) flush(); }, 0);
          return r;
        },
        clear() {
          const r = mkReq(); tx._pending++;
          setTimeout(() => { if (tx._done) return; storeRec.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); tx._pending--; if (tx._pending <= 0) flush(); }, 0);
          return r;
        },
        createIndex() {},
      });
      const store = makeStore();
      tx.objectStore = () => store;
      tx.abort = () => { if (!tx._done) { tx._done = true; if (tx.onabort) tx.onabort({ target: tx }); } };
      queueMicrotask(() => setTimeout(flush, 5));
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
        const oldVersion = rec ? rec.version : 0;
        if (rec && rec.version > version) { r.error = { name: 'VersionError' }; if (r.onerror) r.onerror({ target: r }); return; }
        if (!rec) { rec = { version, stores: new Map() }; dbs.set(name, rec); }
        rec.version = version;
        r.result = new FakeDB(rec);
        if ((isNew || version > oldVersion) && r.onupgradeneeded) r.onupgradeneeded({ target: r });
        if (r.onsuccess) r.onsuccess({ target: r });
      }, 0);
      return r;
    },
  };
}

const storeData = {};
const onChangedListeners = new Set();
const storageHooks = { beforeWrite: null }; // optional async (obj) => void

function fireOnChanged(changes) {
  for (const l of [...onChangedListeners]) {
    try { l(changes, 'local'); } catch { /* ignore */ }
  }
}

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
    if (storageHooks.beforeWrite) await storageHooks.beforeWrite(obj);
    const changes = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      const old = storeData[k];
      storeData[k] = structuredClone(v);
      if (JSON.stringify(old) !== JSON.stringify(v)) changes[k] = { oldValue: old, newValue: structuredClone(v) };
    }
    if (Object.keys(changes).length) fireOnChanged(changes);
  },
  async remove(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    const changes = {};
    for (const k of list) { if (k in storeData) { changes[k] = { oldValue: storeData[k] }; delete storeData[k]; } }
    if (Object.keys(changes).length) fireOnChanged(changes);
  },
};

if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = crypto.webcrypto;
globalThis.indexedDB = makeFakeIndexedDB();
try { Object.defineProperty(globalThis.navigator, 'locks', { value: undefined, configurable: true }); } catch { /* ignore */ }
globalThis.chrome = {
  runtime: { getManifest: () => ({}), getURL: (p) => 'chrome-extension://unit-test/' + p, lastError: null, onMessage: { addListener() {} } },
  storage: { local: storageBackend, onChanged: { addListener(fn) { onChangedListeners.add(fn); }, removeListener(fn) { onChangedListeners.delete(fn); } } },
};

const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (url.startsWith('chrome-extension://')) return Promise.resolve(new Response('', { status: 404 }));
  return nativeFetch(input, init);
};

const common = await import('../../js/common.js');
const sync = await import('../../js/sync.js');

const scenarios = [];
async function runScenario(id, ledgerId, fn) {
  const t0 = Date.now();
  storageHooks.beforeWrite = null;
  try {
    const r = await fn();
    scenarios.push({
      id, ledgerId, pass: Boolean(r.pass), harnessError: false,
      checks: r.checks || {}, detail: r.detail || {}, durationMs: Date.now() - t0,
    });
  } catch (e) {
    scenarios.push({
      id, ledgerId, pass: false, harnessError: true,
      checks: {}, detail: { exception: String(e && (e.stack || e.message || e)) }, durationMs: Date.now() - t0,
    });
  } finally {
    storageHooks.beforeWrite = null;
  }
}

async function clearDbLists() {
  const all = await common.dbGetAll();
  const ids = (all || []).map((x) => x && x._id).filter((v) => v !== undefined && v !== null);
  if (ids.length) await common.dbDeleteMany(ids);
}

async function resetLocal({ settingsPatch = {}, lists = [], rl = [], owner = null, session = null, cursors = {}, epoch = 0 } = {}) {
  await clearDbLists();
  if (lists.length) await common.dbPutMany(lists);
  for (const k of Object.keys(storeData)) delete storeData[k];
  Object.assign(storeData, {
    settings: Object.assign({
      accountServer: '',
      webdavUrl: '',
      webdavUser: 'u1',
      webdavPassword: 'pw1',
      mxLang: 'zh',
      accountAutoSync: 'off',
      updatedAt: Date.now() - 100000,
    }, settingsPatch),
    mxListTombstones: {},
    mxRlTombstones: {},
    readlater: rl,
    readlaterUpdatedAt: Date.now(),
    mxLocalDataOwner: owner,
    mxAccountSyncCursors: cursors,
    mxAccountEpoch: epoch,
  });
  if (session) storeData.kt_session = session;
}

const sessionA303 = { uid: 'userA303', token: 'tok-A303-plain', user: { id: 'userA303' } };
const sessionB303 = { uid: 'userB303', token: 'tok-B303-plain', user: { id: 'userB303' } };

// ---------------- A-303 ----------------
await runScenario('A303_main_guard_invalid_skips_rollback', 'A-303', async () => {
  const preList = { _id: 'L0-pre303', title: 'PRE_LIST_303', tabs: [], time: 1000, updatedAt: 1000 };
  const bNewList = { _id: 'Bnew-during-switch-303', title: 'USER_B_NEW_LIST_DURING_SWITCH', tabs: [], time: Date.now(), updatedAt: Date.now() };
  await resetLocal({
    lists: [preList],
    settingsPatch: { readerFontSize: 15 },
    owner: 'userA303',
    session: sessionA303,
    cursors: { userA303: 5 },
  });
  const guard = { epoch: sync.getSyncEpoch(), storageEpoch: 0, sessionKey: 'userA303' };
  const remote = {
    format: 'moox-sync/1', exportedAt: Date.now(),
    lists: [{ _id: 'Lremote-303', title: 'REMOTE_MERGED_LIST_303', tabs: [], time: 2000, updatedAt: Date.now() }],
    readlater: [],
    settings: { readerFontSize: 19, settingsKeyAt: { readerFontSize: Date.now() }, mxListTombstones: {}, mxRlTombstones: {} },
  };
  let switched = false;
  storageHooks.beforeWrite = async (obj) => {
    if (!switched && obj.settings && obj.settings.readerFontSize === 19) {
      switched = true;
      // Simulate concurrent account switch to B + user B writes a brand-new local list during the merge tail.
      storeData.kt_session = structuredClone(sessionB303);
      storeData.mxAccountEpoch = 11;
      storeData.mxLocalDataOwner = 'userB303';
      fireOnChanged({ kt_session: { newValue: sessionB303 }, mxAccountEpoch: { newValue: 11 } });
      await common.dbPutMany([bNewList]);
    }
  };
  let caught = null;
  try { await sync.mergeSnapshot(remote, guard); } catch (e) { caught = e; }
  const afterLists = await common.dbGetAll();
  const ids = (afterLists || []).map((x) => x._id).sort();
  const ownerNow = storeData.mxLocalDataOwner;
  const checks = {
    switchInjected: switched,
    threwAccountSwitch: Boolean(caught && (caught.mxAccountSwitch || caught.message === 'ACCOUNT_SWITCHED')),
    ownerNotRevertedToA: ownerNow === 'userB303',
    concurrentBListSurvived: ids.includes(bNewList._id),
    mergedRemoteListKept: ids.includes('Lremote-303'),
  };
  return { pass: Object.values(checks).every(Boolean), checks, detail: { ownerNow, dbIds: ids, caughtMsg: caught ? caught.message : null } };
});

await runScenario('A303_variant_guardless_error_restores_snap_and_settingsRaw', 'A-303', async () => {
  const preList = { _id: 'L0-pre303v', title: 'PRE_LIST_VARIANT', tabs: [], time: 1000, updatedAt: 1000 };
  const preRl = [{ id: 'rl-pre-303', url: 'https://pre.example/a', title: 'RL_PRE', addedAt: 1000, updatedAt: 1000 }];
  await resetLocal({
    lists: [preList],
    rl: preRl,
    settingsPatch: { readerFontSize: 15, rawCustomPref303: 'RAW_BEFORE_303' },
    owner: 'userA303',
    session: sessionA303,
    cursors: { userA303: 5 },
  });
  const rawSettingsBefore = structuredClone(storeData.settings);
  const remote = {
    format: 'moox-sync/1', exportedAt: Date.now(),
    lists: [{ _id: 'Lremote-should-rollback', title: 'TEMP_REMOTE', tabs: [], time: 2000, updatedAt: Date.now() }],
    readlater: [{ id: 'rl-temp-303', url: 'https://temp.example/b', title: 'RL_TEMP', addedAt: Date.now(), updatedAt: Date.now() }],
    settings: { readerFontSize: 21, settingsKeyAt: { readerFontSize: Date.now() }, mxListTombstones: {}, mxRlTombstones: {} },
  };
  let injected = false;
  storageHooks.beforeWrite = async (obj) => {
    // Throw AFTER raw settings have been replaced (write-through fault) so settingsRaw rollback is genuinely exercised.
    if (!injected && obj.settings && obj.settings.readerFontSize === 21) {
      injected = true;
      storeData.settings = structuredClone(obj.settings);
      throw new Error('SIMULATED_SETTINGS_WRITE_FAULT_303');
    }
  };
  let caught = null;
  try { await sync.mergeSnapshot(remote, null); } catch (e) { caught = e; }
  const afterLists = await common.dbGetAll();
  const ids = (afterLists || []).map((x) => x._id);
  const rlNow = await common.getReadLater();
  const settingsAfter = storeData.settings || {};
  const checks = {
    faultInjected: injected,
    threwFault: Boolean(caught && caught.message === 'SIMULATED_SETTINGS_WRITE_FAULT_303'),
    listsRestoredToBefore: ids.length === 1 && ids[0] === preList._id,
    rlRestoredToBefore: Array.isArray(rlNow) && rlNow.length === 1 && rlNow[0].id === preRl[0].id,
    settingsRawValueRestored: settingsAfter.readerFontSize === 15,
    settingsRawExtraKeyRestored: settingsAfter.rawCustomPref303 === 'RAW_BEFORE_303' && rawSettingsBefore.rawCustomPref303 === 'RAW_BEFORE_303',
  };
  return { pass: Object.values(checks).every(Boolean), checks, detail: { ids, rlIds: (rlNow || []).map((x) => x.id), settingsAfterReaderFontSize: settingsAfter.readerFontSize, rawMarker: settingsAfter.rawCustomPref303 ?? null } };
});

// ---------------- A-305 ----------------
function makeAccountServer(handlerFn) {
  const state = { puts: [], posts: [], gets: [], mkcols: [], sockets: new Set(), mode: 'ok' };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      handlerFn(req, res, body, state);
    });
  });
  server.on('connection', (s) => { state.sockets.add(s); s.on('close', () => state.sockets.delete(s)); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', async () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const close = async () => {
        for (const s of state.sockets) { try { s.destroy(); } catch { /* ignore */ } }
        server.closeAllConnections?.();
        await new Promise((r) => { try { server.close(() => r()); } catch { r(); } });
      };
      resolve({ origin, state, server, close });
    });
  });
}

const sessionA305 = { uid: 'userA305', token: 'tok-A305-plain', user: { id: 'userA305' } };
const sessionB305 = { uid: 'userB305', token: 'tok-B305-plain', user: { id: 'userB305' } };

function switchSessionToBInStorageB305() {
  storeData.kt_session = structuredClone(sessionB305);
  storeData.mxAccountEpoch = (storeData.mxAccountEpoch || 0) + 1;
  storeData.mxLocalDataOwner = 'userB305';
  fireOnChanged({ kt_session: { newValue: sessionB305 }, mxAccountEpoch: { newValue: storeData.mxAccountEpoch } });
}

await runScenario('A305_main_pull200_cursor_window_guard', 'A-305', async () => {
  const srv = await makeAccountServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/v2/sync')) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Moox-Version': '77' });
      res.end(JSON.stringify({ format: 'moox-sync/1', ownerId: 'userA305', exportedAt: Date.now(), lists: [], readlater: [], settings: {} }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  try {
    await resetLocal({
      settingsPatch: { accountServer: srv.origin }, owner: null, session: sessionA305, cursors: {},
    });
    let injected = false;
    storageHooks.beforeWrite = async (obj) => {
      if (!injected && obj.mxAccountSyncCursors && obj.mxAccountSyncCursors.userA305 === 77) {
        injected = true;
        switchSessionToBInStorageB305();
      }
    };
    const out = await sync.accountPull({ manual: true });
    const checks = {
      windowInjected: injected,
      returnedAborted: Boolean(out && out.aborted === true && out.code === 'ACCOUNT_SWITCHED'),
      ownerStillB: storeData.mxLocalDataOwner === 'userB305',
    };
    return { pass: Object.values(checks).every(Boolean), checks, detail: { result: out, ownerAfter: storeData.mxLocalDataOwner } };
  } finally { await srv.close(); }
});

await runScenario('A305_variant_pull304_cursor_window_guard', 'A-305', async () => {
  const srv = await makeAccountServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/v2/sync')) {
      res.writeHead(304); res.end(); return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  try {
    await resetLocal({
      settingsPatch: { accountServer: srv.origin }, owner: null, session: sessionA305, cursors: { userA305: 42 },
    });
    let injected = false;
    storageHooks.beforeWrite = async (obj) => {
      if (!injected && obj.mxAccountSyncCursors && obj.mxAccountSyncCursors.userA305 === 42) {
        injected = true;
        switchSessionToBInStorageB305();
      }
    };
    const out = await sync.accountPull({ manual: true });
    const checks = {
      windowInjected: injected,
      returnedAborted: Boolean(out && out.aborted === true && out.code === 'ACCOUNT_SWITCHED'),
      ownerStillB: storeData.mxLocalDataOwner === 'userB305',
    };
    return { pass: Object.values(checks).every(Boolean), checks, detail: { result: out, ownerAfter: storeData.mxLocalDataOwner } };
  } finally { await srv.close(); }
});

await runScenario('A305_variant_push_window_and_noswitch_control', 'A-305', async () => {
  const srv = await makeAccountServer((req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/api/v2/sync')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: 99, ok: true })); return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  try {
    await resetLocal({ settingsPatch: { accountServer: srv.origin }, owner: null, session: sessionA305, cursors: {} });
    let injected = false;
    storageHooks.beforeWrite = async (obj) => {
      if (!injected && obj.mxAccountSyncCursors && obj.mxAccountSyncCursors.userA305 === 99) {
        injected = true;
        switchSessionToBInStorageB305();
      }
    };
    const outSwitch = await sync.accountPush({ manual: true });
    const switchChecks = {
      windowInjected: injected,
      pushReturnedAborted: Boolean(outSwitch && outSwitch.aborted === true && outSwitch.code === 'ACCOUNT_SWITCHED'),
      ownerNotOverwrittenToA: storeData.mxLocalDataOwner === 'userB305',
    };

    // Positive control: normal accountPush without account switch binds OWNER_KEY to uid A.
    await resetLocal({ settingsPatch: { accountServer: srv.origin }, owner: null, session: sessionA305, cursors: {} });
    storageHooks.beforeWrite = null;
    const outNormal = await sync.accountPush({ manual: true });
    const positiveChecks = {
      normalPushSucceeded: Boolean(outNormal && outNormal.pushed === true),
      normalOwnerBoundToA: storeData.mxLocalDataOwner === 'userA305',
    };
    const pass = Object.values(switchChecks).every(Boolean) && Object.values(positiveChecks).every(Boolean);
    return { pass, checks: { ...switchChecks, ...positiveChecks }, detail: { outSwitch, outNormal, ownerAfterSwitch: outSwitch && storeData.mxLocalDataOwner, ownerAfterNormal: storeData.mxLocalDataOwner } };
  } finally { await srv.close(); }
});

// ---------------- A-304 ----------------
await runScenario('A304_main_mkcol_507_aborts_before_put', 'A-304', async () => {
  const srv = await makeAccountServer((req, res) => {
    if (req.method === 'MKCOL') {
      srv.state.mkcols.push(req.url);
      if (req.url === '/dav/a') { res.writeHead(507, { 'Content-Type': 'application/xml' }); res.end('<d:error/>'); }
      else { res.writeHead(201); res.end(); }
      return;
    }
    if (req.method === 'HEAD') { res.writeHead(200, { ETag: '"e1"' }); res.end(); return; }
    if (req.method === 'PUT') { srv.state.puts.push(req.url); res.writeHead(200); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  try {
    await resetLocal({ settingsPatch: { webdavUrl: srv.origin + '/dav/a/b/backup.json' } });
    const t0 = Date.now();
    let out = null, err = null;
    try { out = await sync.webdavPush(); } catch (e) { err = e; }
    const elapsedMs = Date.now() - t0;
    const checks = {
      pushRejected: Boolean(err),
      errorIs507: Boolean(err && (err.status === 507 || /507/.test(String(err.message)))),
      stoppedAtFailingMkcol: JSON.stringify(srv.state.mkcols) === JSON.stringify(['/dav', '/dav/a']),
      zeroPutRequests: srv.state.puts.length === 0,
    };
    return { pass: Object.values(checks).every(Boolean), checks, detail: { errMsg: err ? err.message : null, errStatus: err && err.status, out, mkcols: srv.state.mkcols, putCount: srv.state.puts.length, elapsedMs } };
  } finally { await srv.close(); }
});

await runScenario('A304_variant_mkcol_201_405_200_ready_positive_control', 'A-304', async () => {
  const srv = await makeAccountServer((req, res) => {
    if (req.method === 'MKCOL') {
      srv.state.mkcols.push(req.url);
      const code = req.url === '/dav' ? 201 : (req.url === '/dav/a' ? 405 : 200);
      res.writeHead(code); res.end(); return;
    }
    if (req.method === 'HEAD') { res.writeHead(200, { ETag: '"e2"' }); res.end(); return; }
    if (req.method === 'PUT') { srv.state.puts.push(req.url); res.writeHead(200); res.end('{"ok":true}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  try {
    await resetLocal({ settingsPatch: { webdavUrl: srv.origin + '/dav/a/b/backup.json' } });
    const out = await sync.webdavPush();
    const mkcolBodyOk = srv.state.mkcols.length === 3;
    const checks = {
      pushSucceeded: Boolean(out && out.pushed === true),
      allThreeLevelsMkcol: mkcolBodyOk && JSON.stringify(srv.state.mkcols) === JSON.stringify(['/dav', '/dav/a', '/dav/a/b']),
      putExactlyOnce: srv.state.puts.length === 1,
    };
    return { pass: Object.values(checks).every(Boolean), checks, detail: { out, mkcols: srv.state.mkcols, putCount: srv.state.puts.length } };
  } finally { await srv.close(); }
});

// Run hanging-MKCOL timeout test LAST; clean up sockets explicitly so nothing lingers.
await runScenario('A304_main_mkcol_hang_bounded_timeout', 'A-304', async () => {
  const srv = await makeAccountServer((req, res) => {
    if (req.method === 'MKCOL') {
      srv.state.mkcols.push(req.url);
      return; // deliberately never respond
    }
    if (req.method === 'PUT') { srv.state.puts.push(req.url); res.writeHead(200); res.end('{}'); return; }
    res.writeHead(200); res.end('{}');
  });
  try {
    await resetLocal({ settingsPatch: { webdavUrl: srv.origin + '/dav/hangsub/backup.json' } });
    const t0 = Date.now();
    let settled = null;
    const pushP = sync.webdavPush().then(
      (v) => { settled = { kind: 'resolved', value: v, ms: Date.now() - t0 }; },
      (e) => { settled = { kind: 'rejected', errKind: e && e.kind, message: e && e.message, ms: Date.now() - t0 }; },
    );
    // 19s outer race guard (fixed httpFetch timeout is 15s; base raw fetch hangs indefinitely).
    for (let i = 0; i < 190; i++) {
      if (settled) break;
      await sleep(100);
    }
    const snapSettled = settled || { kind: 'STILL_HANGING_AFTER_19S' };
    const elapsedMs = Date.now() - t0;
    const checks = {
      settledWithin19s: Boolean(settled),
      rejectedWithTimeoutKind: Boolean(settled && settled.kind === 'rejected' && settled.errKind === 'timeout'),
      timeoutElapsedReasonable: Boolean(settled && settled.ms >= 13500 && settled.ms <= 18500),
      zeroPutRequests: srv.state.puts.length === 0,
    };
    // Attach catch via pushP handlers already attached; destroy hanging sockets to release server.
    for (const s of srv.state.sockets) { try { s.destroy(); } catch { /* ignore */ } }
    srv.server.closeAllConnections?.();
    await sleep(300);
    return { pass: Object.values(checks).every(Boolean), checks, detail: { settled: snapSettled, elapsedMs, putCount: srv.state.puts.length, mkcols: srv.state.mkcols } };
  } finally { await srv.close(); }
});

const byLedger = {};
for (const sc of scenarios) {
  const cur = byLedger[sc.ledgerId] || { pass: true, harnessError: false, scenarioIds: [], failedScenarios: [] };
  if (!sc.pass || sc.harnessError) { cur.pass = false; cur.failedScenarios.push(sc.id); }
  if (sc.harnessError) cur.harnessError = true;
  cur.scenarioIds.push(sc.id);
  byLedger[sc.ledgerId] = cur;
}
const allPass = scenarios.every((s) => s.pass && !s.harnessError);
const anyHarnessErr = scenarios.some((s) => s.harnessError);
const payload = {
  seat: 'confirm-21-b', part: 'node-sync', sha: process.env.GITHUB_SHA || null,
  pass: allPass, harnessError: anyHarnessErr, byLedger, scenarios,
};
fs.writeFileSync('cf21b-node-results.json', JSON.stringify(payload, null, 2), 'utf8');
console.log('CF21B_NODE_SUMMARY ' + JSON.stringify({ pass: allPass, byLedger, scenarioPass: scenarios.map((s) => ({ id: s.id, pass: s.pass, harnessError: s.harnessError })) }));
process.exit(0);
