// WP6 UI / AI 修复专属探针（A-108 / U-103 / A-129 / U-105 / U-106 / U-107 / U-111 / A-114 / 前序 interrupted 接缝）。
// 可独立重复运行：
//   node tests/client/wp6-ui-probe.mjs [repo-root] [--tag=baseline|green] [--unit-only]
// 真实 Chromium（Playwright + .chromium-e2e/chrome-win/chrome.exe，headless:false 加载真实扩展）：
//   - 扩展真实 SW（auth.session / ai.models）+ 真实 chrome.storage.local 持久化 + 真实本地 HTTP SSE 上游；
//     账号会话记录预置 chrome.storage.local（kt_session）而不走完整邮箱验证码注册流程（边界如实记录于证据 JSON）。
//   - 所有弹层/按钮点击均为 Playwright 普通 .click()（无 force / 无 DOM dispatch click）；
//     层级验证使用 getComputedStyle + elementFromPoint，并保存截图与 JSON 证据。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv.find((a) => !a.startsWith('--') && a !== process.argv[0] && !a.endsWith('.mjs')) || path.join(HERE, '..', '..'));
const UNIT_ONLY = process.argv.includes('--unit-only');
const tagArg = process.argv.find((a) => a.startsWith('--tag='));
const TAG = tagArg ? tagArg.split('=')[1] : 'run';
const EVID_DIR = path.join(ROOT, '.git', 'moox-remediation-evidence', 'gates');
fs.mkdirSync(EVID_DIR, { recursive: true });

const evidence = { tag: TAG, startedAt: new Date().toISOString(), assertions: [], details: {} };
let pass = 0, fail = 0;
const check = (id, ok, detail, extra) => {
  console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${detail}`);
  evidence.assertions.push({ id, ok: !!ok, detail });
  if (extra !== undefined) evidence.details[id] = extra;
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstExisting = (list) => list.filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch { return false; } });
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json',
};

function listenInRange(server, lo = 24100, hi = 24190) {
  return new Promise((resolve, reject) => {
    let port = lo;
    const tryNext = () => {
      if (port > hi) { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); return; }
      const onErr = () => { server.removeListener('listening', onOk); port++; tryNext(); };
      const onOk = () => { server.removeListener('error', onErr); resolve(server.address().port); };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(port, '127.0.0.1');
    };
    tryNext();
  });
}

// ---------------- 收集源码审计动作（writeAudit 字面量 + AuditAction 联合 + auditActionFor 动态值） ----------------
function collectAuditActions() {
  const found = new Set();
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith('.ts')) {
        const txt = fs.readFileSync(p, 'utf8');
        for (const m of txt.matchAll(/writeAudit\s*\(/g)) {
          if (/function\s+$/.test(txt.slice(Math.max(0, m.index - 20), m.index))) continue;
          const chunk = txt.slice(m.index, m.index + 650);
          const am = chunk.match(/action\s*:\s*["']([^"']+)["']/);
          if (am) found.add(am[1]);
        }
        for (const m of txt.matchAll(/action:\s*"([a-z0-9._-]+)"/g)) {
          if (/return|action:/.test(m[0])) found.add(m[1]);
        }
      }
    }
  };
  walk(path.join(ROOT, 'server', 'src'));
  const auditTs = fs.readFileSync(path.join(ROOT, 'server/src/services/audit.ts'), 'utf8');
  const unionBlock = auditTs.slice(auditTs.indexOf('export type AuditAction'), auditTs.indexOf('export function writeAudit'));
  for (const m of unionBlock.matchAll(/\|\s*"([^"]+)"/g)) found.add(m[1]);
  for (const a of ['otp-request', 'reset-otp-request', 'reset', 'mode.change', 'pay.notify', 'mode.change', 'signup.blocked', 'plan.fallback', 'order.refund']) found.add(a);
  return [...found].sort();
}

// ---------------- 1. Node 纯单测：http.js abort/timeout 分类 ----------------
async function unitHttp() {
  const httpUrl = pathToFileURL(path.join(ROOT, 'client-core/http.js')).href + '?wp6=' + Date.now();
  const { httpFetch } = await import(httpUrl);
  const origFetch = globalThis.fetch;
  const installHangFetch = () => {
    globalThis.fetch = (url, opts = {}) => new Promise((resolve, reject) => {
      const sig = opts.signal;
      const failAbort = () => {
        const e = new Error('This operation was aborted');
        e.name = 'AbortError';
        reject(e);
      };
      if (sig && sig.aborted) return failAbort();
      if (sig) sig.addEventListener('abort', failAbort, { once: true });
    });
  };
  try {
    installHangFetch();
    const ext = new AbortController();
    setTimeout(() => ext.abort(), 25);
    let abortErr = null;
    try { await httpFetch('http://127.0.0.1/mock-hang', { signal: ext.signal, timeoutMs: 5000 }); }
    catch (e) { abortErr = e; }
    check('WP6-U111-HTTP-EXTERNAL-ABORT', !!abortErr && abortErr.kind === 'abort' && abortErr.kind !== 'timeout',
      `kind=${abortErr && abortErr.kind} name=${abortErr && abortErr.name}`);

    installHangFetch();
    let toErr = null;
    try { await httpFetch('http://127.0.0.1/mock-timeout', { timeoutMs: 45 }); }
    catch (e) { toErr = e; }
    check('WP6-U111-HTTP-TIMEOUT', !!toErr && toErr.kind === 'timeout',
      `kind=${toErr && toErr.kind} msg=${toErr && toErr.message}`);

    globalThis.fetch = async () => { throw new TypeError('socket hang up'); };
    let netErr = null;
    try { await httpFetch('http://127.0.0.1/mock-net'); } catch (e) { netErr = e; }
    check('WP6-U111-HTTP-NETWORK', !!netErr && netErr.kind === 'network' && netErr.kind !== 'abort',
      `kind=${netErr && netErr.kind}`);
  } finally { globalThis.fetch = origFetch; }

  const headComment = fs.readFileSync(path.join(ROOT, 'client-core/http.js'), 'utf8').split(/\r?\n/).slice(0, 4).join('\n');
  check('WP6-U111-P121-HTTP-HEADER-COMMENT', !headComment.includes('同步副本直接 import') && headComment.includes('真实消费'),
    headComment.split('\n')[2] || '');
}

// ---------------- 2. Node 纯单测：quota.js 与 rl-assistant 红绿 ----------------
async function unitQuota() {
  const legacyErr = { status: 429, responseBody: JSON.stringify({ used: 30, quota: 30, resetAt: 1790000000 }) };
  const legacyB = (legacyErr && legacyErr.body) || {};
  const legacyOldText = typeof legacyB.quota === 'number' ? `${legacyB.used ?? '?'}/${legacyB.quota}` : '';
  evidence.details.legacyQuota429Output = legacyOldText;

  const quotaPath = path.join(ROOT, 'client-core/quota.js');
  if (!fs.existsSync(quotaPath)) {
    check('WP6-U106-QUOTA-MODULE', false, `client-core/quota.js 不存在；旧 rl-assistant 对 responseBody 输入输出="${legacyOldText}"`);
    return;
  }
  try {
    const { parseQuotaExceeded, formatQuotaExceeded } = await import(pathToFileURL(quotaPath).href + '?wp6=' + Date.now());
    const p1 = parseQuotaExceeded(legacyErr);
    const tZh = (key, ...args) => {
      const map = {
        'ai.quota429': '今日 AI 配额已用完：已用 {0}/{1} 次，明日重置',
        'ai.quota429At': '今日 AI 配额已用完：已用 {0}/{1} 次，{2} 重置',
      };
      let s = map[key] || key;
      args.forEach((a, i) => { s = s.replace('{' + i + '}', String(a)); });
      return s;
    };
    const f1 = formatQuotaExceeded(legacyErr, tZh);
    check('WP6-U106-QUOTA-RESPONSEBODY', !!p1 && p1.used === 30 && p1.quota === 30 && !!f1 && f1.includes('30/30'),
      `parsed=${JSON.stringify(p1)} text="${f1}"`);

    const nested = { status: 429, responseBody: JSON.stringify({ error: { code: 'AI_QUOTA_EXCEEDED', used: 12, quota: 50, resetAt: 1790000000 } }) };
    const p2 = parseQuotaExceeded(nested);
    const f2 = formatQuotaExceeded(nested, tZh);
    check('WP6-U106-QUOTA-NESTED-ERROR', !!p2 && p2.used === 12 && p2.quota === 50 && f2.includes('12/50'),
      `parsed=${JSON.stringify(p2)} text="${f2}"`);

    const bodyStr = { status: 429, body: JSON.stringify({ used: 7, quota: 20 }) };
    const p3 = parseQuotaExceeded(bodyStr);
    const p4 = parseQuotaExceeded({ status: 429, body: { used: 8, quota: 21 } });
    check('WP6-U106-QUOTA-BODY-COMPAT', !!p3 && p3.used === 7 && p3.quota === 20 && !!p4 && p4.used === 8,
      `bodyStr=${JSON.stringify(p3)} bodyObj=${JSON.stringify(p4)}`);

    let badOk = false, badText = '';
    try {
      const bad = { status: 429, responseBody: '{not json' };
      badText = formatQuotaExceeded(bad, tZh);
      badOk = parseQuotaExceeded(bad) === null && (badText === '' || badText == null);
    } catch { badOk = false; }
    check('WP6-U106-QUOTA-INVALID-JSON-SAFE', badOk, `badText="${badText}"`);
  } catch (e) {
    check('WP6-U106-QUOTA-MODULE', false, 'quota.js import 失败: ' + e.message);
  }
}

// ---------------- 3. 审计动作静态集合 + TS 未定义标识符检查 ----------------
async function unitAuditAndTs() {
  const expected = collectAuditActions();
  evidence.details.writeAuditCollectedActions = expected;
  const actionsPath = path.join(ROOT, 'server/src/web/shared/audit-actions.js');
  let exported = [];
  if (fs.existsSync(actionsPath)) {
    const m = await import(pathToFileURL(actionsPath).href + '?wp6=' + Date.now());
    exported = m.AUDIT_ACTIONS || m.default || [];
  }
  const missing = expected.filter((a) => !exported.includes(a));
  const secSrc = fs.readFileSync(path.join(ROOT, 'server/src/web/console/pages/security.js'), 'utf8');
  const secImportsShared = /from\s+['"][^'"]*shared\/audit-actions\.js['"]/.test(secSrc);
  check('WP6-U111-AUDIT-ACTIONS-COMPLETE', exported.length > 0 && missing.length === 0 && secImportsShared
    && ['order.refund', 'pay.notify', 'mode.change', 'signup.blocked', 'plan.fallback'].every((a) => exported.includes(a)),
    `exported=${exported.length} grepExpected=${expected.length} missing=[${missing.join(',')}] secImportsShared=${secImportsShared}`);

  // TS 2304/2552 未定义标识符检查（仅对 aipage.js 与 rl-assistant.js）
  try {
    const tsMod = await import(pathToFileURL(path.join(ROOT, 'server/node_modules/typescript/lib/typescript.js')).href);
    const ts = tsMod.default || tsMod;
    const files = [path.join(ROOT, 'js/aipage.js'), path.join(ROOT, 'js/rl-assistant.js')];
    const normKey = (s) => path.resolve(String(s)).replace(/\\/g, '/').toLowerCase();
    const fileKeys = new Set(files.map(normKey));
    const program = ts.createProgram(files, {
      allowJs: true, checkJs: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], skipLibCheck: true,
    });
    const diags = ts.getPreEmitDiagnostics(program).filter((d) => (d.code === 2304 || d.code === 2552) && d.file && fileKeys.has(normKey(d.file.fileName))
      && !/Cannot find name 'chrome'/.test(ts.flattenDiagnosticMessageText(d.messageText, ' ')));
    const list = diags.map((d) => `${path.basename(d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start || 0).line + 1} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
    evidence.details.tsUndefinedIdentifiers = list;
    check('WP6-TS-NO-UNDEFINED-IDENT-2304', list.length === 0, `2304/2552 count=${list.length} ${list.slice(0, 5).join(' ; ')}`);
  } catch (e) {
    check('WP6-TS-NO-UNDEFINED-IDENT-2304', false, 'TS check error: ' + e.message);
  }
}

// ---------------- 静态服务器与扩展 mock 上游 ----------------
function serveStaticFile(res, absPath) {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return true;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(absPath)] || 'application/octet-stream' });
  fs.createReadStream(absPath).pipe(res);
  return true;
}

function safeJoin(baseDir, relUrlPath) {
  const rel = decodeURIComponent(relUrlPath).replace(/^\/+/, '');
  const abs = path.resolve(baseDir, rel);
  if (!abs.startsWith(path.resolve(baseDir) + path.sep) && abs !== path.resolve(baseDir)) return null;
  return abs;
}

async function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => resolve(b));
  });
}

function createExtMockServer() {
  const state = {
    mode: 'sse', // sse | interrupt | quota429
    partialText: 'Partial answer retained',
    fullText: 'Reply part1 part2',
    lastChatBody: null,
    putCount: 0,
    putMode: 'ok', // ok | stale
    remoteUpdatedAt: 0,
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const json = (code, obj) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/api/v2/me/usage') return json(200, { features: { aiAssistant: true }, ai: { used: 0, quota: 30, date: '2026-12-26' } });
    if (u.pathname === '/api/v2/ai/models') return json(200, { models: [{ id: 'mock-model', label: 'mock-model' }] });
    if (u.pathname === '/api/v2/ai/sessions' && req.method === 'GET') {
      const list = state.putMode === 'stale' && state.remoteUpdatedAt
        ? [{ id: 'a114-target', title: 'remote merged title', updatedAt: state.remoteUpdatedAt, messages: [{ role: 'user', content: 'remote merged content', at: state.remoteUpdatedAt }] }]
        : [];
      return json(200, { sessions: list, deleted: {} });
    }
    if (u.pathname.startsWith('/api/v2/ai/sessions/') && req.method === 'PUT') {
      state.putCount++;
      await readBody(req);
      if (state.putMode === 'stale') return json(200, { saved: false, reason: 'stale', updatedAt: state.remoteUpdatedAt });
      return json(200, { saved: true, updatedAt: Date.now() });
    }
    if (u.pathname.startsWith('/api/v2/ai/sessions/') && req.method === 'DELETE') return json(200, { ok: true });
    if (u.pathname === '/api/v2/ai/chat/completions' && req.method === 'POST') {
      const body = await readBody(req);
      try { state.lastChatBody = JSON.parse(body); } catch { state.lastChatBody = null; }
      if (state.mode === 'quota429') {
        return json(429, { error: { code: 'AI_QUOTA_EXCEEDED', message: 'quota exceeded' }, used: 30, quota: 30, resetAt: Math.floor(Date.now() / 1000) + 3600 });
      }
      res.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const writeDelta = (t) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
      if (state.mode === 'interrupt') {
        writeDelta(state.partialText);
        setTimeout(() => res.end(), 60); // EOF without [DONE]
        return;
      }
      writeDelta('Reply part1 ');
      setTimeout(() => { writeDelta('part2'); setTimeout(() => { res.write('data: [DONE]\n\n'); res.end(); }, 30); }, 30);
      return;
    }
    if (u.pathname === '/api/v2/auth/get-session') return json(200, { user: { id: 'wp6u', email: 'wp6@example.com' } });
    return json(200, { ok: true });
  });
  return { server, state };
}

function createWebServers() {
  const webRoot = path.join(ROOT, 'server/src/web');
  const pageState = { port: 0 };
  const pageServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/assistant' || u.pathname === '/assistant/') return serveStaticFile(res, path.join(webRoot, 'assistant/index.html'));
    if (u.pathname === '/console' || u.pathname === '/console/') return serveStaticFile(res, path.join(webRoot, 'console/index.html'));
    if (u.pathname.startsWith('/web/')) {
      const abs = safeJoin(webRoot, u.pathname.slice('/web/'.length));
      if (abs && serveStaticFile(res, abs)) return;
    }
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/api/v2/auth/get-session') return json(200, { user: { id: 'u-admin', email: 'admin@example.com', role: 'admin' } });
    if (u.pathname === '/api/v2/admin/mode') return json(200, { mode: 'production', warnings: [] });
    if (u.pathname.startsWith('/api/v2/admin/audit')) return json(200, { logs: [], total: 0, page: 1, pageSize: 20 });
    if (u.pathname === '/api/v2/admin/metrics/overview') return json(200, { runtime: {} });
    if (u.pathname === '/api/v2/ai/models') return json(200, { models: [{ id: 'mock-model' }] });
    if (u.pathname === '/api/v2/me/usage') return json(200, { ai: { used: 1, quota: 30, date: '2026-12-26' } });
    if (u.pathname.startsWith('/api/v2/ai/sessions')) return json(200, { sessions: [] });
    return json(200, { ok: true });
  });

  const apiState = {
    port: 0,
    pageOrigin: '',
    deleteStatus: 500,
    deleteAttempts: 0,
    deletedIds: new Set(),
    lastStreamCookie: '',
    lastStreamBody: null,
    sessions: [
      { id: 's-del-1', title: 'Delete Target Session', createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', content: 'hello del', at: 1000 }] },
      { id: 's-keep-1', title: 'Keep Session', createdAt: 900, updatedAt: 1500, messages: [{ role: 'user', content: 'hello keep', at: 900 }] },
    ],
  };
  const apiServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const cors = {
      'Access-Control-Allow-Origin': apiState.pageOrigin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const json = (code, obj, extra = {}) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json; charset=utf-8', ...extra }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/set-cookie') {
      res.writeHead(200, { 'Set-Cookie': 'wp6sess=cookie-token; Path=/; SameSite=Lax', 'Content-Type': 'text/plain' });
      res.end('cookie set'); return;
    }
    if (u.pathname === '/api/v2/auth/get-session') return json(200, { user: { id: 'u1', email: 'web@example.com' } });
    if (u.pathname === '/api/v2/ai/models') return json(200, { models: [{ id: 'mock-model' }] });
    if (u.pathname === '/api/v2/me/usage') return json(200, { ai: { used: 1, quota: 30, date: '2026-12-26' } });
    if (u.pathname === '/api/v2/ai/sessions' && req.method === 'GET') {
      const list = apiState.sessions.filter((s) => !apiState.deletedIds.has(s.id));
      return json(200, { sessions: list });
    }
    if (u.pathname.startsWith('/api/v2/ai/sessions/') && req.method === 'DELETE') {
      apiState.deleteAttempts++;
      const id = decodeURIComponent(u.pathname.slice('/api/v2/ai/sessions/'.length));
      if (apiState.deleteStatus >= 200 && apiState.deleteStatus < 300) {
        apiState.deletedIds.add(id);
        return json(apiState.deleteStatus, { ok: true });
      }
      return json(apiState.deleteStatus, { error: { code: 'MOCK_DEL_FAIL', message: 'mock server delete boom' } });
    }
    if (u.pathname === '/api/v2/ai/chat/completions' && req.method === 'POST') {
      apiState.lastStreamCookie = String(req.headers.cookie || '');
      try { apiState.lastStreamBody = JSON.parse(await readBody(req)); } catch { apiState.lastStreamBody = null; }
      res.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'web stream ok' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    return json(200, { ok: true });
  });
  return { pageServer, pageState, apiServer, apiState };
}

async function runBrowserTests() {
  const require = createRequire(import.meta.url);
  const pwPath = firstExisting([path.join(ROOT, '.e2e-tools/node_modules/playwright-core')]);
  const chromePath = firstExisting([path.join(ROOT, '.chromium-e2e/chrome-win/chrome.exe'), path.join(ROOT, '.chromium-e2e/.cfte2e/chrome-win64/chrome.exe')]);
  if (!pwPath || !chromePath) { check('WP6-PREREQ', false, `PW=${pwPath} CHROME=${chromePath}`); return; }
  const { chromium } = require(pwPath);

  const extMock = createExtMockServer();
  const extPort = await listenInRange(extMock.server);
  const extBase = `http://127.0.0.1:${extPort}`;

  const { pageServer, pageState, apiServer, apiState } = createWebServers();
  pageState.port = await listenInRange(pageServer);
  const webPageBase = `http://127.0.0.1:${pageState.port}`;
  apiState.pageOrigin = webPageBase;
  apiState.port = await listenInRange(apiServer);
  const webApiBase = `http://127.0.0.1:${apiState.port}`;

  const profile = path.join(process.env.TEMP || os.tmpdir(), `wp6-ui-probe-${process.pid}-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  let ctx = null;
  try {
    ctx = await chromium.launchPersistentContext(profile, {
      executablePath: chromePath,
      headless: false,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`,
        '--window-position=-2400,-2400', '--window-size=1280,920', '--no-first-run', '--no-default-browser-check'],
    });
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    let extId = null;
    for (let i = 0; i < 40 && !extId; i++) {
      try {
        for (const fname of ['Preferences', 'Secure Preferences']) {
          const pref = path.join(profile, 'Default', fname);
          if (!fs.existsSync(pref)) continue;
          const j = JSON.parse(fs.readFileSync(pref, 'utf8'));
          const st = (j.extensions && j.extensions.settings) || {};
          extId = Object.keys(st).find((k) => norm(st[k].path) === norm(ROOT)) || null;
          if (extId) break;
        }
      } catch { /* retry */ }
      if (!extId) await sleep(300);
    }
    if (!extId) throw new Error('extension id not found');
    console.log(`INFO extension id=${extId} extMock=${extBase} webPage=${webPageBase} webApi=${webApiBase}`);

    // 种子会话与设置（经扩展页 chrome.storage.local 写入，真实 SW 读取）
    const seedPage = await ctx.newPage();
    await seedPage.goto(`chrome-extension://${extId}/moox.html#/ai`, { waitUntil: 'load', timeout: 20000 });
    await seedPage.evaluate(async ({ extBase }) => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        kt_session: { token: 'wp6-test-token', email: 'wp6@example.com', mode: 'remote', loginAt: Date.now() },
        settings: {
          accountServer: extBase,
          aiModel: 'mock-model',
          aiModelList: ['mock-model'],
          aiCloudSync: 'off',
          rlAiAssistant: 'on',
          aiPromptList: [{ id: 'wp6-p1', name: 'WP6Prompt', content: 'WP6_CUSTOM_SYSTEM_PROMPT_MARKER' }],
          aiSkillList: [],
          mxLang: 'zh',
        },
        mooxAiSessions: [],
        mooxAiActive: '',
        mooxAiTombstones: {},
      });
    }, { extBase });
    await seedPage.close();

    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String((e && e.stack) || e)));
    await page.addInitScript(() => {
      window.__wp6Rej = [];
      window.addEventListener('unhandledrejection', (e) => {
        window.__wp6Rej.push(String((e.reason && e.reason.stack) || e.reason));
      });
    });

    // ================= A-108 + U-103 + A-129（在 #/ai 真实工作区） =================
    await page.goto(`chrome-extension://${extId}/moox.html#/options`, { waitUntil: 'load', timeout: 20000 });
    await page.waitForSelector('.kt-settings, #root .kt-card, #root .mx-settings', { timeout: 15000 }).catch(() => {});
    await sleep(1200);

    // A-129：CDP 监听统计（只统计 scriptId 属于 aipage.js 的 document 监听，排除 ui.js 顶栏等无关监听）
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Debugger.enable');
    await cdp.send('DOM.enable');
    const scriptUrls = new Map();
    cdp.on('Debugger.scriptParsed', (ev) => { scriptUrls.set(ev.scriptId, ev.url || ''); });
    await cdp.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    // 触发一次 Debugger 脚本上报：重新加载当前页，捕获所有 scriptParsed
    await page.reload({ waitUntil: 'load' });
    await sleep(1500);
    const docListenersAipage = async () => {
      const { result } = await cdp.send('Runtime.evaluate', { expression: 'document' });
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
      const mine = listeners.filter((l) => {
        const u = scriptUrls.get(l.scriptId) || '';
        return u.endsWith('/js/aipage.js') || u.includes('/js/aipage.js?');
      });
      const c = { click: 0, keydown: 0, scroll: 0 };
      for (const l of mine) if (c[l.type] != null) c[l.type]++;
      return { ...c, totalDoc: listeners.length };
    };
    const baseOptionsListeners = await docListenersAipage();

    const aiVisits = [];
    const optionsLeaves = [];
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => { location.hash = '#/ai'; });
      await page.waitForSelector('#ai-chat #ai-input', { timeout: 15000 });
      await sleep(600);
      aiVisits.push(await docListenersAipage());
      if (i === 0) {
        // 在第一次进入 AI 页时顺便验证「离开 AI 页 scroll 不做 AI querySelectorAll」前先记录一次 AI 页基线
      }
      await page.evaluate(() => { location.hash = '#/options'; });
      await page.waitForSelector('#ai-chat', { state: 'detached', timeout: 15000 });
      await sleep(800);
      optionsLeaves.push(await docListenersAipage());
    }
    // 离开 AI 页后触发 scroll，统计 .ai-sess-menu 查询次数
    await page.evaluate(() => { location.hash = '#/options'; });
    await sleep(600);
    const aiQueryCountAfterLeave = await page.evaluate(async () => {
      const orig = Document.prototype.querySelectorAll;
      let n = 0;
      Document.prototype.querySelectorAll = function (sel) { if (String(sel).includes('.ai-sess-menu')) n++; return orig.call(this, sel); };
      window.dispatchEvent(new Event('scroll'));
      document.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
      Document.prototype.querySelectorAll = orig;
      return n;
    });
    await page.evaluate(() => { location.hash = '#/ai'; });
    await page.waitForSelector('#ai-chat #ai-input', { timeout: 15000 });
    await sleep(600);
    const aiFourthVisit = await docListenersAipage();

    check('WP6-A129-LISTENERS-NO-GROWTH',
      aiVisits.every((v) => v.keydown === aiVisits[0].keydown && v.scroll === aiVisits[0].scroll && v.click === aiVisits[0].click)
      && aiVisits[0].keydown === 1 && aiVisits[0].scroll === 1
      && aiFourthVisit.click === aiVisits[0].click && aiFourthVisit.keydown === aiVisits[0].keydown && aiFourthVisit.scroll === aiVisits[0].scroll,
      `aiVisits=${JSON.stringify(aiVisits.map((v) => ({ c: v.click, k: v.keydown, s: v.scroll })))} 4th=${JSON.stringify({ c: aiFourthVisit.click, k: aiFourthVisit.keydown, s: aiFourthVisit.scroll })}`);
    check('WP6-A129-UNBIND-ON-LEAVE',
      optionsLeaves.every((v) => v.keydown === baseOptionsListeners.keydown && v.scroll === baseOptionsListeners.scroll && v.click - baseOptionsListeners.click <= 1)
      && aiQueryCountAfterLeave === 0,
      `baseOptions=${JSON.stringify(baseOptionsListeners)} leaves=${JSON.stringify(optionsLeaves.map((v) => ({ c: v.click, k: v.keydown, s: v.scroll })))} aiSessMenuQueriesOnLeave=${aiQueryCountAfterLeave}`);

    // ---------------- A-108 提示词选用 → 发送 → SSE → chrome.storage.local 落盘 ----------------
    // 追踪 generate 内创建的 done Promise 是否兑现
    await page.evaluate(() => {
      window.__createdPromises = [];
      const OrigP = window.Promise;
      window.__OrigPromise = OrigP;
      window.Promise = class extends OrigP {
        constructor(ex) { super(ex); window.__createdPromises.push(this); }
      };
    });
    await page.click('.ai-head-ops button:nth-child(2)');
    await page.waitForSelector('#ai-promptmenu .ai-popmenu-item', { timeout: 5000 });
    const promptMenuItems = page.locator('#ai-promptmenu .ai-popmenu-item');
    await promptMenuItems.first().click();
    await sleep(150);
    const badgeBefore = await page.evaluate(() => {
      const b = document.getElementById('ai-activeprompt');
      return b ? { hidden: b.classList.contains('hidden'), text: b.textContent } : null;
    });
    await page.fill('#ai-input', 'WP6 prompt persistence test');
    await page.click('#ai-sendbtn');

    let storageAfterPrompt = null;
    const deadline1 = Date.now() + 8000;
    while (Date.now() < deadline1) {
      storageAfterPrompt = await page.evaluate(async () => (await chrome.storage.local.get({ mooxAiSessions: [] })).mooxAiSessions);
      const found = (storageAfterPrompt || []).find((s) => (s.messages || []).some((m) => m.role === 'assistant' && m.content.includes('Reply part1 part2')));
      if (found) break;
      await sleep(200);
    }
    await sleep(400);
    const afterPromptChecks = await page.evaluate(async (OrigPromiseList) => {
      const rej = window.__wp6Rej || [];
      const badge = document.getElementById('ai-activeprompt');
      // 用独立原生 Promise.race 检查 done 是否已 resolve（2s 内未 resolve 视为悬挂）
      const tracked = window.__createdPromises || [];
      window.Promise = window.__OrigPromise || window.Promise;
      const settled = await Promise.all(tracked.map((p) => window.Promise.race([
        p.then(() => 'fulfilled', () => 'rejected'),
        new window.Promise((r) => setTimeout(() => r('pending'), 300)),
      ])));
      return {
        rej,
        badgeHidden: badge ? badge.classList.contains('hidden') : true,
        badgeText: badge ? badge.textContent : '',
        anyPending: settled.includes('pending'),
        trackedCount: tracked.length,
      };
    });
    void storageAfterPrompt;
    const persistedSession = await page.evaluate(async () => {
      const arr = (await chrome.storage.local.get({ mooxAiSessions: [] })).mooxAiSessions || [];
      return arr.find((s) => (s.messages || []).some((m) => m.content === 'WP6 prompt persistence test')) || null;
    });
    const userMsgs = persistedSession ? persistedSession.messages.filter((m) => m.role === 'user') : [];
    const asstMsgs = persistedSession ? persistedSession.messages.filter((m) => m.role === 'assistant') : [];
    check('WP6-A108-PROMPT-REPLY-PERSISTED',
      !!persistedSession && userMsgs.some((m) => m.content === 'WP6 prompt persistence test')
      && asstMsgs.some((m) => m.content.includes('Reply part1 part2')),
      `badgeBefore=${JSON.stringify(badgeBefore)} persistedMessages=${JSON.stringify(persistedSession && persistedSession.messages.map((m) => [m.role, m.content]))}`);
    check('WP6-A108-NO-REFERROR-NO-HANG',
      afterPromptChecks.rej.length === 0 && pageErrors.length === 0 && !afterPromptChecks.anyPending && afterPromptChecks.badgeHidden,
      `unhandledRej=${JSON.stringify(afterPromptChecks.rej.slice(0, 3))} pageErrors=${JSON.stringify(pageErrors.slice(0, 3))} anyPending=${afterPromptChecks.anyPending} badgeHidden=${afterPromptChecks.badgeHidden}`);
    const lastBody = extMock.state.lastChatBody;
    check('WP6-A108-PROMPT-APPLIED-TO-REQUEST',
      !!(lastBody && Array.isArray(lastBody.messages) && lastBody.messages.some((m) => m.role === 'system' && m.content.includes('WP6_CUSTOM_SYSTEM_PROMPT_MARKER'))),
      `systemMsg=${JSON.stringify(lastBody && lastBody.messages && lastBody.messages[0])}`);

    // UI 徽标 paint 抛错故障注入：验证 saveSessions 与 resolveDone 不被阻断
    await page.evaluate(() => {
      const b = document.getElementById('ai-activeprompt');
      if (b) Object.defineProperty(b, 'innerHTML', { configurable: true, set() { throw new Error('injected paint failure'); } });
      window.__rejBeforeFault = (window.__wp6Rej || []).length;
      const OrigP = window.Promise;
      window.__trackedFault = [];
      window.Promise = class extends OrigP { constructor(ex) { super(ex); window.__trackedFault.push(this); } };
    });
    await page.click('.ai-head-ops button:nth-child(2)');
    await page.waitForSelector('#ai-promptmenu .ai-popmenu-item', { timeout: 5000 });
    await page.locator('#ai-promptmenu .ai-popmenu-item').first().click();
    await page.fill('#ai-input', 'WP6 fault-injection persistence test');
    await page.click('#ai-sendbtn');
    let faultSaved = false;
    const deadline2 = Date.now() + 8000;
    while (Date.now() < deadline2) {
      faultSaved = await page.evaluate(async () => {
        const arr = (await chrome.storage.local.get({ mooxAiSessions: [] })).mooxAiSessions || [];
        return arr.some((s) => (s.messages || []).filter((m) => m.content === 'WP6 fault-injection persistence test').length === 1
          && s.messages.some((m) => m.role === 'assistant' && m.content.includes('Reply part1 part2')));
      });
      if (faultSaved) break;
      await sleep(200);
    }
    await sleep(400);
    const faultMeta = await page.evaluate(async () => {
      window.Promise = window.__OrigPromise || window.Promise;
      const tracked = window.__trackedFault || [];
      const settled = await Promise.all(tracked.map((p) => Promise.race([p.then(() => 'fulfilled', () => 'rejected'), new Promise((r) => setTimeout(() => r('pending'), 300))])));
      return { newRej: (window.__wp6Rej || []).slice(window.__rejBeforeFault || 0), anyPending: settled.includes('pending') };
    });
    check('WP6-A108-PAINT-THROW-SAFE', faultSaved && faultMeta.newRej.length === 0 && !faultMeta.anyPending,
      `faultSaved=${faultSaved} newRej=${JSON.stringify(faultMeta.newRej)} anyPending=${faultMeta.anyPending}`);
    // 解除故障注入的 innerHTML setter，恢复原生徽标 DOM 供后续 U-103 选中态检查
    await page.evaluate(() => {
      const b = document.getElementById('ai-activeprompt');
      if (b) delete b.innerHTML;
    });

    // ---------------- U-103 设置弹窗内提示词弹层层级 / elementFromPoint / 普通 click / Esc 分层 ----------------
    const settingsBtn = page.locator('.ai-head-ops button').nth(2);
    await settingsBtn.click();
    await page.waitForSelector('.mx-dialog-mask .ai-settings .ai-field-btn', { timeout: 5000 });
    const fieldBtns = page.locator('.mx-dialog-mask .ai-settings .ai-field-btn');
    const btnLib = fieldBtns.nth(1);
    await btnLib.click();
    await page.waitForSelector('#ai-promptmenu .ai-popmenu-item', { timeout: 5000 });
    await sleep(150);

    const stacking = await page.evaluate(() => {
      const pop = document.getElementById('ai-promptmenu');
      const mask = document.querySelector('.mx-dialog-mask');
      const item = pop && pop.querySelectorAll('.ai-popmenu-item')[1] ? pop.querySelectorAll('.ai-popmenu-item')[1] : pop && pop.querySelector('.ai-popmenu-item');
      const popZ = pop ? Number(getComputedStyle(pop).zIndex) : NaN;
      const maskZ = mask ? Number(getComputedStyle(mask).zIndex) : NaN;
      const r = item ? item.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      const hit = item ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      // AGENTS 三问测量：设置行内控件高度一致性、右缘对齐、无重叠
      const inputs = [...document.querySelectorAll('.ai-setrow input, .ai-setrow .ai-field-btn')];
      const heights = inputs.map((n) => Math.round(n.getBoundingClientRect().height * 10) / 10);
      const rightEdges = inputs.map((n) => Math.round(n.getBoundingClientRect().right * 10) / 10);
      return {
        popClass: pop ? pop.className : '',
        popParentIsBody: pop ? pop.parentElement === document.body : false,
        popZ, maskZ,
        hitTag: hit ? hit.tagName : null,
        hitClass: hit ? String(hit.className || '') : null,
        hitIsItemOrChild: !!(item && hit && (hit === item || item.contains(hit))),
        hitIsMask: !!(hit && hit.classList.contains('mx-dialog-mask')),
        heights, rightEdges: [...new Set(rightEdges)],
      };
    });
    evidence.details.U103Stacking = stacking;

    const shotPath = path.join(EVID_DIR, TAG === 'baseline' ? 'WP6-U103-red.png' : 'WP6-U103.png');
    await page.screenshot({ path: shotPath });

    let normalClickOk = false, normalClickErr = '';
    const chosenText = await page.locator('#ai-promptmenu .ai-popmenu-item').nth(1).textContent().catch(() => '');
    try {
      await page.locator('#ai-promptmenu .ai-popmenu-item').nth(1).click({ timeout: 3500 });
      normalClickOk = true;
    } catch (e) { normalClickErr = String(e.message || e).slice(0, 220); }
    await sleep(250);
    const afterPick = await page.evaluate(() => ({
      popExists: !!document.getElementById('ai-promptmenu'),
      maskCount: document.querySelectorAll('.mx-dialog-mask').length,
      badgeHidden: document.getElementById('ai-activeprompt') ? document.getElementById('ai-activeprompt').classList.contains('hidden') : true,
      badgeText: document.getElementById('ai-activeprompt') ? document.getElementById('ai-activeprompt').textContent : '',
    }));

    check('WP6-U103-ZINDEX-AND-HIT-TEST',
      stacking.popZ > stacking.maskZ && stacking.popClass.includes('in-dialog') && stacking.hitIsItemOrChild && !stacking.hitIsMask,
      `popClass="${stacking.popClass}" popZ=${stacking.popZ} maskZ=${stacking.maskZ} hit=${stacking.hitTag}.${stacking.hitClass} hitIsItemOrChild=${stacking.hitIsItemOrChild} screenshot=${shotPath}`);
    check('WP6-U103-NORMAL-CLICK-PICK',
      normalClickOk && !afterPick.popExists && afterPick.maskCount === 1 && !afterPick.badgeHidden && afterPick.badgeText.trim().length > 0,
      `normalClickOk=${normalClickOk} err=${normalClickErr} afterPick=${JSON.stringify(afterPick)} chosen="${chosenText}"`);
    check('WP6-UI-THREE-Q-AI-SETTINGS', new Set(stacking.heights).size === 1 && stacking.rightEdges.length === 1,
      `input/btn heights=${JSON.stringify(stacking.heights)} uniqueRightEdges=${JSON.stringify(stacking.rightEdges)}`);

    // Esc 第一次只关弹层；再按 Esc 关设置模态框
    await page.evaluate(() => { document.getElementById('ai-promptmenu')?.remove(); });
    if (!(await page.locator('.mx-dialog-mask').count())) {
      await settingsBtn.click();
      await page.waitForSelector('.mx-dialog-mask .ai-settings .ai-field-btn', { timeout: 5000 });
    }
    await page.locator('.mx-dialog-mask .ai-settings .ai-field-btn').nth(1).click();
    await page.waitForSelector('#ai-promptmenu', { state: 'attached', timeout: 4000 }).catch(() => {});
    await sleep(150);
    await page.keyboard.press('Escape');
    await sleep(200);
    const esc1 = await page.evaluate(() => ({
      popExists: !!document.getElementById('ai-promptmenu'),
      maskCount: document.querySelectorAll('.mx-dialog-mask').length,
    }));
    await page.keyboard.press('Escape');
    await sleep(200);
    const esc2 = await page.evaluate(() => ({
      popExists: !!document.getElementById('ai-promptmenu'),
      maskCount: document.querySelectorAll('.mx-dialog-mask').length,
    }));
    check('WP6-U103-ESC-LAYERED', esc1.popExists === false && esc1.maskCount === 1 && esc2.maskCount === 0,
      `esc1=${JSON.stringify(esc1)} esc2=${JSON.stringify(esc2)}`);
    await page.evaluate(() => { document.querySelectorAll('.mx-dialog-mask, .ai-popmenu').forEach((n) => n.remove()); });

    try {
    // A-129 / ui.js 确认框 Esc 不受影响 + 非本页模态不误删
    await settingsBtn.click();
    await page.waitForSelector('.mx-dialog-mask[data-ai-modal], .mx-dialog-mask', { timeout: 4000 });
    const confirmCheck = await page.evaluate(async () => {
      const foreign = document.createElement('div');
      foreign.className = 'mx-dialog-mask';
      foreign.id = 'wp6-foreign-mask';
      document.body.appendChild(foreign);
      const { confirmDialog } = await import('/js/ui.js').catch(() => import('./js/ui.js'));
      const p = confirmDialog('WP6 confirm esc check');
      await new Promise((r) => setTimeout(r, 100));
      return { confirmOpen: document.querySelectorAll('.mx-dialog-mask').length };
    });
    void confirmCheck;
    await page.keyboard.press('Escape');
    await sleep(250);
    const afterConfirmEsc = await page.evaluate(() => ({
      masks: document.querySelectorAll('.mx-dialog-mask').length,
      foreignAlive: !!document.getElementById('wp6-foreign-mask'),
      aiModalAlive: !!document.querySelector('.mx-dialog-mask .ai-settings'),
    }));
    check('WP6-A129-CONFIRM-ESC-AND-SCOPE', afterConfirmEsc.foreignAlive === true && afterConfirmEsc.masks === (afterConfirmEsc.aiModalAlive ? 2 : 1),
      `afterConfirmEsc=${JSON.stringify(afterConfirmEsc)}`);
    } catch (e) { check('WP6-CONFIRM-ESC-BLOCK', false, String(e && e.message || e).slice(0, 300)); }
    await page.evaluate(() => { document.querySelectorAll('.mx-dialog-mask, .ai-popmenu').forEach((n) => n.remove()); });

    try {
    // ---------------- interrupted 部分文本保留（aipage） ----------------
    extMock.state.mode = 'interrupt';
    extMock.state.partialText = 'AIPAGE_PARTIAL_STREAM_KEPT';
    await page.fill('#ai-input', 'aipage interrupt keep test');
    await page.click('#ai-sendbtn');
    let aipagePartialSaved = '';
    const deadline3 = Date.now() + 8000;
    while (Date.now() < deadline3) {
      aipagePartialSaved = await page.evaluate(async () => {
        const arr = (await chrome.storage.local.get({ mooxAiSessions: [] })).mooxAiSessions || [];
        for (const s of arr) {
          const hit = (s.messages || []).find((m) => m.role === 'assistant' && m.content.includes('AIPAGE_PARTIAL_STREAM_KEPT'));
          if (hit) return hit.content;
        }
        return '';
      });
      if (aipagePartialSaved.includes('AIPAGE_PARTIAL_STREAM_KEPT')) break;
      await sleep(200);
    }
    await sleep(300);
    check('WP6-INTERRUPTED-AIPAGE-PARTIAL-KEPT',
      aipagePartialSaved.includes('AIPAGE_PARTIAL_STREAM_KEPT') && /中断|interrupted|closed|提前/i.test(aipagePartialSaved),
      `savedAssistant="${aipagePartialSaved}"`);
    extMock.state.mode = 'sse';

    // ---------------- A-114 flushCloudPush ok 守卫与收敛 ----------------
    // 先准备一个带消息的会话和旧墓碑，设置 aiCloudSync=on，触发 saveSessions(id)
    await page.evaluate(async ({ extBase }) => {
      const t0 = Date.now();
      const sess = {
        id: 'a114-target', title: 'A114 Session', createdAt: t0 - 10000, updatedAt: t0 - 5000,
        messages: [{ role: 'user', content: 'a114 seed message', at: t0 - 5000 }], source: 'local',
      };
      const st = await chrome.storage.local.get({ settings: {} });
      await chrome.storage.local.set({
        settings: { ...st.settings, accountServer: extBase, aiCloudSync: 'on', aiCloudSyncExplicit: true },
        mooxAiSessions: [sess],
        mooxAiActive: 'a114-target',
        mooxAiTombstones: { 'a114-target': t0 - 8000 },
      });
      // 启用 aiCloudSync 需要 sendMsg('auth.session') 返回 remote 模式（kt_session 已预置 remote）
    }, { extBase });
    extMock.state.putMode = 'stale';
    extMock.state.remoteUpdatedAt = Date.now() + 60000; // 远端比本地新
    extMock.state.putCount = 0;
    await page.evaluate(() => { location.hash = '#/options'; });
    await sleep(900);
    await page.evaluate(() => { location.hash = '#/ai'; });
    await page.waitForSelector('#ai-chat #ai-input', { timeout: 15000 });
    await page.waitForSelector('#ai-sesslist .ai-sess', { timeout: 15000 });
    await sleep(500);
    // 触发一次会调用 saveSessions(s.id) 的真实操作：重命名会话经 promptDialog 输入确定
    // 更简单：对当前会话执行编辑或新建再切换。这里直接通过发送一条消息后落盘会污染 PUT 对象——改用改标题双击？AI 页无双击重命名。
    // 用 sessSel 触发 change 只调 saveSessions()（不带 id）；改用 messageOps 删除单条会调用 saveSessions(s.id)：
    // 预置消息只有 1 条 user，调用会话列表「更多→重命名」流程走真实 UI：
    await page.locator('#ai-sesslist .ai-sess').first().hover();
    await page.locator('#ai-sesslist .ai-sess-more').first().click();
    await page.locator('#ai-sesslist .ai-sess-menu-item').first().click(); // renameChat
    await page.waitForSelector('.mx-dialog-mask input', { timeout: 5000 });
    await page.locator('.mx-dialog-mask .kt-btn.primary').click(); // ok
    await sleep(1600); // 900ms debounce + push

    const putCount1 = extMock.state.putCount;
    const tombAfterStale1 = await page.evaluate(async () => (await chrome.storage.local.get({ mooxAiTombstones: {} })).mooxAiTombstones['a114-target']);
    await sleep(2000); // 再观察是否盲目重推
    const putCount2 = extMock.state.putCount;
    const tombAfterStale2 = await page.evaluate(async () => (await chrome.storage.local.get({ mooxAiTombstones: {} })).mooxAiTombstones['a114-target']);

    // ok===true 分支：服务端 saved:true → 墓碑应清除
    extMock.state.putMode = 'ok';
    await page.evaluate(() => { location.hash = '#/options'; });
    await sleep(600);
    await page.evaluate(() => { location.hash = '#/ai'; });
    await page.waitForSelector('#ai-chat #ai-input', { timeout: 15000 });
    await page.waitForSelector('#ai-sesslist .ai-sess', { timeout: 15000 });
    await sleep(500);
    await page.locator('#ai-sesslist .ai-sess').first().hover();
    await page.locator('#ai-sesslist .ai-sess-more').first().click();
    await page.locator('#ai-sesslist .ai-sess-menu-item').first().click();
    await page.waitForSelector('.mx-dialog-mask input', { timeout: 5000 });
    await page.locator('.mx-dialog-mask input').fill('A114 Renamed');
    await page.locator('.mx-dialog-mask .kt-btn.primary').click();
    await sleep(2000);
    const tombAfterOk = await page.evaluate(async () => (await chrome.storage.local.get({ mooxAiTombstones: {} })).mooxAiTombstones['a114-target']);
    await page.evaluate(async () => {
      const st = await chrome.storage.local.get({ settings: {} });
      await chrome.storage.local.set({ settings: { ...st.settings, aiCloudSync: 'off' } });
    });

    check('WP6-A114-FALSE-KEEPS-TOMBSTONE-NO-LOOP',
      putCount1 >= 1 && putCount2 === putCount1 && typeof tombAfterStale2 === 'number',
      `putCount1=${putCount1} putCount2=${putCount2} tomb1=${tombAfterStale1} tomb2=${tombAfterStale2}`);
    check('WP6-A114-TRUE-CLEARS-TOMBSTONE', tombAfterOk === undefined, `tombAfterOk=${tombAfterOk} putCountFinal=${extMock.state.putCount}`);
    } catch (e) { check('WP6-A114-BLOCK', false, String(e && e.message || e).slice(0, 300)); }

    try {
    // ---------------- U-105 window.open 不被覆盖 + U-106 悬浮助手 429 文案 + interrupted 部分保留 ----------------
    // 全新页面，在加载 readlater 前记录原生 window.open
    const rlPage = await ctx.newPage();
    const rlErrors = [];
    rlPage.on('pageerror', (e) => rlErrors.push(String((e && e.stack) || e)));
    await rlPage.goto(`chrome-extension://${extId}/moox.html#/options`, { waitUntil: 'load', timeout: 20000 });
    await sleep(1000);
    await rlPage.evaluate(() => { window.__origOpenFn = window.open; });
    await rlPage.evaluate(() => { location.hash = '#/readlater'; });
    await rlPage.waitForSelector('#mx-rlai-root .mx-rlai-ball', { timeout: 15000 });
    await sleep(800);
    const openCheck1 = await rlPage.evaluate(() => ({
      type: typeof window.open,
      sameRef: window.open === window.__origOpenFn,
      nativeStr: String(window.open).slice(0, 40),
    }));
    // 悬浮球展开/折叠真实点击
    await rlPage.click('.mx-rlai-ball');
    await sleep(350);
    const panelOpen1 = await rlPage.evaluate(() => document.querySelector('.mx-rlai-panel')?.classList.contains('open'));
    await rlPage.click('.mx-rlai-min');
    await sleep(350);
    const panelOpen2 = await rlPage.evaluate(() => document.querySelector('.mx-rlai-panel')?.classList.contains('open'));
    await rlPage.click('.mx-rlai-ball');
    await sleep(350);
    const openCheck2 = await rlPage.evaluate(() => ({ type: typeof window.open, sameRef: window.open === window.__origOpenFn }));
    check('WP6-U105-WINDOW-OPEN-PRESERVED', openCheck1.type === 'function' && openCheck1.sameRef && openCheck2.type === 'function' && openCheck2.sameRef,
      `beforeToggle=${JSON.stringify(openCheck1)} afterToggle=${JSON.stringify(openCheck2)}`);
    check('WP6-U105-PANEL-TOGGLE-WORKS', panelOpen1 === true && panelOpen2 === false && rlErrors.length === 0,
      `panelOpen1=${panelOpen1} panelOpen2=${panelOpen2} rlErrors=${JSON.stringify(rlErrors.slice(0, 2))}`);

    // U-106：真实 mock 429（responseBody 由 ai-stream.js 挂载）→ 面板内出现 used/quota 文案
    extMock.state.mode = 'quota429';
    await rlPage.fill('#mx-rlai-input', 'trigger quota 429 please');
    await rlPage.click('#mx-rlai-send');
    let rlLastText = '';
    const deadline4 = Date.now() + 8000;
    while (Date.now() < deadline4) {
      rlLastText = await rlPage.evaluate(() => {
        const msgs = [...document.querySelectorAll('.mx-rlai-log .mx-rlai-msg.ai')];
        return msgs.length ? msgs[msgs.length - 1].textContent : '';
      });
      if (rlLastText && !rlLastText.includes('思考') && rlLastText.length > 4 && rlLastText !== '') {
        const disabled = await rlPage.evaluate(() => document.getElementById('mx-rlai-send')?.classList.contains('danger'));
        if (!disabled) break;
      }
      await sleep(200);
    }
    await sleep(500);
    check('WP6-U106-RL-QUOTA-429-NONEMPTY', rlLastText.includes('30/30') && rlLastText.length > 10,
      `rlQuotaText="${rlLastText}"`);

    // 悬浮助手 interrupted 部分保留
    extMock.state.mode = 'interrupt';
    extMock.state.partialText = 'RL_PARTIAL_STREAM_KEPT';
    await rlPage.fill('#mx-rlai-input', 'trigger rl interrupt');
    await rlPage.click('#mx-rlai-send');
    let rlPartText = '';
    const deadline5 = Date.now() + 8000;
    while (Date.now() < deadline5) {
      await sleep(250);
      rlPartText = await rlPage.evaluate(() => {
        const msgs = [...document.querySelectorAll('.mx-rlai-log .mx-rlai-msg.ai')];
        return msgs.length ? msgs[msgs.length - 1].textContent : '';
      });
      if (rlPartText.includes('RL_PARTIAL_STREAM_KEPT')) {
        await sleep(500);
        rlPartText = await rlPage.evaluate(() => {
          const msgs = [...document.querySelectorAll('.mx-rlai-log .mx-rlai-msg.ai')];
          return msgs.length ? msgs[msgs.length - 1].textContent : '';
        });
        break;
      }
    }
    check('WP6-INTERRUPTED-RL-PARTIAL-KEPT',
      rlPartText.includes('RL_PARTIAL_STREAM_KEPT') && /中断|interrupted|closed|提前/i.test(rlPartText),
      `rlInterruptedText="${rlPartText}"`);
    extMock.state.mode = 'sse';
    await rlPage.close().catch(() => {});
    await page.close().catch(() => {});
    } catch (e) { check('WP6-RL-ASSISTANT-BLOCK', false, String(e && e.message || e).slice(0, 300)); }

    try {
    // ================= U-107 Web 助手删除回滚与跨源 credentials（真实浏览器页面 + 跨端口跨源 API） =================
    const setCookiePage = await ctx.newPage();
    await setCookiePage.goto(`${webApiBase}/set-cookie`, { waitUntil: 'load' });
    await setCookiePage.close();

    const webPage = await ctx.newPage();
    const webErrors = [];
    webPage.on('pageerror', (e) => webErrors.push(String((e && e.stack) || e)));
    webPage.on('dialog', (d) => d.accept());
    await webPage.addInitScript((apiBase) => {
      localStorage.setItem('mxApiBase', apiBase);
    }, webApiBase);
    await webPage.goto(`${webPageBase}/assistant/`, { waitUntil: 'load', timeout: 20000 });
    await webPage.waitForSelector('.sess[data-id="s-del-1"] .del', { timeout: 10000 });
    await sleep(300);

    // 失败路径：500 → 行保留、按钮恢复可用、出现错误 toast
    apiState.deleteStatus = 500;
    apiState.deleteAttempts = 0;
    await webPage.locator('.sess[data-id="s-del-1"] .del').click({ timeout: 4000 });
    await sleep(1000);
    const delFailState = await webPage.evaluate(() => ({
      rowExists: !!document.querySelector('.sess[data-id="s-del-1"]'),
      toastText: document.getElementById('toast')?.textContent || '',
      toastVisible: document.getElementById('toast')?.style.display !== 'none',
      delBusy: document.querySelector('.sess[data-id="s-del-1"] .del')?.dataset.busy || '',
    }));
    check('WP6-U107-DELETE-FAIL-KEEPS-ROW-AND-TOASTS',
      apiState.deleteAttempts === 1 && delFailState.rowExists && delFailState.toastText.includes('mock server delete boom') && delFailState.delBusy !== '1',
      `deleteAttempts=${apiState.deleteAttempts} state=${JSON.stringify(delFailState)}`);

    // 成功路径：200 → 行移除，重新拉服务端也不复活（若基线已移除则先校验重新拉取行为后跳过二次点击）
    apiState.deleteStatus = 200;
    try {
      if (await webPage.locator('.sess[data-id="s-del-1"] .del').count()) {
        await webPage.locator('.sess[data-id="s-del-1"] .del').click({ timeout: 4000 });
      }
      await sleep(600);
      await webPage.evaluate(() => window.dispatchEvent(new Event('focus')));
      await sleep(600);
    } catch { /* ignore */ }
    const delOkState = await webPage.evaluate(() => ({ rowExists: !!document.querySelector('.sess[data-id="s-del-1"]') }));
    check('WP6-U107-DELETE-SUCCESS-REMOVES-ROW', !delOkState.rowExists, `after 200 & refetch rowExists=${delOkState.rowExists}`);

    // 跨源流式 credentials：apiBase 指向不同端口（跨源），Cookie 应随 include 发送
    await webPage.fill('#input', 'cross origin credentials test');
    await webPage.locator('#send').click();
    await sleep(1500);
    const streamInfo = {
      cookie: apiState.lastStreamCookie,
      receivedBody: !!apiState.lastStreamBody,
      pageLogText: await webPage.evaluate(() => document.getElementById('log')?.textContent || ''),
      webErrors: webErrors.slice(0, 3),
    };
    check('WP6-U107-CROSS-ORIGIN-CREDENTIALS-INCLUDE',
      apiState.lastStreamCookie.includes('wp6sess=cookie-token') && apiState.lastStreamBody !== null && streamInfo.pageLogText.includes('web stream ok'),
      `streamCookie="${streamInfo.cookie}" bodySent=${streamInfo.receivedBody} logText="${streamInfo.pageLogText.slice(-80)}" errors=${JSON.stringify(streamInfo.webErrors)}`);
    await webPage.close();
    } catch (e) { check('WP6-U107-BLOCK', false, String(e && e.message || e).slice(0, 300)); }

    try {
    // ================= U-111 console 畸形 hash 与审计下拉全量选项（真实 console 壳） =================
    const consolePage = await ctx.newPage();
    const consoleErrors = [];
    consolePage.on('pageerror', (e) => consoleErrors.push(String((e && e.stack) || e)));
    await consolePage.addInitScript(() => {
      localStorage.removeItem('mxApiBase');   // 隔离前序跨源测试写入的同源 localStorage，走 console 同源 mock API
      window.__consoleRej = [];
      window.addEventListener('unhandledrejection', (e) => window.__consoleRej.push(String((e.reason && e.stack) || e.reason)));
    });
    await consolePage.goto(`${webPageBase}/console#/security`, { waitUntil: 'load', timeout: 20000 });
    await consolePage.waitForFunction(() => {
      const sel = document.querySelector('#page select.inp');
      return !!(sel && sel.options.length > 5);
    }, null, { timeout: 20000 });
    const selectOptions = await consolePage.evaluate(() => {
      const sel = document.querySelector('#page select.inp');
      return sel ? [...sel.options].map((o) => o.value).filter(Boolean) : [];
    });
    const expectedAudit = collectAuditActions();
    const missingInDom = expectedAudit.filter((a) => !selectOptions.includes(a));
    check('WP6-U111-AUDIT-DROPDOWN-ALL-ACTIONS', missingInDom.length === 0 && selectOptions.includes('order.refund') && selectOptions.includes('mode.change'),
      `selectOptions=${selectOptions.length} missingInDom=[${missingInDom.join(',')}]`);

    // 在控制台已正常渲染后切换到含残缺百分号序列的 hash
    await consolePage.evaluate(() => { location.hash = '#/security?q=%E0%A4%A'; });
    await sleep(2500);
    const badHashState = await consolePage.evaluate(() => {
      const secLink = document.querySelector('.c-side-link[data-page="security"]');
      return {
        uriErrorShown: (document.getElementById('page')?.textContent || '').includes('URIError'),
        secActive: !!(secLink && secLink.classList.contains('on')),
        pageChildren: document.getElementById('page')?.children.length || 0,
        pageTextHead: (document.getElementById('page')?.textContent || '').slice(0, 80),
        hash: location.hash,
        rej: window.__consoleRej || [],
      };
    });
    const hasMalformedPageError = consoleErrors.some((e) => /URIError|URI malformed/.test(e))
      || (badHashState.rej || []).some((e) => /URIError|URI malformed/.test(e));
    check('WP6-U111-CONSOLE-MALFORMED-HASH',
      !hasMalformedPageError && badHashState.secActive && badHashState.pageChildren > 0 && badHashState.rej.length === 0,
      `consoleErrors=${JSON.stringify(consoleErrors.slice(0, 3))} state=${JSON.stringify(badHashState)}`);
    await consolePage.close();
    } catch (e) { check('WP6-U111-CONSOLE-BLOCK', false, String(e && e.message || e).slice(0, 300)); }
  } finally {
    if (ctx) { try { await ctx.close(); } catch { /* ignore */ } }
    extMock.server.closeAllConnections?.();
    pageServer.closeAllConnections?.();
    apiServer.closeAllConnections?.();
    await Promise.all([extMock.server, pageServer, apiServer].map((s) => new Promise((r) => s.close(() => r()))).map((p) => p.catch(() => {})));
    await sleep(600);
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; }
      catch { await sleep(800); }
    }
  }
}

(async () => {
  try {
    await unitHttp();
    await unitQuota();
    await unitAuditAndTs();
    if (!UNIT_ONLY) await runBrowserTests();
  } catch (e) {
    check('WP6-PROBE-UNCAUGHT', false, String((e && e.stack) || e));
  }
  evidence.finishedAt = new Date().toISOString();
  evidence.pass = pass;
  evidence.fail = fail;
  const outPath = path.join(EVID_DIR, `WP6-probe-${TAG}.json`);
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2), 'utf8');
  console.log(`WP6 EVIDENCE ${outPath}`);
  console.log(`WP6 SUMMARY pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();
