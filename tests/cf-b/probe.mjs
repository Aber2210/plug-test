// Independent non-fixer confirmation probes for seat confirm-rem-b.
// Runs ONLY on GitHub Actions (windows-latest + Microsoft Edge). Own assertions written from scratch.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const ROOT = process.cwd();
const requireFromHere = createRequire(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadPlaywright() {
  const candidates = [
    process.env.MOOX_PW, process.env.TPIR_PW,
    path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'),
    path.join(ROOT, 'node_modules', 'playwright-core'),
    'playwright-core',
  ].filter(Boolean);
  for (const c of candidates) {
    try { return requireFromHere(c); } catch { /* try next */ }
  }
  throw new Error('playwright-core not found');
}

function resolveBrowserPath() {
  for (const p of [process.env.MOOX_EDGE, process.env.MOOX_CHROME, process.env.TPIR_CHROME,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Edge/Chrome executable not found');
}

function defaultUsage() {
  return {
    plan: 'free', planName: 'Free', status: 'active', periodEnd: 0,
    entitlements: { aiSummariesDaily: 100, devices: 5, syncTabs: false, syncReadlater: false, capacityBytes: 10485760, integrations: false },
    features: { aiAssistant: true, cloudSync: false, integrations: false },
    usage: { aiUsedToday: 0, devicesActive: 0, bytesUsed: 0 }, ai: { quota: 100, used: 0 },
  };
}

async function startMockServer(opts = {}) {
  const hits = [];
  const sockets = new Set();
  const sseClients = new Set();
  const state = { session: null, ...(opts.state || {}) };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pn = u.pathname;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push({ method: req.method, path: pn, at: Date.now(), body: body.slice(0, 500) });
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
      if (pn === '/api/v2/health') return send(200, { status: 'ok', version: '5.0.0-confirm-b', mode: 'local' });
      if (pn.endsWith('/sign-out')) return send(200, { success: true });
      if (pn.startsWith('/api/v2/auth/get-session')) return send(200, null);
      if (pn.startsWith('/api/v2/auth/list-sessions')) return send(200, []);
      if (pn === '/api/v2/me/usage' || pn.includes('/subscription')) return send(200, defaultUsage());
      if (pn === '/api/v2/plans') return send(200, { plans: { free: { name: 'Free' } }, paymentChannels: ['wechat'] });
      if (pn.startsWith('/api/v2/ai/models')) return send(200, { object: 'list', data: [{ id: 'moox-lite' }] });
      if (pn === '/api/v2/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
        res.write(': ping\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (pn === '/api/v2/sync' && req.method === 'GET') return send(404, { error: { code: 'NO_SNAPSHOT', message: 'none' } });
      if (pn === '/api/v2/sync' && req.method === 'POST') return send(200, { version: 1, updated_at: Date.now() });
      return send(200, { ok: true });
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, hits, state,
    async close() {
      for (const r of sseClients) { try { r.end(); } catch { /* ignore */ } }
      server.closeAllConnections?.();
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((r) => { try { server.close(() => r()); } catch { r(); } });
    },
  };
}

function stageExtension(destDir, mockBase) {
  fs.rmSync(destDir, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(destDir, { recursive: true });
  for (const f of fs.readdirSync(ROOT)) {
    const fp = path.join(ROOT, f);
    if (fs.statSync(fp).isFile() && (f === 'manifest.json' || f === 'service_worker.js' || f.endsWith('.html'))) {
      fs.copyFileSync(fp, path.join(destDir, f));
    }
  }
  for (const d of ['js', 'css', 'images', '_locales', 'client-core', 'shared']) {
    if (fs.existsSync(path.join(ROOT, d))) fs.cpSync(path.join(ROOT, d), path.join(destDir, d), { recursive: true });
  }
  fs.writeFileSync(path.join(destDir, 'config.json'), JSON.stringify({
    account: mockBase, ai: mockBase + '/v1', dav: mockBase + '/dav', home: mockBase, beta: true,
  }, null, 2), 'utf8');
}

async function launchExt({ mockBase, name = 'confb' }) {
  const { chromium } = loadPlaywright();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `moox-${name}-`));
  const extDir = path.join(tmp, 'ext');
  const profDir = path.join(tmp, 'profile');
  stageExtension(extDir, mockBase);
  fs.mkdirSync(profDir, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profDir, {
    executablePath: resolveBrowserPath(), headless: false, timeout: 90000,
    viewport: { width: 1280, height: 900 }, ignoreDefaultArgs: ['--disable-extensions'],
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
  const close = async () => {
    try { await ctx.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  };
  return { ctx, sw, extId, extDir, close };
}

const LEDGERS = ['A-201', 'A-213', 'A-212', 'A-215', 'A-202', 'A-214', 'A-210'];

async function captureItem(ledgerId, fn) {
  try {
    const out = await fn();
    const pass = Boolean(out.pass);
    return {
      ledgerId, pass, rc: pass ? 0 : 1, harnessError: false,
      checks: out.checks || {}, metrics: out.metrics || {}, method: out.method || '',
    };
  } catch (e) {
    return {
      ledgerId, pass: false, rc: 1, harnessError: true,
      error: String((e && (e.stack || e.message)) || e).slice(0, 1500),
      checks: {}, metrics: {}, method: 'exception',
    };
  }
}

export async function runAll() {
  const server = await startMockServer({
    onRequest(req, res, body, ctx) {
      const pn = ctx.u.pathname;
      if (pn.includes('/sign-in/email-otp')) {
        let email = '';
        try { email = String(JSON.parse(body || '{}').email || ''); } catch { /* ignore */ }
        if (email.startsWith('drop@')) {
          req.socket.destroy();
          return true;
        }
        ctx.send(400, { code: 'INVALID_OTP', message: 'cb-b-invalid-otp-101' });
        return true;
      }
      return false;
    },
  });

  let ext = null;
  const itemsById = {};
  try {
    ext = await launchExt({ mockBase: server.base, name: 'confb' });
    const { ctx, extId, extDir } = ext;
    await ctx.addInitScript(() => {
      window.__unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const r = ev.reason;
        window.__unhandled.push(String((r && (r.message || r)) || 'unknown-rejection'));
      });
    });
    ctx.on('console', () => {});

    const pageA = await ctx.newPage();
    const msgsA = [];
    pageA.on('console', (m) => msgsA.push({ type: m.type(), text: m.text() }));
    await pageA.goto(`chrome-extension://${extId}/legal.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(300);

    // ---------- A-213: readlater.markRead / update String id normalization over real SW messaging ----------
    itemsById['A-213'] = await captureItem('A-213', async () => {
      const m = await pageA.evaluate(async () => {
        const seed = [
          { id: 42001, title: 'num42001', url: 'https://ex.test/n1', readAt: 0, addedAt: 1, updatedAt: 1, tags: [], note: '' },
          { id: 778899, title: 'num778899', url: 'https://ex.test/n2', readAt: 0, addedAt: 1, updatedAt: 1, tags: [], note: '' },
          { id: '9911', title: 'str9911', url: 'https://ex.test/s1', readAt: 0, addedAt: 1, updatedAt: 1, tags: [], note: '' },
          { id: 555001, title: 'bystander', url: 'https://ex.test/b1', readAt: 12345, addedAt: 1, updatedAt: 1, tags: ['keep'], note: 'keep' },
        ];
        await chrome.storage.local.set({ readlater: seed });
        const cm = await import(chrome.runtime.getURL('js/common.js'));
        const stored = async () => (await chrome.storage.local.get('readlater')).readlater || [];
        const findId = (arr, id) => (arr || []).find((x) => x.id === id);

        const rMr1 = await cm.sendMsg('readlater.markRead', { id: '42001', read: true });
        const sMr1 = await stored();

        const rMr2 = await cm.sendMsg('readlater.markRead', { id: 42001, read: false });
        const sMr2 = await stored();

        const rUp1 = await cm.sendMsg('readlater.update', { id: '778899', note: 'cb-独立备注-ok', tags: ['  tagA  ', 'tagB', ''] });
        const sUp1 = await stored();

        const rUp2 = await cm.sendMsg('readlater.update', { id: 9911, order: 7, groupId: 'g-cb' });
        const sUp2 = await stored();

        const rUnknown = await cm.sendMsg('readlater.update', { id: 'cb-no-such-id', note: 'x' });
        const sEnd = await stored();
        return {
          mr1: { hasErr: !!(rMr1 && rMr1.errcode), readAt: (findId(sMr1, 42001) || {}).readAt, otherReadAt: (findId(sMr1, 555001) || {}).readAt, bystanderReadAt: (findId(sMr1, 778899) || {}).readAt },
          mr2: { readAt: (findId(sMr2, 42001) || {}).readAt },
          up1: { errcode: (rUp1 || {}).errcode || 0, errmsg: (rUp1 || {}).errmsg || '', note: (findId(sUp1, 778899) || {}).note, tags: (findId(sUp1, 778899) || {}).tags },
          up2: { errcode: (rUp2 || {}).errcode || 0, order: (findId(sUp2, '9911') || {}).order, groupId: (findId(sUp2, '9911') || {}).groupId },
          unknown: { errcode: (rUnknown || {}).errcode || 0, errmsg: (rUnknown || {}).errmsg || '', countEnd: sEnd.length },
          mr2Raw: rMr2 && rMr2.errcode ? rMr2 : null,
        };
      });
      const checks = {
        strIdMarksNumStored: m.mr1.readAt > 0 && !m.mr1.hasErr,
        bystandersUntouchedOnMark: m.mr1.otherReadAt === 12345 && m.mr1.bystanderReadAt === 0,
        numIdUnmarksAfterStrMark: m.mr2.readAt === 0,
        strIdUpdatesNumStored: m.up1.errcode === 0 && m.up1.note === 'cb-独立备注-ok' && JSON.stringify(m.up1.tags) === JSON.stringify(['tagA', 'tagB']),
        numIdUpdatesStrStored: m.up2.errcode === 0 && m.up2.order === 7 && m.up2.groupId === 'g-cb',
        unknownIdStillNotFound: m.unknown.errcode !== 0 && m.unknown.errmsg.length > 0 && m.unknown.countEnd === 4,
      };
      return { pass: Object.values(checks).every(Boolean), checks, metrics: m, method: 'real chrome.runtime.sendMessage to SW readlater handlers on seeded chrome.storage.local' };
    });

    // ---------- A-201: openMainPage never focuses incognito page via real mx-open contextMenus handler ----------
    itemsById['A-201'] = await captureItem('A-201', async () => {
      const m = await pageA.evaluate(async () => {
        const mainUrl = chrome.runtime.getURL('moox.html');
        const cmListeners = [];
        const cmObj = chrome.contextMenus && chrome.contextMenus.onClicked;
        const origCmAdd = cmObj.addListener;
        cmObj.addListener = function (fn) { cmListeners.push(fn); return origCmAdd.call(this, fn); };
        let mod;
        try {
          mod = await import(chrome.runtime.getURL('js/background.js'));
        } finally {
          cmObj.addListener = origCmAdd;
        }
        const invoke = cmListeners.length
          ? () => cmListeners[0]({ menuItemId: 'mx-open' }, null)
          : (mod.openMainPage ? () => mod.openMainPage() : null);
        if (!invoke) return { fatal: 'no mx-open entry and no openMainPage export', listenerCount: cmListeners.length, exported: Object.keys(mod) };

        const common = await import(chrome.runtime.getURL('js/common.js'));
        const orig = {
          query: chrome.tabs.query,
          getLastFocused: chrome.windows.getLastFocused,
          tabsUpdate: chrome.tabs.update,
          tabsCreate: chrome.tabs.create,
          tabsMove: chrome.tabs.move,
          winUpdate: chrome.windows.update,
          winCreate: chrome.windows.create,
        };
        const runScenario = async (opts) => {
          let curPages = opts.pages;
          const curWin = opts.lastWin;
          let calls = [];
          chrome.tabs.query = (q) => (q && typeof q.url === 'string' && q.url.startsWith(mainUrl)) ? Promise.resolve(curPages) : orig.query(q);
          chrome.windows.getLastFocused = async () => curWin;
          chrome.tabs.update = async (id, props) => { calls.push({ api: 'tabs.update', id, props }); return { id, ...props }; };
          chrome.windows.update = async (id, props) => { calls.push({ api: 'windows.update', id, props }); return { id, ...props }; };
          chrome.tabs.create = async (props) => { calls.push({ api: 'tabs.create', props }); return { id: 90001, windowId: curWin.id, ...props }; };
          chrome.windows.create = async (props) => { calls.push({ api: 'windows.create', props }); return { id: 90002, incognito: false, ...props }; };
          chrome.tabs.move = async (id, props) => { calls.push({ api: 'tabs.move', id, props }); return { id, windowId: props.windowId }; };
          try {
            await common.saveSettings({ moveMooxToCurrentWindowOnOpen: opts.moveSetting || 'stay' });
            await invoke();
            await new Promise((r) => setTimeout(r, 80));
          } finally {
            chrome.tabs.query = orig.query;
            chrome.windows.getLastFocused = orig.getLastFocused;
            chrome.tabs.update = orig.tabsUpdate;
            chrome.tabs.create = orig.tabsCreate;
            chrome.tabs.move = orig.tabsMove;
            chrome.windows.update = orig.winUpdate;
            chrome.windows.create = orig.winCreate;
          }
          const focusedIncognitoTab = calls.some((c) => c.api === 'tabs.update' && c.id === 5002);
          const focusedIncognitoWin = calls.some((c) => c.api === 'windows.update' && c.id === 202 && c.props && c.props.focused);
          const movedToIncognito = calls.some((c) => c.api === 'tabs.move' && c.props && c.props.windowId === 202);
          const createdTabs = calls.filter((c) => c.api === 'tabs.create');
          const createdWins = calls.filter((c) => c.api === 'windows.create');
          const updatedTabIds = calls.filter((c) => c.api === 'tabs.update').map((c) => c.id);
          return { calls, focusedIncognitoTab, focusedIncognitoWin, movedToIncognito, createdTabs, createdWins, updatedTabIds };
        };
        try {
          const winN = { id: 101, incognito: false };
          const winN3 = { id: 103, incognito: false };
          const winI = { id: 202, incognito: true };
          const incTab = { id: 5002, windowId: 202, incognito: true, active: true, url: mainUrl };
          const s1 = await runScenario({ pages: [incTab], lastWin: winN, moveSetting: 'move' });
          const s2 = await runScenario({ pages: [incTab], lastWin: winI, moveSetting: 'stay' });
          const hashTab = { id: 3001, windowId: 101, incognito: false, active: false, url: mainUrl + '#/readlater' };
          const s3 = await runScenario({ pages: [hashTab, incTab], lastWin: winI, moveSetting: 'move' });
          const normTab = { id: 3100, windowId: 101, incognito: false, active: false, url: mainUrl };
          const s4 = await runScenario({ pages: [normTab, incTab], lastWin: winN3, moveSetting: 'move' });
          return { usedCapturedMxOpenListener: cmListeners.length > 0, exportedOnModule: typeof mod.openMainPage === 'function', s1, s2, s3, s4 };
        } catch (e) {
          chrome.tabs.query = orig.query;
          chrome.windows.getLastFocused = orig.getLastFocused;
          chrome.tabs.update = orig.tabsUpdate;
          chrome.tabs.create = orig.tabsCreate;
          chrome.tabs.move = orig.tabsMove;
          chrome.windows.update = orig.winUpdate;
          chrome.windows.create = orig.winCreate;
          throw e;
        }
      });
      if (m.fatal) return { pass: false, checks: { entryAvailable: false }, metrics: m, method: 'openMainPage via real mx-open listener in extension Window realm' };
      const checks = {
        s1_noIncognitoFocus_createsTabInNormalWin: !m.s1.focusedIncognitoTab && !m.s1.focusedIncognitoWin && !m.s1.movedToIncognito
          && m.s1.createdTabs.length === 1 && m.s1.createdWins.length === 0,
        s2_incognitoLastFocused_createsNormalWindow: !m.s2.focusedIncognitoTab && !m.s2.focusedIncognitoWin && !m.s2.movedToIncognito
          && m.s2.createdWins.length === 1 && m.s2.createdTabs.length === 0,
        s3_hashNormalPlusIncognitoFocusesNormalHashOnly: !m.s3.focusedIncognitoTab && !m.s3.focusedIncognitoWin && !m.s3.movedToIncognito
          && m.s3.updatedTabIds.includes(3001) && m.s3.createdTabs.length === 0 && m.s3.createdWins.length === 0,
        s4_positiveNormalHomeReusedAndMoved: m.s4.updatedTabIds.includes(3100) && !m.s4.focusedIncognitoTab
          && !m.s4.focusedIncognitoWin && m.s4.createdTabs.length === 0,
      };
      return {
        pass: Object.values(checks).every(Boolean),
        checks: { ...checks, entryOk: true },
        metrics: m,
        method: 'invoke captured chrome.contextMenus.onClicked mx-open handler from imported background.js with instrumented chrome.tabs/windows topology spies in Window realm',
      };
    });

    // ---------- A-214: trash.js purge logs via console.info (clean purge first so counts are clean) ----------
    itemsById['A-214'] = await captureItem('A-214', async () => {
      const beforeLogCount = msgsA.length;
      const m = await pageA.evaluate(async () => {
        const openTrashDb = () => new Promise((res, rej) => {
          const q = indexedDB.open('moox-trash', 1);
          q.onupgradeneeded = () => { const d = q.result; if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: '_id' }); };
          q.onsuccess = () => res(q.result);
          q.onerror = () => rej(q.error);
        });
        window.__trashIo = {
          async replace(rows) {
            const db = await openTrashDb();
            await new Promise((res, rej) => {
              const tx = db.transaction('items', 'readwrite');
              const st = tx.objectStore('items');
              st.clear();
              for (const r of rows) st.put(r);
              tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('tx abort'));
            });
            db.close();
          },
          async all() {
            const db = await openTrashDb();
            const rows = await new Promise((res, rej) => {
              const tx = db.transaction('items', 'readonly');
              const rq = tx.objectStore('items').getAll();
              rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error);
            });
            db.close();
            return rows;
          },
          async put(row) {
            const db = await openTrashDb();
            await new Promise((res, rej) => {
              const tx = db.transaction('items', 'readwrite');
              tx.objectStore('items').put(row);
              tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('tx abort'));
            });
            db.close();
          },
          async del(id) {
            const db = await openTrashDb();
            await new Promise((res, rej) => {
              const tx = db.transaction('items', 'readwrite');
              tx.objectStore('items').delete(id);
              tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('tx abort'));
            });
            db.close();
          },
        };
        await chrome.storage.local.set({ mxListTombstones: {} });
        const nowT = Date.now();
        const F1 = 'cb-214-f1', F2 = 'cb-214-f2', F3 = 'cb-214-f3', F4 = 'cb-214-f4', F5 = 'cb-214-f5';
        await window.__trashIo.replace([
          { _id: F1, title: 'exp1', trashedAt: nowT - 40 * 86400000 },
          { _id: F2, title: 'fresh1', trashedAt: nowT - 1 * 86400000 },
        ]);
        const tmod = await import(chrome.runtime.getURL('js/sw/trash.js'));
        const r1 = await tmod.purgeExpiredTrash();
        const left1 = (await window.__trashIo.all()).map((x) => x._id).sort();
        await window.__trashIo.replace([
          { _id: F3, title: 'exp3', trashedAt: nowT - 41 * 86400000 },
          { _id: F4, title: 'exp4', trashedAt: nowT - 42 * 86400000 },
          { _id: F5, title: 'fresh5', trashedAt: nowT - 2 * 86400000 },
        ]);
        const r2 = await tmod.purgeExpiredTrash();
        const left2 = (await window.__trashIo.all()).map((x) => x._id).sort();
        const tombs = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};
        return { r1, left1, r2, left2, tombs, F1, F2, F3, F4, F5 };
      });
      await sleep(200);
      const purgeLogs = msgsA.slice(beforeLogCount).filter((x) => x.text.includes('[trash-purge]'));
      const repoSrc = fs.readFileSync(path.join(ROOT, 'js/sw/trash.js'), 'utf8');
      const stagedSrc = fs.readFileSync(path.join(extDir, 'js/sw/trash.js'), 'utf8');
      const checks = {
        cleanPurgeCount1AndFreshKept: m.r1 && m.r1.purged === 1 && !m.r1.error && JSON.stringify(m.left1) === JSON.stringify([m.F2]),
        variantTwoExpiredPurgedFreshKept: m.r2 && m.r2.purged === 2 && !m.r2.error && JSON.stringify(m.left2) === JSON.stringify([m.F5]),
        runtimePurgeLogUsesInfoNotLog: purgeLogs.length >= 2 && purgeLogs.every((x) => x.type === 'info') && !purgeLogs.some((x) => x.type === 'log'),
        staticNoConsoleLogRepoAndStaged: !repoSrc.includes('console.log(') && !stagedSrc.includes('console.log(')
          && repoSrc.includes("console.info('[trash-purge]") && stagedSrc.includes("console.info('[trash-purge]"),
      };
      return { pass: Object.values(checks).every(Boolean), checks, metrics: { ...m, purgeLogs }, method: 'run exported purgeExpiredTrash in extension Window realm and capture page console message types' };
    });

    // ---------- A-202: purgeExpiredTrash re-verifies inside tombstone lock (concurrent restore not re-tombstoned) ----------
    itemsById['A-202'] = await captureItem('A-202', async () => {
      const m = await pageA.evaluate(async () => {
        const tmod = await import(chrome.runtime.getURL('js/sw/trash.js'));
        const io = window.__trashIo;
        const A = 'cb-a202-A', B = 'cb-a202-B', C = 'cb-a202-C', D = 'cb-a202-D', E = 'cb-a202-E';
        const nowT = Date.now();
        await io.replace([
          { _id: A, title: 'race-restore-del', trashedAt: nowT - 40 * 86400000 },
          { _id: B, title: 'race-still-expired', trashedAt: nowT - 41 * 86400000 },
          { _id: C, title: 'race-trashedAt-refresh', trashedAt: nowT - 42 * 86400000 },
          { _id: D, title: 'never-expired', trashedAt: nowT - 1 * 86400000 },
        ]);
        await chrome.storage.local.set({ mxListTombstones: { [A]: 111, [C]: 333, keepT: 555 } });
        let releaseLock;
        let lockAcquiredResolve;
        const lockAcquired = new Promise((r) => { lockAcquiredResolve = r; });
        const holdP = tmod.withListTombstones(() => new Promise((res) => {
          releaseLock = res;
          lockAcquiredResolve();
        }));
        await lockAcquired;
        const t0 = Date.now();
        const purgeP = tmod.purgeExpiredTrash();
        // Allow outside-lock snapshot + beforeTombs read to finish and queue behind held lock
        await new Promise((r) => setTimeout(r, 600));
        // Simulate concurrent restore from another context (its own lock queue): row A deleted, row C touched with fresh trashedAt, tombs cleared
        await io.del(A);
        await io.put({ _id: C, title: 'race-trashedAt-refresh', trashedAt: Date.now() });
        await chrome.storage.local.set({ mxListTombstones: { keepT: 555 } });
        releaseLock();
        const r1 = await purgeP;
        await holdP;
        const left1 = (await io.all()).map((x) => x._id).sort();
        const tombs1 = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};

        // Positive variant: brand-new genuinely expired item E must still purge cleanly afterwards
        await io.put({ _id: E, title: 'later-expired', trashedAt: Date.now() - 45 * 86400000 });
        const r2 = await tmod.purgeExpiredTrash();
        const left2 = (await io.all()).map((x) => x._id).sort();
        const tombs2 = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};
        return { r1, left1, tombs1, t0, r2, left2, tombs2, ids: { A, B, C, D, E } };
      });
      const { A, B, C, D, E } = m.ids;
      const checks = {
        raceReturnsPurged1NoError: m.r1 && m.r1.purged === 1 && !m.r1.error,
        raceOnlyTouchedRowsRemain: JSON.stringify(m.left1) === JSON.stringify([C, D].sort()),
        noNewerTombForRestoredA: !(A in m.tombs1),
        noNewTombForRefreshedC: !(C in m.tombs1),
        realExpiredBTombstonedAndUnrelatedKept: typeof m.tombs1[B] === 'number' && m.tombs1[B] >= m.t0 - 50 && m.tombs1.keepT === 555,
        variantPositiveLaterExpiredPurgedCleanly: m.r2 && m.r2.purged === 1 && !m.r2.error
          && !m.left2.includes(E) && m.left2.includes(C) && m.left2.includes(D)
          && !(A in m.tombs2) && !(C in m.tombs2) && typeof m.tombs2[E] === 'number' && m.tombs2.keepT === 555,
      };
      return { pass: Object.values(checks).every(Boolean), checks, metrics: m, method: 'hold withListTombstones queue lock, snapshot expired rows, apply concurrent restore while queued, then release and inspect tombs/IDB' };
    });

    // ---------- A-212: background.js migrate line console.info (LOG001) ----------
    itemsById['A-212'] = await captureItem('A-212', async () => {
      const repoSrc = fs.readFileSync(path.join(ROOT, 'js/background.js'), 'utf8');
      const stagedSrc = fs.readFileSync(path.join(extDir, 'js/background.js'), 'utf8');
      const migrateLinesRepo = repoSrc.split('\n').map((l, i) => ({ n: i + 1, l })).filter((x) => x.l.includes('[migrate] 已从遗留 moox 库迁回清单'));
      const migrateLinesStaged = stagedSrc.split('\n').map((l, i) => ({ n: i + 1, l })).filter((x) => x.l.includes('[migrate] 已从遗留 moox 库迁回清单'));
      const migFlag = await pageA.evaluate(async () => (await chrome.storage.local.get('mxLegacyDbMigrated')).mxLegacyDbMigrated);
      const checks = {
        repoMigrateUsesInfoAndZeroConsoleLog: migrateLinesRepo.length === 1 && /console\.info\(/.test(migrateLinesRepo[0].l) && !migrateLinesRepo[0].l.includes('console.log(') && !repoSrc.includes('console.log('),
        stagedMigrateUsesInfoAndZeroConsoleLog: migrateLinesStaged.length === 1 && /console\.info\(/.test(migrateLinesStaged[0].l) && !migrateLinesStaged[0].l.includes('console.log(') && !stagedSrc.includes('console.log('),
        variantMigrationRanCleanlyOnStartupFlagSet: migFlag === true && migrateLinesRepo[0].n > 0,
      };
      return {
        pass: Object.values(checks).every(Boolean), checks,
        metrics: { repoMigrateLines: migrateLinesRepo.map((x) => ({ line: x.n, text: x.l.trim() })), stagedLine: migrateLinesStaged.map((x) => x.n), mxLegacyDbMigrated: migFlag },
        method: 'source invariant on repo + staged extension background.js plus runtime mxLegacyDbMigrated completion flag',
      };
    });

    // Close pageA so its background.js import does not register duplicate onMessage handlers during OTP tests
    await pageA.close();

    // ---------- Open account page for A-210 and variant banner for A-215 ----------
    const pageB = await ctx.newPage();
    const msgsB = [];
    const pageErrorsB = [];
    pageB.on('console', (m) => msgsB.push({ type: m.type(), text: m.text() }));
    pageB.on('pageerror', (e) => pageErrorsB.push(String((e && e.message) || e)));
    await pageB.goto(`chrome-extension://${extId}/moox.html#/account`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await pageB.waitForSelector('button.mx-btn-block', { timeout: 25000 });
    await sleep(500);

    // ---------- A-215: theme-boot.js console.info (LOG001) ----------
    itemsById['A-215'] = await captureItem('A-215', async () => {
      const bannerA = msgsA.filter((x) => x.text.includes('[moox] ui build R92'));
      const bannerB = msgsB.filter((x) => x.text.includes('[moox] ui build R92'));
      const repoSrc = fs.readFileSync(path.join(ROOT, 'js/theme-boot.js'), 'utf8');
      const stagedSrc = fs.readFileSync(path.join(extDir, 'js/theme-boot.js'), 'utf8');
      const buildAttrB = await pageB.evaluate(() => document.documentElement.getAttribute('data-build'));
      const checks = {
        legalHtmlBannerLoggedViaInfo: bannerA.length >= 1 && bannerA.every((x) => x.type === 'info'),
        variantAccountSpaShellBannerLoggedViaInfo: bannerB.length >= 1 && bannerB.every((x) => x.type === 'info'),
        staticThemeBootNoConsoleLogRepoAndStaged: !repoSrc.includes('console.log(') && !stagedSrc.includes('console.log(')
          && repoSrc.includes("console.info('[moox] ui build R92") && stagedSrc.includes("console.info('[moox] ui build R92"),
        dataBuildAttributeStillApplied: buildAttrB === 'R92',
      };
      return {
        pass: Object.values(checks).every(Boolean), checks,
        metrics: { legalBanners: bannerA, accountBanners: bannerB, buildAttrB },
        method: 'Playwright page console event type capture on legal.html and moox.html#/account plus source rule on repo/staged theme-boot.js',
      };
    });

    // ---------- A-210: OTP login busy(tryCall) rejection consumed with visible error feedback ----------
    itemsById['A-210'] = await captureItem('A-210', async () => {
      const attempt = (emailVal, codeVal) => pageB.evaluate(async ({ emailVal, codeVal }) => {
        const visiblePanel = [...document.querySelectorAll('section.kt-panel')].find((s) => !s.classList.contains('hidden'));
        const panel = visiblePanel || document;
        const emailInput = panel.querySelector('input[type="email"]');
        const codeInput = panel.querySelector('input[type="text"]');
        const chk = panel.querySelector('label.mx-agree input[type="checkbox"]') || document.querySelector('.mx-agree input[type="checkbox"]');
        if (chk && !chk.checked) { chk.click(); }
        await new Promise((r) => setTimeout(r, 150));
        emailInput.value = emailVal;
        emailInput.dispatchEvent(new Event('input', { bubbles: true }));
        codeInput.value = codeVal;
        codeInput.dispatchEvent(new Event('input', { bubbles: true }));
        const btn = panel.querySelector('button.mx-btn-block');
        const beforeUnhandled = (window.__unhandled || []).length;
        btn.click();
        const t0 = Date.now();
        let sawBusy = btn.disabled;
        while (Date.now() - t0 < 15000) {
          await new Promise((r) => setTimeout(r, 100));
          if (btn.disabled) sawBusy = true;
          const errEls = [...document.querySelectorAll('#root .kt-msg.error')].filter((e) => e.textContent.trim().length > 0);
          if (sawBusy && !btn.disabled && errEls.length > 0) break;
        }
        await new Promise((r) => setTimeout(r, 500));
        const errs = [...document.querySelectorAll('#root .kt-msg.error')].map((e) => e.textContent.trim()).filter(Boolean);
        const hints = [...document.querySelectorAll('#root .kt-hint')].map((e) => e.textContent.trim()).filter(Boolean);
        const unhandledAll = window.__unhandled || [];
        return {
          btnReenabled: !btn.disabled, sawBusy, errs, hints,
          newUnhandled: unhandledAll.slice(beforeUnhandled), unhandledTotal: unhandledAll.length,
          goRegisterBtnPresent: !!document.querySelector('[data-action="go-register"]'),
        };
      }, { emailVal, codeVal });

      // Ensure OTP tab is active (it is default active on renderAuth)
      const otpTabBtn = pageB.locator('.kt-tab[data-tab="otp"]');
      if (await otpTabBtn.count()) { try { await otpTabBtn.click({ timeout: 5000 }); } catch { /* already active */ } }

      const otpInvalid = await attempt('cb-otp@example.local', '000000');
      const otpDrop = await attempt('drop@cb-b.example', '123456');
      const otpEmptyCode = await attempt('cb-otp@example.local', '');

      const checks = {
        invalidOtpShowsErrorAndZeroUnhandled: otpInvalid.errs.length > 0 && otpInvalid.newUnhandled.length === 0 && otpInvalid.btnReenabled,
        variantNetworkDropShowsErrorHintAndZeroUnhandled: otpDrop.errs.length > 0 && otpDrop.hints.length > 0
          && otpDrop.newUnhandled.length === 0 && otpDrop.btnReenabled,
        variantLocalEmptyCodeValidationZeroUnhandled: otpEmptyCode.errs.length > 0
          && otpEmptyCode.newUnhandled.length === 0 && otpEmptyCode.btnReenabled,
      };
      const emailOtpHits = server.hits.filter((h) => h.path.includes('email-otp') && h.method === 'POST').length;
      checks.mockServerReceivedOtpAttempts = emailOtpHits >= 2;
      return {
        pass: Object.values(checks).every(Boolean), checks,
        metrics: { otpInvalid, otpDrop, otpEmptyCode, emailOtpHits, pageErrorsB },
        method: 'real click on OTP login button in moox.html#/account with local mock server 400 INVALID_OTP, socket-drop network failure, and empty-code validation',
      };
    });

    return { items: LEDGERS.map((id) => itemsById[id]), ok: Object.values(itemsById).every((x) => x && !x.harnessError) };
  } finally {
    if (ext) await ext.close();
    await server.close();
  }
}
