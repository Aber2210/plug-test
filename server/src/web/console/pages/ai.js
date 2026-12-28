// AI 运营主页 = AI 全功能看板（B43 控制台拆页，2026-11-06）：
// 旧「AI 运营」单页按职责拆分——上游 Provider → #/ai-providers、下游模型映射 → #/ai-downstream、
// 提示词库 → #/ai-prompts；本页保留为只读聚合看板：
// A 通道健康卡（就绪徽标 + 通道总数 + 协议分布）
// B 模型目录计数（上游通道并集或旧白名单 / 下游映射 id）
// C 今日与 14 日用量图（metrics/ai-usage series）
// D 当日 Top 用户（metrics/ai-usage top）
// E 档位×模型对照（读下游映射 + aiPlanModels，只读；编辑在 #/ai-downstream）
// F 最近 AI 错误（admin/ai/usage recentErrors = ai_usage_log error 行）
// 数据源：/api/v2/admin/metrics/overview、/api/v2/admin/ai/downstream（映射+通道+档位映射一次取全）、
// /api/v2/admin/metrics/ai-usage?days=14、/api/v2/admin/ai/usage?days=14、公开 /api/v2/plans。
// 三态红线：每卡独立骨架/空/错误态（可重试）；视觉一律走 tokens（kt-card/c-kpi/c-toolbar）。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, skeleton, errorState, dataTable, badge, kpiCard,
  icon as ico,
} from '../ui.js';
import { barChart } from '../charts.js';

export const id = 'ai';
export const navKey = 'c.nav.ai';
export const icon = 'ai';

const PROTOCOLS = ['openai', 'anthropic', 'gemini'];

export async function render(container) {
  const banner = el('div', {});
  container.append(banner);
  paintBanner(banner);

  // KPI 行（通道/上游模型/下游模型/今日调用；一次取 overview+downstream 两端点）
  const kpiBody = el('div', { class: 'c-grid-sm' });
  container.append(kpiBody);
  paintKpis(kpiBody);

  // 通道健康卡（就绪徽标 + 协议分布 chips）
  const healthBody = el('div', {});
  container.append(card(t('c.ai.dash.chan'), { body: healthBody }));
  paintHealth(healthBody);

  // 档位×模型对照（只读；先于用量图挂载，读 downstream 单端点）
  const planBody = el('div', {});
  container.append(card(t('c.ai.dash.planMap'), { hint: t('c.ai.dash.planMapHint'), body: planBody }));
  paintPlanMap(planBody);

  // 今日与 14 日用量图 + 当日 Top 用户（同端点两卡，独立子错误态）
  const usageBody = el('div', {});
  container.append(card(t('c.ai.usage'), { body: usageBody }));
  loadUsage(usageBody);

  // 最近 AI 错误（usage_log error 行）
  const errBody = el('div', {});
  container.append(card(t('c.ai.dash.recentErrors'), { body: errBody }));
  loadErrors(errBody);

  /* ---------- 横幅：生产无通道（503 口径）优先；其次沙箱应答（local 现状） ---------- */
  async function paintBanner(box) {
    const r = await req('/api/v2/admin/metrics/overview');
    if (r.status === 401) return;
    if (!r.ok || !r.json) return;
    const ai = r.json.ai ?? {};
    if ((r.json.warnings ?? []).includes('ai-no-channel')) {
      box.append(el('div', { class: 'mx-warn c-err' }, ico('warn', 'c-ico'), el('span', { text: t('c.ai.banner.noChannel') })));
      return;
    }
    if (!ai.upstreamConfigured && !(ai.channelCount > 0)) {
      box.append(el('div', { class: 'mx-warn c-err' }, ico('warn', 'c-ico'), el('span', { text: t('c.ai.banner.sandbox') })));
    }
  }

  /** KPI 行：通道总数 / 上游模型数 / 下游模型数 / 今日调用（overview.counters.aiCallsToday） */
  function paintKpis(box) {
    box.replaceChildren(skeleton(1));
    (async () => {
      const [rOv, rDs] = await Promise.all([
        req('/api/v2/admin/metrics/overview'),
        req('/api/v2/admin/ai/downstream'),
      ]);
      if (rOv.status === 401) return;
      if (!rOv.ok || !rOv.json || !rDs.ok || !rDs.json) {
        box.replaceChildren(errorState(failMsg(rOv.ok ? rDs : rOv), () => paintKpis(box)));
        return;
      }
      const ov = rOv.json;
      const channels = rDs.json.channels ?? [];
      const downstream = rDs.json.downstream ?? [];
      // 上游模型数：**enabled 通道**并集优先（B43-product P2-2：停用通道的模型不计入）；
      // 无通道时 = 旧白名单（overview.ai.models，legacy 口径）
      const seen = new Set();
      for (const ch of enabled) for (const m of ch.models ?? []) seen.add(m.id);
      const upstreamN = seen.size || (channels.length ? 0 : (ov.ai?.models ?? []).length);
      const dsEnabled = downstream.filter((d) => d.enabled);
      box.replaceChildren(
        kpiCard({ label: t('c.ai.dash.chanTotal'), value: channels.length, icon: 'ai', href: '#/ai-providers' }),
        kpiCard({ label: t('c.ai.dash.upstreamModels'), value: upstreamN, icon: 'ai', href: '#/ai-providers' }),
        kpiCard({ label: t('c.ai.dash.downstreamModels'), value: dsEnabled.length, icon: 'ai', href: '#/ai-downstream', tone: dsEnabled.length ? 'ok' : '' }),
        kpiCard({ label: t('c.ai.dash.today'), value: Number(ov.counters?.aiCallsToday ?? 0), icon: 'ai' }),
      );
    })();
  }

  /** 通道健康卡：就绪徽标（含模型通道 / 有可用 target 的下游 / 旧上游）+ 协议分布 chips */
  function paintHealth(body) {
    body.replaceChildren(skeleton(2));
    (async () => {
      const [rDs, rOv] = await Promise.all([
        req('/api/v2/admin/ai/downstream'),
        req('/api/v2/admin/metrics/overview'),
      ]);
      if (rDs.status === 401) return;
      if (!rDs.ok || !rDs.json || !rOv.ok || !rOv.json) {
        body.replaceChildren(errorState(failMsg(rDs.ok ? rOv : rDs), () => paintHealth(body)));
        return;
      }
      const channels = rDs.json.channels ?? [];
      const enabled = channels.filter((c) => c.enabled);
      // 就绪口径与后端 aiChannelReady 对齐：任一 enabled 且含模型的通道 / 任一可用 target / 旧上游
      const chanReady = enabled.some((c) => (c.models ?? []).length > 0);
      // 口径对齐（B43-product P2-4）：后端 aiChannelReady = enabled 含模型通道 ∨ 旧上游
      // （下游 target 的可用性以通道含模型为前提，已由 chanReady 覆盖）
      const legacyReady = rOv.json.ai?.upstreamConfigured === true;
      const ready = chanReady || legacyReady;
      const head = el('div', { class: 'c-toolbar' },
        badge(ready ? t('c.ai.dash.ready') : t('c.ai.dash.notReady'), ready ? 'ok' : 'warn'),
        el('span', { class: 'hint', text: `${t('c.ai.dash.chanTotal')} ${enabled.length}/${channels.length}` }));
      // 协议分布 chips（enabled 口径；0 的协议不显示，避免噪声）
      const dist = el('div', { class: 'c-toolbar' },
        el('span', { class: 'hint', text: t('c.ai.dash.protoDist') + ': ' }));
      for (const p of PROTOCOLS) {
        const n = enabled.filter((c) => c.protocol === p).length;
        if (n > 0) dist.append(badge(`${p} × ${n}`, ''));
      }
      if (!enabled.length) dist.append(el('span', { class: 'hint', text: t('c.ai.ch.empty') }));
      body.replaceChildren(head, dist);
    })();
  }

  /** 档位×模型对照（只读）：行=方案，列=可用模型（下游 id 或通道并集；未配置映射=全量） */
  function paintPlanMap(body) {
    body.replaceChildren(skeleton(3));
    (async () => {
      const [rDs, rPlans] = await Promise.all([
        req('/api/v2/admin/ai/downstream'),
        req('/api/v2/plans'),
      ]);
      if (rDs.status === 401) return;
      if (!rDs.ok || !rDs.json || !rPlans.ok || !rPlans.json) {
        body.replaceChildren(errorState(failMsg(rDs.ok ? rPlans : rDs), () => paintPlanMap(body)));
        return;
      }
      const plans = rPlans.json.plans ?? {};
      const planModels = rDs.json.planModels ?? {};
      const configured = Object.keys(planModels).length > 0;
      // 目录行（展示口径与 /api/v2/ai/models 同源）：下游 id 优先；未配置 → 通道并集
      const downstream = (rDs.json.downstream ?? []).filter((d) => d.enabled)
        .sort((a, b) => a.sort - b.sort);
      let modelIds;
      if (downstream.length) {
        modelIds = downstream.map((d) => d.id);
      } else {
        const seen = new Set();
        for (const ch of rDs.json.channels ?? []) {
          if (!ch.enabled) continue;
          for (const m of ch.models ?? []) seen.add(m.id);
        }
        modelIds = [...seen];
      }
      if (!modelIds.length) {
        body.replaceChildren(el('p', { class: 'hint', text: t('c.ai.mx.empty') }));
        return;
      }
      const rows = Object.entries(plans).map(([key, p]) => {
        const allow = configured ? (planModels[key] ?? []) : null;
        const list = allow ? modelIds.filter((id) => allow.includes(id)) : modelIds;
        return {
          key,
          name: p.name ?? key,
          models: allow ? (list.length ? list.join(', ') : '—') : t('c.ai.dash.planAll'),
          clipped: allow && list.length === 0,
        };
      });
      // 迭代四：生效目录来源标识（与 /api/v2/ai/models 同源口径）
      const sourceKey = downstream.length ? 'c.ai.mx.sourceDs'
        : ((rDs.json.channels ?? []).some((ch) => ch.enabled && (ch.models ?? []).length) ? 'c.ai.mx.sourceCh'
          : 'c.ai.mx.sourceLegacy');
      const sourceLine = el('p', { class: 'hint', text: t('c.ai.mx.source') + t(sourceKey)
        + '（' + t('c.ai.mx.count') + modelIds.length + '）' });
      body.replaceChildren(el('p', { class: 'hint', text: t('c.ai.mx.head') }), sourceLine, dataTable({
        columns: [
          { label: t('c.col.plan'), key: 'key' },
          { label: t('c.col.name'), key: 'name' },
          { label: t('c.ai.mx.model'), key: 'models', clip: true },
        ],
        rows,
        emptyText: t('c.common.empty'),
      }).wrap);
    })();
  }

  /* ---------- 用量看板（14 日 series 图 + 当日 Top；与旧页同数据源同口径） ---------- */
  async function loadUsage(body) {
    body.replaceChildren(skeleton(5));
    const r = await req('/api/v2/admin/metrics/ai-usage?days=14&limit=10');
    if (r.status === 401) return;
    if (!r.ok || !r.json) {
      body.replaceChildren(errorState(failMsg(r), () => loadUsage(body)));
      return;
    }
    const j = r.json;
    body.replaceChildren();
    body.append(barChart(j.series ?? [], { emptyText: t('c.ov.usageEmpty') }).root);

    // 当日 Top 表（契约 §10.2：top 固定为「当日」口径，无多日参数——不臆造周期切换）
    const topSec = card(t('c.ai.top'));
    if (!(j.top ?? []).length) {
      topSec.append(el('p', { class: 'hint', text: t('c.ai.topEmpty') }));
    } else {
      const tbl = dataTable({
        columns: [
          { label: '#', align: 'num', key: 'rank' },
          { label: t('c.col.email'), key: 'email', clip: true },
          { label: t('c.ai.col.used'), align: 'num', key: 'used' },
        ],
        rows: (j.top ?? []).map((x, i) => ({ ...x, rank: i + 1 })),
      });
      topSec.append(tbl.wrap);
    }
    body.append(topSec);
  }

  /* ---------- 最近 AI 错误（admin/ai/usage recentErrors；model=插件侧 id 口径） ---------- */
  async function loadErrors(body) {
    body.replaceChildren(skeleton(3));
    const r = await req('/api/v2/admin/ai/usage?days=14');
    if (r.status === 401) return;
    if (!r.ok || !r.json) {
      body.replaceChildren(errorState(failMsg(r), () => loadErrors(body)));
      return;
    }
    const errs = r.json.recentErrors ?? [];
    if (!errs.length) {
      body.replaceChildren(el('p', { class: 'hint', text: t('c.ai.dash.errEmpty') }));
      return;
    }
    body.replaceChildren(dataTable({
      columns: [
        { label: t('c.ai.dash.col.time'), key: 'time' },
        { label: t('c.ai.dash.col.channel'), key: 'name' },
        { label: t('c.ai.dash.col.model'), key: 'model', clip: true },
        { label: t('c.ai.dash.col.user'), key: 'email', clip: true },
      ],
      rows: errs.map((e) => ({
        ...e,
        name: e.channelId ? (e.name || '—') : t('c.ai.us.col.legacy'),
        time: new Date(e.at).toLocaleString(),
      })),
      emptyText: t('c.ai.dash.errEmpty'),
    }).wrap);
  }
}
