// WP3 底座修复专属探针（A-119 / P-117 / A-115 / A-107 / A-114 / A-122 / P-121 子项）。
// 可独立重复运行：纯 Node 单元断言 + 本地静态 HTTP（23500–23590 端口段自动择空）+ Playwright 驱动
// 真实 Chromium（.chromium-e2e/chrome-win/chrome.exe）。探针自带 chrome.storage 内存/localStorage 桩，
// 不依赖并行 WP 正在修改的 background.js / 真实 SW；测试完关闭自管 browser 与 HTTP server。
// 用法：node tests/client/wp3-base-probe.mjs [repo-root] [--unit-only]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv.find((a) => !a.startsWith('--') && !a.endsWith('.mjs') && a !== process.argv[0]) || path.join(HERE, '..', '..'));
const UNIT_ONLY = process.argv.includes('--unit-only');
const NODE_BIN = process.execPath;

let pass = 0, fail = 0;
const check = (id, ok, detail) => {
  console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${detail}`);
  ok ? pass++ : fail++;
};
const info = (msg) => console.log(`INFO ${msg}`);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const gitShow = (rel) => {
  try { return execFileSync('git', ['show', `HEAD:${rel}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { return null; }
};

// ---------- 1. check-cycles（真实仓库 0 环 + 合成环样本必须 exit 1） ----------
{
  const out = execFileSync(NODE_BIN, [path.join(ROOT, 'tools/check-cycles.mjs'), ROOT], { encoding: 'utf8' });
  check('CYC-01 real repo acyclic', /cyclicSccs=0 result=PASS/.test(out) && !/CYCLE/.test(out), out.trim());

  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || 'D:/Agent/.tmp', 'wp3-cyc-'));
  try {
    fs.mkdirSync(path.join(tmp, 'js'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'js/a.js'), "import { b } from './b.js';\nexport const a = 1;\n");
    fs.writeFileSync(path.join(tmp, 'js/b.js'), "import { a } from './a.js';\nexport const b = a;\n");
    fs.writeFileSync(path.join(tmp, 'js/c.js'), "// import x from './c.js' 注释不应算自环\nexport const c = 1;\n");
    let rc = 0, text = '';
    try { text = execFileSync(NODE_BIN, [path.join(ROOT, 'tools/check-cycles.mjs'), tmp], { encoding: 'utf8' }); }
    catch (e) { rc = e.status || 1; text = String(e.stdout || '') + String(e.stderr || ''); }
    check('CYC-02 detector catches cycle & ignores comments', rc === 1 && /js\/a\.js/.test(text) && /cyclicSccs=1/.test(text),
      `rc=${rc} ${text.trim().split('\n')[0] || ''}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- 2. nextListId 纯 Node 高熵安全整数断言 + HEAD 基线红证据 ----------
{
  const { nextListId, normalizeListId } = await import(pathToFileURL(path.join(ROOT, 'client-core/util.js')).href);
  const origNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    const ids = Array.from({ length: 10000 }, () => nextListId());
    const uniq = new Set(ids);
    check('LID-01 10k same-ms unique & safe int < 2^52',
      uniq.size === 10000 && ids.every((x) => Number.isSafeInteger(x) && x > 0 && x < 4503599627370496),
      `unique=${uniq.size}/10000 min=${Math.min(...ids)} max=${Math.max(...ids)}`);
  } finally { Date.now = origNow; }
  check('LID-02 normalizeListId compat', normalizeListId(12345) === 12345 && normalizeListId('67890') === 67890 && Number.isSafeInteger(normalizeListId('bad-id')),
    'passthrough & string parse ok');

  const m1 = await import(pathToFileURL(path.join(ROOT, 'client-core/util.js')).href + '?inst=1');
  const m2 = await import(pathToFileURL(path.join(ROOT, 'client-core/util.js')).href + '?inst=2');
  const s1 = new Set(Array.from({ length: 5000 }, () => m1.nextListId()));
  let crossDup = 0;
  for (let i = 0; i < 5000; i++) { const v = m2.nextListId(); if (s1.has(v)) crossDup++; }
  check('LID-03 two module instances 5k+5k no overlap', s1.size === 5000 && crossDup === 0, `s1=${s1.size} crossDup=${crossDup}`);

  const baseSrc = gitShow('client-core/util.js');
  if (baseSrc) {
    const bm = await import('data:text/javascript;base64,' + Buffer.from(baseSrc).toString('base64'));
    const origN = Date.now;
    Date.now = () => 1700000000000;
    let baseIds;
    try { baseIds = Array.from({ length: 1500 }, () => bm.nextListId()); } finally { Date.now = origNow; }
    const dupCount = baseIds.length - new Set(baseIds).size;
    check('RED-A122 baseline nextListId collides on 1500 same-ms calls', dupCount === 500, `baseline duplicates=${dupCount} (expected 500)`);
  }
}

// ---------- 3. timeouts 常量契约 ----------
{
  const { MSG_TIMEOUTS, msgTimeoutForType } = await import(pathToFileURL(path.join(ROOT, 'client-core/timeouts.js')).href);
  const ok = MSG_TIMEOUTS.defaultMs > MSG_TIMEOUTS.swHttpMs
    && MSG_TIMEOUTS.swHttpMs === 30000 && MSG_TIMEOUTS.defaultMs === 35000
    && MSG_TIMEOUTS.orderPayMs === 45000 && MSG_TIMEOUTS.aiTaskMs >= 70000
    && MSG_TIMEOUTS.syncImportMs >= 60000 && MSG_TIMEOUTS.syncImportMs <= 90000
    && MSG_TIMEOUTS.readMs >= 10000 && MSG_TIMEOUTS.readMs <= 15000;
  check('TIME-01 tier constants align > SW HTTP budget', ok, JSON.stringify(MSG_TIMEOUTS));
  check('TIME-02 type mapping & legacy override',
    msgTimeoutForType('subscription.order') === 45000 && msgTimeoutForType('ai.summarizeReadLater') === 75000
    && msgTimeoutForType('subscription.get') === 15000 && msgTimeoutForType('readlater.list') === 15000
    && msgTimeoutForType('readlater.importMerge') === 90000 && msgTimeoutForType('unknown.thing') === 35000
    && msgTimeoutForType('subscription.get', { timeout: 10000 }) === 10000 && msgTimeoutForType('x', { timeoutMs: 777 }) === 777,
    'mapping verified');
}

if (!UNIT_ONLY) {
  const require = createRequire(import.meta.url);
  let chromium;
  try { ({ chromium } = require(path.join(ROOT, '.e2e-tools/node_modules/playwright-core'))); }
  catch (e) { throw new Error('缺少 .e2e-tools/node_modules/playwright-core：' + e.message); }

  const chromeCandidates = [
    process.env.MOOX_CHROME,
    path.join(ROOT, '.chromium-e2e/chrome-win/chrome.exe'),
    path.join(ROOT, '.chromium-e2e/chrome-win64/chrome.exe'),
    path.join(ROOT, '.chromium-e2e/.cfte2e/chrome-win64/chrome.exe'),
  ].filter(Boolean);
  const chromeExe = chromeCandidates.find((p) => fs.existsSync(p));
  if (!chromeExe) throw new Error('未找到本地 Chromium 可执行文件');

  // ---------- 页面/ESM 静态资源经 Playwright context.route 虚拟 HTTPS 源拦截（无需本地 TCP 端口） ----------
  // 避免 Windows EDR/代理对高频 loopback HTTP 连接的透明转发导致测试偶发超时；https 源保证 isSecureContext=true（WebCrypto 可用）。
  const baseCommonSrc = gitShow('js/common.js');
  const baseStreamSrc = gitShow('client-core/ai-stream.js');
  const rewriteImports = (src) => src
    .replace(/from\s+['"]\.\/auth\.js['"]/g, "from '/js/auth.js'")
    .replace(/from\s+['"]\.\//g, "from '/js/")
    .replace(/from\s+['"]\.\.\/client-core\//g, "from '/client-core/");

  const ORIGIN = 'https://wp3.local';

  // chrome.* 最小桩：storage.local 落 localStorage（跨页/重载一致），sendMessage 转交 window.__swMock
  const addChromeStub = (context) => context.addInitScript(() => {
    const PREFIX = '__mxstub__:';
    const listeners = [];
    const storeApi = {
      async get(keys) {
        const out = {};
        const read = (k) => {
          const raw = localStorage.getItem(PREFIX + k);
          return raw == null ? undefined : JSON.parse(raw);
        };
        if (keys == null) {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(PREFIX)) out[k.slice(PREFIX.length)] = JSON.parse(localStorage.getItem(k));
          }
          return out;
        }
        if (typeof keys === 'string') { const v = read(keys); if (v !== undefined) out[keys] = v; return out; }
        if (Array.isArray(keys)) { for (const k of keys) { const v = read(k); if (v !== undefined) out[k] = v; } return out; }
        for (const [k, dflt] of Object.entries(keys)) { const v = read(k); out[k] = v !== undefined ? v : dflt; }
        return out;
      },
      async set(obj) {
        const changes = {};
        for (const [k, v] of Object.entries(obj || {})) {
          const prev = localStorage.getItem(PREFIX + k);
          localStorage.setItem(PREFIX + k, JSON.stringify(v));
          changes[k] = { oldValue: prev ? JSON.parse(prev) : undefined, newValue: v };
        }
        for (const fn of listeners) { try { fn(changes, 'local'); } catch { /* ignore */ } }
      },
      async remove(keys) {
        for (const k of [].concat(keys)) localStorage.removeItem(PREFIX + k);
      },
      async clear() {
        const ks = [];
        for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(PREFIX)) ks.push(k); }
        ks.forEach((k) => localStorage.removeItem(k));
      },
    };
    const runtimeObj = {
      id: 'wp3-probe', lastError: null,
      getManifest: () => ({ version: '0.0.0-probe' }),
      getURL: (p) => location.origin + '/' + String(p).replace(/^\//, ''),
      sendMessage: (msg, cb) => {
        const mock = window.__swMock;
        if (typeof mock === 'function') return mock(msg, cb);
        if (cb) cb(undefined);
        return undefined;
      },
      onMessage: { addListener() {}, removeListener() {} },
      onInstalled: { addListener() {} }, onStartup: { addListener() {} },
    };
    const stub = {
      runtime: runtimeObj,
      storage: { local: storeApi, session: storeApi, onChanged: { addListener(fn) { listeners.push(fn); }, removeListener() {} } },
      tabs: { create: async () => ({}), query: async () => [] },
      windows: { create: async () => ({}), getLastFocused: async () => ({ id: 1 }) },
      i18n: { getMessage: () => '' },
    };
    try { Object.defineProperty(window, 'chrome', { value: stub, configurable: true, writable: true }); }
    catch { window.chrome = stub; }
    window.__swMock = null;
  });

  const browser = await chromium.launch({
    executablePath: chromeExe, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-proxy-server',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
  });
  const context = await browser.newContext();
  await context.route('https://wp3.local/**', async (route) => {
    const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
    const fulfill = (status, body, contentType = 'text/plain; charset=utf-8') =>
      route.fulfill({ status, contentType, body, headers: { 'cache-control': 'no-store' } });
    try {
      if (pathname === '/probe.html') {
        await fulfill(200, `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
          <link rel="stylesheet" href="/css/ui.css"><link rel="stylesheet" href="/css/home.css">
          <script src="/js/theme-presets.js"></script><script src="/js/theme-boot.js"></script>
          </head><body><div id="root"></div></body></html>`, MIME['.html']);
        return;
      }
      if (pathname === '/config.json') { await fulfill(200, '{}', MIME['.json']); return; }
      if (pathname === '/api/v2/plans') { await fulfill(200, JSON.stringify({ plans: {}, ui: {} }), MIME['.json']); return; }
      if (pathname === '/__base__/js/common.js' && baseCommonSrc) {
        await fulfill(200, rewriteImports(baseCommonSrc), MIME['.js']); return;
      }
      if (pathname === '/__base__/client-core/ai-stream.js' && baseStreamSrc) {
        await fulfill(200, baseStreamSrc.replace(/from\s+['"]\.\/err\.js['"]/g, "from '/client-core/err.js'"), MIME['.js']); return;
      }
      const rel = pathname.replace(/^\/+/, '');
      const full = path.resolve(ROOT, rel);
      if (!full.startsWith(ROOT + path.sep) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        await fulfill(404, 'not found'); return;
      }
      await fulfill(200, fs.readFileSync(full), MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
    } catch (e) {
      await route.abort('failed').catch(() => {});
    }
  });
  await addChromeStub(context);
  const browserErrors = [];

  try {
    // ================= A-115：SSE [DONE] / EOF 无 [DONE] / error 帧 =================
    info('STAGE browser launch ok -> A115');
    const page = await context.newPage();
    page.on('pageerror', (e) => browserErrors.push(String(e)));
    if (process.env.MOOX_PROBE_VERBOSE) page.on('console', (m) => console.log('BROWSER:', m.text()));
    await page.goto(ORIGIN + '/probe.html');

    const a115 = await page.evaluate(async ({ baseStreamUrl }) => {
      const results = {};
      const mkResp = (chunks, opts = {}) => {
        let cancelled = false;
        const stream = new ReadableStream({
          start(ctrl) {
            for (const c of chunks) ctrl.enqueue(new TextEncoder().encode(c));
            if (opts.close) ctrl.close();
          },
          cancel() { cancelled = true; },
        });
        const resp = new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        resp.__isCancelled = () => cancelled;
        return resp;
      };
      const withFetch = async (fn) => {
        const orig = window.fetch;
        let madeResp = null;
        try {
          window.fetch = async () => { madeResp = fn.makeResp(); return madeResp; };
          return { value: await fn.run(), resp: madeResp };
        } catch (e) { return { error: e, resp: madeResp }; }
        finally { window.fetch = orig; }
      };

      const loadPair = async (url) => import(url);
      const fixed = await loadPair('/client-core/ai-stream.js?wp3=1');
      const deltas = [
        'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"世界"}}]}\n\n',
        'data: [DONE]\n\n',
      ];

      // 1) 基线：[DONE] 后流保持打开（基线应卡死至 700ms race 超时）。
      // 注意基线 promise 在 race 后仍挂起，故必须立即恢复 window.fetch，避免污染后续测试。
      const baseMod = await loadPair(baseStreamUrl + '?b=1');
      const origFetchForBase = window.fetch;
      let b1;
      try {
        window.fetch = async () => mkResp(deltas, { close: false });
        b1 = await Promise.race([
          baseMod.aiChatStream({ baseUrl: 'https://x.test/v1', apiKey: 'k', messages: [], onDelta() {} })
            .then((v) => ({ state: 'resolved', v }), (e) => ({ state: 'rejected', err: String(e) })),
          new Promise((r) => setTimeout(() => r({ state: 'still-pending' }), 700)),
        ]);
      } finally { window.fetch = origFetchForBase; }
      results.baseDoneHang = b1.state;

      // 2) 修复后：[DONE] 后流保持打开 → 快速返回全文、onDone 一次、finally cancel 底层流
      let doneCalls = 0, errCalls = 0;
      const t0 = performance.now();
      const r1 = await withFetch({
        makeResp: () => mkResp(deltas, { close: false }),
        run: () => fixed.aiChatStream({ baseUrl: 'https://x.test/v1', apiKey: 'k', messages: [], onDelta() {}, onDone: () => doneCalls++, onError: () => errCalls++ }),
      });
      results.fixedDone = { ms: Math.round(performance.now() - t0), content: r1.value, cancelled: r1.resp && r1.resp.__isCancelled(), doneCalls, errCalls, err: r1.error ? r1.error.message : null };

      // 3) 修复后：EOF 未收到 [DONE] → onError 一次（interrupted=true）、不调 onDone、保留已收 delta、reject
      doneCalls = 0; errCalls = 0;
      let seenErr = null, partialAtErr = null;
      const r2 = await withFetch({
        makeResp: () => mkResp(deltas.slice(0, 2), { close: true }),
        run: () => fixed.aiChatStream({
          baseUrl: 'https://x.test/v1', apiKey: 'k', messages: [],
          onDelta() {}, onDone: () => doneCalls++, onError: (e) => { errCalls++; seenErr = e; partialAtErr = e.partial; },
        }).catch((e) => { results.fixedEofRejectedWith = e; return undefined; }),
      });
      results.fixedEof = { errCalls, doneCalls, interrupted: seenErr && seenErr.interrupted, partial: partialAtErr, rejected: results.fixedEofRejectedWith && results.fixedEofRejectedWith.interrupted, msg: seenErr && seenErr.message };

      // 4) 修复后：event: error 帧 → 报错不当 delta 文本拼接
      doneCalls = 0; errCalls = 0;
      const evChunks = [
        'data: {"choices":[{"delta":{"content":"前半"}}]}\n\n',
        'event: error\ndata: {"message":"上游额度已用尽","code":"QUOTA_EXCEEDED"}\n\n',
      ];
      const r3 = await withFetch({
        makeResp: () => mkResp(evChunks, { close: false }),
        run: () => fixed.aiChatStream({
          baseUrl: 'https://x.test/v1', apiKey: 'k', messages: [],
          onDelta: (full) => { results.evDeltaText = full; }, onDone: () => doneCalls++, onError: (e) => { errCalls++; seenErr = e; },
        }).catch(() => undefined),
      });
      results.fixedEventError = { errCalls, doneCalls, interrupted: seenErr && seenErr.interrupted, msg: seenErr && seenErr.message, deltaText: results.evDeltaText };

      // 5) data 内 error 对象（无 event: 行）→ 报错不当 delta
      errCalls = 0; seenErr = null;
      await withFetch({
        makeResp: () => mkResp(['data: {"error":{"message":"upstream overloaded"}}\n\n'], { close: true }),
        run: () => fixed.aiChatStream({
          baseUrl: 'https://x.test/v1', apiKey: 'k', messages: [],
          onDelta() {}, onError: (e) => { errCalls++; seenErr = e; },
        }).catch(() => undefined),
      });
      results.fixedDataError = { errCalls, msg: seenErr && seenErr.message };
      return results;
    }, { baseStreamUrl: ORIGIN + '/__base__/client-core/ai-stream.js' });

    check('RED-A115 baseline hangs after [DONE] when stream stays open', a115.baseDoneHang === 'still-pending', `baseline state=${a115.baseDoneHang}`);
    check('A115-01 [DONE] breaks outer immediately + cancel + onDone once',
      a115.fixedDone && a115.fixedDone.content === '你好世界' && a115.fixedDone.ms < 400 && a115.fixedDone.cancelled === true
      && a115.fixedDone.doneCalls === 1 && a115.fixedDone.errCalls === 0,
      JSON.stringify(a115.fixedDone));
    check('A115-02 EOF without [DONE] → interrupted error, keeps partial, no onDone',
      a115.fixedEof && a115.fixedEof.errCalls === 1 && a115.fixedEof.doneCalls === 0 && a115.fixedEof.interrupted === true
      && a115.fixedEof.rejected === true && a115.fixedEof.partial === '你好世界' && /AI 流式读取失败|stream/i.test(a115.fixedEof.msg || ''),
      JSON.stringify(a115.fixedEof));
    check('A115-03 event:error frame triggers error not delta text',
      a115.fixedEventError && a115.fixedEventError.errCalls === 1 && a115.fixedEventError.doneCalls === 0
      && a115.fixedEventError.interrupted === true && a115.fixedEventError.deltaText === '前半' && a115.fixedEventError.msg.includes('上游额度已用尽'),
      JSON.stringify(a115.fixedEventError));
    check('A115-04 data.error object triggers error not delta text',
      a115.fixedDataError && a115.fixedDataError.errCalls === 1 && a115.fixedDataError.msg.includes('upstream overloaded'),
      JSON.stringify(a115.fixedDataError));

    // ================= A-119：主密钥并发原子生成（跨模块实例共享 IDB） =================
    info('STAGE A115 done -> A119');
    const keyRace = await page.evaluate(async ({ baseCommonUrl }) => {
      const clearKeys = () => new Promise((resolve, reject) => {
        const req = indexedDB.open('moox-secrets', 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('keys')) req.result.createObjectStore('keys', { keyPath: 'id' }); };
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('keys')) { db.close(); resolve(); return; }
          const tx = db.transaction('keys', 'readwrite');
          tx.objectStore('keys').clear();
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
        req.onerror = () => reject(req.error);
      });
      const readStoredKey = () => new Promise((resolve, reject) => {
        const req = indexedDB.open('moox-secrets', 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('keys', 'readonly');
          const g = tx.objectStore('keys').get('main');
          g.onsuccess = () => { resolve(g.result ? g.result.key : null); db.close(); };
          g.onerror = () => { reject(g.error); db.close(); };
        };
        req.onerror = () => reject(req.error);
      });
      const b64dec = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      const decryptWithIdbKey = async (key, env) => {
        const [ivB, ctB] = env.slice('enc:v1:'.length).split('.');
        try {
          const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64dec(ivB) }, key, b64dec(ctB));
          return new TextDecoder().decode(buf);
        } catch { return null; }
      };

      // 基线红：4 个独立模块实例并发首次 encryptSecret，随后用 IDB 最终存储的 key 解全部密文
      await clearKeys();
      const bases = await Promise.all([1, 2, 3, 4].map((i) => import(`${baseCommonUrl}?k=base${i}`)));
      const baseEnvs = await Promise.all(bases.map((m, mi) => Promise.all(Array.from({ length: 8 }, (_, j) => m.encryptSecret(`base-${mi}-${j}`)))));
      const allBaseEnvs = baseEnvs.flat();
      const storedBaseKey = await readStoredKey();
      const basePlain = await Promise.all(allBaseEnvs.map((e) => decryptWithIdbKey(storedBaseKey, e)));
      const baseUndecryptable = basePlain.filter((v) => v === null).length;

      // 修复后绿：清空后 4 个独立模块实例并发 32 次加密；IDB 唯一 key 能解全部，且全新模块实例也能解全部
      await clearKeys();
      const fixed = await Promise.all([1, 2, 3, 4].map((i) => import(`/js/common.js?k=fixed${i}`)));
      const fixedEnvs = (await Promise.all(fixed.map((m, mi) => Promise.all(Array.from({ length: 8 }, (_, j) => m.encryptSecret(`fixed-${mi}-${j}`)))))).flat();
      const storedFixedKey = await readStoredKey();
      const fixedPlain = await Promise.all(fixedEnvs.map((e) => decryptWithIdbKey(storedFixedKey, e)));
      const fresh = await import('/js/common.js?k=freshAfter');
      const freshPlain = await Promise.all(fixedEnvs.slice(0, 8).map((e) => fresh.decryptSecret(e)));
      // 已有密钥持久性：再次并发调用不改变 IDB key 身份/可解性
      const again = await fixed[0].encryptSecret('later-secret');
      const laterPlain = await fresh.decryptSecret(again);
      return {
        baseCount: allBaseEnvs.length, baseUndecryptable,
        fixedCount: fixedEnvs.length, fixedUndecryptable: fixedPlain.filter((v) => v === null).length,
        fixedAllMatch: fixedPlain.every((v, i) => v === `fixed-${Math.floor(i / 8)}-${i % 8}`),
        freshAllMatch: freshPlain.every((v, i) => v === `fixed-0-${i}`), laterPlain,
        hasStoredKey: !!storedFixedKey,
      };
    }, { baseCommonUrl: ORIGIN + '/__base__/js/common.js' });

    check('RED-A119 baseline put-race overwrites key → some envelopes undecryptable', keyRace.baseUndecryptable > 0, `baseline undecryptable=${keyRace.baseUndecryptable}/${keyRace.baseCount}`);
    check('A119-01 concurrent cross-instance init yields single IDB key decrypting all',
      keyRace.hasStoredKey && keyRace.fixedUndecryptable === 0 && keyRace.fixedAllMatch && keyRace.freshAllMatch && keyRace.laterPlain === 'later-secret',
      JSON.stringify(keyRace));

    // ================= A-107：sendMsg 分级超时、非幂等禁重发、下单幂等键 =================
    info('STAGE A119 done -> A107');
    const a107 = await page.evaluate(async ({ baseCommonUrl }) => {
      const base = await import(`${baseCommonUrl}?s=base1`);
      const fixed = await import(`/js/common.js?send=green1`);

      // ① 慢 handler 12s：基线默认 5s 误报超时 vs 修复后 readMs 15s 不提前失败（并行跑省时间）
      let slowCalls = 0;
      window.__swMock = (msg, cb) => {
        if (msg.type === 'readlater.list') {
          slowCalls++;
          setTimeout(() => { chrome.runtime.lastError = null; cb({ data: ['ok-' + msg.data?.tag] }); }, 12000);
          return;
        }
        cb({ data: null });
      };
      const bSlowP = base.sendMsg('readlater.list', { tag: 'base' });
      const fSlowP = fixed.sendMsg('readlater.list', { tag: 'fixed' });
      const t0 = performance.now();
      const bSlow = await bSlowP;
      const bMs = Math.round(performance.now() - t0);
      const fSlow = await fSlowP;
      const fMs = Math.round(performance.now() - t0);

      // ② 非幂等 subscription.order 遇 port closed：基线自动重发 vs 修复后只发 1 次
      const runPortClosed = async (fn) => {
        let calls = 0;
        const payloads = [];
        window.__swMock = (msg, cb) => {
          calls++; payloads.push(msg.data);
          chrome.runtime.lastError = { message: 'The message port closed before a response was received.' };
          cb(undefined);
          chrome.runtime.lastError = null;
        };
        const res = await fn();
        return { calls, res, payloads };
      };
      const bOrderClosed = await runPortClosed(() => base.sendMsg('subscription.order', { plan: 'pro', period: 'month' }));
      const fOrderClosed = await runPortClosed(() => fixed.sendMsg('subscription.order', { plan: 'pro', period: 'month' }));

      // ③ 下单 clientRequestId：retryable:true 首次 port closed 重试 1 次成功，两次尝试共用同一 clientRequestId
      const retryIds = [];
      let retryCalls = 0;
      window.__swMock = (msg, cb) => {
        retryCalls++;
        if (retryCalls === 1) {
          retryIds.push(msg.data.clientRequestId);
          chrome.runtime.lastError = { message: 'The message port closed before a response was received.' };
          cb(undefined); chrome.runtime.lastError = null;
          return;
        }
        retryIds.push(msg.data.clientRequestId);
        chrome.runtime.lastError = null;
        cb({ data: { order: { id: 'ORD1' } } });
      };
      const orderRetryRes = await fixed.sendMsg('subscription.order', { plan: 'pro' }, { retryable: true });

      // ⑤ 只读白名单 coldMiss 自动重发 1 次成功
      let readCalls = 0;
      window.__swMock = (msg, cb) => {
        readCalls++;
        if (readCalls === 1) { chrome.runtime.lastError = { message: 'port closed' }; cb(undefined); chrome.runtime.lastError = null; return; }
        chrome.runtime.lastError = null; cb({ data: [7] });
      };
      const readRetryRes = await fixed.sendMsg('readlater.list');

      // ⑥ 旧签名 { timeout: 150 } 兼容 + 超时错误码/字段
      window.__swMock = () => { /* 永不回调 */ };
      const t1 = performance.now();
      const legacyTimeout = await fixed.sendMsg('custom.op', undefined, { timeout: 150 });
      const legacyMs = Math.round(performance.now() - t1);

      // ⑦ auth.createOrder 第 4 参 clientRequestId 进入 POST body
      const authMod = await import('/js/auth.js');
      await chrome.storage.local.set({ settings: { accountServer: location.origin }, kt_session: { email: 'a@b.c', token: 'plain-tok', mode: 'remote' } });
      const origFetch = window.fetch;
      let orderPostBody = null, orderErr = null;
      window.fetch = async (url, init) => {
        if (String(url).includes('/api/v2/orders')) {
          orderPostBody = JSON.parse(init.body);
          return new Response(JSON.stringify({ order: { id: 'O-9', status: 'pending' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return origFetch.call(window, url, init);
      };
      try {
        await authMod.createOrder('pro', 'month', 'wechat', { clientRequestId: 'req_abc-123' });
      } catch (e) { orderErr = e.message; }
      finally { window.fetch = origFetch; }

      return {
        slow: { baseErr: bSlow && bSlow.errcode, bMs, fData: fSlow && fSlow.data, fErr: fSlow && fSlow.errcode, fMs, slowCalls },
        bOrderCalls: bOrderClosed.calls, fOrderCalls: fOrderClosed.calls,
        fOrderCrid: fOrderClosed.payloads[0] && fOrderClosed.payloads[0].clientRequestId,
        retryCalls, retryIds, orderRetryOk: !!(orderRetryRes && orderRetryRes.data),
        readCalls, readData: readRetryRes && readRetryRes.data,
        legacyTimeout, legacyMs, orderPostBody, orderErr,
      };
    }, { baseCommonUrl: ORIGIN + '/__base__/js/common.js' });

    // 单独干净测一次「默认非幂等写即使 opts.retryable 未开也不重发」的精确调用数
    const explicitRetryCounts = await page.evaluate(async () => {
      const fixed = await import(`/js/common.js?send=green2`);
      let withFlag = 0, noFlag = 0;
      window.__swMock = (msg, cb) => {
        if (msg.data && msg.data.flag) withFlag++; else noFlag++;
        chrome.runtime.lastError = { message: 'port closed' }; cb(undefined); chrome.runtime.lastError = null;
      };
      await fixed.sendMsg('readlater.remove', { flag: true }, { retryable: true });
      await fixed.sendMsg('readlater.remove', { flag: false });
      return { withFlag, noFlag };
    });

    check('RED-A107a baseline 12s read handler falsely times out at 5s', a107.slow.baseErr === -3 && a107.slow.bMs < 8000, `baseline errcode=${a107.slow.baseErr} at ${a107.slow.bMs}ms`);
    check('A107-01 fixed tier timeout waits past 5s SW budget for read (15s) and gets real result',
      a107.slow.fErr !== -3 && Array.isArray(a107.slow.fData) && a107.slow.fData[0] === 'ok-fixed' && a107.slow.fMs >= 11000 && a107.slow.fMs < 14000,
      JSON.stringify(a107.slow));
    check('RED-A107b baseline auto-resends subscription.order on port closed (5 attempts)', a107.bOrderCalls === 5, `baseline attempts=${a107.bOrderCalls}`);
    check('A107-02 non-idempotent order never auto-resent on port closed (1 attempt) + clientRequestId',
      a107.fOrderCalls === 1 && /^[A-Za-z0-9_-]{1,64}$/.test(a107.fOrderCrid || ''), `fixed attempts=${a107.fOrderCalls} crid=${a107.fOrderCrid}`);
    check('A107-03 retryable:true resends at most once sharing same clientRequestId',
      a107.retryCalls === 2 && a107.orderRetryOk && a107.retryIds[0] === a107.retryIds[1], JSON.stringify(a107.retryIds));
    check('A107-04 non-whitelisted retry only with retryable:true (2 vs 1 attempt)',
      explicitRetryCounts.withFlag === 2 && explicitRetryCounts.noFlag === 1, JSON.stringify(explicitRetryCounts));
    check('A107-05 read-only whitelist retries coldMiss once and succeeds',
      a107.readCalls === 2 && Array.isArray(a107.readData) && a107.readData[0] === 7, `readCalls=${a107.readCalls}`);
    check('A107-06 legacy {timeout:150} compatible + MSG_TIMEOUT/kind fields',
      a107.legacyTimeout.errcode === -3 && a107.legacyTimeout.code === 'MSG_TIMEOUT' && a107.legacyTimeout.kind === 'timeout'
      && a107.legacyTimeout.mxCode === 'MSG_TIMEOUT' && a107.legacyMs >= 130 && a107.legacyMs < 600,
      `ms=${a107.legacyMs} body=${JSON.stringify(a107.legacyTimeout)}`);
    check('A107-07 auth.createOrder sends valid clientRequestId in POST body',
      a107.orderPostBody && a107.orderPostBody.clientRequestId === 'req_abc-123', JSON.stringify(a107.orderPostBody) + (a107.orderErr ? ' err=' + a107.orderErr : ''));

    // ================= A-114：aiCloudPush saved:false 契约与本地收敛 =================
    info('STAGE A107 done -> A114');
    const a114 = await page.evaluate(async () => {
      const c = await import('/js/common.js?push=green');
      const server = location.origin;
      await chrome.storage.local.set({
        mooxAiSessions: [{ id: 's1', title: 'local-old', updatedAt: 100, messages: [{ role: 'user', content: 'old' }] }],
        mooxAiTombstones: { s0: 50 }, mooxAiActive: 's1',
      });
      const callPush = async (putJson, getPayload) => {
        const origFetch = window.fetch;
        const puts = [];
        window.fetch = async (url, init) => {
          if (init && init.method === 'PUT') {
            puts.push(JSON.parse(init.body));
            return new Response(JSON.stringify(putJson), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (String(url).includes('?full=1')) {
            return new Response(JSON.stringify(getPayload || { sessions: [], deleted: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return origFetch(url, init);
        };
        try {
          const ret = await c.aiCloudPush(server, 'tok', { id: 's1', title: 'local-old', updatedAt: 100, messages: [{ role: 'user', content: 'old' }] });
          return { ret, puts };
        } finally { window.fetch = origFetch; }
      };

      const okRes = await callPush({ saved: true, updatedAt: 101 }, null);
      const afterOk = await chrome.storage.local.get({ mooxAiSessions: [] });

      await chrome.storage.local.set({ mooxAiSessions: [{ id: 's1', title: 'local-old', updatedAt: 100, messages: [{ role: 'user', content: 'old' }] }] });
      const staleRes = await callPush({ saved: false, reason: 'stale', updatedAt: 200 }, { sessions: [{ id: 's1', title: 'remote-new', updatedAt: 200, messages: [{ role: 'user', content: 'remote' }] }], deleted: {} });
      const afterStale = await chrome.storage.local.get({ mooxAiSessions: [] });

      // tombstone 拒绝：本地旧副本应删并记墓碑，返回 false
      await chrome.storage.local.set({ mooxAiSessions: [{ id: 's1', title: 'local-old', updatedAt: 100, messages: [{ role: 'user', content: 'old' }] }], mooxAiTombstones: {} });
      const tombRes = await callPush({ saved: false, reason: 'tombstone', updatedAt: 500 }, { sessions: [], deleted: { s1: 500 } });
      const afterTomb = await chrome.storage.local.get({ mooxAiSessions: [], mooxAiTombstones: {} });

      // tombstone 但本地用户明确重编辑更新（updatedAt 600 > 500）：保留本地新版本
      await chrome.storage.local.set({ mooxAiSessions: [{ id: 's1', title: 're-edited', updatedAt: 600, messages: [{ role: 'user', content: 'new' }] }], mooxAiTombstones: {} });
      const tombNewRes = await callPush({ saved: false, reason: 'tombstone', updatedAt: 500 }, { sessions: [], deleted: { s1: 500 } });
      const afterTombNew = await chrome.storage.local.get({ mooxAiSessions: [] });

      // 非 2xx（413）仍抛错
      let threw = false;
      const origFetch = window.fetch;
      window.fetch = async () => new Response(JSON.stringify({ error: { code: 'CAPACITY_EXCEEDED', message: 'full' } }), { status: 413, headers: { 'content-type': 'application/json' } });
      try { await c.aiCloudPush(server, 'tok', { id: 's1', title: 't', updatedAt: 1, messages: [] }); } catch { threw = true; }
      finally { window.fetch = origFetch; }

      return {
        okRet: okRes.ret, staleRet: staleRes.ret, staleRetType: typeof staleRes.ret,
        afterStaleSession: (afterStale.mooxAiSessions || [])[0],
        tombRet: tombRes.ret, tombSessions: afterTomb.mooxAiSessions, tombVal: afterTomb.mooxAiTombstones.s1,
        tombNewRet: tombNewRes.ret, tombNewSessions: afterTombNew.mooxAiSessions, threw413: threw,
      };
    });
    check('A114-01 saved:true returns true; saved:false stale returns false & LWW merges remote latest',
      a114.okRet === true && a114.staleRet === false && a114.staleRetType === 'boolean'
      && a114.afterStaleSession && a114.afterStaleSession.updatedAt === 200 && a114.afterStaleSession.title === 'remote-new',
      JSON.stringify({ okRet: a114.okRet, staleRet: a114.staleRet, afterStale: a114.afterStaleSession }));
    check('A114-02 saved:false tombstone respects tombstone (removes old local, records tomb) and returns false; newer user edit survives',
      a114.tombRet === false && a114.tombSessions.length === 0 && a114.tombVal === 500
      && a114.tombNewRet === false && a114.tombNewSessions.length === 1 && a114.tombNewSessions[0].updatedAt === 600,
      JSON.stringify({ tombSessions: a114.tombSessions, tombVal: a114.tombVal, tombNewCount: a114.tombNewSessions.length }));
    check('A114-03 non-2xx 413 still throws (capacity error semantics preserved)', a114.threw413 === true, `threw=${a114.threw413}`);

    // ================= P-117：运行时双向 import 无 TDZ、getSession 口径一致 =================
    info('STAGE A114 done -> P117');
    const p117 = await context.newPage();
    p117.on('pageerror', (e) => browserErrors.push(String(e)));
    await p117.goto(ORIGIN + '/probe.html');
    const p117Res = await p117.evaluate(async () => {
      // common 先加载、auth 后加载（反向顺序也验证）
      const common = await import('/js/common.js?order=first');
      const auth = await import('/js/auth.js');
      await common.encryptSecret('tok-shared');   // 触发密钥生成 & 会话信封加密链路
      const env = await common.encryptSecret('tok-xyz');
      await chrome.storage.local.set({ kt_session: { email: 'u@p.c', token: env, loginAt: 12345, mode: 'remote' } });
      const sAuth = await auth.getSession();
      const sCommon = await common.getAccountSession();
      return { tokAuth: sAuth && sAuth.token, tokCommon: sCommon && sCommon.token, emailOk: sCommon && sCommon.email === 'u@p.c' };
    });
    check('P117-01 common↔auth runtime load & session read no TDZ and identical decrypted token',
      p117Res.tokAuth === 'tok-xyz' && p117Res.tokCommon === 'tok-xyz' && p117Res.emailOk, JSON.stringify(p117Res));

    // ================= pending_journey：account.js 403 ACCOUNT_PENDING 专属视图 =================
    info('STAGE P117 done -> PENDING');
    const pendPage = await context.newPage();
    pendPage.on('pageerror', (e) => browserErrors.push(String(e)));
    await pendPage.addInitScript(() => {
      window.__pendState = { subGetCalls: 0, loggedOut: false, logoutCalls: 0 };
    });
    await pendPage.goto(ORIGIN + '/probe.html');
    await pendPage.evaluate(async (origin) => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({ settings: { accountServer: origin, mxLang: 'zh' } });
      window.__swMock = (msg, cb) => {
        chrome.runtime.lastError = null;
        const st = window.__pendState;
        switch (msg.type) {
          case 'auth.session':
            cb({ data: st.loggedOut ? null : { email: 'pending@example.com', token: 'tok', loginAt: Date.now(), mode: 'remote' } });
            return;
          case 'subscription.get':
          case 'auth.usage':
            st.subGetCalls++;
            cb({ errcode: 403, errmsg: '账号待管理员审批，通过后即可使用', mxCode: 'ACCOUNT_PENDING' });
            return;
          case 'auth.sessions': cb({ data: [] }); return;
          case 'subscription.plans': cb({ data: { plans: {} } }); return;
          case 'auth.logout':
            st.logoutCalls++; st.loggedOut = true;
            cb({ data: true }); return;
          default: cb({ data: null });
        }
      };
    }, ORIGIN);
    await pendPage.evaluate(async () => {
      const m = await import('/js/account.js');
      await m.main();
    });
    await pendPage.waitForSelector('[data-testid="account-pending"]', { timeout: 5000 });
    await pendPage.waitForTimeout(800);   // 等 renderCenter 各并发 fetch settle

    const pendStyle = await pendPage.evaluate(() => {
      const card = document.querySelector('[data-testid="account-pending"]');
      const cs = getComputedStyle(card);
      const buttons = [...card.querySelectorAll('button')];
      const r = buttons[0].getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        display: cs.display, visibility: cs.visibility, text: card.textContent,
        btnCount: buttons.length, btnTexts: buttons.map((b) => b.textContent),
        w: r.width, h: r.height, hitInsideBtn: hit === buttons[0] || buttons[0].contains(hit),
        callsAfterInitial: window.__pendState.subGetCalls,
      };
    });
    check('PEND-01 renders dedicated pending card with text, computed style & button hit target',
      pendStyle.display !== 'none' && pendStyle.visibility !== 'hidden' && pendStyle.text.includes('待管理员审核')
      && pendStyle.btnCount >= 2 && pendStyle.w > 0 && pendStyle.h > 0 && pendStyle.hitInsideBtn,
      JSON.stringify(pendStyle));

    // 真实 Playwright click 刷新按钮：触发恰好 1 次手动查询，不进入无限轮询
    const beforeRefresh = await pendPage.evaluate(() => window.__pendState.subGetCalls);
    const refreshBtnLocator = pendPage.locator('[data-testid="account-pending"] button').first();
    await refreshBtnLocator.click();
    await pendPage.waitForTimeout(1600);
    const afterRefreshCalls = await pendPage.evaluate(() => window.__pendState.subGetCalls);
    check('PEND-02 manual refresh checks once and does NOT enter infinite polling loop',
      afterRefreshCalls - beforeRefresh === 1, `delta=${afterRefreshCalls - beforeRefresh}`);

    // 真实 Playwright click 退出登录：登出后回到未登录表单
    const logoutBtnLocator = pendPage.locator('[data-testid="account-pending"] button').nth(1);
    await logoutBtnLocator.click();
    await pendPage.waitForTimeout(1000);
    const afterLogout = await pendPage.evaluate(() => ({
      logoutCalls: window.__pendState.logoutCalls, loggedOut: window.__pendState.loggedOut,
      hasAuthForm: !!document.querySelector('.mx-auth'), pendingLeft: !!document.querySelector('[data-testid="account-pending"]'),
    }));
    check('PEND-03 logout button logs out and returns to login view',
      afterLogout.logoutCalls >= 1 && afterLogout.loggedOut && afterLogout.hasAuthForm && !afterLogout.pendingLeft, JSON.stringify(afterLogout));

    check('P117-02 zero uncaught pageerror across all module loads', browserErrors.length === 0, browserErrors.slice(0, 3).join(' | ') || 'no pageerror');
  } finally {
    await browser.close();
  }
}

console.log(`SUMMARY pass=${pass} fail=${fail} total=${pass + fail}`);
process.exit(fail ? 1 : 0);
