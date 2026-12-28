// Shared test helpers for S-REMAIN regression probes (runs on GitHub Actions or local runner).
// All temp profiles/DBs are created under os.tmpdir(), never inside repo; close() cleans sockets/procs/contexts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(LIB_DIR, '..', '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const requireFromHere = createRequire(import.meta.url);

export function loadPlaywright() {
  const candidates = [
    process.env.MOOX_PW, process.env.TPIR_PW,
    path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'),
    path.join(ROOT, 'node_modules', 'playwright-core'),
    'playwright-core',
  ].filter(Boolean);
  for (const c of candidates) {
    try { return requireFromHere(c); } catch { /* try next */ }
  }
  throw new Error('playwright-core not found (set MOOX_PW or install in .e2e-tools/node_modules/playwright-core)');
}

export function resolveBrowserPath() {
  const cands = [
    process.env.MOOX_EDGE, process.env.MOOX_CHROME, process.env.TPIR_CHROME,
    path.join(ROOT, '.chromium-e2e', '.cfte2e', 'chrome-win64', 'chrome.exe'),
    path.join(ROOT, '.chromium-e2e', 'chrome-win', 'chrome.exe'),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p)) return path.resolve(p); } catch { /* ignore */ } }
  try {
    const { chromium } = loadPlaywright();
    const ep = chromium.executablePath();
    if (ep && fs.existsSync(ep)) return ep;
  } catch { /* ignore */ }
  throw new Error('No Chromium/Edge executable found (set MOOX_EDGE or MOOX_CHROME)');
}

export function defaultHeadless() {
  if (process.env.MOOX_HEADLESS === '1') return true;
  if (process.env.MOOX_HEADLESS === '0') return false;
  return true;
}

export function makeTempDir(prefix = 'moox-remain-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return dir;
}

export function defaultUsage(plan = 'free') {
  const pro = plan !== 'free';
  return {
    plan, planName: pro ? 'Pro' : 'Free', status: 'active', periodEnd: pro ? Date.now() + 30 * 86400000 : 0,
    entitlements: {
      aiSummariesDaily: pro ? 1000 : 100, devices: pro ? 10 : 5,
      syncTabs: pro, syncReadlater: pro, capacityBytes: pro ? 104857600 : 10485760,
      integrations: pro,
    },
    features: { aiAssistant: true, cloudSync: pro, integrations: pro },
    usage: { aiUsedToday: 0, devicesActive: 1, bytesUsed: 0 },
    ai: { quota: pro ? 1000 : 100, used: 0 }, tokens: 2, snapshots: { count: 0, bytes: 0 },
    aiSessions: { count: 0, bytes: 0 }, davBytes: 0, quotaBytes: pro ? 104857600 : 10485760,
    serverVersion: 'remain-mock', createdAt: Math.floor(Date.now() / 1000),
  };
}

/** Local mock API server on 127.0.0.1 ephemeral port. opts.onRequest(req,res,body,ctx) can handle custom routes (return true if handled). */
export async function startMockServer(opts = {}) {
  const hits = [];
  const sockets = new Set();
  const sseClients = new Set();
  const state = { signOutStatus: opts.signOutStatus || 200, plan: opts.plan || 'free', ...(opts.state || {}) };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pn = u.pathname;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let j = {};
      try { j = body ? JSON.parse(body) : {}; } catch { j = {}; }
      hits.push({ method: req.method, path: pn, search: u.search, at: Date.now(), body: j, headers: req.headers });
      const send = (status, obj, headers = {}) => {
        res.writeHead(status, Object.assign({
          'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*',
        }, headers));
        res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
      };
      const ctxObj = { send, state, hits, u, body };
      if (opts.onRequest && opts.onRequest(req, res, body, ctxObj) === true) return;
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }); res.end(); return; }
      if (pn === '/api/v2/health') return send(200, { status: 'ok', version: '5.0.0-remain', mode: 'local', warnings: [] });
      if (pn.endsWith('/sign-out')) {
        if (state.signOutStatus === 'reset') { req.socket.destroy(); return; }
        if (state.signOutStatus !== 200) return send(state.signOutStatus, { error: { code: 'MOCK_SIGNOUT_FAIL', message: 'mock sign-out failure' }, message: 'mock sign-out failure' });
        return send(200, { success: true });
      }
      if (pn.startsWith('/api/v2/auth/get-session')) {
        const sess = opts.sessionFor ? opts.sessionFor(req, state) : state.session;
        return send(200, sess ? { user: sess.user || sess, session: { id: sess.sessionId || 'sess-mock' } } : null);
      }
      if (pn.startsWith('/api/v2/auth/list-sessions')) return send(200, []);
      if (pn === '/api/v2/me/usage' || pn.includes('/subscription')) {
        const u0 = defaultUsage(state.plan);
        return send(200, pn.includes('subscription') ? { ...u0, subscription: { plan: state.plan, status: 'active' }, orders: [] } : u0);
      }
      if (pn === '/api/v2/plans') return send(200, { plans: { free: { name: 'Free', price: { month: 0, year: 0 } }, pro: { name: 'Pro', price: { month: 1000, year: 10000 } } }, paymentChannels: ['wechat', 'alipay'] });
      if (pn.startsWith('/api/v2/ai/models')) return send(200, { object: 'list', data: [{ id: 'moox-lite', label: 'moox-lite', object: 'model' }], models: [{ id: 'moox-lite', label: 'moox-lite' }] });
      if (pn.startsWith('/api/v2/ai/sessions')) return send(200, req.method === 'GET' ? { sessions: [] } : { saved: true, version: 1 });
      if (pn === '/api/v2/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
        res.write(': ping\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (pn === '/api/v2/sync' && req.method === 'GET') return send(404, { error: { code: 'NO_SNAPSHOT', message: 'none' } });
      if (pn === '/api/v2/sync' && req.method === 'POST') return send(200, { version: 1, updated_at: Date.now() });
      if (pn.startsWith('/api/v2/orders')) return send(200, { orders: [], order: null });
      return send(200, { ok: true });
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', r); });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base, port, hits, state, sockets, server,
    async close() {
      for (const r of sseClients) { try { r.end(); } catch { /* ignore */ } }
      server.closeAllConnections?.();
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((r) => { try { server.close(() => r()); } catch { r(); } });
    },
  };
}

/** Copy extension files from ROOT (or override dir) into a clean external directory and write mock config.json. */
export function stageExtension(destDir, mockBase, { srcDir = ROOT, extraConfig = {} } = {}) {
  fs.rmSync(destDir, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(destDir, { recursive: true });
  for (const f of fs.readdirSync(srcDir)) {
    const fp = path.join(srcDir, f);
    if (fs.statSync(fp).isFile() && (f === 'manifest.json' || f === 'service_worker.js' || f.endsWith('.html'))) fs.copyFileSync(fp, path.join(destDir, f));
  }
  for (const d of ['js', 'css', 'images', '_locales', 'client-core', 'shared']) {
    if (fs.existsSync(path.join(srcDir, d))) fs.cpSync(path.join(srcDir, d), path.join(destDir, d), { recursive: true });
  }
  const cfg = {
    account: mockBase, ai: mockBase ? mockBase + '/v1' : '', dav: mockBase ? mockBase + '/dav' : '',
    home: mockBase || '', beta: true, ...extraConfig,
  };
  fs.writeFileSync(path.join(destDir, 'config.json'), JSON.stringify(cfg, null, 2));
  return destDir;
}

export async function launchExt({ mockBase = '', name = 'ext', headless = defaultHeadless(), extraArgs = [], seedFn = null, srcDir = ROOT, extraConfig = {} } = {}) {
  const { chromium } = loadPlaywright();
  const tmp = makeTempDir(`moox-${name}-`);
  const extDir = path.join(tmp, 'ext');
  const profDir = path.join(tmp, 'profile');
  stageExtension(extDir, mockBase, { srcDir, extraConfig });
  fs.mkdirSync(profDir, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profDir, {
    executablePath: resolveBrowserPath(),
    headless, timeout: 90000, viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--disable-extensions'],
    acceptDownloads: true,
    args: [
      '--no-sandbox', '--no-proxy-server',
      `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--window-size=1280,900', '--no-first-run', '--no-default-browser-check',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      ...extraArgs,
    ],
  });
  await ctx.route(/^https?:\/\//, (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('http://localhost:') || (mockBase && u.startsWith(mockBase))) return route.continue();
    return route.abort('internetdisconnected');
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 30000 });
  const extId = new URL(sw.url()).host;
  const appUrl = (hash = '') => `chrome-extension://${extId}/moox.html${hash}`;
  const close = async () => { try { await ctx.close(); } catch { /* ignore */ } try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ } };
  if (seedFn) await seedFn(ctx, extId, appUrl);
  return { ctx, sw, extId, appUrl, extDir, close };
}

const WEB_MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

/** Open /assistant using Playwright route.fulfill from disk (bypasses local WFP/AdGuard header injection) with exact CSP & API mocks. */
export async function openAssistantPage(browser, { loggedIn = false, csp = null, originBase = 'https://moox-assist.test', routes = {} } = {}) {
  const webRoot = path.join(ROOT, 'server', 'src', 'web');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const pageErrors = [];
  const consoleErrors = [];
  await context.addInitScript(() => {
    window.__unhandled = [];
    window.addEventListener('unhandledrejection', (e) => {
      window.__unhandled.push(String((e.reason && (e.reason.message || e.reason)) || 'rej'));
    });
  });
  const fulfillWebFile = async (route, filePath, extraHeaders = {}) => {
    const ext = path.extname(filePath).toLowerCase();
    const headers = { 'Content-Type': WEB_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store', ...extraHeaders };
    if (csp) headers['Content-Security-Policy'] = csp;
    await route.fulfill({ status: 200, headers, body: fs.readFileSync(filePath) });
  };
  await context.route('**/assistant*', (route) => fulfillWebFile(route, path.join(webRoot, 'assistant', 'index.html')));
  await context.route('**/web/**', (route) => {
    const u = new URL(route.request().url());
    const rel = decodeURIComponent(u.pathname.replace(/^\/web\//, ''));
    const fp = path.resolve(webRoot, rel);
    if (!fp.startsWith(webRoot) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) return route.fulfill({ status: 404, body: 'not found' });
    return fulfillWebFile(route, fp);
  });
  const jsonRoute = (status, body) => async (route) => route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
  await context.route('**/api/v2/auth/get-session', jsonRoute(200, loggedIn ? { user: { id: 'u-1', email: 'test@example.local', emailVerified: true, role: 'user' }, session: { id: 's-1' } } : null));
  await context.route('**/api/v2/me/usage', jsonRoute(200, defaultUsage('pro')));
  await context.route('**/api/v2/ai/models', jsonRoute(200, { object: 'list', data: [{ id: 'moox-lite', object: 'model' }], models: [{ id: 'moox-lite', label: 'moox-lite' }] }));
  await context.route(/\/api\/v2\/ai\/sessions/, async (route) => route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(route.request().method() === 'GET' ? { sessions: [] } : { saved: true, version: 1 }) }));
  for (const [pattern, handler] of Object.entries(routes)) {
    await context.route(pattern, handler);
  }
  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e || '')));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await page.goto(originBase + '/assistant', { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (loggedIn) await page.waitForFunction(() => document.getElementById('app') && !document.getElementById('app').hidden, { timeout: 20000 });
  else await page.waitForFunction(() => document.getElementById('auth') && !document.getElementById('auth').hidden, { timeout: 20000 });
  await sleep(300);
  return {
    context, page, pageErrors, consoleErrors,
    unhandled: () => page.evaluate(() => window.__unhandled || []),
    close: async () => { try { await context.close(); } catch { /* ignore */ } },
  };
}

export function emitResult(obj, pass, code) {
  const effectiveCode = pass ? 0 : (typeof code === 'number' && code > 0 ? code : 1);
  const payload = { ...obj, pass: Boolean(pass), rc: effectiveCode };
  const line = `REMAIN_RESULT ${JSON.stringify(payload)}`;
  console.log(line);
  if (process.env.REMAIN_RESULT_JSON) {
    try { fs.writeFileSync(process.env.REMAIN_RESULT_JSON, JSON.stringify(payload, null, 2) + '\n', 'utf8'); } catch { /* ignore */ }
  }
  process.exit(effectiveCode);
}

export function emitHarnessError(e) {
  const msg = String((e && (e.stack || e.message)) || e);
  console.error('REMAIN_HARNESS_ERROR', msg);
  emitResult({ error: msg.slice(0, 1200) }, false, 2);
}
