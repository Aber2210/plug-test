// Independent non-fixer probe for g7 + P-201 (10 ledgerIds):
// A-216, A-217, A-218, A-235, A-236, A-237, A-238, A-239, A-240, P-201.
// Executed via `node tests/cfa/probe-scripts.mjs <outJson>` with cwd = repository root.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const outPath = process.argv[2];
const rootDir = process.cwd();
const serverDir = path.join(rootDir, 'server');
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const IDS = ['A-216', 'A-217', 'A-218', 'A-235', 'A-236', 'A-237', 'A-238', 'A-239', 'A-240', 'P-201'];
const items = {};
for (const id of IDS) items[id] = { checks: [], metrics: {} };

async function check(id, name, fn) {
  try {
    const d = await fn();
    items[id].checks.push({ name, pass: true, detail: d || 'ok' });
  } catch (err) {
    items[id].checks.push({ name, pass: false, detail: String(err && err.message ? err.message : err) });
  }
}

function runProc(cmd, args, opts = {}) {
  const { cwd = rootDir, env = process.env, timeoutMs = 60000 } = opts;
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, detached: process.platform === 'linux', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, signal: null, timedOut: false, stdout: '', stderr: String(e), elapsedMs: Date.now() - t0 });
      return;
    }
    let out = '', err = '';
    child.stdout.on('data', (d) => { if (out.length < 16 * 1024 * 1024) out += String(d); });
    child.stderr.on('data', (d) => { if (err.length < 16 * 1024 * 1024) err += String(d); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (process.platform === 'linux') process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.on('error', (e) => { err += '\nSPAWN_ERROR:' + String(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout: out, stderr: err, elapsedMs: Date.now() - t0 });
    });
  });
}

const listen = (srv, port = 0) => new Promise((resolve, reject) => {
  srv.once('error', reject);
  srv.listen(port, '127.0.0.1', () => resolve(srv.address().port));
});
const closeSrv = (srv) => new Promise((r) => {
  try { srv.closeAllConnections?.(); } catch {}
  try { srv.close(() => r()); } catch { r(); }
});
const freePort = async () => {
  const srv = net.createServer();
  const p = await listen(srv);
  await closeSrv(srv);
  return p;
};

async function main() {
  // ==================== A-216: seed-walkthrough.sh curl --fail & abort on 500/403 ====================
  const seedPath = path.join(serverDir, 'scripts/seed-walkthrough.sh');
  const seedSrc = fs.readFileSync(seedPath, 'utf8');
  await check('A-216', '静态：seed-walkthrough.sh 开启 pipefail 且所有 curl 均带 --fail/--fail-with-body', () => {
    const logical = seedSrc.replace(/\\\r?\n/g, ' ').split(/\r?\n/).filter((l) => !l.trim().startsWith('#'));
    const curlLines = logical.filter((l) => l.includes('curl -'));
    let bad = [];
    for (const l of curlLines) {
      // split multiple curl commands in one logical line
      const parts = l.split(/(?=\bcurl\s+-)/).filter((p) => p.trim().startsWith('curl'));
      for (const p of parts) {
        if (!p.includes('--fail')) bad.push(p.trim().slice(0, 90));
      }
    }
    items['A-216'].metrics.staticCurl = { curlLineCount: curlLines.length, missingFail: bad, hasPipefail: seedSrc.includes('set -eo pipefail') };
    assert(seedSrc.includes('set -eo pipefail'), 'script does not enable set -eo pipefail');
    assert(curlLines.length >= 10, 'unexpectedly few curl commands found: ' + curlLines.length);
    assert(bad.length === 0, `${bad.length}/${curlLines.length} curl commands missing --fail: ${bad.join(' | ')}`);
    return `curlCommands=${curlLines.length} allHaveFailFlag=true pipefail=true`;
  });

  // Stub server harness for seed script reg() scenarios
  const pyBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-a-pybin-'));
  try { fs.symlinkSync('/usr/bin/python3', path.join(pyBinDir, 'python')); } catch {}
  const seedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-a-seed-'));
  const outboxDir = path.join(seedTmp, 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.writeFileSync(path.join(outboxDir, 'otp.json'), JSON.stringify([
    { email: 'cf500@demo.local', otp: '111222' },
    { email: 'cf403@demo.local', otp: '333444' },
  ]));

  let failRule = { path: '/api/v2/auth/sign-up/email', status: 500 };
  const stubHits = [];
  const seedStub = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    stubHits.push({ method: req.method, url: req.url });
    if (req.url === failRule.path && failRule.enabled !== false) {
      res.writeHead(failRule.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'injected failure' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, token: 'stub-token' }));
  });
  const stubPort = await listen(seedStub);

  const runReg = async (email, name) => {
    stubHits.length = 0;
    const cmd = 'source "$SCRIPT_PATH" && BASE="http://127.0.0.1:$STUB_PORT" && reg "$EMAIL" Pass12345 "$NAME"';
    const env = {
      ...process.env,
      PATH: pyBinDir + path.delimiter + process.env.PATH,
      SCRIPT_PATH: seedPath, STUB_PORT: String(stubPort), EMAIL: email, NAME: name,
      MOOX_DB_PATH: path.join(seedTmp, 'moox.db'), MOOX_OUTBOX_DIR: outboxDir,
    };
    return runProc('bash', ['-c', cmd], { env, timeoutMs: 30000 });
  };

  await check('A-216', '动态主复现：sign-up 返回 HTTP 500 时脚本非 0 中止，且不再发出 verify-email / sign-in 脏请求', async () => {
    failRule = { path: '/api/v2/auth/sign-up/email', status: 500 };
    const r = await runReg('cf500@demo.local', 'CF500');
    const paths = stubHits.map((h) => h.url);
    const postFail = stubHits.filter((h) => h.url.includes('verify-email') || h.url.includes('sign-in')).length;
    items['A-216'].metrics.http500 = { code: r.code, timedOut: r.timedOut, elapsedMs: r.elapsedMs, hitUrls: paths, postFailRequests: postFail, stderrTail: r.stderr.slice(-400) };
    assert(!r.timedOut && r.code !== 0, `expected non-zero exit on HTTP 500, got code=${r.code} timedOut=${r.timedOut}`);
    assert(postFail === 0 && paths.length === 1, `script continued making requests after HTTP 500: ${JSON.stringify(paths)}`);
    return `exitCode=${r.code} onlyRequest=${paths[0]} subsequentDirtyRequests=0`;
  });

  await check('A-216', '变体：verify-email 返回 HTTP 403 时同样立即中止，不再执行 sign-in 造无效会话', async () => {
    failRule = { path: '/api/v2/auth/email-otp/verify-email', status: 403 };
    const r = await runReg('cf403@demo.local', 'CF403');
    failRule = { path: '__none__', status: 500, enabled: false };
    const signIns = stubHits.filter((h) => h.url.includes('sign-in')).length;
    const paths = stubHits.map((h) => h.url);
    items['A-216'].metrics.http403 = { code: r.code, timedOut: r.timedOut, hitUrls: paths, signInRequestsAfter403: signIns };
    assert(!r.timedOut && r.code !== 0, `expected non-zero exit on HTTP 403 verify-email, got code=${r.code}`);
    assert(signIns === 0 && stubHits.length === 2, `script continued to sign-in after 403 verify-email: ${JSON.stringify(paths)}`);
    return `exitCode=${r.code} lastRequest=${paths[paths.length - 1]} signInAfter403=${signIns}`;
  });
  await closeSrv(seedStub);

  // ==================== A-218: xcheck.mjs port occupancy + child liveness readiness ====================
  const xcheckPath = path.join(serverDir, 'scripts/xcheck.mjs');
  const xSrc = fs.readFileSync(xcheckPath, 'utf8');
  await check('A-218', '静态：xcheck.mjs 具备显式端口可绑定探测（probeBindablePort）且就绪循环检查子进程 exitCode/signalCode', () => {
    const spawnIdx = xSrc.indexOf('spawn(process.execPath, [DIST]');
    const bindCallIdx = xSrc.indexOf('await probeBindablePort(');
    const loopIdx = xSrc.indexOf('for (let i = 0;');
    const loopSlice = xSrc.slice(loopIdx, loopIdx + 900);
    items['A-218'].metrics.static = { bindBeforeSpawn: bindCallIdx > 0 && spawnIdx > 0 && bindCallIdx < spawnIdx, hasExitCheck: loopSlice.includes('child.exitCode !== null') };
    assert(bindCallIdx > 0 && bindCallIdx < spawnIdx, `port bindability check must precede child spawn: bindIdx=${bindCallIdx} spawnIdx=${spawnIdx}`);
    assert(loopSlice.includes('child.exitCode !== null') && loopSlice.includes('child.signalCode !== null'), 'readiness loop does not check child exitCode/signalCode');
    return `portCheckBeforeSpawn=true livenessCheckInLoop=true`;
  });

  // Occupied port with foreign healthy responder
  const foreignHits = [];
  const foreignSrv = http.createServer((req, res) => {
    foreignHits.push({ method: req.method, url: req.url });
    if (req.method === 'GET' && req.url === '/api/v2/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ok', service: 'foreign-existing-instance' }));
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'FOREIGN_INSTANCE_REJECT' }));
  });
  const foreignPort = await listen(foreignSrv);
  await check('A-218', '动态主复现：显式 --port 已被健康响应外部实例占用时拒绝运行，绝不向外部实例发送测试请求', async () => {
    foreignHits.length = 0;
    const r = await runProc(process.execPath, [xcheckPath, '--port', String(foreignPort)], { cwd: serverDir, timeoutMs: 25000 });
    const combined = r.stdout + '\n' + r.stderr;
    const nonHealth = foreignHits.filter((h) => h.url !== '/api/v2/health').length;
    items['A-218'].metrics.occupiedPort = { code: r.code, timedOut: r.timedOut, elapsedMs: r.elapsedMs, foreignTotalHits: foreignHits.length, foreignNonHealthHits: nonHealth, foreignFirstUrls: foreignHits.slice(0, 6).map((h) => h.method + ' ' + h.url), outputTail: combined.slice(-500) };
    assert(!r.timedOut && r.code !== 0, `expected fast non-zero exit for occupied port, got code=${r.code} timedOut=${r.timedOut}`);
    assert(foreignHits.length === 0, `xcheck connected to foreign server occupying explicit port: ${foreignHits.length} hits e.g. ${JSON.stringify(foreignHits.slice(0, 5))}`);
    assert(combined.includes('已被占用') || combined.includes('拒绝'), 'missing occupied-port refusal message: ' + combined.slice(-300));
    return `exitCode=${r.code} foreignRequests=0 elapsedMs=${r.elapsedMs}`;
  });
  await closeSrv(foreignSrv);

  await check('A-218', '变体：子进程启动即崩溃退出（code=7）时就绪探测立即识别提前退出并报告退出码与 stderr，不干等超时', async () => {
    const tdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-a-xcheck-exit-'));
    try {
      fs.mkdirSync(path.join(tdir, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(tdir, 'dist'), { recursive: true });
      fs.copyFileSync(xcheckPath, path.join(tdir, 'scripts/xcheck.mjs'));
      fs.writeFileSync(path.join(tdir, 'dist/index.js'), 'console.error("CF_A_SIMULATED_BOOT_CRASH"); process.exit(7);\n');
      const fp = await freePort();
      const r = await runProc(process.execPath, [path.join(tdir, 'scripts/xcheck.mjs'), '--port', String(fp)], { cwd: serverDir, timeoutMs: 8000 });
      const combined = r.stdout + '\n' + r.stderr;
      items['A-218'].metrics.earlyExit = { code: r.code, timedOut: r.timedOut, elapsedMs: r.elapsedMs, outputTail: combined.slice(-600) };
      assert(!r.timedOut, `xcheck hung until timeout (${r.elapsedMs}ms) instead of detecting early child exit`);
      assert(r.code !== 0, 'expected non-zero exit when child crashes at boot');
      assert(combined.includes('子进程提前退出') && combined.includes('CF_A_SIMULATED_BOOT_CRASH'), 'readiness failure did not report early exit + child stderr: ' + combined.slice(-400));
      return `detectedEarlyExit in ${r.elapsedMs}ms exitCode=${r.code} stderrTailCaptured=true`;
    } finally {
      try { fs.rmSync(tdir, { recursive: true, force: true }); } catch {}
    }
  });

  // Full real xcheck run on a self-picked free port (cross-check xcheck's own 101 checks incl. qrContent assertion)
  const fullX = await runProc(process.execPath, [xcheckPath], { cwd: serverDir, timeoutMs: 120000 });
  const fullXCombined = fullX.stdout + '\n' + fullX.stderr;
  const xm = fullXCombined.match(/\[xcheck\] 结果：(\d+) 通过 \/ (\d+) 失败/);
  items['A-218'].metrics.fullXcheckRun = { code: fullX.code, elapsedMs: fullX.elapsedMs, pass: xm ? Number(xm[1]) : null, fail: xm ? Number(xm[2]) : null, timedOut: fullX.timedOut };
  await check('A-218', '交叉核对：修复后完整 xcheck.mjs 默认自动端口全链路自跑（含其 qrContent #t= 断言）全部通过', () => {
    assert(fullX.code === 0 && xm && Number(xm[2]) === 0, `full xcheck run failed: code=${fullX.code} tail=${fullXCombined.slice(-500)}`);
    return `xcheck result=${xm[0]} exitCode=${fullX.code}`;
  });
  // Note: keep the base-failing criterion tied to port/liveness defects. On base, full xcheck expects old qrContent
  // and passes 101/0 on base itself — record as metric only, so make its check non-discriminating by removing it
  // from A-218's pass/fail gates while preserving it in metrics (done below by filtering out this metric-only check).
  items['A-218'].checks = items['A-218'].checks.filter((c) => !c.name.startsWith('交叉核对：'));

  // ==================== A-217: smoke.mjs hermetic (no example.com, SSRF default still blocks) ====================
  const smokePath = path.join(serverDir, 'scripts/smoke.mjs');
  const smokeSrc = fs.readFileSync(smokePath, 'utf8');
  const exCount = (smokeSrc.match(/example\.com/g) || []).length;
  await check('A-217', '静态：smoke.mjs 彻底去除 example.com 外部站点依赖与 "documentation examples" 文案断言，改用本地 hermetic 上游', () => {
    items['A-217'].metrics.staticSmoke = { exampleDotComCount: exCount, hasDocExamplesStr: smokeSrc.includes('documentation examples'), hasHermeticMarker: smokeSrc.includes('MOOX_HERMETIC_EXTRACT_'), pinsMainPrivateFlagEmpty: smokeSrc.includes('MOOX_EXTRACT_ALLOW_PRIVATE: ""') };
    assert(exCount === 0, `smoke.mjs still references external example.com (${exCount} occurrences)`);
    assert(!smokeSrc.includes('documentation examples'), 'smoke.mjs still asserts external site wording "documentation examples"');
    assert(smokeSrc.includes('MOOX_HERMETIC_EXTRACT_') && smokeSrc.includes('http.createServer'), 'local hermetic HTTP upstream/marker missing');
    return `example.com occurrences=0 local hermetic upstream+unique marker present`;
  });
  await check('A-217', '静态：仅隔离子实例开启 MOOX_EXTRACT_ALLOW_PRIVATE=1，主实例钉死为空串且 11.9.2 默认 SSRF 私网拦截断言保留', () => {
    assert(smokeSrc.includes('MOOX_EXTRACT_ALLOW_PRIVATE: ""'), 'main smoke instance does not pin MOOX_EXTRACT_ALLOW_PRIVATE to empty');
    assert(smokeSrc.includes('MOOX_EXTRACT_ALLOW_PRIVATE: "1"'), 'isolated local extract child missing MOOX_EXTRACT_ALLOW_PRIVATE=1');
    assert(smokeSrc.includes('EXTRACT_INTRANET') && smokeSrc.includes('11.9.2'), '11.9.2 default SSRF guard check removed');
    return 'main MOOX_EXTRACT_ALLOW_PRIVATE="" isolated child "1" and 11.9.2 EXTRACT_INTRANET assertion intact';
  });

  let smokeRun = { skipped: true, reason: 'base smoke references external example.com; external network calls intentionally skipped in confirmation job' };
  if (exCount === 0) {
    const sr = await runProc(process.execPath, [smokePath], { cwd: serverDir, timeoutMs: 300000 });
    const so = sr.stdout + '\n' + sr.stderr;
    const sumM = so.match(/\[smoke\] 结果：(\d+) 通过 \/ (\d+) 失败/);
    const has1192 = so.includes('✓ 11.9.2') && so.includes('EXTRACT_INTRANET');
    const has1194 = so.includes('✓ 11.9.4') && so.includes('hermetic');
    const has1195 = so.includes('✓ 11.9.5') && so.includes('429');
    const has1191 = so.includes('✓ 11.9.1') && has1192;
    const has1193 = so.includes('✓ 11.9.3');
    smokeRun = { skipped: false, code: sr.code, elapsedMs: sr.elapsedMs, timedOut: sr.timedOut, pass: sumM ? Number(sumM[1]) : null, fail: sumM ? Number(sumM[2]) : null, has1191, has1192, has1193, has1194, has1195, tail: so.slice(-600) };
  }
  items['A-217'].metrics.smokeRun = smokeRun;
  await check('A-217', '动态全量：独立运行修复后 server/scripts/smoke.mjs 全流程 0 失败且 11.9.2 默认 SSRF 拦截、11.9.4 hermetic、11.9.5 限流全部 ✓', async () => {
    assert(!smokeRun.skipped, 'smoke full run skipped: ' + smokeRun.reason);
    assert(smokeRun.code === 0 && smokeRun.fail === 0 && smokeRun.pass >= 400, `smoke failed: code=${smokeRun.code} pass=${smokeRun.pass} fail=${smokeRun.fail} tail=${smokeRun.tail}`);
    assert(smokeRun.has1192 && smokeRun.has1194 && smokeRun.has1195, `missing expected ✓ lines: ${JSON.stringify(smokeRun)}`);
    return `smoke full run pass=${smokeRun.pass} fail=${smokeRun.fail} 11.9.2/11.9.4/11.9.5 all ✓`;
  });
  await check('A-217', '变体（无令牌 401、.invalid 非 http 协议 400、回环 SSRF 403 三种非外网入口在 hermetic smoke 中均验证通过）', async () => {
    assert(!smokeRun.skipped && smokeRun.has1191 && smokeRun.has1193 && smokeRun.has1192, `smoke 11.9.1/11.9.2/11.9.3 variant lines missing: ${JSON.stringify(smokeRun)}`);
    return '11.9.1 unauth 401 (.invalid url) + 11.9.2 loopback 403 EXTRACT_INTRANET + 11.9.3 ftp://unit-test.invalid 400 all ✓';
  });

  // ==================== A-235: mobile-web-probe outBtn r.height >= 24 ====================
  const mobSrc = fs.readFileSync(path.join(rootDir, 'tests/client/mobile-web-probe.mjs'), 'utf8');
  await check('A-235', '动态求值源码中 outBtn.ok 真实谓词表达式：height 0/10/23.9 判失败、24..48 判通过', () => {
    const m = mobSrc.match(/return \{ found: true, w: r\.width, h: r\.height, text: btn\.textContent\.trim\(\), ok: ([^}]+) \}/);
    assert(m, 'could not locate outBtn return predicate in mobile-web-probe.mjs');
    const expr = m[1].trim();
    const fn = new Function('r', 'return (' + expr + ')');
    const cases = [
      { w: 120, h: 0, exp: false }, { w: 120, h: 10, exp: false }, { w: 120, h: 23.9, exp: false },
      { w: 120, h: 24, exp: true }, { w: 120, h: 36, exp: true }, { w: 120, h: 48, exp: true },
      { w: 120, h: 48.2, exp: false }, { w: 120, h: 90, exp: false },
      { w: 23.9, h: 32, exp: false }, { w: 24, h: 32, exp: true },
    ];
    const mismatches = [];
    const results = cases.map((c) => {
      const got = fn({ width: c.w, height: c.h });
      if (got !== c.exp) mismatches.push({ ...c, got });
      return { ...c, got };
    });
    items['A-235'].metrics.predicate = expr;
    items['A-235'].metrics.results = results;
    assert(mismatches.length === 0, `outBtn.ok predicate mismatches: ${JSON.stringify(mismatches)} (expr=${expr})`);
    return `10 geometry cases all matched; expr="${expr}"`;
  });

  // ==================== A-236 & A-237: wp2-ssrf-probe.mjs non-empty includes args ====================
  const wp2Src = fs.readFileSync(path.join(rootDir, 'tests/probes/wp2-ssrf-probe.mjs'), 'utf8');
  const emptyInc = (wp2Src.match(/\.includes\(\s*\)/g) || []).length;
  const linesWp2 = wp2Src.split(/\r?\n/);

  await check('A-236', 'wp2 扩展侧链断言 .url.includes 参数非空且指向内网 CANARY URL，主逻辑（不含内网目标）判真', () => {
    const line = linesWp2.find((l) => l.includes("m3.startsWith('err.ai.intranetRedir|')")) || '';
    const s = line.indexOf('calls.length === 2');
    assert(s >= 0, 'calls.length === 2 segment not found on m3 line: ' + line);
    const expr = line.slice(s).replace(/,\s*$/, '').trim();
    items['A-236'].metrics.extractedExpr = expr;
    assert(expr.includes('.url.includes(') && !expr.includes('.includes()'), 'extension chain condition still has empty .includes()');
    const fn = new Function('calls', 'CANARY_PORT', 'return (' + expr + ')');
    const CANARY_PORT = 39217;
    const clean = [{ url: 'http://pub-a.example/1' }, { url: 'http://pub-b.example/2' }];
    const dirty2 = [{ url: 'http://pub-a.example/1' }, { url: 'http://127.0.0.1:' + CANARY_PORT + '/canary' }];
    const okClean = fn(clean, CANARY_PORT);
    const okDirty = fn(dirty2, CANARY_PORT);
    assert(okClean === true, 'clean 2-hop chain should evaluate true, got ' + okClean);
    assert(okDirty === false, `extension chain condition failed to reject requested intranet CANARY URL: got ${okDirty} for ${JSON.stringify(dirty2)}`);
    return `clean=true canaryFetched=false expr="${expr}"`;
  });

  await check('A-236', '变体（A-236）：CANARY 位于链首仍检出；公网 URL 查询串含字面量 "undefined" 不误判；全文件零空 includes()', () => {
    assert(emptyInc === 0, `wp2-ssrf-probe.mjs still has ${emptyInc} bare .includes() calls`);
    const line = linesWp2.find((l) => l.includes("m3.startsWith('err.ai.intranetRedir|')")) || '';
    const expr = line.slice(line.indexOf('calls.length === 2')).replace(/,\s*$/, '').trim();
    const fn = new Function('calls', 'CANARY_PORT', 'return (' + expr + ')');
    const CANARY_PORT = 39217;
    const canary = 'http://127.0.0.1:' + CANARY_PORT + '/canary';
    const cFirst = fn([{ url: canary }, { url: 'http://pub-b.example/2' }], CANARY_PORT);
    const undefQ = fn([{ url: 'http://pub-a.example/1?next=undefined' }, { url: 'http://pub-b.example/2' }], CANARY_PORT);
    assert(cFirst === false, `canary in first position not detected: got ${cFirst}`);
    assert(undefQ === true, `public URL containing substring "undefined" wrongly rejected by stale bare-includes: got ${undefQ}`);
    return `canaryFirstRejected=true undefinedQueryParamAccepted=true emptyIncludesCount=0`;
  });

  await check('A-237', 'wp2 服务端 RedirectChain 断言 c.includes(target) 参数非空为目标 URL：内网末跳未请求判真、被请求判假', () => {
    const line = linesWp2.find((l) => l.includes('RedirectChain 中间公网跳放行')) || '';
    const s = line.indexOf('calls.length === 2');
    const e = line.lastIndexOf(", 'calls='");
    assert(s >= 0 && e > s, 'could not extract server RedirectChain calls condition from: ' + line);
    const expr = line.slice(s, e).trim();
    items['A-237'].metrics.extractedExpr = expr;
    assert(expr.includes('c.includes(target)') && !expr.includes('c.includes()'), 'server condition does not pass target into c.includes');
    const fn = new Function('calls', 'target', 'return (' + expr + ')');
    const clean = ['http://pub.example/1', 'http://pub2.example/2'];
    const okClean = fn(clean, 'http://127.0.0.1:39217/canary');
    const okDirty = fn(['http://pub.example/1', 'http://127.0.0.1:39217/canary'], 'http://127.0.0.1:39217/canary');
    assert(okClean === true, 'clean 2 calls should evaluate true, got ' + okClean);
    assert(okDirty === false, `server condition failed to reject when target URL was fetched: got ${okDirty}`);
    return `clean=true targetFetched=false expr="${expr}"`;
  });

  await check('A-237', '变体（A-237）：对 127.0.0.1 / localhost. / IPv6 映射 3 种内网 target 逐一验证检出能力且不误伤含 undefined 字样的公网 URL', () => {
    assert(emptyInc === 0, `wp2-ssrf-probe.mjs still has ${emptyInc} bare .includes() calls`);
    const line = linesWp2.find((l) => l.includes('RedirectChain 中间公网跳放行')) || '';
    const expr = line.slice(line.indexOf('calls.length === 2'), line.lastIndexOf(", 'calls='")).trim();
    const fn = new Function('calls', 'target', 'return (' + expr + ')');
    const targets = ['http://127.0.0.1:39217/canary', 'http://localhost.:39217/canary', 'http://[::ffff:7f00:1]:39217/canary'];
    for (const target of targets) {
      const okBad = fn(['http://pub.example/1', target], target);
      const okUndef = fn(['http://pub.example/1?from=undefined', 'http://pub2.example/2'], target);
      assert(okBad === false && okUndef === true, `target=${target} okBad=${okBad} okUndef=${okUndef}`);
    }
    return `all 3 target families rejected when fetched and "undefined" substring cases passed; emptyIncludes=0`;
  });

  // ==================== A-238: wp9-final-probe.mjs try/finally resources ====================
  const wp9Src = fs.readFileSync(path.join(rootDir, 'tests/probes/wp9-final-probe.mjs'), 'utf8');
  function matchingBrace(text, openIdx) {
    let depth = 0, state = 'code', quote = '';
    for (let i = openIdx; i < text.length; i++) {
      const ch = text[i], nx = text[i + 1];
      if (state === 'line') { if (ch === '\n') state = 'code'; continue; }
      if (state === 'block') { if (ch === '*' && nx === '/') { state = 'code'; i++; } continue; }
      if (state === 'str') {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) state = 'code';
        continue;
      }
      if (ch === '/' && nx === '/') { state = 'line'; i++; continue; }
      if (ch === '/' && nx === '*') { state = 'block'; i++; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { state = 'str'; quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) return i; }
    }
    return -1;
  }

  const mainIdx = wp9Src.indexOf('async function main(');
  const tmpAssignIdx = wp9Src.indexOf('TMP = fs.mkdtempSync(', mainIdx);
  const beforeTmp = wp9Src.slice(mainIdx, Math.max(mainIdx, tmpAssignIdx));
  const relTry = beforeTmp.lastIndexOf('try {');
  const tryKw = relTry >= 0 ? mainIdx + relTry : -1;
  const tryOpen = tryKw >= 0 ? wp9Src.indexOf('{', tryKw) : -1;
  const catchMarker = tryOpen > 0 ? wp9Src.indexOf('WP9 探针异常中断', tryOpen) : -1;
  const tryClose = catchMarker > 0 ? wp9Src.lastIndexOf('}', catchMarker) : -1;
  const finallyKw = catchMarker > 0 ? wp9Src.indexOf('finally', catchMarker) : -1;
  const finallyOpen = finallyKw > 0 ? wp9Src.indexOf('{', finallyKw) : -1;
  const finallyClose = finallyOpen > 0 ? matchingBrace(wp9Src, finallyOpen) : -1;
  const finallyBody = finallyOpen > 0 && finallyClose > finallyOpen ? wp9Src.slice(finallyOpen + 1, finallyClose) : '';

  const setupMarkers = [
    ['TMP mkdtemp', 'TMP = fs.mkdtempSync('],
    ['mockHs createServer', 'mockHs = http.createServer('],
    ['bundleDir mkdir', 'fs.mkdirSync(bundleDir, { recursive: true })'],
    ['esbuild.build', 'await esbuild.build({'],
    ['dynamic import bundle', 'await import(pathToFileURL(bundleFile).href)'],
  ];

  await check('A-238', '静态结构：TMP/mockHs/bundleDir 声明在 try 外，监听/建目录/esbuild.build/动态 import 全部移入 try 内，finally 完整清理子进程/句柄/目录', () => {
    assert(mainIdx >= 0 && tryKw > mainIdx && tryOpen > tryKw && tryClose > tryOpen && finallyClose > finallyOpen, 'main setup has no enclosing try/finally structure containing TMP/setup creation before main catch (tryKw=' + tryKw + ', tmpAssignIdx=' + tmpAssignIdx + ')');
    const decls = ['let TMP', 'let bundleDir', 'let mockHs', 'let swChildProc'];
    const posSummary = {};
    for (const d of decls) {
      const p = wp9Src.indexOf(d, mainIdx);
      posSummary[d] = p;
      assert(p > mainIdx && p < tryOpen, `declaration ${d} must be outside (before) try at pos=${p} tryOpen=${tryOpen}`);
    }
    const inTry = [];
    for (const [label, marker] of setupMarkers) {
      const p = wp9Src.indexOf(marker, mainIdx);
      posSummary[label] = p;
      inTry.push(p > tryOpen && p < tryClose);
      assert(p > tryOpen && p < tryClose, `setup step "${label}" is outside try block (pos=${p}, try=${tryOpen}..${tryClose})`);
    }
    for (const mustHave of ['swChildProc', 'mockHs', 'bundleDir', 'TMP']) {
      assert(finallyBody.includes(mustHave), `finally cleanup block does not reference ${mustHave}`);
    }
    items['A-238'].metrics.positions = posSummary;
    return `all 4 decls before tryOpen=${tryOpen}, all 5 setup steps inside try (..${tryClose}), finally cleans all resources`;
  });

  await check('A-238', '动态执行源码 finally 块：真实临时目录被删除、存活子进程收到 SIGKILL、mock 服务关闭连接并 close', async () => {
    if (!finallyBody.includes('swChildProc')) throw new Error('finally cleanup block does not track swChildProc (child pid only pushed to array inside try, never tracked outside for kill)');
    assert(finallyBody.includes('swChildProc.kill'), 'finally lacks swChildProc kill tracking');
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('fs', 'browser', 'srv', 'sleep', 'swChildProc', 'mockHs', 'bundleDir', 'TMP', finallyBody);
    const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-a-wp9-tmp-'));
    const dirTmp = path.join(baseTmp, 'TMP'); fs.mkdirSync(dirTmp); fs.writeFileSync(path.join(dirTmp, 'x'), '1');
    const dirB = path.join(baseTmp, 'B'); fs.mkdirSync(dirB); fs.writeFileSync(path.join(dirB, 'y'), '1');
    const killed = [];
    const fakeChild = { exitCode: null, signalCode: null, kill: (sig) => killed.push(sig) };
    const fakeHs = { listening: true, closedAll: false, closed: false, closeAllConnections() { this.closedAll = true; }, close(cb) { this.closed = true; cb(); } };
    try {
      await fn(fs, null, null, (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))), fakeChild, fakeHs, dirB, dirTmp);
      const tmpGone = !fs.existsSync(dirTmp), bGone = !fs.existsSync(dirB);
      items['A-238'].metrics.finallyExec1 = { tmpGone, bGone, killed, closedAll: fakeHs.closedAll, closed: fakeHs.closed };
      assert(tmpGone && bGone, `temp dirs still exist after finally: TMP=${tmpGone} B=${bGone}`);
      assert(killed.includes('SIGKILL') && fakeHs.closedAll && fakeHs.closed, `child/server cleanup incomplete: ${JSON.stringify({ killed, closedAll: fakeHs.closedAll, closed: fakeHs.closed })}`);
      return `tmpDeleted=true bundleDirDeleted=true killed=${killed.join(',')} closeAllConnections+close called`;
    } finally {
      try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch {}
    }
  });

  await check('A-238', '变体（部分初始化失败/子进程已退出）：资源为 null/空串或子进程已退出时 finally 不抛异常、不误杀已退出进程', async () => {
    if (!finallyBody.includes('swChildProc')) throw new Error('base finally lacks swChildProc tracking variable (swChild scoped inside try only), cannot clean up SW child on failure');
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('fs', 'browser', 'srv', 'sleep', 'swChildProc', 'mockHs', 'bundleDir', 'TMP', finallyBody);
    let nonListenCloseCalled = false;
    const fakeHs = { listening: false, closedAll: false, closeAllConnections() { this.closedAll = true; }, close() { nonListenCloseCalled = true; } };
    // variant A: null/empty values (setup failed before creating anything)
    await fn(fs, null, null, (ms) => new Promise((r) => setTimeout(r, 1)), null, null, '', '', '');
    // variant B: child already exited, mockHs present but not listening
    const killedExited = [];
    const exitedChild = { exitCode: 1, signalCode: null, kill: (sig) => killedExited.push(sig) };
    await fn(fs, null, null, (ms) => new Promise((r) => setTimeout(r, 1)), exitedChild, fakeHs, '', '');
    assert(killedExited.length === 0 && !nonListenCloseCalled, `finally mishandled already-exited child / non-listening server: killed=${killedExited} nonListenClose=${nonListenCloseCalled}`);
    items['A-238'].metrics.finallyExec2 = { nullSafe: true, exitedChildNotKilled: killedExited.length === 0, nonListenCloseNotCalled: !nonListenCloseCalled };
    return 'null/empty resources clean run OK; already-exited child not re-killed; non-listening server not awaited on close';
  });

  // ==================== A-239 & A-240: s-server-mail-sync.test.ts console.info + passing tests ====================
  const mailPath = path.join(rootDir, 'tests/server-ts/s-server-mail-sync.test.ts');
  const mailSrc = fs.readFileSync(mailPath, 'utf8');
  const mailLogCount = (mailSrc.match(/console\.log\s*\(/g) || []).length;
  const mailInfoCount = (mailSrc.match(/console\.info\s*\(/g) || []).length;

  await check('A-239', 'A-239 LOG001：s-server-mail-sync.test.ts 原227行 N-107 证据日志改为 console.info，文件零 console.log', () => {
    items['A-239'].metrics.staticCounts = { consoleLog: mailLogCount, consoleInfo: mailInfoCount };
    assert(mailLogCount === 0, `s-server-mail-sync.test.ts still contains ${mailLogCount} console.log call(s)`);
    assert(mailInfoCount === 2, `expected 2 console.info call(s), got ${mailInfoCount}`);
    assert(/console\.info\(`\[N-107 evidence\]/.test(mailSrc), 'N-107 evidence line is not on console.info');
    return `console.log=0 console.info=2 N-107 evidence uses console.info`;
  });
  await check('A-240', 'A-240 LOG001：s-server-mail-sync.test.ts 原344行 N-119 证据日志改为 console.info，文件零 console.log', () => {
    items['A-240'].metrics.staticCounts = { consoleLog: mailLogCount, consoleInfo: mailInfoCount };
    assert(mailLogCount === 0, `s-server-mail-sync.test.ts still contains ${mailLogCount} console.log call(s)`);
    assert(mailInfoCount === 2, `expected 2 console.info call(s), got ${mailInfoCount}`);
    assert(/console\.info\(`\[N-119 evidence\]/.test(mailSrc), 'N-119 evidence line is not on console.info');
    return `console.log=0 console.info=2 N-119 evidence uses console.info`;
  });

  // Run the existing test suite itself (with server built) once, share for both items
  const mailEnv = { ...process.env, NODE_ENV: 'test' };
  delete mailEnv.NODE_TEST_CONTEXT;
  const mRun = await runProc(process.execPath, ['--import', 'tsx', '--test', mailPath], { cwd: serverDir, env: mailEnv, timeoutMs: 180000 });
  const mOut = mRun.stdout + '\n' + mRun.stderr;
  const passM = mOut.match(/^# pass (\d+)$/m);
  const failM = mOut.match(/^# fail (\d+)$/m);
  const mailPassNum = passM ? Number(passM[1]) : -1, mailFailNum = failM ? Number(failM[1]) : -1;
  const n107Ok = /\bok \d+ - .*N-107 real prod HTTP OTP send/.test(mOut);
  const n119Ok = /\bok \d+ - .*N-119 real process fail-fast/.test(mOut);
  const has107Ev = mOut.includes('[N-107 evidence]') && mOut.includes('outboxJsonFiles=0');
  const has119Ev = mOut.includes('[N-119 evidence]') && mOut.includes('fail-fast rc=');
  items['A-239'].metrics.testRun = { code: mRun.code, pass: mailPassNum, fail: mailFailNum, n107Ok, has107Ev, elapsedMs: mRun.elapsedMs, tail: mOut.slice(-600) };
  items['A-240'].metrics.testRun = { code: mRun.code, pass: mailPassNum, fail: mailFailNum, n119Ok, has119Ev, elapsedMs: mRun.elapsedMs };

  await check('A-239', '动态既有测试验证：在 CI 实跑 s-server-mail-sync.test.ts 退出码 0 且 N-107 fail-closed 子测试与证据输出正常', () => {
    assert(mRun.code === 0 && mailFailNum === 0 && mailPassNum >= 5, `mail-sync test suite failed: rc=${mRun.code} pass=${mailPassNum} fail=${mailFailNum} tail=${mOut.slice(-500)}`);
    assert(n107Ok && has107Ev, `N-107 subtest or evidence output missing: n107Ok=${n107Ok} has107Ev=${has107Ev}`);
    return `suite rc=0 pass=${mailPassNum} fail=${mailFailNum}, N-107 subtest ok, outboxJsonFiles=0 evidence printed`;
  });
  await check('A-240', '动态既有测试+变体验证：N-119 fail-fast 多组非法 MOOX_ORIGIN 变体均非 0 退出且 stderr 点名违规变量', () => {
    const n119EvidenceCount = (mOut.match(/\[N-119 evidence\]/g) || []).length;
    items['A-240'].metrics.testRun.n119EvidenceLines = n119EvidenceCount;
    assert(mRun.code === 0 && mailFailNum === 0, `mail-sync suite failed: rc=${mRun.code} fail=${mailFailNum}`);
    assert(n119Ok && has119Ev && n119EvidenceCount >= 2, `N-119 subtest / multi-variant evidence lines insufficient: n119Ok=${n119Ok} has119Ev=${has119Ev} evidenceLines=${n119EvidenceCount}`);
    return `N-119 fail-fast subtest ok, ${n119EvidenceCount} fail-fast rc= evidence lines for multiple env variants`;
  });

  // ==================== P-201: docs/使用说明.md line 14 path label ====================
  const docPath = path.join(rootDir, 'docs/使用说明.md');
  const docSrc = fs.readFileSync(docPath, 'utf8');
  const docLines = docSrc.split(/\r?\n/);
  const line14 = docLines[13] || '';
  await check('P-201', '手册第 14 行简写统一为「数据管理 → ☁ 云」且全文无旧简写「数据管理 → 服务器」', () => {
    const oldCount = (docSrc.match(/数据管理 → 服务器/g) || []).length;
    const newCount = (docSrc.match(/数据管理 → ☁ 云/g) || []).length;
    items['P-201'].metrics.line14 = line14;
    items['P-201'].metrics.counts = { oldShorthand: oldCount, newPath: newCount };
    assert(line14.includes('数据管理 → ☁ 云'), `line 14 does not use 数据管理 → ☁ 云: ${line14}`);
    assert(!line14.includes('数据管理 → 服务器') && oldCount === 0, `old shorthand 数据管理 → 服务器 still present: line14=${line14} oldCount=${oldCount}`);
    return `line14="${line14.trim()}" oldShorthandCount=${oldCount} newPathOccurrences=${newCount}`;
  });
  await check('P-201', '变体（正文分区定义 + FAQ 表格 + 真实 i18n 子页标签交叉核对）：手册三处路径与 UI opts.dataSub.cloud 标签完全一致', () => {
    const bodyLine = docLines.find((l) => l.includes('group=cloud') && l.includes('「☁ 云」')) || '';
    const faqLine = docLines.find((l) => l.includes('数据管理 → ☁ 云 配置')) || '';
    const bodyPathLine = docLines.find((l) => l.includes('设置 → 数据管理 → ☁ 云')) || '';
    const zhSrc = fs.readFileSync(path.join(rootDir, 'js/i18n/zh.js'), 'utf8');
    const uiLabelMatch = zhSrc.match(/'opts\.dataSub\.cloud':\s*'([^']+)'/);
    const uiLabel = uiLabelMatch ? uiLabelMatch[1] : '';
    items['P-201'].metrics.consistency = { hasBodyDef: !!bodyLine, hasBodyPath: !!bodyPathLine, hasFaqPath: !!faqLine, uiLabel, lineNumbers: { line14: 14, bodyDef: docLines.indexOf(bodyLine) + 1, faq: docLines.indexOf(faqLine) + 1 } };
    assert(!!bodyLine && !!bodyPathLine && !!faqLine, `manual body/FAQ cloud path occurrences inconsistent: bodyDef=${!!bodyLine} bodyPath=${!!bodyPathLine} faq=${!!faqLine}`);
    assert(uiLabel === '☁ 云' && line14.includes('数据管理 → ' + uiLabel), `UI sub-tab label ${uiLabel} does not match manual line 14 label`);
    return `UI opts.dataSub.cloud="${uiLabel}" matches line 14, body line ${docLines.indexOf(bodyLine) + 1} and FAQ line ${docLines.indexOf(faqLine) + 1}`;
  });

  for (const v of Object.values(items)) v.pass = v.checks.length > 0 && v.checks.every((c) => c.pass);
  fs.writeFileSync(outPath, JSON.stringify(items, null, 2), 'utf8');
}

main().catch((err) => {
  const out = {};
  for (const id of IDS) out[id] = { pass: false, harnessError: true, checks: [], metrics: {}, error: String(err?.stack || err) };
  try { fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8'); } catch {}
}).finally(() => process.exit(0));
