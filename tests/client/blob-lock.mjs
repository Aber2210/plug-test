// N-06：blob 的 versionchange 解锁是行为级断言（不依赖真实浏览器）
// 做法：在 vm 里执行 js/sw/_blob-readable.js，用假 indexedDB 捕获 open 调用，
//       触发 onInstalled → 断言 open 时注册了 versionchange → 触发它 → 必须 close()。
// 用法：node tests/client/blob-lock.mjs [repo-root]
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));
const PDF = path.join(ROOT, 'js/sw/idb-lib.js');
const GLUE = path.join(ROOT, 'js/sw/blob-glue.js');
for (const p of [PDF, GLUE]) if (!fs.existsSync(p)) { console.error('缺少 ' + p); process.exit(2); }

let pass = 0, fail = 0;
const rec = (id, ok, d) => { console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${d}`); ok ? pass++ : fail++; };

// ---- 假 IDB ----
class Dummy { }
class Ev {
  constructor() { this._h = {}; }
  addEventListener(t, f) { (this._h[t] = this._h[t] || []).push(f); }
  removeEventListener() { }
  emit(t, e) { for (const f of this._h[t] || []) { try { f(e); } catch (err) { this._err = String(err && err.message || err); } } }
  has(t) { return !!(this._h[t] && this._h[t].length); }
}
class FakeRequest extends Ev { constructor(db) { super(); this.result = db; } }

const opens = [];
const fakeDb = Object.assign(new Ev(), {
  closed: false,
  objectStoreNames: { contains: () => true },
  close() { this.closed = true; },
  transaction() { return { objectStore: () => ({ index: () => ({}) }) }; },
  createObjectStore() { return { createIndex() { }, index() { } }; },
});

const sandbox = {
  console,
  setTimeout, clearTimeout, Promise, Date, Math, JSON, Object, Array, String, Number, Error, RegExp,
  TextEncoder, TextDecoder, URL,
  IDBRequest: FakeRequest,
  IDBDatabase: Dummy, IDBTransaction: Dummy, IDBObjectStore: Dummy, IDBIndex: Dummy, IDBCursor: Dummy,
  indexedDB: {
    open(name, ver) {
      opens.push({ name, ver });
      const req = new FakeRequest(fakeDb);
      setTimeout(() => req.emit('success', { target: req }), 0);
      return req;
    },
  },
  __installed: [], __startup: [], __msg: [],
  chrome: {
    i18n: { getMessage: () => '' },
    runtime: {
      id: 'test', lastError: null,
      getURL: () => '', getManifest: () => ({}),
      onInstalled: { addListener(f) { sandbox.__installed.push(f); } },
      onStartup: { addListener(f) { sandbox.__startup.push(f); } },
      onMessage: { addListener(f) { sandbox.__msg.push(f); } },
    },
    storage: { local: { get: async () => ({}), set: async () => { }, remove: async () => { } } },
    tabs: { query: async () => [], create: async () => ({}), update: async () => ({}) },
    windows: { getLastFocused: async () => ({ id: 1 }), update: async () => ({}) },
  },
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;

// 两个模块在 vm 里按声明顺序拼接执行：剥掉 import 行与 export 关键字即可（无循环依赖）
const strip = (p) => fs.readFileSync(p, 'utf8')
  .split(/\r?\n/).filter((l) => !/^\s*import\s/.test(l)).map((l) => l.replace(/^export\s+/, '')).join('\n');
const code = strip(PDF) + '\n' + strip(GLUE);
const ctx = vm.createContext(sandbox);
try {
  vm.runInContext(code, ctx, { filename: '_blob-readable.js', timeout: 8000 });
} catch (e) {
  rec('N-06-a', false, 'blob 执行失败: ' + e.message);
  console.log(`SUMMARY pass=${pass} fail=${fail}`);
  process.exit(1);
}

// 触发 onInstalled（blob 在那里建库/schema）
for (const f of sandbox.__installed) { try { await f({ reason: 'install' }); } catch (e) { console.error('onInstalled threw:', e.message); } }
await new Promise((r) => setTimeout(r, 300));

// blob 会在 onInstalled/首次取 store 时 open moox(v1)。断言这次 open 注册了 versionchange。
const opened = opens.some((o) => o.name === 'moox');
const hasVc = fakeDb.has('versionchange');
// 真实事件里 target 就是那条连接
if (hasVc) fakeDb.emit('versionchange', { oldVersion: 1, newVersion: 2, target: fakeDb });

rec('N-06-a', opened && hasVc && fakeDb.closed && !fakeDb._err, JSON.stringify({ opened, hasVc, closed: fakeDb.closed, err: fakeDb._err || '' }));
console.log(`SUMMARY pass=${pass} fail=${fail} total=${pass + fail}`);
process.exit(fail ? 1 : 0);
