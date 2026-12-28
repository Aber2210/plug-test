// Moox PWA Service Worker（N-115）：部署戳命名桶 + 公开静态壳预缓存 + /app 运行时 HTML 独立桶。
// 契约：
//   - BUILD_STAMP 由 /sw.js 路由下发时注入 assetVer（与 /web/v-<stamp>/ 命名空间一致）
//   - VER 桶存公开静态壳；VER-html 桶存运行时 /app 导航 HTML（登出/换号 CLEAR_PRIVATE_CACHE 只清 HTML 桶）
//   - /api/** 与其余非 GET/跨源请求一律 passthrough（在线语义，不 respondWith）
//   - /web/**（含 /web/v-<stamp>/**）cache-first，缓存键归一化为去版本前缀的 /web/... 完整 URL
//   - navigate network-first：只缓存 res.ok && !res.redirected 且非 /login 的 /app HTML；离线兜底恒返回真实 Response
const BUILD_STAMP = '__MOOX_SW_VER__';
const VER = 'app-' + BUILD_STAMP;
const HTML_CACHE = VER + '-html';
const OFFLINE_URL = '/web/offline.html';
const SHELL_URLS = ['/web/offline.html', '/web/tokens.css', '/web/app.css', '/web/app/app.css'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    try {
      const c = await caches.open(VER);
      await Promise.all(SHELL_URLS.map((u) => c.add(u).catch(() => {})));
    } catch { /* 保底 inline 离线页仍可用 */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('app-') && k !== VER && k !== HTML_CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'CLEAR_PRIVATE_CACHE') {
    e.waitUntil((async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('app-') && k.endsWith('-html')).map((k) => caches.delete(k)));
    })());
  }
});

function normalizeWebKey(rawUrl) {
  const u = new URL(rawUrl, self.location.origin);
  const m = /^\/web\/v-[^/]+(\/.*)$/.exec(u.pathname);
  const path = m ? '/web' + m[1] : u.pathname;
  return self.location.origin + path;
}

const INLINE_OFFLINE_HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>当前离线 · Moox</title>' +
  '<link rel="stylesheet" href="/web/tokens.css"><link rel="stylesheet" href="/web/app.css"></head>' +
  '<body><main class="wrap wrap-narrow"><section class="kt-card"><h1>当前离线 / You are offline</h1>' +
  '<p>网络连接不可用。已缓存的应用壳与本地稍后读副本可稍后查看，或联网后重试。</p>' +
  '<a class="kt-btn" href="/app">返回工作台 / Open app</a></section></main></body></html>';

async function offlineResponse() {
  try {
    const hit = await caches.match(OFFLINE_URL);
    if (hit) return hit;
  } catch { /* ignore */ }
  return new Response(INLINE_OFFLINE_HTML, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // API 一律 passthrough

  // /web/ 静态资产（含版本化前缀）：cache-first + 归一化键 + await 落盘后再返回
  if (url.pathname.startsWith('/web/')) {
    const normKey = normalizeWebKey(req.url);
    e.respondWith((async () => {
      try {
        const cache = await caches.open(VER);
        const hit = await cache.match(normKey);
        if (hit) return hit;
        const res = await fetch(req);
        if (res && res.ok) await cache.put(normKey, res.clone());
        return res;
      } catch {
        try {
          const fallbackHit = await caches.match(normKey);
          if (fallbackHit) return fallbackHit;
        } catch { /* ignore */ }
        return new Response('', { status: 504, statusText: 'Offline asset unavailable' });
      }
    })());
    return;
  }

  if (req.mode === 'navigate') {
    const isAppPath = url.pathname === '/app' || url.pathname.startsWith('/app/');
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          let finalPath = '';
          try { finalPath = new URL(res.url).pathname; } catch { finalPath = ''; }
          if (!res.redirected && isAppPath && finalPath !== '/login' && !finalPath.startsWith('/login/')) {
            // /app 壳 HTML 不含私有快照数据（数据在 localStorage 按 uid 隔离）；/account 等私有页不缓存
            try {
              const hc = await caches.open(HTML_CACHE);
              await hc.put(self.location.origin + '/app', res.clone());
            } catch { /* 缓存失败不影响在线响应 */ }
          }
          return res;
        }
        return await navigationFallback(req, isAppPath);
      } catch {
        const cached = await navigationFallback(req, isAppPath);
        if (cached) return cached;
        return offlineResponse();
      }
    })());
  }
});

async function navigationFallback(req, isAppPath) {
  try {
    if (isAppPath) {
      const hc = await caches.open(HTML_CACHE);
      const appHit = (await hc.match(self.location.origin + '/app')) || (await hc.match(req));
      if (appHit) return appHit;
    } else {
      const direct = await caches.match(req);
      if (direct) return direct;
    }
  } catch { /* ignore */ }
  return offlineResponse();
}
