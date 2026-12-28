// 稍后读悬浮 AI 助手（W3，2026-11-10）：右侧悬浮球 + 滑入面板，三档上下文 + 持久化 + 转正式会话。
// 需求规格：docs/需求-登录页v3与稍后读AI悬浮助手.md §二。
// 上下文档位：
//   档 1「解读本文」（mode='doc'）：锚定单条稍后读——标题/URL/标签/备注 + 正文节选（readlater.reader
//     复用 ai.fetchPageText 的 SSRF 内网过滤与重定向复核，40k 抓取 → 注入截 12k 字符）；
//   档 2「问本列表」（mode='list'）：当前筛选视图摘要（≤80 条，updatedAt 倒序；标题/域名/已读态/
//     标签/备注前 50 字；超限注记总数）；
//   档 3「直接提问」（mode='chat'）：无上下文。
// 流式复用 common.aiChatStream（页面直连 SSE——SW 消息总线无法回传增量，R5/B29 既定结论）；
// 模型白名单/请求级配额/审计由服务端 /api/v2/ai/chat/completions 自然生效，零新增端点。
// 持久化（W3）：thread 按「档位+锚定 id」存 chrome.storage.local 的 mxRlAiThreads（LRU 10 条），
// 不并入设置快照/云同步；「转正式会话」把 thread 写入 mooxAiSessions（B31 语义：aipage 进页合并
// 本地新会话并按 aiCloudSync 推送云端）。面板可见性由设置 rlAiAssistant 控制（默认关，裁决 C）。
import { el, toast, unwrap, sendMsg, t, promptDialog, stripMarkdown, copyText, exportMarkdownAsPdf } from './ui.js';
import { getSettings, saveSettings, getActiveAi, aiChatStream, now, storageGet, storageSet } from './common.js';
import { formatQuotaExceeded } from '../client-core/quota.js';
import { renderMarkdown } from './md.js';
import { messageOps } from './message-ops.js';

const OPEN_KEY = 'mxRlAiOpen';
const THREADS_KEY = 'mxRlAiThreads';
const CTX_LIMIT = 12000;      // 正文注入上限（字符）；fetchPageText 抓 40k，注入前截断
const LIST_CAP = 80;          // 列表模式注入条数上限
const HISTORY_MSGS = 20;      // 携带的历史条数（≈10 轮 user+assistant，与 aipage 默认同参）
const THREAD_CAP = 40;        // thread 内存/落盘上限
const THREADS_KEEP = 10;      // 持久化 thread LRU 上限
const CHIPS = ['rlai.chipPoints', 'rlai.chipArgs', 'rlai.chipActions', 'rlai.chipWorth'];

let settings = null;
let getListItems = null;      // readlater 传入：当前筛选视图条目 getter（档 2 上下文源）
let getGroupContext = null;   // 当前分组 { name, prompt }（列表档 chip 文案 + 预设提问）
let mode = 'chat';            // 'chat' | 'doc' | 'list'
let thread = [];              // {role:'user'|'assistant', content, at}
let anchor = null;            // 档 1 锚定 {id,url,title,tags,note}（仅 doc 模式）
let ctxText = '';             // 锚定条目的正文节选
let ctxState = 'idle';        // idle | loading | ready | fail
let ctxFailMsg = '';
let ctxPromise = null;
let ctxReqSeq = 0;           // loadContext 序号令牌：后发覆盖先发、切档/清空使在途加载失效
let listItems = [];           // 档 2 快照（激活时取）
let listAll = [];              // 列表档候选（勾选还原用）
let listPick = null;           // 一次性勾选：Set(id)；null = 全量
let listTotal = 0;             // 筛选视图总条数（含未注入部分）
let generating = null;        // { ctrl, signal, done }（停止走 ctrl.abort()）
let dom = null;               // { root, ball, panel, log, chips, input, sendBtn, modeChip, ctxChip, listBtn, saveBtn }
let panelOpen = false;        // U-105：面板展开状态显式模块变量，严禁裸写 open 覆盖 window.open
const INTERRUPTED_NOTE = '⚠ 回复中断（连接提前结束，已保留已生成内容） / Reply interrupted (connection closed early; partial reply preserved)';

// ---------------- 门控（与 aipage 同语义：远程登录 + features.aiAssistant） ----------------
async function gateState() {
  let session = null;
  try { session = unwrap(await sendMsg('auth.session')) || null; } catch { session = null; }
  if (!session || session.mode !== 'remote') return { ok: false, reason: 'login' };
  try {
    const u = unwrap(await sendMsg('auth.usage'));
    if (u && u.features && u.features.aiAssistant === false) return { ok: false, reason: 'notopen' };
  } catch { /* 用量探测失败不拦截（离线时保持容错，发送时报真实错误） */ }
  return { ok: true, session };
}

// ---------------- 持久化（mxRlAiThreads：按档位+锚定 id，LRU 10） ----------------
function threadKey() { return mode === 'doc' && anchor ? 'doc:' + anchor.id : mode; }

async function saveThread() {
  try {
    const { [THREADS_KEY]: all = {} } = await storageGet({ [THREADS_KEY]: {} });
    const key = threadKey();
    if (!thread.length) delete all[key];
    else { all[key] = { mode, anchor, thread: thread.slice(-THREAD_CAP), at: now() }; }
    const keys = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0));
    const kept = {};
    for (const k of keys.slice(0, THREADS_KEEP)) kept[k] = all[k];
    await storageSet({ [THREADS_KEY]: kept });
  } catch { /* 持久化失败不阻塞对话 */ }
}

async function loadThreadSaved(key) {
  try {
    const { [THREADS_KEY]: all = {} } = await storageGet({ [THREADS_KEY]: {} });
    const e = all[key];
    if (e && Array.isArray(e.thread)) return e.thread.slice(-THREAD_CAP);
  } catch { /* 忽略 */ }
  return [];
}

// ---------------- 上下文 system prompt ----------------
function ctxSystemPrompt() {
  if (!anchor) return null;
  const meta = [
    `标题：${anchor.title || anchor.url}`,
    `URL：${anchor.url}`,
    anchor.tags && anchor.tags.length ? `标签：${anchor.tags.join('、')}` : '',
    anchor.note ? `我的备注：${anchor.note}` : '',
  ].filter(Boolean).join('\n');
  const body = ctxText ? `\n\n【正文节选（前 ${ctxText.length} 字）】\n${ctxText}` : '\n\n（正文未能读取，仅基于以上元信息与你的既有知识回答，并如实说明正文缺失。）';
  return `你是 Moox 稍后读助手的「解读本文」模式。请围绕用户锚定的这篇文章回答问题，引用原文时保持简短。语言：跟随用户提问。\n\n【文章信息】\n${meta}${body}`;
}

function listSystemPrompt() {
  const lines = listItems.map((x, i) => {
    let domain = '';
    try { domain = new URL(x.url).hostname; } catch { /* 非法 URL 留空 */ }
    const note = x.note ? `｜备注：${String(x.note).slice(0, 50)}` : '';
    return `${i + 1}. ${x.title || x.url}｜${domain}｜${x.readAt > 0 ? '已读' : '未读'}｜标签：${(x.tags || []).join('、') || '无'}${note}`;
  });
  const capNote = listTotal > listItems.length ? `\n（共 ${listTotal} 条，仅注入按更新时间最近的 ${listItems.length} 条）` : '';
  return `你是 Moox 稍后读助手的「问本列表」模式。用户当前筛选视图的稍后读列表如下（序号供引用）。回答时可引用序号与标题；列表为空或与问题无关时请如实说明。语言：跟随用户提问。\n\n【当前列表】\n${lines.join('\n')}${capNote}`;
}

function currentSystem() {
  if (mode === 'doc' && anchor) return ctxSystemPrompt();
  if (mode === 'list') return listSystemPrompt();
  return null;
}

// ---------------- 锚定与档位切换 ----------------
async function loadContext(item) {
  const mySeq = ++ctxReqSeq;
  const itemId = item.id, itemUrl = item.url;
  anchor = { id: itemId, url: itemUrl, title: item.title || itemUrl, tags: item.tags || [], note: item.note || '' };
  ctxText = ''; ctxState = 'loading'; ctxFailMsg = '';
  paintHead();
  ctxPromise = (async () => {
    try {
      const r = unwrap(await sendMsg('readlater.reader', { url: itemUrl, id: itemId }, { timeout: 45000 }));
      if (mySeq !== ctxReqSeq) return;
      ctxText = String((r && r.text) || '').slice(0, CTX_LIMIT);
      ctxState = ctxText ? 'ready' : 'fail';
    } catch (e) {
      if (mySeq !== ctxReqSeq) return;
      ctxState = 'fail';
      ctxFailMsg = String((e && e.message) || e);
    }
    if (mySeq === ctxReqSeq) paintHead();
  })();
  await ctxPromise;
}

async function switchMode(m) {
  if (mode === m) return;
  ctxReqSeq++;
  await saveThread();                       // 切档先落盘当前 thread
  mode = m;
  if (m === 'chat') { anchor = null; ctxText = ''; ctxState = 'idle'; ctxPromise = null; thread = await loadThreadSaved('chat'); }
  else if (m === 'list') {
    const items = getListItems ? getListItems() : [];
    listTotal = items.length;
    // 进入列表档：若当前分组有预设提问，预填输入框（用户可改；不自动发送）
    try {
      const gc = getGroupContext ? getGroupContext() : null;
      if (gc && gc.prompt && dom && dom.input && !dom.input.value.trim()) dom.input.value = gc.prompt;
    } catch { /* 预填失败不影响使用 */ }
    listAll = items.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, LIST_CAP);
    listPick = null;                       // 切档清空勾选
    listItems = listAll.slice();
    thread = await loadThreadSaved('list');
  }
  paintHead(); paintLog();
}

// ---------------- 发送 ----------------
function buildMessages(userText) {
  const msgs = [];
  const sys = currentSystem();
  if (sys) msgs.push({ role: 'system', content: sys });
  const hist = thread.slice(-HISTORY_MSGS);
  for (const m of hist) msgs.push({ role: m.role, content: m.content });
  msgs.push({ role: 'user', content: userText });
  return msgs;
}

async function activeModel(act) {
  let mdl = settings.aiModel || '';
  const list = Array.isArray(settings.aiModelList) ? settings.aiModelList : [];
  if (list.length && !list.includes(mdl)) mdl = list[0];   // 白名单兜底（与 aipage 同语义）
  return mdl;
}

async function send(text) {
  const userText = String(text || '').trim();
  if (!userText || generating) return;
  if (mode === 'list' && !listItems.length) { toast(t('rlai.listEmpty'), 'info'); return; }
  // 锚定正文仍在读取：等它落定再组装上下文（避免带空正文发出误导性 system 提示）
  if (mode === 'doc' && ctxState === 'loading' && ctxPromise) { try { await ctxPromise; } catch { /* 失败走 fail 文案 */ } }
  // 懒取 AI 配置：未登录/服务端未配置时 getActiveAi 抛 401 —— 面板内给引导而非静默
  let act = null;
  try { act = await getActiveAi(settings); } catch (e) { pushAssistantError(e.message); return; }

  thread.push({ role: 'user', content: userText, at: now() });
  if (thread.length > THREAD_CAP) thread = thread.slice(-THREAD_CAP);
  paintLog();
  setGenerating(true);

  const ctrl = new AbortController();
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  generating = { ctrl, signal: ctrl.signal, done };
  const holder = el('div', { class: 'mx-rlai-msg ai' }, el('div', { class: 'mx-rlai-text' }, t('rlai.thinking')));
  dom.log.appendChild(holder);
  scrollLog();
  let partial = '';
  try {
    const finalText = await aiChatStream({
      scope: 'page',
      baseUrl: act.baseUrl, apiKey: act.apiKey, model: await activeModel(act),
      messages: buildMessages(userText),
      temperature: settings.aiTemperature != null ? settings.aiTemperature : 0.7,
      maxTokens: settings.aiMaxTokens || 0,
      signal: ctrl.signal,
      onDelta: (full) => { partial = full; holder.textContent = ''; holder.append(el('div', { class: 'mx-rlai-text plain' }, full)); scrollLog(); },
    });
    thread.push({ role: 'assistant', content: finalText, at: now() });
  } catch (e) {
    const interruptedPart = e && e.interrupted ? (e.partial || partial || '') : '';
    if (e && e.userAborted) {
      thread.push({ role: 'assistant', content: partial || t('rlai.stopped'), at: now() });
    } else if (interruptedPart.trim()) {
      // 前序接缝：上游断流（EOF 无 [DONE] / error 帧）保留半截正文并追加中断提示（不以 ⚠ 开头避免自动存会话被过滤）
      thread.push({ role: 'assistant', content: `${interruptedPart}\n\n${INTERRUPTED_NOTE}`, at: now() });
    } else {
      let m = (e && e.message) || String(e);
      if (e && e.status === 429) m = formatQuotaExceeded(e, t) || m;   // U-106：解析 responseBody / body 配额字段
      thread.push({ role: 'assistant', content: `⚠ ${m}`, at: now() });
    }
  } finally {
    if (thread.length > THREAD_CAP) thread = thread.slice(-THREAD_CAP);
    generating = null;
    setGenerating(false);
    paintLog();          // 最终全文走 markdown 渲染（流式中间态纯文本，避免半截 md 抖动）
    saveThread();        // W3：对话落盘（mxRlAiThreads）
    scheduleAutoSaveSession();   // 同时自动同步到 AI 页（source=hover）
    resolveDone();
  }
  await done;
}

function pushAssistantError(text) {
  thread.push({ role: 'assistant', content: `⚠ ${text}`, at: now() });
  paintLog();
}



// 编辑提问：改文案 → 截断到该条之前 → 重新提问（原回答一并丢弃）
async function editUserMessage(idx) {
  const m = thread[idx];
  if (!m || m.role !== 'user' || generating) return;
  const res = await promptDialog(t('rlai.editTitle'), [{ label: t('rlai.editLabel'), value: m.content }]);
  const text = String((res && res[0]) || '').trim();
  if (!text) return;
  thread = thread.slice(0, idx);
  paintLog();
  await send(text);
}

// 重做：丢弃这条回答，用上一条提问重新生成（不新增提问）
async function redoFrom(idx) {
  const m = thread[idx];
  if (!m || m.role !== 'assistant' || generating) return;
  let u = idx - 1;
  while (u >= 0 && thread[u].role !== 'user') u--;
  if (u < 0) return;
  const text = thread[u].content;
  thread = thread.slice(0, u);
  paintLog();
  await send(text);
}

// 删除单条；删提问时连同其后的回答一起删
function deleteMessage(idx) {
  const m = thread[idx];
  if (!m || generating) return;
  const drop = m.role === 'user' && thread[idx + 1] && thread[idx + 1].role === 'assistant' ? 2 : 1;
  thread.splice(idx, drop);
  saveThread();
  paintLog();
}

// ---------- 消息级操作（2026-11-27） ----------
// 回答：复制纯文本 / 复制 Markdown / 导出 PDF / 保存到 AI 页 / 重做 / 删除
// 提问：编辑（改完重新提问）/ 删除
// ---------- 自动转正式会话（2026-11-27） ----------
// 用户要求：悬浮助手的对话自动保存到 AI 助手页，并与网页右键的"总结"区分开。
// 做法：每条回复结束后 upsert 一条 session（source='hover'），按 threadKey 去重，
// 之后同一段对话继续聊只更新同一条，不会在 AI 页堆出一串重复会话。
let autoSaveTimer = 0;
function scheduleAutoSaveSession() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => { saveAsSession({ silent: true }).catch(() => {}); }, 900);
}

// ---------------- 转正式会话（W3）：写入 mooxAiSessions，B31 语义下 aipage 进页合并并按云同步推送 ----------------
async function saveAsSession(opts = {}) {
  const silent = !!opts.silent;
  const msgs = thread.filter((m) => m.role === 'user' || (m.role === 'assistant' && !m.content.startsWith('⚠ ')));
  if (!msgs.length) { if (!silent) toast(t('rlai.saveNothing'), 'info'); return; }
  const firstUser = thread.find((m) => m.role === 'user');
  const title = mode === 'doc' && anchor ? (anchor.title || anchor.url)
    : (firstUser ? firstUser.content.slice(0, 20) : t('ai.newChatTitle'));
  const key = threadKey();
  try {
    const { mooxAiSessions: all = [] } = await storageGet({ mooxAiSessions: [] });
    const hit = all.find((x) => x.threadKey === key && x.source === 'hover');
    if (hit) {
      hit.title = title; hit.messages = msgs; hit.updatedAt = now();
      const rest = all.filter((x) => x !== hit);
      rest.unshift(hit);
      await storageSet({ mooxAiSessions: rest, mooxAiActive: hit.id });
    } else {
      const s = { id: now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
        title, createdAt: now(), updatedAt: now(), messages: msgs,
        source: 'hover', threadKey: key };
      all.unshift(s);
      await storageSet({ mooxAiSessions: all, mooxAiActive: s.id });
    }
    if (!silent) toast(t('rlai.savedToast'), 'ok');
  } catch (e) { if (!silent) toast(t('common.opFailed', e.message), 'error'); }
}

// ---------------- 渲染 ----------------
function scrollLog() { if (dom && dom.log) dom.log.scrollTop = dom.log.scrollHeight; }

function setGenerating(on) {
  if (!dom) return;
  dom.sendBtn.textContent = on ? `⏹ ${t('rlai.stop')}` : t('rlai.send');
  dom.sendBtn.classList.toggle('danger', !!on);
  dom.sendBtn.disabled = false; // 生成中保持可点停止；生成结束复位为可发送（防 gate 曾置 disabled 后永久锁死）
  dom.input.disabled = !!on;
}

function truncate(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }


// 一次性勾选：把「问本列表」注入的条目缩到用户勾选范围；发送后自动恢复全量。
function openPickDialog() {
  const host = dom && dom.panel;
  if (!host) return;
  const old = host.querySelector('.mx-rlai-pickdlg');
  if (old) { old.remove(); return; }        // 再次点击 = 关闭
  const chosen = new Set(listPick ? [...listPick] : listAll.map((x) => x.id));
  const boxes = [];
  const rows = listAll.map((x) => {
    const box = el('input', { type: 'checkbox' });
    box.checked = chosen.has(x.id);
    box.addEventListener('change', () => { if (box.checked) chosen.add(x.id); else chosen.delete(x.id); });
    boxes.push(box);
    return el('label', { class: 'mx-rlai-pickrow' }, box, el('span', {}, x.title || x.url));
  });
  const dlg = el('div', { class: 'mx-rlai-pickdlg' });
  const allBtn = el('button', { class: 'kt-btn', type: 'button' }, t('rlai.pickAll'));
  allBtn.addEventListener('click', () => {
    const turnOn = chosen.size !== listAll.length;
    chosen.clear();
    for (const box of boxes) box.checked = turnOn;
    if (turnOn) for (const x of listAll) chosen.add(x.id);
  });
  const ok = el('button', { class: 'kt-btn primary', type: 'button' }, t('rlai.pickOk'));
  ok.addEventListener('click', () => {
    if (!chosen.size) { toast(t('rlai.pickEmpty'), 'error'); return; }
    listPick = (chosen.size === listAll.length) ? null : new Set(chosen);
    listItems = listPick ? listAll.filter((x) => listPick.has(x.id)) : listAll.slice();
    dlg.remove();
    paintHead();
    paintLog();
    if (dom.ctxChip) dom.ctxChip.textContent = `已选 ${listItems.length}/${listAll.length} 条`;
  });
  const cancel = el('button', { class: 'kt-btn', type: 'button' }, t('common.cancel'));
  cancel.addEventListener('click', () => dlg.remove());
  dlg.append(
    el('div', { class: 'mx-rlai-pickhead' }, `${t('rlai.pickTitle')}（${listAll.length}）`),
    el('div', { class: 'mx-rlai-picklist' }, rows),
    el('div', { class: 'mx-rlai-pickbtns' }, allBtn, el('span', { style: 'flex:1' }), cancel, ok));
  host.appendChild(dlg);
}

function paintHead() {
  if (!dom) return;
  if (mode === 'doc' && anchor) {
    dom.modeChip.textContent = `${t('rlai.modeDoc')}：${truncate(anchor.title, 24)}`;
    dom.modeChip.title = anchor.url;
  } else if (mode === 'list') {
    let gname = '';
    try { const gc = getGroupContext ? getGroupContext() : null; gname = gc && gc.name ? gc.name + ' · ' : ''; } catch { /* 忽略 */ }
    dom.modeChip.textContent = `${t('rlai.modeList')}：${gname}${listItems.length}`;
    dom.modeChip.title = t('rlai.modeListHint');
  } else {
    dom.modeChip.textContent = t('rlai.modeChat');
    dom.modeChip.title = t('rlai.modeChatHint');
  }
  dom.modeChip.classList.toggle('doc', mode !== 'chat');
  // 列表档：显示「勾选」入口（一次性；发送后恢复全量）
  if (!dom.pickBtn && dom.modeChip && dom.modeChip.parentElement) {
    const pb0 = el('button', { class: 'kt-btn mx-rlai-pickbtn', type: 'button' }, t('rlai.pick'));
    pb0.addEventListener('click', openPickDialog);
    dom.modeChip.after(pb0);
    dom.pickBtn = pb0;
  }
  if (dom.pickBtn) {
    const show = mode === 'list' && listAll.length > 1;
    dom.pickBtn.classList.toggle('hidden', !show);
    dom.pickBtn.textContent = listPick ? `${t('rlai.pick')} ${listItems.length}/${listAll.length}` : t('rlai.pick');
  }
  dom.listBtn.classList.toggle('hidden', mode === 'list');
  let ctx = '';
  if (mode === 'doc' && anchor) {
    if (ctxState === 'loading') ctx = t('rlai.ctxLoading');
    else if (ctxState === 'ready') ctx = t('rlai.ctxReady', ctxText.length);
    else if (ctxState === 'fail') ctx = t('rlai.ctxFail', ctxFailMsg);
  } else if (mode === 'list') {
    ctx = listTotal > listItems.length ? t('rlai.listCap', listTotal) : t('rlai.listReady', listItems.length);
  }
  dom.ctxChip.textContent = ctx;
  dom.ctxChip.classList.toggle('hidden', !ctx);
  // 转正式会话：有 assistant 回复才可用
  const hasReply = thread.some((m) => m.role === 'assistant');
  dom.saveBtn.classList.toggle('hidden', !hasReply);
}

function paintLog() {
  if (!dom) return;
  dom.log.innerHTML = '';
  if (!thread.length) {
    dom.log.append(el('div', { class: 'mx-rlai-empty' }, t('rlai.empty')));
    paintChips(false);
    paintHead();
    return;
  }
  thread.forEach((m, idx) => {
    if (m.role === 'user') {
      const ops = messageOps('mx-rlai-msgops', [
        { name: 'edit', label: t('rlai.tipEdit'), onClick: () => editUserMessage(idx) },
        { name: 'del', label: t('rlai.tipDelete'), onClick: () => deleteMessage(idx) },
      ]);
      // 操作行放在气泡之外：否则会撑宽气泡，且左右对齐由容器决定
      dom.log.append(el('div', { class: 'mx-rlai-msg user' }, el('div', { class: 'mx-rlai-text' }, m.content)));
      dom.log.append(ops);
    } else {
      const body = el('div', { class: 'mx-rlai-text ai-md' });
      // md.js 先转义后白名单转换（B30）：模型输出安全渲染；⚠ 前缀错误行走纯文本样式
      body.innerHTML = m.content.startsWith('⚠ ') ? '' : renderMarkdown(m.content);
      if (!body.innerHTML) body.textContent = m.content;
      const ops = messageOps('mx-rlai-msgops', [
        { name: 'copy', label: t('ai.tipCopyPlain'), onClick: async () => {
          const ok = await copyText(stripMarkdown(m.content));
          toast(ok ? t('ai.copied') : t('common.opFailed', 'clipboard'), ok ? 'ok' : 'error');
        } },
        { name: 'copyMd', label: t('ai.tipCopyMd'), onClick: async () => {
          const ok = await copyText(m.content);
          toast(ok ? t('ai.copied') : t('common.opFailed', 'clipboard'), ok ? 'ok' : 'error');
        } },
        { name: 'pdf', label: t('ai.tipPdf'), onClick: () => exportMarkdownAsPdf(m.content, anchor && anchor.title ? anchor.title : t('rlai.ballTitle')) },
        { name: 'save', label: t('rlai.tipSave'), onClick: () => saveAsSession() },
        { name: 'redo', label: t('rlai.tipRedo'), onClick: () => redoFrom(idx) },
        { name: 'del', label: t('rlai.tipDelete'), onClick: () => deleteMessage(idx) },
      ]);
      dom.log.append(el('div', { class: 'mx-rlai-msg ai' }, body));
      dom.log.append(ops);
    }
  });
  paintChips(thread.length > 0 && thread[thread.length - 1].role === 'assistant' && !generating);
  paintHead();   // 转正式会话按钮可见性随 thread 变化（发送完成只走 paintLog，不走 paintHead）
  scrollLog();
}

function paintChips(show) {
  if (!dom) return;
  dom.chips.innerHTML = '';
  dom.chips.classList.toggle('hidden', !show);
  if (!show) return;
  for (const key of CHIPS) {
    dom.chips.append(el('button', { class: 'kt-btn', type: 'button', onclick: () => send(t(key)) }, t(key)));
  }
}

// ---------------- 门控降级视图 ----------------
async function paintGate() {
  const g = await gateState();
  if (!g.ok) {
    dom.log.innerHTML = '';
    dom.chips.classList.add('hidden');
    dom.input.disabled = true;
    dom.sendBtn.disabled = true;
    if (g.reason === 'login') {
      dom.log.append(
        el('div', { class: 'kt-card', style: 'text-align:center;margin:1rem' },
          el('h3', {}, t('rlai.gateLoginTitle')),
          el('p', { class: 'kt-hint' }, t('rlai.gateLoginBody')),
          el('a', { class: 'kt-btn primary', href: '#/account' }, t('ai.loginGateBtn'))));
    } else if (g.reason === 'notopen') {
      dom.log.append(
        el('div', { class: 'kt-card', style: 'text-align:center;margin:1rem' },
          el('h3', {}, t('rlai.notOpen')),
          el('p', { class: 'kt-hint' }, t('rlai.notOpenHint'))));
    }
  }
  if (g.ok) { dom.sendBtn.disabled = false; if (!generating) dom.input.disabled = false; }
  return g.ok;
}

// ---------------- 挂载 ----------------
function buildDom() {
  const root = el('div', { id: 'mx-rlai-root' });
  const ball = el('button', { class: 'mx-rlai-ball', type: 'button', title: t('rlai.ballTitle'), 'aria-label': t('rlai.ballTitle') }, '✨');
  const panel = el('aside', { class: 'mx-rlai-panel' },
    el('div', { class: 'mx-rlai-head' },
      el('span', { class: 'mx-rlai-mode' }),
      el('button', { class: 'kt-btn mx-rlai-listbtn', type: 'button', title: t('rlai.modeListHint') }, t('rlai.listBtn')),
      el('span', { class: 'mx-rlai-ctx kt-hint' }),
      el('span', { class: 'mx-rlai-headops' },
        el('button', { class: 'kt-btn mx-rlai-save', type: 'button', title: t('rlai.saveSession') }, '💾'),
        el('button', { class: 'kt-btn mx-rlai-clear', type: 'button', title: t('rlai.clear') }, '🧹'),
        el('button', { class: 'kt-btn mx-rlai-min', type: 'button', title: t('rlai.minimize') }, '—'))),
    el('div', { class: 'mx-rlai-log' }),
    el('div', { class: 'mx-rlai-chips hidden' }),
    el('div', { class: 'mx-rlai-inputrow' },
      el('textarea', { id: 'mx-rlai-input', placeholder: t('rlai.placeholder'), rows: 2 }),
      el('button', { class: 'kt-btn primary', id: 'mx-rlai-send', type: 'button' }, t('rlai.send'))),
    el('div', { class: 'mx-rlai-ver' }, 'Moox v' + (() => { try { return chrome.runtime.getManifest().version; } catch { return '?'; } })()));
  const scrim = el('div', { class: 'mx-rlai-scrim' });
  scrim.addEventListener('click', () => { if (panelOpen) toggle(); });   // 点遮罩收起
  root.append(scrim, panel, ball);
  dom = {
    root, ball, panel, scrim,
    modeChip: panel.querySelector('.mx-rlai-mode'),
    listBtn: panel.querySelector('.mx-rlai-listbtn'),
    ctxChip: panel.querySelector('.mx-rlai-ctx'),
    log: panel.querySelector('.mx-rlai-log'),
    chips: panel.querySelector('.mx-rlai-chips'),
    input: panel.querySelector('#mx-rlai-input'),
    sendBtn: panel.querySelector('#mx-rlai-send'),
    saveBtn: panel.querySelector('.mx-rlai-save'),
  };

  ball.addEventListener('click', toggle);
  const btnSave = panel.querySelector('.mx-rlai-save');
  const btnClear = panel.querySelector('.mx-rlai-clear');
  const btnMin = panel.querySelector('.mx-rlai-min');
  btnSave.addEventListener('click', () => saveAsSession());
  btnClear.addEventListener('click', () => {
    ctxReqSeq++; thread = []; anchor = null; ctxText = ''; ctxState = 'idle'; ctxPromise = null;
    saveThread();
    paintHead(); paintLog();
  });
  btnMin.addEventListener('click', toggle);
  // 点击模式 chip 退出当前档位（回到直接提问）；listBtn 切到列表档
  dom.modeChip.addEventListener('click', () => { if (mode !== 'chat') switchMode('chat'); });
  dom.listBtn.addEventListener('click', () => { if (mode !== 'list') switchMode('list'); });
  dom.sendBtn.addEventListener('click', () => {
    if (generating) { if (generating.ctrl) generating.ctrl.abort(); return; }   // 生成中点发送 = 停止（AbortController.abort）
    const v = dom.input.value;
    dom.input.value = '';
    send(v);
  });
  dom.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); dom.sendBtn.click(); }
  });
  return root;
}

function applyOpen() {
  if (!dom) return;
  dom.panel.classList.toggle('open', panelOpen);
  dom.ball.classList.toggle('off', panelOpen);   // 面板展开时隐藏悬浮球
  if (dom.scrim) dom.scrim.classList.toggle('on', panelOpen);
  try { sessionStorage.setItem(OPEN_KEY, panelOpen ? '1' : '0'); } catch { /* 忽略 */ }
  if (panelOpen) {
    paintHead(); paintLog();
    paintGate().then((ok) => { if (ok) { dom.input.disabled = generating ? true : false; dom.sendBtn.disabled = false; dom.input.focus(); } }).catch(() => {});
  }
}

function toggle() {
  const wasOpen = panelOpen;
  panelOpen = !panelOpen;
  applyOpen();
  // 关闭时落盘：此前只在“回复成功”时自动存，用户提前退出就整段丢失
  if (wasOpen) {
    saveThread();
    if (thread.length) saveAsSession({ silent: true }).catch(() => {});
  }
}

/**
 * 挂载悬浮球与面板（readlater.js main() 每次重建后调用；模块级状态不随重建丢失）。
 * 设置 rlAiAssistant !== 'on' 时不渲染（裁决 C：默认关），已挂载的实例随设置关闭移除。
 * hooks.getListItems：返回当前筛选视图条目的 getter（档 2 上下文源）。
 */
export async function initRlAssistant(hooks = {}) {
  getListItems = hooks.getListItems || null;
  getGroupContext = hooks.getGroupContext || null;
  try { settings = await getSettings(); } catch { settings = settings || {}; }
  if (!settings || settings.rlAiAssistant !== 'on') {
    if (dom) { dom.root.remove(); dom = null; }
    return;
  }
  if (dom && dom.root.isConnected) { paintHead(); return; }
  const root = buildDom();
  try { panelOpen = sessionStorage.getItem(OPEN_KEY) === '1'; } catch { panelOpen = false; }
  document.getElementById('root').appendChild(root);
  applyOpen();
  thread = await loadThreadSaved('chat');   // 恢复直接提问档的上次对话
  paintLog();
}

/** 以某条稍后读为锚点打开助手（列表行 ✨ / 阅读视图「问本文」入口） */
export async function openAssistantWithItem(item) {
  if (!dom || !dom.root.isConnected) await initRlAssistant();
  if (!dom) {
    // 设置关闭：给出引导（而非静默）——✨ 按钮不该让用户困惑
    toast(t('rlai.disabledHint'), 'info');
    return;
  }
  if (mode !== 'doc' || !anchor || anchor.id !== item.id) {
    await saveThread();
    mode = 'doc';
    thread = await loadThreadSaved('doc:' + item.id);
    await loadContext(item);
  } else {
    paintHead();
  }
  if (!panelOpen) { panelOpen = true; applyOpen(); }
  else { paintHead(); paintLog(); }
}
