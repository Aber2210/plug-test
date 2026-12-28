// 页面共享 UI 工具：主题应用、页签、toast、请求辅助（供 options/readlater/account 页面使用）
import './theme-presets.js';
import './theme-boot.js'; // 主题预设与应用函数的唯一来源（globalThis.MX_THEME_PRESETS / MX_APPLY_THEME）
import { sendMsg, getSettings as getSettingsAll, saveSettings as saveSettingsAll, storageGet } from './common.js';
import { t, getLang, setLang } from './i18n.js';

export { sendMsg };
export { t, getLang, setLang }; // 多语言取词/切换（字典见 js/i18n.js）

export const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
};

// ---------- Moox 多主题系统（CSS 变量注入，四页 + 主页通用） ----------
// 预设表与应用函数由 js/theme-boot.js 提供（经典脚本，可在首帧前同步应用主题）
export const THEME_PRESETS = globalThis.MX_THEME_PRESETS;

// 依据 mxTheme 设置注入 CSS 变量（覆盖所有 :root 变体）并切换 html 类
export function applyThemeV2(mxTheme) {
  return globalThis.MX_APPLY_THEME(mxTheme);
}

// 主题快捷切换按钮（月亮/太阳），点击在深/浅模式间切换
export function buildThemeButton() {
  // 首绘用 theme-boot 写入的主题缓存：跳转落地第一帧图标即正确，避免 🌙→☀️ 二次跳变
  let initial = 'dark';
  try {
    const c = JSON.parse(sessionStorage.getItem('mxThemeCache') || 'null');
    if (c && (c.mode === 'light' || c.mode === 'dark')) initial = c.mode;
  } catch { /* 忽略 */ }
  const btn = el('button', { class: 'mx-navbtn mx-themebtn', type: 'button', title: t('nav.themeTitle') },
    initial === 'light' ? '☀️' : '🌙');
  const paint = (mode) => { btn.textContent = mode === 'dark' ? '🌙' : '☀️'; };
  btn.addEventListener('click', async () => {
    try {
      const s = await getSettingsAll();
      const mx = Object.assign({ preset: 'midnight', mode: 'dark', customAccent: '' }, s.mxTheme);
      mx.mode = mx.mode === 'dark' ? 'light' : 'dark';
      await saveSettingsAll({ mxTheme: mx });
      applyThemeV2(mx);
      paint(mx.mode);
    } catch { /* 忽略 */ }
  });
  (async () => {
    try {
      const s = await getSettingsAll();
      paint((s.mxTheme && s.mxTheme.mode) || 'dark');
    } catch { paint('dark'); }
  })();
  return btn;
}

// 语言快捷切换（一组两个：中 / En），当前语言高亮，点击直接切换（R26 重做）
export function buildLangSegment() {
  const seg = el('div', { class: 'mx-langseg', role: 'group', title: t('nav.langTitle') });
  const mk = (id, label, name) => {
    const b = el('button', {
      class: 'mx-langbtn' + (getLang() === id ? ' on' : ''),
      type: 'button', title: name,
      onclick: () => { if (getLang() !== id) setLang(id); },
    }, label);
    return b;
  };
  seg.append(mk('zh', '中', '中文'), mk('en', 'En', 'English'));
  return seg;
}

// （getSettingsAll / saveSettingsAll 来自文件顶部 common.js 导入）

// 页签容器：tabs = [{id,label}], 返回容器；onChange(activeId)
export function tabsWidget(tabs, onChange) {
  const nav = el('nav', { class: 'kt-tabs' });
  const panels = {};
  for (const t of tabs) {
    const btn = el('button', { class: 'kt-tab', 'data-tab': t.id, onclick: () => activate(t.id) }, t.label);
    nav.appendChild(btn);
    panels[t.id] = el('section', { class: 'kt-panel hidden', 'data-panel': t.id });
  }
  const activate = (id) => {
    nav.querySelectorAll('.kt-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
    Object.values(panels).forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== id));
    onChange && onChange(id);
  };
  const container = el('div', { class: 'kt-tabs-container' }, nav, ...Object.values(panels));
  container.activate = activate;
  return container;
}

// ---------- 通用下拉菜单（工具栏收敛用）：buildMenuButton(label, items) ----------
// items: [{label, onclick, danger?, title?}]。点击外部/Esc 关闭；与顶栏用户下拉同一交互模式。
export function buildMenuButton(label, items, opts = {}) {
  const wrap = el('div', { class: 'mx-menubtn' + (opts.class ? ' ' + opts.class : '') });
  // opts.triggerHtml：用 SVG 之类替代文字标签（"…" 字符在按钮里基线偏下，视觉不对称）
  const trigger = opts.triggerHtml
    ? el('button', { class: 'kt-btn', type: 'button', 'aria-label': opts.ariaLabel || label, html: opts.triggerHtml })
    : el('button', { class: 'kt-btn', type: 'button' }, label);
  // 只有存在图标时才渲染图标列：否则会给每个菜单都留一段空白（老调用点没有 icon）
  const withIcons = opts.icons !== false && items.some((it) =>
    it.icon || (Array.isArray(it.children) && it.children.some((c) => c.icon)));
  const menu = el('div', { class: 'mx-menubtn-menu' + (withIcons ? '' : ' no-icons') });
  // 菜单项支持三种形态（2026-11-26）：
  //   { header }            分组标题（不可点）
  //   { sep: true }         分隔线
  //   { label, icon, children }  二级抽屉（点击展开/收起，children 同结构但不支持再嵌套）
  // 图标统一放进固定宽度列，避免"有的带图标有的不带"导致文字参差
  const mkRow = (it, closeOnClick) => {
    const b = el('button', { class: 'kt-btn' + (it.danger ? ' danger' : '') + (it.children ? ' has-sub' : ''), type: 'button', title: it.title || '' });
    if (withIcons) b.append(el('span', { class: 'mx-mi-icon' }, it.icon || ''));
    b.append(el('span', { class: 'mx-mi-label' }, it.label));
    if (it.children) {
      const chev = el('span', { class: 'mx-mi-chev' }, '›');
      b.append(chev);
      const sub = el('div', { class: 'mx-mi-sub' });
      for (const c of it.children) {
        const cb = el('button', { class: 'kt-btn' + (c.danger ? ' danger' : ''), type: 'button', title: c.title || '' });
        if (withIcons) cb.append(el('span', { class: 'mx-mi-icon' }, c.icon || ''));
        cb.append(el('span', { class: 'mx-mi-label' }, c.label));
        cb.addEventListener('click', (e) => {
          e.stopPropagation();
          menu.classList.remove('open');
          c.onclick && c.onclick();
        });
        sub.appendChild(cb);
      }
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const on = sub.classList.toggle('open');
        chev.textContent = on ? '⌄' : '›';
      });
      menu.appendChild(b);
      menu.appendChild(sub);
      return;
    }
    b.addEventListener('click', (e) => { e.stopPropagation(); menu.classList.remove('open'); it.onclick && it.onclick(); });
    menu.appendChild(b);
  };

  for (const it of items) {
    if (it.header) { menu.appendChild(el('div', { class: 'mx-mi-header' }, it.header)); continue; }
    if (it.sep) { menu.appendChild(el('div', { class: 'mx-mi-sep' })); continue; }
    mkRow(it, true);
  }
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const was = menu.classList.contains('open');
    document.querySelectorAll('.mx-menubtn-menu.open').forEach((m) => m.classList.remove('open'));
    if (!was) menu.classList.add('open');
  });
  wrap.append(trigger, menu);
  return wrap;
}

// 全局单次注册：点击空白 / Esc 关闭所有展开的下拉菜单（SPA 同文档只求值一次）
try {
  document.addEventListener('click', (e) => {
    document.querySelectorAll('.mx-menubtn-menu.open').forEach((m) => {
      if (!m.parentElement.contains(e.target)) m.classList.remove('open');
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') document.querySelectorAll('.mx-menubtn-menu.open').forEach((m) => m.classList.remove('open'));
  });
} catch { /* 忽略 */ }

export function toast(text, type = 'info', opts = {}) {
  document.querySelectorAll('.kt-toast').forEach((e) => e.remove());
  // 注意节点变量名不可用 `t`：会遮蔽模块作用域的 i18n 取词函数 t()
  const node = el('div', { class: `kt-toast kt-${type}`, role: 'status' }, text);
  if (opts.action) {
    const b = el('button', { class: 'kt-toast-action' }, opts.action);
    b.addEventListener('click', () => { node.remove(); opts.onAction && opts.onAction(); });
    node.appendChild(b);
  }
  document.body.appendChild(node);
  setTimeout(() => node.remove(), opts.duration || 2600);
}

// ---------- 自绘对话框（替换原生 confirm/prompt，风格与全局主题一致） ----------
// confirmDialog(message, {title, okText, cancelText, danger}) → Promise<boolean>
// promptDialog(message, fields[{label, placeholder, type}], opts) → Promise<string[]|null>（取消 = null）
// Esc/遮罩点击 = 取消；Enter = 确定。监听用捕获阶段并 stopPropagation，避免误触页面级 Esc 逻辑。
function buildDialog({ title, message, fields = [], extra = null, okText, cancelText, danger = false }) {
  return new Promise((resolve) => {
    const inputs = fields.map((f, i) =>
      el('input', { type: f.type || 'text', placeholder: f.placeholder || '', value: f.value || '', id: 'mx-dialog-input-' + i }));
    const trigger = document.activeElement; // 关闭后焦点返回触发元素
    const titleId = 'mx-dialog-title-' + Math.floor(Math.random() * 1e9);
    const done = (ok) => {
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      if (trigger && trigger.focus) trigger.focus();
      resolve(ok ? (fields.length ? inputs.map((i) => i.value) : true) : (fields.length ? null : false));
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter' && e.target && e.target.tagName !== 'BUTTON') { e.preventDefault(); done(true); }
      else if (e.key === 'Tab') {
        // 焦点圈闭：Tab/Shift+Tab 循环限制在对话框内部
        const focusables = Array.from(box.querySelectorAll('button, input'));
        if (!focusables.length) return;
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        else if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      }
    };
    const box = el('div', { class: 'mx-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      el('h3', { id: titleId }, title || t('common.confirmTitle')),
      message ? el('div', { class: 'mx-dialog-msg' }, message) : null,
      ...fields.map((f, i) => el('div', { class: 'kt-field' },
        el('label', { for: 'mx-dialog-input-' + i }, f.label || ''), inputs[i])),
      extra || null,
      el('div', { class: 'mx-dialog-btns' },
        el('button', { class: 'kt-btn', type: 'button', onclick: () => done(false) }, cancelText || t('common.cancel')),
        el('button', { class: 'kt-btn ' + (danger ? 'danger' : 'primary'), type: 'button', onclick: () => done(true) }, okText || t('common.ok'))));
    const mask = el('div', { class: 'mx-dialog-mask' }, box);
    mask.addEventListener('click', (e) => { if (e.target === mask) done(false); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(mask);
    (inputs[0] || box.querySelector('.kt-btn.primary, .kt-btn.danger')).focus();
  });
}
export const confirmDialog = (message, opts = {}) => buildDialog({ message, ...opts });

// 实时跟随状态行（B10）：span 由各页提供，这里按 mxSseState（common.watchRemoteSync 落盘）
// 与设置开关渲染文案；storage 变化自动重绘（模块级单例监听）。
let _sseRepaintBound = false;
export async function paintSseStatus(span) {
  const s = await getSettingsAll();
  if (s.accountAutoSync !== 'on' || !s.accountServer) { span.textContent = ''; return; }
  const { mxSseState } = await storageGet({ mxSseState: null });
  let key = 'sse.offline';
  if (mxSseState && Date.now() - (mxSseState.at || 0) < 120000) {
    key = mxSseState.state === 'connected' ? 'sse.connected' : 'sse.reconnecting';
  }
  span.textContent = t(key);
}
try {
  if (!_sseRepaintBound) {
    _sseRepaintBound = true;
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch.mxSseState) return;
      for (const id of ['mx-sse-state', 'acct-sse-state']) {
        const elx = document.getElementById(id);
        if (elx) paintSseStatus(elx).catch(() => {});
      }
    });
  }
} catch { /* 忽略 */ }
export const promptDialog = (message, fields, opts = {}) => buildDialog({ message, fields, ...opts });

// 消息返回值统一解包：{errcode:0,data} -> data；否则 throw。
// err.mxCode：background 错误通道透传的机器码（权益执行点 DEVICE_LIMIT_EXCEEDED /
// SYNC_NOT_IN_PLAN / CAPACITY_EXCEEDED / BETA_LOCKED 等，CONTRACT §11.2/§12.1），
// 供页面按码分支（登录红字 / 状态行 / 沙箱演示文案），不依赖 e.message 正则匹配。
export const unwrap = (r) => {
  if (!r || r.errcode) {
    const err = new Error((r && r.errmsg) || t('common.requestFailed'));
    if (r && r.mxCode) err.mxCode = r.mxCode;
    throw err;
  }
  return r.data;
};

export const fmtTime = (ts) => {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleString(void 0, { month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric' });
};

export const favicon = (url, size = 32) => {
  try { return chrome.runtime.getURL('/_favicon/') + `?pageUrl=${encodeURIComponent(url)}&size=${size}`; }
  catch { return ''; }
};

// ---------- 共享 Header（四页统一顶栏：图标 + 文字按钮，位置/间距完全一致） ----------
// P0-4（v5）：AI Assistant 顶栏入口恢复（v4.18.5 曾移除），显隐由服务端
// features.aiAssistant 控制（probeAiNav 按 /api/v2/me/usage 的 features 校正）
const NAV_ITEMS = [
  { id: 'notes', label: t('nav.notes'), icon: '📋', href: '#/home' },
  { id: 'readlater', label: t('nav.readlater'), icon: '⏱', href: '#/readlater' },
  { id: 'ai', label: t('nav.ai'), icon: '✨', href: '#/ai' },
  { id: 'account', label: t('nav.login'), icon: '👤', href: '#/account' },   // 登录态下由 buildUserButton 接管
  { id: 'settings', label: t('nav.settings'), icon: '⚙️', href: '#/options' },
];

// 顶栏 AI 入口显隐（P0-4）：
//   · 已登录且 features.aiAssistant === false → 隐藏（服务端关停 AI 服务）
//   · 未登录 → 显示（点击进 AI 页登录引导，不报错）
// 取值缓存在 sessionStorage（mxAiNavCache '1'/'0'），与 nav-boot.js 首帧同源——
// 缓存缺失默认显示（服务端默认开启），探测回来后校正；导航零位移依赖两侧同源缓存。
const AI_NAV_CACHE = 'mxAiNavCache';
let _aiProbed = false;
const aiNavEnabled = () => {
  try { return sessionStorage.getItem(AI_NAV_CACHE) !== '0'; } catch { return true; }
};
async function probeAiNav() {
  let on = aiNavEnabled();
  try {
    const session = unwrap(await sendMsg('auth.session'));
    if (session) {
      const u = unwrap(await sendMsg('auth.usage'));
      on = !(u && u.features && u.features.aiAssistant === false);
    } else {
      on = true;   // 未登录恒显示（登录引导语义）
    }
  } catch { on = aiNavEnabled(); }   // 探测失败维持缓存现状
  try { sessionStorage.setItem(AI_NAV_CACHE, on ? '1' : '0'); } catch { /* 忽略 */ }
  document.querySelectorAll('.mx-nav a[data-id="ai"]').forEach((a) => a.classList.toggle('hidden', !on));
}

const pageUrl = (p) => {
  try { return chrome.runtime.getURL(p); } catch { return p; }
};

// 用户下拉「点击外部关闭」：全局只注册一个 document 监听，遍历存活实例；
// 页面重入（options 登录/登出重建顶栏）时旧实例由 renderHeader 清理，监听器不再累积
const MX_USER_WRAPS = new Set();
try {
  document.addEventListener('click', (e) => {
    for (const w of MX_USER_WRAPS) {
      if (!w.contains(e.target) && w._mxClose) w._mxClose();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      for (const w of MX_USER_WRAPS) if (w._mxClose) w._mxClose();
    }
  });
} catch { /* 忽略 */ }

// 登录按钮：未登录 = 「登录」跳账号页；已登录 = 头像 + 下拉（账号后台/设置/登出）
const USER_CACHE_KEY = 'mxUserCache'; // 会话缓存（nav-boot 首绘同源），auth.session 校验后回写

export function buildUserButton({ onLogout } = {}) {
  const wrap = el('div', { class: 'mx-user' });
  const btn = el('button', { class: 'mx-navbtn mx-userbtn', type: 'button' });
  const dropdown = el('div', { class: 'mx-dropdown' });
  wrap.append(btn, dropdown);

  const close = () => { dropdown.classList.remove('open'); btn.classList.remove('open'); };
  wrap._mxClose = close;
  MX_USER_WRAPS.add(wrap);
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const session = await currentSession();
    if (!session) { location.href = '#/account'; return; }
    if (dropdown.classList.contains('open')) return close();
    renderDropdown(session);
    dropdown.classList.add('open');
    btn.classList.add('open');
  });

  const renderDropdown = (session) => {
    dropdown.innerHTML = '';
    // 2026-11-09（用户指令）：下拉只留「用户中心」「退出」两项——设置走顶栏导航入口
    dropdown.append(
      el('div', { class: 'mx-dropdown-email' }, session.email),
      el('button', { class: 'mx-dropdown-item', onclick: () => { location.href = '#/account'; } }, `👤 ${t('nav.accountCenter')}`),
      el('button', { class: 'mx-dropdown-item danger', onclick: async () => {
        try { unwrap(await sendMsg('auth.logout')); } catch { /* 忽略 */ }
        close();
        toast(t('toast.logoutOk'), 'ok');
        onLogout && onLogout();
        await refresh();
      } }, `⎋ ${t('nav.logout')}`));
  };

  const currentSession = async () => {
    try { return unwrap(await sendMsg('auth.session')) || null; }
    catch { return null; }
  };

  // 同步绘制用户按钮：缓存首绘与权威校正共用，保证按钮宽度不二次变化（导航零位移的关键）
  const paintSession = (session) => {
    btn.innerHTML = '';
    btn.classList.remove('is-user');
    if (session && session.email) {
      btn.classList.add('is-user');
      const letter = (session.email || '?').trim().charAt(0).toUpperCase();
      btn.append(
        el('span', { class: 'mx-avatar' }, letter),
        el('span', { class: 'mx-usermail' }, session.email.split('@')[0]));
      // v5 仅云端账号一种登录态（本机账号域已移除），标题固定为云端账号
      btn.setAttribute('title', `${session.email}（${t('nav.cloudAccount')}）`);
    } else {
      // 纯文字登录按钮（v4.17.1 应产品要求移除 emoji 图标）
      btn.append(t('nav.login'));
      btn.setAttribute('title', t('nav.loginTitle'));
    }
  };

  const refresh = async () => {
    const session = await currentSession();
    paintSession(session);
    try {
      if (session && session.email) {
        sessionStorage.setItem(USER_CACHE_KEY, JSON.stringify({ email: session.email, mode: session.mode }));
      } else {
        sessionStorage.removeItem(USER_CACHE_KEY);
      }
    } catch { /* 忽略 */ }
    return session;
  };

  // 首绘：上一页写入的会话缓存（登录态第一帧就是头像+邮箱），auth.session 返回后再校正
  try { paintSession(JSON.parse(sessionStorage.getItem(USER_CACHE_KEY) || 'null')); }
  catch { paintSession(null); }
  wrap.refresh = refresh;
  return wrap;
}

// renderHeader(active, onRebuild, extra) — extra: 额外按钮元素数组（插入右侧组开头，如主页「导出」）
// 布局（R26）：左 = 品牌 + 页面链接（便签列表/稍后读/设置）；右 = 语言(中/En) + 月亮 + 登录
export function renderHeader(active, onRebuild, extra = []) {
  // 先清理已脱离文档的旧用户按钮实例（页面重入重建顶栏时），保持实例表不增长；
  // 必须在构建新实例之前执行（此时新 header 尚未插入文档）
  for (const w of [...MX_USER_WRAPS]) {
    if (!document.contains(w)) MX_USER_WRAPS.delete(w);
  }
  const header = el('header', { class: 'mx-header' });
  const inner = el('div', { class: 'inner' });
  const brand = el('a', { class: 'brand', href: '#/home', title: 'Moox' },
    el('img', { src: pageUrl('images/moox.svg'), alt: 'Moox' }),
    el('span', { class: 'mx-brandtext' }, 'Moox'));
  // Bug3b：左击 Moox 图标（顶栏 logo）在已位于首页时也要有响应——重渲染主页。
  // 否则锚点 #/home 与当前 hash 相同、不触发 hashchange，点击无任何反馈。
  brand.addEventListener('click', (e) => {
    const h = (location.hash || '').replace(/^#\/?/, '').split('?')[0];
    if (h === '' || h === 'home') {
      e.preventDefault();
      onRebuild && onRebuild();
    }
  });
  const nav = el('nav', { class: 'mx-nav' });
  const right = el('div', { class: 'mx-right' });
  const themeBtn = buildThemeButton();
  const user = buildUserButton({ onLogout: () => {
    // 登出后显隐前提（已登录 + features）变化：重置探测缓存，rebuild 后重探（未登录恒显示）
    _aiProbed = false;
    try { sessionStorage.removeItem(AI_NAV_CACHE); } catch { /* 忽略 */ }
    refreshUser(); onRebuild && onRebuild();
  } });
  let rlLink = null;
  for (const item of NAV_ITEMS) {
    if (item.id === 'account') continue; // 登录项固定在右侧组末尾（右对齐）
    // AI 入口：缓存判隐（probeAiNav 异步校正）；其余项恒显
    const hidden = item.id === 'ai' && !aiNavEnabled();
    const a = el('a', {
      class: `mx-navbtn${active === item.id ? ' active' : ''}${hidden ? ' hidden' : ''}`,
      href: item.href,
      title: item.label,
      'data-id': item.id,
      ...(active === item.id ? { 'aria-current': 'page' } : {}),
    },
      el('span', { class: 'ico' }, item.icon),
      el('span', { class: 'lb' }, item.label));
    if (item.id === 'readlater') rlLink = a;
    nav.append(a);
  }
  for (const node of extra) right.append(node);
  right.append(buildLangSegment(), themeBtn, user);
  inner.append(brand, nav, right);
  header.append(inner);
  // 账号页此前无激活态（account 项由用户按钮接管）：给用户按钮补高亮，四页「当前页高亮」行为一致
  if (active === 'account') {
    const ub = user.querySelector('.mx-userbtn');
    if (ub) { ub.classList.add('active'); ub.setAttribute('aria-current', 'page'); }
  }
  const refreshUser = () => user.refresh();
  refreshUser();
  refreshReadLaterBadge(rlLink); // 稍后读待读角标（实时）
  probeAiNav().catch(() => {});   // P0-4：features.aiAssistant 显隐校正（异步，缓存先行）
  // nav-boot 首帧静态顶栏（header[data-boot]）原位接管：结构/外观一致，替换无感；
  // 此后返回的才是带事件的可交互顶栏。若调用方未 append，顶栏也已位于 body 首位不缺位。
  try {
    const boot = document.querySelector('.mx-header[data-boot]');
    if (boot) boot.replaceWith(header);
  } catch { /* 忽略 */ }
  // 迭代四安全网：清除所有残留的旧 header（nav-boot + renderHeader 双 header 事故）
  document.querySelectorAll('.mx-header').forEach((h) => { if (h !== header) h.remove(); });
  return header;
}

// 稍后读待读角标：显示在导航「稍后阅读」旁，随 storage 实时刷新
async function refreshReadLaterBadge(link) {
  if (!link) return;
  const CACHE_KEY = 'mxRlCache'; // 待读数缓存（nav-boot 首绘同源）
  const apply = (n) => {
    let b = link.querySelector('.mx-rl-badge');
    if (n > 0) {
      if (!b) { b = el('span', { class: 'mx-rl-badge' }); link.appendChild(b); }
      if (b.textContent !== String(n)) b.textContent = String(n);
    } else if (b) b.remove();
  };
  // 首绘：上一页写入的待读数缓存，第一帧角标即在位（角标绝对定位，不影响按钮几何）
  try {
    const c = parseInt(sessionStorage.getItem(CACHE_KEY) || '0', 10);
    if (c > 0) apply(c);
  } catch { /* 忽略 */ }
  const paint = () => {
    try {
      chrome.storage.local.get({ readlater: [] }, ({ readlater }) => {
        const n = (readlater || []).filter((x) => !x.readAt).length;
        apply(n);
        try { sessionStorage.setItem(CACHE_KEY, String(n)); } catch { /* 忽略 */ }
      });
    } catch { /* 非扩展环境忽略 */ }
  };
  paint();
  try {
    if (!refreshReadLaterBadge._bound) {
      refreshReadLaterBadge._bound = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.readlater) {
          document.querySelectorAll('.mx-nav a[href*="readlater"]').forEach((a) => refreshReadLaterBadge(a));
        }
      });
    }
  } catch { /* 忽略 */ }
}

// ---------- 文本三件套：复制纯文本 / 复制 Markdown / 导出 PDF（2026-11-27） ----------
// 约定：纯文本 = 去掉 markdown 标记后的可读文本（贴到聊天/文档里不会带 ** 与 #）；
// Markdown = 原文；PDF = 用隐藏 iframe 打印（用户在打印对话框里选「另存为 PDF」）。
export function stripMarkdown(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, ''))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]*)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^>\s?/gm, '')
    .replace(/^[-*+]\s+/gm, '· ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(String(text || '')); return true; }
  catch { return false; }
}

// 打印即导出：隐藏 iframe + window.print()，不依赖额外权限
export function exportMarkdownAsPdf(md, title) {
  const body = String(md || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/^######\s?(.*)$/gm, '<h6>$1</h6>')
    .replace(/^#####\s?(.*)$/gm, '<h5>$1</h5>')
    .replace(/^####\s?(.*)$/gm, '<h4>$1</h4>')
    .replace(/^###\s?(.*)$/gm, '<h3>$1</h3>')
    .replace(/^##\s?(.*)$/gm, '<h2>$1</h2>')
    .replace(/^#\s?(.*)$/gm, '<h1>$1</h1>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n{2,}/g, '</p><p>')
    .replace(/\n/g, '<br>');
  const html = `<!doctype html><meta charset="utf-8"><title>${String(title || 'export').replace(/[<>&]/g, '')}</title>`
    + '<style>body{font:14px/1.7 -apple-system,"Segoe UI",sans-serif;color:#111;margin:32px;}'
    + 'h1{font-size:20px}h2{font-size:17px}h3{font-size:15px}p{margin:.6em 0}'
    + '@page{margin:16mm}</style><h1>' + String(title || '').replace(/[<>&]/g, '') + '</h1><p>' + body + '</p>';
  const ifr = document.createElement('iframe');
  ifr.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
  document.body.appendChild(ifr);
  const doc = ifr.contentWindow.document;
  doc.open(); doc.write(html); doc.close();
  setTimeout(() => {
    try { ifr.contentWindow.focus(); ifr.contentWindow.print(); } catch { /* 用户取消 */ }
    setTimeout(() => ifr.remove(), 60000);
  }, 300);
}

