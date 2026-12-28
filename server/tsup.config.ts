import { defineConfig } from "tsup";

// 单产物 ESM：dist/index.js 裸 node 可直跑（node dist/index.js）。
// 注意：outDir 必须在此显式声明——tsup 会忽略 tsconfig 的 outDir（tsup#1152），
// 否则当 tsconfig 设置了 noEmit/outDir 时产物路径会漂移。
// better-sqlite3 是原生模块、pino 依赖 worker 线程文件（thread-stream）、
// nodemailer 内部含动态 require（R9 SMTP 驱动），均不可打包，保持 external。
export default defineConfig({
  entry: ["src/index.ts"],
  outDir: "dist",
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  sourcemap: true,
  external: ["better-sqlite3", "pino", "nodemailer"],
});
