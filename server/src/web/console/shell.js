// 控制台壳（05 §1.2）：侧栏分组导航 + 顶栏（面包屑/环境徽标/语言/三态主题/用户菜单）+ hash 路由。
// 路由：#/page[?k=v&…]，可深链/刷新（刷新时服务端守卫先校验会话，再由本壳恢复当前页）。
// 会话：启动探测 get-session（200+null=未登录 → /login?next=；非 admin → 壳内 403 页）。
// 主题/语言复用 common.js（不复制实现）；i18n 用本目录字典（c.* 键空间）。
import { initTheme, getThemePref, setThemePref, el, api } from '../common.js';
import { t, currentLang, toggleLang, i18nSelfCheck } from './i18n.js';
import { icon, toast } from './ui.js';
import { req, redirectToLogin } from './api.js';
import * as overview from './pages/overview.js';
import * as users from './pages/users.js';
import * as orders from './pages/orders.js';
import * as ai from './pages/ai.js';
import * as aiProviders from './pages/ai-providers.js';
import * as aiDownstream from './pages/ai-downstream.js';
import * as aiPrompts from './pages/ai-prompts.js';
import * as features from './pages/features.js';
import * as mail from './pages/mail.js';
import * as security from './pages/security.js';
import * as status from './pages/status.js';

initTheme();
i18nSelfCheck(); // 05 §5.6 自检：zh/en 键缺失即 console.warn（无副作用）

/* ---------- 路由表（顺序即侧栏顺序；page.id = hash 段；page 必须导出 id/navKey/icon/render） ----------
 * B43 控制台拆页（2026-11-06）：旧「AI 运营」单页拆为 4 页——#/ai 看板主页 + 三个子页
 * （上游 Provider / 下游模型 / 提示词库），侧栏以「AI 运营」分组承载。 */
const PAGES = [overview, users, orders, ai, aiProviders, aiDownstream, aiPrompts, features, mail, security, status];
const BY_ID = new Map(PAGES.map((p) => [p.id, p]));

/* ---------- 会话态（壳级单例；页面经 ctx.me 可读） ---------- */
let ME = null; // { id, email, role }
// 角色（2026-11-28）：admin=全量；ops=运维（对话 + 服务状态）；user=无权进控制台
const roleOf = () => (ME?.role ?? 'user');
const isAdmin = () => roleOf() === 'admin';
const isOps = () => roleOf() === 'ops';
// 运维=维护视角：概览/用户/订单/AI 用量/服务状态（只读）；对话与配置类仅 admin
const OPS_PAGES = new Set(['overview', 'users', 'orders', 'ai', 'status']);
const canSee = (pageId) => isAdmin() || (isOps() && OPS_PAGES.has(pageId));
let bootReady = false;

/* ---------- 模式门控态（顶栏徽标；GET /api/v2/admin/mode 异步取回后重绘顶栏） ---------- */
let MODE_STATE = null; // { mode: 'local'|'production', warnings: string[] }

/** 拉取生效模式（admin 会话；失败静默——徽标回落 dev-host 判定，不影响页面） */
async function loadModeState() {
  try {
    const r = await req('/api/v2/admin/mode');
    if (r.ok && r.json && r.json.mode) {
      MODE_STATE = {
        mode: r.json.mode === 'production' ? 'production' : 'local',
        warnings: Array.isArray(r.json.warnings) ? r.json.warnings : [],
      };
      // 启动竞态兜底：若首帧顶栏已按 dev-host 渲染，取回后重绘当前页顶栏
      const p = currentPageId ? BY_ID.get(currentPageId) : null;
      if (p) buildTop(p);
    }
  } catch { /* 徽标缺省可接受 */ }
}

/* ---------- 侧栏 ---------- */
const GROUPS = [
  { title: null, items: ['overview'] },
  { title: 'c.nav.group.ops', items: ['users', 'orders'] },
  { title: 'c.nav.group.ai', items: ['ai', 'ai-providers', 'ai-downstream', 'ai-prompts'] },
  { title: 'c.nav.group.config', items: ['features', 'mail'] },
  { title: 'c.nav.group.observe', items: ['security', 'status'] },
];

function buildSide() {
  const side = document.getElementById('side');
  side.classList.remove('c-side-min');
  side.replaceChildren();
  // 移动端遮罩：挂在 #shell（side 的兄弟节点，fixed 定位不被侧栏 transform 影响）
  const shell = document.getElementById('shell');
  const scrim = el('div', { class: 'c-scrim-side' });
  scrim.addEventListener('click', () => setSideOpen(false));
  shell.append(scrim);
  side.append(el('a', { class: 'c-side-brand', href: isAdmin() ? '#/overview' : '#/status' },
    el('span', { class: 'c-logo', text: '◆' }),
    t('c.console')));
  const nav = el('nav', { class: 'c-side-nav' });
  for (const g of GROUPS) {
    const items = g.items.filter((id) => BY_ID.has(id) && canSee(id));
    if (!items.length) continue;                       // ops 下其余分组整体不显示
    const grp = el('div', { class: 'c-side-group' });
    if (g.title) grp.append(el('div', { class: 'c-side-title', text: t(g.title) }));
    for (const id of items) {
      const p = BY_ID.get(id);
      const link = el('a', { class: 'c-side-link', href: '#/' + id, 'data-page': id });
      link.append(icon(p.icon, 'c-ico'));
      link.append(el('span', { text: t(p.navKey) }));
      grp.append(link);
    }
    nav.append(grp);
  }
  side.append(nav);
  const foot = el('div', { class: 'c-side-foot' });
  if (ME) foot.append(el('span', { class: 'c-side-email', title: ME.email, text: ME.email }));
  side.append(foot);
}

/** 侧栏开合：桌面=记忆折叠（localStorage.mxConsoleSide）；移动=抽屉（≤960px CSS 接管） */
function setSideOpen(open) {
  const shell = document.getElementById('shell');
  if (window.matchMedia('(max-width: 960px)').matches) {
    shell.classList.toggle('side-open', open);
  } else {
    shell.classList.toggle('side-hidden', !open);
    try { localStorage.setItem('mxConsoleSide', open ? 'open' : 'closed'); } catch { /* 忽略 */ }
  }
  paintBurger();
}
function sideOpen() {
  const shell = document.getElementById('shell');
  if (window.matchMedia('(max-width: 960px)').matches) return shell.classList.contains('side-open');
  return !shell.classList.contains('side-hidden');
}
function initSideState() {
  let pref = 'open';
  try { pref = localStorage.getItem('mxConsoleSide') || 'open'; } catch { /* 忽略 */ }
  if (pref === 'closed' && !window.matchMedia('(max-width: 960px)').matches) {
    document.getElementById('shell').classList.add('side-hidden');
  }
}

/* ---------- 顶栏 ---------- */
let burgerBtn = null;

function paintBurger() {
  if (!burgerBtn) return;
  burgerBtn.setAttribute('aria-expanded', sideOpen() ? 'true' : 'false');
}

function buildTop(current) {
  const top = document.getElementById('top');
  top.replaceChildren();
  burgerBtn = el('button', { class: 'kt-btn ghost c-icon-btn c-top-burger', 'aria-label': t('c.nav.menu'), 'aria-expanded': 'false' });
  burgerBtn.append(el('span', { class: 'c-burger-lines', text: '☰' }));
  burgerBtn.addEventListener('click', () => setSideOpen(!sideOpen()));
  top.append(burgerBtn);

  // 面包屑：控制台 / 页题
  const crumb = el('div', { class: 'c-top-crumb' });
  crumb.append(el('span', { class: 'c-crumb-root', text: t('c.crumb.console') }));
  crumb.append(el('span', { class: 'c-crumb-sep', text: '/' }));
  crumb.append(el('h1', { text: t(current.navKey) }));
  top.append(crumb);
  top.append(el('div', { class: 'c-top-sp' }));

  const actions = el('div', { class: 'c-top-actions' });
  // 模式徽标（模式门控）：真实生效模式（GET /api/v2/admin/mode，启动异步取回后重绘顶栏）。
  // local=「本地模式」中性徽标；production=「生产」绿徽标；存在 warnings 时追加红色警示徽标（点击列出明细）。
  // MODE_STATE 未取回前保留 dev-host 判定徽标兜底（§1.2 过渡形态，取回后重绘替换）。
  if (MODE_STATE) {
    const prod = MODE_STATE.mode === 'production';
    actions.append(el('span', {
      class: 'uc-badge ' + (prod ? 'ok' : '') + ' c-env-badge',
      title: t(prod ? 'c.top.mode.prodHint' : 'c.top.mode.localHint'),
      text: t(prod ? 'c.top.mode.production' : 'c.top.mode.local'),
    }));
    if (prod && MODE_STATE.warnings.length) actions.append(warnBadge(MODE_STATE.warnings));
  } else if (isDevHost()) {
    actions.append(el('span', { class: 'uc-badge warn c-env-badge', title: t('c.top.devHint'), text: t('c.top.dev') }));
  }
  // 语言切换（沿用 mxWebLang）：中/EN 双段 pill（当前段 accent 高亮；点另一段 toggleLang 整页刷新，
  // hash 保留可恢复当前页）；几何与月亮主题按钮同组（nv-icon-btn 描边/圆角/高度，见 app.css .lang-pill）
  actions.append(langPill());
  // 主题三态：auto → light → dark → auto（localStorage.mxWebTheme 与用户面页面共用一套偏好）
  actions.append(themeBtn());
  // 用户菜单（邮箱/角色/退出）
  actions.append(userMenu());
  top.append(actions);
  paintBurger();
}

function isDevHost() {
  const h = location.hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
}

/** 生产警示红徽标（模式门控）：点击弹出明细菜单（sandbox-pay / smtp-missing），点击外部关闭 */
function warnBadge(warnings) {
  const btn = el('span', {
    class: 'uc-badge off c-env-badge',
    role: 'button',
    tabindex: '0',
    'aria-haspopup': 'true',
    title: t('c.top.warnsHint'),
    text: '⚠ ' + t('c.top.warns') + ' ' + warnings.length,
  });
  const menu = el('div', { class: 'c-menu', role: 'menu' });
  for (const w of warnings) {
    menu.append(el('div', { class: 'c-menu-item danger', role: 'menuitem', text: t('c.top.warn.' + w) }));
  }
  const closeMenu = () => { menu.remove(); document.removeEventListener('click', closeMenu, true); };
  const openMenu = () => {
    if (menu.isConnected) { closeMenu(); return; }
    // 动态定位：贴徽标下缘右对齐（布局定位参数，非主题样式）
    const r = btn.getBoundingClientRect();
    menu.style.top = r.bottom + 6 + 'px';
    menu.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    document.body.append(menu);
    document.addEventListener('click', closeMenu, true);
  };
  btn.addEventListener('click', (e) => { e.stopPropagation(); openMenu(); });
  btn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openMenu(); } });
  return btn;
}

function themeBtn() {
  const order = ['auto', 'light', 'dark'];
  const labelOf = (p) => t(p === 'auto' ? 'c.top.theme.auto' : p === 'light' ? 'c.top.theme.light' : 'c.top.theme.dark');
  const btn = el('button', { class: 'nv-icon-btn', title: t('c.top.theme') });
  const paint = () => { btn.replaceChildren(el('span', { text: labelOf(getThemePref()) })); };
  btn.addEventListener('click', () => {
    const next = order[(order.indexOf(getThemePref()) + 1) % order.length];
    setThemePref(next); // common.js：写偏好 + 即时应用 html.dark
    paint();
    toast(labelOf(next), 'info');
  });
  paint();
  return btn;
}

/** 语言切换 pill（中/EN）：两段同显，段=语言本身（当前语言段高亮，非「切换目标」提示）。
 *  点击当前段为无操作；点击另一段 → toggleLang()（写 mxWebLang + 整页刷新）。
 *  外壳挂 nv-icon-btn 类：与月亮主题按钮同描边/同圆角/同高（app.css .lang-pill 仅归零内距）。 */
function langPill() {
  const cur = currentLang();
  const wrap = el('div', { class: 'nv-icon-btn lang-pill', role: 'group', title: 'zh / en' });
  // 两段按钮：aria-pressed 标注当前段；文案恒为语言名（中 / EN），不随语言翻转
  const mkSeg = (code, label) => {
    const seg = el('button', {
      class: 'lang-seg' + (cur === code ? ' on' : ''),
      'aria-pressed': cur === code ? 'true' : 'false',
      text: label,
    });
    seg.addEventListener('click', () => { if (currentLang() !== code) toggleLang(); });
    return seg;
  };
  wrap.append(mkSeg('zh', '中'), mkSeg('en', 'EN'));
  return wrap;
}

function userMenu() {
  const btn = el('button', { class: 'kt-btn ghost c-user-btn', title: ME?.email ?? '' });
  btn.append(el('span', { class: 'c-avatar', text: (ME?.email ?? '?').slice(0, 1).toUpperCase() }));
  btn.append(el('span', { class: 'c-user-email', text: ME?.email ?? '' }));
  const menu = el('div', { class: 'c-menu c-user-menu', role: 'menu' });
  menu.append(el('div', { class: 'c-user-menu-mail', text: ME?.email ?? '' }));
  menu.append(el('div', { class: 'c-user-menu-role' },
    el('span', { class: 'uc-badge acc', text: (ME?.role === 'admin' ? t('c.top.role.admin') : (ME?.role === 'ops' ? t('c.role.ops') : t('c.top.role.user'))) })));
  // 菜单项 = 用户中心 + 退出（均带内联 SVG 小图标，随 currentColor 变色）
  const acctBtn = el('button', { class: 'c-menu-item', role: 'menuitem' });
  acctBtn.append(icon('user', 'c-ico'));
  acctBtn.append(el('span', { text: t('c.top.account') }));
  acctBtn.addEventListener('click', () => {
    closeMenu();
    // 用户中心：Web 用户中心页（登录即可用，不限 admin）；当前标签页跳转
    location.href = '/account';
  });
  menu.append(acctBtn);
  const outBtn = el('button', { class: 'c-menu-item danger', role: 'menuitem' });
  outBtn.append(icon('logout', 'c-ico'));
  outBtn.append(el('span', { text: t('c.top.signOut') }));
  outBtn.addEventListener('click', async () => {
    closeMenu();
    await api('/api/v2/auth/sign-out', { method: 'POST', body: {} });
    redirectToLogin();
  });
  menu.append(outBtn);
  const closeMenu = () => { menu.remove(); document.removeEventListener('click', closeMenu, true); };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.isConnected) { closeMenu(); return; }
    // 动态定位：贴按钮下缘右对齐（布局定位参数，非主题样式）
    const r = btn.getBoundingClientRect();
    menu.style.top = r.bottom + 6 + 'px';
    menu.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    document.body.append(menu);
    document.addEventListener('click', closeMenu, true);
  });
  return btn;
}

/* ---------- 403 壳页（05 §2.8：已登录非 admin；侧栏只留品牌，动作全部收起） ---------- */
function render403() {
  const side = document.getElementById('side');
  side.replaceChildren(
    el('a', { class: 'c-side-brand', href: '/app' }, el('span', { class: 'c-logo', text: '◆' }), t('c.console')),
  );
  const top = document.getElementById('top');
  top.replaceChildren(el('div', { class: 'c-top-crumb' }, el('h1', { text: '403' })));
  const page = document.getElementById('page');
  page.replaceChildren();
  const box = el('div', { class: 'c-f403 kt-card' });
  box.append(el('p', { class: 'c-f403-code', text: '403' }));
  box.append(el('h2', { text: t('c.f403.title') }));
  box.append(el('p', { text: t('c.f403.desc') }));
  const actions = el('div', { class: 'c-f403-actions' });
  actions.append(el('a', { class: 'kt-btn primary', href: '/login', text: t('c.f403.switch') }));
  actions.append(el('a', { class: 'kt-btn', href: '/assistant', text: t('c.f403.backAi') }));
  // 迭代四（用户反馈 2026-11-14）：残留的非管理员会话（如插件网页端登录的 alice）会让
  // 403 页成为死胡同——补「退出登录」按钮：吊销当前 cookie 会话后回到登录页（不带 next=/console 防重登再撞 403）
  const logoutBtn = el('button', { class: 'kt-btn', type: 'button', text: t('c.f403.logout') });
  logoutBtn.addEventListener('click', async () => {
    try { await api('/api/v2/auth/sign-out', { method: 'POST', body: {} }); } catch { /* 会话已失效也继续 */ }
    location.replace('/login');
  });
  actions.append(logoutBtn);
  const cause = el('p', { class: 'hint', text: t('c.f403.staleHint') });
  box.append(actions, cause);
  page.append(box);
}

/* ---------- 路由 ---------- */
/** 解析 hash：#/users?q=x&status=banned → { id:'users', query:{q:'x',…} } */
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [id, qs] = raw.split('?');
  const query = {};
  // U-111：残缺百分号序列（如 %E0%A4%A）解码失败回退原始字符串，继续路由不崩控制台壳
  const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  if (qs) {
    for (const kv of qs.split('&')) {
      const [k, v] = kv.split('=');
      if (k) query[safeDecode(k)] = safeDecode(v ?? '');
    }
  }
  return { id: id || 'overview', query };
}

let currentPageId = null;
async function route() {
  if (!bootReady || !ME) return;
  if (!isAdmin() && !isOps()) { render403(); return; }
  const { id, query } = parseHash();
  if (!canSee(id)) { location.replace('#/status'); return; }
  let page = BY_ID.get(id);
  if (!page) { location.replace('#/overview'); return; }
  currentPageId = page.id;
  // 侧栏高亮
  document.querySelectorAll('.c-side-link').forEach((a) => a.classList.toggle('on', a.dataset.page === page.id));
  // 顶栏随路由重建（面包屑页题）+ 文档标题
  buildTop(page);
  document.title = t(page.navKey) + ' · ' + t('c.console');
  // 移动端：进入新页后收起抽屉；桌面保持用户折叠偏好不动
  if (window.matchMedia('(max-width: 960px)').matches) setSideOpen(false);
  const container = document.getElementById('page');
  container.replaceChildren();
  try {
    await page.render(container, {
      query,
      me: ME,
      navigate: (id2, q) => { location.hash = '#/' + id2 + (q ? '?' + new URLSearchParams(q).toString() : ''); },
      refreshMode: loadModeState, // 模式切换页通知壳重绘顶栏徽标（status 系统卡用）
    });
  } catch (err) {
    // 页面级兜底（页面内部数据块各有独立错误态；此处防渲染期异常白屏）
    console.warn('[console] render fail:', err);
    container.replaceChildren();
    const { errorState } = await import('./ui.js');
    container.append(errorState(String(err?.message ?? err), () => void route()));
  }
}

window.addEventListener('hashchange', route);

/* ---------- 启动：会话探测（better-auth 契约：200 + null body = 未登录，不是 401） ---------- */
(async () => {
  const r = await api('/api/v2/auth/get-session');
  const u = r.ok && r.json ? r.json.user : null;
  if (!u) { redirectToLogin(); return; }
  ME = u;
  bootReady = true;
  buildSide();
  initSideState();
  window.addEventListener('resize', paintBurger);
  if (!isAdmin() && !isOps()) { render403(); return; }
  if (isAdmin()) loadModeState(); // 模式门控徽标（admin 接口，ops 无权）
  if (!location.hash) location.replace('#/overview');
  await route();
})();
