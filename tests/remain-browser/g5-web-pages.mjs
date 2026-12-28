// G5 Web 用户中心/登录/收银台/公共模块回归探针（GitHub Actions 无头 Chromium 执行，不依赖本地产品服务）。
// 运行：node tests/remain-browser/g5-web-pages.mjs（cwd 为仓库根）
// exit 0 = 全部断言通过；exit 1 = 产品断言失败；exit 2 = 探针/环境自身异常。
import fs from 'node:fs';
import path from 'node:path';
import { emitResult, emitHarnessError, loadPlaywright, resolveBrowserPath, defaultUsage, ROOT } from '../ci/remain-lib.mjs';

const ORIGIN = 'https://moox-g5-web.test';
const WEB_ROOT = path.resolve(ROOT, 'server', 'src', 'web');
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const GATE_PROBES_JS = [
  "import { renderAccountGate } from '/web/common.js';",
  "window.__renderGate = (kind, target = '/app') => renderAccountGate(kind, { email: 'g5-gate@example.local', target, root: document.getElementById('gate-root') });",
].join('\n');
const NAV_PROBE_JS = "import { renderNav } from '/web/common.js';\nrenderNav('ai');\n";

const checks = [];
function check(id, ok, detail = '') {
  checks.push({ id, ok: Boolean(ok), detail: String(detail || '').slice(0, 300) });
}

function htmlBody(title, bodyInner) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head><body>${bodyInner}</body></html>`;
}

async function makeHarness(browser, label, defaultSessionUser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const state = {
    failGetSession: false,
    sessionUser: defaultSessionUser,
    failRevokeOne: false,
    failRevokeAll: false,
    sessions: [
      { id: 's-current', current: true, ipAddress: '10.0.0.1', userAgent: 'ua-current', createdAt: '2026-01-01T00:00:00Z' },
      { id: 's-other-1', current: false, ipAddress: '10.0.0.2', userAgent: 'ua-other', createdAt: '2026-01-02T00:00:00Z' },
    ],
    cashierTicketHits: 0,
  };
  await context.addInitScript(() => {
    window.__unhandled = [];
    window.addEventListener('unhandledrejection', (e) => {
      window.__unhandled.push(String((e.reason && (e.reason.message || e.reason)) || 'rej'));
    });
  });
  const fulfillFile = async (route, fp, isHtml = false) => {
    const ext = path.extname(fp).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    };
    if (isHtml || ext === '.html') headers['Content-Security-Policy'] = CSP;
    await route.fulfill({ status: 200, headers, body: fs.readFileSync(fp) });
  };
  const sendJson = (route, status, obj) => route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(obj),
  });

  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== ORIGIN) { await route.abort('internetdisconnected'); return; }
    const pn = url.pathname;
    try {
      if (pn.startsWith('/api/')) {
        if (pn === '/api/v2/auth/get-session') {
          if (state.failGetSession) { await route.abort('failed'); return; }
          await sendJson(route, 200, state.sessionUser ? { user: state.sessionUser, session: { id: 's-mock' } } : null);
          return;
        }
        if (pn === '/api/v2/me/usage') { await sendJson(route, 200, { ...defaultUsage('free'), user: state.sessionUser ? { id: state.sessionUser.id, email: state.sessionUser.email, role: state.sessionUser.role, createdAt: Date.now() } : undefined }); return; }
        if (pn === '/api/v2/auth/list-sessions') { await sendJson(route, 200, state.sessions); return; }
        if (pn === '/api/v2/auth/revoke-session') {
          if (state.failRevokeOne) { await route.abort('failed'); return; }
          await sendJson(route, 200, { status: true }); return;
        }
        if (pn === '/api/v2/auth/revoke-other-sessions') {
          if (state.failRevokeAll) { await route.abort('failed'); return; }
          await sendJson(route, 200, { status: true }); return;
        }
        if (pn.startsWith('/api/v2/pay/sandbox/') && pn.endsWith('/ticket')) {
          state.cashierTicketHits += 1;
          await sendJson(route, 403, { error: { code: 'BAD_TICKET', message: 'invalid sandbox ticket' }, message: 'invalid sandbox ticket' });
          return;
        }
        await sendJson(route, 200, { ok: true });
        return;
      }
      if (pn === '/nav-probe.html') {
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP },
          body: htmlBody('nav-probe', '<header class="nv" id="nav"></header><div id="toast"></div><script type="module" src="/nav-probe.mjs"></script>'),
        });
        return;
      }
      if (pn === '/nav-probe.mjs') {
        await route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: NAV_PROBE_JS });
        return;
      }
      if (pn === '/gate-probe.html') {
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP },
          body: htmlBody('gate-probe', '<main id="gate-root"></main><div id="toast"></div><script type="module" src="/gate-probe.mjs"></script>'),
        });
        return;
      }
      if (pn === '/gate-probe.mjs') {
        await route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: GATE_PROBES_JS });
        return;
      }
      if (pn === '/login' || pn === '/login/') {
        await fulfillFile(route, path.join(WEB_ROOT, 'login', 'index.html'), true);
        return;
      }
      if (pn === '/account' || pn === '/account/') {
        await fulfillFile(route, path.join(WEB_ROOT, 'account', 'index.html'), true);
        return;
      }
      if (pn === '/app' || pn.startsWith('/app/')) {
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlBody('app', '<h1>app landing</h1>') });
        return;
      }
      if (pn.startsWith('/cashier/')) {
        await fulfillFile(route, path.join(WEB_ROOT, 'cashier', 'index.html'), true);
        return;
      }
      if (pn.startsWith('/web/')) {
        let rel = '';
        try { rel = decodeURIComponent(pn.slice('/web/'.length)); } catch { await route.fulfill({ status: 400, body: 'bad uri' }); return; }
        const fp = path.resolve(WEB_ROOT, ...rel.split('/'));
        if (!fp.startsWith(WEB_ROOT + path.sep) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
          await route.fulfill({ status: 404, body: 'not found' });
          return;
        }
        await fulfillFile(route, fp);
        return;
      }
      await route.fulfill({ status: 404, body: 'not found' });
    } catch {
      try { await route.fulfill({ status: 500, body: 'harness route error' }); } catch { /* ignore */ }
    }
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e || '')));
  const unhandled = () => page.evaluate(() => window.__unhandled || []);
  const close = async () => { try { await context.close(); } catch { /* ignore */ } };
  return { context, page, pageErrors, state, unhandled, close, label };
}

async function runSection(name, fn) {
  try {
    await fn();
  } catch (e) {
    check(name + ':no-exception', false, (e && (e.stack || e.message)) || e);
  }
}

let browser = null;
const harnesses = [];
let fatal = null;

try {
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({
    executablePath: resolveBrowserPath(),
    headless: true,
    timeout: 90000,
    args: ['--no-sandbox', '--no-proxy-server', '--disable-gpu'],
  });
} catch (e) {
  fatal = e;
}

if (!fatal) {
  await runSection('A-206-account-load', async () => {
    const h = await makeHarness(browser, 'account', { id: 'u-g5', email: 'g5user@example.local', role: 'user' });
    harnesses.push(h);
    h.state.failGetSession = true;
    await h.page.goto(ORIGIN + '/account', { waitUntil: 'domcontentloaded', timeout: 30000 });
    const retryBtn = h.page.locator('#card-profile button.kt-btn');
    await retryBtn.waitFor({ state: 'visible', timeout: 8000 });
    const retryText = (await retryBtn.textContent())?.trim() || '';
    const profileText = (await h.page.locator('#card-profile').textContent())?.trim() || '';
    check('A-206:error-and-retry-visible', retryText.length > 0 && profileText.length > retryText.length && !profileText.startsWith('加载中'), profileText);
    check('A-206:no-unhandled-on-load-reject', (await h.unhandled()).length === 0, JSON.stringify(await h.unhandled()));
    check('A-206:no-pageerror-on-load-reject', h.pageErrors.length === 0, JSON.stringify(h.pageErrors));

    h.state.failGetSession = false;
    await retryBtn.click();
    await h.page.waitForFunction(() => document.querySelector('.acct-email')?.textContent === 'g5user@example.local', null, { timeout: 8000 });
    check('A-206:retry-recovers-page', true);
    check('A-206:no-unhandled-after-recovery', (await h.unhandled()).length === 0);

    // A-231 revokeOne：网络 abort -> 按钮恢复 disabled=false 且 toast 提示可见内容
    await h.page.locator('.acct-sess-del').first().waitFor({ state: 'visible', timeout: 5000 });
    h.state.failRevokeOne = true;
    const delBtn = h.page.locator('.acct-sess-del').first();
    await delBtn.click();
    await h.page.waitForFunction(() => {
      const b = document.querySelector('.acct-sess-del');
      const t = document.getElementById('toast');
      return Boolean(b && !b.disabled && t && t.textContent.trim().length > 0);
    }, null, { timeout: 5000 });
    check('A-231:revokeOne-btn-reenabled-and-toast', true);

    // A-231 revokeAll：确认后接口 reject -> 错误提示且不抛未处理异常
    const revokeAllBtn = h.page.locator('.acct-card-head button.kt-btn');
    await revokeAllBtn.waitFor({ state: 'visible', timeout: 5000 });
    h.state.failRevokeAll = true;
    await revokeAllBtn.click();
    await h.page.locator('[data-confirm-ok]').waitFor({ state: 'visible', timeout: 3000 });
    await h.page.evaluate(() => { document.getElementById('toast').textContent = ''; });
    await h.page.locator('[data-confirm-ok]').click();
    await h.page.waitForFunction(() => {
      const t = document.getElementById('toast');
      return Boolean(t && t.textContent.trim().length > 0);
    }, null, { timeout: 5000 });
    await h.page.waitForFunction(() => {
      const b = document.querySelector('.acct-card-head button.kt-btn');
      return Boolean(b && !b.disabled);
    }, null, { timeout: 5000 });
    check('A-231:revokeAll-toast-and-btn-restored', (await h.unhandled()).length === 0 && h.pageErrors.length === 0);
    check('A-231:no-unhandled-revoke-reject', (await h.unhandled()).length === 0, JSON.stringify(await h.unhandled()));
  });

  await runSection('A-209-login-otp-next', async () => {
    const h = await makeHarness(browser, 'login', null);
    harnesses.push(h);
    h.state.sessionUser = null;
    await h.page.route('**/api/v2/auth/sign-in/email-otp', (route) => route.fulfill({
      status: 403,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ code: 'ACCOUNT_PENDING', error: { code: 'ACCOUNT_PENDING', message: 'pending review' } }),
    }));
    await h.page.goto(ORIGIN + '/login?next=%2Faccount', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await h.page.locator('#tab-otp').click();
    await h.page.locator('#lg-otp-email').fill('pending@example.local');
    await h.page.locator('#lg-otp').fill('123456');
    await h.page.locator('#lg-otp-btn').click();
    await h.page.waitForSelector('#account-gate-card[data-gate-kind="pending"]', { timeout: 8000 });
    check('A-209:otp-pending-gate-rendered', true);

    h.state.sessionUser = { id: 'u-p', email: 'pending@example.local', role: 'user' };
    await h.page.locator('.gate-refresh-btn').click();
    await h.page.waitForURL((u) => u.origin === ORIGIN && u.pathname !== '/login', { timeout: 10000 });
    const landed = new URL(h.page.url());
    check('A-209:approved-redirect-keeps-explicit-next', landed.pathname === '/account', landed.pathname + landed.search);
    check('A-209:no-unhandled-or-pageerror', (await h.unhandled()).length === 0 && h.pageErrors.length === 0);

    const loginSrc = fs.readFileSync(path.join(WEB_ROOT, 'login', 'login.js'), 'utf8');
    const bothCount = loginSrc.split("renderAccountGate('pending', { email, target: explicitNext(), root: card })").length - 1;
    check('A-209:otp-and-reg-verify-both-use-explicitNext', bothCount === 2 && !loginSrc.includes("target: '/app'"), 'count=' + bothCount);
  });

  await runSection('A-232-cashier-malformed-uri', async () => {
    const h = await makeHarness(browser, 'cashier', { id: 'u-c', email: 'cashier@example.local', role: 'user' });
    harnesses.push(h);
    await h.page.goto(ORIGIN + '/cashier/%E0%A4%A#t=unit-test-sandbox-token', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await h.page.waitForFunction(() => document.getElementById('card')?.textContent?.includes('invalid sandbox ticket'), null, { timeout: 8000 });
    check('A-232:cashier-boot-ran-after-bad-escape', h.state.cashierTicketHits >= 1, 'hits=' + h.state.cashierTicketHits);
    check('A-232:no-urierror-pageerror', !h.pageErrors.some((m) => m.includes('URIError')) && h.pageErrors.length === 0, JSON.stringify(h.pageErrors));
    check('A-232:no-unhandledrejection', (await h.unhandled()).length === 0, JSON.stringify(await h.unhandled()));
  });

  await runSection('A-234-renderNav-reject', async () => {
    const h = await makeHarness(browser, 'nav', null);
    harnesses.push(h);
    h.state.failGetSession = true;
    await h.page.goto(ORIGIN + '/nav-probe.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
    const t0 = Date.now();
    await h.page.waitForSelector('#nv-user a[href="/login"]', { timeout: 3000 });
    const elapsed = Date.now() - t0;
    const navText = await h.page.locator('#nv-user').textContent();
    const linkCount = await h.page.locator('#nav a').count();
    check('A-234:nav-degrades-within-3s', elapsed <= 3500 && !(navText || '').includes('加载中') && linkCount >= 3, `elapsed=${elapsed}ms links=${linkCount} user=${navText}`);
    check('A-234:no-unhandled-on-nav-probe-reject', (await h.unhandled()).length === 0, JSON.stringify(await h.unhandled()));
  });

  await runSection('A-233-gate-latest-role-msg', async () => {
    const h = await makeHarness(browser, 'gate', null);
    harnesses.push(h);
    await h.page.goto(ORIGIN + '/gate-probe.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await h.page.waitForFunction(() => typeof window.__renderGate === 'function', null, { timeout: 8000 });

    // pending 初始卡，刷新后变为 banned -> 必须提示已停用
    await h.page.evaluate(() => window.__renderGate('pending'));
    h.state.sessionUser = { id: 'u-g', email: 'g5-gate@example.local', role: 'banned', banned: true };
    await h.page.locator('.gate-refresh-btn').click();
    await h.page.waitForFunction(() => document.querySelector('#account-gate-card p[role="status"]')?.textContent === '账号仍处于停用状态。', null, { timeout: 5000 });
    check('A-233:pending-to-banned-shows-disabled-msg', true);

    // disabled 初始卡，刷新后变为 pending -> 必须提示尚未通过审核
    await h.page.evaluate(() => window.__renderGate('disabled'));
    h.state.sessionUser = { id: 'u-g', email: 'g5-gate@example.local', role: 'pending' };
    await h.page.locator('.gate-refresh-btn').click();
    await h.page.waitForFunction(() => document.querySelector('#account-gate-card p[role="status"]')?.textContent === '尚未通过审核，请稍后再试或联系管理员。', null, { timeout: 5000 });
    check('A-233:disabled-to-pending-shows-pending-msg', true);
    check('A-233:no-unhandled-or-pageerror', (await h.unhandled()).length === 0 && h.pageErrors.length === 0);
  });
}

for (const h of harnesses) { try { await h.close(); } catch { /* ignore */ } }
if (browser) { try { await browser.close(); } catch { /* ignore */ } }

if (fatal) emitHarnessError(fatal);
const failed = checks.filter((c) => !c.ok);
emitResult({
  id: 'g5-web-pages',
  total: checks.length,
  passed: checks.length - failed.length,
  failedIds: failed.map((f) => f.id),
  checks,
}, failed.length === 0, 1);
