// 扩展启动守卫：headless Chromium/Edge 加载扩展，抓未捕获异常并核对真实扩展 SW 与 chrome.runtime.id。
// P-102 修复：
//  ① 显式浏览器探测：MOOX_EDGE 覆盖 > .chromium-e2e/.cfte2e/chrome-win64/chrome.exe > .chromium-e2e/chrome-win/chrome.exe > 系统 Edge；
//  ② 补齐 --disable-features=DisableLoadExtensionCommandLineSwitch，NO_PROXY 确保 loopback 不被代理拦截；
//  ③ Playwright launchPersistentContext（remote-debugging-pipe 不占固定端口；若显式给 MOOX_BOOT_PORT 则透传调试端口），
//     BOOT-01/BOOT-03 要求非空扩展上下文（真实 service_worker target 且 chrome.runtime.id 匹配），不在 0 上下文空过；
//  ④ 先算 fail、打印 SUMMARY、设 process.exitCode；finally 中 await ctx.close() 优雅退出，最后再带重试清理 profile，
//     清理失败只打 WARN 绝不改变退出码。
// 用法：node tests/client/extension-boot.mjs [repo-root]；退出码 0=通过。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { stageCleanExtension } from './clean-ext-payload.mjs';

process.env.NO_PROXY = process.env.NO_PROXY ? process.env.NO_PROXY + ',127.0.0.1,localhost' : '127.0.0.1,localhost';
process.env.no_proxy = process.env.NO_PROXY;
// 让 Playwright 把浏览器 stderr 打印出来，同时我们在下面 tee 到 chunks 里做 Uncaught 扫描
process.env.DEBUG = process.env.DEBUG ? process.env.DEBUG + ',pw:browser' : 'pw:browser';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));

const firstExisting = (list) => list.filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch { return false; } });
const EDGE = firstExisting([
  process.env.MOOX_EDGE,
  path.join(ROOT, '.chromium-e2e', '.cfte2e', 'chrome-win64', 'chrome.exe'),
  path.join(ROOT, '.chromium-e2e', 'chrome-win', 'chrome.exe'),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
]);
const PW = firstExisting([
  process.env.MOOX_PW,
  process.env.TPIR_PW,
  path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'),
  path.join(ROOT, 'tests', 'vendor', 'playwright-core'),
]);
// Chrome 对未打包扩展目录有文件监听：加载只含扩展载荷的干净暂存目录，避免主仓 artifacts/ 下大量副本导致 launch 卡死
const STAGE = stageCleanExtension(ROOT, 'moox-boot-guard-ext-');
const EXT_DIR = STAGE.extDir;
const PROF = STAGE.profDir;
const WAIT_MS = Number(process.env.MOOX_BOOT_WAIT_MS || 20000);

let pass = 0, fail = 0;
const check = (id, ok, d) => { console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${d}`); ok ? pass++ : fail++; };

const { chromium } = require(PW);

let ctx = null;
const chunks = [];
const origStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, enc, cb) => {
  try { chunks.push(String(chunk)); } catch { /* ignore */ }
  return origStderrWrite(chunk, enc, cb);
};

try {
  if (!EDGE) throw new Error('缺少可用 Chromium/Edge（可设 MOOX_EDGE）');
  if (!PW) throw new Error('缺少 playwright-core（设 MOOX_PW 或确保 .e2e-tools/node_modules/playwright-core 存在）');
  fs.mkdirSync(PROF, { recursive: true });

  const args = [
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu',
    '--enable-logging=stderr', '--v=0',
  ];
  if (Number(process.env.MOOX_BOOT_PORT)) args.push(`--remote-debugging-port=${Number(process.env.MOOX_BOOT_PORT)}`);

  ctx = await chromium.launchPersistentContext(PROF, {
    executablePath: EDGE,
    headless: true,
    timeout: Math.max(150000, WAIT_MS),
    args,
    ignoreDefaultArgs: ['--disable-extensions'],
  });

  // 收集页面与 worker 的未捕获异常
  const runtimeErrors = [];
  ctx.on('weberror', (we) => { try { runtimeErrors.push(String(we.error()?.message || we)); } catch { runtimeErrors.push('weberror'); } });
  for (const p of ctx.pages()) p.on('pageerror', (e) => runtimeErrors.push(String(e && e.message || e)));

  // 等扩展 service_worker 出现
  const t0 = Date.now();
  let sw = null;
  while (Date.now() - t0 < WAIT_MS) {
    const sws = ctx.serviceWorkers();
    sw = sws.find((w) => /chrome-extension:\/\//.test(w.url()) && /\/service_worker\.js/.test(w.url())) || null;
    if (sw) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  let extId = '', runtimeId = null;
  if (sw) {
    extId = new URL(sw.url()).host;
    runtimeId = await sw.evaluate(() => chrome.runtime && chrome.runtime.id).catch(() => null);
  }

  const browserLog = chunks.join('');
  const logUncaught = browserLog.split(/\r?\n/).filter((l) => /Uncaught|Unhandled promise rejection/i.test(l) && /chrome-extension:\/\//.test(l));
  const allUncaught = [...logUncaught, ...runtimeErrors.filter((m) => m)];
  const swOk = !!sw && extId.length > 5 && runtimeId === extId;

  check('BOOT-01 扩展加载期间无未捕获异常', allUncaught.length === 0 && !!sw,
    allUncaught.length ? allUncaught.slice(0, 3).join(' || ').slice(0, 260) : (sw ? `no uncaught; browser=${EDGE}` : 'no service_worker (empty extension context)'));
  check('BOOT-03 扩展被加载（SW target 存在且 runtime.id 匹配）', swOk,
    sw ? `url=${sw.url()} runtime.id=${runtimeId}` : 'no service_worker target');
  check('BOOT-02 确实加载了扩展上下文', !!sw && !!runtimeId,
    `swUrl=${sw ? sw.url() : 'none'} runtime.id=${runtimeId} stderrBytes=${browserLog.length}`);
} catch (e) {
  process.stderr.write = origStderrWrite;
  check('BOOT-01 扩展加载期间无未捕获异常', false, 'harness: ' + e.message);
  check('BOOT-03 扩展被加载（SW target 存在且 runtime.id 匹配）', false, 'harness: ' + e.message);
  check('BOOT-02 确实加载了扩展上下文', false, 'harness: ' + e.message);
} finally {
  process.stderr.write = origStderrWrite;
  if (ctx) { try { await ctx.close(); } catch (e) { console.warn('WARN ctx.close: ' + e.message); } }
}

console.log(`SUMMARY pass=${pass} fail=${fail} total=${pass + fail}`);
process.exitCode = fail ? 1 : 0;
STAGE.cleanup();
