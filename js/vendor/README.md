# js/vendor — 单文件 vendor 产物（构建生成物，勿手工追改）

## better-auth-client.mjs

- **来源**：`better-auth@1.7.17`（`server/node_modules/better-auth`），入口 `server/tools/auth-client-entry.mjs`
  （导出 `createAuthClient` + `emailOTPClient`；1.7.15 无官方 bearerClient——bearer 为服务端插件，
  客户端令牌注入由 `js/auth.js` 的自定义 fetch 完成）。
- **构建**：在 `server/` 下执行
  ```bash
  node scripts/build-auth-client.mjs
  ```
  （esbuild 复用 `tsup` 的传递依赖 `node_modules/esbuild`，不新增 devDep；`--bundle --format=esm
  --platform=browser --minify`，产物自包含单文件 ESM）。
- **消费方**：`js/auth.js`（`import { createAuthClient, emailOTPClient } from './vendor/better-auth-client.mjs'`）。
- **约束**：扩展 MV3 CSP 禁 eval / 远程代码——构建脚本内置产物校验（无外部 import、无动态 import、
  无 `eval`/`new Function`/`document.write`、无相对路径引用），改动构建配置后必须重跑校验。
- **升级流程**：更新 `server/package.json` 中 better-auth 版本 → `npm install` → 重跑构建脚本 →
  回归 `tests/e2e-b33-account.ps1`（20/0 基线）并核对 `server/CONTRACT.md` 错误码/响应形状是否有出入。
