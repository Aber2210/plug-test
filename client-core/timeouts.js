//client-core: Moox 平台无关客户端内核 — 消息/HTTP 超时分级契约（A-107 单一真源）。
//本模块纯常量与纯函数、零依赖，供 js/common.js（sendMsg）与 js/auth.js（httpFetch）共用。
//核心原则：页面 sendMsg 超时必须严格大于 SW 内部 HTTP 超时，避免「页面已报失败、SW 副作用仍继续」。
'use strict';

export const MSG_TIMEOUTS = {
  // SW 内 httpFetch 默认总超时（client-core/http.js 默认 30000，auth.js remote/sdkFetch 引用同一值）
  swHttpMs: 30000,
  // sendMsg 兜底默认：30s（SW HTTP 默认预算）+ 5s 余量（排队/冷启动/序列化），页面绝不先于后端放弃
  defaultMs: 35000,
  // 只读轻查询（subscription.get/auth.usage/getPlans 在 auth.js 内部 HTTP 预算为 8s）：8s + 7s 余量
  readMs: 15000,
  // 下单/支付网关（Hyperswitch 建单网络往返 + 事务）：30s SW HTTP + 15s 网关/事务余量
  orderPayMs: 45000,
  // SW 内部 AI 非流式 HTTP/fetch 预算：服务端非流式预算 60s + 5s 收尾余量（严格小于外层 aiTaskMs，AC5.6）
  aiHttpMs: 65000,
  // AI 非流式任务（总结/分析/整理/问答）页面 sendMsg 外层预算：SW 65s + 10s 余量（>= 报告建议 70s）
  aiTaskMs: 75000,
  // 云同步/导入导出（大批量 IndexedDB 读写 + 网络传输，无单一 30s HTTP 即返回保证）：90s
  syncImportMs: 90000,
};

// 严格只读、无副作用的幂等 type 白名单：仅这些 type（或调用方显式 opts.retryable===true）允许
// 在 SW 冷启动 coldMiss / port closed（消息未送达监听器）时自动重发，且最多重发 1 次。
// 注意：port closed 也可能发生在 handler 已开始执行之后，因此非白名单写操作一律不自动重发。
export const READONLY_RETRYABLE_TYPES = Object.freeze(new Set([
  'alive',
  'auth.session',
  'auth.usage',
  'auth.sessions',
  'subscription.get',
  'subscription.plans',
  'ai.models',
  'readlater.list',
  'rl.cacheStats',
  'sync.settings',
]));

// 下单幂等 type：sendMsg 自动注入 clientRequestId（单次 sendMsg 内所有尝试共用同一 id）
export const ORDER_MSG_TYPES = Object.freeze(new Set([
  'subscription.order',
  'order.create',
]));

export function isOrderMsgType(type) {
  return ORDER_MSG_TYPES.has(String(type || ''));
}

export function isRetryableReadMsgType(type) {
  return READONLY_RETRYABLE_TYPES.has(String(type || ''));
}

// 按 type 分级映射页面 sendMsg 默认超时；opts.timeoutMs / opts.timeout（旧签名）优先。
export function msgTimeoutForType(type, opts = {}) {
  const explicit = Number(opts.timeoutMs != null ? opts.timeoutMs : opts.timeout);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const t = String(type || '');
  if (isOrderMsgType(t) || /^pay\./.test(t)) return MSG_TIMEOUTS.orderPayMs;
  if (t === 'readlater.importMerge' || t === 'readlater.replaceAll' || /^sync\./.test(t)) {
    return t === 'sync.settings' ? MSG_TIMEOUTS.readMs : MSG_TIMEOUTS.syncImportMs;
  }
  if (t.startsWith('ai.') && t !== 'ai.models' && t !== 'ai.remoteChanged') return MSG_TIMEOUTS.aiTaskMs;
  if (isRetryableReadMsgType(t) || t === 'readlater.reader') {
    return t === 'readlater.reader' ? MSG_TIMEOUTS.defaultMs : MSG_TIMEOUTS.readMs;
  }
  return MSG_TIMEOUTS.defaultMs;
}

export function newClientRequestId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      const id = globalThis.crypto.randomUUID();
      if (/^[A-Za-z0-9_-]{1,64}$/.test(id)) return id;
    }
    const u = new Uint8Array(16);
    globalThis.crypto.getRandomValues(u);
    u[6] = (u[6] & 0x0f) | 0x40;
    u[8] = (u[8] & 0x3f) | 0x80;
    const hex = Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch {
    // 极端非安全上下文兜底：仅字母数字与 _，长度 < 64
    return 'cr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }
}
