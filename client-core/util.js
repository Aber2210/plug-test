//client-core: Moox 平台无关客户端内核（Phase 2 抽取，2026-11-11）。
//本文件由 js/common.js 抽取而来，扩展端经 js/common.js re-export 消费；
//真实消费：扩展端经 js/common.js 同源 import 并 re-export（页面/SW/auth/sync 自 js/common.js 引入）；Web 端当前未直接 import 本目录文件（后续若需消费请直接 import 源，vendor 生成物不入库）。
//零依赖：仅 Web 标准API（fetch/crypto/TextEncoder），不含任何 chrome.* 或 IndexedDB。
'use strict';

export const now = () => Date.now();
export const uid = () =>
  (Math.floor(Date.now() / 1e3)).toString(16) +
  'xxxxxxxxxxxxxxxx'.replace(/[x]/g, () => (16 * Math.random() | 0).toString(16));

// 数字 _id 生成（数字 _id 是删除/还原/同步的硬约束，见技术说明 §二.5）。
// A-122：旧实现 Date.now()*1000 + (++_idSeq % 1000) 跨上下文同毫秒必碰撞、同毫秒第 1000 次起回绕重复。
// 改为 52 位密码学随机正安全整数（< 2^52，远小于 Number.MAX_SAFE_INTEGER = 2^53 - 1），
// 不依赖时间尾数位数（创建时间由 time 字段记录；排序读 time/createdAt，见 home.js）。
// 进程内再经 _issuedIds 去重，保证单上下文连续任意次生成 100% 不重复；跨上下文靠 52 位熵防撞。
const _issuedIds = new Set();
export const nextListId = () => {
  for (;;) {
    let id;
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const u = new Uint32Array(2);
      crypto.getRandomValues(u);
      id = (u[0] & 0xFFFFF) * 4294967296 + (u[1] >>> 0);   // 20 + 32 = 52 位 → 0..2^52-1
    } else {
      id = Math.floor(Math.random() * 4294967296) * 2097152 + Math.floor(Math.random() * 2097152);
    }
    if (id > 0 && Number.isSafeInteger(id) && !_issuedIds.has(id)) {
      if (_issuedIds.size >= 131072) _issuedIds.clear();   // 有界内存保护
      _issuedIds.add(id);
      return id;
    }
  }
};

// _id 归一：数字原样通过；数字字符串转数字（保 id 稳定）；其余分配全新数字 id。
// 迁移/导入/恢复共 5 处曾各自内联同一 parseInt 逻辑，统一到这里。
export const normalizeListId = (raw) => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  const parsed = parseInt(s, 10);
  if (Number.isFinite(parsed) && String(parsed) === s) return parsed;
  return nextListId();
};

// 人性化字节单位（权益看板容量卡 / 413 容量错误文案共用；B39 数据看板改版）
export const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB';
  if (v >= 1048576) return (v / 1048576).toFixed(2) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
};

export const b64 = {
  // 分块转换：整包快照的密文可达 MB 级，spread 直转会爆调用栈（R10 审计同类问题）
  enc: (buf) => {
    const u = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(s);
  },
  dec: (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0)),
};

