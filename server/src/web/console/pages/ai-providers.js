// 上游 Provider 页（B43 控制台拆页，2026-11-06；内容整体迁自旧「AI 运营」单页 A/B 两卡）：
// A 上游配置卡（旧 env 上游，local 无通道回落语义保留；Key 只写留空不变）
// B 通道卡：多协议（openai/anthropic/gemini）通道 CRUD + enabled 生效开关（即时生效）+ priority
//    + fetch models（按协议拉取归一，模型 chips 展示）+ 手录模型（id|别名）+ 删除确认（modal danger）
// 数据源：/api/v2/admin/metrics/overview（ai.upstreamConfigured）、/api/v2/admin/ai/channels。
// 安全红线：通道 Key 与旧上游 Key 只写不回显（响应仅 hasKey 形态）——输入框一律留空提交=不变。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, skeleton, errorState, toast, badge, field, busyBtn, modal,
  icon as ico,
} from '../ui.js';

export const id = 'ai-providers';
export const navKey = 'c.nav.aiProviders';
export const icon = 'ai';

const PROTOCOLS = ['openai', 'anthropic', 'gemini'];

export async function render(container) {
  /* ---------- A 上游配置卡（旧 env/管理台上游；local 无通道回落语义） ---------- */
  const upBody = el('div', {});
  container.append(card(t('c.ai.upstream'), { body: upBody }));
  paintUpstreamCard(upBody);

  /* ---------- B 通道卡（多协议上游；生效开关即时生效） ---------- */
  const chanBody = el('div', {});
  container.append(card(t('c.ai.ch.title'), { hint: t('c.ai.ch.hint'), body: chanBody }));
  paintChannelsCard(chanBody);

  /* ---------- 上游配置（base 可回显；key 永不回显——占位显示形态，G18） ---------- */
  function paintUpstreamCard(body) {
    body.replaceChildren(skeleton(2));
    (async () => {
      const r = await req('/api/v2/admin/metrics/overview');
      if (r.status === 401) return;
      if (!r.ok || !r.json) {
        body.replaceChildren(errorState(failMsg(r), () => paintUpstreamCard(body)));
        return;
      }
      const ai = r.json.ai ?? {};
      const hasKey = ai.upstreamConfigured === true;
      // base 当前值：R1 不回显 base（只回形态）——留空提交 = 沙箱/不变由服务端语义决定，
      // 故 base 输入以占位提示语义、不预填（不臆造契约外字段）。
      const baseInp = el('input', { class: 'inp', type: 'text', placeholder: t('c.ai.basePh'), autocomplete: 'off', spellcheck: 'false' });
      const keyInp = el('input', { class: 'inp', type: 'password', placeholder: hasKey ? t('c.ai.keyConfigured') : t('c.ai.keyPh'), autocomplete: 'new-password' });
      const fBase = field(t('c.ai.base'), baseInp);
      const fKey = field(t('c.ai.key'), keyInp, { hint: t('c.ai.keyHint') });
      const saveBtn = el('button', { class: 'kt-btn primary', text: t('c.common.save') });
      saveBtn.addEventListener('click', async () => {
        fBase.setErr(''); fKey.setErr('');
        const base = baseInp.value.trim();
        const key = keyInp.value.trim();
        // base 留空 = 沙箱应答（服务端语义）；key 留空 = 保持不变（runtime-config 语义）
        const release = busyBtn(saveBtn);
        const r2 = await req('/api/v2/admin/config', {
          method: 'POST',
          body: { aiUpstream: { base, key } },
        });
        release();
        if (r2.ok) {
          toast(t('c.common.saved'));
          keyInp.value = '';
          keyInp.placeholder = base || hasKey || key ? t('c.ai.keyConfigured') : t('c.ai.keyMissing');
        } else {
          fBase.setErr(failMsg(r2));
          toast(failMsg(r2), 'error');
        }
      });
      const shape = el('div', { class: 'c-toolbar' },
        el('span', { class: 'hint', text: t('c.ai.shape') + ': ' }),
        badge(hasKey ? t('c.ai.keyConfigured') : t('c.ai.keyMissing'), hasKey ? 'ok' : 'warn'));
      const grid = el('div', { class: 'c-form-grid' }, fBase, fKey);
      const actions = el('div', { class: 'c-form-actions' }, saveBtn);
      body.replaceChildren(shape, grid, actions);
    })();
  }

  /* ---------- 通道卡（CRUD + 生效开关 + fetch models + 模型 chips + 删除确认） ---------- */
  function paintChannelsCard(body) {
    body.replaceChildren(skeleton(3));
    (async () => {
      const r = await req('/api/v2/admin/ai/channels');
      if (r.status === 401) return;
      if (!r.ok || !r.json) {
        body.replaceChildren(errorState(failMsg(r), () => paintChannelsCard(body)));
        return;
      }
      const channels = r.json.channels ?? [];
      const root = el('div', {});
      const addBtn = el('button', { class: 'kt-btn primary', text: t('c.ai.ch.add') });
      addBtn.addEventListener('click', () => channelModal(null).then((ok) => { if (ok) paintChannelsCard(body); }));
      root.append(el('div', { class: 'c-toolbar' }, addBtn));
      if (!channels.length) root.append(el('p', { class: 'hint', text: t('c.ai.ch.empty') }));
      for (const ch of channels) root.append(channelRow(ch, body));
      body.replaceChildren(root);
    })();
  }

  /** 单通道卡片：生效徽标 + 协议/优先级/Base + 模型 chips + 拉取/编辑/启停/删除 */
  function channelRow(ch, host) {
    const head = el('div', { class: 'c-toolbar' });
    head.append(el('b', { text: ch.name }));
    head.append(badge(ch.protocol, ''));
    // 生效状态徽标：enabled=ok（即时生效）；停用=warn（models/chat 即时剔除）
    head.append(badge(ch.enabled ? t('c.ai.ch.enabled') : t('c.ai.ch.disabled'), ch.enabled ? 'ok' : 'warn'));
    head.append(el('span', { class: 'hint', text: `#${ch.priority}` }));
    head.append(el('code', { text: ch.baseUrl || '—' }));
    const right = el('div', { class: 'c-toolbar' });

    const fetchBtn = el('button', { class: 'kt-btn', text: t('c.ai.ch.fetch') });
    fetchBtn.addEventListener('click', async () => {
      const release = busyBtn(fetchBtn, t('c.ai.ch.fetching'));
      const r = await req(`/api/v2/admin/ai/channels/${encodeURIComponent(ch.id)}/fetch-models`, { method: 'POST', body: {} });
      release();
      if (r.ok) {
        toast(t('c.common.saved'));
        paintChannelsCard(host);
      } else {
        toast(failMsg(r), 'error');
      }
    });

    const editBtn = el('button', { class: 'kt-btn', text: t('c.ai.ch.edit') });
    editBtn.addEventListener('click', () => channelModal(ch).then((ok) => { if (ok) paintChannelsCard(host); }));

    const toggleBtn = el('button', { class: 'kt-btn ghost', text: ch.enabled ? t('c.ai.ch.disable') : t('c.ai.ch.enable') });
    toggleBtn.addEventListener('click', async () => {
      const r = await req(`/api/v2/admin/ai/channels/${encodeURIComponent(ch.id)}`, {
        method: 'PUT', body: { enabled: !ch.enabled },
      });
      if (r.ok) paintChannelsCard(host);
      else toast(failMsg(r), 'error');
    });

    const delBtn = el('button', { class: 'kt-btn ghost danger c-icon-btn', 'aria-label': t('c.ai.remove'), title: t('c.ai.remove'), text: '✕' });
    delBtn.addEventListener('click', async () => {
      const v = await modal({
        title: t('c.ai.ch.delete'),
        message: t('c.ai.ch.deleteConfirm', [ch.name]),
        danger: true,
        confirmText: t('c.common.delete'),
      });
      if (!v) return;
      const r = await req(`/api/v2/admin/ai/channels/${encodeURIComponent(ch.id)}`, { method: 'DELETE' });
      if (r.ok) {
        toast(t('c.common.saved'));
        paintChannelsCard(host);
      } else {
        toast(failMsg(r), 'error');
      }
    });
    right.append(fetchBtn, editBtn, toggleBtn, delBtn);

    // 模型 chips（fetch-models 归一结果；label 有值时 title 提示）
    const chips = el('div', { class: 'c-toolbar' });
    chips.append(el('span', { class: 'hint', text: t('c.ai.ch.models') + ': ' }));
    if (!(ch.models ?? []).length) {
      chips.append(el('span', { class: 'hint', text: t('c.ai.ch.modelsEmpty') }));
    } else {
      for (const m of ch.models) {
        const b = badge(m.id, '');
        if (m.label && m.label !== m.id) b.title = m.label;
        chips.append(b);
      }
    }
    const meta = el('p', { class: 'hint', text: t('c.ai.ch.lastFetch') + ': ' + (ch.lastFetchAt ? new Date(ch.lastFetchAt).toLocaleString() : t('c.ai.ch.never')) });

    // 无标题卡（名称在 head 行内；复用 kt-card/c-card 外观令牌）
    return el('section', { class: 'kt-card c-card' }, head, right, chips, meta);
  }

  /** 新建/编辑通道 modal；确认后提交（key 只写；失败 toast 并保持弹窗）。
   *  R1-product P0-1：新增「手动录入模型」字段（逗号/换行分隔，支持 id|label 别名）——
   *  上游不实现 /models 的中转站也能配置模型清单；留空 = 创建为空（可后续 fetch-models）。 */
  async function channelModal(ch) {
    const isEdit = Boolean(ch);
    const modelsText = (ch?.models ?? []).map((m) => (m.label && m.label !== m.id ? `${m.id}|${m.label}` : m.id)).join(', ');
    const values = await modal({
      title: isEdit ? t('c.ai.ch.edit') : t('c.ai.ch.add'),
      fields: [
        { key: 'name', label: t('c.ai.ch.name'), required: true, value: ch?.name ?? '', placeholder: 'My Relay' },
        {
          key: 'protocol', label: t('c.ai.ch.protocol'), type: 'select', value: ch?.protocol ?? 'openai',
          options: PROTOCOLS.map((p) => [p, p]),
        },
        { key: 'baseUrl', label: t('c.ai.ch.baseUrl'), required: true, value: ch?.baseUrl ?? '', placeholder: t('c.ai.ch.baseUrlPh') },
        {
          key: 'key', label: t('c.ai.ch.key'), type: 'password',
          placeholder: ch?.hasKey ? t('c.ai.keyConfigured') + '；' + t('c.ai.ch.keyNew') : t('c.ai.ch.keyNew'),
        },
        { key: 'priority', label: t('c.ai.ch.priority'), value: String(ch?.priority ?? 100) },
        {
          key: 'models', label: t('c.ai.ch.models'), type: 'textarea', value: modelsText,
          placeholder: t('c.ai.ch.modelsPh'),
        },
      ],
      confirmText: t('c.common.save'),
      onConfirm: async (v) => {
        // 手录模型解析：逗号/换行/分号拆分，条目支持 id|label；空条目丢弃；整表替换语义（与 fetch-models 同）
        const models = String(v.models ?? '')
          .split(/[,;\n]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            const pipe = s.indexOf('|');
            const id = (pipe >= 0 ? s.slice(0, pipe) : s).trim();
            const label = pipe >= 0 ? s.slice(pipe + 1).trim() : '';
            return label && label !== id ? { id, label } : { id };
          })
          .filter((m) => m.id);
        const body = {
          name: v.name,
          protocol: v.protocol,
          baseUrl: v.baseUrl,
          key: v.key, // 留空 = 不变（服务端语义）
          priority: Number(v.priority) || 0,
          models, // 显式数组 = 整表替换；空数组 = 清空该通道模型（该通道随即不参与路由/目录）
        };
        const r = isEdit
          ? await req(`/api/v2/admin/ai/channels/${encodeURIComponent(ch.id)}`, { method: 'PUT', body })
          : await req('/api/v2/admin/ai/channels', { method: 'POST', body });
        if (!r.ok) {
          toast(failMsg(r), 'error');
          return false; // 弹窗保持，便于修正
        }
        toast(t('c.common.saved'));
        return true;
      },
    });
    return Boolean(values);
  }
}
