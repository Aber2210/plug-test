#!/usr/bin/env node
// 永久移动 Web 探针（N-114 / N-115 / N-122 / N-123 / N-124 / N-125 验收，并入 test:all test:mobile）。
// 覆盖：/login 与 /app 与 /account 与 /assistant 390/360 触控热区（>=24px）、横滚、排版 chips/#ap-links/卡片按钮网格、
// 稍后读/清单 tab 切换、阅读器富文本 CSS（h1-h6 层级、th/td 逗号规则）、陈旧缓存 GET 回退提示、底部关闭与 popstate 留 /app、
// /assistant 抽屉遮罩点击收起与左右抽屉互斥 aria-expanded。
// 用法：node tests/client/mobile-web-probe.mjs [repo-root]（需 server 已 build）
// 环境变量：MOOX_MOBILE_SHOTS_DIR（截图输出目录，默认 os.tmpdir()/moox-mobile-shots）
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN_ROOT = path.resolve(HERE, '..', '..');
const ROOT = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : MAIN_ROOT);
const SERVER_DIR = path.join(ROOT, 'server');
const DIST = path.join(SERVER_DIR, 'dist', 'index.js');

const findUp = (start, rel) => {
  let cur = path.resolve(start);
  for (;;) {
    const p = path.join(cur, rel);
    if (fs.existsSync(p)) return p;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return null;
};
const reqSrv = createRequire(path.join(SERVER_DIR, 'package.json'));
const Database = reqSrv('better-sqlite3');
const pwPath = [path.join(ROOT, '.e2e-tools/node_modules/playwright-core'), path.join(MAIN_ROOT, '.e2e-tools/node_modules/playwright-core'), findUp(ROOT, '.e2e-tools/node_modules/playwright-core')].find((p) => p && fs.existsSync(p));
const { chromium } = createRequire(import.meta.url)(pwPath);
const CHROME = [
  process.env.MOOX_CHROME, process.env.MOOX_EDGE, process.env.TPIR_CHROME,
  path.join(ROOT, '.chromium-e2e/chrome-win/chrome.exe'),
  path.join(ROOT, '.chromium-e2e/.cfte2e/chrome-win64/chrome.exe'),
  path.join(MAIN_ROOT, '.chromium-e2e/chrome-win/chrome.exe'),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && fs.existsSync(p));

const SHOTS_DIR = process.env.MOOX_MOBILE_SHOTS_DIR || path.join(os.tmpdir(), 'moox-mobile-shots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

let pass = 0, fail = 0;
const failedIds = [];
const check = (id, ok, detail) => {
  const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
  console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${d.length > 1800 ? d.slice(0, 1800) + '…' : d}`);
  if (ok) pass++; else { fail++; failedIds.push(id); if (d.length > 1800) console.log('  FULL_DETAIL ' + id + ' ' + d); }
};

const getFreePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(base, method, p, { body, token } = {}) {
  const h = { Origin: base };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* raw */ }
  return { status: r.status, json, text, headers: r.headers };
}

// 全 DOM 触控热区与横滚扫描（WCAG 2.5.8 >=24px；checkbox 有 label 时取 label 热区；剔除 adguard 注入节点）
const touchScanInPage = () => {
  const vw = window.innerWidth;
  const docW = document.documentElement.scrollWidth;
  const sel = 'button, a[href], input:not([type=hidden]), select, textarea, [role="button"]';
  const bad = [];
  const isAdguard = (el) => {
    const s = String(el.id || '') + ' ' + String(el.className || '');
    return /adguard/i.test(s) || Boolean(el.closest && el.closest('[class*="adguard" i], [id*="adguard" i]'));
  };
  for (const el of document.querySelectorAll(sel)) {
    if (isAdguard(el)) continue;
    if (el.closest('[hidden]')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0) continue;
    let target = el;
    if (el.tagName === 'INPUT' && el.type === 'checkbox' && el.closest('label')) target = el.closest('label');
    const r = target.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    if (r.width < 24 || r.height < 24) {
      bad.push({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 40), text: (el.textContent || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 24), w: +r.width.toFixed(1), h: +r.height.toFixed(1) });
    }
  }
  return { vw, docW, noHoriz: docW <= vw, badCount: bad.length, sample: bad.slice(0, 6) };
};

async function runTouchChecks(page, widths, label, extraCheck) {
  const per = [];
  for (const w of widths) {
    await page.setViewportSize({ width: w, height: w === 390 ? 844 : 800 });
    await page.waitForTimeout(300);
    const r = await page.evaluate(touchScanInPage);
    let extra = null;
    if (extraCheck) extra = await page.evaluate(extraCheck);
    per.push({ w, ...r, extra, ok: r.noHoriz && r.badCount === 0 });
  }
  return { ok: per.every((x) => x.ok), label, per };
}

async function main() {
  if (!CHROME) throw new Error('未找到 Chromium 可执行文件');
  if (!fs.existsSync(DIST)) throw new Error('server/dist/index.js 未构建: ' + DIST);
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-mobile-probe-'));
  const dbPath = path.join(tmp, 'moox.db');
  let srv = null, srvLog = '';
  let browser = null;
  let ctx = null;

  try {
    srv = spawn(process.execPath, [DIST], {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'development',
        MOOX_HOST: '127.0.0.1',
        MOOX_DB_PATH: dbPath,
        MOOX_AUTO_APPROVE_SIGNUP: '1',
        MOOX_ALLOW_OUTBOX_MAIL: '1',
        MOOX_ORIGIN: `${base},http://localhost:${port}`,
        MOOX_BASE_URL: base,
        MOOX_AUTH_SECRET: 'mobile-probe-secret-0123456789abcdef',
        MOOX_AI_UPSTREAM_BASE: '',
        MOOX_AI_UPSTREAM_KEY: '',
        MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000',
        MOOX_OTP_RESEND_COOLDOWN_SECONDS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    srv.stdout.on('data', (d) => { srvLog = (srvLog + d.toString()).slice(-8000); });
    srv.stderr.on('data', (d) => { srvLog = (srvLog + d.toString()).slice(-8000); });
    let up = false;
    for (let i = 0; i < 480; i++) {
      if (srv.exitCode !== null) break;
      try { const r = await fetch(base + '/api/v2/health', { signal: AbortSignal.timeout(2500) }); if (r.ok) { up = true; break; } } catch { /* wait */ }
      await sleep(250);
    }
    if (!up) throw new Error('服务端未就绪: ' + srvLog.slice(-1500));

    const mkUser = async (tag) => {
      const email = `mob-${tag}-${Date.now()}-${Math.floor(Math.random() * 999)}@moox.test`;
      const password = 'MobileProbe123a';
      const sr = await httpJson(base, 'POST', '/api/v2/auth/sign-up/email', { body: { email, password, name: tag } });
      if (sr.status !== 200 || !sr.json?.user?.id) throw new Error('signup failed: ' + sr.status + ' ' + sr.text.slice(0, 200));
      const uid = sr.json.user.id;
      const db = new Database(dbPath);
      try {
        db.prepare('UPDATE user SET role = ?, email_verified = 1 WHERE id = ?').run('user', uid);
        const now = Date.now();
        db.prepare('INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan, period_end=excluded.period_end, updated_at=excluded.updated_at').run(uid, 'pro', now + 30 * 86400000, now, now);
      } finally { db.close(); }
      const li = await httpJson(base, 'POST', '/api/v2/auth/sign-in/email', { body: { email, password } });
      if (li.status !== 200 || !li.json?.token) throw new Error('sign-in token failed: ' + li.status + ' ' + li.text.slice(0, 200));
      return { email, password, uid, token: li.json.token };
    };

    const user = await mkUser('main');
    // 预置云端清单与稍后读快照（含多个卡片按钮组），确保 .mx-webcard 网格可测
    const nowTs = Date.now();
    const push = await httpJson(base, 'POST', '/api/v2/sync?base_version=0', {
      token: user.token,
      body: {
        format: 'moox-sync/1', version: 0, exportedAt: new Date().toISOString(),
        lists: [
          { _id: 700001, title: '移动测试清单Alpha', tabs: [{ title: 'GitHub 开源仓库页面', url: 'https://example.com/1' }, { title: '产品技术文档中心', url: 'https://example.com/2' }], urls: ['https://example.com/1', 'https://example.com/2'], time: nowTs, updatedAt: nowTs, tags: [], lock: false, star: false },
          { _id: 700002, title: '移动测试清单Beta', tabs: [{ title: '团队协作文档首页', url: 'https://example.com/3' }], urls: ['https://example.com/3'], time: nowTs, updatedAt: nowTs, tags: [], lock: false, star: false },
        ],
        readlater: [{ id: 'mob-seed-rl1', url: 'https://example.com/seed-rl1', title: '移动稍后读种子条目', addedAt: nowTs, updatedAt: nowTs, readAt: 0, tags: [], note: '', aiSummary: '' }],
        settings: { mxListTombstones: {}, mxRlTombstones: {} },
      },
    });
    if (push.status !== 200) throw new Error('seed sync push failed: ' + push.status + ' ' + push.text.slice(0, 200));

    browser = await chromium.launch({ executablePath: CHROME, headless: false, timeout: 90000, args: ['--no-first-run', '--no-default-browser-check', '--window-size=440,920'] });
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'allow', locale: 'zh-CN' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
    const shot = async (name) => { const p = path.join(SHOTS_DIR, name); await page.screenshot({ path: p }); console.log('SCREENSHOT ' + p); return p; };

    // ---------- 1. MOB-LOGIN ----------
    await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#lg-email', { state: 'visible' });
    await page.waitForTimeout(400);
    const inputFontEval = () => {
      const ins = [...document.querySelectorAll('input:not([type=hidden])')].filter((el) => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; });
      return ins.map((el) => ({ id: el.id, fs: getComputedStyle(el).fontSize }));
    };
    const fBefore = await page.evaluate(inputFontEval);
    await page.focus('#lg-email');
    const fAfter = await page.evaluate(inputFontEval);
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    const login390 = await runTouchChecks(page, [390], 'login-390', null);
    await shot('login-390.png');
    const login360 = await runTouchChecks(page, [360], 'login-360', null);
    check('MOB-LOGIN', login390.ok && login360.ok && fBefore.length > 0 && fBefore.every((x) => x.fs === '16px') && fAfter.every((x) => x.fs === '16px'), { login390: login390.per[0], login360: login360.per[0], fBefore, fAfter });

    // 真实 UI 密码登录进入 /app
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + '/login?next=/app', { waitUntil: 'domcontentloaded' });
    await page.fill('#lg-email', user.email);
    await page.fill('#lg-pwd', user.password);
    await page.click('#lg-btn');
    await page.waitForURL((u) => u.pathname !== '/login', { timeout: 25000 });
    await page.goto(base + '/app', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#ap-tab-lists', { state: 'visible' });
    await page.waitForFunction(() => getComputedStyle(document.getElementById('view-rl')).display !== 'none', null, { timeout: 20000 });

    // ---------- 2. MOB-APP-LAYOUT ----------
    const appRuns = [];
    for (const w of [390, 360]) {
      await page.setViewportSize({ width: w, height: w === 390 ? 844 : 800 });
      await page.waitForFunction(() => getComputedStyle(document.getElementById('view-rl')).display !== 'none', null, { timeout: 10000 });
      const initRlVisible = await page.evaluate(() => getComputedStyle(document.getElementById('view-rl')).display !== 'none');
      // 切到清单视图测一次
      await page.click('#ap-tab-lists');
      await page.waitForFunction(() => getComputedStyle(document.getElementById('view-lists')).display !== 'none', null, { timeout: 10000 });
      await page.waitForTimeout(250);
      const listsScan = await page.evaluate(touchScanInPage);
      const listsExtra = await page.evaluate(() => {
        const links = document.getElementById('ap-links');
        const lcs = links ? getComputedStyle(links).display : '';
        const kids = links ? [...links.children].filter((k) => getComputedStyle(k).display !== 'none') : [];
        const gaps = [];
        for (let i = 1; i < kids.length; i++) gaps.push(+(kids[i].getBoundingClientRect().left - kids[i - 1].getBoundingClientRect().right).toFixed(1));
        const cards = [...document.querySelectorAll('#ap-lists .mx-webcard')];
        let maxLeftCols = 0, orphanHalf = 0, checkedOps = 0;
        for (const c of cards) {
          const ops = c.querySelector('.card-ops');
          if (!ops) continue;
          const btns = [...ops.querySelectorAll('button')];
          if (!btns.length) continue;
          checkedOps++;
          const or = ops.getBoundingClientRect();
          const items = btns.map((b) => { const r = b.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }).filter((r) => r.width > 0 && r.height > 0);
          const leftCols = [];
          for (const x of items.map((i) => i.left).sort((a, b) => a - b)) { if (!leftCols.length || x - leftCols[leftCols.length - 1] > 1.5) leftCols.push(x); }
          maxLeftCols = Math.max(maxLeftCols, leftCols.length);
          const rows = [];
          for (const it of items) { const row = rows.find((rw) => Math.abs(rw.top - it.top) <= 2); if (row) row.items.push(it); else rows.push({ top: it.top, items: [it] }); }
          for (const rw of rows) {
            if (rw.items.length === 1 && rw.items[0].width < or.width - 6) orphanHalf++;
          }
        }
        return { linksDisplay: lcs, kidCount: kids.length, gaps, minGap: gaps.length ? Math.min(...gaps) : null, cardCount: cards.length, checkedOps, maxLeftCols, orphanHalf };
      });
      if (w === 390) await shot('app-lists-390.png');
      // 切回稍后读视图测一次
      await page.click('#ap-tab-rl');
      await page.waitForFunction(() => getComputedStyle(document.getElementById('view-rl')).display !== 'none' && getComputedStyle(document.getElementById('view-lists')).display === 'none', null, { timeout: 10000 });
      await page.waitForTimeout(200);
      const rlScan = await page.evaluate(touchScanInPage);
      const chips = await page.evaluate(() => [...document.querySelectorAll('.app-filters button')].map((b) => ({ ws: getComputedStyle(b).whiteSpace, h: b.getBoundingClientRect().height, display: getComputedStyle(b).display })));
      if (w === 360) await shot('app-rl-360.png');
      const linksOk = listsExtra.linksDisplay === 'flex' && (listsExtra.minGap === null || listsExtra.minGap >= 11);
      const gridOk = listsExtra.cardCount > 0 && listsExtra.maxLeftCols <= 2 && listsExtra.orphanHalf === 0;
      const chipsOk = chips.length > 0 && chips.every((c) => c.ws === 'nowrap' && c.h > 0 && c.h <= 42);
      appRuns.push({ w, initRlVisible, listsScan, rlScan, listsExtra, linksOk, gridOk, chipsOk, chips, ok: initRlVisible && linksOk && gridOk && chipsOk && listsScan.noHoriz && listsScan.badCount === 0 && rlScan.noHoriz && rlScan.badCount === 0 });
    }
    check('MOB-APP-LAYOUT', appRuns.every((r) => r.ok), appRuns);

    // ---------- 3. MOB-READER-CACHE-AND-CLOSE（N-114 + N-124 富文本 CSS）----------
    const fixtureHtml = `<article><h1>H1 Heading Fixture</h1><h2>H2 Heading</h2><h3>H3 Heading</h3><h4>H4 Heading</h4><h5>H5 Heading</h5><h6>H6 Heading</h6><p>CacheBodyFixtureMarker 正文段落与 <strong>加粗强调</strong> 文本。</p><ul><li>列表项一</li><li>列表项二</li></ul><table><thead><tr><th>表头A</th><th>表头B</th></tr></thead><tbody><tr><td>单元格A1</td><td>单元格B1</td></tr></tbody></table></article>`;
    const fixtureUrl = 'https://reader-fixture.example.com/n114/' + Date.now();
    const readerCtl = { postFail: false };
    await page.route('**/api/v2/rl/article*', async (route) => {
      const m = route.request().method();
      if (m === 'POST') {
        if (!readerCtl.postFail) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ html: fixtureHtml, hash: 'h1', fetchedAt: Date.now() }) });
        return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: { code: 'EXTRACT_FAILED', message: 'simulated origin failure' } }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ html: fixtureHtml, hash: 'h1', fetchedAt: Date.now() - 3600000 }) });
    });
    await page.route('**/api/v2/ai/extract*', async (route) => {
      if (readerCtl.postFail) return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: { code: 'EXTRACT_FAILED', message: 'simulated extract failure' } }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ html: fixtureHtml }) });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#ap-tab-rl');
    await page.fill('#ap-newrl-url', fixtureUrl);
    await page.fill('#ap-newrl-title', 'N114 富文本缓存阅读条目');
    await page.click('#ap-addrl');
    await page.waitForFunction((u) => [...document.querySelectorAll('#ap-rl a.title')].some((a) => a.getAttribute('href') === u), fixtureUrl, { timeout: 15000 });

    const clickReaderTitle = async () => {
      await page.evaluate((u) => { const a = [...document.querySelectorAll('#ap-rl a.title')].find((x) => x.getAttribute('href') === u); if (!a) throw new Error('title link missing'); a.click(); }, fixtureUrl);
      await page.waitForSelector('.app-reader', { state: 'attached', timeout: 15000 });
    };

    // 正常首次渲染（POST 200）
    await clickReaderTitle();
    await page.waitForSelector('.app-reader-body h1', { timeout: 15000 });
    const normalCss = await page.evaluate(() => {
      const px = (sel) => { const el = document.querySelector('.app-reader-body ' + sel); return el ? parseFloat(getComputedStyle(el).fontSize) : 0; };
      const td = document.querySelector('.app-reader-body td');
      return { h1: px('h1'), h2: px('h2'), h3: px('h3'), h4: px('h4'), h5: px('h5'), h6: px('h6'), tdPadLeft: td ? getComputedStyle(td).paddingLeft : 'NO_TD' };
    });
    const normalCssOk = normalCss.h1 > normalCss.h3 && normalCss.h3 > normalCss.h6 && normalCss.h1 > normalCss.h5 && normalCss.tdPadLeft !== '0px' && parseFloat(normalCss.tdPadLeft) > 0;
    const footRect = await page.evaluate(() => {
      const foot = document.querySelector('.app-reader-foot');
      const btn = foot && foot.querySelector('[data-reader-close="1"]');
      if (!foot || !btn) return { ok: false };
      const r = btn.getBoundingClientRect();
      return { ok: r.height >= 40 && r.bottom <= window.innerHeight && r.top >= 0, h: r.height, top: r.top, bottom: r.bottom, vh: window.innerHeight };
    });
    // 底部关闭
    await page.click('.app-reader-foot [data-reader-close="1"]');
    await page.waitForSelector('.app-reader', { state: 'detached', timeout: 10000 });
    const closedAfterFoot = (await page.locator('.app-reader').count()) === 0;

    // 陈旧缓存回退（POST 502 + ai/extract 502，GET 200）
    readerCtl.postFail = true;
    await clickReaderTitle();
    await page.waitForSelector('[data-cache-note="1"]', { state: 'visible', timeout: 15000 });
    const cachedInfo = await page.evaluate(() => {
      const note = document.querySelector('[data-cache-note="1"]');
      return { hasNote: !!note, visible: !!note && note.getBoundingClientRect().height > 0 && getComputedStyle(note).display !== 'none', text: (document.querySelector('.app-reader-body') || {}).innerText || '', noteText: note ? note.textContent.trim().slice(0, 80) : '' };
    });
    await shot('reader-cached-390.png');
    const cachedOk = cachedInfo.hasNote && cachedInfo.visible && cachedInfo.text.includes('CacheBodyFixtureMarker') && !cachedInfo.text.includes('无法加载') && cachedInfo.noteText.length > 0;

    // 底部再关一次 -> 重开 -> goBack 关闭且留在 /app
    await page.click('.app-reader-foot [data-reader-close="1"]');
    await page.waitForSelector('.app-reader', { state: 'detached', timeout: 10000 });
    await clickReaderTitle();
    await page.waitForSelector('[data-cache-note="1"]', { state: 'visible', timeout: 15000 });
    await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForSelector('.app-reader', { state: 'detached', timeout: 10000 });
    const afterBack = { count: await page.locator('.app-reader').count(), path: new URL(page.url()).pathname };
    check('MOB-READER-CACHE-AND-CLOSE', normalCssOk && footRect.ok && closedAfterFoot && cachedOk && afterBack.count === 0 && afterBack.path === '/app', { normalCss, normalCssOk, footRect, closedAfterFoot, cachedInfo: { hasNote: cachedInfo.hasNote, visible: cachedInfo.visible, hasMarker: cachedInfo.text.includes('CacheBodyFixtureMarker'), noteText: cachedInfo.noteText }, afterBack });

    // ---------- 4. MOB-ACCOUNT-ASSISTANT-TOUCH ----------
    const acctResults = [];
    for (const w of [390, 360]) {
      await page.setViewportSize({ width: w, height: w === 390 ? 844 : 800 });
      await page.goto(base + '/account', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#card-profile', { timeout: 15000 });
      await page.waitForFunction(() => document.getElementById('card-profile').children.length > 0 && document.getElementById('card-sub').children.length > 0, null, { timeout: 20000 });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(400);
      const scan = await page.evaluate(touchScanInPage);
      const cards = await page.evaluate(() => {
        const vw = window.innerWidth;
        return ['card-profile', 'card-sub', 'card-sess', 'card-out'].map((id) => {
          const el = document.getElementById(id);
          if (!el) return { id, exists: false };
          const r = el.getBoundingClientRect();
          return { id, exists: true, w: +r.width.toFixed(1), left: +r.left.toFixed(1), right: +r.right.toFixed(1), inGrid: r.width <= vw + 1 && r.left >= -1 && r.right <= vw + 1 };
        });
      });
      acctResults.push({ w, scan, cards, ok: scan.noHoriz && scan.badCount === 0 && cards.every((c) => c.exists && c.inGrid) });

      await page.goto(base + '/assistant', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(400);
      const ascan = await page.evaluate(touchScanInPage);
      // 等异步导航（get-session 后渲染）真正挂载退出按钮后再测量，替代固定 400ms 盲等竞态；按钮出现后仍执行原严格矩形断言
      await page.waitForFunction(() => [...document.querySelectorAll('#nav button, #nav a, header button, header a')].some((b) => /退出|Sign out/i.test(b.textContent || '')), null, { timeout: 15000 });
      const outBtn = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('#nav button, #nav a, header button, header a')].find((b) => /退出|Sign out/i.test(b.textContent || ''));
        if (!btn) return { found: false };
        const r = btn.getBoundingClientRect();
        return { found: true, w: r.width, h: r.height, text: btn.textContent.trim(), ok: r.width >= 24 && r.height >= 24 && r.height <= 48 };
      });
      acctResults.push({ w: w + 0.1, kind: 'assistant', scan: ascan, outBtn, ok: ascan.noHoriz && ascan.badCount === 0 && outBtn.found && outBtn.ok });
    }
    check('MOB-ACCOUNT-ASSISTANT-TOUCH', acctResults.every((r) => r.ok), acctResults);

    // ---------- 5. MOB-ASSISTANT-DRAWER（N-125）----------
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + '/assistant', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    await page.click('#m-sess');
    await page.waitForSelector('.side.open', { timeout: 10000 });
    await page.waitForSelector('body > .assistant-drawer-mask', { timeout: 10000 });
    const openState1 = await page.evaluate(() => ({ sideOpen: document.getElementById('side').classList.contains('open'), mask: !!document.querySelector('.assistant-drawer-mask'), expanded: document.getElementById('m-sess').getAttribute('aria-expanded') }));
    await shot('assistant-drawer-mask-390.png');
    await page.click('.assistant-drawer-mask');
    await page.waitForFunction(() => !document.getElementById('side').classList.contains('open') && !document.querySelector('.assistant-drawer-mask'), null, { timeout: 10000 });
    const closedState1 = await page.evaluate(() => ({ sideOpen: document.getElementById('side').classList.contains('open'), mask: !!document.querySelector('.assistant-drawer-mask'), expanded: document.getElementById('m-sess').getAttribute('aria-expanded') }));

    await page.click('#m-sess');
    await page.waitForFunction(() => document.getElementById('side').classList.contains('open'), null, { timeout: 5000 });
    await page.click('#m-pane');
    await page.waitForFunction(() => document.getElementById('pane').classList.contains('open'), null, { timeout: 5000 });
    const bothAfterRight = await page.evaluate(() => ({ sideOpen: document.getElementById('side').classList.contains('open'), paneOpen: document.getElementById('pane').classList.contains('open'), sExp: document.getElementById('m-sess').getAttribute('aria-expanded'), pExp: document.getElementById('m-pane').getAttribute('aria-expanded') }));
    await page.click('#m-sess');
    await page.waitForFunction(() => document.getElementById('side').classList.contains('open'), null, { timeout: 5000 });
    const bothAfterLeft = await page.evaluate(() => ({ sideOpen: document.getElementById('side').classList.contains('open'), paneOpen: document.getElementById('pane').classList.contains('open'), sExp: document.getElementById('m-sess').getAttribute('aria-expanded'), pExp: document.getElementById('m-pane').getAttribute('aria-expanded') }));
    await page.keyboard.press('Escape');
    const drawerOk = openState1.sideOpen && openState1.mask && openState1.expanded === 'true'
      && !closedState1.sideOpen && !closedState1.mask && closedState1.expanded === 'false'
      && !(bothAfterRight.sideOpen && bothAfterRight.paneOpen) && bothAfterRight.paneOpen && bothAfterRight.sExp === 'false' && bothAfterRight.pExp === 'true'
      && !(bothAfterLeft.sideOpen && bothAfterLeft.paneOpen) && bothAfterLeft.sideOpen && bothAfterLeft.sExp === 'true' && bothAfterLeft.pExp === 'false';
    check('MOB-ASSISTANT-DRAWER', drawerOk, { openState1, closedState1, bothAfterRight, bothAfterLeft });

    if (pageErrors.length) console.log('WARN pageErrors observed: ' + JSON.stringify(pageErrors.slice(0, 5)));
  } catch (e) {
    check('MOB-PROBE-FATAL', false, String(e?.stack || e).slice(0, 1500));
  } finally {
    try { if (ctx) await ctx.close(); } catch { /* ignore */ }
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    try { if (srv && srv.exitCode === null) { spawn('taskkill', ['/PID', String(srv.pid), '/T', '/F']); await sleep(500); try { process.kill(srv.pid); } catch {} } } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* ignore */ }
  }
  console.log(`SUMMARY pass=${pass} fail=${fail}${failedIds.length ? ' ids=' + failedIds.join(',') : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
