// AC-MOB-8 (U-201) >=40px touch target + >=24x24 WCAG floor strict verification.
// Ported verbatim in page sampling/classification/thresholds from .git/s-tools/acmob-strict-probe.mjs
// (ACMOB-8-TARGET-SIZE-CLASSES): 2 viewports (390x844, 360x800), /login logged-out,
// /app-lists, /app-rl, /account, /assistant-main, /assistant-left-drawer, /assistant-right-drawer (14 runs).
// Runs on GitHub Actions: node tests/ci/acmob-verify.mjs (requires `server` build in server/dist/index.js).
// Exit codes: 0 = all assertions pass; 1 = product assertion failure; 2 = probe/harness/environment error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  ROOT,
  sleep,
  loadPlaywright,
  resolveBrowserPath,
  defaultHeadless,
} from './remain-lib.mjs';

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const VIEWPORTS = [{ width: 390, height: 844 }, { width: 360, height: 800 }];
const EXPECTED_RUNS = 14;
const REPORT_OUT = process.env.ACMOB_REPORT_OUT
  || path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'acmob-verify-report.json');
const DIST = path.join(ROOT, 'server', 'dist', 'index.js');
const reqServer = createRequire(path.join(ROOT, 'server', 'package.json'));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acmob8-verify-'));
const childProcs = new Set();
let browser = null;

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

const getFreePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

async function stopChild(c) {
  if (!c || c.exitCode !== null || c.signalCode !== null) return;
  const done = new Promise((r) => c.once('exit', () => r(true)));
  try { c.kill('SIGTERM'); } catch { /* ignore */ }
  const ok = await Promise.race([done, sleep(5000).then(() => false)]);
  if (!ok && c.exitCode === null) { try { c.kill('SIGKILL'); } catch { /* ignore */ } }
}

async function httpJson(base, m, p, { body, token } = {}) {
  const headers = { Origin: base };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method: m, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch { /* ignore */ }
  return { status: r.status, json: j, text: t };
}

async function startServer() {
  const Database = reqServer('better-sqlite3');
  const dir = path.join(tmpRoot, 'srv');
  fs.mkdirSync(dir, { recursive: true });
  const tmpDir = path.join(dir, '_tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const envObj = {
    ...process.env,
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
    NODE_ENV: 'development',
    PORT: String(port),
    MOOX_MODE: 'local',
    MOOX_PAY_DRIVER: 'sandbox',
    MOOX_DB_PATH: path.join(dir, 'm.db'),
    MOOX_AUTH_SECRET: 'unit-test-acmob8-secret-0123456789abcdefgh',
    MOOX_ALLOW_OUTBOX_MAIL: '1',
    MOOX_AUTO_APPROVE_SIGNUP: '1',
    MOOX_ORIGIN: base,
    MOOX_BASE_URL: base,
    MOOX_EXTENSION_IDS: '',
    MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000',
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: '0',
    MOOX_AI_UPSTREAM_BASE: '',
    MOOX_AI_UPSTREAM_KEY: '',
  };
  const child = spawn(process.execPath, [DIST], { cwd: dir, env: envObj, stdio: ['ignore', 'pipe', 'pipe'] });
  childProcs.add(child);
  let logs = '';
  child.stdout.on('data', (d) => { logs = (logs + String(d)).slice(-60000); });
  child.stderr.on('data', (d) => { logs = (logs + String(d)).slice(-60000); });
  const t0 = Date.now();
  let healthy = false;
  while (Date.now() - t0 < 90000) {
    if (child.exitCode !== null) break;
    try { const r = await fetch(base + '/api/v2/health', { signal: AbortSignal.timeout(2000) }); if (r.status) { healthy = true; break; } } catch { /* retry */ }
    await sleep(300);
  }
  if (!healthy) {
    throw new Error(`mock/local server did not become healthy within 90s (exit=${child.exitCode}): ${logs.slice(-1500)}`);
  }
  const dbFile = path.join(dir, 'm.db');
  const readOtp = (email, type = 'email-verification') => {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const f = path.join(dir, 'outbox', `${day}.json`);
    if (!fs.existsSync(f)) return null;
    const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    return arr.filter((e) => e.email === email && e.type === type).pop()?.otp || null;
  };
  const regUser = async (email, { plan = 'pro', role = 'user', password = 'Passw0rd123' } = {}) => {
    await httpJson(base, 'POST', '/api/v2/auth/sign-up/email', { body: { email, password, name: 'acmob8' } });
    let otp = null;
    for (let i = 0; i < 30 && !otp; i++) { otp = readOtp(email); if (!otp) await sleep(200); }
    const v = await httpJson(base, 'POST', '/api/v2/auth/email-otp/verify-email', { body: { email, otp } });
    const db = new Database(dbFile);
    let u = null;
    try {
      db.prepare('UPDATE user SET role = ?, email_verified = 1 WHERE email = ?').run(role, email.toLowerCase());
      u = db.prepare('SELECT id FROM "user" WHERE email = ?').get(email.toLowerCase());
      if (u && plan) {
        const now = Date.now();
        db.prepare('INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan, period_end=excluded.period_end, updated_at=excluded.updated_at').run(u.id, plan, now + 30 * 86400000, now, now);
      }
    } finally { db.close(); }
    const li = await httpJson(base, 'POST', '/api/v2/auth/sign-in/email', { body: { email, password } });
    const token = li.json?.token || '';
    if (!token) throw new Error(`sign-in failed for ${email}: status=${li.status} body=${li.text.slice(0, 200)}`);
    return { email, password, uid: u?.id || v.json?.user?.uid || v.json?.user?.id || null, token };
  };
  return {
    base, child, regUser, getLogs: () => logs,
    stop: async () => { await stopChild(child); childProcs.delete(child); },
  };
}

// Self-contained page sampler: original collection & threshold formulas kept verbatim;
// additive fields record computed CSS sizes, full unsliced failure lists and toolbar geometry checks.
function measureInPage() {
  const vis = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    if (el.closest('[hidden]') || el.closest('[inert]')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const all = [...document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, [role="button"], summary')].filter(vis);
  const seenLabels = new Set();
  const bad24 = [];
  const iconUnder40 = [];
  const ctaUnder40 = [];
  let iconTotal = 0, ctaTotal = 0, interactiveTotal = 0;
  let target40Total = 0, target40Under40 = 0;
  const targetComputedSamples = [];
  const desc = (el, r) => {
    const cs = getComputedStyle(el);
    return {
      tag: el.tagName,
      id: el.id || '',
      cls: String(el.className || '').slice(0, 40),
      text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 16),
      w: +r.width.toFixed(1),
      h: +r.height.toFixed(1),
      csW: cs.width,
      csH: cs.height,
      csMinW: cs.minWidth,
      csMinH: cs.minHeight,
      csDisplay: cs.display,
      csBoxSizing: cs.boxSizing,
    };
  };
  for (const el of all) {
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      const lbl = el.labels && el.labels[0];
      if (lbl) {
        if (seenLabels.has(lbl)) continue;
        seenLabels.add(lbl);
        const r = lbl.getBoundingClientRect();
        interactiveTotal++;
        if (r.width < 24 || r.height < 24) bad24.push({ kind: 'label', w: +r.width.toFixed(1), h: +r.height.toFixed(1), id: el.id });
        continue;
      }
    }
    const r = el.getBoundingClientRect();
    interactiveTotal++;
    const text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    const id = el.id || '';
    const cls = String(el.className || '').slice(0, 40);
    if (r.width < 24 || r.height < 24) bad24.push({ tag: el.tagName, id, cls, w: +r.width.toFixed(1), h: +r.height.toFixed(1), text: text.slice(0, 20) });
    const isBtn = el.tagName === 'BUTTON';
    const isIconOnly = isBtn && text.length <= 1 && (el.querySelector('svg, i, span') || el.getAttribute('aria-label') || el.getAttribute('title') || cls.includes('icon') || true);
    const isMainCta = isBtn && (el.classList.contains('primary') || el.type === 'submit') && !el.closest('.app-reader-fail-actions');
    if (isIconOnly) {
      iconTotal++;
      if (r.width < 40 || r.height < 40) iconUnder40.push({ id, cls, w: +r.width.toFixed(1), h: +r.height.toFixed(1), csW: getComputedStyle(el).width, csH: getComputedStyle(el).height, text: text.slice(0, 12), aria: el.getAttribute('aria-label') || '' });
    }
    if (isMainCta) {
      ctaTotal++;
      if (r.height < 40) ctaUnder40.push({ id, cls, w: +r.width.toFixed(1), h: +r.height.toFixed(1), csW: getComputedStyle(el).width, csH: getComputedStyle(el).height, text: text.slice(0, 16) });
    }
    if (isIconOnly || isMainCta) {
      target40Total++;
      const under = (isIconOnly && (r.width < 40 || r.height < 40)) || (isMainCta && r.height < 40);
      if (under) target40Under40++;
      if (targetComputedSamples.length < 40) targetComputedSamples.push({ ...desc(el, r), isIconOnly, isMainCta, target40Ok: !under });
    }
  }

  // UI three-question checks (scoped to same-parent sibling buttons and top toolbar groups so modal/drawer layering never false-positives).
  const overlapIssues = [];
  const heightIssues = [];
  const toolbarGroups = [];
  const overlapSize = (ra, rb) => ({
    w: Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left),
    h: Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top),
  });
  const byParent = new Map();
  for (const b of document.querySelectorAll('button')) {
    if (!vis(b) || !b.parentElement) continue;
    if (!byParent.has(b.parentElement)) byParent.set(b.parentElement, []);
    byParent.get(b.parentElement).push(b);
  }
  for (const sibs of byParent.values()) {
    for (let i = 0; i < sibs.length; i++) {
      for (let j = i + 1; j < sibs.length; j++) {
        const ra = sibs[i].getBoundingClientRect();
        const rb = sibs[j].getBoundingClientRect();
        const ov = overlapSize(ra, rb);
        if (ov.w > 1 && ov.h > 1) overlapIssues.push({ kind: 'sibling-overlap', a: desc(sibs[i], ra), b: desc(sibs[j], rb), overlapW: +ov.w.toFixed(1), overlapH: +ov.h.toFixed(1) });
      }
    }
  }
  const groupSpecs = [
    { sel: '.login-prefs', pick: (c) => [...c.querySelectorAll(':scope > button')] },
    { sel: '.acct-prefs', pick: (c) => [...c.querySelectorAll('#ac-theme, .lang-seg')] },
    { sel: '.nv-in', pick: (c) => [...c.querySelectorAll('.nv-icon-btn, .nv-user .nv-link')] },
  ];
  for (const spec of groupSpecs) {
    for (const c of document.querySelectorAll(spec.sel)) {
      const btns = [...new Set(spec.pick(c))].filter(vis);
      if (btns.length < 2) continue;
      const rects = btns.map((b) => b.getBoundingClientRect());
      const hs = rects.map((r) => +r.height.toFixed(1));
      const spread = Math.max(...rects.map((r) => r.height)) - Math.min(...rects.map((r) => r.height));
      const items = btns.map((b, i) => desc(b, rects[i]));
      let groupOverlap = false;
      for (let i = 0; i < btns.length; i++) {
        for (let j = i + 1; j < btns.length; j++) {
          const ov = overlapSize(rects[i], rects[j]);
          if (ov.w > 1 && ov.h > 1) {
            groupOverlap = true;
            overlapIssues.push({ kind: 'toolbar-group-overlap', group: spec.sel, a: items[i], b: items[j], overlapW: +ov.w.toFixed(1), overlapH: +ov.h.toFixed(1) });
          }
        }
      }
      const groupInfo = { selector: spec.sel, count: btns.length, heights: hs, heightSpread: +spread.toFixed(1), equalHeight: spread <= 1, overlap: groupOverlap, items };
      toolbarGroups.push(groupInfo);
      if (spread > 1) heightIssues.push(groupInfo);
    }
  }

  return {
    interactiveTotal,
    bad24Count: bad24.length,
    bad24: bad24.slice(0, 10),
    bad24All: bad24,
    iconTotal,
    iconUnder40Count: iconUnder40.length,
    iconUnder40: iconUnder40.slice(0, 12),
    iconUnder40All: iconUnder40,
    ctaTotal,
    ctaUnder40Count: ctaUnder40.length,
    ctaUnder40: ctaUnder40.slice(0, 12),
    ctaUnder40All: ctaUnder40,
    target40Total,
    target40MetCount: target40Total - target40Under40,
    targetComputedSamples,
    overlapIssueCount: overlapIssues.length,
    overlapIssues: overlapIssues.slice(0, 10),
    heightMismatchCount: heightIssues.length,
    heightIssues: heightIssues.slice(0, 10),
    toolbarGroups,
  };
}

async function collectRuns(browserInstance, srv, user) {
  const runs = [];
  // Logged-out /login at both viewports (same as strict probe)
  for (const vp of VIEWPORTS) {
    const c0 = await browserInstance.newContext({ viewport: vp, serviceWorkers: 'block' });
    try {
      await c0.addInitScript(() => { try { localStorage.setItem('mxWebLang', 'zh'); } catch { /* ignore */ } });
      const p0 = await c0.newPage();
      await p0.goto(srv.base + '/login', { waitUntil: 'domcontentloaded' });
      await p0.waitForTimeout(800);
      runs.push({ view: '/login', vp: `${vp.width}x${vp.height}`, ...(await p0.evaluate(measureInPage)) });
    } finally {
      await c0.close();
    }
  }
  // Authenticated pages at both viewports (same flow as strict probe)
  for (const vp of VIEWPORTS) {
    const cx = await browserInstance.newContext({ viewport: vp, serviceWorkers: 'block' });
    try {
      await cx.addInitScript(() => { try { localStorage.setItem('mxWebLang', 'zh'); } catch { /* ignore */ } });
      const si = await cx.request.post(srv.base + '/api/v2/auth/sign-in/email', { data: { email: user.email, password: user.password } });
      if (si.status() !== 200) throw new Error(`context sign-in failed: HTTP ${si.status()}`);
      const p = await cx.newPage();
      await p.goto(srv.base + '/app', { waitUntil: 'domcontentloaded' });
      await p.waitForSelector('#app, #view-lists', { timeout: 20000 }).catch(() => {});
      await p.waitForTimeout(1000);
      await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 300) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 25)); } window.scrollTo(0, 0); });
      runs.push({ view: '/app-lists', vp: `${vp.width}x${vp.height}`, ...(await p.evaluate(measureInPage)) });
      await p.click('#ap-tab-rl').catch(() => {});
      await p.waitForTimeout(400);
      runs.push({ view: '/app-rl', vp: `${vp.width}x${vp.height}`, ...(await p.evaluate(measureInPage)) });

      await p.goto(srv.base + '/account', { waitUntil: 'domcontentloaded' });
      await p.waitForTimeout(1200);
      runs.push({ view: '/account', vp: `${vp.width}x${vp.height}`, ...(await p.evaluate(measureInPage)) });

      await p.goto(srv.base + '/assistant', { waitUntil: 'domcontentloaded' });
      await p.waitForSelector('#app:not([hidden])', { timeout: 20000 }).catch(() => {});
      await p.waitForTimeout(1000);
      runs.push({ view: '/assistant-main', vp: `${vp.width}x${vp.height}`, ...(await p.evaluate(measureInPage)) });
      if (await p.locator('#m-sess').isVisible().catch(() => false)) {
        await p.click('#m-sess'); await p.waitForTimeout(400);
        runs.push({ view: '/assistant-left-drawer', vp: `${vp.width}x${vp.height}`, ...(await p.evaluate(measureInPage)) });
        await p.keyboard.press('Escape'); await p.waitForTimeout(300);
      }
      if (await p.locator('#m-pane').isVisible().catch(() => false)) {
        await p.click('#m-pane'); await p.waitForTimeout(400);
        runs.push({ view: '/assistant-right-drawer', vp: `${vp.width}x${vp.height}`, ...(await p.evaluate(measureInPage)) });
        await p.keyboard.press('Escape'); await p.waitForTimeout(300);
      }
    } finally {
      await cx.close();
    }
  }
  return runs;
}

function writeReport(payload) {
  try {
    fs.mkdirSync(path.dirname(REPORT_OUT), { recursive: true });
    fs.writeFileSync(REPORT_OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.error('[acmob-verify] failed to write report:', e);
  }
}

async function main() {
  const tStart = Date.now();
  try {
    if (!fs.existsSync(DIST)) throw new Error(`server build not found at ${DIST} (run npm run build in server/)`);
    const { chromium } = loadPlaywright();
    const srv = await startServer();
    try {
      const user = await srv.regUser('acmob8-user@example.test', { plan: 'pro' });
      browser = await chromium.launch({
        executablePath: resolveBrowserPath(),
        headless: defaultHeadless(),
        timeout: 90000,
        args: ['--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
      });
      const runs = await collectRuns(browser, srv, user);
      await browser.close().catch(() => {});
      browser = null;

      const totScanned = runs.reduce((a, r) => a + r.interactiveTotal, 0);
      const totBad24 = runs.reduce((a, r) => a + r.bad24Count, 0);
      const totIcon = runs.reduce((a, r) => a + r.iconTotal, 0);
      const totIconUnder40 = runs.reduce((a, r) => a + r.iconUnder40Count, 0);
      const totCta = runs.reduce((a, r) => a + r.ctaTotal, 0);
      const totCtaUnder40 = runs.reduce((a, r) => a + r.ctaUnder40Count, 0);
      const target40Total = runs.reduce((a, r) => a + r.target40Total, 0);
      const target40MetCount = runs.reduce((a, r) => a + r.target40MetCount, 0);
      const overlapIssueCount = runs.reduce((a, r) => a + r.overlapIssueCount, 0);
      const heightMismatchCount = runs.reduce((a, r) => a + r.heightMismatchCount, 0);
      const wcag24FloorPass = totBad24 === 0;
      const target40AllMet = totIconUnder40 === 0 && totCtaUnder40 === 0;
      const executedAllViews = runs.length;
      const allViewsCovered = executedAllViews === EXPECTED_RUNS;
      const noOverlap = overlapIssueCount === 0;
      const equalToolbarHeights = heightMismatchCount === 0;

      const allIconFailing = runs.flatMap((r) => r.iconUnder40All.map((x) => ({ view: r.view, vp: r.vp, ...x })));
      const allCtaFailing = runs.flatMap((r) => r.ctaUnder40All.map((x) => ({ view: r.view, vp: r.vp, ...x })));
      const allBad24Failing = runs.flatMap((r) => r.bad24All.map((x) => ({ view: r.view, vp: r.vp, ...x })));
      const allOverlapIssues = runs.flatMap((r) => r.overlapIssues.map((x) => ({ view: r.view, vp: r.vp, ...x })));
      const allHeightIssues = runs.flatMap((r) => r.heightIssues.map((x) => ({ view: r.view, vp: r.vp, ...x })));

      const totalMeasured = totScanned;
      const allPass = totalMeasured > 0 && allViewsCovered && wcag24FloorPass && target40AllMet && noOverlap && equalToolbarHeights;
      const summary = {
        id: 'ACMOB-8-TARGET-SIZE-CLASSES',
        ledgerId: 'U-201',
        pass: allPass,
        durationMs: Date.now() - tStart,
        executedAllViews,
        expectedViews: EXPECTED_RUNS,
        allViewsCovered,
        totalMeasured,
        totScanned,
        wcag24FloorPass,
        totBad24,
        bad24Count: totBad24,
        target40AllMet,
        target40Total,
        target40MetCount,
        totIcon,
        totIconUnder40,
        totCta,
        totCtaUnder40,
        overlapIssueCount,
        noOverlap,
        heightMismatchCount,
        equalToolbarHeights,
        iconUnder40Examples: allIconFailing.slice(0, 15),
        ctaUnder40Examples: allCtaFailing.slice(0, 15),
        bad24Examples: allBad24Failing.slice(0, 10),
        overlapExamples: allOverlapIssues.slice(0, 5),
        heightMismatchExamples: allHeightIssues.slice(0, 5),
        runsSummary: runs.map((r) => ({
          view: r.view,
          vp: r.vp,
          interactiveTotal: r.interactiveTotal,
          bad24Count: r.bad24Count,
          iconTotal: r.iconTotal,
          iconUnder40Count: r.iconUnder40Count,
          ctaTotal: r.ctaTotal,
          ctaUnder40Count: r.ctaUnder40Count,
          overlapIssueCount: r.overlapIssueCount,
          heightMismatchCount: r.heightMismatchCount,
          toolbarGroups: r.toolbarGroups.map((g) => ({ selector: g.selector, heights: g.heights, equalHeight: g.equalHeight })),
        })),
      };
      writeReport({ ...summary, runs, reportPath: REPORT_OUT });
      process.stdout.write(`ACMOB8_RESULT ${JSON.stringify({ ...summary, reportPath: REPORT_OUT })}\n`);
      console.info(`[acmob-verify] pass=${allPass} measured=${totalMeasured} bad24=${totBad24} target40AllMet=${target40AllMet} overlap=${overlapIssueCount} heightMismatch=${heightMismatchCount} report=${REPORT_OUT}`);
      process.exit(allPass ? 0 : 1);
    } finally {
      await srv.stop();
    }
  } catch (e) {
    if (browser) { await browser.close().catch(() => {}); browser = null; }
    for (const c of [...childProcs]) await stopChild(c);
    const msg = String((e && (e.stack || e.message)) || e);
    const errPayload = { id: 'ACMOB-8-TARGET-SIZE-CLASSES', pass: false, harnessError: true, rc: 2, error: msg.slice(0, 1500), reportPath: REPORT_OUT };
    writeReport(errPayload);
    process.stdout.write(`ACMOB8_RESULT ${JSON.stringify(errPayload)}\n`);
    console.error('[acmob-verify] harness error:', msg);
    process.exit(2);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }
}

main();
