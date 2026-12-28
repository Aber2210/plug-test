// 回收站独立 IndexedDB 数据层（A-04：从 home.js 拆出，逻辑未改）。
// 连接模块级复用；versionchange 时主动关闭，避免阻塞升级。
const TRASH_DB = 'moox-trash';

// ---------- 回收站（独立 IndexedDB；连接同样模块级复用） ----------
let _trashDb = null;
export function openTrashDb() {
  if (_trashDb) return Promise.resolve(_trashDb);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(TRASH_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: '_id' });
    };
    req.onsuccess = () => {
      _trashDb = req.result;
      _trashDb.onversionchange = () => { try { _trashDb.close(); } catch { /* 已关闭 */ } _trashDb = null; };
      resolve(_trashDb);
    };
    req.onerror = () => reject(req.error);
  });
}
export const trashTx = async (mode, fn) => {
  const db = await openTrashDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('items', mode);
    let result;
    try { result = fn(tx.objectStore('items')); } catch (e) { reject(e); return; }
    tx.oncomplete = () => resolve(result && result.__req ? result.__req.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Trash DB transaction aborted'));
  });
};
export const trashAll = () => trashTx('readonly', (s) => ({ __req: s.getAll() }));
export const trashPut = (entry) => trashTx('readwrite', (s) => s.put(entry));
export const trashRemove = (id) => trashTx('readwrite', (s) => s.delete(id));
export const trashClear = () => trashTx('readwrite', (s) => s.clear());
