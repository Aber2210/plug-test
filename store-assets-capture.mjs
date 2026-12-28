// Capture real product screenshots on GitHub Actions windows-latest (Edge + real local server dist).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const reqSrv = createRequire(path.join(ROOT, 'server', 'package.json'));
const Database = reqSrv('better-sqlite3');
const pwRequire = createRequire(import.meta.url);
let chromium;
for (const p of [process.env.MOOX_PW, path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'), 'playwright-core'].filter(Boolean)) {
  try { chromium = pwRequire(p).chromium; break; } catch { /* next */ }
}
if (!chromium) throw new Error('playwright-core not found');
const EDGE = process.env.MOOX_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

const OUT = process.env.STORE_SHOT_OUT || path.join(ROOT, 'store-png-out');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const SRV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-store-srv-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const getFreePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

async function httpJson(base, m, p, { body, token } = {}) {
  const headers = { Origin: base };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method: m, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* ignore */ }
  return { status: r.status, json: j, text: t };
}

const port = await getFreePort();
const base = `http://127.0.0.1:${port}`;
const dbFile = path.join(SRV_DIR, 'm.db');
const env = {
  ...process.env, NODE_ENV: 'development', PORT: String(port), MOOX_HOST: '127.0.0.1', MOOX_MODE: 'local', MOOX_PAY_DRIVER: 'sandbox',
  MOOX_DB_PATH: dbFile, MOOX_AUTH_SECRET: 'store-assets-unit-test-secret-0123456789abcdef0123456789abcdef',
  MOOX_ALLOW_OUTBOX_MAIL: '1', MOOX_AUTO_APPROVE_SIGNUP: '1', MOOX_ORIGIN: base, MOOX_BASE_URL: base,
  MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000', MOOX_OTP_RESEND_COOLDOWN_SECONDS: '0',
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
};
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'dist', 'index.js')], { cwd: SRV_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
let srvLog = '';
srv.stdout.on('data', (d) => { srvLog = (srvLog + String(d)).slice(-20000); });
srv.stderr.on('data', (d) => { srvLog = (srvLog + String(d)).slice(-20000); });

let browser = null;
try {
  let up = false;
  for (let i = 0; i < 90; i++) {
    if (srv.exitCode !== null) throw new Error('server exited early: ' + srvLog.slice(-1500));
    try { const r = await fetch(base + '/api/v2/health', { signal: AbortSignal.timeout(2000) }); if (r.status === 200) { up = true; break; } } catch { /* retry */ }
    await sleep(500);
  }
  if (!up) throw new Error('server health timeout: ' + srvLog.slice(-1500));

  // Create verified Pro demo user
  const email = 'store.demo@example.test';
  const password = 'StoreDemo12345';
  await httpJson(base, 'POST', '/api/v2/auth/sign-up/email', { body: { email, password, name: 'Moox Demo' } });
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const outboxFile = path.join(SRV_DIR, 'outbox', `${day}.json`);
  let otp = null;
  for (let i = 0; i < 30 && !otp; i++) {
    if (fs.existsSync(outboxFile)) {
      const arr = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
      otp = arr.filter((e) => e.email === email).pop()?.otp || null;
    }
    if (!otp) await sleep(200);
  }
  await httpJson(base, 'POST', '/api/v2/auth/email-otp/verify-email', { body: { email, otp } });
  {
    const db = new Database(dbFile);
    try {
      db.prepare('UPDATE user SET email_verified = 1 WHERE email = ?').run(email);
      const u = db.prepare('SELECT id FROM "user" WHERE email = ?').get(email);
      const now = Date.now();
      db.prepare('INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan, period_end=excluded.period_end, updated_at=excluded.updated_at').run(u.id, 'pro', now + 30 * 86400000, now, now);
    } finally { db.close(); }
  }
  const li = await httpJson(base, 'POST', '/api/v2/auth/sign-in/email', { body: { email, password } });
  const token = li.json?.token || '';
  if (!token) throw new Error('no login token');

  const now = Date.now();
  const tabs1 = [
    { title: 'GitHub - moox / browser-tab-workspace', url: 'https://github.com/topics/tab-manager', favIconUrl: '' },
    { title: 'TypeScript 5.7 Release Notes - 新特性与实践', url: 'https://www.typescriptlang.org/docs/handbook/release-notes/overview.html', favIconUrl: '' },
    { title: 'MDN Web Docs: View Transitions API 深入指南', url: 'https://developer.mozilla.org/zh-CN/docs/Web/API/View_Transitions_API', favIconUrl: '' },
    { title: 'Chrome Extensions Documentation - Manifest V3 迁移清单', url: 'https://developer.chrome.com/docs/extensions/develop/migrate', favIconUrl: '' },
    { title: 'SQLite WAL 模式与高并发读写最佳实践', url: 'https://www.sqlite.org/wal.html', favIconUrl: '' },
  ];
  const tabs2 = [
    { title: '交互设计系统：触控热区与 Fitts 定律实践', url: 'https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html', favIconUrl: '' },
    { title: 'Design Engineering 周报 #148：AI 原生阅读体验', url: 'https://example.com/design-weekly-148', favIconUrl: '' },
    { title: '跨端同步冲突合并 LWW 与向量时钟取舍笔记', url: 'https://example.com/crdt-notes', favIconUrl: '' },
    { title: '2026 阅读效率工具横评：稍后读与知识沉淀', url: 'https://example.com/reading-tools-2026', favIconUrl: '' },
  ];
  const tabs3 = [
    { title: '团队 Roadmap Q1：离线优先与端到端同步排期', url: 'https://example.com/team-roadmap-q1', favIconUrl: '' },
    { title: '增长实验复盘：新用户首日激活漏斗分析', url: 'https://example.com/growth-review', favIconUrl: '' },
    { title: '竞品调研：标签页分组与稍后读信息流对比表', url: 'https://example.com/competitive-matrix', favIconUrl: '' },
  ];
  const lists = [
    { _id: 910001, title: '本周核心研发与技术文档', tabs: tabs1, urls: tabs1.map((t) => t.url), time: now - 3600_000, updatedAt: now - 1200_000, tags: ['研发', '核心'], lock: false, star: true },
    { _id: 910002, title: '产品与交互灵感收藏', tabs: tabs2, urls: tabs2.map((t) => t.url), time: now - 7200_000, updatedAt: now - 2400_000, tags: ['设计', '灵感'], lock: false, star: false },
    { _id: 910003, title: '团队规划与竞品调研（已锁定）', tabs: tabs3, urls: tabs3.map((t) => t.url), time: now - 10800_000, updatedAt: now - 3600_000, tags: ['团队'], lock: true, star: false },
  ];
  const readlater = [
    { id: 'rl-store-1', url: 'https://example.com/rl/offline-first', title: '离线优先架构实战：从冲突合并到弱网体验兜底', addedAt: now - 1800_000, updatedAt: now - 1800_000, readAt: 0, tags: ['架构', '离线'], note: '重点看幂等与合并章节', aiSummary: '离线优先的关键不在缓存大小，而在可解释的冲突合并、可恢复写入与状态透明。' },
    { id: 'rl-store-2', url: 'https://example.com/rl/tab-cognitive', title: '标签页过载的认知成本：为什么清单化比堆叠更有效', addedAt: now - 3600_000, updatedAt: now - 3600_000, readAt: 0, tags: ['效率', '阅读'], note: '', aiSummary: '把「待看」从浏览器标签栏移入结构化清单，可显著降低工作记忆负担。' },
    { id: 'rl-store-3', url: 'https://example.com/rl/ai-summary', title: '长文 AI 摘要的可信度边界：如何让摘要可追溯原文', addedAt: now - 5400_000, updatedAt: now - 5400_000, readAt: now - 3000_000, tags: ['AI', '已读'], note: '已读归档', aiSummary: '' },
    { id: 'rl-store-4', url: 'https://example.com/rl/pwa-localfirst', title: 'Local-first 软件的七个习惯与浏览器本地存储选型', addedAt: now - 7200_000, updatedAt: now - 7200_000, readAt: 0, tags: ['存储'], note: '', aiSummary: '' },
  ];
  const push = await httpJson(base, 'POST', '/api/v2/sync?base_version=0', {
    token,
    body: { format: 'moox-sync/1', version: 0, exportedAt: new Date().toISOString(), lists, readlater, settings: { mxListTombstones: {}, mxRlTombstones: {} } },
  });
  if (push.status !== 200) throw new Error('sync push failed: ' + push.status + ' ' + push.text.slice(0, 300));

  browser = await chromium.launch({
    executablePath: EDGE, headless: true, timeout: 90000,
    args: ['--no-sandbox', '--no-proxy-server', '--no-first-run', '--no-default-browser-check'],
  });

  const shots = [];
  async function takeDesktop(context, url, name, readyFn, beforeShot) {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (readyFn) await readyFn(page);
    await sleep(800);
    if (beforeShot) await beforeShot(page);
    const bodyLen = await page.evaluate(() => (document.body?.innerText || '').trim().length);
    if (bodyLen < 80) throw new Error(`${name} body text too short (${bodyLen}) - looks blank`);
    const p = path.join(OUT, name);
    await page.screenshot({ path: p });
    const sz = fs.statSync(p).size;
    if (sz < 20000) throw new Error(`${name} screenshot too small (${sz}B)`);
    console.log(`STORE_SHOT_OK ${name} bytes=${sz} textLen=${bodyLen}`);
    shots.push({ file: name, bytes: sz, textLen: bodyLen });
    await page.close();
  }

  // Desktop Pro user context with session cookie via API request
  const ctxPro = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', serviceWorkers: 'block' });
  await ctxPro.addInitScript(() => { try { localStorage.setItem('mxLang', 'zh'); localStorage.setItem('mxLocale', 'zh'); } catch { /* ignore */ } });
  const rLogin = await ctxPro.request.post(base + '/api/v2/auth/sign-in/email', { data: { email, password } });
  if (!rLogin.ok()) throw new Error('context session login failed: ' + rLogin.status());

  await takeDesktop(ctxPro, base + '/app', '01-web-app-lists-1280x800.png', async (p) => {
    await p.waitForSelector('.mx-webcard', { state: 'visible', timeout: 20000 });
  });
  await takeDesktop(ctxPro, base + '/app', '02-web-app-readlater-1280x800.png', async (p) => {
    await p.waitForSelector('#ap-tab-rl', { state: 'visible', timeout: 20000 });
    await p.click('#ap-tab-rl');
    await p.waitForTimeout(600);
  });
  await takeDesktop(ctxPro, base + '/account', '03-web-account-1280x800.png', async (p) => {
    await p.waitForSelector('.acct-email', { state: 'visible', timeout: 20000 });
  });
  await takeDesktop(ctxPro, base + '/assistant', '04-web-assistant-1280x800.png', async (p) => {
    await p.route('**/api/v2/ai/chat/completions', async (route) => {
      const text = '## 本周研发与阅读重点整理\n\n根据你的清单与稍后读条目，核心方向有三点：\n\n1. **跨端同步可靠性**：围绕乐观锁版本、墓碑抑制与冲突合并保障数据一致性；\n2. **阅读体验闭环**：离线缓存正文与关闭返回栏让弱网阅读更稳定；\n3. **本地隐私保护**：敏感凭据加密存储在本机，云端同步仅传输必要数据。\n\n> 建议优先处理本周核心研发清单中的 API 与 View Transitions 文档。';
      const sse = `data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', created: 1, model: 'moox-lite', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', created: 1, model: 'moox-lite', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
      await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }, body: sse });
    });
    await p.waitForSelector('#input', { state: 'visible', timeout: 20000 });
    await p.fill('#input', '帮我整理本周研发与阅读清单里的重点方向');
    await p.click('#send');
    await p.waitForFunction(() => (document.getElementById('log')?.innerText || '').includes('跨端同步可靠性'), null, { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(800);
  });
  await ctxPro.close();

  const ctxAnon = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', serviceWorkers: 'block' });
  await ctxAnon.addInitScript(() => { try { localStorage.setItem('mxLang', 'zh'); } catch { /* ignore */ } });
  await takeDesktop(ctxAnon, base + '/login', '05-web-login-1280x800.png', async (p) => {
    await p.waitForSelector('#lg-email', { state: 'visible', timeout: 20000 });
  });
  await ctxAnon.close();

  // Mobile responsive shots (390x844)
  const ctxMob = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', serviceWorkers: 'block' });
  await ctxMob.addInitScript(() => { try { localStorage.setItem('mxLang', 'zh'); } catch { /* ignore */ } });
  await ctxMob.request.post(base + '/api/v2/auth/sign-in/email', { data: { email, password } });
  {
    const page = await ctxMob.newPage();
    await page.goto(base + '/app', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => { const a=document.getElementById('view-rl'); const b=document.getElementById('view-lists'); return (a && getComputedStyle(a).display !== 'none') || (b && getComputedStyle(b).display !== 'none'); }, null, { timeout: 20000 });
    await sleep(700);
    const p = path.join(OUT, '06-web-app-mobile-390x844.png');
    await page.screenshot({ path: p });
    console.log(`STORE_SHOT_OK 06-web-app-mobile-390x844.png bytes=${fs.statSync(p).size}`);
    shots.push({ file: '06-web-app-mobile-390x844.png', bytes: fs.statSync(p).size });
    await page.close();
  }
  await ctxMob.close();

  fs.writeFileSync(path.join(OUT, 'screenshots-manifest.json'), JSON.stringify({ sourceBase: base, shotCount: shots.length, shots }, null, 2) + '\n', 'utf8');
  console.log(`STORE_CAPTURE_SUMMARY ok=true count=${shots.length} dir=${OUT}`);
} catch (e) {
  console.error('STORE_CAPTURE_ERROR', e && (e.stack || e.message) || e);
  process.exitCode = 1;
} finally {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  try { srv.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(500);
  if (srv.exitCode === null) { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
}
