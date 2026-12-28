// i18n 键守卫：所有 `t('字面量')` 必须在字典里存在；`t('前缀.' + x)` 与模板串按前缀校验。
// 用途：拼错的键会把 raw key 直接渲染到界面（E-05 只查两语言对齐，查不出这个）。
// 用法：node tests/client/i18n-keys.mjs [repo-root]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZH } from '../../js/i18n/zh.js';
import { EN } from '../../js/i18n/en.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));

let pass = 0, fail = 0;
const rec = (id, ok, d) => { console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${d}`); ok ? pass++ : fail++; };

const files = [];
for (const dir of ['js']) {
  for (const rel of fs.readdirSync(path.join(ROOT, dir), { recursive: true })) {
    const p = path.join(ROOT, dir, rel);
    if (p.endsWith('.js') && fs.statSync(p).isFile()) files.push(p);
  }
}

const literal = new Map();   // key -> [file]
const prefix = new Map();    // prefix -> [file]
for (const p of files) {
  const src = fs.readFileSync(p, 'utf8');
  const rel = path.relative(ROOT, p).replace(/\\/g, '/');
  for (const m of src.matchAll(/\bt\(\s*'([^']+)'/g)) {
    const k = m[1];
    if (k.endsWith('.')) { (prefix.get(k) || prefix.set(k, []).get(k)).push(rel); continue; }
    if (!literal.has(k)) literal.set(k, []);
    literal.get(k).push(rel);
  }
  for (const m of src.matchAll(/\bt\(\s*`([^`]*?)\$\{/g)) {
    const k = m[1];
    if (!k) continue;
    if (!prefix.has(k)) prefix.set(k, []);
    prefix.get(k).push(rel);
  }
}

const missing = [...literal.keys()].filter((k) => !(k in ZH) || !(k in EN));
rec('I18N-01', missing.length === 0,
  missing.length ? `${missing.length} 个键不存在：` + missing.slice(0, 8).map((k) => `${k}(${literal.get(k)[0]})`).join(', ')
                 : `${literal.size} 个字面量键全部存在`);

const deadPrefix = [...prefix.keys()].filter((k) => !Object.keys(ZH).some((d) => d.startsWith(k)));
rec('I18N-02', deadPrefix.length === 0,
  deadPrefix.length ? `前缀无任何字典条目：${deadPrefix.join(', ')}` : `${prefix.size} 个动态前缀均有对应条目`);

console.log(`SUMMARY pass=${pass} fail=${fail} total=${pass + fail}`);
process.exit(fail ? 1 : 0);
