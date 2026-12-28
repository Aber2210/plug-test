// 安全 Markdown 渲染（B30）：零依赖、白名单标签。shared/views/chat 供插件与 Web 共用。
// 原则：所有文本先 HTML 转义，再施加受控转换；输出只含白名单标签/属性；
// 链接仅接受 http(s)；围栏代码块做轻量语法高亮（js/ts/python/bash/json/css）。
const escAll = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const escCode = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const esc = escAll;  // 正文转义统一入口（段落/列表/标题/引用）

const letters = (i) => {
  let n = i, out = '';
  do { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return out;
};

const KEYWORDS = {
  js: 'const|let|var|function|return|if|else|for|while|class|new|import|export|from|await|async|try|catch|finally|throw|typeof|instanceof|of|in|break|continue|switch|case|default|extends|super|this|null|undefined|true|false|yield|delete|void',
  javascript: null, ts: null, typescript: null,  // 复用 js
  python: 'def|return|if|elif|else|for|while|class|import|from|as|try|except|finally|raise|with|lambda|None|True|False|and|or|not|in|is|pass|yield|global|del|assert|async|await',
  py: null,
  bash: 'if|then|else|elif|fi|for|while|do|done|case|esac|echo|export|cd|rm|cp|mv|sudo|apt|npm|git|curl|function|local|return|in',
  sh: null, shell: null,
  json: 'true|false|null',
};
KEYWORDS.javascript = KEYWORDS.js; KEYWORDS.ts = KEYWORDS.js; KEYWORDS.typescript = KEYWORDS.js;
KEYWORDS.py = KEYWORDS.python; KEYWORDS.sh = KEYWORDS.bash; KEYWORDS.shell = KEYWORDS.bash;

const span = (cls, text) => '<span class="ai-' + cls + '">' + text + '</span>';

function highlight(code, lang) {
  // 自指防护（B30 实证）：kw 正则会匹配到前一步生成的 class="ai-…" 属性词（class 本身是
  // js 关键字）。因此各 pass 只产出占位符（大写字母，关键词表全小写且正则大小写敏感，
  // 结构上不可能互吞），真实 HTML 只在最终一次替换中生成。
  const L = (lang || '').toLowerCase();
  const table = [];   // [{cls, text}]
  const tok = (cls, text) => { table.push({ cls, text }); return '\u0000' + letters(table.length - 1) + '\u0000'; };
  let t = escCode(code);
  t = t.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (m) => tok('str', m));
  if (/^(js|javascript|ts|typescript)$/.test(L)) t = t.replace(/\/\/[^\n]*/g, (m) => tok('cmt', m));
  else if (/^(python|py|bash|sh|shell)$/.test(L)) t = t.replace(/#[^\n]*/g, (m) => tok('cmt', m));
  else if (/^css$/.test(L)) t = t.replace(/\/\*[\s\S]*?\*\//g, (m) => tok('cmt', m));
  const kw = KEYWORDS[L];
  if (kw) t = t.replace(new RegExp('\\b(' + kw + ')\\b', 'g'), (m) => tok('kw', m));
  t = t.replace(/\b(\d+(?:\.\d+)?)\b/g, (m) => tok('num', m));
  return t.replace(/\u0000([A-Z]+)\u0000/g, (m, key) => {
    const idx = key.split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
    const e = table[idx];
    return e ? span(e.cls, e.text) : '';
  });
}

function inlineMd(e, codeResolver) {
  let t = e;
  t = t.replace(/`([^`]+)`/g, (m, c) => '<code class="ai-inline">' + c + '</code>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  t = t.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  if (codeResolver) t = t.replace(/\u0001([A-Z]+)\u0001/g, (m, key) => codeResolver(key));
  return t;
}

export function renderMarkdown(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const codes = [];
  const masked = src.replace(/```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    codes.push({ lang: lang || '', code: code.replace(/\n$/, '') });
    return '\u0001' + letters(codes.length - 1) + '\u0001';
  });
  const resolve = (key) => {
    const idx = key.split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
    const b = codes[idx];
    if (!b) return '';
    const label = b.lang ? '<span class="ai-code-lang">' + escAll(b.lang) + '</span>' : '';
    const btn = '<button class="kt-btn ai-code-copy" type="button" data-code="' + escAll(b.code).replace(/\n/g, '&#10;') + '" title="⧉">⧉</button>';
    return '<div class="ai-code">' + label + btn + '<pre><code>' + highlight(b.code, b.lang) + '</code></pre></div>';
  };

  const lines = masked.split('\n');
  const out = [];
  let list = null, para = [], quote = [];
  const closeList = () => { if (list) { out.push('</' + list + '>'); list = null; } };
  const flushPara = () => {
    if (para.length) { out.push('<p>' + para.map((l) => inlineMd(l, resolve)).join('<br>') + '</p>'); para = []; }
  };
  const flushQuote = () => {
    if (quote.length) { out.push('<blockquote>' + quote.map((l) => inlineMd(l, resolve)).join('<br>') + '</blockquote>'); quote = []; }
  };

  for (const raw of lines) {
    const line = raw;  // 行内文本尚未转义：esc 在各分支内进行（列表/标题/引用/段落）
    if (/^\u0001[A-Z]+\u0001$/.test(line.trim())) {
      flushPara(); flushQuote(); closeList();
      out.push(inlineMd(line.trim(), resolve));
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); flushQuote(); closeList();
      const lvl = Math.min(6, h[1].length + 2);  // #→h3…######→h6+（上限 h6）
      out.push('<h' + lvl + '>' + inlineMd(esc(h[2]), resolve) + '</h' + lvl + '>');
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) { flushPara(); flushQuote(); closeList(); out.push('<hr>'); continue; }
    const q = line.match(/^>\s?(.*)$/);
    if (q) { flushPara(); closeList(); quote.push(esc(q[1])); continue; }
    flushQuote();
    const ul = line.match(/^[-*+]\s+(.*)$/);
    if (ul) {
      flushPara();
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
      out.push('<li>' + inlineMd(esc(ul[1]), resolve) + '</li>');
      continue;
    }
    const ol = line.match(/^\d+\.\s+(.*)$/);
    if (ol) {
      flushPara();
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
      out.push('<li>' + inlineMd(esc(ol[1]), resolve) + '</li>');
      continue;
    }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    if (list) { closeList(); }
    para.push(esc(line));
  }
  flushPara(); flushQuote(); closeList();
  return out.join('\n');
}
