// B-01 守卫：SW 只做装配（不再内联 blob），且版本表仍只有 v1。
// 用法：node tests/client/blob-sync.mjs [repo-root]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));
const SW = path.join(ROOT, 'service_worker.js');
const LIB = path.join(ROOT, 'js/sw/idb-lib.js');
const GLUE = path.join(ROOT, 'js/sw/blob-glue.js');

let pass = 0, fail = 0;
const rec = (id, ok, d) => { console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${d}`); ok ? pass++ : fail++; };

for (const p of [SW, LIB, GLUE]) {
  if (!fs.existsSync(p)) { console.error('缺少 ' + p); process.exit(2); }
}
const sw = fs.readFileSync(SW, 'utf8');
const lib = fs.readFileSync(LIB, 'utf8');
const glue = fs.readFileSync(GLUE, 'utf8');

// A-01：SW 不再内联 blob，只 import 两个模块
const noIife = !/!function\s*\(\s*\)/.test(sw);
const imports = /import\s+['"]\.\/js\/sw\/blob-glue\.js['"]/.test(sw) && /import\s+['"]\.\/js\/background\.js['"]/.test(sw);
rec('A-01', noIife && imports && sw.length < 2048, `SW ${sw.length} 字节、无 IIFE、两个 import=${imports}`);

// A-01-b：职责边界（库零副作用、胶水有钩子）
const libPure = !/\bchrome\.\w+\.(addListener|onMessage)/.test(lib) && /export const openDb/.test(lib) && /export const migrate/.test(lib);
const glueHooks = /onInstalled/.test(glue) && /onMessage/.test(glue);
rec('A-01-b', libPure && glueHooks, `lib 纯库=${libPure}，glue 钩子=${glueHooks}`);

// A-01-c：库名仍在（迁移后不能变成 keptab）
rec('A-01-c', /const e="moox"/.test(lib), '库名为 moox');

// A-09：版本表只有 v1；出现 v2 必须先重写升级函数（见 blob-upgrade-plan 阶段 1）
const hasV2 = /currentVersion\s*:\s*2/.test(lib) || /,\s*2\s*:\s*\{\s*database/.test(lib);
rec('A-09', !hasV2, hasV2 ? '发现 v2 版本表：必须先改 migrate 为逐级迁移' : '版本表仅 v1');

console.log(`SUMMARY pass=${pass} fail=${fail} total=${pass + fail}`);
process.exit(fail ? 1 : 0);
