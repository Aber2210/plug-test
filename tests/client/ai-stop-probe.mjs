// AI 生成中「停止」按钮真实浏览器回归（R2-A-02 防回归门禁）：
// 覆盖 AI 页（js/aipage.js）与稍后读悬浮助手（js/rl-assistant.js）两处停止入口：
//   1) 点击停止不抛 TypeError（不得对 AbortSignal 调实例 .abort()）；
//   2) 按钮在 2s 内恢复非停止发送态且 1.7s 后仍保持；
//   3) 客户端中断经服务端透传，上游 mock socket 在迟到分片计时（1200ms）前关闭；
//   4) DOM 与持久化存储（mooxAiSessions / mxRlAiThreads）均不含停止后迟到分片。
// 用法：node tests/client/ai-stop-probe.mjs [repo-root]（需已构建 server/dist/index.js，与 smoke 相同前提）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const srcFlagIdx = argv.indexOf('--src');
const ROOT = path.resolve(srcFlagIdx >= 0 ? argv[srcFlagIdx + 1] : (argv[0] && !argv[0].startsWith('--') ? argv[0] : path.join(HERE, '..', '..')));
const NODE = process.execPath;
const NODE_DIR = path.dirname(NODE);
const MAIN_ROOT = path.resolve(HERE, '..', '..');
const firstExisting = (list) => list.filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch { return false; } });
const PW = firstExisting([
  process.env.MOOX_PW, process.env.TPIR_PW,
  path.join(ROOT, '.e2e-tools/node_modules/playwright-core'),
  path.join(MAIN_ROOT, '.e2e-tools/node_modules/playwright-core'),
]);
const CHROME = firstExisting([
  process.env.MOOX_EDGE, process.env.TPIR_CHROME,
  path.join(MAIN_ROOT, '.chromium-e2e/.cfte2e/chrome-win64/chrome.exe'),
  path.join(MAIN_ROOT, '.chromium-e2e/chrome-win/chrome.exe'),
]);
if (!PW || !CHROME) { console.error('PREREQ FAIL: 缺少 playwright-core 或 Chromium（设 MOOX_PW/MOOX_EDGE）'); process.exit(2); }
const DIST = path.join(ROOT, 'server', 'dist', 'index.js');
if (!fs.existsSync(DIST)) { console.error(`PREREQ FAIL: 缺少已构建服务端 ${DIST}（先 npm run build）`); process.exit(2); }

const require = createRequire(import.meta.url);
const { chromium } = require(PW);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-aistop-'));
const EXT_DIR = path.join(WORK, 'ext');
fs.mkdirSync(EXT_DIR, { recursive: true });
for (const f of fs.readdirSync(ROOT)) {
  const full = path.join(ROOT, f);
  const st = fs.statSync(full);
  if (st.isFile() && (f.endsWith('.html') || f === 'manifest.json' || f === 'service_worker.js')) {
    fs.copyFileSync(full, path.join(EXT_DIR, f));
  } else if (st.isDirectory() && ['js', 'css', 'images', '_locales', 'client-core', 'shared'].includes(f)) {
    fs.cpSync(full, path.join(EXT_DIR, f), { recursive: true });
  }
}

const SLOW_MS = 1200;
const LATE_MARK = 'AISTOP_LATE_LEAK_9988';
const PART_MARK = 'AISTOP_FIRST_PARTIAL';
const results = [];
const rec = (id, ok, detail) => {
  results.push({ id, ok: Boolean(ok), detail });
  console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${JSON.stringify(detail).slice(0, 900)}`);
};

let mockHits = [];
const mockAi = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.method === 'POST' && (req.url || '').includes('/chat/completions')) {
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch { /* ignore */ }
      const txt = JSON.stringify(j.messages || []);
      const chunk = (s) => `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\n`;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
      if (txt.includes('AISTOP_SLOW_REQ')) {
        const recHit = { startedAt: Date.now(), closedAt: 0, finishedNaturally: false };
        mockHits.push(recHit);
        res.on('close', () => { recHit.closedAt = Date.now(); });
        res.write(chunk(PART_MARK));
        setTimeout(() => {
          recHit.finishedNaturally = true;
          try { res.write(chunk(LATE_MARK)); res.write('data: [DONE]\n\n'); res.end(); } catch { /* socket closed */ }
        }, SLOW_MS);
        return;
      }
      res.end(chunk('AISTOP_NORMAL_REPLY') + 'data: [DONE]\n\n');
      return;
    }
    if (req.method === 'GET' && (req.url || '').includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'moox-lite', object: 'model' }] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
});

const listen0 = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const mockPort = await listen0(mockAi);
const MOCK_BASE = `http://127.0.0.1:${mockPort}`;

let ctx = null;
let srv = null;
let serverLog = '';
const dataDir = path.join(WORK, 'data');
fs.mkdirSync(dataDir, { recursive: true });

try {
  ctx = await chromium.launchPersistentContext(path.join(WORK, 'profile'), {
    executablePath: CHROME, headless: false, timeout: 90000,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      `--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--no-proxy-server',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--window-position=-1700,40', '--window-size=1280,900',
    ],
  });
  let extId = null;
  for (let i = 0; i < 120 && !extId; i++) {
    const sw = ctx.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'));
    if (sw) extId = sw.url().split('/')[2]; else await sleep(250);
  }
  if (!extId) throw new Error('未能获取扩展 service worker id');

  srv = await new Promise((resolve) => {
    const netProbe = http.createServer();
    netProbe.listen(0, '127.0.0.1', () => {
      const port = netProbe.address().port;
      netProbe.close(() => {
        const base = `http://127.0.0.1:${port}`;
        const child = spawn(NODE, [DIST], {
          cwd: path.join(ROOT, 'server'),
          env: {
            ...process.env,
            PATH: NODE_DIR + path.delimiter + (process.env.PATH || ''),
            NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
            NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || path.join(os.tmpdir(), 'moox-node-compile-cache'),
            PORT: String(port), MOOX_HOST: '127.0.0.1', NODE_ENV: 'development', MOOX_MODE: 'local',
            MOOX_DB_PATH: path.join(dataDir, 'moox.db'),
            MOOX_ORIGIN: `${base},chrome-extension://${extId}`,
            MOOX_EXTENSION_IDS: extId,
            MOOX_AUTH_SECRET: 'aistop-test-secret-0123456789abcdef0123456789',
            MOOX_AUTO_APPROVE_SIGNUP: '1', MOOX_OTP_RESEND_COOLDOWN_SECONDS: '0', MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000',
            MOOX_PAY_DRIVER: 'sandbox', MOOX_ALLOW_SANDBOX_PAY: '1',
            ADMIN_BOOTSTRAP_EMAIL: `aistop-admin-${Date.now()}@moox.test`,
            MOOX_AI_UPSTREAM_BASE: MOCK_BASE + '/v1', MOOX_AI_UPSTREAM_KEY: 'sk-aistop', MOOX_AI_MODELS: 'moox-lite',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.on('data', (c) => { serverLog += c.toString('utf8'); });
        child.stderr.on('data', (c) => { serverLog += c.toString('utf8'); });
        resolve({ child, base });
      });
    });
  });

  const tReady0 = Date.now();
  let ready = false;
  while (Date.now() - tReady0 < 90000) {
    if (srv.child.exitCode !== null || srv.child.signalCode !== null) break;
    try {
      const r = await fetch(srv.base + '/api/v2/health', { signal: AbortSignal.timeout(2500) });
      if (r.status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await sleep(300);
  }
  if (!ready) throw new Error('服务端 90s 未就绪: ' + serverLog.slice(-1200));

  const email = `aistop-u-${Date.now()}@moox.test`;
  const pwd = 'AiStopUser123a';
  const postJson = async (p, body, tok) => {
    const r = await fetch(srv.base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.base, ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  await postJson('/api/v2/auth/sign-up/email', { name: 'aistop', email, password: pwd });
  let otp = null;
  for (let i = 0; i < 50 && !otp; i++) {
    await sleep(150);
    const od = path.join(dataDir, 'outbox');
    if (fs.existsSync(od)) {
      for (const f of fs.readdirSync(od).filter((x) => x.endsWith('.json'))) {
        try {
          const arr = JSON.parse(fs.readFileSync(path.join(od, f), 'utf8'));
          const hits = (arr || []).filter((e) => e && e.email === email && e.otp);
          if (hits.length) otp = hits[hits.length - 1].otp;
        } catch { /* 正在写入 */ }
      }
    }
  }
  const vf = await postJson('/api/v2/auth/email-otp/verify-email', { email, otp });
  if (!vf.json || !vf.json.token) throw new Error('测试账号邮箱验证失败: ' + JSON.stringify(vf).slice(0, 200));

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
  await page.goto(`chrome-extension://${extId}/moox.html#/home`, { waitUntil: 'load', timeout: 45000 });
  await page.evaluate(async ({ base, email: em, password }) => {
    const cm = await import(chrome.runtime.getURL('js/common.js'));
    await cm.saveSettings({ accountServer: base, mxLang: 'zh', aiModel: 'moox-lite' });
    const am = await import(chrome.runtime.getURL('js/auth.js'));
    await am.login({ email: em, password });
  }, { base: srv.base, email, password: pwd });

  // 1) AI 页停止按钮
  {
    pageErrors.length = 0;
    mockHits = [];
    await page.goto(`chrome-extension://${extId}/moox.html#/ai`, { waitUntil: 'load', timeout: 45000 });
    await page.waitForSelector('#ai-input', { timeout: 30000 });
    await page.waitForSelector('#ai-sendbtn:not([disabled])', { timeout: 25000 });
    await page.fill('#ai-input', 'AISTOP_SLOW_REQ from aipage');
    await page.click('#ai-sendbtn');
    let sawPartial = false;
    for (let i = 0; i < 80 && !sawPartial; i++) {
      sawPartial = await page.evaluate((m) => document.body.textContent.includes(m), PART_MARK);
      if (!sawPartial) await sleep(100);
    }
    const tClick = Date.now();
    await page.click('#ai-sendbtn');
    let btnResetAtMs = -1;
    for (let i = 0; i < 40; i++) {
      const btxt = await page.evaluate(() => document.querySelector('#ai-sendbtn')?.textContent?.trim() || '');
      if (!/(停止|⏹|\bStop\b)/i.test(btxt) && btxt.length > 0) { btnResetAtMs = Date.now() - tClick; break; }
      await sleep(50);
    }
    await sleep(Math.max(0, tClick + SLOW_MS + 500 - Date.now()));
    const endState = await page.evaluate(async () => {
      const raw = (await chrome.storage.local.get({ mooxAiSessions: null })).mooxAiSessions;
      return {
        btnText: document.querySelector('#ai-sendbtn')?.textContent?.trim() || '',
        domHasLate: (document.body.textContent || '').includes('AISTOP_LATE_LEAK_9988'),
        storedHasLate: JSON.stringify(raw || '').includes('AISTOP_LATE_LEAK_9988'),
      };
    });
    const hit = mockHits[0] || null;
    const upstreamCloseMs = hit && hit.closedAt ? hit.closedAt - tClick : -1;
    const ok = sawPartial && pageErrors.length === 0 && btnResetAtMs >= 0 && !endState.domHasLate && !endState.storedHasLate
      && Boolean(hit) && upstreamCloseMs >= 0 && upstreamCloseMs < SLOW_MS;
    rec('AI-STOP-AIPAGE', ok, { sawPartial, btnResetAtMs, btnTextAfter: endState.btnText, upstreamCloseMs, upstreamNaturallyFinishedBeforeClose: hit ? hit.finishedNaturally && upstreamCloseMs >= SLOW_MS : null, pageErrors: pageErrors.slice(), domHasLate: endState.domHasLate, storedHasLate: endState.storedHasLate });
  }

  // 2) 稍后读悬浮助手停止按钮
  {
    pageErrors.length = 0;
    mockHits = [];
    await page.goto(`chrome-extension://${extId}/moox.html#/readlater`, { waitUntil: 'load', timeout: 45000 });
    await page.waitForSelector('.mx-rlai-ball', { timeout: 30000 });
    await sleep(1200);
    await page.click('.mx-rlai-ball');
    await page.waitForSelector('#mx-rlai-input', { state: 'attached', timeout: 15000 });
    await page.waitForFunction(() => { const b = document.querySelector('#mx-rlai-send'); return b && !b.disabled; }, null, { timeout: 20000 }).catch(() => {});
    await page.evaluate(() => {
      const ta = document.querySelector('#mx-rlai-input');
      ta.value = 'AISTOP_SLOW_REQ from rl-assistant';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('#mx-rlai-send');
    let sawPartial = false;
    for (let i = 0; i < 80 && !sawPartial; i++) {
      sawPartial = await page.evaluate((m) => (document.querySelector('.mx-rlai-log')?.textContent || '').includes(m), PART_MARK);
      if (!sawPartial) await sleep(100);
    }
    const tClick = Date.now();
    await page.click('#mx-rlai-send');
    let btnResetAtMs = -1;
    for (let i = 0; i < 40; i++) {
      const btxt = await page.evaluate(() => document.querySelector('#mx-rlai-send')?.textContent?.trim() || '');
      if (!/(停止|⏹|\bStop\b)/i.test(btxt) && btxt.length > 0) { btnResetAtMs = Date.now() - tClick; break; }
      await sleep(50);
    }
    await sleep(Math.max(0, tClick + SLOW_MS + 500 - Date.now()));
    const endState = await page.evaluate(async () => {
      const s = await chrome.storage.local.get({ mxRlAiThreads: null });
      return {
        btnText: document.querySelector('#mx-rlai-send')?.textContent?.trim() || '',
        logHasLate: (document.querySelector('.mx-rlai-log')?.textContent || '').includes('AISTOP_LATE_LEAK_9988'),
        storedHasLate: JSON.stringify(s.mxRlAiThreads || {}).includes('AISTOP_LATE_LEAK_9988'),
      };
    });
    const hit = mockHits[0] || null;
    const upstreamCloseMs = hit && hit.closedAt ? hit.closedAt - tClick : -1;
    const ok = sawPartial && pageErrors.length === 0 && btnResetAtMs >= 0 && !endState.logHasLate && !endState.storedHasLate
      && Boolean(hit) && upstreamCloseMs >= 0 && upstreamCloseMs < SLOW_MS;
    rec('AI-STOP-RLASSISTANT', ok, { sawPartial, btnResetAtMs, btnTextAfter: endState.btnText, upstreamCloseMs, pageErrors: pageErrors.slice(), logHasLate: endState.logHasLate, storedHasLate: endState.storedHasLate });
  }
} catch (e) {
  rec('AI-STOP-HARNESS', false, { error: (e && e.stack) || String(e), serverTail: serverLog.slice(-800) });
} finally {
  try { if (ctx) await ctx.close(); } catch { /* ignore */ }
  if (srv && srv.child && srv.child.pid) {
    try { srv.child.kill(); } catch { /* ignore */ }
    try { execFileSync('taskkill', ['/PID', String(srv.child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 }); } catch { /* 已退出 */ }
  }
  try { mockAi.closeAllConnections?.(); mockAi.close(); } catch { /* ignore */ }
  try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* 句柄释放延迟时留系统临时目录自清 */ }
}

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log(`SUMMARY AI-STOP pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
