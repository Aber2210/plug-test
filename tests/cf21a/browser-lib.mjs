// Self-contained browser/mock helpers for confirm-21-a probes (no dependency on tests/ci/remain-lib.mjs,
// because BASE_REF snapshot does not contain tests/ci/remain-lib.mjs).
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
    process.env.MOOX_PW,
    path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'),
    'playwright-core',
  ].filter(Boolean);
  for (const c of candidates) {
    try { return requireFromHere(c); } catch { /* try next */ }
  }
  throw new Error('playwright-core not found');
}

export function resolveBrowserPath() {
  const cands = [
    process.env.MOOX_EDGE, process.env.MOOX_CHROME,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p)) return path.resolve(p); } catch { /* ignore */ } }
  const { chromium } = loadPlaywright();
  return chromium.executablePath();
}

export function freeUsage() {
  return {
    plan: 'free', planName: 'Free', status: 'active', periodEnd: 0,
    entitlements: {
      aiSummariesDaily: 100, devices: 5, syncTabs: false, syncReadlater: false,
      capacityBytes: 10485760, integrations: false,
    },
    features: { aiAssistant: true, cloudSync: false, integrations: false },
    usage: { aiUsedToday: 0, devicesActive: 1, bytesUsed: 0 },
    ai: { quota: 100, used: 0 }, tokens: 2, snapshots: { count: 0, bytes: 0 },
    aiSessions: { count: 0, bytes: 0 }, davBytes: 0, quotaBytes: 10485760,
    aiSessionsUsage: { count: 0, bytes: 0 },
    createdAt: Math.floor(Date.now() / 1000),
  };
}

export async function startMockServer() {
  const hits = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pn = u.pathname;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let j = {};
      try { j = body ? JSON.parse(body) : {}; } catch { j = {}; }
      hits.push({ method: req.method, path: pn, body: j });
      const send = (status, obj) => {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*',
        });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' });
        res.end(); return;
      }
      if (pn === '/api/v2/health') return send(200, { status: 'ok', version: 'cf21a-mock' });
      if (pn.endsWith('/sign-out')) return send(200, { success: true });
      if (pn.startsWith('/api/v2/auth/get-session')) return send(200, null);
      if (pn.startsWith('/api/v2/auth/list-sessions')) return send(200, []);
      if (pn === '/api/v2/me/usage' || pn.includes('/subscription')) {
        const u0 = freeUsage();
        return send(200, pn.includes('subscription') ? { ...u0, subscription: { plan: 'free', status: 'active' }, orders: [] } : u0);
      }
      if (pn === '/api/v2/plans') return send(200, { plans: { free: { name: 'Free' }, pro: { name: 'Pro' } }, paymentChannels: ['wechat'] });
      return send(200, { ok: true });
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', r); });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections?.();
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      try { server.close(); } catch { /* ignore */ }
    },
  };
}

export function stageExtension(destDir, mockBase, srcDir = ROOT) {
  fs.rmSync(destDir, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(destDir, { recursive: true });
  for (const f of fs.readdirSync(srcDir)) {
    const fp = path.join(srcDir, f);
    if (fs.statSync(fp).isFile() && (f === 'manifest.json' || f === 'service_worker.js' || f.endsWith('.html'))) {
      fs.copyFileSync(fp, path.join(destDir, f));
    }
  }
  for (const d of ['js', 'css', 'images', '_locales', 'client-core', 'shared']) {
    if (fs.existsSync(path.join(srcDir, d))) fs.cpSync(path.join(srcDir, d), path.join(destDir, d), { recursive: true });
  }
  fs.writeFileSync(path.join(destDir, 'config.json'), JSON.stringify({
    account: mockBase, ai: mockBase + '/v1', dav: mockBase + '/dav', home: mockBase, beta: true,
  }, null, 2));
  return destDir;
}

export async function launchExt({ mockBase, name = 'cf21a' }) {
  const { chromium } = loadPlaywright();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `moox-${name}-`));
  const extDir = path.join(tmp, 'ext');
  const profDir = path.join(tmp, 'profile');
  stageExtension(extDir, mockBase);
  fs.mkdirSync(profDir, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profDir, {
    executablePath: resolveBrowserPath(),
    headless: true,
    timeout: 90000,
    viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--disable-extensions'],
    acceptDownloads: true,
    args: [
      '--no-sandbox', '--no-proxy-server',
      `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--window-size=1280,900', '--no-first-run', '--no-default-browser-check',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    ],
  });
  await ctx.route(/^https?:\/\//, (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('http://localhost:')) return route.continue();
    return route.abort('internetdisconnected');
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 30000 });
  const extId = new URL(sw.url()).host;
  const appUrl = (hash = '') => `chrome-extension://${extId}/moox.html${hash}`;
  const close = async () => {
    try { await ctx.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  };
  return { ctx, extId, appUrl, close };
}
