# tools/oneoff — 一次性脚本

这里的脚本**不属于构建链**，也不被任何代码引用。保留原因：可追溯当时的迁移/探针做法；需要重跑时人工执行。

| 脚本 | 用途 | 备注 |
|---|---|---|
| `scripts-flatten-v3.py` | 早期目录扁平化（v3） | 一次性迁移，产物已入库 |
| `scripts-probe-b2.py` | B2 阶段探针 | 一次性排查，结论已进文档 |
| `split-blob.mjs` | 把内联 blob 拆成 `idb-lib` + `blob-glue`（B-01 阶段 0） | 产物已入库；保留用于追溯拆分口径 |
| `patch-idb-lib.mjs` | 把单级 `V` 换成逐级版本机（B-01 阶段 1） | 同上 |
| `split-i18n.mjs` | 把 i18n 字典拆成 zh/en 两模块（A-04） | 产物已入库 |
| `split-background-trash.mjs` | 把回收站清理从 background 搬到 js/sw/trash.js（A-04） | 产物已入库 |
| `split-background-menus.mjs` | 把右键菜单从 background 搬到 js/sw/menus.js（A-04） | 产物已入库 |
| `assistant-stream-probe.mjs` | 用浏览器内 fetch mock 模拟 SSE 上游，验证 Web 助手流式增量渲染/持久化 | 凭据读 `MOOX_E2E_EMAIL` / `MOOX_E2E_PASSWORD`；`--port` 指定 CDP 端口（默认 23380），可选 `--browser-exe` 自启自关浏览器；示例 `MOOX_E2E_EMAIL=… MOOX_E2E_PASSWORD=… node tools/oneoff/assistant-stream-probe.mjs --port 23380 --base http://127.0.0.1:8787` |
| `webapp-shot.mjs` | 登录注入 Cookie 后打开 Web 页截图并输出布局探针 JSON | 凭据读 `MOOX_E2E_EMAIL` / `MOOX_E2E_PASSWORD`；输出路径走 `--out`（默认相对路径 `./webapp.png`）；示例 `MOOX_E2E_EMAIL=… MOOX_E2E_PASSWORD=… node tools/oneoff/webapp-shot.mjs --port 23380 --out ./webapp.png` |

新增一次性脚本请放这里，并在上表登记；产品代码不要从这里 import。
