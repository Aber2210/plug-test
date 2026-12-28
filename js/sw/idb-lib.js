// SW 侧 IndexedDB 库：vendored idb promise 包装 + 版本表 + 升级函数。
// 来源：原 service_worker.js 内联 blob 的第 1 段与 V()（见 tools/oneoff/split-blob.mjs）。
// 约定：本文件**零副作用**——import 时不打开库、不注册监听，页面侧可安全 import 常量。
export const DB_NAME = 'moox';
export const DB_VERSION = 1;

const e="moox",t={currentVersion:1,1:{database:e,version:1,schema:{lists:{key:{keyPath:"_id"},indexes:{urls:{multiEntry:!0},tags:{multiEntry:!0}}}}}},s=globalThis.IDBTransaction||globalThis.webkitIDBTransaction||globalThis.msIDBTransaction,i=(e,t)=>t.some((t=>e instanceof t));let c,l;const d=new WeakMap,u=new WeakMap,p=new WeakMap,g=new WeakMap,m=new WeakMap;let h={get(e,t,a){if(e instanceof s){if("done"===t)return u.get(e);if("objectStoreNames"===t)return e.objectStoreNames||p.get(e);if("store"===t)return a.objectStoreNames[1]?void 0:a.objectStore(a.objectStoreNames[0])}return b(e[t])},set:(e,t,a)=>(e[t]=a,!0),has:(e,t)=>e instanceof s&&("done"===t||"store"===t)||t in e};function w(e){return e!==IDBDatabase.prototype.transaction||"objectStoreNames"in s.prototype?(l||(l=[IDBCursor.prototype.advance,IDBCursor.prototype.continue,IDBCursor.prototype.continuePrimaryKey])).includes(e)?function(...t){return e.apply(y(this),t),b(d.get(this))}:function(...t){return b(e.apply(y(this),t))}:function(t,...a){const r=e.call(y(this),t,...a);return p.set(r,t.sort?t.sort():[t]),b(r)}}function f(e){return"function"==typeof e?w(e):(e instanceof s&&function(e){if(u.has(e))return;const t=new Promise(((t,a)=>{const r=()=>{e.removeEventListener("complete",n),e.removeEventListener("error",o),e.removeEventListener("abort",o)},n=()=>{t(),r()},o=()=>{a(e.error||new DOMException("AbortError","AbortError")),r()};e.addEventListener("complete",n),e.addEventListener("error",o),e.addEventListener("abort",o)}));u.set(e,t)}(e),i(e,c||(c=[IDBDatabase,IDBObjectStore,IDBIndex,IDBCursor,s]))?new Proxy(e,h):e)}function b(e){if(e instanceof IDBRequest)return function(e){const t=new Promise(((t,a)=>{const r=()=>{e.removeEventListener("success",n),e.removeEventListener("error",o)},n=()=>{t(b(e.result)),r()},o=()=>{a(e.error),r()};e.addEventListener("success",n),e.addEventListener("error",o)}));return t.then((t=>{t instanceof IDBCursor&&d.set(t,e)})).catch((()=>{})),m.set(t,e),t}(e);if(g.has(e))return g.get(e);const t=f(e);return t!==e&&(g.set(e,t),m.set(t,e)),t}const y=e=>m.get(e);function _(e,t,{blocked:a,upgrade:r,blocking:n,terminated:o}={}){const s=indexedDB.open(e,t),i=b(s);return r&&s.addEventListener("upgradeneeded",(e=>{r(b(s.result),e.oldVersion,e.newVersion,b(s.transaction),e)})),a&&s.addEventListener("blocked",(e=>a(e.oldVersion,e.newVersion,e))),i.then((e=>{o&&e.addEventListener("close",(()=>o())),n&&e.addEventListener("versionchange",(e=>n(e.oldVersion,e.newVersion,e)))})).catch((()=>{})),i}const v=["get","getKey","getAll","getAllKeys","count"],k=["put","add","delete","clear"],I=new Map;function x(e,t){if(!(e instanceof IDBDatabase)||t in e||"string"!=typeof t)return;if(I.get(t))return I.get(t);const a=t.replace(/FromIndex$/,""),r=t!==a,n=k.includes(a);if(!(a in(r?IDBIndex:IDBObjectStore).prototype)||!n&&!v.includes(a))return;const o=async function(e,...t){const o=this.transaction(e,n?"readwrite":"readonly");let s=o.store;return r&&(s=s.index(t.shift())),(await Promise.all([s[a](...t),n&&o.done]))[0]};return I.set(t,o),o}h=(e=>({...e,get:(t,a,r)=>x(t,a)||e.get(t,a,r),has:(t,a)=>!!x(t,a)||e.has(t,a)}))(h);

// 版本机：SCHEMA 只列真实版本；migrate 从 oldV+1 逐级到 newV。
// 加 v2 = 往 SCHEMA 加一条 + 提升 DB_VERSION，不需要改本函数。
// 必须用升级事务 tx 取 store —— 在 onupgradeneeded 里 db.transaction() 会抛 InvalidStateError。
export const SCHEMA = { 1: t[1].schema };
const applyVersion = (schema, db, tx, v) => {
  const spec = schema[v];
  if (!spec) return;
  for (const name of Object.keys(spec)) {
    const def = spec[name] || {};
    const store = db.objectStoreNames.contains(name)
      ? tx.objectStore(name)
      : db.createObjectStore(name, def.key);
    for (const idx of Object.keys(def.indexes || {})) {
      if (store.indexNames.contains(idx)) continue;
      const opt = def.indexes[idx] || {};
      store.createIndex(idx, opt.keyPath || idx, opt);
    }
  }
};
export const migrateWith = (schema, db, tx, oldV, newV) => {
  for (let v = oldV + 1; v <= newV; v++) applyVersion(schema, db, tx, v);
};
export const migrate = (db, oldV, newV, tx) => migrateWith(SCHEMA, db, tx, oldV, newV);
export const openDb = _;

// 升级前快照：用 databases() 探测当前版本（不会创建库），仅在需要升级时把全库读出来
// 交给调用方持久化。write 由调用方注入，库本身不依赖 chrome.*。
export const snapshotBeforeUpgrade = async (name, targetVersion, write) => {
  if (typeof indexedDB.databases !== 'function') return { skipped: 'no-databases-api' };
  const list = await indexedDB.databases();
  const cur = ((list || []).find((d) => d && d.name === name) || {}).version || 0;
  if (!cur || cur >= targetVersion) return { skipped: cur ? 'already-current' : 'absent' };
  const db = await new Promise((res, rej) => {
    const q = indexedDB.open(name);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
  const dump = {};
  for (const s of [...db.objectStoreNames]) {
    dump[s] = await new Promise((res, rej) => {
      const r = db.transaction(s, 'readonly').objectStore(s).getAll();
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  db.close();
  if (typeof write === 'function') await write({ from: cur, to: targetVersion, at: Date.now(), dump });
  return { backedUp: true, from: cur, stores: Object.keys(dump) };
};
