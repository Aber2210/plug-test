// Moox SPA 路由（B26）：moox.html 为唯一文档壳，hash 路由切换视图。
// 路由表：#/home（默认）→ home.js，#/readlater、#/options、#/account、#/ai。
// 视图模块只导出 main()（自启动已移除，由本路由统一驱动 + 统一错误兜底）；
// 各模块 main() 均可重入（清空 #root 全量重绘），模块级守卫（homeGlobalsBound/
// rlKbdBound/watchRemoteSync 单例）保证监听器不重复。
// 切换动画走 View Transitions（可用时）；prefers-reduced-motion 下直接切换。
import { errMsg, routeEpoch } from './common.js';

const ROUTES = {
  'home': 'home.js',
  'readlater': 'readlater.js',
  'options': 'options.js',
  'account': 'account.js',
  'ai': 'aipage.js',
};

function currentRoute() {
  const h = (location.hash || '').replace(/^#\/?/, '').split('?')[0];
  return Object.prototype.hasOwnProperty.call(ROUTES, h) ? h : 'home';
}

function renderError(route, e) {
  const root = document.getElementById('root');
  root.innerHTML = '';
  const div = document.createElement('div');
  div.className = 'kt-msg error';
  div.style.margin = '2rem';
  div.textContent = errMsg('err.page.loadFail') + (e && e.message ? e.message : String(e));
  root.appendChild(div);
}

// A-10：视图在写 DOM 前会 await 设置/网络，慢请求时整屏空白。这里给路由加一层
// 加载兜底（A-11）：400ms 后若内容区仍为空才显示遮罩——有骨架的视图不受影响；20s 给重载。
const LOADING_ID = 'mx-route-loading';
let loadingTimer = 0;
let slowTimer = 0;
const isZh = () => (navigator.language || '').toLowerCase().startsWith('zh');
function showLoading(on) {
  const cur = document.getElementById(LOADING_ID);
  if (!on) {
    if (cur) cur.remove();
    clearTimeout(slowTimer);
    return;
  }
  if (cur) return;
  const box = document.createElement('div');
  box.className = 'mx-route-loading-box';
  const dot = document.createElement('div');
  dot.className = 'mx-route-loading-dot';
  const label = document.createElement('div');
  label.textContent = isZh() ? '加载中…' : 'Loading…';
  box.append(dot, label);
  const wrap = document.createElement('div');
  wrap.id = LOADING_ID;
  wrap.className = 'mx-route-loading';
  wrap.appendChild(box);
  document.body.appendChild(wrap);
  slowTimer = setTimeout(() => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mx-route-loading-retry';
    btn.textContent = isZh() ? '重新加载' : 'Reload';
    btn.onclick = () => location.reload();
    box.appendChild(btn);
  }, 20000);
}
function beginLoading() {
  clearTimeout(loadingTimer);
  // 只在「内容区仍为空」时兜底：已有骨架/内容的视图（如 options）不遮罩
  loadingTimer = setTimeout(() => {
    const el = document.getElementById('root');
    if (el && el.children.length === 0) showLoading(true);
  }, 400);
}
function endLoading() { clearTimeout(loadingTimer); showLoading(false); }


// 页面模块缓存 + 空闲预载：首次点击即命中，避免在路由切换里现加载（会白屏等 IO）
const moduleCache = new Map();
function loadModule(route) {
  if (!moduleCache.has(route)) {
    moduleCache.set(route, import(chrome.runtime.getURL('js/' + ROUTES[route])).catch((e) => {
      moduleCache.delete(route);   // 失败不缓存，下次重试
      throw e;
    }));
  }
  return moduleCache.get(route);
}
// 说明：不做空闲预载——ESM 预载会执行各页面模块的顶层副作用，干扰当前页；
// 白屏已由「先加载模块再替换内容」解决，实测切换 50~70ms，无需预载。

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  routeEpoch.value = seq;
  const route = currentRoute();
  const root = document.getElementById('root');
  // 关键顺序：先取模块，再清空内容。反过来（先清空）会在模块加载期间露出白屏 +
  // 转圈，越冷的模块越明显；先加载则旧内容一直可见，切换是"瞬间替换"。
  const doSwap = async () => {
    if (seq !== renderSeq) return;   // 已有更新的路由在渲染：迟到的旧 swap 中止
    const mod = await loadModule(route);
    if (seq !== renderSeq) return;   // import 期间用户又切了视图
    // 每次切换用全新 #root 节点替换：旧视图在 await 前捕获的 root 引用指向已脱离文档的旧节点，晚到写入不污染新路由
    const liveRoot = document.getElementById('root');
    const freshRoot = liveRoot.cloneNode(false);
    liveRoot.replaceWith(freshRoot);
    await mod.main();
  };
  beginLoading();
  try {
    if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const vt = document.startViewTransition(doSwap);
      // 快速连续切换会让未完成的过渡 skip/abort：显式消费 ready/finished 拒绝，杜绝 unhandledrejection
      if (vt && typeof vt.ready !== 'undefined') Promise.resolve(vt.ready).catch(() => {});
      if (vt && typeof vt.finished !== 'undefined') Promise.resolve(vt.finished).catch(() => {});
      try {
        await vt.updateCallbackDone;
      } catch (e) {
        // 过渡被跳过或 DOM 更新超时且当前仍是最新路由：回退无过渡渲染保证视图与 hash 一致；其余异常交外层 renderError
        if (seq !== renderSeq) return;
        if (e && (e.name === 'AbortError' || /transition|viewtransition|timeout/i.test(String(e.message || e)))) {
          await doSwap();
        } else {
          throw e;
        }
      }
    } else {
      await doSwap();
    }
  } catch (e) {
    if (seq === renderSeq) renderError(route, e);
  } finally {
    if (seq === renderSeq) endLoading();   // 只有最新一次路由负责收起加载态
  }
}

// omnibox ?q= 与旧深链兼容：无 hash 时保持 URL 干净（SW 的 tabs.query 按前缀聚焦依赖它）
if (!location.hash) history.replaceState(null, '', location.pathname + location.search);

// UI5（2026-11-13 用户需求）：扩展页 tab 自动固定——钉住后在浏览器标签条中只显示 logo、
// 不展示名称，宽度约为普通网页 tab 的 1/4（与正常网页 tab 不同宽）。
// 每个 tab 只在首次加载时固定一次（sessionStorage 随 tab 存活）：用户手动取消固定后
// 刷新/SPA 路由切换不会反复钉住；新开的扩展页 tab 仍会自动固定。
try {
  const cur = await chrome.tabs.getCurrent();
  if (cur && !cur.pinned && !sessionStorage.getItem('mxExtTabPinned')) {
    sessionStorage.setItem('mxExtTabPinned', '1');
    chrome.tabs.update(cur.id, { pinned: true }).catch(() => { /* 忽略 */ });
  }
} catch { /* 非 tab 环境（SW/测试导入本模块）忽略 */ }

window.addEventListener('hashchange', render);
render();
