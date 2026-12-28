// 自动生成，勿手改：由 tools/sync-tokens.mjs 从 shared/ 源文件分发
// 轻量语法高亮（阅读视图 v5）：稍后读的代码块该有颜色——单遍 tokenizer，
// 注释/字符串/数字/关键字/函数调用五类 token，无依赖无语法树。
// 设计取舍：高亮是阅读辅助，不追求编译器级正确（嵌套字符串误判可接受）。
// 语言家族：c（js/ts/java/go/rust/c…）、hash（py/rb/sh/yaml/toml）、json、sql、css、html。

const KW = {
  c: ['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'class', 'extends', 'new', 'import', 'export', 'from', 'default', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'this', 'super', 'yield', 'switch', 'case', 'break', 'continue', 'do', 'in', 'of', 'null', 'undefined', 'true', 'false', 'public', 'private', 'protected', 'static', 'final', 'void', 'int', 'float', 'double', 'bool', 'string', 'struct', 'impl', 'fn', 'match', 'trait', 'enum', 'type', 'interface', 'package', 'go', 'defer', 'chan', 'select'],
  hash: ['def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'import', 'from', 'as', 'with', 'try', 'except', 'finally', 'raise', 'lambda', 'yield', 'global', 'nonlocal', 'assert', 'del', 'pass', 'break', 'continue', 'in', 'is', 'not', 'and', 'or', 'None', 'True', 'False', 'async', 'await', 'self', 'end', 'do', 'then', 'fi', 'esac', 'function', 'export', 'local', 'readonly', 'echo', 'true', 'false', 'null'],
  json: ['true', 'false', 'null'],
  sql: ['select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'drop', 'alter', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group', 'by', 'order', 'limit', 'offset', 'as', 'and', 'or', 'not', 'null', 'primary', 'key', 'foreign', 'references', 'index', 'distinct', 'count', 'sum', 'avg', 'min', 'max', 'case', 'when', 'then', 'end'],
  css: ['important', 'media', 'supports', 'keyframes', 'import', 'url', 'var', 'calc', 'hover', 'focus', 'before', 'after', 'root'],
};

const FAMILY = {
  js: 'c', ts: 'c', jsx: 'c', tsx: 'c', java: 'c', c: 'c', cpp: 'c', h: 'c', go: 'c', rust: 'c', rs: 'c', swift: 'c', kt: 'c', php: 'c', dart: 'c', csharp: 'c', cs: 'c', scala: 'c', kotlin: 'c',
  python: 'hash', py: 'hash', ruby: 'hash', rb: 'hash', sh: 'hash', bash: 'hash', shell: 'hash', zsh: 'hash', yaml: 'hash', yml: 'hash', toml: 'hash', makefile: 'hash', dockerfile: 'hash', ini: 'hash', conf: 'hash',
  json: 'json', json5: 'json', jsonc: 'json',
  sql: 'sql', mysql: 'sql', postgres: 'sql', postgresql: 'sql', sqlite: 'sql',
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  html: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html',
};

// 从 code 块 class（language-*）或内容启发式判语言家族
function familyOf(codeText, cls) {
  const lang = (cls || '').match(/language-([\w-]+)/);
  if (lang && FAMILY[lang[1].toLowerCase()]) return FAMILY[lang[1].toLowerCase()];
  if (lang && lang[1].toLowerCase() === 'text' || lang && lang[1].toLowerCase() === 'plain') return '';
  const t = codeText.trimStart();
  if (/^\{[\s\S]*:[\s\S]*\}$/.test(t) || /^\[[\s\S]*\]$/.test(t)) return 'json';
  if (/^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|WITH)\b/i.test(t)) return 'sql';
  if (/(^|\n)\s*(def |class |import |from )/.test(codeText) && /#\s|\bself\b/.test(codeText)) return 'hash';
  if (/^\s*\$?\s*(npm|yarn|git|cd|ls|curl|sudo|echo|export|docker|pip|brew)\b/.test(t)) return 'hash';
  return 'c';
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// 缓存每个家族的 token 正则（模块级，避免每次高亮重建）
const RE_CACHE = {};
function tokenRe(family) {
  if (RE_CACHE[family]) return RE_CACHE[family];
  const kw = (KW[family] || []).join('|');
  const lineCmt = family === 'hash' ? '#[^\\n]*' : family === 'sql' ? '--[^\\n]*' : '\\/\\/[^\\n]*';
  const parts = [
    '(?<cmt>\\/\\*[\\s\\S]*?\\*\\/|' + lineCmt + ')',
    '(?<str>\'(?:\\\\.|[^\'\\\\\\n])*\'|"(?:\\\\.|[^"\\\\\\n])*"|`(?:\\\\.|[^`\\\\])*`)',
    '(?<num>\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b|#[0-9a-fA-F]{3,8}\\b)',
    kw ? '(?<kw>\\b(?:' + kw + ')\\b)' : '(?<kw>\\b\\B)',   // kw 为空时永不命中（\b\b 不可能）
    '(?<fn>\\b[a-zA-Z_$][\\w$]*(?=\\s*\\())',
    '(?<vr>\\$\\{?[\\w]+\\}?)',
  ];
  return (RE_CACHE[family] = new RegExp(parts.join('|'), 'g'));
}

// html 家族：标签/属性着色（html 是 tag 补充而非纯 c-like）
const TAG_RE = /(?<cmt><!--[\s\S]*?-->)|(?<tag><\/?[a-zA-Z][\w-]*|\/?>)|(?<str>"[^"]*"|'[^']*')/g;

// 单段代码 → 高亮 HTML（输入输出均已转义安全：token 内容一律 esc() 重序列化）
export function highlightCode(codeText, langCls) {
  const family = familyOf(codeText, langCls);
  if (!family) return esc(codeText);
  if (family === 'html') {
    let out = '', last = 0;
    for (const m of codeText.matchAll(TAG_RE)) {
      out += esc(codeText.slice(last, m.index));
      last = m.index + m[0].length;
      if (m.groups.cmt) out += `<span class="tk-cmt">${esc(m.groups.cmt)}</span>`;
      else if (m.groups.tag) {
        out += m.groups.tag.replace(/([<\/!]?[a-zA-Z][\w-]*|\/?>)/g, (t) => /^\/?>$/.test(t) ? esc(t) : `<span class="tk-tag">${esc(t)}</span>`);
      }
      else out += `<span class="tk-str">${esc(m.groups.str)}</span>`;
    }
    out += esc(codeText.slice(last));
    return out;
  }
  const re = tokenRe(family);
  let out = '', last = 0;
  for (const m of codeText.matchAll(re)) {
    out += esc(codeText.slice(last, m.index));
    last = m.index + m[0].length;
    const kind = m.groups.cmt ? 'cmt' : m.groups.str ? 'str' : m.groups.num ? 'num' : m.groups.kw ? 'kw' : m.groups.fn ? 'fn' : 'vr';
    out += `<span class="tk-${kind}">${esc(m[0])}</span>`;
  }
  out += esc(codeText.slice(last));
  return out;
}

// 对容器内所有 pre 代码块高亮（阅读视图渲染后调用一次）。
// 兼容三种结构：pre>code（标准）、pre 直含文本（GitHub 老式/文档站常见）、
// 兜底段落模式的 pre.mx-reader-code（无 code 子元素）——一律以 pre 为遍历单位。
export function highlightCodeBlocks(rootEl) {
  if (!rootEl || !rootEl.querySelectorAll) return;
  rootEl.querySelectorAll('pre').forEach((pre) => {
    const block = pre.querySelector('code') || pre;
    if (block.dataset && block.dataset.hlDone) return;
    const text = block.textContent || '';
    if (text.length > 20000) return;   // 超长代码段跳过高亮（性能护栏）
    try {
      block.innerHTML = highlightCode(text, block.className || pre.className || '');
      if (block.dataset) block.dataset.hlDone = '1';
    } catch { /* 高亮失败保持原文本 */ }
  });
}
