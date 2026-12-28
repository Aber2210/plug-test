// SW 行为测试（A-04 前置）：在 Node 里用 chrome 桩加载真实 background.js，
// 回放消息路由与右键菜单构建，断言响应形状与菜单结构。
// 用法：node tests/sw/messaging.mjs [repo-root]
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));
const BG = path.join(ROOT, 'js/background.js');
if (!fs.existsSync(BG)) { console.error('缺少 ' + BG); process.exit(2); }

let pass = 0, fail = 0;
const rec = (id, ok, d) => { console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${d}`); ok ? pass++ : fail++; };

// ---------- chrome 桩 ----------
const store = new Map();
store.set('settings', { contextMenuEnabled: 'on', mxLang: 'zh', trashAutoPurgeDays: 0, updatedAt: 1 });
const listeners = { message: [], installed: [], startup: [], alarm: [], omniChanged: [], omniEntered: [], menuClicked: [] };
const menuCalls = [];
const badge = { text: '', color: '' };

const clone = (v) => (typeof v === 'undefined' ? v : JSON.parse(JSON.stringify(v)));
const storageLocal = {
  async get(keys) {
    if (keys == null) return clone(Object.fromEntries(store));
    if (typeof keys === 'string') return { [keys]: clone(store.get(keys)) };
    const out = {};
    for (const [k, dflt] of Object.entries(keys)) out[k] = store.has(k) ? clone(store.get(k)) : clone(dflt);
    return out;
  },
  async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, clone(v)); },
  async remove(k) { for (const x of [].concat(k)) store.delete(x); },
  async clear() { store.clear(); },
};

globalThis.chrome = {
  runtime: {
    id: 'test-ext', lastError: null,
    getURL: (p) => 'chrome-extension://test-ext/' + String(p).replace(/^\//, ''),
    getManifest: () => ({}),
    onMessage: { addListener: (f) => listeners.message.push(f) },
    onInstalled: { addListener: (f) => listeners.installed.push(f) },
    onStartup: { addListener: (f) => listeners.startup.push(f) },
    sendMessage: async () => undefined,
  },
  storage: { local: storageLocal, session: storageLocal, onChanged: { addListener() { } } },
  alarms: {
    get: (name, cb) => { if (cb) cb(undefined); return Promise.resolve(undefined); },
    create: () => { }, clear: async () => true,
    onAlarm: { addListener: (f) => listeners.alarm.push(f) },
  },
  contextMenus: {
    removeAll: async () => { menuCalls.length = 0; },
    create: (opts, cb) => { menuCalls.push({ id: opts && opts.id, parentId: opts && opts.parentId, contexts: opts && opts.contexts, title: opts && opts.title, enabled: opts && opts.enabled !== false }); if (cb) cb(); },
    update: (id, props) => { const m = menuCalls.find((x) => x.id === id); if (m && props && 'enabled' in props) m.enabled = props.enabled; },
    onClicked: { addListener: (f) => listeners.menuClicked.push(f) },
  },
  action: {
    setBadgeText: async ({ text }) => { badge.text = text; },
    setBadgeBackgroundColor: async ({ color }) => { badge.color = color; },
    setIcon: async () => { }, setTitle: async () => { },
    getBadgeText: async () => badge.text,
  },
  tabs: {
    query: async () => [], get: async () => ({}), create: async () => ({}),
    update: async () => ({}), sendMessage: async () => undefined,
    onActivated: { addListener() { } }, onUpdated: { addListener() { } }, onRemoved: { addListener() { } },
  },
  windows: {
    getLastFocused: async () => ({ id: 1, tabs: [] }), getAll: async () => [], update: async () => ({}),
    onFocusChanged: { addListener() { } },
  },
  omnibox: {
    onInputChanged: { addListener: (f) => listeners.omniChanged.push(f) },
    onInputEntered: { addListener: (f) => listeners.omniEntered.push(f) },
  },
  i18n: { getMessage: () => '' },
  notifications: { create: () => { }, onClicked: { addListener() { } } },
  scripting: { executeScript: async () => [], registerContentScripts: async () => { }, unregisterContentScripts: async () => { } },
  permissions: { request: async () => true, contains: async () => true },
  commands: { onCommand: { addListener: (f) => { } } },
};

// ---------- 加载真实模块 ----------
await import(pathToFileURL(BG).href);
await new Promise((r) => setTimeout(r, 200));   // 顶层 fire-and-forget 落定

const reply = (msg, sender = { id: 'test-ext' }) => new Promise((resolve) => {
  let done = false;
  const send = (v) => { if (!done) { done = true; resolve(v); } };
  const ret = listeners.message[0](msg, sender, send);
  if (ret !== true) send('__no_reply__');
  setTimeout(() => send('__timeout__'), 800);
});

// SW-01 路由注册与 alive 响应
{
  const r = await reply({ type: 'alive' });
  rec('SW-01', listeners.message.length === 1 && r && r.data === 'alive', `listeners=${listeners.message.length} reply=${JSON.stringify(r)}`);
}

// SW-02 未知类型不响应（与旧行为一致：不占用通道）
{
  const r = await reply({ type: 'no.such.handler' });
  rec('SW-02', r === '__no_reply__', String(r));
}

// SW-03 非本扩展来源一律忽略
{
  const r = await reply({ type: 'alive' }, { id: 'other-ext' });
  rec('SW-03', r === '__no_reply__', String(r));
}

// SW-04 经由真实路由调用拆出的 trash 模块（A-04 第二刀的落地验证）
{
  const r = await reply({ type: 'trash.purgeNow' });
  rec('SW-04', !!r && !!r.data && r.data.purged === 0 && r.data.skipped === '已关闭', JSON.stringify(r));
}

// SW-04b 轻量只读 handler：readlater.list 走 storage 桩
{
  const r = await reply({ type: 'readlater.list' });
  rec('SW-04b', !!r && Array.isArray(r.data), JSON.stringify(r).slice(0, 80));
}

// SW-05 右键菜单结构：精确 14 项 ID 集合、父子关系、link 上下文、off 不创建与语言切换重建
{
  const M = await import(pathToFileURL(path.join(ROOT, 'js/sw/menus.js')).href);
  store.set('settings', { contextMenuEnabled: 'on', mxLang: 'zh', trashAutoPurgeDays: 0, updatedAt: 1 });
  await M.buildContextMenus();
  const ids = menuCalls.map((m) => m.id);
  const exactIds = ids.length === 14 && [...ids].sort().join(',') === [...M.MENU_ALL_IDS].sort().join(',');
  const parentOk = M.MENU_TOP_IDS.every((id) => menuCalls.find((m) => m.id === id)?.parentId === undefined)
    && M.MENU_STORE_MORE_CHILDREN.every((id) => menuCalls.find((m) => m.id === id)?.parentId === M.MENU_STORE_MORE)
    && M.MENU_STORE_MORE_CHILDREN.length === 7;
  const linkItem = menuCalls.find((m) => m.id === M.MENU_SAVE_LINK);
  const linkOk = !!linkItem && JSON.stringify(linkItem.contexts) === JSON.stringify(['link'])
    && (menuCalls.find((m) => m.id === M.MENU_STORE_MORE)?.contexts || []).includes('page');

  store.set('settings', { contextMenuEnabled: 'off', mxLang: 'zh', updatedAt: 2 });
  await M.buildContextMenus();
  const offOk = menuCalls.length === 0;

  store.set('settings', { contextMenuEnabled: 'on', mxLang: 'en', updatedAt: 3 });
  await M.buildContextMenus();
  const enTitle = menuCalls.find((m) => m.id === M.MENU_STORE_ALL)?.title;
  const langOk = enTitle === 'Store all tabs in this window';

  store.set('settings', { contextMenuEnabled: 'on', mxLang: 'zh', trashAutoPurgeDays: 0, updatedAt: 4 });
  await M.buildContextMenus();
  rec('SW-05', exactIds && parentOk && linkOk && offOk && langOk,
    JSON.stringify({ menus: ids.length, exactIds, parentOk, linkOk, offOk, langOk }));
}

// SW-06 菜单文案来自字典（不是裸 key）
{
  const t = menuCalls.find((m) => m.id === 'note-store-all');
  rec('SW-06', !!t && !!t.title && t.title !== 'notes.storeAll', JSON.stringify(t && t.title));
}

console.log(`SUMMARY pass=${pass} fail=${fail} total=${pass + fail}`);
process.exit(fail ? 1 : 0);
