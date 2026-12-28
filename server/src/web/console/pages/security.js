// 安全与审计（05 §2.7）：A 审计筛选栏（动作下拉全量审计动作/操作者/IP/日期范围）+ 分页表（只读）+
// B 会话策略只读卡 + C 限流阈值只读卡 + D 运行环境只读卡（05 §3 表 #3-#8/#21 的展示位）。
// 数据源：R10 GET /api/v2/admin/audit（action/actor/ip/from/to/page/pageSize；YYYY-MM-DD 本地时区，to 含当日）
// + R1 metrics/overview（runtime：sessionDays/otpCooldownSec/globalRateLimitMax/webOrigins/…）。
// 限流阈值除全局（env 可调）外为代码常量（来源 CONTRACT §2.3，表格硬编码展示）。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, skeleton, errorState, dataTable, pagination, timeEl,
} from '../ui.js';
import { AUDIT_ACTIONS } from '../../shared/audit-actions.js';

export const id = 'security';
export const navKey = 'c.nav.security';
export const icon = 'security';

/** 审计动作枚举（单一来源 shared/audit-actions.js，含 order.refund / pay.notify / mode.change 等全部写入动作） */
const ACTIONS = AUDIT_ACTIONS;

const state = { action: '', actor: '', ip: '', from: '', to: '', page: 1, pageSize: 20 };

export async function render(container, ctx) {
  const q = ctx.query ?? {};
  state.action = q.action ?? '';
  state.actor = q.actor ?? '';
  state.ip = q.ip ?? '';
  state.from = q.from ?? '';
  state.to = q.to ?? '';
  state.page = Math.max(1, Number(q.page) || 1);
  state.pageSize = 20;

  /* ---------- A 审计（筛选 + 表 + 分页） ---------- */
  const search = el('input', { class: 'inp c-grow', type: 'search', placeholder: t('c.s.f.actor'), value: state.actor });
  const ipInp = el('input', { class: 'inp', type: 'text', placeholder: t('c.s.f.ip'), value: state.ip, autocomplete: 'off' });
  const actionSel = el('select', { class: 'inp' });
  const fromInp = el('input', { class: 'inp', type: 'date', value: state.from });
  const toInp = el('input', { class: 'inp', type: 'date', value: state.to });
  const toolbar = el('div', { class: 'c-toolbar' },
    search,
    selWrap(t('c.s.f.action'), actionSel),
    ipInp,
    selWrap(t('c.s.f.from'), fromInp),
    selWrap(t('c.s.f.to'), toInp));

  const tbl = dataTable({
    columns: [
      { label: t('c.col.time'), render: (g) => timeEl(g.at) },
      { label: t('c.col.action'), render: (g) => el('code', { class: 'cell-mono', title: g.action, text: g.action }) },
      { label: t('c.col.actor'), key: 'actor', clip: true },
      { label: t('c.col.target'), key: 'target', clip: true },
      { label: t('c.col.detail'), render: (g) => { const s = el('span', { text: g.detail || t('c.common.none') }); s.title = g.detail ?? ''; return s; } },
      { label: t('c.col.ip'), key: 'ip' },
    ],
    rows: [],
    getRowKey: (g) => g.id,
    emptyText: t('c.s.empty'),
  });
  const pageInfo = el('div', {});
  const auditCard = card(t('c.s.audit'), { body: toolbar });
  // R1-visual #4（骨架时序）：首帧先渲染纯骨架占位（tableSlot），数据到达后才挂入真实表格——
  // 消除「空白滚动框」首帧（空表容器先于骨架可见导致布局跳动）；后续翻页在表内做 tbody 骨架。
  const tableSlot = el('div', {});
  tableSlot.append(skeleton(6));
  auditCard.append(tableSlot, pageInfo);
  container.append(auditCard);

  // 筛选即查（输入防抖 300ms；动作/日期即时）
  let debounce = 0;
  search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { state.actor = search.value.trim(); state.page = 1; syncHash(); load(); }, 300);
  });
  ipInp.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { state.ip = ipInp.value.trim(); state.page = 1; syncHash(); load(); }, 300);
  });
  actionSel.addEventListener('change', () => { state.action = actionSel.value; state.page = 1; syncHash(); load(); });
  fromInp.addEventListener('change', () => { state.from = fromInp.value; state.page = 1; syncHash(); load(); });
  toInp.addEventListener('change', () => { state.to = toInp.value; state.page = 1; syncHash(); load(); });

  fillSelect(actionSel, [['', t('c.common.all') + ' · ' + t('c.s.f.action')],
    ...ACTIONS.map((a) => [a, actLabel(a) + ' (' + a + ')'])], state.action);

  let loadSeq = 0;
  let tableMounted = false; // 真实表格是否已挂入（首帧骨架 → 首次数据挂表 → 之后表内刷新）
  async function load() {
    const my = ++loadSeq;
    pageInfo.replaceChildren();
    // 表已挂入时：翻页/筛选在 tbody 内做骨架（可见的加载占位）；首帧由 tableSlot 骨架承担
    if (tableMounted) {
      const tbody = tbl.wrap.querySelector('tbody');
      if (tbody) {
        const td = el('td', { colspan: '6' });
        td.append(skeleton(6));
        tbody.replaceChildren(el('tr', {}, td));
      }
    }
    const r = await req('/api/v2/admin/audit?' + params());
    if (my !== loadSeq) return;
    if (r.status === 401) return;
    if (!r.ok || !r.json) {
      tableSlot.replaceChildren(errorState(failMsg(r), load));
      tableMounted = false;
      return;
    }
    const j = r.json;
    if (!tableMounted) {
      tableSlot.replaceChildren(tbl.wrap); // 首次数据到达才挂表：无数据期不出现空白滚动框
      tableMounted = true;
    }
    tbl.setRows(j.logs ?? []);
    pageInfo.replaceChildren(pagination({
      page: j.page ?? 1, pageSize: j.pageSize ?? 20, total: j.total ?? 0,
      onChange: (p) => { state.page = p; syncHash(); load(); },
    }));
  }

  /* ---------- B/C/D 只读卡（R1 runtime；限流常量注释来源 CONTRACT §2.3） ---------- */
  const policyBody = el('div', {});
  const limitBody = el('div', {});
  const envBody = el('div', {});
  container.append(
    card(t('c.s.policy'), { body: policyBody }),
    card(t('c.s.limit'), { hint: t('c.s.limitHint'), body: limitBody }),
    card(t('c.s.env'), { body: envBody }),
  );

  const rr = await req('/api/v2/admin/metrics/overview');
  if (rr.status === 401) return;
  if (!rr.ok || !rr.json) {
    for (const b of [policyBody, limitBody, envBody]) b.replaceChildren(errorState(failMsg(rr), () => render(container)));
    return;
  }
  const rt = rr.json.runtime ?? {};

  // 会话策略（05 §3 表 #21；sessionDays 与 better-auth 同源）
  policyBody.replaceChildren(kvList(
    t('c.s.policy.slide', [String(rt.sessionDays ?? 30)]),
    t('c.s.policy.rotate'),
    t('c.s.policy.resetAll'),
    t('c.s.policy.instant'),
    t('c.s.policy.otp', [String(rt.otpCooldownSec ?? 60)]),
  ));

  // 限流阈值（全局 env 可调；其余代码常量——CONTRACT §2.3）
  limitBody.replaceChildren(kvList(
    t('c.s.limit.global', [String(rt.globalRateLimitMax ?? 300)]),
    t('c.s.limit.login'),
    t('c.s.limit.register'),
    t('c.s.limit.otp'),
    t('c.s.limit.ai'),
  ));

  // 运行环境（05 §3 表 #3-#8：只读展示；AUTH_SECRET 只显形态，绝不回显）
  envBody.replaceChildren(el('dl', { class: 'c-kv' },
    el('dt', { text: t('c.s.env.origins') }), el('dd', { text: (rt.webOrigins ?? []).join(', ') || t('c.common.none') }),
    el('dt', { text: t('c.s.env.extensions') }), el('dd', { text: (rt.extensionIds ?? []).join(', ') || t('c.common.none') }),
    el('dt', { text: t('c.s.env.baseUrl') }), el('dd', { text: rt.baseUrl || t('c.common.none') }),
    el('dt', { text: t('c.s.env.secret') }), el('dd', {}, el('span', { class: 'uc-badge ' + (rt.authSecretConfigured ? 'ok' : 'off'), text: rt.authSecretConfigured ? t('c.s.env.secretOk') : t('c.s.env.secretNo') })),
    el('dt', { text: t('c.s.env.admin') }), el('dd', { text: rt.adminBootstrapEmail || t('c.common.none') }),
    el('dt', { text: t('c.s.env.syncMax') }), el('dd', { text: fmtBytes(rt.syncMaxBytes) }),
    el('dt', { text: t('c.s.env.retention') }), el('dd', { text: (rt.syncRetentionDays ?? '—') + ' ' + t('c.common.days') }),
  ));

  await load();
}

/* ---------- 工具 ---------- */
function actLabel(code) {
  const key = 'c.s.act.' + code;
  const label = t(key);
  return label === key ? code : label; // 未收录枚举回退原码
}

function kvList(...texts) {
  const list = el('ul', { class: 'c-policy-list' });
  for (const text of texts) list.append(el('li', { text }));
  return list;
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1_048_576) return (b / 1_048_576).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return b + ' B';
}

function params() {
  return new URLSearchParams({
    page: String(state.page), pageSize: String(state.pageSize),
    action: state.action, actor: state.actor, ip: state.ip, from: state.from, to: state.to,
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
  if (state.action) p.set('action', state.action);
  if (state.actor) p.set('actor', state.actor);
  if (state.ip) p.set('ip', state.ip);
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  if (state.page > 1) p.set('page', String(state.page));
  const qs = p.toString();
  const target = '#/security' + (qs ? '?' + qs : '');
  if (location.hash !== target) history.replaceState(null, '', target);
}
