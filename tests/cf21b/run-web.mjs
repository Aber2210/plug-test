// Independent non-fixer browser confirmation probes for Web /app app.js (A-306, A-307, A-308, A-318).
// Runs ONLY on GitHub Actions Windows runner with real Microsoft Edge + playwright-core.
// Serves real server/src/web static files via route interception and mocks /api/v2/sync, auth, and AI endpoints.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const WEB_ROOT = path.join(ROOT, 'server', 'src', 'web');
const pwPkg = path.resolve(process.cwd(), '.e2e-tools', 'node_modules', 'playwright-core');
const { chromium } = require(pwPkg);

const UID = 'cf21b-web-user-1';
const ORIGIN = 'https://cf21b-webapp.test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const WEB_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function baseSnapshot(lists = [], readlater = [], settings = {}) {
  return {
    format: 'moox-sync/1', ownerId: UID, exportedAt: Date.now(),
    lists, readlater,
    settings: Object.assign({ mxListTombstones: {}, mxRlTombstones: {} }, settings),
  };
}

async function makeAppContext(browser, opts) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    try { localStorage.setItem('mxWebLang', 'zh'); } catch { /* ignore */ }
    window.__unhandled = [];
    window.addEventListener('unhandledrejection', (e) => {
      window.__unhandled.push(String((e.reason && (e.reason.message || e.reason)) || 'rej'));
    });
  });
  if (opts.seedState) {
    await context.addInitScript((arg) => {
      try {
        const k = 'mxAppState:' + arg.uid;
        if (!localStorage.getItem(k)) localStorage.setItem(k, JSON.stringify(arg.st));
      } catch { /* ignore */ }
    }, { uid: UID, st: opts.seedState });
  }

  const state = Object.assign({
    getCount: 0, version: 1,
    postBodies: [], postCount: 0,
    chatCount: 0, modelsCount: 0, extractCount: 0,
    chatPlan: { hold: false, summary: 'CF21B_DEFAULT_SUMMARY' },
    chatArrived: false,
    releaseChat: null,
    modelsPlan: { hold: false },
    modelsDeferreds: [],
  }, opts.state || {});

  if (opts.seedState) {
    // not used by default
  }

  const getSessionUser = { id: UID, email: 'cf21b@example.test', emailVerified: true, role: 'user' };

  await context.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname;
    if (u.origin !== ORIGIN) { await route.abort('internetdisconnected'); return; }
    const sendJson = (status, obj, extraHeaders = {}) => route.fulfill({
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
      body: typeof obj === 'string' ? obj : JSON.stringify(obj),
    });

    try {
      if (p === '/api/v2/auth/get-session') return await sendJson(200, { user: getSessionUser, session: { id: 'sess-cf21b' } });
      if (p === '/api/v2/events') return await route.abort('connectionrefused');
      if (p === '/api/v2/sync' && req.method() === 'GET') {
        state.getCount += 1;
        const snap = typeof opts.getSnapshot === 'function' ? opts.getSnapshot(state) : opts.initialSnapshot;
        return await sendJson(200, snap, { 'X-Moox-Version': String(typeof opts.getVersion === 'function' ? opts.getVersion(state) : state.version) });
      }
      if (p === '/api/v2/sync' && req.method() === 'POST') {
        let body = null;
        try { body = JSON.parse(req.postData() || '{}'); } catch { body = { parseError: true }; }
        state.postBodies.push(body);
        state.postCount += 1;
        if (opts.onSyncPost) return await opts.onSyncPost(route, body, state, sendJson);
        return await sendJson(200, { version: state.version + 1 });
      }
      if (p === '/api/v2/ai/extract' && req.method() === 'POST') {
        state.extractCount += 1;
        await sleep(20);
        return await sendJson(200, { text: 'Mock extracted article body text ' + state.extractCount });
      }
      if (p === '/api/v2/ai/models') {
        state.modelsCount += 1;
        if (state.modelsPlan && state.modelsPlan.hold) {
          await new Promise((resolve) => {
            state.modelsDeferreds.push(resolve);
            setTimeout(resolve, 15000); // safety fallback so CI never hangs on probe bugs
          });
        }
        return await sendJson(200, { models: [{ id: 'cf21b-model-1' }] });
      }
      if (p === '/api/v2/ai/chat/completions' && req.method() === 'POST') {
        state.chatCount += 1;
        state.chatArrived = true;
        const plan = state.chatPlan || { summary: 'CF21B_DEFAULT_SUMMARY' };
        if (plan.hold) {
          await new Promise((resolve) => {
            state.releaseChat = resolve;
            setTimeout(resolve, 15000); // safety fallback
          });
          state.releaseChat = null;
        }
        return await sendJson(200, { choices: [{ message: { content: plan.summary } }] });
      }
      if (p.startsWith('/api/')) return await sendJson(200, { ok: true });

      if (p === '/app' || p === '/app/') {
        return await route.fulfill({ status: 200, headers: { 'Content-Type': WEB_MIME['.html'], 'Cache-Control': 'no-store' }, body: fs.readFileSync(path.join(WEB_ROOT, 'app', 'index.html')) });
      }
      if (p.startsWith('/web/')) {
        let rel = '';
        try { rel = decodeURIComponent(p.slice('/web/'.length)); } catch { return await route.fulfill({ status: 400, body: 'bad uri' }); }
        const fp = path.resolve(WEB_ROOT, ...rel.split('/'));
        if (fp.startsWith(WEB_ROOT + path.sep) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          const ext = path.extname(fp).toLowerCase();
          return await route.fulfill({ status: 200, headers: { 'Content-Type': WEB_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' }, body: fs.readFileSync(fp) });
        }
        return await route.fulfill({ status: 404, body: 'not found' });
      }
      return await route.fulfill({ status: 404, body: 'not found' });
    } catch {
      try { await route.fulfill({ status: 500, body: 'route error' }); } catch { /* ignore */ }
    }
  });

  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
  const close = async () => { try { await context.close(); } catch { /* ignore */ } };
  const readPersisted = async () => page.evaluate((uid) => {
    const raw = localStorage.getItem('mxAppState:' + uid);
    return raw ? JSON.parse(raw) : null;
  }, UID);

  await page.goto(`${ORIGIN}/app`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  return { context, page, state, pageErrors, close, readPersisted };
}

async function pollUntil(fn, timeoutMs, intervalMs = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  return null;
}

const scenarios = [];
async function runScenario(browser, id, ledgerId, fn) {
  const t0 = Date.now();
  try {
    const r = await fn(browser);
    scenarios.push({ id, ledgerId, pass: Boolean(r.pass), harnessError: false, checks: r.checks || {}, detail: r.detail || {}, durationMs: Date.now() - t0 });
  } catch (e) {
    scenarios.push({ id, ledgerId, pass: false, harnessError: true, checks: {}, detail: { exception: String(e && (e.stack || e.message || e)) }, durationMs: Date.now() - t0 });
  }
}

let browser = null;
try {
  const exePath = process.env.MOOX_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  browser = await chromium.launch({ executablePath: exePath, headless: true, args: ['--no-sandbox'] });

  // ---------------- A-306 ----------------
  await runScenario(browser, 'A306_main_cross_list_move_and_urls_in_sync', 'A-306', async (b) => {
    const uA = 'https://ua.example/', uB = 'https://ub.example/', uC = 'https://uc.example/';
    const snap = baseSnapshot([
      { _id: 'cfL1', title: 'CF21B_SRC_LIST', time: 3000, updatedAt: 1000, tabs: [{ url: 'https://u1.example/a', title: 'U1A' }, { url: 'https://u2.example/b', title: 'U2B' }], urls: ['https://stale.example/old', 'https://u1.example/a'] },
      { _id: 'cfL2', title: 'CF21B_DST_LIST', time: 2000, updatedAt: 1000, tabs: [{ url: 'https://u3.example/c', title: 'U3C' }, { url: 'https://u3.example/c', title: 'U3C-dup' }], urls: ['https://stale2.example/x'] },
      { _id: 'cfL3', title: 'CF21B_REORDER_LIST', time: 1000, updatedAt: 1000, tabs: [{ url: uA, title: 'A' }, { url: uB, title: 'B' }, { url: uC, title: 'C' }], urls: [uA, uB, uC] },
    ], [], {});
    const h = await makeAppContext(b, { initialSnapshot: snap, state: { version: 1 } });
    try {
      await h.page.waitForSelector('#ap-lists .mx-webcard', { timeout: 10000 });
      await h.page.evaluate(() => {
        window.__doMove = (srcTitle, srcIdx, dstTitle, dstIdx) => {
          const cards = [...document.querySelectorAll('#ap-lists .mx-webcard')];
          const find = (t) => cards.find((c) => c.querySelector('.card-title') && c.querySelector('.card-title').textContent === t);
          const sc = find(srcTitle), dc = find(dstTitle);
          if (!sc || !dc) return 'card-not-found';
          const sLi = sc.querySelectorAll('ul li')[srcIdx];
          const dLi = dc.querySelectorAll('ul li')[dstIdx];
          if (!sLi || !dLi) return 'li-not-found';
          const dt = new DataTransfer();
          sLi.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
          dLi.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          dLi.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          sLi.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
          return 'ok';
        };
      });
      const r1 = await h.page.evaluate(() => window.__doMove('CF21B_SRC_LIST', 0, 'CF21B_DST_LIST', 0));
      await sleep(300);
      // Variant in same scenario detail: same-list reorder on L3
      const r2 = await h.page.evaluate(() => window.__doMove('CF21B_REORDER_LIST', 0, 'CF21B_REORDER_LIST', 2));
      await pollUntil(async () => h.state.postBodies.length >= 1, 8000);
      await sleep(600);
      const lastPost = h.state.postBodies[h.state.postBodies.length - 1] || {};
      const lists = lastPost.lists || [];
      const l1 = lists.find((x) => String(x._id) === 'cfL1') || {};
      const l2 = lists.find((x) => String(x._id) === 'cfL2') || {};
      const l3 = lists.find((x) => String(x._id) === 'cfL3') || {};
      const l1TabUrls = (l1.tabs || []).map((t) => t.url);
      const l2TabUrls = (l2.tabs || []).map((t) => t.url);
      const l3TabUrls = (l3.tabs || []).map((t) => t.url);
      const l1Urls = l1.urls || [];
      const l2Urls = l2.urls || [];
      const l3Urls = l3.urls || [];
      const checks = {
        moveEventsDispatched: r1 === 'ok' && r2 === 'ok',
        pushPostedWithLists: lists.length === 3,
        l1TabsOnlyU2: JSON.stringify(l1TabUrls) === JSON.stringify(['https://u2.example/b']),
        l1UrlsDroppedStaleAndMovedOut: JSON.stringify(l1Urls) === JSON.stringify(['https://u2.example/b']),
        l2UrlsIncludeMovedU1AndDedup: JSON.stringify(l2Urls) === JSON.stringify(['https://u1.example/a', 'https://u3.example/c']),
        l3ReorderedUrlsMatchTabs: JSON.stringify(l3Urls) === JSON.stringify(l3TabUrls) && l3Urls.length === 3,
      };
      return { pass: Object.values(checks).every(Boolean), checks, detail: { l1TabUrls, l1Urls, l2TabUrls, l2Urls, l3TabUrls, l3Urls, postCount: h.state.postBodies.length } };
    } finally { await h.close(); }
  });

  // ---------------- A-307 ----------------
  await runScenario(browser, 'A307_main_summary_during_snap_replacing_pull', 'A-307', async (b) => {
    const summaryText = 'CF21B_A307_SUMMARY_跨拉取替换后仍写入并推送';
    const rl1 = { id: 'rl1-a307', url: 'https://article1.example/post', title: 'Article One 307', addedAt: 1000, updatedAt: 1000 };
    const rl2 = { id: 'rl2-a307', url: 'https://article2.example/post', title: 'Article Two 307', addedAt: 1001, updatedAt: 1001 };
    let phase = 'init';
    const snap1 = baseSnapshot([], [rl1, rl2], {});
    const snap2 = baseSnapshot([
      { _id: 'cf-pull-mark-307', title: 'CF21B_PULL_REPLACED_LIST', tabs: [], time: 9999, updatedAt: 9999 },
    ], [Object.assign({}, rl1), Object.assign({}, rl2)], {});
    const h = await makeAppContext(b, {
      state: { version: 1 },
      getSnapshot: (st) => (phase === 'init' ? snap1 : snap2),
      getVersion: () => (phase === 'init' ? 1 : 2),
    });
    try {
      await h.page.waitForSelector('#ap-tab-rl', { timeout: 10000 });
      await h.page.click('#ap-tab-rl');
      await h.page.waitForSelector('li.kt-item[data-id="rl1-a307"]', { state: 'visible', timeout: 10000 });
      h.state.chatPlan = { hold: true, summary: summaryText };
      await h.page.locator('li.kt-item[data-id="rl1-a307"] .ops button.rl-ib').nth(1).click();
      const arrived = await pollUntil(async () => h.state.chatArrived, 8000);
      // Ensure initial pull fully settled and dirty === false before online pull.
      phase = 'pulled';
      await h.page.evaluate(() => window.dispatchEvent(new Event('online')));
      const replaced = await pollUntil(async () => {
        const st = await h.readPersisted();
        return st && st.snap && st.snap.lists && st.snap.lists.some((l) => l && l.title === 'CF21B_PULL_REPLACED_LIST');
      }, 8000);
      await sleep(200);
      const postBeforeRelease = h.state.postBodies.length;
      if (h.state.releaseChat) h.state.releaseChat();
      await sleep(2600);
      const persisted = await h.readPersisted();
      const rlItem = persisted && persisted.snap && Array.isArray(persisted.snap.readlater)
        ? persisted.snap.readlater.find((x) => x && x.id === 'rl1-a307') : null;
      const domText = await h.page.locator('#ap-rl').textContent();
      const pushesAfter = h.state.postBodies.slice(postBeforeRelease);
      const pushHasSummary = pushesAfter.some((p) => Array.isArray(p.readlater) && p.readlater.some((x) => x && x.id === 'rl1-a307' && x.aiSummary === summaryText));
      const checks = {
        chatArrivedBeforePull: Boolean(arrived),
        pullReplacedSnapBeforeRelease: Boolean(replaced),
        summaryInCurrentPersistedSnap: Boolean(rlItem && rlItem.aiSummary === summaryText),
        summaryInPushedPayload: pushHasSummary,
        summaryRenderedInDom: String(domText || '').includes(summaryText),
        zeroPageErrors: h.pageErrors.length === 0,
      };
      return { pass: Object.values(checks).every(Boolean), checks, detail: { chatArrived: arrived, pullReplaced: Boolean(replaced), persistedSummary: rlItem ? (rlItem.aiSummary ?? null) : 'item-missing', pushCountAfterRelease: pushesAfter.length, pushHasSummary, domHasSummary: String(domText || '').includes(summaryText), pageErrors: h.pageErrors.slice(0, 3) } };
    } finally { await h.close(); }
  });

  await runScenario(browser, 'A307_variant_item_deleted_during_pull_clean_reset', 'A-307', async (b) => {
    const deletedSummary = 'CF21B_DELETED_ITEM_SUMMARY_NEVER_PUSH';
    const followSummary = 'CF21B_FOLLOWUP_SUMMARY_AFTER_DELETE_OK';
    const rlKeep = { id: 'rl-keep-307', url: 'https://keep.example/post', title: 'Keep Item 307', addedAt: 1000, updatedAt: 1000 };
    const rlDel = { id: 'rl-del-307', url: 'https://del.example/post', title: 'Delete Item 307', addedAt: 1001, updatedAt: 1001 };
    let phase = 'init';
    const snap1 = baseSnapshot([], [rlKeep, rlDel], {});
    const snap2 = baseSnapshot([], [Object.assign({}, rlKeep)], {});
    const h = await makeAppContext(b, {
      state: { version: 1 },
      getSnapshot: () => (phase === 'init' ? snap1 : snap2),
      getVersion: () => (phase === 'init' ? 1 : 2),
    });
    try {
      await h.page.waitForSelector('#ap-tab-rl', { timeout: 10000 });
      await h.page.click('#ap-tab-rl');
      await h.page.waitForSelector('li.kt-item[data-id="rl-del-307"]', { state: 'visible', timeout: 10000 });
      h.state.chatPlan = { hold: true, summary: deletedSummary };
      await h.page.locator('li.kt-item[data-id="rl-del-307"] .ops button.rl-ib').nth(1).click();
      await pollUntil(async () => h.state.chatArrived, 8000);
      phase = 'pulled';
      await h.page.evaluate(() => window.dispatchEvent(new Event('online')));
      await pollUntil(async () => {
        const st = await h.readPersisted();
        return st && st.snap && Array.isArray(st.snap.readlater) && st.snap.readlater.length === 1;
      }, 8000);
      await sleep(200);
      const postsAtRelease = h.state.postBodies.length;
      if (h.state.releaseChat) h.state.releaseChat();
      await sleep(1800);
      const stAfterDelete = await h.readPersisted();
      const postsAfterDelete = h.state.postBodies.slice(postsAtRelease);
      const deletedInDomOrStore = JSON.stringify(stAfterDelete || {}).includes(deletedSummary) || String(await h.page.locator('#ap-rl').textContent()).includes(deletedSummary);
      const noOrphanDirtyPush = postsAfterDelete.length === 0 && stAfterDelete && stAfterDelete.dirty === false;

      // Follow-up positive control: busyRow reset allows summarizing surviving item immediately.
      h.state.chatPlan = { hold: false, summary: followSummary };
      await h.page.locator('li.kt-item[data-id="rl-keep-307"] .ops button.rl-ib').nth(1).click();
      const followRendered = await pollUntil(async () => {
        const txt = await h.page.locator('#ap-rl').textContent();
        return txt && txt.includes(followSummary);
      }, 8000);
      const checks = {
        deletedItemNotWrittenAnywhere: !deletedInDomOrStore,
        noOrphanDirtyPushForDeletedItem: Boolean(noOrphanDirtyPush),
        followUpSummaryRendered: Boolean(followRendered),
        zeroPageErrors: h.pageErrors.length === 0,
      };
      return { pass: Object.values(checks).every(Boolean), checks, detail: { deletedInDomOrStore, dirtyAfterDelete: stAfterDelete ? stAfterDelete.dirty : null, orphanPostCount: postsAfterDelete.length, followRendered: Boolean(followRendered) } };
    } finally { await h.close(); }
  });

  // ---------------- A-308 ----------------
  await runScenario(browser, 'A308_main_double_click_during_models_pending', 'A-308', async (b) => {
    const rl = [1, 2, 3].map((n) => ({ id: 'batch-rl-' + n, url: `https://batch${n}.example/p`, title: 'Batch Item ' + n, addedAt: 1000 + n, updatedAt: 1000 + n }));
    const snap = baseSnapshot([], rl, {});
    const h = await makeAppContext(b, { initialSnapshot: snap, state: { version: 1, modelsPlan: { hold: true } } });
    h.state.chatPlan = { hold: false, summary: 'CF21B_BATCH_SUM_MOCK' };
    try {
      await h.page.click('#ap-tab-rl');
      await h.page.waitForSelector('#ap-batchai', { state: 'visible', timeout: 10000 });
      const initialBtnText = await h.page.locator('#ap-batchai').textContent();
      // Rapid double-click at the same JS turn (before /models responds).
      await h.page.evaluate(() => {
        const btn = document.getElementById('ap-batchai');
        btn.click();
        btn.click();
      });
      const gotModels = await pollUntil(async () => h.state.modelsCount >= 1, 6000);
      await sleep(350);
      const modelsDuringPending = h.state.modelsCount;
      const btnDuringPending = await h.page.locator('#ap-batchai').textContent();
      // Release all held /models responses now.
      h.state.modelsPlan.hold = false;
      const rels = h.state.modelsDeferreds.splice(0);
      for (const r of rels) r();
      await sleep(2600);
      const modelsAfter = h.state.modelsCount;
      const extractAfter = h.state.extractCount;
      const chatAfter = h.state.chatCount;
      const btnAfter = await h.page.locator('#ap-batchai').textContent();

      // Variant / positive control: single click now runs a clean single batch and restores button.
      const m0 = modelsAfter, e0 = extractAfter, c0 = chatAfter;
      const post0 = h.state.postBodies.length;
      await h.page.locator('#ap-batchai').click();
      const positiveDone = await pollUntil(async () => {
        const t = await h.page.locator('#ap-batchai').textContent();
        return h.state.extractCount - e0 >= 3 && t === initialBtnText;
      }, 10000);
      await sleep(1500);
      const singleModelsDelta = h.state.modelsCount - m0;
      const singleExtractDelta = h.state.extractCount - e0;
      const singleChatDelta = h.state.chatCount - c0;
      const btnAfterPositive = await h.page.locator('#ap-batchai').textContent();
      const lastPost = h.state.postBodies[h.state.postBodies.length - 1] || {};
      const pushedSummaries = Array.isArray(lastPost.readlater) ? lastPost.readlater.filter((x) => x && x.aiSummary === 'CF21B_BATCH_SUM_MOCK').length : 0;

      const mainChecks = {
        gotModelsRequest: Boolean(gotModels),
        onlyOneModelsRequestForDoubleClick: modelsDuringPending === 1 && modelsAfter === 1,
        noExtractLoopAfterStopDuringModels: extractAfter === 0 && chatAfter === 0,
        buttonResetAfterDoubleClickAbort: btnAfter === initialBtnText,
      };
      const variantChecks = {
        singleClickOneModelsCall: singleModelsDelta === 1,
        singleClickThreeExtractsAndChats: singleExtractDelta === 3 && singleChatDelta === 3,
        positiveFlowCompletedAndResetButton: Boolean(positiveDone) && btnAfterPositive === initialBtnText,
        pushedSnapshotHasThreeBatchSummaries: pushedSummaries === 3,
      };
      return {
        pass: Object.values(mainChecks).every(Boolean) && Object.values(variantChecks).every(Boolean),
        checks: Object.assign({}, mainChecks, variantChecks),
        detail: {
          initialBtnText, btnDuringPending, modelsDuringPending, modelsAfter, extractAfter, chatAfter, btnAfter,
          singleModelsDelta, singleExtractDelta, singleChatDelta, positivePostDelta: h.state.postBodies.length - post0, pushedSummaries,
        },
      };
    } finally { await h.close(); }
  });

  // ---------------- A-318 ----------------
  await runScenario(browser, 'A318_main_409_merge_settings_lww_and_protected', 'A-318', async (b) => {
    const remoteSettings = {
      accountServer: 'https://evil-account.example', aiBaseUrl: 'https://evil-ai.example',
      themeAccent: 'red-remote', localWinsKey: 'stale-remote-val',
      remoteOnlyStampKey: 'from-remote-only', localOnlyStamp: 'remote-unstamped-val',
      brandNewRemoteKey: 'fresh-key-val', aiApiKey: '***',
      settingsKeyAt: { themeAccent: 2000, localWinsKey: 4000, remoteOnlyStampKey: 1500, aiApiKey: 9999 },
      mxListTombstones: { 'tomb-remote-99': Date.now() }, mxRlTombstones: {},
    };
    const remoteObj = JSON.parse(JSON.stringify({
      format: 'moox-sync/1', ownerId: UID, exportedAt: Date.now(),
      lists: [{ _id: 'cfRemoteList318', title: 'Remote list 318', tabs: [], time: 5000, updatedAt: 5000 }],
      readlater: [], settings: remoteSettings,
    }));
    // Attach an own '__proto__' key via JSON.parse to verify prototype-pollution guard.
    const remoteWithProto = JSON.parse('{"__proto__":{"polluted":true}}');
    remoteWithProto.format = remoteObj.format; remoteWithProto.ownerId = remoteObj.ownerId;
    remoteWithProto.exportedAt = remoteObj.exportedAt; remoteWithProto.lists = remoteObj.lists;
    remoteWithProto.readlater = remoteObj.readlater; remoteWithProto.settings = remoteObj.settings;

    const localSettings = {
      accountServer: 'https://account.local.test', aiBaseUrl: 'https://ai.local.test',
      themeAccent: 'blue-local', localWinsKey: 'local-newer-val', localOnlyStamp: 'local-stamped-val',
      aiApiKey: 'sk-real-local-key-123', updatedAt: 2000,
      settingsKeyAt: { themeAccent: 1000, localWinsKey: 5000, localOnlyStamp: 3000 },
      mxListTombstones: {}, mxRlTombstones: {},
    };
    let getN = 0;
    const h = await makeAppContext(b, {
      state: { version: 10 },
      getSnapshot: () => {
        getN += 1;
        if (getN === 1) {
          return baseSnapshot([], [], localSettings);
        }
        return remoteWithProto;
      },
      getVersion: () => (getN <= 1 ? 10 : 11),
      onSyncPost: async (route, body, state, sendJson) => {
        if (state.postCount === 1) return await sendJson(409, { error: { message: 'cf21b forced conflict' } });
        return await sendJson(200, { version: 12 });
      },
    });
    try {
      await h.page.waitForSelector('#ap-addlist', { timeout: 10000 });
      await h.page.waitForFunction(() => document.getElementById('ap-sync') && !document.getElementById('ap-sync').textContent.includes('未同步'), null, { timeout: 8000 }).catch(() => {});
      await h.page.fill('#ap-newlist', 'CF21B_409_TRIGGER_LIST');
      await h.page.click('#ap-addlist');
      await pollUntil(async () => h.state.postBodies.length >= 2, 12000);
      await sleep(800);
      const lastPost = h.state.postBodies[h.state.postBodies.length - 1] || {};
      const s = lastPost.settings || {};
      const protoCheckPage = await h.page.evaluate(() => ({ polluted: ({}).polluted === undefined, protoOk: Object.getPrototypeOf({}) === Object.prototype }));
      const protoOwn = Object.prototype.hasOwnProperty.call(s, '__proto__');
      const checks = {
        secondPushHappenedAfter409Merge: h.state.postBodies.length >= 2,
        bothStampedRemoteNewerApplied: s.themeAccent === 'red-remote',
        localStampNewerKept: s.localWinsKey === 'local-newer-val',
        remoteStampOnlyApplied: s.remoteOnlyStampKey === 'from-remote-only',
        localStampOnlyProtected: s.localOnlyStamp === 'local-stamped-val',
        newRemoteKeyMerged: s.brandNewRemoteKey === 'fresh-key-val',
        protectedServerKeysKept: s.accountServer === 'https://account.local.test' && s.aiBaseUrl === 'https://ai.local.test',
        maskedStarStarNotOverwriteRealKey: s.aiApiKey === 'sk-real-local-key-123',
        settingsKeyAtMergedMax: Boolean(s.settingsKeyAt && s.settingsKeyAt.themeAccent === 2000 && s.settingsKeyAt.localWinsKey === 5000),
        remoteTombstoneMerged: Boolean(s.mxListTombstones && s.mxListTombstones['tomb-remote-99']),
        localEditedListPreserved: Array.isArray(lastPost.lists) && lastPost.lists.some((l) => l && l.title === 'CF21B_409_TRIGGER_LIST'),
        noProtoPollution: !protoOwn && ({}).polluted === undefined && protoCheckPage.polluted,
      };
      return { pass: Object.values(checks).every(Boolean), checks, detail: { postCount: h.state.postBodies.length, themeAccent: s.themeAccent, localWinsKey: s.localWinsKey, remoteOnlyStampKey: s.remoteOnlyStampKey ?? null, brandNewRemoteKey: s.brandNewRemoteKey ?? null, aiApiKey: s.aiApiKey, accountServer: s.accountServer } };
    } finally { await h.close(); }
  });

  await runScenario(browser, 'A318_variant_dirty_merge_fallback_updatedAt', 'A-318', async (b) => {
    const dirtySnap = {
      format: 'moox-sync/1', ownerId: UID, exportedAt: Date.now(),
      lists: [{ _id: 'localDirtyList318v', title: 'Local dirty list 318v', tabs: [], time: 1000, updatedAt: 1000 }],
      readlater: [],
      settings: {
        accountServer: 'https://keep-local-server.example', legacyThemeKey: 'oldLocalVal', keepLocalOnly: 'localOnlyKept',
        updatedAt: 1000, mxListTombstones: {}, mxRlTombstones: {},
      },
    };
    const remoteLegacySettings = baseSnapshot([], [], {
      accountServer: 'https://evil-remote-server.example', legacyThemeKey: 'newRemoteVal', updatedAt: 5000,
    });
    const h = await makeAppContext(b, {
      seedState: { snap: dirtySnap, version: 5, dirty: true, at: Date.now(), ownerId: UID },
      initialSnapshot: remoteLegacySettings,
      state: { version: 6 },
      getVersion: () => 6,
    });
    try {
      const mergedPost = await pollUntil(async () => h.state.postBodies[h.state.postBodies.length - 1] || null, 10000);
      await sleep(500);
      const body = h.state.postBodies[h.state.postBodies.length - 1] || {};
      const s = body.settings || {};
      const checks = {
        dirtyPushAfterMergeOccurred: Boolean(mergedPost && h.state.postBodies.length >= 1),
        fallbackUpdatedAtAppliedRemoteValue: s.legacyThemeKey === 'newRemoteVal',
        protectedAccountServerKeptLocal: s.accountServer === 'https://keep-local-server.example',
        localOnlyKeyPreserved: s.keepLocalOnly === 'localOnlyKept',
      };
      return { pass: Object.values(checks).every(Boolean), checks, detail: { legacyThemeKey: s.legacyThemeKey, accountServer: s.accountServer, keepLocalOnly: s.keepLocalOnly, postCount: h.state.postBodies.length } };
    } finally { await h.close(); }
  });
} catch (e) {
  scenarios.push({ id: 'web-global-fatal', ledgerId: 'GLOBAL', pass: false, harnessError: true, checks: {}, detail: { error: String(e && (e.stack || e.message || e)) } });
} finally {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
}

const ledgerIds = ['A-306', 'A-307', 'A-308', 'A-318'];
const byLedger = {};
for (const lid of ledgerIds) {
  const mine = scenarios.filter((s) => s.ledgerId === lid);
  byLedger[lid] = {
    pass: mine.length > 0 && mine.every((s) => s.pass && !s.harnessError),
    harnessError: mine.some((s) => s.harnessError) || scenarios.some((s) => s.ledgerId === 'GLOBAL' && s.harnessError),
    scenarioIds: mine.map((s) => s.id),
    failedScenarios: mine.filter((s) => !s.pass).map((s) => s.id),
  };
}
if (scenarios.some((s) => s.ledgerId === 'GLOBAL')) for (const lid of ledgerIds) byLedger[lid].pass = false;
const allPass = ledgerIds.every((l) => byLedger[l].pass);
const anyHarnessErr = scenarios.some((s) => s.harnessError);
const payload = {
  seat: 'confirm-21-b', part: 'web-browser', sha: process.env.GITHUB_SHA || null,
  pass: allPass, harnessError: anyHarnessErr, byLedger, scenarios,
};
fs.writeFileSync('cf21b-web-results.json', JSON.stringify(payload, null, 2), 'utf8');
console.log('CF21B_WEB_SUMMARY ' + JSON.stringify({ pass: allPass, byLedger, scenarios: scenarios.map((s) => ({ id: s.id, pass: s.pass, harnessError: s.harnessError })) }));
process.exit(0);
