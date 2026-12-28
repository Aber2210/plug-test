// 阅读引擎 v5.2（页面侧 DOM 解析版，2026-11-16 架构升级）：
// MV3 SW 没有 DOMParser——此前的正则 tokenizer 对畸形 HTML/嵌套实体天生脆弱。
// 权威提取上移到扩展页：DOMParser 全解析 + 打分选区（Mozilla Readability 思想：
// 文本量/段落密度/链接密度/class 语义分）+ 白名单重建。
// 安全基线不变：输出节点全部 createElement/textContent 构造（无 innerHTML 字符串拼接），
// 属性仅 href/src/style(白名单)/alt/title/class(language-*)，URL 协议白名单——XSS 从构造上排除。
// 服务端（extract.ts）与 AI 文本路径维持正则引擎；本引擎失败由调用方回落正则 richFromHtml。
import { extractReadableBlocks, sanitizeStyle, matchStyle } from './extract-blocks.js';
import { siteSelectorFor, GENERIC_SELECTORS } from './site-rules.js';

const META_IGNORE = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'MATH', 'OBJECT', 'EMBED', 'APPLET', 'AUDIO', 'VIDEO', 'CANVAS', 'MAP', 'AREA', 'FORM', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'FIELDSET', 'DATALIST', 'OUTPUT', 'OPTION', 'PROGRESS', 'METER', 'DIALOG', 'HEAD', 'TITLE', 'BASE', 'META', 'LINK', 'SOURCE', 'TRACK', 'PICTURE']);
// 结构性剔除（在正文章区内也该丢的语义垃圾：导航/侧栏/页脚/表单/互动组件）
const STRUCT_JUNK = new Set(['NAV', 'ASIDE', 'HEADER', 'FOOTER', 'FORM', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'FIELDSET', 'DIALOG', 'MENU']);
const INLINE_TAGS = new Set(['A', 'SPAN', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'INS', 'MARK', 'SMALL', 'SUP', 'SUB', 'CODE', 'BR', 'ABBR', 'TIME', 'CITE', 'Q', 'KBD', 'WBR']);
const JUNK_NAME_RE = /comment|sidebar|side-bar|footer|header|nav|menu|promo|related|recommend|widget|share|social|advert|ads-|ads_|banner|breadcrumb|pagination|subscribe|newsletter|popup|modal|cookie|infobar|tooltip|signup|login|donate|sponsor/i;
const SAFE_CLASS_RE = /^[\w][\w -]*$/;

function nameOf(el) {
  return ((typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '')).toLowerCase();
}
function isJunkContainer(el) {
  return JUNK_NAME_RE.test(nameOf(el));
}
function linkDensity(el) {
  const total = (el.textContent || '').length;
  if (!total) return 1;
  let linkText = 0;
  for (const a of el.querySelectorAll('a')) linkText += (a.textContent || '').length;
  return linkText / total;
}

// ---- 打分选区（Readability 思想的精简实现）：语义类名加分、链接密度一票否决、
// 段落数与文本量线性加分；父子同时入围时取更深者（更贴近正文核）----
function pickRegion(doc, url) {
  // 站点规则优先：命中且容器有实质文本时直接采用（避免通用打分为侧栏高链接块）
  try {
    const sel = url ? siteSelectorFor(url) : '';
    if (sel && doc) {
      for (const s of sel.split(',')) {
        const n = doc.querySelector(s.trim());
        if (n && (n.textContent || '').trim().length > 120) return n;
      }
    }
  } catch { /* 规则失败退回打分 */ }
  // 通用容器（语言无关）：常见 CMS 主题 class，命中即用，避免中文/英文站点各维护一份
  try {
    for (const s of GENERIC_SELECTORS.split(',')) {
      const n = doc && doc.querySelector(s.trim());
      if (n && (n.textContent || '').trim().length > 200) return n;
    }
  } catch { /* 忽略 */ }
  let best = null, bestScore = 0, bestDepth = -1;
  for (const el of doc.querySelectorAll('article, main, [role="main"], div, section')) {
    if (isJunkContainer(el)) continue;
    const name = nameOf(el);
    let score = 0;
    if (/\barticle|post|entry|story|content|main|body\b/.test(name)) score += 25;
    if (el.tagName === 'ARTICLE') score += 15;
    if (el.tagName === 'MAIN' || el.getAttribute('role') === 'main') score += 10;
    const density = linkDensity(el);
    if (density > 0.5) continue;                       // 链接主导 = 导航/索引页脚
    const ps = el.querySelectorAll('p').length;
    const textLen = (el.textContent || '').trim().length;
    if (textLen < 120) continue;                       // 空壳容器
    score += Math.min(45, ps * 4) + Math.min(45, textLen / 150);
    const depth = depthOf(el);
    if (score > bestScore || (score === bestScore && depth > bestDepth)) {
      best = el; bestScore = score; bestDepth = depth;
    }
  }
  return best || doc.body;
}
function depthOf(el) {
  let d = 0;
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) d++;
  return d;
}

// ---- 元数据：JSON-LD（headline/datePublished/author）→ og:/article: → <title> 兜底 ----
function extractMeta(doc, baseUrl) {
  const meta = { title: '', byline: '', date: '', hero: '' };
  try {
    for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
      let j;
      try { j = JSON.parse(s.textContent || ''); } catch { continue; }
      const objs = Array.isArray(j) ? j : (j['@graph'] || [j]);
      for (const o of objs) {
        if (!o || typeof o !== 'object') continue;
        const t = o['@type'];
        if (t !== 'Article' && t !== 'NewsArticle' && t !== 'BlogPosting' && t !== 'WebPage') continue;
        if (!meta.title && typeof o.headline === 'string') meta.title = o.headline;
        if (!meta.date && typeof o.datePublished === 'string') meta.date = o.datePublished;
        if (!meta.byline) {
          const a = o.author;
          const name = Array.isArray(a) ? (a[0] && a[0].name) : (a && a.name);
          if (typeof name === 'string') meta.byline = name;
        }
        if (!meta.hero && typeof o.image === 'string') meta.hero = o.image;
        else if (!meta.hero && Array.isArray(o.image) && typeof o.image[0] === 'string') meta.hero = o.image[0];
        else if (!meta.hero && o.image && typeof o.image === 'object' && typeof o.image.url === 'string') meta.hero = o.image.url;
      }
    }
  } catch { /* JSON-LD 解析失败忽略 */ }
  const og = (p) => { const m = doc.querySelector(`meta[property="${p}"], meta[name="${p}"]`); return (m && m.content) || ''; };
  if (!meta.title) meta.title = og('og:title');
  if (!meta.byline) meta.byline = og('author') || og('article:author');
  if (!meta.date) meta.date = og('article:published_time') || og('date');
  if (!meta.hero) meta.hero = og('og:image');
  if (!meta.title) { const t = doc.querySelector('title'); if (t) meta.title = (t.textContent || '').trim(); }
  if (meta.hero) {
    try { const u = new URL(meta.hero, baseUrl); if (/^https?:$/.test(u.protocol)) meta.hero = u.href; else meta.hero = ''; }
    catch { meta.hero = ''; }
  }
  meta.date = normDate(meta.date);
  return meta;
}
function normDate(s) {
  if (!s) return '';
  try {
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    const lang = document.documentElement.lang || navigator.language || 'zh';
    return d.toLocaleDateString(String(lang).toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN',
      { year: 'numeric', month: 'short', day: 'numeric' });
  } catch { return ''; }
}

function resolveUrl(v, base) {
  const val = String(v || '').trim();
  if (!val) return '';
  try { const u = new URL(val, base); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch { return ''; }
}

// ---- 白名单重建：createElement/textContent 构造，属性逐一白名单 ----
function makeStyled(tag, el) {
  const clean = sanitizeStyle(el.getAttribute('style') || '');
  const node = document.createElement(tag);
  if (clean) node.setAttribute('style', clean);
  return node;
}
function makeCodeBlock(pre) {
  const codeEl = pre.querySelector('code');
  const cls = ((codeEl && codeEl.className) || pre.className || '').match(/language-([\w-]+)/);
  const block = document.createElement('pre');
  const code = document.createElement('code');
  if (cls) code.className = 'language-' + cls[1].toLowerCase();
  code.textContent = (codeEl || pre).textContent || '';
  block.appendChild(code);
  return block;
}
function makeImg(img, base) {
  const src = img.getAttribute('src') || img.getAttribute('data-src') || '';
  const url = resolveUrl(src, base);
  if (!url) return null;
  const out = document.createElement('img');
  out.src = url;
  const alt = img.getAttribute('alt') || '';
  if (alt) out.alt = alt.slice(0, 300);
  out.loading = 'lazy';
  return out;
}
function makeAnchor(a, base) {
  const url = resolveUrl(a.getAttribute('href'), base);
  const out = document.createElement('a');
  if (!url) return out;   // 无有效 href 仍保留锚文本
  out.href = url;
  out.target = '_blank';
  out.rel = 'noopener noreferrer';
  const t = a.getAttribute('title');
  if (t) out.title = t.slice(0, 200);
  return out;
}

// 递归重建。blockEl：当前块级容器（内联节点缓冲满一段落即成 <p>）；
// 透明容器（无样式 div/section、tbody 等）直接穿透，段落归属最近真块。
function walk(src, target, base, state) {
  if (state.len > state.cap || state.depth > 60) return;
  state.depth++;
  for (const child of src.childNodes) {
    if (state.len > state.cap) break;
    if (child.nodeType === 3) {   // 文本
      const t = child.nodeValue || '';
      if (t.trim()) appendInline(target, document.createTextNode(t));
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = child.tagName;
    if (META_IGNORE.has(tag)) continue;
    if (STRUCT_JUNK.has(tag)) { flushInline(target); continue; }
    if (tag === 'PRE') { flushInline(target); const b = makeCodeBlock(child); target.appendChild(b); state.len += b.textContent.length + 60; continue; }
    if (tag === 'HR') { flushInline(target); target.appendChild(document.createElement('hr')); continue; }
    if (tag === 'IMG' || tag === 'PICTURE') {
      flushInline(target);
      const img = makeImg(tag === 'IMG' ? child : (child.querySelector('img') || child), base);
      if (img) { const p = document.createElement('p'); p.appendChild(img); target.appendChild(p); state.len += 80; }
      continue;
    }
    if (isJunkContainer(child) && !INLINE_TAGS.has(tag)) { flushInline(target); continue; }
    if (tag === 'A') {
      const a = makeAnchor(child, base);
      walkInlineInto(child, a, base, state);
      appendInline(target, a);
      continue;
    }
    if (tag === 'SPAN') {
      const styled = child.getAttribute('style');
      if (styled) { const s = makeStyled('span', child); walkInlineInto(child, s, base, state); appendInline(target, s); }
      else walk(child, target, base, state);   // 无样式 span 透明穿透
      continue;
    }
    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE') {
      flushInline(target);
      if (child.getAttribute('style')) { const d = makeStyled('div', child); walk(child, d, base, state); if (d.childNodes.length) target.appendChild(d); }
      else walk(child, target, base, state);   // 无样式容器透明
      continue;
    }
    if (tag === 'UL' || tag === 'OL') {
      flushInline(target);
      const list = document.createElement(tag === 'OL' ? 'ol' : 'ul');
      for (const li of child.children) {
        if (li.tagName !== 'LI') continue;
        const out = document.createElement('li');
        walk(li, out, base, state);
        if (out.textContent.trim() || out.querySelector('img')) list.appendChild(out);
        if (state.len > state.cap) break;
      }
      if (list.children.length) target.appendChild(list);
      continue;
    }
    if (tag === 'TABLE') {
      flushInline(target);
      const table = document.createElement('table');
      for (const row of child.querySelectorAll('tr')) {
        const tr = document.createElement('tr');
        for (const cell of row.children) {
          if (cell.tagName !== 'TD' && cell.tagName !== 'TH') continue;
          const c = document.createElement(cell.tagName === 'TH' ? 'th' : 'td');
          walk(cell, c, base, state);
          tr.appendChild(c);
        }
        if (tr.children.length) table.appendChild(tr);
        if (state.len > state.cap) break;
      }
      if (table.children.length) target.appendChild(table);
      continue;
    }
    if (tag === 'BLOCKQUOTE' || tag === 'FIGURE' || tag === 'FIGCAPTION' || tag === 'DETAILS' || tag === 'SUMMARY') {
      flushInline(target);
      const out = document.createElement(tag.toLowerCase());
      walk(child, out, base, state);
      if (out.textContent.trim() || out.querySelector('img')) target.appendChild(out);
      continue;
    }
    if (/^H[1-6]$/.test(tag)) {
      flushInline(target);
      const out = document.createElement(tag.toLowerCase());
      walkInlineInto(child, out, base, state);
      if (out.textContent.trim()) target.appendChild(out);
      continue;
    }
    if (tag === 'P') {
      flushInline(target);
      const out = document.createElement('p');
      walk(child, out, base, state);
      if (out.textContent.trim() || out.querySelector('img')) target.appendChild(out);
      continue;
    }
    if (tag === 'BR') { appendInline(target, document.createElement('br')); continue; }
    if (INLINE_TAGS.has(tag)) {
      const out = document.createElement(tag.toLowerCase());
      walkInlineInto(child, out, base, state);
      appendInline(target, out);
      continue;
    }
    // 其余未知标签：透明穿透（DIV 之外的结构容器同理）
    walk(child, target, base, state);
  }
  flushInline(target);   // walk 结束：收尾内联缓冲成段
  state.depth--;
}
// 内联子树重建（a/strong/span 等）：内联白名单 + 文本，块级子元素降级为文本穿透
function walkInlineInto(src, out, base, state) {
  for (const child of src.childNodes) {
    if (child.nodeType === 3) { if ((child.nodeValue || '').trim()) out.appendChild(document.createTextNode(child.nodeValue)); continue; }
    if (child.nodeType !== 1) continue;
    const tag = child.tagName;
    if (META_IGNORE.has(tag) || STRUCT_JUNK.has(tag)) continue;
    if (tag === 'BR') { out.appendChild(document.createElement('br')); continue; }
    if (tag === 'IMG') { const img = makeImg(child, base); if (img) out.appendChild(img); continue; }
    if (tag === 'A') { const a = makeAnchor(child, base); walkInlineInto(child, a, base, state); out.appendChild(a); continue; }
    if (INLINE_TAGS.has(tag)) { const s = document.createElement(tag.toLowerCase()); walkInlineInto(child, s, base, state); out.appendChild(s); continue; }
    if (child.textContent) out.appendChild(document.createTextNode(child.textContent));   // 块级内嵌降级取文本
  }
}
// 内联缓冲：段落化——块级上下文里的散落文本/内联元素攒够一段落即包 <p>（markup-light
// 页面的正文分段质量关键）；块级边界与 walk 结束时 flush。挂在 target 上的临时属性。
function appendInline(target, node) {
  const buf = target.__inlineBuf || (target.__inlineBuf = document.createElement('p'));
  buf.appendChild(node);
}
function flushInline(target) {
  const buf = target.__inlineBuf;
  if (!buf) return;
  delete target.__inlineBuf;
  if (buf.textContent.trim() || buf.querySelector('img')) target.appendChild(buf);
}

/**
 * 阅读提取主入口（页面侧）。返回 { html, text, meta, degraded }：
 * html 为净化后的 DOM 序列化（可安全 innerHTML——节点全程序构造）；
 * meta 含 title/byline/date（阅读头展示）；text 走既有正则文本引擎（AI 上下文/兜底）。
 */
/** 仅元数据提取（服务端全文库通道：html 已净化，正文直渲染，meta 供阅读头展示） */
export function extractReaderMeta(html, baseUrl) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  return extractMeta(doc, baseUrl);
}

export function extractReaderRich(html, baseUrl, { textLimit = 40000, htmlCap = 150000 } = {}) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  const meta = extractMeta(doc, baseUrl);
  const region = pickRegion(doc, baseUrl);
  const root = document.createElement('div');
  const state = { len: 0, cap: htmlCap, depth: 0 };
  walk(region, root, baseUrl, state);
  // 空结果防护：选区/遍历全空 → 回落 body 全量
  if (!root.textContent.trim() && doc.body && doc.body.textContent.trim()) {
    walk(doc.body, root, baseUrl, state);
  }
  let out = root.outerHTML || '';
  if (out.length > htmlCap) {
    const cut = out.lastIndexOf('>', htmlCap);
    if (cut > htmlCap * 0.6) out = out.slice(0, cut + 1);
  }
  const text = extractReadableBlocks(html).join('\n\n').slice(0, textLimit);
  const degraded = (root.textContent || '').trim().length < 100;
  return { html: out, text, meta, degraded };
}
