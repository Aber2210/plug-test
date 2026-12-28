// Moox v5：插件端 better-auth 官方客户端 SDK 单文件 ESM bundle 构建脚本。
//
// 用途：扩展（MV3）无构建管线、禁 eval 与远程代码（CSP 'self'），而 js/auth.js 需要引用
// better-auth 官方客户端 SDK——因此把 server/node_modules 里的 better-auth/client 打成
// 一个自包含 ESM 文件 vendor 进 js/vendor/，供扩展各上下文（SW/页面）直接 import。
//
// 用法（在 server/ 下执行）：
//   node scripts/build-auth-client.mjs
//
// esbuild 来源：复用 server devDependency `tsup` 自带的传递依赖 esbuild（node_modules/esbuild，
// 版本以 lockfile 为准），**不新增任何 devDep**；独立安装时 `npm i -D esbuild` 亦可。
//
// 产物：js/vendor/better-auth-client.mjs（构建生成物，勿手工追改；升级 better-auth 后重跑本脚本）。
// 产物校验（本脚本自动执行）：单文件无外部 import、无动态 import、无 eval/new Function、
// 无远程代码加载——满足 MV3 CSP（script-src 'self'）。
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '..');
const repoRoot = path.resolve(serverRoot, '..');

const entry = path.join(serverRoot, 'tools', 'auth-client-entry.mjs');
const outfile = path.join(repoRoot, 'js', 'vendor', 'better-auth-client.mjs');

// 来源包与版本（写入文件头，便于审计与升级排查）
const pkg = require(path.join(serverRoot, 'node_modules', 'better-auth', 'package.json'));
const banner = `// Moox v5 vendor bundle：better-auth 官方客户端 SDK（单文件 ESM，构建生成物——请勿手工追改）
// 来源：better-auth@${pkg.version}（入口 server/tools/auth-client-entry.mjs：better-auth/client + better-auth/client/plugins）
// 构建：cd server && node scripts/build-auth-client.mjs（esbuild --bundle --format=esm --platform=browser --minify）
// 说明：MV3 CSP 禁 eval/远程代码，产物必须自包含；升级 better-auth 版本后须重跑构建并回归 tests/e2e-b33-account.ps1
`;

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',      // 浏览器目标：不注入 Node 内置依赖（客户端 SDK 本身 isomorphic）
  target: ['es2022'],       // MV3 SW / Chrome 内核足够
  minify: true,
  legalComments: 'eof',     // MIT 许可注释保留在文件尾
  banner: { js: banner },
  sourcemap: false,         // vendor 产物不随包 sourcemap（避免泄露源码结构，且扩展无需调试映射）
  logLevel: 'info',
});

// ---- 产物合规校验（MV3 红线：无外部代码、无 eval） ----
const code = fs.readFileSync(outfile, 'utf8');
const problems = [];
if (/^\s*import\s[^"']*from\s*['"]([^.'"])/m.test(code) || /^\s*export\s+[^;{]*from\s*['"]\.?[^.]/m.test(code)) {
  problems.push('存在外部静态 import/export from（bundle 不自包含）');
}
if (/\bimport\s*\(/.test(code)) problems.push('存在动态 import()（MV3 静态依赖约束）');
if (/\beval\s*\(/.test(code) || /\bnew\s+Function\s*\(/.test(code) || /document\.write\s*\(/.test(code)) {
  problems.push('存在 eval / new Function / document.write（MV3 CSP 禁止）');
}
// 相对引用（./xxx.js）在单文件产物中同样不允许——避免扩展内缺失文件导致运行期失败
if (/from\s*['"]\.\.?\/[^'"]*['"]/.test(code)) problems.push('存在相对路径引用');
if (problems.length) {
  console.error('[build-auth-client] 产物校验失败：\n- ' + problems.join('\n- '));
  process.exit(1);
}
const kb = (fs.statSync(outfile).size / 1024).toFixed(1);
console.log(`[build-auth-client] 产物校验通过：${outfile}（${kb} KB，better-auth@${pkg.version}）`);
