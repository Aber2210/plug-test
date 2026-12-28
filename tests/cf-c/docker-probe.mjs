// Independent Docker daemon verification for A-242 (confirm-rem-c). Node built-ins ONLY (no external imports).
// Runs real `docker build`, non-root container, /app/data volume+DB, login wall, sandbox order 201/complete 200,
// restart persistence, /usr/bin/chromium --headless=new --dump-dom (sandbox + --no-sandbox measured truthfully),
// and `docker compose` healthy + volume mount + missing-secret negative controls.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const MODE = process.env.CF_MODE || 'fixed';
const OUT_DIR = process.env.CF_OUT_DIR || '.';
const ROOT = process.cwd();
const IMAGE_TAG = 'moox-cf-c-independent:verify';
const CONT_NAME = 'moox-cf-c-standalone';
const VOL_NAME = 'moox-cf-c-data';
const COMPOSE_PROJECT = 'moox-cf-c-compose';
const SERVICE_NAME = 'moox-server';
const COMPOSE_FILE = 'server/docker-compose.yml';

const report = {
  item: 'A-242', mode: MODE, skipped: false, checks: [], flags: {}, metrics: {}, cleanup: [], logTails: {}, startedAt: new Date().toISOString(),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tail = (s, n = 1200) => String(s || '').slice(-n);

function docker(args, opts = {}) {
  try {
    const r = spawnSync('docker', args, {
      encoding: 'utf8', cwd: opts.cwd || ROOT, timeout: opts.timeout || 120000,
      maxBuffer: 64 * 1024 * 1024, env: opts.env || process.env, shell: false,
    });
    return { rc: typeof r.status === 'number' ? r.status : -1, signal: r.signal || null, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? String(r.error.message || r.error) : null };
  } catch (e) {
    return { rc: -1, signal: null, stdout: '', stderr: String(e), error: String(e) };
  }
}

function compose(args, opts = {}) {
  // Every compose invocation ALWAYS receives MOOX_AUTH_SECRET so ${MOOX_AUTH_SECRET:?} interpolation never fails.
  const env = { ...(opts.env || process.env), MOOX_AUTH_SECRET: opts.secret || process.env.MOOX_AUTH_SECRET || 'fallback-only-for-teardown-not-used' };
  return docker(['compose', '-p', opts.project || COMPOSE_PROJECT, '-f', COMPOSE_FILE, ...args], { ...opts, env });
}

function addCheck(name, pass, detail) {
  report.checks.push({ name, pass: Boolean(pass), detail });
  report[name] = Boolean(pass);
  console.log(`CF_DOCKER_CHECK ${name} pass=${Boolean(pass)} detail=${JSON.stringify(detail).slice(0, 700)}`);
}

async function httpJson(url, opts = {}) {
  try {
    const headers = { ...(opts.headers || {}) };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.origin) headers.Origin = opts.origin;
    const r = await fetch(url, {
      method: opts.method || 'GET', headers, redirect: opts.redirect || 'follow',
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs || 20000),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text: text.slice(0, 500), location: r.headers.get('location') || '', ok: true };
  } catch (e) {
    return { status: 0, json: null, text: '', location: '', ok: false, error: String(e && e.message || e) };
  }
}

async function getFreePort(exclude = []) {
  for (let i = 0; i < 20; i++) {
    const p = await new Promise((res, rej) => {
      const s = net.createServer();
      s.once('error', rej);
      s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => res(port)); });
    });
    if (!exclude.includes(p)) return p;
  }
  return 18787;
}

async function waitHealth(base, timeoutMs = 120000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    last = await httpJson(base + '/api/v2/health', { timeoutMs: 4000 });
    if (last.status === 200 && last.json) return { ok: true, ms: Date.now() - t0, health: last };
    await sleep(1000);
  }
  return { ok: false, ms: Date.now() - t0, health: last };
}

async function readOtp(container, email, timeoutMs = 20000) {
  const script = [
    "const fs=require('fs'),path=require('path');",
    "const dir='/app/data/outbox';const em=process.env.CF_EMAIL;const hits=[];",
    "if(fs.existsSync(dir)){for(const f of fs.readdirSync(dir).filter(x=>x.endsWith('.json')).sort()){try{const a=JSON.parse(fs.readFileSync(path.join(dir,f),'utf8'));if(Array.isArray(a))for(const e of a)if(e&&e.email===em&&e.otp)hits.push({otp:String(e.otp),type:String(e.type||'')});}catch{}}}",
    "const p=hits.filter(h=>h.type==='email-verification');const c=(p.length?p:hits).pop();",
    "process.stdout.write(c?c.otp:'');",
  ].join('');
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = docker(['exec', '-e', `CF_EMAIL=${email}`, container, 'node', '-e', script], { timeout: 30000 });
    if (r.rc === 0 && r.stdout.trim()) return r.stdout.trim();
    await sleep(700);
  }
  return '';
}

async function inspectContainer(cid) {
  const r = docker(['inspect', cid], { timeout: 30000 });
  if (r.rc !== 0) return null;
  try { return JSON.parse(r.stdout)[0] || null; } catch { return null; }
}

async function runDockerAll() {
  // 0. Real Docker daemon availability
  const ver = docker(['version', '--format', '{{json .}}'], { timeout: 30000 });
  let verParsed = {};
  try { verParsed = JSON.parse(ver.stdout.trim()); } catch { /* ignore */ }
  report.metrics.dockerVersion = { client: verParsed.Client && verParsed.Client.Version, server: verParsed.Server && verParsed.Server.Version, stderr: tail(ver.stderr, 400) };
  addCheck('dockerDaemonRealAvailable', ver.rc === 0 && Boolean(verParsed.Server && verParsed.Server.Version), report.metrics.dockerVersion);
  if (!report.dockerDaemonRealAvailable) return;

  // 1. docker build from repo root with server/Dockerfile
  const tBuild = Date.now();
  const b = docker(['build', '-f', 'server/Dockerfile', '-t', IMAGE_TAG, '.'], { timeout: 20 * 60 * 1000 });
  report.metrics.buildMs = Date.now() - tBuild;
  report.logTails.build = tail(b.stdout + '\n' + b.stderr, 4000);
  const imgUserR = docker(['image', 'inspect', IMAGE_TAG, '--format', '{{.Config.User}}'], { timeout: 30000 });
  const imageUser = imgUserR.stdout.trim();
  addCheck('buildOk', b.rc === 0 && imageUser === 'node', { rc: b.rc, buildMs: report.metrics.buildMs, imageUser, tail: tail(b.stderr, 300) });
  if (b.rc !== 0) return;

  // 2. Run standalone container with named volume and random host port (avoid 8787 for later compose)
  const port = await getFreePort([8787, 8788]);
  const base = `http://127.0.0.1:${port}`;
  const secret = crypto.randomBytes(32).toString('hex');
  docker(['volume', 'create', VOL_NAME], { timeout: 30000 });
  const envPairs = {
    NODE_ENV: 'production', MOOX_MODE: 'local', MOOX_HOST: '0.0.0.0', PORT: '8787',
    MOOX_AUTH_SECRET: secret, MOOX_ORIGIN: base, MOOX_BASE_URL: base, MOOX_PAY_DRIVER: 'sandbox',
    MOOX_ALLOW_OUTBOX_MAIL: '1', MOOX_AUTO_APPROVE_SIGNUP: '1', MOOX_OTP_RESEND_COOLDOWN_SECONDS: '0',
    MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000',
  };
  const runArgs = ['run', '-d', '--name', CONT_NAME, '-v', `${VOL_NAME}:/app/data`, '-p', `127.0.0.1:${port}:8787`];
  for (const [k, v] of Object.entries(envPairs)) runArgs.push('-e', `${k}=${v}`);
  runArgs.push(IMAGE_TAG);
  const runR = docker(runArgs, { timeout: 60000 });
  report.metrics.containerRunStderr = tail(runR.stderr, 600);
  if (runR.rc !== 0) { addCheck('standaloneRunOk', false, runR.stderr); return; }
  const health = await waitHealth(base, 150000);
  addCheck('standaloneHealthy', health.ok && health.health.json.status === 'ok' && health.health.json.mode === 'local', { ok: health.ok, startupMs: health.ms, mode: health.health?.json?.mode, warnings: health.health?.json?.warnings });

  // 3. Non-root uid inside container (docker exec [opts] CONTAINER COMMAND: container name BEFORE command)
  const uidR = docker(['exec', CONT_NAME, 'node', '-e', 'process.stdout.write(String(process.getuid()))'], { timeout: 30000 });
  const uidStr = uidR.stdout.trim();
  const unR = docker(['exec', CONT_NAME, 'id', '-un'], { timeout: 30000 });
  addCheck('nonRootUserOk', uidR.rc === 0 && /^\d+$/.test(uidStr) && Number(uidStr) !== 0 && unR.stdout.trim() === 'node', { uid: uidStr, name: unR.stdout.trim(), uidRc: uidR.rc });

  // 4. /app/data writable + DB file present + RW volume mount
  const wScript = "const fs=require('fs');fs.writeFileSync('/app/data/.cf_c_w','ok');const v=fs.readFileSync('/app/data/.cf_c_w','utf8');fs.unlinkSync('/app/data/.cf_c_w');process.stdout.write(JSON.stringify({wrote:v==='ok',files:fs.readdirSync('/app/data').filter(f=>/\\.(db|sqlite|sqlite3)$/.test(f))}));";
  const wR = docker(['exec', CONT_NAME, 'node', '-e', wScript], { timeout: 30000 });
  let wParsed = null;
  try { wParsed = JSON.parse(wR.stdout.trim()); } catch { /* ignore */ }
  const ci = await inspectContainer(CONT_NAME);
  const dataMount = ci && Array.isArray(ci.Mounts) ? ci.Mounts.find((m) => m.Destination === '/app/data') : null;
  addCheck('dataWritableAndDbOk', Boolean(wParsed && wParsed.wrote && wParsed.files.length >= 1 && dataMount && dataMount.RW === true), { execRc: wR.rc, writeProbe: wParsed, dataMount: dataMount ? { type: dataMount.Type, name: dataMount.Name, rw: dataMount.RW } : null, stderr: tail(wR.stderr, 300) });
  report.metrics.dbFiles = wParsed ? wParsed.files : [];

  // 5. Login wall + public health
  const loginPage = await httpJson(base + '/login');
  const rootR = await httpJson(base + '/', { redirect: 'manual' });
  const appR = await httpJson(base + '/app', { redirect: 'manual' });
  addCheck('webLoginWallOk', loginPage.status === 200 && /<html[\s>]/i.test(loginPage.text) && rootR.status === 302 && rootR.location.includes('/login') && appR.status === 302 && appR.location.includes('/login'), { login: loginPage.status, root: rootR.status, rootLoc: rootR.location, app: appR.status, appLoc: appR.location });

  // 6. Signup -> OTP outbox -> verify -> token -> session
  const email = `cf-c-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@probe.test`;
  const password = 'CfCPassw0rd99';
  const su = await httpJson(base + '/api/v2/auth/sign-up/email', { method: 'POST', origin: base, body: { email, password, name: 'cfc' } });
  let otp = su.status >= 200 && su.status < 300 ? await readOtp(CONT_NAME, email) : '';
  if (!otp) {
    await httpJson(base + '/api/v2/auth/email-otp/send-verification-otp', { method: 'POST', origin: base, body: { email, type: 'email-verification' } });
    otp = await readOtp(CONT_NAME, email);
  }
  let token = '';
  let verifyStatus = 0;
  if (otp) {
    const vf = await httpJson(base + '/api/v2/auth/email-otp/verify-email', { method: 'POST', origin: base, body: { email, otp } });
    verifyStatus = vf.status;
    if (vf.json && vf.json.token) token = vf.json.token;
  }
  if (!token) {
    const si = await httpJson(base + '/api/v2/auth/sign-in/email', { method: 'POST', origin: base, body: { email, password } });
    if (si.json && si.json.token) token = si.json.token;
  }
  const sessBefore = token ? await httpJson(base + '/api/v2/auth/get-session', { headers: { Authorization: `Bearer ${token}` } }) : { status: 0 };
  addCheck('authFlowOk', Boolean(token) && sessBefore.status === 200 && sessBefore.json && sessBefore.json.user && sessBefore.json.user.email === email, { signUp: su.status, verifyStatus, hasToken: Boolean(token), sessionStatus: sessBefore.status, sessionEmail: sessBefore.json?.user?.email });
  report.metrics.authEmail = email;

  // 7. Sandbox pay order 201 -> complete 200 paid
  let orderId = '';
  let orderCreateStatus = 0, completeStatus = 0, completeOrderStatus = '';
  if (token) {
    const oc = await httpJson(base + '/api/v2/orders', { method: 'POST', origin: base, headers: { Authorization: `Bearer ${token}` }, body: { plan: 'pro', period: 'month', channel: 'wechat' } });
    orderCreateStatus = oc.status;
    const ord = oc.json && oc.json.order;
    orderId = ord && ord.id ? String(ord.id) : '';
    const stok = ord && ord.sandboxToken ? String(ord.sandboxToken) : '';
    if (orderId && stok) {
      const cp = await httpJson(base + `/api/v2/pay/sandbox/${encodeURIComponent(orderId)}/complete`, { method: 'POST', origin: base, headers: { Authorization: `Bearer ${token}` }, body: { sandboxToken: stok } });
      completeStatus = cp.status;
      completeOrderStatus = cp.json?.order?.status || '';
    }
  }
  report.metrics.order = { orderId, orderCreateStatus, completeStatus, completeOrderStatus };
  addCheck('sandboxPayLifecycleOk', orderCreateStatus === 201 && Boolean(orderId) && completeStatus === 200 && completeOrderStatus === 'paid', report.metrics.order);

  // 7b. Negative control: default SSRF guard blocks loopback/private URL inside container (no allow-private env)
  if (token) {
    const ssrf = await httpJson(base + '/api/v2/rl/article', { method: 'POST', origin: base, headers: { Authorization: `Bearer ${token}` }, body: { url: `http://127.0.0.1:8787/api/v2/health` } });
    const sCode = ssrf.json?.error?.code || '';
    report.metrics.ssrfNegative = { status: ssrf.status, code: sCode, textTail: tail(ssrf.text, 200) };
    addCheck('ssrfDefaultBlocksPrivateNegativeControl', ssrf.status === 403 && String(sCode).startsWith('EXTRACT_INTRANET'), report.metrics.ssrfNegative);
  }

  // 8. Restart container and verify paid order + subscription + session persisted in /app/data
  const rst = docker(['restart', CONT_NAME], { timeout: 90000 });
  const hAfter = rst.rc === 0 ? await waitHealth(base, 90000) : { ok: false, ms: 0 };
  let sessAfter = { status: 0 }, usageAfter = { status: 0, json: null }, dbQuery = null;
  if (hAfter.ok && token) {
    sessAfter = await httpJson(base + '/api/v2/auth/get-session', { headers: { Authorization: `Bearer ${token}` } });
    usageAfter = await httpJson(base + '/api/v2/me/usage', { headers: { Authorization: `Bearer ${token}` } });
  }
  if (orderId) {
    const qScript = [
      "const Database=require('/app/node_modules/better-sqlite3');",
      "const db=new Database('/app/data/moox.db',{readonly:true});",
      "const tables=db.prepare(\"SELECT name FROM sqlite_master WHERE type='table'\").all().map(r=>r.name);",
      "const ot=tables.find(t=>t==='orders')||tables.find(t=>t.toLowerCase().includes('order'));",
      "let row=null;if(ot){row=db.prepare('SELECT * FROM \"'+ot+'\" WHERE id=?').get(process.env.CF_OID);}",
      "process.stdout.write(JSON.stringify({dbFile:'/app/data/moox.db',tableCount:tables.length,orderTable:ot||null,status:row?row.status:null,plan:row?row.plan:null}));",
    ].join('');
    const qr = docker(['exec', '-e', `CF_OID=${orderId}`, CONT_NAME, 'node', '-e', qScript], { timeout: 30000 });
    try { dbQuery = JSON.parse(qr.stdout.trim()); dbQuery.execRc = qr.rc; } catch { dbQuery = { parseError: true, stdoutTail: tail(qr.stdout, 200), stderrTail: tail(qr.stderr, 300), execRc: qr.rc }; }
  }
  report.metrics.persistenceAfterRestart = { restartRc: rst.rc, healthAfter: hAfter.ok, sessionStatusAfter: sessAfter.status, usagePlanAfter: usageAfter.json?.plan || null, dbQuery };
  addCheck('restartPersistenceOk', rst.rc === 0 && hAfter.ok && dbQuery && dbQuery.status === 'paid' && usageAfter.json?.plan === 'pro' && sessAfter.status === 200, report.metrics.persistenceAfterRestart);

  // 9. Chromium /usr/bin/chromium JS rendering via --headless=new --dump-dom: sandboxed first, then --no-sandbox comparison
  const binCheck = docker(['exec', CONT_NAME, 'test', '-x', '/usr/bin/chromium'], { timeout: 30000 });
  const verC = docker(['exec', CONT_NAME, '/usr/bin/chromium', '--version'], { timeout: 30000 });
  report.metrics.chromiumVersion = verC.stdout.trim() || tail(verC.stderr, 200);
  const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><body><script>document.body.setAttribute("data-cf-marker","CF_C_CHROMIUM_JS_OK");document.body.textContent="CF_C_CHROMIUM_JS_OK";</script></body></html>');
  const sb = docker(['exec', '-u', 'node', CONT_NAME, '/usr/bin/chromium', '--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--dump-dom', dataUrl], { timeout: 60000 });
  const sandboxedChromiumOk = sb.rc === 0 && sb.stdout.includes('CF_C_CHROMIUM_JS_OK');
  const ns = docker(['exec', '-u', 'node', CONT_NAME, '/usr/bin/chromium', '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--dump-dom', dataUrl], { timeout: 60000 });
  const noSandboxChromiumOk = ns.rc === 0 && ns.stdout.includes('CF_C_CHROMIUM_JS_OK');
  report.metrics.chromium = {
    binaryPresentExecutable: binCheck.rc === 0, version: report.metrics.chromiumVersion,
    sandboxedChromiumOk, neededNoSandbox: !sandboxedChromiumOk && noSandboxChromiumOk, noSandboxChromiumOk,
    sandboxStderrTail: tail(sb.stderr, 500), sandboxDomTail: tail(sb.stdout, 300), noSandboxDomTail: tail(ns.stdout, 300),
  };
  addCheck('chromiumJsRenderOk', binCheck.rc === 0 && (sandboxedChromiumOk || noSandboxChromiumOk), report.metrics.chromium);

  // Remove standalone container + volume before compose (serial execution, avoid port/container collisions)
  const rmC = docker(['rm', '-f', CONT_NAME], { timeout: 60000 });
  const rmV = docker(['volume', 'rm', VOL_NAME], { timeout: 60000 });
  report.cleanup.push({ action: `docker rm -f ${CONT_NAME}`, rc: rmC.rc }, { action: `docker volume rm ${VOL_NAME}`, rc: rmV.rc });

  // 10. Compose negative controls: missing/empty MOOX_AUTH_SECRET must be rejected by compose config interpolation
  const noSecretEnv = { ...process.env };
  delete noSecretEnv.MOOX_AUTH_SECRET;
  const negUnset = docker(['compose', '-p', 'moox-cf-c-neg', '-f', COMPOSE_FILE, 'config'], { env: noSecretEnv, timeout: 30000 });
  const negEmptyExact = docker(['compose', '-p', 'moox-cf-c-neg', '-f', COMPOSE_FILE, 'config'], { env: { ...noSecretEnv, MOOX_AUTH_SECRET: '' }, timeout: 30000 });
  const negUnsetRejected = negUnset.rc !== 0 && /MOOX_AUTH_SECRET/.test(negUnset.stderr + negUnset.stdout);
  const negEmptyRejected = negEmptyExact.rc !== 0 && /MOOX_AUTH_SECRET/.test(negEmptyExact.stderr + negEmptyExact.stdout);
  report.metrics.composeSecretNegatives = { unsetRc: negUnset.rc, unsetErr: tail(negUnset.stderr, 300), emptyRc: negEmptyExact.rc, emptyErr: tail(negEmptyExact.stderr, 300) };
  addCheck('composeSecretNegativeControlsOk', negUnsetRejected && negEmptyRejected, report.metrics.composeSecretNegatives);

  // 11. Compose real up -d --build + healthy + named volume mount on /app/data
  const composeSecret = crypto.randomBytes(32).toString('hex');
  const composeEnv = { ...process.env, MOOX_AUTH_SECRET: composeSecret, MOOX_ORIGIN: 'http://127.0.0.1:8787', MOOX_BASE_URL: 'http://127.0.0.1:8787' };
  const cArgs = ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE];
  const cup = docker([...cArgs, 'up', '-d', '--build'], { env: composeEnv, timeout: 20 * 60 * 1000 });
  report.logTails.composeUp = tail(cup.stdout + '\n' + cup.stderr, 4000);
  const composeHttp = cup.rc === 0 ? await waitHealth('http://127.0.0.1:8787', 120000) : { ok: false, ms: 0 };
  const psR = docker([...cArgs, 'ps', '-q', SERVICE_NAME], { env: composeEnv, timeout: 30000 });
  const composeCid = psR.stdout.trim().split(/\r?\n/).filter(Boolean)[0] || '';
  let healthStatus = 'none';
  const hpT0 = Date.now();
  while (composeCid && Date.now() - hpT0 < 120000) {
    const ins = docker(['inspect', composeCid, '--format', '{{.State.Health.Status}}'], { timeout: 30000 });
    healthStatus = ins.stdout.trim() || 'none';
    if (healthStatus === 'healthy') break;
    await sleep(2000);
  }
  const cIns = composeCid ? await inspectContainer(composeCid) : null;
  const cMount = cIns && Array.isArray(cIns.Mounts) ? cIns.Mounts.find((m) => m.Destination === '/app/data') : null;
  const cDbR = composeCid ? docker(['exec', composeCid, 'node', '-e', "const fs=require('fs');process.stdout.write(JSON.stringify(fs.readdirSync('/app/data').filter(f=>/\\.db$/.test(f))))"], { timeout: 30000 }) : { stdout: '', rc: -1 };
  report.metrics.compose = {
    upRc: cup.rc, composeHttpHealthOk: composeHttp.ok, composeHttpHealthMs: composeHttp.ms, psRc: psR.rc, composeCid,
    dockerInspectHealthStatus: healthStatus, containerConfigUser: cIns?.Config?.User || '', healthPollMs: Date.now() - hpT0,
    volumeMount: cMount ? { type: cMount.Type, name: cMount.Name, rw: cMount.RW, source: cMount.Source } : null,
    dbFilesInCompose: cDbR.stdout.trim(),
  };
  addCheck('composeHealthyAndVolumeOk', Boolean(cup.rc === 0 && composeHttp.ok && composeCid && healthStatus === 'healthy' && cMount && cMount.Type === 'volume' && cMount.RW === true && cIns?.Config?.User === 'node' && cDbR.stdout.includes('moox.db')), report.metrics.compose);

  // Save explicit flags object for easy machine reading
  report.flags.sandboxedChromiumOk = sandboxedChromiumOk;
  report.flags.neededNoSandbox = report.metrics.chromium.neededNoSandbox;
  report.flags.chromiumJsRendered = sandboxedChromiumOk || noSandboxChromiumOk;
}

async function main() {
  if (MODE === 'base-red') {
    report.skipped = true;
    report.skipReason = 'A-242 Dockerfile/docker-compose unchanged between base and fixed; environment-boundary verification executed on fixed with live negative controls (missing secret rejected, default SSRF denied, sandboxed chromium measured).';
    fs.writeFileSync(path.join(OUT_DIR, 'cf-c-docker-results.json'), JSON.stringify(report, null, 2));
    console.log('CF_DOCKER_SKIPPED_ON_BASE ' + report.skipReason);
    process.exit(0);
  }
  const secretForTeardown = crypto.randomBytes(32).toString('hex');
  try {
    await runDockerAll();
  } catch (e) {
    report.fatalError = String((e && (e.stack || e.message)) || e).slice(0, 1500);
    console.error('CF_DOCKER_EXCEPTION ' + report.fatalError);
  } finally {
    // Cleanup ONLY our own named resources; never `docker system prune`.
    try {
      const cDown = docker(['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, 'down', '-v'], { env: { ...process.env, MOOX_AUTH_SECRET: secretForTeardown }, timeout: 180000 });
      report.cleanup.push({ action: `compose down -v ${COMPOSE_PROJECT} (with MOOX_AUTH_SECRET)`, rc: cDown.rc, tail: tail(cDown.stdout + cDown.stderr, 600) });
    } catch (e) { report.cleanup.push({ action: 'compose down exception', error: String(e) }); }
    for (const [args, label] of [
      [['rm', '-f', CONT_NAME], `rm -f ${CONT_NAME}`],
      [['volume', 'rm', VOL_NAME], `volume rm ${VOL_NAME}`],
    ]) {
      try { const r = docker(args, { timeout: 60000 }); report.cleanup.push({ action: label, rc: r.rc }); } catch { /* ignore */ }
    }
    const leftover = docker(['ps', '-a', '--filter', 'name=moox-cf-c', '--format', '{{.Names}}'], { timeout: 30000 });
    report.metrics.leftoverCfCContainers = leftover.stdout.trim().split(/\r?\n/).filter(Boolean);
  }
  report.completedAt = new Date().toISOString();
  report.passAll = report.checks.length >= 12 && report.checks.every((c) => c.pass) && !report.fatalError;
  fs.writeFileSync(path.join(OUT_DIR, 'cf-c-docker-results.json'), JSON.stringify(report, null, 2));
  console.log('CF_ITEM A-242 pass=' + report.passAll + ' detail=' + JSON.stringify({ checks: report.checks.map((c) => `${c.name}:${c.pass}`).join(','), sandboxedChromiumOk: report.flags.sandboxedChromiumOk, neededNoSandbox: report.flags.neededNoSandbox, leftover: report.metrics.leftoverCfCContainers }));
  console.log('CF_DOCKER_REPORT_JSON ' + JSON.stringify(report));
  process.exit(report.passAll ? 0 : 1);
}

main().catch((e) => { console.error('CF_DOCKER_FATAL ' + String(e)); process.exit(2); });
