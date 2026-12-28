// Independent non-fixer browser probes for confirm-rem-c (runs ONLY on GitHub Actions windows-latest).
// Uses route.fulfill from local disk with the exact server helmet CSP; no host WFP sockets needed.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const requireFromHere = createRequire(import.meta.url);
function loadPlaywright() {
  const cands = [process.env.MOOX_PW, process.env.TPIR_PW, path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core'), 'playwright-core'].filter(Boolean);
  for (const c of cands) { try { return requireFromHere(c); } catch { /* next */ } }
  throw new Error('playwright-core not found');
}
function resolveBrowserPath() {
  const cands = [process.env.MOOX_EDGE, process.env.MOOX_CHROME, process.env.TPIR_CHROME, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
  for (const p of cands) if (fs.existsSync(p)) return path.resolve(p);
  throw new Error('Edge executable not found');
}
function defaultUsage(plan = 'pro') {
  return {
    plan, planName: 'Pro', status: 'active', periodEnd: Date.now() + 30 * 86400000,
    entitlements: { aiSummariesDaily: 1000, devices: 10, syncTabs: true, syncReadlater: true, capacityBytes: 104857600, integrations: true },
    features: { aiAssistant: true, cloudSync: true, integrations: true },
    usage: { aiUsedToday: 0, devicesActive: 1, bytesUsed: 0 },
    ai: { quota: 1000, used: 0 }, tokens: 2, snapshots: { count: 0, bytes: 0 },
    aiSessions: { count: 0, bytes: 0 }, davBytes: 0, quotaBytes: 104857600,
    serverVersion: 'cf-c-mock', createdAt: Math.floor(Date.now() / 1000),
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const WEB_ROOT = path.join(ROOT, 'server', 'src', 'web');
const ORIGIN = 'https://moox-cf-c.test';
const MODE = process.env.CF_MODE || 'fixed';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

const STILL_PENDING = ['尚未通过审核，请稍后再试或联系管理员。', 'Not approved yet. Please try again later or contact an administrator.'];
const STILL_DISABLED = ['账号仍处于停用状态。', 'Account is still disabled.'];

const OUT_DIR = process.env.CF_OUT_DIR || '.';
const state = { mode: MODE, checks: [], startedAt: new Date().toISOString() };

async function runCheck(ledgerId, name, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    const entry = { ledgerId, name, pass: Boolean(r.ok), harnessError: false, actual: r.actual, durationMs: Date.now() - t0 };
    state.checks.push(entry);
    console.log(`CF_CHECK ${ledgerId} ${name} pass=${entry.pass} actual=${JSON.stringify(r.actual).slice(0, 700)}`);
  } catch (e) {
    const entry = { ledgerId, name, pass: false, harnessError: true, error: String((e && (e.stack || e.message)) || e).slice(0, 800), durationMs: Date.now() - t0 };
    state.checks.push(entry);
    console.log(`CF_CHECK ${ledgerId} ${name} HARNESS_ERROR ${entry.error.slice(0, 300)}`);
  }
}

// Polls a pure page state function returning { condMet: boolean, ... }; never throws TimeoutError.
async function pollEval(page, fn, timeoutMs = 3500, interval = 100) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try { last = await page.evaluate(fn); } catch (e) { last = { condMet: false, evalErr: String(e && e.message || e) }; }
    if (last && last.condMet) return { ...last, waitedMs: Date.now() - t0 };
    await sleep(interval);
  }
  return { ...(last || {}), condMet: Boolean(last && last.condMet), pollsExhausted: true, waitedMs: Date.now() - t0 };
}

async function makeEnv(browser, opts = {}) {
  const context = await browser.newContext({
    viewport: opts.viewport || { width: 1280, height: 900 },
    serviceWorkers: 'block',
  });
  const pageErrors = [];
  await context.addInitScript((seed) => {
    window.__unhandled = [];
    window.addEventListener('unhandledrejection', (e) => {
      try { e.preventDefault(); } catch { /* ignore */ }
      window.__unhandled.push(String((e.reason && (e.reason.stack || e.reason.message)) || e.reason || 'rej'));
    });
    window.__chatAbortSignals = 0;
    window.__chatFetches = 0;
    const of = window.fetch.bind(window);
    window.fetch = (input, init) => {
      try {
        const u = String(typeof input === 'string' ? input : (input && input.url) || '');
        if (u.includes('/api/v2/ai/chat/completions')) {
          window.__chatFetches++;
          if (init && init.signal) {
            if (init.signal.aborted) window.__chatAbortSignals++;
            else init.signal.addEventListener('abort', () => { window.__chatAbortSignals++; });
          }
        }
      } catch { /* ignore */ }
      return of(input, init);
    };
    if (seed && typeof seed === 'object' && !sessionStorage.getItem('__cf_seeded')) {
      sessionStorage.setItem('__cf_seeded', '1');
      for (const [k, v] of Object.entries(seed)) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }
    }
  }, opts.seed || null);

  const pages = opts.pages || {};
  const scripts = opts.scripts || {};
  const user = { id: 'u-cf-1', email: 'cf-user@example.test', role: 'user', emailVerified: true };

  await context.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin !== ORIGIN) return route.abort('internetdisconnected');
    const pn = u.pathname;
    const fulfillJson = (status, body, headers = {}) => route.fulfill({
      status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }, body: JSON.stringify(body),
    });
    if (pn.startsWith('/api/')) {
      if (opts.onApi) {
        const handled = await opts.onApi(route, u, req, fulfillJson);
        if (handled) return;
      }
      if (pn === '/api/v2/events') return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }, body: ': cf-ok\n\n' });
      if (pn === '/api/v2/auth/get-session') return fulfillJson(200, opts.defaultSession === undefined ? null : opts.defaultSession);
      if (pn === '/api/v2/me/usage') return fulfillJson(200, { ...defaultUsage('pro'), user: { email: user.email, createdAt: new Date(Date.now() - 86400000).toISOString() } });
      if (pn.startsWith('/api/v2/ai/models')) return fulfillJson(200, { object: 'list', data: [{ id: 'moox-lite', label: 'moox-lite', object: 'model' }], models: [{ id: 'moox-lite', label: 'moox-lite' }] });
      if (pn === '/api/v2/ai/sessions') return fulfillJson(200, req.method() === 'GET' ? { sessions: [] } : { saved: true, version: 1 });
      if (pn.startsWith('/api/v2/ai/sessions/')) return fulfillJson(200, { saved: true, version: 1 });
      if (pn === '/api/v2/auth/list-sessions') return fulfillJson(200, []);
      return fulfillJson(200, { ok: true });
    }
    const htmlHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP };
    if (pn.startsWith('/__probe/') && pn.endsWith('.html') && pages[pn]) {
      return route.fulfill({ status: 200, headers: htmlHeaders, body: pages[pn] });
    }
    if (pn.startsWith('/__probe/') && pn.endsWith('.mjs') && scripts[pn]) {
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' }, body: scripts[pn] });
    }
    if (opts.simpleLanding && pn === '/app') {
      return route.fulfill({ status: 200, headers: htmlHeaders, body: '<!doctype html><html><head><meta charset="utf-8"><title>landed</title></head><body><h1>LANDED</h1></body></html>' });
    }
    let rel = null;
    if (pn === '/assistant' || pn === '/assistant/') rel = 'assistant/index.html';
    else if (pn === '/account' || pn === '/account/') rel = 'account/index.html';
    else if (pn === '/login' || pn === '/login/') rel = 'login/index.html';
    else if (pn === '/app' || pn === '/app/') rel = 'app/index.html';
    else if (pn.startsWith('/cashier/')) rel = 'cashier/index.html';
    else if (pn.startsWith('/web/')) rel = decodeURIComponent(pn.slice(5));
    if (rel) {
      const fp = path.resolve(WEB_ROOT, rel);
      if (fp.startsWith(WEB_ROOT) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' }, body: fs.readFileSync(fp) });
      }
    }
    return route.fulfill({ status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'not found' });
  });

  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(String((e && (e.message || e)) || e)));
  return {
    context, page, pageErrors,
    close: async () => { try { await context.close(); } catch { /* ignore */ } },
  };
}

// ---------------- G4 Web /assistant ----------------

async function assistantSessionReject(browser, abortCode) {
  const env = await makeEnv(browser, {
    onApi: async (route, u) => {
      if (u.pathname === '/api/v2/auth/get-session') { await route.abort(abortCode); return true; }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/assistant', { waitUntil: 'domcontentloaded', timeout: 20000 });
    const st = await pollEval(env.page, () => {
      const auth = document.getElementById('auth');
      const app = document.getElementById('app');
      const m = document.getElementById('a-msg');
      const authVisible = Boolean(auth && !auth.hidden);
      const msg = m ? m.textContent || '' : '';
      return { condMet: authVisible && msg.trim().length > 0, authVisible, appHidden: Boolean(!app || app.hidden), msg, unhandled: window.__unhandled || [] };
    }, 3500);
    const fin = await env.page.evaluate(() => ({ unhandled: window.__unhandled || [], authVisible: !document.getElementById('auth').hidden, appHidden: document.getElementById('app').hidden }));
    const msg = st.msg || '';
    return {
      ok: Boolean(st.authVisible && st.appHidden && msg.trim().length >= 8 && fin.unhandled.length === 0 && env.pageErrors.length === 0),
      actual: { abortCode, authVisible: fin.authVisible, appHidden: fin.appHidden, msg: msg.slice(0, 160), unhandled: fin.unhandled, pageErrors: env.pageErrors },
    };
  } finally { await env.close(); }
}

function assistantDeleteTimerAndStream(browser) {
  // Variant/main 1: pending saveSoon 900ms timer cancelled by DELETE (rename -> dblclick -> immediate delete)
  const runTimerCase = async () => {
    const tNow = Date.now();
    const s1 = { id: 'sess-cf-one', title: 'AlphaOne', createdAt: tNow - 5000, updatedAt: tNow - 100, messages: [{ role: 'user', content: 'seed message alpha one', at: tNow - 5000 }] };
    const s2 = { id: 'sess-cf-two', title: 'BetaTwo', createdAt: tNow - 8000, updatedAt: tNow - 900, messages: [{ role: 'user', content: 'seed message beta two', at: tNow - 8000 }] };
    const puts = [];
    let deleteHits = 0;
    let deleteAt = 0;
    const env = await makeEnv(browser, {
      defaultSession: { user: { id: 'u-ai-cf', email: 'ai-cf@example.test', role: 'user' }, session: { id: 's-ai-cf' } },
      onApi: async (route, u, req, fulfillJson) => {
        const p = u.pathname;
        if (p === '/api/v2/ai/sessions' && req.method() === 'GET') { await fulfillJson(200, { sessions: [s1, s2] }); return true; }
        if (p === '/api/v2/ai/sessions/' + s1.id || p === '/api/v2/ai/sessions/' + s2.id) {
          if (req.method() === 'DELETE') { deleteHits++; deleteAt = Date.now(); await fulfillJson(200, { saved: true, deleted: true }); return true; }
          if (req.method() === 'PUT') { puts.push({ at: Date.now(), sid: p.split('/').pop(), body: JSON.parse(req.postData() || '{}') }); await fulfillJson(200, { saved: true, version: puts.length }); return true; }
        }
        return false;
      },
    });
    try {
      await env.page.goto(ORIGIN + '/assistant', { waitUntil: 'domcontentloaded', timeout: 20000 });
      await pollEval(env.page, () => ({ condMet: Boolean(document.querySelector('.sess[data-id="sess-cf-one"] .del')) }), 4000);
      await env.page.evaluate(() => {
        window.confirm = () => true;
        window.prompt = () => 'CF重命名标题';
        const row = document.querySelector('.sess[data-id="sess-cf-one"]');
        row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        document.querySelector('.sess[data-id="sess-cf-one"] .del').click();
      });
      await sleep(1900);
      const dom = await env.page.evaluate(() => ({ rowGone: !document.querySelector('.sess[data-id="sess-cf-one"]'), unhandled: window.__unhandled || [] }));
      const putsForS1 = puts.filter((p) => p.sid === 'sess-cf-one');
      const latePuts = putsForS1.filter((p) => p.at >= deleteAt - 50);
      return {
        ok: dom.rowGone && deleteHits === 1 && latePuts.length === 0 && dom.unhandled.length === 0 && env.pageErrors.length === 0,
        actual: { deleteHits, s1PutCount: latePuts.length, s1PutTitles: latePuts.map((p) => p.body && p.body.title), rowGone: dom.rowGone, unhandled: dom.unhandled, pageErrors: env.pageErrors },
      };
    } finally { await env.close(); }
  };

  // Variant 2: in-flight SSE/JSON chat stream aborted on DELETE; late completion must not write back or resurrect
  const runStreamCase = async () => {
    const tNow = Date.now();
    const s1 = { id: 'sess-cf-stream', title: 'StreamSess', createdAt: tNow - 3000, updatedAt: tNow - 50, messages: [{ role: 'user', content: 'previous seed', at: tNow - 3000 }] };
    const puts = [];
    const pendingChat = [];
    let deleteAt = 0;
    let chatStarted = false;
    const env = await makeEnv(browser, {
      defaultSession: { user: { id: 'u-ai-cf2', email: 'ai2-cf@example.test', role: 'user' }, session: { id: 's-ai-cf2' } },
      onApi: async (route, u, req, fulfillJson) => {
        const p = u.pathname;
        if (p === '/api/v2/ai/sessions' && req.method() === 'GET') { await fulfillJson(200, { sessions: [s1] }); return true; }
        if (p === '/api/v2/ai/chat/completions' && req.method() === 'POST') { chatStarted = true; pendingChat.push(route); return true; }
        if (p === '/api/v2/ai/sessions/' + s1.id) {
          if (req.method() === 'DELETE') { deleteAt = Date.now(); await fulfillJson(200, { saved: true }); return true; }
          if (req.method() === 'PUT') { puts.push({ at: Date.now(), body: JSON.parse(req.postData() || '{}') }); await fulfillJson(200, { saved: true }); return true; }
        }
        return false;
      },
    });
    try {
      await env.page.goto(ORIGIN + '/assistant', { waitUntil: 'domcontentloaded', timeout: 20000 });
      await pollEval(env.page, () => ({ condMet: Boolean(document.querySelector('.sess[data-id="sess-cf-stream"]')) && !document.getElementById('app').hidden }), 4000);
      await env.page.evaluate(() => {
        window.confirm = () => true;
        document.getElementById('input').value = 'trigger a slow stream for delete test';
        document.getElementById('send').click();
      });
      const started = await pollEval(env.page, () => ({ condMet: document.getElementById('send').classList.contains('stop'), stop: document.getElementById('send').classList.contains('stop') }), 3000);
      if (!started.condMet) return { ok: false, actual: { stage: 'chat-not-started', chatStarted, dom: started } };
      await env.page.evaluate(() => document.querySelector('.sess[data-id="sess-cf-stream"] .del').click());
      await sleep(600);
      // Release the late server response after delete has succeeded (or after abort window elapsed)
      for (const r of pendingChat.splice(0)) {
        try { await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: 'LATE_STREAM_MARKER_CF' } }] }) }); } catch { /* already aborted */ }
      }
      await sleep(1800);
      const dom = await env.page.evaluate(() => ({
        rowGone: !document.querySelector('.sess[data-id="sess-cf-stream"]'),
        logHasLate: (document.getElementById('log').innerText || '').includes('LATE_STREAM_MARKER_CF'),
        chatAbortSignals: window.__chatAbortSignals || 0,
        chatFetches: window.__chatFetches || 0,
        sendStillStop: document.getElementById('send').classList.contains('stop'),
        unhandled: window.__unhandled || [],
      }));
      const putsAfterDelete = puts.filter((p) => p.at >= deleteAt - 50);
      return {
        ok: dom.chatAbortSignals >= 1 && putsAfterDelete.length === 0 && dom.rowGone && !dom.logHasLate && !dom.sendStillStop && dom.unhandled.length === 0,
        actual: { ...dom, unhandled: dom.unhandled.slice(0, 3), putsAfterDelete: putsAfterDelete.length, pageErrors: env.pageErrors },
      };
    } finally { await env.close(); }
  };
  return { runTimerCase, runStreamCase };
}

async function embedCheck(browser, query) {
  const env = await makeEnv(browser, { defaultSession: { user: { id: 'u-emb', email: 'emb@example.test', role: 'user' }, session: { id: 'se' } } });
  try {
    await env.page.goto(ORIGIN + '/assistant' + query, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await pollEval(env.page, () => ({ condMet: !document.getElementById('app').hidden }), 4000);
    await sleep(400);
    const st = await env.page.evaluate(() => {
      const nav = document.getElementById('nav');
      return {
        bodyEmbed: document.body.classList.contains('embed'),
        bodyClass: document.body.className,
        navDisplay: nav ? getComputedStyle(nav).display : 'missing',
        navVisible: nav ? getComputedStyle(nav).display !== 'none' : false,
      };
    });
    const wantEmbed = new URLSearchParams(query).get('embed') === '1';
    return {
      ok: wantEmbed ? (st.bodyEmbed && st.navDisplay === 'none') : (!st.bodyEmbed && st.navVisible),
      actual: { query, wantEmbed, ...st },
    };
  } finally { await env.close(); }
}

// ---------------- G5 Web pages ----------------

async function accountLoadReject(browser, failTarget, abortCode) {
  let fail = true;
  let sessionHits = 0;
  const user = { id: 'u-acc-cf', email: 'cf-acct@example.test', role: 'user' };
  const env = await makeEnv(browser, {
    onApi: async (route, u, req, fulfillJson) => {
      if (u.pathname === '/api/v2/auth/get-session') {
        sessionHits++;
        if (fail && failTarget === 'session') { await route.abort(abortCode); return true; }
        await fulfillJson(200, { user, session: { id: 'sess-cur' } }); return true;
      }
      if (u.pathname === '/api/v2/me/usage') {
        if (fail && failTarget === 'usage') { await route.abort(abortCode); return true; }
        await fulfillJson(200, { ...defaultUsage('pro'), user: { email: user.email, createdAt: new Date(Date.now() - 86400000).toISOString() } }); return true;
      }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/account', { waitUntil: 'domcontentloaded', timeout: 20000 });
    const st1 = await pollEval(env.page, () => {
      const prof = document.getElementById('card-profile');
      const txt = prof ? prof.innerText || '' : '';
      const btn = prof ? prof.querySelector('button') : null;
      const isLoading = txt.includes('加载中') || txt.includes('Loading');
      return { condMet: Boolean(btn) || !isLoading, hasRetryBtn: Boolean(btn), btnText: btn ? btn.textContent : '', profileText: txt.slice(0, 200), isLoading };
    }, 3500);
    fail = false;
    await env.page.evaluate(() => { const b = document.querySelector('#card-profile button'); if (b) b.click(); });
    const rec = await pollEval(env.page, () => {
      const em = document.querySelector('#card-profile .acct-email');
      return { condMet: Boolean(em && em.textContent.includes('@')), email: em ? em.textContent : '', profileText: (document.getElementById('card-profile') || {}).innerText || '' };
    }, 4000);
    const fin = await env.page.evaluate(() => ({ unhandled: window.__unhandled || [] }));
    return {
      ok: Boolean(st1.hasRetryBtn && !st1.isLoading && st1.profileText.trim().length > 3 && rec.condMet && rec.email === user.email && fin.unhandled.length === 0 && env.pageErrors.length === 0),
      actual: { failTarget, abortCode, initial: st1, afterRetryEmail: rec.email, recovered: rec.condMet, sessionHits, unhandled: fin.unhandled, pageErrors: env.pageErrors },
    };
  } finally { await env.close(); }
}

async function revokeChecks(browser, which) {
  let failOne = true;
  let failAll = true;
  let revokeOneCalls = 0;
  let revokeAllCalls = 0;
  const iso = new Date(Date.now() - 3600000).toISOString();
  let rows = [
    { id: 'sess-cur-1', current: true, ipAddress: '10.1.0.1', createdAt: iso, userAgent: 'CF-Current' },
    { id: 'sess-oth-1', current: false, ipAddress: '10.1.0.2', createdAt: iso, userAgent: 'CF-Other-1' },
    { id: 'sess-oth-2', current: false, ipAddress: '10.1.0.3', createdAt: iso, userAgent: 'CF-Other-2' },
  ];
  const env = await makeEnv(browser, {
    defaultSession: { user: { id: 'u-acc-cf', email: 'cf-acct@example.test', role: 'user' }, session: { id: 'sess-cur-1' } },
    onApi: async (route, u, req, fulfillJson) => {
      if (u.pathname === '/api/v2/auth/get-session') {
        await fulfillJson(200, { user: { id: 'u-acc-cf', email: 'cf-acct@example.test', role: 'user' }, session: { id: 'sess-cur-1' } });
        return true;
      }
      if (u.pathname === '/api/v2/auth/list-sessions') { await fulfillJson(200, rows); return true; }
      if (u.pathname === '/api/v2/auth/revoke-session' && req.method() === 'POST') {
        revokeOneCalls++;
        if (failOne) { await route.abort('failed'); return true; }
        const id = JSON.parse(req.postData() || '{}').id;
        rows = rows.filter((r) => r.id !== id);
        await fulfillJson(200, { success: true }); return true;
      }
      if (u.pathname === '/api/v2/auth/revoke-other-sessions' && req.method() === 'POST') {
        revokeAllCalls++;
        if (failAll) { await route.abort('failed'); return true; }
        rows = rows.filter((r) => r.current === true);
        await fulfillJson(200, { success: true }); return true;
      }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/account', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await pollEval(env.page, () => ({ condMet: Boolean(document.querySelector('#card-sess .acct-sess-del')) }), 4000);
    if (which === 'one') {
      await env.page.evaluate(() => document.querySelector('#card-sess .acct-sess-del').click());
      await sleep(1000);
      const mid = await env.page.evaluate(() => {
        const b = document.querySelector('#card-sess .acct-sess-del');
        const t = document.getElementById('toast');
        return {
          btnExists: Boolean(b), btnDisabled: b ? b.disabled : null,
          toastText: t ? t.textContent || '' : '', toastShown: t ? getComputedStyle(t).display !== 'none' : false,
          unhandled: window.__unhandled || [],
        };
      });
      failOne = false;
      await env.page.evaluate(() => { const b = document.querySelector('#card-sess .acct-sess-del'); if (b) b.click(); });
      await sleep(1200);
      const fin = await env.page.evaluate(() => ({ delBtnsLeft: document.querySelectorAll('#card-sess .acct-sess-del').length, unhandled: window.__unhandled || [] }));
      const ok = mid.btnExists && mid.btnDisabled === false && mid.toastShown && mid.toastText.trim().length > 0 && mid.unhandled.length === 0 &&
        revokeOneCalls === 2 && fin.delBtnsLeft === 1 && fin.unhandled.length === 0 && env.pageErrors.length === 0;
      return { ok, actual: { mid: { ...mid, unhandled: mid.unhandled.slice(0, 3) }, revokeOneCalls, fin, pageErrors: env.pageErrors } };
    }
    // revokeAll variant: click header revoke-all button, confirm in modal
    await env.page.evaluate(() => {
      const headBtn = document.querySelector('#card-sess .acct-card-head button');
      if (headBtn) headBtn.click();
    });
    await sleep(300);
    await env.page.evaluate(() => { const ok = document.querySelector('[data-confirm-ok]'); if (ok) ok.click(); });
    await sleep(1000);
    const st = await env.page.evaluate(() => {
      const b = document.querySelector('#card-sess .acct-card-head button');
      const t = document.getElementById('toast');
      return {
        headBtnExists: Boolean(b), headBtnDisabled: b ? b.disabled : null,
        toastText: t ? t.textContent || '' : '', toastShown: t ? getComputedStyle(t).display !== 'none' : false,
        unhandled: window.__unhandled || [],
      };
    });
    failAll = false;
    return {
      ok: st.headBtnExists && st.headBtnDisabled === false && st.toastShown && st.toastText.trim().length > 0 && st.unhandled.length === 0 && revokeAllCalls === 1 && env.pageErrors.length === 0,
      actual: { ...st, unhandled: st.unhandled.slice(0, 3), revokeAllCalls, pageErrors: env.pageErrors },
    };
  } finally { await env.close(); }
}

async function gateNextCase(browser, flow, nextParam, expectedLanding) {
  let approved = false;
  const env = await makeEnv(browser, {
    simpleLanding: true,
    onApi: async (route, u, req, fulfillJson) => {
      const p = u.pathname;
      if (p === '/api/v2/auth/get-session') {
        await fulfillJson(200, approved ? { user: { id: 'u-gate-next', email: 'gate-next@example.test', role: 'user' }, session: { id: 's-gn' } } : null);
        return true;
      }
      if (p === '/api/v2/auth/sign-in/email-otp' && req.method() === 'POST') {
        await fulfillJson(403, { error: { code: 'ACCOUNT_PENDING', message: 'ACCOUNT_PENDING' }, code: 'ACCOUNT_PENDING' });
        return true;
      }
      if (p === '/api/v2/auth/sign-up/email' && req.method() === 'POST') {
        await fulfillJson(200, { user: { id: 'u-reg-cf', email: 'reg-cf@example.test' } });
        return true;
      }
      if (p === '/api/v2/auth/email-otp/verify-email' && req.method() === 'POST') {
        await fulfillJson(403, { error: { code: 'ACCOUNT_PENDING', message: 'ACCOUNT_PENDING' }, code: 'ACCOUNT_PENDING' });
        return true;
      }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/login?next=' + encodeURIComponent(nextParam), { waitUntil: 'domcontentloaded', timeout: 20000 });
    await pollEval(env.page, () => ({ condMet: Boolean(document.getElementById('tab-otp')) && !document.getElementById('pane-pwd').hidden }), 4000);
    if (flow === 'otp') {
      await env.page.evaluate(() => {
        document.getElementById('tab-otp').click();
        document.getElementById('lg-otp-email').value = 'otp-cf@example.test';
        document.getElementById('lg-otp').value = '654321';
        document.getElementById('pane-otp').requestSubmit();
      });
    } else {
      await env.page.evaluate(() => {
        document.getElementById('tab-reg').click();
        document.getElementById('lg-reg-email').value = 'reg-cf@example.test';
        document.getElementById('lg-reg-pwd').value = 'Passw0rd123';
        document.getElementById('lg-reg-pwd2').value = 'Passw0rd123';
        document.getElementById('pane-reg').requestSubmit();
      });
      await pollEval(env.page, () => ({ condMet: Boolean(document.getElementById('reg-verify')) && !document.getElementById('reg-verify').hidden }), 3000);
      await env.page.evaluate(() => {
        document.getElementById('lg-reg-otp').value = '246810';
        document.getElementById('lg-reg-verify-btn').click();
      });
    }
    const gate = await pollEval(env.page, () => ({ condMet: Boolean(document.getElementById('account-gate-card')), kind: (document.getElementById('account-gate-card') || {}).dataset ? document.getElementById('account-gate-card').dataset.gateKind : null }), 3500);
    if (!gate.condMet) return { ok: false, actual: { stage: 'gate-not-rendered', flow, gate, pageErrors: env.pageErrors } };
    approved = true;
    await env.page.evaluate(() => document.querySelector('.gate-refresh-btn').click());
    await sleep(1400);
    const landed = env.page.url();
    const expectedUrl = ORIGIN + expectedLanding;
    return {
      ok: landed === expectedUrl && gate.kind === 'pending',
      actual: { flow, nextParam, gateKind: gate.kind, landedUrl: landed, expectedUrl },
    };
  } finally { await env.close(); }
}

async function cashierMalformedCase(browser, rawSeg) {
  const ticketUrls = [];
  const env = await makeEnv(browser, {
    onApi: async (route, u, req, fulfillJson) => {
      if (u.pathname.startsWith('/api/v2/pay/sandbox/') && u.pathname.endsWith('/ticket')) {
        ticketUrls.push(u.pathname);
        await fulfillJson(200, { order: { id: 'CF-CASH-1', amount: '12.34', plan: 'pro', period: 'month', channel: 'wechat', status: 'pending' } });
        return true;
      }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/cashier/' + rawSeg + '#t=cf-tok-123', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await sleep(1600);
    const st = await env.page.evaluate(() => {
      const c = document.getElementById('card');
      return { cardChildren: c ? c.childElementCount : 0, cardText: c ? (c.innerText || '').slice(0, 160) : '', amountText: (document.querySelector('.cashier-amount') || {}).textContent || '' };
    });
    const expectedTicketPath = '/api/v2/pay/sandbox/' + encodeURIComponent(rawSeg) + '/ticket';
    return {
      ok: env.pageErrors.length === 0 && st.cardChildren > 0 && ticketUrls.length >= 1 && ticketUrls[0] === expectedTicketPath,
      actual: { rawSeg, pageErrors: env.pageErrors, ticketUrls, expectedTicketPath, ...st },
    };
  } finally { await env.close(); }
}

async function renderNavRejectCase(browser) {
  let failNav = true;
  const env = await makeEnv(browser, {
    pages: { '/__probe/nav.html': '<!doctype html><html><head><meta charset="utf-8"><title>navprobe</title></head><body><header id="nav"></header><script type="module" src="/__probe/nav.mjs"></script></body></html>' },
    scripts: { '/__probe/nav.mjs': "import { renderNav } from '/web/common.js'; renderNav('ai');" },
    onApi: async (route, u, req, fulfillJson) => {
      if (u.pathname === '/api/v2/auth/get-session') {
        if (failNav) { await route.abort('failed'); return true; }
        await fulfillJson(200, { user: { id: 'u-nav-cf', email: 'nav-user@example.test', role: 'user' }, session: { id: 's-nv' } });
        return true;
      }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/__probe/nav.html', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await sleep(1400);
    const main = await env.page.evaluate(() => {
      const ub = document.getElementById('nv-user');
      return {
        hasLoginLink: Boolean(document.querySelector('#nv-user a[href="/login"]')),
        nvUserText: ub ? ub.textContent : '',
        unhandled: window.__unhandled || [],
      };
    });
    // Variant: later get-session recovers (different caller entry: explicit awaited renderNav('status') + non-failed abort code on fresh call)
    failNav = false;
    const recovered = await env.page.evaluate(async () => {
      const m = await import('/web/common.js');
      let resolved = false;
      try { await m.renderNav('status'); resolved = true; } catch { resolved = false; }
      return { resolved, text: document.getElementById('nv-user').textContent, hasUserEmail: (document.getElementById('nv-user').textContent || '').includes('nav-user@example.test') };
    });
    return {
      ok: main.hasLoginLink && !main.nvUserText.includes('加载中') && !main.nvUserText.includes('Loading') && main.unhandled.length === 0 && env.pageErrors.length === 0,
      actual: { main: { ...main, unhandled: main.unhandled.slice(0, 3) }, recoveredAfterSessionRecovers: recovered, pageErrors: env.pageErrors },
    };
  } finally { await env.close(); }
}

async function renderNavVariantReject(browser) {
  const env = await makeEnv(browser, {
    pages: { '/__probe/nav2.html': '<!doctype html><html><head><meta charset="utf-8"><title>navprobe2</title></head><body><header id="nav"></header></body></html>' },
    onApi: async (route, u, req, fulfillJson) => {
      if (u.pathname === '/api/v2/auth/get-session') { await route.abort('internetdisconnected'); return true; }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/__probe/nav2.html', { waitUntil: 'domcontentloaded', timeout: 20000 });
    const r = await env.page.evaluate(async () => {
      const m = await import('/web/common.js');
      let resolved = false;
      try { await m.renderNav('ai'); resolved = true; } catch { resolved = false; }
      await new Promise((res) => setTimeout(res, 300));
      return { resolved, hasLoginLink: Boolean(document.querySelector('#nv-user a[href="/login"]')), text: document.getElementById('nv-user').textContent, unhandled: window.__unhandled || [] };
    });
    return { ok: r.resolved && r.hasLoginLink && r.unhandled.length === 0, actual: { ...r, pageErrors: env.pageErrors } };
  } finally { await env.close(); }
}

async function gateRoleMsgCase(browser, initialKind, nextUser) {
  let curUser = nextUser;
  const env = await makeEnv(browser, {
    pages: { '/__probe/gate.html': '<!doctype html><html><head><meta charset="utf-8"><title>gate</title></head><body><main id="host"></main><script type="module" src="/__probe/gate.mjs"></script></body></html>' },
    scripts: { '/__probe/gate.mjs': "import { renderAccountGate } from '/web/common.js'; window.__renderGate = (kind) => renderAccountGate(kind, { email: 'gate-cf@example.test', target: '/app', root: document.getElementById('host') });" },
    onApi: async (route, u, req, fulfillJson) => {
      if (u.pathname === '/api/v2/auth/get-session') { await fulfillJson(200, { user: curUser, session: { id: 's-g' } }); return true; }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/__probe/gate.html', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await pollEval(env.page, () => ({ condMet: typeof window.__renderGate === 'function' }), 3000);
    await env.page.evaluate((k) => window.__renderGate(k), initialKind);
    curUser = nextUser;
    await env.page.evaluate(() => document.querySelector('.gate-refresh-btn').click());
    await sleep(700);
    const st = await env.page.evaluate(() => ({
      msg: (document.querySelector('#account-gate-card .login-msg') || {}).textContent || '',
      stillOnGate: Boolean(document.getElementById('account-gate-card')),
      unhandled: window.__unhandled || [],
    }));
    const nowDisabled = nextUser.role === 'banned' || nextUser.banned === true;
    const expectedSet = nowDisabled ? STILL_DISABLED : STILL_PENDING;
    const wrongSet = nowDisabled ? STILL_PENDING : STILL_DISABLED;
    return {
      ok: st.stillOnGate && expectedSet.includes(st.msg) && !wrongSet.includes(st.msg) && st.unhandled.length === 0 && env.pageErrors.length === 0,
      actual: { initialKind, nextRole: nextUser.role, nextBanned: nextUser.banned, expectedKind: nowDisabled ? 'disabled' : 'pending', ...st },
    };
  } finally { await env.close(); }
}

// ---------------- U-201 / AC-MOB-8 independent geometry measurement ----------------

const AC_MO_B_PAGES = [
  {
    key: 'login', path: '/login', loggedIn: false, readySel: '#lg-theme', minCount: 2,
    targets: ['#lg-lang', '#lg-theme'],
    groups: [{ sel: '.login-prefs', pick: ['#lg-lang', '#lg-theme'] }],
  },
  {
    key: 'account', path: '/account', loggedIn: true, readySel: '#card-profile .acct-email', minCount: 3,
    targets: ['#ac-theme', '#ac-lang .lang-seg'],
    groups: [{ sel: '.acct-prefs', pick: ['#ac-theme', '#ac-lang .lang-seg'] }],
  },
  {
    key: 'assistant', path: '/assistant', loggedIn: true, readySel: '#nav .nv-user .nv-link', minCount: 2,
    targets: ['#nav .nv-in .nv-icon-btn', '#nav .nv-user .nv-link'],
    groups: [{ sel: '.nv-in', pick: ['#nav .nv-icon-btn', '#nav .nv-user .nv-link'] }],
  },
];

async function acMobMeasure(browser, spec, vp) {
  const env = await makeEnv(browser, {
    viewport: vp,
    defaultSession: spec.loggedIn ? { user: { id: 'u-mob', email: 'mob-cf@example.test', role: 'user' }, session: { id: 's-mob' } } : null,
  });
  try {
    await env.page.goto(ORIGIN + spec.path, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const rs = spec.readySel;
    await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 4000) { const n = await env.page.evaluate((q) => document.querySelectorAll(q).length, rs); if (n > 0) break; await sleep(100); } })();
    await sleep(500);
    const m = await env.page.evaluate(({ targets, groups }) => {
      const vis = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        if (el.closest('[hidden]')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const rectOf = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 };
      };
      const info = (el, sel) => ({ sel, tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 40), text: (el.textContent || '').trim().slice(0, 20), rect: rectOf(el) });
      const measured = [];
      for (const sel of targets) {
        for (const el of document.querySelectorAll(sel)) if (vis(el)) measured.push(info(el, sel));
      }
      const groupResults = [];
      const overlaps = [];
      for (const g of groups) {
        const els = [...new Set(g.pick.flatMap((s) => [...document.querySelectorAll(s)]))].filter(vis);
        const rects = els.map(rectOf);
        const hs = rects.map((r) => r.h);
        const spread = hs.length ? Math.round((Math.max(...hs) - Math.min(...hs)) * 100) / 100 : 0;
        let groupOverlap = 0;
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const ow = Math.min(rects[i].right, rects[j].right) - Math.max(rects[i].left, rects[j].left);
            const oh = Math.min(rects[i].bottom, rects[j].bottom) - Math.max(rects[i].top, rects[j].top);
            if (ow > 1 && oh > 1) groupOverlap++;
          }
        }
        groupResults.push({ sel: g.sel, count: els.length, heights: hs, spread, groupOverlap });
      }
      // Page-wide <24px scan across visible interactive elements (informational + recorded)
      let pageBad24 = 0;
      const bad24Examples = [];
      for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, [role="button"]')) {
        if (!vis(el)) continue;
        const r = rectOf(el);
        if (r.w < 24 || r.h < 24) { pageBad24++; if (bad24Examples.length < 5) bad24Examples.push({ tag: el.tagName, id: el.id || '', text: (el.textContent || '').trim().slice(0, 12), w: r.w, h: r.h }); }
      }
      return { measured, groupResults, pageBad24, bad24Examples };
    }, { targets: spec.targets, groups: spec.groups });
    const bad40 = m.measured.filter((x) => x.rect.w < 40 || x.rect.h < 40);
    const targetBad24 = m.measured.filter((x) => x.rect.w < 24 || x.rect.h < 24).length;
    const groupBad = m.groupResults.filter((g) => g.count < 2 || g.spread > 1 || g.groupOverlap > 0);
    const minW = m.measured.length ? Math.min(...m.measured.map((x) => x.rect.w)) : 0;
    const minH = m.measured.length ? Math.min(...m.measured.map((x) => x.rect.h)) : 0;
    return {
      ok: m.measured.length >= spec.minCount && bad40.length === 0 && targetBad24 === 0 && groupBad.length === 0,
      actual: { page: spec.key, vp: `${vp.width}x${vp.height}`, count: m.measured.length, minW, minH, under40: bad40.map((b) => ({ id: b.id || b.cls || b.sel, w: b.rect.w, h: b.rect.h })), targetBad24, pageBad24: m.pageBad24, groups: m.groupResults },
    };
  } finally { await env.close(); }
}

// ---------------- A-241 Web /app ownerId snapshot guard ----------------

async function appOwnerWebCheck(browser, mode) {
  const uid = 'uid-cf-A';
  const foreignId = 'uid-cf-B';
  const remoteMarker = mode === 'foreign-remote' ? 'REMOTE_FOREIGN_CF_991' : 'REMOTE_OWN_CF_992';
  const localForeignMarker = 'LOCAL_FOREIGN_CF_993';
  const ownerId = mode === 'foreign-remote' ? foreignId : uid;
  const remoteSnap = {
    format: 'moox-sync/1', ownerId, exportedAt: Date.now(),
    lists: [{ _id: 901, title: remoteMarker, tabs: [{ _id: 902, title: remoteMarker + '_tab', url: 'https://example.com/' + remoteMarker, updatedAt: Date.now() }], time: Date.now(), updatedAt: Date.now() }],
    readlater: [], settings: { mxListTombstones: {}, mxRlTombstones: {} },
  };
  const seed = {};
  if (mode === 'foreign-local') {
    seed['mxAppState:' + uid] = JSON.stringify({
      ownerId: uid, version: 0, dirty: false, at: Date.now(),
      snap: { format: 'moox-sync/1', ownerId: foreignId, exportedAt: Date.now(), lists: [{ _id: 888, title: localForeignMarker, tabs: [], time: Date.now(), updatedAt: Date.now() }], readlater: [], settings: {} },
    });
  }
  const env = await makeEnv(browser, {
    viewport: { width: 1280, height: 900 },
    seed,
    defaultSession: { user: { id: uid, email: 'owner-a@example.test', role: 'user' }, session: { id: 's-app' } },
    onApi: async (route, u, req, fulfillJson) => {
      if (u.pathname === '/api/v2/sync' && req.method() === 'GET') {
        if (mode === 'foreign-local') { await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":{"code":"NO_SNAPSHOT"}}' }); return true; }
        await route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Moox-Version': '5', 'Cache-Control': 'no-store' }, body: JSON.stringify(remoteSnap) });
        return true;
      }
      return false;
    },
  });
  try {
    await env.page.goto(ORIGIN + '/app', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await sleep(2200);
    const st = await env.page.evaluate(({ rm, lm }) => {
      const bodyText = document.body.innerText || '';
      const raw = localStorage.getItem('mxAppState:' + 'uid-cf-A');
      return {
        bodyHasRemoteMarker: bodyText.includes(rm),
        bodyHasLocalForeignMarker: bodyText.includes(lm),
        persistedHasRemoteMarker: Boolean(raw && raw.includes(rm)),
        lsRawTail: raw ? raw.slice(0, 220) : null,
      };
    }, { rm: remoteMarker, lm: localForeignMarker });
    if (mode === 'foreign-remote') {
      return { ok: !st.bodyHasRemoteMarker && !st.persistedHasRemoteMarker, actual: { scenario: mode, uid, snapshotOwnerId: ownerId, ...st } };
    }
    if (mode === 'foreign-local') {
      return { ok: !st.bodyHasLocalForeignMarker, actual: { scenario: mode, uid, snapshotOwnerId: foreignId, ...st } };
    }
    return { ok: st.bodyHasRemoteMarker, actual: { scenario: mode, uid, snapshotOwnerId: ownerId, ...st } };
  } finally { await env.close(); }
}

async function main() {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ executablePath: resolveBrowserPath(), headless: true, timeout: 90000, args: ['--no-sandbox', '--no-proxy-server'] });

  // G4 A-208
  await runCheck('A-208', 'get-session network reject shows readable auth state, no blank screen or unhandled rejection', () => assistantSessionReject(browser, 'failed'));
  await runCheck('A-208', 'variant: get-session timeout reject also caught and readable', () => assistantSessionReject(browser, 'timedout'));

  // G4 A-207
  const delCases = assistantDeleteTimerAndStream(browser);
  await runCheck('A-207', 'delete cancels pending 900ms saveSoon timer so no PUT after DELETE', () => delCases.runTimerCase());
  await runCheck('A-207', 'variant: delete aborts in-flight chat stream and prevents late stream save/resurrection', () => delCases.runStreamCase());

  // G4 U-202
  await runCheck('U-202', '?embed=1 adds body.embed and activates CSS hiding site nav', () => embedCheck(browser, '?embed=1'));
  await runCheck('U-202', 'variant: ?embed=0 keeps body.embed absent and nav visible', () => embedCheck(browser, '?embed=0'));
  await runCheck('U-202', 'variant: plain /assistant without query keeps nav visible', () => embedCheck(browser, ''));

  // G5 A-206
  await runCheck('A-206', 'account load() get-session network reject renders error + retry, retry recovers without unhandled', () => accountLoadReject(browser, 'session', 'failed'));
  await runCheck('A-206', 'variant: me/usage reject on load also caught and retryable', () => accountLoadReject(browser, 'usage', 'internetdisconnected'));

  // G5 A-231
  await runCheck('A-231', 'revokeOne network reject restores button enabled, shows error toast, 0 unhandled, retry works', () => revokeChecks(browser, 'one'));
  await runCheck('A-231', 'variant: revokeAll network reject keeps header button enabled and shows toast', () => revokeChecks(browser, 'all'));

  // G5 A-209
  await runCheck('A-209', 'OTP ACCOUNT_PENDING gate refresh after approval preserves explicit ?next query landing', () => gateNextCase(browser, 'otp', '/app?tab=rl99', '/app?tab=rl99'));
  await runCheck('A-209', 'variant: registration verify ACCOUNT_PENDING gate preserves explicit ?next landing', () => gateNextCase(browser, 'reg', '/app?tab=notes7', '/app?tab=notes7'));
  await runCheck('A-209', 'variant: unsafe // external next rejected to safe /app fallback (no open redirect)', () => gateNextCase(browser, 'otp', '//evil.example/phish', '/app'));

  // G5 A-232
  await runCheck('A-232', 'cashier path with invalid %zz escape does not throw URIError, boot renders card', () => cashierMalformedCase(browser, 'ord%zz%45'));
  await runCheck('A-232', 'variant: truncated UTF-8 %E0%A4%A escape in order id does not abort module boot', () => cashierMalformedCase(browser, '%E0%A4%A'));

  // G5 A-234
  await runCheck('A-234', 'isolated un-awaited renderNav get-session reject resolves to login link, no stuck loading or unhandled', () => renderNavRejectCase(browser));
  await runCheck('A-234', 'variant: renderNav with internetdisconnected reject also resolves cleanly', () => renderNavVariantReject(browser));

  // G5 A-233
  await runCheck('A-233', 'pending gate refreshed to banned role shows disabled message (not stale closure isDisabled)', () => gateRoleMsgCase(browser, 'pending', { id: 'u1', email: 'gate-cf@example.test', role: 'banned', banned: true }));
  await runCheck('A-233', 'variant: disabled gate refreshed to pending role shows pending message (reverse transition)', () => gateRoleMsgCase(browser, 'disabled', { id: 'u1', email: 'gate-cf@example.test', role: 'pending', banned: false }));

  // U-201 AC-MOB-8 independent geometry on two mobile viewports
  for (const spec of AC_MO_B_PAGES) {
    await runCheck('U-201', `AC-MOB-8 >=40px target, >=24 floor, equal group height & no overlap at 390x844 on /${spec.key}`, () => acMobMeasure(browser, spec, { width: 390, height: 844 }));
    await runCheck('U-201', `variant viewport 360x800 >=40px target & group geometry on /${spec.key}`, () => acMobMeasure(browser, spec, { width: 360, height: 800 }));
  }

  // A-241 Web /app browser checks
  await runCheck('A-241', 'Web /app refuses foreign ownerId cloud snapshot merge/render/persist and local mismatched state restore', async () => {
    const r1 = await appOwnerWebCheck(browser, 'foreign-remote');
    const r2 = await appOwnerWebCheck(browser, 'foreign-local');
    return { ok: r1.ok && r2.ok, actual: { foreignRemote: r1.actual, foreignLocal: r2.actual } };
  });
  await runCheck('A-241', 'variant: Web /app still accepts own-owner snapshot and renders its lists', () => appOwnerWebCheck(browser, 'own-remote'));

  await browser.close();

  const BROWSER_LEDGER_IDS = ['A-208', 'A-207', 'U-202', 'A-206', 'A-231', 'A-209', 'A-232', 'A-234', 'A-233', 'U-201'];
  const items = {};
  for (const id of BROWSER_LEDGER_IDS) {
    const cs = state.checks.filter((c) => c.ledgerId === id);
    items[id] = { pass: cs.length > 0 && cs.every((c) => c.pass), total: cs.length, passed: cs.filter((c) => c.pass).length, harnessErrors: cs.filter((c) => c.harnessError).length, failedChecks: cs.filter((c) => !c.pass).map((c) => ({ name: c.name, harnessError: c.harnessError, actual: c.actual || null, error: c.error || null })) };
  }
  const a241Web = state.checks.filter((c) => c.ledgerId === 'A-241');
  items['A-241-web'] = { pass: a241Web.length > 0 && a241Web.every((c) => c.pass), harnessErrors: a241Web.filter((c) => c.harnessError).length, checks: a241Web.map((c) => ({ name: c.name, pass: c.pass, harnessError: c.harnessError, actual: c.actual })) };
  state.items = items;
  state.harnessErrorsTotal = state.checks.filter((c) => c.harnessError).length;
  state.passAll = BROWSER_LEDGER_IDS.every((id) => items[id].pass) && items['A-241-web'].pass && state.harnessErrorsTotal === 0;
  // Expected base-red set: every browser ledger id must fail via non-harness target assertions (no harnessError).
  state.expectedBaseRedOk = BROWSER_LEDGER_IDS.every((id) => !items[id].pass && items[id].harnessErrors === 0 && items[id].failedChecks.length > 0) && !items['A-241-web'].pass && items['A-241-web'].harnessErrors === 0;

  fs.writeFileSync(path.join(OUT_DIR, 'cf-c-web-results.json'), JSON.stringify(state, null, 2));
  for (const id of [...BROWSER_LEDGER_IDS, 'A-241-web']) {
    console.log(`CF_ITEM ${id} pass=${items[id].pass} detail=${JSON.stringify({ passed: items[id].passed, total: items[id].total, harnessErrors: items[id].harnessErrors } || { pass: items[id].pass })}`);
  }
  console.log('CF_WEB_SUMMARY ' + JSON.stringify({ mode: MODE, passAll: state.passAll, expectedBaseRedOk: state.expectedBaseRedOk, harnessErrorsTotal: state.harnessErrorsTotal, failedItems: Object.entries(items).filter(([, v]) => !v.pass).map(([k]) => k) }));
  const okExit = MODE === 'base-red' ? state.expectedBaseRedOk : state.passAll;
  process.exitCode = okExit ? 0 : 1;
}

main().catch((e) => {
  console.error('CF_WEB_FATAL ' + String((e && (e.stack || e.message)) || e));
  process.exit(2);
});
