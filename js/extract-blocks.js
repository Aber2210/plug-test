// 阅读正文提取（迭代四：区域选择 + 导航垃圾剔除 + <pre> 代码块保留）：
//   ① 剥脚本/样式类 → ② <pre> 块遮罩（保留内部换行/缩进，后续还原为独立代码段）
//   → ③ 整块剔除 nav/header/footer/aside/form 及 class|id 语义命中的容器
//   → ④ 正文区域优先 article > main > [role=main] → ⑤ 块级转行 + 实体解码
//   → ⑥ 还原 <pre> 代码块 → ⑦ 头尾短行簇修剪
const PRE_MASK = '\u0001PRE_BLOCK_\u0002';

export function extractReadableBlocks(html) {
  let h = String(html)
    // batch-04 A2a：与 server 端 extract.ts 对齐（N-02 同源漂移点）——head 整块与游离
    // <title> 不进正文文本；title-only 空壳页两端口径一致（统一走壳判定/渲染救援链）。
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template[\s\S]*?<\/template>/gi, ' ')
    .replace(/<(svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // <pre> 块遮罩：在导航剔除和标签剥离前保存，保留内部换行/缩进
  const preBlocks = [];
  h = h.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, content) => {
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
  const pick = (re) => { let best = ''; for (const m of h.matchAll(re)) { const c = m[1]; if (c && c.length > best.length) best = c; } return best; };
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
  const result = [];
  for (const line of text) {
    if (line.includes(PRE_MASK)) {
      // 代码块前的文本行先输出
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

  // 头尾短行簇修剪（跳过代码块行）
  const TH = 20;
  let a = 0;
  while (a < result.length && (result[a] || '').length < TH && !(result[a] || '').startsWith('\t')) a++;
  let e = result.length - 1;
  while (e > a && (result[e] || '').length < TH && !(result[e] || '').startsWith('\t')) e--;
  if (result.length && e - a + 1 >= Math.max(3, Math.floor(result.length * 0.3))) {
    const trimmed = result.slice(a, e + 1);
    if (trimmed.join('\n\n').length > 80) return trimmed;
  }
  return result;
}

// ---------------------------------------------------------------------------
// 富文本净化提取（阅读视图 v5）：稍后读工具该有排版效果——标题层级/加粗/列表/行内代码/
// 引用/表格。方案：tokenizer 白名单重建——只放行内容标签，文本与属性一律转义重序列化，
// URL 属性先实体解码再验协议（javascript:/data: 一律丢弃），从构造上杜绝 XSS。
// 未知标签一律「剥壳留字」（unwrap），危险标签在上游剥除步骤整体移除。
// ---------------------------------------------------------------------------

// 剥除类：正则整块移除（含闭合前的全部内容）。unclosed 容器：正则不命中即原样保留，
// tokenizer 再兜底 unwrap——两道防线都 fail-closed。
const STRIP_BLOCK_RE = /<(script|style|noscript|template|svg|iframe|math|object|embed|applet|audio|video|picture|source|track|canvas|map|form|button|input|select|textarea|label|fieldset|datalist|output|option|progress|meter|dialog|head|title|base|meta|link)\b[^>]*>[\s\S]*?<\/\1>/gi;
// unclosed 无内容危险标签（正则剥除漏网的兜底；img 不在此列——它走 KEEP 白名单重建）
const STRIP_VOID_RE = /<(input|embed|object|base|meta|link)\b[^>]*>/gi;

// KEEP 白名单（重建时输出同名标签）；a/img 带属性白名单，code/pre 保留 class（language-* 供高亮）
const KEEP_TAGS = new Set(['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sup', 'sub', 'code', 'pre', 'a', 'img', 'ul', 'ol', 'li', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'caption', 'figure', 'figcaption', 'details', 'summary']);
// void 标签：无闭合形式
const VOID_TAGS = new Set(['br', 'hr', 'img']);
// 块级剥壳标签：unwrap 时补一个换行——pre 内部的 div/span 行结构（高亮器标记产物）剥壳
// 后若不补换行，代码行会拼成一行（mkdir myappcd myapp）；正文区则被 HTML 空白折叠，无副作用
const BLOCK_UNWRAP = new Set(['div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'address', 'dl', 'dt', 'dd', 'ul', 'ol', 'li', 'tr', 'table', 'thead', 'tbody', 'tfoot', 'caption', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'figure', 'figcaption', 'details', 'summary', 'center']);

const escapeText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// 实体解码（数字 + 常见命名；未知名实体原样保留——浏览器对无效实体同样原样显示，fail-closed）
const NAMED_ENTITIES = { nbsp: ' ', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', laquo: '\u00ab', raquo: '\u00bb', ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', times: '\u00d7', divide: '\u00f7', middot: '\u00b7', bull: '\u2022', deg: '\u00b0', plusmn: '\u00b1', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', sect: '\u00a7', para: '\u00b6', dagger: '\u2020', permil: '\u2030', larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193', harr: '\u2194' };
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ' '; } })
    .replace(/&([a-z][a-z0-9]*);/gi, (m, name) => { const v = NAMED_ENTITIES[name.toLowerCase()]; return v === undefined ? m : v; });
}
// URL 属性安全校验 + 相对地址按原页解析为绝对（阅读器无页面上下文，相对链接会 404）
function safeUrl(raw, base) {
  let v = decodeEntities(String(raw || '')).trim().replace(/[\u0000-\u0020]+/g, '');
  if (!v) return '';
  let u;
  try { u = new URL(v, base || undefined); } catch { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  return u.href;
}

// ---- 样式白名单（v5.1，用户反馈 2026-11-15：正文排版/颜色全丢——卡片底纹、彩色小标签
// 是原页设计意图，全剥后阅读器一片灰白）。只放行纯视觉安全属性；值层面再拦 url()
// （外传/追踪像素）、expression、position（定位覆盖钓鱼面）。布局属性（display/flex/
// width/transform）一律不放行——阅读器有自己的排版主权。----
const STYLE_PROPS_RE = /^(color|background-color|background|font-weight|font-style|font-size|text-decoration|text-decoration-line|text-align|line-height|letter-spacing|opacity|border(-(top|bottom|left|right))?(-(color|width|radius))?|border-radius|padding(-(top|bottom|left|right))?|margin(-(top|bottom|left|right))?|font-family)$/;
const STYLE_VALUE_BLOCK_RE = /url\s*\(|expression|javascript|behavior|@import|position\s*|!important/i;
// 导出供页面侧阅读引擎（js/reader-engine.js）复用——样式白名单单一来源
export { sanitizeStyle, matchStyle };

function sanitizeStyle(raw) {
  const parts = String(raw || '').split(';');
  const out = [];
  for (const part of parts) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    const val = part.slice(i + 1).trim();
    if (!prop || !val) continue;
    if (!STYLE_PROPS_RE.test(prop)) continue;
    if (STYLE_VALUE_BLOCK_RE.test(val)) continue;
    out.push(prop + ':' + val.replace(/["<>]/g, ''));
    if (out.length >= 12) break;   // 声明数上限
  }
  return out.join(';');
}
function matchStyle(rawAttrs) {
  const m = rawAttrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
  return m[1] || m[2] || '';
}

// 条件保留标签（v5.1）：有净化后 style → 保留为样式盒（卡片底纹/彩色标签得以存活）；
// 无 style → 维持原剥壳行为。栈式配对：styled open 压 's'、plain 压 'p'，close 只在 's' 时输出，
// 嵌套交错（styled 含 plain 含 styled）也正确闭合。
const COND_KEEP_TAGS = new Set(['div', 'section', 'span']);

function sanitizeAttrs(tag, rawAttrs, base) {
  if (tag === 'a' || tag === 'img') {
    const attrRe = new RegExp('\\b' + (tag === 'a' ? 'href' : 'src') + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
    const m = rawAttrs.match(attrRe) || [];
    const url = safeUrl(m[1] || m[2] || m[3] || '', base);
    if (tag === 'img') {
      if (!url) return '';   // 无有效 src 的 img 整个丢弃（避免破图占位）
      const am = rawAttrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
      return `<img src="${escapeAttr(url)}" alt="${escapeAttr(decodeEntities(am[1] || am[2] || ''))}" loading="lazy">`;
    }
    if (!url) return '<a>';   // href 无效仍保留锚文本（正文链接不可丢字）
    const tm = rawAttrs.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
    // target=_blank：阅读器内点击链接新开 tab（用户反馈 2026-11-15：此前直接把 Moox 页跳走了）
    return `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer"${tm[1] || tm[2] ? ` title="${escapeAttr(decodeEntities(tm[1] || tm[2] || ''))}"` : ''}>`;
  }
  if (tag === 'code' || tag === 'pre') {
    const cm = rawAttrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [];
    const cls = cm[1] || cm[2] || '';
    const safe = /^[\w][\w -]*$/.test(cls) ? cls : '';   // class 无执行面，但只放行安全字符集（防样式混淆）
    const st = matchStyle(rawAttrs);
    const clean = st ? sanitizeStyle(decodeEntities(st)) : '';
    return `<${tag}${safe ? ` class="${escapeAttr(safe)}"` : ''}${clean ? ` style="${escapeAttr(clean)}"` : ''}>`;
  }
  const st = matchStyle(rawAttrs);
  const clean = st ? sanitizeStyle(decodeEntities(st)) : '';
  return `<${tag}${clean ? ` style="${escapeAttr(clean)}"` : ''}>`;
}

export function extractReadableHtml(html, baseUrl, cap = 150000) {
  let h = String(html);
  h = h.replace(/<!--[\s\S]*?-->/g, ' ');
  // 文档级声明：doctype/CDATA/处理指令——tokenizer 只认 </?tag>，这些会被当文本转义漏进正文
  h = h.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ').replace(/<![^>]*>/g, ' ').replace(/<\?[\s\S]*?\?>/g, ' ');
  h = h.replace(STRIP_BLOCK_RE, ' ');
  h = h.replace(STRIP_VOID_RE, ' ');
  // <pre> 遮罩（导航剔除前保存；还原后为原始 pre 交由 tokenizer 重建）
  const preBlocks = [];
  h = h.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => { preBlocks.push(inner); return '\n\n\u0001PRE' + (preBlocks.length - 1) + '\u0002\n\n'; });
  h = h
    .replace(/<(nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(div|section|ul|nav)\b[^>]*(?:class|id)=["'][^"]*(?:nav|menu|sidebar|side-bar|footer|header|copyright|social|share|comment|breadcrumb|pagination|theme-toggle|subscribe|cookie|banner|related|recommended)[^"]*["'][^>]*>[\s\S]*?<\/\1>/gi, ' ');
  // 正文区域选择（与文本模式同判）
  const pick = (re) => { let best = ''; for (const m of h.matchAll(re)) { const c = m[1]; if (c && c.length > best.length) best = c; } return best; };
  h = pick(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)
    || pick(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)
    || pick(/<div\b[^>]*role=["']main["'][^>]*>([\s\S]*?)<\/div>/gi)
    || h;
  // 还原 pre：占位符必须重新套上 <pre> 壳——遮罩只保存了内部内容，裸还原会让代码
  // 变成内联 <code>/纯文本，块级样式与高亮器（以 pre 为遍历单位）全部失灵（v5 修复）
  h = h.replace(/\u0001PRE(\d+)\u0002/g, (_, i) => '<pre>' + (preBlocks[Number(i)] ?? '') + '</pre>');

  // tokenizer 白名单重建：标签只按白名单输出，文本先实体解码再转义（防双重转义）；
  // 未知标签剥壳留字。解码在转义前——重序列化后不可能再出现活标签。
  let out = '';
  let lastWasUnwrap = false;   // 连续块级剥壳（嵌套 div/span 行结构）只补一个换行
  const condStacks = {};       // 条件保留标签的配对栈：div/section/span → ['s'|'p', ...]
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let last = 0;
  for (const m of h.matchAll(tagRe)) {
    const textPart = h.slice(last, m.index);
    if (textPart.trim()) lastWasUnwrap = false;
    out += escapeText(decodeEntities(textPart));
    last = m.index + m[0].length;
    const tag = m[1].toLowerCase();
    if (!KEEP_TAGS.has(tag)) {
      if (COND_KEEP_TAGS.has(tag)) {
        const stack = condStacks[tag] || (condStacks[tag] = []);
        if (m[0][1] === '/') {
          if (stack.pop() === 's') { out += `</${tag}>`; lastWasUnwrap = false; }   // styled 盒闭合
          continue;
        }
        const clean = sanitizeStyle(decodeEntities(matchStyle(m[2])));
        if (clean) { stack.push('s'); out += `<${tag} style="${escapeAttr(clean)}">`; lastWasUnwrap = false; }
        else {
          stack.push('p');   // 无样式：维持剥壳
          if (BLOCK_UNWRAP.has(tag) && !lastWasUnwrap) { out += '\n'; lastWasUnwrap = true; }
        }
        continue;
      }
      if (BLOCK_UNWRAP.has(tag)) {
        if (!lastWasUnwrap) { out += '\n'; lastWasUnwrap = true; }
      }
      continue;
    }
    if (m[0][1] === '/') {                          // 闭合
      if (!VOID_TAGS.has(tag)) out += `</${tag}>`;
      lastWasUnwrap = false;
      continue;
    }
    if (VOID_TAGS.has(tag)) {
      lastWasUnwrap = false;
      if (tag === 'img') { const attrs = sanitizeAttrs('img', m[2], baseUrl); if (attrs) out += attrs; continue; }
      out += `<${tag}>`;                            // br/hr
      continue;
    }
    lastWasUnwrap = false;
    out += sanitizeAttrs(tag, m[2], baseUrl);
  }
  out += escapeText(decodeEntities(h.slice(last)));
  // 长度上限：在标签边界截断（半截标签渲染自动闭合，不影响安全性）
  if (out.length > cap) {
    const cut = out.lastIndexOf('>', cap);
    if (cut > cap * 0.6) out = out.slice(0, cut + 1);
  }
  return out;
}
