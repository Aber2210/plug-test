// 控制台通用组件库（05 §5 结构性整改的承载面）：卡片/KPI/表格/分页/抽屉/模态/确认框/toast/
// 骨架屏/空态/错误态/表单字段/开关/徽标/更多菜单/格式化工具。
// 红线：渲染一律 createElement + textContent，零 innerHTML 拼接（P0-3 XSS 根治面）；
// 间距/圆角/颜色全部走 tokens.css 令牌（class 承载，禁行内样式；动态定位例外见 moreMenu/modal 注释）。
import { el } from '../common.js';
import { t } from './i18n.js';

/* ---------- 图标（内联 SVG 精简集；stroke=currentColor 随令牌变色） ---------- */
const ICONS = {
  overview: 'M3 13h8V3H3v10Zm0 8h8v-6H3v6Zm10 0h8V11h-8v10Zm0-18v6h8V3h-8Z',
  users: 'M16 11a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-8 1a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm0 2c-2.7 0-6 1.3-6 4v2h7v-2a5 5 0 0 1 2.2-3.9A9 9 0 0 0 8 14Zm8 0c-3 0-7 1.5-7 4.5V21h14v-2.5C23 15.5 19 14 16 14Z',
  orders: 'M4 4h16l-1.5 9.5a2 2 0 0 1-2 1.5H9a2 2 0 0 1-2-1.6L5.2 6H4V4Zm5 16a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm8 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z',
  ai: 'M12 2a1 1 0 0 1 1 1v2h3a3 3 0 0 1 3 3v3h2a1 1 0 0 1 0 2h-2v3a3 3 0 0 1-3 3h-3v2a1 1 0 0 1-2 0v-2H8a3 3 0 0 1-3-3v-3H3a1 1 0 0 1 0-2h2V8a3 3 0 0 1 3-3h3V3a1 1 0 0 1 1-1Zm-4 6a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2H8Z',
  features: 'M4 6h10a4 4 0 0 1 7.4 2H20v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6Zm12.5 0a2 2 0 1 0 0 .1Z',
  mail: 'M3 5h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm9 8L4 7v10h16V7l-8 6ZM5.5 7l6.5 5 6.5-5h-13Z',
  security: 'M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3Zm0 2.1 6 2.3V11c0 4-2.6 8-6 9.3C8.6 19 6 15 6 11V6.4l6-2.3Z',
  status: 'M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm0 2a8 8 0 1 1-8 8 8 8 0 0 1 8-8Zm-1 3v6l5 2 .8-1.7-4-1.6V7h-1.8Z',
  retry: 'M12 4a8 8 0 1 0 8 8h-2a6 6 0 1 1-1.8-4.3L13 11h7V4l-2.4 2.4A8 8 0 0 0 12 4Z',
  warn: 'M12 2 1 21h22L12 2Zm0 5 7.5 12.9h-15L12 7Zm-1 4v4h2v-4h-2Zm0 5v2h2v-2h-2Z',
  empty: 'M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5Zm2 0v3h12V5H6Zm0 5v9h12v-9H6Zm3 2h6v2H9v-2Z',
  dots: 'M6 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z',
  // 用户菜单（shell.js userMenu）：用户中心 / 退出（内联 SVG，stroke 语义同上：fill=currentColor）
  user: 'M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm0 2c-4.4 0-8 2.2-8 5v1a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-1c0-2.8-3.6-5-8-5Z',
  logout: 'M9 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4v-2H5V5h4V3Zm7.7 4.3-1.4 1.4 2.3 2.3H8v2h9.6l-2.3 2.3 1.4 1.4 4.7-4.7-4.7-4.7Z',
};
export function icon(name, cls = 'c-ico') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.empty);
  path.setAttribute('fill', 'currentColor');
  svg.append(path);
  return svg;
}

/* ---------- 卡片 / KPI ---------- */
export function card(title, opts = {}) {
  const c = el('section', { class: 'kt-card c-card' });
  const head = el('div', { class: 'c-card-head' });
  head.append(el('h2', { text: title }));
  if (opts.extra) head.append(opts.extra);
  c.append(head);
  if (opts.hint) c.append(el('p', { class: 'hint c-card-hint', text: opts.hint }));
  if (opts.body) c.append(opts.body);
  return c;
}

/** KPI 卡：label + 大数字 + 可选副文本；href 时整卡可点（05 §2.1A 卡片点击跳对应页） */
export function kpiCard({ label, value, sub, href, tone, icon: ic }) {
  const a = el(href ? 'a' : 'div', { class: 'c-kpi' + (tone ? ' ' + tone : '') + (href ? ' c-kpi-link' : '') });
  if (href) a.href = href;
  const top = el('div', { class: 'c-kpi-top' });
  if (ic) top.append(icon(ic, 'c-ico c-kpi-ico'));
  top.append(el('span', { class: 'c-kpi-label', text: label }));
  a.append(top);
  a.append(el('b', { class: 'c-kpi-value', text: String(value) }));
  if (sub) a.append(el('span', { class: 'c-kpi-sub', text: String(sub) }));
  return a;
}

/* ---------- 三态（骨架 / 空态 / 错误态） ---------- */
/** 骨架屏（shimmer 行）：rows 行、cols 列宽度比例 */
export function skeleton(rows = 5, cols = [3, 2, 2, 1.4]) {
  const box = el('div', { class: 'c-skel', role: 'status', 'aria-label': t('c.common.loading') });
  for (let r = 0; r < rows; r++) {
    const line = el('div', { class: 'c-skel-row' });
    for (const w of cols) line.append(el('i', { class: 'c-skel-bar', style: `flex:${w}` })); // 动态布局：骨架列宽比例（布局参数，非主题样式）
    box.append(line);
  }
  return box;
}

export function emptyState(text, opts = {}) {
  const box = el('div', { class: 'kt-empty c-empty' });
  box.append(icon('empty', 'c-empty-ico'));
  box.append(el('p', { text }));
  if (opts.action) box.append(opts.action);
  return box;
}

export function errorState(message, onRetry) {
  const box = el('div', { class: 'mx-warn c-err' });
  box.append(icon('warn', 'c-ico'));
  const msg = el('span', { class: 'c-err-msg', text: message || t('c.common.error') });
  box.append(msg);
  if (onRetry) box.append(el('button', { class: 'kt-btn c-err-retry', onclick: onRetry }, icon('retry', 'c-ico'), t('c.common.retry')));
  return box;
}

/* ---------- 数据表（05 §5.3：外层横向滚动、表头粘性、数字右对齐、时间 nowrap、长文本截断） ---------- */
/**
 * columns: [{ label, align?: 'num', clip?, render(row) | key }]
 * render 返回 Node 或字符串；缺省 render 时用 row[key] 文本；emptyText 覆盖空态文案。
 * expand(row) → Node：提供时行点击切换展开行（.c-flow-row，colspan 全宽）。
 */
export function dataTable({ columns, rows, getRowKey, onRowClick, zebra = false, emptyText, expand }) {
  const wrap = el('div', { class: 'c-tbl-wrap' });
  const tbl = el('table', { class: 'tbl c-tbl' + (zebra ? ' c-tbl-zebra' : '') });
  const thead = el('thead', {});
  const trh = el('tr', {});
  for (const c of columns) {
    const th = el('th', { text: c.label, scope: 'col' });
    if (c.align === 'num') th.classList.add('num');
    if (c.width) th.classList.add('c-w-' + c.width);
    trh.append(th);
  }
  thead.append(trh);
  const tbody = el('tbody', {});
  tbl.append(thead, tbody);
  wrap.append(tbl);
  const api = { wrap, tbody };
  api.setRows = (list) => {
    tbody.replaceChildren();
    if (!list.length) {
      const td = el('td', { colspan: String(columns.length) });
      td.append(emptyState(emptyText ?? t('c.common.empty')));
      tbody.append(el('tr', { class: 'c-tbl-empty-row' }, td));
      return;
    }
    for (const row of list) {
      const interactive = Boolean(onRowClick || expand); // 行点击（跳转或展开流水行）
      const tr = el('tr', { class: interactive ? 'c-row-click' : '' });
      if (getRowKey) tr.dataset.key = String(getRowKey(row));
      for (const c of columns) {
        const td = el('td', {});
        if (c.align === 'num') td.classList.add('num');
        const cell = c.render ? c.render(row) : row[c.key];
        if (cell instanceof Node) td.append(cell);
        else td.textContent = cell == null || cell === '' ? t('c.common.none') : String(cell);
        if (c.clip) {
          // 长文本截断 + 悬浮完整（title 取纯文本）
          td.classList.add('c-clip');
          const full = cell instanceof Node ? (td.textContent ?? '') : String(cell ?? '');
          if (full && full !== t('c.common.none')) td.title = full;
        }
        tr.append(td);
      }
      if (interactive) {
        tr.tabIndex = 0;
        tr.addEventListener('click', (e) => {
          if (!e.target.closest('button,select,a,input,label')) {
            if (expand) toggleExpand(tr, row);
            else onRowClick(row);
          }
        });
        tr.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.target.closest('button,select,a,input,label')) {
            if (expand) toggleExpand(tr, row);
            else onRowClick(row);
          }
        });
      }
      tbody.append(tr);
    }
  };
  /** 展开行切换（expand 提供时；同页多行可同时展开，重渲染即收起） */
  function toggleExpand(tr, row) {
    const next = tr.nextElementSibling;
    if (next && next.classList.contains('c-flow-row')) {
      next.remove();
      return;
    }
    const content = expand(row);
    if (!content) return;
    const td = el('td', { colspan: String(columns.length), class: 'c-flow-td' });
    td.append(content);
    tr.after(el('tr', { class: 'c-flow-row' }, td));
  }
  api.toggleExpand = toggleExpand;
  api.setRows(rows ?? []); // 构造即渲染初始行（否则总览/Top/配额等直接传 rows 的表全部空白）
  return api;
}

/* ---------- 分页器 ---------- */
export function pagination({ page, pageSize, total, onChange }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const nav = el('nav', { class: 'c-page', 'aria-label': 'pagination' });
  const prev = el('button', { class: 'kt-btn c-page-btn', text: '‹', 'aria-label': t('c.common.prev') });
  prev.disabled = page <= 1;
  prev.addEventListener('click', () => onChange(page - 1));
  const info = el('span', { class: 'c-page-info', text: t('c.common.pageOf', [page, pages, total]) });
  const next = el('button', { class: 'kt-btn c-page-btn', text: '›', 'aria-label': t('c.common.next') });
  next.disabled = page >= pages;
  next.addEventListener('click', () => onChange(page + 1));
  nav.append(prev, info, next);
  return nav;
}

/* ---------- 抽屉（右侧 420px；Esc / 遮罩关闭） ---------- */
export function drawer({ title, onClose }) {
  const scrim = el('div', { class: 'c-scrim' });
  const panel = el('aside', { class: 'c-drawer', role: 'dialog', 'aria-modal': 'true' });
  const head = el('div', { class: 'c-drawer-head' });
  head.append(el('h3', { text: title }));
  const closeBtn = el('button', { class: 'kt-btn ghost c-icon-btn', 'aria-label': t('c.common.close'), text: '✕' });
  head.append(closeBtn);
  const body = el('div', { class: 'c-drawer-body' });
  panel.append(head, body);
  const root = el('div', { class: 'c-overlay' }, scrim, panel);
  const close = () => { root.remove(); document.removeEventListener('keydown', onKey); onClose?.(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  scrim.addEventListener('click', close);
  closeBtn.addEventListener('click', close);
  document.body.append(root);
  return { root, body, close };
}

/* ---------- 模态 / 确认框（mx-dialog 对应物） ---------- */
/**
 * modal({ title, message?, fields?, confirmText?, danger?, onConfirm? }) → Promise<values|false>
 * fields: [{ key, label, type: 'text'|'textarea'|'password'|'select', placeholder?, required?, value?, options? }]
 * select 的 options: [value,label][]；required 未填就地红字；onConfirm(values) 抛错/返回 false 不关闭。
 */
export function modal({ title, message, fields = [], confirmText, danger = false, onConfirm }) {
  return new Promise((resolve) => {
    const scrim = el('div', { class: 'c-scrim' });
    const box = el('div', { class: 'c-modal', role: 'dialog', 'aria-modal': 'true' });
    box.append(el('h3', { class: 'c-modal-title', text: title }));
    if (message) box.append(el('p', { class: 'c-modal-msg', text: message }));
    const inputs = {};
    for (const f of fields) {
      const wrap = el('div', { class: 'kt-field' });
      wrap.append(el('label', { text: f.label, for: 'mf-' + f.key }));
      let input;
      if (f.type === 'textarea') input = el('textarea', { id: 'mf-' + f.key, placeholder: f.placeholder ?? '' });
      else if (f.type === 'select') {
        input = el('select', { id: 'mf-' + f.key, class: 'inp' });
        for (const [v, label] of f.options ?? []) input.append(new Option(label, v, false, v === f.value));
      } else input = el('input', { id: 'mf-' + f.key, type: f.type ?? 'text', placeholder: f.placeholder ?? '' });
      if (f.value != null && f.type !== 'select') input.value = f.value;
      const err = el('p', { class: 'c-field-err', text: '' });
      input.addEventListener('input', () => { err.textContent = ''; wrap.classList.remove('has-err'); });
      input.addEventListener('change', () => { err.textContent = ''; wrap.classList.remove('has-err'); });
      inputs[f.key] = { input, err, wrap, required: f.required === true };
      wrap.append(input, err);
      box.append(wrap);
    }
    const foot = el('div', { class: 'c-modal-foot' });
    const cancelBtn = el('button', { class: 'kt-btn', text: t('c.common.cancel') });
    const okBtn = el('button', { class: 'kt-btn ' + (danger ? 'danger' : 'primary'), text: confirmText ?? t('c.common.confirm') });
    foot.append(cancelBtn, okBtn);
    box.append(foot);
    const root = el('div', { class: 'c-overlay' }, scrim, box);
    document.body.append(root);
    const close = (v) => { root.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(false); };
    document.addEventListener('keydown', onKey);
    scrim.addEventListener('click', () => close(false));
    cancelBtn.addEventListener('click', () => close(false));
    okBtn.addEventListener('click', async () => {
      // 就地校验：required 未填 → 红字 + 不关闭
      let ok = true;
      const values = {};
      for (const [k, it] of Object.entries(inputs)) {
        const v = it.input.value.trim();
        if (it.required && !v) {
          it.err.textContent = t('c.common.needValue');
          it.wrap.classList.add('has-err');
          ok = false;
        }
        values[k] = v;
      }
      if (!ok) return;
      okBtn.disabled = true;
      try {
        const r = onConfirm ? await onConfirm(values) : true;
        if (r === false) { okBtn.disabled = false; return; }
        close(values);
      } catch {
        okBtn.disabled = false;
      }
    });
    const first = Object.values(inputs)[0]?.input;
    if (first) first.focus();
    else okBtn.focus();
  });
}

/* ---------- toast（三态：success/error/info；容器自动建，多个可叠放） ---------- */
function toastBox() {
  let box = document.getElementById('c-toasts');
  if (!box) {
    box = el('div', { id: 'c-toasts', class: 'c-toasts' });
    document.body.append(box);
  }
  return box;
}
export function toast(text, type = 'success') {
  const item = el('div', { class: 'c-toast ' + type, role: 'status', text: String(text) });
  toastBox().append(item);
  setTimeout(() => { item.classList.add('out'); setTimeout(() => item.remove(), 240); }, 2600);
}

/* ---------- 表单字段 / 开关 / 徽标 ---------- */
export function field(label, input, opts = {}) {
  const wrap = el('div', { class: 'kt-field c-field' });
  if (label) wrap.append(el('label', { text: label, for: input.id || '' }));
  wrap.append(input);
  if (opts.hint) wrap.append(el('p', { class: 'hint', text: opts.hint }));
  const err = el('p', { class: 'c-field-err', text: '' });
  wrap.append(err);
  wrap.setErr = (msg) => {
    err.textContent = msg ?? '';
    wrap.classList.toggle('has-err', Boolean(msg));
    input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  };
  return wrap;
}

/** 开关（checkbox 视觉化；label + input[type=checkbox] + 滑块 span，零脚本依赖） */
export function switchEl(checked, onChange, label, desc) {
  const input = el('input', { type: 'checkbox', class: 'c-switch-input' });
  input.checked = !!checked;
  if (onChange) input.addEventListener('change', () => onChange(input.checked));
  const slider = el('span', { class: 'c-switch-slider' });
  const sw = el('label', { class: 'c-switch' }, input, slider);
  const box = el('div', { class: 'c-switch-row' });
  box.append(sw);
  const txt = el('div', { class: 'c-switch-text' });
  if (label) txt.append(el('b', { text: label }));
  if (desc) txt.append(el('span', { class: 'hint', text: desc }));
  if (label || desc) box.append(txt);
  return { root: box, input };
}

export function badge(text, variant = '') {
  return el('span', { class: 'uc-badge ' + variant, text: String(text) });
}

/** 保存按钮 busy 工厂：禁用 + 「保存中…」+ 防重复提交；返回释放函数 */
export function busyBtn(btn, busyText) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyText ?? t('c.common.saving');
  return () => { btn.disabled = false; btn.textContent = old; };
}

/* ---------- 更多菜单（行操作 >2 收纳「⋯」；点击外部关闭） ---------- */
export function moreMenu(items) {
  const btn = el('button', { class: 'kt-btn ghost c-icon-btn', 'aria-label': t('c.common.actions') });
  btn.append(icon('dots', 'c-ico'));
  const menu = el('div', { class: 'c-menu', role: 'menu' });
  for (const it of items) {
    const b = el('button', { class: 'c-menu-item' + (it.danger ? ' danger' : ''), role: 'menuitem', text: it.label });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      close();
      it.onSelect();
    });
    menu.append(b);
  }
  const close = () => { menu.remove(); document.removeEventListener('click', close, true); };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.isConnected) { close(); return; }
    // 动态定位：挂 body 定位到按钮下方（布局定位，非主题样式）
    const r = btn.getBoundingClientRect();
    menu.style.top = r.bottom + 4 + 'px';
    menu.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    document.body.append(menu);
    document.addEventListener('click', close, true);
  });
  return btn;
}

/* ---------- 格式化 ---------- */
/** 相对时间 + 悬浮绝对时间（title） */
export function timeEl(ts) {
  const n = Number(ts);
  const span = el('span', { class: 'c-time' });
  if (!n) {
    span.textContent = t('c.common.none');
    return span;
  }
  const abs = new Date(n);
  span.title = abs.toLocaleString();
  const diff = Date.now() - n;
  if (diff < 0) { span.textContent = abs.toLocaleDateString(); return span; } // 未来时间（到期/过期）：显示日期而非「刚刚」
  if (diff < 60_000) span.textContent = t('c.common.justNow');
  else if (diff < 3_600_000) span.textContent = t('c.common.minAgo', [Math.floor(diff / 60_000)]);
  else if (diff < 86_400_000) span.textContent = t('c.common.hourAgo', [Math.floor(diff / 3_600_000)]);
  else if (diff < 7 * 86_400_000) span.textContent = t('c.common.dayAgo', [Math.floor(diff / 86_400_000)]);
  else span.textContent = abs.toLocaleDateString();
  return span;
}

/** 毫秒 → 人读时长 */
export function uptimeStr(sec) {
  const s = Math.floor(Number(sec) || 0);
  if (s >= 86_400) return (s / 86_400).toFixed(1) + ' ' + t('c.common.days');
  if (s >= 3600) return (s / 3600).toFixed(1) + ' ' + t('c.common.hours');
  if (s >= 60) return Math.floor(s / 60) + ' ' + t('c.common.minutes');
  return s + 's';
}

/** 分 → 元（两位小数去掉多余的 0） */
export function centsToYuan(cents) {
  return String(Math.round(Number(cents) || 0) / 100);
}

/** 数据块级联加载骨架：先骨架，成功换内容，失败换错误态（每数据块独立三态，G4） */
export function block(body, loader) {
  body.replaceChildren(skeleton());
  loader().then((node) => { if (node) body.replaceChildren(node); });
  // loader 内部负责 catch：失败时调 body.replaceChildren(errorState(msg, retry))
  return body;
}
