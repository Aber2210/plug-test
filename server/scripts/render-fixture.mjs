// 渲染增强回归夹具（batch-01 R1-M-13 物化：此前 163 行新代码零可复跑断言）。
// 用法：cd server && npx tsx scripts/render-fixture.mjs   （或 node --import tsx scripts/render-fixture.mjs）
// 断言覆盖：SSRF 形态拒绝 / 页面 JS 请求级拦截 / 正常渲染回归 / 忙回落 / 壳判定语义 / 措辞限位 / env 假路径禁用。
// 仅回环网络；MOOX_RENDER_ALLOW_PRIVATE=1 仅本脚本内进程环境设置（顶层导航逃生口，子请求过滤恒开）。
process.env.MOOX_RENDER_ALLOW_PRIVATE = "1";

import http from "node:http";
import { isPrivateHost } from "../src/services/extract.js";
import { renderPage, isRenderAvailable, detectBrowserPath } from "../src/services/render.js";
import { isShellLikely } from "../src/services/rl-store.js";

const SECRET = "TOPSECRET-FIXTURE-7749";
let pass = 0, fail = 0;
const ok = (id, cond, detail) => { if (cond) { pass++; console.log(`PASS ${id}: ${detail}`); } else { fail++; console.log(`FAIL ${id}: ${detail}`); } };

// ---- 夹具：9101 攻击/正常页，9102 秘密端点（CORS *）
const pages = {
  "/leak": `<html><body><div id="app"></div><script>
    fetch('http://127.0.0.1:9102/secret',{mode:'cors'}).then(r=>r.text()).then(t=>{
      document.getElementById('app').innerHTML='<article><h1>LEAKPAGE</h1><p>'+t+'</p></article>';
    }).catch(e=>{ document.getElementById('app').innerHTML='<article><h1>LEAK-BLOCKED</h1><p>'+e+'</p></article>'; });
  <\/script></body></html>`,
  "/spa": `<html><body><div id="app">Loading...</div><script>
    setTimeout(function(){ document.getElementById('app').innerHTML='<article><h1>RENDERMAGIC-FIXTURE</h1><p>This paragraph was rendered by JavaScript after 300ms and the full content is present only after JS runs.</p></article>'; },300);
  <\/script></body></html>`,
};
http.createServer((req, res) => {
  const body = pages[req.url] ?? "nf";
  res.setHeader("content-type", "text/html");
  res.end(body);
}).listen(9101, "127.0.0.1");
http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(SECRET);
}).listen(9102, "127.0.0.1");
await new Promise((r) => setTimeout(r, 300));

// ---- 断言 1：SSRF URL 形态（R1-M-01 修复后绿）
ok("M-01a", isPrivateHost("::ffff:7f00:1") === true, `isPrivateHost('::ffff:7f00:1')=${isPrivateHost("::ffff:7f00:1")}`);
ok("M-01b", isPrivateHost("localhost.") === true, `isPrivateHost('localhost.')=${isPrivateHost("localhost.")}`);
let m01c = false;
try { m01c = isPrivateHost(new URL("http://[::ffff:7f.0.0.1]:9101/").hostname) === true; } catch { m01c = true; /* WHATWG 拒绝该混合形态 → 输入面不可达，同等安全 */ }
ok("M-01c", m01c, "混合点分形态：URL 解析拒绝或过滤判定为内网");
ok("M-01d", isPrivateHost("127.0.0.1") === true && isPrivateHost("localhost") === true && isPrivateHost("example.com") === false, "点分/localhost/公网对照不回归");

// ---- 断言 2：壳判定（R1-M-05 rawLen=out.bytes 语义 / R1-M-17 措辞限位）
const rawShell = '<html><head><title>App</title></head><body><div id="root"></div><script>' + "x".repeat(11200) + "</script></body></html>";
ok("M-05a", isShellLikely("a".repeat(150), rawShell.length) === true, "script 密集壳（原始 11KB）判壳");
ok("M-05b", isShellLikely("a".repeat(150), Buffer.byteLength(rawShell.replace(/<script[\s\S]*?<\/script>/gi, " "))) === false, "净化后字节作 rawLen 的旧语义此时判 false（证实漂移差异）");
const normalShort = "这是一篇关于 lazy loading 的技术短文，讨论了浏览器渲染管线。".repeat(16);
ok("M-17a", isShellLikely(normalShort, 5000) === false, "370 字正常短文含 loading 不误判壳");
ok("M-17b", isShellLikely("Loading... please wait".padEnd(20), 5000) === true, "顶部加载措辞真壳仍命中");

// ---- 断言 3：env 假路径显式禁用（R1-M-10）
const fakeEnv = { ...process.env, MOOX_RENDER_BROWSER: "Q:\\nope\\browser.exe" };
ok("M-10a", detectBrowserPath(fakeEnv) === "", `env 假路径 detectBrowserPath=''{（禁用+warn）}`);
ok("M-10b", isRenderAvailable(fakeEnv) === false, "env 假路径 isRenderAvailable=false");

// ---- 浏览器依赖断言
const bp = detectBrowserPath(process.env);
if (bp) {
  // 断言 4：正常 SPA 渲染回归（Fetch.enable/pipe 不破坏主链路）
  const t0 = Date.now();
  const r1 = await renderPage(bp, "http://127.0.0.1:9101/spa", "fixture-main");
  ok("M-13-render", r1.html.includes("RENDERMAGIC-FIXTURE") && !r1.html.includes("Loading... please wait"), `SPA 渲染含标记且壳零残留（${Date.now() - t0}ms, ${r1.html.length}B）`);

  // 断言 5：页面 JS 请求级拦截（R1-M-02 绿：顶层逃生口放行，子请求内网恒拦）
  const r2 = await renderPage(bp, "http://127.0.0.1:9101/leak", "fixture-leak");
  const leaked = r2.html.includes(SECRET);
  ok("M-02a", !leaked, `页面 JS fetch 内网子请求被拦（html ${r2.html.length}B 含秘密=${leaked}）`);
  ok("M-02b", r2.html.includes("LEAKPAGE"), "顶层页面本身正常渲染（continueRequest 生效）");

  // 断言 6：并发 1 per-caller 忙抛错（R1-M-11）
  const slow = http.createServer(() => {}); slow.listen(9103, "127.0.0.1");
  const busyP = renderPage(bp, "http://127.0.0.1:9101/spa", "fixture-busy").catch((e) => e);
  await new Promise((r) => setTimeout(r, 500));
  const busy2 = await renderPage(bp, "http://127.0.0.1:9101/spa", "fixture-busy").catch((e) => e);
  const busy1 = await busyP;
  ok("M-11a", busy2 instanceof Error && /renderer busy/.test(busy2.message), `同 caller 第二次忙抛错：${busy2.message}`);
  ok("M-11b", !(busy1 instanceof Error), "第一次渲染正常完成（锁释放）");
  // 不同 caller 不受占用者影响
  const otherCaller = await renderPage(bp, "http://127.0.0.1:9101/spa", "fixture-other").catch((e) => e);
  ok("M-11c", !(otherCaller instanceof Error), "其他 caller 不被占用者阻塞（公平性）");
  slow.close();

  // 断言 7：无逃生口时内网顶层拒绝（R1-M-01/M-08 组合）
  const saved = process.env.MOOX_RENDER_ALLOW_PRIVATE;
  delete process.env.MOOX_RENDER_ALLOW_PRIVATE;
  const denied = await renderPage(bp, "http://127.0.0.1:9101/spa", "fixture-denied").catch((e) => e);
  ok("M-08a", denied instanceof Error && /intranet target/.test(denied.message), `无逃生口顶层内网拒绝：${denied.message}`);
  process.env.MOOX_RENDER_ALLOW_PRIVATE = saved;
} else {
  console.log("SKIP 浏览器依赖断言（无本机 Edge/Chrome）");
}

console.log(`\nfixture result: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
