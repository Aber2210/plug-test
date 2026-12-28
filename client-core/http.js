//client-core: Moox 平台无关客户端内核（Phase 2 抽取，2026-11-11）。
//本文件由 js/common.js 抽取而来，扩展端经 js/common.js re-export 消费；
//真实消费：扩展端经 js/common.js 同源 import 并 re-export 消费（Web 端如需消费请直接 import 源文件，无 vendor 同步副本产物）。
//零依赖：仅 Web 标准API（fetch/crypto/TextEncoder），不含任何 chrome.* 或 IndexedDB。
'use strict';
import { errMsg } from './err.js';

export async function httpFetch(url, { method = 'GET', headers, body, timeoutMs = 30000, signal = null } = {}) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  try {
    const res = await fetch(url, { method, headers, body, signal: ctrl.signal, cache: 'no-store' });
    const text = await res.text();   // body 阶段同样受超时保护（此前 headers 返回即失保）
    let parsed = false, jsonVal;
    const out = { status: res.status, ok: res.ok, headers: res.headers, text };
    Object.defineProperty(out, 'json', { get: () => {
      if (!parsed) { parsed = true; try { jsonVal = text ? JSON.parse(text) : null; } catch { jsonVal = null; } }
      return jsonVal;
    } });
    return out;
  } catch (e) {
    // U-111：外部 signal 主动取消优先判定为 abort（仅在非超时计时触发时），不再按消息正则误判超时
    if (signal && signal.aborted && !timedOut) {
      const err = new Error((e && e.message) || 'aborted');
      err.name = 'AbortError';
      err.kind = 'abort';
      err.userAborted = true;
      throw err;
    }
    if (timedOut) {
      const err = new Error(errMsg('err.http.timeout', Math.round(timeoutMs / 1000)));
      err.kind = 'timeout';
      throw err;
    }
    const err = new Error(errMsg('err.http.network', (e && e.message) || e));
    err.kind = 'network';
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
