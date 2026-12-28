// L1 复评前端/加密/助手回归探针（Playwright Chromium headless + context.route 虚拟 HTTPS 源，零 TCP 监听端口、不加载扩展）。
// 用法：node tests/client/l1-dom-probe.mjs [--src <模块根目录，默认主仓>] [--tools-root <含 .e2e-tools 的根，默认主仓>]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN_ROOT = path.resolve(HERE, '..', '..');
const argv = process.argv.slice(2);
const argVal = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };
const SRC = path.resolve(argVal('--src') || MAIN_ROOT);
// Playwright 与浏览器二进制不在 git archive 内：优先显式 --tools-root，找不到则从 SRC 逐级向上回溯到主仓自动命中
function findToolsRoot(start) {
  const explicit = argVal('--tools-root');
  const cands = [];
  if (explicit) cands.push(path.resolve(explicit));
  let cur = start;
  for (;;) { cands.push(cur); const up = path.dirname(cur); if (up === cur) break; cur = up; }
  cands.push(MAIN_ROOT);
  for (const d of cands) {
    if (fs.existsSync(path.join(d, '.e2e-tools/node_modules/playwright-core'))) return d;
  }
  return start;
}
const TOOLS_ROOT = findToolsRoot(SRC);

const require = createRequire(import.meta.url);
const { chromium } = require(path.join(TOOLS_ROOT, '.e2e-tools/node_modules/playwright-core'));
const chromeCandidates = [
  process.env.MOOX_CHROME,
  path.join(TOOLS_ROOT, '.chromium-e2e/chrome-win/chrome.exe'),
  path.join(TOOLS_ROOT, '.chromium-e2e/chrome-win64/chrome.exe'),
  path.join(TOOLS_ROOT, '.chromium-e2e/.cfte2e/chrome-win64/chrome.exe'),
].filter(Boolean);
const chromeExe = chromeCandidates.find((p) => fs.existsSync(p));
if (!chromeExe) throw new Error('未找到本地 Chromium 可执行文件');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
const ORIGIN = 'https://l1dom.local';

let pass = 0, fail = 0;
const failures = [];
const check = (id, ok, detail) => {
  const s = typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 400);
  console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${s}`);
  if (ok) pass++; else { fail++; failures.push(id); }
};

const chromeStub = () => {
  const PREFIX = '__mxl1stub__:';
  const listeners = [];
  const storeApi = {
    async get(keys) {
      const out = {};
      const read = (k) => { const raw = localStorage.getItem(PREFIX + k); return raw == null ? undefined : JSON.parse(raw); };
      if (keys == null) {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(PREFIX)) out[k.slice(PREFIX.length)] = JSON.parse(localStorage.getItem(k));
        }
        return out;
      }
      if (typeof keys === 'string') { const v = read(keys); if (v !== undefined) out[keys] = v; return out; }
      if (Array.isArray(keys)) { for (const k of keys) { const v = read(k); if (v !== undefined) out[k] = v; } return out; }
      for (const [k, dflt] of Object.entries(keys)) { const v = read(k); out[k] = v !== undefined ? v : dflt; }
      return out;
    },
    async set(obj) {
      const changes = {};
      for (const [k, v] of Object.entries(obj || {})) {
        const prev = localStorage.getItem(PREFIX + k);
        localStorage.setItem(PREFIX + k, JSON.stringify(v));
        changes[k] = { oldValue: prev ? JSON.parse(prev) : undefined, newValue: v };
      }
      for (const fn of listeners) { try { fn(changes, 'local'); } catch { /* ignore */ } }
    },
    async remove(keys) { for (const k of [].concat(keys)) localStorage.removeItem(PREFIX + k); },
  };
  const runtimeObj = {
    id: 'l1-dom-probe', lastError: null,
    getManifest: () => ({ version: '4.19.4-l1' }),
    getURL: (p) => location.origin + '/' + String(p).replace(/^\//, ''),
    sendMessage: (msg, cb) => {
      const mock = window.__swMock;
      if (typeof mock === 'function') return mock(msg, cb);
      if (cb) cb(undefined);
      return undefined;
    },
    onMessage: { addListener() {}, removeListener() {} },
    onInstalled: { addListener() {} }, onStartup: { addListener() {} },
  };
  const stub = {
    runtime: runtimeObj,
    storage: { local: storeApi, session: storeApi, onChanged: { addListener(fn) { listeners.push(fn); }, removeListener() {} } },
    tabs: { create: async () => ({}), query: async () => [] },
    windows: { create: async () => ({}), getLastFocused: async () => ({ id: 1 }) },
    i18n: { getMessage: () => '' },
  };
  try { Object.defineProperty(window, 'chrome', { value: stub, configurable: true, writable: true }); }
  catch { window.chrome = stub; }
};

const ASSISTANT_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>assistant</title></head><body>
<div id="app">
  <aside id="side"><div id="sesslist"></div><button id="new"></button><button id="m-sess"></button></aside>
  <main id="pane">
    <textarea id="input"></textarea><button id="send"></button><button id="regen"></button><button id="cop"></button>
    <div id="log"></div><div id="ops"></div>
    <label id="l-model"></label><label id="l-temp"></label><label id="l-mt"></label><label id="l-rounds"></label><label id="l-sys"></label>
    <select id="model"></select><input id="temp" value="0.7"><input id="maxtok" value="0"><input id="rounds" value="10"><input id="sys" value="">
    <div id="cloud-hint"></div><div id="quota-bar" hidden><i></i></div><span id="quota-text"></span>
  </main>
  <button id="m-pane"></button>
</div>
<div id="toast"></div>
<div id="auth" hidden>
  <h2 id="auth-title"></h2><div id="a-msg"></div>
  <div id="a-login"><input id="l-email"><input id="l-pwd" type="password"><button id="l-btn"></button><a id="to-reg"></a><a id="to-reset"></a></div>
  <div id="a-reg"><input id="r-email"><input id="r-otp"><input id="r-pwd"><input id="r-pwd2"><button id="r-send"></button><button id="r-btn"></button><a id="back1"></a></div>
  <div id="a-reset"><input id="s-email"><input id="s-otp"><input id="s-pwd"><button id="s-send"></button><button id="s-btn"></button><a id="back2"></a></div>
</div>
<script type="module" src="/web/assistant/ai.js"></script>
</body></html>`;

const CASHIER_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>cashier</title></head><body>
<a id="back-link"></a><div id="card"></div>
<script type="module" src="/web/cashier/cashier.js"></script>
</body></html>`;

async function main() {
  const browser = await chromium.launch({
    executablePath: chromeExe, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-proxy-server'],
  });
  const context = await browser.newContext();

  // 共享可观测状态（Node 侧拦截 API 记录）
  const authCalls = [];
  const putRecords = [];
  const sessionsStore = new Map();
  let chatMode = 'ok';
  let putStaleOnce = false;
  let getSessionsCalls = 0;

  await context.addInitScript(chromeStub);
  await context.route(`${ORIGIN}/**`, async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const pn = decodeURIComponent(u.pathname);
    const method = req.method();
    const fulfillJson = (status, obj) => route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(obj), headers: { 'cache-control': 'no-store' } });
    try {
      // ---- API 拦截 ----
      if (pn === '/api/v2/auth/revoke-other-sessions' || pn === '/api/v2/auth/revoke-sessions') {
        authCalls.push({ path: pn, method, auth: req.headers()['authorization'] || '' });
        return await fulfillJson(200, { status: true });
      }
      if (pn === '/api/v2/auth/get-session') {
        return await fulfillJson(200, { user: { id: 'u-web-1', email: 'web@l1.test', role: 'user' } });
      }
      if (pn === '/api/v2/me/usage') {
        return await fulfillJson(200, { plan: 'free', ai: { used: 0, quota: 30, resetAt: Date.now() + 3600000 } });
      }
      if (pn === '/api/v2/ai/models') return await fulfillJson(200, { models: [{ id: 'm1', label: 'm1' }] });
      if (pn === '/api/v2/ai/chat/completions' && method === 'POST') {
        if (chatMode === 'err500') {
          return await route.fulfill({ status: 502, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ error: { code: 'AI_UPSTREAM_FAILED', message: 'UPSTREAM-BOOM-502' } }) });
        }
        const body = chatMode === 'ok'
          ? 'data: {"choices":[{"delta":{"content":"GOOD-ANSWER"}}]}\n\ndata: [DONE]\n\n'
          : 'data: {"choices":[{"delta":{"content":"PARTIAL-TEXT"}}]}\n\n';
        return await route.fulfill({ status: 200, contentType: 'text/event-stream', body, headers: { 'cache-control': 'no-store' } });
      }
      if (pn === '/api/v2/ai/sessions' && method === 'GET') {
        getSessionsCalls++;
        return await fulfillJson(200, { sessions: [...sessionsStore.values()] });
      }
      if (pn.startsWith('/api/v2/ai/sessions/')) {
        const sid = decodeURIComponent(pn.slice('/api/v2/ai/sessions/'.length));
        if (method === 'PUT') {
          const b = req.postDataJSON() || {};
          putRecords.push({ id: sid, body: b });
          if (putStaleOnce) {
            putStaleOnce = false;
            return await fulfillJson(200, { saved: false, reason: 'stale', updatedAt: Date.now() + 60000 });
          }
          sessionsStore.set(sid, { id: sid, title: b.title || 't', createdAt: b.createdAt || Date.now(), updatedAt: b.updatedAt || Date.now(), messages: b.messages || [] });
          return await fulfillJson(200, { saved: true, updatedAt: Date.now() });
        }
        if (method === 'DELETE') { sessionsStore.delete(sid); return await fulfillJson(200, { deleted: true }); }
      }
      if (pn === '/api/v2/pay/sandbox/ORDL1/ticket') {
        return await fulfillJson(401, { error: { code: 'UNAUTHORIZED', message: 'login required' } });
      }
      if (pn === '/api/v2/auth/sign-in/email') {
        return await route.abort('failed'); // 模拟网络层直接失败（api() reject）
      }
      if (pn === '/api/v2/plans') return await fulfillJson(200, { plans: {}, ui: {} });

      // ---- 页面 HTML ----
      if (pn === '/probe.html') {
        return await route.fulfill({ status: 200, contentType: MIME['.html'], body: '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>' });
      }
      if (pn === '/assistant') {
        return await route.fulfill({ status: 200, contentType: MIME['.html'], body: ASSISTANT_HTML });
      }
      if (pn === '/cashier/ORDL1') {
        return await route.fulfill({ status: 200, contentType: MIME['.html'], body: CASHIER_HTML });
      }
      if (pn === '/config.json') return await fulfillJson(200, {});

      // ---- 静态模块文件（按 SRC 根目录映射）----
      let diskPath = null;
      if (pn.startsWith('/web/')) {
        diskPath = path.resolve(SRC, 'server/src/web', pn.slice('/web/'.length));
      } else {
        diskPath = path.resolve(SRC, pn.replace(/^\/+/, ''));
      }
      if (!diskPath.startsWith(SRC + path.sep) || !fs.existsSync(diskPath) || fs.statSync(diskPath).isDirectory()) {
        return await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found: ' + pn });
      }
      return await route.fulfill({ status: 200, contentType: MIME[path.extname(diskPath).toLowerCase()] || 'application/octet-stream', body: fs.readFileSync(diskPath) });
    } catch (e) {
      await route.abort('failed').catch(() => {});
    }
  });

  try {
    // ================= 1. getSettings 迁移不覆盖解密失败密文、不存 _undecrypted、返回值不被污染 =================
    {
      const page = await context.newPage();
      await page.goto(ORIGIN + '/probe.html');
      const r = await page.evaluate(async () => {
        const cm = await import('/js/common.js');
        const env1 = await cm.encryptSecret('real-webdav-pw-123');
        const env2 = await cm.encryptSecret('real-prov-key-456');
        // 改密文中部字符（避开 base64 尾部填充位，确保 GCM 认证标签必失败）
        const tamper = (s) => { const i = Math.floor(s.length / 2); return s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1); };
        const badEnv1 = tamper(env1), badEnv2 = tamper(env2);
        await cm.storageSet({
          startupLaunch: 'legacy-top',
          colorTheme: 'legacy-color-theme',
          settings: {
            webdavPassword: badEnv1,
            aiApiKey: 'plain-trigger-migration',
            aiProviderList: [{ id: 'p1', apiKey: badEnv2 }, { id: 'p2', apiKey: 'plain-p2-key' }],
          },
        });
        const got = await cm.getSettings();
        const after = (await cm.storageGet({ settings: null })).settings || {};
        const allTop = await cm.storageGet(null);
        const legacyTopLeft = cm.LEGACY_TOP_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(allTop, k));
        const migratedFlag = allTop.mxLegacyTopKeysMigratedV1 === true;
        const p1After = (after.aiProviderList || []).find((x) => x && x.id === 'p1') || {};
        const p2After = (after.aiProviderList || []).find((x) => x && x.id === 'p2') || {};
        const gotP1 = (got.aiProviderList || []).find((x) => x && x.id === 'p1') || {};
        const decTop = await cm.decryptSecret(after.aiApiKey || '');
        return {
          gotWebdav: got.webdavPassword, gotP1: gotP1.apiKey,
          afterWebdav: after.webdavPassword, badEnv1,
          afterP1: p1After.apiKey, badEnv2,
          afterAiEncrypted: String(after.aiApiKey || '').startsWith('enc:v1:'), decTop,
          p2Encrypted: String(p2After.apiKey || '').startsWith('enc:v1:'),
          hasUnd: Object.prototype.hasOwnProperty.call(after, '_undecrypted'),
          legacyInSettingsOk: after.startupLaunch === 'legacy-top' && after.colorTheme === 'legacy-color-theme' && got.startupLaunch === 'legacy-top',
          legacyTopLeft, migratedFlag,
        };
      });
      // N-121：LEGACY_TOP_KEYS 一次性迁入 settings（保留值），storage 顶层不再残留 10 键且写入迁移标记
      const ok = r.gotWebdav === '' && r.gotP1 === ''
        && r.afterWebdav === r.badEnv1 && r.afterWebdav !== ''
        && r.afterP1 === r.badEnv2
        && r.afterAiEncrypted && r.decTop === 'plain-trigger-migration' && r.p2Encrypted
        && !r.hasUnd && r.legacyInSettingsOk && r.migratedFlag && Array.isArray(r.legacyTopLeft) && r.legacyTopLeft.length === 0;
      check('L1-DOM-CRYPT-01 getSettings 明文迁移保留失败密文信封且不污染内存返回', ok, r);
      await page.close();
    }

    // ================= 2. revokeOtherSessions 调 /revoke-other-sessions（保留当前）且带 Bearer =================
    {
      const page = await context.newPage();
      await page.goto(ORIGIN + '/probe.html');
      const callRes = await page.evaluate(async () => {
        const cm = await import('/js/common.js');
        const cur = await cm.storageGet({ settings: {} });
        await cm.storageSet({
          settings: { ...(cur.settings || {}), accountServer: location.origin },
          kt_session: { email: 'u@l1.test', token: await cm.encryptSecret('tok-keep-current'), mode: 'remote', loginAt: Date.now() },
        });
        const authMod = await import('/js/auth.js');
        const ret = await authMod.revokeOtherSessions();
        return { ret };
      });
      await page.waitForTimeout(200);
      const hitOther = authCalls.some((c) => c.path === '/api/v2/auth/revoke-other-sessions' && c.method === 'POST' && c.auth === 'Bearer tok-keep-current');
      const hitAll = authCalls.some((c) => c.path === '/api/v2/auth/revoke-sessions');
      check('L1-DOM-AUTH-01 revokeOtherSessions 请求 /revoke-other-sessions 且不调用 /revoke-sessions',
        callRes.ret === true && hitOther && !hitAll, { callRes, authCalls });
      await page.close();
    }

    // ================= 3. aiChatStream 非流式 body 解析阶段用户 abort → userAborted 且不调 onError =================
    {
      const page = await context.newPage();
      await page.goto(ORIGIN + '/probe.html');
      const r = await page.evaluate(async () => {
        const { aiChatStream } = await import('/client-core/ai-stream.js');
        const ac = new AbortController();
        let onErr = 0, onDone = 0;
        const origFetch = window.fetch;
        window.fetch = async () => {
          const resp = new Response('{"broken":', { status: 200, headers: { 'content-type': 'application/json' } });
          const origJson = resp.json.bind(resp);
          resp.json = async () => { ac.abort(); return origJson(); };
          return resp;
        };
        let err = null;
        try {
          await aiChatStream({ baseUrl: location.origin + '/mock-nonstream', apiKey: 'k', model: 'm', messages: [], signal: ac.signal, onError: () => onErr++, onDone: () => onDone++ });
        } catch (e) { err = { userAborted: Boolean(e && e.userAborted), interrupted: Boolean(e && e.interrupted), msg: e && e.message }; }
        finally { window.fetch = origFetch; }
        return { err, onErr, onDone };
      });
      check('L1-DOM-STREAM-01 非流式解析失败遇用户 abort 归 userAborted 且不报 onError/interrupted',
        r.err && r.err.userAborted === true && r.onErr === 0 && r.onDone === 0, r);
      await page.close();
    }

    // ================= 4. rl-assistant sendBtn 门控恢复 + loadContext 后发覆盖先发 =================
    {
      const page = await context.newPage();
      await page.goto(ORIGIN + '/probe.html');
      const r = await page.evaluate(async () => {
        const { unwrap } = await import('/js/ui.js');
        const U = (data) => {
          const cands = [{ errcode: 0, data }, { ok: true, data }, { code: 0, data }, data];
          for (const c of cands) { try { const v = unwrap(c); if (v && typeof v === 'object') return c; } catch { /* next */ } }
          return { errcode: 0, data };
        };
        const cm = await import('/js/common.js');
        await cm.storageSet({ settings: { rlAiAssistant: 'on' } });
        window.__rlGateOk = false;
        window.__readerReqs = [];
        window.__swMock = (msg, cb) => {
          if (msg.type === 'auth.session') {
            cb(window.__rlGateOk ? U({ mode: 'remote', email: 'u@l1.test', token: 'x' }) : { errcode: 401, errmsg: 'need login' });
          } else if (msg.type === 'auth.usage') {
            cb(U({ features: { aiAssistant: true } }));
          } else if (msg.type === 'readlater.reader') {
            window.__readerReqs.push({ id: msg.data && msg.data.id, cb });
          } else {
            cb(U({}));
          }
        };
        const m = await import('/js/rl-assistant.js');
        await m.initRlAssistant();
        // 打开面板（初始 gate 未通过 → sendBtn 置 disabled）
        document.querySelector('.mx-rlai-ball').click();
        await new Promise((r) => setTimeout(r, 300));
        const disabledWhenClosedGate = document.getElementById('mx-rlai-send').disabled;

        // gate 恢复后收起再展开 → sendBtn 必须恢复可点
        window.__rlGateOk = true;
        document.querySelector('.mx-rlai-scrim').click();
        await new Promise((r) => setTimeout(r, 100));
        document.querySelector('.mx-rlai-ball').click();
        await new Promise((r) => setTimeout(r, 300));
        const disabledAfterGateRecovered = document.getElementById('mx-rlai-send').disabled;

        // loadContext 竞态：A 先发起、B 后发先回、A 最后迟到
        window.__readerReqs = [];
        const pA = m.openAssistantWithItem({ id: 'A-item', url: 'https://a.l1.test/', title: 'ItemA' });
        const pB = m.openAssistantWithItem({ id: 'B-item', url: 'https://b.l1.test/', title: 'ItemB' });
        const deadline = Date.now() + 5000;
        while (window.__readerReqs.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        const reqA = window.__readerReqs.find((x) => x.id === 'A-item');
        const reqB = window.__readerReqs.find((x) => x.id === 'B-item');
        if (reqB) reqB.cb(U({ text: 'B'.repeat(777) }));
        await pB;
        await new Promise((r) => setTimeout(r, 80));
        const ctxChipAfterB = document.querySelector('.mx-rlai-ctx').textContent;
        if (reqA) reqA.cb(U({ text: 'A'.repeat(333) }));
        await pA;
        await new Promise((r) => setTimeout(r, 80));
        const ctxChipAfterLateA = document.querySelector('.mx-rlai-ctx').textContent;
        return { disabledWhenClosedGate, disabledAfterGateRecovered, ctxChipAfterB, ctxChipAfterLateA, reqCount: window.__readerReqs.length };
      });
      const ok = r.disabledWhenClosedGate === true
        && r.disabledAfterGateRecovered === false
        && r.ctxChipAfterB.includes('777')
        && r.ctxChipAfterLateA === r.ctxChipAfterB;
      check('L1-DOM-RLAI-01 rl-assistant 门控恢复后发送键可点且慢 A 覆盖不了快 B 正文', ok, r);
      await page.close();
    }

    // ================= 5. cashier 登录网络失败：按钮恢复可用 + 显示错误 + 不白屏 =================
    {
      const page = await context.newPage();
      await page.goto(ORIGIN + '/cashier/ORDL1#t=probe-ticket');
      await page.waitForSelector('#card button', { timeout: 10000 });
      await page.fill('#card input[type="email"]', 'cashier@l1.test');
      await page.fill('#card input[type="password"]', 'Pass123456');
      await page.click('#card button');
      await page.waitForTimeout(600);
      const r = await page.evaluate(() => {
        const btn = document.querySelector('#card button');
        return { hasBtn: Boolean(btn), disabled: btn ? btn.disabled : null, cardText: document.getElementById('card').innerText };
      });
      check('L1-DOM-CASHIER-01 收银台登录网络 reject 后按钮不永久禁用且有错误反馈',
        r.hasBtn && r.disabled === false && r.cardText.length > 10, r);
      await page.close();
    }

    // ================= 6. Web 助手：regen 失败还原旧回答、EOF 无 [DONE] 半截不入库、按会话独立节流 =================
    {
      const page = await context.newPage();
      await page.goto(ORIGIN + '/assistant');
      await page.waitForSelector('#app:not([hidden])', { timeout: 10000 });
      await page.waitForTimeout(300);

      const waitIdle = async () => {
        await page.waitForFunction(() => !document.getElementById('send').classList.contains('stop'), null, { timeout: 10000 });
        await page.waitForTimeout(1250); // 等 900ms saveSoon 防抖落盘
      };

      // Step A: 正常一轮得到 GOOD-ANSWER
      await page.fill('#input', 'first question');
      chatMode = 'ok';
      await page.click('#send');
      await waitIdle();

      // Step B: regen 时上游 502 → 旧 GOOD-ANSWER 必须回到会话与 DOM，不被白吞
      const putBeforeRegen = putRecords.length;
      chatMode = 'err500';
      await page.click('#regen');
      await waitIdle();
      const logAfterFailedRegen = await page.locator('#log').innerText();
      const putsAfterRegen = putRecords.slice(putBeforeRegen);
      const lastPutAfterRegen = putsAfterRegen[putsAfterRegen.length - 1]?.body || null;
      const regenRestored = logAfterFailedRegen.includes('GOOD-ANSWER')
        && (!lastPutAfterRegen || (lastPutAfterRegen.messages || []).some((m) => m.role === 'assistant' && m.content === 'GOOD-ANSWER'));

      // Step C（N-116 新契约）：第二轮 EOF 无 [DONE] → partial 带中断提示持久化到 s.messages 上云且屏幕可见
      const putBeforeEof = putRecords.length;
      await page.fill('#input', 'second question');
      chatMode = 'eof-no-done';
      await page.click('#send');
      await waitIdle();
      const logAfterEof = await page.locator('#log').innerText();
      const putsAfterEof = putRecords.slice(putBeforeEof);
      const lastEofPut = putsAfterEof.length ? putsAfterEof[putsAfterEof.length - 1].body : null;
      const partialWithInterruptInCloud = Boolean(lastEofPut && (lastEofPut.messages || []).some((m) => m.role === 'assistant' && String(m.content).includes('PARTIAL-TEXT') && /interrupted|回复中断/.test(String(m.content))));
      const partialKeptOnScreen = logAfterEof.includes('PARTIAL-TEXT');
      const goodStillInCloud = putsAfterEof.length > 0 && putsAfterEof[putsAfterEof.length - 1].body.messages.some((m) => m.role === 'assistant' && m.content === 'GOOD-ANSWER');

      // Step D: 两个会话各自 saveSoon 节流互不取消（重命名 A 后立刻重命名 B，两者都必须产生 PUT；先让两会话均非空）
      await page.click('#new');
      await page.waitForTimeout(100);
      await page.fill('#input', 'msg in second session');
      chatMode = 'ok';
      await page.click('#send');
      await waitIdle();
      const sessIds = await page.locator('#sesslist .sess').evaluateAll((els) => els.map((e) => e.dataset.id));
      const beforeTimerPuts = putRecords.length;
      await page.evaluate(() => { window.__pc = []; window.prompt = (...a) => { window.__pc.push(a); return 'renamed-title'; }; });
      await page.locator('#sesslist .sess').nth(0).dispatchEvent('dblclick');
      await page.locator('#sesslist .sess').nth(1).dispatchEvent('dblclick');
      await page.waitForTimeout(1400);
      const diag = await page.evaluate(() => ({ pc: window.__pc.length, titles: [...document.querySelectorAll('#sesslist .sess .t')].map((x) => x.textContent) }));
      const timerPuts = putRecords.slice(beforeTimerPuts);
      const timerPutIds = [...new Set(timerPuts.map((p) => p.id))];
      const bothSavedIndependently = sessIds.length >= 2 && timerPutIds.length === sessIds.length && sessIds.every((id) => timerPutIds.includes(id));

      check('L1-DOM-WEBAI-REGEN regen 502 失败恢复原回答且不丢会话', regenRestored, { logHasGood: logAfterFailedRegen.includes('GOOD-ANSWER'), lastPutMsgs: lastPutAfterRegen?.messages?.map((m) => m.content) });
      check('L1-DOM-WEBAI-SSE N-116 EOF 无 [DONE] partial 带中断标记入 s.messages 上云且屏幕可见', partialWithInterruptInCloud && partialKeptOnScreen && goodStillInCloud, { partialWithInterruptInCloud, partialKeptOnScreen, goodStillInCloud, eputs: putsAfterEof.length });
      check('L1-DOM-WEBAI-TIMER 两会话 saveSoon 定时器互不取消', bothSavedIndependently, { sessIds, timerPutIds, diag, timerPutsTitles: timerPuts.map((p) => p.body.title) });

      // Step E: 服务端 saved:false(reason='stale') 时——必须提示保存失败，且不得整表 pullSessions 覆盖本地未保存标题
      const activeBefore = await page.locator('#sesslist .sess.on').getAttribute('data-id');
      await page.evaluate(() => { window.prompt = () => 'local-unsaved-title-keep'; });
      putStaleOnce = true;
      const getCallsBeforeStale = getSessionsCalls;
      await page.locator(`#sesslist .sess[data-id="${activeBefore}"]`).dispatchEvent('dblclick');
      await page.waitForTimeout(1500);
      const staleState = await page.evaluate(() => ({
        toastText: document.getElementById('toast')?.textContent || '',
        activeTitle: document.querySelector('#sesslist .sess.on .t')?.textContent || '',
      }));
      check('L1-DOM-WEBAI-STALE 会话被 stale 拒写时提示保存失败且不整表拉取覆盖本地未保存编辑',
        staleState.toastText.includes('stale') && staleState.activeTitle === 'local-unsaved-title-keep' && getSessionsCalls === getCallsBeforeStale,
        { staleState, getDelta: getSessionsCalls - getCallsBeforeStale });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`SUMMARY L1-DOM pass=${pass} fail=${fail}${fail ? ' ids=' + failures.join(',') : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
