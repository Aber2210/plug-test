// L1R WebApp + Login 浏览器探针（GitHub Actions windows-latest / Edge）：
// 覆盖 A-306(moveTab urls)、A-307(跨 await 重定位摘要)、A-308(batch 并发守卫与收尾)、
// A-318(mergeRemote settings LWW)、A-310(注册后改邮箱重发/验证)。
// 所有 HTML/JS/CSS 原样读取磁盘并经 Playwright route.fulfill 下发（带 CSP，规避本机 WFP 注入），API 全部本地 mock。
// fixed -> emitResult(pass=true, rc=0)；base -> 普通断言失败收集后 emitResult(pass=false, rc=1, harnessError=false)。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  emitResult, loadPlaywright, resolveBrowserPath, defaultHeadless, sleep,
} from '../ci/remain-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const WEB_ROOT = path.join(ROOT, 'server', 'src', 'web');
const APP_JS = path.join(WEB_ROOT, 'app', 'app.js');
const LOGIN_JS = path.join(WEB_ROOT, 'login', 'login.js');
const ORIGIN = 'https://moox-l1r-webapp.test';
const UID = 'l1r-user-1';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function assertCond(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  const e = src.indexOf(endMarker, s < 0 ? 0 : s + startMarker.length);
  if (s < 0 || e < 0 || e <= s) throw new Error('marker slice missing: ' + startMarker);
  return src.slice(s, e);
}

async function pollUntil(fn, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return; } catch { /* keep polling */ }
    await sleep(80);
  }
  throw new Error('poll timeout: ' + label);
}

const checks = [];
async function runCheck(name, fn) {
  try {
    await fn();
    checks.push({ name, pass: true });
  } catch (e) {
    checks.push({ name, pass: false, error: String((e && (e.message || e)) || 'unknown').slice(0, 300) });
  }
}

async function fulfillDisk(route, fp, isHtml = false) {
  const ext = path.extname(fp).toLowerCase();
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' };
  if (isHtml) headers['Content-Security-Policy'] = CSP;
  await route.fulfill({ status: 200, headers, body: fs.readFileSync(fp) });
}

const USER = { id: UID, email: 'l1r@example.test', role: 'user', emailVerified: true };

async function makeHarness(browser, apiHandler) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  context.setDefaultNavigationTimeout(15000);
  const pageErrors = [];
  await context.addInitScript(() => {
    window.__unhandled = [];
    window.addEventListener('unhandledrejection', (e) => {
      window.__unhandled.push(String((e.reason && (e.reason.message || e.reason)) || 'rej'));
    });
  });
  const sendJson = (route, status, obj, extraHeaders = {}) => route.fulfill({
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
    body: JSON.stringify(obj),
  });
  await context.route('**/*', async (route) => {
    const req = route.request();
    let u = null;
    try { u = new URL(req.url()); } catch { await route.abort('internetdisconnected'); return; }
    if (u.origin !== ORIGIN) { await route.abort('internetdisconnected'); return; }
    const pn = u.pathname;
    try {
      if (pn.startsWith('/api/')) {
        await apiHandler(route, req, u, sendJson);
        return;
      }
      if (pn === '/app' || pn === '/app/') { await fulfillDisk(route, path.join(WEB_ROOT, 'app', 'index.html'), true); return; }
      if (pn === '/login' || pn === '/login/') { await fulfillDisk(route, path.join(WEB_ROOT, 'login', 'index.html'), true); return; }
      if (pn.startsWith('/web/')) {
        let rel = '';
        try { rel = decodeURIComponent(pn.slice('/web/'.length)); } catch { await route.fulfill({ status: 400, body: 'bad uri' }); return; }
        const fp = path.resolve(WEB_ROOT, ...rel.split('/'));
        if (!fp.startsWith(WEB_ROOT + path.sep) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
          await route.fulfill({ status: 404, body: 'not found' });
          return;
        }
        await fulfillDisk(route, fp);
        return;
      }
      await route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'not found' });
    } catch (e) {
      try {
        await route.fulfill({ status: 500, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ error: String((e && e.message) || e) }) });
      } catch { /* route already closed */ }
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
  return {
    context, page, pageErrors,
    close: async () => { try { await context.close(); } catch { /* ignore */ } },
  };
}

function makeSnapBase() {
  const t0 = Date.now() - 120000;
  return {
    format: 'moox-sync/1',
    ownerId: UID,
    exportedAt: t0,
    lists: [],
    readlater: [],
    settings: { mxListTombstones: {}, mxRlTombstones: {} },
  };
}

function commonApi(api) {
  return async (route, req, u, sendJson) => {
    const pn = u.pathname;
    if (pn === '/api/v2/auth/get-session') { await sendJson(route, 200, { user: USER, session: { id: 's-l1r' } }); return true; }
    if (pn === '/api/v2/events') { await route.abort('connectionrefused'); return true; }
    if (pn === '/api/v2/me/usage') { await sendJson(route, 200, { plan: 'pro', usage: { aiUsedToday: 0 } }); return true; }
    return false;
  };
}

let browser = null;
try {
  // ---------- 不依赖时序的静态源码契约保底断言（overlay 下读取对应版本产品源码） ----------
  await runCheck('A306:static-moveTab-syncs-urls', async () => {
    const appSrc = fs.readFileSync(APP_JS, 'utf8');
    const body = sliceBetween(appSrc, 'function moveTab(', 'function addRl(');
    assertCond(body.includes('from.urls = listUrls(from);') && body.includes('to.urls = listUrls(to);'), 'moveTab does not update urls');
  });
  await runCheck('A307:static-summary-relocates-target-by-id', async () => {
    const appSrc = fs.readFileSync(APP_JS, 'utf8');
    const one = sliceBetween(appSrc, 'async function aiSummarize(', 'const fmtStamp');
    const batch = sliceBetween(appSrc, 'async function batchAiSummarize(', '/* ---------- 渲染');
    assertCond(one.includes('String(x.id) === String(itemId)') && one.includes('target.aiSummary = summary;'), 'aiSummarize missing target lookup');
    assertCond(batch.includes('String(x.id) === String(it.id)') && batch.includes('target.aiSummary = summary;'), 'batch missing target lookup');
  });
  await runCheck('A308:static-run-token-before-models-await', async () => {
    const appSrc = fs.readFileSync(APP_JS, 'utf8');
    const body = sliceBetween(appSrc, 'async function batchAiSummarize(', '/* ---------- 渲染');
    const idxRun = body.indexOf('batchAiAbort = run;');
    const idxModels = body.indexOf("await api('/api/v2/ai/models')");
    assertCond(idxRun >= 0 && idxModels > idxRun, 'batchAiAbort run token not created before /models await');
  });
  await runCheck('A318:static-mergeRemote-iterates-remote-settings', async () => {
    const appSrc = fs.readFileSync(APP_JS, 'utf8');
    const body = sliceBetween(appSrc, 'function mergeRemote(', 'const PUSH_MAX_RETRY');
    assertCond(body.includes('Object.entries(rs)') && body.includes('SETTINGS_LWW_SKIP'), 'mergeRemote missing settings LWW merge');
  });
  await runCheck('A310:static-login-input-priority-and-listener', async () => {
    const loginSrc = fs.readFileSync(LOGIN_JS, 'utf8');
    assertCond(loginSrc.includes("$('lg-reg-email').addEventListener('input'"), 'missing reg email input listener');
    assertCond(loginSrc.split("const email = $('lg-reg-email').value.trim() || regEmail;").length - 1 === 2, 'resend/verify not input-first');
  });

  const { chromium } = loadPlaywright();
  browser = await chromium.launch({
    executablePath: resolveBrowserPath(),
    headless: defaultHeadless(),
    timeout: 90000,
    args: ['--no-sandbox', '--no-proxy-server', '--disable-gpu'],
  });

  // ---------- A-306：跨清单拖拽移动后 urls 与 tabs 同步更新 ----------
  {
    const URL1 = 'https://move-a.example.test/1';
    const URL2 = 'https://move-a.example.test/2';
    const URL3 = 'https://move-c.example.test/3';
    const snap = makeSnapBase();
    const t0 = snap.exportedAt;
    snap.lists = [
      { _id: 9101, title: 'L1_A306_SRC', tabs: [{ url: URL1, title: 'T1' }, { url: URL2, title: 'T2' }], urls: [URL1, URL2], time: t0, updatedAt: t0 },
      { _id: 9102, title: 'L2_A306_DST', tabs: [{ url: URL3, title: 'T3' }], urls: [URL3], time: t0 + 10, updatedAt: t0 + 10 },
    ];
    const posts = [];
    const common = commonApi();
    const h = await makeHarness(browser, async (route, req, u, sendJson) => {
      if (await common(route, req, u, sendJson)) return;
      if (u.pathname === '/api/v2/sync' && req.method() === 'GET') {
        await sendJson(route, 200, snap, { 'X-Moox-Version': '4' }); return;
      }
      if (u.pathname === '/api/v2/sync' && req.method() === 'POST') {
        try { posts.push(JSON.parse(req.postData() || '{}')); } catch { posts.push({ parseError: true }); }
        await sendJson(route, 200, { version: 5 }); return;
      }
      await sendJson(route, 200, { ok: true });
    });
    try {
      await runCheck('A306:cross-list-move-push-keeps-tabs-and-urls-in-sync', async () => {
        await h.page.goto(ORIGIN + '/app', { waitUntil: 'domcontentloaded', timeout: 15000 });
        await h.page.waitForFunction(() => {
          const el = document.getElementById('ap-lists');
          return Boolean(el && el.textContent && el.textContent.includes('L2_A306_DST'));
        }, null, { timeout: 8000 });
        const moved = await h.page.evaluate(() => {
          const cards = [...document.querySelectorAll('#ap-lists .mx-webcard')];
          const findCard = (title) => cards.find((c) => c.querySelector('.card-title')?.textContent === title);
          const c1 = findCard('L1_A306_SRC');
          const c2 = findCard('L2_A306_DST');
          if (!c1 || !c2) return { ok: false, why: 'cards missing' };
          const srcLi = c1.querySelectorAll('li')[0];
          const dstLi = c2.querySelectorAll('li')[0];
          const dt = new DataTransfer();
          srcLi.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
          dstLi.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          srcLi.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
          return { ok: true };
        });
        assertCond(moved.ok, 'drag simulation failed: ' + (moved.why || ''));
        await pollUntil(() => posts.length >= 1, 7000, 'A306 sync POST');
        await sleep(150);
        const last = posts[posts.length - 1] || {};
        const l1 = (last.lists || []).find((x) => String(x._id) === '9101');
        const l2 = (last.lists || []).find((x) => String(x._id) === '9102');
        assertCond(l1 && l2, 'lists missing in push body');
        assertCond(JSON.stringify((l1.tabs || []).map((t) => t.url)) === JSON.stringify([URL2]), 'L1 tabs mismatch: ' + JSON.stringify(l1.tabs));
        assertCond(JSON.stringify(l1.urls) === JSON.stringify([URL2]), 'L1 urls stale: ' + JSON.stringify(l1.urls));
        assertCond(JSON.stringify((l2.tabs || []).map((t) => t.url)) === JSON.stringify([URL1, URL3]), 'L2 tabs mismatch');
        assertCond(JSON.stringify(l2.urls) === JSON.stringify([URL1, URL3]), 'L2 urls stale: ' + JSON.stringify(l2.urls));
      });
    } finally { await h.close(); }
  }

  // ---------- A-307：摘要 await 期间 pullSnapshot 替换 snap 后仍写当前对象并推送 ----------
  {
    const ITEM_ID = 'rl-ai-307';
    const SUM_TEXT = 'A307_SUMMARY_SURVIVES_PULL';
    const snap1 = makeSnapBase();
    snap1.readlater = [{ id: ITEM_ID, url: 'https://reader.example.test/a307', title: 'A307 Article', addedAt: 1000, updatedAt: 1000, readAt: 0, aiSummary: '' }];
    let currentSnap = snap1;
    let syncGets = 0;
    let chatStarted = false;
    let releaseChat = null;
    const posts = [];
    const common = commonApi();
    const h = await makeHarness(browser, async (route, req, u, sendJson) => {
      if (await common(route, req, u, sendJson)) return;
      const pn = u.pathname;
      if (pn === '/api/v2/sync' && req.method() === 'GET') {
        syncGets += 1;
        await sendJson(route, 200, currentSnap, { 'X-Moox-Version': String(syncGets === 1 ? 5 : 6) });
        return;
      }
      if (pn === '/api/v2/sync' && req.method() === 'POST') {
        try { posts.push(JSON.parse(req.postData() || '{}')); } catch { posts.push({ parseError: true }); }
        await sendJson(route, 200, { version: 7 }); return;
      }
      if (pn === '/api/v2/ai/extract') { await sendJson(route, 200, { text: 'A307 article body text' }); return; }
      if (pn === '/api/v2/ai/models') { await sendJson(route, 200, { models: [{ id: 'mock-model' }], data: [{ id: 'mock-model' }] }); return; }
      if (pn === '/api/v2/ai/chat/completions') {
        chatStarted = true;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 8000);
          releaseChat = () => { clearTimeout(timer); resolve(); };
        });
        await sendJson(route, 200, { choices: [{ message: { role: 'assistant', content: SUM_TEXT } }] });
        return;
      }
      await sendJson(route, 200, { ok: true });
    });
    try {
      await runCheck('A307:pull-replacing-snap-during-chat-summary-still-applies-and-pushes', async () => {
        await h.page.goto(ORIGIN + '/app', { waitUntil: 'domcontentloaded', timeout: 15000 });
        await h.page.waitForFunction((uid) => {
          try {
            const st = JSON.parse(localStorage.getItem('mxAppState:' + uid) || 'null');
            return Boolean(st && Number(st.version) === 5 && !st.dirty);
          } catch { return false; }
        }, UID, { timeout: 8000 });
        await h.page.click('#ap-tab-rl');
        await h.page.waitForSelector('li.kt-item[data-id="' + ITEM_ID + '"]', { timeout: 5000 });
        await h.page.locator('li.kt-item[data-id="' + ITEM_ID + '"] .ops button.rl-ib').nth(1).click();
        await pollUntil(() => chatStarted, 5000, 'A307 chat request started');

        // chat 在途期间远端快照到达（新对象引用），dirty=false -> snap 整体替换
        currentSnap = JSON.parse(JSON.stringify(snap1));
        currentSnap.exportedAt = Date.now();
        await h.page.evaluate(() => window.dispatchEvent(new Event('online')));
        await pollUntil(() => syncGets >= 2, 5000, 'A307 re-pull GET');
        await h.page.waitForFunction((uid) => {
          try {
            const st = JSON.parse(localStorage.getItem('mxAppState:' + uid) || 'null');
            return Boolean(st && Number(st.version) === 6);
          } catch { return false; }
        }, UID, { timeout: 5000 });
        if (releaseChat) releaseChat();

        await pollUntil(() => posts.length >= 1, 7000, 'A307 post-summary push');
        await sleep(150);
        const rlText = await h.page.locator('#ap-rl').textContent();
        assertCond(String(rlText || '').includes(SUM_TEXT), 'summary missing from rendered current list');
        const inPush = posts.some((b) => Array.isArray(b.readlater) && b.readlater.some((x) => x && x.id === ITEM_ID && x.aiSummary === SUM_TEXT));
        assertCond(inPush, 'pushed snapshot lost summary on replaced item');
      });
    } finally {
      if (releaseChat) releaseChat();
      await h.close();
    }
  }

  // ---------- A-308：/models 在途双击不启动并发批次；单击正常完成并复位按钮 ----------
  {
    const snap = makeSnapBase();
    snap.readlater = [
      { id: 'batch-308-1', url: 'https://reader.example.test/b1', title: 'Batch One', addedAt: 1100, updatedAt: 1100, readAt: 0, aiSummary: '' },
      { id: 'batch-308-2', url: 'https://reader.example.test/b2', title: 'Batch Two', addedAt: 1200, updatedAt: 1200, readAt: 0, aiSummary: '' },
    ];
    let modelsCalls = 0;
    let chatCalls = 0;
    const common = commonApi();
    const h = await makeHarness(browser, async (route, req, u, sendJson) => {
      if (await common(route, req, u, sendJson)) return;
      const pn = u.pathname;
      if (pn === '/api/v2/sync' && req.method() === 'GET') { await sendJson(route, 200, snap, { 'X-Moox-Version': '7' }); return; }
      if (pn === '/api/v2/sync' && req.method() === 'POST') { await sendJson(route, 200, { version: 8 }); return; }
      if (pn === '/api/v2/ai/models') {
        modelsCalls += 1;
        await sleep(500);
        await sendJson(route, 200, { models: [{ id: 'mock-model' }], data: [{ id: 'mock-model' }] });
        return;
      }
      if (pn === '/api/v2/ai/extract') { await sendJson(route, 200, { text: 'batch body' }); return; }
      if (pn === '/api/v2/ai/chat/completions') {
        chatCalls += 1;
        await sendJson(route, 200, { choices: [{ message: { content: 'BATCH_SUM_' + chatCalls } }] });
        return;
      }
      await sendJson(route, 200, { ok: true });
    });
    try {
      let initialLabel = '';
      await runCheck('A308:double-click-while-models-pending-runs-single-batch-and-resets-button', async () => {
        await h.page.goto(ORIGIN + '/app', { waitUntil: 'domcontentloaded', timeout: 15000 });
        await h.page.waitForFunction((uid) => {
          try {
            const st = JSON.parse(localStorage.getItem('mxAppState:' + uid) || 'null');
            return Boolean(st && Number(st.version) === 7 && !st.dirty);
          } catch { return false; }
        }, UID, { timeout: 8000 });
        await h.page.click('#ap-tab-rl');
        await h.page.waitForSelector('#ap-batchai', { state: 'visible', timeout: 5000 });
        initialLabel = (await h.page.locator('#ap-batchai').textContent()) || '';
        assertCond(initialLabel.length > 0, 'initial batch button label empty');
        await h.page.evaluate(() => {
          const b = document.getElementById('ap-batchai');
          b.click();
          b.click();
        });
        await sleep(1300);
        const afterLabel = (await h.page.locator('#ap-batchai').textContent()) || '';
        assertCond(modelsCalls === 1, 'expected exactly 1 /models request, got ' + modelsCalls);
        assertCond(afterLabel === initialLabel, 'button label not restored: ' + afterLabel);
        assertCond(chatCalls === 0, 'aborted double-click should not run chat summaries, got ' + chatCalls);
        const unhandled = await h.page.evaluate(() => window.__unhandled || []);
        assertCond(unhandled.length === 0, 'unhandled rejections: ' + JSON.stringify(unhandled));
      });
      await runCheck('A308:single-click-positive-control-completes-and-resets', async () => {
        modelsCalls = 0;
        chatCalls = 0;
        await h.page.locator('#ap-batchai').click();
        await pollUntil(async () => {
          const t = (await h.page.locator('#ap-batchai').textContent()) || '';
          return chatCalls === 2 && t === initialLabel;
        }, 8000, 'A308 single-click batch completion');
        await sleep(200);
        const label = (await h.page.locator('#ap-batchai').textContent()) || '';
        assertCond(modelsCalls === 1 && chatCalls === 2, `unexpected counts models=${modelsCalls} chat=${chatCalls}`);
        assertCond(label === initialLabel, 'button not restored after completion: ' + label);
        const unhandled = await h.page.evaluate(() => window.__unhandled || []);
        assertCond(unhandled.length === 0, 'unhandled rejections after single run: ' + JSON.stringify(unhandled));
      });
    } finally { await h.close(); }
  }

  // ---------- A-318：409 拉取 mergeRemote 时按 settingsKeyAt LWW 采纳远端较新设置 ----------
  {
    const snap1 = makeSnapBase();
    const t0 = snap1.exportedAt;
    snap1.lists = [{ _id: 9301, title: 'A318_BASE_LIST', tabs: [], urls: [], time: t0, updatedAt: t0 }];
    snap1.settings = {
      rlAiAssistant: 'off', aiBaseUrl: 'https://local-api.example.test',
      mxListTombstones: {}, mxRlTombstones: {},
      settingsKeyAt: { rlAiAssistant: 1000 }, updatedAt: 1000,
    };
    const remote2 = JSON.parse(JSON.stringify(snap1));
    remote2.settings = {
      rlAiAssistant: 'on', extraRemoteOnlyPref: 'adopted-318', aiBaseUrl: 'https://evil.example.test',
      mxListTombstones: {}, mxRlTombstones: {},
      settingsKeyAt: { rlAiAssistant: 3000 }, updatedAt: 3000,
    };
    let syncGets = 0;
    const posts = [];
    const common = commonApi();
    const h = await makeHarness(browser, async (route, req, u, sendJson) => {
      if (await common(route, req, u, sendJson)) return;
      if (u.pathname === '/api/v2/sync' && req.method() === 'GET') {
        syncGets += 1;
        await sendJson(route, 200, syncGets === 1 ? snap1 : remote2, { 'X-Moox-Version': syncGets === 1 ? '5' : '6' });
        return;
      }
      if (u.pathname === '/api/v2/sync' && req.method() === 'POST') {
        try { posts.push(JSON.parse(req.postData() || '{}')); } catch { posts.push({ parseError: true }); }
        if (posts.length === 1) { await sendJson(route, 409, { error: { code: 'VERSION_CONFLICT', message: 'conflict' } }); return; }
        await sendJson(route, 200, { version: 7 }); return;
      }
      await sendJson(route, 200, { ok: true });
    });
    try {
      await runCheck('A318:mergeRemote-on-409-merges-remote-newer-settings-and-skips-protected', async () => {
        await h.page.goto(ORIGIN + '/app', { waitUntil: 'domcontentloaded', timeout: 15000 });
        await h.page.waitForFunction(() => {
          const el = document.getElementById('ap-lists');
          return Boolean(el && el.textContent && el.textContent.includes('A318_BASE_LIST'));
        }, null, { timeout: 8000 });
        await h.page.fill('#ap-newlist', 'A318_LOCAL_EDIT_LIST');
        await h.page.click('#ap-addlist');
        await pollUntil(() => posts.length >= 2, 8000, 'A318 push after 409 merge');
        await sleep(150);
        const body = posts[posts.length - 1] || {};
        const st = body.settings || {};
        assertCond(st.rlAiAssistant === 'on', 'newer remote setting rolled back: ' + JSON.stringify(st.rlAiAssistant));
        assertCond(st.extraRemoteOnlyPref === 'adopted-318', 'remote-only setting key not merged: ' + JSON.stringify(st.extraRemoteOnlyPref));
        assertCond(st.aiBaseUrl === 'https://local-api.example.test', 'protected service address key was overwritten');
        assertCond(st.mxListTombstones && typeof st.mxListTombstones === 'object' && st.mxRlTombstones && typeof st.mxRlTombstones === 'object', 'tombstone maps lost');
        assertCond((body.lists || []).some((l) => l && l.title === 'A318_LOCAL_EDIT_LIST'), 'local dirty list lost in merge');
      });
    } finally { await h.close(); }
  }

  // ---------- A-310：注册后修改邮箱输入框，重发与验证均使用当前邮箱 ----------
  {
    const resendBodies = [];
    const verifyBodies = [];
    const signUpBodies = [];
    const h = await makeHarness(browser, async (route, req, u, sendJson) => {
      const pn = u.pathname;
      if (pn === '/api/v2/auth/get-session') { await sendJson(route, 200, null); return; }
      if (pn === '/api/v2/auth/sign-up/email' && req.method() === 'POST') {
        try { signUpBodies.push(JSON.parse(req.postData() || '{}')); } catch { /* ignore */ }
        await sendJson(route, 200, { ok: true }); return;
      }
      if (pn === '/api/v2/auth/email-otp/send-verification-otp' && req.method() === 'POST') {
        try { resendBodies.push(JSON.parse(req.postData() || '{}')); } catch { /* ignore */ }
        await sendJson(route, 200, { success: true }); return;
      }
      if (pn === '/api/v2/auth/email-otp/verify-email' && req.method() === 'POST') {
        let body = {};
        try { body = JSON.parse(req.postData() || '{}'); } catch { /* ignore */ }
        verifyBodies.push(body);
        await sendJson(route, 200, { user: { id: 'u-ver-310', email: body.email, role: 'pending' } });
        return;
      }
      if (pn === '/api/v2/events') { await route.abort('connectionrefused'); return; }
      await sendJson(route, 200, { ok: true });
    });
    try {
      await runCheck('A310:edit-reg-email-after-signup-resend-and-verify-use-new-email', async () => {
        await h.page.goto(ORIGIN + '/login', { waitUntil: 'domcontentloaded', timeout: 15000 });
        await h.page.click('#tab-reg');
        await h.page.fill('#lg-reg-email', 'old-reg@example.test');
        await h.page.fill('#lg-reg-pwd', 'Passw0rd123');
        await h.page.fill('#lg-reg-pwd2', 'Passw0rd123');
        await h.page.click('#lg-reg-btn');
        await h.page.waitForFunction(() => {
          const rv = document.getElementById('reg-verify');
          return Boolean(rv && !rv.hidden);
        }, null, { timeout: 5000 });
        assertCond(signUpBodies.length === 1 && signUpBodies[0].email === 'old-reg@example.test', 'initial signup email mismatch');

        await h.page.evaluate(() => {
          const input = document.getElementById('lg-reg-email');
          input.value = 'new-reg@example.test';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await sleep(50);
        const hint = (await h.page.locator('#reg-code-hint').textContent()) || '';

        await h.page.click('#lg-reg-resend');
        await pollUntil(() => resendBodies.length >= 1, 5000, 'A310 resend request');
        await h.page.fill('#lg-reg-otp', '123456');
        await h.page.click('#lg-reg-verify-btn');
        await pollUntil(() => verifyBodies.length >= 1, 5000, 'A310 verify request');

        assertCond(hint.includes('new-reg@example.test') && !hint.includes('old-reg@example.test'), 'hint still shows old email: ' + hint);
        assertCond(resendBodies[0].email === 'new-reg@example.test', 'resend used stale email: ' + resendBodies[0].email);
        assertCond(verifyBodies[0].email === 'new-reg@example.test', 'verify used stale email: ' + verifyBodies[0].email);
      });
    } finally { await h.close(); }
  }
} catch (e) {
  await runCheck('outer-runtime-fatal-check', async () => {
    throw e;
  });
} finally {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
}

const failedChecks = checks.filter((c) => !c.pass);
emitResult({
  id: 'l1r-webapp-login',
  total: checks.length,
  passed: checks.length - failedChecks.length,
  failed: failedChecks.length,
  checks,
  failedChecks,
  harnessError: false,
}, failedChecks.length === 0, 1);
