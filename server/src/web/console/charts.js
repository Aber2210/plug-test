// 控制台图表组件（05 §5.5 硬约束）：纯 SVG 手绘（createElementNS），禁第三方库/CDN/内联脚本。
// 柱状图：坐标轴 + 横向刻度线 + hover <title>（日期 + 次数最小实现）；颜色全部走 CSS class
//（.c-chart 系列在 console.css 内引用令牌），暗色适配零 JS 参与；空数据画空态而非空白。
import { el } from '../common.js';
import { t } from './i18n.js';

const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'textContent') n.textContent = String(v); // textContent 是属性不是 attribute
    else n.setAttribute(k, String(v));
  }
  return n;
}

/**
 * 柱状图：series=[{date:'2026-10-20', calls, accounts}]（缺日补 0 的升序日序列）
 * opts: { height=200, valueKey='calls', emptyText }
 * 返回 { root, svg }；root 为 .c-chart 容器（含空态兜底）。
 */
export function barChart(series, opts = {}) {
  const valueKey = opts.valueKey ?? 'calls';
  const H = opts.height ?? 200;
  const root = el('div', { class: 'c-chart' });
  const data = (series ?? []).map((d) => ({ ...d, v: Number(d[valueKey] ?? 0) }));
  if (!data.length || data.every((d) => d.v === 0 && !d.accounts)) {
    // 空态（05 §5.5：数据为空画空态而非空白）
    root.append(el('div', { class: 'kt-empty c-chart-empty', text: opts.emptyText ?? t('c.common.empty') }));
    return { root, svg: null };
  }
  // 画布：viewBox 自适应（容器宽 100%）；左右留白给 y 轴标签与末柱
  const W = 640;
  const padL = 40, padR = 8, padT = 10, padB = 22;
  const iw = W - padL - padR, ih = H - padT - padB;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'c-chart-svg', role: 'img', preserveAspectRatio: 'xMidYMid meet' });

  const maxV = Math.max(1, ...data.map((d) => d.v));
  // y 刻度：3 档（0 / 半值 / 满值），取整到好看步长
  const step = niceStep(maxV / 2);
  const top = Math.ceil(maxV / step) * step;
  for (let i = 0; i <= 2; i++) {
    const val = (top / 2) * i;
    const y = padT + ih - (val / top) * ih;
    svg.append(s('line', { x1: padL, y1: y, x2: W - padR, y2: y, class: i === 0 ? 'c-axis' : 'c-grid' }));
    svg.append(s('text', { x: padL - 6, y: y + 3, class: 'c-chart-tick', 'text-anchor': 'end', textContent: fmtNum(val) }));
  }
  // 柱：n 根均分槽位，槽内柱宽 62%
  const n = data.length;
  const slot = iw / n;
  const barW = Math.max(2, Math.min(28, slot * 0.62));
  data.forEach((d, i) => {
    const h = (d.v / top) * ih;
    const x = padL + i * slot + (slot - barW) / 2;
    const y = padT + ih - h;
    const rect = s('rect', { x, y: d.v > 0 ? y : padT + ih - 2, width: barW, height: d.v > 0 ? Math.max(h, 2) : 2, rx: 2, class: 'c-bar' });
    // hover：<title> 子元素最小实现（日期 + 数值）
    const title = s('title', { textContent: `${d.date} · ${fmtNum(d.v)}` });
    rect.append(title);
    svg.append(rect);
    // x 轴标签：稀疏化（≤8 个全标，否则每 ceil(n/8) 个标一个，末项强制标）
    const every = n <= 8 ? 1 : Math.ceil(n / 8);
    if (i % every === 0 || i === n - 1) {
      svg.append(s('text', { x: padL + i * slot + slot / 2, y: H - 6, class: 'c-chart-tick', 'text-anchor': 'middle', textContent: d.date.slice(5) }));
    }
  });
  root.append(svg);
  return { root, svg };
}

/** y 轴步长取整（1/2/5×10^k） */
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(1, raw))));
  const base = raw / p;
  const mult = base <= 1 ? 1 : base <= 2 ? 2 : base <= 5 ? 5 : 10;
  return mult * p;
}

function fmtNum(v) {
  if (v >= 10000) return (v / 1000).toFixed(0) + 'k';
  if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
  return String(Math.round(v));
}
