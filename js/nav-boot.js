// Moox 导航首帧静态化（nav-boot）—— 消除点击导航按钮跳转时的
// 「空白 → 顶栏弹出 → 整页淡入」刷新/跳跃感（机理与方案见 docs/代码审查与优化建议-v4.3.md §一）。
// 用法：各页 <body> 的第一个子元素必须是 <script src="./js/nav-boot.js"></script>（同步经典脚本）。
// 原理：
//   1. 本脚本在首帧前同步产出与 ui.js renderHeader 同构的顶栏 DOM（data-boot 标记）；
//   2. 文案/图标/登录态/角标全部取自同步缓存（theme-boot / i18n / ui.js 写入的 sessionStorage），
//      跳转落地的第一帧顶栏即完整、与上一页逐像素一致，按钮零位移；
//   3. 模块加载后 ui.js renderHeader() 检测 data-boot 并 replaceWith 原位接管，用
//      t()/权威存储重画一遍——结构相同则切换无感，字典改动一帧内自愈。
// 注意：nav.* 文案是 js/i18n.js 的镜像（与 background.js「SW 侧内联字典」同一先例），
//       修改 i18n.js 的 nav.* 键时必须同步这里，否则首帧文字会闪变一次。
(function () {
  if (globalThis.MX_NAV_BOOTED) return;
  globalThis.MX_NAV_BOOTED = true;

  var ss = function (k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } };
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  var url = function (p) { try { return chrome.runtime.getURL(p); } catch (e) { return p; } };

  var lang = ss('mxLangCache') === 'en' ? 'en' : 'zh';
  // 镜像 i18n.js STRINGS[lang] 的 nav.* 键（勿单独改动任一侧；langLabel 不再使用，语言切换为 中/En 成对按钮）
  var STR = lang === 'en'
    ? { notes: 'Tabs', readlater: 'Read Later', ai: 'AI Assistant', login: 'Sign in', settings: 'Settings',
        themeTitle: 'Toggle dark/light', langTitle: 'Switch language (中文/English)',
        loginTitle: 'Sign in / Sign up', cloud: 'Cloud account' }
    : { notes: '标签列表', readlater: '稍后阅读', ai: 'AI 助手', login: '登录', settings: '设置',
        themeTitle: '切换深色/浅色', langTitle: '切换语言（中文/English）',
        loginTitle: '登录 / 注册', cloud: '云端账号' };

  // 当前页激活态（B26 SPA：hash 优先，兼容独立文档路径）
  var hash = (location.hash || '').replace(/^#\/?/, '');
  var active = hash === 'readlater' ? 'readlater'
    : hash === 'ai' ? 'ai'
    : hash === 'options' ? 'settings'
    : hash === 'account' ? 'account'
    : 'notes';

  // 主题图标：theme-boot.js 写入的 mxThemeCache
  var mode = 'dark';
  try {
    var th = JSON.parse(ss('mxThemeCache') || 'null');
    if (th && (th.mode === 'light' || th.mode === 'dark')) mode = th.mode;
  } catch (e) { /* 忽略 */ }

  // 登录态：ui.js 写入的 mxUserCache {email, mode}
  var user = null;
  try { user = JSON.parse(ss('mxUserCache') || 'null'); } catch (e) { user = null; }
  var userBtn;
  // 账号页激活态与 renderHeader 一致：active 类 + aria-current（首帧/接管后无障碍语义不闪变）
  var userActiveCls = active === 'account' ? ' active' : '';
  var userAria = active === 'account' ? ' aria-current="page"' : '';
  if (user && user.email) {
    var letter = String(user.email).trim().charAt(0).toUpperCase();
    var title = user.email + '（' + STR.cloud + '）';   // v5 仅云端账号一种登录态（本机账号域已移除）
    userBtn = '<button class="mx-navbtn mx-userbtn' + userActiveCls
      + '" type="button"' + userAria + ' title="' + esc(title) + '">'
      + '<span class="mx-avatar">' + esc(letter) + '</span>'
      + '<span class="mx-usermail">' + esc(String(user.email).split('@')[0]) + '</span></button>';
  } else {
    userBtn = '<button class="mx-navbtn mx-userbtn' + userActiveCls
      + '" type="button"' + userAria + ' title="' + esc(STR.loginTitle) + '">' + esc(STR.login) + '</button>';
  }

  // 待读角标：ui.js 写入的 mxRlCache（数字）
  var rl = parseInt(ss('mxRlCache') || '0', 10);
  var badge = rl > 0 ? '<span class="mx-rl-badge">' + rl + '</span>' : '';

  // AI 入口显隐（P0-4）：与 ui.js probeAiNav 同源缓存（mxAiNavCache '1'/'0'，缺省显示）
  var aiOn = ss('mxAiNavCache') !== '0';

  var navBtn = function (href, icon, label, isActive, extra) {
    return '<a class="mx-navbtn' + (isActive ? ' active' : '') + '"' + (isActive ? ' aria-current="page"' : '')
      + ' href="' + url(href) + '" title="' + esc(label) + '">'
      + '<span class="ico">' + icon + '</span><span class="lb">' + esc(label) + '</span>' + (extra || '') + '</a>';
  };

  var html = '<header class="mx-header" data-boot><div class="inner">'
    + '<a class="brand" href="#/home" title="Moox">'
    + '<img src="' + url('images/moox.svg') + '" alt="Moox"><span class="mx-brandtext">Moox</span></a>'
    // 左组：页面链接（紧跟品牌）
    + '<nav class="mx-nav">'
    + navBtn('#/home', '📋', STR.notes, active === 'notes')
    + navBtn('#/readlater', '⏱', STR.readlater, active === 'readlater', badge)
    // P0-4：AI Assistant 顶栏入口恢复，features.aiAssistant 控显隐（缓存与 ui.js 同源）
    + (aiOn ? navBtn('#/ai', '✨', STR.ai, active === 'ai') : '')
    + navBtn('#/options', '⚙️', STR.settings, active === 'settings')
    + '</nav>'
    // 右组：语言（中/En 一组两个）→ 月亮 → 登录（右对齐）
    + '<div class="mx-right">'
    + '<div class="mx-langseg" title="' + esc(STR.langTitle) + '">'
    + '<button class="mx-langbtn' + (lang === 'zh' ? ' on' : '') + '" type="button" title="中文">中</button>'
    + '<button class="mx-langbtn' + (lang === 'en' ? ' on' : '') + '" type="button" title="English">En</button>'
    + '</div>'
    + '<button class="mx-navbtn mx-themebtn" type="button" title="' + esc(STR.themeTitle) + '">'
    + (mode === 'light' ? '☀️' : '🌙') + '</button>'
    + '<div class="mx-user">' + userBtn + '<div class="mx-dropdown"></div></div>'
    + '</div></div></header>';

  try {
    var anchor = document.currentScript;
    if (anchor) anchor.insertAdjacentHTML('afterend', html);
    else document.body.insertAdjacentHTML('afterbegin', html);
  } catch (e) { /* 极端环境放弃首帧顶栏，由 renderHeader 兜底 */ }
})();
