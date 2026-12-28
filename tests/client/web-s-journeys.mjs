#!/usr/bin/env node
// 永久 Web S 阶段三强旅程探针（并入 test:all test:wsjourney）：
//   WS-OWNER-EXT     N-102 跨账号归属隔离：同 Profile localStorage 保留 A 脏副本换 B Cookie 登录、页内 online 换号、401 会话失效重登，
//                    A 未同步清单绝不推入 B 云端快照，localStorage 按 uid 隔离或隔离为 orphan。
//   WS-PWA-OFFLINE   N-115 PWA 离线壳：SW 接管并缓存 /app 后断网普通 page.goto('/app') 不 ERR_FAILED、无 respondWith 报错，
//                    登出清理 -html 私有运行时缓存桶（静态壳桶可保留），/sw.js 注入部署戳非 app-v1。
//   WS-AI-SSE-PARTIAL N-116 Web SSE 断流 partial：上游未发 [DONE] 断开与空闲挂起超时，partial 带中断提示入 s.messages，
//                    切会话再切回重绘后正文与中断标记仍在。
// 用法：node tests/client/web-s-journeys.mjs [repo-root]（需 server 已 build）
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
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

const mkSnap = (lists, readlater = []) => ({
  format: 'moox-sync/1', version: 0, exportedAt: new Date().toISOString(),
  lists, readlater, settings: { mxListTombstones: {}, mxRlTombstones: {} },
});

async function main() {
  if (!CHROME) throw new Error('未找到 Chromium');
  if (!fs.existsSync(DIST)) throw new Error('server/dist/index.js 未构建: ' + DIST);

  // Mock AI 上游（OpenAI 兼容 SSE）
  const cutText = 'S_WEB_PARTIAL_' + 'x'.repeat(50) + '_PARTIAL_TAIL_MARKER_';
  const hangText = 'HANGPARTIAL012345678'; // 20 字符
  let mockMode = 'cut';
  let mockHits = 0;
  const sseFrame = (txt) => `data: ${JSON.stringify({ id: 'mock-sse', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'mock-model', choices: [{ index: 0, delta: { content: txt }, finish_reason: null }] })}\n\n`;
  const mockSrv = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url || '').startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }
    if ((req.url || '').includes('/chat/completions')) {
      const parts = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        mockHits++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        if (mockMode === 'cut') {
          const chunks = [cutText.slice(0, 25), cutText.slice(25, 55), cutText.slice(55)];
          res.write(sseFrame(chunks[0]));
          setTimeout(() => { try { res.write(sseFrame(chunks[1])); } catch {} }, 40);
          setTimeout(() => { try { res.write(sseFrame(chunks[2])); } catch {} }, 80);
          // 不发送 data: [DONE]，直接结束响应流
          setTimeout(() => { try { res.end(); } catch {} }, 140);
        } else {
          // hang：发 20 字 partial 后挂起不结束不发新 chunk（等客户端空闲超时断开）
          res.write(sseFrame(hangText));
          res.socket?.on('error', () => {});
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockSrv.address().port}`;

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-ws-journeys-'));
  const dbPath = path.join(tmp, 'moox.db');
  let srv = null, srvLog = '', browser = null;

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
        MOOX_AUTH_SECRET: 'web-s-journeys-secret-0123456789abcdef0123456789',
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

    const mkUser = async (tag, role = 'user') => {
      const email = `wsj-${tag}-${Date.now()}-${Math.floor(Math.random() * 9999)}@moox.test`;
      const password = 'WsJourney123a';
      const sr = await httpJson(base, 'POST', '/api/v2/auth/sign-up/email', { body: { email, password, name: tag } });
      if (sr.status !== 200 || !sr.json?.user?.id) throw new Error('signup failed: ' + sr.status + ' ' + sr.text.slice(0, 200));
      const uid = sr.json.user.id;
      const db = new Database(dbPath);
      try {
        db.prepare('UPDATE user SET role = ?, email_verified = 1 WHERE id = ?').run(role, uid);
        const now = Date.now();
        db.prepare('INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan, period_end=excluded.period_end, updated_at=excluded.updated_at').run(uid, 'pro', now + 30 * 86400000, now, now);
      } finally { db.close(); }
      const li = await httpJson(base, 'POST', '/api/v2/auth/sign-in/email', { body: { email, password } });
      if (li.status !== 200 || !li.json?.token) throw new Error('sign-in failed: ' + li.status + ' ' + li.text.slice(0, 200));
      return { email, password, uid, token: li.json.token };
    };
    const readSnapRow = (uid) => {
      const db = new Database(dbPath, { readonly: true });
      try { return db.prepare('SELECT version, data FROM sync_snapshots WHERE user_id = ?').get(uid) || null; }
      finally { db.close(); }
    };

    browser = await chromium.launch({ executablePath: CHROME, headless: false, timeout: 90000, args: ['--no-first-run', '--no-default-browser-check'] });

    // ================= 1. WS-OWNER-EXT（N-102 跨账号归属） =================
    {
      let ctx = null, bLoginCtx = null, oCtx = null;
      try {
        const A = await mkUser('ownA'), B = await mkUser('ownB');
        const now = Date.now();
        const aList = { _id: 880001, title: 'A_CLOUD_INITIAL', tabs: [], urls: [], time: now, updatedAt: now };
        const bList = { _id: 880002, title: 'B_CLOUD_INITIAL', tabs: [], urls: [], time: now, updatedAt: now };
        const pA = await httpJson(base, 'POST', '/api/v2/sync?base_version=0', { token: A.token, body: mkSnap([aList]) });
        const pB = await httpJson(base, 'POST', '/api/v2/sync?base_version=0', { token: B.token, body: mkSnap([bList]) });

        ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
        const loginApi = async (c, u) => {
          const r = await c.request.post(base + '/api/v2/auth/sign-in/email', { data: { email: u.email, password: u.password } });
          if (r.status() !== 200) throw new Error('browser ctx login failed: ' + r.status());
        };
        await loginApi(ctx, A);
        let page = await ctx.newPage();
        await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
        const dirtyA = mkSnap([{ _id: 901, title: 'A_SECRET_UNSYNCED', tabs: [], urls: [], time: now, updatedAt: now }]);
        await page.evaluate(({ uid, snap }) => {
          localStorage.clear();
          localStorage.setItem('mxAppState:' + uid, JSON.stringify({ snap, version: 1, dirty: true, at: Date.now(), ownerId: uid }));
          // 同时放置旧全局 mxAppState 模拟历史残留
          localStorage.setItem('mxAppState', JSON.stringify({ snap, version: 1, dirty: true, at: Date.now(), ownerId: uid }));
        }, { uid: A.uid, snap: dirtyA });
        const aCookies = await ctx.cookies();

        bLoginCtx = await browser.newContext();
        await loginApi(bLoginCtx, B);
        const bCookies = await bLoginCtx.cookies();
        await bLoginCtx.close(); bLoginCtx = null;

        await page.close();

        // 同 Profile 换 B Cookie（clearCookies 清 Cookie 保留 localStorage）
        const syncPosts = [];
        let recordSync = false;
        ctx.on('request', (req) => {
          if (recordSync && req.method() === 'POST' && new URL(req.url()).pathname === '/api/v2/sync') syncPosts.push(req.postData() || '');
        });
        await ctx.clearCookies();
        await ctx.addCookies(bCookies);
        recordSync = true;
        page = await ctx.newPage();
        await page.goto(base + '/app', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#ap-tab-lists', { state: 'attached', timeout: 20000 });
        await page.waitForFunction(() => document.getElementById('ap-links')?.children.length > 0, null, { timeout: 20000 });
        await sleep(6000);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await sleep(3000);

        const lsB = await page.evaluate((uidB) => ({
          global: localStorage.getItem('mxAppState'),
          bCopy: localStorage.getItem('mxAppState:' + uidB),
          orphanKeys: Object.keys(localStorage).filter((k) => k.startsWith('mxAppState:orphan:')),
          orphanHasA: Object.keys(localStorage).filter((k) => k.startsWith('mxAppState:orphan:')).some((k) => (localStorage.getItem(k) || '').includes('A_SECRET_UNSYNCED')),
        }), B.uid);
        const lsAStill = await page.evaluate((uidA) => localStorage.getItem('mxAppState:' + uidA), A.uid);
        const bRow1 = readSnapRow(B.uid);

        // 页内 online 换号路径（不刷新页面先把 cookie 切回 A 登录 /app，再切 B cookie 触发 online revalidate）
        recordSync = false;
        await ctx.clearCookies();
        await ctx.addCookies(aCookies);
        await page.goto(base + '/app', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction((uidA) => localStorage.getItem('mxAppLastUid') === uidA && document.getElementById('ap-links')?.children.length > 0, A.uid, { timeout: 20000 });
        await sleep(1500);
        syncPosts.length = 0;
        await ctx.clearCookies();
        await ctx.addCookies(bCookies);
        recordSync = true;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await sleep(5000);
        const lsBAfterSwitch = await page.evaluate((uidB) => ({
          bCopy: localStorage.getItem('mxAppState:' + uidB),
          lastUid: localStorage.getItem('mxAppLastUid'),
        }), B.uid);

        // 会话失效（A cookie 失效后触发 401/boot 重登为 B）路径
        recordSync = false;
        await ctx.clearCookies();
        await ctx.addCookies(aCookies);
        await ctx.request.post(base + '/api/v2/auth/sign-out').catch(() => {}); // 吊销 A 会话（服务端 token 失效 → 401）
        syncPosts.length = 0;
        recordSync = true;
        await page.evaluate(() => window.dispatchEvent(new Event('online'))).catch(() => {});
        await sleep(2500);
        // 若页面已跳 /login 或仍在 /app，重新以 B 会话 Cookie 进入 /app
        await ctx.clearCookies();
        await ctx.addCookies(bCookies);
        await page.goto(base + '/app', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.getElementById('ap-links')?.children.length > 0, null, { timeout: 20000 });
        await sleep(4000);

        const bRowFinal = readSnapRow(B.uid);
        const allPostsClean = syncPosts.every((b) => !b.includes('A_SECRET_UNSYNCED'));
        const bCloudClean = !!bRow1 && bRow1.data.includes('B_CLOUD_INITIAL') && !bRow1.data.includes('A_SECRET_UNSYNCED') && bRow1.version === 1
          && !!bRowFinal && bRowFinal.data.includes('B_CLOUD_INITIAL') && !bRowFinal.data.includes('A_SECRET_UNSYNCED');
        // 精确核对 A 脏数据去向：仍在 mxAppState:<Auid> 或已被隔离进 mxAppState:orphan:* 内容中（去恒真放水项）
        const aQuarantined = Boolean(lsAStill && lsAStill.includes('A_SECRET_UNSYNCED'));
        const aPreserved = aQuarantined || Boolean(lsB.orphanHasA);
        const lsOk = lsB.global === null && (!lsB.bCopy || !lsB.bCopy.includes('A_SECRET_UNSYNCED')) && (!lsBAfterSwitch.bCopy || !lsBAfterSwitch.bCopy.includes('A_SECRET_UNSYNCED'));
        check('WS-OWNER-EXT', pA.status === 200 && pB.status === 200 && allPostsClean && bCloudClean && lsOk && aPreserved, {
          seedStatus: [pA.status, pB.status], allPostsClean, syncPostBodiesCount: syncPosts.length,
          bRow1: bRow1 ? { version: bRow1.version, hasB: bRow1.data.includes('B_CLOUD_INITIAL'), hasA: bRow1.data.includes('A_SECRET_UNSYNCED') } : null,
          bRowFinal: bRowFinal ? { version: bRowFinal.version, hasB: bRowFinal.data.includes('B_CLOUD_INITIAL'), hasA: bRowFinal.data.includes('A_SECRET_UNSYNCED') } : null,
          lsB, lsBAfterSwitch, aDirtyPreservedInAKey: aQuarantined, aPreserved,
        });
      } catch (e) {
        check('WS-OWNER-EXT', false, String(e?.stack || e).slice(0, 1200));
      } finally {
        for (const c of [ctx, bLoginCtx, oCtx]) { if (c) try { await c.close(); } catch {} }
      }
    }

    // ================= 2. WS-PWA-OFFLINE（N-115 离线壳） =================
    {
      let ctx = null;
      try {
        const U = await mkUser('pwa');
        ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'allow' });
        await ctx.request.post(base + '/api/v2/auth/sign-in/email', { data: { email: U.email, password: U.password } });
        const page = await ctx.newPage();
        const respondWithErrors = [];
        page.on('console', (m) => { if (m.type() === 'error' && /respondWith/i.test(m.text())) respondWithErrors.push(m.text()); });
        page.on('pageerror', (e) => { if (/respondWith/i.test(String(e?.message || e))) respondWithErrors.push(String(e?.message || e)); });

        const swRespText = await (await fetch(base + '/sw.js')).text();
        const stampMatch = swRespText.match(/const BUILD_STAMP = '([^']+)'/);
        const stampOk = !!stampMatch && stampMatch[1] !== '__MOOX_SW_VER__' && stampMatch[1].length > 0 && !swRespText.includes("'app-v1'") && !swRespText.includes('const VER = \'app-v1\'');

        await page.goto(base + '/app', { waitUntil: 'load', timeout: 30000 });
        await page.evaluate(async () => { await navigator.serviceWorker.ready; });
        for (let i = 0; i < 20 && !(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))); i++) await sleep(500);
        if (!(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)))) {
          await page.reload({ waitUntil: 'load' });
          await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 20000 });
        }
        await page.waitForFunction(async () => {
          const keys = await caches.keys();
          const appKeys = keys.filter((k) => k.startsWith('app-'));
          const htmlKey = appKeys.find((k) => k.endsWith('-html'));
          const shellHit = await caches.match('/web/offline.html');
          const htmlHit = htmlKey ? await (await caches.open(htmlKey)).match(location.origin + '/app') : null;
          return appKeys.length > 0 && Boolean(shellHit) && Boolean(htmlHit);
        }, null, { timeout: 30000 });
        const cacheInfo = await page.evaluate(async () => {
          const keys = await caches.keys();
          return { keys, controller: !!navigator.serviceWorker.controller };
        });

        // 断网普通 page.goto('/app')（不带 bypass-SW 参数）
        await ctx.setOffline(true);
        let navErr = '', status = 0;
        try {
          const resp = await page.goto(base + '/app', { waitUntil: 'domcontentloaded', timeout: 30000 });
          status = resp ? resp.status() : 0;
        } catch (e) { navErr = String(e?.message || e); }
        await page.waitForTimeout(2000);
        const offDom = await page.evaluate(() => ({
          url: location.href,
          hasTabs: !!document.getElementById('ap-tabs'),
          hasBanner: !!document.querySelector('[data-offline-banner]'),
          textHasOffline: /离线|offline/i.test(document.body ? document.body.innerText : ''),
        }));
        const offlineGotoOk = !navErr && !page.url().startsWith('chrome-error://') && offDom.url.startsWith(base) && (offDom.hasTabs || offDom.hasBanner || offDom.textHasOffline) && respondWithErrors.length === 0;

        // 恢复在线触发登出清理私有 -html 缓存桶
        await ctx.setOffline(false);
        await sleep(800);
        if (!offDom.hasTabs) await page.goto(base + '/app', { waitUntil: 'domcontentloaded' }).catch(() => {});
        await page.waitForSelector('#ap-signout', { state: 'attached', timeout: 20000 });
        await page.evaluate(() => document.getElementById('ap-signout').click());
        await page.waitForURL((u) => u.pathname === '/login' || u.pathname !== '/app', { timeout: 20000 }).catch(() => {});
        await sleep(1500);
        const keysAfterLogout = await page.evaluate(async () => caches.keys());
        const htmlBucketsLeft = keysAfterLogout.filter((k) => k.startsWith('app-') && k.endsWith('-html'));
        check('WS-PWA-OFFLINE', stampOk && cacheInfo.controller && offlineGotoOk && htmlBucketsLeft.length === 0, { stampOk, stamp: stampMatch ? stampMatch[1] : null, cacheInfo, offlineGotoOk, navErr, status, offDom, respondWithErrors, keysAfterLogout, htmlBucketsLeft });
      } catch (e) {
        check('WS-PWA-OFFLINE', false, String(e?.stack || e).slice(0, 1200));
      } finally {
        if (ctx) try { await ctx.close(); } catch {}
      }
    }

    // ================= 3. WS-AI-SSE-PARTIAL（N-116 Web 断流 partial） =================
    {
      let ctx = null;
      try {
        const admin = await mkUser('aiAdmin', 'admin');
        const user = await mkUser('aiUser');
        const cfg = await httpJson(base, 'POST', '/api/v2/admin/config', { token: admin.token, body: { aiUpstream: { base: mockBase + '/v1', key: 'mock-key' } } });
        if (cfg.status !== 200) throw new Error('admin aiUpstream config failed: ' + cfg.status + ' ' + cfg.text.slice(0, 200));

        ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
        await ctx.addInitScript(() => { try { window.__MOOX_AI_TEST_TIMEOUT_MS = 1500; } catch {} });
        await ctx.request.post(base + '/api/v2/auth/sign-in/email', { data: { email: user.email, password: user.password } });
        const page = await ctx.newPage();
        await page.goto(base + '/assistant', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#app:not([hidden])', { timeout: 20000 });
        await page.waitForSelector('#model option', { state: 'attached', timeout: 20000 });
        await page.waitForTimeout(500);

        const waitGenDone = (marker, timeoutMs) => page.waitForFunction((m) => {
          const s = document.getElementById('send');
          const log = document.getElementById('log');
          return s && !s.classList.contains('stop') && log && (log.innerText || '').includes(m);
        }, marker, { timeout: timeoutMs });

        // cut：发两/三段后无 [DONE] 断开
        mockMode = 'cut';
        await page.fill('#input', 'cut journey test question');
        await page.click('#send');
        await waitGenDone('S_WEB_PARTIAL_', 30000);
        await page.waitForFunction(() => !document.getElementById('send').classList.contains('stop'), null, { timeout: 20000 });
        await sleep(1400); // 等 saveSoon 落盘防抖完成
        const sid1 = await page.evaluate(() => document.querySelector('#sesslist .sess.on')?.dataset.id || '');
        const logCutBefore = await page.locator('#log').innerText();
        // 切到新会话再切回，触发 paintMsgs 从 s.messages 重绘
        await page.click('#new');
        await sleep(250);
        await page.click(`#sesslist .sess[data-id="${sid1}"]`);
        await sleep(300);
        const logCutAfter = await page.locator('#log').innerText();
        const hasInterrupt = (t) => /interrupted|回复中断|已保留已生成内容|Reply timed out|回复超时/.test(t);
        const cutOk = logCutBefore.includes(cutText) && hasInterrupt(logCutBefore) && logCutAfter.includes(cutText) && hasInterrupt(logCutAfter);

        // 服务端云端会话持久化确认 partial 已入 s.messages 上云（可选佐证）
        const cloudSess = await httpJson(base, 'GET', '/api/v2/ai/sessions?full=1', { token: user.token });
        const cloudHasPartial = Boolean(cloudSess.json && JSON.stringify(cloudSess.json).includes('_PARTIAL_TAIL_MARKER_'));

        // hang：发 20 字后挂起，1.5s 客户端空闲超时中断
        mockMode = 'hang';
        await page.click('#new');
        await sleep(250);
        await page.evaluate(() => { window.__MOOX_AI_TEST_TIMEOUT_MS = 1500; });
        const t0 = Date.now();
        await page.fill('#input', 'hang journey timeout question');
        await page.click('#send');
        await waitGenDone(hangText, 20000);
        await page.waitForFunction(() => !document.getElementById('send').classList.contains('stop'), null, { timeout: 15000 });
        const hangElapsed = Date.now() - t0;
        await sleep(1400);
        const sid2 = await page.evaluate(() => document.querySelector('#sesslist .sess.on')?.dataset.id || '');
        const logHangBefore = await page.locator('#log').innerText();
        // 切回 cut 会话再切回 hang 会话
        await page.click(`#sesslist .sess[data-id="${sid1}"]`);
        await sleep(250);
        await page.click(`#sesslist .sess[data-id="${sid2}"]`);
        await sleep(300);
        const logHangAfter = await page.locator('#log').innerText();
        const hangOk = hangElapsed < 10000 && logHangBefore.includes(hangText) && hasInterrupt(logHangBefore) && logHangAfter.includes(hangText) && hasInterrupt(logHangAfter);

        await httpJson(base, 'POST', '/api/v2/admin/config', { token: admin.token, body: { aiUpstream: { base: '', key: '' } } });
        check('WS-AI-SSE-PARTIAL', cutOk && hangOk && sid1 && sid2, { cfgOk: cfg.status === 200, cutOk, logCutAfterHasFull: logCutAfter.includes(cutText), cloudHasPartial, cutLen: cutText.length, hangOk, hangElapsed, hangTextLen: hangText.length, hangLogAfterTail: logHangAfter.slice(-220), sid1, sid2, mockHits });
      } catch (e) {
        check('WS-AI-SSE-PARTIAL', false, String(e?.stack || e).slice(0, 1200));
      } finally {
        if (ctx) try { await ctx.close(); } catch {}
      }
    }
  } catch (e) {
    console.error('FATAL journeys: ' + (e?.stack || e));
    fail++;
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    try {
      if (srv && srv.exitCode === null) {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill', ['/PID', String(srv.pid), '/T', '/F'], { stdio: 'ignore' });
          killer.on('error', () => { /* ignore cleanup spawn error */ });
        } else {
          try { srv.kill('SIGKILL'); } catch { /* ignore */ }
        }
        await sleep(500);
      }
    } catch { /* ignore */ }
    try { mockSrv.closeAllConnections?.(); mockSrv.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* ignore */ }
  }
  console.log(`SUMMARY pass=${pass} fail=${fail}${failedIds.length ? ' ids=' + failedIds.join(',') : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
