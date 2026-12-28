// A-109 菜单动态置灰单测：模拟多标签窗口（活动标签在首/中/尾、邻居含 chrome://）验证
// refreshNoteMenuEnabled 不抛 ReferenceError，且每次都准确调用 4 次 chrome.contextMenus.update。
// 用法：node tests/sw/menus-enabled.mjs [repo-root]
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));

const settings = { contextMenuEnabled: 'on', mxLang: 'zh' };
let mockTabs = [];
let mockWins = [{ id: 1, type: 'normal' }, { id: 2, type: 'normal' }];
let updates = [];
const warns = [];
const origWarn = console.warn;
console.warn = (...args) => { warns.push(args.join(' ')); origWarn(...args); };

globalThis.chrome = {
  storage: {
    local: {
      get: async (q) => {
        if (q == null) return { settings };
        if (typeof q === 'string') return { [q]: settings };
        return { settings };
      },
      set: async () => {},
    },
    onChanged: { addListener() {} },
  },
  runtime: { id: 'test-ext', lastError: null, getURL: (p) => 'chrome-extension://test-ext/' + p, onMessage: { addListener() {} } },
  contextMenus: {
    update: (id, props) => { updates.push({ id, enabled: !!props.enabled }); },
  },
  windows: {
    getLastFocused: async () => ({ id: 1, tabs: mockTabs }),
    getAll: async () => mockWins,
    onFocusChanged: { addListener() {} }, onCreated: { addListener() {} }, onRemoved: { addListener() {} },
  },
  tabs: {
    onActivated: { addListener() {} }, onCreated: { addListener() {} }, onRemoved: { addListener() {} },
    onMoved: { addListener() {} }, onUpdated: { addListener() {} },
  },
};

const M = await import(pathToFileURL(path.join(ROOT, 'js/sw/menus.js')).href);
let pass = 0, fail = 0;
const check = (ok, msg) => { if (ok) pass++; else { fail++; console.error('  FAIL:', msg); } };

// 取 4 项动态菜单的目标 enabled（验证恰好各更新 1 次、共 4 次 update）
function getFour() {
  const ids = [M.MENU_STORE_LEFT, M.MENU_STORE_RIGHT, M.MENU_STORE_BOTH, M.MENU_STORE_ALL_WINDOWS];
  if (updates.length !== 4) return { countOk: false, vals: null };
  const vals = ids.map((id) => {
    const hit = updates.filter((u) => u.id === id);
    return hit.length === 1 ? hit[0].enabled : 'dup';
  });
  return { countOk: !vals.includes('dup'), vals };
}

const runCase = async (name, tabs, expectFour, wins = [{ id: 1, type: 'normal' }, { id: 2, type: 'normal' }]) => {
  updates = [];
  mockTabs = tabs.map((t, i) => ({ id: i + 1, index: t.index ?? i, url: t.url, active: i === tabs.findIndex((x) => x.active) }));
  mockWins = wins;
  await M.refreshNoteMenuEnabled();
  const { countOk, vals } = getFour();
  const ok = countOk && JSON.stringify(vals) === JSON.stringify(expectFour);
  check(ok, `${name}: got=${JSON.stringify(vals)} want=${JSON.stringify(expectFour)} updates=${updates.length}`);
};

// 活动标签在首：右侧有 https 可用 → [L=false, R=true, Both=true, AllWin=true]
await runCase('active-first', [{ url: 'https://a.com', active: true }, { url: 'chrome://settings' }, { url: 'https://b.com' }], [false, true, true, true]);
// 活动标签在中（左有 https、右只有 chrome://）：[true, false, true, true]
await runCase('active-mid-right-chrome', [{ url: 'https://a.com' }, { url: 'https://b.com', active: true }, { url: 'chrome://extensions' }], [true, false, true, true]);
// 活动标签在中（左侧只有 chrome://、右有 https）：[false, true, true, true]
await runCase('active-mid-left-chrome', [{ url: 'edge://settings' }, { url: 'https://b.com', active: true }, { url: 'https://c.com' }], [false, true, true, true]);
// 活动标签在尾：左侧有可用页 → [true, false, true, false]（仅 1 个 normal 窗口时跨窗口项置灰）
await runCase('active-last-single-window', [{ url: 'https://a.com' }, { url: 'chrome://settings' }, { url: 'https://z.com', active: true }], [true, false, true, false], [{ id: 1, type: 'normal' }]);
// 左右邻居全 chrome:// → 四项全 false（若 isValidUrl 未定义抛 ReferenceError 则此处 0 次更新必红）
await runCase('neighbors-chrome-only', [{ url: 'chrome://a' }, { url: 'https://b.com', active: true }, { url: 'chrome://b' }], [false, false, false, true]);
// 单标签窗口：4 次 update 全 false
await runCase('single-tab', [{ url: 'https://only.com', active: true }], [false, false, false, false], [{ id: 1, type: 'normal' }]);

// contextMenuEnabled='off' 时不调用 update
settings.contextMenuEnabled = 'off';
updates = [];
await M.refreshNoteMenuEnabled();
check(updates.length === 0, 'contextMenuEnabled=off should skip updates');
settings.contextMenuEnabled = 'on';

check(warns.filter((w) => /isValidUrl|ReferenceError/.test(w)).length === 0, 'no ReferenceError warnings expected');
console.warn = origWarn;

console.log(`SUMMARY menus-enabled pass=${pass} fail=${fail} total=${pass + fail}`);
process.exit(fail ? 1 : 0);
