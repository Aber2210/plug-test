// 用户管理（05 §2.2）：搜索（防抖 300ms）+ 角色/状态/方案筛选 + 分页表格；
// 行点击 → 右侧抽屉（资料/订阅/设备会话）；行尾「⋯」收纳运营动作
//（停用[必填原因]/启用/改档/吊销全部会话——全部确认框 + 结果反馈 + 局部刷新）。
// 数据源：R4 GET /api/v2/admin/users、R5 GET /api/v2/admin/users/:id（含 subscription/sessions）；
// 动作：POST users/:id/{ban,unban,plan,revoke-sessions}（CONTRACT §10.3/§10.4/§10.11）。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, skeleton, errorState, dataTable, pagination, drawer, modal, toast,
  badge, timeEl, moreMenu,
} from '../ui.js';
import { statusBadge, roleBadge } from './shared.js';

export const id = 'users';
export const navKey = 'c.nav.users';
export const icon = 'users';

/** 页级筛选状态（hash query 初始化；变更写回 hash 保持深链） */
const state = { q: '', role: '', status: '', plan: '', page: 1, pageSize: 20 };
let plansCache = {}; // 方案键缓存（公开 GET /api/v2/plans → {plans:{free:{name,…},…}}）

export async function render(container, ctx) {
  // hash query 恢复（#/users?q=..&role=..&page=..）
  const q = ctx.query ?? {};
  state.q = q.q ?? '';
  state.role = q.role ?? '';
  state.status = q.status ?? '';
  state.plan = q.plan ?? '';
  state.page = Math.max(1, Number(q.page) || 1);
  state.pageSize = 20;

  /* ---------- 筛选栏 ---------- */
  const search = el('input', { class: 'inp c-grow', type: 'search', placeholder: t('c.u.search'), value: state.q });
  const roleSel = el('select', { class: 'inp' });
  const statusSel = el('select', { class: 'inp' });
  const planSel = el('select', { class: 'inp' });
  const toolbar = el('div', { class: 'c-toolbar' },
    search,
    wrapSel(t('c.u.f.role'), roleSel),
    wrapSel(t('c.u.f.status'), statusSel),
    wrapSel(t('c.u.f.plan'), planSel));
  container.append(card(t('c.u.title'), { body: toolbar }));

  const listBody = el('div', {});
  container.append(listBody);

  // 搜索防抖 300ms（G11：q 变更带 q&page 重查）
  let debounce = 0;
  search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { state.q = search.value.trim(); state.page = 1; syncHash(); load(); }, 300);
  });
  roleSel.addEventListener('change', () => { state.role = roleSel.value; state.page = 1; syncHash(); load(); });
  statusSel.addEventListener('change', () => { state.status = statusSel.value; state.page = 1; syncHash(); load(); });
  planSel.addEventListener('change', () => { state.plan = planSel.value; state.page = 1; syncHash(); load(); });

  fillSelect(roleSel, [['', t('c.common.all')], ['user', t('c.role.user')], ['pending', t('c.role.pending')], ['ops', t('c.role.ops')], ['admin', t('c.role.admin')]], state.role);
  fillSelect(statusSel, [['', t('c.common.all')], ['active', t('c.st.active')], ['banned', t('c.st.banned')], ['expired', t('c.st.expired')]], state.status);

  // 方案下拉（公开端点；失败不阻塞页面——下拉仅「全部」）
  const rPlans = await req('/api/v2/plans');
  plansCache = rPlans.ok ? (rPlans.json?.plans ?? {}) : {};
  fillSelect(planSel, [['', t('c.common.all')], ...Object.keys(plansCache).map((k) => [k, plansCache[k]?.name ?? k])], state.plan);

  /* ---------- 表格 ---------- */
  const tbl = dataTable({
    columns: [
      { label: t('c.col.email'), key: 'email', clip: true },
      { label: t('c.col.role'), render: (u) => roleBadge(u.role) },
      { label: t('c.col.plan'), key: 'plan' },
      { label: t('c.col.status'), render: (u) => statusBadge(u.status) },
      { label: t('c.col.createdAt'), render: (u) => timeEl(u.createdAt) },
      { label: t('c.col.aiToday'), align: 'num', render: (u) => t('c.u.quota', [u.aiToday ?? 0, u.aiQuota ?? 0]) },
      { label: t('c.col.actions'), render: (u) => rowActions(u) },
    ],
    rows: [],
    getRowKey: (u) => u.id,
    onRowClick: (u) => openDrawer(u.id),
    emptyText: t('c.u.empty'),
  });
  const pageInfo = el('div', {});
  listBody.append(tbl.wrap, pageInfo);

  let loadSeq = 0;
  async function load() {
    const my = ++loadSeq;
    pageInfo.replaceChildren();
    listBody.replaceChildren(skeleton(6), pageInfo);
    const params = new URLSearchParams({
      page: String(state.page), pageSize: String(state.pageSize),
      q: state.q, role: state.role, status: state.status, plan: state.plan,
    });
    const r = await req('/api/v2/admin/users?' + params.toString());
    if (my !== loadSeq) return;
    if (r.status === 401) return; // api.js 已统一跳登录
    if (!r.ok || !r.json) {
      listBody.replaceChildren(errorState(failMsg(r, t('c.u.loadFail')), load));
      return;
    }
    const j = r.json;
    listBody.replaceChildren(tbl.wrap, pageInfo);
    tbl.setRows(j.users ?? []);
    pageInfo.replaceChildren(pagination({
      page: j.page ?? 1, pageSize: j.pageSize ?? 20, total: j.total ?? 0,
      onChange: (p) => { state.page = p; syncHash(); load(); },
    }));
  }

  /** 动作后局部刷新：重查当前页 + 抽屉开着时同步刷新（不整页重拉，05 §5.7） */
  async function refresh(uid) {
    await load();
    if (drawerUid === uid) openDrawer(uid);
  }

  /* ---------- 行尾「⋯」菜单（05 §5.3：>2 个操作收纳） ---------- */
  function rowActions(u) {
    // 运维只读：仅保留「详情」，写操作仅 admin 可见（接口侧也已 requireAdmin）
    if ((ctx.me?.role ?? 'user') !== 'admin') {
      return moreMenu([{ label: t('c.u.detail'), onSelect: () => openDrawer(u.id) }]);
    }
    return moreMenu([
      { label: t('c.u.detail'), onSelect: () => openDrawer(u.id) },
      { label: t('c.u.role'), onSelect: () => actRole(u) },
      u.banned
        ? { label: t('c.u.unban'), onSelect: () => actUnban(u) }
        : { label: t('c.u.ban'), danger: true, onSelect: () => actBan(u) },
      { label: t('c.u.plan'), onSelect: () => actPlan(u) },
      { label: t('c.u.revoke'), danger: true, onSelect: () => actRevoke(u) },
    ]);
  }

  // 角色设置（2026-11-28）：user / ops / admin / pending（待审批打回）
  async function actRole(u) {
    const vals = await modal({
      title: t('c.u.roleTitle'),
      message: t('c.u.roleConfirm', [u.email, u.role ?? 'user']),
      confirmText: t('c.common.confirm'),
      fields: [{
        key: 'role', label: t('c.u.role'), type: 'select', value: u.role ?? 'user',
        options: [['user', t('c.role.user')], ['ops', t('c.role.ops')], ['admin', t('c.role.admin')], ['pending', t('c.role.pending')]],
      }],
    });
    if (!vals) return;
    const r = await req('/api/v2/admin/users/' + encodeURIComponent(u.id) + '/role', { method: 'POST', body: { role: vals.role } });
    if (r.ok) { toast(t('c.common.saved')); await refresh(u.id); }
    else toast(failMsg(r), 'error');
  }

  async function actBan(u) {
    // 停用：确认框内必填原因（G12：填原因 → 确认 → 下一请求 403 + SSE 断 + 审计落库）
    const vals = await modal({
      title: t('c.u.banTitle'),
      message: t('c.u.banConfirm', [u.email]),
      confirmText: t('c.u.ban'),
      danger: true,
      fields: [{ key: 'reason', label: t('c.u.banReason'), type: 'textarea', placeholder: t('c.u.banReasonPh'), required: true }],
    });
    if (!vals) return;
    const r = await req(`/api/v2/admin/users/${encodeURIComponent(u.id)}/ban`, { method: 'POST', body: { reason: vals.reason } });
    if (r.ok) { toast(t('c.common.saved')); await refresh(u.id); }
    else toast(failMsg(r), 'error');
  }

  async function actUnban(u) {
    const vals = await modal({ title: t('c.u.unban'), message: t('c.u.unbanConfirm', [u.email]), confirmText: t('c.u.unban') });
    if (!vals) return;
    const r = await req(`/api/v2/admin/users/${encodeURIComponent(u.id)}/unban`, { method: 'POST', body: {} });
    if (r.ok) { toast(t('c.common.saved')); await refresh(u.id); }
    else toast(failMsg(r), 'error');
  }

  async function actPlan(u) {
    const vals = await modal({
      title: t('c.u.planTitle'),
      message: t('c.u.planConfirm', [u.email, plansCache[u.plan]?.name ?? u.plan]),
      confirmText: t('c.common.confirm'),
      fields: [{
        key: 'plan', label: t('c.col.plan'), type: 'select', value: u.plan,
        options: Object.keys(plansCache).map((k) => [k, (plansCache[k]?.name ?? k) + ' (' + k + ')']),
      }],
    });
    if (!vals) return;
    const r = await req(`/api/v2/admin/users/${encodeURIComponent(u.id)}/plan`, { method: 'POST', body: { plan: vals.plan } });
    if (r.ok) { toast(t('c.common.saved')); await refresh(u.id); }
    else toast(failMsg(r), 'error');
  }

  async function actRevoke(u) {
    const vals = await modal({
      title: t('c.u.revoke'),
      message: t('c.u.revokeConfirm', [u.email, u.sessionCount ?? '…']),
      confirmText: t('c.u.revoke'),
      danger: true,
    });
    if (!vals) return;
    const r = await req(`/api/v2/admin/users/${encodeURIComponent(u.id)}/revoke-sessions`, { method: 'POST', body: {} });
    if (r.ok) {
      toast(t('c.u.revokeDone', [String(r.json?.revoked ?? 0)])); // G14：revoked 数提示
      await refresh(u.id);
    } else toast(failMsg(r), 'error');
  }

  /* ---------- 详情抽屉（R5：user + subscription + sessions，右侧 420px） ---------- */
  let drawerUid = null;
  let currentDrawer = null; // 单例：刷新（动作后）先关旧抽屉再开新的，避免叠加
  async function openDrawer(uid) {
    if (currentDrawer) {
      const old = currentDrawer;
      currentDrawer = null;
      drawerUid = null;
      old.close();
    }
    drawerUid = uid;
    const dw = drawer({
      title: t('c.u.detail'),
      onClose: () => {
        if (currentDrawer === dw) currentDrawer = null;
        if (drawerUid === uid) drawerUid = null;
      },
    });
    currentDrawer = dw;
    dw.body.replaceChildren(skeleton(5));
    const r = await req('/api/v2/admin/users/' + encodeURIComponent(uid));
    if (r.status === 401) return;
    if (!r.ok || !r.json) {
      dw.body.replaceChildren(errorState(failMsg(r), () => openDrawer(uid)));
      return;
    }
    paintDrawer(dw, r.json);
  }

  function paintDrawer(dw, j) {
    const u = j.user ?? {};
    const sub = j.subscription;
    const sessions = j.sessions ?? [];
    u.sessionCount = sessions.length; // 供确认框显示预计吊销数
    dw.body.replaceChildren();

    // 资料段
    const profile = el('div', { class: 'c-drawer-sec' },
      el('h4', { text: t('c.u.drawer.profile') }),
      el('dl', { class: 'c-kv' },
        el('dt', { text: t('c.u.drawer.id') }), el('dd', { class: 'cell-mono', text: u.id ?? '—' }),
        el('dt', { text: t('c.col.email') }), el('dd', { text: u.email ?? '—' }),
        el('dt', { text: t('c.u.drawer.name') }), el('dd', { text: u.name || t('c.common.none') }),
        el('dt', { text: t('c.col.role') }), el('dd', {}, roleBadge(u.role)),
        el('dt', { text: t('c.col.status') }), el('dd', { class: 'c-kv-wide' }, statusBadge(u.status),
          u.banned && u.banReason ? el('span', { class: 'hint', text: t('c.u.drawer.banReason') + ': ' + u.banReason }) : null),
        el('dt', { text: t('c.u.drawer.emailVerified') }), el('dd', {}, badge(u.emailVerified ? t('c.u.drawer.verified') : t('c.u.drawer.unverified'), u.emailVerified ? 'ok' : 'warn')),
        el('dt', { text: t('c.u.drawer.createdAt') }), el('dd', {}, timeEl(u.createdAt)),
        el('dt', { text: t('c.col.aiToday') }), el('dd', { text: t('c.u.quota', [u.aiToday ?? 0, u.aiQuota ?? 0]) })));
    dw.body.append(profile);

    // 订阅段（G13：改档后本段即时更新——refresh() 重开抽屉）
    const subSec = el('div', { class: 'c-drawer-sec' }, el('h4', { text: t('c.u.drawer.sub') }));
    if (sub) {
      subSec.append(el('dl', { class: 'c-kv' },
        el('dt', { text: t('c.col.plan') }), el('dd', { text: (plansCache[sub.plan]?.name ?? sub.plan) + ' (' + sub.plan + ')' }),
        el('dt', { text: t('c.u.drawer.periodEnd') }), el('dd', {}, sub.periodEnd > 0 ? timeEl(sub.periodEnd) : document.createTextNode(t('c.common.none'))),
        el('dt', { text: t('c.u.drawer.updatedAt') }), el('dd', {}, timeEl(sub.updatedAt))));
    } else {
      subSec.append(el('p', { class: 'hint', text: t('c.u.drawer.noSub') }));
    }
    dw.body.append(subSec);

    // 权益与用量段（改造 A，2026-11：R5 响应 user.entitlements + user.usage 一次拿全，抽屉直渲染）
    const fmtB = (b) => {
      if (!Number.isFinite(b)) return '0 B';
      if (b >= 1_073_741_824) return (b / 1_073_741_824).toFixed(2) + ' GB';
      if (b >= 1_048_576) return (b / 1_048_576).toFixed(1) + ' MB';
      if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
      return String(b) + ' B';
    };
    const ent = u.entitlements ?? {};
    const usg = u.usage ?? {};
    if (ent.aiSummariesDaily !== undefined) {
      const entSec = el('div', { class: 'c-drawer-sec' }, el('h4', { text: t('c.u.drawer.entitlements') }));
      entSec.append(el('dl', { class: 'c-kv' },
        el('dt', { text: t('c.u.drawer.entLine', [
          usg.aiUsedToday ?? 0, ent.aiSummariesDaily ?? 0,
          usg.devicesActive ?? 0, ent.devices ?? 0,
          fmtB(usg.bytesUsed ?? 0), fmtB(ent.capacityBytes ?? 0),
        ]) }),
        el('dd', {}, badge((ent.syncTabs ? 'tabs' : '—') + ' / ' + (ent.syncReadlater ? 'readlater' : '—'), ent.syncTabs || ent.syncReadlater ? 'ok' : 'warn'))));
      dw.body.append(entSec);
    }

    // 设备会话段（R6 形状；token 不回显；单条吊销无服务端端点——入口为「吊销全部」）
    const sessSec = el('div', { class: 'c-drawer-sec' }, el('h4', { text: `${t('c.u.drawer.sessions')} (${sessions.length})` }));
    if (!sessions.length) {
      sessSec.append(el('p', { class: 'hint', text: t('c.u.drawer.noSessions') }));
    } else {
      for (const s of sessions) {
        sessSec.append(el('div', { class: 'c-sess' },
          el('div', { class: 'c-sess-main' },
            el('span', { class: 'cell-mono', text: s.ipAddress || '—' }),
            el('span', { class: 'c-sess-ua', title: s.userAgent ?? '', text: s.userAgent || '—' }),
            el('span', { class: 'c-sess-meta' }, timeEl(s.createdAt), ' → ', timeEl(s.expiresAt)))));
      }
    }
    dw.body.append(sessSec);

    // 动作区（抽屉内等价操作集）
    const acts = el('div', { class: 'c-form-actions' });
    const planBtn = el('button', { class: 'kt-btn', text: t('c.u.plan') });
    planBtn.addEventListener('click', () => actPlan(u));
    const revokeBtn = el('button', { class: 'kt-btn danger', text: t('c.u.revoke') + (sessions.length ? ` (${sessions.length})` : '') });
    revokeBtn.addEventListener('click', () => actRevoke(u));
    acts.append(planBtn, revokeBtn);
    if (u.banned) {
      const unbanBtn = el('button', { class: 'kt-btn', text: t('c.u.unban') });
      unbanBtn.addEventListener('click', () => actUnban(u));
      acts.append(unbanBtn);
    } else {
      const banBtn = el('button', { class: 'kt-btn danger', text: t('c.u.ban') });
      banBtn.addEventListener('click', () => actBan(u));
      acts.append(banBtn);
    }
    dw.body.append(acts);
  }

  await load();
}

/* ---------- 下拉工具 ---------- */
function wrapSel(label, sel) {
  const w = el('label', { class: 'kt-field c-sel' });
  w.append(el('span', { class: 'c-sel-label', text: label }), sel);
  return w;
}

function fillSelect(sel, pairs, current) {
  for (const [v, label] of pairs) sel.append(new Option(label, v, false, v === current));
  if (current) sel.value = current;
}

/** 筛选变更写回 hash（#/users?q=..&page=..；replaceState 不触发 hashchange，避免重复渲染） */
function syncHash() {
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.role) params.set('role', state.role);
  if (state.status) params.set('status', state.status);
  if (state.plan) params.set('plan', state.plan);
  if (state.page > 1) params.set('page', String(state.page));
  const qs = params.toString();
  const target = '#/users' + (qs ? '?' + qs : '');
  if (location.hash !== target) history.replaceState(null, '', target);
}
