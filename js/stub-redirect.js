// 旧入口 stub 页（options.html / readlater.html / ai.html / account.html）跳转到 moox.html SPA hash 路由。
// 统一使用外链经典脚本避免 MV3 扩展页默认 CSP（script-src 'self'）拦截内联 <script>。
// manifest.options_ui 已直接指向 moox.html#/options；options.html 仅为兼容旧书签/旧深链保留的跳转存根。
const STUB_ROUTES = {
  'options.html': '#/options',
  'readlater.html': '#/readlater',
  'ai.html': '#/ai',
  'account.html': '#/account',
};
const hash = STUB_ROUTES[location.pathname.split('/').pop()] || '#/';
try { location.replace(chrome.runtime.getURL('moox.html') + hash); }
catch { location.replace('moox.html' + hash); }
