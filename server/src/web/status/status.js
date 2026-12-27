// 状态页（/status）：版本/运行时长/AI 上游形态（只说「已配置/沙箱」，不吐 key）/渠道/同步域。
import { initTheme, t, el, api, renderNav } from '../common.js';

initTheme();
renderNav('status');
document.getElementById('page-title').textContent = t('status.title');
document.getElementById('admin-hint').textContent = t('status.adminHint');

function row(k, vNode) {
  return el('tr', {}, el('td', { text: k, class: 'hint' }), vNode);
}

try {
  const h = await api('/api/v2/health');
  const p = await api('/api/v2/plans');
  const j = h.json ?? {};
  const up = Number(j.uptimeSec ?? 0);
  const upStr = up >= 3600 ? (up / 3600).toFixed(1) + ' ' + t('common.hours')
    : up >= 60 ? Math.round(up / 60) + ' ' + t('common.minutes')
    : Math.round(up) + ' ' + t('common.seconds');

  const tbl = document.getElementById('tbl');
  tbl.append(
    row(t('status.version'), el('td', { text: String(j.version ?? '—') + (j.status === 'ok' ? '' : ' (degraded)') })),
    row(t('status.uptime'), el('td', { text: upStr })),
    row(t('status.aiMode'), el('td', { text: j.ai?.upstreamConfigured ? t('status.aiUpstream') : t('status.aiSandbox') })),
    row(t('status.aiModels'), el('td', { text: (j.ai?.models ?? []).join(' · ') || '—' })),
    row(t('status.payDriver'), el('td', { text: j.pay?.driver ?? '—' })),
    row(t('status.channels'), el('td', { text: (j.pay?.channels ?? p.json?.paymentChannels ?? []).join(' · ') || '—' })),
    row(t('status.sse'), el('td', {}, el('code', { text: 'GET /api/v2/events' }), el('span', { text: ' (hello / change·domain / ping)' }))),
    row(t('status.snapshot'), el('td', {}, el('code', { text: 'POST·GET /api/v2/sync' }), el('span', { text: ' — ' + t('status.snapshotOk') }))),
  );
} catch {
  const tbl = document.getElementById('tbl');
  tbl.append(row(t('common.error'), el('td', { text: '—' })));
}
