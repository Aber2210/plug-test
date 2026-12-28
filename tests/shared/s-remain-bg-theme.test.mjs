// S-REMAIN G2（A-201 / A-213 / A-212 / A-215）纯逻辑回归：node --test 执行。
// 直接从 js/background.js 源码抽取真实 openMainPage 与 readlater.markRead / update handler 体在 vm 中运行，
// 基线代码可正常加载并运行（产品断言失败 rc=1，不因探针语法/模块加载崩溃判 harnessError）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const BG_PATH = fileURLToPath(new URL('../../js/background.js', import.meta.url));
const THEME_PATH = fileURLToPath(new URL('../../js/theme-boot.js', import.meta.url));
const bgSrc = fs.readFileSync(BG_PATH, 'utf8');
const themeSrc = fs.readFileSync(THEME_PATH, 'utf8');
const MAIN_URL = 'chrome-extension://unit-test-ext/moox.html';

function extractFunctionSource(src, header) {
  const s = src.indexOf(header);
  if (s < 0) return null;
  const b0 = src.indexOf('{', s);
  if (b0 < 0) return null;
  let depth = 0, quote = null, lineC = false, blockC = false;
  for (let i = b0; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (lineC) { if (c === '\n') lineC = false; continue; }
    if (blockC) { if (c === '*' && n === '/') { blockC = false; i++; } continue; }
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { lineC = true; i++; continue; }
    if (c === '/' && n === '*') { blockC = true; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(s, i + 1); }
  }
  return null;
}

function buildOpenMainPage({ tabs, windows, lastWinId, moveSetting = 'none' }) {
  const calls = { updateTab: [], createTab: [], focusWin: [], createWin: [], moveTab: [] };
  let nextTabId = 9000, nextWinId = 8000;
  const state = { tabs: tabs.map((t) => ({ ...t })), windows: windows.map((w) => ({ ...w })), lastWinId };
  const chromeMock = {
    tabs: {
      query: async () => state.tabs.map((t) => ({ ...t })),
      update: async (id, props) => {
        calls.updateTab.push([id, { ...props }]);
        const t = state.tabs.find((x) => x.id === id);
        if (t) Object.assign(t, props);
        return t;
      },
      create: async (props) => {
        const w = state.windows.find((x) => x.id === (props.windowId !== undefined ? props.windowId : state.lastWinId))
          || state.windows.find((x) => !x.incognito) || state.windows[0];
        const t = { id: nextTabId++, windowId: w.id, url: props.url, incognito: !!w.incognito, active: props.active !== false };
        state.tabs.push(t);
        calls.createTab.push({ ...t });
        return t;
      },
      move: async (id, props) => {
        calls.moveTab.push([id, { ...props }]);
        const t = state.tabs.find((x) => x.id === id);
        if (t) t.windowId = props.windowId;
        return t;
      },
    },
    windows: {
      getLastFocused: async () => {
        const w = state.windows.find((x) => x.id === state.lastWinId) || null;
        return w ? { ...w } : null;
      },
      update: async (id, props) => {
        calls.focusWin.push([id, { ...props }]);
        const w = state.windows.find((x) => x.id === id);
        if (w) Object.assign(w, props);
        return w;
      },
      create: async (props) => {
        const w = { id: nextWinId++, incognito: !!props.incognito };
        state.windows.push(w);
        state.lastWinId = w.id;
        const t = { id: nextTabId++, windowId: w.id, url: props.url, incognito: w.incognito, active: true };
        state.tabs.push(t);
        calls.createWin.push({ ...props, windowId: w.id });
        calls.createTab.push({ ...t });
        return { ...w };
      },
    },
  };
  const sandbox = {
    chrome: chromeMock,
    pageUrl: (p) => 'chrome-extension://unit-test-ext/' + p,
    MAIN_PAGE: 'moox.html',
    getSettings: async () => ({ moveMooxToCurrentWindowOnOpen: moveSetting }),
  };
  const fnSrc = extractFunctionSource(bgSrc, 'async function openMainPage()');
  assert.ok(fnSrc, 'openMainPage function source must be extractable');
  const fn = vm.runInNewContext('(() => { let _openingMainPage = false; return (' + fnSrc + '); })()', sandbox);
  return { fn, calls, state };
}

function buildReadLaterHandlers(initialItems) {
  let items = JSON.parse(JSON.stringify(initialItems));
  const sandbox = {
    withRlLock: (f) => Promise.resolve().then(f),
    getReadLater: async () => JSON.parse(JSON.stringify(items)),
    setReadLater: async (next) => { items = JSON.parse(JSON.stringify(next)); },
    now: () => Date.now(),
    errMsg: (k) => k,
    updateReadLaterBadge: () => {},
    notifyPages: () => {},
    scheduleAutoSync: () => {},
  };
  const hStart = bgSrc.indexOf("'readlater.markRead':");
  const hEnd = hStart >= 0 ? bgSrc.indexOf('// ---- AI ----', hStart) : -1;
  assert.ok(hStart >= 0 && hEnd > hStart, 'readlater handler block must be extractable');
  const handlers = vm.runInNewContext('({' + bgSrc.slice(hStart, hEnd) + '\n})', sandbox);
  return { handlers, getItems: () => items };
}

test('A-212 / A-215: background.js 与 theme-boot.js 不再使用 console.log，横幅与迁移日志改走 console.info', () => {
  assert.equal(/console\.log\s*\(/.test(bgSrc), false, 'background.js must use logger instead of debug print');
  assert.equal(/console\.log\s*\(/.test(themeSrc), false, 'theme-boot.js must use info log instead of debug print');
  assert.equal(/debugger\s*;/.test(bgSrc), false);
  assert.equal(/debugger\s*;/.test(themeSrc), false);
  assert.ok(bgSrc.includes("console.info('[migrate] 已从遗留 moox 库迁回清单:'"));
  assert.ok(themeSrc.includes("console.info('[moox] ui build R92 · v'"));
});

test('A-201: 普通窗口无主页但存在隐身 Moox 页时，绝不聚焦隐身标签，改在普通窗口新建主页', async () => {
  const { fn, calls, state } = buildOpenMainPage({
    tabs: [{ id: 101, windowId: 91, url: MAIN_URL, incognito: true, active: true }],
    windows: [{ id: 1, incognito: false }, { id: 91, incognito: true }],
    lastWinId: 1,
  });
  await fn();
  assert.equal(calls.updateTab.some(([id]) => id === 101), false, 'incognito tab 101 must never be activated');
  assert.equal(calls.focusWin.some(([id]) => id === 91), false, 'incognito window 91 must never be focused');
  assert.ok(calls.createTab.some((t) => !t.incognito && t.windowId === 1), 'expected a normal main tab in normal window 1');
  const visible = state.tabs.filter((t) => t.active && !t.incognito);
  assert.ok(visible.length >= 1 && visible.every((t) => !t.incognito));
});

test('A-201: 焦点在隐身窗口且仅有隐身 Moox 页时，新建普通窗口而非聚焦隐身页', async () => {
  const { fn, calls } = buildOpenMainPage({
    tabs: [{ id: 102, windowId: 91, url: MAIN_URL, incognito: true, active: true }],
    windows: [{ id: 91, incognito: true }],
    lastWinId: 91,
  });
  await fn();
  assert.equal(calls.updateTab.some(([id]) => id === 102), false);
  assert.ok(calls.createWin.length === 1 && !calls.createWin[0].incognito, 'expected one non-incognito window creation');
});

test('A-201: 正向回归——普通窗口已有主页时仍复用原主页标签（不新建、不碰隐身标签）', async () => {
  const { fn, calls } = buildOpenMainPage({
    tabs: [
      { id: 201, windowId: 2, url: MAIN_URL, incognito: false, active: false },
      { id: 202, windowId: 91, url: MAIN_URL, incognito: true, active: true },
    ],
    windows: [{ id: 1, incognito: false }, { id: 2, incognito: false }, { id: 91, incognito: true }],
    lastWinId: 1,
    moveSetting: 'move',
  });
  await fn();
  assert.deepEqual(calls.updateTab, [[201, { active: true }]]);
  assert.deepEqual(calls.focusWin, [[2, { focused: true }]]);
  assert.equal(calls.createTab.length, 0);
  assert.equal(calls.updateTab.some(([id]) => id === 202), false);
});

test('A-201: 普通主页与隐身主页并存且焦点在隐身窗口时，聚焦普通主页且不跨分区移动', async () => {
  const { fn, calls } = buildOpenMainPage({
    tabs: [
      { id: 301, windowId: 1, url: MAIN_URL, incognito: false, active: true },
      { id: 302, windowId: 91, url: MAIN_URL, incognito: true, active: true },
    ],
    windows: [{ id: 1, incognito: false }, { id: 91, incognito: true }],
    lastWinId: 91,
    moveSetting: 'move',
  });
  await fn();
  assert.deepEqual(calls.updateTab, [[301, { active: true }]]);
  assert.equal(calls.moveTab.length, 0, 'normal page must not be moved into incognito window');
});

test('A-213: readlater.markRead 按 String 归一 id，数字/字符串 id 双向命中且不串改其他条目', async () => {
  const { handlers, getItems } = buildReadLaterHandlers([
    { id: 7001, url: 'https://example.test/a', readAt: 0, updatedAt: 1 },
    { id: '7002', url: 'https://example.test/b', readAt: 0, updatedAt: 1 },
  ]);
  const r1 = await handlers['readlater.markRead']({ id: '7001', read: true });
  assert.ok(Array.isArray(r1));
  assert.ok(getItems().find((x) => String(x.id) === '7001').readAt > 0, 'numeric-id item matched by string id');
  assert.equal(getItems().find((x) => x.id === '7002').readAt, 0);

  await handlers['readlater.markRead']({ id: 7002, read: true });
  assert.ok(getItems().find((x) => x.id === '7002').readAt > 0, 'string-id item matched by numeric id');

  await handlers['readlater.markRead']({ id: '7001', read: false });
  assert.equal(getItems().find((x) => String(x.id) === '7001').readAt, 0);
});

test('A-213: readlater.update 按 String 归一 id 命中数字 id 旧数据，未知 id 仍抛 notFound', async () => {
  const { handlers, getItems } = buildReadLaterHandlers([
    { id: 8001, url: 'https://example.test/u', note: '', tags: [], updatedAt: 1 },
  ]);
  const out = await handlers['readlater.update']({ id: '8001', note: 'unit-test-note', tags: [' a ', 'b'], groupId: 'g2', order: 5 });
  assert.ok(Array.isArray(out));
  const it = getItems()[0];
  assert.equal(it.note, 'unit-test-note');
  assert.deepEqual(it.tags, ['a', 'b']);
  assert.equal(it.groupId, 'g2');
  assert.equal(it.order, 5);
  await assert.rejects(
    handlers['readlater.update']({ id: 'does-not-exist', note: 'x' }),
    /err\.rl\.notFound/,
  );
});
