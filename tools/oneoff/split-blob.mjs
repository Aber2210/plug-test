// 一次性：把 js/sw/_blob-readable.js 拆成 js/sw/idb-lib.js + js/sw/blob-glue.js
// 只做「搬家 + 必要的导出/导入改写」，不改任何逻辑；产物由 VM 测试与真实扩展回归验证。
// 用法：node tools/oneoff/split-blob.mjs
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const SRC = path.join(ROOT, 'js/sw/_blob-readable.js');
const lines = fs.readFileSync(SRC, 'utf8').split(/\r?\n/);

// 行号（1-based）按 markers 固定：7=段1, 9=段2/3/4, 11=段5, 13=段6, 15=段7/8
const L = (n) => lines[n - 1];
let seg1 = L(7);
const seg234 = L(9);
const seg5 = L(11);
const seg6 = L(13);
// 末行以 }(); 收尾——那是原 IIFE 的闭合，不属于内容
const seg78 = L(15).replace(/\}\(\);\s*$/,'');

// 业务常量（a/r/n/o）与库无耦合，挪到 glue；lib 只留 e/t/s/i 与 polyfill
const bizMatch = seg1.match(/,a="https:\/\/moox\.local",r=\[[^\]]*\],n=\[[^\]]*\],o=\[[^\]]*\]/);
if (!bizMatch) throw new Error('业务常量段没找到');
const bizConsts = bizMatch[0].slice(1);
seg1 = seg1.replace(bizMatch[0], '');

// 从段5 里切出 V（它属于 lib）
const vStart = seg5.indexOf('const V=');
const qMark = seg5.indexOf(',q=async');
if (vStart < 0 || qMark < 0) throw new Error('V/q 边界没找到');
const vCode = seg5.slice(vStart, qMark);
const seg5NoV = seg5.slice(0, vStart) + seg5.slice(qMark + 1); // 去掉前导逗号

const adapt = (s) => s
  .replace(/_\(e,1,\{/g, 'openDb(DB_NAME, DB_VERSION, {')
  .replace(/_\(e,1\)/g, 'openDb(DB_NAME, DB_VERSION)')
  .replace(/,upgrade:V/g, ',upgrade:migrate')
  .replace(/upgrade:V/g, 'upgrade:migrate');

const lib = `// SW 侧 IndexedDB 库：vendored idb promise 包装 + 版本表 + 升级函数。
// 来源：原 service_worker.js 内联 blob 的第 1 段与 V()（见 tools/oneoff/split-blob.mjs）。
// 约定：本文件**零副作用**——import 时不打开库、不注册监听，页面侧可安全 import 常量。
export const DB_NAME = 'moox';
export const DB_VERSION = 1;

${seg1}

// 升级函数：把版本表里 oldVersion+1..newVersion 的 schema 逐级建出来。
// 注意：当前实现只认版本 1（见 docs/architecture/blob-upgrade-plan.md 阶段 1）。
${vCode}

export const SCHEMA = t;
export const openDb = _;
export const migrate = V;
`;

const glue = `// SW 业务胶水：默认设置、安装/启动钩子、消息路由、窗口与标签工具。
// 来源：原 service_worker.js 内联 blob 的第 2-8 段；逻辑未改，仅把 open 调用改为
// openDb(DB_NAME, DB_VERSION, ...) 并使用本模块常量。
import { DB_NAME, DB_VERSION, openDb, migrate } from './idb-lib.js';

// 业务常量（原在段1，与库无耦合）
const ${bizConsts};

${adapt(seg234)}

${adapt(seg5NoV)}

${adapt(seg6)}

${adapt(seg78)}
`;

fs.writeFileSync(path.join(ROOT, 'js/sw/idb-lib.js'), lib);
fs.writeFileSync(path.join(ROOT, 'js/sw/blob-glue.js'), glue);
console.log(JSON.stringify({ lib: lib.length, glue: glue.length, vCode: vCode.length }));
