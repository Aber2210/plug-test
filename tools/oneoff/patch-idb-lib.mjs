// 一次性：把 idb-lib.js 里单级 V 换成逐级版本机（splitted blob 之后的小改）
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const p = path.join(ROOT, 'js/sw/idb-lib.js');
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);

const start = lines.findIndex((l) => l.startsWith('// 升级函数：'));
const end = lines.findIndex((l) => l.startsWith('export const migrate = V;'));
if (start < 0 || end < 0) throw new Error('未找到 V 段边界');

const block = `// 版本机：SCHEMA 只列真实版本；migrate 从 oldV+1 逐级到 newV。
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
export const openDb = _;`;

const out = [...lines.slice(0, start), ...block.split('\n'), ...lines.slice(end + 1)];
fs.writeFileSync(p, out.join('\n'));
console.log(JSON.stringify({ replaced: end - start + 1, lines: out.length }));
