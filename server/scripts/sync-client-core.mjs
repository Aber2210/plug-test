// 按需生成 client-core 本地缓存副本（默认输出到 gitignored 的 server/node_modules/.cache/client-core/）。
// 用法: node scripts/sync-client-core.mjs [--out <目录>]   （或设 MOOX_SYNC_DST=<目录>）
// 源: <repo>/client-core/*.js（平台无关客户端内核；当前真实消费方是扩展端 js/common.js 同源 import/re-export）。
// 注意：Web 页当前没有 import vendor/client-core 副本。仅在配置了 import 本生成物的消费方时按需运行；
//       生成物一律写到本地缓存/临时路径，不入库、勿提交、勿手改（改源后本地重跑生成即可，不存在“提交两端产物”）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_DIR = path.dirname(SERVER_DIR);
const SRC = path.join(REPO_DIR, "client-core");

const argIdx = process.argv.indexOf("--out");
const outOverride = (argIdx > 0 ? process.argv[argIdx + 1] : "") || process.env.MOOX_SYNC_DST || "";
const DST = outOverride
  ? path.resolve(outOverride)
  : path.join(SERVER_DIR, "node_modules", ".cache", "client-core");

const BANNER = "// [vendor 本地缓存副本，勿手改勿提交] 源: client-core/（扩展端经 js/common.js 同源消费）。\n// 按需生成: node scripts/sync-client-core.mjs（默认输出到 node_modules/.cache/client-core，生成物不入库）。\n";

fs.mkdirSync(DST, { recursive: true });
const files = fs.readdirSync(SRC).filter((f) => f.endsWith(".js"));
const manifest = { generatedAt: new Date().toISOString(), note: "local cache only - do not commit", files: {} };
for (const f of files) {
  const body = fs.readFileSync(path.join(SRC, f), "utf8");
  fs.writeFileSync(path.join(DST, f), BANNER + body);
  manifest.files[f] = { bytes: Buffer.byteLength(body) };
}
fs.writeFileSync(path.join(DST, "MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`[sync-client-core] ${files.length} files -> ${DST} (本地缓存生成物，勿提交)`);
