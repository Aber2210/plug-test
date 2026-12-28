# shared/：插件与 Web 共用的视图层

## 结构

```
shared/
├─ tokens.css                     设计令牌（颜色/语义），唯一来源
└─ views/
   ├─ readlater/
   │  ├─ logic.js                 筛选/排序/拖动重排（纯函数，可单测）
   │  ├─ adapter.js               数据契约 + 内存实现 + assertAdapter 校验
   │  ├─ summary.js               AI 摘要折叠块（三件套按钮）
   │  ├─ item.js                  条目行（能力守卫：动作缺失即隐藏入口）
   │  ├─ icons.js                 图标集 + createIconButton
   │  ├─ readlater.css            组件样式
   │  └─ README.md                ctx / 字段 / adapter 契约
   └─ chat/
      ├─ md.js                    零依赖白名单 Markdown
      ├─ ops.js                   消息操作按钮工厂
      ├─ message.js               消息节点（bubble + ops + body 句柄）
      └─ chat.css                 聊天样式
```

## 规则（硬约束）

1. **不得引用 `chrome.*`**：共享层不知道自己在插件里还是网页里。
2. **不得读模块级状态**：所需状态与回调一律由调用方注入（`ctx` / `deps`）。
3. **不得硬编码颜色**：用 `var(--token)`；渠道品牌色例外。
4. **DOM 构造器由外部传入**（`el`、`createIconButton(el, ...)`），共享层不 import 任一端的 UI 模块。
5. **样式随组件走**：组件 CSS 放在同目录，由两端分别 import。

## 两端的加载方式

| 端 | 页面 | 共享件来源 |
|---|---|---|
| 插件 | `moox.html` / 各页面模块 | 直接 `import '../shared/...'`，`css/ui.css` 里 `@import` |
| Web | `server/src/web/app`、`assistant` | 由 `tools/sync-tokens.mjs` 复制到 `server/src/web/shared/` |

`tools/check-tokens.mjs` 会逐字节校验两端副本，漂移即失败；修改共享件后必须执行：

```
node tools/sync-tokens.mjs && node tools/check-tokens.mjs
```

## 新增一个共享组件的步骤

1. 先确认两端都要用，且差异只在数据来源与回调（不是“以后可能用”）。
2. 放 `shared/views/<domain>/`，按上面的规则写。
3. 插件先接入并回归（单消费者验证）。
4. 再接 Web（第二消费者），差异写进该目录的 README。
5. 把文件加入 `tools/sync-tokens.mjs` 的分发清单与 `check-tokens.mjs` 的校验清单。

## 当前消费者

| 组件 | 插件 | Web |
|---|---|---|
| readlater logic/adapter | ✅ | ✅（快照适配） |
| readlater item/summary/icons | ✅ | ✅ |
| chat md/ops/message | ✅ | ✅ |
| tokens | ✅ | ✅ |
