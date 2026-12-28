import { defineConfig } from "drizzle-kit";

// drizzle-kit 迁移配置：SQL 产物落在 migrations/（可人工审计），由 `npm run migrate` 应用。
// 库路径跟随 MOOX_DB_PATH（未设置时相对 server/ 工作目录的 data/moox.db）。
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
  dbCredentials: {
    url: process.env.MOOX_DB_PATH ?? "data/moox.db",
  },
});
