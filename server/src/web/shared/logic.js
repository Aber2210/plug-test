// 稍后读纯逻辑（P2-1）：筛选/排序/重排计算。
// 约束：不依赖 DOM、不依赖 chrome.*，插件与 Web 共用。
// 字段契约：{ id, title, url, tags[], groupId, order, addedAt, readAt }

/**
 * @param {Array<object>} items
 * @param {{keyword?: string, filter?: 'all'|'unread'|'read', tagFilter?: string,
 *          groupFilter?: string, groupScope?: (id: string) => string[]}} opts
 * @returns {Array<object>} 新数组（不修改入参）
 */
export function filterItems(items, opts = {}) {
  const keyword = String(opts.keyword || '').trim().toLowerCase();
  const filter = opts.filter || 'all';
  const tagFilter = opts.tagFilter || '';
  const groupFilter = opts.groupFilter || '';
  let shown = Array.isArray(items) ? items.slice() : [];

  if (keyword) {
    shown = shown.filter((x) => `${x.title || ''}${x.url || ''}`.toLowerCase().includes(keyword));
  }
  if (filter === 'unread') shown = shown.filter((x) => !(x.readAt > 0));
  if (filter === 'read') shown = shown.filter((x) => x.readAt > 0);
  if (tagFilter) shown = shown.filter((x) => (x.tags || []).includes(tagFilter));

  if (groupFilter === '__none') {
    shown = shown.filter((x) => !x.groupId);
  } else if (groupFilter) {
    const scope = new Set((opts.groupScope ? opts.groupScope(groupFilter) : [groupFilter]).map(String));
    shown = shown.filter((x) => scope.has(String(x.groupId || '')));
  }
  return sortForView(shown);
}

/** 手动排序优先：存在显式 order 时按 order 升序；未设置的排后面，再按 addedAt 倒序 */
export function sortForView(items) {
  const arr = Array.isArray(items) ? items.slice() : [];
  if (!arr.some((x) => Number.isFinite(Number(x.order)))) return arr;
  return arr.sort((a, b) => {
    const ao = Number.isFinite(Number(a.order)) ? Number(a.order) : Number.MAX_SAFE_INTEGER;
    const bo = Number.isFinite(Number(b.order)) ? Number(b.order) : Number.MAX_SAFE_INTEGER;
    return ao - bo || (b.addedAt || 0) - (a.addedAt || 0);
  });
}

/**
 * 拖动重排：把 dragId 移到 targetId 的前/后，返回新的可见 id 顺序。
 * 任一端不在 visibleIds 中 → 返回 null（调用方保持原序）。
 * @param {string[]} visibleIds
 * @param {string} dragId
 * @param {string} targetId
 * @param {boolean} below  true=落在目标之后
 */
export function computeReorder(visibleIds, dragId, targetId, below) {
  const ids = (visibleIds || []).map(String);
  const from = ids.indexOf(String(dragId));
  if (from < 0) return null;
  ids.splice(from, 1);
  const to = ids.indexOf(String(targetId));
  if (to < 0) return null;
  ids.splice(below ? to + 1 : to, 0, String(dragId));
  return ids;
}

/** 由重排结果生成批量 order 映射：ids[i] → i */
export function orderMap(ids) {
  const out = {};
  (ids || []).forEach((id, i) => { out[String(id)] = i; });
  return out;
}
