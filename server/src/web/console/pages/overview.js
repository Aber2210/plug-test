// 总览仪表盘（05 §2.1）：A 健康卡网格 / B AI 用量（今日大数字 + 14 日柱状图）/
// C 计数卡 / D 最近订单表（≤10）/ E 最近审计流（≤10，可跳安全页）。
// 数据源：R1 GET /api/v2/admin/metrics/overview + R2 GET /api/v2/admin/metrics/ai-usage?days=14。
// 单趟并行拉取（R1+R2 各一次），四个分区独立三态（骨架/空/错误+重试，G4）；卡片点击跳对应页。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, kpiCard, skeleton, errorState, emptyState, dataTable, timeEl, uptimeStr, centsToYuan,
} from '../ui.js';
import { barChart } from '../charts.js';
import { statusBadge } from './shared.js';

export const id = 'overview';
export const navKey = 'c.nav.overview';
export const icon = 'overview';

export async function render(container, ctx) {
  // 分区容器（先全部骨架，R1 到达后逐区填充；任一区失败只影响该区）
  const healthBody = el('div', { class: 'c-grid' });
  const usageBody = el('div', {});
  const counterBody = el('div', { class: 'c-grid-sm' });
  const ordersBody = el('div', {});
  const auditBody = el('div', {});
  // R1-visual #1：最近审计独立成卡（不再嵌在最近订单卡内——消除卡中卡，回归页面网格）
  const auditCard = card(t('c.ov.recentAudit'), {
    extra: el('a', { class: 'hint', href: '#/security', text: t('c.ov.viewAll') + ' →' }),
    body: auditBody,
  });

  container.append(
    card(t('c.ov.health'), { body: healthBody }),
    card(t('c.ov.usage'), { body: usageBody }),
    card(t('c.ov.counters'), { body: counterBody }),
    card(t('c.ov.recentOrders'), {
      extra: el('a', { class: 'hint', href: '#/orders', text: t('c.ov.viewAll') + ' →' }),
      body: ordersBody,
    }),
    auditCard,
  );

  let seq = 0; // 防过期渲染（快速切页后旧响应不回写）
  async function load() {
    const my = ++seq;
    healthBody.replaceChildren(skeleton(3, [1, 1, 1, 1]));
    usageBody.replaceChildren(skeleton(4, [1, 1, 1, 1, 1, 1, 1]));
    counterBody.replaceChildren(skeleton(2, [1, 1, 1, 1]));
    ordersBody.replaceChildren(skeleton(4, [2, 2, 1, 1, 1.2]));
    auditBody.replaceChildren(skeleton(4, [2, 2, 1.2, 1, 1]));
    // R1 + R2 并行；单边失败只让对应分区进错误态
    const [r1, r2] = await Promise.allSettled([
      req('/api/v2/admin/metrics/overview'),
      req('/api/v2/admin/metrics/ai-usage?days=14'),
    ]);
    if (my !== seq) return; // 已有更新的加载
    // A 健康卡
    if (r1.status === 'fulfilled' && r1.value.ok && r1.value.json) paintHealth(r1.value.json);
    else healthBody.replaceChildren(errorState(r1.status === 'fulfilled' ? failMsg(r1.value) : String(r1.reason), load));
    // B AI 用量
    if (r2.status === 'fulfilled' && r2.value.ok && r2.value.json) paintUsage(r2.value.json);
    else usageBody.replaceChildren(errorState(r2.status === 'fulfilled' ? failMsg(r2.value) : String(r2.reason), load));
    // C + D/E 依赖 R1
    if (r1.status === 'fulfilled' && r1.value.ok && r1.value.json) {
      paintCounters(r1.value.json);
      paintTables(r1.value.json);
    } else {
      counterBody.replaceChildren(errorState(t('c.common.reqFail'), load));
      ordersBody.replaceChildren(errorState(t('c.common.reqFail'), load));
      auditBody.replaceChildren(errorState(t('c.common.reqFail'), load));
    }
  }

  /* ---------- A 健康卡（8 卡，点击跳对应页） ---------- */
  function paintHealth(j) {
    const h = j.health ?? {};
    healthBody.replaceChildren(
      kpiCard({ label: t('c.ov.version'), value: h.version ?? '—', sub: h.status === 'ok' ? '' : t('c.ov.degraded'), tone: h.status === 'ok' ? '' : 'off', icon: 'status', href: '#/status' }),
      kpiCard({ label: t('c.ov.uptime'), value: uptimeStr(h.uptimeSec), href: '#/status', icon: 'status' }),
      kpiCard({ label: t('c.ov.node'), value: h.node ?? '—', href: '#/status', icon: 'status' }),
      kpiCard({ label: t('c.ov.db'), value: h.dbWal ?? '—', tone: h.dbWal === 'wal' ? 'ok' : 'warn', href: '#/status', icon: 'status' }),
      kpiCard({ label: t('c.ov.sse'), value: String(h.sseConnections ?? 0), href: '#/status', icon: 'status' }),
      kpiCard({ label: t('c.ov.pay'), value: j.pay?.driver ?? '—', sub: (j.pay?.channels ?? []).join(' / '), href: '#/orders', icon: 'orders' }),
      kpiCard({ label: t('c.ov.ai'), value: j.ai?.upstreamConfigured ? t('c.ov.aiUpstream') : t('c.ov.aiSandbox'), tone: j.ai?.upstreamConfigured ? 'ok' : 'warn', sub: (j.ai?.models ?? []).slice(0, 3).join(' · '), href: '#/ai', icon: 'ai' }),
      kpiCard({ label: t('c.ov.newUsers'), value: String(j.counters?.usersToday ?? 0), href: '#/users', icon: 'users' }),
    );
  }

  /* ---------- B AI 用量 ---------- */
  function paintUsage(j) {
    const big = el('div', { class: 'c-kpi c-kpi-inline' },
      el('span', { class: 'c-kpi-label', text: t('c.ov.usageToday') }),
      el('b', { class: 'c-kpi-value', text: String(j.series?.at(-1)?.calls ?? 0) }));
    const chart = barChart(j.series ?? [], { emptyText: t('c.ov.usageEmpty') });
    usageBody.replaceChildren(big, chart.root);
  }

  /* ---------- C 计数卡 ---------- */
  function paintCounters(j) {
    const c = j.counters ?? {};
    counterBody.replaceChildren(
      kpiCard({ label: t('c.ov.users'), value: String(c.users ?? 0), href: '#/users', icon: 'users' }),
      kpiCard({ label: t('c.ov.sessions'), value: String(c.sessions ?? 0), href: '#/security', icon: 'security' }),
      kpiCard({ label: t('c.ov.orders'), value: String(c.orders ?? 0), href: '#/orders', icon: 'orders' }),
      kpiCard({ label: t('c.ov.subs'), value: String(c.subsActive ?? 0), href: '#/orders', icon: 'orders' }),
    );
  }

  /* ---------- D 最近订单 + E 最近审计（各自独立卡体填充） ---------- */
  function paintTables(j) {
    const orders = j.recentOrders ?? [];
    const audits = j.recentAudits ?? [];
    ordersBody.replaceChildren();

    // D 最近订单表（≤10；行点击跳订单页带筛选，G10）
    if (orders.length) {
      const tbl = dataTable({
        columns: [
          { label: t('c.ov.col.order'), key: 'id', clip: true },
          { label: t('c.col.email'), key: 'email', clip: true },
          { label: t('c.ov.col.amount'), align: 'num', render: (o) => '¥' + centsToYuan(o.amountCents) },
          { label: t('c.col.status'), render: (o) => statusBadge(o.status) },
          { label: t('c.col.time'), render: (o) => timeEl(o.createdAt) },
        ],
        rows: orders,
        getRowKey: (o) => o.id,
        onRowClick: (o) => { location.hash = '#/orders?q=' + encodeURIComponent(o.id); },
      });
      ordersBody.append(tbl.wrap);
    } else {
      ordersBody.append(emptyState(t('c.o.empty')));
    }

    // E 最近审计流（≤10；「查看全部」在卡头——独立卡，R1-visual #1）
    auditBody.replaceChildren();
    if (!audits.length) {
      auditBody.append(emptyState(t('c.s.empty')));
    } else {
      const list = el('div', { class: 'c-inline-list' });
      for (const g of audits) {
        const line = el('div', { class: 'c-audit-line' });
        line.append(timeEl(g.at));
        line.append(el('code', { class: 'cell-mono', text: g.action }));
        line.append(el('span', { class: 'c-audit-actor', text: g.actor || t('c.common.none') }));
        if (g.target) line.append(el('span', { class: 'hint c-audit-target', title: g.target, text: g.target }));
        list.append(line);
      }
      auditBody.append(list);
    }
  }

  await load();
}
