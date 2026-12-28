// 下游模型页（B43 控制台拆页，2026-11-06；核心新能力「自定义模型 → 插件侧模型映射」）：
// A 下游模型列表：id/label/enabled/排序 + targets 有序回落链可视化（通道名 · 上游模型，→ 连接）
//    + 启停/删除（确认 modal）；引用已删通道的 target 以警示徽标标注（软校验回显）
// B 新建/编辑抽屉：id（插件侧可见，全表唯一）/label/sort/enabled + targets 编辑器
//    （选通道 → 列该通道模型 → 加入链；链内可上移/下移/移除）
// C 档位×模型矩阵编辑器（迁自旧「AI 运营」单页）：模型行 = 下游 id（映射已配置）/通道并集（未配置）；
//    aiPlanModels 过滤作用于下游 id；未配置=全量，空列表=该档不可用；保存即时生效。
// 写入语义：POST /api/v2/admin/config {aiDownstream: 全表}（服务端归一：id 唯一/上限 200/
//    targets 去重；引用不存在通道软校验保留落盘）；{aiPlanModels} 同旧页。
// 数据源：/api/v2/admin/ai/downstream（映射+通道+档位映射+未知引用计数一次取全）、/api/v2/plans。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, skeleton, errorState, dataTable, toast, badge, field, busyBtn, modal,
  switchEl, drawer,
  icon as ico,
} from '../ui.js';

export const id = 'ai-downstream';
export const navKey = 'c.nav.aiDownstream';
export const icon = 'ai';

/** B43-product P1 防呆：enabled 且无 target 的条目不可路由、且会使插件目录切到下游口径——
 *  保存前列出并要求确认。modal 确认 → true；取消（Esc/遮罩/关闭）→ false。无风险 → 直接 true。 */
function confirmRiskyEntries(ds) {
  const risky = ds.filter((e) => e.enabled !== false && !(e.targets ?? []).length);
  if (!risky.length) return Promise.resolve(true);
  return modal({
    title: t('c.ai.ds.riskyTitle'),
    message: t('c.ai.ds.riskyMsg').replace('{ids}', risky.map((e) => e.id).join(', ')),
    confirmText: t('c.common.save'),
    danger: true,
  }).then((v) => v !== false);
}

export async function render(container) {
  /* 页面态：DS = 可编辑映射全表（整表替换写入）；CHANNELS = 通道视图（targets 编辑器数据源） */
  let DS = [];
  let CHANNELS = [];
  let PLAN_MODELS = {};

  /* ---------- A 下游模型列表卡 ---------- */
  const listBox = el('div', {});
  container.append(card(t('c.nav.aiDownstream'), { hint: t('c.ai.ds.hint'), body: listBox }));
  loadPage();

  /* ---------- C 档位×模型矩阵（迁移自旧单页；行=下游 id/通道并集） ---------- */
  const matrixBox = el('div', {});
  container.append(card(t('c.ai.mx.title'), { hint: t('c.ai.mx.hint'), body: matrixBox }));
  paintMatrixCard(matrixBox);

  /** 拉取映射 + 通道 + 档位映射；重绘列表（矩阵卡独立取数不联动） */
  async function loadPage() {
    listBox.replaceChildren(skeleton(3));
    const r = await req('/api/v2/admin/ai/downstream');
    if (r.status === 401) return;
    if (!r.ok || !r.json) {
      listBox.replaceChildren(errorState(failMsg(r), () => loadPage()));
      return;
    }
    DS = (r.json.downstream ?? []).map((e) => JSON.parse(JSON.stringify(e)));
    // 展示序 = 生效序（runtime 侧按 sort 升序稳定排序；同序保持存储顺序）
    DS.map((e, i) => ({ e, i })).sort((a, b) => a.e.sort - b.e.sort || a.i - b.i).forEach((x, i) => { DS[i] = x.e; });
    CHANNELS = r.json.channels ?? [];
    PLAN_MODELS = r.json.planModels ?? {};
    paintList();
  }

  /** 列表卡：软校验警示 + 新建按钮 + 条目卡（无标题卡，名称在 head 行内） */
  function paintList() {
    const root = el('div', {});
    const addBtn = el('button', { class: 'kt-btn primary', text: t('c.ai.ds.add') });
    addBtn.addEventListener('click', () => openDrawer(-1));
    root.append(el('div', { class: 'c-toolbar' }, addBtn));
    // 软校验回显：引用不存在通道的 target 数（不阻断，路由时跳过；待通道创建后自动恢复可用）
    const chans = new Map(CHANNELS.map((c) => [c.id, c]));
    const unknownN = DS.reduce((n, e) => n + (e.targets ?? []).filter((tg) => !chans.has(tg.channelId)).length, 0);
    if (unknownN > 0) {
      root.append(el('div', { class: 'mx-warn' }, ico('warn', 'c-ico'), el('span', { text: t('c.ai.ds.warnUnknown', [unknownN]) })));
    }
    if (!DS.length) root.append(el('p', { class: 'hint', text: t('c.ai.ds.empty') }));
    DS.forEach((entry, i) => root.append(entryRow(entry, i)));
    listBox.replaceChildren(root);
  }

  /** 单条下游模型卡：id/label/enabled 徽标/#sort + targets 链 chips + 编辑/启停/删除 */
  function entryRow(entry, index) {
    const head = el('div', { class: 'c-toolbar' });
    head.append(el('b', { text: entry.id }));
    if (entry.label && entry.label !== entry.id) {
      const lb = badge(entry.label, '');
      lb.title = entry.label;
      head.append(lb);
    }
    head.append(badge(entry.enabled ? t('c.ai.ch.enabled') : t('c.ai.ch.disabled'), entry.enabled ? 'ok' : 'warn'));
    head.append(el('span', { class: 'hint', text: `#${entry.sort}` }));
    const right = el('div', { class: 'c-toolbar' });

    const editBtn = el('button', { class: 'kt-btn', text: t('c.ai.ds.edit') });
    editBtn.addEventListener('click', () => openDrawer(index));

    const toggleBtn = el('button', { class: 'kt-btn ghost', text: entry.enabled ? t('c.ai.ch.disable') : t('c.ai.ch.enable') });
    toggleBtn.addEventListener('click', async () => {
      DS[index] = { ...entry, enabled: !entry.enabled };
      await saveAll();
    });

    const delBtn = el('button', { class: 'kt-btn ghost danger c-icon-btn', 'aria-label': t('c.ai.ds.delete'), title: t('c.ai.ds.delete'), text: '✕' });
    delBtn.addEventListener('click', async () => {
      const v = await modal({
        title: t('c.ai.ds.delete'),
        message: t('c.ai.ds.deleteConfirm', [entry.id]),
        danger: true,
        confirmText: t('c.common.delete'),
      });
      if (!v) return;
      DS.splice(index, 1);
      await saveAll();
    });
    right.append(editBtn, toggleBtn, delBtn);

    const chain = chainChips(entry);
    return el('section', { class: 'kt-card c-card' }, head, right, chain);
  }

  /** targets 有序链可视化：`通道名 · 上游模型` 徽标按序以 → 连接；通道缺失=warn 徽标 */
  function chainChips(entry) {
    const box = el('div', { class: 'c-toolbar' });
    box.append(el('span', { class: 'hint', text: t('c.ai.ds.col.targets') + ': ' }));
    const chans = new Map(CHANNELS.map((c) => [c.id, c]));
    const targets = entry.targets ?? [];
    if (!targets.length) {
      box.append(el('span', { class: 'hint', text: t('c.ai.ds.noTargets') }));
      return box;
    }
    targets.forEach((tg, i) => {
      if (i > 0) box.append(el('span', { class: 'hint', text: '→' }));
      const ch = chans.get(tg.channelId);
      const b = ch
        ? badge(`${ch.name} · ${tg.model}`, '')
        : badge(`${t('c.ai.ds.unknownChan')} · ${tg.model}`, 'warn');
      if (ch && !ch.enabled) b.title = t('c.ai.ch.disabled');
      box.append(b);
    });
    return box;
  }

  /** 整表替换保存（服务端归一后落 app_config aiDownstream；失败 toast 不回滚本地，由重拉覆盖） */
  async function saveAll() {
    if (!(await confirmRiskyEntries(DS))) return false; // B43-product P1 防呆
    const r = await req('/api/v2/admin/config', { method: 'POST', body: { aiDownstream: DS } });
    if (!r.ok) {
      toast(failMsg(r), 'error');
      await loadPage(); // 失败也重拉：以服务端归一后的现值为准
      return false;
    }
    toast(t('c.common.saved'));
    await loadPage();
    return true;
  }

  /* ---------- B 新建/编辑抽屉（id/label/sort/enabled + targets 链编辑器） ---------- */
  async function openDrawer(index) {
    const isNew = index < 0;
    // 深拷贝工作副本：确认保存才写回 DS；Esc/遮罩关闭即丢弃
    const work = isNew
      ? { id: '', label: '', targets: [], enabled: true, sort: DS.reduce((m, e) => Math.max(m, e.sort), 0) + 1 }
      : JSON.parse(JSON.stringify(DS[index]));
    const d = drawer({ title: isNew ? t('c.ai.ds.add') : t('c.ai.ds.edit') });

    const idInp = el('input', { class: 'inp', type: 'text', value: work.id, placeholder: t('c.ai.ds.f.idPh'), autocomplete: 'off', spellcheck: 'false' });
    const fId = field(t('c.ai.ds.f.id'), idInp);
    const labelInp = el('input', { class: 'inp', type: 'text', value: work.label ?? '', autocomplete: 'off' });
    const fLabel = field(t('c.ai.ds.f.label'), labelInp);
    const sortInp = el('input', { class: 'inp', type: 'text', inputmode: 'numeric', value: String(work.sort ?? 0) });
    const fSort = field(t('c.ai.pr.sort'), sortInp);
    const enSw = switchEl(work.enabled !== false, (on) => { work.enabled = on; });

    // targets 编辑器：通道下拉 → 模型下拉（随通道联动）→ 加入；链行 ↑/↓/✕ 就地编辑
    const chanSel = el('select', { class: 'inp' });
    chanSel.append(new Option(t('c.ai.ds.pickChan'), ''));
    for (const c of CHANNELS) chanSel.append(new Option(`${c.name}（${c.protocol}${c.enabled ? '' : ' · ' + t('c.ai.ch.disabled')}）`, c.id, false, false));
    const modelSel = el('select', { class: 'inp' });
    const fModel = field(t('c.ai.ds.pickModel'), modelSel);
    modelSel.append(new Option(t('c.ai.ds.pickModelEmpty'), ''));
    chanSel.addEventListener('change', () => {
      modelSel.replaceChildren(new Option(t('c.ai.ds.pickModelEmpty'), ''));
      const ch = CHANNELS.find((c) => c.id === chanSel.value);
      for (const m of ch?.models ?? []) {
        modelSel.append(new Option(m.label && m.label !== m.id ? `${m.id} · ${m.label}` : m.id, m.id));
      }
    });
    const addTargetBtn = el('button', { class: 'kt-btn', text: t('c.ai.ds.addTarget') });
    addTargetBtn.addEventListener('click', () => {
      if (!chanSel.value || !modelSel.value) return;
      // 同 (channelId,model) 去重（与服务端归一同口径）
      if (work.targets.some((tg) => tg.channelId === chanSel.value && tg.model === modelSel.value)) return;
      work.targets.push({ channelId: chanSel.value, model: modelSel.value });
      paintTargets();
    });

    const chainList = el('div', { class: 'c-model-list' });
    const chainHead = el('div', { class: 'c-toolbar' },
      el('b', { text: t('c.ai.ds.f.targets') }),
      el('span', { class: 'hint', text: t('c.ai.ds.emptyChainHint') }));

    function paintTargets() {
      chainList.replaceChildren();
      if (!work.targets.length) {
        chainList.append(el('p', { class: 'hint', text: t('c.ai.ds.noTargets') }));
        return;
      }
      const chans = new Map(CHANNELS.map((c) => [c.id, c]));
      work.targets.forEach((tg, i) => {
        const row = el('div', { class: 'c-model-row' });
        row.append(el('span', { class: 'c-model-rank', text: String(i + 1) }));
        const ch = chans.get(tg.channelId);
        row.append(el('code', { text: (ch ? ch.name : t('c.ai.ds.unknownChan')) + ' · ' + tg.model }));
        const ops = el('div', { class: 'c-toolbar' });
        const upBtn = el('button', { class: 'kt-btn ghost c-icon-btn', 'aria-label': t('c.ai.up'), title: t('c.ai.up'), text: '↑' });
        upBtn.disabled = i === 0;
        upBtn.addEventListener('click', () => {
          [work.targets[i - 1], work.targets[i]] = [work.targets[i], work.targets[i - 1]];
          paintTargets();
        });
        const downBtn = el('button', { class: 'kt-btn ghost c-icon-btn', 'aria-label': t('c.ai.down'), title: t('c.ai.down'), text: '↓' });
        downBtn.disabled = i === work.targets.length - 1;
        downBtn.addEventListener('click', () => {
          [work.targets[i + 1], work.targets[i]] = [work.targets[i], work.targets[i + 1]];
          paintTargets();
        });
        const rmBtn = el('button', { class: 'kt-btn ghost danger c-icon-btn', 'aria-label': t('c.ai.remove'), title: t('c.ai.remove'), text: '✕' });
        rmBtn.addEventListener('click', () => { work.targets.splice(i, 1); paintTargets(); });
        ops.append(upBtn, downBtn, rmBtn);
        row.append(ops);
        chainList.append(row);
      });
    }
    paintTargets();

    const saveBtn = el('button', { class: 'kt-btn primary', text: t('c.common.save') });
    saveBtn.addEventListener('click', async () => {
      fId.setErr('');
      const id = idInp.value.trim();
      if (!id) { fId.setErr(t('c.common.needValue')); return; }
      if (DS.some((e, i) => i !== index && e.id === id)) { fId.setErr(t('c.ai.ds.dupId', [id])); return; }
      work.id = id;
      work.label = labelInp.value.trim() || id;
      work.sort = Math.max(0, Math.floor(Number(sortInp.value) || 0));
      const next = isNew ? [...DS, work] : DS.map((e, i) => (i === index ? work : e));
      const release = busyBtn(saveBtn);
      const r = await req('/api/v2/admin/config', { method: 'POST', body: { aiDownstream: next } });
      release();
      if (!r.ok) {
        fId.setErr(failMsg(r));
        toast(failMsg(r), 'error');
        return;
      }
      toast(t('c.common.saved'));
      d.close();
      await loadPage();
    });

    d.body.append(
      fId, fLabel, fSort,
      el('div', { class: 'kt-field' }, el('label', { text: t('c.ai.pr.enabled') }), enSw.root),
      chainHead,
      el('div', { class: 'c-form-grid' }, field(t('c.ai.ds.pickChan'), chanSel), fModel),
      el('div', { class: 'c-toolbar' }, addTargetBtn),
      chainList,
      el('div', { class: 'c-form-actions' }, saveBtn),
    );
    idInp.focus();
  }

  /* ---------- C 档位×模型矩阵（aiPlanModels：未配置=全量；勾选即列表；行=下游 id 优先） ---------- */
  function paintMatrixCard(body) {
    body.replaceChildren(skeleton(3));
    (async () => {
      const [rDs, rPlans] = await Promise.all([
        req('/api/v2/admin/ai/downstream'),
        req('/api/v2/plans'),
      ]);
      if (rDs.status === 401) return;
      if (!rDs.ok || !rDs.json || !rPlans.ok || !rPlans.json) {
        body.replaceChildren(errorState(failMsg(rDs.ok ? rPlans : rDs), () => paintMatrixCard(body)));
        return;
      }
      const planKeys = Object.keys(rPlans.json?.plans ?? {});
      const planNames = rPlans.json?.plans ?? {};
      const planModels = rDs.json?.planModels ?? {};
      // 模型行（与 /api/v2/ai/models 同源口径）：下游映射已配置 = 下游 id（enabled，sort 序）；
      // 未配置 = 通道并集；无通道回落旧白名单（overview.ai.models，local 现状可编辑）
      const dsEntries = (rDs.json?.downstream ?? []).filter((e) => e.enabled)
        .sort((a, b) => a.sort - b.sort);
      let modelRows = dsEntries.map((e) => ({ id: e.id, label: e.label }));
      if (!modelRows.length) {
        const channels = (rDs.json?.channels ?? []).filter((c) => c.enabled);
        const seen = new Set();
        const union = [];
        for (const ch of channels) {
          for (const m of ch.models ?? []) {
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            union.push(m);
          }
        }
        modelRows = union;
        if (!modelRows.length && !channels.length) {
          const ov = await req('/api/v2/admin/metrics/overview');
          if (ov.ok && ov.json) modelRows = (ov.json?.ai?.models ?? []).map((id) => ({ id }));
        }
      }
      if (!modelRows.length || !planKeys.length) {
        body.replaceChildren(el('p', { class: 'hint', text: t('c.ai.mx.empty') }));
        return;
      }
      // 状态：planModels 空 = 未配置 = 全勾选展示；否则按映射（含空列表=全不勾）
      const configured = Object.keys(planModels).length > 0;
      const state = {}; // state[plan] = Set(modelId)
      for (const p of planKeys) {
        state[p] = new Set(configured ? (planModels[p] ?? []) : modelRows.map((m) => m.id));
      }

      const grid = el('div', { class: 'c-model-list' });
      // 表头与数据行同构：模型名列 b 加 c-mx-model（flex:1），档位列复用 c-mx-cell 定宽槽，
      // 保证表头标签与下方开关列一一对齐（R1-visual #2 修复）。
      const headRow = el('div', { class: 'c-model-row' });
      headRow.append(el('span', { class: 'c-model-rank', text: '' }));
      headRow.append(el('b', { class: 'c-mx-model', text: t('c.ai.mx.model') }));
      for (const p of planKeys) {
        headRow.append(el('span', { class: 'hint c-mx-cell c-mx-head', title: (planNames[p]?.name ?? p) + ` (${p})`, text: planNames[p]?.name ?? p }));
      }
      grid.append(headRow);
      modelRows.forEach((m, i) => {
        const row = el('div', { class: 'c-model-row' });
        row.append(el('span', { class: 'c-model-rank', text: String(i + 1) }));
        row.append(el('code', { text: m.id + (m.label && m.label !== m.id ? ` · ${m.label}` : '') }));
        for (const p of planKeys) {
          const sw = switchEl(state[p].has(m.id), (on) => {
            if (on) state[p].add(m.id);
            else state[p].delete(m.id);
          });
          sw.root.classList.add('c-mx-cell');
          row.append(sw.root);
        }
        grid.append(row);
      });

      const saveBtn = el('button', { class: 'kt-btn primary', text: t('c.common.save') });
      saveBtn.addEventListener('click', async () => {
        const mapping = {};
        for (const p of planKeys) mapping[p] = [...state[p]];
        const release = busyBtn(saveBtn);
        const r = await req('/api/v2/admin/config', { method: 'POST', body: { aiPlanModels: mapping } });
        release();
        if (r.ok) {
          // 迭代四：部分 id 不在模型目录 → 服务端允许保存但回传 aiPlanModelsUnknown，就地警示
          const unknown = r.json && r.json.aiPlanModelsUnknown;
          if (unknown && Object.keys(unknown).length) {
            const detail = Object.entries(unknown).map(([p, ids]) => p + ': ' + ids.join(', ')).join('；');
            toast(t('c.ai.mx.unknownWarn') + ' ' + detail, 'error');
          } else {
            toast(t('c.common.saved'));
          }
        } else {
          // 400（映射整体指向目录外）→ failMsg 展示服务端双语说明
          toast(failMsg(r), 'error');
        }
      });
      const clearBtn = el('button', { class: 'kt-btn', text: t('c.ai.mx.clear') });
      clearBtn.addEventListener('click', async () => {
        // 清除映射：空对象 = 未配置 = 各档全量（服务端 runtime-config 语义）
        const release = busyBtn(clearBtn);
        const r = await req('/api/v2/admin/config', { method: 'POST', body: { aiPlanModels: {} } });
        release();
        if (r.ok) {
          toast(t('c.common.saved'));
          paintMatrixCard(body);
        } else {
          toast(failMsg(r), 'error');
        }
      });
      body.replaceChildren(grid, el('div', { class: 'c-form-actions' }, clearBtn, saveBtn));
    })();
  }
}
