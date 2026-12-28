// 稍后读条目里的「AI 摘要折叠块」（P2-2）：纯渲染，依赖全部注入。
// 插件与 Web 共用；不读 chrome.*、不读模块级状态。
//
// deps = {
//   el, t, renderMarkdown,          // DOM 构造与 Markdown 渲染
//   rlIconBtn,                      // (name, label, onclick, cls) => HTMLElement
//   copyText, stripMarkdown,        // 复制能力
//   exportMarkdownAsPdf,            // (md, title) => void
//   toast,                          // (msg, kind) => void
// }
// 返回 { node, body } 或 null（无摘要）

export function createSummaryBlock(item, deps) {
  const { el, t, renderMarkdown, rlIconBtn, copyText, stripMarkdown, exportMarkdownAsPdf, toast } = deps;
  if (!item || !item.aiSummary) return null;

  const body = el('div', { class: 'summary ai-md', html: renderMarkdown(item.aiSummary) });
  const toggle = el('button', {
    class: 'summary-toggle', type: 'button', 'aria-expanded': 'false',
    onclick: () => {
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', open ? 'false' : 'true');
      toggle.textContent = open ? t('rl.summaryExpand') : t('rl.summaryCollapse');
      body.classList.toggle('open');
    },
  }, t('rl.summaryExpand'));

  // 三件套：复制纯文本 / 复制 Markdown / 导出 PDF
  // 用 mx-ib 而非 rl-ib：rl-ib 的尺寸样式作用域是 .kt-item .ops，放进摘要区会退回浏览器默认按钮
  const mxBtn = (name, label, onclick) => rlIconBtn(name, label, onclick, 'mx-ib');
  const tools = el('div', { class: 'rl-sum-tools' },
    mxBtn('copy', t('ai.tipCopyPlain'), async () => {
      const ok = await copyText(stripMarkdown(item.aiSummary));
      toast(ok ? t('ai.copied') : t('common.opFailed', 'clipboard'), ok ? 'ok' : 'error');
    }),
    mxBtn('copyMd', t('ai.tipCopyMd'), async () => {
      const ok = await copyText(item.aiSummary);
      toast(ok ? t('ai.copied') : t('common.opFailed', 'clipboard'), ok ? 'ok' : 'error');
    }),
    mxBtn('pdf', t('ai.tipPdf'), () => exportMarkdownAsPdf(item.aiSummary, item.title || item.url)));
  body.appendChild(tools);

  return { node: el('div', { class: 'summary-wrap' }, toggle, body), body };
}
