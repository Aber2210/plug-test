// 订单与订阅（05 §2.3）：统计卡 4 张（R8）+ 状态/渠道/关键词筛选 + 分页表格（R7）+
// 行点击展开流水行 + 手动补单（确认框+备注）与关闭订单（danger 确认）。
// 数据源：R7 GET /api/v2/admin/orders（orders[] 含 email/note，orderView 形状——契约无 gatewayRef/settledAt，
// 流水行只消费实有字段：amountCents/currency/expiresAt/paidAt）；R8 GET /api/v2/admin/subscriptions/stats；
// 动作：POST orders/:id/settle {note}（幂等，响应 {order,already}）、POST orders/:id/close。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, kpiCard, skeleton, errorState, dataTable, pagination, modal, toast, timeEl, moreMenu,
} from '../ui.js';
import { statusBadge, channelName, periodName } from './shared.js';

export const id = 'orders';
export const navKey = 'c.nav.orders';
export const icon = 'orders';

const state = { q: '', status: '', channel: '', page: 1, pageSize: 10 };
let channelsCache = []; // 渠道下拉（公开 /api/v2/plans → paymentChannels）

export async function render(container, ctx) {
  const q = ctx.query ?? {};
  state.q = q.q ?? ''; // 总览最近订单行点击带入订单号筛选（G10）
  state.status = q.status ?? '';
  state.channel = q.channel ?? '';
  state.page = Math.max(1, Number(q.page) || 1);
  state.pageSize = 10;

  /* ---------- A 统计卡（R8） ---------- */
  const statsBody = el('div', { class: 'c-grid-sm' });
  container.append(card(t('c.o.statsTitle'), { body: statsBody }));

  /* ---------- B 筛选栏 + C 表格（同卡） ---------- */
  const search = el('input', { class: 'inp c-grow', type: 'search', placeholder: t('c.o.f.q'), value: state.q });
  const statusSel = el('select', { class: 'inp' });
  const chanSel = el('select', { class: 'inp' });
  const toolbar = el('div', { class: 'c-toolbar' },
    search,
    selWrap(t('c.o.f.status'), statusSel),
    selWrap(t('c.o.f.channel'), chanSel));

  const tbl = dataTable({
    columns: [
      { label: t('c.o.col.orderId'), key: 'id', clip: true },
      { label: t('c.o.col.user'), key: 'email', clip: true },
      { label: t('c.o.col.plan'), render: (o) => `${o.plan ?? '—'} · ${periodName(o.period)}` },
      { label: t('c.o.col.amount'), align: 'num', render: (o) => '¥' + String(o.amount ?? '—') },
      { label: t('c.o.col.channel'), render: (o) => channelName(o.channel) },
      { label: t('c.col.status'), render: (o) => statusBadge(o.status) },
      { label: t('c.col.time'), render: (o) => timeEl(o.createdAt) },
      { label: t('c.o.col.note'), render: (o) => { const s = el('span', { text: o.note || t('c.common.none') }); s.title = o.note ?? ''; return s; } },
      { label: t('c.col.actions'), render: (o) => rowActions(o) },
    ],
    rows: [],
    getRowKey: (o) => o.id,
    emptyText: t('c.o.empty'),
    // 行点击展开流水行（仅消费 orderView 实有字段，CONTRACT §10.5）
    expand: (o) => el('dl', { class: 'c-kv c-flow-kv' },
      el('dt', { text: t('c.o.flow.amountCents') }), el('dd', { text: String(o.amountCents ?? '—') }),
      el('dt', { text: t('c.o.flow.currency') }), el('dd', { text: o.currency ?? '—' }),
      el('dt', { text: t('c.o.flow.paidAt') }), el('dd', {}, o.paidAt > 0 ? timeEl(o.paidAt) : document.createTextNode(t('c.common.none'))),
      el('dt', { text: t('c.o.flow.expiresAt') }), el('dd', {}, o.expiresAt > 0 ? timeEl(o.expiresAt) : document.createTextNode(t('c.common.none')))),
  });
  const pageInfo = el('div', {});
  const listCard = card(t('c.o.listTitle'), { body: toolbar });
  listCard.append(tbl.wrap, pageInfo);
  container.append(listCard);

  // 筛选事件（防抖 300ms）
  let debounce = 0;
  search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { state.q = search.value.trim(); state.page = 1; syncHash(); load(); }, 300);
  });
  statusSel.addEventListener('change', () => { state.status = statusSel.value; state.page = 1; syncHash(); load(); });
  chanSel.addEventListener('change', () => { state.channel = chanSel.value; state.page = 1; syncHash(); load(); });

  fillSelect(statusSel, [['', t('c.common.all')], ['pending', t('c.st.pending')], ['paid', t('c.st.paid')], ['closed', t('c.st.closed')], ['expired', t('c.st.expiredOrder')]], state.status);
  const rPlans = await req('/api/v2/plans');
  channelsCache = rPlans.ok ? (rPlans.json?.paymentChannels ?? []) : [];
  fillSelect(chanSel, [['', t('c.common.all')], ...channelsCache.map((c) => [c, channelName(c)])], state.channel);

  let loadSeq = 0;
  async function load() {
    const my = ++loadSeq;
    statsBody.replaceChildren(skeleton(2, [1, 1, 1, 1]));
    pageInfo.replaceChildren();
    // 表格骨架行
    const tbody = tbl.wrap.querySelector('tbody');
    if (tbody) {
      const td = el('td', { colspan: '9' });
      td.append(skeleton(6));
      tbody.replaceChildren(el('tr', {}, td));
    }
    const [rs, ro] = await Promise.allSettled([
      req('/api/v2/admin/subscriptions/stats'),
      req('/api/v2/admin/orders?' + params()),
    ]);
    if (my !== loadSeq) return;
    // A 统计卡
    if (rs.status === 'fulfilled' && rs.value.ok && rs.value.json) paintStats(rs.value.json);
    else statsBody.replaceChildren(errorState(rs.status === 'fulfilled' ? failMsg(rs.value) : String(rs.reason), load));
    // C 表格
    if (ro.status === 'fulfilled' && ro.value.ok && ro.value.json) {
      const j = ro.value.json;
      tbl.setRows(j.orders ?? []);
      pageInfo.replaceChildren(pagination({
        page: j.page ?? 1, pageSize: j.pageSize ?? 10, total: j.total ?? 0,
        onChange: (p) => { state.page = p; syncHash(); load(); },
      }));
    } else {
      tbl.setRows([]);
      pageInfo.replaceChildren(errorState(ro.status === 'fulfilled' ? failMsg(ro.value) : String(ro.reason), load));
    }
  }

  function paintStats(j) {
    const o = j.orders ?? {};
    const s = j.subs ?? {};
    const byPlan = Object.entries(s.byPlan ?? {}).map(([k, v]) => `${k}×${v}`).join(' · ');
    statsBody.replaceChildren(
      kpiCard({ label: t('c.o.stats.today'), value: String(o.today ?? 0), icon: 'orders' }),
      kpiCard({ label: t('c.o.stats.income'), value: '¥' + String(Math.round(o.paidCentsToday ?? 0) / 100), icon: 'orders' }),
      kpiCard({ label: t('c.o.stats.pending'), value: String(o.pending ?? 0), tone: (o.pending ?? 0) > 0 ? 'warn' : '', icon: 'orders' }),
      kpiCard({ label: t('c.o.stats.subs'), value: String(s.activeTotal ?? 0), sub: byPlan ? t('c.o.stats.byPlan') + ': ' + byPlan : '', icon: 'users' }),
    );
  }

  /* ---------- 行操作：pending 可补单/关闭（G15）；paid 可登记退款（仅 admin） ---------- */
  function rowActions(o) {
    const isAdmin = (ctx.me?.role ?? 'user') === 'admin';
    if (o.status === 'paid') {
      if (!isAdmin) return el('span', { class: 'hint', text: '—' });   // 运维只读
      return moreMenu([{ label: t('c.o.refund'), danger: true, onSelect: () => actRefund(o) }]);
    }
    if (o.status !== 'pending') return el('span', { class: 'hint', text: '—' });
    return moreMenu([
      { label: t('c.o.settle'), onSelect: () => actSettle(o) },
      { label: t('c.o.close'), danger: true, onSelect: () => actClose(o) },
    ]);
  }

  // 退款登记（不调用支付网关；资金退回需在渠道后台执行）
  async function actRefund(o) {
    const vals = await modal({
      title: t('c.o.refundTitle'),
      message: t('c.o.refundConfirm', [o.id]),
      confirmText: t('c.o.refund'),
      fields: [{ key: 'reason', label: t('c.o.refundReason'), type: 'text', placeholder: t('c.o.refundReasonPh') }],
    });
    if (!vals) return;
    const r = await req('/api/v2/admin/orders/' + encodeURIComponent(o.id) + '/refund', { method: 'POST', body: { reason: vals.reason } });
    if (r.ok) { toast(t('c.common.saved')); await load(); }
    else toast(failMsg(r), 'error');
  }

  async function actSettle(o) {
    const vals = await modal({
      title: t('c.o.settleTitle'),
      message: t('c.o.settleConfirm', [o.id]),
      confirmText: t('c.o.settle'),
      fields: [{ key: 'note', label: t('c.o.settleNote'), type: 'text', placeholder: t('c.o.settleNotePh') }],
    });
    if (!vals) return;
    const r = await req(`/api/v2/admin/orders/${encodeURIComponent(o.id)}/settle`, { method: 'POST', body: { note: vals.note } });
    if (r.ok) {
      // 幂等回显（G17）：already=true → 提示已支付且 periodEnd 未变
      if (r.json?.already) toast(t('c.o.settleAlready'), 'info');
      else toast(t('c.common.saved'));
      await load(); // 行 + 统计卡局部刷新（G16）
    } else toast(failMsg(r), 'error');
  }

  async function actClose(o) {
    const vals = await modal({
      title: t('c.o.close'),
      message: t('c.o.closeConfirm', [o.id]),
      confirmText: t('c.o.close'),
      danger: true,
    });
    if (!vals) return;
    const r = await req(`/api/v2/admin/orders/${encodeURIComponent(o.id)}/close`, { method: 'POST', body: {} });
    if (r.ok) { toast(t('c.common.saved')); await load(); }
    else toast(failMsg(r), 'error');
  }

  await load();
}

/* ---------- 工具 ---------- */
function params() {
  return new URLSearchParams({
    page: String(state.page), pageSize: String(state.pageSize),
    status: state.status, channel: state.channel, q: state.q,
  }).toString();
}

function selWrap(label, sel) {
  const w = el('label', { class: 'kt-field c-sel' });
  w.append(el('span', { class: 'c-sel-label', text: label }), sel);
  return w;
}

function fillSelect(sel, pairs, current) {
  for (const [v, label] of pairs) sel.append(new Option(label, v, false, v === current));
  if (current) sel.value = current;
}

function syncHash() {
  const p = new URLSearchParams();
  if (state.q) p.set('q', state.q);
  if (state.status) p.set('status', state.status);
  if (state.channel) p.set('channel', state.channel);
  if (state.page > 1) p.set('page', String(state.page));
  const qs = p.toString();
  const target = '#/orders' + (qs ? '?' + qs : '');
  if (location.hash !== target) history.replaceState(null, '', target);
}
