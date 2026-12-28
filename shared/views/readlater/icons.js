// 稍后读图标集（P2-7）：SVG 常量 + 按钮工厂，插件与 Web 共用。
// 工厂接收 el（DOM 构造器），避免依赖某个页面的 UI 模块。
export const RL_ICONS = {
  markRead: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6"/><path d="M5.4 8.2l1.8 1.8 3.4-3.6"/></svg>',
  markUnread: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.2l2.1 1.3"/></svg>',
  aiSummary: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M8 2.2l1.5 3.6 3.6 1.5-3.6 1.5L8 12.4 6.5 8.8 2.9 7.3l3.6-1.5z"/></svg>',
  askAi: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M13 8.4c0 2.5-2.2 4.5-5 4.5-.7 0-1.4-.1-2-.4L3.2 13.4l.8-2.3A4.3 4.3 0 013 8.4C3 5.9 5.2 4 8 4s5 1.9 5 4.4z"/></svg>',
  edit: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M11.2 2.8l2 2L6 12H4v-2z"/></svg>',
  del: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3 5h10M6.5 5V3.6h3V5M5 5l.6 8h4.8L11 5"/></svg>',
  copy: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="7.2" y="7.2" width="8.6" height="8.6" rx="2.4"/><rect x="4.2" y="4.2" width="8.6" height="8.6" rx="2.4"/></svg>',
  copyMd: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="3.2" y="4.4" width="13.6" height="11.2" rx="2.6"/><path d="M6.6 13.2V7.4l3.4 3.6 3.4-3.6v5.8"/></svg>',
  pdf: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="3.2" y="4.4" width="13.6" height="11.2" rx="2.6"/><path d="M6.8 13.2l3.2-6.4 3.2 6.4M7.9 11.2h4.2"/></svg>',
  tag: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3.6 10.4V4.6a1 1 0 011-1h5.8l6 6a1.4 1.4 0 010 2l-4.8 4.8a1.4 1.4 0 01-2 0z"/><circle cx="7.2" cy="7.2" r="1.2"/></svg>',
  move: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3.2 6.2a1.4 1.4 0 011.4-1.4h3l1.4 1.8h5.4a1.4 1.4 0 011.4 1.4v6a1.4 1.4 0 01-1.4 1.4H4.6a1.4 1.4 0 01-1.4-1.4z"/><path d="M8.4 11.4h3.6M10.2 9.8l1.8 1.6-1.8 1.6"/></svg>',
  export: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M10 3.4v8.2M6.6 8.4L10 11.8l3.4-3.4"/><path d="M4.2 14.2v1.6h11.6v-1.6"/></svg>',
  clear: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M5.6 5.6l8.8 8.8M14.4 5.6l-8.8 8.8"/></svg>',
};

/** 图标按钮：tooltip 走 data-tip（CSS ::after），aria-label 供读屏 */
export function createIconButton(el, name, label, onclick, cls = '') {
  return el('button', { class: `rl-ib ${cls}`.trim(), type: 'button', 'aria-label': label, 'data-tip': label, html: RL_ICONS[name], onclick });
}
