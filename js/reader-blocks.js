// 阅读正文分块（方向 B）：按"主标题层级"把正文切成卡片块。
// 纯 DOM、不依赖 chrome.*，便于在断言环境直接测试。
//
// 实测修正（2026-11-25，用户真实链接）：
// 1) 净化产物常被整体包在一个无属性 <div> 里 → 先剥壳；
// 2) 小标题多为 <p><strong>，且 h2/h3 混用 → **只按最高一级标题分块**，
//    否则一篇文章会被切成 40+ 个小卡（实测 44 块），反而更乱；
// 3) 提取会留下空 <p> → 先清理。
const LEVELS = ['H2', 'H3', 'H4'];

function isBoldParagraph(n) {
  if (n.nodeType !== 1 || n.tagName !== 'P') return false;
  const kids = Array.from(n.childNodes).filter((c) => c.nodeType !== 3 || (c.textContent || '').trim());
  if (kids.length !== 1 || kids[0].nodeType !== 1 || !/^(STRONG|B)$/.test(kids[0].tagName)) return false;
  const text = (n.textContent || '').trim();
  return text.length > 0 && text.length <= 40 && !/[。！？.!?]$/.test(text);
}

function isEmptyBlock(n) {
  if (n.nodeType !== 1 || !/^(P|DIV|SECTION)$/.test(n.tagName)) return false;
  if (n.querySelector('img,video,iframe,table,pre')) return false;
  return !(n.textContent || '').trim();
}

function unwrapSingleDiv(root) {
  for (let guard = 0; guard < 5; guard++) {
    if (root.children.length !== 1) return;
    const only = root.firstElementChild;
    if (only.tagName !== 'DIV' || only.className || only.id) return;
    while (only.firstChild) root.insertBefore(only.firstChild, only);
    only.remove();
  }
}


// 合并过碎段落：原页常用 <br> 或独占 div 制造视觉换行，提取后变成大量"单字/短行"段落
// （实测：一篇文章 590 个 <p>，截图里是"一 粒 一 粒 / 静 / 静…"竖排单字）。
// 规则：连续短段落（≤12 字且无句末标点）并入同一段；CJK 之间不插空格。
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

// 纯文本 figure 拆开：实测文章把"逐字稿"包成 <figure><p>一</p><p>粒</p>…</figure>，
// 每个字独占一行。含图片/视频的 figure 保留（那是有意义的图注块），纯文本的拆回段落参与合并。
function unwrapTextFigures(root) {
  for (const fig of Array.from(root.querySelectorAll('figure'))) {
    if (fig.querySelector('img,picture,video,iframe,svg')) continue;
    const frag = document.createDocumentFragment();
    while (fig.firstChild) frag.appendChild(fig.firstChild);
    fig.replaceWith(frag);
  }
}


// 段内只有加粗文本 = 小标题，不参与"短片段合并"（否则标题会被并进正文）
function isBoldOnly(n) {
  if (!n || n.nodeType !== 1 || n.tagName !== 'P') return false;
  const kids = Array.from(n.childNodes).filter((c) => c.nodeType !== 3 || (c.textContent || '').trim());
  return kids.length === 1 && kids[0].nodeType === 1 && /^(STRONG|B)$/.test(kids[0].tagName);
}

function mergeRunIn(parent) {
  // 在同一父容器内按 DOM 顺序合并连续片段；嵌套 div 各自处理（单字行常在内层 div 里）
  let target = null;
  for (const n of Array.from(parent.children)) {
    if (n.tagName !== 'P') { target = null; continue; }
    const text = (n.textContent || '').trim();
    if (!text) { n.remove(); continue; }
    const isFragment = text.length <= 12 && !/[。！？.!?：:；;]$/.test(text);
    if (isBoldOnly(n)) { target = n; continue; }            // 小标题不做合并源
    if (target && isFragment && !isBoldOnly(target)) {
      const tail = (target.textContent || '').slice(-1);
      const join = (CJK_RE.test(tail) || CJK_RE.test(text[0])) ? '' : ' ';
      target.appendChild(document.createTextNode(join + text));
      n.remove();
      continue;
    }
    target = n;
  }
}


// 单列表格拍平：实测文章把"逐字/逐行"稿子写成 <table>，每行只有 1 个单元格，
// 渲染出来就是竖排单字（截图：一/粒/一/粒/静/静…）。多列表格保留原样。
function flattenSingleColumnTables(root) {
  for (const tbl of Array.from(root.querySelectorAll('table'))) {
    const rows = Array.from(tbl.querySelectorAll('tr'));
    if (rows.length < 3) continue;
    const avgCells = rows.reduce((n, r) => n + r.children.length, 0) / rows.length;
    if (avgCells > 1.6) continue;
    const frag = document.createDocumentFragment();
    for (const r of rows) {
      const text = (r.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const pEl = document.createElement('p');
      pEl.textContent = text;
      frag.appendChild(pEl);
    }
    tbl.replaceWith(frag);
  }
}

function mergeShortParagraphs(root) {
  mergeRunIn(root);
  for (const box of Array.from(root.querySelectorAll('div,section,article,figure'))) mergeRunIn(box);
}

export function groupReaderBlocks(root) {
  if (!root) return;
  unwrapSingleDiv(root);
  for (const n of Array.from(root.children)) if (isEmptyBlock(n)) n.remove();
  flattenSingleColumnTables(root);
  unwrapTextFigures(root);
  mergeShortParagraphs(root);

  const kids = Array.from(root.children);
  // 选"最高一级"作为分块边界：有 h2 就只用 h2；没有 h2 才退到 h3，再退到加粗段落。
  let boundary = null;
  for (const tag of LEVELS) {
    if (kids.filter((n) => n.tagName === tag).length >= 2) { boundary = (n) => n.tagName === tag; break; }
  }
  if (!boundary) boundary = (n) => isBoldParagraph(n);
  if (kids.filter(boundary).length < 2) return;   // 不足以分块：保持线性排版

  const keepAlone = (n) => n.nodeType === 1 &&
    (n.classList.contains('mx-reader-meta') || n.classList.contains('mx-reader-degraded'));
  const frag = document.createDocumentFragment();
  let cur = null;
  for (const n of Array.from(root.childNodes)) {
    if (keepAlone(n)) { frag.appendChild(n); continue; }
    if (boundary(n) || !cur) {
      cur = document.createElement('section');
      cur.className = 'mx-reader-block';
      frag.appendChild(cur);
      if (isBoldParagraph(n)) n.classList.add('mx-reader-h');
    }
    cur.appendChild(n);
  }
  root.innerHTML = '';
  root.appendChild(frag);
}
