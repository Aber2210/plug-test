// G4 Web AI 助手回归探针（GitHub Actions 执行；本文件只做浏览器路由拦截，不启动产品服务）。
// 运行：node tests/remain-browser/g4-web-assistant.mjs（cwd 为仓库根）
// exit 0 = 全部断言通过；exit 1 = 产品断言失败；exit 2 = 探针/环境自身异常。
import { loadPlaywright, resolveBrowserPath, openAssistantPage, emitResult, emitHarnessError, sleep } from '../ci/remain-lib.mjs';

const ORIGIN = 'https://moox-assist.test';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";

const checks = [];
function check(id, ok, detail = '') {
  checks.push({ id, ok: Boolean(ok), detail: String(detail ?? '').slice(0, 500) });
}

async function runSection(id, fn) {
  try {
    await fn();
  } catch (e) {
    check(`${id}:section-completed`, false, (e && (e.stack || e.message)) || String(e));
  }
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 30) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return Boolean(pred());
}

let browser = null;
const handles = [];
let fatal = null;

try {
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({
    executablePath: resolveBrowserPath(),
    headless: process.env.MOOX_HEADLESS !== '0',
    timeout: 90000,
    args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-gpu'],
  });

  // 场景 A（A-208）：先正常打开助手拿到已挂好 API 路由的 context/page，再在重新导航前拦截 get-session abort。
  await runSection('A-208-get-session-abort', async () => {
    const h = await openAssistantPage(browser, { loggedIn: false, csp: CSP, originBase: ORIGIN });
    handles.push(h);
    let abortHits = 0;
    await h.context.route('**/api/v2/auth/get-session', (route) => {
      abortHits += 1;
      return route.abort('internetdisconnected');
    });
    const t0 = Date.now();
    await h.page.goto(ORIGIN + '/assistant', { waitUntil: 'domcontentloaded', timeout: 10000 });
    const within5s = await h.page.waitForFunction(() => {
      const auth = document.getElementById('auth');
      const app = document.getElementById('app');
      const msg = document.getElementById('a-msg');
      return Boolean(auth && !auth.hidden && app && app.hidden && msg && msg.textContent.trim().length > 0);
    }, null, { timeout: 5000 }).then(() => true, () => false);
    const elapsedMs = Date.now() - t0;
    const dom = await h.page.evaluate(() => {
      const auth = document.getElementById('auth');
      const app = document.getElementById('app');
      return {
        authVisible: !auth.hidden && getComputedStyle(auth).display !== 'none',
        appHidden: app.hidden && getComputedStyle(app).display === 'none',
        msg: (document.getElementById('a-msg')?.textContent || '').trim(),
      };
    });
    const unhandled = await h.unhandled();
    const pageErrors = h.pageErrors.slice();
    check('A-208:auth-visible-app-hidden-with-msg', abortHits >= 1 && within5s && dom.authVisible && dom.appHidden && dom.msg.length > 0,
      JSON.stringify({ abortHits, within5s, elapsedMs, ...dom }));
    check('A-208:no-unhandledrejection-or-pageerror', unhandled.length === 0 && pageErrors.length === 0,
      JSON.stringify({ unhandled, pageErrors }));
  });

  // 场景 B（U-202）：embed=1 加 body.embed 并隐藏 #nav；普通访问与 embed=0 不加。
  await runSection('U-202-embed-class', async () => {
    const h = await openAssistantPage(browser, { loggedIn: true, csp: CSP, originBase: ORIGIN });
    handles.push(h);
    const plain = await h.page.evaluate(() => ({
      hasEmbed: document.body.classList.contains('embed'),
      navDisplay: getComputedStyle(document.getElementById('nav')).display,
    }));

    await h.page.goto(ORIGIN + '/assistant?embed=1', { waitUntil: 'domcontentloaded', timeout: 10000 });
    await h.page.waitForFunction(() => !document.getElementById('app').hidden, null, { timeout: 8000 }).catch(() => {});
    const embedded = await h.page.evaluate(() => ({
      hasEmbed: document.body.classList.contains('embed'),
      navDisplay: getComputedStyle(document.getElementById('nav')).display,
      appVisible: !document.getElementById('app').hidden,
    }));

    await h.page.goto(ORIGIN + '/assistant?embed=0', { waitUntil: 'domcontentloaded', timeout: 10000 });
    await h.page.waitForFunction(() => !document.getElementById('app').hidden, null, { timeout: 8000 }).catch(() => {});
    const embedZero = await h.page.evaluate(() => ({
      hasEmbed: document.body.classList.contains('embed'),
      navDisplay: getComputedStyle(document.getElementById('nav')).display,
    }));

    check('U-202:plain-without-embed-class', !plain.hasEmbed && plain.navDisplay !== 'none', JSON.stringify(plain));
    check('U-202:embed-1-adds-class-and-hides-nav', embedded.hasEmbed && embedded.navDisplay === 'none' && embedded.appVisible, JSON.stringify(embedded));
    check('U-202:embed-non-1-not-added', !embedZero.hasEmbed && embedZero.navDisplay !== 'none', JSON.stringify(embedZero));
  });

  // 场景 C（A-207）：900ms saveSoon 排队后删除 + 在途生成期间删除，均不得在 DELETE 后 PUT 复活会话。
  await runSection('A-207-delete-race', async () => {
    const SID_A = 'unit-test-sess-a';
    const SID_B = 'unit-test-sess-b';
    const now = Date.now();
    const serverSessions = new Map([
      [SID_A, { id: SID_A, title: 'session A', createdAt: now - 60000, updatedAt: now, version: 1, messages: [{ role: 'user', content: 'seed A', at: now - 60000 }] }],
      [SID_B, { id: SID_B, title: 'session B', createdAt: now - 50000, updatedAt: now - 1000, version: 1, messages: [{ role: 'user', content: 'seed B', at: now - 50000 }] }],
    ]);
    const tombstones = new Map();
    const deleteStartAt = new Map();
    const deleteDoneAt = new Map();
    const putRecords = [];
    let chatHits = 0;
    const LATE_ANSWER = 'UNIT_TEST_LATE_STREAM_ANSWER';

    const routes = {
      '**/api/v2/ai/sessions**': async (route) => {
        const req = route.request();
        const method = req.method();
        const u = new URL(req.url());
        const json = (obj) => route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(obj) });
        if (method === 'GET' && u.pathname === '/api/v2/ai/sessions') {
          return json({ sessions: [...serverSessions.values()].map((s) => JSON.parse(JSON.stringify(s))) });
        }
        const prefix = '/api/v2/ai/sessions/';
        const sid = u.pathname.startsWith(prefix) ? decodeURIComponent(u.pathname.slice(prefix.length)) : '';
        if (method === 'DELETE' && sid) {
          const ts = Date.now();
          deleteStartAt.set(sid, ts);
          tombstones.set(sid, ts);
          serverSessions.delete(sid);
          deleteDoneAt.set(sid, Date.now());
          return json({ deleted: true });
        }
        if (method === 'PUT' && sid) {
          let body = {};
          try { body = req.postDataJSON() || {}; } catch { body = {}; }
          const ts = Date.now();
          putRecords.push({ id: sid, at: ts, body });
          // 模拟 LWW + 删除墓碑：PUT 的 updatedAt 晚于墓碑即接受并复活
          if (Number(body.updatedAt || 0) > (tombstones.get(sid) || 0)) {
            serverSessions.set(sid, {
              id: sid,
              title: body.title || 'untitled',
              createdAt: body.createdAt || ts,
              updatedAt: body.updatedAt || ts,
              version: 2,
              messages: Array.isArray(body.messages) ? body.messages : [],
            });
          }
          return json({ saved: true, version: 2, updatedAt: body.updatedAt || ts });
        }
        return json({ ok: true });
      },
      '**/api/v2/ai/chat/completions': async (route) => {
        chatHits += 1;
        // 非流式响应延迟返回：删除时请求仍在途；若产品未 abort，迟到正文会触发新的 saveSoon PUT
        await sleep(650);
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({ id: 'unit-test-chat', choices: [{ message: { role: 'assistant', content: LATE_ANSWER }, finish_reason: 'stop' }] }),
          });
        } catch { /* 客户端已 abort 请求 */ }
      },
    };

    const h = await openAssistantPage(browser, { loggedIn: true, csp: CSP, originBase: ORIGIN, routes });
    handles.push(h);
    await h.page.waitForSelector(`#sesslist .sess[data-id="${SID_A}"]`, { timeout: 5000 });
    await h.page.evaluate(() => {
      window.confirm = () => true;
      window.prompt = () => 'unit-test-renamed-a';
    });

    // C1：重命名触发 saveSoon（900ms）后立刻删除会话 A
    await h.page.locator(`#sesslist .sess[data-id="${SID_A}"]`).dispatchEvent('dblclick');
    await sleep(120);
    const renameState = await h.page.evaluate((id) => ({
      title: document.querySelector(`#sesslist .sess[data-id="${id}"] .t`)?.textContent || '',
    }), SID_A);
    const putBeforeDeleteA = putRecords.filter((p) => p.id === SID_A).length;
    await h.page.locator(`#sesslist .sess[data-id="${SID_A}"] .del`).click({ timeout: 4000 });
    const deletedA = await waitUntil(() => deleteDoneAt.has(SID_A), 4000);
    await h.page.waitForFunction((id) => ![...document.querySelectorAll('#sesslist .sess')].some((el) => el.dataset.id === id), SID_A, { timeout: 3000 }).catch(() => {});
    await sleep(1500);
    const putsAAfterDeleteStart = putRecords.filter((p) => p.id === SID_A && p.at >= (deleteStartAt.get(SID_A) || Infinity)).length;
    const afterA = await h.page.evaluate((ids) => ({
      uiIds: [...document.querySelectorAll('#sesslist .sess')].map((el) => el.dataset.id),
    }), [SID_A, SID_B]);
    check('A-207:saveSoon-timer-cancelled-on-delete',
      renameState.title === 'unit-test-renamed-a' && deletedA
      && putsAAfterDeleteStart === 0 && !serverSessions.has(SID_A)
      && !afterA.uiIds.includes(SID_A) && afterA.uiIds.includes(SID_B),
      JSON.stringify({ renameState, putBeforeDeleteA, deletedA, putsAAfterDeleteStart, serverHasA: serverSessions.has(SID_A), uiIds: afterA.uiIds }));

    // C2：会话 B 发送后 chat 请求仍在途即删除会话 B
    await h.page.locator(`#sesslist .sess[data-id="${SID_B}"] .t`).click({ timeout: 4000 });
    await h.page.fill('#input', 'unit-test question in flight');
    const putWindowStartB = Date.now();
    await h.page.click('#send');
    const chatStarted = await waitUntil(() => chatHits > 0, 4000);
    const generatingUi = await h.page.evaluate(() => document.getElementById('send').classList.contains('stop'));
    await h.page.locator(`#sesslist .sess[data-id="${SID_B}"] .del`).click({ timeout: 4000 });
    const deletedB = await waitUntil(() => deleteDoneAt.has(SID_B), 4000);
    await h.page.waitForFunction((id) => ![...document.querySelectorAll('#sesslist .sess')].some((el) => el.dataset.id === id), SID_B, { timeout: 3000 }).catch(() => {});
    await sleep(2000);
    const putsBAfterWindow = putRecords.filter((p) => p.id === SID_B && p.at >= putWindowStartB).map((p) => p.at);
    const putsBAfterDeleteStart = putRecords.filter((p) => p.id === SID_B && p.at >= (deleteStartAt.get(SID_B) || Infinity)).length;
    const afterB = await h.page.evaluate(() => ({
      uiIds: [...document.querySelectorAll('#sesslist .sess')].map((el) => el.dataset.id),
      logText: document.getElementById('log')?.innerText || '',
    }));
    check('A-207:inflight-stream-aborted-and-no-resurrection',
      chatStarted && generatingUi && deletedB && putsBAfterDeleteStart === 0
      && !serverSessions.has(SID_B) && !afterB.uiIds.includes(SID_B) && !afterB.logText.includes(LATE_ANSWER),
      JSON.stringify({ chatStarted, generatingUi, deletedB, putsBAfterDeleteStart, putsBAfterWindowCount: putsBAfterWindow.length, serverHasB: serverSessions.has(SID_B), uiIds: afterB.uiIds, lateInDom: afterB.logText.includes(LATE_ANSWER) }));
    const unhandled = await h.unhandled();
    check('A-207:no-unhandledrejection-or-pageerror', unhandled.length === 0 && h.pageErrors.length === 0,
      JSON.stringify({ unhandled, pageErrors: h.pageErrors.slice() }));
  });
} catch (e) {
  fatal = e;
}

for (const h of handles) { try { await h.close(); } catch { /* ignore */ } }
if (browser) { try { await browser.close(); } catch { /* ignore */ } }

if (fatal) emitHarnessError(fatal);
const failed = checks.filter((c) => !c.ok);
emitResult({
  id: 'g4-web-assistant',
  ledgerIds: ['A-208', 'A-207', 'U-202'],
  total: checks.length,
  passed: checks.length - failed.length,
  failedIds: failed.map((f) => f.id),
  checks,
}, failed.length === 0, 1);
