import fs from 'node:fs';
import { createRequire } from 'node:module';
import { runItem, check, waitUntil, writeResult, sleep } from './probe-util.mjs';

const requireHere = createRequire(import.meta.url);
function loadPlaywright() {
  const cands = [process.env.MOOX_PW, process.env.TPIR_PW, path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'), 'playwright-core'].filter(Boolean);
  for (const c of cands) { try { return requireHere(c); } catch { /* next */ } }
  throw new Error('playwright-core not found');
}
function resolveBrowserPath() {
  const cands = [process.env.MOOX_EDGE, process.env.MOOX_CHROME, process.env.TPIR_CHROME, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
  for (const p of cands) { if (fs.existsSync(p)) return p; }
  throw new Error('Edge executable not found');
}
const WEB_MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
function proUsage() {
  return { plan: 'pro', planName: 'Pro', status: 'active', periodEnd: Date.now() + 30 * 86400000,
    entitlements: { aiSummariesDaily: 1000, devices: 10, syncTabs: true, syncReadlater: true, capacityBytes: 104857600, integrations: true },
    features: { aiAssistant: true, cloudSync: true, integrations: true },
    usage: { aiUsedToday: 0, devicesActive: 1, bytesUsed: 0 }, ai: { quota: 1000, used: 0 }, tokens: 2, snapshots: { count: 0, bytes: 0 },
    aiSessions: { count: 0, bytes: 0 }, davBytes: 0, quotaBytes: 104857600 };
}
async function openAssistantPage(browser, { loggedIn = true, csp = null, originBase = 'https://cf21c-assist.test', routes = {} } = {}) {
  const webRoot = path.join(ROOT, 'server', 'src', 'web');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const pageErrors = [];
  await context.addInitScript(() => { window.__unhandled = []; window.addEventListener('unhandledrejection', (e) => window.__unhandled.push(String(e.reason || 'rej'))); });
  const fulfillFile = async (route, fp) => {
    const ext = path.extname(fp).toLowerCase();
    const headers = { 'Content-Type': WEB_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' };
    if (csp) headers['Content-Security-Policy'] = csp;
    await route.fulfill({ status: 200, headers, body: fs.readFileSync(fp) });
  };
  await context.route('**/assistant*', (route) => fulfillFile(route, path.join(webRoot, 'assistant', 'index.html')));
  await context.route('**/web/**', (route) => {
    const rel = decodeURIComponent(new URL(route.request().url()).pathname.replace(/^\/web\//, ''));
    const fp = path.resolve(webRoot, rel);
    if (!fp.startsWith(webRoot) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) return route.fulfill({ status: 404, body: 'not found' });
    return fulfillFile(route, fp);
  });
  const jr = (status, body) => async (route) => route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
  await context.route('**/api/v2/auth/get-session', jr(200, loggedIn ? { user: { id: 'u-cf21c', email: 'cf21c@example.local', emailVerified: true, role: 'user' }, session: { id: 's-cf21c' } } : null));
  await context.route('**/api/v2/me/usage', jr(200, proUsage()));
  await context.route('**/api/v2/ai/models', jr(200, { object: 'list', data: [{ id: 'moox-lite', object: 'model' }], models: [{ id: 'moox-lite', label: 'moox-lite' }] }));
  await context.route(/\/api\/v2\/ai\/sessions/, (route) => fulfillJson(route, 200, route.request().method() === 'GET' ? { sessions: [] } : { saved: true, version: 1 }));
  for (const [pattern, handler] of Object.entries(routes)) await context.route(pattern, handler);
  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
  await page.goto(originBase + '/assistant', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => document.getElementById('app') && !document.getElementById('app').hidden, null, { timeout: 20000 });
  await sleep(300);
  return { context, page, pageErrors, close: async () => { try { await context.close(); } catch { /* ignore */ } } };
}
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ORIGIN = 'https://cf21c-assist.test';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'self'";

function clone(v) { return JSON.parse(JSON.stringify(v)); }
function fulfillJson(route, status, obj) {
  return route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(obj) });
}
async function renameSession(page, sid, title) {
  await page.locator(`#sesslist .sess[data-id="${sid}"]`).click({ timeout: 5000 });
  await page.evaluate((t) => { window.prompt = () => t; }, title);
  await page.locator(`#sesslist .sess[data-id="${sid}"]`).dispatchEvent('dblclick');
}
async function rowTitle(page, sid) {
  return await page.evaluate((id) => document.querySelector(`#sesslist .sess[data-id="${id}"] .t`)?.textContent || '', sid);
}
async function triggerFocusPull(page, getCountFn, prevGets) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const got = await waitUntil(() => getCountFn() > prevGets, 3000, 40);
  await sleep(350);
  return got;
}

async function probeA309(browser) {
  return await runItem('A-309', async (item) => {
    const now = Date.now();
    const s1 = { id: 'cf21c-a309-s1', title: '远端旧标题A309', createdAt: now - 100000, updatedAt: now - 100000, version: 1, messages: [{ role: 'user', content: '远端旧消息A309', at: now - 100000 }] };
    const s2 = { id: 'cf21c-a309-s2', title: '会话二初始标题', createdAt: now - 90000, updatedAt: now - 90000, version: 1, messages: [{ role: 'user', content: '会话二消息', at: now - 90000 }] };
    let remoteForGet = [clone(s1), clone(s2)];
    let getCount = 0;
    const puts = [];
    let putFinished = 0;
    const handler = async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (req.method() === 'GET' && u.pathname === '/api/v2/ai/sessions') {
        await fulfillJson(route, 200, { sessions: clone(remoteForGet) });
        getCount++;
        return;
      }
      if (req.method() === 'PUT') {
        const sid = decodeURIComponent(u.pathname.slice('/api/v2/ai/sessions/'.length));
        let body = {};
        try { body = req.postDataJSON() || {}; } catch { /* ignore */ }
        puts.push({ at: Date.now(), sid, body });
        if (sid === s1.id) await sleep(2400); // hold PUT in-flight window open
        putFinished++;
        return fulfillJson(route, 200, { saved: true, version: puts.length });
      }
      if (req.method() === 'DELETE') return fulfillJson(route, 200, { deleted: true });
      return fulfillJson(route, 200, { ok: true });
    };
    const h = await openAssistantPage(browser, {
      loggedIn: true, csp: CSP, originBase: ORIGIN,
      routes: { '**/api/v2/ai/sessions**': handler },
    });
    try {
      await h.page.waitForSelector(`#sesslist .sess[data-id="${s1.id}"]`, { timeout: 8000 });
      await h.page.locator(`#sesslist .sess[data-id="${s1.id}"]`).click();

      const localTitle = '本地未落盘新标题CF21C';
      await h.page.evaluate((t) => { window.prompt = () => t; }, localTitle);
      await h.page.locator(`#sesslist .sess[data-id="${s1.id}"]`).dispatchEvent('dblclick');
      const titleImmediately = await rowTitle(h.page, s1.id);

      // Variant / positive control: clean session s2 receives a genuine remote update during same pull.
      remoteForGet = [clone(s1), { ...clone(s2), title: '会话二远端更新标题' }];
      const prevGet = getCount;
      const gotPull1 = await triggerFocusPull(h.page, () => getCount, prevGet);
      const titleDuringDebounce = await rowTitle(h.page, s1.id);
      const s2TitleAfterPull = await rowTitle(h.page, s2.id);
      const logDuringDebounce = await h.page.evaluate(() => document.getElementById('log')?.textContent || '');

      check(item, 'debounce-window-focus-pull-keeps-local-rename-and-messages', gotPull1 && titleImmediately === localTitle && titleDuringDebounce === localTitle && logDuringDebounce.includes('远端旧消息A309'),
        { gotPull1, titleImmediately, titleDuringDebounce, expected: localTitle, getCount });
      check(item, 'positive-clean-session-still-merges-remote-title-update', s2TitleAfterPull === '会话二远端更新标题',
        { s2TitleAfterPull, expected: '会话二远端更新标题' });

      // In-flight PUT window: pushTimers already deleted at timer fire, dirtyIds keeps local copy protected.
      const putStartedOk = await waitUntil(() => puts.filter((p) => p.sid === s1.id).length >= 1, 4000, 50);
      const prevGet2 = getCount;
      const gotPull2 = await triggerFocusPull(h.page, () => getCount, prevGet2);
      const titleDuringPut = await rowTitle(h.page, s1.id);
      const putFinishedOk = await waitUntil(() => putFinished >= 1, 6000, 80);
      // Now simulate server caught up with PUT payload; clean pull must converge to same title.
      const lastPut = puts.filter((p) => p.sid === s1.id).at(-1);
      remoteForGet = [{ ...clone(s1), title: lastPut?.body?.title || localTitle, messages: clone(lastPut?.body?.messages || s1.messages) }, clone(remoteForGet[1])];
      const prevGet3 = getCount;
      await triggerFocusPull(h.page, () => getCount, prevGet3);
      const titleAfterSettled = await rowTitle(h.page, s1.id);
      check(item, 'inflight-put-window-protected-and-converges-after-save', putStartedOk && gotPull2 && titleDuringPut === localTitle && putFinishedOk && titleAfterSettled === localTitle,
        { putStartedOk, titleDuringPut, putFinishedOk, titleAfterSettled, putCount: puts.length });

      // Local-only unsaved session absent from server list must survive focus pull while dirty/pending.
      await h.page.locator('#new').click();
      const localOnlyId = await h.page.evaluate(() => document.querySelector('#sesslist .sess.on')?.getAttribute('data-id') || '');
      const localOnlyTitle = '本地独有未同步会话';
      await h.page.evaluate((t) => { window.prompt = () => t; }, localOnlyTitle);
      await h.page.locator(`#sesslist .sess[data-id="${localOnlyId}"]`).dispatchEvent('dblclick');
      const prevGet4 = getCount;
      const gotPull4 = await triggerFocusPull(h.page, () => getCount, prevGet4);
      const localOnlyStillThere = await h.page.evaluate((id) => Boolean(document.querySelector(`#sesslist .sess[data-id="${id}"]`)), localOnlyId);
      const localOnlyTitleDom = await rowTitle(h.page, localOnlyId);
      check(item, 'local-only-pending-session-not-dropped-by-server-pull', gotPull4 && Boolean(localOnlyId) && localOnlyStillThere && localOnlyTitleDom === localOnlyTitle,
        { localOnlyId, localOnlyStillThere, localOnlyTitleDom });
    } finally {
      await h.close();
    }
  });
}

async function runRetryScenario(browser, { sid, mode, newTitle }) {
  const now = Date.now();
  const seed = { id: sid, title: '重试前旧标题', createdAt: now - 50000, updatedAt: now - 50000, version: 1, messages: [{ role: 'user', content: 'retry seed', at: now - 50000 }] };
  const putTimes = [];
  const putBodies = [];
  let deleteCount = 0;
  let getCount = 0;
  const handler = async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (req.method() === 'GET' && u.pathname === '/api/v2/ai/sessions') {
      await fulfillJson(route, 200, { sessions: [clone({ ...seed, title: mode === 'abort' ? seed.title : currentServerTitle })] });
      getCount++;
      return;
    }
    if (req.method() === 'PUT') {
      putTimes.push(Date.now());
      let body = {};
      try { body = req.postDataJSON() || {}; } catch { /* ignore */ }
      putBodies.push(body);
      const attempt = putTimes.length;
      if (mode === 'status503' && attempt === 1) return fulfillJson(route, 503, { error: { code: 'TEMP_UNAVAILABLE', message: 'temporary' } });
      if (mode === 'abort' && attempt === 1) return route.abort('connectionreset');
      if (mode === 'biz400') return fulfillJson(route, 400, { error: { code: 'BAD_SESSION', message: 'business rejected' }, reason: 'stale' });
      currentServerTitle = body.title || currentServerTitle;
      return fulfillJson(route, 200, { saved: true, version: attempt });
    }
    if (req.method() === 'DELETE') {
      deleteCount++;
      return fulfillJson(route, 200, { deleted: true });
    }
    return fulfillJson(route, 200, { ok: true });
  };
  let currentServerTitle = seed.title;
  const h = await openAssistantPage(browser, {
    loggedIn: true, csp: CSP, originBase: ORIGIN,
    routes: { '**/api/v2/ai/sessions**': handler },
  });
  try {
    await h.page.waitForSelector(`#sesslist .sess[data-id="${sid}"]`, { timeout: 8000 });
    await renameSession(h.page, sid, newTitle);
    return {
      h, putTimes, putBodies, getCount: () => getCount, deleteCount: () => deleteCount,
      close: async () => { await h.close(); },
    };
  } catch (e) {
    await h.close();
    throw e;
  }
}

async function probeA319(browser) {
  return await runItem('A-319', async (item) => {
    // 1) HTTP 503 transient failure -> bounded backoff retry succeeds; dirty state survives pull during backoff.
    const s503 = await runRetryScenario(browser, { sid: 'cf21c-a319-503', mode: 'status503', newTitle: 'CF21C-503重试新标题' });
    try {
      const firstPut = await waitUntil(() => s503.putTimes.length >= 1, 4000, 50);
      const gotRetryPull = await triggerFocusPull(s503.h.page, s503.getCount, s503.getCount());
      const titleDuringBackoff = await rowTitle(s503.h.page, 'cf21c-a319-503');
      const gotSecond = await waitUntil(() => s503.putTimes.length >= 2, 9000, 80);
      await sleep(300);
      const intervalMs = s503.putTimes.length >= 2 ? s503.putTimes[1] - s503.putTimes[0] : -1;
      check(item, 'transient-503-retries-and-eventually-succeeds', firstPut && gotSecond && s503.putTimes.length === 2 && s503.putBodies[1]?.title === 'CF21C-503重试新标题',
        { gotSecond, putCount: s503.putTimes.length, intervalMs, titles: s503.putBodies.map((b) => b.title) });
      check(item, 'dirty-protection-held-during-retry-backoff-window', firstPut && gotRetryPull && titleDuringBackoff === 'CF21C-503重试新标题',
        { gotRetryPull, titleDuringBackoff, expected: 'CF21C-503重试新标题', intervalMs });
    } finally { await s503.close(); }

    // 2) Network-level connection reset (status 0 / fetch throw) -> also retried.
    const sNet = await runRetryScenario(browser, { sid: 'cf21c-a319-net', mode: 'abort', newTitle: 'CF21C-断网重试新标题' });
    try {
      const gotSecondNet = await waitUntil(() => sNet.putTimes.length >= 2, 9000, 80);
      await sleep(250);
      const netInterval = sNet.putTimes.length >= 2 ? sNet.putTimes[1] - sNet.putTimes[0] : -1;
      check(item, 'variant-network-connection-reset-also-retried', gotSecondNet && sNet.putTimes.length === 2 && sNet.putBodies[1]?.title === 'CF21C-断网重试新标题',
        { gotSecondNet, putCount: sNet.putTimes.length, netInterval });
    } finally { await sNet.close(); }

    // 3) Business 4xx rejection -> NOT blindly retried.
    const sBiz = await runRetryScenario(browser, { sid: 'cf21c-a319-biz', mode: 'biz400', newTitle: 'CF21C-业务拒写标题' });
    try {
      await waitUntil(() => sBiz.putTimes.length >= 1, 4000, 50);
      await sleep(5200);
      check(item, 'variant-business-400-not-retried', sBiz.putTimes.length === 1,
        { putCount: sBiz.putTimes.length, note: 'PUT HTTP 400 must not schedule 2.5s retry' });
    } finally { await sBiz.close(); }

    // 4) Delete session during backoff window -> pending retry cancelled, never PUTs deleted session again.
    const sDel = await runRetryScenario(browser, { sid: 'cf21c-a319-del', mode: 'status503', newTitle: 'CF21C-删除前改名' });
    try {
      await waitUntil(() => sDel.putTimes.length >= 1, 4000, 50);
      await sDel.h.page.evaluate(() => { window.confirm = () => true; });
      await sDel.h.page.locator('#sesslist .sess[data-id="cf21c-a319-del"] .del').click({ timeout: 4000 });
      const deletedOk = await waitUntil(() => sDel.deleteCount() >= 1, 4000, 50);
      const putsAtDelete = sDel.putTimes.length;
      await sleep(4000);
      const stillInDom = await sDel.h.page.evaluate(() => Boolean(document.querySelector('#sesslist .sess[data-id="cf21c-a319-del"]')));
      check(item, 'variant-deleted-session-cancels-pending-retry', deletedOk && sDel.putTimes.length === putsAtDelete && !stillInDom,
        { deletedOk, putsAtDelete, putsAfter4s: sDel.putTimes.length, stillInDom });
    } finally { await sDel.close(); }
  });
}

let browser = null;
const items = [];
try {
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({
    executablePath: resolveBrowserPath(),
    headless: process.env.MOOX_HEADLESS !== '0',
    timeout: 90000,
    args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-gpu'],
  });

async function probeA322(browser) {
  return await runItem('A-322', async (item) => {
    const SID_A = 'cf21c-a322-sidA';
    const SID_B = 'cf21c-a322-sidB';
    const now = Date.now();
    const mkSess = (id, title, tag) => ({ id, title, createdAt: now - 60000, updatedAt: now - 50000, version: 1, messages: [{ role: 'user', content: 'msg ' + tag, at: now - 60000 }] });
    let currentAccount = 'A';
    let expireA = false;
    let getCount = 0;
    const putLog = [];
    const handler = async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.pathname === '/api/v2/auth/sign-in/email' && req.method() === 'POST') {
        currentAccount = 'B';
        return fulfillJson(route, 200, { token: 'tok-b-cf21c', user: { id: 'user-B', email: 'b@cf21c.test' } });
      }
      if (req.method() === 'GET' && u.pathname === '/api/v2/ai/sessions') {
        let out;
        if (currentAccount === 'B') out = [mkSess(SID_B, 'B自己的会话标题323', 'B')];
        else if (expireA) { await fulfillJson(route, 401, { error: { message: 'Session expired' } }); getCount++; return; }
        else out = [mkSess(SID_A, 'A的初始会话标题', 'A')];
        await fulfillJson(route, 200, { sessions: clone(out) });
        getCount++;
        return;
      }
      if (req.method() === 'PUT') {
        const sid = decodeURIComponent(u.pathname.slice('/api/v2/ai/sessions/'.length));
        let body = {};
        try { body = req.postDataJSON() || {}; } catch { /* ignore */ }
        putLog.push({ at: Date.now(), accountAtPut: currentAccount, sid, title: body.title || '' });
        return fulfillJson(route, 200, { saved: true, version: 2 });
      }
      return fulfillJson(route, 200, { ok: true });
    };
    const h = await openAssistantPage(browser, {
      loggedIn: true, csp: CSP, originBase: ORIGIN,
      routes: { '**/api/v2/auth/sign-in/email': handler, '**/api/v2/ai/sessions**': handler },
    });
    try {
      await h.page.waitForSelector(`#sesslist .sess[data-id="${SID_A}"]`, { timeout: 8000 });
      await renameSession(h.page, SID_A, 'A改名未落盘标题CF21C');
      expireA = true;
      const prevGet = getCount;
      await pageFocus401(h.page, () => getCount, prevGet);
      await h.page.waitForFunction(() => { const a = document.getElementById('auth'); return a && !a.hidden; }, null, { timeout: 5000 });
      await h.page.fill('#l-email', 'b@cf21c.test');
      await h.page.fill('#l-pwd', 'PasswordB12345');
      await h.page.click('#l-btn');
      await h.page.waitForSelector(`#sesslist .sess[data-id="${SID_B}"]`, { timeout: 8000 });
      // Wait well past A's original 900ms debounce timer and any delayed side effects.
      await sleep(2200);
      const putsForA = putLog.filter((p) => p.sid === SID_A);
      const domState = await h.page.evaluate(() => {
        const titles = [...document.querySelectorAll('#sesslist .sess .t')].map((x) => x.textContent || '');
        const ids = [...document.querySelectorAll('#sesslist .sess')].map((x) => x.getAttribute('data-id'));
        return { titles, ids, appVisible: !document.getElementById('app').hidden };
      });
      check(item, 'no-cross-account-timer-put-and-only-b-sessions-after-relogin',
        domState.appVisible && putsForA.length === 0 && domState.ids.length === 1 && domState.ids[0] === SID_B && !domState.titles.some((t) => t.includes('A改名') || t.includes('A的初始')),
        { putsForA: putsForA.length, putLog, domState });

      // Variant positive control: B's own session can still be edited and saved normally after resetSessionState.
      await renameSession(h.page, SID_B, 'B会话改名正常保存');
      const bPutOk = await waitUntil(() => putLog.some((p) => p.sid === SID_B && p.title === 'B会话改名正常保存'), 5000, 60);
      await sleep(250);
      const bTitleDom = await rowTitle(h.page, SID_B);
      const bPutCount = putLog.filter((p) => p.sid === SID_B).length;
      check(item, 'variant-b-session-normal-rename-save-after-reset', bPutOk && bTitleDom === 'B会话改名正常保存' && bPutCount === 1,
        { bPutOk, bTitleDom, bPutCount, putLog });
    } finally {
      await h.close();
    }
  });
}

async function pageFocus401(page, getCountFn, prevGets) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await waitUntil(() => getCountFn() > prevGets, 3000, 30);
  await sleep(150);
}

async function probeA323(browser) {
  return await runItem('A-323', async (item) => {
    const SID = 'cf21c-a323-s1';
    const SERVER_T = '服务端旧标题323';
    const LOCAL_T = '本地未保存新标题X323';
    const now = Date.now();
    const seed = { id: SID, title: SERVER_T, createdAt: now - 60000, updatedAt: now - 50000, version: 1, messages: [{ role: 'user', content: 'm323', at: now - 60000 }] };
    let rejectMode = true;
    let serverTitle = SERVER_T;
    let getCount = 0;
    const puts = [];
    const handler = async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (req.method() === 'GET' && u.pathname === '/api/v2/ai/sessions') {
        await fulfillJson(route, 200, { sessions: [{ ...clone(seed), title: serverTitle }] });
        getCount++;
        return;
      }
      if (req.method() === 'PUT') {
        let body = {};
        try { body = req.postDataJSON() || {}; } catch { /* ignore */ }
        puts.push({ at: Date.now(), body });
        if (rejectMode) return fulfillJson(route, 400, { saved: false, reason: 'stale' });
        serverTitle = body.title || serverTitle;
        return fulfillJson(route, 200, { saved: true, version: puts.length });
      }
      return fulfillJson(route, 200, { ok: true });
    };
    const h = await openAssistantPage(browser, {
      loggedIn: true, csp: CSP, originBase: ORIGIN,
      routes: { '**/api/v2/ai/sessions**': handler },
    });
    try {
      await h.page.waitForSelector(`#sesslist .sess[data-id="${SID}"]`, { timeout: 8000 });
      await renameSession(h.page, SID, LOCAL_T);
      const firstPut = await waitUntil(() => puts.length >= 1, 4000, 50);
      await sleep(350); // allow onFail 400 handler to run
      const prevGet = getCount;
      const gotPull = await triggerFocusPull(h.page, () => getCount, prevGet);
      const titleAfterRejectPull = await rowTitle(h.page, SID);
      check(item, 'business-400-rejected-unsaved-edit-survives-focus-pull',
        firstPut && gotPull && puts.length === 1 && titleAfterRejectPull === LOCAL_T,
        { firstPut, gotPull, putCount: puts.length, titleAfterRejectPull, expected: LOCAL_T });

      // Variant / positive control: next user edit retries save; once server confirms saved:true, dirty clears and pull converges.
      rejectMode = false;
      const SECOND_T = '本地再编辑后保存成功323';
      await renameSession(h.page, SID, SECOND_T);
      const secondPutOk = await waitUntil(() => puts.length >= 2, 4000, 50);
      await sleep(350);
      const titleAfterSecondSave = await rowTitle(h.page, SID);
      const prevGet2 = getCount;
      const gotPull2 = await triggerFocusPull(h.page, () => getCount, prevGet2);
      await sleep(1500);
      const titleAfterCleanPull = await rowTitle(h.page, SID);
      check(item, 'variant-next-edit-success-clears-dirty-and-converges-with-server',
        secondPutOk && titleAfterSecondSave === SECOND_T && gotPull2 && titleAfterCleanPull === SECOND_T && puts.length === 2,
        { secondPutOk, titleAfterSecondSave, gotPull2, titleAfterCleanPull, totalPuts: puts.length, serverTitle });
    } finally {
      await h.close();
    }
  });
}

  for (const [id, fn] of [['A-309', probeA309], ['A-319', probeA319], ['A-322', (br) => probeA322(br)], ['A-323', (br) => probeA323(br)]]) {
    console.log(`CF21C_BEGIN ${id}`);
    const it = await fn(browser);
    items.push(it);
    console.log(`CF21C_ITEM ${id} pass=${it.pass} harnessError=${it.harnessError ? 'YES' : 'null'} checks=${it.checks.filter((c) => c.pass).length}/${it.checks.length}`);
  }
} catch (e) {
  items.push({ ledgerId: 'BROWSER_FATAL', pass: false, harnessError: String((e && (e.stack || e.message)) || e), checks: [] });
} finally {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
}
const payload = { seat: 'confirm-21-c', lane: 'browser', role: process.env.CF21C_ROLE || 'unknown', items, allPass: items.length === 4 && items.every((i) => i.pass), harnessErrors: items.filter((i) => i.harnessError).length };
writeResult(path.join(ROOT, 'cf21c-browser-results.json'), payload);
console.log(`CF21C_SUMMARY lane=browser allPass=${payload.allPass} harnessErrors=${payload.harnessErrors}`);
process.exit(0);
