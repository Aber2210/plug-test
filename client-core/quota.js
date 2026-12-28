//client-core: Moox 平台无关客户端内核（U-106 429 配额错误解析抽取，2026-12-26）。
//真实消费：扩展端 js/rl-assistant.js 直接 import（js/aipage.js 现役 429 解析口径同源）；
//Web 端如需消费请直接 import 源文件，无 vendor 同步副本产物。
//零依赖：不依赖 chrome.* 或 DOM；t 由调用方注入（可选）。
'use strict';

// AI 流式非 2xx（client-core/ai-stream.js）在 err.responseBody 上挂响应原文（字符串），不设 err.body。
// 兼容旧调用方 err.body（JSON 字符串或已解析对象）；返回 { used, quota, resetAt(ms|null) } 或 null。
export function parseQuotaExceeded(err) {
  if (!err || typeof err !== 'object') return null;
  const raw = err.responseBody !== undefined && err.responseBody !== null ? err.responseBody : err.body;
  let j = null;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try { j = JSON.parse(raw); } catch { return null; }
  } else if (raw && typeof raw === 'object') {
    j = raw;
  } else {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  // 优先 error 内嵌 used/quota；服务端 v2 平铺 {error:{code,message}, used, quota, resetAt} 时回退顶层
  const q = j.error && typeof j.error === 'object' && ('used' in j.error) ? j.error : j;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const used = num(q.used) !== null ? num(q.used) : num(j.used);
  if (used === null) return null;
  const quota = num(q.quota) !== null ? num(q.quota) : num(j.quota);
  const resetRaw = q.resetAt != null ? q.resetAt : j.resetAt;
  let resetAt = null;
  if (typeof resetRaw === 'number' && Number.isFinite(resetRaw) && resetRaw > 0) {
    resetAt = resetRaw < 1e12 ? Math.round(resetRaw * 1000) : resetRaw;   // 秒级 <1e12 转毫秒
  }
  return { used, quota, resetAt };
}

// 格式化现有配额文案（与 aipage quota429Message 同 i18n 键 ai.quota429At / ai.quota429）；
// 解析失败返回空串由调用方回落原错误消息；未传 t 时给安全兜底文案。
export function formatQuotaExceeded(err, t) {
  const q = parseQuotaExceeded(err);
  if (!q) return '';
  const quotaText = q.quota != null ? q.quota : '?';
  const resetText = q.resetAt ? new Date(q.resetAt).toLocaleString() : '';
  if (typeof t === 'function') {
    try { return resetText ? t('ai.quota429At', q.used, quotaText, resetText) : t('ai.quota429', q.used, quotaText); }
    catch { /* t 异常时回落纯文本 */ }
  }
  return resetText
    ? `AI quota used up: ${q.used}/${quotaText} used, resets ${resetText}`
    : `AI quota used up: ${q.used}/${quotaText} used`;
}
