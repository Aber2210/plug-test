// batch-06 C1/N-10 姊妹项：keptab → moox 一次性数据迁移（IndexedDB 三库）。
import { DB_VERSION } from './sw/idb-lib.js';
// 设计要点：
//  - 复制语义（不删旧库）：迁移失败/中断时旧库数据完好，回滚扩展版本即可恢复——数据丢失风险仅存在于
//    "新库被写入后用户回滚旧版本且旧库未删"的双写分裂，迁移标记保证只在启动期跑一次；
//  - 幂等：chrome.storage 标记 keptabMigrated；单飞 promise 防多入口并发重复迁移；
//  - 目标库版本与 js/sw/idb-lib.js 的 DB_VERSION 同源（B-01）
//  - 旧库 keptab 的版本被 SW 遗留 blob 锁死在 v1（blob 改名后已不再打开旧库，BLOCKER 消除），
//    迁移以 v1 只读打开，不升级不关闭语义依赖；
//  - **目标库 schema 必须由迁移自己建立**（batch-07 F-01）：旧实现对目标库 `open(name,1)` 不带 upgrade，
//    会把不存在的库建成零 store 的 v1 空壳；而 moox 版本被 blob 锁死为 1，此后 onupgradeneeded
//    永不触发，store 再也补不出来（升级用户清单永久不可用）。现改为：先读源库 schema，再在目标库
//    的 onupgradeneeded 里一次建全；batch-06 遗留的空壳库删除重建，删除被其他连接阻塞时显式失败。

const LEGACY_DBS = { meta: 'keptab', secrets: 'keptab-secrets', rl: 'keptab-rl' };
const NEW_DBS = { meta: 'moox', secrets: 'moox-secrets', rl: 'moox-rl' };
const FLAG_KEY = 'keptabMigrated';

let _inFlight = null;   // 单飞：多入口并发 ensureMigrated 只跑一次

function idbOpen(name, version = 1) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexedDB blocked: ' + name));
  });
}

async function dbExists(name) {
  if (typeof indexedDB.databases !== 'function') {
    // databases() 不可用的旧实现：直接 open 试探会创建空库，故保守返回 true；
    // 空旧库由 copyDb 的空 schema 分支 no-op（不会建目标库）。
    return true;
  }
  const dbs = await indexedDB.databases();
  return (dbs || []).some((d) => d.name === name);
}

/** 读源库 schema（store / keyPath / autoIncrement / 索引）。
 *  必须先读后开：不能在目标库的升级事务里对另一个库开事务。 */
function readSchema(src) {
  const schema = {};
  for (const name of Array.from(src.objectStoreNames)) {
    const st = src.transaction(name, 'readonly').objectStore(name);
    const indexes = {};
    for (const idxName of Array.from(st.indexNames)) {
      const idx = st.index(idxName);
      indexes[idxName] = { keyPath: idx.keyPath, unique: idx.unique, multiEntry: idx.multiEntry };
    }
    schema[name] = { keyPath: st.keyPath, autoIncrement: st.autoIncrement, indexes };
  }
  return schema;
}

function idbOpenWithSchema(name, schema, version = 1) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [storeName, def] of Object.entries(schema)) {
        if (db.objectStoreNames.contains(storeName)) continue;
        const store = db.createObjectStore(storeName, { keyPath: def.keyPath, autoIncrement: def.autoIncrement });
        for (const [idxName, idx] of Object.entries(def.indexes || {})) {
          try {
            store.createIndex(idxName, idx.keyPath, { unique: idx.unique, multiEntry: idx.multiEntry });
          } catch { /* 索引定义不可用时跳过，store 本身仍可用 */ }
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexedDB blocked: ' + name));
  });
}

/** 目标库已存在但缺 store（batch-06 遗留的 0 表 v1 空壳）→ 删除后按源 schema 重建。
 *  空壳无数据（旧数据全在 keptab），删除安全；被其他连接阻塞时抛错，由调用方决定放行策略。 */
async function openWithRepair(name, schema, version = 1) {
  let db = await idbOpenWithSchema(name, schema, version);
  const missing = Object.keys(schema).filter((s) => !db.objectStoreNames.contains(s));
  if (!missing.length) return db;
  try { db.close(); } catch { /* 已关闭 */ }
  console.warn('[moox:migrate] 目标库缺表，删除重建：', name, missing.join(','));
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexedDB repair blocked: ' + name));
  });
  return await idbOpenWithSchema(name, schema, version);
}

async function copyDb(from, to) {
  const src = await idbOpen(from, 1);
  let dst = null;
  try {
    const schema = readSchema(src);
    // 旧库无 store：不创建目标库，避免制造新的空壳
    if (!Object.keys(schema).length) return [];
    dst = await openWithRepair(to, schema, DB_VERSION);
    const report = [];
    for (const store of Object.keys(schema)) {
      const items = await new Promise((resolve, reject) => {
        const req = src.transaction(store, 'readonly').objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      if (items.length) {
        await new Promise((resolve, reject) => {
          const tx = dst.transaction(store, 'readwrite');
          const st = tx.objectStore(store);
          for (const it of items) st.put(it);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('migration tx aborted'));
        });
      }
      report.push({ store, count: items.length });
    }
    return report;
  } finally {
    try { src.close(); } catch { /* 已关闭 */ }
    try { if (dst) dst.close(); } catch { /* 已关闭 */ }
  }
}

/** 目标库是否已具备迁移后的 schema。
 *  batch-06 有一种失败形态会写标记却留下 0 表空壳（旧库为空时 copyDb 不抛错就置标记），
 *  只信 flag 会让这类安装永远不再迁移；所以标记为真时还要核对目标库的 lists store。 */
async function needsMigrate() {
  if (typeof indexedDB.databases !== 'function') return false;   // 无法探测：按已迁移处理（旧语义）
  const dbs = await indexedDB.databases();
  if (!(dbs || []).some((d) => d.name === NEW_DBS.meta)) return true;
  let db = null;
  try {
    db = await idbOpen(NEW_DBS.meta, 1);   // 已存在，不会新建
    return !db.objectStoreNames.contains('lists');
  } catch {
    return true;
  } finally {
    try { if (db) db.close(); } catch { /* 已关闭 */ }
  }
}

/** 一次性迁移：旧 keptab 三库 → 新 moox 三库（复制语义，旧库保留）。
 * 失败抛出由调用方决定放行策略（放行=新库空但旧库数据完好，回滚可救）。 */
export async function migrateFromKeptab() {
  if (_inFlight) return _inFlight;
  _inFlight = (async () => {
    const flag = await chrome.storage.local.get(FLAG_KEY).catch(() => ({}));
    if (flag && flag[FLAG_KEY] && !(await needsMigrate())) return { skipped: 'already-migrated' };
    const results = [];
    for (const [key, from] of Object.entries(LEGACY_DBS)) {
      if (!(await dbExists(from))) continue;                      // 无旧库（新装用户）→ 跳过
      results.push({ from, to: NEW_DBS[key], ...(await copyDb(from, NEW_DBS[key])) });
    }
    await chrome.storage.local.set({ [FLAG_KEY]: true });
    return { migrated: results };
  })();
  try {
    return await _inFlight;
  } finally {
    // 完成后清单飞（标记已持久化；失败场景下次入口重试——旧库仍在，安全）
    _inFlight = null;
  }
}
