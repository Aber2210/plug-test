// 稍后读管理界面：筛选/搜索/已读切换/删除/AI 总结单条/AI 整理全部
import { el, applyThemeV2, toast, unwrap, sendMsg, fmtTime, favicon, renderHeader, confirmDialog, promptDialog, t, buildMenuButton,
         stripMarkdown, copyText, exportMarkdownAsPdf } from './ui.js';
import { groupReaderBlocks } from './reader-blocks.js';
import { renderMarkdown } from './md.js';
import { highlightCodeBlocks } from './highlight.js';
import { extractReaderRich, extractReaderMeta } from './reader-engine.js';
import { richFromHtml } from './ai.js';
import { getSettings, saveSettings, watchRemoteSync, exportReadLaterMarkdown, exportReadLaterCsv, storageGet, storageSet } from './common.js';
import { createSummaryBlock } from '../shared/views/readlater/summary.js';
import { createItemNode } from '../shared/views/readlater/item.js';
import { RL_ICONS, createIconButton } from '../shared/views/readlater/icons.js';
import { filterItems, computeReorder, orderMap } from '../shared/views/readlater/logic.js';

let items = [];
let keyword = '';
let filter = 'all'; // all | unread | read
let suppressReloadUntil = 0;   // 本页自身写入后，短暂忽略 SW 广播，避免自己触发整表重建
let groupFilter = '';            // '' = 全部；'__none' = 未分组；其它 = 分组 id
let rlGroups = [];               // [{ id, name, order }]，随设置同步
let tagFilter = ''; // '' = 全部；否则按该标签筛选（B5 标签筛选视图）
let rlShowAll = false; // 长列表渲染上限（RL_ROW_CAP）：true = 已点「显示全部」
let rlSel = new Set(); // 多选批量（B7）：键 = 条目 id；render 时清理失效键
let rlRenderSeq = 0;   // 渲染令牌（阶段 C 分块挂载防竞态）：新一轮 render 递增，旧轮次 chunk 自动作废
let ent = null;        // 订阅权益内容（远程账号才有）
let acctMode = 'none'; // none | local | remote —— 高阶功能门控依据（v4.14.0）
async function loadEntitlements() {
  ent = null; acctMode = 'none';
  try { const s = unwrap(await sendMsg('auth.session')); if (s) acctMode = s.mode || 'none'; } catch { /* 未登录 */ }
  if (acctMode === 'remote') {
    try { ent = (unwrap(await sendMsg('auth.usage')).subscription) || null; } catch { /* 用量拉取失败按无权益 */ }
  }
}
// 高阶功能门控（P0-1 重写）：登录远程账号 + 权益位开启才可用；本地/未登录显示锁定态
// （可见但锁定的行业惯例），点击引导去账号页——不再「点了才报错」的裸奔付费墙
const featOn = (k) => acctMode === 'remote' && (!ent || !ent.features || ent.features[k] !== false);
const featLockHint = () => (acctMode === 'remote' ? t('rl.gateUpgrade') : t('rl.gateLogin'));
const goAccount = () => { toast(featLockHint(), 'info'); location.hash = '#/account'; };
const lockedMenuItem = (label) => ({ label: '🔒 ' + label, title: featLockHint(), onclick: goAccount });
let kbIdx = -1;        // B22：键盘导航当前行（#rl-list 可见序）
let rlKbdBound = false;
let rlShowUrl = true; // 是否显示 URL 行（main() 读一次设置，避免每条目重复读+解密）

const filterLabel = () => ({ all: t('rl.filter.all'), unread: t('rl.filter.unread'), read: t('rl.filter.read') });

async function reload() {
  items = unwrap(await sendMsg('readlater.list')) || [];
  // 归一化（2026-11-25 分组）：老条目没有 groupId/order —— 视为未分组、无显式序，
  // 不写回存储（避免一次无意义的全量更新与同步风暴）
  for (const it of items) {
    if (typeof it.groupId !== 'string') it.groupId = '';
    if (it.order !== undefined && !Number.isFinite(Number(it.order))) delete it.order;
  }
  try { rlGroups = (await getSettings()).rlGroups || []; } catch { rlGroups = rlGroups || []; }
  render();
}

// SW 侧变更广播（网页右键加入稍后读 / 自动 AI 总结 / 同步 pull）→ 本页实时跟随
try {
  let dataChangedTimer = 0;
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'mx-data-changed' && msg.data === 'readlater') {
      if (Date.now() < suppressReloadUntil) return;   // 自己刚写的数据，本地已就地更新
      clearTimeout(dataChangedTimer);
      dataChangedTimer = setTimeout(() => reload(), 200);
    }
  });
} catch { /* 忽略 */ }

async function editItem(item) {
  const vals = await promptDialog(t('rl.editTitle', (item.title || item.url).slice(0, 60)), [
    { label: t('rl.noteLabel'), type: 'text', value: item.note || '' },
    { label: t('rl.tagsLabel'), type: 'text', value: (item.tags || []).join(', ') },
  ], { okText: t('common.ok') });
  if (!vals) return;
  try {
    items = unwrap(await sendMsg('readlater.update', {
      id: item.id,
      note: vals[0],
      tags: vals[1] ? vals[1].split(/[,，、]/).map((x) => x.trim()).filter(Boolean) : [],
    }));
    render();
    toast(t('rl.saved'), 'ok');
  } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
}

async function itemNode(item) {
  // 行渲染移到 shared/views/readlater/item.js（P2-3）：这里只负责装配上下文与回调
  return createItemNode(item, {
    ui: { el, t, favicon, rlIconBtn, buildMenuButton, confirmDialog, toast, fmtTime },
    summary: {
      createSummaryBlock,
      deps: { el, t, renderMarkdown, rlIconBtn, copyText, stripMarkdown, exportMarkdownAsPdf, toast },
    },
    state: { groups: rlGroups, selected: rlSel, showUrl: rlShowUrl, featOn },
    actions: {
      open: (it) => openReader(it),
      toggleRead: (it, v) => toggleRead(it, v),
      edit: (it) => editItem(it),
      remove: async (it) => {
        if (!(await confirmDialog(t('rl.confirmRemove', it.title || it.url), { danger: true, okText: t('rl.delete') }))) return;
        act('readlater.remove', { id: it.id }, t('rl.deleted'));
      },
      summarize: async (it, btn) => {
        btn.disabled = true; btn.classList.add('busy');
        try { unwrap(await sendMsg('ai.summarizeReadLater', { id: it.id })); await reload(); toast(t('rl.aiDone'), 'ok'); }
        catch (err) { toast(t('rl.aiFail', err.message), 'error'); btn.disabled = false; btn.classList.remove('busy'); }
      },
      ask: (it) => { import('./rl-assistant.js').then((m) => m.openAssistantWithItem(it)).catch(() => {}); },
      select: (it, checked) => { if (checked) rlSel.add(it.id); else rlSel.delete(it.id); paintRlBatchBar(); },
      moveGroup: (it, gid) => {
        const nm = gid ? (rlGroups.find((g) => g.id === gid)?.name || '') : t('rl.groupNone');
        act('readlater.update', { id: it.id, groupId: gid }, t('rl.groupMoved', nm));
      },
      exportAs: (it, fmt) => {
        const safe = (it.title || 'item').replace(/[\/:*?"<>|]/g, '_').slice(0, 40);
        if (fmt === 'csv') saveTextFile(`moox-${safe}.csv`, exportReadLaterCsv([it]), 'text/csv;charset=utf-8');
        else saveTextFile(`moox-${safe}.md`, exportReadLaterMarkdown([it]), 'text/markdown;charset=utf-8');
      },
      openOriginal: (it) => { try { chrome.tabs.create({ url: it.url, active: true }); } catch { /* 忽略 */ } },
      send: (it, target) => (target === 'notion' ? sendToNotion(it) : sendToObsidian(it)),
      locked: (label) => lockedMenuItem(label),
    },
  });
}

// ---- 阅读视图（v4.15.0；全文阅读是稍后读品类 table stakes）----
// 标题点击打开页内全文阅读：SW 抓取正文（段落化）、自动标记已读、可打开原页/切换已读态。
// 阅读位置记忆（2026-11-16）：滚动进度按条目落 storage.local（上限 500 条按 ts 逐出），
// 重开自动回到上次位置（rightread/Pocket 惯例）；长文（≥3 个 h2/h3）出「目录」侧栏。
const RL_PROGRESS_KEY = 'mxRlProgress';
const rlProgressGet = async (id) => {
  const obj = await storageGet({ [RL_PROGRESS_KEY]: {} });
  return (obj[RL_PROGRESS_KEY] || {})[id] || null;
};
const rlProgressSet = async (id, pct) => {
  const obj = await storageGet({ [RL_PROGRESS_KEY]: {} });
  const map = obj[RL_PROGRESS_KEY] || {};
  map[id] = { pct, ts: Date.now() };
  const entries = Object.entries(map).sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
  if (entries.length > 500) for (const [k] of entries.slice(500)) delete map[k];
  await storageSet({ [RL_PROGRESS_KEY]: map });
};

async function openReader(item) {
  document.querySelectorAll('.mx-reader').forEach((e) => e.remove());
  const body = el('div', { class: 'mx-reader-body' }, el('div', { class: 'kt-hint' }, t('rl.readerLoading')));
  const askBtn = el('button', { class: 'kt-btn', type: 'button', title: t('rl.rowAskTitle'), onclick: () => {
    // W2 悬浮助手：锚定本文打开（正文异步注入面板上下文）
    import('./rl-assistant.js').then((m) => m.openAssistantWithItem(item)).catch(() => {});
  } }, `✨ ${t('rl.rowAsk')}`);
  const openBtn = el('button', { class: 'kt-btn', type: 'button', onclick: () => {
    try { chrome.tabs.create({ url: item.url, active: true }); } catch { /* 忽略 */ }
  } }, t('rl.readerOpenOriginal'));
  const markBtn = el('button', { class: 'kt-btn', type: 'button', onclick: (e) => {
    const btn = e.currentTarget;
    const toRead = item.readAt > 0 ? false : true;
    act('readlater.markRead', { id: item.id, read: toRead }, toRead ? t('rl.markedRead') : t('rl.markedUnread'));
    item.readAt = toRead ? (item.readAt || Date.now()) : 0;
    btn.textContent = toRead ? t('rl.markUnread') : t('rl.markRead');
  } }, item.readAt > 0 ? t('rl.markUnread') : t('rl.markRead'));
  // 顺序（用户 2026-11-25 指定）：目录（有目录时才插入，置首）→ 问AI → 打开原网页 → 标为未读 → 关闭阅读 → 模式切换
  const opsRow = el('div', { class: 'mx-reader-ops' }, askBtn, openBtn, markBtn);
  const closeBtn = el('button', { class: 'kt-btn', type: 'button', onclick: () => close() }, t('rl.readerClose'));
  // 配色开关放在关闭按钮之前（必须在 closeBtn 定义之后插入，否则 TDZ 报错）
  const themeBtn = el('button', { class: 'kt-btn', type: 'button', title: t('rl.readerThemeTitle') }, '🌗');
  themeBtn.addEventListener('click', async () => {
    const next = overlay.classList.contains('mx-reader-light') ? 'dark' : 'light';
    overlay.classList.remove('mx-reader-light', 'mx-reader-dark');
    overlay.classList.add('mx-reader-' + next);
    try { await saveSettings({ readerTheme: next }); } catch { /* 存不下不影响本次阅读 */ }
  });
  opsRow.appendChild(closeBtn);
  opsRow.appendChild(themeBtn);   // 模式切换固定在最右
  // 这里不能引用 main() 里的局部 settings（模块级没有该变量）；单独读一次，代价可忽略
  let savedTheme = '';
  try { savedTheme = (await getSettings()).readerTheme || ''; } catch { /* 读不到用系统偏好 */ }
  const autoDark = !savedTheme && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const overlay = el('div', { class: 'mx-reader ' + (savedTheme === 'light' ? 'mx-reader-light' : (savedTheme === 'dark' || autoDark ? 'mx-reader-dark' : 'mx-reader-light')) },
    // 迭代四修复：标题为空/与 URL 相同时不再出现「URL 残留行」（此前 title 回退 URL + url 行 = 同址两行）
    el('div', { class: 'mx-reader-head' },
      el('div', { class: 'mx-reader-title' }, item.title || item.url),
      (item.title && item.title !== item.url) ? el('div', { class: 'mx-reader-url' }, item.url) : null,
      opsRow),
    body);
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  // 滚动进度记录（节流 600ms；overlay 为滚动容器，元素移除时监听随之消亡）
  let _progTimer = null;
  overlay.addEventListener('scroll', () => {
    if (_progTimer) return;
    _progTimer = setTimeout(() => {
      _progTimer = null;
      const max = overlay.scrollHeight - overlay.clientHeight;
      if (max > 200) rlProgressSet(item.id, Math.min(1, overlay.scrollTop / max)).catch(() => { /* 失败忽略 */ });
    }, 600);
  }, { passive: true });
  // 打开即计为已读（Instapaper/Pocket 惯例）
  if (!(item.readAt > 0)) {
    try {
      items = unwrap(await sendMsg('readlater.markRead', { id: item.id, read: true })) || items;
      item.readAt = Date.now();
      render();
    } catch { /* 标记失败不阻塞阅读 */ }
  }
  try {
    const r = unwrap(await sendMsg('readlater.reader', { url: item.url, id: item.id }, { timeout: 45000 }));
    body.innerHTML = '';
    let payload = r;
    let meta = r && r.meta;
    if (r && r.raw) {
      // v5.2 架构：权威提取在页面侧 DOM 引擎（DOMParser 全解析 + 打分选区 + 白名单重建）；
      // 引擎异常回落正则 richFromHtml。产物回填缓存（raw 通道的缓存职责随提取上移）。
      try { payload = extractReaderRich(r.raw, item.url); }
      catch { payload = richFromHtml(r.raw, item.url); }
      meta = payload.meta;
      sendMsg('rl.cachePut', { id: item.id, url: item.url, payload: { html: payload.html, text: payload.text, meta: payload.meta } }).catch(() => {});
    } else if (r && r.html && !r.meta) {
      try { meta = extractReaderMeta(r.html, item.url); } catch { /* 元数据提取失败不影响正文 */ }
    }
    if (payload && payload.html) {
      // v5 富文本：白名单净化 HTML 直渲染 + 代码块语法高亮。净化产物无活脚本，innerHTML 安全。
      body.innerHTML = payload.html;
      groupReaderBlocks(body);
      // 非文章页（列表/首页/导航集合）→ 明确提示，而不是把导航当正文展示（实测 datalearner 首页）
      try {
        const links = body.querySelectorAll('a').length;
        const paras = body.querySelectorAll('p').length;
        const textLen = (body.textContent || '').trim().length;
        // 站点根路径（或极浅路径）+ 链接很多 = 索引页/首页：比"链接数 vs 段落数"更稳定
        let isRoot = false;
        try {
          const u = new URL(item.url);
          isRoot = (u.pathname === '/' || u.pathname.split('/').filter(Boolean).length === 0);
        } catch { /* 非法 URL 跳过 */ }
        const looksIndex = (isRoot && links > 20) || (paras > 0 && links >= paras * 2 && textLen < 3000);
        if (looksIndex) {
          // 用户反馈（2026-11-25）：这类页面提取出来的几行从中间开始、语义残缺，
          // 与其展示半截正文，不如只给结论 + 原页入口。
          // 顶部 ops 行已有「打开原页」，这里不再重复放第二个入口
          body.innerHTML = '';
          body.append(el('div', { class: 'mx-reader-degraded' }, t('rl.readerNotArticle')));
          return;
        }
      } catch { /* 判定失败不影响阅读 */ }
      highlightCodeBlocks(body);
      // v5.2：作者·日期元数据行（JSON-LD / og: 提取）
      const metaLine = [meta && meta.byline, meta && meta.date].filter(Boolean).join(' · ');
      if (metaLine) body.insertBefore(el('div', { class: 'mx-reader-meta' }, metaLine), body.firstChild);
      // 阅读位置恢复（重开回到上次位置；延迟等图片/高亮布局稳定）
      try {
        const prog = await rlProgressGet(item.id);
        if (prog && prog.pct > 0.02 && prog.pct < 0.98) {
          setTimeout(() => { overlay.scrollTop = prog.pct * (overlay.scrollHeight - overlay.clientHeight); }, 80);
        }
      } catch { /* 位置读取失败忽略 */ }
      // 长文目录（≥3 个 h2/h3）：ops 行插「目录」按钮 + 左侧滑出面板，滚动高亮当前节
      const heads = Array.from(body.querySelectorAll('h2, h3'));
      if (heads.length >= 3) {
        const tocPanel = el('div', { class: 'mx-reader-toc hidden' },
          heads.map((h, i) => {
            const a = el('a', { class: 'toc-item lv' + h.tagName.toLowerCase() }, h.textContent || '');
            a.addEventListener('click', () => { h.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
            return a;
          }));
        overlay.appendChild(tocPanel);
        const tocBtn = el('button', { class: 'kt-btn', type: 'button', onclick: () => tocPanel.classList.toggle('hidden') }, t('rl.readerToc'));
        opsRow.prepend(tocBtn);   // 目录固定在最左
        const markActive = () => {
          const top = overlay.scrollTop + 140;
          let cur = 0;
          heads.forEach((h, i) => { if (h.offsetTop <= top) cur = i; });
          Array.from(tocPanel.children).forEach((a, i) => a.classList.toggle('on', i === cur));
        };
        overlay.addEventListener('scroll', markActive, { passive: true });
        markActive();
      }
      // B1：SPA 加载壳降级提示（静态抓取对 JS 渲染页是盲区）——内容仍展示，顶部出提示条
      if (payload.degraded || r.degraded) body.insertBefore(el('div', { class: 'mx-reader-degraded' }, t('rl.readerDegraded')), body.firstChild);
    } else {
      // 兜底：纯文本段落模式（rich 通道异常/旧版 SW）
      const paras = String((r && r.text) || '').split('\n\n').filter(Boolean);
      if (!paras.length) { body.appendChild(el('div', { class: 'kt-hint' }, t('rl.readerEmpty'))); return; }
      for (const p of paras) body.appendChild(p.startsWith('\t') ? el('pre', { class: 'mx-reader-code' }, p.replace(/^\t/, '')) : el('p', {}, p));
      if (r && r.degraded) body.insertBefore(el('div', { class: 'mx-reader-degraded' }, t('rl.readerDegraded')), body.firstChild);
    }
  } catch (e) {
    body.innerHTML = '';
    body.appendChild(el('div', { class: 'kt-hint' }, t('rl.readerEmpty') + '（' + e.message + '）'));
  }
}

// ---- 高阶集成（旗舰版；Obsidian URI 无需配置；Notion BYO Token） ----
function itemDigest(item) {
  return [item.title || item.url, item.url, item.note ? ('\n> ' + item.note) : '',
    item.aiSummary ? ('\n## ' + t('rl.aiSummary') + '\n' + item.aiSummary) : ''].filter(Boolean).join('\n');
}
function sendToObsidian(item) {
  const u = 'obsidian://new?title=' + encodeURIComponent(item.title || item.url) +
    '&content=' + encodeURIComponent(itemDigest(item));
  try { chrome.tabs.create({ url: u }); } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
}
async function sendToNotion(item) {
  const st = await getSettings();
  if (!st.notionToken || !st.notionDatabase) { toast(t('rl.notionNeedConfig'), 'info'); return; }
  try {
    const res = await fetch('https://api.notion.com/v1/pages', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + st.notionToken, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parent: { database_id: st.notionDatabase },
        properties: { title: { title: [{ text: { content: item.title || item.url } }] } },
        children: [{
          object: 'block', type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', text: { content: itemDigest(item).slice(0, 1900) } }] },
        }],
      }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.message || ('HTTP ' + res.status));
    toast(t('rl.notionSent'), 'ok');
  } catch (e) { toast(t('rl.notionFail', e.message), 'error'); }
}

async function act(type, data, okMsg) {
  try {
    const r = await sendMsg(type, data);
    items = unwrap(r) || items;
    render();
    if (okMsg) toast(okMsg, 'ok');
  } catch (e) { toast(t('common.opFailed', e.message), 'error');
  }
}

// 当前筛选视图条目（render 的展示集，也是 W3 悬浮助手「问本列表」的上下文源）
function filteredItems() {
  return filterItems(items, {
    keyword, filter, tagFilter, groupFilter,
    groupScope: (id) => groupWithDescendants(id),
  });
}

async function render() {
  const list = document.getElementById('rl-list');
  if (!list) return;
  // 重建前记住"当前焦点在哪一条的勾选框"：重建后恢复，避免焦点跳回列表首位
  const focusRow = (() => {
    const a = document.activeElement;
    if (!a || !a.classList || !a.classList.contains('rl-pick')) return '';
    const li = a.closest('.kt-item');
    return li ? li.getAttribute('data-id') || '' : '';
  })();
  list.innerHTML = '';
  for (const k of [...rlSel]) if (!items.some((x) => x.id === k)) rlSel.delete(k);
  paintRlBatchBar();
  renderGroups();
  renderTagChips();
  bindRlDrag();
  let shown = filteredItems();
  const done = items.filter((x) => x.readAt > 0).length;
  const today0 = new Date(); today0.setHours(0, 0, 0, 0);
  const todayN = items.filter((x) => (x.addedAt || 0) >= today0.getTime()).length;
  document.getElementById('rl-count').textContent = t('rl.count', items.length, items.length - done, done)
    + (todayN ? ' ' + t('rl.today', todayN) : '');
  paintRlKbFocus();
  if (!shown.length) {
    list.appendChild(el('li', { class: 'kt-empty' },
      keyword || filter !== 'all' || tagFilter ? t('rl.noMatch') : t('rl.empty')));
    return;
  }
  // DocumentFragment 分块挂载（阶段 C）：100 行一次性 await 建节点会卡主线程——按帧分块
  // （每块 40 行，setTimeout 0 让出主线程），渲染令牌防竞态（连点筛选/展开时旧轮次作废）。
  // 渲染上限（与主页 ROW_CAP 同理，v4.16.1 待办 P2）：千条级筛选全量重挂会卡顿
  const RL_ROW_CAP = 100;
  const capped = !rlShowAll && shown.length > RL_ROW_CAP;
  const rows = capped ? shown.slice(0, RL_ROW_CAP) : shown;
  const myRender = ++rlRenderSeq;
  const CHUNK = 40;
  let idx = 0;
  const renderChunk = async () => {
    if (myRender !== rlRenderSeq) return;   // 新一轮渲染已启动：本轮作废
    const frag = document.createDocumentFragment();
    const end = Math.min(idx + CHUNK, rows.length);
    for (; idx < end; idx++) frag.appendChild(await itemNode(rows[idx]));
    list.appendChild(frag);
    if (idx < rows.length) { setTimeout(renderChunk, 0); return; }
    if (focusRow) {
      const again = list.querySelector(`.kt-item[data-id="${focusRow}"] .rl-pick`);
      if (again) again.focus({ preventScroll: true });
    }
    if (capped) {
      const more = el('li', { class: 'mx-empty-hint', style: 'text-align:center;cursor:pointer;padding:.8rem' },
        t('rl.showAll', shown.length));
      more.addEventListener('click', () => { rlShowAll = true; render(); });
      list.appendChild(more);
    }
    paintRlKbFocus();
  };
  renderChunk();
}

// 标签筛选 chips（B5）：从条目 tags 聚合（按出现次数排序），点击切换筛选；无标签整行隐藏
function renderTagChips() {
  const box = document.getElementById('rl-tags');
  if (!box) return;
  const counts = new Map();
  for (const x of items) for (const tg of (x.tags || [])) counts.set(tg, (counts.get(tg) || 0) + 1);
  const tags = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  box.innerHTML = '';
  if (!tags.length) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const mk = (label, value, count) => {
    const active = tagFilter === value;
    const b = el('button', { type: 'button' }, label + (count ? ` ×${count}` : ''));
    b.style.cssText = 'margin:0;padding:.15rem .7rem;border-radius:12px;border:1px solid var(--border-2nd);'
      + 'background:var(--bg-1st);color:var(--text-1st);cursor:pointer;font-size:.85rem'
      + (active ? ';border-color:var(--accent);color:var(--accent);font-weight:600' : ';opacity:.85');
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
    b.addEventListener('click', () => { tagFilter = active ? '' : value; rlShowAll = false; render(); });
    return b;
  };
  box.appendChild(mk(t('rl.filter.all'), '', 0));
  for (const [tg, n] of tags) box.appendChild(mk(`#${tg}`, tg, n));
}



// 模块级下载助手：itemNode 的行内「导出到」在 main() 之外，不能复用其中的局部 downloadText
function saveTextFile(name, text, type) {
  try {
    const blob = new Blob([text], { type: type || 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
}


// ---------- 行操作图标（2026-11-26 图标化） ----------
// 两个 AI 入口必须能区分：摘要=星形（一次性产出文本），问 AI=对话气泡（进入会话）。
// 图标按钮（实现移入 shared/views/readlater/icons.js）
const rlIconBtn = (name, label, onclick, cls = '') => createIconButton(el, name, label, onclick, cls);

// 标记已读/未读：成功后就地刷新该行（不 render → 勾选框不闪、滚动与焦点不跳）
async function toggleRead(item, read) {
  try {
    suppressReloadUntil = Date.now() + 1500;   // 同一次操作的回灌广播不回灌成重建
    const r = await sendMsg('readlater.markRead', { id: item.id, read });
    items = unwrap(r) || items;
    patchRowRead(item.id);
    toast(read ? t('rl.markedRead') : t('rl.markedUnread'), 'ok');
  } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
}

// 就地更新一行的已读态（只改徽章与标记按钮，不重建 DOM）
function patchRowRead(id) {
  const li = document.querySelector(`#rl-list .kt-item[data-id="${id}"]`);
  const it = items.find((x) => x.id === id);
  if (!li || !it) return;
  const read = it.readAt > 0;
  li.classList.toggle('read', read);
  const badge = li.querySelector('.kt-badge');
  if (badge) {
    badge.className = `kt-badge ${read ? 'done' : 'wait'}`;
    badge.textContent = read ? t('rl.read') : t('rl.unread');
  }
  const mark = li.querySelector('.rl-ib.rl-mark');
  if (mark) {
    const label = read ? t('rl.markUnread') : t('rl.markRead');
    mark.innerHTML = read ? RL_ICONS.markUnread : RL_ICONS.markRead;
    mark.setAttribute('aria-label', label);
    mark.setAttribute('data-tip', label);
    mark.classList.toggle('is-read', read);
  }
}

// ---------- 自定义分组 + 手动排序（2026-11-25） ----------
// 导出所选（2026-11-28）：自定义勾选导出，替代“只能全量导出”
function exportSelected() {
  const sel = items.filter((x) => rlSel.has(x.id));
  if (!sel.length) { toast(t('rl.noPending'), 'info'); return; }
  const parts = ['# ' + t('rl.exportSelDoc') + ' ' + new Date().toLocaleString(), ''];
  for (const it of sel) {
    parts.push('## ' + (it.title || it.url), it.url, '');
    if (Array.isArray(it.tags) && it.tags.length) parts.push('- ' + t('rl.tagsLabel') + ': ' + it.tags.join(', '));
    if (it.note) parts.push('- ' + t('rl.noteLabel') + ': ' + it.note);
    if ((Array.isArray(it.tags) && it.tags.length) || it.note) parts.push('');
    if (it.aiSummary) parts.push('### ' + t('rl.aiSummaryLabel'), it.aiSummary, '');
  }
  const stamp = new Date().toISOString().slice(0, 10);
  downloadText('moox-selected_' + stamp + '.md', parts.join('\n'), 'text/markdown;charset=utf-8');
}


// 批量改分组：按钮 + 下拉（未分组 / 各分组）
function movesMenu() {
  const wrap = el('span', { class: 'mx-menubtn' });
  const trig = rlIconBtn('move', t('rl.moveToGroup'), () => {}, 'mx-ib');
  const menu = el('div', { class: 'mx-menubtn-menu' });
  const pick = async (gid, name) => {
    if (!rlSel.size) { toast(t('rl.pickTitle'), 'info'); return; }
    try {
      await sendMsg('readlater.batch', { ids: [...rlSel], action: 'group', groupId: gid });
      rlSel.clear();
      await reload();
      toast(t('rl.groupMoved', name || t('rl.groupNone')), 'ok');
    } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
  };
  const mk = (label, gid) => {
    const b = el('button', { class: 'kt-btn', type: 'button' }, label);
    b.addEventListener('click', (e) => { e.stopPropagation(); menu.classList.remove('open'); pick(gid, label.replace(/^↩ |^→ /, '')); });
    return b;
  };
  const fill = () => {
    menu.innerHTML = '';
    menu.appendChild(mk('↩ ' + t('rl.groupNone'), ''));
    for (const g of rlGroups) menu.appendChild(mk('→ ' + g.name, g.id));
  };
  fill();
  trig.addEventListener('click', (e) => {
    e.stopPropagation();
    const was = menu.classList.contains('open');
    document.querySelectorAll('.mx-menubtn-menu.open').forEach((m) => m.classList.remove('open'));
    if (!was) { fill(); menu.classList.add('open'); }   // 每次打开重建：分组可能刚被新建/改名
  });
  wrap.append(trig, menu);
  return wrap;
}


const GROUP_NONE = '__none';
const groupName = (id) => (rlGroups.find((g) => g.id === id) || {}).name || '';

async function saveGroups(next) {
  rlGroups = next.slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  try { await saveSettings({ rlGroups }); } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
  render();
}

const GROUP_COLORS = ['#4c8bf5', '#30a46c', '#f5a524', '#e5484d', '#8e4ec6', '#00a2c7'];


// 分组名去重（忽略大小写与首尾空格；空名不算冲突）
function groupNameTaken(name, exceptId = '') {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return false;
  return rlGroups.some((g) => g.id !== exceptId && String(g.name || '').trim().toLowerCase() === key);
}

async function addGroup() {
  // promptDialog(message, fields[], opts) → string[]|null；传对象会直接抛异常（此前 ＋ 点了没反应）
  const res = await promptDialog(t('rl.groupNew'), [{ label: t('rl.groupNamePh'), placeholder: t('rl.groupNamePh') }]);
  const v = String((res && res[0]) || '').trim();
  if (!v) return;
  if (groupNameTaken(v)) { toast(t('rl.groupNameTaken', v), 'error'); return; }
  // 当前正筛选某个分组时，新建的是它的子分组（嵌套一层已足够；再深在芯片栏里也读不清）
  const parentId = (groupFilter && groupFilter !== GROUP_NONE) ? groupFilter : '';
  const gid = 'g' + Date.now().toString(36);
  await saveGroups([...rlGroups, {
    id: gid, name: v.slice(0, 24), order: rlGroups.length,
    parentId, color: GROUP_COLORS[rlGroups.length % GROUP_COLORS.length],
  }]);
  // 新建即选中：空分组在"隐藏空组"规则下默认不渲染，不选中就会像"建了没反应"
  groupFilter = gid;
  render();
}

// 取某分组及其所有后代 id（筛选父分组要包含子分组）
function groupWithDescendants(id, out = []) {
  out.push(id);
  for (const g of rlGroups) if (g.parentId === id) groupWithDescendants(g.id, out);
  return out;
}

async function renameGroup(g) {
  const res = await promptDialog(t('rl.groupRename'), [{ label: t('rl.groupNamePh'), value: g.name }]);
  const v = String((res && res[0]) || '').trim();
  if (!v) return;
  if (groupNameTaken(v, g.id)) { toast(t('rl.groupNameTaken', v), 'error'); return; }
  await saveGroups(rlGroups.map((x) => (x.id === g.id ? Object.assign({}, x, { name: v.slice(0, 24) }) : x)));
}

async function deleteGroup(g) {
  const n = items.filter((x) => x.groupId === g.id).length;
  if (!(await confirmDialog(t('rl.groupDeleteConfirm', g.name, n), { danger: true, okText: t('rl.groupDelete') }))) return;
  // A-112 / P-110：单次 RPC 在 SW withRlLock 内原子完成「直接条目 groupId 清空 + 子分组 parentId 上提到
  // g.parentId||'' + 删除该组记录 + 一次 saveSettings」，替代旧版逐条 readlater.update 的 N 次全表读写。
  const r = unwrap(await sendMsg('readlater.batch', { action: 'deleteGroup', groupId: g.id }, { timeout: 90000 }));
  if (r && Array.isArray(r.items)) items = r.items;
  if (r && Array.isArray(r.groups)) rlGroups = r.groups.slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  else rlGroups = rlGroups.filter((x) => x.id !== g.id);
  if (groupFilter === g.id || (groupFilter && groupFilter !== GROUP_NONE && !rlGroups.some((x) => x.id === groupFilter))) groupFilter = '';
  render();
}


// 分组右键菜单：跟随光标的小浮层（改名/删除）
function openGroupMenu(x, y, g) {
  document.querySelectorAll('.rl-gmenu').forEach((n) => n.remove());
  const box = el('div', { class: 'rl-gmenu' },
    el('button', { type: 'button', onclick: () => { box.remove(); renameGroup(g); } }, t('rl.groupRename')),
    el('button', { type: 'button', onclick: () => { box.remove(); cycleGroupColor(g); } }, t('rl.groupColor')),
    el('button', { type: 'button', class: 'danger', onclick: () => { box.remove(); deleteGroup(g); } }, t('rl.groupDelete')));
  box.style.left = Math.min(x, window.innerWidth - 140) + 'px';
  box.style.top = (y + 4) + 'px';
  document.body.appendChild(box);
  setTimeout(() => {
    const off = (ev) => { if (!box.contains(ev.target)) { box.remove(); document.removeEventListener('mousedown', off); } };
    document.addEventListener('mousedown', off);
  }, 0);
}


// 换颜色：在调色板里循环（比颜色选择器轻，右键两次即可换到满意的）
async function cycleGroupColor(g) {
  const cur = GROUP_COLORS.indexOf(g.color || '');
  const next = GROUP_COLORS[(cur + 1) % GROUP_COLORS.length];
  await saveGroups(rlGroups.map((x) => (x.id === g.id ? Object.assign({}, x, { color: next }) : x)));
}


// ---------- 分组管理面板（2026-11-25） ----------
// 分组栏为了省空间会隐藏空分组，因此需要单独的"管理"入口：列全部（含空组）、
// 可改父级/改名/改色/删除，并能一键清理空组。
function openGroupManager() {
  document.querySelectorAll('.rl-gmodal').forEach((n) => n.remove());
  const mask = el('div', { class: 'rl-gmodal' });
  const box = el('div', { class: 'rl-gm-box' });
  const rows = el('div', { class: 'rl-gm-rows' });

  const countOf = (gid) => items.filter((x) => x.groupId === gid).length;

  const buildRow = (g, depth) => {
    const n = countOf(g.id);
    const nameInput = el('input', { class: 'rl-gm-name', value: g.name, maxlength: '24' });
    nameInput.addEventListener('change', async () => {
      const v = nameInput.value.trim();
      if (!v) { nameInput.value = g.name; return; }
      await saveGroups(rlGroups.map((x) => (x.id === g.id ? Object.assign({}, x, { name: v }) : x)));
      openGroupManager();   // U-11：改名后重建面板，父级下拉与计数才不会停在旧值
    });
    const color = el('button', { class: 'rl-gm-color', type: 'button', title: t('rl.groupColor') });
    color.style.background = g.color || 'var(--border-2nd)';
    color.addEventListener('click', async () => { await cycleGroupColor(g); openGroupManager(); });

    // 父级选择：排除自己与自己的后代（否则会形成环）
    const banned = new Set(groupWithDescendants(g.id));
    const sel = el('select', { class: 'rl-gm-parent' });
    sel.appendChild(el('option', { value: '' }, t('rl.groupTop')));
    for (const p2 of rlGroups) {
      if (banned.has(p2.id)) continue;
      const o = el('option', { value: p2.id }, p2.name);
      if ((g.parentId || '') === p2.id) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener('change', async () => {
      await saveGroups(rlGroups.map((x) => (x.id === g.id ? Object.assign({}, x, { parentId: sel.value }) : x)));
      openGroupManager();   // U-11：父级变化会改变行顺序与缩进
    });

    const del = el('button', { class: 'kt-btn danger', type: 'button' }, t('rl.groupDelete'));
    del.addEventListener('click', async () => { await deleteGroup(g); openGroupManager(); });

    // 预设提问：在该分组里唤起「问本列表」时，输入框预填这句（可改）
    const preset = el('input', { class: 'rl-gm-preset', value: g.prompt || '', maxlength: '120', placeholder: t('rl.groupPresetPh') });
    preset.addEventListener('change', async () => {
      await saveGroups(rlGroups.map((x) => (x.id === g.id ? Object.assign({}, x, { prompt: preset.value.trim() }) : x)));
      openGroupManager();
    });
    return el('div', { class: 'rl-gm-row' },
      el('span', { class: 'rl-gm-indent', style: `width:${depth * 1.2}rem` }),
      color, nameInput,
      el('span', { class: 'rl-gm-count kt-hint' }, String(n)),
      sel, preset, del);
  };

  const walk = (pid, depth) => {
    const kids = rlGroups.filter((g) => (g.parentId || '') === pid).sort((a, b) => (a.order || 0) - (b.order || 0));
    for (const g of kids) { rows.appendChild(buildRow(g, depth)); walk(g.id, depth + 1); }
  };
  walk('', 0);
  if (!rlGroups.length) rows.appendChild(el('div', { class: 'kt-hint' }, t('rl.groupEmptyHint')));

  const addBtn = el('button', { class: 'kt-btn', type: 'button' }, '＋ ' + t('rl.groupNew'));
  addBtn.addEventListener('click', async () => { mask.remove(); await addGroup(); openGroupManager(); });

  const cleanBtn = el('button', { class: 'kt-btn', type: 'button' }, t('rl.groupCleanEmpty'));
  cleanBtn.addEventListener('click', async () => {
    const empties = rlGroups.filter((g) => countOf(g.id) === 0);
    if (!empties.length) { toast(t('rl.groupNoEmpty'), 'info'); return; }
    if (!(await confirmDialog(t('rl.groupCleanConfirm', empties.length), { okText: t('rl.groupCleanEmpty') }))) return;
    const keep = new Set(empties.map((g) => g.id));
    // 被删空组的子分组上提为顶层，避免出现悬空 parentId
    await saveGroups(rlGroups.filter((g) => !keep.has(g.id)).map((g) => (keep.has(g.parentId || '') ? Object.assign({}, g, { parentId: '' }) : g)));
    mask.remove(); openGroupManager();
  });

  const closeBtn = el('button', { class: 'kt-btn', type: 'button' }, t('rl.readerClose'));
  closeBtn.addEventListener('click', () => mask.remove());

  box.append(
    el('div', { class: 'rl-gm-head' }, t('rl.groupManage')),
    rows,
    el('div', { class: 'rl-gm-foot' }, addBtn, cleanBtn, el('span', { style: 'flex:1' }), closeBtn));
  mask.appendChild(box);
  mask.addEventListener('click', (e) => { if (e.target === mask) mask.remove(); });
  document.body.appendChild(mask);
}

// 分组栏：全部 / 未分组 / 各分组（点击筛选；▶ 分组上右键菜单改名/删除）
function renderGroups() {
  const box = document.getElementById('rl-groups');
  if (!box) return;
  box.innerHTML = '';
  const chip = (label, value, count, g) => {
    const active = groupFilter === value;
    // 组名与数字用「·」分隔；count 为 undefined 的「全部」不带数字
    const b = el('button', { type: 'button', class: 'rl-gchip' }, count === undefined || count === null ? label : `${label} · ${count}`);
    if (active) b.classList.add('on');
    if (g && g.parentId) b.classList.add('sub');
    if (g && g.color) {
      const dot = el('span', { class: 'rl-gdot' });
      dot.style.background = g.color;
      b.prepend(dot);
    }
    // 点击已选中的分组不再取消（文件管理器语义）：要回到全部请点「全部」
    b.addEventListener('click', () => { if (active) return; groupFilter = value; rlShowAll = false; render(); });
    if (g) {
      b.title = t('rl.groupChipHint');
      b.addEventListener('dblclick', (e) => { e.preventDefault(); renameGroup(g); });   // 双击改名（文件管理器惯例）
    }
    // 分组芯片支持拖放：把条目拖到芯片上即改分组；拖动芯片本身 = 调整分组顺序
    if (g) {
      b.draggable = true;
      b.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/rl-gid', g.id);
        e.dataTransfer.effectAllowed = 'move';
        b.classList.add('dragging');
      });
      b.addEventListener('dragend', () => b.classList.remove('dragging'));
      b.addEventListener('dragover', (e2) => {
        if (e2.dataTransfer.types.includes('text/rl-gid')) e2.preventDefault();
      });
      b.addEventListener('drop', async (e2) => {
        const gid = e2.dataTransfer.getData('text/rl-gid');
        if (!gid || gid === g.id) return;
        e2.preventDefault();
        e2.stopPropagation();     // 避免又走"条目拖到芯片"的分支
        const order = rlGroups.map((x) => x.id).filter((x) => x !== gid);
        const to = order.indexOf(g.id);
        order.splice(to < 0 ? order.length : to, 0, gid);
        await saveGroups(order.map((id, i) => Object.assign({}, rlGroups.find((x) => x.id === id), { order: i })));
      });
      b.addEventListener('dragover', (e) => { e.preventDefault(); b.classList.add('drop'); });
      b.addEventListener('dragleave', () => b.classList.remove('drop'));
      b.addEventListener('drop', async (e) => {
        e.preventDefault(); b.classList.remove('drop');
        const id = e.dataTransfer.getData('text/rl-id');
        if (!id) return;
        await act('readlater.update', { id, groupId: g.id }, t('rl.groupMoved', g.name));
      });
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openGroupMenu(e.clientX, e.clientY, g);
      });
    }
    return b;
  };
  box.appendChild(chip(t('rl.groupAll'), '', null, null));
  const noneCount = items.filter((x) => !x.groupId).length;
  if (noneCount > 0 || groupFilter === GROUP_NONE) box.appendChild(chip(t('rl.groupNone'), GROUP_NONE, noneCount, null));
  // 排序：先父后子（子紧跟父）；空分组隐藏（避免删空后残留 0 计数），当前选中仍显示
  // 说明（2026-11-26 反馈）：不再隐藏空分组——隐藏会导致"新建后点一下就不见了"，
  // 也会让拖放失去目标。空组一律显示（计数为 0 时不显示数字），清理交给 ⚙ 面板。
  const byParent = (pid) => rlGroups.filter((g) => (g.parentId || '') === pid).sort((a, b) => (a.order || 0) - (b.order || 0));
  // 空分组隐藏（2026-11-28 用户确认）；但当前正筛着的组必须保留，否则点进去就"消失"
  const walk = (pid) => {
    for (const g of byParent(pid)) {
      const n = items.filter((x) => x.groupId === g.id).length;
      if (n === 0 && groupFilter !== g.id) { walk(g.id); continue; }
      box.appendChild(chip(g.name, g.id, n, g));
      walk(g.id);
    }
  };
  walk('');
  const add = el('button', { type: 'button', class: 'rl-gchip icon add', title: t('rl.groupNew') }, '＋');
  add.addEventListener('click', addGroup);
  box.appendChild(add);
  const manage = el('button', { type: 'button', class: 'rl-gchip icon', title: t('rl.groupManage'), 'aria-label': t('rl.groupManage') }, '⚙');
  manage.addEventListener('click', openGroupManager);
  box.appendChild(manage);
}

// 拖拽排序（2026-11-28 性能对齐标签列表）：旧实现对每个 dragover 都 querySelectorAll 全表
// 并 getBoundingClientRect，条目上百时每帧 O(n) 强制布局 → 卡顿。改为：
//   坐标只记录，rAF 每帧最多一次批量读布局；只改发生变化的行（lastEl/lastBelow）。
const rlDrop = { raf: 0, y: 0, el: null, below: false, lastEl: null, lastBelow: false };
function rlPaintDrop() {
  rlDrop.raf = 0;
  if (!rlDrop.el || !rlDrop.el.isConnected) return;
  const r = rlDrop.el.getBoundingClientRect();
  const below = rlDrop.y >= r.top + r.height / 2;
  if (rlDrop.el === rlDrop.lastEl && below === rlDrop.lastBelow) return;
  if (rlDrop.lastEl) rlDrop.lastEl.classList.remove('drop-before', 'drop-after');
  rlDrop.el.classList.add(below ? 'drop-after' : 'drop-before');
  rlDrop.lastEl = rlDrop.el;
  rlDrop.lastBelow = below;
}
function rlClearDrop() {
  if (rlDrop.lastEl) rlDrop.lastEl.classList.remove('drop-before', 'drop-after');
  rlDrop.el = null; rlDrop.lastEl = null; rlDrop.lastBelow = false;
  if (rlDrop.raf) { cancelAnimationFrame(rlDrop.raf); rlDrop.raf = 0; }
}

function bindRlDrag() {
  const list = document.getElementById('rl-list');
  if (!list) return;
  if (list.dataset.dragBound) return;
  list.dataset.dragBound = '1';
  let dragId = '';
  list.addEventListener('dragstart', (e) => {
    const li = e.target.closest('.kt-item');
    if (!li) return;
    dragId = li.getAttribute('data-id') || '';
    e.dataTransfer.setData('text/rl-id', dragId);
    e.dataTransfer.effectAllowed = 'move';
    li.classList.add('dragging');
  });
  list.addEventListener('dragend', (e) => {
    const li = e.target.closest('.kt-item');
    if (li) li.classList.remove('dragging');
    rlClearDrop();
  });
  list.addEventListener('dragover', (e) => {
    const li = e.target.closest('.kt-item');
    if (!li || li.getAttribute('data-id') === dragId) return;
    e.preventDefault();                      // 不 preventDefault，浏览器不认可落点
    rlDrop.el = li;
    rlDrop.y = e.clientY;
    if (!rlDrop.raf) rlDrop.raf = requestAnimationFrame(rlPaintDrop);
  });
  list.addEventListener('drop', async (e) => {
    const li = e.target.closest('.kt-item');
    if (!li) return;
    e.preventDefault();
    const targetId = li.getAttribute('data-id');
    const below = rlDrop.lastEl === li ? rlDrop.lastBelow : false;
    rlClearDrop();
    if (!dragId || dragId === targetId) return;
    // 以当前可见序为基准重排：把拖动项插到目标前/后，再整体写 order
    const visible = Array.from(list.querySelectorAll('.kt-item')).map((x) => x.getAttribute('data-id'));
    const vis = computeReorder(visible, dragId, targetId, below);
    if (!vis) return;
    // 同组才改序；跨组拖到行上视为移动到该组
    const moving = items.find((x) => x.id === dragId);
    const targetItem = items.find((x) => x.id === targetId);
    if (moving && targetItem && (moving.groupId || '') !== (targetItem.groupId || '')) {
      await act('readlater.update', { id: dragId, groupId: targetItem.groupId || '' }, t('rl.groupMoved', groupName(targetItem.groupId) || t('rl.groupNone')));
    }
    // 一次批量写、整组共享同一 updatedAt：多设备并发拖动时 LWW 整组取一方
    const orders = orderMap(vis);
    try { await sendMsg('readlater.batch', { ids: Object.keys(orders), action: 'order', orders }); } catch { /* 失败保持原序 */ }
    await reload();
  });
}

// ---------- 键盘导航（B22） ----------
function paintRlKbFocus() {
  const rows = document.querySelectorAll('#rl-list .kt-item');
  rows.forEach((r) => r.classList.remove('kb-focus'));
  if (kbIdx < 0 || !rows.length) return;
  if (kbIdx >= rows.length) kbIdx = rows.length - 1;
  const row = rows[kbIdx];
  row.classList.add('kb-focus');
  try { row.scrollIntoView({ block: 'nearest' }); } catch { /* 忽略 */ }
}

function bindRlKeyboard() {
  if (rlKbdBound) return;
  rlKbdBound = true;
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    const editing = tag === 'input' || tag === 'textarea' || (e.target && e.target.isContentEditable);
    if (editing) return;
    if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 'k' || e.key === 'ArrowUp') {
      const rows = document.querySelectorAll('#rl-list .kt-item');
      if (!rows.length) return;
      e.preventDefault();
      if (e.key === 'j' || e.key === 'ArrowDown') kbIdx = Math.min(kbIdx + 1, rows.length - 1);
      else kbIdx = kbIdx <= 0 ? 0 : kbIdx - 1;
      paintRlKbFocus();
    } else if (e.key === 'x') {
      const row = document.querySelector('#rl-list .kt-item.kb-focus');
      const p = row && row.querySelector('.rl-pick');
      if (p) { e.preventDefault(); p.click(); }
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (document.querySelector('.mx-dialog-mask, .mx-reader')) return; // 模态框/阅读浮层打开时不误删背景行
      const row = document.querySelector('#rl-list .kt-item.kb-focus');
      if (!row || !row.dataset.id) return;
      e.preventDefault();
      act('readlater.remove', { id: row.dataset.id }, t('rl.deleted'));
      kbIdx = -1;
    } else if (e.key === 'Escape') {
      kbIdx = -1;
      paintRlKbFocus();
    }
  });
}

// ---------- 多选批量条（B7） ----------
function paintRlBatchBar() {
  const bar = document.getElementById('rl-batchbar');
  // 批量选择时隐藏行内操作（P2-6，与主页同规则）
  const list = document.getElementById('rl-list');
  if (list) list.classList.toggle('picking', rlSel.size > 0);
  if (!bar) return;
  // 内联 display:flex 会覆盖 hidden 属性（UA 的 display:none 优先级低于作者内联样式），
  // 必须直接改内联 display，否则零选中时批量条常显
  bar.hidden = rlSel.size === 0;
  bar.style.display = rlSel.size ? 'flex' : 'none';
  const label = document.getElementById('rl-selcount');
  if (label) label.textContent = rlSel.size ? t('home.batchSelected', rlSel.size) : '';
}

async function batchRl(action, okKey) {
  try {
    items = unwrap(await sendMsg('readlater.batch', { ids: [...rlSel], action }));
    const n = rlSel.size;
    rlSel.clear();
    render();
    toast(t(okKey, n), 'ok');
  } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
}

async function batchRlTags() {
  const vals = await promptDialog(t('rl.batchTagsTitle'), [
    { label: t('rl.tagsLabel') },
  ], { okText: t('common.ok') });
  if (!vals) return;
  const tags = vals[0] ? vals[0].split(/[,，、]/).map((x) => x.trim()).filter(Boolean) : [];
  if (!tags.length) return;
  try {
    items = unwrap(await sendMsg('readlater.batch', { ids: [...rlSel], action: 'addTags', tags }));
    const n = rlSel.size;
    rlSel.clear();
    render();
    toast(t('rl.batchDone', n), 'ok');
  } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
}

async function batchRlRemove() {
  const n = rlSel.size;
  if (!n) return;
  if (!(await confirmDialog(t('rl.confirmBatchRemove', n), { danger: true, okText: t('rl.batchRemove') }))) return;
  await batchRl('remove', 'rl.batchDone');
}


function downloadText(name, text, type) {
  const blob = new Blob([text], { type });
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function main() {
  // SPA 重入（登出→onRebuild→main）必须先清空 #root：与其他页面不同，此前遗漏导致
  // 登出重进后叠出两套 UI 且产生重复 ID（#rl-list 等），后续 getElementById 命中旧节点致操作失效
  document.getElementById('root').innerHTML = '';
  await loadEntitlements().catch(() => {});
  const settings = await getSettings();
  rlShowUrl = settings.rlShowUrl !== 'off';
  document.title = t('title.readlater');
  filter = settings.rlDefaultFilter === 'unread' ? 'unread' : 'all';

  const search = el('input', { type: 'search', placeholder: t('rl.searchPh'), 'aria-label': t('rl.searchPh') });
  // 与主页一致的输入防抖：长清单每键全量重绘会卡输入
  let searchTimer = 0;
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { keyword = search.value.trim().toLowerCase(); rlShowAll = false; render(); }, 120);
  });

  const filterSel = el('select', { style: 'height:3.6rem;padding:0 .8rem;border:1px solid var(--border-2nd);border-radius:8px;background:var(--bg-1st);color:var(--text-1st)' },
    ...Object.entries(filterLabel()).map(([v, label]) =>
      el('option', { value: v, ...(filter === v ? { selected: '' } : {}) }, label)));
  filterSel.addEventListener('change', () => { filter = filterSel.value; rlShowAll = false; render(); });

  // AI 批量总结全部未读（顺序队列：天然限速；再次点击 = 请求停止，当前条完成后中断）
  let batchSum = null; // { running, abort }
  // 最近一次 AI 整理归类结果（AI 归纳导出用）。持久化到 storage：此前仅内存变量，刷新即丢，
  // 「AI 归纳导出」的输入随页面生命周期消失（审查汇总 §二.2）
  let lastOrganize = null;
  try {
    chrome.storage.local.get({ rlLastOrganize: null }).then(({ rlLastOrganize: v }) => {
      if (!v || !v.result) return;
      lastOrganize = v;
      const box = document.getElementById('rl-organize');
      if (!box) return;
      box.classList.remove('hidden');
      box.innerHTML = '';
      box.appendChild(el('h3', {}, t('rl.organizeTitle')));
      box.appendChild(el('div', { class: 'summary', html: prettyOrganize(v.result) }));
    }).catch(() => {});
  } catch { /* 忽略 */ }
  const summarizeAllBtn = el('button', { class: 'kt-btn', onclick: async () => {
    if (batchSum && batchSum.running) { batchSum.abort = true; summarizeAllBtn.textContent = t('rl.aiBatchStopping'); return; }
    const pending = items.filter((x) => !x.readAt && !x.aiSummary);
    if (!pending.length) { toast(t('rl.noPending'), 'info'); return; }
    batchSum = { running: true, abort: false };
    summarizeAllBtn.disabled = false;
    let done = 0, ok = 0, fail = 0;
    for (const it of pending) {
      if (batchSum.abort) break;
      summarizeAllBtn.textContent = t('rl.aiBatchProgress', done + 1, pending.length);
      try { unwrap(await sendMsg('ai.summarizeReadLater', { id: it.id })); ok++; }
      catch { fail++; }
      done++;
    }
    batchSum.running = false;
    summarizeAllBtn.textContent = t('rl.aiBatchAll');
    await reload();
    toast(fail ? t('rl.aiBatchDoneFail', ok, fail) : t('rl.aiBatchDone', ok), fail ? 'error' : 'ok');
  } }, t('rl.aiBatchAll'));

  // 导出收敛为单个下拉（P1-2 工具栏降噪）：MD / CSV / AI 归纳导出；AI 导出未解锁时为锁定引导项
  const runExport = (name, make) => {
    if (!items.length) { toast(t('rl.noPending'), 'info'); return; }
    downloadText(name, make(), 'text/markdown;charset=utf-8');
  };
  const exportMenu = buildMenuButton(t('rl.exportMenu'), [
    { label: t('rl.exportMd'), title: t('rl.exportMd'), onclick: () => runExport(
      `moox-readlater_${new Date().toISOString().slice(0, 10)}.md`,
      () => exportReadLaterMarkdown(items)) },
    { label: t('rl.exportCsv'), title: t('rl.exportCsv'), onclick: () => {
      if (!items.length) { toast(t('rl.noPending'), 'info'); return; }
      downloadText(`moox-readlater_${new Date().toISOString().slice(0, 10)}.csv`,
        exportReadLaterCsv(items), 'text/csv;charset=utf-8');
    } },
    featOn('aiExport')
      ? { label: t('rl.aiExport'), title: t('rl.aiExportHint'), onclick: () => {
          const parts = [`# ${t('rl.aiExportDoc')} ${new Date().toLocaleString()}`, ''];
          if (lastOrganize) {
            parts.push(`## ${t('rl.aiExportOrganize')}`, prettyOrganize(lastOrganize.result)
              .replace(/<br>/g, '\n').replace(/<\/?ul>/g, '').replace(/<li>/g, '- ').replace(/<\/?b>/g, '**')
              .replace(/<[^>]+>/g, ''), '');
          }
          const withSum = items.filter((x) => x.aiSummary);
          if (!lastOrganize && !withSum.length) { toast(t('rl.noPending'), 'info'); return; }
          parts.push(`## ${t('rl.aiExportSummaries')}（${withSum.length}）`);
          for (const it of withSum) {
            parts.push(`### ${it.title || it.url}`, `${it.url}`, '', it.aiSummary, '');
          }
          downloadText(`moox-ai-digest_${new Date().toISOString().slice(0, 10)}.md`, parts.join('\n'), 'text/markdown;charset=utf-8');
        } }
      : lockedMenuItem(t('rl.aiExport')),
  ]);

  const organizeBtn = el('button', { class: 'kt-btn', onclick: async () => {
    if (!featOn('autoOrganize')) { goAccount(); return; }
    organizeBtn.disabled = true; organizeBtn.textContent = t('rl.organizing');
    try {
      const pending = items.filter((x) => !x.readAt);
      if (!pending.length) throw new Error(t('rl.noPending'));
      const result = unwrap(await sendMsg('ai.organize', { items: pending }));
      lastOrganize = { result, at: Date.now() };
      try { chrome.storage.local.set({ rlLastOrganize: lastOrganize }).catch(() => {}); } catch { /* 忽略 */ }
      const box = document.getElementById('rl-organize');
      box.classList.remove('hidden');
      box.innerHTML = '';
      box.appendChild(el('h3', {}, t('rl.organizeTitle')));
      box.appendChild(el('div', { class: 'summary', html: prettyOrganize(result) }));
    } catch (e) { toast(t('rl.organizeFail', e.message), 'error'); }
    organizeBtn.disabled = false; organizeBtn.textContent = t('rl.organizeAll');
  } }, t('rl.organizeAll'));
  if (!featOn('autoOrganize')) {
    organizeBtn.classList.add('locked');
    organizeBtn.title = featLockHint();
  }

  document.getElementById('root').append(
    renderHeader('readlater', () => main().then(() => {})),
    el('main', { class: 'kt-main' },
      el('div', { class: 'kt-toolbar' },
        search, filterSel,
        el('span', { class: 'kt-badge', id: 'rl-count' }, '…'),
        summarizeAllBtn,
        organizeBtn,
        exportMenu,
        el('button', { class: 'kt-btn danger', onclick: async () => {
          if (!items.length) return;
          if (settings.rlConfirmClear !== 'off' && !(await confirmDialog(t('rl.confirmClear'), { danger: true, okText: t('rl.clear') }))) return;
          await act('readlater.clear', {}, t('rl.cleared'));
        } }, t('rl.clear'))),
      el('div', { class: 'kt-card hidden', id: 'rl-organize' }),
      el('div', { id: 'rl-groups', class: 'rl-gbar' }),
      el('div', { id: 'rl-tags', class: 'hidden', style: 'display:flex;flex-wrap:wrap;gap:.35rem;align-items:center;margin:0 0 .8rem;' }),
      el('div', { id: 'rl-batchbar', hidden: true, style: 'display:flex;gap:.8rem;align-items:center;flex-wrap:wrap;margin:0 0 .8rem;' },
        el('span', { id: 'rl-selcount' }, ''),
        rlIconBtn('markRead', t('rl.markRead'), () => batchRl('read', 'rl.batchDone'), 'mx-ib'),
        rlIconBtn('markUnread', t('rl.markUnread'), () => batchRl('unread', 'rl.batchDone'), 'mx-ib'),
        rlIconBtn('tag', t('rl.batchTags'), batchRlTags, 'mx-ib'),
        movesMenu(),
        rlIconBtn('export', t('rl.exportSel'), exportSelected, 'mx-ib'),
        rlIconBtn('del', t('rl.batchRemove'), batchRlRemove, 'mx-ib'),
        rlIconBtn('clear', t('home.batchClear'), () => { rlSel.clear(); render(); }, 'mx-ib')),
      el('ul', { class: 'kt-card', id: 'rl-list', style: 'padding:.5rem 0;' })),
    el('footer', { class: 'kt-footer' },
      el('div', { class: 'inner' }, t('footer.rl', new Date().getFullYear()))));

  bindRlKeyboard();
  await reload();
  applyThemeV2(settings.mxTheme);
  // 行内操作按钮的宽度按语言区分（见 css .rl-mark），并由屏幕阅读器正确取语言
  document.documentElement.setAttribute('lang', settings.mxLang === 'en' ? 'en' : 'zh');
  // 服务端实时同步通知（B5）：云端变化秒级拉取，经 mx-data-changed 广播回到本页 reload()
  watchRemoteSync();
  // 悬浮 AI 助手（W2/W3）：懒加载挂载；模块内自门控（rlAiAssistant 默认关——关闭时移除实例）。
  // 传入筛选视图 getter 供「问本列表」档取当前上下文。
  import('./rl-assistant.js').then((m) => m.initRlAssistant({
    getListItems: () => filteredItems(),
    // 当前分组上下文：名称用于 chip 展示，prompt 用于预填「问本列表」
    getGroupContext: () => {
      const g = rlGroups.find((x) => x.id === groupFilter);
      return g ? { name: g.name, prompt: g.prompt || '' } : null;
    },
  })).catch(() => { /* 挂载失败不阻塞列表 */ });
}

const prettyOrganize = (r) => {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  // 安全：raw 是模型原文（JSON 解析失败的兜底），必须转义后渲染——否则模型返回的
  // 任意 HTML 会在扩展页上下文执行（XSS）。index 同理是模型可控值。
  if (!r) return t('rl.noResult');
  if (r.raw) return esc(r.raw).replace(/\n/g, '<br>') || t('rl.noResult');
  if (!Array.isArray(r.categories)) return t('rl.noResult');
  return r.categories.map((c) =>
    `<b>${esc(c && c.name)}</b><ul>` +
    (Array.isArray(c && c.items) ? c.items : []).map((it) =>
      `<li>#${esc(it && it.index)} · ${t('rl.priority', esc(it && it.priority))} — ${esc((it && it.reason) || '')}</li>`).join('') +
    '</ul>').join('') || t('rl.noResult');
};

// 自启动已移除（B26 SPA）：由 js/app.js 路由统一 import + 调用 main() 并兜底错误

export { main };   // B26 SPA：由 js/app.js 路由调用
