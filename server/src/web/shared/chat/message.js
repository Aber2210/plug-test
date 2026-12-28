// 聊天消息节点（P3-2a）：气泡 + Markdown + 操作行。
// 职责仅渲染；编辑/重试/删除/复制等行为由调用方注入，便于插件与 Web 复用。
//
// ctx = {
//   el, t, renderMarkdown, messageOps,        // messageOps: (className, actions) => HTMLElement
//   copyText, stripMarkdown, exportMarkdownAsPdf, toast,
//   canRedo?, canEdit?, canDelete?,           // 默认 true，调用方按状态传
//   title?,                                    // 导出 PDF 用的会话标题
//   actions: { regenerate?, edit?, remove?, exportPdfTitle? }
// }
// 返回 { bubble, ops, body }：body 仅 assistant 有（供流式增量更新）；调用方按顺序 append bubble/ops

export function createMessageNode(m, ctx) {
  const {
    el, t, renderMarkdown, messageOps, copyText, stripMarkdown,
    exportMarkdownAsPdf, toast,
  } = ctx;
  const isUser = m.role === 'user';
  const canRedo = ctx.canRedo !== false;
  const canEdit = ctx.canEdit !== false;
  const canDelete = ctx.canDelete !== false;

  const bubble = el('div', { class: `msg ${m.role}` });
  let body = null;
  if (!isUser) {
    body = el('div', { class: 'ai-msgtext ai-md' });
    body.innerHTML = renderMarkdown(m.content);
    bubble.appendChild(body);
  } else {
    bubble.appendChild(el('div', { class: 'ai-msgtext' }, m.content));
  }

  const actions = [{
    name: 'copy', label: t('ai.tipCopyPlain'),
    onClick: async () => {
      const ok = await copyText(stripMarkdown(m.content));
      toast(ok ? t('ai.copied') : t('common.opFailed', 'clipboard'), ok ? 'ok' : 'error');
    },
  }];

  // 导出 Markdown / PDF 只对回答开放：提问是用户自己写的原文，复制即可
  if (!isUser) {
    actions.push({
      name: 'copyMd', label: t('ai.tipCopyMd'),
      onClick: async () => {
        const ok = await copyText(m.content);
        toast(ok ? t('ai.copied') : t('common.opFailed', 'clipboard'), ok ? 'ok' : 'error');
      },
    });
    if (exportMarkdownAsPdf) {
      actions.push({
        name: 'pdf', label: t('ai.tipPdf'),
        onClick: () => exportMarkdownAsPdf(m.content, ctx.title || ''),
      });
    }
  }

  if (!isUser && canRedo && ctx.actions.regenerate) {
    actions.push({ name: 'redo', label: t('ai.tipRedo'), onClick: () => ctx.actions.regenerate() });
  }

  if (isUser && canEdit && ctx.actions.edit) {
    actions.push({ name: 'edit', label: t('rlai.tipEdit'), onClick: () => ctx.actions.edit(m) });
  }

  if (canDelete && ctx.actions.remove) {
    actions.push({ name: 'del', label: t('rlai.tipDelete'), onClick: () => ctx.actions.remove(m) });
  }

  const ops = messageOps('ai-msgops ' + (isUser ? 'user' : 'ai'), actions);
  return { bubble, ops, body };
}
