// Web 用户中心（/account，登录即可用，不限 admin）：单列四卡页。
// 数据源（全部既有端点，CONTRACT §3.5/§3.6/§3.7/§3.8/§3.12/§11.3）：
//   GET /api/v2/auth/get-session     登录态 + user.role（控制台入口仅 admin 显示）
//   GET /api/v2/me/usage             账号/方案/entitlements 五项 + usage 三项（进度条三色阈值与插件 uc-bar 同语义）
//   GET /api/v2/auth/list-sessions   会话列表（无 token 原值；服务端标注 current）
//   POST /api/v2/auth/revoke-session {id}       吊销单个
//   POST /api/v2/auth/revoke-other-sessions     吊销除当前外全部（确认框）
//   POST /api/v2/auth/sign-out                  退出登录 → /login
// 红线：渲染全 textContent/createElement（零 innerHTML 拼接）；主题/语言偏好与全站同源
//（localStorage.mxWebTheme / mxWebLang，复用 common.js initTheme/toggleLang）；i18n 自包含小字典（zh/en）。
import { initTheme, getThemePref, setThemePref, el, api, errMsg, toggleLang, toast, renderAccountGate } from '../common.js';

initTheme();

const $ = (id) => document.getElementById(id);

/* ---------- 自包含小字典（zh/en 同步落键；语言键沿用 mxWebLang，切换复用 common.js toggleLang 整页刷新） ---------- */
const DICT = {
  zh: {
    'ac.title': '用户中心',
    'ac.backAi': '← AI 助手',
    'ac.app': '工作台',
    'ac.backConsole': '控制台',
    'ac.loading': '加载中…',
    'ac.loadFail': '加载失败',
    'ac.retry': '重试',
    'ac.theme': '主题',
    // 卡 1 账号信息
    'ac.card.profile': '账号信息',
    'ac.role.admin': '管理员',
    'ac.role.user': '用户',
    'ac.createdAt': '注册时间',
    'ac.plan': '当前方案',
    'ac.plan.until': '到期',
    'ac.plan.expired': '已过期',
    // 卡 2 订阅与用量
    'ac.card.sub': '订阅与用量',
    'ac.ents.title': '权益',
    'ac.ent.ai': 'AI 总结 / 日',
    'ac.ent.devices': '设备数上限',
    'ac.ent.syncTabs': '标签页同步',
    'ac.ent.syncReadlater': '稍后读同步',
    'ac.ent.capacity': '云端容量',
    'ac.times': '{0} 次',
    'ac.on': '开启',
    'ac.off': '关闭',
    'ac.usage.title': '用量',
    'ac.usage.ai': 'AI 总结（今日）',
    'ac.usage.devices': '设备数',
    'ac.usage.capacity': '云端容量',
    // 卡 3 设备与会话
    'ac.card.sess': '设备与会话',
    'ac.sess.current': '当前',
    'ac.sess.revoke': '吊销',
    'ac.sess.revokeAll': '吊销全部其他会话',
    'ac.sess.confirmAll': '吊销除当前设备外全部其他会话？',
    'ac.confirm.cancel': '取消',
    'ac.confirm.ok': '确认',
    'ac.sess.revoked': '已吊销',
    'ac.sess.empty': '暂无其他会话',
    // 卡 4 退出登录
    'ac.card.out': '退出登录',
    'ac.out.desc': '退出当前浏览器的登录会话；其他设备不受影响。',
    'ac.out.btn': '退出登录',
  },
  en: {
    'ac.title': 'Account',
    'ac.backAi': '← AI Assistant',
    'ac.app': 'Workspace',
    'ac.backConsole': 'Console',
    'ac.loading': 'Loading…',
    'ac.loadFail': 'Failed to load',
    'ac.retry': 'Retry',
    'ac.theme': 'Theme',
    // Card 1 profile
    'ac.card.profile': 'Account',
    'ac.role.admin': 'Administrator',
    'ac.role.user': 'User',
    'ac.createdAt': 'Registered',
    'ac.plan': 'Plan',
    'ac.plan.until': 'renews',
    'ac.plan.expired': 'expired',
    // Card 2 subscription & usage
    'ac.card.sub': 'Subscription & Usage',
    'ac.ents.title': 'Entitlements',
    'ac.ent.ai': 'AI summaries / day',
    'ac.ent.devices': 'Device limit',
    'ac.ent.syncTabs': 'Tab sync',
    'ac.ent.syncReadlater': 'Read-later sync',
    'ac.ent.capacity': 'Cloud capacity',
    'ac.times': '{0}',
    'ac.on': 'On',
    'ac.off': 'Off',
    'ac.usage.title': 'Usage',
    'ac.usage.ai': 'AI summaries (today)',
    'ac.usage.devices': 'Devices',
    'ac.usage.capacity': 'Cloud capacity',
    // Card 3 devices & sessions
    'ac.card.sess': 'Devices & Sessions',
    'ac.sess.current': 'Current',
    'ac.sess.revoke': 'Revoke',
    'ac.sess.revokeAll': 'Revoke all other sessions',
    'ac.sess.confirmAll': 'Revoke all sessions except the current device?',
    'ac.confirm.cancel': 'Cancel',
    'ac.confirm.ok': 'Confirm',
    'ac.sess.revoked': 'Revoked',
    'ac.sess.empty': 'No other sessions',
    // Card 4 sign out
    'ac.card.out': 'Sign out',
    'ac.out.desc': 'Sign out this browser session; other devices stay signed in.',
    'ac.out.btn': 'Sign out',
  },
};

/* ---------- 语言（自包含 t()；键与 common.js 同一 localStorage.mxWebLang） ---------- */
let lang = 'zh';
try { lang = localStorage.getItem('mxWebLang') === 'en' ? 'en' : 'zh'; } catch { /* 忽略 */ }

function t(key, args) {
  const table = DICT[lang] ?? DICT.zh;
  let s = table[key] ?? DICT.zh[key] ?? key;
  if (args) for (let i = 0; i < args.length; i++) s = s.replace('{' + i + '}', String(args[i]));
  return s;
}

document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
document.title = 'Moox · ' + t('ac.title');

/* ---------- 顶部静态区：标题 / 语言 pill（中/EN，与控制台同款）/ 三态主题按钮 ---------- */
$('ac-title').textContent = t('ac.title');

// 语言 pill：两段同显（中 / EN），当前语言段 accent 高亮；点击另一段 → common.js toggleLang（写 mxWebLang + 整页刷新）
(function buildLangPill() {
  const wrap = $('ac-lang');
  for (const [code, label] of [['zh', '中'], ['en', 'EN']]) {
    const seg = el('button', {
      class: 'lang-seg' + (lang === code ? ' on' : ''),
      'aria-pressed': lang === code ? 'true' : 'false',
      text: label,
    });
    seg.addEventListener('click', () => { if (lang !== code) toggleLang(); });
    wrap.append(seg);
  }
})();

// 主题三态按钮（auto → light → dark；与登录页同款图标符号，偏好键 mxWebTheme 同源）
const THEME_ICON = { auto: '◐', light: '☀', dark: '☾' };
function paintThemeBtn() {
  const p = getThemePref();
  $('ac-theme').textContent = THEME_ICON[p] ?? THEME_ICON.auto;
  $('ac-theme').title = t('ac.theme') + ': ' + p;
}
paintThemeBtn();
$('ac-theme').addEventListener('click', () => {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(getThemePref()) + 1) % order.length];
  setThemePref(next);
  paintThemeBtn();
});

/* ---------- 工具（全 textContent 渲染；日期/字节格式化，颜色一律走 class 不散落 hex） ---------- */
function fmtDate(sec) {
  const d = new Date(Number(sec) * 1000);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN', { hour12: false }) : '—';
}
function fmtIso(v) {
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN', { hour12: false }) : '—';
}
function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n) || 0;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? String(v) : v.toFixed(1)) + ' ' + units[i];
}
/** 用量进度条（三色阈值与插件 uc-bar 同语义：<80 accent / ≥80 橙 / 100 红；limit≤0 视为 0%） */
function usageBar(label, used, limit, fmt) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const row = el('div');
  const head = el('div', { class: 'acct-usage-head' });
  head.append(el('span', { text: label }));
  head.append(el('b', { text: fmt(used) + ' / ' + fmt(limit) }));
  const bar = el('div', { class: 'uc-bar', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100' });
  bar.append(el('i', { class: pct >= 100 ? 'full' : pct >= 80 ? 'warn' : '' }));
  row.append(head, bar);
  return row;
}
function kvRow(k, v) {
  return el('div', {}, el('dt', { text: k }), el('dd', { text: v }));
}

/* ---------- 状态 ---------- */
const state = { me: null, usage: null, sessions: [] };

function renderLoading() {
  for (const id of ['card-profile', 'card-sub', 'card-sess', 'card-out']) {
    $(id).replaceChildren(el('p', { class: 'hint', text: t('ac.loading') }));
  }
}

function renderError(msg) {
  for (const id of ['card-sub', 'card-sess', 'card-out']) $(id).replaceChildren();
  const box = $('card-profile');
  box.replaceChildren();
  box.append(el('p', { class: 'hint', text: msg }));
  box.append(el('button', { class: 'kt-btn', text: t('ac.retry'), onclick: () => void load() }));
}

/** 顶部返回链接：控制台（/console）仅 admin（get-session 的 user.role 判断） */
function renderLinks() {
  const nav = $('ac-links');
  nav.replaceChildren();
  nav.append(el('a', { href: '/app', text: t('ac.app') }));   // Web 工作台（清单 + 稍后读）
  if ((state.me?.role ?? 'user') === 'admin') nav.append(el('a', { href: '/console', text: t('ac.backConsole') }));
}

/* ---------- 卡 1 账号信息：邮箱（大字）+ 角色徽标 + 注册时间 + 方案徽标（plan + 到期） ---------- */
function renderProfile() {
  const { user, plan, planName, status, periodEnd, createdAt } = state.usage;
  const box = $('card-profile');
  box.replaceChildren();
  box.append(el('h2', { text: t('ac.card.profile') }));
  box.append(el('p', { class: 'acct-email', text: user?.email ?? '—' }));

  const badges = el('div', { class: 'acct-badges' });
  badges.append(el('span', {
    class: 'uc-badge ' + ((state.me?.role ?? 'user') === 'admin' ? 'acc' : ''),
    text: (state.me?.role ?? 'user') === 'admin' ? t('ac.role.admin') : t('ac.role.user'),
  }));
  // 方案徽标：active 的付费方案 = accent 高亮；free = 中性；过期 = 红色（含「已过期」标注）
  const expired = status === 'expired';
  const planCls = expired ? 'uc-badge off' : plan === 'free' ? 'uc-badge' : 'uc-badge acc';
  let planText = planName ?? plan ?? 'free';
  if (expired) planText += ' · ' + t('ac.plan.expired');
  else if (periodEnd > 0) planText += ' · ' + t('ac.plan.until') + ' ' + fmtIso(periodEnd);
  badges.append(el('span', { class: planCls, text: planText }));
  box.append(badges);

  const kv = el('dl', { class: 'acct-kv' });
  kv.append(kvRow(t('ac.createdAt'), fmtDate(createdAt)));
  box.append(kv);
}

/* ---------- 卡 2 订阅与用量：entitlements 五项清单 + usage 三项进度条 ---------- */
function renderSub() {
  const { entitlements: ent, usage } = state.usage;
  const box = $('card-sub');
  box.replaceChildren();
  box.append(el('h2', { text: t('ac.card.sub') }));

  box.append(el('h3', { text: t('ac.ents.title') }));
  const ents = el('dl', { class: 'acct-ents' });
  const boolText = (b) => (b ? t('ac.on') : t('ac.off'));
  for (const [k, v] of [
    [t('ac.ent.ai'), t('ac.times', [String(ent.aiSummariesDaily)])],
    [t('ac.ent.devices'), String(ent.devices)],
    [t('ac.ent.syncTabs'), boolText(ent.syncTabs)],
    [t('ac.ent.syncReadlater'), boolText(ent.syncReadlater)],
    [t('ac.ent.capacity'), fmtBytes(ent.capacityBytes)],
  ]) {
    ents.append(el('div', { class: 'acct-ent' }, el('dt', { text: k }), el('dd', { text: v })));
  }
  box.append(ents);

  box.append(el('h3', { text: t('ac.usage.title') }));
  const usageBox = el('div', { class: 'acct-usage' });
  usageBox.append(usageBar(t('ac.usage.ai'), usage.aiUsedToday, ent.aiSummariesDaily, (n) => String(n)));
  usageBox.append(usageBar(t('ac.usage.devices'), usage.devicesActive, ent.devices, (n) => String(n)));
  usageBox.append(usageBar(t('ac.usage.capacity'), usage.bytesUsed, ent.capacityBytes, fmtBytes));
  box.append(usageBox);
}

/* ---------- 卡 3 设备与会话：list-sessions（IP/UA/时间/当前徽标）+ 吊销单个/全部其他 ---------- */
function renderSess() {
  const box = $('card-sess');
  box.replaceChildren();
  const head = el('div', { class: 'acct-card-head' });
  head.append(el('h2', { text: t('ac.card.sess') }));
  const others = state.sessions.filter((s) => s?.current !== true);
  // 吊销全部其他（revoke-other-sessions）：仅在存在其他会话时出现，点击需确认
  if (others.length > 0) {
    head.append(el('button', {
      class: 'kt-btn',
      text: t('ac.sess.revokeAll') + ' (' + others.length + ')',
      onclick: (ev) => void revokeAll(ev.currentTarget),
    }));
  }
  box.append(head);

  if (state.sessions.length === 0 || others.length === 0) {
    box.append(el('p', { class: 'hint', text: t('ac.sess.empty') }));
  }
  const list = el('div', { class: 'acct-sess-list' });
  for (const s of state.sessions) {
    const row = el('div', { class: 'acct-sess-row' });
    const top = el('div', { class: 'acct-sess-top' });
    top.append(el('span', { class: 'acct-sess-ip', text: s.ipAddress || '—' }));
    if (s.current === true) top.append(el('span', { class: 'uc-badge acc', text: t('ac.sess.current') }));
    top.append(el('span', { class: 'acct-sess-time', text: fmtIso(s.createdAt) }));
    const del = el('button', { class: 'acct-sess-del', text: t('ac.sess.revoke') });
    // 当前会话行不渲染吊销钮（UC-audit P2-1）：与插件端一致——吊自己请走卡 4 退出，
    // 避免与「吊销全部其他」并列时误吊销当前设备
    if (s.current !== true) {
      del.addEventListener('click', () => void revokeOne(String(s.id), del));
      top.append(del);
    }
    const ua = el('div', { class: 'acct-sess-ua', text: s.userAgent || '—' });
    ua.title = s.userAgent || '';
    row.append(top, ua);
    list.append(row);
  }
  box.append(list);
}

/** 吊销单个（revoke-session {id}）：成功后若当前会话已失效（吊销的是本会话）→ 回登录页 */
async function revokeOne(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/v2/auth/revoke-session', { method: 'POST', body: { id } });
    if (!r.ok) { toast(errMsg(r, t('ac.loadFail')), false); return; }
    const gs = await api('/api/v2/auth/get-session');
    if (!gs.ok || !gs.json?.user) { location.replace('/login'); return; }
    toast(t('ac.sess.revoked'), true);
    await loadSessions();
  } catch (e) {
    toast(errMsg(e, e?.message || t('ac.loadFail')), false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** 吊销全部其他（UC-audit P1-1 修正：/revoke-other-sessions 保留当前会话——
 *  原 /revoke-sessions 实为吊销全部含当前，调用后即登出成僵尸态）：确认框 →
 *  成功后 get-session 复检（会话仍在才重拉列表，否则回登录页） */
/** N-131③：页内自绘确认弹窗（Promise<boolean>），不调用原生 window.confirm。
 *  确认按钮 resolve(true)；取消/遮罩空白/Esc resolve(false)，并清理监听与 DOM。 */
function showConfirm(message) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const okBtn = el('button', {
      class: 'kt-btn primary', type: 'button', text: t('ac.confirm.ok'), 'data-confirm-ok': '1',
    });
    const cancelBtn = el('button', { class: 'kt-btn', type: 'button', text: t('ac.confirm.cancel') });
    const box = el('div', { class: 'acct-confirm-box', role: 'dialog', 'aria-modal': 'true' },
      el('p', { class: 'acct-confirm-text', text: String(message || '') }),
      el('div', { class: 'acct-confirm-actions' }, cancelBtn, okBtn));
    const mask = el('div', { class: 'acct-confirm-mask' }, box);
    let done = false;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    };
    function finish(val) {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      try { if (prevFocus && prevFocus.focus) prevFocus.focus(); } catch { /* 忽略 */ }
      resolve(val);
    }
    mask.addEventListener('click', (e) => { if (e.target === mask) finish(false); });
    cancelBtn.addEventListener('click', () => finish(false));
    okBtn.addEventListener('click', () => finish(true));
    document.addEventListener('keydown', onKey, true);
    document.body.append(mask);
    okBtn.focus();
  });
}

async function revokeAll(btn = null) {
  if (btn) btn.disabled = true;
  try {
    if (!(await showConfirm(t('ac.sess.confirmAll')))) return;
    const r = await api('/api/v2/auth/revoke-other-sessions', { method: 'POST', body: {} });
    if (!r.ok) { toast(errMsg(r, t('ac.loadFail')), false); return; }
    const gs = await api('/api/v2/auth/get-session');
    if (!gs.ok || !gs.json?.user) { location.replace('/login'); return; }
    toast(t('ac.sess.revoked'), true);
    await loadSessions();
  } catch (e) {
    toast(errMsg(e, e?.message || t('ac.loadFail')), false);
  } finally {
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

async function loadSessions() {
  const r = await api('/api/v2/auth/list-sessions');
  state.sessions = Array.isArray(r.json) ? r.json : [];
  renderSess();
}

/* ---------- 卡 4 退出登录：sign-out → /login ---------- */
function renderSignOut() {
  const box = $('card-out');
  box.replaceChildren();
  box.append(el('h2', { text: t('ac.card.out') }));
  box.append(el('p', { class: 'acct-out-desc', text: t('ac.out.desc') }));
  const btn = el('button', { class: 'kt-btn danger', text: t('ac.out.btn') });
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await api('/api/v2/auth/sign-out', { method: 'POST', body: {} }); } finally {
      location.replace('/login');
    }
  });
  box.append(btn);
}

/* ---------- 启动：登录门（get-session）→ me/usage 主数据 → 会话列表 ---------- */
async function load() {
  renderLoading();
  try {
    // 登录门：better-auth 契约 200 + null = 未登录（服务端 /account 已有登录墙，此处为纵深防御）
    const s = await api('/api/v2/auth/get-session');
    const u = s.ok && s.json ? s.json.user : null;
    if (!u) { location.replace('/login?next=' + encodeURIComponent('/account')); return; }
    state.me = u;
    const host = document.querySelector('.acct-wrap');
    if (u.role === 'pending' || u.role === 'banned' || u.banned === true) {
      renderAccountGate(u.role === 'pending' ? 'pending' : 'disabled', { email: u.email || '', target: '/account', root: host });
      return;
    }
    renderLinks();

    const m = await api('/api/v2/me/usage');
    const mCode = m.json?.error?.code || m.json?.code || '';
    if (m.status === 403 && (mCode === 'ACCOUNT_PENDING' || mCode === 'ACCOUNT_DISABLED')) {
      renderAccountGate(mCode === 'ACCOUNT_PENDING' ? 'pending' : 'disabled', { email: u.email || '', target: '/account', root: host });
      return;
    }
    if (!m.ok || !m.json) { renderError(errMsg(m, t('ac.loadFail'))); return; }
    state.usage = m.json;
    renderProfile();
    renderSub();
    renderSignOut();
    await loadSessions();
  } catch (e) {
    renderError(errMsg(e, e?.message || t('ac.loadFail')));
  }
}

void load();
