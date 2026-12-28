// 回收站 30 天自动清理（B15）与清单墓碑串行写锁（A-121）。
// trash DB 与 home.js 同构（库 moox-trash / store items / keyPath _id）；SW 不 import 页面模块，
// 这里保留最小实现。
import { getSettings, storageGet, storageSet } from '../common.js';

const TRASH_DB_NAME = 'moox-trash';

// 模块级 Promise 串行锁：所有经本模块/后台/同步引擎进入的 mxListTombstones 读-改-写共用同一队列，
// 防并发快照互相覆盖（A-121）。注意锁不可重入：持锁内不得再调 withListTombstones / updateListTombstones。
let _listTombQueue = Promise.resolve();
export function withListTombstones(fn) {
  const p = _listTombQueue.then(fn, fn);
  _listTombQueue = p.catch(() => {});
  return p;
}

const readListTombsUnlocked = async () => {
  const { mxListTombstones = {} } = await storageGet({ mxListTombstones: {} });
  return (mxListTombstones && typeof mxListTombstones === 'object' && !Array.isArray(mxListTombstones))
    ? Object.assign({}, mxListTombstones) : {};
};

// 未持锁调用方专用：锁内原子读-改-写并持久化；mutator(draft) 原位修改 draft（返回值忽略）。
export function updateListTombstones(mutator) {
  return withListTombstones(async () => {
    const draft = await readListTombsUnlocked();
    // 只允许原位修改墓碑表 draft：忽略 mutator 返回值，防调用方误返回业务摘要对象污染墓碑 map
    await mutator(draft);
    await storageSet({ mxListTombstones: draft });
    return draft;
  });
}

function trashDbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(TRASH_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: '_id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// 单事务批量删除：只有 tx.oncomplete 才 resolve 成功；onerror/onabort 一律 reject，
// 绝不把中止/失败的删除当成功（A-121）。
function deleteTrashRowsTx(db, ids) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction('items', 'readwrite'); } catch (e) { reject(e); return; }
    const store = tx.objectStore('items');
    for (const id of ids) store.delete(id);
    tx.oncomplete = () => resolve(ids.length);
    tx.onerror = () => reject(tx.error || new Error('回收站删除事务失败'));
    tx.onabort = () => reject(tx.error || new Error('回收站删除事务中止'));
  });
}

const readTrashRows = (db) => new Promise((resolve, reject) => {
  let tx;
  try { tx = db.transaction('items', 'readonly'); } catch (e) { reject(e); return; }
  const req = tx.objectStore('items').getAll();
  req.onsuccess = () => resolve(req.result || []);
  req.onerror = () => reject(req.error || new Error('回收站读取失败'));
});

export async function purgeExpiredTrash() {
  const s = await getSettings();
  const days = Number(s.trashAutoPurgeDays);
  if (!days || days <= 0) return { purged: 0, skipped: '已关闭' };
  let db;
  try { db = await trashDbOpen(); } catch { return { purged: 0, error: '回收站库不可用' }; }
  try {
    const entries = await readTrashRows(db);
    const cutoff = Date.now() - days * 86400000;
    const expired = entries.filter((e) => e && (e.trashedAt || 0) < cutoff);
    if (!expired.length) return { purged: 0 };
    const beforeTombs = await readListTombsUnlocked();

    // 幂等可恢复顺序：锁内先持久化墓碑（防云端 pull 复活）再删 IDB 行；
    // 若 IDB 事务失败/aborted，在同一锁内回滚本次写入的墓碑快照并返回 purged:0 + error，
    // 保证既不虚报清理数，也不在最终 storage 留下未删除项的新增墓碑。
    return await withListTombstones(async () => {
      const prevTombs = await readListTombsUnlocked();
      // A-202：锁外快照可能已过期——并发还原可能在 purge 入锁前已 touch 主库、移除回收站行
      // 并清除墓碑。锁内复核最新回收站行、trashedAt 未变且仍超龄、且墓碑未在快照后被清除，
      // 防止给已还原清单重新写入更晚 stamp 的墓碑（跨上下文锁队列独立时尤甚）。
      const freshById = new Map();
      for (const row of await readTrashRows(db)) {
        if (row && row._id != null) freshById.set(String(row._id), row);
      }
      const stillExpired = expired.filter((e) => {
        const k = String(e._id);
        const cur = freshById.get(k);
        if (!cur || (cur.trashedAt || 0) >= cutoff) return false;
        if ((cur.trashedAt || 0) !== (e.trashedAt || 0)) return false;
        if (Object.prototype.hasOwnProperty.call(beforeTombs, k)
          && !Object.prototype.hasOwnProperty.call(prevTombs, k)) return false;
        return true;
      });
      if (!stillExpired.length) return { purged: 0 };
      const nextTombs = Object.assign({}, prevTombs);
      const stamp = Date.now();
      for (const e of stillExpired) {
        const k = String(e._id);
        nextTombs[k] = Math.max(Number(nextTombs[k]) || 0, stamp);
      }
      await storageSet({ mxListTombstones: nextTombs });
      try {
        const n = await deleteTrashRowsTx(db, stillExpired.map((e) => e._id));
        console.info('[trash-purge] 自动彻底删除超龄回收站条目:', n);
        return { purged: n };
      } catch (err) {
        try { await storageSet({ mxListTombstones: prevTombs }); } catch { /* 回滚失败保留旧错误 */ }
        return { purged: 0, error: (err && err.message) || String(err || '回收站清理失败') };
      }
    });
  } catch (e) {
    return { purged: 0, error: (e && e.message) || String(e) };
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
  }
}

export async function purgeExpiredTrashThrottled() {
  try {
    const { mxTrashPurgeAt = 0 } = await storageGet({ mxTrashPurgeAt: 0 });
    if (Date.now() - mxTrashPurgeAt < 12 * 3600000) return;
    const r = await purgeExpiredTrash();
    if (r && !r.error) await storageSet({ mxTrashPurgeAt: Date.now() }); // 失败不记节流时间，下次唤醒可重试
  } catch { /* 忽略 */ }
}
