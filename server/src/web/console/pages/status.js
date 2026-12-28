// 服务状态（壳内，05 §2.8/D3）：与公开 /status 同一数据源（GET /api/v2/health，公开无鉴权），
// 控制台内嵌呈现完整健康详表（版本/时长/Node/DB/AI 上游/模型/支付/渠道/SSE/快照同步域），
// 另以 R1 metrics/overview 补充运行时同步域参数（快照上限/保留天数）。
// 模式门控（需求）：新增「系统」卡——当前模式、切换开关（local→production 弹确认模态：
// 数据概况 + 红字警示 + 输入 PURGE 确认）、production 警示行（sandbox-pay / smtp-missing）、
// SMTP 配置状态（读 admin/mail 的 configured）。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import { card, skeleton, errorState, badge, uptimeStr, emptyState, switchEl, toast } from '../ui.js';

export const id = 'status';
export const navKey = 'c.nav.status';
export const icon = 'status';

export async function render(container, ctx) {
  const body = el('div', {});
  container.append(card(t('c.st2.title'), { hint: t('c.st2.sameSource'), body: body }));
  body.replaceChildren(skeleton(6));

  // 公开 /api/v2/health（与 /status 同源）+ R1（运行时同步域参数）并行；health 失败即整卡错误态
  const [rh, rm] = await Promise.allSettled([
    req('/api/v2/health'),
    req('/api/v2/admin/metrics/overview'),
  ]);
  if (rh.status === 'rejected' || !rh.value.ok || !rh.value.json) {
    const msg = rh.status === 'fulfilled' ? failMsg(rh.value) : String(rh.reason);
    body.replaceChildren(errorState(msg, () => render(container)));
    return;
  }
  const h = rh.value.json;
  const rt = (rm.status === 'fulfilled' && rm.value.ok && rm.value.json) ? rm.value.json.runtime ?? {} : {};

  const up = Number(h.uptimeSec ?? 0);
  const rows = [
    // [label, valueNode]
    [t('c.st2.status'), statusBadge(h.status)],
    [t('c.ov.version'), document.createTextNode(String(h.version ?? '—'))],
    [t('c.st2.uptime'), document.createTextNode(uptimeStr(up))],
    [t('c.st2.node'), document.createTextNode(String(h.node ?? '—'))],
    [t('c.st2.db'), dbCell(h.db)],
    [t('c.st2.journal'), document.createTextNode(String(h.db?.journalMode ?? '—'))],
    [t('c.st2.ai'), aiCell(h.ai)],
    [t('c.st2.models'), document.createTextNode((h.ai?.models ?? []).join(' · ') || t('c.common.none'))],
    [t('c.st2.driver'), document.createTextNode(String(h.pay?.driver ?? '—'))],
    [t('c.st2.channels'), document.createTextNode((h.pay?.channels ?? []).join(' · ') || t('c.common.none'))],
    [t('c.st2.sse'), document.createTextNode('GET /api/v2/events · ' + String(h.sse?.connections ?? 0))],
    [t('c.st2.snapshot'), document.createTextNode(t('c.st2.snapshotOk'))],
    [t('c.st2.syncMax'), document.createTextNode(fmtBytes(rt.syncMaxBytes))],
    [t('c.st2.retention'), document.createTextNode((rt.syncRetentionDays ?? '—') + ' ' + t('c.common.days'))],
  ];

  const dl = el('dl', { class: 'c-kv c-status-kv' });
  for (const [label, node] of rows) {
    dl.append(el('dt', { text: label }), el('dd', {}, node));
  }
  body.replaceChildren(dl);
  if (!rows.length) body.replaceChildren(emptyState(t('c.common.empty')));

  // ---- 模式门控：系统卡（模式/概况/警示/切换；数据源 GET·POST /api/v2/admin/mode + GET admin/mail） ----
  await renderSystemCard(container, ctx);
}

/* ---------- 系统卡（模式门控） ---------- */
async function renderSystemCard(container, ctx) {
  const sysBody = el('div', {});
  container.append(card(t('c.sys.title'), { hint: t('c.sys.hint'), body: sysBody }));
  sysBody.replaceChildren(skeleton(4));

  const [rMode, rMail] = await Promise.allSettled([
    req('/api/v2/admin/mode'),
    req('/api/v2/admin/mail'),
  ]);
  if (rMode.status === 'rejected' || !rMode.value.ok || !rMode.value.json) {
    const msg = rMode.status === 'fulfilled' ? failMsg(rMode.value) : String(rMode.reason);
    sysBody.replaceChildren(errorState(msg || t('c.sys.loadFail'), () => render(container)));
    return;
  }
  const md = rMode.value.json;
  const mail = (rMail.status === 'fulfilled' && rMail.value.ok && rMail.value.json) ? rMail.value.json : null;
  const p = md.purgeable ?? {};

  const prod = md.mode === 'production';
  const dl = el('dl', { class: 'c-kv c-status-kv' });
  const row = (label, node) => dl.append(el('dt', { text: label }), el('dd', {}, node));

  // 当前模式：local 中性徽标 / production 绿徽标；env 显式覆盖时追加「运行时切换锁定」提示徽标
  row(t('c.sys.mode'), el('span', {},
    badge(t(prod ? 'c.top.mode.production' : 'c.top.mode.local'), prod ? 'ok' : ''),
    md.envOverride ? badge(t('c.sys.envLock'), 'warn') : null));

  // 可销毁数据概况（确认框同源口径：各表行数）
  row(t('c.sys.data'), el('span', {},
    el('span', { text: `${t('c.sys.d.users')} ${p.user ?? 0} · ${t('c.sys.d.sessions')} ${p.session ?? 0} · ${t('c.sys.d.orders')} ${p.orders ?? 0} · ${t('c.sys.d.subscriptions')} ${p.subscriptions ?? 0} · ${t('c.sys.d.aiSessions')} ${p.aiSessions ?? 0} · ${t('c.sys.d.aiMessages')} ${p.aiMessages ?? 0} · ${t('c.sys.d.snapshots')} ${p.syncSnapshots ?? 0}` })));

  // 支付驱动 + SMTP 配置状态（admin/mail 的 configured；请求失败降级为 —）
  row(t('c.sys.payDriver'), document.createTextNode(String(md.payDriver ?? '—')));
  row(t('c.sys.smtp'), el('span', {},
    badge(
      mail ? (mail.configured ? t('c.sys.smtpOk') : t('c.sys.smtpNo')) : t('c.common.none'),
      mail ? (mail.configured ? 'ok' : 'warn') : '',
    )));

  // production 警示行（sandbox-pay / smtp-missing，红色徽标逐项列出；local 恒为空）
  row(t('c.sys.warnings'), el('span', {},
    ...((md.warnings ?? []).length
      ? (md.warnings ?? []).map((w) => badge(t('c.top.warn.' + w), 'off'))
      : [document.createTextNode(t('c.common.none'))])));

  // 切换开关：env 显式覆盖时锁定（仅提示，不渲染开关）
  if (md.envOverride) {
    row(t('c.sys.switchRow'), badge(t('c.sys.envLock'), 'warn'));
  } else {
    const sw = switchEl(prod, (next) => void onSwitch(next, sw, md, container, ctx), t(prod ? 'c.sys.switchToLocal' : 'c.sys.switch'), t('c.sys.switchHint'));
    row(t('c.sys.switchRow'), sw.root);
  }
  sysBody.replaceChildren(dl);
}

/** 开关动作：双向均弹确认模态（R1-security P2-8 纵深，2026-11-04）——
 *  local→production 弹销毁确认模态；production→local 不销毁但同样逐字 PURGE 确认（防误触，
 *  与服务端 MODE_CONFIRM_REQUIRED 双向校验对齐：缺 confirm 会被 400 拒绝） */
async function onSwitch(next, sw, md, container, ctx) {
  if (next) {
    const ok = await openPurgeModal(md, async () => {
      const r = await req('/api/v2/admin/mode', { method: 'POST', body: { mode: 'production', confirm: 'PURGE' } });
      if (!r.ok) { toast(failMsg(r), 'error'); return false; }
      const purged = r.json?.purged ?? {};
      const n = Object.values(purged).reduce((a, b) => a + Number(b || 0), 0);
      toast(t('c.sys.purgeDone', [n]), 'success');
      return true;
    });
    if (!ok) sw.input.checked = false; // 取消/失败回拨开关
    else { ctx?.refreshMode?.(); await render(container, ctx); } // 销毁后本账号会话已被清空：后续请求 401 由 req() 统一跳登录
    return;
  }
  // production→local：确认模态（无销毁，仅防误触）；confirm 缺失服务端 400
  const okBack = await openPurgeModal(md, async () => {
    const r = await req('/api/v2/admin/mode', { method: 'POST', body: { mode: 'local', confirm: 'PURGE' } });
    if (!r.ok) { toast(failMsg(r), 'error'); return false; }
    toast(t('c.sys.backLocalDone'), 'success');
    return true;
  }, 'local');
  if (!okBack) sw.input.checked = true; // 取消/失败回拨开关
  ctx?.refreshMode?.(); // 顶栏徽标即时随模式重绘（本地/生产/警示）
  await render(container, ctx);
}

/** 模式切换确认模态（手写同构 c-modal：PURGE 逐字输入；Esc/遮罩/取消关闭）。
 *  dir='production'（默认）：销毁数据概况 + 红字警示；dir='local'：不销毁说明（防误触确认）。 */
function openPurgeModal(md, onConfirm, dir = 'production') {
  return new Promise((resolve) => {
    const toLocal = dir === 'local';
    const scrim = el('div', { class: 'c-scrim' });
    const box = el('div', { class: 'c-modal', role: 'dialog', 'aria-modal': 'true' });
    box.append(el('h3', { class: 'c-modal-title', text: t(toLocal ? 'c.sys.backLocalTitle' : 'c.sys.purgeTitle') }));
    box.append(el('p', { class: 'c-modal-msg', text: t(toLocal ? 'c.sys.backLocalMsg' : 'c.sys.purgeStats') }));
    if (!toLocal) {
      const p = md.purgeable ?? {};
      const list = el('dl', { class: 'c-kv' });
      const stat = (label, v) => list.append(el('dt', { text: label }), el('dd', { text: String(v) }));
      stat(t('c.sys.d.users'), p.user ?? 0);
      stat(t('c.sys.d.sessions'), p.session ?? 0);
      stat(t('c.sys.d.orders'), p.orders ?? 0);
      stat(t('c.sys.d.subscriptions'), p.subscriptions ?? 0);
      stat(t('c.sys.d.aiSessions'), p.aiSessions ?? 0);
      stat(t('c.sys.d.aiMessages'), p.aiMessages ?? 0);
      stat(t('c.sys.d.snapshots'), p.syncSnapshots ?? 0);
      box.append(list);
      // 红字警示（需求）：production 期间的数据视为真实数据，再次切换将再次清空
      // （勿用 c-menu-item：菜单项 white-space:nowrap 会在模态里撑出横向滚动、文案被裁）
      box.append(el('p', { class: 'c-modal-warn', text: '⚠ ' + t('c.sys.purgeRed') }));
    }
    const input = el('input', { id: 'sys-purge-confirm', type: 'text', placeholder: 'PURGE', autocomplete: 'off' });
    const err = el('p', { class: 'c-field-err', text: '' });
    const wrap = el('div', { class: 'kt-field' });
    wrap.append(el('label', { text: t('c.sys.purgeField'), for: 'sys-purge-confirm' }), input, err);
    box.append(wrap);
    const foot = el('div', { class: 'c-modal-foot' });
    const cancelBtn = el('button', { class: 'kt-btn', text: t('c.common.cancel') });
    const okBtn = el('button', { class: 'kt-btn danger', text: t(toLocal ? 'c.sys.backLocalOk' : 'c.sys.purgeOk') });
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
      if (input.value.trim() !== 'PURGE') {
        wrap.classList.add('has-err');
        err.textContent = t('c.sys.purgeNeedConfirm');
        input.focus();
        return;
      }
      okBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        const r = await onConfirm();
        if (r === false) { okBtn.disabled = false; cancelBtn.disabled = false; return; }
        close(true);
      } catch {
        okBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });
    input.focus();
  });
}

/* ---------- 健康卡局部组件（既有） ---------- */
function statusBadge(status) {
  return status === 'ok'
    ? badge(t('c.st2.ok'), 'ok')
    : badge(t('c.st2.degraded'), 'off');
}

function dbCell(db) {
  const ok = db?.ok === true;
  return el('span', {},
    el('span', { class: 'uc-badge ' + (ok ? 'ok' : 'off'), text: ok ? t('c.st2.dbOk') : t('c.st2.dbBad') }));
}

function aiCell(ai) {
  return el('span', {},
    badge(ai?.upstreamConfigured ? t('c.st2.mode.upstream') : t('c.st2.mode.sandbox'), ai?.upstreamConfigured ? 'ok' : 'warn'));
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1_048_576) return (b / 1_048_576).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return b + ' B';
}
