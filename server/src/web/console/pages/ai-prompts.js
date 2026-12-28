// 提示词库页（B43 控制台拆页，2026-11-06；内容整体迁自旧「AI 运营」单页 D 卡）：
// admin CRUD（title/content/sort/enabled）+ 能力边界说明行——Skill 已并入提示词库
// （一次性语义 = 行内「仅用一次」标注，v5 裁决 #25）、服务端 MCP 管理已裁剪
// （透传代理无工具执行循环，触发重评条件见 CONTRACT §10.14「B43 裁剪决策」）。
// 数据源：/api/v2/admin/ai/prompts；用户侧 GET /api/v2/ai/prompts 仅 enabled（sort 升序）。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import {
  card, skeleton, errorState, toast, badge, modal,
  icon as ico,
} from '../ui.js';

export const id = 'ai-prompts';
export const navKey = 'c.nav.aiPrompts';
export const icon = 'ai';

export async function render(container) {
  /* ---------- 能力边界说明（B43 裁剪决策的 UI 出口：仅此一行，不设管理面） ---------- */
  container.append(el('div', { class: 'mx-warn' }, ico('ai', 'c-ico'), el('span', { text: t('c.ai.pr.boundary') })));

  /* ---------- 提示词库 CRUD ---------- */
  const promptBody = el('div', {});
  container.append(card(t('c.ai.pr.title'), { hint: t('c.ai.pr.hint'), body: promptBody }));
  paintPromptsCard(promptBody);

  function paintPromptsCard(body) {
    body.replaceChildren(skeleton(3));
    (async () => {
      const r = await req('/api/v2/admin/ai/prompts');
      if (r.status === 401) return;
      if (!r.ok || !r.json) {
        body.replaceChildren(errorState(failMsg(r), () => paintPromptsCard(body)));
        return;
      }
      const prompts = r.json.prompts ?? [];
      const root = el('div', {});
      const addBtn = el('button', { class: 'kt-btn primary', text: t('c.ai.pr.add') });
      addBtn.addEventListener('click', () => promptModal(null).then((ok) => { if (ok) paintPromptsCard(body); }));
      root.append(el('div', { class: 'c-toolbar' }, addBtn));
      if (!prompts.length) root.append(el('p', { class: 'hint', text: t('c.ai.pr.empty') }));
      for (const p of prompts) {
        const head = el('div', { class: 'c-toolbar' });
        head.append(el('b', { text: p.title }));
        head.append(badge(p.enabled ? t('c.ai.pr.on') : t('c.ai.pr.off'), p.enabled ? 'ok' : 'warn'));
        head.append(el('span', { class: 'hint', text: `#${p.sort}` }));
        const right = el('div', { class: 'c-toolbar' });
        const editBtn = el('button', { class: 'kt-btn', text: t('c.ai.pr.edit') });
        editBtn.addEventListener('click', () => promptModal(p).then((ok) => { if (ok) paintPromptsCard(body); }));
        const delBtn = el('button', { class: 'kt-btn ghost danger c-icon-btn', 'aria-label': t('c.ai.remove'), title: t('c.ai.remove'), text: '✕' });
        delBtn.addEventListener('click', async () => {
          const v = await modal({
            title: t('c.ai.pr.delete'),
            message: t('c.ai.pr.deleteConfirm', [p.title]),
            danger: true,
            confirmText: t('c.common.delete'),
          });
          if (!v) return;
          const r2 = await req(`/api/v2/admin/ai/prompts/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
          if (r2.ok) {
            toast(t('c.common.saved'));
            paintPromptsCard(body);
          } else {
            toast(failMsg(r2), 'error');
          }
        });
        right.append(editBtn, delBtn);
        const preview = el('p', { class: 'hint', text: p.content.length > 120 ? p.content.slice(0, 120) + '…' : p.content });
        const row = el('div', { class: 'c-model-row' }, head, right);
        root.append(el('div', { class: 'c-model-list' }, row, preview));
      }
      body.replaceChildren(root);
    })();
  }

  /** 新建/编辑提示词 modal（title/content/sort/enabled） */
  async function promptModal(p) {
    const isEdit = Boolean(p);
    const values = await modal({
      title: isEdit ? t('c.ai.pr.edit') : t('c.ai.pr.add'),
      fields: [
        { key: 'title', label: t('c.ai.pr.titleField'), required: true, value: p?.title ?? '' },
        { key: 'content', label: t('c.ai.pr.content'), type: 'textarea', required: true, value: p?.content ?? '' },
        { key: 'sort', label: t('c.ai.pr.sort'), value: String(p?.sort ?? 0) },
        {
          key: 'enabled', label: t('c.ai.pr.enabled'), type: 'select',
          value: String(p?.enabled ?? true), options: [['true', t('c.ai.pr.on')], ['false', t('c.ai.pr.off')]],
        },
      ],
      confirmText: t('c.common.save'),
      onConfirm: async (v) => {
        const body = {
          title: v.title,
          content: v.content,
          sort: Number(v.sort) || 0,
          enabled: v.enabled === 'true',
        };
        const r = isEdit
          ? await req(`/api/v2/admin/ai/prompts/${encodeURIComponent(p.id)}`, { method: 'PUT', body })
          : await req('/api/v2/admin/ai/prompts', { method: 'POST', body });
        if (!r.ok) {
          toast(failMsg(r), 'error');
          return false;
        }
        toast(t('c.common.saved'));
        return true;
      },
    });
    return Boolean(values);
  }
}
