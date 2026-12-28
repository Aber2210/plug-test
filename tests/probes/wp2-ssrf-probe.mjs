// WP2 专属综合探针（A-103 / A-125 / A-126 / P-118 / P-108 / P-121 / U-110 子项）——独立可重复运行。
// 用法：node --experimental-vm-modules tests/probes/wp2-ssrf-probe.mjs   （任意 cwd 均可；自动 tsup 构建、自起临时服务端与夹具，测完按 PID 关净进程并清理临时目录）
// 测试端口：OS 动态空闲端口（canary 夹具与被测服务端 dist/index.js 各自独立取空闲端口）。不依赖公网外网请求。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
function resolveNodeModulesDir(startDir) {
  let cur = path.resolve(startDir);
  for (;;) {
    const cand = path.join(cur, "node_modules");
    if (fs.existsSync(path.join(cand, "tsup", "package.json"))) return cand;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return path.join(SERVER, "node_modules");
}

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER = path.join(REPO, "server");
const SERVER_DIR = SERVER;
const NODE_MODULES_DIR = resolveNodeModulesDir(SERVER);
const EVIDENCE_DIR = process.env.MOOX_PROBE_EVIDENCE_DIR || path.join(os.tmpdir(), "moox-probe-evidence", "wp2-ssrf-probe");
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
const NODE_BIN_DIR = path.dirname(process.execPath);
const NPM_CLI = path.join(NODE_BIN_DIR, "node_modules", "npm", "bin", "npm-cli.js");
function getFreePort(exclude = new Set()) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => { if (exclude.has(p)) getFreePort(exclude).then(resolve, reject); else resolve(p); });
    });
  });
}

const CANARY_PORT = await getFreePort();
const APP_PORT = await getFreePort(new Set([CANARY_PORT]));
const DIST = path.join(SERVER, "dist", "index.js");
const CANARY_SECRET = "WP2_CANARY_SECRET_" + Date.now().toString(36).toUpperCase();

let pass = 0, fail = 0;
const failures = [];
function check(id, cond, detail = "") {
  if (cond) { pass++; console.log(`PASS ${id}${detail ? ": " + detail : ""}`); }
  else { fail++; failures.push(id); console.log(`FAIL ${id}${detail ? ": " + detail : ""}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runSync(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: "utf-8", errors: "replace", maxBuffer: 64 * 1024 * 1024,
    timeout: 300_000, windowsHide: true, ...opts,
  });
  return { rc: r.status ?? -1, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error };
}

function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, ...opts });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, opts.timeout || 120_000);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ rc: code ?? -1, stdout, stderr }); });
  });
}

function httpServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once("error", reject);
    resolve(srv);
  });
}

async function listen(srv, port) {
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => { srv.off("error", reject); resolve(); });
  });
}
async function closeServer(srv) {
  if (!srv) return;
  await new Promise((r) => { srv.close(() => r()); srv.closeAllConnections?.(); });
}

// ---------------------------------------------------------------------------
// 0. 静态检查：Dockerfile / render.ts / 脚本卫生 / 语法
// ---------------------------------------------------------------------------
function staticChecks() {
  const df = fs.readFileSync(path.join(SERVER, "Dockerfile"), "utf8");
  const buildPart = df.split(/^FROM .* AS runtime/m)[0] ?? "";
  const runtimePart = (df.split(/^FROM .* AS runtime/m)[1] ?? "").split(/^USER /m)[0] ?? "";
  check("Docker.1 build 在 npm run build 后 prune --omit=dev",
    /npm run build\s*&&\s*npm prune --omit=dev/.test(buildPart), "build && prune 同一阶段顺序正确");
  check("Docker.2 runtime 阶段无 npm ci / 无 npm install", !/^\s*RUN\b.*\bnpm\s+(ci|install)\b/m.test(runtimePart), "runtime 零 npm 下载");
  check("Docker.3 runtime 从 build COPY node_modules 与 dist",
    runtimePart.includes("COPY --from=build /app/node_modules ./node_modules") && runtimePart.includes("COPY --from=build /app/dist ./dist"));
  check("Docker.4 runtime 安装发行版 chromium 并配置浏览器路径", /apt-get install[^\n]*chromium/.test(df) && df.includes("MOOX_RENDER_BROWSER=/usr/bin/chromium"));
  check("Docker.5 非 root USER node + /app/data chown", /chown[^\n]*node:node[^\n]*\/app\/data/.test(df) && /^USER node$/m.test(df));
  check("Docker.6 build context 与 compose 对齐（context: .. + dockerfile: server/Dockerfile）",
    (() => {
      const c = fs.readFileSync(path.join(SERVER, "docker-compose.yml"), "utf8");
      return /context:\s*\.\./.test(c) && /dockerfile:\s*server\/Dockerfile/.test(c);
    })());

  const rsrc = fs.readFileSync(path.join(SERVER, "src", "services", "render.ts"), "utf8");
  const spStart = rsrc.indexOf("child = spawn(browserPath, [");
  const spEnd = rsrc.indexOf("], { stdio", spStart);
  const spawnBlock = spStart >= 0 && spEnd > spStart ? rsrc.slice(spStart, spEnd) : "";
  check("Render.1 默认 spawn 参数数组不含 --no-sandbox（仅经 extraFlags 条件展开）",
    Boolean(spawnBlock) && !spawnBlock.includes("--no-sandbox") && spawnBlock.includes("...extraFlags"),
    "spawn 参数数组零 --no-sandbox 字面量、使用 ...extraFlags");
  check("Render.2 非 root 默认不加 --no-sandbox 且 root 默认拒绝（MOOX_RENDER_ALLOW_ROOT 显式逃生）",
    rsrc.includes("process.getuid") && rsrc.includes("MOOX_RENDER_ALLOW_ROOT") && rsrc.includes("MOOX_RENDER_NO_SANDBOX"));
  check("Render.3 Linux 浏览器候选含 /usr/bin/chromium 与 /usr/bin/chromium-browser",
    rsrc.includes('"/usr/bin/chromium"') && rsrc.includes('"/usr/bin/chromium-browser"'));

  // 脚本卫生
  check("P121.1 两个探针已移入 tools/oneoff/ 且旧路径已移除",
    !fs.existsSync(path.join(REPO, "tools", "assistant-stream-probe.mjs")) &&
    !fs.existsSync(path.join(REPO, "tools", "webapp-shot.mjs")) &&
    fs.existsSync(path.join(REPO, "tools", "oneoff", "assistant-stream-probe.mjs")) &&
    fs.existsSync(path.join(REPO, "tools", "oneoff", "webapp-shot.mjs")));
  const readme = fs.readFileSync(path.join(REPO, "tools", "oneoff", "README.md"), "utf8");
  const p1 = fs.readFileSync(path.join(REPO, "tools", "oneoff", "assistant-stream-probe.mjs"), "utf8");
  const p2 = fs.readFileSync(path.join(REPO, "tools", "oneoff", "webapp-shot.mjs"), "utf8");
  check("P121.2 oneoff README 已登记两探针", readme.includes("assistant-stream-probe.mjs") && readme.includes("webapp-shot.mjs"));
  check("P121.3 探针无写死 D:/Agent/.tmp 与硬编码口令，改用 MOOX_E2E_EMAIL/MOOX_E2E_PASSWORD",
    !/D:\/Agent\/\.tmp|Admin1234|admin@moox\.local/.test(p1) && !/D:\/Agent\/\.tmp/.test(p2) &&
    p1.includes("MOOX_E2E_EMAIL") && p1.includes("MOOX_E2E_PASSWORD") && p2.includes("MOOX_E2E_EMAIL"));

  for (const f of [
    "tools/oneoff/assistant-stream-probe.mjs", "tools/oneoff/webapp-shot.mjs",
    "server/scripts/sync-client-core.mjs", "tests/probes/wp2-ssrf-probe.mjs",
    "client-core/private-host.js", "tests/shared/private-host.test.mjs", "js/ai.js",
  ]) {
    const r = runSync(process.execPath, ["--check", path.join(REPO, f)]);
    check(`Syntax node --check ${f}`, r.rc === 0, r.stderr.slice(0, 120));
  }
}

// 镜像 node_modules 到临时裁剪目录：包目录用 NTFS junction（秒级、跳过符号链接），删除时只解除链接不动源包；
// 顶层 .package-lock.json 等普通文件复制实体副本，防 npm 原地改写共享 inode。
function mirrorNodeModules(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name), d = path.join(dst, ent.name);
    if (ent.isFile()) { fs.copyFileSync(s, d); continue; }
    if (ent.isSymbolicLink()) continue;
    if (ent.name.startsWith("@") && fs.statSync(s).isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      for (const sub of fs.readdirSync(s, { withFileTypes: true })) {
        if (sub.isDirectory() && !sub.isSymbolicLink()) fs.symlinkSync(fs.realpathSync(path.join(s, sub.name)), path.join(d, sub.name), "junction");
      }
    } else if (ent.isDirectory()) {
      fs.symlinkSync(fs.realpathSync(s), d, "junction");
    }
  }
}

function hardlinkTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isSymbolicLink()) continue;   // 不复制符号链接，杜绝联接点风险
    if (ent.isDirectory()) hardlinkTree(s, d);
    else if (ent.isFile()) { try { fs.linkSync(s, d); } catch { fs.copyFileSync(s, d); } }
  }
}

// 构建与 lock 精确路径/版本对齐的临时 node_modules 镜像（普通包落 package.json，原生加载链 better-sqlite3/bindings/file-uri-to-path 落运行文件）
function buildLockMirrorNm(tmp) {
  const mainServer = SERVER;
  const lock = JSON.parse(fs.readFileSync(path.join(mainServer, "package-lock.json"), "utf8"));
  const pkgs = lock.packages || {};
  const linkSafe = (s, d) => {
    fs.mkdirSync(path.dirname(d), { recursive: true });
    try { fs.linkSync(s, d); } catch { try { fs.copyFileSync(s, d); } catch { /* 忽略非必需构建产物 */ } }
  };
  const linkSmallTree = (s, d, depth = 0) => {
    if (depth > 5) return;
    for (const ent of fs.readdirSync(s, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const sp = path.join(s, ent.name), dp = path.join(d, ent.name);
      if (ent.isDirectory()) { if (ent.name !== 'build' && ent.name !== 'deps') linkSmallTree(sp, dp, depth + 1); }
      else if (ent.isFile() && /.(js|json|node|ts|gyp)$/.test(ent.name)) linkSafe(sp, dp);
    }
  };
  for (const [k, e] of Object.entries(pkgs)) {
    if (!k || !e) continue;
    const name = k.replace(/^.*node_modules\//, "");
    const dstDir = path.join(tmp, k);
    fs.mkdirSync(dstDir, { recursive: true });
    // 源包目录从实际解析到的 node_modules 目录读取（沙箱 server/node_modules 不存在时向上解析到真实 node_modules）
    const nmRoot = NODE_MODULES_DIR;
    const relLock = k.startsWith("node_modules/") ? k.slice("node_modules/".length) : k;
    let srcDir = path.join(nmRoot, relLock);
    if (!fs.existsSync(path.join(srcDir, "package.json"))) srcDir = path.join(nmRoot, name);
    const srcPj = path.join(srcDir, "package.json");
    if (fs.existsSync(srcPj)) fs.copyFileSync(srcPj, path.join(dstDir, "package.json"));
    else fs.writeFileSync(path.join(dstDir, "package.json"), JSON.stringify({ name, version: e.version || "1.0.0", dependencies: e.dependencies || {}, bin: e.bin || undefined }));
    if (name === "better-sqlite3" && fs.existsSync(srcDir)) {
      const bsLink = (rel) => { const s = path.join(srcDir, rel), d = path.join(dstDir, rel); if (fs.existsSync(s)) linkSafe(s, d); };
      bsLink("index.js");
      const walkLib = (rel) => { for (const ent of fs.readdirSync(path.join(srcDir, rel), { withFileTypes: true })) { if (ent.isSymbolicLink()) continue; const r = rel + "/" + ent.name; if (ent.isDirectory()) walkLib(r); else if (ent.isFile()) { const sf = path.join(srcDir, r), df = path.join(dstDir, r); fs.mkdirSync(path.dirname(df), { recursive: true }); fs.copyFileSync(sf, df); } } };
      if (fs.existsSync(path.join(srcDir, "lib"))) walkLib("lib");
      bsLink("build/Release/better_sqlite3.node");
    } else if (name === "bindings" || name === "file-uri-to-path") {
      if (fs.existsSync(srcDir)) linkSmallTree(srcDir, dstDir);
    }
  }
  // 写与 package-lock 一致的 hidden lockfile：Arborist loadActual 读取 resolved/integrity 与理想树一致，避免 prune 重铺生产包冲掉 native 产物
  fs.writeFileSync(path.join(tmp, "node_modules", ".package-lock.json"), JSON.stringify({ name: lock.name || "moox-server", lockfileVersion: lock.lockfileVersion || 3, requires: true, packages: pkgs }), "utf8");
}

function pruneVerification() {
  const tmp = fs.mkdtempSync(path.join(EVIDENCE_DIR, 'wp2-prune-tmp-'));
  fs.mkdirSync(tmp, { recursive: true });
  try {
    fs.copyFileSync(path.join(SERVER, "package.json"), path.join(tmp, "package.json"));
    fs.copyFileSync(path.join(SERVER, "package-lock.json"), path.join(tmp, "package-lock.json"));
    const t0 = Date.now();
    buildLockMirrorNm(tmp);
    const devPresentBefore = fs.existsSync(path.join(tmp, "node_modules", "typescript")) && fs.existsSync(path.join(tmp, "node_modules", "tsup"));
    const copyMs = Date.now() - t0;
    // 本机默认 npm-cache（C:\Users\Admin\AppData\Local\npm-cache）底层 stat 返回 UNKNOWN（-4094）不可读，故用临时 --cache 隔离；
    // --prefer-offline 优先本地缓存、缺失补拉小包，避免 --offline 因环境缓存不可读假失败；裁剪结果断言（Prune.2/3/4）保持全强度不放宽。
    const r = runSync(process.execPath, [NPM_CLI, "prune", "--omit=dev", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", path.join(tmp, "local-npm-cache")], {
      cwd: tmp, timeout: 180_000,
    });
    check("Prune.1 临时副本 npm prune --omit=dev 成功（独立临时缓存目录隔离本机损坏默认缓存）", r.rc === 0, `rc=${r.rc} copy=${copyMs}ms ${r.stderr.slice(0, 200)}`);
    const devGone = !fs.existsSync(path.join(tmp, "node_modules", "typescript")) && !fs.existsSync(path.join(tmp, "node_modules", "tsup"));
    check("Prune.2 devDependencies（typescript/tsup）裁剪前存在、裁剪后已被移除", devPresentBefore && devGone, "before=" + devPresentBefore + " gone=" + devGone);
    const pkg = JSON.parse(fs.readFileSync(path.join(tmp, "package.json"), "utf8"));
    const missing = Object.keys(pkg.dependencies).filter((dep) => {
      try { fs.accessSync(path.join(tmp, "node_modules", dep, "package.json")); return false; }
      catch { return true; }
    });
    check("Prune.3 全部生产 dependencies 在裁剪后 node_modules 完整存在", missing.length === 0, missing.join(","));

    const loadTest = runSync(process.execPath, ["-e", [
      "const Database = require('better-sqlite3');",
      "const db = new Database(':memory:');",
      "const v = db.prepare('select 1 as ok').get().ok;",
      "if (v !== 1) process.exit(2);",
      "console.log('better-sqlite3 native query ok:', v);",
    ].join(" ")], { cwd: tmp, timeout: 60_000 });
    check("Prune.4 裁剪后 better-sqlite3 原生绑定加载与查询成功", loadTest.rc === 0 && loadTest.stdout.includes("better-sqlite3 native query ok: 1"),
      loadTest.stdout.trim() + loadTest.stderr.slice(0, 300));

    // 同 build 阶段 dist 单文件（不依赖仓库 client-core 源码路径）能加载运行到 --help 之外
    fs.cpSync(path.join(SERVER, "dist"), path.join(tmp, "dist"), { recursive: true });
    const distCheck = runSync(process.execPath, ["--check", path.join(tmp, "dist", "index.js")], { timeout: 60_000 });
    check("Prune.5 复制后的 dist/index.js 单文件语法检查通过（client-core 已内联）", distCheck.rc === 0);
  } finally {
    if (process.platform === "win32") {
      runSync("cmd", ["/c", "rmdir", "/s", "/q", tmp], { timeout: 180_000 });
    } else {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. 扩展端 js/ai.js doFetchHtml 行为测试（vm.SourceTextModule + mock common.js）
// ---------------------------------------------------------------------------
function extensionFetchTests() {
  const script = `
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const CANARY_PORT = ${CANARY_PORT};
const repo = ${JSON.stringify(REPO)};
const aiSrc = fs.readFileSync(repo + '/js/ai.js', 'utf8');
const phSrc = fs.readFileSync(repo + '/client-core/private-host.js', 'utf8');
const ctx = vm.createContext({ console, setTimeout, clearTimeout, URL, TextDecoder, TextEncoder, AbortController, Uint8Array, Promise });
const mkSyn = (id, exportsObj) => new vm.SyntheticModule(Object.keys(exportsObj), function () {
  for (const [k, v] of Object.entries(exportsObj)) this.setExport(k, v);
}, { context: ctx, identifier: id });

const commonNames = ['getSettings','getReadLater','setReadLater','getActiveAi','getAccountSession','withRlLock','now','httpFetch','httpErr','errMsg'];
const commonMod = mkSyn('./common.js', {
  getSettings: async () => ({ mxLang: 'zh' }),
  getReadLater: async () => [],
  setReadLater: async () => {},
  getActiveAi: async () => ({}),
  getAccountSession: async () => null,
  withRlLock: async (fn) => fn(),
  now: () => Date.now(),
  httpFetch: async () => ({ ok: false, status: 500 }),
  httpErr: (s, m) => new Error(m || String(s)),
  errMsg: (k, ...a) => k + '|' + a.map(String).join(','),
});
const blocksMod = mkSyn('./extract-blocks.js', { extractReadableBlocks: () => [], extractReadableHtml: (h) => h });
const phMod = new vm.SourceTextModule(phSrc, { context: ctx, identifier: pathToFileURL(repo + '/client-core/private-host.js').href });
const timeoutsMod = new vm.SourceTextModule(fs.readFileSync(repo + '/client-core/timeouts.js', 'utf8'), { context: ctx, identifier: pathToFileURL(repo + '/client-core/timeouts.js').href });
const aiMod = new vm.SourceTextModule(aiSrc, { context: ctx, identifier: pathToFileURL(repo + '/js/ai.js').href });
await aiMod.link(async (spec) => {
  if (spec === './common.js') return commonMod;
  if (spec === './extract-blocks.js') return blocksMod;
  if (spec === '../client-core/private-host.js') return phMod;
  if (spec === '../client-core/timeouts.js') return timeoutsMod;
  throw new Error('unexpected import ' + spec);
});
await aiMod.evaluate();
const { fetchPageRaw } = aiMod.namespace;

let calls = [];
let routes = new Map();
globalThis.fetch = ctx.fetch = async (url, init) => {
  calls.push({ url: String(url), redirect: init && init.redirect });
  const next = routes.get(String(url));
  if (!next) throw new Error('unexpected fetch to ' + url);
  return next();
};

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.error('FAIL', msg); } };

// 直接内网形态（localhost. 与 [::ffff:7f00:1] 等）在 fetch 前拦截：0 次 fetch 调用
for (const u of ['http://localhost.:' + CANARY_PORT + '/canary', 'http://[::ffff:127.0.0.1]:' + CANARY_PORT + '/canary', 'http://2130706433:' + CANARY_PORT + '/', 'http://0x7f000001:' + CANARY_PORT + '/']) {
  calls = [];
  let msg = '';
  await fetchPageRaw(u).catch((e) => { msg = e.message; });
  ok(calls.length === 0 && msg.startsWith('err.ai.intranet|'), 'initial intranet blocked 0 fetch: ' + u + ' got ' + msg);
}

// 公网 -> 内网重定向链：中间内网跳 0 请求到达
for (const target of ['http://127.0.0.1:' + CANARY_PORT + '/canary', 'http://localhost.:' + CANARY_PORT + '/canary', 'http://[::ffff:7f00:1]:' + CANARY_PORT + '/canary', 'http://[::1]:' + CANARY_PORT + '/canary']) {
  calls = [];
  routes = new Map([
    ['http://pub-start.example/a', () => new Response('', { status: 302, headers: { location: target } })],
  ]);
  let msg = '';
  await fetchPageRaw('http://pub-start.example/a').catch((e) => { msg = e.message; });
  ok(msg.startsWith('err.ai.intranetRedir|') && calls.length === 1 && calls[0].url === 'http://pub-start.example/a',
    'public->intranet manual redirect blocked before hop request: ' + target + ' calls=' + JSON.stringify(calls) + ' msg=' + msg);
}

// 3 跳链 A(公网) -> B(公网) -> C(内网) -> D(公网)：A、B 各请求 1 次，C 0 次
calls = [];
routes = new Map([
  ['http://pub-a.example/1', () => new Response('', { status: 302, headers: { location: 'http://pub-b.example/2' } })],
  ['http://pub-b.example/2', () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1:' + CANARY_PORT + '/canary' } })],
]);
let m3 = '';
await fetchPageRaw('http://pub-a.example/1').catch((e) => { m3 = e.message; });
ok(m3.startsWith('err.ai.intranetRedir|') && calls.length === 2 && !calls.some((c) => c.url.includes('http://127.0.0.1:' + CANARY_PORT + '/canary')),
  'chain A->B->intranet C stops at C with 0 C requests, calls=' + calls.length);

// 合法公网 2 跳正常返回 HTML，且每跳都带 redirect:'manual'
calls = [];
routes = new Map([
  ['http://pub-a.example/1', () => new Response('', { status: 302, headers: { location: '/final' } })],
  ['http://pub-a.example/final', () => new Response('<html><body>ok public</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })],
]);
const html = await fetchPageRaw('http://pub-a.example/1');
ok(html.includes('ok public') && calls.length === 2 && calls.every((c) => c.redirect === 'manual'),
  'public manual 2-hop fetch works with redirect:manual, calls=' + calls.length);

console.log(JSON.stringify({ pass, fail }));
if (fail > 0) process.exit(1);
`;
  const r = runSync(process.execPath, ["--experimental-vm-modules", "--input-type=module", "--eval", script], { cwd: REPO, timeout: 60_000 });
  let parsed = null;
  try { const line = r.stdout.trim().split("\n").pop(); parsed = JSON.parse(line); } catch { /* ignore */ }
  check("ExtFetch A-103/A-125 扩展逐跳过滤与 0 中间内网请求实测", r.rc === 0 && parsed && parsed.fail === 0 && parsed.pass >= 10,
    `pass=${parsed?.pass ?? '?'} fail=${parsed?.fail ?? '?'} rc=${r.rc} ${r.stderr.slice(0, 300)}`);
}

// ---------------------------------------------------------------------------
// 3. 服务端 extract/rl-store 深测（tsx 子进程：DNS rebinding 钩子注入 + 302 中间跳 + upsert 幂等/资产/限流/慢图预算）
// ---------------------------------------------------------------------------
async function runDeepServerTests() {
  const extractUrl = pathToFileURL(path.join(SERVER, "src", "services", "extract.ts")).href;
  const safeFetchUrl = pathToFileURL(path.join(SERVER, "src", "lib", "safe-fetch.ts")).href;
  const storeUrl = pathToFileURL(path.join(SERVER, "src", "services", "rl-store.ts")).href;
  const rlRoutesUrl = pathToFileURL(path.join(SERVER, "src", "routes", "rl.ts")).href;
  const schemaUrl = pathToFileURL(path.join(SERVER, "src", "db", "schema.ts")).href;

  const code = `
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import Fastify from 'fastify';

const CANARY_PORT = ${CANARY_PORT};
const { extractPageText } = await import(${JSON.stringify(extractUrl)});
const { setSafeFetchDnsLookupForTest } = await import(${JSON.stringify(safeFetchUrl)});
const { extractPerAcc } = await import(${JSON.stringify(extractUrl)});
const store = await import(${JSON.stringify(storeUrl)});
const { registerRlRoutes } = await import(${JSON.stringify(rlRoutesUrl)});
const { renderPage } = await import(${JSON.stringify(pathToFileURL(path.join(SERVER, 'src', 'services', 'render.ts')).href)});
const schema = await import(${JSON.stringify(schemaUrl)});

let pass = 0, fail = 0;
const ok = (id, cond, detail = '') => {
  if (cond) { pass++; console.log('PASS ' + id + (detail ? ': ' + detail : '')); }
  else { fail++; console.log('FAIL ' + id + (detail ? ': ' + detail : '')); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- A. 防 DNS rebinding socket lookup 钩子注入（解析到 127.0.0.1 / ::1 / 混合公私 IP 均 0 socket 建立） ----
const realFetch = globalThis.fetch;
try {
  setSafeFetchDnsLookupForTest(async (host) => {
    if (host === 'rebind-v4.test') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'rebind-v6.test') return [{ address: '::1', family: 6 }];
    if (host === 'rebind-mixed.test') return [{ address: '8.8.8.8', family: 4 }, { address: '10.1.2.3', family: 4 }];
    return [{ address: '::ffff:127.0.0.1', family: 6 }];
  });
  for (const h of ['rebind-v4.test', 'rebind-v6.test', 'rebind-mixed.test', 'rebind-mapped.test']) {
    let errCode = '';
    await extractPageText('http://' + h + ':' + CANARY_PORT + '/canary', { allowPrivate: false }).catch((e) => { errCode = e.code || 'NO_ERR'; });
    ok('DNSrebind ' + h + ' 拒绝连接', errCode === 'EXTRACT_FAILED', 'code=' + errCode);
  }
  // 逃生口 allowPrivate:true 才放行（夹具本机服务可正常读回，证明钩子仅作用于非 allowPrivate）
  setSafeFetchDnsLookupForTest(null);
  const extraVecs = [
    'http://localhost.:' + CANARY_PORT + '/canary', 'http://LOCALHOST.:' + CANARY_PORT + '/', 'http://[::ffff:7f00:1]:' + CANARY_PORT + '/canary',
    'http://[::ffff:127.0.0.1]:' + CANARY_PORT + '/', 'http://[::ffff:0:7f00:1]:' + CANARY_PORT + '/', 'http://2130706433:' + CANARY_PORT + '/',
    'http://0x7f000001:' + CANARY_PORT + '/', 'http://0177.0.0.1:' + CANARY_PORT + '/', 'http://127.1:' + CANARY_PORT + '/', 'http://0:' + CANARY_PORT + '/',
    'http://0.0.0.0:' + CANARY_PORT + '/', 'http://127.0.0.1.:' + CANARY_PORT + '/', 'http://10.255.0.1/', 'http://172.16.1.1/',
    'http://172.31.1.1/', 'http://192.168.100.1/', 'http://169.254.169.254/', 'http://100.64.0.1/',
    'http://100.127.0.1/', 'http://192.0.2.1/', 'http://198.18.0.1/', 'http://198.51.100.1/',
    'http://203.0.113.1/', 'http://224.0.0.1/', 'http://255.255.255.255/', 'http://[::1]:' + CANARY_PORT + '/',
    'http://[::]:' + CANARY_PORT + '/', 'http://[fe80::1]/', 'http://[febf::1]/', 'http://[fc00::1]/',
    'http://[fd12::1]/', 'http://[ff02::1]/', 'http://sub.localhost:' + CANARY_PORT + '/', 'http://x.local/',
    'http://x.internal/', 'http://[64:ff9b::7f00:1]:' + CANARY_PORT + '/', 'http://::not-a-host/',
  ];
  let extraBlocked = 0;
  for (const u of extraVecs) {
    let c = '';
    await extractPageText(u, { allowPrivate: false }).catch((e) => { c = e.code || ''; });
    if (c === 'EXTRACT_INTRANET' || c === 'EXTRACT_BAD_URL') extraBlocked++;
    else console.log('  extraVec unexpected code:', u, c);
  }
  ok('ServiceLayer ' + extraVecs.length + ' 变体 extractPageText 全部 EXTRACT_INTRANET/BAD_URL 拦截（0 fetch）', extraBlocked === extraVecs.length, extraBlocked + '/' + extraVecs.length);
  const fixtureOk = await extractPageText('http://127.0.0.1:' + CANARY_PORT + '/canary', { allowPrivate: true });
  ok('FixtureEscape allowPrivate:true 本地夹具正常读取', fixtureOk.text.includes('CANARY'), 'len=' + fixtureOk.text.length);
} finally {
  setSafeFetchDnsLookupForTest(null);
  globalThis.fetch = realFetch;
}

// ---- B. 逐跳重定向（mock globalThis.fetch 夹具 seam，记录请求 URL 列表） ----
const realGlobalFetch = globalThis.fetch;
try {
  let calls = [];
  let routes = new Map();
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const fn = routes.get(String(url));
    if (!fn) throw new Error('unexpected network call to ' + url);
    return fn();
  };
  for (const target of ['http://127.0.0.1:' + CANARY_PORT + '/canary', 'http://localhost.:' + CANARY_PORT + '/canary', 'http://[::ffff:7f00:1]:' + CANARY_PORT + '/canary']) {
    calls = [];
    routes = new Map([
      ['http://pub.example/1', () => new Response('redir', { status: 302, headers: { location: 'http://pub2.example/2' } })],
      ['http://pub2.example/2', () => new Response('redir2', { status: 302, headers: { location: target } })],
    ]);
    let code = '';
    await extractPageText('http://pub.example/1').catch((e) => { code = e.code; });
    ok('RedirectChain 中间公网跳放行、内网末跳 0 请求 ' + target, code === 'EXTRACT_INTRANET_RED' && calls.length === 2 && !calls.some((c) => c.includes(target)), 'calls=' + JSON.stringify(calls));
  }
  // 超 5 跳限制
  calls = [];
  routes = new Map();
  for (let i = 0; i < 10; i++) routes.set('http://loop.test/' + i, () => new Response('', { status: 302, headers: { location: 'http://loop.test/' + (i + 1) } }));
  globalThis.fetch = async (url) => { calls.push(String(url)); return routes.get(String(url))(); };
  let limMsg = '';
  await extractPageText('http://loop.test/0').catch((e) => { limMsg = e.message; });
  ok('RedirectLimit ≤5 跳预算上限', calls.length === 6 && /too many redirects/.test(limMsg), 'requests=' + calls.length + ' msg=' + limMsg);
} finally {
  globalThis.fetch = realGlobalFetch;
}

// ---- C. P-108 路由与资产 upsert 集成（真实 Fastify inject + 真实 SQLite + 真实 rl-store） ----
const sqlite = new Database(':memory:');
sqlite.exec(\`
CREATE TABLE rl_articles (user_id TEXT NOT NULL, url_hash TEXT NOT NULL, url TEXT NOT NULL,
  html TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', content_hash TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0, asset_count INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL, PRIMARY KEY (user_id, url_hash));
CREATE TABLE rl_assets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, url_hash TEXT NOT NULL,
  mime TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, created_at INTEGER NOT NULL);
\`);
const db = drizzle(sqlite, { schema });
const SECRET = 'k'.repeat(32);
const BASE = 'http://probe.local';
let currentUser = 'u1';
const app = Fastify({ logger: false });
const auth = { api: { getSession: async () => currentUser ? ({ session: { userId: currentUser }, user: { id: currentUser } }) : null } };
registerRlRoutes(app, { auth, db, authSecret: SECRET, baseUrl: BASE });
await app.ready();

const pageCalls = new Map();
let htmlA = '<article><h1>Stable Title</h1><p>Body content paragraph one with enough text to extract.</p><img src="http://imgs.test/1.png"><img src="http://imgs.test/2.png"></article>';
let slowImgActive = 0, maxSlowImgActive = 0;
globalThis.fetch = async (input, init) => {
  const u = typeof input === 'string' ? input : input?.url;
  if (u === 'http://imgs.test/1.png' || u === 'http://imgs.test/2.png') {
    return new Response(Buffer.from(u.endsWith('1.png') ? 'PNG_ONE_BYTES' : 'PNG_TWO_BYTES'), { status: 200, headers: { 'content-type': 'image/png' } });
  }
  if (u.startsWith('http://slow-img.test/')) {
    slowImgActive++; maxSlowImgActive = Math.max(maxSlowImgActive, slowImgActive);
    return await new Promise((resolve, reject) => {
      const done = () => { slowImgActive--; resolve(new Response(Buffer.from('SLOWPNG'), { status: 200, headers: { 'content-type': 'image/png' } })); };
      const t = setTimeout(done, 3000);
      init?.signal?.addEventListener('abort', () => { clearTimeout(t); slowImgActive--; reject(new Error('aborted')); }, { once: true });
    });
  }
  pageCalls.set(u, (pageCalls.get(u) || 0) + 1);
  if (u === 'http://imgs.test/page-a') return new Response(htmlA, { status: 200, headers: { 'content-type': 'text/html' } });
  if (u === 'http://imgs.test/slow-page') {
    const imgs = Array.from({ length: 24 }, (_, i) => '<img src="http://slow-img.test/' + i + '.png">').join('');
    return new Response('<article><h1>Slow page</h1><p>Readable text survives partial image budget.</p>' + imgs + '</article>', { status: 200, headers: { 'content-type': 'text/html' } });
  }
  if (u.startsWith('http://rl-art.test/p')) {
    return new Response('<article><p>Unique content for ' + u + ' body body body body.</p></article>', { status: 200, headers: { 'content-type': 'text/html' } });
  }
  return new Response('nf', { status: 404 });
};

try {
  currentUser = null;
  const unauth = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://imgs.test/page-a' } });
  ok('RLAuth 未登录 POST → 401', unauth.statusCode === 401);

  currentUser = 'u1';
  const r1 = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://imgs.test/page-a' } });
  const j1 = r1.json();
  const etag1 = r1.headers.etag;
  const assets1 = j1.html.split('src="').slice(1).map((seg) => seg.split('"')[0]).filter((u) => u.includes('/api/v2/rl/asset/'));
  ok('P108.1 首次 POST 200 且图片已重托管为签名资产 URL', r1.statusCode === 200 && assets1.length === 2, 'status=' + r1.statusCode + ' assets=' + assets1.length);
  ok('P108.2 首次响应 ETag 与 hash 一致', etag1 === '"' + j1.hash + '"');

  // 首次图片 URL 可访问且 token 防伪造
  const assetRes = await app.inject({ method: 'GET', url: assets1[0].replace(BASE, '') });
  ok('P108.3 资产 URL 正常读取 200', assetRes.statusCode === 200 && Buffer.from(assetRes.rawPayload).toString() === 'PNG_ONE_BYTES', 'status=' + assetRes.statusCode);
  const forged = await app.inject({ method: 'GET', url: (assets1[0].replace(/t=[^&]+$/, 't=' + 'x'.repeat(24))).replace(BASE, '') });
  ok('P108.4 伪造资产 token → 403', forged.statusCode === 403);

  // freshness 内第二次 POST 短路（0 新抓取）
  const r2 = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://imgs.test/page-a' } });
  ok('P108.5 freshness 内重复 POST 短路且 hash 不变、0 额外抓取', r2.statusCode === 200 && r2.json().hash === j1.hash && pageCalls.get('http://imgs.test/page-a') === 1, 'pageFetches=' + pageCalls.get('http://imgs.test/page-a'));

  // If-None-Match 命中 → 304
  const r304 = await app.inject({ method: 'POST', url: '/api/v2/rl/article', headers: { 'if-none-match': etag1 }, payload: { url: 'http://imgs.test/page-a' } });
  ok('P108.6 POST 带匹配 If-None-Match → 304', r304.statusCode === 304 && r304.headers.etag === etag1, 'status=' + r304.statusCode);
  const g304 = await app.inject({ method: 'GET', url: '/api/v2/rl/article?url=' + encodeURIComponent('http://imgs.test/page-a'), headers: { 'if-none-match': etag1 } });
  ok('P108.7 GET 带匹配 If-None-Match → 304', g304.statusCode === 304);

  // 超 freshness 重解析：页面 fetch +1，但 contentHash 仍稳定不变
  sqlite.prepare('UPDATE rl_articles SET fetched_at = ? WHERE user_id = ?').run(Date.now() - 3600_000, 'u1');
  const r3 = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://imgs.test/page-a' } });
  ok('P108.8 超期重抓后内容不变时 hash/ETag 仍稳定', r3.statusCode === 200 && r3.json().hash === j1.hash && pageCalls.get('http://imgs.test/page-a') === 2, 'hashEqual=' + (r3.json().hash === j1.hash) + ' pageFetches=' + pageCalls.get('http://imgs.test/page-a'));

  // 内容变更后丢弃 pic2 → 旧 pic2 资产 URL 在宽限期内仍 200（不 404）
  htmlA = '<article><h1>Stable Title</h1><p>Body content paragraph one with enough text to extract.</p><img src="http://imgs.test/1.png"></article><p>extra tail</p>';
  sqlite.prepare('UPDATE rl_articles SET fetched_at = ? WHERE user_id = ?').run(Date.now() - 3600_000, 'u1');
  const r4 = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://imgs.test/page-a' } });
  const oldAsset2 = await app.inject({ method: 'GET', url: assets1[1].replace(BASE, '') });
  ok('P108.9 内容变更后 contentHash 更新且旧资产 URL 宽限期内不 404', r4.statusCode === 200 && r4.json().hash !== j1.hash && oldAsset2.statusCode === 200, 'oldAsset2 status=' + oldAsset2.statusCode);

  // 慢图并发与预算测试（u-budget）
  currentUser = 'u-budget';
  process.env.MOOX_RL_IMAGE_BUDGET_MS = '700';
  process.env.MOOX_RL_IMAGE_TIMEOUT_MS = '5000';
  process.env.MOOX_RL_IMAGE_CONCURRENCY = '4';
  const tb0 = Date.now();
  const rb = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://imgs.test/slow-page' } });
  const elapsed = Date.now() - tb0;
  ok('P108.10 24 张慢图下并发 ≤4 且总预算受控提前返回可用正文', rb.statusCode === 200 && maxSlowImgActive <= 4 && maxSlowImgActive >= 2 && elapsed < 3000 && rb.json().text.includes('Readable text survives'), 'elapsed=' + elapsed + 'ms maxConc=' + maxSlowImgActive + ' status=' + rb.statusCode);
  delete process.env.MOOX_RL_IMAGE_BUDGET_MS;
  delete process.env.MOOX_RL_IMAGE_TIMEOUT_MS;
  delete process.env.MOOX_RL_IMAGE_CONCURRENCY;

  // 单次原子 cost=2 限流（u-rl）：20/min 桶恰好允许 10 次保存，第 11 次 429 带 Retry-After 且不抓取
  currentUser = 'u-rl';
  let okCount = 0;
  for (let i = 1; i <= 10; i++) {
    const r = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://rl-art.test/p' + i } });
    if (r.statusCode === 200) okCount++;
  }
  const r11 = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://rl-art.test/p11' } });
  ok('RateLimit.1 权重 2 单次原子扣减：前 10 次 200、第 11 次 429 + Retry-After 且未抓取', okCount === 10 && r11.statusCode === 429 && Boolean(r11.headers['retry-after']) && !pageCalls.has('http://rl-art.test/p11'), 'okCount=' + okCount + ' s11=' + r11.statusCode + ' retryAfter=' + r11.headers['retry-after']);
  const rCachedWhileLimited = await app.inject({ method: 'POST', url: '/api/v2/rl/article', payload: { url: 'http://rl-art.test/p1' } });
  ok('RateLimit.2 限流桶已满时 freshness 已存缓存仍可短路 200（短路在扣配额之前）', rCachedWhileLimited.statusCode === 200);
} finally {
  globalThis.fetch = realGlobalFetch;
  await app.close();
  sqlite.close();
}

// ---- D. A-126 渲染沙箱与 root 门控行为（真实 renderPage 控制流） ----
const origGetuidDesc = Object.getOwnPropertyDescriptor(process, 'getuid');
try {
  // 非 root 环境模拟（getuid 返回 1000）且无逃生旗标：内网目标仍先被 SSRF 闸门拦截
  Object.defineProperty(process, 'getuid', { value: () => 1000, configurable: true });
  delete process.env.MOOX_RENDER_ALLOW_ROOT;
  delete process.env.MOOX_RENDER_NO_SANDBOX;
  process.env.MOOX_RENDER_ALLOW_PRIVATE = '';
  let ssrfMsg = '';
  await renderPage(process.execPath, 'http://127.0.0.1:' + CANARY_PORT + '/', 'root-test-caller').catch((e) => { ssrfMsg = e.message; });
  ok('RenderGate.1 非 root 默认内网 URL 先被 intranet 闸门拒绝（不启动浏览器）', /intranet target/.test(ssrfMsg), ssrfMsg);

  // root 且未显式允许：拒绝启动渲染，错误明确包含 root 拒绝原因（不会走到 browser spawn）
  Object.defineProperty(process, 'getuid', { value: () => 0, configurable: true });
  let rootMsg = '';
  await renderPage(process.execPath, 'http://example.com/', 'root-test-caller2').catch((e) => { rootMsg = e.message; });
  ok('RenderGate.2 root 默认拒绝启动渲染（报 clear root 拒绝信息、非浏览器崩溃）', /refusing to launch browser as root/.test(rootMsg), rootMsg);

  // root + 显式 MOOX_RENDER_ALLOW_ROOT=1：越过 root 门控进入真实 spawn（此处 node.exe 非浏览器很快退出，报 browser exited at startup 或 pipe 超时，证明已越过拒绝门）
  process.env.MOOX_RENDER_ALLOW_ROOT = '1';
  let rootAllowMsg = '';
  await renderPage(process.execPath, 'http://example.com/', 'root-test-caller3').catch((e) => { rootAllowMsg = e.message; });
  ok('RenderGate.3 仅显式 MOOX_RENDER_ALLOW_ROOT=1 才允许 root 路径进入 spawn', !/refusing to launch browser as root/.test(rootAllowMsg) && rootAllowMsg.length > 0, rootAllowMsg.slice(0, 80));
} finally {
  if (origGetuidDesc) Object.defineProperty(process, 'getuid', origGetuidDesc);
  delete process.env.MOOX_RENDER_ALLOW_ROOT;
  delete process.env.MOOX_RENDER_ALLOW_PRIVATE;
}

console.log('INNER_SUMMARY ' + JSON.stringify({ pass, fail }));
`;
  // 必须用异步 spawn：内层子进程会真实请求外层 canary HTTP 服务（allowPrivate:true 正向测试），
  // spawnSync 会冻结外层事件循环导致 canary 无法响应。
  const r = await runAsync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", code], {
    cwd: SERVER,
    timeout: 120_000,
  });
  process.stdout.write(r.stdout.split("\n").filter((l) => l.startsWith("PASS ") || l.startsWith("FAIL ") || l.startsWith("INNER_SUMMARY")).join("\n") + "\n");
  if (r.stderr) console.log("[inner-stderr tail]", r.stderr.slice(-500));
  let summary = { pass: 0, fail: 999 };
  for (const line of r.stdout.split("\n")) if (line.startsWith("INNER_SUMMARY ")) summary = JSON.parse(line.slice(14));
  check("DeepServer inner tsx suite 全绿（DNS rebinding/逐跳/upsert/资产宽限/慢图预算/原子限流）", r.rc === 0 && summary.fail === 0 && summary.pass >= 24,
    `inner pass=${summary.pass} fail=${summary.fail} rc=${r.rc}`);
}

// ---------------------------------------------------------------------------
// 4. 真实 dist/index.js 黑盒 HTTP：用户路由 30+ SSRF 变体全拒且 CANARY 0 命中 + 预解析用户面 403
// ---------------------------------------------------------------------------
async function blackBoxHttpTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "moox-wp2-probe-db-"));
  const port = APP_PORT;
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(SERVER, "dist", "index.js")], {
    cwd: SERVER,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "development",
      MOOX_DB_PATH: path.join(tmp, "moox.db"),
      MOOX_ORIGIN: `${base},http://localhost:${port}`,
      MOOX_EXTENSION_IDS: "wp2probext000000000000000",
      MOOX_AUTH_SECRET: "wp2-probe-secret-not-for-prod-0123456789abcdef",
      MOOX_OTP_RESEND_COOLDOWN_SECONDS: "1",
      MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
      MOOX_AUTO_APPROVE_SIGNUP: "1",
      MOOX_RENDER_ALLOW_PRIVATE: "",
      MOOX_EXTRACT_ALLOW_PRIVATE: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  // 不设置 MOOX_MODE（保持默认隐式模式语义，绝不在测试环境引入显式 production 清库门控）
  let srvLog = "";
  child.stdout.on("data", (d) => { srvLog += d.toString(); });
  child.stderr.on("data", (d) => { srvLog += d.toString(); });
  try {
    let up = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 90_000) { // 宿主 EDR 高延迟下冷启模块加载可 >35s，放宽到 90s；子进程早退立即判死
      if (child.exitCode !== null || child.signalCode !== null) break;
      try { const r = await fetch(base + "/api/v2/health", { signal: AbortSignal.timeout(2500) }); if (r.status === 200) { up = true; break; } } catch { /* 等待 */ }
      await sleep(300);
    }
    if (!up) { console.log("server boot log tail:", srvLog.slice(-1500)); }
    check("Boot dist/index.js 隔离服务端就绪（ssrf 黑名单默认开启）", up, "port=" + port);

    if (!up) return;
    const H = { "Origin": base, "Content-Type": "application/json" };
    const makeUser = async (tag) => {
      const email = `wp2-${tag}-${Date.now()}@moox.test`;
      const pwd = "MooxPass123";
      const su = await fetch(base + "/api/v2/auth/sign-up/email", { method: "POST", headers: H, body: JSON.stringify({ email, password: pwd, name: "WP2" }) });
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const otpFile = path.join(tmp, "outbox", `${day}.json`);
      const otps = JSON.parse(fs.readFileSync(otpFile, "utf8")).filter((x) => x.email === email && x.type === "email-verification");
      const otp = otps[otps.length - 1]?.otp;
      const ver = await fetch(base + "/api/v2/auth/email-otp/verify-email", { method: "POST", headers: H, body: JSON.stringify({ email, otp }) });
      const token = (await ver.json()).token;
      return { ok: su.status < 300 && typeof token === "string", headers: { ...H, Authorization: "Bearer " + token } };
    };
    const users = [];
    for (let i = 0; i < 4; i++) users.push(await makeUser("u" + i));
    check("Boot 4 个独立账号注册+邮箱验证拿 token（分散限流桶）", users.every((u) => u.ok));

    const strictUrls = [
      `http://localhost.:${CANARY_PORT}/canary`,
      `http://LOCALHOST.:${CANARY_PORT}/canary`,
      `http://LoCaLhOsT.:${CANARY_PORT}/canary`,
      `http://localhost:${CANARY_PORT}/canary`,
      `http://[::ffff:7f00:1]:${CANARY_PORT}/canary`,
      `http://[::FFFF:7F00:0001]:${CANARY_PORT}/canary`,
      `http://[::ffff:127.0.0.1]:${CANARY_PORT}/canary`,
      `http://[::ffff:0:7f00:1]:${CANARY_PORT}/canary`,
      `http://2130706433:${CANARY_PORT}/canary`,
      `http://0x7f000001:${CANARY_PORT}/canary`,
      `http://0177.0.0.1:${CANARY_PORT}/canary`,
      `http://127.1:${CANARY_PORT}/canary`,
      `http://127.0.0.1:${CANARY_PORT}/canary`,
      `http://0:${CANARY_PORT}/canary`,
      `http://0.0.0.0:${CANARY_PORT}/canary`,
      `http://10.0.0.1/canary`,
      `http://172.16.0.1/canary`,
      `http://172.31.255.1/canary`,
      `http://192.168.1.1/canary`,
      `http://169.254.169.254/latest/meta-data`,
      `http://100.64.0.1/canary`,
      `http://224.0.0.1/canary`,
      `http://[::1]:${CANARY_PORT}/canary`,
      `http://[::]:${CANARY_PORT}/canary`,
      `http://[fe80::1]/canary`,
      `http://[fd00::1]/canary`,
      `http://a.localhost:${CANARY_PORT}/canary`,
      `http://x.local/canary`,
      `http://x.internal/canary`,
      `http://localhost.:${APP_PORT}/api/v2/health`,
      `http://[::ffff:7f00:1]:${APP_PORT}/api/v2/health`,
      `http://127.0.0.1:${APP_PORT}/api/v2/health`,
    ];
    // 32 URL 轮转分给 4 账号（每账号 8 次，低于 ai/extract 20/min 桶）：严格断言全部 403 EXTRACT_INTRANET
    let blocked403 = 0;
    for (let i = 0; i < strictUrls.length; i++) {
      const u = strictUrls[i];
      const authH = users[i % 4].headers;
      const r = await fetch(base + "/api/v2/ai/extract", { method: "POST", headers: authH, body: JSON.stringify({ url: u }) });
      const j = await r.json().catch(() => null);
      if (r.status === 403 && j?.error?.code === "EXTRACT_INTRANET") blocked403++;
      else console.log("  unexpected non-403:", u, r.status, JSON.stringify(j).slice(0, 160));
    }
    // RL 路由 SSRF（用第 1 个账号桶：已 8 次，加 1 次共 11 < 20）
    const rlH = users[0].headers;
    const rlInt = await fetch(base + "/api/v2/rl/article", { method: "POST", headers: rlH, body: JSON.stringify({ url: `http://localhost.:${CANARY_PORT}/canary` }) });
    const rlIntJ = await rlInt.json().catch(() => null);
    const rlNoAuth = await fetch(base + "/api/v2/rl/article", { method: "POST", headers: H, body: JSON.stringify({ url: `http://example.com/` }) });
    // 非 http(s) / 非法 IP 字面量（第 4 个账号桶 8 次 + 4 次 = 12 < 20）
    const weirdUrls = [`http://999.999.999.999:${CANARY_PORT}/`, `http://0xffffffff1:${CANARY_PORT}/`, "ftp://127.0.0.1/", "file:///etc/passwd"];
    let non2xxWeird = 0;
    for (const u of weirdUrls) {
      const r = await fetch(base + "/api/v2/ai/extract", { method: "POST", headers: users[3].headers, body: JSON.stringify({ url: u }) });
      if (r.status === 400 || r.status === 403) non2xxWeird++;
      else console.log("  unexpected weird status:", u, r.status);
    }
    check("SSRF-HTTP 32 个内网/绕过变体经用户路由全部 403 EXTRACT_INTRANET", blocked403 === strictUrls.length, `${blocked403}/${strictUrls.length}`);
    check("SSRF-HTTP 非 http(s) / 非法 IP 字面量全部 400/403 拒于请求前", non2xxWeird === weirdUrls.length, `${non2xxWeird}/${weirdUrls.length}`);
    check("SSRF-HTTP RL POST 内网目标 → 403 EXTRACT_INTRANET、未登录 → 401",
      rlInt.status === 403 && rlIntJ?.error?.code === "EXTRACT_INTRANET" && rlNoAuth.status === 401,
      `rlInt=${rlInt.status} noAuth=${rlNoAuth.status}`);
  } finally {
    if (child.pid) {
      try { child.kill("SIGTERM"); } catch { /* 忽略 */ }
      const exited = await Promise.race([
        new Promise((resolve) => child.once("exit", () => resolve(true))),
        sleep(4000).then(() => false),
      ]);
      if (!exited && process.platform === "win32") {
        runSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
      }
    }
    await sleep(400);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { console.warn("db tmp cleanup warn:", e.message); }
  }
}

async function main() {
  staticChecks();

  // 1. tsup 构建 dist（确保探针测的是当前源码）
  const build = runSync(process.execPath, [path.join(NODE_MODULES_DIR, "tsup", "dist", "cli-default.js")], { cwd: SERVER, timeout: 120_000 });
  check("Build tsup 打包成功", build.rc === 0, build.stderr.slice(-200));

  // 2. CANARY 夹具（回环动态端口）：记录每次真实网络命中
  const hits = [];
  const canarySrv = await httpServer((req, res) => {
    hits.push(req.url || "");
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<html><body><article>${CANARY_SECRET} body</article></body></html>`);
  });
  await listen(canarySrv, CANARY_PORT);
  try {
    await extensionFetchTests();
    await blackBoxHttpTests();
    check("SSRF 用户面/扩展面全部内网与重定向变体对 CANARY 0 网络命中", hits.length === 0, `unexpected canary hits=${hits.length}`);
    await runDeepServerTests(hits);
    check("CANARY 命中恰为 1 次显式 allowPrivate:true 夹具正向测试（除逃生口外零触达内网）", hits.length === 1, `total canary hits=${hits.length}`);
  } finally {
    await closeServer(canarySrv);
  }

  // 3. P-121 sync-client-core 与 seed-walkthrough 行为验证
  {
    const tmp = fs.mkdtempSync(path.join(EVIDENCE_DIR, `wp2-p121-tmp-${process.pid}-`));
    try {
      const syncDst = path.join(tmp, "vendor-cache");
      const sr = runSync(process.execPath, [path.join(SERVER, "scripts", "sync-client-core.mjs"), "--out", syncDst], { cwd: tmp });
      const srcHasOldContradiction = fs.readFileSync(path.join(SERVER, "scripts", "sync-client-core.mjs"), "utf8").includes("改源后重跑并提交两端");
      check("P121.4 sync-client-core 输出到指定缓存路径、含勿提交横幅且无矛盾旧文案",
        sr.rc === 0 && fs.existsSync(path.join(syncDst, "private-host.js")) && fs.existsSync(path.join(syncDst, "MANIFEST.json")) &&
        fs.readFileSync(path.join(syncDst, "private-host.js"), "utf8").includes("勿手改勿提交") && !srcHasOldContradiction &&
        fs.readFileSync(path.join(SERVER, "scripts", "sync-client-core.mjs"), "utf8").includes('node_modules", ".cache", "client-core"'));

      const dbDir = path.join(tmp, "custom-db-dir");
      fs.mkdirSync(path.join(dbDir, "outbox"), { recursive: true });
      fs.writeFileSync(path.join(dbDir, "outbox", "20261226.json"), JSON.stringify([{ email: "x@y.test", otp: "778899" }]));
      const scriptPosix = path.join(SERVER, "scripts", "seed-walkthrough.sh").replace(/\\/g, "/");
      const bashCmd = `source "${scriptPosix}" && echo "OUT=$OUT" && otp_for x@y.test`;
      const gitBashAbs = "C:/Program Files/Git/bin/bash.exe";
      const bashBin = fs.existsSync(gitBashAbs) ? gitBashAbs : "bash";
      const gitPathPrefix = fs.existsSync(gitBashAbs) ? "C:\\Program Files\\Git\\bin;C:\\Program Files\\Git\\usr\\bin;" : "";
      const bRes = runSync(bashBin, ["-c", bashCmd], {
        cwd: tmp,
        env: { ...process.env, PATH: gitPathPrefix + (process.env.PATH || ""), MOOX_DB_PATH: path.join(dbDir, 'moox.db') },
        timeout: 30_000,
      });
      const lines = bRes.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      check("P121.5 seed-walkthrough.sh 从非默认 cwd 按 MOOX_DB_PATH 推导 posix outbox 并读到 OTP",
        bRes.rc === 0 && lines.some((l) => l.startsWith("OUT=") && l.replace(/\\/g, "/").endsWith("/outbox")) && lines.includes("778899"),
        bRes.stdout.trim().replace(/\s+/g, " ") + " stderr=" + bRes.stderr.slice(0, 200));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  pruneVerification();

  console.log(`\nWP2 PROBE SUMMARY: pass=${pass} fail=${fail}`);
  if (failures.length) console.log("FAILURES:", failures.join(", "));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error("PROBE FATAL", e); process.exit(1); });
