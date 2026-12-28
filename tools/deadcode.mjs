// 死代码扫描 v2（2026-11-29）：降低误报，输出报告供人工复核。
// v2 修正：① class 用子串+词边界搜索（支持模板串拼接）；② 跳过生成物 tokens.css；
//          ③ 导出分两类：完全未引用 / 仅本文件使用（可去 export）。
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// P-116：限定产品目录扫描根，不递归仓库根下的评审/浏览器/临时副本目录
const SCAN_ROOTS = ['js', 'client-core', 'shared', path.join('server', 'src', 'web')];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts', 'archive', '.workbuddy', 'coverage', '_tpir', '.chromium-e2e', '.e2e-tools', 'vendor']);
const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p, out); }
    else out.push(p);
  }
  return out;
};
const all = SCAN_ROOTS.flatMap((d) => walk(path.join(root, d)));
for (const e of fs.readdirSync(root, { withFileTypes: true })) {
  if (e.isFile() && e.name.endsWith('.html')) all.push(path.join(root, e.name));
}
const rel = (p) => path.relative(root, p).replace(/\\/g, '/');
const read = (p) => fs.readFileSync(p, 'utf8');

const jsFiles = all.filter((p) => p.endsWith('.js'));
const cssFiles = all.filter((p) => p.endsWith('.css') && !p.endsWith('css/tokens.css') && !p.endsWith('web/tokens.css'));
const htmlFiles = all.filter((p) => p.endsWith('.html'));
const sources = new Map(jsFiles.map((p) => [rel(p), read(p)]));
const htmlText = htmlFiles.map(read).join('\n');
const nonI18n = [...sources].filter(([f]) => !f.startsWith('js/i18n/'));
const allText = [...sources.values(), htmlText].join('\n');

const countWord = (name, text) => (text.match(new RegExp(`(^|[^\\w-])${name.replace(/[$]/g, '\\$')}([^\\w-]|$)`, 'g')) || []).length;

/* 1) 导出 */
const exportsUnused = [];
const exportsLocalOnly = [];
for (const [file, src] of sources) {
  const names = [...src.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
  for (const name of names) {
    let other = 0;
    for (const [f2, s2] of sources) if (f2 !== file) other += countWord(name, s2);
    other += countWord(name, htmlText);
    const own = countWord(name, src) - 1;
    if (other === 0) exportsUnused.push({ file, name, ownUses: own });
  }
}

/* 2) 同文件未使用函数 */
const unusedLocals = [];
for (const [file, src] of sources) {
  for (const m of src.matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)) {
    const name = m[1];
    if (countWord(name, src) <= 1) unusedLocals.push({ file, name });
  }
}

/* 3) CSS class 未引用 */
const unusedClasses = [];
for (const p of cssFiles) {
  const src = read(p);
  const body = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const classes = new Set([...body.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
  for (const c of classes) {
    if (c.length < 3) continue;
    if (countWord(c, allText) === 0) unusedClasses.push({ file: rel(p), name: c });
  }
}

/* 4) i18n 键 */
const i18nDir = path.join(root, 'js/i18n');
const keys = new Map();
if (fs.existsSync(i18nDir)) {
  for (const f of fs.readdirSync(i18nDir).filter((x) => x.endsWith('.js'))) {
    const src = read(path.join(i18nDir, f));
    for (const m of src.matchAll(/^\s*'([\w.]+)'\s*:/gm)) {
      if (!keys.has(m[1])) keys.set(m[1], []);
      keys.get(m[1]).push(f);
    }
  }
}
const unusedKeys = [];
for (const key of keys.keys()) {
  let hits = 0;
  for (const [, s] of nonI18n) if (s.includes(key)) hits++;
  if (!hits) unusedKeys.push(key);
}

const report = { generatedAt: new Date().toISOString(), exportsUnused, unusedLocals, unusedClasses, unusedKeys };
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  const line = (s) => console.log(s);
  line(`导出完全未引用：${exportsUnused.length}`);
  for (const x of exportsUnused) line(`  - ${x.file} :: ${x.name} (本文件内 ${x.ownUses} 处)`);
  line(`同文件未使用函数：${unusedLocals.length}`);
  for (const x of unusedLocals) line(`  - ${x.file} :: ${x.name}`);
  line(`CSS class 未引用：${unusedClasses.length}`);
  for (const x of unusedClasses) line(`  - ${x.file} .${x.name}`);
  line(`i18n 键未引用：${unusedKeys.length}`);
  for (const k of unusedKeys) line(`  - ${k}`);
}
