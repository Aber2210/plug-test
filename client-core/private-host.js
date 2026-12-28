// client-core: 平台无关的内网/私有/特殊地址判定（纯 ESM，零 Node/DOM 依赖，浏览器 SW 与 Node 通用）。
// 单源消费方：扩展端 js/ai.js（直接 import）与服务端 server/src/services/extract.ts（re-export 同名包装）。
// 能力边界说明：本模块只做「hostname / IP 字面量」级判定；扩展 MV3 Service Worker 的 fetch 无法指定
// 底层 socket dns.lookup，扩展侧 DNS rebinding 残余边界由逐跳 URL 复核缓解、服务端侧由连接期 lookup 钩子兜底。
'use strict';

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal'];

/** inet_aton 兼容 IPv4 数字解析：四段十进制，亦覆盖单整数/十六进制/八进制及 1-4 段缩写。 */
function parseIpv4Number(part) {
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) return parseInt(part, 16);
  if (/^0\d+$/.test(part)) {
    // 前导 0 的八进制写法（如 0177.0.0.1）：只允许合法八进制数字，含 8/9 视为非法 IPv4 字面量
    if (!/^0[0-7]*$/.test(part)) return -1;
    return parseInt(part, 8);
  }
  if (!/^\d+$/.test(part)) return -1;
  return Number(part);
}

/** @returns {number[] | null} 4 字节数组；不是合法 IPv4 数字形态时返回 null */
function parseIpv4Bytes(input) {
  const s = String(input || '');
  if (!/^(?:0[xX][0-9a-fA-F]+|\d+)(?:\.(?:0[xX][0-9a-fA-F]+|\d+)){0,3}$/.test(s)) return null;
  const parts = s.split('.');
  const nums = parts.map(parseIpv4Number);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const n = nums.length;
  for (let i = 0; i < n - 1; i++) if (nums[i] > 255) return null;
  const lastMax = Math.pow(256, 5 - n) - 1;
  if (nums[n - 1] > lastMax) return null;
  const total = nums.slice(0, -1).reduce((acc, x) => acc * 256 + x, 0) * (lastMax + 1) + nums[n - 1];
  return [(total >>> 24) & 255, (total >>> 16) & 255, (total >>> 8) & 255, total & 255];
}

/** @returns {number[] | null} 16 字节数组 */
function parseIpv6Bytes(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const pct = s.indexOf('%');                 // scope id（如 fe80::1%eth0）
  if (pct !== -1) s = s.slice(0, pct);
  if (!s.includes(':')) return null;

  let headStr = s, tailStr = null;
  const dc = s.indexOf('::');
  if (dc !== -1) {
    if (s.indexOf('::', dc + 2) !== -1) return null;   // 最多一个 ::
    headStr = s.slice(0, dc);
    tailStr = s.slice(dc + 2);
  }

  const parseGroups = (part) => {
    if (!part) return [];
    const items = part.split(':');
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.includes('.')) {
        if (i !== items.length - 1) return null;      // 点分 IPv4 只能出现在最末组
        const v4 = parseStrictQuad(item);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
        out.push(parseInt(item, 16));
      }
    }
    return out;
  };

  const head = parseGroups(headStr);
  if (head === null) return null;
  if (tailStr !== null) {
    const tail = parseGroups(tailStr);
    if (tail === null || head.length + tail.length >= 8) return null;
    return [...head.flatMap(hiLo), ...new Array((8 - head.length - tail.length) * 2).fill(0), ...tail.flatMap(hiLo)];
  }
  if (head.length !== 8) return null;
  return head.flatMap(hiLo);
}

function hiLo(g) { return [(g >> 8) & 255, g & 255]; }

/** 严格四段十进制 0-255（供 IPv6 内嵌点分 IPv4 使用） */
function parseStrictQuad(s) {
  const m = s.split('.');
  if (m.length !== 4) return null;
  const out = [];
  for (const p of m) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** IPv4 特殊/非公网段：0/8、10/8、100.64/10、127/8、169.254/16、172.16/12、192.0.2/24、192.168/16、198.18/15、198.51.100/24、203.0.113/24、224/4、240/4 */
function isNonPublicIpv4Bytes(b) {
  const [a, o2, o3] = b;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && o2 >= 64 && o2 <= 127) return true;            // CGNAT 100.64.0.0/10
  if (a === 169 && o2 === 254) return true;                       // link-local 169.254.0.0/16（含云元数据 169.254.169.254）
  if (a === 172 && o2 >= 16 && o2 <= 31) return true;             // 172.16.0.0/12
  if (a === 192 && o2 === 168) return true;                       // 192.168.0.0/16
  if (a === 192 && o2 === 0 && o3 === 2) return true;             // TEST-NET-1
  if (a === 198 && (o2 === 18 || o2 === 19)) return true;         // benchmarking 198.18.0.0/15
  if (a === 198 && o2 === 51 && o3 === 100) return true;          // TEST-NET-2
  if (a === 203 && o2 === 0 && o3 === 113) return true;           // TEST-NET-3
  if (a >= 224) return true;                                      // 组播 224.0.0.0/4 + 保留 240.0.0.0/4 + 255.255.255.255
  return false;
}

const isAllZero = (b, from, to) => { for (let i = from; i < to; i++) if (b[i] !== 0) return false; return true; };

function isNonPublicIpv6Bytes(b) {
  if (isAllZero(b, 0, 16)) return true;                            // :: 未指定
  if (isAllZero(b, 0, 15) && b[15] === 1) return true;             // ::1 环回
  if ((b[0] & 0xfe) === 0xfc) return true;                         // fc00::/7 ULA
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;        // fe80::/10 链路本地
  if (b[0] === 0xff) return true;                                  // ff00::/8 IPv6 组播

  // IPv4-mapped ::ffff:0:0/96（含 WHATWG 规范化后的 [::ffff:7f00:1]）
  if (isAllZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return isNonPublicIpv4Bytes(b.slice(12, 16));
  // 已废弃 IPv4-compatible ::/96（如 ::127.0.0.1 编码为 ::7f00:1）
  if (isAllZero(b, 0, 12)) return isNonPublicIpv4Bytes(b.slice(12, 16));
  // IPv4-translated ::ffff:0:0:0/96（80 位 0 + ffff:0000）
  if (isAllZero(b, 0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) {
    return isNonPublicIpv4Bytes(b.slice(12, 16));
  }
  // NAT64 well-known 64:ff9b::/96 内嵌 IPv4
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && isAllZero(b, 4, 12)) {
    return isNonPublicIpv4Bytes(b.slice(12, 16));
  }
  // 6to4 2002::/16 内嵌 IPv4（2002:7f00:0001::）
  if (b[0] === 0x20 && b[1] === 0x02) return isNonPublicIpv4Bytes(b.slice(2, 6));
  return false;
}

/**
 * 判断 hostname（new URL().hostname 或直接字符串）是否属于内网/私有/回环/链路本地/CGNAT/保留段。
 * 统一 trim → toLowerCase → 剥除末尾单个 '.'；剥离 IPv6 方括号后做完整 16 字节结构化解析。
 * @param {unknown} hostname
 * @returns {boolean}
 */
export function isPrivateHost(hostname) {
  let h = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!h) return true;   // 空 hostname 失败关闭（正常 URL 不会为空，直接调用时不放行）

  const bracketed = h.startsWith('[') && h.endsWith(']');
  if (bracketed || h.includes(':')) {
    const v6 = parseIpv6Bytes(bracketed ? h : h);
    if (!v6) return h.includes('::ffff:');   // 无法解析但声称 ::ffff: 映射：失败关闭
    return isNonPublicIpv6Bytes(v6);
  }
  if (h === 'localhost' || BLOCKED_SUFFIXES.some((sfx) => h.endsWith(sfx))) return true;

  const v4 = parseIpv4Bytes(h);
  if (v4) return isNonPublicIpv4Bytes(v4);
  return false;
}

/**
 * 判断 DNS 解析得到的 IP 字符串是否非公开（socket lookup 钩子用）。
 * @param {unknown} address
 * @returns {boolean}
 */
export function isPrivateIp(address) {
  const s = String(address ?? '').trim().toLowerCase();
  if (!s) return true;
  if (s.includes(':')) {
    const v6 = parseIpv6Bytes(s);
    return v6 ? isNonPublicIpv6Bytes(v6) : true;   // 非合法 IP 字面量失败关闭
  }
  const v4 = parseStrictQuad(s);
  return v4 ? isNonPublicIpv4Bytes(v4) : true;
}
