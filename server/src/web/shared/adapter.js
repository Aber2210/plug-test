// 稍后读数据适配器契约（P2-4）
// 视图只依赖这里定义的方法；插件用 IndexedDB+sendMsg 实现，Web 用 REST 实现。
// 约定：所有方法都是 async；失败抛错，由调用方 toast；不得返回 DOM 相关对象。

/**
 * @typedef {object} RlItem
 * @property {string} id
 * @property {string} url
 * @property {string} title
 * @property {number} addedAt
 * @property {number} updatedAt
 * @property {number} readAt
 * @property {string[]} tags
 * @property {string} note
 * @property {string} aiSummary
 * @property {string} [groupId]
 * @property {number} [order]
 */

/**
 * @typedef {object} RlAdapter
 * @property {() => Promise<RlItem[]>} list
 * @property {(id: string, patch: Partial<RlItem>) => Promise<void>} update
 * @property {(id: string) => Promise<void>} remove
 * @property {(payload: {ids: string[], action: 'order'|'group'|'read'|'tags', [k: string]: unknown}) => Promise<void>} batch
 */

/** 运行时校验：缺方法直接抛，避免“视图静默不更新”这种难查的问题 */
export function assertAdapter(a) {
  const need = ['list', 'update', 'remove', 'batch'];
  const missing = need.filter((k) => typeof a?.[k] !== 'function');
  if (missing.length) throw new Error('rl adapter missing: ' + missing.join(','));
  return a;
}

/** 内存实现：单测与本地演示用；语义与插件侧一致（updatedAt 刷新、order 连续编号） */
export function createMemoryAdapter(seed = []) {
  /** @type {RlItem[]} */
  let items = seed.map((x) => ({ tags: [], note: '', aiSummary: '', readAt: 0, ...x }));
  const touch = (it) => { it.updatedAt = Date.now(); };
  return assertAdapter({
    async list() { return items.map((x) => ({ ...x, tags: [...(x.tags || [])] })); },
    async update(id, patch) {
      const it = items.find((x) => String(x.id) === String(id));
      if (!it) throw new Error('not found: ' + id);
      Object.assign(it, patch);
      touch(it);
    },
    async remove(id) {
      items = items.filter((x) => String(x.id) !== String(id));
    },
    async batch({ ids, action, ...rest }) {
      const set = new Set((ids || []).map(String));
      const hit = items.filter((x) => set.has(String(x.id)));
      for (const it of hit) {
        if (action === 'order' && rest.orders) it.order = rest.orders[it.id];
        if (action === 'group') it.groupId = rest.groupId || '';
        if (action === 'read') it.readAt = rest.read ? Date.now() : 0;
        if (action === 'tags') it.tags = Array.isArray(rest.tags) ? rest.tags.slice() : it.tags;
        touch(it);
      }
    },
  });
}
