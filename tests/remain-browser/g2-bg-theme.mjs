// S-REMAIN G2 真实 MV3 扩展验证（A-201 / A-213 / A-212 / A-215）。
// 由 node tests/remain-browser/g2-bg-theme.mjs 执行：exit 0 全过，exit 1 产品断言失败，exit 2 探针/环境异常。
import { launchExt, startMockServer, emitResult, emitHarnessError, sleep } from '../ci/remain-lib.mjs';

let srv = null;
let ext = null;
let page = null;
let probePage = null;

try {
  const checks = [];
  const record = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 400) });
  };

  srv = await startMockServer();
  ext = await launchExt({ mockBase: srv.base, name: 'g2-bg-theme' });
  page = await ext.ctx.newPage();
  const consoleLogs = [];
  page.on('console', (m) => { if (m.type() === 'log') consoleLogs.push(m.text()); });
  await page.goto(ext.appUrl(), { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(300);
  // Run module-import integration probes in an extension Window page (Chrome forbids import() on ServiceWorkerGlobalScope)
  probePage = await ext.ctx.newPage();
  await probePage.goto(`chrome-extension://${ext.extId}/legal.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(200);

  // A-215：theme-boot 已在真实扩展页执行，设置 data-build=R92 且版本横幅未走 console.log
  const dataBuild = await page.evaluate(() => document.documentElement.getAttribute('data-build'));
  record('theme-boot 设置 data-build=R92', dataBuild === 'R92', String(dataBuild));
  record('theme-boot 版本横幅不再走 console.log', !consoleLogs.some((s) => s.includes('[moox] ui build R92')), JSON.stringify(consoleLogs));

  // A-213：真实页面 -> SW 消息路由验证 markRead / update 对数字/字符串 id 的归一匹配
  const callBg = (type, data) => page.evaluate(({ type: t, data: d }) => new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: t, data: d }, (resp) => {
      const lastErr = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
      resolve({ resp: resp || null, lastErr });
    });
  }), { type, data });

  await page.evaluate(async () => {
    await chrome.storage.local.set({
      readlater: [
        { id: 778899, url: 'https://example.test/n1', title: 'unit-test-n1', tags: [], readAt: 0, addedAt: 1, updatedAt: 1 },
        { id: 'unit-test-str-42', url: 'https://example.test/s1', title: 'unit-test-s1', tags: [], readAt: 0, addedAt: 1, updatedAt: 1 },
      ],
    });
  });

  const mr1 = await callBg('readlater.markRead', { id: '778899', read: true });
  let rl = await page.evaluate(async () => (await chrome.storage.local.get({ readlater: [] })).readlater);
  record('markRead 字符串 id 命中数字 id 条目',
    !mr1.lastErr && mr1.resp && !mr1.resp.errcode && Array.isArray(mr1.resp.data)
      && Number(rl.find((x) => String(x.id) === '778899')?.readAt) > 0,
    JSON.stringify({ mr1, readAt: rl.find((x) => String(x.id) === '778899')?.readAt }));

  const mr2 = await callBg('readlater.markRead', { id: '778899', read: false });
  rl = await page.evaluate(async () => (await chrome.storage.local.get({ readlater: [] })).readlater);
  record('markRead 字符串 id 取消已读数字 id 条目',
    !mr2.lastErr && mr2.resp && !mr2.resp.errcode && rl.find((x) => String(x.id) === '778899')?.readAt === 0,
    JSON.stringify({ mr2: mr2.resp }));

  await page.evaluate(async () => {
    const cur = (await chrome.storage.local.get({ readlater: [] })).readlater;
    cur.push({ id: 42, url: 'https://example.test/42', title: 'unit-test-42', tags: [], readAt: 0, addedAt: 1, updatedAt: 1 });
    await chrome.storage.local.set({ readlater: cur });
  });
  await callBg('readlater.markRead', { id: '42', read: true });
  rl = await page.evaluate(async () => (await chrome.storage.local.get({ readlater: [] })).readlater);
  record('markRead 字符串 "42" 命中数字 id 42 且不影响其他项',
    Number(rl.find((x) => x.id === 42)?.readAt) > 0 && rl.find((x) => x.id === 'unit-test-str-42')?.readAt === 0,
    JSON.stringify(rl.map((x) => [x.id, x.readAt])));

  const up1 = await callBg('readlater.update', { id: '778899', note: 'unit-test-browser-note', tags: ['g2', 'theme'] });
  rl = await page.evaluate(async () => (await chrome.storage.local.get({ readlater: [] })).readlater);
  const uItem = rl.find((x) => String(x.id) === '778899');
  record('update 字符串 id 命中数字 id 旧数据并写入备注标签',
    !up1.lastErr && up1.resp && !up1.resp.errcode && uItem?.note === 'unit-test-browser-note' && uItem?.tags?.length === 2,
    JSON.stringify({ resp: up1.resp, item: uItem }));

  // A-201：在扩展页面 Window 上下文导入模块并驱动 openMainPage（chrome.tabs/windows 与真实浏览器共享）
  const modUrl = `chrome-extension://${ext.extId}/js/background.js`;
  const simResult = await probePage.evaluate(async ({ modUrl: url, mainUrl }) => {
    const out = [];
    let mod = null;
    try { mod = await import(url); } catch (e) { out.push({ name: '模块导入', ok: false, detail: String(e) }); }
    if (!mod || typeof mod.openMainPage !== 'function') {
      out.push({ name: 'openMainPage 导出可供集成探针调用', ok: false, detail: 'export missing' });
      return out;
    }
    out.push({ name: 'openMainPage 导出可供集成探针调用', ok: true, detail: '' });

    const origDesc = {
      tq: Object.getOwnPropertyDescriptor(chrome.tabs, 'query'),
      tu: Object.getOwnPropertyDescriptor(chrome.tabs, 'update'),
      tc: Object.getOwnPropertyDescriptor(chrome.tabs, 'create'),
      tm: Object.getOwnPropertyDescriptor(chrome.tabs, 'move'),
      wg: Object.getOwnPropertyDescriptor(chrome.windows, 'getLastFocused'),
      wu: Object.getOwnPropertyDescriptor(chrome.windows, 'update'),
      wc: Object.getOwnPropertyDescriptor(chrome.windows, 'create'),
    };
    const patch = (obj, key, fn) => Object.defineProperty(obj, key, { value: fn, configurable: true, writable: true });

    const runSim = async ({ tabs, windows, lastWinId }) => {
      const state = { tabs: tabs.map((t) => ({ ...t })), windows: windows.map((w) => ({ ...w })), lastWinId };
      const calls = { updateTab: [], createTab: [], focusWin: [], createWin: [], moveTab: [] };
      let nextTabId = 50000, nextWinId = 60000;
      try {
        patch(chrome.tabs, 'query', async () => state.tabs.map((t) => ({ ...t })));
        patch(chrome.tabs, 'update', async (id, props) => {
          calls.updateTab.push([id, { ...props }]);
          const t = state.tabs.find((x) => x.id === id);
          if (t) Object.assign(t, props);
          return t;
        });
        patch(chrome.tabs, 'create', async (props) => {
          const w = state.windows.find((x) => x.id === (props.windowId !== undefined ? props.windowId : state.lastWinId))
            || state.windows.find((x) => !x.incognito);
          if (!w) throw new Error('no window available for tabs.create in simulation');
          const t = { id: nextTabId++, windowId: w.id, url: props.url, incognito: !!w.incognito, active: props.active !== false };
          state.tabs.push(t);
          calls.createTab.push({ ...t });
          return t;
        });
        patch(chrome.tabs, 'move', async (id, props) => {
          calls.moveTab.push([id, { ...props }]);
          const t = state.tabs.find((x) => x.id === id);
          if (t) t.windowId = props.windowId;
          return t;
        });
        patch(chrome.windows, 'getLastFocused', async () => {
          const w = state.windows.find((x) => x.id === state.lastWinId) || null;
          return w ? { ...w } : null;
        });
        patch(chrome.windows, 'update', async (id, props) => {
          calls.focusWin.push([id, { ...props }]);
          const w = state.windows.find((x) => x.id === id);
          if (w) Object.assign(w, props);
          return w;
        });
        patch(chrome.windows, 'create', async (props) => {
          const w = { id: nextWinId++, incognito: !!props.incognito };
          state.windows.push(w);
          state.lastWinId = w.id;
          const t = { id: nextTabId++, windowId: w.id, url: props.url, incognito: w.incognito, active: true };
          state.tabs.push(t);
          calls.createWin.push({ ...props, windowId: w.id });
          calls.createTab.push({ ...t });
          return { ...w };
        });
        await mod.openMainPage();
        return { calls, state };
      } finally {
        const restore = (obj, key, desc) => { if (desc) Object.defineProperty(obj, key, desc); else delete obj[key]; };
        restore(chrome.tabs, 'query', origDesc.tq);
        restore(chrome.tabs, 'update', origDesc.tu);
        restore(chrome.tabs, 'create', origDesc.tc);
        restore(chrome.tabs, 'move', origDesc.tm);
        restore(chrome.windows, 'getLastFocused', origDesc.wg);
        restore(chrome.windows, 'update', origDesc.wu);
        restore(chrome.windows, 'create', origDesc.wc);
      }
    };

    try {
      // ①a：普通窗口无主页、存在隐身 Moox 页且焦点在普通窗口
      const s1 = await runSim({
        tabs: [{ id: 101, windowId: 91, url: mainUrl, incognito: true, active: true }],
        windows: [{ id: 1, incognito: false }, { id: 91, incognito: true }],
        lastWinId: 1,
      });
      out.push({
        name: '仅有隐身主页时普通打开不激活/不聚焦隐身标签，改在普通窗口新建主页',
        ok: !s1.calls.updateTab.some(([id]) => id === 101) && !s1.calls.focusWin.some(([id]) => id === 91)
          && s1.calls.createTab.some((t) => !t.incognito && t.windowId === 1),
        detail: JSON.stringify(s1.calls),
      });

      // ①b：焦点在隐身窗口且仅有隐身主页 -> 新建普通窗口
      const s2 = await runSim({
        tabs: [{ id: 102, windowId: 91, url: mainUrl, incognito: true, active: true }],
        windows: [{ id: 91, incognito: true }],
        lastWinId: 91,
      });
      out.push({
        name: '焦点在隐身窗口且仅有隐身主页时新建普通窗口而非聚焦隐身页',
        ok: !s2.calls.updateTab.some(([id]) => id === 102)
          && s2.calls.createWin.length === 1 && !s2.calls.createWin[0].incognito,
        detail: JSON.stringify(s2.calls),
      });

      // ③：普通窗口已有主页（另有隐身主页）时仍复用原普通主页
      const s3 = await runSim({
        tabs: [
          { id: 201, windowId: 2, url: mainUrl, incognito: false, active: false },
          { id: 202, windowId: 91, url: mainUrl, incognito: true, active: true },
        ],
        windows: [{ id: 1, incognito: false }, { id: 2, incognito: false }, { id: 91, incognito: true }],
        lastWinId: 1,
      });
      out.push({
        name: '已有普通主页时复用原主页标签且不触碰隐身标签',
        ok: s3.calls.updateTab.some(([id, p]) => id === 201 && p.active === true)
          && s3.calls.focusWin.some(([id, p]) => id === 2 && p.focused === true)
          && s3.calls.createTab.length === 0
          && !s3.calls.updateTab.some(([id]) => id === 202),
        detail: JSON.stringify(s3.calls),
      });
    } catch (e) {
      out.push({ name: 'openMainPage 模拟执行异常', ok: false, detail: String((e && e.stack) || e) });
    }
    return out;
  }, { modUrl, mainUrl: `chrome-extension://${ext.extId}/moox.html` });

  for (const c of simResult) record(c.name, c.ok, c.detail);

  // ③ 真实标签正向回归（不模拟 chrome.tabs）：当前 page 即普通窗口 moox.html 主页，重复调用不新增标签
  const realMainUrl = `chrome-extension://${ext.extId}/moox.html`;
  const realBefore = await probePage.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' })).map((t) => t.id), realMainUrl);
  await probePage.evaluate(async (url) => { const m = await import(url); if (typeof m.openMainPage === 'function') await m.openMainPage(); }, modUrl);
  await sleep(300);
  const realAfter = await probePage.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' })).map((t) => t.id), realMainUrl);
  record('真实 MV3 标签：已有普通主页时 openMainPage 不重复开 tab',
    realBefore.length >= 1 && realAfter.length === realBefore.length
      && realBefore.every((id) => realAfter.includes(id)),
    JSON.stringify({ realBefore, realAfter }));

  const allPass = checks.every((c) => c.ok);
  const failures = checks.filter((c) => !c.ok);
  await page.close().catch(() => {}); page = null;
  await ext.close(); ext = null;
  await srv.close(); srv = null;
  emitResult({ id: 'g2-bg-theme', metrics: { total: checks.length, passed: checks.length - failures.length, failed: failures.length }, failures }, allPass, 1);
} catch (e) {
  try { if (page) await page.close(); } catch { /* ignore */ }
  try { if (ext) await ext.close(); } catch { /* ignore */ }
  try { if (srv) await srv.close(); } catch { /* ignore */ }
  emitHarnessError(e);
}
