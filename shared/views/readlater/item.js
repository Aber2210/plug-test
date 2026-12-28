// 稍后读条目行（P2-3）：纯渲染 + 事件回调注入，插件与 Web 共用。
// ctx = {
//   ui: { el, t, favicon, rlIconBtn, buildMenuButton, confirmDialog, toast },
//   summary: { createSummaryBlock, deps },        // 见 summary.js
//   state: { groups, selected:Set, showUrl:boolean, featOn(fn) },
//   actions: {
//     open(item), toggleRead(item, read), edit(item), remove(item),
//     summarize(item, btn), ask(item), select(item, checked),
//     moveGroup(item, gid), exportAs(item, 'md'|'csv'), openOriginal(item),
//     send(item, 'obsidian'|'notion'), locked(label)
//   }
// }
export function createItemNode(item, ctx) {
  const { el, t, favicon, rlIconBtn, buildMenuButton, fmtTime } = ctx.ui;
  const { groups = [], selected, showUrl, featOn } = ctx.state;
  const A = ctx.actions;
  const read = item.readAt > 0;

  const faviconImg = el('img', { class: 'favicon', src: favicon(item.url) || '', alt: '' });
  faviconImg.addEventListener('error', () => faviconImg.remove());

  const summary = ctx.summary.createSummaryBlock(item, ctx.summary.deps);

  const note = item.note ? el('div', { class: 'note' }, `📝 ${item.note}`) : null;
  const tags = (item.tags && item.tags.length)
    ? el('div', { class: 'note' }, `🏷 ${item.tags.join(' · ')}`) : null;

  const aiBtn = !A.summarize ? null : rlIconBtn('aiSummary', t('rl.aiSummary').replace(/^[^\w\u4e00-\u9fff]+/, ''), (e) => A.summarize(item, e.currentTarget));
  if (aiBtn && item.aiSummary) aiBtn.classList.add('has-data');   // 已有摘要：星形点亮

  const askBtn = !A.ask ? null : rlIconBtn('askAi', t('rl.rowAsk'), () => A.ask(item));

  const pick = el('input', { type: 'checkbox', class: 'rl-pick', 'aria-label': t('rl.pickTitle') });
  pick.checked = selected.has(String(item.id));
  pick.addEventListener('change', () => A.select(item, pick.checked));

  // 分组色条：一眼看出条目属于哪个分组
  const g = groups.find((x) => x.id === item.groupId);
  const stripeStyle = g && g.color ? `border-left:3px solid ${g.color};padding-left:.9rem` : '';

  return el('li', { class: `kt-item${read ? ' read' : ''}${g ? ' grouped' : ''}`, 'data-id': item.id, draggable: 'true', style: stripeStyle },
    pick,
    faviconImg,
    el('div', { class: 'meta' },
      el('a', {
        class: 'title', href: item.url, target: '_blank', title: t('rl.readerTitle'),
        onclick: (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); A.open(item); },
      }, item.title || item.url),
      showUrl
        ? el('span', { class: 'url' }, t('rl.savedAtWith', item.url, fmtTime(item.addedAt)))
        : el('span', { class: 'url' }, t('rl.savedAt', fmtTime(item.addedAt))),
      tags,
      note,
      (summary && summary.node) || el('span')),
    el('div', { class: 'ops' },
      el('span', { class: `kt-badge ${read ? 'done' : 'wait'}` }, read ? t('rl.read') : t('rl.unread')),
      read
        ? rlIconBtn('markUnread', t('rl.markUnread'), () => A.toggleRead(item, false), 'rl-mark is-read')
        : rlIconBtn('markRead', t('rl.markRead'), () => A.toggleRead(item, true), 'rl-mark'),
      aiBtn,
      askBtn,
      A.edit ? rlIconBtn('edit', t('rl.editTitleHint'), () => A.edit(item)) : null,
      rlIconBtn('del', t('rl.delete'), () => A.remove(item), 'danger'),
      (function () {
        // 无可用动作时不渲染「…」按钮（Web 只接子集时不留空菜单）
        const menu = (function () {
        // 能力守卫（P2-6）：动作未注入则不渲染对应入口，Web 端只接子集时不会出现「点了没反应」
        const menu = [];
        if (A.moveGroup) {
          menu.push({
            label: t('rl.moveToGroup'), icon: '🗂',
            children: (function () {
              const out = [];
              if (item.groupId) out.push({ label: t('rl.groupNone'), icon: '↩', onclick: () => A.moveGroup(item, '') });
              for (const grp of groups) {
                if (grp.id === item.groupId) continue;
                out.push({ label: grp.name, icon: '→', onclick: () => A.moveGroup(item, grp.id) });
              }
              if (!out.length) out.push({ label: t('rl.groupNone'), icon: '—', onclick: () => {} });
              return out;
            })(),
          });
        }
        if (A.exportAs || A.openOriginal) {
          const kids = [];
          if (A.exportAs) {
            kids.push({ label: 'Markdown', icon: '⤓', onclick: () => A.exportAs(item, 'md') });
            kids.push({ label: 'CSV', icon: '⤓', onclick: () => A.exportAs(item, 'csv') });
          }
          if (A.openOriginal) kids.push({ label: t('rl.readerOpenOriginal'), icon: '↗', onclick: () => A.openOriginal(item) });
          menu.push({ label: t('rl.exportTo'), icon: '⤓', children: kids });
        }
        if (A.send) {
          if (menu.length) menu.push({ sep: true });
          menu.push({ header: t('rl.sendTo') });
          menu.push(featOn('integrations')
            ? { label: 'Obsidian', icon: '↗', title: t('rl.sendObsidian'), onclick: () => A.send(item, 'obsidian') }
            : { label: 'Obsidian', icon: '⊘', onclick: () => A.locked('Obsidian') });
          menu.push(featOn('integrations')
            ? { label: 'Notion', icon: '↗', title: t('rl.sendNotion'), onclick: () => A.send(item, 'notion') }
            : { label: 'Notion', icon: '⊘', onclick: () => A.locked('Notion') });
        }
        return menu;
        })();
        if (!menu.length) return null;
        return buildMenuButton('…', menu, {
          class: 'rl-more',
          triggerHtml: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><circle cx="3.2" cy="7.2" r="1.3"/><circle cx="8" cy="7.2" r="1.3"/><circle cx="12.8" cy="7.2" r="1.3"/></svg>',
          ariaLabel: t('rl.moreActions'),
        });
      })()));
}
