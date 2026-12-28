// rl-store 集成夹具（batch-01：F-15 shell 字段/403 路由 / F-16 墙守卫 / F-19 空产物 / F-11 限流加权）。
// 用法：cd server && MOOX_RENDER_HOST_RESOLVER_RULES="MAP fixture.test 127.0.0.1" npx tsx scripts/rl-store-fixture.mjs
// 公网形态域名 fixture.test 由浏览器 host-resolver-rules 解析到回环；静态提取半边（Node fetch）
// 由本夹具层 mock globalThis.fetch（不修改被评代码）。内网闸门语义用真 127.0.0.1 URL 独立断言。
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import Fastify from "fastify";
import http from "node:http";
import * as schema from "../src/db/schema.js";
import { upsertArticle } from "../src/services/rl-store.js";
import { registerRlRoutes } from "../src/routes/rl.js";

let pass = 0, fail = 0;
const ok = (id, cond, d) => { if (cond) { pass++; console.log(`PASS ${id}: ${d}`); } else { fail++; console.log(`FAIL ${id}: ${d}`); } };
const logMock = { warn: () => {}, info: () => {}, error: () => {} };

// ---- 夹具 HTTP：9501 墙页（壳措辞 + JS 渲染 Sign in 表单）；9502 零文本无空白壳
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(`<html><head><title>Sign in · Example</title></head><body><div id="app">Loading... please wait</div><script>
    setTimeout(function(){ document.getElementById('app').innerHTML='<form><h1>Sign in to continue</h1><label>Username</label><input name="user"><label>Password</label><input name="pass" type="password"><button>Log in</button></form><footer>© Example Auth 2026</footer>'; },300);
  <\/script></body></html>`);
}).listen(9501, "127.0.0.1");
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end('<html><body><div id="app"></div><script>setTimeout(function(){document.getElementById("app").innerHTML="<article><h1>RESCUED-EMPTY-SHELL</h1><p>This shell had no text nodes at all before JS ran; server-side rendering rescued it.</p></article>";},300)<\/script></body></html>');
}).listen(9502, "127.0.0.1");
await new Promise((r) => setTimeout(r, 300));

// ---- 静态半边 mock（夹具层）：fixture.test → 回环夹具响应；其余请求原样透传
const realFetch = globalThis.fetch;
const fixturePages = new Map([
  ["http://fixture.test:9501/", { body: `<html><head><title>Sign in · Example</title></head><body><div id="app">Loading... please wait</div></body></html>`, ctype: "text/html" }],
  ["http://fixture.test:9502/", { body: '<html><body><div id="app"></div><script>x=1</script></body></html>', ctype: "text/html" }],
]);
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input?.url ?? "";
  const page = fixturePages.get(url);
  if (page) return new Response(page.body, { headers: { "content-type": page.ctype } });
  return realFetch(input, init);
};

// ---- 内存库（schema 与 server/src/db/schema.ts 对齐；夹具不开 foreign_keys 绕开 user 表 FK）
const sqlite = new Database(":memory:");
sqlite.exec(`
CREATE TABLE rl_articles (user_id TEXT NOT NULL, url_hash TEXT NOT NULL, url TEXT NOT NULL,
  html TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', content_hash TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0, asset_count INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL, PRIMARY KEY (user_id, url_hash));
CREATE TABLE rl_assets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, url_hash TEXT NOT NULL,
  mime TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, created_at INTEGER NOT NULL);
`);
const db = drizzle(sqlite, { schema });
const USER = "u1", SECRET_KEY = "k".repeat(32), BASE = "http://fixture.test:9500";

// ---- N-05（batch-02）：域名依赖断言分组——无 MOOX_RENDER_HOST_RESOLVER_RULES 时显式 SKIP
// （浏览器无法把 fixture.test 解析到回环，隐式失败=误导排障；未设时仅跑 403 路由断言）
const RESOLVER_SET = Boolean(process.env.MOOX_RENDER_HOST_RESOLVER_RULES);
if (!RESOLVER_SET) console.log("SKIP 分组提示：未设 MOOX_RENDER_HOST_RESOLVER_RULES——F-16a/b、F-19a、F-15b（域名依赖）跳过，仅跑 403 路由断言（F-15c）");

// ---- F-16：登录墙渲染产物不被采纳为正文（渲染跑、WALL_RE 命中 → 保留壳 + shell=true）【域名依赖】
if (RESOLVER_SET) {
  const art = await upsertArticle(db, USER, "http://fixture.test:9501/", SECRET_KEY, BASE, logMock);
  const wallAdopted = art.text.includes("Sign in to continue") || art.html.includes("Log in</button>");
  ok("F-16a", !wallAdopted, `墙页渲染产物未采纳为正文（text ${art.text.length}B，含墙文案=${wallAdopted}）`);
  ok("F-16b", /loading/i.test(art.text), `回落为静态壳文本（text="${art.text.slice(0, 40)}…"）`);
  ok("F-15a", art.shell === true, `降级信号：articleView.shell=${art.shell}（壳回落入库可被阅读端提示）`);
}

// ---- F-19：零文本无空白壳——空净化产物不再先 throw 502，渲染救援入库【域名依赖】
if (RESOLVER_SET) {
  const art = await upsertArticle(db, USER, "http://fixture.test:9502/", SECRET_KEY, BASE, logMock);
  ok("F-19a", art.text.includes("RESCUED-EMPTY-SHELL"), `空产物渲染救援入库成功（text ${art.text.length}B 含救援标记）`);
  ok("F-15b", art.shell === false, `救援后 shell=${art.shell}（正文正常）`);
}

// ---- F-15c/F-11a：403 路由端到端（内网拒绝不再混入 502）+ 限流加权不误伤
{
  const app = Fastify({ logger: false });
  const auth = { api: { getSession: async () => ({ session: { userId: USER }, user: { id: USER } }) } };
  registerRlRoutes(app, { auth, db, authSecret: SECRET_KEY, baseUrl: BASE });
  await app.ready();
  const res = await app.inject({ method: "POST", url: "/api/v2/rl/article", payload: { url: "http://127.0.0.1:9500/" } });
  ok("F-15c", res.statusCode === 403 && res.json()?.error?.code === "EXTRACT_INTRANET", `内网拒绝 → HTTP ${res.statusCode} code=${res.json()?.error?.code}（红=502 EXTRACT_FAILED）`);
  const res2 = await app.inject({ method: "POST", url: "/api/v2/rl/article", payload: { url: "http://fixture.test:9502/" } });
  ok("F-11a", res2.statusCode === 200, `渲染类保存正常放行（限流加权 2 单位不误伤单次请求 → HTTP ${res2.statusCode}）`);
  await app.close();
}

globalThis.fetch = realFetch;
console.log(`\nrl-store fixture result: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
