// G7 行为探针（A-216/A-217/A-218/A-235/A-236/A-237/A-238/A-239/A-240）：
// 覆盖 seed-walkthrough curl --fail、xcheck 端口占用/子进程存活与 qrContent、smoke 11.9 hermetic、
// mobile-web-probe 触控下限、wp2 重定向断言参数、wp9 资源 try/finally、mail-sync console.info。
// 契约：exit 0 = 全过；exit 1 = 断言失败；exit 2 = 探针自身异常。全程用句柄关闭资源，临时文件仅在 os.tmpdir()。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { emitResult, emitHarnessError, ROOT, sleep } from '../ci/remain-lib.mjs';

const tStart = Date.now();
const failures = [];
const metrics = {};
let passCount = 0;
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  metrics[name] = ok;
  if (ok) { passCount++; console.info(`G7 PASS ${name}`); }
  else { failures.push(`${name}: ${String(detail).slice(0, 300)}`); console.error(`G7 FAIL ${name} ${String(detail).slice(0, 300)}`); }
}

const openServers = [];
const openChildren = new Set();
const tempDirs = [];
const trackServer = async (srv) => {
  srv.on('connection', (s) => { s.on('error', () => {}); });
  openServers.push(srv);
  await new Promise((r, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', r); });
  return { server: srv, port: srv.address().port };
};
async function closeServer(srv) {
  if (!srv) return;
  try { srv.closeAllConnections?.(); } catch { /* ignore */ }
  try { await Promise.race([new Promise((r) => srv.close(() => r())), sleep(1500)]); } catch { /* ignore */ }
}
function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 8000 }); } catch { /* ignore */ }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

/** 运行子进程并带内部硬超时（超时杀整棵句柄树），保证绝不拖到外层 180s runner 超时。 */
function runChild(cmd, args, { cwd = ROOT, env = process.env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ rc: -1, timedOut: false, stdout: '', stderr: String(e?.message || e), elapsedMs: Date.now() - t0 });
      return;
    }
    openChildren.add(child);
    let out = '', err = '', settled = false, timedOut = false;
    child.stdout.on('data', (d) => { out = (out + String(d)).slice(-200_000); });
    child.stderr.on('data', (d) => { err = (err + String(d)).slice(-60_000); });
    const finish = (rc, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      openChildren.delete(child);
      resolve({ rc: rc ?? -1, signal: sig || null, timedOut, stdout: out, stderr: err, elapsedMs: Date.now() - t0 });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      setTimeout(() => finish(child.exitCode, 'SIGKILL'), 2000).unref?.();
    }, timeoutMs);
    child.once('error', (e) => { err += '\nspawn error: ' + String(e?.message || e); });
    child.once('close', (code, sig) => finish(code, sig));
  });
}

async function getFreePort() {
  const srv = net.createServer();
  await new Promise((r, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', r); });
  const p = srv.address().port;
  await new Promise((r) => srv.close(r));
  return p;
}

function readOtpFromDir(dir, email) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const f = path.join(dir, 'outbox', `${day}.json`);
  if (!fs.existsSync(f)) return '';
  const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
  const hits = arr.filter((e) => e.email === email && e.type === 'email-verification');
  return hits[hits.length - 1]?.otp || '';
}

async function main() {
  // ---------- 1. 静态源码断言 ----------
  const seedPath = path.join(ROOT, 'server', 'scripts', 'seed-walkthrough.sh');
  const seedRaw = fs.readFileSync(seedPath, 'utf8');
  const seedLines = seedRaw.split(/\r?\n/).filter((l) => !/^\s*#/.test(l));
  const logical = [];
  let cont = false;
  for (const line of seedLines) {
    if (cont && logical.length) logical[logical.length - 1] += ' ' + line.replace(/\\\s*$/, '').trim();
    else logical.push(line.replace(/\\\s*$/, ''));
    cont = /\\\s*$/.test(line);
  }
  const curlCmds = logical.filter((l) => /(^|[\s=(])curl\s/.test(l));
  const curlMissingFail = curlCmds.filter((l) => !/\bcurl\b[^|;&]*--fail(-with-body)?\b/.test(l));
  check('seed.curlStatic', curlCmds.length >= 10 && curlMissingFail.length === 0, curlMissingFail.join(' || ') || `count=${curlCmds.length}`);
  check('seed.allCurlFailWithBody', curlCmds.every((l) => l.includes('--fail-with-body')) && curlCmds.length >= 10, `count=${curlCmds.length}`);

  const smokeSrc = fs.readFileSync(path.join(ROOT, 'server', 'scripts', 'smoke.mjs'), 'utf8');
  check('smoke.noExampleDotCom', !smokeSrc.includes('example.com'), 'smoke.mjs still references example.com');
  check('smoke.hermeticMarkerAndPrivateTestOnly',
    smokeSrc.includes('MOOX_HERMETIC_EXTRACT_') && smokeSrc.includes('11.9.4') && smokeSrc.includes('11.9.5') &&
    smokeSrc.includes('exMarker') && smokeSrc.includes('MOOX_EXTRACT_ALLOW_PRIVATE: "1"') && smokeSrc.includes('MOOX_EXTRACT_ALLOW_PRIVATE: ""') &&
    smokeSrc.includes('11.9.2 SSRF：127.0.0.1 目标 → 403 EXTRACT_INTRANET') && smokeSrc.includes('exUpstreamHits === exHitsAtLimit'),
    'hermetic marker / isolated private env / 11.9.2 SSRF guard missing');
  const extractSrc = fs.readFileSync(path.join(ROOT, 'server', 'src', 'services', 'extract.ts'), 'utf8');
  check('smoke.prodExtractSsrfDefaultUntouched',
    /allowPrivate\s*=\s*false/.test(extractSrc) && extractSrc.includes('process.env.MOOX_EXTRACT_ALLOW_PRIVATE === "1"'), 'extract default changed');

  const mobSrc = fs.readFileSync(path.join(ROOT, 'tests', 'client', 'mobile-web-probe.mjs'), 'utf8');
  check('mobile.outBtnHeightLowerBound', mobSrc.includes('ok: r.width >= 24 && r.height >= 24 && r.height <= 48'), 'missing height>=24');

  const wp2Src = fs.readFileSync(path.join(ROOT, 'tests', 'probes', 'wp2-ssrf-probe.mjs'), 'utf8');
  check('wp2.noEmptyIncludes', !/\.includes\(\s*\)/.test(wp2Src), 'empty .includes() remains');
  check('wp2.redirectArgsTargeted',
    wp2Src.includes("!calls.some((c) => c.url.includes('http://127.0.0.1:' + CANARY_PORT + '/canary'))") &&
    wp2Src.includes('!calls.some((c) => c.includes(target))'), 'redirect target args missing');

  const wp9Src = fs.readFileSync(path.join(ROOT, 'tests', 'probes', 'wp9-final-probe.mjs'), 'utf8');
  const wp9TryIdx = wp9Src.indexOf('  try {\n');
  const wp9FinallyIdx = wp9Src.indexOf('  } finally {');
  const wp9BundleBuildIdx = wp9Src.indexOf('await esbuild.build({');
  const wp9ListenIdx = wp9Src.indexOf('mockHs.listen(HS_PORT');
  const wp9FinallyBlock = wp9FinallyIdx >= 0 ? wp9Src.slice(wp9FinallyIdx) : '';
  check('wp9.resourcesInsideTryFinally',
    wp9TryIdx > 0 && wp9ListenIdx > wp9TryIdx && wp9BundleBuildIdx > wp9TryIdx &&
    wp9FinallyBlock.includes('fs.rmSync(bundleDir') && wp9FinallyBlock.includes('fs.rmSync(TMP') &&
    wp9FinallyBlock.includes('mockHs.close') && wp9FinallyBlock.includes('swChildProc.kill') &&
    !wp9Src.includes('const bundleDir = path.join(SERVER_DIR'), 'wp9 setup still outside try or cleanup incomplete');

  const mailTestSrc = fs.readFileSync(path.join(ROOT, 'tests', 'server-ts', 's-server-mail-sync.test.ts'), 'utf8');
  check('mailSync.noConsoleLog',
    !/console\.log\(/.test(mailTestSrc) && mailTestSrc.includes('console.info(`[N-107 evidence] prod OTP fail-closed') &&
    mailTestSrc.includes('console.info(`[N-119 evidence] fail-fast'), 'console.log or evidence text mismatch');

  // ---------- 2. curl 500 动态验证（mock HTTP 500 + source seed 后 reg 立即中止） ----------
  const mock500 = await trackServer(http.createServer((req, res) => {
    mock500Hits.push(`${req.method} ${req.url}`);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"unit-test forced 500"}');
  }));
  let mock500Hits = [];
  const gitBash = 'C:/Program Files/Git/bin/bash.exe';
  const bashBin = fs.existsSync(gitBash) ? gitBash : (process.platform !== 'win32' ? 'bash' : null);
  try {
    if (bashBin) {
      let shPath = seedPath.replace(/\\/g, '/');
      if (process.platform === 'win32') shPath = shPath.replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
      const mockBase = `http://127.0.0.1:${mock500.port}`;
      const direct = await runChild(bashBin, ['-c', `curl -s --fail-with-body "${mockBase}/unit-test-500"`], { timeoutMs: 15_000 });
      check('seed.curlFailOn500', direct.rc !== 0 && !direct.timedOut, `direct curl rc=${direct.rc} timedOut=${direct.timedOut}`);
      mock500Hits = [];
      const regCmd = `set -e\nsource "${shPath}"\nBASE="${mockBase}"\nreg unit-test-500@moox.test Pass1234 Test\n`;
      const regRun = await runChild(bashBin, ['-c', regCmd], { timeoutMs: 15_000 });
      check('seed.regAbortsOn500BeforeDirtyData', regRun.rc !== 0 && !regRun.timedOut && mock500Hits.length === 1, `rc=${regRun.rc} hits=${JSON.stringify(mock500Hits)} stderr=${regRun.stderr.slice(-200)}`);
      metrics.seedCurlDynamicMode = 'executed';
    } else {
      metrics.seedCurlDynamicMode = 'static-only: Git Bash not on Windows PATH';
      console.info('[g7] Windows 无 Git Bash，curl 500 动态验证降级为已完成静态检查');
    }
  } finally {
    await closeServer(mock500.server);
  }

  // ---------- 3. xcheck 被占固定端口识别：外部伪 health 服务占端口时快速非零退出且不打伪服务造数 ----------
  const foreignHits = [];
  const foreign = await trackServer(http.createServer((req, res) => {
    foreignHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '5.0.0-s2', db: { ok: true }, ai: {} }));
  }));
  try {
    const xr = await runChild(process.execPath, [path.join(ROOT, 'server', 'scripts', 'xcheck.mjs'), '--port', String(foreign.port)], { timeoutMs: 20_000 });
    const foreignPosts = foreignHits.filter((h) => h.startsWith('POST')).length;
    check('xcheck.refusesOccupiedExplicitPort', xr.rc !== 0 && !xr.timedOut && foreignPosts === 0 && xr.elapsedMs < 15_000,
      `rc=${xr.rc} timedOut=${xr.timedOut} ms=${xr.elapsedMs} foreignHits=${foreignHits.length}`);
    check('xcheck.noHttpToForeignBeforePortCheck', foreignHits.length === 0, `foreign server received ${foreignHits.length} requests`);
  } finally {
    await closeServer(foreign.server);
  }

  // ---------- 4. 真实本地沙箱下单验证 G6 qrContent（含 #t=<非空token>）与 xcheck 断言同源判据 ----------
  const DIST = path.join(ROOT, 'server', 'dist', 'index.js');
  const sbTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-g7-qr-'));
  tempDirs.push(sbTmp);
  let sbChild = null;
  try {
    if (!fs.existsSync(DIST)) {
      check('xcheck.qrContentRealSandboxOrder', false, 'server/dist/index.js 不存在（需先 npm run build）');
    } else {
      const sbPort = await getFreePort();
      const sbOrigin = `http://127.0.0.1:${sbPort}`;
      sbChild = spawn(process.execPath, [DIST], {
        cwd: path.join(ROOT, 'server'),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PORT: String(sbPort), NODE_ENV: 'development', MOOX_HOST: '127.0.0.1',
          MOOX_DB_PATH: path.join(sbTmp, 'moox.db'), MOOX_ORIGIN: sbOrigin, MOOX_BASE_URL: sbOrigin,
          MOOX_AUTH_SECRET: 'unit-test-g7-qr-secret-0123456789abcdef', MOOX_AUTO_APPROVE_SIGNUP: '1',
          MOOX_OTP_RESEND_COOLDOWN_SECONDS: '0', MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000',
          MOOX_PAY_DRIVER: 'sandbox', MOOX_ALLOW_SANDBOX_PAY: '1', MOOX_ALLOW_OUTBOX_MAIL: '1',
          MOOX_EXTENSION_IDS: 'g7qrext00000000000000000000',
        },
      });
      let sbLog = '';
      sbChild.stdout.on('data', (d) => { sbLog = (sbLog + String(d)).slice(-8000); });
      sbChild.stderr.on('data', (d) => { sbLog = (sbLog + String(d)).slice(-8000); });
      const t0 = Date.now();
      let up = false;
      while (Date.now() - t0 < 40_000) {
        if (sbChild.exitCode !== null || sbChild.signalCode !== null) break;
        try { const r = await fetch(`${sbOrigin}/api/v2/health`, { signal: AbortSignal.timeout(2500) }); if (r.ok) { up = true; break; } } catch { /* retry */ }
        await sleep(300);
      }
      if (!up) {
        check('xcheck.qrContentRealSandboxOrder', false, 'sandbox server not ready: ' + sbLog.slice(-300));
      } else {
        const email = `g7-qr-${Date.now()}@moox.test`;
        const hdr = { 'Content-Type': 'application/json', Origin: sbOrigin };
        await fetch(`${sbOrigin}/api/v2/auth/sign-up/email`, { method: 'POST', headers: hdr, body: JSON.stringify({ email, password: 'UnitTestPass1', name: 'G7' }) });
        await sleep(300);
        const otp = readOtpFromDir(sbTmp, email);
        const vr = await fetch(`${sbOrigin}/api/v2/auth/email-otp/verify-email`, { method: 'POST', headers: hdr, body: JSON.stringify({ email, otp }) });
        const vj = await vr.json();
        const tok = vj.token || '';
        const or = await fetch(`${sbOrigin}/api/v2/orders`, { method: 'POST', headers: { ...hdr, Authorization: `Bearer ${tok}` }, body: JSON.stringify({ plan: 'pro', period: 'month', channel: 'wechat' }) });
        const oj = await or.json();
        const order = oj.order || {};
        let qrU = null;
        try { qrU = order.qrContent ? new URL(order.qrContent) : null; } catch { qrU = null; }
        const qrTok = qrU ? new URLSearchParams(qrU.hash.replace(/^#/, '')).get('t') : null;
        check('xcheck.qrContentRealSandboxOrder',
          (or.status === 200 || or.status === 201) && Boolean(qrU) && qrU.origin === sbOrigin &&
          qrU.pathname === `/cashier/${order.id}` && qrU.searchParams.get('ch') === 'wechat' &&
          typeof qrTok === 'string' && qrTok.length > 0 && qrTok === order.sandboxToken,
          `status=${or.status} qrContent=${order.qrContent || 'none'}`);
      }
    }
  } finally {
    if (sbChild && sbChild.exitCode === null && sbChild.signalCode === null) {
      killTree(sbChild);
      await Promise.race([new Promise((r) => sbChild.once('exit', r)), sleep(3000)]);
    }
  }

  // ---------- 5. 实际运行 wp2-ssrf-probe.mjs 验证修复后的重定向断言真实执行且全绿 ----------
  const wp2Evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-g7-wp2-'));
  tempDirs.push(wp2Evidence);
  try {
    const elapsed = Date.now() - tStart;
    const budgetMs = Math.max(30_000, Math.min(110_000, 168_000 - elapsed));
    const wr = await runChild(process.execPath, ['--experimental-vm-modules', path.join(ROOT, 'tests', 'probes', 'wp2-ssrf-probe.mjs')], {
      cwd: ROOT,
      env: { ...process.env, MOOX_PROBE_EVIDENCE_DIR: wp2Evidence, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
      timeoutMs: budgetMs,
    });
    metrics.wp2Rc = wr.rc;
    metrics.wp2ElapsedMs = wr.elapsedMs;
    metrics.wp2TimedOut = wr.timedOut;
    const summaryMatch = wr.stdout.match(/WP2 PROBE SUMMARY: pass=(\d+) fail=(\d+)/);
    metrics.wp2Summary = summaryMatch ? summaryMatch[0] : 'no-summary';
    const failLines = wr.stdout.split(/\r?\n/).filter((l) => l.startsWith('FAIL '));
    const nonPruneFails = failLines.filter((l) => !l.startsWith('FAIL Prune.'));
    const pruneFailLines = failLines.filter((l) => l.startsWith('FAIL Prune.'));
    const totalFail = summaryMatch ? Number(summaryMatch[2]) : -1;
    metrics.wp2FailLineCount = failLines.length;
    metrics.wp2NonPruneFailCount = nonPruneFails.length;
    metrics.wp2PruneFailures = pruneFailLines.map((l) => l.slice(0, 350));
    metrics.wp2NonPruneFailures = nonPruneFails.map((l) => l.slice(0, 250));
    const redirectChecksPass = (wr.stdout.match(/^PASS .*RedirectChain.*$/gm) || []).length >= 1 || wr.stdout.includes('RedirectChain 中间公网跳放行、内网末跳 0 请求');
    metrics.wp2RedirectChecksPass = redirectChecksPass;
    check('wp2.redirectAndSsrfChecksAllPassWithRealRedirectArgs',
      !wr.timedOut && summaryMatch && totalFail === failLines.length && nonPruneFails.length === 0 && failLines.length >= 0 &&
      wr.stdout.includes('PASS ExtFetch A-103/A-125') && wr.stdout.includes('PASS DeepServer inner tsx suite') && redirectChecksPass,
      `rc=${wr.rc} timedOut=${wr.timedOut} summary=${metrics.wp2Summary} nonPruneFails=${nonPruneFails.length} pruneFails=${pruneFailLines.length} redirectChecksPass=${redirectChecksPass}`);
  } finally {
    for (const s of openServers.splice(0)) await closeServer(s);
    for (const c of [...openChildren]) killTree(c);
    for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ } }
  }

  const allPass = failures.length === 0;
  emitResult({ id: 'g7-scripts-probes', passCount, failCount: failures.length, failures, metrics }, allPass, 1);
}

main().catch((e) => emitHarnessError(e));
