// 仅供 better-auth CLI 使用（`npm run auth:gen`）：CLI 需要导入一个「已实例化的 betterAuth
// 导出」才能生成 schema。主服务装配在 src/index.ts（同一工厂 createAuth），此处独立实例化
// 会产生一次额外的 DB 打开（仅 CLI 运行时，产物 server/data/moox.db，已 gitignore）。
import pino from "pino";
import { loadConfig } from "../config.js";
import { openDb } from "../db/index.js";
import { createMailProvider } from "../services/mail.js";
import { createAuth } from "./auth.js";

const config = loadConfig();
const { db } = openDb(config.dbPath);
const mail = createMailProvider(config, pino({ level: "silent" }));

export const auth = createAuth(config, db, mail);
