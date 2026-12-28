//client-core: Moox 平台无关客户端内核（Phase 2 抽取，2026-11-11）。
//本文件由 js/common.js 抽取而来，扩展端经 js/common.js re-export 消费；
//真实消费：扩展端经 js/common.js 同源 import 并 re-export（页面/SW/auth/sync 自 js/common.js 引入）；Web 端当前未直接 import 本目录文件（后续若需消费请直接 import 源，vendor 生成物不入库）。
//零依赖：仅 Web 标准API（fetch/crypto/TextEncoder），不含任何 chrome.* 或 IndexedDB。
'use strict';
import { errMsg, httpErr } from './err.js';
import { fmtBytes } from './util.js';

// 权益执行点错误归一（CONTRACT §11.2，B39）：v2 自封装形状 {"error":{"code"},"used","limit"}——
//   403 SYNC_NOT_IN_PLAN → 口径化文案 + err.mxCode（页面按码走状态行语义，不弹错误 toast 轰炸）
//   413 CAPACITY_EXCEEDED → 文案含 used/limit 人性化显示（fmtBytes）+ err.mxCode
// 非权益类错误返回 null（调用方回退既有通用文案）。AI 会话域与同步通道共用本实现。
export const planErrorFromRes = (res) => {
  if (!res || res.ok) return null;
  const j = res.json || {};
  const code = (j.error && j.error.code) || '';
  if (res.status === 403 && code === 'SYNC_NOT_IN_PLAN') {
    const err = httpErr(403, errMsg('err.ent.syncNotInPlan'));
    err.mxCode = 'SYNC_NOT_IN_PLAN';
    return err;
  }
  if (res.status === 413 && code === 'CAPACITY_EXCEEDED') {
    const err = httpErr(413, errMsg('err.ent.capacity', fmtBytes(j.used), fmtBytes(j.limit)));
    err.mxCode = 'CAPACITY_EXCEEDED';
    return err;
  }
  return null;
};
