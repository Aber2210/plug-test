// 内容脚本：链接悬停操作条（AI 分析 / 稍后读）
// 注入所有页面；悬停 <a href> 约 500ms 后在链接附近浮出操作条
(() => {
  if (window.__ktHoverMenuLoaded) return;
  window.__ktHoverMenuLoaded = true;
  // 受设置 settings.webHoverMenu 控制（默认 off，完全禁用零开销）；文案跟随 mxLang。
  // 注意：语言在脚本已注入的页面上不会热切换，导航（重新注入）后生效——
  // registerContentScripts 只对新导航自动注入。
  try {
    chrome.storage.local.get({ settings: {} }, (s) => {
      const st = s.settings || {};
      if (st.webHoverMenu === 'on') init(st.mxLang === 'en' ? 'en' : 'zh');
    });
  } catch { /* 非扩展环境忽略 */ }
  function init(lang) {
  const T = lang === 'en' ? {
    ai: '✨ AI', rl: '⏱ Read later', analyzing: '<span class="kt-spin"></span> Analyzing…',
    added: '✓ Added to Read Later', dup: 'Already in Read Later',
    fail: 'Failed: ', aiFail: 'AI failed: ', noResp: 'No response',
  } : {
    ai: '✨ AI 分析', rl: '⏱ 稍后读', analyzing: '<span class="kt-spin"></span> 分析中…',
    added: '✓ 已加入稍后读', dup: '已在稍后读清单中',
    fail: '失败：', aiFail: 'AI 分析失败：', noResp: '无响应',
  };

  const CSS = `
  .kt-hover-bar{position:fixed;z-index:2147483647;display:flex;gap:2px;padding:4px;border-radius:8px;
    background:rgba(32,33,36,.92);box-shadow:0 2px 10px rgba(0,0,0,.3);font:12px/1.4 system-ui,sans-serif;}
  .kt-hover-bar button{border:0;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;
    background:transparent;color:#e8eaed;display:inline-flex;align-items:center;gap:4px;}
  .kt-hover-bar button:hover{background:rgba(255,255,255,.12)}
  .kt-hover-bar button.kt-busy{opacity:.5;pointer-events:none}
  .kt-hover-bar .kt-spin{width:10px;height:10px;border:2px solid #8ab4f8;border-top-color:transparent;
    border-radius:50%;display:inline-block;animation:kt-rot .8s linear infinite}
  @keyframes kt-rot{to{transform:rotate(360deg)}}
  .kt-toast{position:fixed;z-index:2147483647;bottom:24px;left:50%;transform:translateX(-50%);
    background:rgba(32,33,36,.94);color:#e8eaed;padding:8px 18px;border-radius:20px;font:13px/1.4 system-ui,sans-serif;
    box-shadow:0 2px 10px rgba(0,0,0,.3);}
  .kt-ai-pop{position:fixed;z-index:2147483647;max-width:420px;max-height:300px;overflow:auto;
    background:#fff;color:#202124;border:1px solid #ddd;border-radius:8px;padding:12px 14px;
    box-shadow:0 4px 16px rgba(0,0,0,.18);font:13px/1.6 system-ui,sans-serif;white-space:pre-wrap;}
  .kt-ai-pop .kt-ai-close{position:absolute;top:4px;right:8px;cursor:pointer;color:#999;font-size:14px}
  @media (prefers-color-scheme:dark){.kt-ai-pop{background:#202124;color:#bdc1c6;border-color:#5f6368}}
  `;
  const styleEl = document.createElement('style');
  styleEl.textContent = CSS;
  document.documentElement.appendChild(styleEl);

  // SW 冷启动竞态：唤醒中首条消息可能无响应，与 common.js sendMsg 同策略重试一次；
  // 已送达的消息必有响应，不会重复执行（readlater.add 有去重、ai.analyze 幂等）
  const send = (type, data) => new Promise((resolve) => {
    let tries = 0;
    const post = () => {
      tries++;
      chrome.runtime.sendMessage({ type, data }, (res) => {
        void chrome.runtime.lastError;
        if (!res && tries === 1) { setTimeout(post, 120); return; }
        resolve(res || { errcode: -1, errmsg: T.noResp });
      });
    };
    post();
  });

  const toast = (text, ms = 2200) => {
    const el = document.createElement('div');
    el.className = 'kt-toast';
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), ms);
  };

  let bar = null, hideTimer = null, showTimer = null, currentLink = null;

  const removeBar = () => { if (bar) { bar.remove(); bar = null; } };

  const showBar = (link, x, y) => {
    removeBar();
    currentLink = link;
    bar = document.createElement('div');
    bar.className = 'kt-hover-bar';

    const bAI = document.createElement('button');
    bAI.textContent = T.ai;
    const bRL = document.createElement('button');
    bRL.textContent = T.rl;

    bRL.onclick = async () => {
      const r = await send('readlater.add', {
        url: link.href, title: link.textContent.trim().slice(0, 200),
      });
      toast(r.errcode ? (T.fail + r.errmsg) :
        (r.data && r.data.duplicated ? T.dup : T.added));
    };

    bAI.onclick = async () => {
      bAI.classList.add('kt-busy');
      bAI.innerHTML = T.analyzing;
      const r = await send('ai.analyze', {
        url: link.href, title: link.textContent.trim().slice(0, 200),
      });
      removeBar();
      if (r.errcode) { toast(T.aiFail + r.errmsg, 3500); return; }
      showAiPop(r.data.summary, x, y);
    };

    bar.appendChild(bAI);
    bar.appendChild(bRL);
    document.body.appendChild(bar);
    // 定位：链接下方，屏幕边缘自动翻转
    const bw = 180, bh = 36;
    let left = Math.min(x, window.innerWidth - bw - 8);
    let top = y + 16;
    if (top + bh > window.innerHeight - 8) top = y - bh - 12;
    bar.style.left = Math.max(8, left) + 'px';
    bar.style.top = Math.max(8, top) + 'px';
  };

  const showAiPop = (text, x, y) => {
    document.querySelectorAll('.kt-ai-pop').forEach((e) => e.remove());
    const pop = document.createElement('div');
    pop.className = 'kt-ai-pop';
    pop.style.position = 'fixed';
    const close = document.createElement('span');
    close.className = 'kt-ai-close';
    close.textContent = '✕';
    close.onclick = () => pop.remove();
    const body = document.createElement('div');
    body.textContent = text;
    pop.appendChild(close);
    pop.appendChild(body);
    document.body.appendChild(pop);
    const rect = pop.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 12)) + 'px';
    pop.style.top = Math.max(8, Math.min(y + 16, window.innerHeight - rect.height - 12)) + 'px';
    setTimeout(() => pop.remove(), 60000);
  };

  document.addEventListener('mouseover', (e) => {
    if (bar && (bar.contains(e.target) || e.target.closest('.kt-ai-pop'))) return;
    const link = e.target.closest && e.target.closest('a[href^="http"]');
    clearTimeout(hideTimer);
    if (!link) { hideTimer = setTimeout(removeBar, 250); return; }
    if (link === currentLink && bar) return;
    clearTimeout(showTimer);
    showTimer = setTimeout(() => {
      const r = link.getBoundingClientRect();
      showBar(link, r.left, r.bottom);
    }, 500);
  }, true);

  document.addEventListener('scroll', removeBar, true);
  window.addEventListener('blur', removeBar);
  }
})();
