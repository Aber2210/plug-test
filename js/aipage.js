// AI 助手页（B29 重写）：多会话流式对话 + 参数面板，参考 LobeChat/NextChat/Open WebUI 的
// 必备项：多会话管理、可停止流式、重新生成、复制、系统提示词、温度/max_tokens/历史轮数、
// 模型列表拉取（GET /v1/models）、会话导出 Markdown。旧「AI 总结结果」保留为顶部卡片。
// 页面直连流式（与 R5 同因：SW 消息总线无法回传增量）。
import { el, applyThemeV2, toast, renderHeader, confirmDialog, promptDialog, t, fmtTime, unwrap, favicon,
         stripMarkdown, copyText, exportMarkdownAsPdf } from './ui.js';
import { getSettings, saveSettings, storageGet, storageSet, aiChatStream, now, sendMsg,
         aiCloudPull, aiCloudPush, aiCloudDelete, watchRemoteSync,
         getActiveAi, getActiveSystemPrompt, getAiSkills, getAccountSession } from './common.js';
import { renderMarkdown } from './md.js';
import { messageOps } from './message-ops.js';
import { createMessageNode } from '../shared/views/chat/message.js';

let settings = null;
let sessions = [];        // [{id, title, createdAt, updatedAt, messages:[{role, content, at}]}]
let activeId = '';
let generating = null;    // { ctrl, signal, done } 生成中（ctrl 用于停止中止，signal 供只读状态查询）
let setCardOpen = false;
let sendBlocked = false;   // 云端 AI 不可用 → 发送键禁用；页签切换只叠加，不覆盖   // chat=对话 / web=网页总结（两区互不干扰）
let remoteMode = false;   // 远程账号登录态（v4.14.0）：会话云同步开关仅远程模式展示（P0-1 门控）
let pendingSkill = null;  // 一次性生效的技能（v4.16.0）：发送后自动清除
let modelList = [];       // 拉取到的模型 id（会话内缓存，另存 settings.aiModelList）
let mdCopyBound = false;  // 代码块复制按钮的 document 级委托只绑一次（main 重入安全）
let paintSkillBarFn = null; // main() 内 paintSkillBar 的桥接（技能管理增删后刷新技能条）
// 云端会话同步（B31）：本地删除留墓碑防「云端拉回复活」；推送去抖合并；拉取重入守卫
let tombstones = {};      // { [sessionId]: deletedAt }
let cloudPushTimer = 0;
const cloudPushQueue = new Set();
let cloudPullBusy = false;
let aiRemoteBound = false; // SSE 实时跟随监听只绑一次（main 重入安全，B32）
let promptBadgeEl = null;    // A-108：提示词徽标 DOM 引用提升为模块级，跨 openAiSettings/generate 共用
let aiPageAbort = null;      // A-129：当前 AI 工作区 document/window 全局监听统一 AbortController
let aiPageHashBound = false; // A-129：离开 #/ai 的 hashchange 解绑监听只挂一次
// 前序接缝（err.interrupted）：保留部分正文并附明确中断提示（安全双语字面量，无需新增词典键）
const AI_INTERRUPT_NOTE = '⚠ 回复中断（连接提前结束，已保留已生成内容） / Reply interrupted (connection closed early; partial reply preserved)';

// A-108：模块级唯一 paintActivePrompt，首行空守卫防旧闭包节点/未挂载节点报错
function paintActivePrompt() {
  if (!promptBadgeEl || !promptBadgeEl.isConnected) return;
  promptBadgeEl.innerHTML = '';
  if (!pendingSkill) { promptBadgeEl.classList.add('hidden'); return; }
  promptBadgeEl.classList.remove('hidden');
  const chip = el('button', { class: 'ai-pchip', type: 'button', title: pendingSkill.prompt || '' },
    (pendingSkill.icon ? pendingSkill.icon + ' ' : '') + pendingSkill.name + '  ×');
  chip.addEventListener('click', () => { pendingSkill = null; paintActivePrompt(); });
  promptBadgeEl.appendChild(chip);
}

const $ = (sel, base) => (base || document).querySelector(sel);
const active = () => sessions.find((s) => s.id === activeId) || null;

// 流式输出滚动：rAF 合并高频 scrollTop 写入，避免每 chunk 一次强制布局
let _scrollRaf = 0;
function scrollLogToBottom() {
  if (_scrollRaf) return;
  _scrollRaf = requestAnimationFrame(() => { _scrollRaf = 0; if (logEl) logEl.scrollTop = logEl.scrollHeight; });
}

// ---------- 会话存储 ----------
async function loadSessions() {
  const st = await storageGet({ mooxAiSessions: [], mooxAiActive: '', mooxAiTombstones: {} });
  sessions = Array.isArray(st.mooxAiSessions) ? st.mooxAiSessions : [];
  tombstones = st.mooxAiTombstones && typeof st.mooxAiTombstones === 'object' ? st.mooxAiTombstones : {};
  activeId = st.mooxAiActive && sessions.some((s) => s.id === st.mooxAiActive)
    ? st.mooxAiActive
    : (sessions[0] ? sessions[0].id : '');
}

// N-131②：本地会话消息软上限护栏。只截断单会话消息到最近 MAX_LOCAL_AI_MSGS 条（保留最新一条，不丢最近上下文）；
// 不强制按会话总数删除非云端/草稿会话（避免误删用户未同步的本地草稿）。
export const MAX_LOCAL_AI_MSGS = 1000;
export const capLocalSessionMessages = (messages, max = MAX_LOCAL_AI_MSGS) => {
  if (!Array.isArray(messages) || messages.length <= max) return Array.isArray(messages) ? messages : [];
  return messages.slice(-max);
};

async function saveSessions(changedId) {
  // 配额防护（审查汇总 D8/P1-7；U-110 注释校准）：manifest 已声明 unlimitedStorage 权限，
  // 此处仍保留 storageSet 异常兜底（极端写入失败/配额策略异常时提示并保留内存消息，避免静默丢失）。
  for (const s of sessions) {
    if (s && Array.isArray(s.messages) && s.messages.length > MAX_LOCAL_AI_MSGS) {
      s.messages = capLocalSessionMessages(s.messages, MAX_LOCAL_AI_MSGS);
    }
  }
  try {
    await storageSet({ mooxAiSessions: sessions, mooxAiActive: activeId });
  } catch (e) {
    try { toast(t('ai.storageFull'), 'error'); } catch { /* toast 不可用 */ }
    return;
  }
  if (changedId) scheduleCloudPush(changedId);
}

// ---------- 云端会话同步（B31） ----------
// 前提：远程账号登录 + aiCloudSync 开启；任何失败静默降级（离线仍可本地使用）
async function cloudCtx() {
  if (settings.aiCloudSync !== 'on' || !settings.accountServer) return null;
  try {
    const res = await sendMsg('auth.session');
    const s = res && res.data;
    if (!s || s.mode !== 'remote' || !s.token) return null;
    return { serverUrl: settings.accountServer, token: s.token };
  } catch { return null; }
}

function scheduleCloudPush(id) {
  cloudPushQueue.add(id);
  clearTimeout(cloudPushTimer);
  cloudPushTimer = setTimeout(flushCloudPush, 900);
}

// 推送失败不再丢弃（P2-4）：失败的会话回填队列，退避重试 30s→300s；推送成功复位退避。
// flush 进行中时新触发的 flush 改约 1s 后补跑，避免并发写库。
let cloudPushBusy = false;
let cloudPushRetryDelay = 30000;

async function flushCloudPush() {
  if (!cloudPushQueue.size) return;
  if (cloudPushBusy) { clearTimeout(cloudPushTimer); cloudPushTimer = setTimeout(flushCloudPush, 1000); return; }
  cloudPushBusy = true;
  const ctx = await cloudCtx();
  if (!ctx) { cloudPushBusy = false; cloudPushQueue.clear(); return; }
  const ids = [...cloudPushQueue];
  cloudPushQueue.clear();
  const failed = [];
  const clearedIds = [];
  let rejectedAny = false;
  for (const id of ids) {
    const s = sessions.find((x) => x.id === id);
    if (!s || !s.messages.length) continue;   // 空会话不上云
    try {
      // A-114：WP3 aiCloudPush 仅在 j.saved===true 返回 true；saved:false 返回 false（且内部已拉取合并）
      const ok = await aiCloudPush(ctx.serverUrl, ctx.token, s);
      if (ok === true) {
        if (tombstones[id]) delete tombstones[id];
        clearedIds.push(id);                  // 云端已覆盖墓碑才允许本地清墓碑
      } else {
        // saved:false（stale/tombstone 被拒）：不删墓碑、不判成功、不入 failed 退避重推（防盲目重推循环）
        rejectedAny = true;
      }
    } catch { failed.push(id); }              // 仅网络/5xx 抛错进入静默退避重推
  }
  if (clearedIds.length || rejectedAny) {
    // 以 storage 中（可能已被 aiCloudPush 拒收合并逻辑更新过的）墓碑为准合并，避免内存旧墓碑覆盖新合并结果
    const cur = await storageGet({ mooxAiTombstones: {} });
    const mergedTombs = Object.assign({}, (cur && cur.mooxAiTombstones) || {});
    for (const id of clearedIds) delete mergedTombs[id];
    tombstones = mergedTombs;
    await storageSet({ mooxAiTombstones: tombstones });
  }
  cloudPushBusy = false;
  if (failed.length) {
    for (const id of failed) cloudPushQueue.add(id);
    clearTimeout(cloudPushTimer);
    cloudPushTimer = setTimeout(flushCloudPush, cloudPushRetryDelay);
    cloudPushRetryDelay = Math.min(cloudPushRetryDelay * 2, 300000);
  } else {
    cloudPushRetryDelay = 30000;
  }
}

// 进页拉取合并：按 id 并集，updatedAt 新者胜；本地新 → 推送；墓碑屏蔽已删除会话（并幂等重发 DELETE）。
// B36 删除传播：服务端返回 deleted 墓碑（server 1.14.0+）→ 并入本地墓碑；本地会话不新于
// 墓碑时间 → 删除本地副本；本地更新（updatedAt > 墓碑）→ 保留并回推（与清单域 LWW 同语义，
// 回推成功后服务端清墓碑，环路收敛）。
async function pullCloudSessions() {
  if (cloudPullBusy) return 0;
  const ctx = await cloudCtx();
  if (!ctx) return 0;
  cloudPullBusy = true;
  try {
    let remote = [], remoteDeleted = {};
    try {
      const r = await aiCloudPull(ctx.serverUrl, ctx.token);
      remote = r.sessions;
      remoteDeleted = r.deleted;
    } catch { return 0; }
    if (!remote.length && !Object.keys(remoteDeleted).length) return 0;
    const byId = new Map(sessions.map((s) => [s.id, s]));
    let merged = 0;
    const pushBack = [];
    let tombsChanged = false;
    for (const [id, dt] of Object.entries(remoteDeleted)) {
      if (typeof dt !== 'number') continue;
      if (!tombstones[id] || dt > tombstones[id]) { tombstones[id] = dt; tombsChanged = true; }
      const l = byId.get(id);
      if (l && (l.updatedAt || 0) <= dt) { byId.delete(id); tombsChanged = true; merged++; }
    }
    for (const r of remote) {
      if (!r || !r.id || !Array.isArray(r.messages)) continue;
      const tomb = tombstones[r.id];
      if (tomb && tomb >= (r.updatedAt || 0)) {   // 本地已删除：跳过并清云端残留
        aiCloudDelete(ctx.serverUrl, ctx.token, r.id).catch(() => {});
        continue;
      }
      const l = byId.get(r.id);
      if (!l) {
        byId.set(r.id, { id: r.id, title: r.title || '', createdAt: r.updatedAt || now(),
                         updatedAt: r.updatedAt || now(), messages: r.messages });
        merged++;
      } else if ((r.updatedAt || 0) > (l.updatedAt || 0)) {
        l.title = r.title || l.title;
        l.messages = r.messages;
        l.updatedAt = r.updatedAt || 0;
        merged++;
      } else if ((r.updatedAt || 0) < (l.updatedAt || 0)) {
        pushBack.push(l.id);   // 本地更新：推回云端
      }
    }
    // 本地比墓碑新的会话：LWW 复活并回推（PUT 成功后服务端清墓碑 + 本地清墓碑，收敛）
    for (const [id, dt] of Object.entries(tombstones)) {
      const l = byId.get(id);
      if (l && (l.updatedAt || 0) > dt && !pushBack.includes(id)) pushBack.push(id);
    }
    if (merged || pushBack.length || tombsChanged) {
      sessions = [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (!activeId || !sessions.some((s) => s.id === activeId)) activeId = sessions[0] ? sessions[0].id : '';
      await storageSet({ mooxAiSessions: sessions, mooxAiActive: activeId, mooxAiTombstones: tombstones });
      for (const id of pushBack) scheduleCloudPush(id);
    }
    return merged;
  } finally {
    cloudPullBusy = false;
  }
}

// U-03：来源归一化。local = 助手页内新建；hover = 悬浮助手自动存。
// 说明：服务端会话表只存 title/updatedAt/messages（见 common.aiCloudPush），source 不过网，
// 因此跨设备拉回的会话一律视为 local——属已知取舍，记录在 docs/ai-page-leftovers.md。
function normalizeSessionSources() {
  let dirty = false;
  for (const s of sessions) {
    if (s && !s.source) {
      s.source = s.threadKey ? 'hover' : 'local';
      dirty = true;
    }
  }
  return dirty;
}

function newSession() {
  const s = { id: now().toString(36) + Math.floor(Math.random() * 1e6).toString(36), title: t('ai.newChatTitle'), createdAt: now(), updatedAt: now(), messages: [], source: 'local' };
  sessions.unshift(s);
  activeId = s.id;
  return s;
}

// 实时跟随（B32）：SW 广播 ai-chats（服务端 SSE ai 域）→ 防抖拉取合并 → 刷新视图。
// 生成中不重绘消息区（保护流式打字机）；未开云同步时 pullCloudSessions 内部自然短路。
function bindAiRemoteFollow() {
  if (aiRemoteBound) return;
  aiRemoteBound = true;
  try {
    let timer = 0;
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== 'mx-data-changed' || msg.data !== 'ai-chats') return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const merged = await pullCloudSessions();
        if (merged > 0) {
          renderSessionSelect();
          if (!generating) renderMessages();
        }
      }, 300);
    });
  } catch { /* 忽略 */ }
}

// ---------- 渲染 ----------
let logEl = null;
// 增量渲染标记：会话 id + 消息数 + updatedAt 组成签名，未变化时跳过全量重建——
// 长会话（数百条 × renderMarkdown）不再因 saveSessions 后的例行刷新而卡顿+跳底。
// updatedAt 入签：远程合并可能同条数替换消息内容（l.messages = r.messages）。
let renderedMsgKey = '';

function renderMessages() {
  if (!logEl) return;
  const s = active();
  const key = s ? `${s.id}:${s.messages.length}:${s.updatedAt || 0}` : '';
  if (key === renderedMsgKey && logEl.childElementCount) return;
  renderedMsgKey = key;
  logEl.innerHTML = '';
  if (!s || !s.messages.length) {
    logEl.appendChild(el('div', { class: 'kt-empty' }, t('ai.emptyChat')));
    return;
  }
  const lastA = s.messages.length && s.messages[s.messages.length - 1].role === 'assistant';
  s.messages.forEach((m, i) => {
    logEl.appendChild(msgNode(m, lastA && i === s.messages.length - 1));
  });
  logEl.scrollTop = logEl.scrollHeight;
}

function msgNode(m, isLastAssistant) {
  // 渲染移到 shared/views/chat/message.js（P3-2a）：这里只注入状态与动作
  const s = active();
  const idx = s ? s.messages.indexOf(m) : -1;
  const node = createMessageNode(m, {
    el, t, renderMarkdown, messageOps, copyText, stripMarkdown, exportMarkdownAsPdf, toast,
    title: (s && s.title) || '',
    canRedo: isLastAssistant && !generating,
    canEdit: !!s && !generating,
    canDelete: !!s && !generating && idx >= 0,
    actions: {
      regenerate: () => regenerate(),
      edit: async () => {
        if (generating || !s) return;
        const res = await promptDialog(t('rlai.editTitle'), [{ label: t('rlai.editLabel'), value: m.content }]);
        const text = String((res && res[0]) || '').trim();
        if (!text) return;
        s.messages.splice(idx + 1);          // 丢弃该提问之后的所有消息
        s.messages[idx].content = text;
        s.updatedAt = now();
        await saveSessions(s.id);
        renderMessages();
        await generate();                    // 改完直接重新提问
      },
      remove: async () => {
        if (generating || !s || idx < 0) return;
        s.messages.splice(idx, 1);           // 只删这一条（2026-11-28 确认，不连带回答）
        s.updatedAt = now();
        await saveSessions(s.id);
        renderMessages();
      },
    },
  });
  const frag = document.createDocumentFragment();
  frag.append(node.bubble, node.ops);
  return frag;
}

function renderSessionSelect() {
  const sel = $('#ai-sesssel');
  if (sel) {
    sel.innerHTML = '';
    for (const s of sessions) {
      sel.appendChild(el('option', { value: s.id, ...(s.id === activeId ? { selected: '' } : {}) }, s.title || t('ai.newChatTitle')));
    }
  }
  renderSessionList();
}

function sessMenuItem(label, onclick, cls = '') {
  const b = el('button', { class: 'ai-sess-menu-item' + (cls ? ' ' + cls : ''), type: 'button' }, label);
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    document.querySelectorAll('.ai-sess-menu').forEach((m) => { m.hidden = true; });
    await onclick();
  });
  return b;
}

// 会话列表（chatbot 风格侧栏）：点击切换、右侧「更多」放重命名/导出/删除
function renderSessionList() {
  const list = $('#ai-sesslist');
  const cur = active();
  const titleEl = $('#ai-sesstitle');
  if (titleEl) titleEl.textContent = (cur && cur.title) || t('ai.newChatTitle');
  if (!list) return;
  list.innerHTML = '';
  for (const s of sessions) {
    const item = el('div', { class: 'ai-sess' + (s.id === activeId ? ' on' : ''), 'data-id': s.id });
    const head = el('button', { class: 'ai-sess-main', type: 'button' },
      el('span', { class: 'ai-sess-title' }, s.title || t('ai.newChatTitle')),
      el('span', { class: 'ai-sess-meta' },
        // 来源标记：悬浮助手创建的会话用 AI 助手图标（替代原「悬浮」文字标签）
        s.source === 'hover' ? el('span', {
          class: 'ai-sess-src', title: t('ai.sourceHover'), 'aria-label': t('ai.sourceHover'),
          html: '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M8 2.2l1.4 3.4 3.4 1.4-3.4 1.4L8 11.8 6.6 8.4 3.2 7l3.4-1.4z"/><path d="M12.6 11.4l.7 1.6 1.6.7-1.6.7-.7 1.6-.7-1.6-1.6-.7 1.6-.7z"/></svg>',
        }) : null,
        el('span', { class: 't' }, fmtTime(s.updatedAt || s.createdAt || now()))));
    head.addEventListener('click', async () => {
      if (activeId === s.id) return;
      activeId = s.id;
      await saveSessions();
      renderAll();
    });
    const more = el('button', { class: 'ai-sess-more', type: 'button', title: t('ai.moreActions'), 'aria-label': t('ai.moreActions') }, '⋯');
    const menu = el('div', { class: 'ai-sess-menu' });
    menu.hidden = true;
    menu.append(
      sessMenuItem(t('ai.renameChat'), async () => { activeId = s.id; await saveSessions(); await renameSession(); }),
      sessMenuItem(t('ai.exportMd'), async () => { activeId = s.id; await saveSessions(); await renderAll(); exportSessionMd(); }),
      sessMenuItem(t('ai.delChat'), async () => { activeId = s.id; await saveSessions(); await deleteSession(); }, 'danger'));
    menu.addEventListener('click', (e) => e.stopPropagation());
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = !menu.hidden;
      document.querySelectorAll('.ai-sess-menu').forEach((m) => { m.hidden = true; });
      menu.hidden = wasOpen;
    });
    item.append(head, more, menu);
    list.appendChild(item);
  }
  if (!sessions.length) list.appendChild(el('div', { class: 'kt-hint', style: 'padding:.6rem' }, t('ai.alreadyEmpty')));
}

function renderModelSelect() {
  const sel = $('#ai-modelsel');
  if (!sel) return;
  sel.innerHTML = '';
  // F2 v4.17：模型只能从服务端下发列表（settings.aiModelList / 会话内 modelList）中选择，
  // 当前选中项 aiModel 始终保留（服务端未下发时也不断档）
  const ids = [...new Set([settings.aiModel, ...modelList].filter(Boolean))];
  for (const id of ids) {
    sel.appendChild(el('option', { value: id, ...(id === settings.aiModel ? { selected: '' } : {}) }, id));
  }
}

// ---------- 顶部三图标：模型 / 提示词 / 设置（2026-11-28） ----------
// 旧的 190 行内嵌设置卡已整体删除（内嵌对话区，体验混乱），改为：
//   · 模型图标   → 模型下拉
//   · 提示词图标 → 提示词库（服务端下发的技能 + 自定义提示词，点「用一次」生效）
//   · 设置图标   → 弹窗：获取模型列表 / 温度 / 最大 token / 历史轮数
function aiModal(title, buildBody, opts = {}) {
  const mask = el('div', { class: 'mx-dialog-mask' });
  mask.dataset.aiModal = '1';   // A-129：标记本页 AI 弹窗归属，Esc/路由清理不误删其他模块弹窗
  // 不再写 inline width：.mx-dialog 自带 max-width:26rem，会把设置面板压窄
  const box = el('div', { class: 'mx-dialog ai-modal' + (opts.hideTitle ? ' bare-head' : '') });
  const head = el('div', { class: 'ai-modal-head' + (opts.hideTitle ? ' bare' : '') },
    opts.hideTitle ? null : el('h3', { style: 'margin:0' }, title));
  const close = el('button', { class: 'mx-ib', type: 'button', 'aria-label': t('common.cancel'), 'data-tip': t('common.cancel'), html: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 5l10 10M15 5L5 15"/></svg>' });
  close.addEventListener('click', () => mask.remove());
  head.appendChild(close);
  box.appendChild(head);
  box.appendChild(buildBody(() => mask.remove()));
  mask.appendChild(box);
  mask.addEventListener('click', (e) => { if (e.target === mask) mask.remove(); });
  document.body.appendChild(mask);
  return mask;
}

// 通用上拉框：锚在图标上方（模型 / 提示词共用）。设置仍是弹窗。
function openAnchorPopover(anchor, id, build) {
  const old = document.getElementById(id);
  if (old) { if (old._mxClose) old._mxClose(); else old.remove(); return; }
  // U-103：锚点在模态框内时加 in-dialog 作用域类（z-index 高于 .mx-dialog-mask），全局弹层不受影响
  const inDialog = !!(anchor && anchor.closest && anchor.closest('.mx-dialog-mask'));
  const menu = el('div', { class: 'ai-popmenu' + (inDialog ? ' in-dialog' : ''), id });
  let offTimer = 0;
  let closeMenu = null;
  const onOutsideClick = (ev) => { if (!menu.contains(ev.target) && ev.target !== anchor) closeMenu(); };
  closeMenu = () => {
    clearTimeout(offTimer);
    document.removeEventListener('click', onOutsideClick);
    menu.remove();
  };
  menu._mxClose = closeMenu;
  // 弹层内部点击阻止冒泡：不触发遮罩背景关闭或全局菜单关闭
  menu.addEventListener('click', (e) => e.stopPropagation());
  build(menu, closeMenu);
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.left = Math.round(Math.min(Math.max(8, rect.left), window.innerWidth - box.width - 8)) + 'px';
  // 上拉：默认贴在图标上方；顶部空间不足则改为下方展开
  const above = rect.top - box.height - 8;
  menu.style.top = Math.round(above > 8 ? above : rect.bottom + 8) + 'px';
  offTimer = setTimeout(() => {
    if (!menu.isConnected) return;
    if (aiPageAbort) document.addEventListener('click', onOutsideClick, { signal: aiPageAbort.signal });
    else document.addEventListener('click', onOutsideClick);
  }, 0);
  return menu;
}

function openModelMenu(anchor) {
  openAnchorPopover(anchor, 'ai-modelmenu', (menu, close) => {
    if (!modelList.length) menu.appendChild(el('div', { class: 'kt-hint', style: 'padding:.4rem .6rem' }, t('ai.noModel')));
    for (const m of modelList) {
      const on = m === settings.aiModel;
      const item = el('button', { class: 'ai-popmenu-item' + (on ? ' on' : ''), type: 'button' }, (on ? '✓ ' : '') + m);
      item.addEventListener('click', async () => {
        settings = await saveSettings({ aiModel: m });
        close();
        toast(t('ai.modelSwitched', m), 'ok');
      });
      menu.appendChild(item);
    }
  });
}

function openPromptPopover(anchor, onPick) {
  openAnchorPopover(anchor, 'ai-promptmenu', (menu, close) => {
    const entries = promptEntries();
    if (!entries.length) menu.appendChild(el('div', { class: 'kt-hint', style: 'padding:.4rem .6rem' }, t('ai.noPrompt')));
    for (const en of entries) {
      const item = el('button', { class: 'ai-popmenu-item', type: 'button' },
        el('span', { class: 'ic' }, en.icon),
        el('span', { class: 'nm' }, en.name));
      item.addEventListener('click', () => {
        try { if (onPick) onPick(en); } finally { close(); }   // A-108/U-103：回调异常也必关弹层
      });
      menu.appendChild(item);
    }
  });
}

function promptEntries() {
  const list = [];
  for (const pp of (settings.aiPromptList || [])) list.push({ id: pp.id, name: pp.name, icon: '📝', prompt: pp.content || '', kind: 'prompt' });
  for (const sk of getAiSkills(settings)) list.push({ id: sk.id, name: sk.name, icon: sk.icon || '✨', prompt: sk.prompt || '', kind: 'skill' });
  return list;
}

function openAiSettings() {
  aiModal(t('ai.settings'), (done) => {
    const wrap = el('div', { class: 'ai-settings' });
    // 两列网格：左标签固定宽，右控件统一宽度（此前控件宽度各异，右缘参差）
    const row = (label, node, hint) => el('div', { class: 'ai-setrow' },
      el('span', { class: 'lb' }, label),
      el('div', { class: 'ctl' }, node, hint ? el('span', { class: 'rd-hint' }, hint) : null));

    const btnModels = el('button', { class: 'ai-field-btn', type: 'button' }, t('ai.fetchModels'));
    btnModels.addEventListener('click', async () => {
      btnModels.disabled = true;
      try {
        const list = (unwrap(await sendMsg('ai.models')) || []).map((m) => m.id);
        modelList = list;
        await saveSettings({ aiModelList: list });
        toast(t('ai.modelsFetched', list.length), 'ok');
      } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
      btnModels.disabled = false;
    });

    const btnLib = el('button', { class: 'ai-field-btn', type: 'button' }, t('ai.openPromptLib'));
    btnLib.addEventListener('click', () => openPromptPopover(btnLib, (en) => {
      pendingSkill = { id: en.id, name: en.name, icon: en.icon, prompt: en.prompt };
      try { paintActivePrompt(); } catch { /* 徽标重绘异常不影响 pendingSkill 与弹层关闭 */ }
      try { toast(t('ai.skillOn'), 'ok'); } catch { /* 忽略 */ }
    }));

    const temp = el('input', { type: 'number', step: '0.1', min: '0', max: '2', value: String(settings.aiTemperature ?? 0.7) });
    const maxTok = el('input', { type: 'number', step: '64', min: '0', placeholder: t('ai.zeroPlaceholder'), value: settings.aiMaxTokens > 0 ? String(settings.aiMaxTokens) : '' });
    const rounds = el('input', { type: 'number', step: '1', min: '1', max: '50', value: String(settings.aiHistoryRounds ?? 10) });

    wrap.append(
      row(t('ai.model'), btnModels, t('ai.modelCount', modelList.length)),
      row(t('ai.promptLib') || '提示词库', btnLib),
      row(t('ai.temperature'), temp),
      row(t('ai.maxTokens'), maxTok),
      row(t('ai.historyRounds'), rounds));

    const cancel = el('button', { class: 'kt-btn', type: 'button' }, t('common.cancel'));
    cancel.addEventListener('click', done);
    const save = el('button', { class: 'kt-btn primary', type: 'button' }, t('common.save') || '保存');
    save.addEventListener('click', async () => {
      try {
        await saveSettings({
          aiTemperature: Number(temp.value) || 0,
          aiMaxTokens: Number(maxTok.value) || 0,
          aiHistoryRounds: Math.max(1, Number(rounds.value) || 10),
        });
        toast(t('ai.saved'), 'ok');
        done();
      } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
    });
    wrap.appendChild(el('div', { class: 'ai-setfoot' }, cancel, save));
    return wrap;
  }, { hideTitle: true });
}

function renderAll() {
  renderSessionSelect();
  renderMessages();
}

// ---------- 会话操作 ----------
async function createSession() {
  const s = active();
  if (s && !s.messages.length) { toast(t('ai.alreadyEmpty'), 'info'); return; }
  const ns = newSession();
  await saveSessions(ns.id);
  renderAll();
}

async function renameSession() {
  const s = active();
  if (!s) return;
  const vals = await promptDialog(t('ai.renameChat'), [{ label: t('ai.chatName'), value: s.title }], { okText: t('common.ok') });
  if (!vals || !vals[0].trim()) return;
  s.title = vals[0].trim();
  await saveSessions(s.id);
  renderSessionSelect();
}

async function deleteSession() {
  const s = active();
  if (!s) return;
  if (!(await confirmDialog(t('ai.confirmDelChat'), { danger: true, okText: t('ai.delChat') }))) return;
  const delId = s.id;
  sessions = sessions.filter((x) => x.id !== delId);
  tombstones[delId] = now();   // 墓碑：防止下次拉取从云端复活
  cloudPushQueue.delete(delId);
  activeId = sessions[0] ? sessions[0].id : '';
  if (!activeId) newSession();
  await saveSessions();
  await storageSet({ mooxAiTombstones: tombstones });
  const ctx = await cloudCtx();
  if (ctx) aiCloudDelete(ctx.serverUrl, ctx.token, delId).catch(() => {});
  renderAll();
}

function exportSessionMd() {
  const s = active();
  if (!s || !s.messages.length) { toast(t('ai.alreadyEmpty'), 'info'); return; }
  const NL = String.fromCharCode(10);
  const lines = ['# ' + (s.title || 'AI Chat'), '', `> ${new Date(s.updatedAt || now()).toLocaleString()} · ${settings.aiModel}`, ''];
  for (const m of s.messages) {
    lines.push('**' + (m.role === 'user' ? '👤' : '✨') + ' ' + (m.role === 'user' ? 'You' : 'AI') + '**', '', m.content, '');
  }
  const blob = new Blob([lines.join(NL)], { type: 'text/markdown;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `moox-ai_${new Date().toISOString().slice(0, 10)}.md` });
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// 429 配额直渲（01 §5.3）：AI 代理限流响应体携带 {used,quota,resetAt}（可能嵌套在
// error 对象内），把死板的 HTTP 429 文案换成「已用/配额/重置时间」可读信息
function quota429Message(e) {
  let j = null;
  try { j = JSON.parse(e.responseBody || '{}'); } catch { return null; }
  const q = (j && j.error && typeof j.error === 'object' && ('used' in j.error)) ? j.error : (j || {});
  if (typeof q.used !== 'number') return null;
  const reset = q.resetAt
    ? new Date(q.resetAt > 1e12 ? q.resetAt : q.resetAt * 1000).toLocaleString()
    : '';
  return reset ? t('ai.quota429At', q.used, q.quota, reset) : t('ai.quota429', q.used, q.quota);
}

// ---------- 生成 ----------
function buildRequestMessages(s, skill = null) {
  const msgs = [];
  // 系统提示词优先级：一次性技能 > 提示词库的当前项 > 旧 aiSystemPrompt
  const sys = skill ? skill.prompt : getActiveSystemPrompt(settings);
  if (sys) msgs.push({ role: 'system', content: sys });
  const rounds = Math.max(0, settings.aiHistoryRounds != null ? settings.aiHistoryRounds : 10);
  const hist = s.messages.slice(-Math.max(1, rounds * 2), -1);
  msgs.push(...hist, s.messages[s.messages.length - 1]);  // 最后一条 = 刚发的 user（或待重生成的 user）
  return msgs;
}

async function generate() {
  const s = active();
  if (!s || !s.messages.length || s.messages[s.messages.length - 1].role !== 'user') return;
  // U-07：当前模型不在服务端下发的白名单里（换过服务器/被下线）时，先落首个可用项，
  // 否则首条消息直接 400 MODEL_NOT_ALLOWED，用户只看到一条报错。
  if (modelList.length && settings.aiModel && !modelList.includes(settings.aiModel)) {
    const fallback = modelList[0];
    settings = await saveSettings({ aiModel: fallback });
    toast(t('ai.modelFallback', settings.aiModel, fallback), 'info');
  }
  const ctrl = new AbortController();
  // done promise：send() 的「停止→立即重发」路径 await 它，确保旧 generate 的
  // partial 落库完成后再追加新 user 消息（否则顺序错乱：user 后插入旧的 assistant 残片）
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  generating = { ctrl, signal: ctrl.signal, done };
  updateSendBtn();
  const holder = el('div', { class: 'msg assistant' }, t('ai.thinking'));
  logEl.appendChild(holder);
  logEl.scrollTop = logEl.scrollHeight;
  let partial = '';
  let failed = null;
  try {
    // F2 v4.17：服务端代理配置（getActiveAi 为 async；未登录/服务端未配置抛 401 → 走失败消息分支）
    const act = await getActiveAi(settings);
    // v5.0：发送前模型白名单兜底——进页静默刷新失败（离线/瞬断）时，缓存模型可能已不在
    // 服务端白名单，静默切到首个可用项并落盘，避免必现 400
    let mdl = act.model || settings.aiModel || '';
    if (modelList.length && !modelList.includes(mdl)) {
      mdl = modelList[0];
      settings = await saveSettings({ aiModel: mdl });
    }
    const finalText = await aiChatStream({
      baseUrl: act.baseUrl, apiKey: act.apiKey, model: mdl,
      messages: buildRequestMessages(s, pendingSkill),
      temperature: settings.aiTemperature != null ? settings.aiTemperature : 0.7,
      maxTokens: settings.aiMaxTokens || 0,
      signal: ctrl.signal,
      // 每个 SSE chunk 强制一次滚动布局在快速流下会抖动：合并进 rAF（审查汇总 UI-4）
      onDelta: (full) => { partial = full; holder.textContent = full; scrollLogToBottom(); },
    });
    s.messages.push({ role: 'assistant', content: finalText, at: now() });
  } catch (e) {
    const interruptedPart = e && e.interrupted ? (e.partial || partial || '') : '';
    if (e && e.userAborted) {
      s.messages.push({ role: 'assistant', content: partial || t('ai.stopped'), at: now() });
    } else if (interruptedPart.trim()) {
      // 前序接缝：保留半截回复并追加中断提示，作为 assistant 消息落盘并渲染（不走纯错误行丢弃正文）
      s.messages.push({ role: 'assistant', content: `${interruptedPart}\n\n${AI_INTERRUPT_NOTE}`, at: now() });
      holder.remove();
    } else {
      // 429 配额：优先用响应体 {used,quota,resetAt} 直渲（01 §5.3）
      if (e && e.status === 429) { const m = quota429Message(e); if (m) e.message = m; }
      failed = e;
      holder.className = 'msg error';
      holder.textContent = e.message;
      if (logEl) logEl.scrollTop = logEl.scrollHeight;
    }
  }
  generating = null;
  pendingSkill = null;
  if (s.title === t('ai.newChatTitle') && s.messages[0] && s.messages[0].role === 'user') {
    s.title = s.messages[0].content.slice(0, 20);
  }
  s.updatedAt = now();
  // A-108 收尾加固：UI 徽标/按钮刷新异常绝不影响持久化与 resolveDone；
  // saveSessions 与 resolveDone 置于 try/finally，确保任何意外都不会丢消息或悬挂 done Promise。
  try {
    try { paintActivePrompt(); } catch { /* 徽标重绘异常忽略 */ }
    try { updateSendBtn(); } catch { /* 忽略 */ }
  } finally {
    try {
      await saveSessions(s.id);
    } catch { /* saveSessions 内部已捕获存储异常，此处防御性兜底不阻断 resolveDone */ }
    try { renderSessionSelect(); } catch { /* 忽略 */ }
    if (failed) renderedMsgKey = '';   // 保留错误行可见；失效签名让下次渲染重建
    else { try { renderMessages(); } catch { /* 忽略 */ } }
    resolveDone();
  }
}

function updateSendBtn() {
  const btn = $('#ai-sendbtn');
  if (!btn) return;
  if (generating) {
    btn.textContent = '⏹ ' + t('ai.stop');
    btn.classList.add('danger');
  } else {
    btn.textContent = t('ai.send');
    btn.classList.remove('danger');
  }
}

async function send() {
  if (generating) {
    const curGen = generating;
    if (curGen.ctrl) curGen.ctrl.abort();
    const prevDone = curGen.done;
    if (prevDone) await prevDone;   // 旧 generate 落库完成后再返回（防消息顺序竞态）
    return;                          // 保留原语义：生成中点发送 = 仅停止，再次点击才发送
  }
  const input = $('#ai-input');
  const text = (input.value || '').trim();
  if (!text) return;
  // F2 v4.17：未登录/服务端未配置时 getActiveAi 抛 401，此处给出引导而非静默失败
  let act2 = null;
  try { act2 = await getActiveAi(settings); } catch (e) { toast(e.message, 'error'); return; }
  let s = active();
  if (!s) { s = newSession(); await saveSessions(s.id); renderSessionSelect(); }
  s.messages.push({ role: 'user', content: text, at: now() });
  input.value = '';
  renderMessages();
  try { await generate(); } catch (e) { try { toast(t('common.opFailed', (e && e.message) || e), 'error'); } catch { /* 忽略 */ } }
}

async function regenerate() {
  if (generating) return;
  const s = active();
  if (!s || !s.messages.length) return;
  // 去掉末条 assistant，重发（最后一条 user 保持不动）
  while (s.messages.length && s.messages[s.messages.length - 1].role === 'assistant') s.messages.pop();
  if (!s.messages.length) return;
  renderMessages();
  try { await generate(); } catch (e) { try { toast(t('common.opFailed', (e && e.message) || e), 'error'); } catch { /* 忽略 */ } }
}

// ---------- 主流程 ----------
async function main() {
  // A-129：每次进入 AI 工作区先解绑上一组全局监听并新建 AbortController；离开 #/ai 立即 abort。
  if (aiPageAbort) aiPageAbort.abort();
  const ac = new AbortController();
  aiPageAbort = ac;
  if (!aiPageHashBound) {
    aiPageHashBound = true;
    window.addEventListener('hashchange', () => {
      const r = (location.hash || '').replace(/^#\/?/, '').split('?')[0];
      if (r !== 'ai' && aiPageAbort) { aiPageAbort.abort(); aiPageAbort = null; promptBadgeEl = null; }
    });
  }
  ac.signal.addEventListener('abort', () => {
    // 只清理本页弹层与本页 AI 模态框，不碰其他页面/模块的弹窗
    document.querySelectorAll('.ai-popmenu').forEach((m) => { if (m._mxClose) m._mxClose(); else m.remove(); });
    document.querySelectorAll('.mx-dialog-mask[data-ai-modal="1"]').forEach((m) => m.remove());
  }, { once: true });

  const root = document.getElementById('root');
  root.innerHTML = '';
  // 代码块复制（B30）：md.js 注入的按钮无独立监听器，统一事件委托；取 dataset 解码回原文
  if (!mdCopyBound) {
    mdCopyBound = true;
    document.addEventListener('click', (e) => {
      const b = e.target && e.target.closest && e.target.closest('.ai-code-copy');
      if (!b) return;
      navigator.clipboard.writeText(b.dataset.code || '').then(
        () => toast(t('ai.copied'), 'ok'),
        () => toast(t('common.opFailed', 'clipboard'), 'error'));
    });
  }
  document.title = t('title.assistant');
  settings = await getSettings();
  // 注意：unwrap 此前漏导入，ReferenceError 被 catch 吞掉导致 remoteMode 恒为 false
  // （AI 云同步开关从不显示远程态）——v4.17 修复
  // 会话获取带重试（v4.18.4 实测反馈"已登录仍要求登录"）：SW 冷启动下单次 sendMsg
  // 可能超返回空错误，误判成未登录渲染登录门——重试 3 次再下结论
  let session = null;
  for (let i = 0; i < 3 && !session; i++) {
    try {
      session = unwrap(await sendMsg('auth.session')) || null;
    } catch { session = null; if (i < 2) await new Promise((r) => setTimeout(r, 600)); }
  }
  remoteMode = !!(session && session.mode === 'remote');
  // P0-4：features.aiAssistant=false（服务端关停）→ 未开放引导，不渲染工作区
  // （显隐数据源：/api/v2/me/usage 的 features；顶栏入口同步隐藏由 ui.js probeAiNav 负责）
  try {
    const u = unwrap(await sendMsg('auth.usage'));
    if (u && u.features && u.features.aiAssistant === false) {
      root.append(renderHeader('ai', () => main().then(() => {})),
        el('main', { class: 'kt-main' },
          el('div', { class: 'kt-card', style: 'max-width:40rem;margin:2rem auto;text-align:center' },
            el('div', { style: 'font-size:3rem' }, '✨'),
            el('h3', {}, t('ai.notOpen')),
            el('p', { class: 'kt-hint' }, t('ai.notOpenHint')),
            el('div', { class: 'kt-row', style: 'justify-content:center' },
              el('a', { class: 'kt-btn', href: '#/home' }, t('ai.backHome'))))),
        el('footer', { class: 'kt-footer' }, el('div', { class: 'inner' }, t('footer.ai', new Date().getFullYear()))));
      applyThemeV2(settings.mxTheme);
      return;
    }
  } catch { /* 用量探测失败不拦截（离线/服务异常时保持既有容错路径） */ }
  // F2 v4.17：AI 助手需登录云端账号——未登录渲染登录引导页（顶栏 AI 入口同被此门控）
  if (!session) {
    root.append(renderHeader('ai', () => main().then(() => {})),
      el('main', { class: 'kt-main' },
        el('div', { class: 'kt-card', style: 'max-width:40rem;margin:2rem auto;text-align:center' },
          el('div', { style: 'font-size:3rem' }, '✨'),
          el('h3', {}, t('ai.loginGateTitle')),
          el('p', { class: 'kt-hint' }, t('ai.loginGateHint')),
          el('div', { class: 'kt-row', style: 'justify-content:center' },
            el('a', { class: 'kt-btn primary', href: '#/account' }, t('ai.loginGateBtn')),
            el('a', { class: 'kt-btn', href: '#/home' }, t('ai.backHome'))))),
      el('footer', { class: 'kt-footer' }, el('div', { class: 'inner' }, t('footer.ai', new Date().getFullYear()))));
    applyThemeV2(settings.mxTheme);
    return;
  }
  modelList = Array.isArray(settings.aiModelList) ? settings.aiModelList : [];
  // v5.0：进页静默刷新模型列表（此前仅手动拉取）。默认/缓存模型不在服务端白名单时自动落到
  // 首个可用项——否则全新用户首条消息即 400 MODEL_NOT_ALLOWED（默认模型不在白名单）
  try {
    const list = unwrap(await sendMsg('ai.models'));
    modelList = list.map((m) => m.id);
    const patch = { aiModelList: modelList };
    if (modelList.length && !modelList.includes(settings.aiModel)) patch.aiModel = modelList[0];
    settings = await saveSettings(patch);
    renderModelSelect();
  } catch { /* 静默：发送前兜底与手动「拉取模型」按钮仍可用 */ }
  await loadSessions();
  bindAiRemoteFollow();                            // B32：SSE 实时跟随（单例）
  watchRemoteSync().catch(() => {});               // B32：助手页自身也建立 SSE 连接（aiCloudSync on 时）
  const cloudMerged = await pullCloudSessions();   // B31：开启云端同步时先进页合并（失败静默）
  if (normalizeSessionSources() || cloudMerged) await saveSessions();   // U-03：补 source
  if (!sessions.length) newSession();
  await saveSessions();

  root.append(renderHeader('ai', () => main().then(() => {})));

  // 会话状态源（隐藏 select：e2e 与程序化切换仍走它）
  const sessSel = el('select', { id: 'ai-sesssel', style: 'display:none' });
  sessSel.addEventListener('change', async () => {
    activeId = sessSel.value;
    await saveSessions();
    renderAll();
  });

  const sessListEl = el('div', { class: 'ai-sesslist', id: 'ai-sesslist' });
  // 新对话移到底部；侧栏顶部不再放标题（按用户要求去掉"对话"二字）
  const btnNew = el('button', { class: 'kt-btn primary ai-newbtn', type: 'button' }, '＋ ' + t('ai.newChat'));
  btnNew.addEventListener('click', createSession);

  logEl = el('div', { class: 'log', id: 'ai-log' });
  const chat = el('div', { class: 'kt-chat' }, logEl);

  // F2 v4.17.1：不再阻断——已登录（含本机账号）即可进入并输入；云端 AI 不可用时仅显示
  // 一条提示条，具体错误在发送/生成时由 getActiveAi 抛出（避免"已登录仍被挡"的困惑）
  // 云端 AI 可用性探测 + 提示条细分（v4.18.4 用户反馈"已登录仍要求去登录"）：
  // 本机账号登录 → 引导去配置服务器（不再让已登录用户去"登录"）；
  // 远程登录但服务异常 → 显示 getActiveAi 的真实原因（未配置服务器等）
  let cloudErr = null;
  try { await getActiveAi(settings); } catch (e) { cloudErr = e; }
  const cloudOk = !cloudErr;
  const localLogin = session.mode === 'local';
  const setupCard = cloudOk ? null
    : el('div', { class: 'kt-card', id: 'ai-setup-guide', style: 'border:1px solid var(--accent);margin-bottom:1rem;display:flex;gap:.8rem;align-items:center;flex-wrap:wrap' },
        el('span', { class: 'kt-hint', style: 'flex:1 1 18rem;min-width:0' },
          localLogin ? t('ai.needCloudBody') : String((cloudErr && cloudErr.message) || t('ai.needCloudBody'))),
        localLogin
          ? el('a', { class: 'kt-btn primary', href: '#/options?tab=data' }, t('ai.goSetupServer'))
          : el('a', { class: 'kt-btn primary', href: '#/account' }, t('ai.goLogin')));

  // 技能芯片已并入顶部「提示词」图标；这里只显示"本次生效"的提示词徽标
  promptBadgeEl = el('div', { class: 'ai-activeprompt hidden', id: 'ai-activeprompt' });
  paintActivePrompt();

  const input = el('textarea', { id: 'ai-input', placeholder: t('ai.inputPh') });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  const sendBtn = el('button', { class: 'kt-btn primary', id: 'ai-sendbtn', type: 'button' }, t('ai.send'));
  // 云端 AI 不可用（本机账号等）：仅禁发不拦输入（F2 v4.17.1 语义）
  // 用模块级变量记住这个原因：否则切到"网页总结"再切回来，没有任何地方会把它恢复
  sendBlocked = !cloudOk;
  sendBtn.disabled = sendBlocked;
  sendBtn.addEventListener('click', send);

  // chatbot 布局：左侧会话列表（含「更多」菜单），右侧对话；顶栏那排会话按钮全部移除
  // 顶部三图标：模型 / 提示词 / 设置（chatbot 风格，图标一致、无底色）
  const HEAD_ICONS = {
    // 模型：芯片（方框 + 内核 + 引脚），比原来的"显示器"更易识别
    model: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="4.6" y="4.6" width="10.8" height="10.8" rx="2.2"/><rect x="8" y="8" width="4" height="4" rx="1"/><path d="M7.4 4.6V2.8M12.6 4.6V2.8M7.4 17.2v-1.8M12.6 17.2v-1.8M4.6 7.4H2.8M4.6 12.6H2.8M17.2 7.4h-1.8M17.2 12.6h-1.8"/></svg>',
    prompt: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="4.4" y="3.4" width="11.2" height="13.2" rx="1.6"/><path d="M7 7.2h6M7 10h6M7 12.8h3.8"/></svg>',
    // 设置：滑杆（三条带旋钮的横线），避免齿轮在小尺寸下糊成"太阳"
    settings: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3.4 6.2h13.2M3.4 13.8h13.2"/><circle cx="7.6" cy="6.2" r="1.9"/><circle cx="12.4" cy="13.8" r="1.9"/></svg>',
  };
  const headIcon = (name, label, onclick) =>
    el('button', { class: 'mx-ib', type: 'button', 'aria-label': label, 'data-tip': label, html: HEAD_ICONS[name], onclick });

  const btnModel = headIcon('model', t('ai.model'), () => openModelMenu(btnModel));
  const btnPrompt = headIcon('prompt', t('ai.promptLib'), () => openPromptPopover(btnPrompt, (en) => {
    pendingSkill = { id: en.id, name: en.name, icon: en.icon, prompt: en.prompt };
    try { paintActivePrompt(); } catch { /* 徽标重绘异常不影响选择 */ }
    try { toast(t('ai.skillOn'), 'ok'); } catch { /* 忽略 */ }
  }));
  const btnSettings = headIcon('settings', t('ai.settings'), openAiSettings);
  const headOps = el('div', { class: 'ai-head-ops' }, btnModel, btnPrompt, btnSettings);

  const side = el('aside', { class: 'ai-side' },
    sessSel,
    sessListEl,
    el('div', { class: 'ai-side-foot' }, btnNew));

  const chatMain = el('div', { class: 'ai-main' },
    el('div', { class: 'ai-main-head' },
      el('span', { class: 'ai-main-title', id: 'ai-sesstitle' })),
    ...(setupCard ? [setupCard] : []),
    el('div', { class: 'ai-scroll' }, chat),
    // 2026-11-28：工具图标改为悬浮在输入框上方（不再占输入框内部一行）
    el('div', { class: 'ai-composer-wrap' },
      el('div', { class: 'ai-float-tools' }, headOps, promptBadgeEl),
      el('div', { class: 'ai-composer' },
        el('div', { class: 'ai-inputrow' }, input, sendBtn))));

  root.append(
    el('main', { class: 'kt-main ai-page-main' },
      el('section', { id: 'ai-chat', class: 'ai-shell' }, side, chatMain)),
    el('footer', { class: 'kt-footer' }, el('div', { class: 'inner' }, t('footer.ai', new Date().getFullYear()))));

  // 菜单全局关闭：点空白 / Esc / 滚动；统一挂到本次 main 的 AbortSignal（离开 AI 页或重入即解绑，净增 0）
  const onAiWorkspace = () => !!document.getElementById('ai-chat');
  const closeAllMenus = () => { if (onAiWorkspace()) document.querySelectorAll('.ai-sess-menu').forEach((m) => { m.hidden = true; }); };
  document.addEventListener('click', closeAllMenus, { signal: ac.signal });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !onAiWorkspace()) return;
    // U-103 Esc 分层：有打开的 .ai-popmenu 时只关最上层弹层并拦截冒泡，不连带关闭下方 AI 设置模态框；
    // ui.js 标准确认/输入弹窗在捕获阶段自处理 Escape 并 stopPropagation，不会走到这里（行为不受影响）。
    const pops = [...document.querySelectorAll('.ai-popmenu')].filter((m) => m.isConnected);
    if (pops.length) {
      const top = pops[pops.length - 1];
      if (top._mxClose) top._mxClose(); else top.remove();
      closeAllMenus();
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    closeAllMenus();
    // 无弹层时仅关闭本页 AI 弹窗（data-ai-modal="1"），不删除其他模块/页面的 .mx-dialog-mask
    document.querySelectorAll('.mx-dialog-mask[data-ai-modal="1"]').forEach((m) => m.remove());
  }, { signal: ac.signal });
  document.addEventListener('scroll', closeAllMenus, { capture: true, signal: ac.signal });

  renderAll();
  updateSendBtn();
  applyThemeV2(settings.mxTheme);
  if (cloudMerged > 0) toast(t('ai.cloudMerged', cloudMerged), 'ok');
}

export { main };
