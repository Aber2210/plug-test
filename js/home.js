// Moox 主页（v4.3 原生渲染版）—— 不再基于原版 keptab 时代代码 + 补丁层，而是与设置/稍后读/账号页
// 相同的「干净壳 + 模块渲染 + 共享样式」实现。
// 功能：五视图侧栏（可折叠/记忆）、清单卡片（星标/锁定/重命名/恢复/删除→回收站/更多菜单）、
//       标签行（favicon/URL 副行/悬停操作/删除撤销/拖拽排序与跨清单移动）、搜索过滤、
//       回收站（还原/彻底删除/清空 + 同步墓碑）、归档（含批量取消）、目录树、空库引导、
//       恢复行为/窗口选择/浏览器标签组 全部遵循设置页选项。
import { el, applyThemeV2, toast, unwrap, sendMsg, favicon, renderHeader, confirmDialog, promptDialog, t, getLang } from './ui.js';
import { trashAll, trashPut, trashRemove, trashClear } from './home/trash-db.js';
import { getSettings, dbGetAll, dbPut, dbDelete, storageGet, storageSet, watchRemoteSync, normalizeListId, routeEpoch } from './common.js';
import { touchList, renameListFields } from '../shared/sync-list-merge.js';
import { updateListTombstones } from './sw/trash.js';

// ---------- 状态 ----------
let lists = [];                 // 全部清单
let settings = {};              // 设置快照
let view = 'all';               // all | named | starred | archived | trash
let keyword = '';               // 搜索词
let collapsed = false;          // 侧栏折叠
let indexReady = false;         // 首次 refresh 完成标记（空库引导防闪现）
let dragInfo = null;            // { listId, idx } 拖拽源
let homeGlobalsBound = false;   // document 级监听只注册一次（main 重入防累积）
let homeMountEpoch = 0;           // 本次主页挂载对应的路由代次：路由切走后旧 refresh/定时器/续写一律早退
// 大清单渲染上限：超过则只画前 N 行 +「显示全部」（会话级展开记忆），数百行清单不再整卡渲染
const ROW_CAP = 60;
const expandedCards = new Set();
// 多选批量：键 = `${listId}::${idx}`。任何数据变更（refresh）后索引可能失效，
// 故 refresh 时清理失效键；批量动作完成后整体清空。
const selected = new Set();

// ---------- 拖拽落点指示器（性能关键） ----------
// 旧实现：每个 dragover 事件都对全卡行做 getBoundingClientRect + 全行改类，
// 行数多时每秒上百次事件 × O(行数) 强制回流 = 拖拽卡顿的主因。
// 现在：坐标记入待画状态，rAF 每帧最多一次批量读布局，且只改发生变化的行。
const dropMarker = { raf: 0, card: null, y: 0, lastEl: null, lastBelow: false };
function scheduleDropPaint(card, clientY) {
  dropMarker.card = card;
  dropMarker.y = clientY;
  if (dropMarker.raf) return;
  dropMarker.raf = requestAnimationFrame(paintDropMarker);
}
function paintDropMarker() {
  dropMarker.raf = 0;
  const card = dropMarker.card;
  if (!card || !dragInfo || !card.isConnected) return;
  const rows = $$('.mx-tabrow', card);
  let el = null, below = false;
  for (const r of rows) {
    const rect = r.getBoundingClientRect();
    el = r;
    if (dropMarker.y >= rect.top + rect.height / 2) { below = true; }
    else { below = false; break; }
  }
  if (el !== dropMarker.lastEl || below !== dropMarker.lastBelow) {
    if (dropMarker.lastEl && dropMarker.lastEl.isConnected) {
      dropMarker.lastEl.classList.remove('drop-above', 'drop-below');
    }
    if (el) el.classList.add(below ? 'drop-below' : 'drop-above');
    dropMarker.lastEl = el;
    dropMarker.lastBelow = below;
  }
}
function clearDropMarker() {
  if (dropMarker.raf) { cancelAnimationFrame(dropMarker.raf); dropMarker.raf = 0; }
  if (dropMarker.lastEl) {
    if (dropMarker.lastEl.isConnected) dropMarker.lastEl.classList.remove('drop-above', 'drop-below');
    dropMarker.lastEl = null;
  }
  dropMarker.card = null;
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const now = () => Date.now();


let trashEntries = [];
// 多选批量（B6）：回收站条目级 trashSel / 归档清单级 archSel，键 = String(_id)。
// 数据变更后 refresh 全量重绘，集合随后清空；离开对应视图时也清空（switchView）。
const trashSel = new Set();
const archSel = new Set();
let dupReport = null;   // B16：跨清单重复报告（[{url, occ:[{listId, listTitle, time, title}]}]），null = 未开启
let tagMgrOpen = false; // B17：清单标签管理器开关
let kbIdx = -1;         // B18：键盘导航当前行（可见 .mx-tabrow 扁平序）
async function refreshTrash() { trashEntries = (await trashAll()) || []; }

// ---------- 搜索（模块级：全局键位 / omnibox 消息 / 输入防抖共用一套状态） ----------
let searchTimer = 0;
// 统一入口：同步 keyword + 搜索框回显 + 重绘。始终读写活的 #mx-search，
// main() 因登录/登出重入重建 DOM 后依然有效
function applySearch(kw) {
  clearTimeout(searchTimer);
  keyword = kw;
  const s = $('#mx-search');
  if (s) s.value = kw;
  renderContent();
}

// ---------- 同步墓碑（防止云端备份复活本机已彻底删除的清单） ----------
async function recordTombstones(ids) {
  if (!ids || !ids.length) return;
  try {
    // A-121：经共享模块级墓碑队列串行读-改-写，防并发互丢；墓碑取 max 不倒退
    await updateListTombstones((tombs) => {
      for (const id of ids) { const k = String(id); tombs[k] = Math.max(Number(tombs[k]) || 0, now()); }
      return tombs;
    });
  } catch { /* 忽略 */ }
}
async function clearTombstone(id) {
  try {
    await updateListTombstones((tombs) => { delete tombs[String(id)]; return tombs; });
  } catch { /* 忽略 */ }
}

// ---------- 数据 ----------
// 旧字符串 _id → 数字（历史遗留；vendor 已移除，仅为数据一致性）。
// 一次性动作：完成后写 mxIdsMigrated 标记，后续启动直接跳过（省掉每次的全表扫描）
async function migrateIds() {
  try {
    const flag = await chrome.storage.local.get({ mxIdsMigrated: false });
    if (flag.mxIdsMigrated === true) return;
  } catch { /* 忽略 */ }
  const all = await dbGetAll();
  let n = 0;
  for (const l of all) {
    if (typeof l._id !== 'number') {
      const next = Object.assign({}, l, { _id: normalizeListId(l._id) });
      await dbPut(next);
      await dbDelete(String(l._id));
      n++;
    }
  }
  try { await chrome.storage.local.set({ mxIdsMigrated: true }); } catch { /* 忽略 */ }
}

async function loadLists() { lists = (await dbGetAll()) || []; }
const getList = (id) => lists.find((l) => String(l._id) === String(id));
const fmtTime = (ts) => new Date(ts || now()).toLocaleString(undefined, {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// ---------- 派生量 ----------
function counts() {
  const c = { all: 0, named: 0, starred: 0, archived: 0, trash: trashEntries.length };
  for (const l of lists) {
    if (l.archived) c.archived++;
    else c.all++;
    if (!l.archived && l.title) c.named++;
    if (!l.archived && l.star) c.starred++;
  }
  return c;
}
function totalTabs() {
  return lists.reduce((n, l) => n + (l.tabs || []).length, 0);
}

// 视图 + 搜索过滤
// 搜索词解析（B21）：空格分隔 token；tag:xxx / site:yyy 前缀与其余文本正交 AND 组合
function parseKeyword(kw) {
  const parsed = { tags: [], sites: [], texts: [] };
  for (const raw of String(kw || '').trim().split(/\s+/)) {
    if (!raw) continue;
    const low = raw.toLowerCase();
    if (low.startsWith('tag:')) { if (low.slice(4)) parsed.tags.push(low.slice(4)); }
    else if (low.startsWith('site:')) { if (low.slice(5)) parsed.sites.push(low.slice(5)); }
    else parsed.texts.push(low);
  }
  return parsed;
}

function visibleLists() {
  const kw = keyword.toLowerCase();
  let arr = lists.filter((l) => {
    if (view === 'archived') return !!l.archived;
    if (l.archived) return false;
    if (view === 'named') return !!l.title;
    if (view === 'starred') return !!l.star;
    return true; // all
  });
  // 最近更新在前（v4.16.0）：旧 id 升序让最旧的清单排最上，违反时间线使用习惯
  arr = arr.slice().sort((a, b) => (b.time || b.createdAt || b._id || 0) - (a.time || a.createdAt || a._id || 0));
  if (!kw) return arr.map((l) => ({ list: l, tabs: l.tabs || [] }));
  const q = parseKeyword(kw);
  const plainKw = q.texts.join(' ');
  const out = [];
  for (const l of arr) {
    const tagsLow = (l.tags || []).map((x) => String(x).toLowerCase());
    if (q.tags.length && !q.tags.every((t) => tagsLow.some((x) => x.includes(t)))) continue;
    const titleHit = plainKw && (l.title || '').toLowerCase().includes(plainKw);
    const tabs = (l.tabs || []).filter((tab) => {
      const hay = `${tab.title || ''} ${tab.url || ''}`.toLowerCase();
      if (plainKw && !hay.includes(plainKw)) return false;
      for (const s of q.sites) if (!hay.includes(s)) return false;
      return true;
    });
    // 仅 tag: 命中（无文本/site token）→ 展示全部行；标题命中沿用全行语义；其余按行过滤
    const listLevelOnly = !plainKw && !q.sites.length;
    if (titleHit || tabs.length || listLevelOnly) {
      const tabsOut = listLevelOnly || titleHit ? (l.tabs || []) : tabs;
      out.push({ list: l, tabs: tabsOut });
    }
  }
  return out;
}

// ---------- 视图切换 / 侧栏 ----------
function switchView(v) {
  view = v;
  if (v !== 'trash') trashSel.clear();
  if (v !== 'archived') archSel.clear();
  try { sessionStorage.setItem('mxCurrentView', v); } catch { /* 忽略 */ }
  refresh();
}
async function toggleCollapse() {
  collapsed = !collapsed;
  try { await chrome.storage.local.set({ mxSideNavCollapsed: collapsed }); } catch { /* 忽略 */ }
  paintCollapse();
}
function paintCollapse() {
  const nav = $('.mx-sidenav');
  if (!nav) return;
  nav.classList.toggle('collapsed', collapsed);
  const b = $('.mx-side-toggle', nav);
  if (b) { b.textContent = collapsed ? '❯' : '❮'; b.title = collapsed ? t('home.side.expand') : t('home.side.collapse'); }
}

function buildSidenav() {
  const nav = el('nav', { class: 'mx-sidenav' + (collapsed ? ' collapsed' : '') });
  const head = el('div', { class: 'mx-sidehead' },
    el('span', { class: 't' }, t('home.viewTitle')),
    el('button', { class: 'mx-side-toggle', type: 'button', title: collapsed ? t('home.side.expand') : t('home.side.collapse'), onclick: toggleCollapse }, collapsed ? '❯' : '❮'));
  nav.appendChild(head);
  const items = [
    ['all', '📁', t('home.views.all')], ['named', '🏷️', t('home.views.named')], ['starred', '⭐', t('home.views.starred')],
    ['archived', '📦', t('home.views.archived')], null, ['trash', '🗑️', t('home.views.trash')],
  ];
  for (const item of items) {
    if (!item) { nav.appendChild(el('hr')); continue; }
    const [v, icon, label] = item;
    const b = el('button', { type: 'button', 'data-view': v, title: label, onclick: () => switchView(v) },
      el('span', {}, icon), el('span', { class: 'label' }, label), el('span', { class: 'n' }, '0'));
    if (v === 'trash') b.classList.add('danger');
    nav.appendChild(b);
  }
  return nav;
}

function paintSidenav() {
  const c = counts();
  $$('.mx-sidenav button[data-view]').forEach((b) => {
    const v = b.dataset.view;
    b.classList.toggle('active', v === view);
    const n = $('.n', b);
    const val = String(c[v] !== undefined ? c[v] : 0);
    if (n && n.textContent !== val) n.textContent = val;
  });
  const bar = $('#mx-archive-bar');
  if (bar) {
    const n = c.archived;
    bar.classList.toggle('show', view === 'archived');
    const label = $('.mx-arch-count', bar);
    const want = t('home.archivedBar', c.archived);
    if (label && label.textContent !== want) label.textContent = want;
  }
  const trash = $('#mx-trash-view');
  if (trash) trash.classList.toggle('show', view === 'trash');
}

// ---------- URL / 复制 工具 ----------
function fmtUrl(u, mode) {
  if (mode === 'full') return u || '';
  let h = '';
  try { h = new URL(u).hostname; } catch { return ''; }
  if (mode === 'domain') return h.split('.').slice(-2).join('.');
  if (mode === 'abbr') return h.length > 26 ? h.slice(0, 24) + '…' : h;
  return '';
}
function fmtCopy(title, url, fmt) {
  switch (fmt) {
    case 'url': return url;
    case 'title-url': return `${title}\n${url}`;
    case 'markdown': return `[${title}](${url})`;
    case 'rich': return `${title}\n${url}`;
    case 'url-title':
    default: return `${url}\n${title}`;
  }
}

// ---------- AI 弹窗 ----------
function showAiPop(summary, title, x, y) {
  document.querySelectorAll('.mx-aipop').forEach((e) => e.remove());
  const copyBtn = el('button', { class: 'mx-aipop-close', title: t('home.copyTitle') }, t('home.copy'));
  const close = el('button', { class: 'mx-aipop-close' }, '✕');
  close.onclick = () => pop.remove();
  copyBtn.onclick = async () => {
    try { await navigator.clipboard.writeText(summary || ''); copyBtn.textContent = t('home.copied'); }
    catch { copyBtn.textContent = t('home.copyFail'); }
    setTimeout(() => { copyBtn.textContent = t('home.copy'); }, 1600);
  };
  const pop = el('div', { class: 'mx-aipop' },
    el('div', { class: 'mx-pop-head' },
      el('span', { class: 'mx-pop-title' }, t('home.aiPopTitle')),
      el('span', { style: 'display:inline-flex;gap:10px' }, copyBtn, close)),
    el('div', { class: 'mx-pop-src' }, (title || '').slice(0, 80)),
    el('div', {}, summary));
  document.body.appendChild(pop);
  const rect = pop.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 12)) + 'px';
  pop.style.top = Math.max(8, Math.min(y + 6, window.innerHeight - rect.height - 12)) + 'px';
  setTimeout(() => pop.remove(), 90000);
}

// ---------- 标签行操作 ----------
// A-106：updatedAt 是唯一 LWW 修改版本字段（touchList 只写 updatedAt）；
// time 保持卡片展示/创建日期语义不再被编辑刷新。两端合并统一按 listVer 比较。
const touch = (l) => touchList(l, now());

async function removeTab(listId, idx, { silent = false } = {}) {
  const l = getList(listId);
  if (!l || !(l.tabs || [])[idx]) return;
  const removedTab = l.tabs[idx];
  l.tabs.splice(idx, 1);
  l.urls = l.tabs.map((tab) => tab.url);

  // 消费后清单为空（且未锁定）→ 整单自动移入回收站，左侧视图计数随之减少；
  // 回收站副本保留刚消费的标签，「还原/撤销」不丢数据
  if (!l.tabs.length && !l.lock) {
    l.tabs.push(removedTab);
    l.urls = l.tabs.map((tab) => tab.url);
    await trashPut({ _id: String(l._id), data: l, trashedAt: now() });
    // 软删除同语义必须写墓碑（与 trashList 一致）：否则其他设备仍持有该清单时，
    // 下一次云端 pull 会按 time 新者把它复活回主库（主页与回收站同时出现）
    await recordTombstones([String(l._id)]);
    await dbDelete(l._id); // 键类型必须与 _id 一致（数字）
    await refreshTrash();
    const undo = async () => {
      const entry = trashEntries.find((e) => String(e._id) === String(l._id));
      await trashRemove(String(l._id));
      await clearTombstone(String(l._id));
      const back = entry ? entry.data : l;
      if (!back.createdAt) back.createdAt = back.time;
      await dbPut(touch(back));
      await refreshTrash();
      toast(t('home.undone'), 'ok');
      refresh();
    };
    if (!silent) toast(t('home.trashedEmpty'), 'ok', { action: t('home.undo'), duration: 5000, onAction: undo });
    refresh();
    return;
  }

  await dbPut(touch(l));
  refresh({ cards: [String(listId)] }); // 增量：单卡重绘
  if (!silent) {
    const undo = async () => {
      const cur = getList(listId);
      if (cur) {
        cur.tabs.splice(Math.min(idx, cur.tabs.length), 0, removedTab);
        cur.urls = cur.tabs.map((tab) => tab.url);
        await dbPut(touch(cur));
      } else {
        await dbPut(touch(Object.assign({}, l, { tabs: [removedTab], urls: [removedTab.url] })));
      }
      toast(t('home.undone'), 'ok');
      refresh({ cards: [String(listId)] });
    };
    toast(t('home.removed'), 'ok', { action: t('home.undo'), duration: 5000, onAction: undo });
  }
}

async function openTab(url, { active }) {
  chrome.tabs.create({ url, active });
}

// ---------- 行右键菜单（Bug2：收藏的标签缺少自定义打开选项） ----------
// 扩展页不能挂 chrome.contextMenus（那是网页 API）：这里自绘一份，打开方式与新窗口/
// 无痕窗口等自定义动作；点击其它位置 / Esc 关闭（全局监听在 main 的 homeGlobalsBound 块内）。
function closeRowMenus() {
  $$('.mx-rowmenu').forEach((m) => m.remove());
}
function openRowMenu(ev, list, idx) {
  closeRowMenus();
  const tab = (list.tabs || [])[idx];
  if (!tab || !tab.url) return;
  const url = tab.url;
  const mk = (label, fn, { danger = false } = {}) =>
    el('button', { class: danger ? 'danger' : '', type: 'button',
      onclick: (e) => { e.stopPropagation(); closeRowMenus(); fn(); } }, label);
  const menu = el('div', { class: 'mx-rowmenu' },
    el('div', { class: 'mx-moremenu-grouptitle' }, t('home.rowMenuOpenTitle')),
    mk(t('home.rowOpenNew'), () => openTab(url, { active: true })),
    mk(t('home.rowOpenBg'), () => openTab(url, { active: false })),
    mk(t('home.rowOpenWin'), () => { try { chrome.windows.create({ url, focused: true }); } catch { openTab(url, { active: true }); } }),
    mk(t('home.rowOpenInco'), () => {
      // 无痕窗口可能被拒（扩展未获隐身授权）：失败回落普通新标签并提示
      chrome.windows.create({ url, incognito: true }).catch(() => {
        toast(t('home.restoreFailIncognito', 1), 'info');
        openTab(url, { active: true });
      });
    }),
    el('hr'),
    mk(t('home.rowCopyLink'), async () => {
      try { await navigator.clipboard.writeText(url); toast(t('home.copied'), 'ok'); }
      catch { toast(t('home.copyFail'), 'error'); }
    }),
    mk(t('home.rowDelTitle'), () => removeTab(list._id, idx), { danger: true }));
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(ev.clientX, window.innerWidth - rect.width - 12)) + 'px';
  menu.style.top = Math.max(8, Math.min(ev.clientY, window.innerHeight - rect.height - 12)) + 'px';
}

async function rowAiSummary(url, title, ev) {
  const btn = ev.currentTarget;
  btn.disabled = true; btn.textContent = '…';
  try {
    const r = unwrap(await sendMsg('ai.analyze', { url, title }));
    const rect = btn.getBoundingClientRect();
    showAiPop(r.summary, title, rect.left, rect.bottom);
  } catch (e) { toast(t('home.aiFail', e.message), 'error'); }
  btn.disabled = false; btn.textContent = '✨';
}

async function rowReadLater(url, title) {
  try {
    const r = unwrap(await sendMsg('readlater.add', { url, title }));
    toast(r.duplicated ? t('home.rlDup') : t('home.rlAdded'), 'ok');
  } catch (e) { toast(t('common.fail', e.message), 'error'); }
}

// ---------- 清单操作 ----------
// opts.forceWindow: 'new' | 'current' | 'incognito'（更多菜单直选，缺省遵循设置 restoreWindow）
// opts.asGroup: true（强制以浏览器标签组打开）
async function restoreList(list, opts = {}) {
  // 锁定清单不可恢复（锁定 = 永久收藏，防止误恢复清空）——因此下方不存在“锁定态恢复”
  // 分支；此前残留的 isLocked 恒为 false（v4.16.1 待办 P2：死分支），已删
  if (list.lock) { toast(t('home.lockedRestore'), 'info'); return; }
  const s = settings;
  // 去重口径（2026-11-25 用户反馈）：设置项此前只在「收纳」时生效，打开清单时被忽略。
  // reject（默认）= 已在当前浏览器打开的 URL 不再重复开；清单内部的重复同样只留一份。
  let tabs = (list.tabs || []).filter((tab) => tab && tab.url);
  let skipped = 0;
  if (s.duplicatedTabs !== 'allow') {
    const opened = new Set();
    try {
      for (const t of await chrome.tabs.query({})) {
        if (t.url) opened.add(String(t.url).split('#')[0]);
      }
    } catch { /* 查询失败按不去重处理，避免整单开不出来 */ }
    tabs = tabs.filter((tab) => {
      const key = String(tab.url).split('#')[0];
      if (opened.has(key)) { skipped++; return false; }
      opened.add(key);
      return true;
    });
    if (!tabs.length) {
      toast(t('home.dedupeNone'), 'info');
      return;
    }
    if (skipped) toast(t('home.dedupedN', skipped), 'ok');
  }
  if (!tabs.length) { toast(t('home.listEmpty'), 'info'); return; }
  const force = opts.forceWindow || '';
  // 恢复窗口
  let windowId, createdIds = [];
  let openFailures = 0;
  try {
    if (force === 'incognito') {
      const w = await chrome.windows.create({ url: tabs[0].url, incognito: true });
      windowId = w.id; createdIds.push(w.tabs[0].id);
    } else if (force === 'new' || s.restoreWindow === 'always-new-window') {
      const w = await chrome.windows.create({ url: tabs[0].url });
      windowId = w.id; createdIds.push(w.tabs[0].id);
    } else {
      const cur = await chrome.windows.getLastFocused({ populate: true });
      const useCurrent = force === 'current' || s.restoreWindow === 'always-current-window' ||
        (s.restoreWindow !== 'always-new-window' && (cur.tabs || []).length <= 3);
      if (!useCurrent) {
        const w = await chrome.windows.create({ url: tabs[0].url });
        windowId = w.id; createdIds.push(w.tabs[0].id);
      } else windowId = cur.id;
    }
    for (let i = 1; i < tabs.length; i++) {
      let t = null;
      for (let attempt = 0; attempt < 2 && !t; attempt++) {
        try {
          t = await chrome.tabs.create({ url: tabs[i].url, windowId, active: false });
        } catch (e) {
          if (attempt === 0) await new Promise((r) => setTimeout(r, 300)); // 偶发竞态重试一次
        }
      }
      if (t) createdIds.push(t.id); else openFailures++;
    }
    // 新窗口首标签可能停在 about:blank（异步导航未落位）→ 校验并补开
    try {
      const t0 = await chrome.tabs.get(createdIds[0]);
      const landed = t0.url === tabs[0].url || t0.pendingUrl === tabs[0].url;
      if (!landed) {
        const fix = await chrome.tabs.create({ url: tabs[0].url, windowId, active: false });
        createdIds.push(fix.id);
        if (t0.url === 'about:blank' || t0.url === '' || !t0.url) {
          await chrome.tabs.remove(t0.id);
          createdIds = createdIds.filter((x) => x !== t0.id);
        }
      }
    } catch { /* 校验失败不阻塞恢复 */ }
    // 浏览器标签组
    const asGroup = opts.asGroup === true || s.browserTabGroups === 'always' ||
      (s.browserTabGroups === 'named-list' && !!list.title);
    if (asGroup && createdIds.length > 1) {
      try { await chrome.tabs.group({ tabIds: createdIds }); } catch { /* 分组失败不阻塞 */ }
    }
    if (openFailures > 0) {
      toast(force === 'incognito'
        ? t('home.restoreFailIncognito', openFailures)
        : t('home.restoreFailN', openFailures), 'error');
      refresh();
      return;
    }
  } catch (e) {
    toast(t('home.restoreFail', e.message), 'error');
    refresh();
    return;
  }
  // 恢复后行为
  const fresh = getList(list._id) || list;
  if (s.restoreRemovel !== 'keep') {
    // 捕获清空前的内容用于撤销（D15：恢复动作 undo，降低对回收站的依赖）
    const prevTabs = fresh.tabs, prevUrls = fresh.urls, prevArchived = !!fresh.archived;
    fresh.tabs = []; fresh.urls = [];
    if (s.restoreRemovel === 'archive') fresh.archived = true;
    await dbPut(touch(fresh));
    toast(s.restoreRemovel === 'archive' ? t('home.restoredArchived') : t('home.restoredRemoved'), 'ok',
      { action: t('home.undo'), duration: 6000, onAction: async () => {
          const cur = getList(fresh._id);
          if (cur) {
            cur.tabs = prevTabs; cur.urls = prevUrls; cur.archived = prevArchived;
            await dbPut(touch(cur));
          }
          refresh();
          toast(t('home.undone'), 'ok');
        } });
  } else {
    toast(t('home.restoredKept'), 'ok');
  }
  refresh();
}

async function trashList(list, { withUndo = true } = {}) {
  await trashPut({ _id: String(list._id), data: list, trashedAt: now() });
  // 软删除同样写墓碑：否则下次云端 pull 会把已删清单复活（与回收站副本并存）。
  // 撤销时清除墓碑，同步才能正常拉回。
  await recordTombstones([String(list._id)]);
  await dbDelete(list._id); // 注意：键类型必须与 _id 一致（数字），字符串键删不掉记录
  await refreshTrash();
  const undo = async () => {
    await trashRemove(String(list._id));
    await clearTombstone(String(list._id));
    await dbPut(touch(list));
    await refreshTrash(); refresh();
    toast(t('home.undoneDelete'), 'ok');
  };
  if (withUndo) toast(t('home.trashed'), 'ok', { action: t('home.undo'), duration: 5000, onAction: undo });
  else toast(t('home.trashed'), 'ok');
  refresh();
}

async function copyList(list) {
  const fmt = settings.copyToClipboardFormat || 'url-title';
  const text = (list.tabs || []).map((tab) => fmtCopy(tab.title || tab.url, tab.url, fmt)).join('\n');
  try { await navigator.clipboard.writeText(text); toast(t('home.copiedClip'), 'ok'); }
  catch { toast(t('home.copyFail'), 'error'); }
}

async function mergeOpenTabs(list) {
  const tabs = await chrome.tabs.query({ lastFocusedWindow: true });
  const l = getList(list._id);
  if (!l) return;
  const existing = new Set(l.urls || []);
  let added = 0;
  for (const t of tabs) {
    if (!t.url || !/^https?:/i.test(t.url) || existing.has(t.url)) continue;
    l.tabs.push({ url: t.url, title: t.title || t.url, favIconUrl: '', pinned: !!t.pinned, muted: false });
    existing.add(t.url);
    added++;
  }
  l.urls = l.tabs.map((tab) => tab.url);
  await dbPut(touch(l));
  toast(added ? t('home.mergedN', added) : t('home.mergedNone'), added ? 'ok' : 'info');
  refresh({ cards: [String(l._id)] });
}

function startRename(listId) {
  const card = $(`.mx-card[data-id="${listId}"]`);
  const l = getList(listId);
  if (!card || !l) return;
  const titleEl = $('.mx-card-title', card);
  if (titleEl && titleEl.querySelector('input')) return;
  let done = false;
  const commit = async (save) => {
    if (done) return; done = true;
    const val = input.value.trim();
    if (save && val !== (l.title || '')) {
      renameListFields(l, val, now()); // 只改标题与 updatedAt，不动 time/createdAt
      await dbPut(l);
      toast(t('home.renamed'), 'ok');
    }
    refresh();
  };
  const input = el('input', { value: l.title || '' });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit(true);
    else if (e.key === 'Escape') commit(false);
    e.stopPropagation();
  });
  input.addEventListener('blur', () => commit(true));
  if (titleEl) {
    titleEl.innerHTML = '';
    titleEl.appendChild(input);
  } else {
    // 未命名组没有标题元素（UI2 后计数前移占位）：临时插入一个标题槽承载输入框，
    // 提交/取消后 refresh 重建——修复重命名失败（迭代二 #4）
    const head = $('.mx-card-head', card);
    if (!head) return;
    const wrap = el('div', { class: 'mx-titlewrap' }, input);
    head.insertBefore(wrap, $('.mx-count', head));
  }
  input.focus(); input.select();
}

// ---------- 渲染 ----------
// idx 为 tab 在全量 tabs 中的下标：搜索过滤时 shownTabs 是子集，若直接用子集下标，
// 删除/拖拽会命中全量数组里另一条数据（曾导致搜索态错删标签）。
// 调用方经 Map 反查传入（fullIdx），避免每行 indexOf 的 O(n²)——千行清单展开时是百万级比较
function renderRow(list, tab, fullIdx) {
  const url = tab.url || '';
  const title = tab.title || url;
  const mode = settings.urlDisplay;
  const urlText = fmtUrl(url, mode);
  const idx = fullIdx != null ? fullIdx : (list.tabs || []).indexOf(tab);
  // showFavicon 设置恢复生效（审查汇总 UI-3）：该设置此前无消费方，开关形同虚设
  const showFav = settings.showFavicon !== 'reject';
  const img = showFav ? el('img', { class: 'fav', src: favicon(url, 16), alt: '', loading: 'lazy', decoding: 'async' }) : null;
  if (img) img.addEventListener('error', () => {
    const em = el('span', { class: 'fav-emoji' }, '🌐');
    img.replaceWith(em);
  });
  const link = el('a', { class: 'mx-tablink', href: url, title, draggable: false }, title);
  link.addEventListener('click', async (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) { openTab(url, { active: false }); return; }
    if (e.shiftKey) { chrome.windows.create({ url, focused: true }); return; }
    openTab(url, { active: settings.switchToOpenedTab === 'switch' });
    if (settings.restoreRemovel !== 'keep' && !list.lock) await removeTab(list._id, idx);
  });
  const ops = el('div', { class: 'mx-rops' },
    el('button', { title: t('home.rowOpen'), 'data-act': 'open', onclick: () => openTab(url, { active: settings.switchToOpenedTab === 'switch' }) }, t('home.rowOpen')),
    el('button', { title: t('home.rowAiTitle'), 'data-act': 'ai', onclick: (e) => rowAiSummary(url, title, e) }, '✨'),
    el('button', { title: t('home.rowRlTitle'), 'data-act': 'rl', onclick: () => rowReadLater(url, title) }, '⏱'),
    el('button', { title: t('home.rowCopyTitle'), 'data-act': 'copy', onclick: async () => {
      try { await navigator.clipboard.writeText(fmtCopy(title, url, settings.copyToClipboardFormat)); toast(t('home.copied'), 'ok'); }
      catch { toast(t('home.copyFail'), 'error'); }
    } }, '⧉'),
    el('button', { title: t('home.rowDelTitle'), 'data-act': 'del', class: 'del', onclick: () => removeTab(list._id, idx) }, '×'));
  const key = `${list._id}::${idx}`;
  const pick = el('input', {
    type: 'checkbox', class: 'mx-pick', 'aria-label': t('home.pickRow'),
    ...(selected.has(key) ? { checked: '' } : {}),
  });
  pick.addEventListener('change', () => {
    if (pick.checked) selected.add(key); else selected.delete(key);
    paintBatchBar();
  });
  const row = el('div', {
    class: 'mx-tabrow', draggable: 'true', 'data-idx': String(idx),
  },
    pick,
    img,
    el('div', { class: 'mx-rowmain' },
      link,
      urlText && mode !== 'none' ? el('span', { class: 'mx-url' }, urlText) : null),
    ops);
  row.addEventListener('dragstart', (e) => {
    const selKey = `${list._id}::${idx}`;
    const batch = selected.has(selKey) && selected.size > 1;  // B8：选中行整组拖拽
    dragInfo = { listId: String(list._id), idx, batch };
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', title); } catch { /* 忽略 */ }
  });
  // Bug2：行右键 = 自定义打开菜单（新标签/后台/新窗口/无痕窗口/复制/移除）
  row.addEventListener('contextmenu', (e) => {
    if (e.target && e.target.closest && e.target.closest('.mx-rops')) return; // 悬停操作条内保留原生菜单
    e.preventDefault();
    openRowMenu(e, list, idx);
  });
  row.addEventListener('dragend', () => {
    dragInfo = null;
    row.classList.remove('dragging');
    clearDropMarker();
    $$('.drop-above,.drop-below').forEach((x) => x.classList.remove('drop-above', 'drop-below'));
    $$('.mx-card.drop-into').forEach((x) => x.classList.remove('drop-into'));
  });
  return row;
}

function renderCard(list, tabs) {
  const id = String(list._id);
  const shownTabs = tabs !== undefined ? tabs : (list.tabs || []);
  const card = el('section', { class: 'mx-card', 'data-id': id });
  card.addEventListener('dragover', (e) => {
    if (!dragInfo || dragInfo.listId === id) return;
    e.preventDefault();
    card.classList.add('drop-into');
  });
  card.addEventListener('dragleave', () => card.classList.remove('drop-into'));
  // 注意：drop 只能有一个处理器。曾在此处另有一个跨清单 drop 监听，与下方
  // 行级插入监听对同一次 drop 各移动一次标签（双移/undefined 入库）——已删除，
  // 跨清单落点统一由下方处理器按指示器位置处理。

  // 头部（更多菜单挂在 .mx-actions 内 —— 它是唯一 position:relative 的祖先，
  // 否则 absolute 定位会相对视口落到屏幕外，表现为「点击更多没反应」）
  // P1-6：卡片头只保留「全部还原 + ⋮更多」，删除入菜单危险区（此前与菜单内「移入回收站」
  // 重复且 5 卡 = 15 个常驻按钮）；菜单按 还原方式/整理/属性/危险区 四组加分隔标题，
  // 不达意的 ⧉⤵ 换为 🔗📥
  const moreMenu = el('div', { class: 'mx-moremenu' });
  const mkItem = (label, fn, { icon = '', danger = false } = {}) =>
    el('button', { class: danger ? 'danger' : '', onclick: (e) => { e.stopPropagation(); moreMenu.classList.remove('open'); fn(); } },
      icon ? el('span', {}, icon) : null, label);
  const mkGroupTitle = (label) => el('div', { class: 'mx-moremenu-grouptitle' }, label);
  moreMenu.append(
    mkGroupTitle(t('home.menuGroup.restore')),
    mkItem(t('home.menu.restoreNew'), () => restoreList(list, { forceWindow: 'new' }), { icon: '🪟' }),
    mkItem(t('home.menu.restoreCur'), () => restoreList(list, { forceWindow: 'current' }), { icon: '🖥️' }),
    mkItem(t('home.menu.restoreIncognito'), () => restoreList(list, { forceWindow: 'incognito' }), { icon: '🕶️' }),
    mkItem(t('home.menu.openAsGroup'), () => restoreList(list, { asGroup: true }), { icon: '🗂️' }),
    mkGroupTitle(t('home.menuGroup.organize')),
    mkItem(t('home.menu.rename'), () => startRename(id), { icon: '✏️' }),
    mkItem(t('home.menu.copyLinks'), () => copyList(list), { icon: '🔗' }),
    mkItem(t('home.menu.mergeOpen'), () => mergeOpenTabs(list), { icon: '📥' }),
    mkItem(t('home.menu.sortTabs'), async () => {
      const l = getList(id);
      l.tabs = (l.tabs || []).slice().sort((a, b) =>
        String(a.title || a.url || '').localeCompare(String(b.title || b.url || ''), undefined, { sensitivity: 'base' }));
      l.urls = l.tabs.map((tab) => tab.url);
      await dbPut(touch(l));
      toast(t('home.sorted'), 'ok');
      refresh();
    }, { icon: '🔤' }),
    mkItem(t('home.menu.dedupe'), async () => {
      const l = getList(id);
      const seen = new Set();
      const before = (l.tabs || []).length;
      l.tabs = (l.tabs || []).filter((tab) => {
        if (!tab.url || seen.has(tab.url)) return false;
        seen.add(tab.url); return true;
      });
      const removed = before - l.tabs.length;
      l.urls = l.tabs.map((tab) => tab.url);
      await dbPut(touch(l));
      toast(removed ? t('home.dedupedN', removed) : t('home.dedupeNone'), removed ? 'ok' : 'info');
      refresh();
    }, { icon: '🧹' }),
    mkGroupTitle(t('home.menuGroup.props')),
    mkItem(list.star ? t('home.menu.unstar') : t('home.menu.star'), async () => {
      const l = getList(id); l.star = !l.star; if (l.star) l.starOrder = Date.now(); await dbPut(touch(l)); toast(l.star ? t('home.starOn') : t('home.starOff'), 'ok'); refresh({ cards: [id] });
    }, { icon: '⭐' }),
    mkItem(list.lock ? t('home.menu.unlock') : t('home.menu.lock'), async () => {
      const l = getList(id); l.lock = !l.lock; await dbPut(touch(l)); toast(l.lock ? t('home.lockOn') : t('home.lockOff'), 'ok'); refresh({ cards: [id] });
    }, { icon: list.lock ? '🔓' : '🔒' }),
    mkItem(list.archived ? t('home.menu.unarchive') : t('home.menu.archive'), async () => {
      const l = getList(id); l.archived = !l.archived; await dbPut(touch(l));
      toast(l.archived ? t('home.archivedToast') : t('home.unarchivedToast'), 'ok'); refresh();
    }, { icon: '📦' }),
    mkGroupTitle(t('home.menuGroup.danger')),
    mkItem(t('home.menu.trash'), async () => {
      if (list.lock) { toast(t('home.lockedNoDelete'), 'info'); return; }
      if (await confirmDialog(t('home.confirmTrash', list.title || t('home.title.unnamed')), { danger: true, okText: t('home.menu.trash') })) trashList(list);
    }, { icon: '🗑', danger: true }));

  const head = el('div', { class: 'mx-card-head' });
  if (view === 'archived') {
    const archPick = el('input', { type: 'checkbox', class: 'mx-archpick', 'aria-label': t('home.archPickTitle') });
    archPick.style.cssText = 'margin-right:.5rem;transform:scale(1.2);cursor:pointer;vertical-align:middle';
    archPick.checked = archSel.has(id);
    archPick.addEventListener('change', () => {
      if (archPick.checked) archSel.add(id);
      else archSel.delete(id);
      paintArchBatchBar();
    });
    head.appendChild(archPick);
  }
  head.appendChild(el('button', {
    class: 'mx-star' + (list.star ? ' on' : ''), title: list.star ? t('home.menu.unstar') : t('home.menu.star'),
    onclick: async () => { const l = getList(id); l.star = !l.star; if (l.star) l.starOrder = Date.now(); await dbPut(touch(l)); refresh({ cards: [id] }); },
  }, '★'));
  if (list.lock) head.appendChild(el('span', { class: 'mx-lockicon', title: t('home.lockTitle') }, '🔒'));
  // UI2 + 迭代二（2026-11-13 用户需求）：
  //  · 未命名组不再显示「未命名组」占位——计数/时间前移补入组名位置；命名后组名占位；
  //  · 计数只数字炫彩（与组名同字号），「标签页」单位普通显示；
  //  · 日期放于上标（align-self:flex-start），时间前加周几。
  const createdTs = list.createdAt || list.time;
  // 周几跟随应用语言（此前 toLocaleDateString(undefined) 用浏览器语言，切换界面语言时不跟随）；
  // 周几与时间用逗号分隔（迭代三）
  const wdLocale = getLang() === 'en' ? 'en-US' : 'zh-CN';
  const wdSep = getLang() === 'en' ? ', ' : '，';
  let wd = '';
  try { wd = new Date(createdTs || now()).toLocaleDateString(wdLocale, { weekday: 'short' }); } catch { /* 忽略 */ }
  const countEl = el('span', {
    class: 'mx-count', title: t('home.countTitle'),
    ondblclick: () => startRename(id),
  },
    el('span', { class: 'num' }, String((list.tabs || []).length)),
    el('span', { class: 'unit' }, ' ' + t('home.tabCountUnit')));
  const timeEl = el('sup', { class: 'mx-time' }, t('home.createdAt', (wd ? wd + wdSep : '') + fmtTime(createdTs)));
  if (list.title) {
    head.appendChild(el('div', { class: 'mx-titlewrap' },
      el('h3', {
        class: 'mx-card-title', title: list.title,
        onclick: async () => {
          if (settings.groupTitleClickAction === 'restore') restoreList(list);
          else startRename(id);
        },
      }, list.title)));
    head.appendChild(countEl);
    head.appendChild(timeEl);
  } else {
    head.appendChild(countEl);
    head.appendChild(timeEl);
  }
  head.appendChild(el('div', { class: 'mx-actions' },
    el('button', { class: 'mx-abtn', 'data-act': 'restore', onclick: () => restoreList(list) }, t('home.restoreAll')),
    el('button', { class: 'mx-abtn', 'data-act': 'more', onclick: (e) => {
      e.stopPropagation();
      const wasOpen = moreMenu.classList.contains('open');
      $$('.mx-moremenu.open').forEach((m) => m.classList.remove('open'));
      if (!wasOpen) moreMenu.classList.add('open');
    } }, t('home.more')),
    moreMenu));
  card.appendChild(head);

  // 标签行
  const rows = el('div', { class: 'mx-rows' });
  if (!shownTabs.length) {
    rows.appendChild(el('div', { class: 'mx-empty-hint' },
      list.tabs && list.tabs.length ? t('home.emptySearchHint') : t('home.emptyHint')));
  } else {
    const capped = !expandedCards.has(id) && shownTabs.length > ROW_CAP;
    // 全量下标 Map（对象引用为键）：renderRow 免每行 indexOf 的 O(n²)
    const idxMap = new Map();
    (list.tabs || []).forEach((tb, i) => idxMap.set(tb, i));
    (capped ? shownTabs.slice(0, ROW_CAP) : shownTabs).forEach((tab) => rows.appendChild(renderRow(list, tab, idxMap.get(tab))));
    if (capped) {
      rows.appendChild(el('button', {
        class: 'mx-showall', type: 'button',
        onclick: (e) => { e.stopPropagation(); expandedCards.add(id); refresh({ cards: [id] }); },
      }, t('home.showAll', shownTabs.length)));
    }
  }
  card.appendChild(rows);

  // 行间拖拽插入（dragover 必须 preventDefault，否则浏览器判定不可落点、drop 不触发）
  card.addEventListener('dragover', (e) => {
    if (!dragInfo) return;
    e.preventDefault();
    scheduleDropPaint(card, e.clientY);
  });
  card.addEventListener('drop', async (e) => {
    if (!dragInfo) return;
    e.preventDefault();
    card.classList.remove('drop-into');
    const marker = $('.mx-tabrow.drop-above, .mx-tabrow.drop-below', card);
    const dstListId = String(list._id);
    let targetIdx = (list.tabs || []).length;
    if (marker) {
      const idx = parseInt(marker.dataset.idx, 10);
      targetIdx = marker.classList.contains('drop-above') ? idx : idx + 1;
    }
    const srcId = dragInfo.listId, srcIdx = dragInfo.idx;
    clearDropMarker();
    // 批量拖拽（B8）：拖动的是选中行且多选 → 整组移动。按引用升序取出保持相对顺序，
    // 全部源清单降序删除（batchCollect 已按降序给出），再插回目标位。
    if (dragInfo.batch) {
      const byList = await batchCollect();
      if (!byList.size) return;
      const picked = [];
      for (const [lid, idxs] of byList) {
        const l = getList(lid);
        if (!l) continue;
        for (const i of [...idxs].sort((a, b) => a - b)) {
          const t3 = l.tabs[i];
          if (t3) picked.push(t3);
        }
      }
      if (!picked.length) return;
      const sameList = srcId === dstListId;
      let insertAt = targetIdx;
      if (sameList) {
        const own = (byList.get(dstListId) || []).slice().sort((a, b) => a - b);
        const cur = getList(dstListId);
        if (!cur || own.length === (cur.tabs || []).length) return; // 整清单全选拖回原地无意义
        insertAt = Math.max(0, targetIdx - own.filter((i) => i < targetIdx).length);
      }
      const touched = new Set();
      for (const [lid, idxs] of byList) {
        const l = getList(lid);
        if (!l) continue;
        for (const i of idxs) l.tabs.splice(i, 1);
        touched.add(lid);
      }
      const dstB = getList(dstListId);
      if (!dstB) return;
      dstB.tabs = dstB.tabs || [];
      dstB.tabs.splice(Math.min(insertAt, dstB.tabs.length), 0, ...picked);
      dstB.urls = dstB.tabs.map((t3) => t3.url);
      touched.add(dstListId);
      for (const lid of touched) { const l = getList(lid); if (l) await dbPut(touch(l)); }
      toast(t('home.batchMoved', picked.length), 'ok');
      refresh({ cards: [...touched] }).then(clearSelection);
      return;
    }
    if (srcId === dstListId) {
      const l = getList(dstListId);
      if (!l || srcIdx === targetIdx || srcIdx + 1 === targetIdx) return;
      const [tab] = l.tabs.splice(srcIdx, 1);
      if (!tab) return;
      l.tabs.splice(srcIdx < targetIdx ? targetIdx - 1 : targetIdx, 0, tab);
      l.urls = l.tabs.map((t2) => t2.url);
      await dbPut(touch(l));
      refresh({ cards: [dstListId] }); // 增量：单卡重绘
    } else {
      const src = getList(srcId);
      const dst = getList(dstListId);
      if (!src || !dst) return;
      const [tab] = src.tabs.splice(srcIdx, 1);
      if (!tab) return; // 越界（如事件重放）不得把 undefined 写进数据
      dst.tabs = dst.tabs || [];
      dst.tabs.splice(Math.min(targetIdx, dst.tabs.length), 0, tab);
      src.urls = src.tabs.map((t2) => t2.url);
      dst.urls = dst.tabs.map((t2) => t2.url);
      await dbPut(touch(src)); await dbPut(touch(dst));
      toast(t('home.moved'), 'ok');
      refresh({ cards: [String(srcId), dstListId] });
    }
  });
  return card;
}

function renderTrash() {
  const view = el('div', {});
  // 回收站批量条（B6）：选中 >0 时显示
  const batchBar = el('div', { id: 'mx-trash-batchbar', hidden: trashSel.size === 0 },
    el('span', { id: 'mx-trash-selcount' }, trashSel.size ? t('home.batchSelected', trashSel.size) : ''),
    el('span', { id: 'mx-trash-actions', style: 'display:flex;gap:.8rem;flex-wrap:wrap' },
      el('button', { class: 'kt-btn', type: 'button', onclick: batchRestoreTrash }, t('home.batchRestore')),
      el('button', { class: 'kt-btn danger', type: 'button', onclick: batchPurgeTrash }, t('home.batchPurge')),
      el('button', { class: 'kt-btn', type: 'button', onclick: () => { trashSel.clear(); refresh(); } }, t('home.batchClear'))));
  view.appendChild(batchBar);
  const head = el('div', { class: 'mx-trashhead' }, t('home.trashHead', trashEntries.length));
  if (trashEntries.length) {
    head.appendChild(el('button', {
      class: 'kt-btn danger', id: 'mx-trash-clear',
      onclick: async () => {
        if (!(await confirmDialog(t('home.confirmClearTrash'), { danger: true, okText: t('home.trashClear') }))) return;
        const all = trashEntries.slice();
        await trashClear();
        await purgeTrashEntries(all, { withUndo: true, msg: (n) => t('home.trashCleared') + `（${n}）` });
        await refreshTrash(); refresh();
      },
    }, t('home.trashClear')));
  }
  view.appendChild(head);
  if (!trashEntries.length) {
    view.appendChild(el('div', { class: 'kt-empty' }, t('home.trashEmpty')));
    return view;
  }
  for (const entry of trashEntries.slice().sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0))) {
    const d = entry.data || {};
    const restore = async () => {
      if (typeof d._id !== 'number') d._id = normalizeListId(d._id);
      // 同步合并按 updatedAt 取新者（还原属于一次修改，updatedAt 由 touch 刷新）；
      // 真实创建时间保留在 createdAt，卡片「创建于」优先显示，避免语义失真
      if (!d.createdAt) d.createdAt = d.time;
      await dbPut(touch(d)); await trashRemove(entry._id);
      await clearTombstone(entry._id);
      toast(t('home.restoredList'), 'ok');
      await refreshTrash(); refresh();
    };
    const purge = async () => {
      await trashRemove(entry._id);
      await recordTombstones([entry._id]);
      toast(t('home.purged'), 'ok');
      await refreshTrash(); refresh();
    };
    const pick = el('input', { type: 'checkbox', class: 'mx-trashpick', 'aria-label': t('home.archPickTitle') });
    pick.style.cssText = 'margin-right:.6rem;transform:scale(1.15);cursor:pointer;vertical-align:middle';
    pick.checked = trashSel.has(String(entry._id));
    pick.addEventListener('change', () => {
      if (pick.checked) trashSel.add(String(entry._id));
      else trashSel.delete(String(entry._id));
      paintTrashBatchBar();
    });
    view.appendChild(el('div', { class: 'mx-trashcard' },
      el('div', { class: 't' }, pick, el('span', {}, d.title || t('common.unnamedParen'))),
      el('div', { class: 'm' }, t('home.trashMeta', (d.tabs || []).length, fmtTime(entry.trashedAt))),
      el('div', { class: 'ops' },
        el('button', { class: 'kt-btn primary', onclick: restore }, t('home.trashRestore')),
        el('button', { class: 'kt-btn danger', onclick: purge }, t('home.trashPurge')))));
  }
  return view;
}

function renderContent() {
  if (homeMountEpoch !== routeEpoch.value) return;
  const content = $('.mx-content');
  if (!content) return;
  // P1-1：搜索只作用于清单视图——回收站里搜索框「能输入但无效」是功能性误导，直接隐藏
  const searchBox = $('#mx-search');
  if (searchBox) searchBox.style.display = view === 'trash' ? 'none' : '';
  content.innerHTML = '';
  const c = counts();

  // 空库引导（仅在确实没有任何清单时显示）
  if (!lists.length && view !== 'trash') {
    const storeBtn = el('button', { class: 'kt-btn primary', style: 'margin-top:.8rem' }, t('home.guideStore'));
    storeBtn.addEventListener('click', async () => {
      storeBtn.disabled = true;
      const old = storeBtn.textContent;
      storeBtn.textContent = t('home.guideStoring');
      try {
        const r = unwrap(await sendMsg('notes.storeAll'));
        // storeBatches 成功后会广播 mx-data-changed('lists')，refresh 由广播触发；此处兜底
        if (r && r.stored === 0) toast(t('home.guideStoreNone'), 'info');
      } catch (e) {
        toast(t('common.opFailed', e.message || e), 'error');
      } finally {
        storeBtn.disabled = false;
        storeBtn.textContent = old;
      }
    });
    content.appendChild(el('div', { class: 'mx-empty-guide' },
      el('b', {}, t('home.guideTitle')),
      el('span', {}, t('home.guideBody')),
      storeBtn));
  }

  // 归档批量条
  const archBar = el('div', { id: 'mx-archive-bar' },
    el('span', { class: 'mx-arch-count' }, t('home.archivedBar', c.archived)),
    el('button', {
      class: 'kt-btn', onclick: async () => {
        let n = 0;
        for (const l of lists) if (l.archived) { l.archived = false; await dbPut(touch(l)); n++; }
        toast(n ? t('home.unarchivedN', n) : t('home.archivedNone'), n ? 'ok' : 'info');
        refresh();
      },
    }, t('home.unarchiveAll')),
    el('span', { id: 'mx-arch-batch', hidden: true, style: 'display:none;gap:.8rem;align-items:center;flex-wrap:wrap' },
      el('span', { id: 'mx-arch-selcount' }, ''),
      el('button', { class: 'kt-btn', type: 'button', onclick: batchUnarchiveSel }, t('home.batchUnarchive')),
      el('button', { class: 'kt-btn danger', type: 'button', onclick: batchTrashSelLists }, t('home.batchTrashLists'))));
  content.appendChild(archBar);

  // 跨清单重复报告卡（B16）
  if (dupReport && dupReport.length && view !== 'trash') {
    const dupCard = el('div', { class: 'kt-card', id: 'mx-dupcard' });
    dupCard.appendChild(el('h3', {}, t('home.dupTitle', dupReport.length)));
    const dupBtns = el('div', { style: 'display:flex;gap:.8rem;flex-wrap:wrap;margin:.4rem 0 .8rem' });
    const keepAll = el('button', { class: 'kt-btn', type: 'button', onclick: dedupeAllKeepEarliest }, t('home.dupKeepAllEarliest'));
    const closeBtn = el('button', { class: 'kt-btn', type: 'button', onclick: () => { dupReport = null; refresh(); } }, t('home.dupClose'));
    dupBtns.append(keepAll, closeBtn);
    dupCard.appendChild(dupBtns);
    for (const g of dupReport.slice(0, 20)) {
      const titles = [...new Set(g.occ.map((o) => o.listTitle))].join('、');
      const row = el('div', { style: 'display:flex;gap:.8rem;align-items:center;padding:.4rem 0;border-top:1px solid var(--border-1st)' });
      row.appendChild(el('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: g.url }, `${g.url} — ${t('home.dupIn', g.occ.length)}`));
      row.appendChild(el('span', { class: 'text-muted', style: 'flex:none;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, titles));
      const bKeep = el('button', { class: 'kt-btn', type: 'button', onclick: () => dedupeOne(g, true) }, t('home.dupKeepEarliest'));
      const bAll = el('button', { class: 'kt-btn danger', type: 'button', onclick: () => dedupeOne(g, false) }, t('home.dupRemoveAll'));
      row.append(bKeep, bAll);
      dupCard.appendChild(row);
    }
    if (dupReport.length > 20) dupCard.appendChild(el('p', { class: 'kt-hint' }, t('home.dupMore', dupReport.length - 20)));
    content.appendChild(dupCard);
  }

  // 清单标签管理器（B17）
  if (tagMgrOpen && view !== 'trash') {
    const stats = computeTagStats();
    const tagCard = el('div', { class: 'kt-card', id: 'mx-tagcard' });
    tagCard.appendChild(el('h3', {}, t('home.tagMgrTitle')));
    const closeTag = el('button', { class: 'kt-btn', type: 'button', onclick: () => { tagMgrOpen = false; refresh(); } }, t('home.dupClose'));
    tagCard.appendChild(closeTag);
    if (!stats.length) {
      tagCard.appendChild(el('p', { class: 'kt-hint' }, t('home.tagMgrEmpty')));
    } else {
      for (const [tg, n] of stats) {
        const row = el('div', { style: 'display:flex;gap:.8rem;align-items:center;padding:.4rem 0;border-top:1px solid var(--border-1st)' });
        row.appendChild(el('span', { style: 'flex:1' }, `#${tg}`));
        row.appendChild(el('span', { class: 'text-muted', style: 'flex:none' }, String(n)));
        const bR = el('button', { class: 'kt-btn', type: 'button', onclick: () => tagRename(tg) }, t('home.menu.rename'));
        const bD = el('button', { class: 'kt-btn danger', type: 'button', onclick: () => tagDelete(tg) }, t('home.tagDelete'));
        row.append(bR, bD);
        tagCard.appendChild(row);
      }
      tagCard.appendChild(el('p', { class: 'kt-hint' }, t('home.tagMgrHint')));
    }
    content.appendChild(tagCard);
  }

  // 回收站视图
  const trashView = el('div', { id: 'mx-trash-view' });
  trashView.appendChild(renderTrash());
  content.appendChild(trashView);

  // 清单卡片
  if (view !== 'trash') {
    const vis = visibleLists();
    const matchInfo = $('.mx-match');
    if (matchInfo) matchInfo.textContent = keyword ? t('home.matchCount', vis.length) : '';
    if (!vis.length && lists.length) {
      content.appendChild(el('div', { class: 'kt-empty' },
        keyword ? t('home.noMatch') : t('home.viewEmpty')));
    }
    for (const { list, tabs } of vis) content.appendChild(renderCard(list, tabs));
  }

  paintSidenav();
  paintTotal();
  paintTree();
}

// 键盘导航焦点绘制（B18）：只对当前可见行标注，行数变化时钳制索引
function paintKbFocus() {
  const rows = $$('.mx-content .mx-tabrow');
  rows.forEach((r) => r.classList.remove('kb-focus'));
  if (kbIdx < 0 || !rows.length) return;
  if (kbIdx >= rows.length) kbIdx = rows.length - 1;
  const row = rows[kbIdx];
  row.classList.add('kb-focus');
  try { row.scrollIntoView({ block: 'nearest' }); } catch { /* 忽略 */ }
}

function kbRowInfo() {
  const row = $('.mx-tabrow.kb-focus');
  if (!row) return null;
  const card = row.closest('.mx-card');
  if (!card) return null;
  const l = getList(card.dataset.id);
  if (!l) return null;
  return { list: l, idx: parseInt(row.dataset.idx, 10) };
}

function showKbHelp() {
  confirmDialog(t('home.kbHelpBody'), { title: t('home.kbHelpTitle'), okText: t('common.ok') });
}

function paintTotal() {
  const el2 = $('.mx-totalbar .count');
  if (el2) {
    const val = String(totalTabs());
    if (el2.textContent !== val) el2.textContent = val;
  }
}

function paintTree() {
  const tree = $('.mx-tree');
  if (!tree) return;
  tree.innerHTML = '';
  // Bug3a：星标即显示——此前额外要求 l.title，未命名清单加了星也不出现在这里。
  // 迭代二 #2：未命名组以创建时间戳代替组名显示。
  // 2026-11-28：去掉组名前星号（用户要求）；支持拖动排序（starOrder，未设置时按收藏时间）
  const starred = lists
    .filter((l) => l.star && !l.archived)
    .sort((a, b) => ((a.starOrder ?? a.starAt ?? a.createdAt ?? 0) - (b.starOrder ?? b.starAt ?? b.createdAt ?? 0)));
  if (!starred.length) { tree.appendChild(el('div', { class: 't' }, t('home.treeHint'))); return; }
  tree.appendChild(el('div', { class: 't' }, t('home.treeTitle')));

  // 拖拽排序（2026-11-28 v2）：改为容器委托 + rAF 落点，解决“拖动不生效 + 卡顿”。
  // 旧写法逐项绑 4 个监听、dragover 每次同步读布局并切类，且依赖 dataTransfer.types —— 
  // 部分浏览器在 dragover 阶段不暴露自定义 MIME，导致永远不 preventDefault → 永不落点。
  // 现在用模块级 st.id 判断拖拽态，不依赖 types；每帧最多画一次，且只改变化项。
  if (!tree.dataset.starDrag) {
    tree.dataset.starDrag = '1';
    const st = { id: '', raf: 0, y: 0, el: null, below: false, last: null, lastBelow: false };
    const clear = () => {
      if (st.last) st.last.classList.remove('drop-before', 'drop-after');
      st.last = null; st.el = null; st.below = false;
      if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
      tree.querySelectorAll('a.dragging').forEach((x) => x.classList.remove('dragging'));
    };
    const paint = () => {
      st.raf = 0;
      if (!st.el || !st.el.isConnected) return;
      const r = st.el.getBoundingClientRect();
      const below = st.y >= r.top + r.height / 2;
      if (st.el === st.last && below === st.lastBelow) return;
      if (st.last) st.last.classList.remove('drop-before', 'drop-after');
      st.el.classList.add(below ? 'drop-after' : 'drop-before');
      st.last = st.el; st.lastBelow = below; st.below = below;
    };
    tree.addEventListener('dragstart', (e) => {
      const a = e.target.closest('a[data-id]');
      if (!a) return;
      st.id = a.getAttribute('data-id') || '';
      try { e.dataTransfer.setData('text/plain', a.textContent || ''); } catch { /* 忽略 */ }
      e.dataTransfer.effectAllowed = 'move';
      a.classList.add('dragging');
    });
    tree.addEventListener('dragover', (e) => {
      if (!st.id) return;
      const a = e.target.closest('a[data-id]');
      if (!a || a.getAttribute('data-id') === st.id) return;
      e.preventDefault();               // 关键：不 preventDefault 就不会触发 drop
      e.stopPropagation();              // 不再让卡片区的 dragover 跟着跑（卡顿来源之一）
      st.el = a; st.y = e.clientY;
      if (!st.raf) st.raf = requestAnimationFrame(paint);
    });
    tree.addEventListener('drop', async (e) => {
      if (!st.id) return;
      e.preventDefault();
      e.stopPropagation();              // 不让卡片区的落点处理器再跑一遍
      const target = e.target.closest('a[data-id]');
      const dragId = st.id;
      const below = st.last === target ? st.lastBelow : false;
      clear();
      if (!target || !dragId || dragId === target.getAttribute('data-id')) return;
      const ids = lists.filter((l) => l.star && !l.archived)
        .sort((a, b) => ((a.starOrder ?? a.starAt ?? a.createdAt ?? 0) - (b.starOrder ?? b.starAt ?? b.createdAt ?? 0)))
        .map((x) => String(x._id));
      const from = ids.indexOf(dragId);
      const to0 = ids.indexOf(target.getAttribute('data-id'));
      if (from < 0 || to0 < 0) return;
      ids.splice(from, 1);
      const to = ids.indexOf(target.getAttribute('data-id'));
      ids.splice(below ? to + 1 : to, 0, dragId);
      for (let i = 0; i < ids.length; i++) {
        const it = lists.find((x) => String(x._id) === ids[i]);
        if (it) { it.starOrder = i * 10; it.updatedAt = now(); await dbPut(it); }
      }
      paintTree();                      // 只重画侧栏，避免整页 refresh 造成掉帧
    });
    tree.addEventListener('dragend', clear);
    tree.addEventListener('dragleave', (e) => {
      if (!tree.contains(e.relatedTarget)) clear();
    });
  }

  for (const l of starred) {
    const label = l.title || fmtTime(l.createdAt || l.time);
    const a = el('a', {
      'data-id': String(l._id),
      title: label,
      draggable: 'true',
      onclick: () => {
        switchView('all');
        requestAnimationFrame(() => {
          const card = $(`.mx-card[data-id="${l._id}"]`);
          if (card) {
            card.scrollIntoView({ block: 'center' });
            card.classList.remove('head-highlight');
            void card.offsetWidth;
            card.classList.add('head-highlight');
          }
        });
      },
    }, label);
    tree.appendChild(a);
  }
}

// ---------- 主渲染 ----------
// refresh()：默认整页重绘；传 { cards: [listId, ...] } 时走增量路径——
// 只替换指定清单的卡片（拖拽落点/移除等局部变更不再整页重建，消除闪烁与卡顿）
async function refresh(opts = {}) {
  if (homeMountEpoch !== routeEpoch.value) return;
  await Promise.all([loadLists(), refreshTrash()]);
  if (homeMountEpoch !== routeEpoch.value) return;
  indexReady = true;
  const ids = opts.cards;
  if (ids && ids.length && view !== 'trash') {
    const content = $('.mx-content');
    if (!content) { renderContent(); return; }
    const q = (id) => `.mx-card[data-id="${CSS.escape(String(id))}"]`;
    // 任一目标卡片不在当前视图（被搜索/视图过滤掉）→ 回退整页重绘，保证空态与计数正确
    for (const id of ids) {
      if (!content.querySelector(q(id))) { renderContent(); return; }
    }
    const vis = new Map(visibleLists().map((x) => [String(x.list._id), x]));
    for (const id of ids) {
      const v = vis.get(String(id));
      const old = content.querySelector(q(id));
      if (!v) { renderContent(); return; } // 成员关系变化（如星标视图取消星标）→ 整页重绘
      old.replaceWith(renderCard(v.list, v.tabs));
    }
    paintSidenav();
    paintTotal();
    paintTree();
    paintBatchBar();
    paintKbFocus();
    notifyLocalChange();
    return;
  }
  renderContent();
  paintBatchBar();
  paintKbFocus();
  notifyLocalChange();
}

// 本地清单变更 → 通知 SW 调度即时同步（30s 去抖；SW 侧按设置与最小间隔决定是否执行）
function notifyLocalChange() {
  sendMsg('sync.scheduleAuto').catch(() => {});
}

// ---------- 多选批量条 ----------
function clearSelection() {
  selected.clear();
  // 复位可见勾选框：批量稍后读/取消选择不走重渲染，DOM 勾选态需手动同步
  document.querySelectorAll('.mx-pick:checked').forEach((b) => { b.checked = false; });
  paintBatchBar();
}
function pruneSelection() {
  for (const k of [...selected]) {
    const [lid, idx] = k.split('::');
    const l = getList(lid);
    if (!l || !(l.tabs || [])[Number(idx)]) selected.delete(k);
  }
}
function paintBatchBar() {
  paintArchBatchBar();
  pruneSelection();
  // 批量选择时隐藏行内操作条（P2-6：批量条与行内按钮不再同屏竞争）
  const content = $('.mx-content');
  if (content) content.classList.toggle('picking', selected.size > 0);
  const bar = $('#mx-batchbar');
  if (!bar) return;
  const n = selected.size;
  bar.hidden = n === 0;
  const label = $('#mx-batch-count');
  if (label) label.textContent = n ? t('home.batchSelected', n) : '';
  const sel = $('#mx-batch-target');
  if (sel) {
    const want = lists.filter((l) => !l.archived);
    const sig = want.map((l) => String(l._id)).join(',');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.innerHTML = '';
      for (const l of want) sel.appendChild(el('option', { value: String(l._id) }, l.title || t('home.title.unnamed')));
    }
  }
  const btns = $('#mx-batch-actions');
  if (btns) btns.classList.toggle('hidden', n === 0);
}

async function batchCollect() {
  // 返回 Map<listId, idx[]>（每张清单内降序），并剔除失效键
  const map = new Map();
  for (const k of [...selected]) {
    const [lid, idx] = k.split('::');
    const l = getList(lid);
    const i = Number(idx);
    if (!l || !(l.tabs || [])[i]) { selected.delete(k); continue; }
    if (!map.has(lid)) map.set(lid, []);
    map.get(lid).push(i);
  }
  for (const idxs of map.values()) idxs.sort((a, b) => b - a);
  return map;
}

async function batchMove(targetId) {
  const byList = await batchCollect();
  const dst = getList(targetId);
  if (!dst || !byList.size) { selected.clear(); paintBatchBar(); return; }
  let moved = 0;
  const touched = new Set([String(targetId)]);
  for (const [lid, idxs] of byList) {
    if (String(lid) === String(targetId)) continue;
    const src = getList(lid);
    if (!src) continue;
    for (const idx of idxs) { dst.tabs.push(src.tabs.splice(idx, 1)[0]); moved++; }
    src.urls = src.tabs.map((tab) => tab.url);
    touched.add(String(lid));
  }
  dst.urls = dst.tabs.map((tab) => tab.url);
  if (moved) {
    for (const id of touched) { const l = getList(id); if (l) await dbPut(touch(l)); }
    // 与单条 removeTab 语义一致：非锁定源清单被搬空 → 整体入回收站（含墓碑）
    for (const id of touched) {
      if (String(id) === String(targetId)) continue;
      const l = getList(id);
      if (l && !(l.tabs || []).length && !l.lock) await trashList(l, { withUndo: false });
    }
    toast(t('home.batchDone', moved), 'ok');
  }
  selected.clear();
  refresh({ cards: [...touched] }).then(clearSelection);
}

async function batchRemove() {
  const byList = await batchCollect();
  let removed = 0;
  const undoItems = [];
  let trashedCount = 0;
  for (const [lid, idxs] of byList) {
    const l = getList(lid);
    if (!l || !idxs.length) continue;
    // 记录 {idx, tab}（idxs 原为降序，反转成升序供撤销按原索引依次插回），与 removeTab 单条语义对齐
    const removedEntries = idxs.map((idx) => ({ idx, tab: l.tabs[idx] })).reverse();
    const origTabs = (l.tabs || []).slice();
    for (const idx of idxs) { l.tabs.splice(idx, 1); removed++; }
    l.urls = l.tabs.map((tab) => tab.url);
    if (!l.tabs.length && !l.lock) {
      // 空壳清单入回收站时保留原清单全部标签（与 removeTab 一致），并从主库软删、记墓碑；撤销可完整还原
      const trashCopy = Object.assign({}, l, { tabs: origTabs, urls: origTabs.map((tab) => tab.url) });
      await trashPut({ _id: String(l._id), data: trashCopy, trashedAt: now() });
      await recordTombstones([String(l._id)]);
      await dbDelete(l._id);
      trashedCount++;
      undoItems.push({ lid: String(l._id), listId: l._id, snapshot: l, origTabs, removed: removedEntries, trashed: true, trashCopy });
    } else {
      await dbPut(touch(l));
      undoItems.push({ lid: String(l._id), listId: l._id, snapshot: l, origTabs, removed: removedEntries, trashed: false });
    }
  }
  if (trashedCount) await refreshTrash();
  if (removed) {
    const undo = async () => {
      for (const item of undoItems) {
        if (item.trashed) {
          await trashRemove(item.lid);
          await clearTombstone(item.lid);
          // trashCopy 已保留全部原标签，直接 touch 回原库即可完整还原
          await dbPut(touch(Object.assign({}, item.trashCopy)));
        } else {
          const cur = getList(item.listId);
          const target = cur
            ? Object.assign({}, cur, { tabs: (cur.tabs || []).slice() })
            : Object.assign({}, item.snapshot, { tabs: item.origTabs.filter((t) => !item.removed.some((r) => r.tab === t)) });
          for (const r of item.removed) {
            target.tabs.splice(Math.min(r.idx, target.tabs.length), 0, r.tab);
          }
          target.urls = target.tabs.map((tab) => tab.url);
          await dbPut(touch(target));
        }
      }
      await refreshTrash();
      toast(t('home.undone'), 'ok');
      refresh();
    };
    toast(trashedCount ? t('home.trashedEmpty') : t('home.batchDone', removed), 'ok', { action: t('home.undo'), duration: 5000, onAction: undo });
  }
  selected.clear();
  refresh().then(clearSelection);
}

async function batchReadLater() {
  const byList = await batchCollect();
  // P-110：整批一次 RPC，SW 内一次 withRlLock + Set 预去重，避免逐条全表读改写
  const batch = [];
  for (const [lid, idxs] of byList) {
    const l = getList(lid);
    if (!l) continue;
    for (const idx of idxs) {
      const tab = l.tabs[idx];
      if (!tab || !/^https?:/i.test(tab.url || '')) continue;
      batch.push({ url: tab.url, title: tab.title || tab.url });
    }
  }
  let added = 0, dup = 0;
  if (batch.length) {
    try {
      const r = unwrap(await sendMsg('readlater.addBatch', { items: batch }, { timeout: 90000 }));
      added = (r && r.added) || 0;
      dup = (r && r.duplicated) || 0;
    } catch { /* 批量失败在下方提示计数 */ }
  }
  toast(t('home.batchRlDone', added, dup), 'ok');
  clearSelection();
}

// ---------- 回收站/归档多选批量（B6） ----------
function paintTrashBatchBar() {
  const bar = $('#mx-trash-batchbar');
  if (!bar) return;
  bar.hidden = trashSel.size === 0;
  const label = $('#mx-trash-selcount');
  if (label) label.textContent = trashSel.size ? t('home.batchSelected', trashSel.size) : '';
}

async function batchRestoreTrash() {
  const picked = trashEntries.filter((e) => trashSel.has(String(e._id)));
  if (!picked.length) return;
  let n = 0;
  for (const entry of picked) {
    const d = entry.data || {};
    if (typeof d._id !== 'number') d._id = normalizeListId(d._id);  // 与单条还原同守卫：数字 _id 约束
    await dbPut(touch(d));
    await trashRemove(entry._id);
    await clearTombstone(String(entry._id));
    n++;
  }
  trashSel.clear();
  toast(t('home.batchDone', n), 'ok');
  await refreshTrash(); refresh();
}

// 批量彻底删除 + 撤销窗口（B28）：捕获条目与墓碑原值，撤销时精确还原
async function purgeTrashEntries(entries, { withUndo, msg }) {
  if (!entries.length) return;
  let prevTombs = {};
  await updateListTombstones((tombs) => {
    prevTombs = {};
    for (const e of entries) {
      const k = String(e._id);
      prevTombs[k] = Object.prototype.hasOwnProperty.call(tombs, k) ? tombs[k] : undefined;
      tombs[k] = Date.now();
    }
    return tombs;
  });
  for (const e of entries) await trashRemove(e._id);
  const undo = async () => {
    for (const e of entries) await trashPut(e);
    await updateListTombstones((cur) => {
      for (const [k, v] of Object.entries(prevTombs)) {
        if (v === undefined) delete cur[k];
        else cur[k] = v;
      }
      return cur;
    });
    toast(t('home.undoneDelete'), 'ok');
    await refreshTrash(); refresh();
  };
  if (withUndo) toast(msg(entries.length), 'ok', { action: t('home.undo'), duration: 6000, onAction: undo });
  else toast(msg(entries.length), 'ok');
}

async function batchPurgeTrash() {
  const picked = trashEntries.filter((e) => trashSel.has(String(e._id)));
  if (!picked.length) return;
  if (!(await confirmDialog(t('home.confirmPurgeSel', picked.length), { danger: true, okText: t('home.batchPurge') }))) return;
  await purgeTrashEntries(picked, { withUndo: true, msg: (n) => t('home.batchPurged', n) });
  trashSel.clear();
  await refreshTrash(); refresh();
}

function paintArchBatchBar() {
  // 清理失效键：清单可能已被删除或取消归档
  for (const id of [...archSel]) {
    const l = getList(id);
    if (!l || !l.archived) archSel.delete(id);
  }
  const box = $('#mx-arch-batch');
  if (!box) return;
  // 内联 display:flex 会覆盖 hidden 属性（与稍后读批量条同坑）：必须直接改内联 display
  box.hidden = archSel.size === 0;
  box.style.display = archSel.size ? 'flex' : 'none';
  const label = $('#mx-arch-selcount');
  if (label) label.textContent = archSel.size ? t('home.batchSelected', archSel.size) : '';
}

async function batchUnarchiveSel() {
  let n = 0;
  for (const id of [...archSel]) {
    const l = getList(id);
    if (!l || !l.archived) continue;
    l.archived = false;
    await dbPut(touch(l));
    n++;
  }
  archSel.clear();
  toast(n ? t('home.unarchivedN', n) : t('home.archivedNone'), n ? 'ok' : 'info');
  refresh();
}

// ---------- 跨清单重复检测与清理（B16） ----------
function computeDupReport() {
  const byUrl = new Map();
  for (const l of lists) {
    if (l.archived) continue;
    (l.tabs || []).forEach((t2) => {
      if (!/^https?:/i.test(t2.url || '')) return;
      if (!byUrl.has(t2.url)) byUrl.set(t2.url, []);
      byUrl.get(t2.url).push({ listId: String(l._id), listTitle: l.title || t('home.title.unnamed'), time: l.time || 0, title: t2.title || t2.url });
    });
  }
  const groups = [];
  for (const [url, occ] of byUrl) if (occ.length > 1) groups.push({ url, occ });
  groups.sort((a, b) => b.occ.length - a.occ.length);
  return groups;
}

// URL 语义应用（不依赖扫描时的索引，行删除后仍安全）；返回移除数
async function dedupeApply(group, keepFirst) {
  const occ = group.occ.slice().sort((a, b) => a.time - b.time);
  const keeperListId = keepFirst ? occ[0].listId : null;
  const touched = new Set();
  let removed = 0;
  for (const lid of new Set(group.occ.map((o) => o.listId))) {
    const l = getList(lid);
    if (!l) continue;
    const isKeeper = keeperListId !== null && lid === keeperListId;
    let kept = false;
    const before = (l.tabs || []).length;
    l.tabs = (l.tabs || []).filter((t2) => {
      if (t2.url !== group.url) return true;
      if (isKeeper && !kept) { kept = true; return true; }
      return false;
    });
    if (l.tabs.length !== before) {
      removed += before - l.tabs.length;
      l.urls = l.tabs.map((t2) => t2.url);
      touched.add(String(lid));
    }
  }
  if (removed) {
    for (const lid of touched) { const l = getList(lid); if (l) await dbPut(touch(l)); }
  }
  return { removed, touched: [...touched] };
}

async function dedupeOne(group, keepFirst) {
  const r = await dedupeApply(group, keepFirst);
  if (r.removed) toast(t('home.dedupApplied', r.removed), 'ok');
  dupReport = computeDupReport();
  if (!dupReport.length) dupReport = null;
  await refresh();
}

async function dedupeAllKeepEarliest() {
  const groups = dupReport || [];
  let total = 0;
  for (const g of groups) {
    const r = await dedupeApply(g, true);
    total += r.removed;
  }
  dupReport = null;
  toast(total ? t('home.dedupApplied', total) : t('home.dupNone'), total ? 'ok' : 'info');
  await refresh();
}

// ---------- 清单标签管理器（B17） ----------
function computeTagStats() {
  const counts = new Map();
  for (const l of lists) {
    for (const tg of (l.tags || [])) counts.set(tg, (counts.get(tg) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

async function tagRename(oldTag) {
  const vals = await promptDialog(t('home.tagNewName'), [{ label: oldTag }], { okText: t('common.ok') });
  if (!vals || !vals[0] || !vals[0].trim()) return;
  const newTag = vals[0].trim();
  if (newTag === oldTag) return;
  let n = 0;
  for (const l of lists) {
    const tags = l.tags || [];
    if (!tags.includes(oldTag)) continue;
    l.tags = tags.map((x) => (x === oldTag ? newTag : x));
    await dbPut(touch(l));
    n++;
  }
  toast(n ? t('home.tagRenamed', n) : t('home.dupNone'), n ? 'ok' : 'info');
  await refresh();
}

async function tagDelete(tag) {
  if (!(await confirmDialog(t('home.tagConfirmDelete', tag), { danger: true, okText: t('home.tagDelete') }))) return;
  let n = 0;
  for (const l of lists) {
    const tags = l.tags || [];
    if (!tags.includes(tag)) continue;
    l.tags = tags.filter((x) => x !== tag);
    await dbPut(touch(l));
    n++;
  }
  toast(t('home.tagDeleted', n), 'ok');
  await refresh();
}

async function batchTrashSelLists() {
  const picked = [...archSel].map((id) => getList(id)).filter((l) => l && l.archived);
  if (!picked.length) return;
  if (!(await confirmDialog(t('home.confirmTrashSel', picked.length), { danger: true, okText: t('home.menu.trash') }))) return;
  // 语义与单条 trashList 一致（入回收站 + 墓碑 + 主库删除），仅省去逐条 toast
  for (const l of picked) {
    await trashPut({ _id: String(l._id), data: l, trashedAt: now() });
    await recordTombstones([String(l._id)]);
    await dbDelete(l._id);
  }
  await refreshTrash();
  archSel.clear();
  toast(t('home.batchTrashed', picked.length), 'ok');
  refresh();
}

async function main() {
  const root = document.getElementById('root');
  homeMountEpoch = routeEpoch.value;
  document.title = 'Moox';
  await migrateIds();
  settings = await getSettings();
  // listHoverBar 接入（产品审查 P1-4：此前为死设置，切「停用」无效果）
  document.body.classList.toggle('no-hoverops', settings.listHoverBar === 'off');
  try { collapsed = (await chrome.storage.local.get({ mxSideNavCollapsed: false })).mxSideNavCollapsed === true; } catch { /* 忽略 */ }
  try {
    const saved = sessionStorage.getItem('mxCurrentView');
    if (saved && ['all', 'named', 'starred', 'archived', 'trash'].includes(saved)) view = saved;
  } catch { /* 忽略 */ }

  // omnibox 打开 moox.html?q=关键词：首渲染前预置过滤词（消息路径见上方全局守卫块）
  try {
    const q = new URLSearchParams(location.search).get('q');
    if (q && q.trim()) keyword = q.trim();
  } catch { /* 忽略 */ }

  // 工具栏：搜索 + 统计
  const search = el('input', { class: 'mx-search', id: 'mx-search', type: 'search', placeholder: t('home.searchPh'), 'aria-label': t('home.searchPh'), 'aria-keyshortcuts': 'Slash' });
  search.value = keyword;
  // 搜索防抖：大库下每键全量过滤会卡输入，停顿 120ms 再过滤；值未变时不重绘
  search.addEventListener('input', () => {
    const val = search.value.trim();
    if (val === keyword) return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { keyword = val; renderContent(); }, 120);
  });

  // 全局键位 / 空白点击收起菜单 / omnibox 消息只注册一次
  // （main 会因登出/登录重入，重复注册会累积 document 级监听器）
  if (!homeGlobalsBound) {
    homeGlobalsBound = true;
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      const editing = tag === 'input' || tag === 'textarea' || (e.target && e.target.isContentEditable);
      if (e.key === '/' && !editing) { e.preventDefault(); const s = $('#mx-search'); if (s) { s.focus(); s.select(); } }
      else if (e.key === 'Escape') {
        if (e.target && e.target.id === 'mx-search' && e.target.value) applySearch('');
        $$('.mx-moremenu.open').forEach((m) => m.classList.remove('open'));
        closeRowMenus();
        if (!editing) { kbIdx = -1; paintKbFocus(); }
      }
      else if (!editing && (e.key === 'j' || e.key === 'ArrowDown' || e.key === 'k' || e.key === 'ArrowUp')) {
        const rows = $$('.mx-content .mx-tabrow');
        if (!rows.length) return;
        e.preventDefault();
        if (e.key === 'j' || e.key === 'ArrowDown') kbIdx = Math.min(kbIdx + 1, rows.length - 1);
        else kbIdx = kbIdx <= 0 ? 0 : kbIdx - 1;
        paintKbFocus();
      }
      else if (!editing && (e.key === 'x' || e.key === 'o')) {
        const info = kbRowInfo();
        if (!info) return;
        e.preventDefault();
        const row = $('.mx-tabrow.kb-focus');
        if (e.key === 'x') {
          const p = row.querySelector('.mx-pick');
          if (p) p.click();
        } else {
          const a = row.querySelector('.mx-tablink');
          if (a) a.click();
        }
      }
      else if (!editing && (e.key === 'Delete' || e.key === 'Backspace')) {
        const info = kbRowInfo();
        if (info) { e.preventDefault(); removeTab(info.list._id, info.idx); }
      }
      else if (!editing && e.key === '?') { e.preventDefault(); showKbHelp(); }
    });
    // 点击空白处收起 More 菜单 / 行右键菜单（Bug2）
    document.addEventListener('click', (e) => {
      if (!e.target.closest || !e.target.closest('.mx-moremenu, .mx-actions')) {
        $$('.mx-moremenu.open').forEach((m) => m.classList.remove('open'));
      }
      if (!e.target.closest || !e.target.closest('.mx-rowmenu')) closeRowMenus();
    });
    // omnibox 回跳（v4.3 重写曾丢失，地址栏 11+关键词 回车后不过滤）：
    // 无既有主页时 SW 打开 moox.html?q=关键词（下方 ?q= 解析承接）；
    // 有主页时 SW 发 mx-omnibox-search 消息（这里承接）
    try {
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg && msg.type === 'mx-omnibox-search') applySearch(String(msg.data || '').trim());
      });
    } catch { /* 忽略 */ }
    // SW 侧数据变更广播（右键菜单/快捷键收纳、同步 pull 等 IndexedDB 写入无变更事件）
    // → 主页实时刷新；SW 连续多笔写入只做一次重绘
    try {
      let dataChangedTimer = 0;
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg && msg.type === 'mx-data-changed' && msg.data === 'lists') {
          clearTimeout(dataChangedTimer);
          dataChangedTimer = setTimeout(() => refresh(), 200);
        }
      });
    } catch { /* 忽略 */ }
    // 设置变更（其他窗口/设置页保存）→ 刷新模块级 settings 快照，
    // 恢复行为/URL 展示等读取方不再用到过期值（不重绘，下轮 refresh 自然生效）
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.settings) {
          getSettings().then((s) => { settings = s; }).catch(() => { /* 忽略 */ });
        }
      });
    } catch { /* 忽略 */ }
  }

  const dupBtn = el('button', {
    class: 'kt-btn', type: 'button', title: t('home.dupScanTitle'), 'aria-label': t('home.dupScanTitle'),
    onclick: () => {
      dupReport = computeDupReport();
      if (!dupReport.length) { dupReport = null; toast(t('home.dupNone'), 'info'); }
      refresh();
    },
  }, '🔁 ' + t('home.dupBtn'));
  const tagBtn = el('button', {
    class: 'kt-btn', type: 'button', title: t('home.tagMgrBtn'), 'aria-label': t('home.tagMgrBtn'),
    onclick: () => { tagMgrOpen = !tagMgrOpen; refresh(); },
  }, '🏷 ' + t('home.tagBtn'));
  const toolbar = el('div', { class: 'mx-toolbar' },
    search,
    dupBtn,
    tagBtn,
    el('span', { class: 'mx-match' }),
    el('span', { class: 'mx-totalbar' }, t('home.totalPre'), el('span', { class: 'count' }, '0'), t('home.totalPost')));

  // 多选批量条（选中行 > 0 时出现）
  const batchBar = el('div', { class: 'mx-batchbar', id: 'mx-batchbar', hidden: true },
    el('span', { id: 'mx-batch-count' }),
    el('span', { class: 'mx-batch-actions hidden', id: 'mx-batch-actions' },
      el('select', { class: 'mx-select', id: 'mx-batch-target' }),
      el('button', { class: 'kt-btn', type: 'button', onclick: () => batchMove($('#mx-batch-target').value) }, t('home.batchMove')),
      el('button', { class: 'kt-btn danger', type: 'button', onclick: () => batchRemove() }, t('home.batchRemove')),
      el('button', { class: 'kt-btn', type: 'button', onclick: () => batchReadLater() }, t('home.batchRl'))),
    el('button', { class: 'kt-btn', type: 'button', onclick: () => clearSelection() }, t('home.batchClear')));

  const treeAside = el('aside', { class: 'mx-tree' });
  const layout = el('div', { class: 'mx-layout' },
    buildSidenav(),
    el('main', { class: 'mx-content', id: 'main' }),
    settings.showTree === 'reject' ? null : treeAside);

  if (homeMountEpoch !== routeEpoch.value) return;   // 路由已切走：晚到主页不得清空覆盖新路由视图
  root.innerHTML = '';
  root.append(
    renderHeader('notes', () => main().then(() => {})),
    el('div', { class: 'mx-home' }, toolbar, batchBar, layout),
    el('footer', { class: 'kt-footer' },
      el('div', { class: 'inner' }, t('footer.home', new Date().getFullYear()))));

  applyThemeV2(settings.mxTheme);
  await refresh();
  // 隐身模式未授权提示（与背景页 stashIncognitoHintIfNeeded 配对）：60 秒内的新标记 → 一次性 toast
  try {
    const { mxIncognitoHint } = await chrome.storage.local.get({ mxIncognitoHint: 0 });
    if (mxIncognitoHint && Date.now() - mxIncognitoHint < 60000) {
      toast(t('home.incognitoHint'), 'info');
      await chrome.storage.local.remove('mxIncognitoHint');
    }
  } catch { /* 忽略 */ }

  // 服务端实时同步通知（B5）：远程账号 + 自动同步开启时 SSE 在线，云端变化秒级拉取跟随
  watchRemoteSync();

  // 原版渲染器已移除，无需主题再断言；主题由 theme-boot + 此处共同保证
}
// 自启动已移除（B26 SPA）：由 js/app.js 路由统一 import + 调用 main() 并兜底错误

export { main };   // B26 SPA：由 js/app.js 路由调用
