//client-core: Moox 平台无关客户端内核（Phase 2 抽取，2026-11-11）。
//本文件由 js/common.js 抽取而来，扩展端经 js/common.js re-export 消费；
//真实消费说明：扩展由 js/common.js 同源 import 并 re-export（aipage.js / rl-assistant.js 经 common 或直引消费）；Web 端如需消费请直接 import 源文件，无 vendor 同步副本产物。
//零依赖：仅 Web 标准API（fetch/crypto/TextEncoder），不含任何 chrome.* 或 IndexedDB。
'use strict';
import { errMsg } from './err.js';

// ---------- AI 流式对话（页面直连服务器；SW 消息总线无法回传增量） ----------
// onDelta(累计文本, 本次增量) 随 SSE 逐段回调；上游/服务端不支持流式时自动回退整包 JSON。
// 空闲超时：连续 60s 无任何字节视为失败（连接首包预算 30s）。
// A-115 / ai_stream_done 契约：
//   - 仅收到 [DONE]（或整包 JSON 正常返回）才算正常完成：调用一次 onDone(full) 并 resolve(full)。
//   - EOF 未收到 [DONE]、上游 event:error / data 内 error 对象、网络中断或空闲超时：视为未完成，
//     err.interrupted = true、err.partial = 已生成内容，调用一次 onError(err) 后 reject(err)，绝不触发 onDone。
//   - 用户主动 signal abort：抛 err.userAborted = true（保留 err.partial），不调用 onError/onDone。
//   - finally 统一 clearTimeout 并 await reader.cancel().catch(()=>{}) 释放底层流（[DONE] 后上游保活也不再挂起）。
export async function aiChatStream({ baseUrl, apiKey, model, messages, onDelta, onError, onDone, temperature = 0.3, maxTokens = 0, signal = null, scope = null }) {
  if (!baseUrl || !apiKey) throw new Error(errMsg('err.ai.notConfigured'));
  const base = String(baseUrl).replace(/\/$/, '');
  const url = /\/chat\/completions$/.test(base) ? base : base + '/chat/completions';
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let timer = setTimeout(() => ctrl.abort(), 30000);
  const idle = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), 60000); };
  const notifyError = (err) => {
    try { if (typeof onError === 'function') onError(err); } catch { /* 回调自身异常不掩盖原始流错误 */ }
  };
  const userAbortError = (partial) => {
    const err = new Error('user-abort');
    err.userAborted = true;
    err.partial = partial;
    return err;
  };

  try {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(Object.assign(
          { model: model || undefined, messages, temperature, stream: true },
          scope ? { scope } : {},
          maxTokens > 0 ? { max_tokens: maxTokens } : {},
        )),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (signal && signal.aborted) throw userAbortError('');
      const err = new Error(/aborted|abort/i.test((e && e.message) || '') ? errMsg('err.ai.timeoutGeneric') : errMsg('err.ai.fail', e && e.message));
      err.kind = /aborted|abort/i.test((e && e.message) || '') ? 'timeout' : 'network';
      notifyError(err);
      throw err;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(errMsg('err.ai.http', res.status, text.slice(0, 200)));
      // 附原始状态码与响应体：调用方（aipage 429 配额直渲）按需解析 {used,quota,resetAt}
      err.status = res.status;
      err.responseBody = text;
      notifyError(err);
      throw err;
    }
    const ctype = res.headers.get('content-type') || '';
    if (!/text\/event-stream/.test(ctype)) {
      // 服务端/上游未流式：整包解析（总预算 30s 内已由 timer 中止兜底）
      let data;
      try {
        data = await res.json();
      } catch (e) {
        if (signal && signal.aborted) throw userAbortError(''); // 用户主动停止不当作解析失败/interrupted 上报
        const err = new Error(errMsg('err.ai.parseFail', (e && e.message) || e));
        err.interrupted = true;
        notifyError(err);
        throw err;
      }
      if (data && data.error) {
        const em = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
        const err = new Error(em || errMsg('err.ai.empty'));
        err.interrupted = true;
        err.upstreamError = true;
        notifyError(err);
        throw err;
      }
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!content) {
        const err = new Error(errMsg('err.ai.empty'));
        notifyError(err);
        throw err;
      }
      if (onDelta) onDelta(content, content);
      if (typeof onDone === 'function') onDone(content);
      return content;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', full = '', eventName = '', gotDone = false, notifiedErr = null;
    const notifyOnce = (err) => { if (err !== notifiedErr) { notifiedErr = err; notifyError(err); } };
    try {
      outer: for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        idle();
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (!line) { eventName = ''; continue; }
          if (line.startsWith(':')) continue;   // SSE 注释心跳行
          if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue; }
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') { gotDone = true; buf = ''; break outer; }
          let j = null;
          try { j = JSON.parse(data); } catch { continue; /* 非完整 JSON 行忽略 */ }
          const errObj = j && j.error;
          if (errObj || eventName === 'error') {
            const raw = errObj || j;
            const msg = typeof raw === 'string' ? raw
              : (raw && (raw.message || raw.msg)) || (typeof data === 'string' ? data.slice(0, 200) : '');
            const e = new Error(msg || errMsg('err.ai.streamFail', 'upstream error event'));
            e.interrupted = true;
            e.upstreamError = true;
            e.partial = full;
            if (raw && typeof raw === 'object') {
              if (raw.code != null) e.mxCode = raw.code;
              if (raw.type != null) e.errType = raw.type;
            }
            throw e;
          }
          const d = j && j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content || '';
          if (d) { full += d; if (onDelta) onDelta(full, d); }
        }
      }

      if (!gotDone) {
        // EOF 但从未收到 [DONE]：上游中途断流/代理提前关闭，绝不能当正常完成
        const err = new Error(errMsg('err.ai.streamFail',
          '连接提前关闭（未收到 [DONE]），已保留已生成内容 / connection closed before [DONE], partial content preserved'));
        err.interrupted = true;
        err.code = 'AI_STREAM_INTERRUPTED';
        err.partial = full;
        throw err;
      }
      if (!full) {
        const err = new Error(errMsg('err.ai.empty'));
        err.partial = '';
        err.emptyStream = true;
        throw err;
      }
      if (typeof onDone === 'function') { try { onDone(full); } catch { /* 完成回调异常不影响结果 */ } }
      return full;
    } catch (e) {
      if (signal && signal.aborted) throw userAbortError(full);
      if (e && (e.interrupted || e.upstreamError || e.emptyStream)) {
        e.partial = full;
        notifyOnce(e);
        throw e;
      }
      // reader.read() 抛错（网络断开 / 60s 空闲 ctrl.abort()）：一律视为中断失败而非返回半截当成功
      const isAbort = /aborted|abort/i.test((e && e.message) || '') || ctrl.signal.aborted;
      const err = new Error(isAbort ? errMsg('err.ai.idleTimeout') : errMsg('err.ai.streamFail', (e && e.message) || e));
      err.interrupted = true;
      err.partial = full;
      if (isAbort) err.kind = 'timeout';
      notifyOnce(err);
      throw err;
    } finally {
      clearTimeout(timer);
      try { await reader.cancel().catch(() => {}); } catch { /* 流已关闭时 cancel 可能 reject，吞掉 */ }
      try { reader.releaseLock(); } catch { /* 忽略 */ }
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}
