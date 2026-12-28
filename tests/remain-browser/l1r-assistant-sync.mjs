// L1R Web AI 助手云同步真实浏览器核验（A-309 本地未落盘会话不被 pullSessions 旧快照覆盖；A-319 瞬态失败真实退避重试与删除不重试）。
// 仅做 Playwright 路由拦截并从磁盘读取 server/src/web/assistant 静态文件（openAssistantPage 已实现），不启动产品服务。
// 退出码：fixed 全过 rc=0；base 断言失败以 emitResult(payload, false)（2 参调用，默认 code=1）退出 rc=1；绝不走 emitHarnessError/rc=2。
import { loadPlaywright, resolveBrowserPath, openAssistantPage, emitResult, sleep } from '../ci/remain-lib.mjs';

const ORIGIN = 'https://moox-assist.test';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";

const checks = [];
function check(id, ok, detail = '') {
  checks.push({ id, ok: Boolean(ok), detail: String(detail ?? '').slice(0, 700) });
}
async function runSection(id, fn) {
  try {
    await fn();
  } catch (e) {
    check(`${id}:completed-without-exception`, false, String((e && (e.stack || e.message)) || e));
  }
}
async function waitUntil(pred, timeoutMs = 6000, stepMs = 50) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return Boolean(pred());
}

const jsonFulfill = (route, status, obj) => route.fulfill({
  status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(obj),
}).catch(() => {});

let browser = null;
const handles = [];

try {
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({
    executablePath: resolveBrowserPath(),
    headless: process.env.MOOX_HEADLESS !== '0',
    timeout: 90000,
    args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-gpu'],
  });

  // 场景 1（A-309）：900ms 防抖触发 PUT 后进入「请求在途」窗口（pushTimers 已删而 PUT 未返回），
  // focus 触发 pullSessions 拉取服务端旧快照，绝不能覆盖本地刚改的新标题。
  await runSection('A-309-inflight-put-protected-on-pull', async () => {
    const SID = 'l1r-a309-s1';
    const LOCAL_TITLE = '本地新标题A309';
    const STALE_TITLE = '旧标题';
    const now = Date.now();
    let serverTitle = STALE_TITLE;
    let putStarted = 0;
    let putFinished = 0;

    const routes = {
      '**/api/v2/ai/sessions**': async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (req.method() === 'GET' && u.pathname === '/api/v2/ai/sessions') {
          return jsonFulfill(route, 200, {
            sessions: [{
              id: SID, title: serverTitle, createdAt: now - 60000, updatedAt: now, version: 1,
              messages: [{ role: 'user', content: 'seed message for a309', at: now - 60000 }],
            }],
          });
        }
        if (req.method() === 'PUT' && u.pathname === `/api/v2/ai/sessions/${SID}`) {
          putStarted += 1;
          let body = {};
          try { body = req.postDataJSON() || {}; } catch { body = {}; }
          // 服务端处理缓慢：保证 PUT 已发出但响应尚未返回（此时 pushTimers 已删）
          await sleep(2500);
          serverTitle = typeof body.title === 'string' && body.title ? body.title : serverTitle;
          putFinished += 1;
          return jsonFulfill(route, 200, { saved: true, version: 2, updatedAt: body.updatedAt || Date.now() });
        }
        return jsonFulfill(route, 200, { saved: true, version: 1 });
      },
    };

    const h = await openAssistantPage(browser, { loggedIn: true, csp: CSP, originBase: ORIGIN, routes });
    handles.push(h);
    await h.page.waitForSelector(`#sesslist .sess[data-id="${SID}"]`, { timeout: 6000 });
    await h.page.evaluate(() => { window.prompt = () => '本地新标题A309'; });
    await h.page.locator(`#sesslist .sess[data-id="${SID}"]`).click({ timeout: 5000 });
    await h.page.locator(`#sesslist .sess[data-id="${SID}"]`).dispatchEvent('dblclick');

    const started = await waitUntil(() => putStarted >= 1, 4000);
    const titleRightAfterRename = await h.page.evaluate((id) =>
      document.querySelector(`#sesslist .sess[data-id="${id}"] .t`)?.textContent || '', SID);

    // 此时处于 PUT 在途窗口：触发 focus → pullSessions（服务端 GET 仍返回旧标题）
    await h.page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await sleep(600);
    const titleAfterPullDuringPut = await h.page.evaluate((id) =>
      document.querySelector(`#sesslist .sess[data-id="${id}"] .t`)?.textContent || '', SID);

    // 等 PUT 完成后再 focus 拉一次，确认最终一致且不产生多余 PUT
    const finished = await waitUntil(() => putFinished >= 1, 5000);
    await h.page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await sleep(500);
    const titleAfterPutDone = await h.page.evaluate((id) =>
      document.querySelector(`#sesslist .sess[data-id="${id}"] .t`)?.textContent || '', SID);

    check('A-309:local-dirty-title-survives-focus-pull-during-put',
      started && titleRightAfterRename === LOCAL_TITLE && titleAfterPullDuringPut === LOCAL_TITLE
      && finished && titleAfterPutDone === LOCAL_TITLE && putStarted === 1,
      JSON.stringify({ started, titleRightAfterRename, titleAfterPullDuringPut, titleAfterPutDone, putStarted, putFinished }));
    await h.close();
  });

  // 场景 2（A-319）：第一次 PUT 返回 503 瞬态失败，应做有界退避重试并在后续 PUT 成功保存。
  await runSection('A-319-transient-503-retried', async () => {
    const SID = 'l1r-a319-retry';
    const RETRY_TITLE = '重试成功标题A319';
    const now = Date.now();
    const putTimes = [];
    const putTitles = [];

    const routes = {
      '**/api/v2/ai/sessions**': async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (req.method() === 'GET' && u.pathname === '/api/v2/ai/sessions') {
          return jsonFulfill(route, 200, {
            sessions: [{
              id: SID, title: '初始标题', createdAt: now - 60000, updatedAt: now, version: 1,
              messages: [{ role: 'user', content: 'hello retry', at: now - 60000 }],
            }],
          });
        }
        if (req.method() === 'PUT' && u.pathname === `/api/v2/ai/sessions/${SID}`) {
          putTimes.push(Date.now());
          let body = {};
          try { body = req.postDataJSON() || {}; } catch { body = {}; }
          putTitles.push(body.title || '');
          if (putTimes.length === 1) {
            return jsonFulfill(route, 503, { error: { message: 'temporarily unavailable' } });
          }
          return jsonFulfill(route, 200, { saved: true, version: 2, updatedAt: body.updatedAt || Date.now() });
        }
        return jsonFulfill(route, 200, { ok: true });
      },
    };

    const h = await openAssistantPage(browser, { loggedIn: true, csp: CSP, originBase: ORIGIN, routes });
    handles.push(h);
    await h.page.waitForSelector(`#sesslist .sess[data-id="${SID}"]`, { timeout: 6000 });
    await h.page.evaluate(() => { window.prompt = () => '重试成功标题A319'; });
    await h.page.locator(`#sesslist .sess[data-id="${SID}"]`).dispatchEvent('dblclick');

    // 首次 900ms + 退避 2500ms ≈ 3.4s 应发出第 2 次 PUT；给足 10s 上限。base 永不重试只发 1 次 → 必失败。
    const gotSecond = await waitUntil(() => putTimes.length >= 2, 10000, 100);
    await sleep(300);
    check('A-319:failed-put-is-retried-with-bounded-backoff-and-eventually-succeeds',
      gotSecond && putTimes.length >= 2 && putTitles.at(-1) === RETRY_TITLE,
      JSON.stringify({ gotSecond, putCount: putTimes.length, putTitles, intervalsMs: putTimes.slice(1).map((t, i) => t - putTimes[i]) }));
    await h.close();
  });

  // 场景 3（A-319 + A-207 回归保护）：重试等待窗口内用户删除会话，后续绝不再对该会话发出 PUT。
  await runSection('A-319-no-retry-after-delete', async () => {
    const SID = 'l1r-a319-del';
    const now = Date.now();
    const putTimes = [];
    let deleteDoneAt = 0;

    const routes = {
      '**/api/v2/ai/sessions**': async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (req.method() === 'GET' && u.pathname === '/api/v2/ai/sessions') {
          return jsonFulfill(route, 200, {
            sessions: [{
              id: SID, title: '待删除会话', createdAt: now - 60000, updatedAt: now, version: 1,
              messages: [{ role: 'user', content: 'delete me', at: now - 60000 }],
            }],
          });
        }
        if (req.method() === 'PUT' && u.pathname === `/api/v2/ai/sessions/${SID}`) {
          putTimes.push(Date.now());
          return jsonFulfill(route, 503, { error: { message: 'always fail for delete test' } });
        }
        if (req.method() === 'DELETE' && u.pathname === `/api/v2/ai/sessions/${SID}`) {
          deleteDoneAt = Date.now();
          return jsonFulfill(route, 200, { deleted: true });
        }
        return jsonFulfill(route, 200, { ok: true });
      },
    };

    const h = await openAssistantPage(browser, { loggedIn: true, csp: CSP, originBase: ORIGIN, routes });
    handles.push(h);
    await h.page.waitForSelector(`#sesslist .sess[data-id="${SID}"]`, { timeout: 6000 });
    await h.page.evaluate(() => { window.confirm = () => true; window.prompt = () => '删除前改名'; });
    await h.page.locator(`#sesslist .sess[data-id="${SID}"]`).dispatchEvent('dblclick');

    const firstFailed = await waitUntil(() => putTimes.length >= 1, 4000);
    // 首次 503 后、下一次退避重试到期前执行删除
    await h.page.locator(`#sesslist .sess[data-id="${SID}"] .del`).click({ timeout: 4000 });
    const deleted = await waitUntil(() => deleteDoneAt > 0, 4000);
    await sleep(4000);
    const putsAfterDelete = putTimes.filter((t) => t >= deleteDoneAt).length;
    const stillInDom = await h.page.evaluate((id) =>
      [...document.querySelectorAll('#sesslist .sess')].some((el) => el.dataset.id === id), SID);

    check('A-207:A-319:deleted-session-never-put-after-delete-completes',
      firstFailed && deleted && putsAfterDelete === 0 && !stillInDom,
      JSON.stringify({ firstFailed, deleted, totalPuts: putTimes.length, putsAfterDelete, stillInDom }));
    await h.close();
  });
} catch (e) {
  check('outer-browser-script-no-unexpected-exception', false, String((e && (e.stack || e.message)) || e));
}

for (const h of handles) { try { await h.close(); } catch { /* ignore */ } }
if (browser) { try { await browser.close(); } catch { /* ignore */ } }

const failed = checks.filter((c) => !c.ok);
emitResult({
  id: 'l1r-assistant-sync',
  ledgerIds: ['A-309', 'A-319', 'A-207'],
  total: checks.length,
  passed: checks.length - failed.length,
  failedIds: failed.map((f) => f.id),
  checks,
}, failed.length === 0 && checks.length > 0);
