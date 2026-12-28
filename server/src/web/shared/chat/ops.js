// 消息操作按钮（U-04，2026-11-28；P3-1 移入 shared）
// 助手页、悬浮助手与 Web 端共用同一套图标与构造，避免多处各写一份导致漂移。
// 设计：工厂注入 el（DOM 构造器），共享层不绑定某个页面的 UI 模块。

// 统一 18px / 1.5 描边，与列表行图标同规格
export const MSG_OPS_ICONS = {
  copy: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="7.2" y="7.2" width="8.6" height="8.6" rx="2.4"/><rect x="4.2" y="4.2" width="8.6" height="8.6" rx="2.4"/></svg>',
  copyMd: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="3.2" y="4.4" width="13.6" height="11.2" rx="2.6"/><path d="M6.6 13.2V7.4l3.4 3.6 3.4-3.6v5.8"/></svg>',
  pdf: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="3.2" y="4.4" width="13.6" height="11.2" rx="2.6"/><path d="M6.8 13.2l3.2-6.4 3.2 6.4M7.9 11.2h4.2"/></svg>',
  save: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M4.6 3.6h8.2l3 3v9.8H4.6z"/><path d="M7.4 3.6v4.2h5V3.6M7.4 16.4v-4.6h5.2v4.6"/></svg>',
  redo: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.6 10a5.4 5.4 0 109.4-3.6"/><path d="M14.6 3.4v3.4h-3.4"/></svg>',
  edit: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M13.6 3.6l2.8 2.8L7.2 15.6H4.4v-2.8z"/></svg>',
  del: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3.6 5.6h12.8M7.4 5.6V3.8h5.2v1.8M5.6 5.6l.7 10.4h7.4l.7-10.4"/></svg>',
};

/** 绑定 DOM 构造器，返回 { opBtn, messageOps } */
export function makeMessageOps(el) {
  const opBtn = (name, label, onclick, cls = '') =>
    el('button', { class: 'mx-ib' + (cls ? ' ' + cls : ''), type: 'button', 'aria-label': label, 'data-tip': label, html: MSG_OPS_ICONS[name] || '', onclick });

  // actions: [{ name, label, onClick, cls? }]
  const messageOps = (className, actions) => {
    const box = el('div', { class: className });
    for (const a of actions) if (a) box.appendChild(opBtn(a.name, a.label, a.onClick, a.cls));
    return box;
  };
  return { opBtn, messageOps };
}
