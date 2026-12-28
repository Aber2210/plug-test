# shared/views/readlater

插件与 Web 共用的稍后读视图层。约束：**不读 `chrome.*`、不读模块级状态**，全部依赖由调用方注入。

## 已共享

| 文件 | 导出 | 职责 |
|---|---|---|
| `logic.js` | `filterItems` / `sortForView` / `computeReorder` / `orderMap` | 筛选、排序、拖动重排计算（纯函数，可单测） |
| `summary.js` | `createSummaryBlock(item, deps)` | AI 摘要折叠块 + 三件套（复制/复制 MD/PDF） |
| `item.js` | `createItemNode(item, ctx)` | 条目行：勾选、图标、标题、标签、备注、摘要、操作条、「…」菜单 |

## 行组件 ctx 契约

```js
createItemNode(item, {
  ui: { el, t, favicon, rlIconBtn, buildMenuButton, confirmDialog, toast, fmtTime },
  summary: { createSummaryBlock, deps },   // deps 见 summary.js
  state: { groups, selected: Set, showUrl, featOn },
  actions: {
    open(item), toggleRead(item, read), edit(item), remove(item),
    summarize(item, btn), ask(item), select(item, checked),
    moveGroup(item, gid), exportAs(item, 'md'|'csv'), openOriginal(item),
    send(item, 'obsidian'|'notion'), locked(label),
  },
})
```

字段契约：`{ id, title, url, tags[], groupId, order, addedAt, readAt, note, aiSummary }`。

## 下一步：数据适配器（P2-4）

视图要跑在 Web 上，还差一个 store 接口。计划：

```js
// 插件实现：IndexedDB + sendMsg('readlater.*')
// Web 实现：REST（/api/v2/rl/article、/api/v2/sync）
export const adapter = {
  list(),                       // → Item[]
  update(id, patch),            // 已读/标签/备注/分组
  remove(id),
  batch({ ids, action, ... }),  // order / group / read / tags
}
```

差异点（必须在 adapter 内消化，不能泄漏到视图）：

- 插件写入后靠 SW 广播 `mx-data-changed` 刷新；Web 用 SSE + 本地乐观更新
- 排序 `order` 在插件是条目字段，在 Web 需经 `/sync` 快照提交
- 权限/配额错误：插件读 `errmsg`，Web 读 `error.code`（403/413）
