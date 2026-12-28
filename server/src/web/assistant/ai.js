// AI Web 版（/ai）：登录门（邮箱验证码流）→ 三栏工作区（会话列表/流式对话/参数）。
// 从旧实现移植（moox-server.js /ai），契约变化：
//   - 登录改 better-auth cookie 会话（/api/v2/auth/*），注册=邮箱验证码，安全问题/邀请码退役；
//   - 模型 /api/v2/ai/models、对话 /api/v2/ai/chat/completions（服务端代理，model 白名单）；
//   - 会话云同步 /api/v2/ai/sessions（与插件 aiCloud* 同一契约：LWW + 墓碑）。
// 红线：渲染 textContent/转义（P0-3）；CSP 禁内联脚本。
import { initTheme, t, el, api, apiUrl, getApiBase, errMsg, toast, renderNav, currentLang } from '../common.js';
import { renderMarkdown } from '../shared/chat/md.js';
import { makeMessageOps } from '../shared/chat/ops.js';
import { createMessageNode } from '../shared/chat/message.js';

initTheme();
if (new URLSearchParams(location.search).get('embed') === '1') {
  document.body.classList.add('embed');
}
renderNav('ai');

const $ = (id) => document.getElementById(id);

/* ---------- 标签填充（i18n） ---------- */
$('m-sess').textContent = '☰ ' + (currentLang() === 'en' ? 'Sessions' : '会话');
$('m-pane').textContent = '⚙ ' + (currentLang() === 'en' ? 'Params' : '参数');
$('new').textContent = t('ai.newSession');
$('send').textContent = t('ai.send');
$('input').placeholder = t('ai.inputPlaceholder');
$('regen').textContent = t('ai.regen');
$('cop').textContent = t('ai.copyLast');
$('l-model').textContent = t('ai.model');
$('l-temp').textContent = t('ai.temperature');
$('l-mt').textContent = t('ai.maxTokens');
$('l-rounds').textContent = t('ai.rounds');
$('l-sys').textContent = t('ai.systemPrompt');
$('cloud-hint').textContent = t('ai.cloudHint');
$('auth-title').textContent = t('ai.loginTitle');
$('l-btn').textContent = t('auth.login');
$('r-btn').textContent = t('auth.register');
$('r-send').textContent = t('auth.sendCode');
$('s-btn').textContent = t('auth.reset');
$('s-send').textContent = t('auth.sendCode');
labelFor('l-email', 'auth.email', 'l-email');
labelFor('l-pwd', 'auth.password', 'l-pwd');
labelFor('r-email', 'auth.email', 'r-email');
labelFor('r-otp', 'auth.otp', 'r-otp');
labelFor('r-pwd', 'auth.password', 'r-pwd');
labelFor('r-pwd2', 'auth.newPassword', 'r-pwd2');
labelFor('s-email', 'auth.email', 's-email');
labelFor('s-otp', 'auth.otp', 's-otp');
labelFor('s-pwd', 'auth.newPassword', 's-pwd');
$('to-reg').textContent = t('auth.toRegister');
$('to-reset').textContent = t('auth.toReset');
$('back1').textContent = t('auth.backLogin');
$('back2').textContent = t('auth.backLogin');

function labelFor(labelId, dictKey, inputId) {
  const l = $(labelId);
  l.textContent = t(dictKey);
  l.setAttribute('for', inputId);
}

/* ---------- 参数面板（localStorage 记忆，旧实现同键 mxmodel/mxtemp/…） ---------- */
const P = {
  get temp() { const v = parseFloat($('temp').value); return Number.isFinite(v) ? v : 0.7; },
  get mt() { return parseInt($('maxtok').value, 10) || 0; },
  get rounds() { return parseInt($('rounds').value, 10) || 10; },
  get sys() { return $('sys').value.trim(); },
};
for (const k of ['temp', 'maxtok', 'rounds', 'sys', 'model']) {
  const input = $('' + k);
  let sv = null;
  try { sv = localStorage.getItem('mx' + k); } catch { /* 忽略 */ }
  if (sv != null && sv !== '') input.value = sv;
  input.addEventListener('change', () => { try { localStorage.setItem('mx' + k, input.value); } catch { /* 忽略 */ } });
}

/* ---------- 状态 ---------- */
let SESSIONS = [];
let ACTIVE = '';
let GENERATING = null;
let generatingSid = '';          // 当前生成流绑定的会话 id（切换 ACTIVE 后仍能精确中止）
const deletingIds = new Set();   // U-107：正在删除中的会话 id（防重复点击并在重绘间保持按钮禁用态）
const deletedIds = new Set();    // 已确认删除的会话 id：阻断迟到 timer / 流回调 / pull 重新写回

function cur() { return SESSIONS.find((s) => s.id === ACTIVE); }

/* ---------- MD 白名单渲染（先转义后转换，对齐 js/md.js 策略；纯文本进 DOM 前全部 escape） ---------- */
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const renderMd = renderMarkdown;   // 复用 shared/views/chat/md.js（P5-2）
const { messageOps } = makeMessageOps(el);   // 共享操作行（图标/顺序与插件一致）


// 渲染气泡：body.innerHTML 仅来自 renderMd（内容已先 esc）或 esc 纯文本
function nodeFor(m, opts = {}) {
  const s = cur();
  const node = createMessageNode(m, {
    el, t, renderMarkdown, messageOps,
    copyText, stripMarkdown: (x) => String(x || ''),
    // Web 无 PDF 能力：传 undefined 时组件自动隐藏该入口
    exportMarkdownAsPdf: undefined,
    toast,
    title: (s && s.title) || '',
    canEdit: false,
    canDelete: false,
    canRedo: Boolean(opts.last && !GENERATING),
    actions: { regenerate: () => regen() },
  });
  // Web 保留「你 / AI」角色标签（插件气泡无标签），挂在共享气泡内部
  node.bubble.prepend(el('div', { class: 'who', text: m.role === 'user' ? t('common.you') : 'AI' }));
  return node;
}

function copyText(text) {
  navigator.clipboard.writeText(String(text || '')).then(() => toast(t('ai.copied')), () => {});
}
function regen() {
  if (GENERATING) return; // 与旧顶栏 regen 契约一致：生成中忽略，不误停当前流
  return runSend(true);
}

function paintMsgs() {
  const s = cur();
  const log = $('log');
  log.replaceChildren();
  if (!s) { $('ops').hidden = true; return; }
  s.messages.forEach((m, i) => {
    const node = nodeFor(m, { last: i === s.messages.length - 1 });
    log.append(node.bubble, node.ops);
  });
  $('ops').hidden = s.messages.length === 0;
  log.scrollTop = 1e9;
}

function paintList() {
  const list = $('sesslist');
  list.replaceChildren();
  const sorted = SESSIONS.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (!sorted.length) {
    list.append(el('p', { class: 'hint', text: t('ai.noSessions') }));
    return;
  }
  for (const s of sorted) {
    const del = el('button', { class: 'del', type: 'button', text: '🗑', title: t('ai.delConfirm') });
    if (deletingIds.has(s.id)) del.disabled = true;
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      // U-107：先确认 DELETE r.ok 再从本地列表移除；失败保留列表、恢复按钮并 toast 服务端可读错误
      if (deletingIds.has(s.id) || !confirm(t('ai.delConfirm'))) return;
      deletingIds.add(s.id);
      del.disabled = true;
      clearTimeout(pushTimers.get(s.id));
      pushTimers.delete(s.id);
      dirtyIds.delete(s.id);
      saveRetries.delete(s.id);
      if (GENERATING && generatingSid === s.id) {
        try { GENERATING.abort(); } catch { /* 忽略 */ }
      }
      try {
        const r = await api('/api/v2/ai/sessions/' + encodeURIComponent(s.id), { method: 'DELETE' });
        if (!r || !r.ok) throw new Error(errMsg(r, 'HTTP ' + (r && r.status)));
        deletedIds.add(s.id);
        clearTimeout(pushTimers.get(s.id));
        pushTimers.delete(s.id);
        dirtyIds.delete(s.id);
        saveRetries.delete(s.id);
        SESSIONS = SESSIONS.filter((x) => x.id !== s.id);
        if (ACTIVE === s.id) ACTIVE = SESSIONS[0] ? SESSIONS[0].id : '';
        deletingIds.delete(s.id);
        paintList();
        paintMsgs();
      } catch (err) {
        deletingIds.delete(s.id);
        paintList();
        toast((currentLang() === 'en' ? 'Delete failed: ' : '删除失败：') + ((err && err.message) || String(err)), false);
      }
    });
    const row = el('div', { class: 'sess' + (s.id === ACTIVE ? ' on' : ''), 'data-id': s.id },
      el('span', { class: 't', text: s.title || '新对话' }),
      del);
    row.addEventListener('click', () => { ACTIVE = s.id; paintList(); paintMsgs(); closeDrawers(); });
    row.addEventListener('dblclick', () => {
      const name = prompt(t('ai.renamePrompt'), s.title || '');
      if (name == null || !name.trim()) return;
      s.title = name.trim().slice(0, 100);
      saveSoon(s);
      paintList();
    });
    list.append(row);
  }
}

function paintSend() {
  const b = $('send');
  b.textContent = GENERATING ? t('ai.stop') : t('ai.send');
  b.classList.toggle('stop', Boolean(GENERATING));
}

/* ---------- 云同步（契约同 js/common.js aiCloudPush：PUT {title,updatedAt,messages}） ---------- */
const pushTimers = new Map(); // 按会话 id 各自节流：A 会话保存不再取消 B 会话待保存定时器
const dirtyIds = new Set();   // 本地未确认落盘的会话 id（覆盖防抖窗口、PUT 在途窗口与退避重试等待窗口）
const saveRetries = new Map(); // 各会话连续瞬态保存失败次数（成功/删除/用户新编辑时清零）
const MAX_SAVE_RETRIES = 3;
const retryDelayMs = (n) => Math.min(10000, 2500 * Math.pow(2, n - 1));
function canSaveSession(sid, s) {
  return Boolean(s && s.id === sid && !deletingIds.has(sid) && !deletedIds.has(sid) && SESSIONS.some((x) => x.id === sid));
}
function isGeneratingSession(sid) {
  return Boolean(GENERATING && generatingSid === sid);
}
function scheduleSave(s, delayMs) {
  const sid = s.id;
  clearTimeout(pushTimers.get(sid));
  pushTimers.set(sid, setTimeout(async () => {
    pushTimers.delete(sid);
    if (!canSaveSession(sid, s)) {
      dirtyIds.delete(sid);
      saveRetries.delete(sid);
      return;
    }
    if (!s.messages.length) { dirtyIds.delete(sid); return; }
    s.updatedAt = Date.now();
    const onFail = (r, reason) => {
      toast(t('ai.saveFail') + reason, false);
      // A-319：区分瞬态失败与业务拒写；瞬态失败（5xx/408/429/网络异常/超时）有界退避重排，stale/tombstone/权限类 4xx 不重试
      const status = r && typeof r.status === 'number' ? r.status : 0;
      const transient = !r || status === 0 || status >= 500 || status === 408 || status === 429;
      const n = saveRetries.get(sid) || 0;
      if (transient && n < MAX_SAVE_RETRIES && canSaveSession(sid, s)) {
        saveRetries.set(sid, n + 1);
        scheduleSave(s, retryDelayMs(n + 1)); // dirtyIds 保持置位，重试等待期间 pullSessions 不覆盖本地未同步编辑
      } else {
        // A-323：达到重试上限或业务拒写时仍保留 dirtyIds（本地未确认保存的编辑仍在 SESSIONS），
        // 避免后续 focus/visibilitychange 的 pullSessions 用服务端旧快照覆盖本地未落盘内容；
        // 下次用户编辑（saveSoon）会重置失败计数再次尝试，确认保存成功后才清除 dirtyIds。
        saveRetries.delete(sid);
      }
    };
    try {
      const r = await api('/api/v2/ai/sessions/' + encodeURIComponent(sid), {
        method: 'PUT',
        body: { title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, messages: s.messages },
      });
      if (!r || !r.ok || r.json?.saved === false) {
        // 拒写必须提示且不假装已保存；stale/tombstone 也不整表 pullSessions 覆盖本地未落盘编辑（防分叉/丢消息）
        const reason = r?.json?.reason ? `（${r.json.reason}）` : '';
        onFail(r, reason);
        return;
      }
      saveRetries.delete(sid);
      dirtyIds.delete(sid);
      paintList();
      if (ACTIVE === sid && !GENERATING) paintMsgs();
    } catch {
      onFail(null, '');
    }
  }, delayMs));
}
function saveSoon(s) {
  if (!s || !s.id || !canSaveSession(s.id, s)) return;
  dirtyIds.add(s.id);
  saveRetries.delete(s.id); // 用户新编辑开启新一轮保存尝试
  scheduleSave(s, 900);
}

async function pullSessions() {
  try {
    const r = await api('/api/v2/ai/sessions?full=1');
    if (r.status === 401) { showAuth(t('ai.sessionExpired')); return; }
    if (!r.ok) return;
    const serverList = (r.json?.sessions ?? []).filter((s) => s && s.id && !deletedIds.has(s.id));
    // A-309：本地防抖/在途/dirty/生成中的会话保留本地对象引用，避免被服务端旧快照覆盖未落盘编辑
    const keepLocal = (ls) => Boolean(ls && ls.id && !deletedIds.has(ls.id) && !deletingIds.has(ls.id)
      && (pushTimers.has(ls.id) || dirtyIds.has(ls.id) || isGeneratingSession(ls.id)));
    const prevSessions = SESSIONS;
    const prevById = new Map(prevSessions.map((ls) => [ls.id, ls]));
    const merged = [];
    const mergedIds = new Set();
    for (const rs of serverList) {
      const ls = prevById.get(rs.id);
      const chosen = keepLocal(ls) ? ls : rs;
      if (!mergedIds.has(chosen.id)) { mergedIds.add(chosen.id); merged.push(chosen); }
    }
    for (const ls of prevSessions) {
      if (keepLocal(ls) && !mergedIds.has(ls.id)) { mergedIds.add(ls.id); merged.push(ls); }
    }
    SESSIONS = merged;
    if (!SESSIONS.find((s) => s.id === ACTIVE)) ACTIVE = SESSIONS[0] ? SESSIONS[0].id : '';
    if (!ACTIVE && !SESSIONS.length) newSession(true);
    paintList();
    paintMsgs();
  } catch { /* 网络失败下次 focus 重拉 */ }
}

function newSession(silent) {
  const s = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
  SESSIONS.push(s);
  ACTIVE = s.id;
  paintList();
  paintMsgs();
  if (!silent) $('input').focus();
  return s;
}

/* ---------- 对话（流式 SSE；429 展示配额口径；N-116 断流 partial 持久化与客户端超时） ---------- */
const FIRST_BYTE_TIMEOUT_MS = 30000;
const STREAM_IDLE_TIMEOUT_MS = 60000;

function idleTimeoutMs() {
  // 测试钩子：默认严格 60000ms；仅在显式设置正数 window.__MOOX_AI_TEST_TIMEOUT_MS 时覆盖空闲超时
  try {
    const override = Number(window.__MOOX_AI_TEST_TIMEOUT_MS);
    if (Number.isFinite(override) && override > 0) return override;
  } catch { /* 忽略 */ }
  return STREAM_IDLE_TIMEOUT_MS;
}

function interruptSuffix(isTimeout) {
  if (currentLang() === 'en') {
    return isTimeout
      ? '\n\n> [Reply interrupted: connection timed out; partial reply preserved]'
      : '\n\n> [Reply interrupted: connection closed early; partial reply preserved]';
  }
  return isTimeout
    ? '\n\n> [回复中断（连接超时，已保留已生成内容）]'
    : '\n\n> [回复中断（连接提前结束，已保留已生成内容）]';
}
function buildRequestMessages() {
  const s = cur();
  const hist = s ? s.messages.filter((m) => m.role !== 'system').slice(-P.rounds * 2) : [];
  return [{ role: 'system', content: P.sys || (currentLang() === 'en'
    ? 'You are the Moox AI assistant; answer with a clear conclusion first, then expand.'
    : '你是 Moox AI 助手，回答条理清晰、先结论后展开。') }].concat(hist);
}

function send() {
  if (GENERATING) { GENERATING.abort(); return; } // 发送键在生成中兼作停止键（保持原交互）
  return runSend(false);
}

async function runSend(isRegen) {
  if (GENERATING) return;
  let s = cur();
  if (!s) {
    if (isRegen) return;
    s = newSession(true);
  }
  // 重新生成弹出的旧回答先暂存：失败/中断时完整还原，绝不白丢用户原回复
  const removedAssistants = [];
  if (isRegen) {
    while (s.messages.length && s.messages[s.messages.length - 1].role === 'assistant') removedAssistants.unshift(s.messages.pop());
    if (!s.messages.length || s.messages[s.messages.length - 1].role !== 'user') {
      s.messages.push(...removedAssistants);
      return;
    }
  } else {
    const text = $('input').value.trim();
    if (!text) return;
    $('input').value = '';
    s.messages.push({ role: 'user', content: text, at: Date.now() });
    if (s.title === '新对话') { s.title = text.slice(0, 20); paintList(); }
    saveSoon(s);
  }
  paintMsgs();
  const live = nodeFor({ role: 'assistant', content: '' }, { stream: true });
  const holder = live.bubble;
  live.body.textContent = '…';
  $('log').append(holder);
  $('log').scrollTop = 1e9;
  const ctrl = new AbortController();
  GENERATING = ctrl;
  generatingSid = s.id;
  paintSend();
  let full = '';
  let failed = false;
  let timedOut = false;
  let lastErr = null;
  let timer = null;
  let reader = null;
  let gotFirstChunk = false;
  const armTimer = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      try { ctrl.abort(); } catch { /* 忽略 */ }
    }, ms);
  };
  armTimer(FIRST_BYTE_TIMEOUT_MS); // 首包预算：从发出 fetch 起到收到首个 SSE 数据块
  try {
    const reqMessages = buildRequestMessages();
    const body = { model: $('model').value || undefined, messages: reqMessages, stream: true, temperature: P.temp };
    if (P.mt > 0) body.max_tokens = P.mt;
    const res = await fetch(apiUrl('/api/v2/ai/chat/completions'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: getApiBase() ? 'include' : 'same-origin',
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      const message = j?.error?.message || j?.errmsg || j?.message || ('HTTP ' + res.status);
      const err = new Error(message);
      err.status = res.status;
      err.quota = j?.quota;
      err.used = j?.used;
      throw err;
    }
    const ctype = res.headers.get('content-type') || '';
    const isSse = /text\/event-stream/.test(ctype);
    if (!isSse) {
      const data = await res.json();
      if (data?.error) {
        const err = new Error(String(data.error.message || data.error));
        err.interrupted = true;
        throw err;
      }
      full = data?.choices?.[0]?.message?.content ?? '';
      if (!full) throw new Error(currentLang() === 'en' ? 'Empty AI response' : 'AI 返回为空');
    } else {
      reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let curEv = '';
      let doneReceived = false;
      outer: for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!gotFirstChunk || (value && value.byteLength > 0)) {
          gotFirstChunk = true;
          armTimer(idleTimeoutMs()); // 每收到有效字节重置空闲计时器
        }
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line === '') { curEv = ''; continue; }
          if (line.startsWith('event:')) { curEv = line.slice(6).trim(); continue; }
          if (!line.startsWith('data:')) continue;
          const d = line.slice(5).trim();
          if (d === '[DONE]') { doneReceived = true; break outer; }
          let j = null;
          try { j = JSON.parse(d); } catch { continue; } // 非 JSON 半截行忽略
          const isErrFrame = curEv === 'error' || Boolean(j && j.error);
          if (isErrFrame) {
            const raw = j?.error;
            const em = typeof raw === 'string' ? raw : (raw?.message || j?.message || 'AI upstream error');
            const err = new Error(String(em));
            err.upstreamError = true;
            err.interrupted = true;
            err.partial = full;
            throw err;
          }
          curEv = '';
          const delta = j?.choices?.[0]?.delta?.content || '';
          if (delta) {
            full += delta;
            live.body.innerHTML = renderMd(full);
            $('log').scrollTop = 1e9;
          }
        }
      }
      if (!doneReceived) {
        const err = new Error(currentLang() === 'en' ? 'Reply interrupted (stream closed before [DONE])' : '回复中断（流在完成前结束，未收到 [DONE]）');
        err.interrupted = true;
        err.partial = full;
        throw err;
      }
    }
  } catch (e) {
    if (e.name === 'AbortError' && ctrl.signal.aborted && !timedOut) {
      // 用户主动点停止按钮：保留已生成正文（空则优先还原旧回复），正常落盘
    } else {
      failed = true;
      if (timedOut) {
        const terr = new Error(currentLang() === 'en'
          ? 'Reply timed out (connection idle or first byte timeout)'
          : '回复超时（连接超时或首包超时）');
        terr.interrupted = true;
        terr.partial = full;
        lastErr = terr;
      } else {
        lastErr = e;
        if (lastErr && typeof lastErr === 'object' && !lastErr.status) lastErr.interrupted = true;
      }
    }
  } finally {
    clearTimeout(timer);
    timer = null;
    if (reader) {
      try { await reader.cancel(); } catch { /* 已关闭/已释放时忽略 */ }
      try { reader.releaseLock(); } catch { /* 忽略 */ }
    }
  }
  if (GENERATING === ctrl) { GENERATING = null; generatingSid = ''; }
  paintSend();
  if (deletedIds.has(s.id) || !SESSIONS.some((x) => x.id === s.id)) return;
  s.updatedAt = Date.now();
  if (failed) {
    const errMsgText = lastErr?.message || String(lastErr || 'error');
    if (full.trim()) {
      // 非用户停止的断流/超时/上游 error/网络异常：保留已生成 partial 推入 s.messages 落盘（含 regen 场景，
      // 与扩展 aipage 对齐保留本次新生成 partial 并标注中断，不恢复旧回复以免与 partial 重复），更新 updatedAt 防 LWW 覆盖。
      s.messages.push({ role: 'assistant', content: full + interruptSuffix(timedOut), at: Date.now() });
      s.updatedAt = Date.now();
      saveSoon(s);
      paintMsgs();
      toast(errMsgText, false);
    } else {
      // 尚未生成任何正文：恢复 regen 弹出的旧回复（若有）并提示失败原因
      if (removedAssistants.length) s.messages.push(...removedAssistants);
      s.updatedAt = Date.now();
      saveSoon(s);
      paintMsgs();
      toast(errMsgText, false);
    }
    if (lastErr?.status === 429) {
      toast(eQuotaHint(lastErr), false);
    }
    return;
  }
  let content = full;
  if (!content) {
    if (removedAssistants.length) {
      s.messages.push(...removedAssistants);
    } else {
      content = currentLang() === 'en' ? '(stopped)' : '（已停止）';
    }
  }
  if (content) s.messages.push({ role: 'assistant', content, at: Date.now() });
  s.updatedAt = Date.now();
  saveSoon(s);
  paintMsgs();
}

function eQuotaHint(err) {
  return err?.used != null ? `${t('ai.quotaHint')}（${err.used}/${err.quota}）` : t('ai.quotaHint');
}

/* ---------- 模型/配额 ---------- */
async function loadModels() {
  try {
    const r = await api('/api/v2/ai/models');
    if (!r.ok) return;
    const sel = $('model');
    sel.replaceChildren();
    for (const m of r.json?.models ?? []) sel.append(new Option(m.label || m.id, m.id));
    let saved = null;
    try { saved = localStorage.getItem('mxmodel'); } catch { /* 忽略 */ }
    if (saved && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
  } catch { /* 403/401 已由门控处理 */ }
}

async function loadQuota() {
  try {
    const r = await api('/api/v2/me/usage');
    if (!r.ok || !r.json?.ai) return;
    const ai = r.json.ai;
    const bar = $('quota-bar');
    const fill = bar.querySelector('i');
    const pct = ai.quota > 0 ? Math.min(100, Math.round((ai.used / ai.quota) * 100)) : 0;
    bar.hidden = false;
    fill.style.width = pct + '%';
    fill.className = pct >= 100 ? 'full' : pct >= 80 ? 'warn' : '';
    $('quota-text').textContent = `${ai.used} / ${ai.quota} · ${ai.date}`;
  } catch { /* 忽略 */ }
}

/* ---------- 登录门三态切换 ---------- */
function switchTab(id) {
  for (const x of ['a-login', 'a-reg', 'a-reset']) $(x).hidden = x !== id;
  $('a-msg').textContent = '';
}
$('to-reg').addEventListener('click', (e) => { e.preventDefault(); switchTab('a-reg'); });
$('to-reset').addEventListener('click', (e) => { e.preventDefault(); switchTab('a-reset'); });
$('back1').addEventListener('click', (e) => { e.preventDefault(); switchTab('a-login'); });
$('back2').addEventListener('click', (e) => { e.preventDefault(); switchTab('a-login'); });

// A-322：进入未登录态或登录/注册进入新会话前，清空上一账号的保存定时器/脏标记/内存会话并中止在途生成流，杜绝跨账号串写。
function resetSessionState() {
  for (const timer of pushTimers.values()) clearTimeout(timer);
  pushTimers.clear();
  dirtyIds.clear();
  saveRetries.clear();
  if (GENERATING) {
    try { GENERATING.abort(); } catch { /* 忽略 */ }
    GENERATING = null;
    generatingSid = '';
  }
  deletingIds.clear();
  deletedIds.clear();
  SESSIONS = [];
  ACTIVE = '';
  paintSend();
  paintList();
  paintMsgs();
}

function showApp() {
  resetSessionState();
  $('auth').hidden = true;
  $('app').hidden = false;
  loadModels();
  loadQuota();
  pullSessions();
}

function showAuth(msg) {
  resetSessionState();
  $('app').hidden = true;
  $('auth').hidden = false;
  if (msg) $('a-msg').textContent = msg;
}

/* 登录 */
$('l-btn').addEventListener('click', async () => {
  const email = $('l-email').value.trim();
  const pwd = $('l-pwd').value;
  if (!email || !pwd) { $('a-msg').textContent = t('auth.needEmailPwd'); return; }
  $('a-msg').textContent = '…';
  try {
    const r = await api('/api/v2/auth/sign-in/email', { method: 'POST', body: { email, password: pwd } });
    if (!r.ok) { $('a-msg').textContent = errMsg(r, 'HTTP ' + r.status); return; }
    $('a-msg').textContent = '';
    showApp();
  } catch (e) {
    $('a-msg').textContent = (e && e.message) ? String(e.message) : String(e || '请求失败');
  }
});

/* 注册：邮箱 → 发码（注册接口已自动发一封，此处可重发） → 验证即建会话 */
$('r-send').addEventListener('click', async () => {
  const email = $('r-email').value.trim();
  const pwd = $('r-pwd').value;
  if (!email || !pwd) { $('a-msg').textContent = t('auth.needEmailPwd'); return; }
  $('r-send').disabled = true;
  $('r-send').textContent = t('auth.sending');
  // 先建号再发码（对齐插件端 account.js 同构旅程）：服务端 sign-up 自动发首码；
  // send-verification-otp 对不存在邮箱 200 但不落码（枚举保护）——未建号用户将永远收不到码。
  // sign-up 幂等（重复邮箱同样 200 合成，不泄露存在性）；主动补发保证重发场景也有新码。
  try {
    const su = await api('/api/v2/auth/sign-up/email', { method: 'POST', body: { email, password: pwd, name: email.split('@')[0] } });
    const r = su.ok
      ? await api('/api/v2/auth/email-otp/send-verification-otp', { method: 'POST', body: { email, type: 'email-verification' } })
      : su;
    $('a-msg').textContent = r.ok ? t('auth.codeSent') : errMsg(r, 'HTTP ' + r.status);
  } catch (e) {
    $('a-msg').textContent = (e && e.message) ? String(e.message) : String(e || '请求失败');
  } finally {
    $('r-send').disabled = false;
    $('r-send').textContent = t('auth.sendCode');
  }
});

$('r-btn').addEventListener('click', async () => {
  const email = $('r-email').value.trim();
  const otp = $('r-otp').value.trim();
  const pwd = $('r-pwd').value;
  if (pwd !== $('r-pwd2').value) { $('a-msg').textContent = t('auth.pwdMismatch'); return; }
  // 两步：sign-up（建号，token 恒 null）→ verify-email（正确验证码即建立 cookie 会话）
  try {
    const su = await api('/api/v2/auth/sign-up/email', { method: 'POST', body: { email, password: pwd, name: email.split('@')[0] } });
    if (!su.ok) { $('a-msg').textContent = errMsg(su, 'HTTP ' + su.status); return; }
    const vf = await api('/api/v2/auth/email-otp/verify-email', { method: 'POST', body: { email, otp } });
    if (!vf.ok) { $('a-msg').textContent = errMsg(vf, 'HTTP ' + vf.status); return; }
    $('a-msg').textContent = '';
    showApp();
  } catch (e) {
    $('a-msg').textContent = (e && e.message) ? String(e.message) : String(e || '请求失败');
  }
});

/* 找回：request-password-reset → reset-password（成功即吊销全部会话） → 回登录 */
$('s-send').addEventListener('click', async () => {
  const email = $('s-email').value.trim();
  if (!email) { $('a-msg').textContent = t('auth.needEmailPwd'); return; }
  $('s-send').disabled = true;
  $('s-send').textContent = t('auth.sending');
  try {
    const r = await api('/api/v2/auth/email-otp/request-password-reset', { method: 'POST', body: { email } });
    $('a-msg').textContent = r.ok ? t('auth.codeSent') : errMsg(r, 'HTTP ' + r.status);
  } catch (e) {
    $('a-msg').textContent = (e && e.message) ? String(e.message) : String(e || '请求失败');
  } finally {
    $('s-send').disabled = false;
    $('s-send').textContent = t('auth.sendCode');
  }
});

$('s-btn').addEventListener('click', async () => {
  const email = $('s-email').value.trim();
  const otp = $('s-otp').value.trim();
  const pwd = $('s-pwd').value;
  try {
    const r = await api('/api/v2/auth/email-otp/reset-password', { method: 'POST', body: { email, otp, password: pwd } });
    if (!r.ok) { $('a-msg').textContent = errMsg(r, 'HTTP ' + r.status); return; }
    switchTab('a-login');
    $('a-msg').textContent = currentLang() === 'en' ? 'Password reset — sign in with the new password' : '密码已重置，请用新密码登录';
  } catch (e) {
    $('a-msg').textContent = (e && e.message) ? String(e.message) : String(e || '请求失败');
  }
});

/* ---------- 交互 ---------- */
$('send').addEventListener('click', send);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
$('new').addEventListener('click', () => newSession());
$('regen').addEventListener('click', () => { regen(); });
$('cop').addEventListener('click', () => {
  const s = cur();
  if (!s || !s.messages.length) return;
  navigator.clipboard.writeText(s.messages[s.messages.length - 1].content).then(() => toast(t('ai.copied')), () => {});
});
$('log').addEventListener('click', (e) => {
  const pre = e.target.closest && e.target.closest('.body');
  if (!pre) return;
  const code = pre.querySelector('pre code');
  if (code && (e.target.tagName === 'PRE' || e.target.tagName === 'CODE')) {
    navigator.clipboard.writeText(code.textContent).then(() => toast(t('ai.codeCopied')), () => {});
  }
});
/* ---------- 移动抽屉（N-125）：窄屏遮罩、点击外部/Esc 关闭、左右互斥、aria-expanded ---------- */
const drawerMedia = window.matchMedia ? window.matchMedia('(max-width: 768px)') : null;
const isDrawerOverlayMode = () => (drawerMedia ? drawerMedia.matches : window.innerWidth <= 768);

function syncDrawerUi() {
  const overlay = isDrawerOverlayMode();
  const sideOpen = overlay && $('side').classList.contains('open');
  const paneOpen = overlay && $('pane').classList.contains('open');
  $('m-sess').setAttribute('aria-expanded', sideOpen ? 'true' : 'false');
  $('m-pane').setAttribute('aria-expanded', paneOpen ? 'true' : 'false');
  const mbar = document.querySelector('.mbar');
  const mbarBottom = mbar ? Math.max(0, Math.round(mbar.getBoundingClientRect().bottom)) : 49;
  if (overlay) {
    $('side').style.top = mbarBottom + 'px';
    $('pane').style.top = mbarBottom + 'px';
  } else {
    $('side').style.top = '';
    $('pane').style.top = '';
  }
  let mask = document.querySelector('body > .assistant-drawer-mask');
  if (sideOpen || paneOpen) {
    if (!mask) {
      mask = el('div', { class: 'assistant-drawer-mask' });
      mask.addEventListener('click', (e) => { if (e.target === mask) closeDrawers(); });
      document.body.append(mask);
    }
    mask.classList.toggle('for-side', sideOpen);
    mask.classList.toggle('for-pane', paneOpen);
    mask.style.top = mbarBottom + 'px';
  } else if (mask) {
    mask.remove();
  }
}

function closeDrawers() {
  $('side').classList.remove('open');
  $('pane').classList.remove('open');
  syncDrawerUi();
}

$('m-sess').addEventListener('click', () => {
  const open = !$('side').classList.contains('open');
  closeDrawers();
  if (open) $('side').classList.add('open');
  syncDrawerUi();
});
$('m-pane').addEventListener('click', () => {
  const open = !$('pane').classList.contains('open');
  closeDrawers();
  if (open) $('pane').classList.add('open');
  syncDrawerUi();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawers(); });
if (drawerMedia && drawerMedia.addEventListener) drawerMedia.addEventListener('change', () => closeDrawers());
window.addEventListener('resize', () => { if (document.querySelector('body > .assistant-drawer-mask')) syncDrawerUi(); });
syncDrawerUi();

/* 软键盘避让（窄屏 + 输入框聚焦时）：visualViewport 变化或聚焦后把输入框滚入可视区 */
if (window.visualViewport) {
  const keepInputVisible = () => {
    if (window.innerWidth > 900 || $('app').hidden || document.activeElement !== $('input')) return;
    try { $('input').scrollIntoView({ block: 'end' }); } catch { /* 忽略 */ }
  };
  window.visualViewport.addEventListener('resize', keepInputVisible);
  $('input').addEventListener('focus', () => { setTimeout(keepInputVisible, 120); });
}
window.addEventListener('focus', () => { if (!GENERATING && !$('app').hidden) pullSessions(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && !GENERATING && !$('app').hidden) pullSessions(); });

/* ---------- 启动：get-session 200+null=未登录（better-auth 契约，CONTRACT §3.5） ---------- */
(async () => {
  try {
    const r = await api('/api/v2/auth/get-session');
    if (r.ok && r.json && r.json.user) showApp();
    else showAuth(t('ai.needLogin'));
  } catch (e) {
    const fallback = currentLang() === 'en' ? 'Session check failed; please retry or sign in' : '会话状态检查失败，请重试或登录';
    const detail = e && e.message ? String(e.message) : '';
    showAuth(detail ? `${fallback}：${detail}` : fallback);
  }
})();
