// 静态检查：把产品源白名单目录下所有 .js 按 **ESM 模块**语法解析一遍。
// 背景：2026-11-25 抽取 reader-blocks 时把 `async function` 断成 `async` + 换行 + `function`，
// `node --check`（按脚本解析）放行，但浏览器按模块解析直接抛 "Unexpected reserved word"，
// 整个稍后读页面白屏——而该模块是懒加载的，启动守卫也发现不了。
// P-116：只扫描显式产品白名单（目录 js/、client-core/、shared/、server/src/web/ 与根文件 service_worker.js），
// 不再全仓递归，避免 _tpir/评审副本/.chromium-e2e 浏览器资源里的 .js 污染模块计数与门禁结果。
// 若未来新增产品源目录，须同步加入 PRODUCT_DIRS。
// 用法：node --experimental-vm-modules tools/check-esm.mjs [repo-root | --repo <dir>]
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

export const PRODUCT_DIRS = Object.freeze(['js', 'client-core', 'shared', 'server/src/web']);
export const PRODUCT_FILES = Object.freeze(['service_worker.js']);
const SKIP = new Set(['vendor', 'node_modules', 'dist']);

export function collectProductFiles(root) {
  const absRoot = path.resolve(root);
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.js')) files.push(p);
    }
  };
  for (const d of PRODUCT_DIRS) walk(path.join(absRoot, d));
  for (const f of PRODUCT_FILES) {
    const p = path.join(absRoot, f);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) files.push(p);
  }
  return files.sort();
}

export function checkEsm(root) {
  const absRoot = path.resolve(root);
  const files = collectProductFiles(absRoot);
  const bad = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    try {
      new vm.SourceTextModule(src, { identifier: f });
    } catch (e) {
      bad.push({ f: path.relative(absRoot, f), msg: e.message });
    }
  }
  return { files: files.map((f) => path.relative(absRoot, f)), bad };
}

function resolveRootArg(argv) {
  const i = argv.indexOf('--repo');
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  const pos = argv.find((a) => !a.startsWith('--'));
  return pos || '.';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ROOT = path.resolve(resolveRootArg(process.argv.slice(2)));
  const { files, bad } = checkEsm(ROOT);
  if (bad.length) {
    console.log(`FAIL esm-parse: ${bad.length}/${files.length} 个文件按模块语法解析失败`);
    for (const b of bad) console.log(`  - ${b.f}: ${b.msg}`);
    process.exit(1);
  }
  console.log(`PASS esm-parse: ${files.length} 个模块语法正常`);
  process.exit(0);
}
