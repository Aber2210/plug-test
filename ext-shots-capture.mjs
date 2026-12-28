// Capture extension UI store screenshots (moox.html home / readlater / options) on GitHub Actions Edge.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const pwRequire = createRequire(import.meta.url);
let chromium;
for (const p of [process.env.MOOX_PW, path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'), 'playwright-core'].filter(Boolean)) {
  try { chromium = pwRequire(p).chromium; break; } catch { /* next */ }
}
if (!chromium) throw new Error('playwright-core missing');
const EDGE = process.env.MOOX_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const OUT = process.env.EXT_SHOT_OUT || path.join(ROOT, 'ext-png-out');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Local mock API for extension background calls (pro usage, logged out for local-first core or simple session)
const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const body = (obj, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
    res.end(JSON.stringify(obj));
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }); res.end(); return; }
  if (u.pathname === '/api/v2/health') return body({ status: 'ok', mode: 'local' });
  if (u.pathname.includes('/auth/get-session')) return body({ user: { id: 'u-store', email: 'alex@moox-demo.example', role: 'user', emailVerified: true }, session: { id: 'sess-store' } });
  if (u.pathname.includes('/me/usage')) return body({ plan: 'pro', planName: 'Pro', status: 'active', periodEnd: Date.now() + 25 * 86400000, createdAt: Date.now() - 90 * 86400000, entitlements: { aiSummariesDaily: 1000, syncTabs: true, syncReadlater: true }, usage: { aiUsedToday: 12 }, ai: { quota: 1000, used: 12 } });
  if (u.pathname.includes('/auth/list-sessions')) return body([{ id: 's-cur', current: true, ipAddress: '192.168.1.10', userAgent: 'Edge on Windows', createdAt: new Date().toISOString() }]);
  if (u.pathname.includes('/auth/get-alerts')) return body([]);
  if (u.pathname === '/api/v2/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' }); res.write(': ping\n\n'); return; }
  return body({ ok: true, sessions: [], items: [], lists: [] });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${server.address().port}`;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-ext-store-'));
const extDir = path.join(TMP, 'ext');
fs.mkdirSync(extDir, { recursive: true });
for (const f of fs.readdirSync(ROOT)) {
  const fp = path.join(ROOT, f);
  if (fs.statSync(fp).isFile() && (f === 'manifest.json' || f === 'service_worker.js' || f.endsWith('.html'))) fs.copyFileSync(fp, path.join(extDir, f));
}
for (const d of ['js', 'css', 'images', '_locales', 'client-core', 'shared']) {
  if (fs.existsSync(path.join(ROOT, d))) fs.cpSync(path.join(ROOT, d), path.join(extDir, d), { recursive: true });
}
fs.writeFileSync(path.join(extDir, 'config.json'), JSON.stringify({ account: mockBase, ai: mockBase + '/v1', dav: mockBase + '/dav', home: mockBase, beta: true }));

let ctx = null;
const shots = [];
try {
  ctx = await chromium.launchPersistentContext(path.join(TMP, 'profile'), {
    executablePath: EDGE, headless: false, timeout: 90000, viewport: { width: 1280, height: 800 },
    ignoreDefaultArgs: ['--disable-extensions'], locale: 'zh-CN',
    args: ['--no-sandbox', '--no-proxy-server', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch', '--window-size=1280,800', '--no-first-run', '--no-default-browser-check'],
  });
  await ctx.route(/^https?:\/\//, (route) => {
    const u = route.request().url();
    if (u.startsWith(mockBase) || u.startsWith('http://127.0.0.1:')) return route.continue();
    return route.abort('internetdisconnected');
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 30000 });
  const extId = new URL(sw.url()).host;

  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`chrome-extension://${extId}/moox.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(1500);

  // Seed rich local lists directly into product IndexedDB `moox` `lists` store (same contract as tests/e2e-smoke.ps1)
  const seeded = await page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('moox', 1);
      r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('lists')) { const s = d.createObjectStore('lists', { keyPath: '_id' }); try { s.createIndex('urls', 'urls', { multiEntry: true }); s.createIndex('tags', 'tags', { multiEntry: true }); } catch {} } };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const mk = (t, u) => ({ url: u, title: t, favIconUrl: '', pinned: false, muted: false });
    const now = Date.now();
    const lists = [
      { _id: 910001, title: '本周研发与技术文档', tabs: [mk('TypeScript 5.7 新特性与迁移笔记', 'https://www.typescriptlang.org/docs'), mk('MDN：View Transitions 路由切换实战', 'https://developer.mozilla.org/zh-CN/docs/Web/API/View_Transitions_API'), mk('GitHub - browser extension patterns', 'https://github.com/topics/chrome-extension'), mk('SQLite WAL 并发写入原理', 'https://www.sqlite.org/wal.html'), mk('Chrome MV3 扩展性能优化指南', 'https://developer.chrome.com/docs/extensions/develop/concepts/performance')], urls: ['https://www.typescriptlang.org/docs', 'https://developer.mozilla.org/zh-CN/docs/Web/API/View_Transitions_API', 'https://github.com/topics/chrome-extension', 'https://www.sqlite.org/wal.html', 'https://developer.chrome.com/docs/extensions/develop/concepts/performance'], tags: ['研发', '重点'], time: now - 3600000, updatedAt: now - 600000, lock: false, star: true },
      { _id: 910002, title: '产品交互与设计参考', tabs: [mk('WCAG 2.2 Target Size Minimum 触控目标规范', 'https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html'), mk('Fitts 定律在工具栏设计中的应用', 'https://example.com/fitts-toolbar'), mk('Bento Grid 布局的克制美学', 'https://example.com/bento-ui'), mk('阅读器排版：行长、字号与呼吸感', 'https://example.com/reader-typography')], urls: ['https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html', 'https://example.com/fitts-toolbar', 'https://example.com/bento-ui', 'https://example.com/reader-typography'], tags: ['设计', '灵感'], time: now - 7200000, updatedAt: now - 3600000, lock: false, star: false },
      { _id: 910003, title: '团队 Q1 规划与竞品调研', tabs: [mk('Q1 离线优先路线图评审纪要', 'https://example.com/q1-roadmap'), mk('同步冲突合并策略对比：LWW vs CRDT', 'https://example.com/sync-strategies'), mk('主流稍后读产品交互横向评测', 'https://example.com/readlater-review')], urls: ['https://example.com/q1-roadmap', 'https://example.com/sync-strategies', 'https://example.com/readlater-review'], tags: ['团队'], time: now - 9000000, updatedAt: now - 7200000, lock: true, star: false },
      { _id: 910004, title: '周末深度阅读待整理', tabs: [mk('Local-first 软件的长期主义', 'https://example.com/local-first-longterm'), mk('为什么浏览器标签管理值得重新设计', 'https://example.com/rethink-tabs')], urls: ['https://example.com/local-first-longterm', 'https://example.com/rethink-tabs'], tags: ['阅读'], time: now - 10000000, updatedAt: now - 8000000, lock: false, star: false },
    ];
    for (const l of lists) await new Promise((res, rej) => { const tx = db.transaction('lists', 'readwrite'); tx.objectStore('lists').put(l); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
    return lists.length;
  });
  // Add readlater items via real extension message bus
  await page.evaluate(async () => {
    const c = await import(chrome.runtime.getURL('js/common.js'));
    const items = [
      { url: 'https://example.com/rl/offline-arch', title: '离线优先架构：冲突合并不是缓存的同义词' },
      { url: 'https://example.com/rl/fitts-mobile', title: '移动端触控热区 ≥40px：被低估的可用性红利' },
      { url: 'https://example.com/rl/ai-trust', title: '长文 AI 摘要如何避免“听起来很对”的失真' },
    ];
    for (const it of items) {
      try { await c.sendMsg('readlater.add', { url: it.url, title: it.title }); } catch {}
    }
  });
  await sleep(400);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.mx-content .mx-card', { state: 'visible', timeout: 20000 });
  await sleep(800);
  {
    const p = path.join(OUT, 'ext-01-home-lists-1280x800.png');
    await page.screenshot({ path: p });
    shots.push({ file: path.basename(p), bytes: fs.statSync(p).size });
    console.log(`EXT_SHOT_OK ${path.basename(p)} bytes=${fs.statSync(p).size}`);
  }

  // Readlater view inside moox.html (SPA hash route #/readlater or dedicated readlater.html? Check both - try moox.html#/readlater first)
  await page.goto(`chrome-extension://${extId}/moox.html#/readlater`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(1500);
  {
    const txt = await page.evaluate(() => (document.body?.innerText || ''));
    if (!txt.includes('离线优先') && !txt.includes('稍后') && txt.length < 100) throw new Error('readlater view too empty: ' + txt.slice(0, 200));
    const p = path.join(OUT, 'ext-02-readlater-1280x800.png');
    await page.screenshot({ path: p });
    shots.push({ file: path.basename(p), bytes: fs.statSync(p).size });
    console.log(`EXT_SHOT_OK ${path.basename(p)} bytes=${fs.statSync(p).size}`);
  }

  // Settings options page
  await page.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('.mx-settings, section.kt-panel, .kt-tab', { state: 'visible', timeout: 20000 });
  await sleep(1000);
  {
    const p = path.join(OUT, 'ext-03-options-1280x800.png');
    await page.screenshot({ path: p });
    shots.push({ file: path.basename(p), bytes: fs.statSync(p).size });
    console.log(`EXT_SHOT_OK ${path.basename(p)} bytes=${fs.statSync(p).size}`);
  }

  fs.writeFileSync(path.join(OUT, 'ext-shots-manifest.json'), JSON.stringify({ seededLists: seeded, shots }, null, 2), 'utf8');
  console.log('EXT_SHOT_SUMMARY ok=true count=' + shots.length);
} catch (e) {
  console.error('EXT_SHOT_ERROR', e && (e.stack || e.message) || e);
  process.exitCode = 1;
} finally {
  if (ctx) { try { await ctx.close(); } catch {} }
  server.closeAllConnections?.();
  try { server.close(); } catch {}
}
