import { FixedWindowLimiter } from "../plugins/rate-limit.js";
import { isPrivateHost as isPrivateHostShared } from "../../../client-core/private-host.js";
import { safeFetch, SafeFetchError } from "../lib/safe-fetch.js";

/**
 * 页面正文抽取（Phase 2 深化，2026-11-11）：Web 工作台的阅读视图与 AI 总结的抓取底座。
 * isPrivateHost 单源在 client-core/private-host.js（扩展端 js/ai.js 同源 import）。
 * 纵深防护（A-125）：服务端连接期通过 node:http/https `lookup` 钩子对真实建 socket 的同一次
 * DNS 解析结果逐 IP 校验非公开段（消除 DNS rebinding 两次解析 TOCTOU），并以 redirect 手工
 * 逐跳循环（≤5 跳）在每一跳发请求前校验协议与 isPrivateHost（中间内网跳 0 请求即拦截）。
 * 限流 20/min/账号（extractPerAcc）约束滥用面。
 *
 * 面向路由的错误：ExtractError（.code 对应 lib/errors.ts DICT + 状态映射在 routes/ai.ts）。
 */
export const extractPerAcc = new FixedWindowLimiter(60_000, 20);   // 20 次/min/账号

export class ExtractError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** 内网地址过滤单源包装：委托给 client-core/private-host.js，保留同名导出兼容 render.ts / rl-store.ts 既有 import。 */
export function isPrivateHost(hostname: string): boolean {
  return isPrivateHostShared(hostname);
}

// 阅读正文提取（迭代四：区域选择 + 导航垃圾剔除 + <pre> 代码块保留——修复阅读视图把站点
// 导航/侧栏/主题按钮抓进正文的问题，以及文档页代码块被拍平成碎行）：
//   ① 剥脚本/样式类 → ② <pre> 块遮罩（保留内部换行/缩进，后续还原为独立代码段）
//   → ③ 整块剔除 nav/header/footer/aside/form 及 class|id 语义命中的容器
//   → ④ 正文区域优先 article > main > [role=main] → ⑤ 块级转行 + 实体解码
//   → ⑥ 还原 <pre> 代码块 → ⑦ 头尾短行簇修剪（裁到首/尾首个 ≥20 字符"厚"行；裁后不足 30% 视为误裁放弃）
const PRE_MASK = '\u0001PRE_BLOCK_\u0002';

// 导出供 rl-store 渲染重取文本（v5.2 渲染增强）使用
export function extractReadableBlocks(html: string) {
  let h = String(html)
    // batch-02 N-02：head 整块与游离 <title> 不进正文文本——原实现在 title-only 空壳页
    // 把 title 词当正文（入库 1 字垃圾条目，且 text 非空导致壳判定/渲染救援链不可达）；
    // 与 html 管线（白名单剥 head）口径对齐（batch-01 O6 一并修正）。
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template[\s\S]*?<\/template>/gi, ' ')
    .replace(/<(svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // <pre> 块遮罩：在导航剔除和标签剥离前保存，保留内部换行/缩进
  const preBlocks: string[] = [];
  h = h.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, content: string) => {
    preBlocks.push(
      content
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/\r\n/g, '\n')
    );
    return '\n\n' + PRE_MASK + '\n\n';
  });

  h = h
    .replace(/<(nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(div|section|ul|nav)\b[^>]*(?:class|id)=["'][^"]*(?:nav|menu|sidebar|side-bar|footer|header|copyright|social|share|comment|breadcrumb|pagination|theme-toggle|subscribe|cookie|banner|related|recommended)[^"]*["'][^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const pick = (re: RegExp): string => { let best = ''; for (const m of h.matchAll(re)) { const cap = m[1]; if (cap && cap.length > best.length) best = cap; } return best; };
  const region = pick(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)
    || pick(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)
    || pick(/<div\b[^>]*role=["']main["'][^>]*>([\s\S]*?)<\/div>/gi)
    || h;
  const text = region
    .replace(/<(p|br|\/p|\/div|\/h[1-6]|\/li|\/tr|blockquote|\/section|\/article|\/header|\/footer)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);

  // 还原 <pre> 代码块（作为独立代码段，内部换行/缩进保留）
  const result: string[] = [];
  for (const line of text) {
    if (line.includes(PRE_MASK)) {
      const idx = line.indexOf(PRE_MASK);
      const before = line.slice(0, idx).trim();
      if (before) result.push(before);
      const block = preBlocks.shift();
      if (block) result.push('\t' + block.replace(/\n/g, '\n\t'));
      const after = line.slice(idx + PRE_MASK.length).trim();
      if (after) result.push(after);
    } else {
      result.push(line);
    }
  }

  const TH = 20;
  let a = 0;
  while (a < result.length && (result[a] ?? '').length < TH && !(result[a] ?? '').startsWith('\t')) a++;
  let e = result.length - 1;
  while (e > a && (result[e] ?? '').length < TH && !(result[e] ?? '').startsWith('\t')) e--;
  if (result.length && e - a + 1 >= Math.max(3, Math.floor(result.length * 0.3))) {
    const trimmed = result.slice(a, e + 1);
    if (trimmed.join('\n\n').length > 80) return trimmed;
  }
  return result;
}

// ---------------------------------------------------------------------------
// 富文本净化提取（阅读视图 v5，与扩展端 js/extract-blocks.js extractReadableHtml 同构）：
// tokenizer 白名单重建——只放行内容标签，文本与属性一律转义重序列化，URL 属性先实体
// 解码再验协议（javascript:/data: 一律丢弃），从构造上杜绝 XSS。未知标签「剥壳留字」。
// ---------------------------------------------------------------------------

const STRIP_BLOCK_RE = /<(script|style|noscript|template|svg|iframe|math|object|embed|applet|audio|video|picture|source|track|canvas|map|form|button|input|select|textarea|label|fieldset|datalist|output|option|progress|meter|dialog|head|title|base|meta|link)\b[^>]*>[\s\S]*?<\/\1>/gi;
// unclosed 无内容危险标签（正则剥除漏网的兜底；img 不在此列——它走 KEEP 白名单重建）
const STRIP_VOID_RE = /<(input|embed|object|base|meta|link)\b[^>]*>/gi;

const KEEP_TAGS = new Set(['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sup', 'sub', 'code', 'pre', 'a', 'img', 'ul', 'ol', 'li', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'caption', 'figure', 'figcaption', 'details', 'summary']);
const VOID_TAGS = new Set(['br', 'hr', 'img']);
// 块级剥壳标签：unwrap 时补一个换行——pre 内部的 div/span 行结构（高亮器标记产物）剥壳
// 后若不补换行，代码行会拼成一行；正文区则被 HTML 空白折叠，无副作用
const BLOCK_UNWRAP = new Set(['div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'address', 'dl', 'dt', 'dd', 'ul', 'ol', 'li', 'tr', 'table', 'thead', 'tbody', 'tfoot', 'caption', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'figure', 'figcaption', 'details', 'summary', 'center']);

// ---- 样式白名单（v5.1，与扩展端 extract-blocks.js 同构）：只放行纯视觉安全属性；
// 值层面拦 url()（外传/追踪）、expression、position（定位覆盖钓鱼面）。布局属性不放行。
const STYLE_PROPS_RE = /^(color|background-color|background|font-weight|font-style|font-size|text-decoration|text-decoration-line|text-align|line-height|letter-spacing|opacity|border(-(top|bottom|left|right))?(-(color|width|radius))?|border-radius|padding(-(top|bottom|left|right))?|margin(-(top|bottom|left|right))?|font-family)$/;
const STYLE_VALUE_BLOCK_RE = /url\s*\(|expression|javascript|behavior|@import|position\s*|!important/i;
function sanitizeStyle(raw: string): string {
  const parts = String(raw || '').split(';');
  const out: string[] = [];
  for (const part of parts) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    const val = part.slice(i + 1).trim();
    if (!prop || !val) continue;
    if (!STYLE_PROPS_RE.test(prop)) continue;
    if (STYLE_VALUE_BLOCK_RE.test(val)) continue;
    out.push(prop + ':' + val.replace(/["<>]/g, ''));
    if (out.length >= 12) break;
  }
  return out.join(';');
}
function matchStyle(rawAttrs: string): string {
  const m = rawAttrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
  return m[1] || m[2] || '';
}
// 条件保留标签：有净化后 style → 保留为样式盒（卡片/彩色标签存活）；无 → 原剥壳。
// 栈式配对：styled 压 's'、plain 压 'p'，close 只在 's' 时输出。
const COND_KEEP_TAGS = new Set(['div', 'section', 'span']);

const escapeText = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const NAMED_ENTITIES: Record<string, string> = { nbsp: ' ', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', laquo: '\u00ab', raquo: '\u00bb', ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', times: '\u00d7', divide: '\u00f7', middot: '\u00b7', bull: '\u2022', deg: '\u00b0', plusmn: '\u00b1', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', sect: '\u00a7', para: '\u00b6', dagger: '\u2020', permil: '\u2030', larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193', harr: '\u2194' };
function decodeEntities(s: string): string {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; } })
    .replace(/&#(\d+);/g, (_, d: string) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ' '; } })
    .replace(/&([a-z][a-z0-9]*);/gi, (m: string, name: string) => { const v = NAMED_ENTITIES[name.toLowerCase()]; return v === undefined ? m : v; });
}
function safeUrl(raw: string, base?: string): string {
  const v = decodeEntities(String(raw || '')).trim().replace(/[\u0000-\u0020]+/g, '');
  if (!v) return "";
  let u: URL;
  try { u = new URL(v, base || undefined); } catch { return ""; }
  if (!/^https?:$/.test(u.protocol)) return "";
  return u.href;
}
function sanitizeAttrs(tag: string, rawAttrs: string, base?: string): string {
  if (tag === "a" || tag === "img") {
    const attrRe = new RegExp('\\b' + (tag === "a" ? 'href' : 'src') + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
    const m = rawAttrs.match(attrRe) || [];
    const url = safeUrl(m[1] || m[2] || m[3] || "", base);
    if (tag === "img") {
      if (!url) return "";
      const am = rawAttrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
      return `<img src="${escapeAttr(url)}" alt="${escapeAttr(decodeEntities(am[1] || am[2] || ""))}" loading="lazy">`;
    }
    if (!url) return "<a>";
    const tm = rawAttrs.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
    // target=_blank：阅读器内点击链接新开 tab（用户反馈 2026-11-15）
    return `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer"${tm[1] || tm[2] ? ` title="${escapeAttr(decodeEntities(tm[1] || tm[2] || ''))}"` : ''}>`;
  }
  if (tag === "code" || tag === "pre") {
    const cm = rawAttrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
    const cls = cm[1] || cm[2] || '';
    const safe = /^[\w][\w -]*$/.test(cls) ? cls : '';
    const st = matchStyle(rawAttrs);
    const clean = st ? sanitizeStyle(decodeEntities(st)) : '';
    return `<${tag}${safe ? ` class="${escapeAttr(safe)}"` : ''}${clean ? ` style="${escapeAttr(clean)}"` : ''}>`;
  }
  const st = matchStyle(rawAttrs);
  const clean = st ? sanitizeStyle(decodeEntities(st)) : '';
  return `<${tag}${clean ? ` style="${escapeAttr(clean)}"` : ''}>`;
}

export function extractReadableHtml(html: string, baseUrl?: string, cap = 150000): string {
  let h = String(html);
  h = h.replace(/<!--[\s\S]*?-->/g, ' ');
  // 文档级声明：doctype/CDATA/处理指令——tokenizer 只认 </?tag>，这些会被当文本转义漏进正文
  h = h.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ').replace(/<![^>]*>/g, ' ').replace(/<\?[\s\S]*?\?>/g, ' ');
  h = h.replace(STRIP_BLOCK_RE, ' ');
  h = h.replace(STRIP_VOID_RE, ' ');
  // <pre> 遮罩（导航剔除前保存；还原后为原始 pre 交由 tokenizer 重建）
  const preBlocks: string[] = [];
  h = h.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => { preBlocks.push(inner); return '\n\n\u0001PRE' + (preBlocks.length - 1) + '\u0002\n\n'; });
  h = h
    .replace(/<(nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(div|section|ul|nav)\b[^>]*(?:class|id)=["'][^"]*(?:nav|menu|sidebar|side-bar|footer|header|copyright|social|share|comment|breadcrumb|pagination|theme-toggle|subscribe|cookie|banner|related|recommended)[^"]*["'][^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const pick = (re: RegExp): string => { let best = ''; for (const m of h.matchAll(re)) { const c = m[1]; if (c && c.length > best.length) best = c; } return best; };
  h = pick(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)
    || pick(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)
    || pick(/<div\b[^>]*role=["']main["'][^>]*>([\s\S]*?)<\/div>/gi)
    || h;
  // 还原 pre：占位符必须重新套上 <pre> 壳——遮罩只保存了内部内容，裸还原会让代码
  // 变成内联 <code>/纯文本，块级样式与高亮器（以 pre 为遍历单位）全部失灵（v5 修复）
  h = h.replace(/\u0001PRE(\d+)\u0002/g, (_, i: string) => '<pre>' + (preBlocks[Number(i)] ?? '') + '</pre>');

  // tokenizer 白名单重建：标签只按白名单输出，文本先实体解码再转义（防双重转义）
  let out = '';
  let lastWasUnwrap = false;   // 连续块级剥壳（嵌套 div/span 行结构）只补一个换行
  const condStacks: Record<string, string[]> = {};   // 条件保留标签配对栈（div/section/span）
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let last = 0;
  for (const m of h.matchAll(tagRe)) {
    const textPart = h.slice(last, m.index);
    if (textPart.trim()) lastWasUnwrap = false;
    out += escapeText(decodeEntities(textPart));
    last = m.index + m[0].length;
    const tag = (m[1] || '').toLowerCase();
    if (!KEEP_TAGS.has(tag)) {
      if (COND_KEEP_TAGS.has(tag)) {
        const stack = condStacks[tag] || (condStacks[tag] = []);
        if (m[0][1] === '/') {
          if (stack.pop() === 's') { out += `</${tag}>`; lastWasUnwrap = false; }
          continue;
        }
        const clean = sanitizeStyle(decodeEntities(matchStyle(m[2] ?? '')));
        if (clean) { stack.push('s'); out += `<${tag} style="${escapeAttr(clean)}">`; lastWasUnwrap = false; }
        else {
          stack.push('p');
          if (BLOCK_UNWRAP.has(tag) && !lastWasUnwrap) { out += '\n'; lastWasUnwrap = true; }
        }
        continue;
      }
      if (BLOCK_UNWRAP.has(tag)) {
        if (!lastWasUnwrap) { out += '\n'; lastWasUnwrap = true; }
      }
      continue;
    }
    if (m[0][1] === '/') {
      if (!VOID_TAGS.has(tag)) out += `</${tag}>`;
      lastWasUnwrap = false;
      continue;
    }
    if (VOID_TAGS.has(tag)) {
      lastWasUnwrap = false;
      if (tag === 'img') { const attrs = sanitizeAttrs('img', m[2] ?? '', baseUrl); if (attrs) out += attrs; continue; }
      out += `<${tag}>`;
      continue;
    }
    lastWasUnwrap = false;
    out += sanitizeAttrs(tag, m[2] ?? '', baseUrl);
  }
  out += escapeText(decodeEntities(h.slice(last)));
  if (out.length > cap) {
    const cut = out.lastIndexOf('>', cap);
    if (cut > cap * 0.6) out = out.slice(0, cut + 1);
    else {
      // 前 cap 内无靠后标签闭合点时同样硬截断到 cap，并剥掉末尾未闭合的 '<...' 残片，保证 ≤cap 且不留半截标签
      out = out.slice(0, cap);
      const lt = out.lastIndexOf('<');
      if (lt >= 0 && out.indexOf('>', lt) === -1) out = out.slice(0, lt);
    }
  }
  return out;
}

/** 限量读取响应体为字节（累计 maxBytes 即停止；解码在嗅探 charset 之后统一做） */
async function readBytesCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += (value as Uint8Array).byteLength;
    chunks.push(value as Uint8Array);
    if (total >= maxBytes) {
      try { await reader.cancel(); } catch { /* 已取消 */ }
      break;
    }
  }
  return concatBytes(chunks);
}
function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/** HTML 字节 → 文本（v5.2 charset 修正，与扩展端 readHtmlCapped 同构）：Content-Type 头
 * 缺 charset 时嗅探头 4KB 的 meta charset；GB2312→GBK（超集标签）；未知回落 UTF-8。
 * batch-03 N-10：无 charset（头与 meta 均缺）时不再无条件宽松 UTF-8（部署 locale 依赖）——
 * 先按 UTF-8 严格解码（非法序列即失败），失败则按 gb18030 试解（中文站点最常见遗留编码），
 * 仍失败才回落宽松 UTF-8（原行为）。显式声明 charset 的页面不受影响（信声明）。 */
function decodeHtml(bytes: Uint8Array, contentType: string): string {
  let cs = (contentType.match(/charset=([\w-]+)/i) || [])[1] || "";
  if (!cs) {
    const head = new TextDecoder("utf-8").decode(bytes.slice(0, 4096));
    cs = (head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1] || (head.match(/<meta\s+charset=["']?([\w-]+)/i) || [])[1] || "";
  }
  cs = String(cs || "").toLowerCase();
  if (cs === "gb2312" || cs === "gb18030") cs = "gbk";
  if (cs && cs !== "utf-8" && cs !== "utf8") {
    try { return new TextDecoder(cs).decode(bytes); } catch { /* 未知 charset 回落 UTF-8 */ }
  }
  if (cs === "utf-8" || cs === "utf8") return new TextDecoder("utf-8").decode(bytes);   // 显式声明信声明
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);                      // 无 charset：UTF-8 严格试解
  } catch {
    try { return new TextDecoder("gb18030").decode(bytes); } catch { /* 非 UTF-8/GBK 系：回落宽松 UTF-8（原行为） */ }
  }
  return new TextDecoder("utf-8").decode(bytes);
}


/** 抓取页面并抽取正文文本（扩展端 fetchPageText 同逻辑；错误统一 ExtractError.code）。
 * rich=true 时同时返回净化 HTML（阅读视图排版渲染；与扩展端 extractReadableHtml 同构） */
export async function extractPageText(
  url: string,
  { limit = 8000, keepParagraphs = false, rich = false, htmlCap = 150000, allowPrivate = false }: { limit?: number; keepParagraphs?: boolean; rich?: boolean; htmlCap?: number; allowPrivate?: boolean } = {},
): Promise<{ text: string; bytes: number; html?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ExtractError("EXTRACT_BAD_URL", "bad url");
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new ExtractError("EXTRACT_BAD_URL", "bad protocol");
  // allowPrivate：内部参数 + 显式 MOOX_EXTRACT_ALLOW_PRIVATE=1 本地测试逃生口；
  // 用户面 /api/v2/ai/extract 与 /api/v2/rl/article 路由均不传 allowPrivate——SSRF 闸门对用户面恒为关。
  const allowPrivateEffective = allowPrivate || process.env.MOOX_EXTRACT_ALLOW_PRIVATE === "1";
  if (isPrivateHost(parsed.hostname) && !allowPrivateEffective) throw new ExtractError("EXTRACT_INTRANET", "intranet target");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);   // 总预算覆盖全部重定向跳与 body 读取
  let res: Response;
  try {
    res = await safeFetch(url, { signal: ctrl.signal, allowPrivate: allowPrivateEffective, maxRedirects: 5 });
  } catch (e) {
    clearTimeout(timer);
    if (e instanceof SafeFetchError) {
      if (e.code === "SAFE_FETCH_PRIVATE") {
        const isRed = /redirect/i.test(e.message);
        throw new ExtractError(isRed ? "EXTRACT_INTRANET_RED" : "EXTRACT_INTRANET", isRed ? "redirect to intranet" : "intranet target");
      }
      if (e.code === "SAFE_FETCH_BAD_URL") throw new ExtractError("EXTRACT_BAD_URL", "bad redirect/url");
      throw new ExtractError("EXTRACT_FAILED", e.message);
    }
    throw new ExtractError("EXTRACT_FAILED", /aborted|abort/i.test((e as Error).message) ? "timeout" : String((e as Error).message || e));
  }
  if (!res.ok) {
    clearTimeout(timer);
    const e = new ExtractError("EXTRACT_FAILED", `HTTP ${res.status}`);
    (e as ExtractError & { httpStatus?: number }).httpStatus = res.status;
    throw e;
  }
  const ct = res.headers.get("content-type") || "";
  if (!/text\/html|text\/plain|application\/xhtml/.test(ct)) {
    clearTimeout(timer);
    throw new ExtractError("EXTRACT_NOT_WEB", ct);
  }
  let html = "";
  try {
    html = decodeHtml(await readBytesCapped(res, 2 * 1024 * 1024), ct);
  } catch (e) {
    throw new ExtractError("EXTRACT_FAILED", /aborted|abort/i.test((e as Error).message) ? "timeout" : String((e as Error).message || e));
  } finally {
    clearTimeout(timer);
  }
  const finalUrl = res.url || url;   // 逐跳跟随后的最终 URL（相对链接按最终页地址解析）
  const bytes = Buffer.byteLength(html);
  if (rich) {
    // v5 富文本：单次抓取同时产出纯文本与净化 HTML（排版渲染；相对地址按最终页解析为绝对）
    return {
      text: extractReadableBlocks(html).join('\n\n').slice(0, limit),
      bytes,
      html: extractReadableHtml(html, finalUrl, htmlCap),
    };
  }
  if (keepParagraphs) {
    // 迭代四：区域选择 + 导航垃圾剔除（与扩展端 js/ai.js 同构；修复阅读视图正文夹带站点导航）
    return { text: extractReadableBlocks(html).join('\n\n').slice(0, limit), bytes };
  }
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#\d+;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { text: text.slice(0, limit), bytes };
}
