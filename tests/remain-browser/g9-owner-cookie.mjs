// G9 (A-241 / RESID-MULTITAB-COOKIE) Web /app 归属校验浏览器探针：
// 1) 跨 Cookie 残留：当前登录 A，GET /api/v2/sync 返回 ownerId=B 的快照 → 不渲染、不写本地 state、version 不被推进；
// 2) 兼容对照：旧快照缺省 ownerId 仍正常合并渲染；
// 3) 本地新增触发 push → 推送体自动带当前账号 ownerId（且携带本地编辑内容）。
// exit 0=全过，1=产品断言失败，2=探针/环境异常；所有资源用句柄关闭，不写仓库临时文件。
import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT, sleep, loadPlaywright, resolveBrowserPath, defaultHeadless, emitResult, emitHarnessError,
} from '../ci/remain-lib.mjs';

const UID_A = 'g9-user-A';
const UID_B = 'g9-user-B';
const FOREIGN_MARKER = 'B_FOREIGN_SECRET_LIST_G9';
const OWN_MARKER = 'A_LEGACY_OWN_LIST_G9';
const LOCAL_NEW_TITLE = 'A_LOCAL_NEW_LIST_G9';
const ORIGIN = 'https://moox-g9-owner.test';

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

async function waitUntil(fn, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return;
    await sleep(100);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function runProbe() {
  const { chromium } = loadPlaywright();
  const webRoot = path.join(ROOT, 'server', 'src', 'web');
  const appHtml = path.join(webRoot, 'app', 'index.html');

  let browser = null;
  let context = null;
  let mode = 'foreign';
  let syncGetCount = 0;
  const postBodies = [];
  const pageErrors = [];
  const checks = {};
  const details = {};

  try {
    browser = await chromium.launch({
      executablePath: resolveBrowserPath(),
      headless: defaultHeadless(),
      args: ['--no-sandbox'],
    });
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    await context.addInitScript(() => {
      window.__unhandled = [];
      window.addEventListener('unhandledrejection', (e) => {
        window.__unhandled.push(String((e.reason && (e.reason.message || e.reason)) || 'rej'));
      });
    });

    await context.route('**/*', async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const p = u.pathname;
      const sendJson = (status, obj, extraHeaders = {}) => route.fulfill({
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
        body: JSON.stringify(obj),
      });

      if (p === '/api/v2/auth/get-session') {
        return sendJson(200, { user: { id: UID_A, email: 'g9a@example.test', emailVerified: true, role: 'user' }, session: { id: 'sess-g9-a' } });
      }
      if (p === '/api/v2/events') return route.abort('connectionrefused');
      if (p === '/api/v2/sync' && req.method() === 'GET') {
        syncGetCount++;
        const foreign = mode === 'foreign';
        const snap = foreign
          ? {
              format: 'moox-sync/1',
              ownerId: UID_B,
              exportedAt: Date.now(),
              lists: [{ _id: 88001, title: FOREIGN_MARKER, tabs: [{ url: 'https://b.example/secret', title: FOREIGN_MARKER }], time: Date.now(), updatedAt: Date.now() }],
              readlater: [],
              settings: { mxListTombstones: {}, mxRlTombstones: {} },
            }
          : {
              // 旧格式快照：不带 ownerId（向后兼容路径）
              format: 'moox-sync/1',
              exportedAt: Date.now(),
              lists: [{ _id: 88002, title: OWN_MARKER, tabs: [], time: Date.now(), updatedAt: Date.now() }],
              readlater: [],
              settings: { mxListTombstones: {}, mxRlTombstones: {} },
            };
        return sendJson(200, snap, { 'X-Moox-Version': foreign ? '7' : '8' });
      }
      if (p === '/api/v2/sync' && req.method() === 'POST') {
        try { postBodies.push(JSON.parse(req.postData() || '{}')); } catch { postBodies.push({ parseError: true }); }
        return sendJson(200, { version: 9 });
      }
      if (p.startsWith('/api/')) return sendJson(200, { ok: true });

      if (p === '/app' || p === '/app/') {
        return route.fulfill({ status: 200, headers: { 'Content-Type': WEB_MIME['.html'], 'Cache-Control': 'no-store' }, body: fs.readFileSync(appHtml) });
      }
      if (p.startsWith('/web/')) {
        const rel = decodeURIComponent(p.slice('/web/'.length));
        const fp = path.resolve(webRoot, rel);
        if (fp.startsWith(webRoot + path.sep) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          const ext = path.extname(fp).toLowerCase();
          return route.fulfill({ status: 200, headers: { 'Content-Type': WEB_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' }, body: fs.readFileSync(fp) });
        }
      }
      return route.fulfill({ status: 404, body: 'not found' });
    });

    const page = await context.newPage();
    page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
    await page.goto(`${ORIGIN}/app`, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // 阶段 1：拉取到 ownerId=B 的快照，必须被拦截
    await waitUntil(() => syncGetCount >= 1, 15000, 'initial sync GET');
    await sleep(800);
    const phase1 = await page.evaluate(() => {
      const raw = localStorage.getItem('mxAppState:' + 'g9-user-A');
      return {
        listsText: document.getElementById('ap-lists') ? document.getElementById('ap-lists').textContent : '',
        bodyText: document.body ? document.body.textContent : '',
        storedRaw: raw,
        stored: raw ? JSON.parse(raw) : null,
      };
    });
    checks.foreignNotInDom = !phase1.listsText.includes(FOREIGN_MARKER) && !phase1.bodyText.includes(FOREIGN_MARKER);
    checks.foreignNotPersisted = !phase1.storedRaw || (!phase1.storedRaw.includes(FOREIGN_MARKER) && Number(phase1.stored?.version || 0) !== 7);
    details.phase1StoredVersion = phase1.stored ? phase1.stored.version : null;

    // 阶段 2：切到不带 ownerId 的同账号兼容快照，online 事件触发重新拉取 → 正常合并
    mode = 'legacy-a';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitUntil(() => syncGetCount >= 2, 15000, 'revalidate sync GET');
    // 等 DOM 出现 OWN_MARKER（拉取 + renderLists 完成）
    const tOwn = Date.now();
    let ownRendered = false;
    while (Date.now() - tOwn < 8000) {
      const txt = await page.locator('#ap-lists').textContent();
      if (txt && txt.includes(OWN_MARKER)) { ownRendered = true; break; }
      await sleep(150);
    }
    checks.legacyNoOwnerStillMerges = ownRendered;

    // 阶段 3：本地新增清单触发防抖 push → 请求体自动带当前账号 ownerId
    await page.fill('#ap-newlist', LOCAL_NEW_TITLE);
    await page.click('#ap-addlist');
    const tPost = Date.now();
    while (Date.now() - tPost < 8000 && postBodies.length === 0) await sleep(150);
    await sleep(300);
    const lastPost = postBodies[postBodies.length - 1] || null;
    checks.pushCarriesCurrentOwner = !!lastPost && lastPost.ownerId === UID_A;
    checks.pushContainsEditedList = !!lastPost && Array.isArray(lastPost.lists) && lastPost.lists.some((l) => l && l.title === LOCAL_NEW_TITLE);
    details.pushCount = postBodies.length;

    const unhandled = await page.evaluate(() => window.__unhandled || []);
    checks.zeroPageErrors = pageErrors.length === 0;
    checks.zeroUnhandledRejections = unhandled.length === 0;
    details.pageErrors = pageErrors.slice(0, 5);
    details.unhandled = unhandled.slice(0, 5);
    details.syncGetCount = syncGetCount;
  } finally {
    if (context) { try { await context.close(); } catch { /* ignore */ } }
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  }
  return { checks, details };
}

let result = null;
let harnessErr = null;
try {
  result = await runProbe();
} catch (e) {
  harnessErr = e;
}
if (harnessErr || !result) {
  emitHarnessError(harnessErr || new Error('unknown harness failure'));
} else {
  const allPass = Object.values(result.checks).every(Boolean);
  emitResult({ id: 'g9-owner-cookie', checks: result.checks, metrics: result.details }, allPass, 1);
}
