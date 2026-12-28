// sa-ext 真实浏览器探针：在 os.tmpdir() 干净扩展副本上加载 MV3 扩展，对 N-101/102(扩展侧)/108/112/113/121/130/131 做真实 DOM / SW / IDB / storage 验收。
// 用法：node tests/client/s-ext-probe.mjs [repo-root] [--src <扩展源目录>] [--evidence <证据目录>]
// 自测可重复通过（全新 profile + 随机回环端口）；只关闭自身 browser 实例并清理自身临时目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flagVal = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const positionalRoot = argv.find((a, i) => !a.startsWith('--') && (i === 0 || argv[i - 1] !== '--src' && argv[i - 1] !== '--evidence'));
const MAIN_ROOT = path.resolve(HERE, '..', '..');
const ROOT = path.resolve(flagVal('--src') || positionalRoot || MAIN_ROOT);
const EVID_DIR = path.resolve(flagVal('--evidence') || path.join(MAIN_ROOT, '.git', 's-notes', 'evidence', 'sa-ext'));
fs.mkdirSync(EVID_DIR, { recursive: true });

const require = createRequire(import.meta.url);
const firstExisting = (list) => list.filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch { return false; } });
const PW = firstExisting([
  process.env.MOOX_PW, process.env.TPIR_PW,
  path.join(MAIN_ROOT, '.e2e-tools', 'node_modules', 'playwright-core'),
  path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'),
]);
const CHROME = firstExisting([
  process.env.MOOX_EDGE, process.env.TPIR_CHROME,
  path.join(MAIN_ROOT, '.chromium-e2e', '.cfte2e', 'chrome-win64', 'chrome.exe'),
  path.join(MAIN_ROOT, '.chromium-e2e', 'chrome-win', 'chrome.exe'),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
]);
if (!PW || !CHROME) { console.error('PREREQ FAIL: 缺少 playwright-core 或 Chromium'); process.exit(2); }
const { chromium } = require(PW);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (id, ok, detail) => {
  results.push({ id, ok: Boolean(ok) });
  console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 1200)}`);
};

// ---------- 复制干净扩展载荷到系统临时目录（绝不加载主仓根） ----------
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-s-ext-probe-'));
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

// ---------- 本地 mock 服务端 ----------
const state = {
  cloudSnapshot: null,
  cloudVersion: 6,
  betaLockOrders: false,
  lastSyncGetHeaders: null,
};
const hits = [];
const syncPosts = [];
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let j = {};
    try { j = body ? JSON.parse(body) : {}; } catch { j = {}; }
    hits.push({ method: req.method, path: urlPath, at: Date.now(), auth: req.headers.authorization || '' });
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
      res.end(JSON.stringify(obj));
    };
    if (urlPath === '/api/v2/health') return send(200, { version: '5.0.0-s2', status: 'ok' });
    if (urlPath === '/api/v2/plans') {
      return send(200, {
        plans: {
          free: { name: 'Free', price: { month: 0, year: 0 }, entitlements: { aiSummariesDaily: 10 } },
          pro: { name: 'Pro', price: { month: 19, year: 199 }, entitlements: { aiSummariesDaily: 1000 } },
        },
        paymentChannels: ['wechat'],
      });
    }
    if (urlPath === '/api/v2/me/usage') {
      return send(200, {
        plan: 'free', planName: 'Free', status: 'active', periodEnd: 0,
        entitlements: { aiSummariesDaily: 10, devices: 2, syncTabs: true, syncReadlater: true, capacityBytes: 1048576 },
        usage: { aiUsedToday: 0, devicesActive: 1, bytesUsed: 0 },
        ai: { quota: 10, used: 0 }, tokens: 2, snapshots: { count: 0, bytes: 0 },
        aiSessions: { count: 0, bytes: 0 }, davBytes: 0, quotaBytes: 1048576, serverVersion: '5.0.0-s2', createdAt: Math.floor(Date.now() / 1000),
      });
    }
    if (urlPath.startsWith('/api/v2/auth/list-sessions')) return send(200, []);
    if (urlPath.startsWith('/api/v2/auth/get-session')) {
      const auth = String(req.headers.authorization || '');
      const uid = auth.includes('tok-A') ? 'A' : (auth.includes('tok-B') ? 'B' : 'B');
      if (!auth) return send(200, null);
      return send(200, { user: { id: uid, email: uid.toLowerCase() + '@test.dev', emailVerified: true } });
    }
    if (urlPath.includes('sign-in/email-otp')) return send(400, { code: 'INVALID_OTP', message: 'Invalid OTP' });
    if (urlPath.endsWith('/sign-out')) return send(200, { success: true });
    if (urlPath === '/api/v2/sync' && req.method === 'GET') {
      state.lastSyncGetHeaders = req.headers;
      if (!state.cloudSnapshot) return send(404, { error: { code: 'NO_SNAPSHOT', message: 'none' } });
      return send(200, state.cloudSnapshot, { 'X-Moox-Version': String(state.cloudVersion) });
    }
    if (urlPath === '/api/v2/sync' && req.method === 'POST') {
      syncPosts.push({ body: j, url: req.url, at: Date.now() });
      state.cloudVersion += 1;
      return send(200, { version: state.cloudVersion, updated_at: Date.now() });
    }
    if (urlPath === '/api/v2/orders' && req.method === 'POST') {
      if (state.betaLockOrders) return send(403, { error: { code: 'BETA_LOCKED', message: 'BETA_LOCKED' } });
      return send(200, { order: { id: 'ord_1', status: 'pending', channel: 'wechat', payKind: 'cashier', qrContent: 'x', sandboxToken: 'st', expiresAt: Date.now() + 60000 } });
    }
    if (urlPath.includes('/ai/models')) return send(200, { object: 'list', data: [{ id: 'moox-lite', object: 'model' }] });
    if (urlPath === '/api/v2/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ping\n\n'); return; }
    return send(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
  });
});
const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const MOCK_BASE = `http://127.0.0.1:${port}`;
fs.writeFileSync(path.join(EXT_DIR, 'config.json'), JSON.stringify({ account: MOCK_BASE, ai: MOCK_BASE + '/v1', dav: MOCK_BASE + '/dav', beta: true }, null, 2));

let ctx = null;
const pageErrors = [];
try {
  ctx = await chromium.launchPersistentContext(path.join(WORK, 'profile'), {
    executablePath: CHROME, headless: false, timeout: 90000, acceptDownloads: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      `--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--no-proxy-server',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--window-position=-1700,40', '--window-size=1280,900',
    ],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 30000 });
  const extId = new URL(sw.url()).host;
  const appUrl = (hash = '') => `chrome-extension://${extId}/moox.html${hash}`;
  const gotoFresh = async (pg, hash = '') => { await pg.goto('about:blank'); await pg.goto(appUrl(hash), { waitUntil: 'domcontentloaded' }); };

  // SW 中 Web Locks 可用性（跨上下文锁底座）
  const swLocks = await sw.evaluate(() => Boolean(typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function'));

  // ================= A. N-113 注册 tab + INVALID_OTP 内联引导 =================
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
  await gotoFresh(page, '#/account');
  await page.waitForSelector('.kt-tab[data-tab="otp"]', { timeout: 20000 });
  try {
    const tabGeom = await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.kt-tabs .kt-tab')).map((b) => {
        const r = b.getBoundingClientRect();
        return { id: b.dataset.tab, active: b.classList.contains('active'), display: getComputedStyle(b).display, w: r.width, h: r.height, left: r.left, right: r.right };
      });
      return { tabs, navDisplay: getComputedStyle(document.querySelector('.kt-tabs')).display };
    });
    check('N113-tabs-otp-default-and-register-visible', tabGeom.tabs.length === 3 && tabGeom.tabs[0].id === 'otp' && tabGeom.tabs[0].active
      && tabGeom.tabs.some((t) => t.id === 'register' && t.w > 20 && t.h > 10), tabGeom);

    await page.click('.kt-tab[data-tab="register"]');
    await sleep(200);
    const regShown = await page.evaluate(() => {
      const panel = document.querySelector('.kt-panel:not(.hidden)');
      return {
        tabActive: document.querySelector('.kt-tab[data-tab="register"]').classList.contains('active'),
        navHidden: document.querySelector('.kt-tabs').classList.contains('hidden'),
        twoPwd: panel && panel.querySelectorAll('input[type="password"]').length === 2,
        email: panel && !!panel.querySelector('input[type="email"]'),
      };
    });
    check('N113-register-tab-click-shows-register-panel', regShown.tabActive && !regShown.navHidden && regShown.twoPwd && regShown.email, regShown);

    await page.click('.kt-tab[data-tab="otp"]');
    await sleep(150);
    await page.evaluate(() => {
      const panel = document.querySelector('.kt-panel:not(.hidden)');
      const email = panel.querySelector('input[type="email"]');
      email.value = 'newbie@example.com';
      email.dispatchEvent(new Event('input', { bubbles: true }));
      const code = panel.querySelectorAll('input:not([type="checkbox"])')[1];
      code.value = '123456';
      const agree = panel.querySelector('.mx-agree input[type="checkbox"]');
      if (!agree.checked) agree.click();
    });
    await page.click('.kt-panel:not(.hidden) .kt-btn.primary.mx-btn-block');
    await page.waitForSelector('[data-action="go-register"]', { timeout: 15000 });
    await page.screenshot({ path: path.join(EVID_DIR, 'n113-invalid-otp-inline-guide-visible.png') }).catch(() => {});
    const errInfo = await page.evaluate(() => ({
      errText: (document.querySelector('.kt-msg.error') || {}).textContent || '',
      btnText: (document.querySelector('[data-action="go-register"]') || {}).textContent || '',
    }));
    await page.click('[data-action="go-register"]');
    await sleep(200);
    const afterGuide = await page.evaluate(() => {
      const panel = document.querySelector('.kt-panel:not(.hidden)');
      return {
        regEmail: panel && panel.querySelector('input[type="email"]') ? panel.querySelector('input[type="email"]').value : '',
        hasPwd2: panel && panel.querySelectorAll('input[type="password"]').length === 2,
      };
    });
    await page.screenshot({ path: path.join(EVID_DIR, 'n113-register-and-invalid-otp-guide.png') }).catch(() => {});
    check('N113-INVALID-OTP-inline-guide-prefills-email', afterGuide.regEmail === 'newbie@example.com' && afterGuide.hasPwd2, { errInfo, afterGuide });
  } catch (e) { check('N113-auth-flow', false, String(e && e.message || e)); }

  // ================= B. 登录态用户中心：N-101 死入口移除 + N-112 沙箱徽标与 BETA_LOCKED 按钮联动 =================
  await page.evaluate(async (base) => {
    const cur = await chrome.storage.local.get({ settings: {} });
    await chrome.storage.local.set({
      kt_session: { uid: 'B', email: 'b@test.dev', token: 'tok-B', loginAt: Date.now(), mode: 'remote' },
      settings: Object.assign({}, cur.settings, { accountServer: base, accountAutoSync: 'off', aiCloudSync: 'off', mxLang: 'zh' }),
    });
  }, MOCK_BASE);
  await gotoFresh(page, '#/account');
  await page.waitForSelector('.uc-navbtn[data-sec="data"]', { timeout: 20000 });
  try {
    await page.click('.uc-navbtn[data-sec="data"]');
    await sleep(300);
    const cloudCardInfo = await page.evaluate(() => ({
      texts: Array.from(document.querySelectorAll('#uc-data button')).map((b) => (b.textContent || '').trim()),
      bodyHasViewVersions: (document.getElementById('uc-data').innerText || '').includes('查看云端版本') || (document.getElementById('uc-data').innerText || '').includes('View cloud versions'),
      hasAcctUpDown: Array.from(document.querySelectorAll('#uc-data button')).some((b) => b.dataset.syncType === 'sync.account.push')
        && Array.from(document.querySelectorAll('#uc-data button')).some((b) => b.dataset.syncType === 'sync.account.pull'),
    }));
    check('N101-no-view-cloud-versions-dead-entry', !cloudCardInfo.bodyHasViewVersions && cloudCardInfo.hasAcctUpDown
      && !hits.some((h) => h.path.includes('/api/v2/sync/versions')), cloudCardInfo);

    await page.click('.uc-navbtn[data-sec="billing"]');
    await page.waitForSelector('.uc-upgrade-big', { timeout: 15000 });
    await sleep(300);
    await page.click('.uc-upgrade-big');
    await page.waitForSelector('.uc-submodal [data-sub-buy="pro"]', { timeout: 10000 });
    await sleep(200);
    const betaInit = await page.evaluate(() => ({
      badges: document.querySelectorAll('.uc-submodal [data-beta-badge]').length,
      note: !!document.querySelector('.uc-submodal [data-sandbox-note]'),
      buyEnabled: !document.querySelector('.uc-submodal [data-sub-buy="pro"]').disabled,
    }));
    await page.screenshot({ path: path.join(EVID_DIR, 'n112-beta-sandbox-badge.png') }).catch(() => {});
    check('N112-beta-badge-shown-and-buy-allowed-in-sandbox', betaInit.badges >= 1 && betaInit.note && betaInit.buyEnabled, betaInit);

    state.betaLockOrders = true;
    await page.click('.uc-submodal [data-sub-buy="pro"]');
    await page.waitForFunction(() => {
      const b = document.querySelector('.uc-submodal [data-sub-buy="pro"]');
      return b && b.disabled && /BETA/.test(b.textContent || '');
    }, { timeout: 15000 });
    const lockedInfo = await page.evaluate(() => ({
      disabled: document.querySelector('.uc-submodal [data-sub-buy="pro"]').disabled,
      text: document.querySelector('.uc-submodal [data-sub-buy="pro"]').textContent,
      note: !!document.querySelector('.uc-submodal [data-beta-locked]'),
    }));
    check('N112-server-BETA-LOCKED-disables-plan-buy-button', lockedInfo.disabled && lockedInfo.note && lockedInfo.text.includes('BETA'), lockedInfo);
    state.betaLockOrders = false;
    await page.evaluate(() => document.querySelectorAll('.pay-overlay').forEach((n) => n.remove()));
  } catch (e) { check('N101-N112-ui-flow', false, String(e && e.message || e)); }

  // ================= C. N-121 跨页面真实并发 saveSettings + navigator.locks + options 统一写 settings =================
  try {
    const page2 = await ctx.newPage();
    await gotoFresh(page2, '#/options');
    await gotoFresh(page, '#/options');
    await Promise.all([
      page.evaluate(async () => {
        const c = await import('/js/common.js');
        for (let i = 0; i < 120; i += 12) {
          await Promise.all(Array.from({ length: 12 }, (_, k) => c.saveSettings({ [`cxA_${i + k}`]: i + k })));
        }
      }),
      page2.evaluate(async () => {
        const c = await import('/js/common.js');
        for (let i = 0; i < 120; i += 12) {
          await Promise.all(Array.from({ length: 12 }, (_, k) => c.saveSettings({ [`cxB_${i + k}`]: i + k })));
        }
      }),
    ]);
    const raceRes = await page.evaluate(async () => {
      const { settings = {} } = await chrome.storage.local.get({ settings: {} });
      let missing = 0;
      for (let i = 0; i < 120; i++) if (settings[`cxA_${i}`] !== i || settings[`cxB_${i}`] !== i) missing++;
      const cleaned = Object.assign({}, settings);
      for (let i = 0; i < 120; i++) { delete cleaned[`cxA_${i}`]; delete cleaned[`cxB_${i}`]; }
      await chrome.storage.local.set({ settings: cleaned });
      return { missing, pageHasLocks: typeof navigator.locks?.request === 'function' };
    });
    check('N108-real-two-pages-concurrent-240-keys-and-weblocks', swLocks && raceRes.pageHasLocks && raceRes.missing === 0, { swLocks, raceRes });

    // options 页面下拉框保存统一进 settings（startupLaunch 属 LEGACY_TOP_KEYS）
    await gotoFresh(page, '#/options');
    await page.waitForSelector('.kt-tab[data-tab="general"]', { timeout: 15000 });
    await page.click('.kt-tab[data-tab="general"]');
    await sleep(400);
    // general 内左侧子分组第二项为 system（buildSystemPanel 含 startupLaunch select）
    const sysLink = page.locator('.mx-settings aside a.item').nth(1);
    if (await sysLink.count()) await sysLink.click();
    await sleep(300);
    const optRes = await page.evaluate(async () => {
      const sels = Array.from(document.querySelectorAll('select'));
      const sel = sels.find((s) => Array.from(s.options).some((o) => o.value === 'show-lists') && Array.from(s.options).some((o) => o.value === 'none'));
      if (!sel) return { found: false };
      sel.value = 'none';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const got = await chrome.storage.local.get({ settings: {}, startupLaunch: null });
      return { found: true, inSettings: got.settings.startupLaunch, topPresent: got.startupLaunch !== null };
    });
    check('N121-options-saveSettings-unified-no-top-dualtrack', optRes.found && optRes.inSettings === 'none' && !optRes.topPresent, optRes);
    await page2.close().catch(() => {});
  } catch (e) { check('N121-options-and-concurrency', false, String(e && e.message || e)); }

  // ================= D. N-131 消息软上限 1500→1000 + N-130 MCP 死分支零请求 =================
  try {
    await page.evaluate(async (base) => {
      const c = await import('/js/common.js');
      const msgs = Array.from({ length: 1500 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'cap-msg-' + i, at: i }));
      await chrome.storage.local.set({
        mooxAiSessions: [{ id: 's-cap', title: 'Cap session', createdAt: 1, updatedAt: 2, messages: msgs }],
        mooxAiActive: 's-cap',
      });
      await c.saveSettings({ aiCloudSync: 'off', aiMcpServers: [{ id: 'm1', url: base + '/mcp-never-called', enabled: true, token: 'mtok' }] });
    }, MOCK_BASE);
    await gotoFresh(page, '#/ai');
    await page.waitForSelector('#ai-chat', { timeout: 20000 });
    await page.waitForFunction(() => {
      return new Promise((resolve) => {
        chrome.storage.local.get({ mooxAiSessions: [] }, (r) => {
          const m = r.mooxAiSessions && r.mooxAiSessions[0] && r.mooxAiSessions[0].messages;
          resolve(!!(m && m.length === 1000 && m[m.length - 1].content === 'cap-msg-1499'));
        });
      });
    }, { timeout: 12000 }).catch(() => {});
    const aiCheck = await page.evaluate(async () => {
      const r = await chrome.storage.local.get({ mooxAiSessions: [] });
      const s = (r.mooxAiSessions || [])[0] || { messages: [] };
      return { len: s.messages.length, first: s.messages[0] && s.messages[0].content, last: s.messages[s.messages.length - 1] && s.messages[s.messages.length - 1].content };
    });
    await sleep(400);
    const mcpHits = hits.filter((h) => h.path.includes('/mcp-never-called')).length;
    check('N131-aipage-saveSessions-caps-1500-to-1000-keep-latest', aiCheck.len === 1000 && aiCheck.first === 'cap-msg-500' && aiCheck.last === 'cap-msg-1499', aiCheck);
    check('N130-no-mcp-fetch-on-ai-page-despite-enabled-server', mcpHits === 0, { mcpHits });
  } catch (e) { check('N130-N131-ai-page-flow', false, String(e && e.message || e)); }

  // ================= E. N-102 owner 守卫 + 手动冲突弹窗 → 备份下载 → replaceLocal 无墓碑替换 =================
  let downloads = 0;
  page.on('download', (d) => { downloads++; d.cancel().catch(() => {}); });
  try {
    await page.evaluate(async () => {
      const c = await import('/js/common.js');
      const existing = await c.dbGetAll();
      if (existing.length) await c.dbDeleteMany(existing.map((x) => x._id));
      await c.dbPut({ _id: 501, title: 'A-private-501', time: 1, updatedAt: 1 });
      const st = await chrome.storage.local.get({ settings: {} });
      await chrome.storage.local.set({
        mxLocalDataOwner: 'A',
        mxAccountSyncCursors: { A: 11 },
        mxListTombstones: { 400: Date.now() - 60000 },
        mxRlTombstones: {},
        readlater: [{ id: 'arl', url: 'https://a.example/', addedAt: 1, updatedAt: 1 }],
        kt_session: { uid: 'B', email: 'b@test.dev', token: 'tok-B', loginAt: Date.now(), mode: 'remote' },
        settings: Object.assign({}, st.settings, { accountServer: location.origin.replace(/^chrome-extension:\/\/[^/]+/, '') || st.settings.accountServer, mxLang: 'zh' }),
      });
    });
    // 上一步 accountServer 不能写成扩展 origin，重新写回 mock server 地址
    await page.evaluate(async (base) => {
      const c = await import('/js/common.js');
      await c.saveSettings({ accountServer: base, accountAutoSync: 'off', mxLang: 'zh' });
    }, MOCK_BASE);

    const t0 = Date.now();
    state.cloudVersion = 6;
    state.cloudSnapshot = {
      format: 'moox-sync/1', ownerId: 'B', exportedAt: t0,
      lists: [{ _id: 602, title: 'B-cloud-602', time: 50, updatedAt: 50 }],
      readlater: [{ id: 'brl1', url: 'https://b.example/1', addedAt: 100, updatedAt: 200 }],
      settings: { updatedAt: t0 },
    };
    syncPosts.length = 0;
    const autoRes = await page.evaluate(async () => {
      const s = await import('/js/sync.js');
      return s.accountSync({ manual: false });
    });
    check('N102-auto-sync-owner-mismatch-skips-zero-push', autoRes && autoRes.code === 'LOCAL_OWNER_MISMATCH' && syncPosts.length === 0, { autoRes, posts: syncPosts.length });

    await gotoFresh(page, '#/account');
    await page.waitForSelector('.uc-navbtn[data-sec="data"]', { timeout: 20000 });
    await page.click('.uc-navbtn[data-sec="data"]');
    await sleep(300);
    await page.click('#uc-data [data-sync-type="sync.account"]');
    await page.waitForSelector('.mx-dialog-mask .mx-dialog [data-export-backup]', { timeout: 15000 });
    const dlgText = await page.evaluate(() => document.querySelector('.mx-dialog-mask .mx-dialog').textContent || '');
    await page.click('.mx-dialog-mask .mx-dialog-btns .kt-btn.primary');
    await page.waitForFunction(() => new Promise((resolve) => {
      chrome.storage.local.get({ mxLocalDataOwner: null }, (r) => resolve(r.mxLocalDataOwner === 'B'));
    }), { timeout: 20000 });
    await sleep(600);
    const afterReplace = await page.evaluate(async () => {
      const c = await import('/js/common.js');
      const lists = await c.dbGetAll();
      const st = await chrome.storage.local.get({ mxLocalDataOwner: null, mxAccountSyncCursors: {}, mxListTombstones: {} });
      return { listIds: lists.map((x) => x._id), listTitle: lists[0] && lists[0].title, owner: st.mxLocalDataOwner, cursors: st.mxAccountSyncCursors, tombs: st.mxListTombstones };
    });
    check('N102-manual-conflict-dialog-auto-backup-and-cloud-replace', downloads >= 1 && dlgText.includes('本机数据属于之前的账号')
      && afterReplace.listIds.length === 1 && Number(afterReplace.listIds[0]) === 602
      && afterReplace.tombs['501'] === undefined && afterReplace.owner === 'B' && afterReplace.cursors.B === 6 && afterReplace.cursors.A === 11,
      { downloads, dlgText: dlgText.slice(0, 120), afterReplace });
    check('N102-replace-pull-used-full-snapshot-no-if-moox-version', !(state.lastSyncGetHeaders && state.lastSyncGetHeaders['if-moox-version']), state.lastSyncGetHeaders);
  } catch (e) { check('N102-conflict-ui-flow', false, String(e && e.message || e)); }

  // ================= F. N-102 登出勾选清除本机数据：先登出再清本机、零删除墓碑外传、刷新后仍为空 =================
  try {
    await gotoFresh(page, '#/account');
    await page.waitForSelector('.uc-navbtn[data-sec="danger"]', { timeout: 20000 });
    await page.click('.uc-navbtn[data-sec="danger"]');
    await sleep(300);
    const signOutIdxBefore = hits.filter((h) => h.path.endsWith('/sign-out')).length;
    const postsBeforeLogout = syncPosts.length;
    await page.click('[data-action="account-logout"]');
    await page.waitForSelector('.mx-dialog-mask [data-clear-local="1"]', { timeout: 10000 });
    const dlgHasExport = await page.evaluate(() => !!document.querySelector('.mx-dialog-mask [data-export-backup]'));
    await page.evaluate(() => {
      const c = document.querySelector('.mx-dialog-mask [data-clear-local="1"]');
      if (!c.checked) c.click();
    });
    const noticeTxt = await page.evaluate(() => document.querySelector('.mx-dialog-mask .mx-dialog').textContent || '');
    await page.click('.mx-dialog-mask .mx-dialog-btns .kt-btn.primary');
    await page.waitForSelector('.kt-tabs .kt-tab[data-tab="otp"]', { timeout: 20000 });
    await sleep(800);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.kt-tabs .kt-tab[data-tab="otp"]', { timeout: 20000 });
    const afterClear = await page.evaluate(async () => {
      const c = await import('/js/common.js');
      const lists = await c.dbGetAll();
      const st = await chrome.storage.local.get({ readlater: [], mxListTombstones: {}, mxAccountSyncCursors: {}, mxLocalDataOwner: 'x', kt_session: null });
      return { listsLen: lists.length, rlLen: (st.readlater || []).length, tombs: st.mxListTombstones, cursors: st.mxAccountSyncCursors, owner: st.mxLocalDataOwner, hasSession: !!st.kt_session };
    });
    const newSignOuts = hits.filter((h) => h.path.endsWith('/sign-out')).length - signOutIdxBefore;
    check('N102-logout-dialog-has-clear-checkbox-and-export-btn', dlgHasExport && noticeTxt.includes('本机清单和稍后读默认保留'), { dlgHasExport, noticeTxt: noticeTxt.slice(0, 140) });
    check('N102-logout-then-clear-local-persists-after-reload-no-tombstone-push',
      newSignOuts >= 1 && !afterClear.hasSession && afterClear.listsLen === 0 && afterClear.rlLen === 0
      && Object.keys(afterClear.tombs || {}).length === 0 && Object.keys(afterClear.cursors || {}).length === 0 && afterClear.owner === null
      && syncPosts.length === postsBeforeLogout,
      { newSignOuts, afterClear, newPosts: syncPosts.length - postsBeforeLogout });
  } catch (e) { check('N102-logout-clear-flow', false, String(e && e.message || e)); }

  // 截图登出后本机已清空、回到默认 OTP tab 的状态
  await page.screenshot({ path: path.join(EVID_DIR, 'after-logout-clear-local.png') }).catch(() => {});
} catch (e) {
  check('probe-harness', false, String(e && e.stack || e));
} finally {
  try { if (ctx) await ctx.close(); } catch { /* 忽略 */ }
  await new Promise((r) => server.close(r));
  try { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.warn('WARN cleanup', e.message); }
}

const pass = results.filter((x) => x.ok).length;
console.log(`SUMMARY pass=${pass} fail=${results.length - pass} total=${results.length} root=${ROOT}`);
process.exit(results.length === 0 || results.some((x) => !x.ok) ? 1 : 0);
