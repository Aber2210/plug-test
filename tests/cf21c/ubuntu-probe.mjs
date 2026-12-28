import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { sleep, extractFunctionSource, extractFinallyBodyContaining, runItem, check, writeResult, waitUntil } from './probe-util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ITEMS = ['A-317', 'A-316', 'A-311', 'A-320', 'A-321', 'A-324'];

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function probeA317() {
  return await runItem('A-317', async (item) => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf21c-a317-'));
    const extId = 'cf21cExt000000000000000000000';
    let child = null;
    let logTail = '';
    const call = async (method, p, { body, headers = {} } = {}) => {
      const h = { Origin: `chrome-extension://${extId}`, ...headers };
      if (body !== undefined) h['Content-Type'] = 'application/json';
      const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* ignore */ }
      return { status: res.status, json, text, xLang: res.headers.get('x-lang'), deprecation: res.headers.get('deprecation') };
    };
    try {
      child = spawn(process.execPath, [path.join(ROOT, 'server', 'dist', 'index.js')], {
        cwd: path.join(ROOT, 'server'),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PORT: String(port),
          NODE_ENV: 'development',
          MOOX_DB_PATH: path.join(tmp, 'moox.db'),
          MOOX_ORIGIN: `http://localhost:${port},http://127.0.0.1:${port}`,
          MOOX_EXTENSION_IDS: extId,
          MOOX_AUTH_SECRET: 'cf21c-auth-secret-0123456789abcdef-not-prod',
          MOOX_OTP_RESEND_COOLDOWN_SECONDS: '1',
          MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000',
          MOOX_AUTO_APPROVE_SIGNUP: '1',
          MOOX_ALLOW_OUTBOX_MAIL: '1',
          MOOX_ALLOW_SANDBOX_PAY: '1',
          MOOX_AI_UPSTREAM_BASE: '',
          MOOX_AI_UPSTREAM_KEY: '',
        },
      });
      child.stdout.on('data', (d) => { logTail = (logTail + String(d)).slice(-3000); });
      child.stderr.on('data', (d) => { logTail = (logTail + String(d)).slice(-3000); });
      const healthy = await waitUntil(async () => {
        if (child.exitCode !== null) throw new Error('server exited early code=' + child.exitCode);
        try { const r = await fetch(base + '/api/v2/health', { signal: AbortSignal.timeout(1500) }); return r.status === 200; } catch { return false; }
      }, 60000, 300);
      if (!healthy) throw new Error('server health timeout: ' + logTail.slice(-1000));

      const email = `cf21c-a317-${Date.now()}@moox.test`;
      const password = 'Cf21cPassw0rd!';
      const su = await call('POST', '/api/v2/auth/sign-up/email', { body: { email, password, name: 'CF21C' } });
      if (su.status >= 300) throw new Error('sign-up failed: ' + su.status + ' ' + su.text.slice(0, 200));
      let otp = '';
      await waitUntil(() => {
        const dir = path.join(tmp, 'outbox');
        if (!fs.existsSync(dir)) return false;
        for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
          try {
            const arr = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
            if (!Array.isArray(arr)) continue;
            const hits = arr.filter((m) => m && m.email === email && m.type === 'email-verification' && typeof m.otp === 'string');
            if (hits.length) { otp = hits[hits.length - 1].otp; return true; }
          } catch { /* partial write */ }
        }
        return false;
      }, 10000, 150);
      if (!otp) throw new Error('no OTP in outbox: ' + logTail.slice(-500));
      const ver = await call('POST', '/api/v2/auth/email-otp/verify-email', { body: { email, otp } });
      if (ver.status >= 300) throw new Error('verify-email failed: ' + ver.status + ' ' + ver.text.slice(0, 200));

      const goodLogin = await call('POST', '/api/auth/login', { body: { email, password } });
      check(item, 'positive-valid-v1-login', goodLogin.status === 200 && goodLogin.json?.errcode === 0 && typeof goodLogin.json?.token === 'string' && goodLogin.json.token.length > 0,
        { status: goodLogin.status, errcode: goodLogin.json?.errcode });
      const token = goodLogin.json?.token || ver.json?.token || '';

      const loginNoLang = await call('POST', '/api/auth/login', { body: { email, password: 'WrongPass999!' } });
      check(item, 'login-wrong-password-default-zh-fallback', loginNoLang.status >= 400 && loginNoLang.status < 500 && loginNoLang.json?.errcode === loginNoLang.status && loginNoLang.xLang === 'zh' && loginNoLang.json?.errmsg === '邮箱或密码不正确',
        { status: loginNoLang.status, xLang: loginNoLang.xLang, errmsg: loginNoLang.json?.errmsg });

      const loginZhCn = await call('POST', '/api/auth/login', { body: { email, password: 'WrongPass999!' }, headers: { 'x-lang': 'zh-CN' } });
      check(item, 'login-wrong-password-x-lang-zh-CN', loginZhCn.json?.errmsg === '邮箱或密码不正确' && loginZhCn.xLang === 'zh',
        { status: loginZhCn.status, xLang: loginZhCn.xLang, errmsg: loginZhCn.json?.errmsg });

      const loginEn = await call('POST', '/api/auth/login', { body: { email, password: 'WrongPass999!' }, headers: { 'x-lang': 'en' } });
      check(item, 'variant-login-en-keeps-english', loginEn.xLang === 'en' && typeof loginEn.json?.errmsg === 'string' && loginEn.json.errmsg.length > 0 && !/[\u4e00-\u9fff]/.test(loginEn.json.errmsg),
        { status: loginEn.status, xLang: loginEn.xLang, errmsg: loginEn.json?.errmsg });

      const authH = { Authorization: `Bearer ${token}` };
      const cpDefault = await call('POST', '/api/auth/change-password', { body: { oldPassword: 'WrongOld888!', newPassword: 'NewPassw0rd!2026' }, headers: authH });
      check(item, 'change-password-wrong-old-default-zh-fallback', cpDefault.status >= 400 && cpDefault.status < 500 && cpDefault.xLang === 'zh' && cpDefault.json?.errcode === cpDefault.status && cpDefault.json?.errmsg === '旧密码不正确',
        { status: cpDefault.status, xLang: cpDefault.xLang, errmsg: cpDefault.json?.errmsg });

      const cpZh = await call('POST', '/api/auth/change-password', { body: { oldPassword: 'WrongOld888!', newPassword: 'NewPassw0rd!2026' }, headers: { ...authH, 'x-lang': 'zh' } });
      check(item, 'change-password-wrong-old-explicit-zh', cpZh.json?.errmsg === '旧密码不正确' && cpZh.xLang === 'zh',
        { status: cpZh.status, xLang: cpZh.xLang, errmsg: cpZh.json?.errmsg });

      const cpEn = await call('POST', '/api/auth/change-password', { body: { oldPassword: 'WrongOld888!', newPassword: 'NewPassw0rd!2026' }, headers: { ...authH, 'x-lang': 'en' } });
      check(item, 'variant-change-password-en-keeps-english', cpEn.xLang === 'en' && typeof cpEn.json?.errmsg === 'string' && cpEn.json.errmsg.length > 0 && !/[\u4e00-\u9fff]/.test(cpEn.json.errmsg),
        { status: cpEn.status, xLang: cpEn.xLang, errmsg: cpEn.json?.errmsg });

      const cpAnon = await call('POST', '/api/auth/change-password', { body: { oldPassword: 'a', newPassword: 'b' } });
      check(item, 'variant-unauthenticated-change-password-still-zh-401', cpAnon.status === 401 && cpAnon.json?.errmsg === '未登录' && cpAnon.xLang === 'zh',
        { status: cpAnon.status, errmsg: cpAnon.json?.errmsg });
    } finally {
      if (child) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      await sleep(300);
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
    }
  });
}

async function probeA316() {
  return await runItem('A-316', async (item) => {
    const src = fs.readFileSync(path.join(ROOT, 'server', 'scripts', 'xcheck.mjs'), 'utf8');
    const sseOk = src.includes('AbortSignal.any([AbortSignal.timeout(10000), ctrl.signal])')
      && src.includes('Promise.race([reader.read(), firstTimeout])')
      && src.includes('clearTimeout(firstTimer)')
      && src.includes('signal: AbortSignal.timeout(10000)');
    check(item, 'sse-first-frame-and-anon-timeout-guards-in-source', sseOk,
      { hasAnyMerge: src.includes('AbortSignal.any([AbortSignal.timeout(10000), ctrl.signal])'), hasRace: src.includes('Promise.race([reader.read(), firstTimeout])') });

    const fnSrc = extractFunctionSource(src, 'async function req(');
    if (!fnSrc) { check(item, 'req-function-extracted', false, 'req() not found'); return; }

    const sockets = new Set();
    const server = http.createServer((req, res) => {
      if (req.url && req.url.startsWith('/ok')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pong: true }));
        return;
      }
      // /hang endpoints intentionally never respond
    });
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const fastTimeout = { timeout: (ms) => AbortSignal.timeout(Math.min(Number(ms) || 1000, 1000)), any: (arr) => AbortSignal.any(arr) };
      const req = vm.runInNewContext(`${fnSrc}\n;req`, {
        PORT: port,
        ORIGIN: 'chrome-extension://cf21c',
        fetch: globalThis.fetch,
        AbortSignal: fastTimeout,
      });

      const okRes = await req('GET', '/ok');
      check(item, 'positive-req-normal-endpoint', okRes.status === 200 && okRes.json?.pong === true, { status: okRes.status, json: okRes.json });

      const t0 = Date.now();
      const hangOut = await Promise.race([
        req('GET', '/hang').then((v) => ({ resolved: true, status: v?.status }), (e) => ({ rejected: true, name: String(e?.name || ''), msg: String(e?.message || '') })),
        sleep(3200).then(() => ({ hung: true })),
      ]);
      const elapsedMs = Date.now() - t0;
      check(item, 'req-rejects-on-hung-endpoint-with-timeout-signal', hangOut.rejected === true && elapsedMs < 2900,
        { outcome: hangOut, elapsedMs, injectedCapMs: 1000 });

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 250);
      const t1 = Date.now();
      const extOut = await Promise.race([
        req('GET', '/hang-external', { signal: ctrl.signal }).then((v) => ({ resolved: true, status: v?.status }), (e) => ({ rejected: true, name: String(e?.name || '') })),
        sleep(2800).then(() => ({ hung: true })),
      ]);
      const extElapsedMs = Date.now() - t1;
      clearTimeout(timer);
      check(item, 'variant-external-signal-merged-with-timeout', extOut.rejected === true && extElapsedMs < 2400,
        { outcome: extOut, extElapsedMs });
    } finally {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((r) => { try { server.close(() => r()); } catch { r(); } });
    }
  });
}

async function probeA311() {
  return await runItem('A-311', async (item) => {
    const src = fs.readFileSync(path.join(ROOT, 'tests', 'client', 'web-s-journeys.mjs'), 'utf8');
    const hasWinGuard = src.includes("process.platform === 'win32'");
    const hasPosixKill = src.includes("srv.kill('SIGKILL')");
    const hasKillerErrListener = src.includes("killer.on('error'");
    check(item, 'finally-platform-branch-and-killer-error-listener-source', hasWinGuard && hasPosixKill && hasKillerErrListener,
      { hasWinGuard, hasPosixKill, hasKillerErrListener });

    const finallyBody = extractFinallyBodyContaining(src, "spawn('taskkill'");
    if (!finallyBody) { check(item, 'finally-body-extracted', false, 'finally body containing taskkill not found'); return; }
    const invokeFinally = new Function('process', 'spawn', 'sleep', 'browser', 'srv', 'mockSrv', 'fs', 'tmp',
      'return (async () => {' + finallyBody + '})();');

    const runSim = async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf21c-wsj-'));
      fs.writeFileSync(path.join(tmp, 'marker.txt'), 'x');
      const srv = { exitCode: null, pid: 432100 + Math.floor(Math.random() * 1000), killCalls: [], kill(sig) { this.killCalls.push(sig); this.exitCode = 0; } };
      const browser = { closed: false, async close() { this.closed = true; } };
      const mockSrv = { closed: false, closeAllConnections() {}, close() { this.closed = true; } };
      const spawnCalls = [];
      const uncaught = [];
      const onUncaught = (err) => { uncaught.push(String((err && (err.code + ':' + err.message)) || err)); };
      process.on('uncaughtException', onUncaught);
      const mockSpawn = (cmd, args, opts) => {
        const ee = new EventEmitter();
        spawnCalls.push({ cmd, args, stdio: opts?.stdio });
        setTimeout(() => { ee.emit('error', Object.assign(new Error('mock spawn ENOENT ' + cmd), { code: 'ENOENT' })); }, 5);
        return ee;
      };
      try {
        await invokeFinally({ platform }, mockSpawn, () => sleep(15), browser, srv, mockSrv, fs, tmp);
        await sleep(120);
      } finally {
        process.removeListener('uncaughtException', onUncaught);
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      return { spawnCalls, srvKillCalls: srv.killCalls, uncaught, tmpRemoved: !fs.existsSync(tmp), browserClosed: browser.closed };
    };

    const lin = await runSim('linux');
    check(item, 'linux-finally-uses-srv-kill-no-taskkill-uncaught-error', lin.spawnCalls.length === 0 && lin.srvKillCalls.includes('SIGKILL') && lin.uncaught.length === 0 && lin.tmpRemoved,
      lin);

    const win = await runSim('win32');
    check(item, 'variant-win32-finally-uses-taskkill-with-handled-error-listener', win.spawnCalls.length === 1 && win.spawnCalls[0].cmd === 'taskkill' && win.srvKillCalls.length === 0 && win.uncaught.length === 0,
      win);
  });
}

async function probeA320() {
  return await runItem('A-320', async (item) => {
    const src = fs.readFileSync(path.join(ROOT, 'tests', 'server-ts', 's-server-mail-sync.test.ts'), 'utf8');
    const hasHelpers = src.includes('async function waitForOutboxFiles(') && src.includes('async function waitForOtp(');
    const hasAwaitCall = src.includes('const otp = await waitForOtp(dir, email);');
    const hasBareBangRead = src.includes('fs.readdirSync(path.join(dir, "outbox")).find((f) => f.endsWith(".json"))!') || /\.find\([^\n]*\)\s*!/.test(src);
    check(item, 'source-otp-polling-helpers-and-no-nonnull-readdir', hasHelpers && hasAwaitCall && !hasBareBangRead,
      { hasHelpers, hasAwaitCall, hasBareBangRead });

    const target = `delayed-a320-${Date.now()}@moox.test`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf21c-a320-'));
    try {
      const reqFromServer = createRequire(path.join(ROOT, 'server', 'package.json'));
      const ts = reqFromServer('typescript');
      if (hasHelpers) {
        const fn1 = extractFunctionSource(src, 'async function waitForOutboxFiles(');
        const fn2 = extractFunctionSource(src, 'async function waitForOtp(');
        const js = ts.transpileModule(`${fn1}\n${fn2}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
        const { waitForOutboxFiles, waitForOtp } = new Function('fs', 'path', 'assert', `${js}\nreturn { waitForOutboxFiles, waitForOtp };`)(fs, path, (await import('node:assert/strict')).default);

        const outbox = path.join(tmp, 'outbox');
        const timers = [
          setTimeout(() => {
            fs.mkdirSync(outbox, { recursive: true });
            fs.writeFileSync(path.join(outbox, 'm.json'), '[{"email":', 'utf8');
          }, 300),
          setTimeout(() => {
            fs.writeFileSync(path.join(outbox, 'm.json'), JSON.stringify([
              null,
              { email: target, type: 'email-verification', otp: '654321' },
              { email: target, type: 'sign-in', otp: '999999' },
              { email: 'other@moox.test', type: 'email-verification', otp: '111111' },
            ]), 'utf8');
          }, 480),
        ];
        const t0 = Date.now();
        let got = null;
        try { got = await waitForOtp(tmp, target, 3000); } catch (e) { got = { threw: String(e?.message || e) }; }
        const elapsedMs = Date.now() - t0;
        const files = await waitForOutboxFiles(tmp, 1000);
        timers.forEach((t) => clearTimeout(t));
        check(item, 'dynamic-delayed-outbox-partial-json-and-wrong-entries-skipped', got === '654321' && elapsedMs >= 260 && elapsedMs < 2500 && Array.isArray(files) && files.length === 1,
          { got, elapsedMs, filesCount: Array.isArray(files) ? files.length : -1 });

        const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf21c-a320-empty-'));
        try {
          const t1 = Date.now();
          let errMsg = '';
          try { await waitForOtp(emptyDir, target, 420); } catch (e) { errMsg = String(e?.message || e); }
          const timeoutElapsed = Date.now() - t1;
          check(item, 'variant-missing-otp-times-out-with-bounded-wait-not-hang', errMsg.includes('timed out waiting for email-verification OTP') && timeoutElapsed >= 380 && timeoutElapsed < 2000,
            { errMsg, timeoutElapsed });
        } finally {
          try { fs.rmSync(emptyDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      } else {
        // Base N-104 immediate read reproduction against an outbox directory materialized 350ms later.
        const idx = src.indexOf('const outboxFile = fs.readdirSync(');
        const endIdx = src.indexOf('const ver = ', idx);
        const snippet = idx >= 0 && endIdx > idx ? src.slice(idx, endIdx) : '';
        const baseJs = snippet ? ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText : '';
        const baseRead = snippet ? new Function('fs', 'path', 'dir', `return (() => { ${baseJs} ; return otp; })()`) : null;
        let baseOutcome = '';
        const t2 = Date.now();
        if (baseRead) {
          try { baseOutcome = 'resolved otp=' + String(baseRead(fs, path, tmp)); }
          catch (e) { baseOutcome = `immediate throw code=${e.code || ''} name=${e.name || ''} msg=${String(e.message || e).slice(0, 120)}`; }
        } else {
          baseOutcome = 'base N-104 snippet not found';
        }
        const baseElapsed = Date.now() - t2;
        const timer = setTimeout(() => {
          try { fs.mkdirSync(path.join(tmp, 'outbox'), { recursive: true }); } catch { /* ignore */ }
        }, 350);
        await sleep(420);
        clearTimeout(timer);
        check(item, 'dynamic-delayed-outbox-partial-json-and-wrong-entries-skipped', false,
          { baseSourceLacksHelpers: true, baseSnippetOutcome: baseOutcome, baseElapsedMs: baseElapsed });
        check(item, 'variant-missing-otp-times-out-with-bounded-wait-not-hang', false,
          { baseSourceLacksWaitForOtp: true, detail: 'base N-104 performs bare synchronous readdirSync immediately after sign-up 200; no polling/timeout helper exists' });
      }
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
}

async function probeA321() {
  return await runItem('A-321', async (item) => {
    const src = fs.readFileSync(path.join(ROOT, 'tests', 'shared', 's-ext-settings.test.mjs'), 'utf8');
    check(item, 'source-upgrade-condition-uses-old-version', src.includes('const oldVersion = rec ? rec.version : 0;') && src.includes('if (isNew || version > oldVersion)'),
      { hasOldVersion: src.includes('const oldVersion = rec ? rec.version : 0;') });

    const fnSrc = extractFunctionSource(src, 'function makeFakeIndexedDB(');
    if (!fnSrc) { check(item, 'fake-indexeddb-factory-extracted', false, 'makeFakeIndexedDB not found'); return; }
    const makeIdb = vm.runInNewContext(`${fnSrc}\n;makeFakeIndexedDB`, { Map, setTimeout, queueMicrotask, structuredClone });
    const idb = makeIdb();

    const openOnce = (name, version, onUpgrade) => new Promise((resolve) => {
      const r = idb.open(name, version);
      r.onupgradeneeded = (ev) => { if (onUpgrade) onUpgrade(ev, r.result); };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve({ __error: true, error: r.error });
    });

    const upgrades = [];
    const db1 = await openOnce('cf21c-settings-db', 1, (ev, db) => {
      upgrades.push(1);
      db.createObjectStore('items', { keyPath: 'id' });
    });
    await new Promise((res) => {
      const tx = db1.transaction('items');
      tx.oncomplete = () => res();
      tx.objectStore('items').put({ id: 'k1', v: 'persist-v1' });
    });
    db1.close();

    const db2 = await openOnce('cf21c-settings-db', 1, () => { upgrades.push('reopen'); });
    const valAfterReopen = await new Promise((res) => {
      const r = db2.transaction('items').objectStore('items').get('k1');
      r.onsuccess = () => res(r.result);
    });
    check(item, 'same-version-reopen-does-not-fire-upgradeneeded-and-keeps-store', upgrades.length === 1 && db2.objectStoreNames.contains('items') && valAfterReopen?.v === 'persist-v1',
      { upgradesAfterSecondOpen: upgrades.slice(), hasStore: db2.objectStoreNames.contains('items'), row: valAfterReopen });
    db2.close();

    let v2Calls = 0;
    const db3 = await openOnce('cf21c-settings-db', 2, (ev, db) => {
      v2Calls++;
      if (!db.objectStoreNames.contains('extra')) db.createObjectStore('extra', { keyPath: 'id' });
    });
    check(item, 'variant-higher-version-open-fires-upgrade-once', v2Calls === 1 && db3.objectStoreNames.contains('items') && db3.objectStoreNames.contains('extra'),
      { v2Calls, stores: ['items', 'extra'].filter((s) => db3.objectStoreNames.contains(s)) });
    db3.close();

    const down = await openOnce('cf21c-settings-db', 1);
    check(item, 'variant-lower-version-open-errors-with-VersionError', down.__error === true && down.error?.name === 'VersionError',
      { isError: down.__error, errorName: down.error?.name });
  });
}

const items = [];

async function probeA324() {
  return await runItem('A-324', async (item) => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf21c-a324-'));
    const dbPath = path.join(tmp, 'moox.db');
    const extId = 'cf21cAuditExt0000000000000000000';
    let child = null;
    let logTail = '';
    const postLogin = async (email) => {
      const res = await fetch(base + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `chrome-extension://${extId}` },
        body: JSON.stringify({ email, password: 'WrongPasswordA324!' }),
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      return { status: res.status, textLen: text.length };
    };
    try {
      child = spawn(process.execPath, [path.join(ROOT, 'server', 'dist', 'index.js')], {
        cwd: path.join(ROOT, 'server'),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PORT: String(port),
          NODE_ENV: 'development',
          MOOX_DB_PATH: dbPath,
          MOOX_ORIGIN: `http://localhost:${port},http://127.0.0.1:${port}`,
          MOOX_EXTENSION_IDS: extId,
          MOOX_AUTH_SECRET: 'cf21c-audit-secret-0123456789abcdef-not-prod',
          MOOX_OTP_RESEND_COOLDOWN_SECONDS: '1',
          MOOX_GLOBAL_RATE_LIMIT_MAX: '1000000',
          MOOX_AUTO_APPROVE_SIGNUP: '1',
          MOOX_ALLOW_OUTBOX_MAIL: '1',
          MOOX_ALLOW_SANDBOX_PAY: '1',
          MOOX_AI_UPSTREAM_BASE: '',
          MOOX_AI_UPSTREAM_KEY: '',
        },
      });
      child.stdout.on('data', (d) => { logTail = (logTail + String(d)).slice(-3000); });
      child.stderr.on('data', (d) => { logTail = (logTail + String(d)).slice(-3000); });
      const healthy = await waitUntil(async () => {
        if (child.exitCode !== null) throw new Error('A-324 server exited early code=' + child.exitCode);
        try { const r = await fetch(base + '/api/v2/health', { signal: AbortSignal.timeout(1500) }); return r.status === 200; } catch { return false; }
      }, 60000, 300);
      if (!healthy) throw new Error('A-324 server health timeout: ' + logTail.slice(-800));

      const normalEmail = 'a'.repeat(254 - '@cf21c.test'.length) + '@cf21c.test';
      const normalRes = await postLogin(normalEmail);
      const hugeEmail = 'H'.repeat(100 * 1024) + '@longdomain-a324.invalid';
      const statuses = [normalRes.status];
      for (let i = 0; i < 14; i++) {
        const r = await postLogin(hugeEmail);
        statuses.push(r.status);
      }
      check(item, 'positive-setup-audit-429-exercised', statuses[0] !== 429 && statuses.includes(429), { statuses, normalEmailLen: normalEmail.length, hugeEmailLen: hugeEmail.length });

      if (child && child.exitCode === null) child.kill('SIGKILL');
      child = null;
      await sleep(400);

      const reqFromServer = createRequire(path.join(ROOT, 'server', 'package.json'));
      const Database = reqFromServer('better-sqlite3');
      const db = new Database(dbPath, { fileMustExist: true });
      try {
        const rows = db.prepare('SELECT id, action, actor, detail, ip, length(actor) AS actorLen, length(detail) AS detailLen, length(ip) AS ipLen FROM audit_logs ORDER BY id DESC LIMIT 25').all();
        const bigRows = rows.filter((r) => r.action === 'login-fail' || r.action === 'rate-limited');
        const maxActorLen = rows.reduce((m, r) => Math.max(m, r.actorLen || 0), 0);
        const rateLimitedLongRows = rows.filter((r) => r.action === 'rate-limited');
        const allBounded = bigRows.length > 0 && bigRows.every((r) => r.actorLen <= 256 && r.detailLen <= 4096 && r.ipLen <= 64);
        check(item, 'audit-actor-detail-ip-bounded-on-login-fail-and-429', allBounded && maxActorLen === 256,
          { totalRows: rows.length, checkedRows: bigRows.length, maxActorLen, sampleLengths: bigRows.slice(0, 5).map((r) => ({ action: r.action, actorLen: r.actorLen, detailLen: r.detailLen, ipLen: r.ipLen })) });
        const exactNormal = rows.find((r) => r.actor === normalEmail);
        check(item, 'variant-normal-254-char-email-preserved-verbatim', Boolean(exactNormal) && exactNormal.actorLen === 254,
          { foundExact254: Boolean(exactNormal), normalActorLenInDb: exactNormal ? exactNormal.actorLen : null });
        check(item, 'variant-rate-limited-429-audit-rows-bounded', rateLimitedLongRows.length >= 1 && rateLimitedLongRows.every((r) => r.actorLen === 256),
          { rateLimitedCount: rateLimitedLongRows.length, rateLimitedActorLens: rateLimitedLongRows.map((r) => r.actorLen).slice(0, 6) });
      } finally {
        db.close();
      }
    } finally {
      if (child) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      await sleep(200);
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
    }
  });
}

for (const [id, fn] of [['A-317', probeA317], ['A-316', probeA316], ['A-311', probeA311], ['A-320', probeA320], ['A-321', probeA321], ['A-324', probeA324]]) {
  console.log(`CF21C_BEGIN ${id}`);
  const it = await fn();
  items.push(it);
  console.log(`CF21C_ITEM ${id} pass=${it.pass} harnessError=${it.harnessError ? 'YES' : 'null'} checks=${it.checks.filter((c) => c.pass).length}/${it.checks.length}`);
}
const payload = { seat: 'confirm-21-c', lane: 'ubuntu', role: process.env.CF21C_ROLE || 'unknown', items, allPass: items.every((i) => i.pass), harnessErrors: items.filter((i) => i.harnessError).length };
writeResult(path.join(ROOT, 'cf21c-ubuntu-results.json'), payload);
console.log(`CF21C_SUMMARY lane=ubuntu allPass=${payload.allPass} harnessErrors=${payload.harnessErrors}`);
process.exit(0);
