// Moox PWA Service Worker（/app 离线壳，2026-11-11）：仅做静态壳缓存，API 一律直连（在线语义）。
// 策略：
//   - /web/v-<stamp>/** 版本化资产：部署戳命名空间内不可变 → cache-first（B42 机制天然防陈旧）
//   - 页面导航（/app 等）：network-first + 离线回退缓存副本（HTML 恒 no-cache，缓存仅为离线兜底）
//   - /api/** 与其余请求：passthrough（登录墙/实时数据不做离线语义）
// 更新：SW 本体由 /sw.js 路由恒 no-cache 下发；skipWaiting + clients.claim 即时接管。
const VER = 'app-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;               // API 直连（在线语义）
  if (url.pathname.startsWith('/web/v-')) {                    // 版本化资产：cache-first
    e.respondWith(caches.open(VER).then(async (cache) => {
      const hit = await cache.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res && res.ok) cache.put(e.request, res.clone());
      return res;
    }).catch(() => fetch(e.request)));
    return;
  }
  if (e.request.mode === 'navigate') {                         // 页面：network-first + 离线回退
    e.respondWith(fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(VER).then((c) => c.put(e.request, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match(e.request).then((hit) => hit || caches.match('/app'))));
  }
});
