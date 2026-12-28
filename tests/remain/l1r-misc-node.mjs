// L1R 非浏览器静态 + 轻量动态核验（A-316 / A-317 / A-311 / A-320 / A-321 与 A-309/A-319 结构复核）。
// 机制说明：在 base-red 快照中，runner 以 base（6e6fc2b）全部 git blob 为基础物化，
// 仅 overlay tests/remain/、tests/server-ts/s-server-remain-*.test.ts 等白名单文件。
// 因此本测试文件在 base-red 下保留新版，而它读取的
//   server/scripts/xcheck.mjs、server/src/routes/legacy-v1.ts、server/src/web/assistant/ai.js、
//   tests/client/web-s-journeys.mjs、tests/server-ts/s-server-mail-sync.test.ts、tests/shared/s-ext-settings.test.mjs
// 均不在 overlay 白名单内（或不属于测试 overlay 前缀），读到的是 base 原版源码 → 本脚本在 base 必红、fixed 必绿。
// 退出码严格遵循 runner 契约：fixed rc=0；base rc=1（断言失败收集后以 emitResult(payload, false) 退出，绝不 rc=2）。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { emitResult } from '../ci/remain-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const checks = [];
function check(id, ok, detail = '') {
  checks.push({ id, ok: Boolean(ok), detail: String(detail ?? '').slice(0, 600) });
}
async function section(id, fn) {
  try {
    await fn();
  } catch (e) {
    check(`${id}:completed-without-exception`, false, String((e && e.stack) || e).slice(0, 500));
  }
}

// 提取顶层函数源码（先配对参数列表圆括号，跳过参数解构 {}，再配对函数体花括号）
function extractFunction(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('marker not found: ' + marker);
  const parenStart = src.indexOf('(', start);
  if (parenStart < 0) throw new Error('parameter list not found: ' + marker);
  let pDepth = 0;
  let paramEnd = -1;
  for (let i = parenStart; i < src.length; i++) {
    if (src[i] === '(') pDepth++;
    else if (src[i] === ')') {
      pDepth--;
      if (pDepth === 0) { paramEnd = i; break; }
    }
  }
  if (paramEnd < 0) throw new Error('unbalanced parameter list for ' + marker);
  const openIdx = src.indexOf('{', paramEnd);
  if (openIdx < 0) throw new Error('body open brace not found: ' + marker);
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced function block for ' + marker);
}

function idbOpenOnce(idb, name, version, onUpgrade) {
  return new Promise((resolve, reject) => {
    const r = idb.open(name, version);
    if (onUpgrade) r.onupgradeneeded = onUpgrade;
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(Object.assign(new Error('idb open failed: ' + (r.error && r.error.name)), { codeName: r.error && r.error.name }));
  });
}

async function runAll() {
  await section('A-311', async () => {
    const src = readRel('tests/client/web-s-journeys.mjs');
    const hasWinBranch = src.includes("process.platform === 'win32'");
    const killerIdx = src.indexOf('taskkill');
    const aroundKiller = killerIdx >= 0 ? src.slice(Math.max(0, killerIdx - 200), killerIdx + 500) : '';
    const hasErrorListener = /\.on\(\s*'error'/.test(aroundKiller) || /\.on\(\s*"error"/.test(aroundKiller);
    const hasPosixKill = src.includes("srv.kill('SIGKILL')") || src.includes('srv.kill("SIGKILL")');
    const hasBareSpawn = src.includes("spawn('taskkill', ['/PID', String(srv.pid), '/T', '/F']);");
    check('A-311:platform-branch-and-error-listener', hasWinBranch && hasErrorListener && hasPosixKill && !hasBareSpawn,
      JSON.stringify({ hasWinBranch, hasErrorListener, hasPosixKill, hasBareSpawn }));
  });

  await section('A-320', async () => {
    const src = readRel('tests/server-ts/s-server-mail-sync.test.ts');
    const hasHelper = /async function waitForOtp\(/.test(src) && /await waitForOtp\(dir, email/.test(src);
    const hasPollingLoop = /setTimeout\(r, 100\)/.test(src) || /setTimeout\(r,\s*100\)/.test(src);
    const hasOldBareRead = src.includes('const outboxFile = fs.readdirSync(path.join(dir, "outbox"))');
    check('A-320:outbox-otp-polled-instead-of-bare-readdir', hasHelper && hasPollingLoop && !hasOldBareRead,
      JSON.stringify({ hasHelper, hasPollingLoop, hasOldBareRead }));
  });

  await section('A-321', async () => {
    const src = readRel('tests/shared/s-ext-settings.test.mjs');
    check('A-321:upgrade-condition-uses-oldVersion', src.includes('version > oldVersion') && !src.includes('if (isNew || r.onupgradeneeded)'),
      'source version guard must compare version > oldVersion');

    // 动态执行 fake indexedDB 工厂（在独立 vm 沙箱内实例化，不执行测试文件顶层逻辑）
    const factorySrc = extractFunction(src, 'function makeFakeIndexedDB()');
    const sandbox = { setTimeout, clearTimeout, queueMicrotask, structuredClone };
    const makeFakeIndexedDB = vm.runInNewContext(`(${factorySrc})`, sandbox);
    const idb = makeFakeIndexedDB();

    let upgradeCalls = 0;
    let storeVisibleOnReopen = false;
    const db1 = await idbOpenOnce(idb, 'l1r-db', 1, (ev) => {
      upgradeCalls += 1;
      ev.result.createObjectStore('items', { keyPath: 'id' });
    });
    const hasStore1 = db1.objectStoreNames.contains('items');
    const db2 = await idbOpenOnce(idb, 'l1r-db', 1, () => { upgradeCalls += 1; });
    storeVisibleOnReopen = db2.objectStoreNames.contains('items');
    // 同版本二次 open 不得触发 onupgradeneeded（fixed: upgradeCalls===1；base 因函数对象恒真会再触发一次 → 2）
    check('A-321:same-version-reopen-does-not-fire-onupgradeneeded',
      upgradeCalls === 1 && hasStore1 && storeVisibleOnReopen,
      JSON.stringify({ upgradeCalls, hasStore1, storeVisibleOnReopen }));

    // 版本升级 open(name, 2) 仍应触发 onupgradeneeded（正向契约，base 与 fixed 均成立）
    let upgradeV2 = 0;
    await idbOpenOnce(idb, 'l1r-db', 2, () => { upgradeV2 += 1; });
    check('A-321:higher-version-open-still-fires-upgrade', upgradeV2 === 1, `upgradeV2=${upgradeV2}`);
  });

  await section('A-316', async () => {
    const xSrc = readRel('server/scripts/xcheck.mjs');
    const reqSrc = extractFunction(xSrc, 'async function req(');
    check('A-316:req-fetch-has-timeout-signal',
      reqSrc.includes('AbortSignal.timeout(15000)') && /signal\s*:/.test(reqSrc),
      'req() fetch must attach AbortSignal.timeout(15000) signal');

    check('A-316:sse-first-frame-and-anon-have-timeout',
      xSrc.includes('Promise.race') && xSrc.includes('SSE first frame timeout')
      && xSrc.includes('clearTimeout(firstTimer)') && xSrc.includes('AbortSignal.timeout(10000)'),
      'SSE first read must race a cleared 10s timer and anon fetch must carry timeout signal');

    // 动态验证：抽取真实 req()，对其在挂起连接上是否携带超时 signal 进行验证
    // 静态断言已核对字面 15000ms；此处将注入的 AbortSignal.timeout 压缩为 1200ms 以缩短测试耗时，
    // 若 req 未把 signal 传给 fetch，挂起服务会让请求在 4.5s 仍未拒绝 → base 必失败。
    const server = http.createServer(() => { /* 永不回包，模拟挂起端点 */ });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const FastAbortSignal = {
        timeout: (ms) => AbortSignal.timeout(Math.min(Number(ms) || 1200, 1200)),
        any: (signals) => AbortSignal.any(signals),
      };
      const reqFn = new Function('PORT', 'ORIGIN', 'AbortSignal', `return (${reqSrc});`)(port, 'chrome-extension://l1rtest', FastAbortSignal);
      let timer = null;
      const outcome = await Promise.race([
        Promise.resolve()
          .then(() => reqFn('GET', '/never-responds'))
          .then(() => ({ resolved: true }), (e) => ({ rejected: true, name: String((e && e.name) || 'Error'), message: String((e && e.message) || e) })),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ hung: true }), 4500); }),
      ]);
      if (timer) clearTimeout(timer);
      check('A-316:req-rejects-on-hanging-endpoint-with-timeout-signal',
        Boolean(outcome && outcome.rejected && !outcome.hung),
        JSON.stringify(outcome));
    } finally {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });

  await section('A-317-static', async () => {
    const src = readRel('server/src/routes/legacy-v1.ts');
    check('A-317:authError-zh-slot-uses-zhFallback',
      src.includes('return fail(request, reply, status, zhFallback, msg || enFallback);')
      && !src.includes('return fail(request, reply, status, msg || zhFallback, msg || enFallback);'),
      'authError must pass zhFallback into zh slot');
  });

  await section('ai-js-static', async () => {
    const ai = readRel('server/src/web/assistant/ai.js');
    check('A-309:pullSessions-preserves-local-dirty-sessions',
      ai.includes('dirtyIds') && ai.includes('pushTimers.has(ls.id)') && ai.includes('!deletedIds.has(ls.id)'),
      'pullSessions must merge keeping dirty/generating local session refs');
    check('A-319:bounded-retry-with-guards-and-cleanup',
      ai.includes('MAX_SAVE_RETRIES') && ai.includes('saveRetries') && ai.includes('canSaveSession(sid, s)'),
      'saveSoon must have bounded retry with canSaveSession guard');
  });
}

let outerFatal = null;
try {
  await runAll();
} catch (e) {
  outerFatal = String((e && e.stack) || e);
  check('outer:no-unexpected-exception', false, outerFatal);
}
const failed = checks.filter((c) => !c.ok);
emitResult({
  id: 'l1r-misc-node',
  ledgerIds: ['A-316', 'A-317', 'A-311', 'A-320', 'A-321', 'A-309', 'A-319'],
  total: checks.length,
  passed: checks.length - failed.length,
  failedIds: failed.map((f) => f.id),
  checks,
}, failed.length === 0 && checks.length > 0);
