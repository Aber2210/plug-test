// Moox 主题预加载（经典脚本，须在 <head> 中先于样式/模块执行）
// 职责：
//  1. 作为主题预设表（MX_THEME_PRESETS）与主题应用函数（MX_APPLY_THEME）的唯一来源；
//     ui.js 等模块通过 globalThis 读取，避免双份定义漂移。
//  2. 首帧之前应用主题：优先读 sessionStorage 缓存（同步、零闪烁），
//     再异步读取 chrome.storage 的权威设置校正并回写缓存。
//  3. 页面间跳转（点击导航栏按钮）时缓存命中，从根上消除"先白后黑"闪屏。
(function () {
  if (globalThis.MX_THEME_BOOTED) return;
  globalThis.MX_THEME_BOOTED = true;
  // 构建标记：排查"改了没生效"时先确认跑的是哪份（2026-11-27）
  try {
    document.documentElement.setAttribute('data-build', 'R92');
    console.info('[moox] ui build R92 · v' + chrome.runtime.getManifest().version);
  } catch (e) { /* 非扩展环境忽略 */ }

  // 预设表唯一来源：js/theme-presets.js（经典脚本，先于本文件加载）
  var PRESETS = globalThis.MX_THEME_PRESETS || {};


  var CACHE_KEY = 'mxThemeCache';
  var DEFAULT_THEME = { preset: 'midnight', mode: 'dark', customAccent: '' };

  function hexToRgba(hex, a) {
    var m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || '');
    if (!m) return '';
    return 'rgba(' + parseInt(m[1], 16) + ',' + parseInt(m[2], 16) + ',' + parseInt(m[3], 16) + ',' + a + ')';
  }

  // 自定义 accent 白名单校验（审查汇总 XSS-1）：mxTheme 随 settings 整体同步，恶意快照
  // 可注入任意 CSS 文本（@import 外链/属性选择器侧信道）。只接受 hex 颜色，非法值回落预设。
  function safeAccent(v, fallback) {
    var s = String(v || '').trim();
    return /^#([a-f\d]{3}|[a-f\d]{4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(s) ? s : fallback;
  }

  // 与 ui.js applyThemeV2 相同的效果：注入 CSS 变量 + 切换 html.light/dark 类
  function applyMxTheme(mx) {
    try {
      var t = mx || DEFAULT_THEME;
      var preset = PRESETS[t.preset] || PRESETS.midnight;
      var mode = t.mode || preset.mode;
      var accent = safeAccent(t.customAccent, preset.vars['--accent']);
      var base = mode === 'light' ? PRESETS.daylight.vars : preset.vars;
      var vars = Object.assign({}, base, {
        '--accent': accent,
        '--link-1st': accent,
        '--link-2nd': accent,
        '--bg-tree': hexToRgba(accent, mode === 'dark' ? 0.14 : 0.10) || base['--bg-tree'],
        '--mx-brand': preset.brand,
      });
      var styleEl = document.getElementById('mx-theme-vars');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'mx-theme-vars';
        (document.head || document.documentElement).appendChild(styleEl);
      }
      var body = Object.keys(vars).map(function (k) { return k + ':' + vars[k] + ' !important'; }).join(';');
      // !important 必须保留：缓存命中的同步路径会把 #mx-theme-vars 插在 ui.css 之前，
      // 同优先级的 :root/:root.dark 兜底变量会按文档顺序反超主题值（表现为跳转后各页色差）
      styleEl.textContent = ':root,:root.light,:root.dark{' + body + '}';
      var root = document.documentElement;
      root.classList.toggle('dark', mode === 'dark');
      root.classList.toggle('light', mode === 'light');
      return { preset: preset, mode: mode, accent: accent };
    } catch (e) { return null; }
  }
  globalThis.MX_APPLY_THEME = applyMxTheme;

  function writeCache(mx) {
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(mx || null)); } catch (e) { /* 忽略 */ }
  }

  // 1) 同步阶段：命中缓存立即应用（跳转场景零闪烁的关键）
  try {
    var cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null');
    if (cached) applyMxTheme(cached);
  } catch (e) { /* 忽略 */ }

  // 2) 异步阶段：chrome.storage 权威值校正 + 回写缓存（主题刚在别页修改的场景）
  function refresh() {
    try {
      chrome.storage.local.get({ settings: null }, function (v) {
        if (v && v.settings && v.settings.mxTheme) {
          applyMxTheme(v.settings.mxTheme);
          writeCache(v.settings.mxTheme);
        } else if (v && !sessionStorage.getItem(CACHE_KEY)) {
          applyMxTheme(DEFAULT_THEME);
          writeCache(DEFAULT_THEME);
        }
      });
    } catch (e) { /* 非扩展环境（测试页直开）忽略 */ }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', refresh);
  } else {
    refresh();
  }
  // 其他标签页修改主题时跟随（存储事件；chrome.storage 不可监听 sessionStorage）
  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area === 'local' && changes.settings) {
        var mx = (changes.settings.newValue || {}).mxTheme;
        if (mx) { applyMxTheme(mx); writeCache(mx); }
      }
    });
  } catch (e) { /* 忽略 */ }
})();
