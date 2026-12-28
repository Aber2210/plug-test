// 右键菜单（一级平铺入口 +「更多收纳」子项）与菜单项动态置灰。
// 从 background.js 拆出（A-04），import 本模块即完成 tabs/windows 刷新监听注册。
import { getSettings } from '../common.js';
import { isValidUrl } from '../../client-core/url.js';

// ---------------- 右键菜单（7 个一级项，其中「更多收纳」下挂 7 个子项，共 14 项） ----------------
// 菜单文案双语（R25）：SW 不 import i18n.js（ESM 页面模块），内置同义 map 按 settings.mxLang 取词；
// 语言切换会写 settings → background.js storage.onChanged 已挂 buildContextMenus 重建，菜单语言自动跟随。
// 2026-11-28：由三组子菜单改为一级平铺 +「更多收纳」聚合（用户要求）。
export const MENU_OPEN = 'mx-open';
export const MENU_STORE_CURRENT = 'mx-store-current';
export const MENU_STORE_MORE = 'mx-store-more';
export const MENU_RL_PAGE = 'mx-rl-add-page';
export const MENU_RL_LINK = 'mx-rl-add-link';
export const MENU_AI_PAGE = 'mx-ai-add-page';
export const MENU_AI_LINK = 'mx-ai-add-link';
export const MENU_STORE_ALL = 'note-store-all';
export const MENU_STORE_HIGHLIGHTED = 'note-store-highlighted';
export const MENU_STORE_LEFT = 'note-store-left';
export const MENU_STORE_RIGHT = 'note-store-right';
export const MENU_STORE_BOTH = 'note-store-both';
export const MENU_STORE_ALL_WINDOWS = 'note-store-allwindows';
export const MENU_SAVE_LINK = 'note-save-link';

export const MENU_TOP_IDS = Object.freeze([
  MENU_OPEN, MENU_STORE_CURRENT, MENU_STORE_MORE, MENU_RL_PAGE, MENU_RL_LINK, MENU_AI_PAGE, MENU_AI_LINK,
]);
export const MENU_STORE_MORE_CHILDREN = Object.freeze([
  MENU_STORE_ALL, MENU_STORE_HIGHLIGHTED, MENU_STORE_LEFT, MENU_STORE_RIGHT,
  MENU_STORE_BOTH, MENU_STORE_ALL_WINDOWS, MENU_SAVE_LINK,
]);
export const MENU_ALL_IDS = Object.freeze([...MENU_TOP_IDS, ...MENU_STORE_MORE_CHILDREN]);

const MENU_STRINGS = {
  zh: {
    open: '打开 Moox',
    storeCurrent: '收纳当前标签', storeMore: '更多收纳',
    'notes.storeAll': '收纳当前窗口全部标签',
    'notes.storeSelected': '收纳选中的标签',
    'notes.storeLeft': '收纳左侧标签', 'notes.storeRight': '收纳右侧标签',
    'notes.storeBoth': '收纳除当前标签外的全部', 'notes.storeAllWindows': '收纳所有窗口的标签',
    'notes.saveLink': '收纳此链接',
    rlAddPage: '稍后阅读此页面', rlAddLink: '稍后阅读此链接',
    aiPage: 'AI 总结此页面', aiLink: 'AI 总结此链接', 'ai.failTitle': 'AI 总结失败',
    unnamed: '未命名组',
  },
  en: {
    open: 'Open Moox',
    storeCurrent: 'Store current tab', storeMore: 'More store options',
    'notes.storeAll': 'Store all tabs in this window',
    'notes.storeSelected': 'Store selected tabs',
    'notes.storeLeft': 'Store tabs to the left', 'notes.storeRight': 'Store tabs to the right',
    'notes.storeBoth': 'Store all except current tab', 'notes.storeAllWindows': 'Store tabs of all windows',
    'notes.saveLink': 'Store this link',
    rlAddPage: 'Read later: this page', rlAddLink: 'Read later: this link',
    aiPage: 'AI summary: this page', aiLink: 'AI summary: this link', 'ai.failTitle': 'AI summary failed',
    unnamed: 'Unnamed group',
  },
};
// SW 侧取词：语言缓存在模块级（SW 唤醒时读一次，设置变更时跟随），菜单/omnibox/通知共用
let swLang = 'zh';
try {
  getSettings().then((s) => { swLang = s.mxLang === 'en' ? 'en' : 'zh'; }).catch(() => {});
} catch { /* 忽略 */ }
export const setSwLang = (l) => { if (l === "zh" || l === "en") swLang = l; };
export const bgT = (key) => MENU_STRINGS[swLang]?.[key] ?? MENU_STRINGS.zh[key] ?? key;

export async function buildContextMenus() {
  const settings = await getSettings();
  swLang = settings.mxLang === 'en' ? 'en' : 'zh';
  await chrome.contextMenus.removeAll();
  if (settings.contextMenuEnabled === 'off') return;

  const create = (opts) => chrome.contextMenus.create(opts, () => void chrome.runtime.lastError);
  const PAGE_CTXS = ['page', 'frame', 'link', 'selection', 'image', 'video', 'audio'];
  const WITH_ACTION = PAGE_CTXS.concat(['action']);
  // 不在浏览器设置页/扩展页出现
  const DOC_URLS = ['http://*/*', 'https://*/*', 'file://*/*'];

  // 一级：平铺入口（网页右键与工具栏图标右键一致）；更多收纳聚合其余 6 个收纳动作 + 收纳此链接
  create({ id: MENU_OPEN, title: bgT('open'), contexts: WITH_ACTION, documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_CURRENT, title: bgT('storeCurrent'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_MORE, title: bgT('storeMore'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_ALL, parentId: MENU_STORE_MORE, title: bgT('notes.storeAll'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_HIGHLIGHTED, parentId: MENU_STORE_MORE, title: bgT('notes.storeSelected'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_LEFT, parentId: MENU_STORE_MORE, title: bgT('notes.storeLeft'), contexts: ['page', 'frame'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_RIGHT, parentId: MENU_STORE_MORE, title: bgT('notes.storeRight'), contexts: ['page', 'frame'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_BOTH, parentId: MENU_STORE_MORE, title: bgT('notes.storeBoth'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_STORE_ALL_WINDOWS, parentId: MENU_STORE_MORE, title: bgT('notes.storeAllWindows'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_SAVE_LINK, parentId: MENU_STORE_MORE, title: bgT('notes.saveLink'), contexts: ['link'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_RL_PAGE, title: bgT('rlAddPage'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_RL_LINK, title: bgT('rlAddLink'), contexts: ['link'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_AI_PAGE, title: bgT('aiPage'), contexts: ['page', 'frame', 'action'], documentUrlPatterns: DOC_URLS });
  create({ id: MENU_AI_LINK, title: bgT('aiLink'), contexts: ['link'], documentUrlPatterns: DOC_URLS });
}

// ---------------- Bug5：便签列表子项按当前位置动态置灰 ----------------
// Chrome 没有 contextMenus.onShown（Firefox 专有），改为监听 tabs/windows 事件预更新：
// 以「最后聚焦窗口的活动标签」为基准计算 收纳左侧/右侧/除当前/跨窗口 四项的 enabled。
// 「左侧/右侧有其它标签」按有效网页标签计（chrome:// 等不可收纳页不算），与 storeSide
// 实际行为一致；「所有窗口」项需 ≥2 个正常窗口。右键瞬间若刚发生切换，最多滞后
// 一个防抖周期（200ms），正常使用感知不到。
let menuStateTimer = 0;
export async function refreshNoteMenuEnabled() {
  try {
    const settings = await getSettings();
    if (settings.contextMenuEnabled === 'off') return; // 菜单未构建：更新会失败，直接跳过
    const win = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
    const tabs = (win && win.tabs) || [];
    const active = tabs.find((x) => x.active) || null;
    const usable = (t) => t && t.url && isValidUrl(t.url);
    const leftHas = !!active && tabs.some((t) => t.index < active.index && usable(t));
    const rightHas = !!active && tabs.some((t) => t.index > active.index && usable(t));
    const upd = (id, enabled) => {
      try { chrome.contextMenus.update(id, { enabled }); } catch { /* 菜单不存在时忽略 */ }
    };
    upd(MENU_STORE_LEFT, leftHas);
    upd(MENU_STORE_RIGHT, rightHas);
    upd(MENU_STORE_BOTH, leftHas || rightHas);
    const wins = await chrome.windows.getAll().catch(() => []);
    upd(MENU_STORE_ALL_WINDOWS, wins.filter((w) => w.type === 'normal').length > 1);
  } catch (e) {
    // 只容忍 SW 回收/菜单未就绪等 Chrome API 边界；代码错误（如 ReferenceError）必须留痕不静默吞。
    console.warn('[menus] refreshNoteMenuEnabled 异常：', (e && e.message) || e);
  }
}
function scheduleNoteMenuRefresh() {
  clearTimeout(menuStateTimer);
  menuStateTimer = setTimeout(() => { refreshNoteMenuEnabled().catch((e) => console.warn('[menus] refreshNoteMenuEnabled reject:', e?.message || e)); }, 200);
}
try {
  chrome.tabs.onActivated.addListener(scheduleNoteMenuRefresh);
  chrome.tabs.onCreated.addListener(scheduleNoteMenuRefresh);
  chrome.tabs.onRemoved.addListener(scheduleNoteMenuRefresh);
  chrome.tabs.onMoved.addListener(scheduleNoteMenuRefresh);
  chrome.tabs.onUpdated.addListener(scheduleNoteMenuRefresh);
  chrome.windows.onFocusChanged.addListener(scheduleNoteMenuRefresh);
  chrome.windows.onCreated.addListener(scheduleNoteMenuRefresh);
  chrome.windows.onRemoved.addListener(scheduleNoteMenuRefresh);
} catch { /* 事件 API 不可用忽略 */ }
/** 页面级菜单启用态（2026-11-29）：非文章页把「稍后阅读此页面 / AI 总结此页面」置灰 */
export function setPageMenuEnabled(ok) {
  const upd = (id, enabled) => { try { chrome.contextMenus.update(id, { enabled }); } catch { /* 菜单未建 */ } };
  upd(MENU_RL_PAGE, !!ok);
  upd(MENU_AI_PAGE, !!ok);
}
