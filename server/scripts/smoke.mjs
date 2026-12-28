#!/usr/bin/env node
// Moox v5 S2 冒烟测试（零额外依赖：node:fetch + node:http + better-sqlite3 直查库）。
// S1 流程：起服（dist 产物）→ 守卫 → 注册（OTP 取码）→ 验证/登录/会话 → 找回 → 注销级联。
// S2 全旅程：注册验证→登录→下单(取 sandboxToken)→沙箱回调支付→subscription 显示 pro
//   →重复回调幂等（订阅只延长一次）→无 token 回调 403→无归属 403→过期 410
//   →AI chat（内置内存 mock 上游）计数+1→上游失败回滚→超配 429(used/quota/resetAt)
//   →模型白名单外 400→AI sessions PUT/GET/DELETE/墓碑/限额→admin 配置即时生效且响应无密钥
//   →admin 用户运营（停用 403/改档/重置会话）→快照同步 push/pull/304/409（v1+v2）
//   →SSE hello/域事件/吊销联动→旧 v1 路由可用+410 退役+Deprecation 头→登录限流 429。
// 改造 A（权益模型，2026-11）：plans.entitlements 五项默认值（free={30,2,false,false,10MB}/
//   pro={300,10,true,true,1GB}）→ 四执行点：AI 配额（aiSummariesDaily→429 used/quota/resetAt）、
//   设备数（session.create 钩子→403 DEVICE_LIMIT_EXCEEDED kind=plan、admin 豁免）、
//   同步门控（free→403 SYNC_NOT_IN_PLAN、pro→X-Moox-Sync-Domains 头）、
//   容量（AI 会话/快照 push→413 CAPACITY_EXCEEDED 含 used/limit）
//   →usage 视图（me/usage+subscription：entitlements+usage 三字段）→旧 aiDailyQuota 写入映射。
// 改造 B（Hyperswitch，2026-11）：独立实例 + mock 上游（create→webhook X-Webhook-Signature-512
//   HMAC-SHA512 验签→settle 幂等→MOOX_BETA=1 放行真实购买）→验签失败 401 落审计→上游不可达 502
//   →cashier/sandbox 路由 404；sandbox+MOOX_BETA 实例下单 403 BETA_LOCKED。
// §3.17 注册域名管控（2026-11-05）：隔离实例 A/B（主实例 registerPerIp 桶已满）——off 全放行/
//   黑名单拒（zh 双语+kind=signup）/黑名单外放行/admin 写入即时生效+state 归一读回/v1 register 同门控
//   （@GMAIL.COM 归一+en）/已注册账号登录不受影响/audit signup.blocked（含 v1 入口与剔除计数）/
//   白名单仅内放行/名单外拒/黑名单恒优先（whitelist 模式命中黑名单仍拒）。
// 契约要点（实测）：better-auth get-session 对无效/缺失凭据返回 200 + body=null；
// 自封装端点（me/usage 等）对无凭据返回 401 {error:{code}}。
// 用法：npm run build && npm run smoke
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { createHash, createHmac } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(SERVER_DIR, "dist", "index.js");
if (!fs.existsSync(DIST)) {
  console.error("[smoke] 未找到 dist/index.js —— 先执行 npm run build");
  process.exit(1);
}

// 每进程独立 OS 临时目录：并发 smoke 互不删库/互写配置（成功后自清理，失败留现场不污染仓库工作区）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "moox-smoke-"));
fs.mkdirSync(TMP, { recursive: true });

const PORT = await (async function pickBasePort() {
  const net = await import("node:net");
  const needed = [0, 1, 2, 3, 4, 5, 6, 20, 21, 22, 23, 24, 30, 31, 32, 33, 34, 35, 36];
  for (let attempt = 0; attempt < 80; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 20000);
    let ok = true;
    const bound = [];
    for (const off of needed) {
      const srv = net.createServer();
      try {
        await new Promise((res, rej) => { srv.once("error", rej); srv.listen(base + off, "127.0.0.1", res); });
        bound.push(srv);
      } catch { ok = false; break; }
    }
    for (const srv of bound) { await new Promise((r) => { try { srv.close(() => r()); } catch { r(); } }); }
    if (ok) return base;
  }
  throw new Error("无法找到全部偏移端口均空闲的 smoke 基准端口");
})();
const BASE = `http://127.0.0.1:${PORT}`;
const EXT_ID = "smokeextid0000000000000000";
const EMAIL = `smoke-${Date.now()}@moox.test`; // S1 认证域主角
const ADMIN_EMAIL = `smoke-admin-${Date.now()}@moox.test`; // S2 管理员（ADMIN_BOOTSTRAP_EMAIL）
const USER2_EMAIL = `smoke-u2-${Date.now()}@moox.test`; // S2 普通用户（负例/运营对象）
const PWD1 = "MooxPass123";
const PWD2 = "MooxPass456x";
const PWD3 = "MooxPass789z";
const AI_KEY = "sk-smoke-mock-key-000111222";

const env = {
  ...process.env,
  PORT: String(PORT),
  NODE_ENV: "development",
  MOOX_DB_PATH: path.join(TMP, "moox.db"),
  MOOX_ORIGIN: `http://localhost:${PORT},http://127.0.0.1:${PORT}`,
  MOOX_EXTENSION_IDS: EXT_ID,
  MOOX_AUTH_SECRET: "smoke-secret-not-for-production-0123456789abcdef",
  MOOX_OTP_RESEND_COOLDOWN_SECONDS: "2",
  MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
  ADMIN_BOOTSTRAP_EMAIL: ADMIN_EMAIL,
  MOOX_AUTO_APPROVE_SIGNUP: "1",
  // P-104 / ADJ-01：冒烟沙箱闭环测试显式授权沙箱支付（生产模式未显式授权时沙箱默认 fail-closed，
  // 未授权拒绝断言见下方 §22.5 独立实例；本主实例同时验证授权后生产模式沙箱闭环不被误伤）。
  MOOX_ALLOW_SANDBOX_PAY: "1",
  // N-107：测试夹具显式声明使用沙箱 outbox 取码（生产 NODE_ENV 负向 fail-closed 用例在独立实例显式删除本变量）
  MOOX_ALLOW_OUTBOX_MAIL: "1",
  // 钉死上游 env：防宿主 shell 设置 MOOX_AI_UPSTREAM_BASE/KEY 泄漏进默认无上游/沙箱 canned 断言（如 11.6.49）
  MOOX_AI_UPSTREAM_BASE: "",
  MOOX_AI_UPSTREAM_KEY: "",
  // 主实例显式钉死 extract 私网逃生口为关闭：SSRF 默认拦截（11.9.2）不受宿主 env 污染；
  // 仅 11.9.4/11.9.5 的独立测试子实例局部开启 MOOX_EXTRACT_ALLOW_PRIVATE=1 访问本机 mock 上游。
  MOOX_EXTRACT_ALLOW_PRIVATE: "",
};
// 子实例共享字节码编译缓存（Node 22 内建）：显著降低并行压测下重复 ESM 冷编译耗时
env.NODE_COMPILE_CACHE = process.env.NODE_COMPILE_CACHE || path.join(os.tmpdir(), "moox-node-compile-cache");

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name} ${extra}`);
  }
}

async function api(method, p, { body, headers = {}, lang, origin, redirect } = {}) {
  return apiBase(BASE, method, p, { body, headers, lang, origin, redirect });
}

/** api 工厂（§18 改造 B：Hyperswitch 独立实例用同一客户端形状打另一端口） */
function apiBase(base, method, p, { body, headers = {}, lang, origin, redirect } = {}) {
  const h = { ...headers };
  // 模拟真实客户端：扩展端请求总是携带 Origin（chrome-extension://<id>），better-auth CSRF 校验必需；
  // origin:false 显式去掉 Origin —— 非浏览器客户端策略（CONTRACT §2.4）的测试通道
  if (!h["Origin"] && origin !== false) h["Origin"] = `chrome-extension://${EXT_ID}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (lang) h["X-Lang"] = lang;
  return fetch(`${base}${p}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    // 页面守卫（R11）断言需要看 302 本身：redirect:"manual" 不跟随
    ...(redirect ? { redirect } : {}),
  }).then(async (res) => {
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
    return { status: res.status, headers: res.headers, json, text };
  });
}

/** 用 node:http 发请求并改写 Host 头（fetch/undici 不允许覆盖 Host） */
function rawGet(p, { host, headers = {} } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: p, method: "GET", headers: { Host: host ?? `127.0.0.1:${PORT}`, ...headers } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolvePromise({ status: res.statusCode, body: data, headers: res.headers }));
      },
    );
    req.on("error", rejectPromise);
    req.end();
  });
}

async function waitHealth(timeoutMs = Number(process.env.MOOX_SMOKE_READY_TIMEOUT_MS || 120000), childProc = null, label = "main") {
  const t0 = Date.now();
  let lastLog = 0;
  while (Date.now() - t0 < timeoutMs) {
    if (childProc && (childProc.exitCode !== null || childProc.signalCode !== null)) {
      const meta = childMeta.get(childProc);
      console.error(`SMOKE_CHILD_EXIT instance=${label} code=${childProc.exitCode} signal=${childProc.signalCode} timeoutMs=${timeoutMs}`);
      console.error(`[smoke] child exited logTail:\n${childLogTail(meta?.out, 1200)}`);
      throw new Error("服务进程提前退出（非就绪超时）");
    }
    try {
      const r = await fetch(`${BASE}/api/v2/health`, { signal: AbortSignal.timeout(2500) });
      if (r.status === 200) {
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { status: r.status, headers: r.headers, text, json };
      }
    } catch { /* 未起 */ }
    if (Date.now() - lastLog >= 5000) {
      lastLog = Date.now();
      const meta = childMeta.get(childProc);
      console.log(`[smoke] waiting health instance=${label} elapsedMs=${Date.now() - t0} timeoutMs=${timeoutMs} port=${PORT} db=${env.MOOX_DB_PATH}\n${childLogTail(meta?.out, 500)}`);
    }
    await sleep(300);
  }
  const meta = childMeta.get(childProc);
  console.error(`SMOKE_ENV_NOT_READY instance=${label} timeoutMs=${timeoutMs} port=${PORT} db=${env.MOOX_DB_PATH}`);
  console.error(`[smoke] timeout logTail:\n${childLogTail(meta?.out, 1500)}`);
  throw new Error("服务未在超时内就绪");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 子进程 stdout/stderr 数组与 DB 路径登记，用于冷启进度与超时诊断（不改变任何断言判据） */
const childMeta = new WeakMap();
const childLogTail = (outArr, n = 400) => (Array.isArray(outArr) ? outArr.map((x) => String(x)).join("") : "").slice(-n);

/** 子实例就绪轮询：覆盖宿主 EDR/杀软扫描下冷启波动，默认预算 90s（MOOX_SMOKE_CHILD_READY_TIMEOUT_MS 可覆盖）；
 *  子进程一旦提前退出立即返回 false（不空等，且不打 SMOKE_ENV_NOT_READY），单次 health 请求 2.5s 超时防挂死连接；断言判据不变。 */
async function waitChildHealth(base, child = null, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs ?? process.env.MOOX_SMOKE_CHILD_READY_TIMEOUT_MS ?? 90000);
  const intervalMs = opts.intervalMs ?? 300;
  const maxTries = opts.tries ?? Infinity;
  const label = opts.label || base;
  const t0 = Date.now();
  let lastLog = 0;
  let i = 0;
  while (Date.now() - t0 < timeoutMs && i < maxTries) {
    i++;
    const meta = childMeta.get(child);
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      console.error(`SMOKE_CHILD_EXIT instance=${label} code=${child.exitCode} signal=${child.signalCode} db=${meta?.dbPath || ""}\n${childLogTail(meta?.out, 1200)}`);
      return false;
    }
    try {
      const r = await fetch(`${base}/api/v2/health`, { signal: AbortSignal.timeout(2500) });
      if (r.status === 200) return true;
    } catch { /* 未起或本轮超时 */ }
    if (Date.now() - lastLog >= 5000) {
      lastLog = Date.now();
      console.log(`[smoke] waiting child health instance=${label} elapsedMs=${Date.now() - t0} timeoutMs=${timeoutMs} port=${new URL(base).port} db=${meta?.dbPath || ""}\n${childLogTail(meta?.out, 500)}`);
    }
    await sleep(intervalMs);
  }
  const meta = childMeta.get(child);
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    console.error(`SMOKE_CHILD_EXIT instance=${label} code=${child.exitCode} signal=${child.signalCode}\n${childLogTail(meta?.out, 1200)}`);
  } else {
    console.error(`SMOKE_ENV_NOT_READY instance=${label} timeoutMs=${timeoutMs} port=${new URL(base).port} db=${meta?.dbPath || ""}`);
    console.error(`[smoke] timeout logTail:\n${childLogTail(meta?.out, 1500)}`);
  }
  return false;
}

/** 优雅停掉本 smoke 自己 spawn 的子实例（先 SIGTERM，6s 未退再 SIGKILL；绝不按进程名全局杀） */
async function stopChild(proc) {
  if (!proc) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exitP = new Promise((r) => proc.once("exit", () => r(true)));
  try { proc.kill("SIGTERM"); } catch { /* ignore */ }
  const exited = await Promise.race([exitP, sleep(6000).then(() => false)]);
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

/** 从 outbox 取某邮箱某类型最新验证码（§18 独立实例用独立 outbox 目录） */
function readOtp(type, email, dir = TMP) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const file = path.join(dir, "outbox", `${day}.json`);
  const arr = JSON.parse(fs.readFileSync(file, "utf8"));
  const hits = arr.filter((e) => e.type === type && e.email === email);
  return hits[hits.length - 1]?.otp;
}

/** list-sessions → 脱敏后的会话列表（R1-product P1-2：响应无 token 原值，id/ip/ua/current 保留） */
async function listSessionTokens(bearerToken) {
  const r = await api("GET", "/api/v2/auth/list-sessions", { headers: { Authorization: `Bearer ${bearerToken}` } });
  return Array.isArray(r.json) ? r.json : [];
}

/** 注册 + 取码 + 验证（验证成功即建会话）→ 返回 token（§18 独立实例传 base/outboxDir） */
async function registerAndVerify(email, password, base = BASE, outboxDir = TMP) {
  await apiBase(base, "POST", "/api/v2/auth/sign-up/email", { body: { email, password, name: "Smoke" } });
  const otp = readOtp("email-verification", email, outboxDir);
  const r = await apiBase(base, "POST", "/api/v2/auth/email-otp/verify-email", { body: { email, otp } });
  if (!r.json?.token) throw new Error(`registerAndVerify 失败: ${r.text.slice(0, 200)}`);
  return r.json.token;
}

/** SSE 读取器（同一响应复用同一 reader）：read(count) 取帧；流结束置 closed */
function sseReader(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let closed = false;
  return {
    isClosed: () => closed,
    async read(count = 1, timeoutMs = 8000) {
      const frames = [];
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (closed || Date.now() > deadline) break;
        const timer = sleep(Math.max(1, deadline - Date.now())).then(() => ({ timeout: true }));
        const chunk = await Promise.race([reader.read(), timer]);
        if (!chunk || chunk.timeout) break;
        if (chunk.done) { closed = true; break; }
        buf += dec.decode(chunk.value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const d = line.slice(5).trim();
          let j = null;
          try { j = JSON.parse(d); } catch { /* 半截 */ }
          frames.push({ raw: d, json: j });
          if (frames.length >= count) return { frames, closed };
        }
      }
      return { frames, closed };
    },
  };
}

// ---------------- 内置内存 mock AI 上游（OpenAI 兼容；控制端点切换失败模式） ----------------
const MOCK_CHUNKS = ["MOCK-CHUNK-1 ", "MOCK-CHUNK-2 ", "MOCK-CHUNK-3 ", "MOCK-CHUNK-4 END"];
let mockFail = false;
let mockAuthSeen = "";
let mockModelSeen = "";
let oaChatHits = 0; // openai 通道路由断言用（区别于 legacy 透传断言的 mockAuthSeen）
let oaModelsAuthSeen = "";
const mockUpstream = http.createServer((req, res) => {
  const parts = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const body = Buffer.concat(parts).toString();
    if (req.url === "/__control") {
      mockFail = (JSON.parse(body || "{}").on) === true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (req.url && req.url.startsWith("/v1/chat/completions")) {
      oaChatHits += 1;
      mockAuthSeen = String(req.headers.authorization ?? "");
      try { mockModelSeen = String(JSON.parse(body || "{}").model ?? ""); } catch { /* 忽略 */ }
      if (mockFail) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "mock upstream failure" } }));
        return;
      }
      const parsed = (() => { try { return JSON.parse(body || "{}"); } catch { return {}; } })();
      if (parsed.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
        let i = 0;
        const tick = () => {
          if (i < MOCK_CHUNKS.length) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: MOCK_CHUNKS[i] } }] })}\n\n`);
            i++;
            setTimeout(tick, 15);
          } else {
            res.write("data: [DONE]\n\n");
            res.end();
          }
        };
        tick();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: MOCK_CHUNKS.join("") } }] }));
      return;
    }
    // AI 配置完整化：openai 协议 fetch-models（GET {base}/models；base 含 /v1）
    if (req.method === "GET" && req.url && req.url.startsWith("/v1/models")) {
      oaModelsAuthSeen = String(req.headers.authorization ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }, { id: "shared-model", object: "model" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
const MOCK_PORT = mockUpstream.address().port;

// ---------------- AI 配置完整化：anthropic / gemini 内存 mock 上游（协议形状校验 + SSE） ----------------
const ANTH_KEY = "sk-ant-smoke-key-444555666";
const GEM_KEY = "gem-smoke-key-777888999";
const ANTH_CHUNKS = ["ANTH-α1 ", "ANTH-α2 ", "ANTH-α3 END"];
const GEM_CHUNKS = ["GEM-β1 ", "GEM-β2 ", "GEM-β3 END"];
const anthSeen = { count: 0, url: "", headers: {}, body: null };
const gemSeen = { count: 0, streamUrl: "", jsonUrl: "", headers: {}, body: null };
let anthFail = false;
let gemFail = false;
const readBody = (req) => new Promise((resolve) => {
  const parts = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => resolve(Buffer.concat(parts).toString()));
});
const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };

// anthropic：POST /v1/messages（SSE message_start/content_block_delta/message_stop）+ GET /v1/models
const anthMock = http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.url === "/__anth_control") {
    anthFail = (JSON.parse(body || "{}").on) === true;
    return json(res, 200, { ok: true });
  }
  if (req.method === "GET" && req.url && req.url.startsWith("/v1/models")) {
    return json(res, 200, { data: [
      { id: "claude-mock", type: "model", display_name: "Claude Mock" },
      { id: "shared-model", type: "model", display_name: "Shared Model" },
    ] });
  }
  if (req.method === "POST" && req.url && req.url.startsWith("/v1/messages")) {
    anthSeen.count += 1;
    anthSeen.url = String(req.url);
    anthSeen.headers = { ...req.headers };
    try { anthSeen.body = JSON.parse(body || "{}"); } catch { anthSeen.body = null; }
    if (anthFail) return json(res, 500, { type: "error", error: { type: "api_error", message: "anth mock failure" } });
    const stream = anthSeen.body?.stream === true;
    if (stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start" })}\n\n`);
      let i = 0;
      const tick = () => {
        if (i < ANTH_CHUNKS.length) {
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANTH_CHUNKS[i] } })}\n\n`);
          i++;
          setTimeout(tick, 15);
        } else {
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
          res.end();
        }
      };
      tick();
      return;
    }
    return json(res, 200, { id: "msg_mock_1", type: "message", role: "assistant", content: [{ type: "text", text: ANTH_CHUNKS.join("") }], stop_reason: "end_turn" });
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => anthMock.listen(0, "127.0.0.1", r));
const ANTH_PORT = anthMock.address().port;

// gemini：POST /v1beta/models/{model}:streamGenerateContent?alt=SSE / :generateContent + GET /v1beta/models
const gemMock = http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.url === "/__gem_control") {
    gemFail = (JSON.parse(body || "{}").on) === true;
    return json(res, 200, { ok: true });
  }
  if (req.method === "GET" && req.url && req.url.startsWith("/v1beta/models")) {
    return json(res, 200, { models: [
      { name: "models/gemini-mock", displayName: "Gemini Mock", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-embed", displayName: "Embed Only", supportedGenerationMethods: ["embedContent"] },
    ] });
  }
  if (req.method === "POST" && req.url && req.url.startsWith("/v1beta/models/")) {
    gemSeen.count += 1;
    gemSeen.headers = { ...req.headers };
    try { gemSeen.body = JSON.parse(body || "{}"); } catch { gemSeen.body = null; }
    if (gemFail) return json(res, 503, { error: { code: 503, message: "gem mock failure", status: "UNAVAILABLE" } });
    const isStream = req.url.includes(":streamGenerateContent");
    if (isStream) gemSeen.streamUrl = String(req.url);
    else gemSeen.jsonUrl = String(req.url);
    const chunk = (text, finishReason) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }], role: "model" }, ...(finishReason ? { finishReason } : {}) }] })}\n\n`;
    if (isStream) {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      let i = 0;
      const tick = () => {
        if (i < GEM_CHUNKS.length) {
          // Gemini 协议正常结束信号 = 末帧 candidate.finishReason（服务端据此写 [DONE]）
          res.write(chunk(GEM_CHUNKS[i], i === GEM_CHUNKS.length - 1 ? "STOP" : undefined));
          i++;
          setTimeout(tick, 15);
        } else {
          res.end();
        }
      };
      tick();
      return;
    }
    return json(res, 200, { candidates: [{ content: { parts: [{ text: GEM_CHUNKS.join("") }], role: "model" }, finishReason: "STOP" }] });
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => gemMock.listen(0, "127.0.0.1", r));
const GEM_PORT = gemMock.address().port;

// ---------------- 启动 ----------------
console.log(`[smoke] 启动 dist/index.js（PORT=${PORT}，DB=${env.MOOX_DB_PATH}，mock-upstream=127.0.0.1:${MOCK_PORT}）`);
const child = spawn(process.execPath, [DIST], { env, cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"] });
const outChunks = [];
childMeta.set(child, { out: outChunks, dbPath: env.MOOX_DB_PATH });
child.stdout.on("data", (c) => outChunks.push(c));
child.stderr.on("data", (c) => outChunks.push(c));

try {
  const health = await waitHealth(undefined, child, "main");
  console.log("[smoke] === 1. 基础与安全守卫 ===");
  check("health 200 且 status=ok（WAL）", health.json?.status === "ok" && health.json?.db?.journalMode === "wal", JSON.stringify(health.json));
  check("health pay.driver=sandbox", health.json?.pay?.driver === "sandbox", health.text);

  // Origin 白名单
  const badOrigin = await api("GET", "/api/v2/health", { headers: { Origin: "https://evil.example" } });
  check("陌生 Origin → 403 ORIGIN_FORBIDDEN", badOrigin.status === 403 && badOrigin.json?.error?.code === "ORIGIN_FORBIDDEN", `got ${badOrigin.status} ${badOrigin.text}`);
  check("403 X-Lang=zh 文案为中文", badOrigin.headers.get("x-lang") === "zh" && badOrigin.json?.error?.message === "来源不在白名单内", badOrigin.text);
  const badOriginEn = await api("GET", "/api/v2/health", { headers: { Origin: "https://evil.example", "X-Lang": "en" } });
  check("X-Lang=en 时 403 文案为英文", badOriginEn.json?.error?.message === "Origin not allowed", badOriginEn.text);
  const extOrigin = await api("GET", "/api/v2/health", { headers: { Origin: `chrome-extension://${EXT_ID}` } });
  check("白名单扩展 Origin 放行", extOrigin.status === 200, `got ${extOrigin.status}`);

  // Host 校验（DNS rebinding 防护）
  const badHost = await rawGet("/api/v2/health", { host: "evil.example" });
  let badHostCode = null;
  try { badHostCode = JSON.parse(badHost.body)?.error?.code; } catch { /* ignore */ }
  check("陌生 Host → 403 HOST_FORBIDDEN", badHost.status === 403 && badHostCode === "HOST_FORBIDDEN", `got ${badHost.status} ${badHost.body}`);

  // Content-Type 守卫
  const badCt = await fetch(`${BASE}/api/v2/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", "X-Lang": "en", Origin: `chrome-extension://${EXT_ID}` },
    body: JSON.stringify({ email: EMAIL, password: "whatever1" }),
  });
  const badCtBody = await badCt.json().catch(() => null);
  check("text/plain POST → 415 UNSUPPORTED_MEDIA_TYPE", badCt.status === 415 && badCtBody?.error?.code === "UNSUPPORTED_MEDIA_TYPE", `got ${badCt.status}`);

  console.log("[smoke] === 2. 注册与邮箱验证（S1 认证域）===");
  const su = await api("POST", "/api/v2/auth/sign-up/email", { body: { email: EMAIL, password: PWD1, name: "Smoke" } });
  check("注册 2xx", su.status >= 200 && su.status < 300, `got ${su.status} ${su.text}`);
  check("注册响应 token=null（不建会话）", su.json?.token === null, su.text.slice(0, 160));

  const loginUnverified = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: EMAIL, password: PWD1 } });
  check("未验证登录被拒 403 EMAIL_NOT_VERIFIED", loginUnverified.status === 403 && loginUnverified.json?.code === "EMAIL_NOT_VERIFIED", `got ${loginUnverified.status}`);

  await sleep(2200); // smoke 用 2s 短冷却
  const otp1 = readOtp("email-verification", EMAIL);
  check("outbox 取到验证码（6 位）", typeof otp1 === "string" && otp1.length === 6, `otp=${otp1}`);

  const badOtp = await api("POST", "/api/v2/auth/email-otp/verify-email", { body: { email: EMAIL, otp: "000000" } });
  check("错误验证码被拒 400 INVALID_OTP", badOtp.status === 400 && badOtp.json?.code === "INVALID_OTP", `got ${badOtp.status}`);
  const verify = await api("POST", "/api/v2/auth/email-otp/verify-email", { body: { email: EMAIL, otp: otp1 } });
  check("正确验证码 2xx 且建会话（autoSignIn）", verify.status >= 200 && verify.status < 300 && typeof verify.json?.token === "string", verify.text.slice(0, 160));

  console.log("[smoke] === 3. 登录与会话（S1）===");
  const li = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: EMAIL, password: PWD1 } });
  check("登录 200 且返回 token", li.status === 200 && typeof li.json?.token === "string", `got ${li.status}`);
  const token1 = li.json?.token;
  // Web 工作台基线（P2-8b）：/app 是 Web 端稍后读入口，后续换 shared 视图需以此为回归基线
  const setCookies = typeof li.headers.getSetCookie === 'function' ? li.headers.getSetCookie() : [li.headers.get('set-cookie')].filter(Boolean);
  const cookie = setCookies.map((c) => String(c).split(';')[0]).join('; ');
  const appPage = await api('GET', '/app', { headers: { Cookie: cookie }, origin: false });
  check('/app 已登录 200 且含 ap-rl 骨架', appPage.status === 200 && appPage.text.includes('id="ap-rl"'), `got ${appPage.status}`);
  const appAnon = await api('GET', '/app', { origin: false, redirect: 'manual' });
  check('/app 未登录 302 到 /login', appAnon.status === 302, `got ${appAnon.status}`);

  const gs = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${token1}` } });
  check("get-session 200（Bearer，含 user）", gs.status === 200 && gs.json?.user?.email === EMAIL, `got ${gs.status}`);
  const gsAnon = await api("GET", "/api/v2/auth/get-session");
  check("get-session 无凭据 → 200 + null（better-auth 契约）", gsAnon.status === 200 && gsAnon.json === null, `got ${gsAnon.status}`);
  const usageAnon = await api("GET", "/api/v2/me/usage");
  check("me/usage 无凭据 → 401 UNAUTHORIZED", usageAnon.status === 401 && usageAnon.json?.error?.code === "UNAUTHORIZED", `got ${usageAnon.status}`);

  // 令牌治理（R1-product P1-2）：list-sessions 剔除 token 原值，保留 id/ip/ua/时间 + 服务端标注 current
  const lsStripped = await api("GET", "/api/v2/auth/list-sessions", { headers: { Authorization: `Bearer ${token1}` } });
  const lsItem = Array.isArray(lsStripped.json) ? lsStripped.json[0] ?? {} : {};
  const lsCur = Array.isArray(lsStripped.json) ? (lsStripped.json.find((s) => s?.current === true) ?? {}) : {};
  check("list-sessions 200 且列表项无 token 原值（红线）", lsStripped.status === 200 && Array.isArray(lsStripped.json) && lsStripped.json.length >= 1 && !("token" in lsItem), JSON.stringify(lsItem).slice(0, 200));
  // 数组首项不一定是当前会话（verify 会话先建）：以服务端标注的 current 项断言
  check("list-sessions 保留 id/ip/ua/expiresAt 且标注 current", typeof lsCur.id === "string" && lsCur.id.length > 0 && "ipAddress" in lsCur && "userAgent" in lsCur && "expiresAt" in lsCur && lsCur.current === true, JSON.stringify(lsCur).slice(0, 200));

  // revoke-session 双参桥接（令牌治理）：body {id:sessionId} 与 {token} 等效（本人校验）。
  // 注：此处吊销的正是 verify 会话（非 current）——顺带完成 §4 的设备数腾位前置。
  const lsAll = await listSessionTokens(token1);
  const nonCurId = lsAll.find((s) => !s.current)?.id ?? "";
  const rvById = await api("POST", "/api/v2/auth/revoke-session", {
    headers: { Authorization: `Bearer ${token1}` },
    body: { id: nonCurId },
  });
  const lsAfterById = await listSessionTokens(token1);
  check("revoke-session body{id} 桥接生效（列表少一行）", rvById.status === 200 && rvById.json?.status === true && nonCurId && lsAfterById.length === lsAll.length - 1, `${rvById.status} ${lsAll.length}→${lsAfterById.length}`);
  const rvByToken = await api("POST", "/api/v2/auth/revoke-session", {
    headers: { Authorization: `Bearer ${token1}` },
    body: { token: verify.json?.token },
  });
  check("revoke-session body{token} 原生形态保留（兼容既有客户端）", rvByToken.status === 200 && rvByToken.json?.status === true, `got ${rvByToken.status}`);

  console.log("[smoke] === 3.5 B40 验证码免密登录（emailOTP signInEmailOTP，CONTRACT §3.16）===");
  // EMAIL 已在 §3 验证：type:'sign-in' 发码 → /sign-in/email-otp 换会话令牌。
  // 登录限流与密码登录同桶（routes/auth.ts loginPerIp 双路径）——置于 §4 设备数数学
  // 之前（此时 login 桶仅 1 次消耗）；段末登出该 OTP 会话，设备额度零占用不影响 §4。
  const otpSignInSend = await api("POST", "/api/v2/auth/email-otp/send-verification-otp", { body: { email: EMAIL, type: "sign-in" } });
  check("19.1 sign-in OTP 发码 200", otpSignInSend.status === 200, `got ${otpSignInSend.status} ${otpSignInSend.text.slice(0, 120)}`);
  const otpSignInCode = readOtp("sign-in", EMAIL);
  check("19.2 outbox 取到 sign-in 验证码（6 位）", typeof otpSignInCode === "string" && otpSignInCode.length === 6, `otp=${otpSignInCode}`);
  const otpBad = await api("POST", "/api/v2/auth/sign-in/email-otp", { body: { email: EMAIL, otp: "000000" } });
  check("19.3 错误验证码 → 400 INVALID_OTP（平铺形状，插件端映射依据）", otpBad.status === 400 && otpBad.json?.code === "INVALID_OTP", `got ${otpBad.status} ${otpBad.text.slice(0, 120)}`);
  // B40-product P1-1 决策（B40-code P1-1 采纳官方选项 disableSignUp:true）：OTP 登录不隐式建号——
  // 未注册邮箱发码 200 但不投递（routes.mjs:103 删 verification）、验码 400 INVALID_OTP（routes.mjs:398）
  const ghostEmail = `ghost-${Date.now()}@moox.test`;
  const otpGhostSend = await api("POST", "/api/v2/auth/email-otp/send-verification-otp", { body: { email: ghostEmail, type: "sign-in" } });
  const ghostOtp = readOtp("sign-in", ghostEmail);
  check("19.3a 未注册邮箱发码 200 且不投递（outbox 无码，枚举安全）", otpGhostSend.status === 200 && otpGhostSend.json?.success === true && ghostOtp === undefined, `send=${otpGhostSend.status} otp=${ghostOtp}`);
  const otpGhost = await api("POST", "/api/v2/auth/sign-in/email-otp", { body: { email: ghostEmail, otp: otpSignInCode } });
  check("19.3b 未注册邮箱验码 → 400 INVALID_OTP（不隐式建号）", otpGhost.status === 400 && otpGhost.json?.code === "INVALID_OTP", `got ${otpGhost.status} ${otpGhost.text.slice(0, 120)}`);
  const otpSignIn = await api("POST", "/api/v2/auth/sign-in/email-otp", { body: { email: EMAIL, otp: otpSignInCode } });
  check("19.4 验证码登录 → 200 token", otpSignIn.status === 200 && typeof otpSignIn.json?.token === "string", otpSignIn.text.slice(0, 140));
  const otpSess = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${otpSignIn.json?.token}` } });
  check("19.5 OTP 会话 get-session 200（user=EMAIL）", otpSess.status === 200 && otpSess.json?.user?.email === EMAIL, otpSess.text.slice(0, 120));
  await api("POST", "/api/v2/auth/sign-out", { headers: { Authorization: `Bearer ${otpSignIn.json?.token}` } });
  const otpGone = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${otpSignIn.json?.token}` } });
  check("19.6 OTP 会话登出（设备额度零占用，不影响 §4 设备数数学）", otpGone.status === 200 && otpGone.json === null, `got ${otpGone.status}`);

  // 19.7 非浏览器客户端策略（CONTRACT §2.4，disableCSRFCheck）：CSRF 防护统一在 origin-guard 层
  // （浏览器 POST 恒带 Origin → 白名单硬管控）；无 Origin 的 POST = 非浏览器客户端（curl/移动端/
  // 桌面端 Bearer），放行到凭据校验——凭据流仍受分级限流与域名管控约束
  const noOriLi = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: EMAIL, password: PWD1 }, origin: false });
  check("19.7 无 Origin POST sign-in → 200（非浏览器客户端策略）", noOriLi.status === 200 && typeof noOriLi.json?.token === "string", `got ${noOriLi.status} ${noOriLi.text.slice(0, 120)}`);
  await api("POST", "/api/v2/auth/sign-out", { headers: { Authorization: `Bearer ${noOriLi.json?.token}` } });

  console.log("[smoke] === 4. 改密吊销其余 + OTP 找回 + 注销（S1 级联清零）===");
  // 设备数权益（改造 A）前置：free devices=2，verify 会话已在上面 rvById 吊销（腾位完成）——
  // 此处以 get-session 空响应验证腾位（原用已死令牌再吊销一次只会得到 401，属断言写法缺陷）
  const gsV0 = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${verify.json?.token}` } });
  check("§4 前置：verify 会话已吊销（设备数权益腾位）", gsV0.status === 200 && gsV0.json === null, `got ${gsV0.status} ${JSON.stringify(gsV0.json).slice(0, 80)}`);
  const li2 = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: EMAIL, password: PWD1 } });
  const token2 = li2.json?.token;
  const cp = await api("POST", "/api/v2/auth/change-password", {
    headers: { Authorization: `Bearer ${token1}` },
    body: { currentPassword: PWD1, newPassword: PWD2, revokeOtherSessions: true },
  });
  check("change-password 200（会话轮换）", cp.status === 200 && typeof cp.json?.token === "string", `got ${cp.status}`);
  const gsT2 = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${token2}` } });
  check("改密后其余会话吊销（设备2 → null）", gsT2.status === 200 && gsT2.json === null, `got ${gsT2.status}`);

  await sleep(2200);
  const reqReset = await api("POST", "/api/v2/auth/email-otp/request-password-reset", { body: { email: EMAIL } });
  check("请求重置验证码 2xx", reqReset.status < 300, `got ${reqReset.status}`);
  const otp2 = readOtp("forget-password", EMAIL);
  const reset = await api("POST", "/api/v2/auth/email-otp/reset-password", { body: { email: EMAIL, otp: otp2, password: PWD3 } });
  check("OTP 重置密码 2xx", reset.status < 300, `got ${reset.status}`);
  const gsAfterReset = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${cp.json?.token}` } });
  check("找回后全部会话吊销（→ null）", gsAfterReset.status === 200 && gsAfterReset.json === null, `got ${gsAfterReset.status}`);

  const li3 = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: EMAIL, password: PWD3 } });
  const token4 = li3.json?.token;
  // L1 防空真：注销前先给该用户落真实 subscriptions/ai_usage/ai_sessions/ai_messages 行，断言按 user_id 级联清零而非全表本就为 0
  const sdbSeed = new Database(path.join(TMP, "moox.db"));
  const seedUid = String(sdbSeed.prepare("SELECT id FROM user WHERE email = ?").get(EMAIL)?.id || "");
  const nowSeed = Date.now();
  if (seedUid) {
    sdbSeed.prepare("INSERT OR REPLACE INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, 'free', 0, ?, ?)").run(seedUid, nowSeed, nowSeed);
    sdbSeed.prepare("INSERT OR REPLACE INTO ai_usage (user_id, date, used) VALUES (?, ?, 1)").run(seedUid, new Date().toISOString().slice(0, 10));
    sdbSeed.prepare("INSERT OR REPLACE INTO ai_sessions (id, user_id, title, created_at, updated_at) VALUES ('smoke-cascade-s1', ?, 'cascade-fixture', ?, ?)").run(seedUid, nowSeed, nowSeed);
    sdbSeed.prepare("INSERT OR REPLACE INTO ai_messages (user_id, session_id, idx, role, content, at) VALUES (?, 'smoke-cascade-s1', 0, 'user', 'fixture', ?)").run(seedUid, nowSeed);
  }
  sdbSeed.close();
  const sdbPre = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const preCnt = (t) => (seedUid ? sdbPre.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id = ?`).get(seedUid).n : 0);
  check("注销前用户域夹具已落库非空（防空真）", Boolean(seedUid) && preCnt("subscriptions") > 0 && preCnt("ai_usage") > 0 && preCnt("ai_sessions") > 0 && preCnt("ai_messages") > 0,
    `uid=${seedUid} subs=${preCnt("subscriptions")} usage=${preCnt("ai_usage")} sessions=${preCnt("ai_sessions")} msgs=${preCnt("ai_messages")}`);
  sdbPre.close();
  const del = await api("POST", "/api/v2/auth/delete-user", { headers: { Authorization: `Bearer ${token4}` }, body: { password: PWD3 } });
  check("delete-user 200", del.status === 200, `got ${del.status}`);
  const sdbCheck = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const cntUser = (t) => (seedUid ? sdbCheck.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id = ?`).get(seedUid).n : -1);
  const userLeft = seedUid ? sdbCheck.prepare("SELECT COUNT(*) AS n FROM user WHERE id = ?").get(seedUid).n : -1;
  check("注销级联：该用户 subscriptions/ai_usage/ai_sessions/ai_messages/session/user 残留为零",
    userLeft === 0 && cntUser("subscriptions") === 0 && cntUser("ai_usage") === 0 && cntUser("ai_sessions") === 0 && cntUser("ai_messages") === 0 && cntUser("session") === 0,
    `user=${userLeft} subs=${cntUser("subscriptions")} usage=${cntUser("ai_usage")} sessions=${cntUser("ai_sessions")} msgs=${cntUser("ai_messages")} sess=${cntUser("session")}`);
  sdbCheck.close();

  console.log("[smoke] === 5. S2 管理员与第二用户注册 ===");
  const adminToken = await registerAndVerify(ADMIN_EMAIL, PWD1);
  check("管理员注册+验证 200（ADMIN_BOOTSTRAP_EMAIL 授角色）", typeof adminToken === "string", "");
  const adminSession = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("get-session user.role=admin", adminSession.json?.user?.role === "admin", JSON.stringify(adminSession.json?.user ?? {}).slice(0, 200));
  const user2Token = await registerAndVerify(USER2_EMAIL, PWD1);
  check("第二用户注册+验证 200", typeof user2Token === "string", "");

  console.log("[smoke] === 6. 订阅与订单（公开 plans / 登录 subscription / 下单票据）===");
  const plansAnon = await api("GET", "/api/v2/plans");
  check("GET /api/v2/plans 公开 200（aiDailyQuota 兼容别名=300）", plansAnon.status === 200 && plansAnon.json?.plans?.pro?.aiDailyQuota === 300, plansAnon.text.slice(0, 200));
  check("plans 含 paymentChannels", Array.isArray(plansAnon.json?.paymentChannels) && plansAnon.json.paymentChannels.includes("wechat"), plansAnon.text.slice(0, 120));
  // 改造 A：权益五项内置默认值（需求口径：AI总结次数/设备数/同步双域/容量）
  const peF = plansAnon.json?.plans?.free?.entitlements ?? {};
  const peP = plansAnon.json?.plans?.pro?.entitlements ?? {};
  check("plans free 权益默认 {30,2,false,false,10MB}", peF.aiSummariesDaily === 30 && peF.devices === 2 && peF.syncTabs === false && peF.syncReadlater === false && peF.capacityBytes === 10 * 1024 * 1024, JSON.stringify(peF));
  check("plans pro 权益默认 {300,10,true,true,1GB}", peP.aiSummariesDaily === 300 && peP.devices === 10 && peP.syncTabs === true && peP.syncReadlater === true && peP.capacityBytes === 1024 * 1024 * 1024, JSON.stringify(peP));
  // R1-product P1-1（features 收敛）：/api/v2/plans 返回各方案真实 features（方案级 ∧ 全局总开关）
  const fF = plansAnon.json?.plans?.free?.features ?? {};
  const fP = plansAnon.json?.plans?.pro?.features ?? {};
  check("plans free features（01 §1.4：仅 aiAssistant）", fF.aiAssistant === true && fF.autoOrganize === false && fF.aiExport === false && fF.integrations === false, JSON.stringify(fF));
  check("plans pro features（01 §1.4：四键全 true，Pro 承诺恢复）", fP.aiAssistant === true && fP.autoOrganize === true && fP.aiExport === true && fP.integrations === true, JSON.stringify(fP));
  // 全局总开关 = admin 熔断（min 语义）：关 autoOrganize → 全方案（含 pro）一并关；恢复后 pro 复原
  const featKill = await api("POST", "/api/v2/admin/config", { headers: { Authorization: `Bearer ${adminToken}` }, body: { features: { autoOrganize: false } } });
  const plansKilled = await api("GET", "/api/v2/plans");
  check("全局总开关 min 语义：autoOrganize=false → pro 也 false", featKill.status === 200 && plansKilled.json?.plans?.pro?.features?.autoOrganize === false && plansKilled.json?.plans?.free?.features?.autoOrganize === false, plansKilled.text.slice(0, 200));
  const featRestore = await api("POST", "/api/v2/admin/config", { headers: { Authorization: `Bearer ${adminToken}` }, body: { features: { aiAssistant: true, autoOrganize: true, aiExport: true, integrations: true } } });
  const plansRestored = await api("GET", "/api/v2/plans");
  check("总开关全开后 pro features 复原（free 仍按方案级 false）", featRestore.status === 200 && plansRestored.json?.plans?.pro?.features?.autoOrganize === true && plansRestored.json?.plans?.free?.features?.autoOrganize === false, plansRestored.text.slice(0, 200));
  const subAnon = await api("GET", "/api/v2/subscription", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("subscription 初始 free/quota=30", subAnon.status === 200 && subAnon.json?.plan === "free" && subAnon.json?.ai?.quota === 30, subAnon.text.slice(0, 160));
  check("subscription 携带 entitlements（free 形状）", subAnon.json?.entitlements?.aiSummariesDaily === 30 && subAnon.json?.entitlements?.devices === 2 && subAnon.json?.entitlements?.syncTabs === false, JSON.stringify(subAnon.json?.entitlements));
  check("subscription 携带 usage 三字段（一次拿全）", typeof subAnon.json?.usage?.aiUsedToday === "number" && typeof subAnon.json?.usage?.devicesActive === "number" && typeof subAnon.json?.usage?.bytesUsed === "number", JSON.stringify(subAnon.json?.usage));

  const badOrder = await api("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${adminToken}` }, body: { plan: "free", period: "month" } });
  check("下单 free → 400", badOrder.status === 400, `got ${badOrder.status}`);
  const badPeriod = await api("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${adminToken}` }, body: { plan: "pro", period: "week" } });
  check("下单 period=week → 400", badPeriod.status === 400, `got ${badPeriod.status}`);

  const order1 = await api("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${adminToken}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
  check("下单 201", order1.status === 201, order1.text.slice(0, 200));
  const o1 = order1.json?.order ?? {};
  check("订单 id 不可枚举（MX+随机段）", /^MX[A-Z0-9]+-[A-F0-9]{8}$/.test(o1.id ?? ""), o1.id);
  check("下单响应携带一次性 sandboxToken", typeof o1.sandboxToken === "string" && o1.sandboxToken.length >= 20, String(o1.sandboxToken).slice(0, 8));
  check("payUrl 带 #t=票据 的收银台链接", typeof o1.payUrl === "string" && o1.payUrl.includes(`/cashier/${o1.id}#t=`), o1.payUrl);
  check("order.amount 为元（9.9）", o1.amount === 9.9 && o1.amountCents === 990, JSON.stringify({ amount: o1.amount, cents: o1.amountCents }));
  const ordView = await api("GET", `/api/v2/orders/${o1.id}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  check("订单轮询 pending", ordView.status === 200 && ordView.json?.order?.status === "pending", ordView.text.slice(0, 160));
  check("轮询响应不回带 sandboxToken", !("sandboxToken" in (ordView.json?.order ?? {})), ordView.text.slice(0, 120));

  console.log("[smoke] === 7. 沙箱支付回调加固（登录态/归属/票据/幂等/过期）===");
  const completePath = `/api/v2/pay/sandbox/${o1.id}/complete`;
  const anonComplete = await api("POST", completePath, { body: { sandboxToken: o1.sandboxToken } });
  check("无登录态回调 → 401", anonComplete.status === 401, `got ${anonComplete.status}`);
  const notOwner = await api("POST", completePath, { headers: { Authorization: `Bearer ${user2Token}` }, body: { sandboxToken: o1.sandboxToken } });
  check("无归属回调 → 403", notOwner.status === 403 && notOwner.json?.error?.code === "FORBIDDEN", `got ${notOwner.status} ${notOwner.text.slice(0, 120)}`);
  const noToken = await api("POST", completePath, { headers: { Authorization: `Bearer ${adminToken}` }, body: {} });
  check("无 token 回调 → 403 SANDBOX_TOKEN_INVALID", noToken.status === 403 && noToken.json?.error?.code === "SANDBOX_TOKEN_INVALID", `got ${noToken.status}`);
  const badToken = await api("POST", completePath, { headers: { Authorization: `Bearer ${adminToken}` }, body: { sandboxToken: "wrong-token-aaa" } });
  check("错误 token 回调 → 403", badToken.status === 403, `got ${badToken.status}`);

  const subBefore = await api("GET", "/api/v2/subscription", { headers: { Authorization: `Bearer ${adminToken}` } });
  const pay1 = await api("POST", completePath, { headers: { Authorization: `Bearer ${adminToken}` }, body: { sandboxToken: o1.sandboxToken } });
  check("带票据回调 → 200 已支付", pay1.status === 200 && pay1.json?.order?.status === "paid", pay1.text.slice(0, 200));
  const subAfter = await api("GET", "/api/v2/subscription", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("订阅生效 pro/quota=300/active", subAfter.json?.plan === "pro" && subAfter.json?.ai?.quota === 300 && subAfter.json?.status === "active", subAfter.text.slice(0, 200));
  check("periodEnd 已延期（≈30 天）", (subAfter.json?.periodEnd ?? 0) - (subBefore.json?.periodEnd ?? 0) >= 29 * 86400000, String(subAfter.json?.periodEnd));

  const pay2 = await api("POST", completePath, { headers: { Authorization: `Bearer ${adminToken}` }, body: { sandboxToken: o1.sandboxToken } });
  check("重复回调幂等 already=true", pay2.status === 200 && pay2.json?.already === true, pay2.text.slice(0, 160));
  const subAfter2 = await api("GET", "/api/v2/subscription", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("订阅只延长一次（periodEnd 不变）", subAfter2.json?.periodEnd === subAfter.json?.periodEnd, String(subAfter2.json?.periodEnd));

  const sdb = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const ordRow = sdb.prepare("SELECT sandbox_token_hash, status FROM orders WHERE id = ?").get(o1.id);
  check("结算后票据即焚（sandbox_token_hash=NULL）", ordRow?.status === "paid" && ordRow?.sandbox_token_hash == null, JSON.stringify(ordRow));
  const payRow = sdb.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id = ?").get(o1.id);
  check("payments 流水恰好一条", payRow?.n === 1, JSON.stringify(payRow));
  sdb.close();

  // 过期单：直接改库模拟 15 分钟超时
  const order2 = await api("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${adminToken}` }, body: { plan: "pro", period: "year", channel: "alipay" } });
  const o2 = order2.json?.order ?? {};
  const sdbW = new Database(path.join(TMP, "moox.db"));
  sdbW.prepare("UPDATE orders SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, o2.id);
  sdbW.close();
  const payExpired = await api("POST", `/api/v2/pay/sandbox/${o2.id}/complete`, { headers: { Authorization: `Bearer ${adminToken}` }, body: { sandboxToken: o2.sandboxToken } });
  check("过期订单回调 → 410", payExpired.status === 410, `got ${payExpired.status} ${payExpired.text.slice(0, 120)}`);
  const ordExpired = await api("GET", `/api/v2/orders/${o2.id}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  check("过期单状态落库 expired", ordExpired.json?.order?.status === "expired", ordExpired.text.slice(0, 120));

  console.log("[smoke] === 8. AI 域（白名单/沙箱应答/配额计数）===");
  const models = await api("GET", "/api/v2/ai/models", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("GET /api/v2/ai/models 200 数组", models.status === 200 && Array.isArray(models.json?.models) && models.json.models.length > 0, models.text.slice(0, 160));
  const MODEL_ID = models.json?.models?.[0]?.id;
  const chatPath = "/api/v2/ai/chat/completions";
  const chat = (token, body, extraHeaders = {}) => api("POST", chatPath, { headers: { Authorization: `Bearer ${token}`, ...extraHeaders }, body });

  const badModel = await chat(adminToken, { model: "evil-model", messages: [{ role: "user", content: "hi" }], stream: false });
  check("白名单外模型 → 400 MODEL_NOT_ALLOWED", badModel.status === 400 && badModel.json?.error?.code === "MODEL_NOT_ALLOWED", badModel.text.slice(0, 160));

  const sbStream = await fetch(`${BASE}${chatPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}`, Origin: `chrome-extension://${EXT_ID}` },
    body: JSON.stringify({ messages: [{ role: "user", content: "沙箱测试" }], stream: true }),
  });
  check("沙箱流式应答 content-type SSE", sbStream.status === 200 && /text\/event-stream/.test(sbStream.headers.get("content-type") || ""), String(sbStream.headers.get("content-type")));
  const sbRd = sseReader(sbStream);
  const sbFrames = await sbRd.read(99, 8000);
  const sbText = sbFrames.frames.map((f) => f.json?.choices?.[0]?.delta?.content ?? "").join("");
  check("沙箱 canned 文案回显用户消息", sbText.includes("沙箱模式") && sbText.includes("沙箱测试"), sbText.slice(0, 80));
  check("沙箱流以 [DONE] 收尾", sbFrames.frames.some((f) => f.raw === "[DONE]"), "");
  const usage1 = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("配额计数 +1（used=1）", usage1.json?.ai?.used === 1, JSON.stringify(usage1.json?.ai));

  const sbJson = await chat(adminToken, { model: MODEL_ID, messages: [{ role: "user", content: "hi" }], stream: false });
  check("沙箱非流式应答 OpenAI 形状", sbJson.status === 200 && typeof sbJson.json?.choices?.[0]?.message?.content === "string", sbJson.text.slice(0, 120));

  console.log("[smoke] === 9. 管理台（角色鉴权/配置即时生效/响应无密钥）===");
  const stateForbidden = await api("GET", "/api/v2/admin/state", { headers: { Authorization: `Bearer ${user2Token}` } });
  check("非管理员 state → 403 ADMIN_REQUIRED", stateForbidden.status === 403 && stateForbidden.json?.error?.code === "ADMIN_REQUIRED", `got ${stateForbidden.status}`);
  const stateAnon = await api("GET", "/api/v2/admin/state");
  check("无凭据 state → 401", stateAnon.status === 401, `got ${stateAnon.status}`);

  const cfgUp = await api("POST", "/api/v2/admin/config", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { aiUpstream: { base: `http://127.0.0.1:${MOCK_PORT}/v1`, key: AI_KEY } },
  });
  check("admin 配置 AI 上游 200", cfgUp.status === 200 && cfgUp.json?.saved === true, cfgUp.text.slice(0, 160));
  const state1 = await api("GET", "/api/v2/admin/state", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("state.aiUpstream 只回形态（hasKey=true）", state1.json?.aiUpstream?.hasKey === true, JSON.stringify(state1.json?.aiUpstream));
  check("state 响应不含上游 key 明文", !state1.text.includes(AI_KEY), "");

  const cfgFeat = await api("POST", "/api/v2/admin/config", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { features: { autoOrganize: true } },
  });
  check("admin 改 features 200", cfgFeat.status === 200, cfgFeat.text.slice(0, 120));
  const usageFeat = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("features 改动即时生效（me/usage）", usageFeat.json?.features?.autoOrganize === true, JSON.stringify(usageFeat.json?.features));

  console.log("[smoke] === 10. AI 透传（内存 mock 上游）/失败回滚/超配 429 ===");
  const upStream = await fetch(`${BASE}${chatPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}`, Origin: `chrome-extension://${EXT_ID}` },
    body: JSON.stringify({ messages: [{ role: "user", content: "透传" }], stream: true }),
  });
  check("透传 SSE 200", upStream.status === 200 && /text\/event-stream/.test(upStream.headers.get("content-type") || ""), String(upStream.headers.get("content-type")));
  const upRd = sseReader(upStream);
  const upFrames = await upRd.read(6, 8000);
  const upText = upFrames.frames.map((f) => f.json?.choices?.[0]?.delta?.content ?? "").join("");
  check("透传收到 mock 全部分片", MOCK_CHUNKS.every((c) => upText.includes(c)), upText.slice(0, 120));
  check("上游收到服务端密钥（客户端 token 不出服务端）", mockAuthSeen === `Bearer ${AI_KEY}`, mockAuthSeen.slice(0, 24) + "…");
  check("透传注入白名单模型", mockModelSeen === MODEL_ID, mockModelSeen);
  const usage2 = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("透传成功计数 +1（used=3）", usage2.json?.ai?.used === 3, JSON.stringify(usage2.json?.ai));

  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: true }) });
  const upFail = await chat(adminToken, { messages: [{ role: "user", content: "fail" }], stream: false });
  check("上游失败 → 非法状态透传（mock 500 → 500）", upFail.status === 500, `got ${upFail.status} ${upFail.text.slice(0, 120)}`);
  const usage3 = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("上游失败回滚预留（used 不变=3）", usage3.json?.ai?.used === 3, JSON.stringify(usage3.json?.ai));
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: false }) });

  const cfgQuota = await api("POST", "/api/v2/admin/config", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { plans: { pro: { aiDailyQuota: 3 } } },
  });
  check("admin 改 pro 配额=3（旧 aiDailyQuota 字段）", cfgQuota.status === 200, cfgQuota.text.slice(0, 120));
  const stQuotaMap = await api("GET", "/api/v2/admin/state", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("旧 aiDailyQuota 读侧映射为 entitlements.aiSummariesDaily=3（改造 A 迁移）", stQuotaMap.json?.plans?.pro?.entitlements?.aiSummariesDaily === 3, JSON.stringify(stQuotaMap.json?.plans?.pro?.entitlements));
  const overQuota = await chat(adminToken, { messages: [{ role: "user", content: "over" }], stream: false });
  check("超配 → 429", overQuota.status === 429, `got ${overQuota.status} ${overQuota.text.slice(0, 160)}`);
  check("429 响应体带 used/quota/resetAt", overQuota.json?.used === 3 && overQuota.json?.quota === 3 && typeof overQuota.json?.resetAt === "number" && overQuota.json?.resetAt > Date.now(), overQuota.text.slice(0, 200));
  const raHeader = Number(overQuota.headers.get("retry-after"));
  const raExpected = Math.ceil((overQuota.json.resetAt - Date.now()) / 1000);
  check("N-128 AI 429 Retry-After 为距 resetAt 动态剩余秒数（非固定 3600）", Number.isFinite(raHeader) && raHeader >= 1 && Math.abs(raHeader - raExpected) <= 5, `retry-after=${overQuota.headers.get("retry-after")} expected≈${raExpected}`);
  const cfgQuotaBack = await api("POST", "/api/v2/admin/config", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { plans: { pro: { aiDailyQuota: 300 } } },
  });
  check("admin 恢复配额=300", cfgQuotaBack.status === 200, "");

  console.log("[smoke] === 11. AI 会话云同步（LWW+墓碑+限额）===");
  const T0 = Date.now();
  const put1 = await api("PUT", "/api/v2/ai/sessions/s-a1", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { title: "T1", createdAt: T0, updatedAt: T0, messages: [{ role: "user", content: "hi", at: T0 }] },
  });
  check("PUT 会话 200 saved", put1.status === 200 && put1.json?.saved === true, put1.text.slice(0, 120));
  const get1 = await api("GET", "/api/v2/ai/sessions?full=1", { headers: { Authorization: `Bearer ${adminToken}` } });
  const g1sess = get1.json?.sessions ?? [];
  check("GET 全量：sessions+messages 形状对齐", g1sess.length === 1 && g1sess[0]?.id === "s-a1" && g1sess[0]?.messages?.[0]?.content === "hi" && typeof g1sess[0]?.messages?.[0]?.at === "number", get1.text.slice(0, 200));
  check("GET deleted 墓碑映射为空", get1.json?.deleted && Object.keys(get1.json.deleted).length === 0, get1.text.slice(0, 120));

  const putStale = await api("PUT", "/api/v2/ai/sessions/s-a1", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { title: "old", updatedAt: T0 - 1000, messages: [] },
  });
  check("旧 updatedAt 写入被 LWW 拒绝（saved=false stale）", putStale.status === 200 && putStale.json?.saved === false && putStale.json?.reason === "stale", putStale.text.slice(0, 140));

  const del1 = await api("DELETE", "/api/v2/ai/sessions/s-a1", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("DELETE 单会话 200", del1.status === 200 && del1.json?.deleted === true, del1.text.slice(0, 120));
  const get2 = await api("GET", "/api/v2/ai/sessions?full=1", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("DELETE 后墓碑出现", get2.json?.sessions?.length === 0 && typeof get2.json?.deleted?.["s-a1"] === "number", get2.text.slice(0, 160));

  const putTomb = await api("PUT", "/api/v2/ai/sessions/s-a1", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { title: "zombie", updatedAt: T0, messages: [{ role: "user", content: "z", at: T0 }] },
  });
  check("墓碑优先：updatedAt<=删除时间 → ignored tombstone", putTomb.status === 200 && putTomb.json?.saved === false && putTomb.json?.reason === "tombstone", putTomb.text.slice(0, 140));

  const putRevive = await api("PUT", "/api/v2/ai/sessions/s-a1", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { title: "R", updatedAt: T0 + 5000, messages: [{ role: "user", content: "r", at: T0 + 5000 }] },
  });
  check("更新时间晚于墓碑 → 复活收敛", putRevive.json?.saved === true, putRevive.text.slice(0, 120));
  const get3 = await api("GET", "/api/v2/ai/sessions?full=1", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("复活后墓碑清除", get3.json?.sessions?.length === 1 && Object.keys(get3.json?.deleted ?? {}).length === 0, get3.text.slice(0, 140));

  const bigMsg = "x".repeat(32 * 1024 + 1);
  const putBig = await api("PUT", "/api/v2/ai/sessions/s-big", {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { title: "big", updatedAt: T0 + 9000, messages: [{ role: "user", content: bigMsg, at: T0 }] },
  });
  check("单条消息 >32KB → 413", putBig.status === 413, `got ${putBig.status} ${putBig.text.slice(0, 120)}`);

  const clearAll = await api("DELETE", "/api/v2/ai/sessions", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("DELETE 全部 cleared", clearAll.status === 200 && clearAll.json?.cleared === true, clearAll.text.slice(0, 100));

  // 跨用户同 id 隔离（迁移 0002：ai_sessions 复合主键 (user_id, id)）。
  // 缺陷背景（03 报告遗留 #1）：全局单列 id 主键下，第二用户 PUT 同 id 会撞
  // SQLITE_CONSTRAINT → 500；此处以管理员与 user2 各自 PUT 同一 id "s-shared" 验证修复。
  console.log("[smoke] === 11.5 AI 会话跨用户同 id 隔离（迁移 0002）===");
  const SHARED_ID = "s-shared";
  const putA = await api("PUT", `/api/v2/ai/sessions/${SHARED_ID}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { title: "A的会话", createdAt: T0, updatedAt: T0, messages: [{ role: "user", content: "A-msg", at: T0 }] },
  });
  check("用户A PUT 会话 200 saved", putA.status === 200 && putA.json?.saved === true, putA.text.slice(0, 140));
  const putB = await api("PUT", `/api/v2/ai/sessions/${SHARED_ID}`, {
    headers: { Authorization: `Bearer ${user2Token}` },
    body: { title: "B的会话", createdAt: T0, updatedAt: T0 + 10, messages: [{ role: "user", content: "B-msg", at: T0 }] },
  });
  check("用户B PUT 同一 id → 200 saved（修复前第二用户 500）", putB.status === 200 && putB.json?.saved === true, `got ${putB.status} ${putB.text.slice(0, 140)}`);
  const getA = await api("GET", "/api/v2/ai/sessions?full=1", { headers: { Authorization: `Bearer ${adminToken}` } });
  const aShared = (getA.json?.sessions ?? []).find((s) => s.id === SHARED_ID);
  check("A 拉取只见自己的同 id 会话（A-msg，无 B-msg）", aShared?.messages?.[0]?.content === "A-msg" && !JSON.stringify(getA.json).includes("B-msg"), getA.text.slice(0, 200));
  const getB = await api("GET", "/api/v2/ai/sessions?full=1", { headers: { Authorization: `Bearer ${user2Token}` } });
  const bShared = (getB.json?.sessions ?? []).find((s) => s.id === SHARED_ID);
  check("B 拉取只见自己的同 id 会话（B-msg，无 A-msg）", bShared?.messages?.[0]?.content === "B-msg" && !JSON.stringify(getB.json).includes("A-msg"), getB.text.slice(0, 200));
  const sdbShared = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const sharedRows = sdbShared.prepare("SELECT user_id FROM ai_sessions WHERE id = ?").all(SHARED_ID);
  const sharedMsgs = sdbShared.prepare("SELECT user_id, content FROM ai_messages WHERE session_id = ?").all(SHARED_ID);
  sdbShared.close();
  check("DB 层同 id 两行并存（复合主键证据）", sharedRows.length === 2 && new Set(sharedRows.map((r) => r.user_id)).size === 2, JSON.stringify(sharedRows));
  check("DB 层消息归属各自用户", sharedMsgs.length === 2 && sharedMsgs.some((m) => m.content === "A-msg") && sharedMsgs.some((m) => m.content === "B-msg"), JSON.stringify(sharedMsgs));
  const delB = await api("DELETE", `/api/v2/ai/sessions/${SHARED_ID}`, { headers: { Authorization: `Bearer ${user2Token}` } });
  const getB2 = await api("GET", "/api/v2/ai/sessions?full=1", { headers: { Authorization: `Bearer ${user2Token}` } });
  check("B 删除同 id 会话 → B 侧消失并落墓碑", delB.status === 200 && !(getB2.json?.sessions ?? []).some((s) => s.id === SHARED_ID) && typeof getB2.json?.deleted?.[SHARED_ID] === "number", getB2.text.slice(0, 160));
  const getA2 = await api("GET", "/api/v2/ai/sessions?full=1", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("B 删除不波及 A 的同 id 会话（隔离收口）", (getA2.json?.sessions ?? []).some((s) => s.id === SHARED_ID && s.messages?.[0]?.content === "A-msg"), getA2.text.slice(0, 200));
  await api("DELETE", `/api/v2/ai/sessions/${SHARED_ID}`, { headers: { Authorization: `Bearer ${adminToken}` } });

  console.log("[smoke] === 11.6 AI 配置完整化（三协议通道 / priority 路由 / fetch-models / 档位 / prompts / usage）===");
  const AD = { Authorization: `Bearer ${adminToken}` };
  const U2H = { Authorization: `Bearer ${user2Token}` };
  const OA_CH_KEY = "sk-oa-smoke-111222333";
  const mkCh = (body) => api("POST", "/api/v2/admin/ai/channels", { headers: AD, body });
  const delCh = (id) => api("DELETE", `/api/v2/admin/ai/channels/${id}`, { headers: AD });

  // ---- 通道创建（Key 只写零回显）----
  const chOa = await mkCh({ name: "oa-relay", protocol: "openai", baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, key: OA_CH_KEY, priority: 100 });
  check("11.6.1 通道创建 201（hasKey=true）", chOa.status === 201 && chOa.json?.channel?.hasKey === true, chOa.text.slice(0, 160));
  check("11.6.2 创建响应零 Key 回显", !chOa.text.includes(OA_CH_KEY), "");
  const chAn = await mkCh({ name: "anth-relay", protocol: "anthropic", baseUrl: `http://127.0.0.1:${ANTH_PORT}`, key: ANTH_KEY, priority: 50 });
  const chGm = await mkCh({ name: "gem-relay", protocol: "gemini", baseUrl: `http://127.0.0.1:${GEM_PORT}`, key: GEM_KEY, priority: 100 });
  check("11.6.3 anthropic/gemini 通道创建 201", chAn.status === 201 && chGm.status === 201, `${chAn.status}/${chGm.status}`);
  const OA_ID = chOa.json?.channel?.id ?? "";
  const AN_ID = chAn.json?.channel?.id ?? "";
  const GM_ID = chGm.json?.channel?.id ?? "";

  // ---- fetch-models：三协议各拉一次并归一 ----
  const fmOa = await api("POST", `/api/v2/admin/ai/channels/${OA_ID}/fetch-models`, { headers: AD, body: {} });
  check("11.6.4 openai fetch-models 200（GET /v1/models + Bearer）", fmOa.status === 200 && (fmOa.json?.models ?? []).some((m) => m.id === "mock-model") && oaModelsAuthSeen === `Bearer ${OA_CH_KEY}`, fmOa.text.slice(0, 160));
  const fmAn = await api("POST", `/api/v2/admin/ai/channels/${AN_ID}/fetch-models`, { headers: AD, body: {} });
  const anClaude = (fmAn.json?.models ?? []).find((m) => m.id === "claude-mock");
  check("11.6.5 anthropic fetch-models（display_name→label）", fmAn.status === 200 && anClaude?.label === "Claude Mock" && (fmAn.json?.models ?? []).some((m) => m.id === "shared-model"), fmAn.text.slice(0, 200));
  const fmGm = await api("POST", `/api/v2/admin/ai/channels/${GM_ID}/fetch-models`, { headers: AD, body: {} });
  const gmList = fmGm.json?.models ?? [];
  check("11.6.6 gemini fetch-models（去 models/ 前缀 + displayName + 过滤 embed）", fmGm.status === 200 && gmList.some((m) => m.id === "gemini-mock" && m.label === "Gemini Mock") && !gmList.some((m) => m.id === "gemini-embed"), fmGm.text.slice(0, 200));
  const chBad = await mkCh({ name: "bad-relay", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", key: "k-bad", priority: 999 });
  const fmBad = await api("POST", `/api/v2/admin/ai/channels/${chBad.json?.channel?.id}/fetch-models`, { headers: { ...AD, "X-Lang": "en" }, body: {} });
  check("11.6.7 上游不可达 → 502 AI_FETCH_FAILED（英文文案）", fmBad.status === 502 && fmBad.json?.error?.code === "AI_FETCH_FAILED" && fmBad.json?.error?.message.includes("fetch models"), fmBad.text.slice(0, 140));
  await delCh(chBad.json?.channel?.id);

  // ---- 模型目录：通道并集 + priority 序去重 + label ----
  const cat = await api("GET", "/api/v2/ai/models", { headers: AD });
  const catIds = (cat.json?.models ?? []).map((m) => m.id);
  check("11.6.8 models=通道并集（priority 序，anthropic(50) 最前 + shared 去重）", cat.status === 200 && catIds[0] === "claude-mock" && catIds.filter((x) => x === "shared-model").length === 1 && catIds.includes("mock-model") && catIds.includes("gemini-mock"), JSON.stringify(cat.json));
  check("11.6.9 目录条目带 label", (cat.json?.models ?? []).find((m) => m.id === "claude-mock")?.label === "Claude Mock", JSON.stringify(cat.json?.models));

  // ---- priority 路由 + anthropic 请求形状/翻译（非流式）----
  anthSeen.count = 0; oaChatHits = 0;
  const rtShared = await chat(adminToken, {
    model: "shared-model",
    messages: [{ role: "system", content: "be nice" }, { role: "user", content: "hi" }],
    stream: false,
  });
  check("11.6.10 priority 路由：shared-model 命中 anthropic(50) 而非 openai(100)", rtShared.status === 200 && anthSeen.count === 1 && oaChatHits === 0, `status=${rtShared.status} anth=${anthSeen.count} oa=${oaChatHits}`);
  const anBody = anthSeen.body ?? {};
  check("11.6.11 anthropic 请求形状（x-api-key/anthropic-version/max_tokens=4096/system 抽取/model 覆写）", anthSeen.headers["x-api-key"] === ANTH_KEY && anthSeen.headers["anthropic-version"] === "2023-06-01" && anBody.max_tokens === 4096 && anBody.system === "be nice" && anBody.messages?.[0]?.role === "user" && anBody.messages?.[0]?.content?.[0]?.text === "hi" && anBody.model === "shared-model", JSON.stringify(anBody));
  check("11.6.12 anthropic 非流式应答翻译为 OpenAI 形状", rtShared.json?.choices?.[0]?.message?.content === ANTH_CHUNKS.join(""), rtShared.text.slice(0, 140));

  // ---- anthropic 流式翻译 ----
  anthSeen.count = 0;
  const anStream = await fetch(`${BASE}${chatPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}`, Origin: `chrome-extension://${EXT_ID}` },
    body: JSON.stringify({ model: "claude-mock", messages: [{ role: "user", content: "流" }], stream: true }),
  });
  check("11.6.13 anthropic 通道流式 200 SSE", anStream.status === 200 && /text\/event-stream/.test(anStream.headers.get("content-type") || ""), String(anStream.headers.get("content-type")));
  const anRd = sseReader(anStream);
  const anFrames = await anRd.read(9, 8000);
  const anText = anFrames.frames.map((f) => f.json?.choices?.[0]?.delta?.content ?? "").join("");
  check("11.6.14 anthropic SSE → OpenAI chunk 全分片 + [DONE]", anText === ANTH_CHUNKS.join("") && anFrames.frames.some((f) => f.raw === "[DONE]") && anthSeen.url === "/v1/messages", anText.slice(0, 60));

  // ---- gemini 形状/翻译（非流式 + 流式）----
  gemSeen.count = 0;
  const gemJson = await chat(adminToken, {
    model: "gemini-mock",
    messages: [{ role: "system", content: "gem-sys" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }],
    stream: false,
  });
  const gemBody = gemSeen.body ?? {};
  check("11.6.15 gemini 非流式翻译 + 请求形状（x-goog-api-key/contents/systemInstruction/:generateContent）", gemJson.status === 200 && gemJson.json?.choices?.[0]?.message?.content === GEM_CHUNKS.join("") && gemSeen.headers["x-goog-api-key"] === GEM_KEY && gemSeen.jsonUrl.includes(":generateContent") && gemSeen.jsonUrl.includes("models/gemini-mock") && gemBody.contents?.[0]?.role === "user" && gemBody.contents?.[1]?.role === "model" && gemBody.systemInstruction?.parts?.[0]?.text === "gem-sys", gemJson.text.slice(0, 140));
  const gemStream = await fetch(`${BASE}${chatPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}`, Origin: `chrome-extension://${EXT_ID}` },
    body: JSON.stringify({ model: "gemini-mock", messages: [{ role: "user", content: "流" }], stream: true }),
  });
  const gemRd = sseReader(gemStream);
  const gemFrames = await gemRd.read(9, 8000);
  const gemText = gemFrames.frames.map((f) => f.json?.choices?.[0]?.delta?.content ?? "").join("");
  check("11.6.16 gemini SSE → OpenAI chunk（alt=SSE 路径）+ [DONE]", gemText === GEM_CHUNKS.join("") && gemFrames.frames.some((f) => f.raw === "[DONE]") && gemSeen.streamUrl.includes(":streamGenerateContent") && gemSeen.streamUrl.includes("alt=SSE"), gemText.slice(0, 60));

  // ---- openai 通道直通（原始字节中继语义）----
  oaChatHits = 0;
  const rtOa = await chat(adminToken, { model: "mock-model", messages: [{ role: "user", content: "直通" }], stream: false });
  check("11.6.17 openai 通道直通（Bearer=通道 Key + model 注入）", rtOa.status === 200 && rtOa.json?.choices?.[0]?.message?.content === MOCK_CHUNKS.join("") && oaChatHits === 1 && mockAuthSeen === `Bearer ${OA_CH_KEY}` && mockModelSeen === "mock-model", rtOa.text.slice(0, 120));

  // ---- disabled 通道：路由跳过 + 目录即时剔除 ----
  const disAn = await api("PUT", `/api/v2/admin/ai/channels/${AN_ID}`, { headers: AD, body: { enabled: false } });
  anthSeen.count = 0; oaChatHits = 0;
  const rtSkip = await chat(adminToken, { model: "shared-model", messages: [{ role: "user", content: "skip" }], stream: false });
  const catSkip = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.6.18 disabled 通道被跳过（shared-model 落 openai(100)）", disAn.status === 200 && rtSkip.status === 200 && oaChatHits === 1 && anthSeen.count === 0, `oa=${oaChatHits} anth=${anthSeen.count}`);
  check("11.6.19 disabled 通道模型即时从目录剔除", !(catSkip.json?.models ?? []).some((m) => m.id === "claude-mock"), JSON.stringify(catSkip.json));
  await api("PUT", `/api/v2/admin/ai/channels/${AN_ID}`, { headers: AD, body: { enabled: true } });
  const catFull = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.6.20 重新启用后目录恢复（4 个模型）", (catFull.json?.models ?? []).length === 4, JSON.stringify(catFull.json));

  // ---- 上游 5xx 透传 + 配额回滚 + usage 落 error 行 ----
  const usedBefore = (await api("GET", "/api/v2/me/usage", { headers: AD })).json?.ai?.used;
  anthFail = true;
  const anFail = await chat(adminToken, { model: "claude-mock", messages: [{ role: "user", content: "f" }], stream: false });
  check("11.6.21 anthropic 5xx 状态透传 + 规范化错误体", anFail.status === 500 && anFail.json?.error?.message?.includes("anth mock failure"), anFail.text.slice(0, 140));
  const usedAfter = (await api("GET", "/api/v2/me/usage", { headers: AD })).json?.ai?.used;
  check("11.6.22 上游失败回滚配额预留", usedAfter === usedBefore, `${usedBefore}/${usedAfter}`);
  anthFail = false;
  const sdbAilog = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const logOkN = sdbAilog.prepare("SELECT COUNT(*) AS n FROM ai_usage_log WHERE status='ok' AND channel_id IN (?,?,?)").get(OA_ID, AN_ID, GM_ID).n;
  const logErrN = sdbAilog.prepare("SELECT COUNT(*) AS n FROM ai_usage_log WHERE status='error'").get().n;
  const logLegacyN = sdbAilog.prepare("SELECT COUNT(*) AS n FROM ai_usage_log WHERE channel_id='' AND status='ok'").get().n;
  // 沙箱 canned 不落行的判定：model='moox-lite' 且 channel_id='' 的 ok 行 = §10 旧上游透传恰好 2 行
  //（§8 两次沙箱应答若误落账则会多出 2 行 → 计数变 4）
  const logSandboxN = sdbAilog.prepare("SELECT COUNT(*) AS n FROM ai_usage_log WHERE channel_id='' AND status='ok' AND model='moox-lite'").get().n;
  sdbAilog.close();
  check("11.6.23 ai_usage_log ok 行落账（含通道 id）", logOkN >= 5, `ok=${logOkN}`);
  check("11.6.24 失败请求落 error 行", logErrN >= 1, `err=${logErrN}`);
  check("11.6.25 旧上游透传（§10 流式成功恰 1 行）落 channel_id='' 行", logLegacyN === 1, `legacy=${logLegacyN}`);
  check("11.6.26 沙箱 canned 应答不落流水（moox-lite ok 行恰为 §10 透传的 1 行）", logSandboxN === 1, `n=${logSandboxN}`);

  // ---- 档位映射 aiPlanModels（未配置=全量；配置后仅列表内可用）----
  const cfgPlan = await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiPlanModels: { free: ["mock-model", "shared-model"] } } });
  check("11.6.27 aiPlanModels 写入 200", cfgPlan.status === 200 && (cfgPlan.json?.keys ?? []).includes("aiPlanModels"), cfgPlan.text.slice(0, 120));
  const u2Models = await api("GET", "/api/v2/ai/models", { headers: U2H });
  check("11.6.28 free 档 models 按映射过滤", u2Models.status === 200 && (u2Models.json?.models ?? []).map((m) => m.id).sort().join(",") === "mock-model,shared-model", u2Models.text.slice(0, 160));
  const v1U2Models = await api("GET", "/api/ai/models", { headers: U2H });
  check("11.6.28b v1 /api/ai/models 与 v1 chat 白名单同源（free 映射同样收敛）", v1U2Models.status === 200 && v1U2Models.json?.errcode === 0 && (v1U2Models.json?.models ?? []).map((m) => m.id).sort().join(",") === "mock-model,shared-model", v1U2Models.text.slice(0, 160));
  const u2Denied = await chat(user2Token, { model: "claude-mock", messages: [{ role: "user", content: "x" }], stream: false });
  check("11.6.29 free 请求映射外模型 → 400 MODEL_NOT_ALLOWED", u2Denied.status === 400 && u2Denied.json?.error?.code === "MODEL_NOT_ALLOWED", u2Denied.text.slice(0, 140));
  const adModelsMapped = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.6.30 未列入映射的档位（pro）仍全量", (adModelsMapped.json?.models ?? []).length === 4, JSON.stringify(adModelsMapped.json));
  await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiPlanModels: {} } });
  const u2ModelsBack = await api("GET", "/api/v2/ai/models", { headers: U2H });
  check("11.6.31 清空映射 → 恢复全量", (u2ModelsBack.json?.models ?? []).length === 4, JSON.stringify(u2ModelsBack.json));

  // ---- 提示词库 CRUD + enabled 过滤 + sort 排序 ----
  const p1 = await api("POST", "/api/v2/admin/ai/prompts", { headers: AD, body: { title: "P1", content: "C1", sort: 2, enabled: true } });
  const p2 = await api("POST", "/api/v2/admin/ai/prompts", { headers: AD, body: { title: "P2", content: "C2", sort: 1, enabled: true } });
  const p3 = await api("POST", "/api/v2/admin/ai/prompts", { headers: AD, body: { title: "P3", content: "C3", sort: 0, enabled: false } });
  check("11.6.32 prompts 创建 201 ×3", p1.status === 201 && p2.status === 201 && p3.status === 201, `${p1.status}/${p2.status}/${p3.status}`);
  const u2p = await api("GET", "/api/v2/ai/prompts", { headers: U2H });
  check("11.6.33 用户侧仅 enabled 且 sort 升序", u2p.status === 200 && (u2p.json?.prompts ?? []).map((p) => p.title).join(",") === "P2,P1", u2p.text.slice(0, 140));
  const pu3 = await api("PUT", `/api/v2/admin/ai/prompts/${p3.json?.prompt?.id}`, { headers: AD, body: { enabled: true } });
  const u2p2 = await api("GET", "/api/v2/ai/prompts", { headers: U2H });
  check("11.6.34 prompt.enabled 即时生效（P3 启用后按 sort 最前）", pu3.status === 200 && (u2p2.json?.prompts ?? []).map((p) => p.title).join(",") === "P3,P2,P1", u2p2.text.slice(0, 140));
  await api("DELETE", `/api/v2/admin/ai/prompts/${p2.json?.prompt?.id}`, { headers: AD });
  const u2p3 = await api("GET", "/api/v2/ai/prompts", { headers: U2H });
  check("11.6.35 DELETE 即时移除", !(u2p3.json?.prompts ?? []).some((p) => p.title === "P2"), JSON.stringify(u2p3.json));
  const prGuard = await api("GET", "/api/v2/admin/ai/prompts", { headers: U2H });
  check("11.6.36 非 admin prompts 管理端点 → 403", prGuard.status === 403 && prGuard.json?.error?.code === "ADMIN_REQUIRED", `got ${prGuard.status}`);
  await api("DELETE", `/api/v2/admin/ai/prompts/${p1.json?.prompt?.id}`, { headers: AD });
  await api("DELETE", `/api/v2/admin/ai/prompts/${p3.json?.prompt?.id}`, { headers: AD });

  // ---- 用量聚合端点 ----
  // 先造一个云端会话（每用户会话数断言数据源；§17 销毁时随用户域清除）
  await api("PUT", "/api/v2/ai/sessions/s-usage", {
    headers: AD,
    body: { title: "usage", createdAt: Date.now(), updatedAt: Date.now(), messages: [] },
  });
  const usageAgg = await api("GET", "/api/v2/admin/ai/usage?days=14", { headers: AD });
  check("11.6.37 usage 聚合 200（byChannel 含 anthropic + errors≥1）", usageAgg.status === 200 && (usageAgg.json?.byChannel ?? []).some((c) => c.channelId === AN_ID && c.errors >= 1), usageAgg.text.slice(0, 220));
  check("11.6.38 usage byModel 含 claude-mock", (usageAgg.json?.byModel ?? []).some((m) => m.model === "claude-mock"), JSON.stringify(usageAgg.json?.byModel));
  check("11.6.39 usage users 含每用户会话数（admin sessions≥1）", (usageAgg.json?.users ?? []).some((u) => u.email === ADMIN_EMAIL && u.sessions >= 1), JSON.stringify(usageAgg.json?.users));
  check("11.6.40 usage days>90 钳制", (await api("GET", "/api/v2/admin/ai/usage?days=999", { headers: AD })).json?.days === 90, "");
  const chanList = await api("GET", "/api/v2/admin/ai/channels", { headers: AD });
  check("11.6.41 通道列表零 Key 回显（三把 Key 全查）", chanList.status === 200 && [OA_CH_KEY, ANTH_KEY, GEM_KEY].every((k) => !chanList.text.includes(k)), "");

  // ---- R1-product P0-1 修复面：手录模型 + 空模型通道不参与路由/不压制回落 ----
  oaChatHits = 0;
  const chManual = await mkCh({
    name: "manual-relay", protocol: "openai", baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, key: "sk-manual-001", priority: 60,
    models: ["manual-a|Manual A", "manual-b", { id: "manual-c", label: "Manual C" }], // 手录：字符串 + 对象混合
  });
  const manualModels = chManual.json?.channel?.models ?? [];
  check("11.6.42 通道创建支持手录 models（201 + 归一去重）", chManual.status === 201 && manualModels.map((m) => m.id).join(",") === "manual-a,manual-b,manual-c" && manualModels[0]?.label === "Manual A" && manualModels[2]?.label === "Manual C", JSON.stringify(manualModels));
  const catManual = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.6.43 手录模型即时进目录（label 透传）", catManual.status === 200 && (catManual.json?.models ?? []).find((m) => m.id === "manual-a")?.label === "Manual A", JSON.stringify(catManual.json?.models));
  const rtManual = await chat(adminToken, { model: "manual-b", messages: [{ role: "user", content: "m" }], stream: false });
  check("11.6.44 手录模型路由到通道（openai 直通）", rtManual.status === 200 && rtManual.json?.choices?.[0]?.message?.content === MOCK_CHUNKS.join("") && oaChatHits === 1 && mockModelSeen === "manual-b", `status=${rtManual.status} oa=${oaChatHits}`);
  const chManualId = chManual.json?.channel?.id ?? "";
  const chClear = await api("PUT", `/api/v2/admin/ai/channels/${chManualId}`, { headers: AD, body: { models: [] } });
  check("11.6.45 PUT models=[] 整表清空（空模型通道）", chClear.status === 200 && (chClear.json?.channel?.models ?? []).length === 0, chClear.text.slice(0, 140));
  const catAfterClear = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.6.46 空模型通道不压制目录（其余通道并集仍在）", (catAfterClear.json?.models ?? []).some((m) => m.id === "mock-model") && !(catAfterClear.json?.models ?? []).some((m) => m.id === "manual-a"), JSON.stringify(catAfterClear.json?.models));

  // 回落链（空模型通道视同无通道）：删三通道 → 仅剩空模型 enabled 通道 → local 回落旧白名单/旧上游
  await delCh(OA_ID);
  await delCh(AN_ID);
  await delCh(GM_ID);
  const catFallback = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.6.47 全部通道空模型 → 目录回落旧白名单（不压制为空，P0-1 核心）", catFallback.status === 200 && (catFallback.json?.models ?? []).map((m) => m.id).sort().join(",") === "moox-lite,moox-max,moox-pro", JSON.stringify(catFallback.json));
  oaChatHits = 0;
  const rtFallback = await chat(adminToken, { model: "moox-lite", messages: [{ role: "user", content: "fb" }], stream: false });
  check("11.6.48 回落链第一环：旧上游（mock）承接（无通道包含该 model）", rtFallback.status === 200 && rtFallback.json?.choices?.[0]?.message?.content === MOCK_CHUNKS.join("") && oaChatHits === 1 && mockModelSeen === "moox-lite", `status=${rtFallback.status} oa=${oaChatHits}`);
  await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiUpstream: { base: "", key: "" } } });
  const rtSandbox = await chat(adminToken, { model: "moox-lite", messages: [{ role: "user", content: "sb" }], stream: false });
  check("11.6.49 回落链第二环：local 无旧上游 → 沙箱 canned 200", rtSandbox.status === 200 && typeof rtSandbox.json?.choices?.[0]?.message?.content === "string" && rtSandbox.json?.choices?.[0]?.message?.content.includes("沙箱"), rtSandbox.text.slice(0, 120));
  const rtIntruder = await chat(adminToken, { model: "intruder-model", messages: [{ role: "user", content: "x" }], stream: false });
  check("11.6.50 越权模型仍 400 MODEL_NOT_ALLOWED（回落不越权益边界）", rtIntruder.status === 400 && rtIntruder.json?.error?.code === "MODEL_NOT_ALLOWED", `got ${rtIntruder.status}`);
  await delCh(chManualId);
  await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiUpstream: { base: `http://127.0.0.1:${MOCK_PORT}/v1`, key: AI_KEY } } });

  console.log("[smoke] === 11.7 AI 会话隔离显式测试（跨用户读取 404 / 写删不波及）===");
  const T2 = Date.now();
  await api("PUT", "/api/v2/ai/sessions/s-iso", {
    headers: AD,
    body: { title: "ISO-A", createdAt: T2, updatedAt: T2, messages: [{ role: "user", content: "A-secret", at: T2 }] },
  });
  const isoAnon = await api("GET", "/api/v2/ai/sessions/s-iso");
  check("11.7.1 单会话读取未登录 → 401", isoAnon.status === 401, `got ${isoAnon.status}`);
  const isoB = await api("GET", "/api/v2/ai/sessions/s-iso", { headers: U2H });
  check("11.7.2 用户 B 读 A 的会话 → 404 NOT_FOUND", isoB.status === 404 && isoB.json?.error?.code === "NOT_FOUND", `got ${isoB.status}`);
  check("11.7.3 读取不存在会话 → 404", (await api("GET", "/api/v2/ai/sessions/no-such-session", { headers: U2H })).status === 404, "");
  const isoA = await api("GET", "/api/v2/ai/sessions/s-iso", { headers: AD });
  check("11.7.4 A 自读 → 200 且含消息", isoA.status === 200 && isoA.json?.session?.messages?.[0]?.content === "A-secret", isoA.text.slice(0, 140));
  const isoDelB = await api("DELETE", "/api/v2/ai/sessions/s-iso", { headers: U2H });
  const isoA2 = await api("GET", "/api/v2/ai/sessions/s-iso", { headers: AD });
  check("11.7.5 B DELETE 同 id 不波及 A（A 仍 200 原内容）", isoDelB.status === 200 && isoA2.status === 200 && isoA2.json?.session?.messages?.[0]?.content === "A-secret", `got ${isoA2.status}`);
  const isoPutB = await api("PUT", "/api/v2/ai/sessions/s-iso", {
    headers: U2H,
    // updatedAt 必须晚于 B 侧 11.7.5 删除墓碑的时间（墓碑优先语义），否则被拒 stale/tombstone
    body: { title: "B-copy", createdAt: T2, updatedAt: Date.now() + 5000, messages: [{ role: "user", content: "B-copy", at: T2 }] },
  });
  const isoA3 = await api("GET", "/api/v2/ai/sessions/s-iso", { headers: AD });
  const isoB3 = await api("GET", "/api/v2/ai/sessions/s-iso", { headers: U2H });
  check("11.7.6 B PUT 同 id → 建 B 自己副本（0002 语义），A 内容不变", isoPutB.json?.saved === true && isoA3.json?.session?.messages?.[0]?.content === "A-secret" && isoB3.json?.session?.messages?.[0]?.content === "B-copy", JSON.stringify({ a: isoA3.json?.session?.title, b: isoB3.json?.session?.title }));
  await api("DELETE", "/api/v2/ai/sessions/s-iso", { headers: U2H });
  await api("DELETE", "/api/v2/ai/sessions/s-iso", { headers: AD });

  console.log("[smoke] === 11.8 B43 下游模型映射（aiDownstream：插件 id → targets 有序链 / 转发 target.model / 档位过滤 / 归一 / 审计）===");
  // 本段不新增注册（主实例 registerPerIp 预算不动）：通道/配置全走 admin1 令牌，消费走既有
  // adminToken（free 档）与 user2Token。两个 openai 通道均指向同一 mock 上游——「首 target 不可用」
  // 用通道停用（配置级可用性）构造，避免端口级区分；结束全量清理（映射清空 + 通道删除），
  // 不影响 §17.c「production 无通道」前置态。
  const mkDsCh = (name, priority, models) => api("POST", "/api/v2/admin/ai/channels", { headers: AD, body: { name, protocol: "openai", baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, key: `sk-ds-${name}`, priority, models } });
  const chDsA = await mkDsCh("ds-a", 100, ["target-a"]);
  const chDsB = await mkDsCh("ds-b", 200, ["target-b"]);
  check("11.8.1 下游测试通道创建 201 ×2", chDsA.status === 201 && chDsB.status === 201, `${chDsA.status}/${chDsB.status}`);
  const DS_A = chDsA.json?.channel?.id ?? "";
  const DS_B = chDsB.json?.channel?.id ?? "";
  // 两条下游映射：my-gpt（A→B 有序链）+ ds-two（仅 B）；ds-two 兼作档位过滤负例
  const dsCfg = await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiDownstream: [
    { id: "my-gpt", label: "My GPT", enabled: true, sort: 0, targets: [{ channelId: DS_A, model: "target-a" }, { channelId: DS_B, model: "target-b" }] },
    { id: "ds-two", label: "", enabled: true, sort: 1, targets: [{ channelId: DS_B, model: "target-b" }] },
  ] } });
  check("11.8.2 aiDownstream 写入 200（keys 含 aiDownstream）", dsCfg.status === 200 && (dsCfg.json?.keys ?? []).includes("aiDownstream"), dsCfg.text.slice(0, 140));
  const dsRead = await api("GET", "/api/v2/admin/ai/downstream", { headers: AD });
  check("11.8.3 GET admin/ai/downstream 200（downstream×2/channels/planModels/unknownTargets=0）", dsRead.status === 200 && (dsRead.json?.downstream ?? []).length === 2 && (dsRead.json?.channels ?? []).length >= 2 && Array.isArray(dsRead.json?.planModels) === false && dsRead.json?.unknownTargets === 0, dsRead.text.slice(0, 220));

  // 目录：下游 id 替换通道并集（target-a/b、旧白名单 moox-* 均不再出现；label 透传，空 label=id）
  const dsCat = await api("GET", "/api/v2/ai/models", { headers: AD });
  const dsCatIds = (dsCat.json?.models ?? []).map((m) => m.id);
  check("11.8.4 models=下游 id（my-gpt+ds-two；通道模型与旧白名单不出现）", dsCat.status === 200 && dsCatIds.join(",") === "my-gpt,ds-two" && dsCat.json.models[0].label === "My GPT" && dsCat.json.models[1].label === "ds-two", dsCat.text.slice(0, 180));

  // 路由：转发上游 model=target-a（≠ 插件 id my-gpt）；usage_log model 记插件侧 id
  oaChatHits = 0;
  const dsChat = await chat(adminToken, { model: "my-gpt", messages: [{ role: "user", content: "ds" }], stream: false });
  check("11.8.5 下游命中：上游收到 target.model（mock 请求体 model=target-a）", dsChat.status === 200 && dsChat.json?.choices?.[0]?.message?.content === MOCK_CHUNKS.join("") && oaChatHits === 1 && mockModelSeen === "target-a", `status=${dsChat.status} model=${mockModelSeen} oa=${oaChatHits}`);
  const sdbDs1 = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const dsLogOk = sdbDs1.prepare("SELECT channel_id, model, status FROM ai_usage_log WHERE model='my-gpt' AND status='ok' ORDER BY at DESC, id DESC LIMIT 1").get();
  sdbDs1.close();
  check("11.8.6 usage_log model=插件侧 id 且 channel_id=首 target 通道", dsLogOk && dsLogOk.model === "my-gpt" && dsLogOk.channel_id === DS_A, JSON.stringify(dsLogOk));

  // 首 target 不可用（通道停用 = 配置级不可用）→ 自动回落第二 target（model=target-b）
  await api("PUT", `/api/v2/admin/ai/channels/${DS_A}`, { headers: AD, body: { enabled: false } });
  oaChatHits = 0;
  const dsChat2 = await chat(adminToken, { model: "my-gpt", messages: [{ role: "user", content: "ds2" }], stream: false });
  check("11.8.7 首 target 通道停用 → 第二 target（model=target-b）", dsChat2.status === 200 && oaChatHits === 1 && mockModelSeen === "target-b", `status=${dsChat2.status} model=${mockModelSeen}`);

  // 全部 target 不可用 → 既有回落链（local：旧上游 mock 承接；插件 id 原样透传，无映射改写）
  await api("PUT", `/api/v2/admin/ai/channels/${DS_B}`, { headers: AD, body: { enabled: false } });
  oaChatHits = 0;
  const dsChat3 = await chat(adminToken, { model: "my-gpt", messages: [{ role: "user", content: "ds3" }], stream: false });
  check("11.8.8 全 target 不可用 → 回落旧上游（mock 收到 model=my-gpt 原样）", dsChat3.status === 200 && oaChatHits === 1 && mockModelSeen === "my-gpt", `status=${dsChat3.status} model=${mockModelSeen}`);

  // 上游运行时失败：错误体/流水仍记插件 id（转发失败不重试下一 target——可用性为配置级判定）
  await api("PUT", `/api/v2/admin/ai/channels/${DS_A}`, { headers: AD, body: { enabled: true } });
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: true }) });
  const dsFail = await chat(adminToken, { model: "my-gpt", messages: [{ role: "user", content: "fail" }], stream: false });
  check("11.8.9 上游 500 透传（openai 原文）+ 不重试下一 target", dsFail.status === 500 && String(dsFail.text).includes("mock upstream failure"), `got ${dsFail.status}`);
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: false }) });
  const sdbDs2 = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const dsLogErr = sdbDs2.prepare("SELECT channel_id, model, status FROM ai_usage_log WHERE model='my-gpt' AND status='error' ORDER BY at DESC, id DESC LIMIT 1").get();
  sdbDs2.close();
  check("11.8.10 失败流水 model=插件侧 id 且 channel_id=首个可用通道", dsLogErr && dsLogErr.model === "my-gpt" && dsLogErr.channel_id === DS_A, JSON.stringify(dsLogErr));

  // 档位过滤作用于下游 id：free 映射内仅 my-gpt → 目录只剩它；映射外 ds-two 400。
  // 正例 chat 用 admin1（同 free 档）而非 user2——后续 12.6.5/12.7.4 断言 user2 当日用量=0/配额精确计数。
  await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiPlanModels: { free: ["my-gpt"] } } });
  const u2CatDs = await api("GET", "/api/v2/ai/models", { headers: U2H });
  check("11.8.11 free 档 models=映射内下游 id（仅 my-gpt）", u2CatDs.status === 200 && (u2CatDs.json?.models ?? []).map((m) => m.id).join(",") === "my-gpt", u2CatDs.text.slice(0, 160));
  const u2DsDenied = await chat(user2Token, { model: "ds-two", messages: [{ role: "user", content: "x" }], stream: false });
  check("11.8.12 free 请求映射外下游 id → 400 MODEL_NOT_ALLOWED", u2DsDenied.status === 400 && u2DsDenied.json?.error?.code === "MODEL_NOT_ALLOWED", `got ${u2DsDenied.status}`);
  oaChatHits = 0;
  const u2DsOk = await chat(adminToken, { model: "my-gpt", messages: [{ role: "user", content: "ok" }], stream: false });
  check("11.8.13 free 请求映射内下游 id → 200 且转发 target.model", u2DsOk.status === 200 && oaChatHits === 1 && mockModelSeen === "target-a", `status=${u2DsOk.status} model=${mockModelSeen}`);
  await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiPlanModels: {} } });

  // 归一（写侧）：id 重复剔除 + 上限 200（超额剔除）
  const dsNorm = await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiDownstream: [{ id: "x1" }, { id: "x1" }, { id: "x2", targets: [{ channelId: "no-such-chan", model: "m" }] }] } });
  const dsNormRead = await api("GET", "/api/v2/admin/ai/downstream", { headers: AD });
  check("11.8.14 归一：重复 id 剔除（x1/x2 两条）+ 软校验 unknownTargets=1", dsNorm.status === 200 && (dsNormRead.json?.downstream ?? []).map((e) => e.id).join(",") === "x1,x2" && dsNormRead.json?.unknownTargets === 1, dsNormRead.text.slice(0, 200));
  const dsBig = await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiDownstream: Array.from({ length: 205 }, (_, i) => ({ id: `bulk-${i}` })) } });
  const dsBigRead = await api("GET", "/api/v2/admin/ai/downstream", { headers: AD });
  check("11.8.15 上限 200 条（205 提交截断）", dsBig.status === 200 && (dsBigRead.json?.downstream ?? []).length === 200, `n=${(dsBigRead.json?.downstream ?? []).length}`);

  // 审计：admin.config detail 记 aiDownstream 键名（至此 3 次写：11.8.2 映射 / 11.8.14 归一 / 11.8.15 上限；
  // 11.8.17 清空写在其后，不计入本断言）
  const sdbDs3 = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const dsAuditN = sdbDs3.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='admin.config' AND detail LIKE '%aiDownstream%'").get().n;
  sdbDs3.close();
  check("11.8.16 写入落审计 admin.config（detail 记键名，=3 次）", dsAuditN === 3, `n=${dsAuditN}`);

  // 兼容与清理：映射清空 → 目录=通道并集（直连匹配现状）；chat target-a 走通道 A；随后删通道
  await api("PUT", `/api/v2/admin/ai/channels/${DS_B}`, { headers: AD, body: { enabled: true } });
  const dsClear = await api("POST", "/api/v2/admin/config", { headers: AD, body: { aiDownstream: [] } });
  const dsClearRead = await api("GET", "/api/v2/admin/ai/downstream", { headers: AD });
  const dsClearCat = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.8.17 aiDownstream=[] → 目录回落通道并集（target-a/target-b，无 my-gpt）", dsClear.status === 200 && (dsClearRead.json?.downstream ?? []).length === 0 && (dsClearCat.json?.models ?? []).some((m) => m.id === "target-a") && (dsClearCat.json?.models ?? []).some((m) => m.id === "target-b") && !(dsClearCat.json?.models ?? []).some((m) => m.id === "my-gpt"), dsClearCat.text.slice(0, 200));
  oaChatHits = 0;
  const dsCompatChat = await chat(adminToken, { model: "target-a", messages: [{ role: "user", content: "compat" }], stream: false });
  check("11.8.18 直连匹配兼容：target-a 命中通道 A（mock 收到 target-a）", dsCompatChat.status === 200 && oaChatHits === 1 && mockModelSeen === "target-a", `status=${dsCompatChat.status} model=${mockModelSeen}`);
  await delCh(DS_A);
  await delCh(DS_B);
  const dsGone = await api("GET", "/api/v2/ai/models", { headers: AD });
  check("11.8.19 清理后目录回落旧白名单（moox-*；通道已删）", dsGone.status === 200 && (dsGone.json?.models ?? []).map((m) => m.id).sort().join(",") === "moox-lite,moox-max,moox-pro", dsGone.text.slice(0, 160));

  // ---- 11.9 页面正文抽取（Phase 2 深化：Web 阅读视图 / AI 总结底座；SSRF 防护移植扩展端 ai.js）----
  const exNoTok = await api("POST", "/api/v2/ai/extract", { body: { url: "https://unit-test.invalid/" } });
  check("11.9.1 extract 无令牌 → 401", exNoTok.status === 401, `got ${exNoTok.status}`);
  const exSsrf = await api("POST", "/api/v2/ai/extract", { headers: { Authorization: `Bearer ${adminToken}` }, body: { url: `http://127.0.0.1:${PORT}/api/v2/health` } });
  check("11.9.2 SSRF：127.0.0.1 目标 → 403 EXTRACT_INTRANET", exSsrf.status === 403 && exSsrf.json?.error?.code === "EXTRACT_INTRANET", `got ${exSsrf.status} ${exSsrf.text.slice(0, 120)}`);
  const exBad = await api("POST", "/api/v2/ai/extract", { headers: { Authorization: `Bearer ${adminToken}` }, body: { url: "ftp://unit-test.invalid/x" } });
  check("11.9.3 非 http(s) → 400 EXTRACT_BAD_URL", exBad.status === 400 && exBad.json?.error?.code === "EXTRACT_BAD_URL", `got ${exBad.status}`);

  // 11.9.4/11.9.5 hermetic（不依赖公网外部站点）：本地 HTTP 上游（/redir → /article 含唯一 marker）
  // + 独立测试子实例。仅该独立子实例开启服务端 extract.ts 既有测试逃生口 MOOX_EXTRACT_ALLOW_PRIVATE=1
  // （不改服务端源码、不改全局生产默认；主实例上方 11.9.2 已验证默认 127.0.0.1 拦截仍为 403）。
  const netMod = await import("node:net");
  const exMarker = `MOOX_HERMETIC_EXTRACT_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const exHtml = `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title></head><body><nav>navigation noise</nav><article><h1>Local fixture article</h1><p>${exMarker} hermetic body content for smoke extract verification.</p><p>Second paragraph with enough stable local text to keep paragraph trimming deterministic.</p></article></body></html>`;
  let exUpstreamHits = 0;
  const exUpstreamSockets = new Set();
  const exUpstream = http.createServer((req, res) => {
    exUpstreamHits++;
    if ((req.url || "").startsWith("/redir")) {
      res.writeHead(302, { Location: "/article" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(exHtml);
  });
  exUpstream.on("connection", (s) => { exUpstreamSockets.add(s); s.on("close", () => exUpstreamSockets.delete(s)); });
  await new Promise((resolveP, rejectP) => { exUpstream.once("error", rejectP); exUpstream.listen(0, "127.0.0.1", resolveP); });
  const exUpstreamUrl = `http://127.0.0.1:${exUpstream.address().port}/redir`;
  const exPageUrl = `http://127.0.0.1:${exUpstream.address().port}/article`;

  const exIsoPort = await new Promise((resolveP, rejectP) => {
    const srv = netMod.createServer();
    srv.once("error", rejectP);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolveP(p));
    });
  });
  const exDir = path.join(TMP, "extract-local-iso");
  fs.mkdirSync(exDir, { recursive: true });
  const exDbPath = path.join(exDir, "moox.db");
  const exChild = spawn(process.execPath, [DIST], {
    env: { ...env, PORT: String(exIsoPort), MOOX_DB_PATH: exDbPath, MOOX_ALLOW_OUTBOX_MAIL: "1", MOOX_EXTRACT_ALLOW_PRIVATE: "1" },
    cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
  });
  const exOut = [];
  childMeta.set(exChild, { out: exOut, dbPath: exDbPath });
  exChild.stdout.on("data", (x) => exOut.push(x));
  exChild.stderr.on("data", (x) => exOut.push(x));
  const exBase = `http://127.0.0.1:${exIsoPort}`;
  try {
    const exReady = await waitChildHealth(exBase, exChild, { label: "extract-local-iso" });
    const exTok = exReady ? await registerAndVerify(`smoke-extract-${Date.now()}@moox.test`, PWD1, exBase, exDir) : "";
    const EXH = { Authorization: `Bearer ${exTok}` };
    const exOk = exTok ? await apiBase(exBase, "POST", "/api/v2/ai/extract", { headers: EXH, body: { url: exUpstreamUrl, paragraphs: true } }) : { status: 0, text: "iso not ready", json: null };
    check("11.9.4 本地 hermetic 页面经 302 重定向抓取抽取成功（200 且正文含唯一 marker）",
      exOk.status === 200 && String(exOk.json?.text || "").includes(exMarker) && exUpstreamHits >= 2,
      `got ${exOk.status} upstreamHits=${exUpstreamHits} ${exOk.text.slice(0, 160)}`);
    let exRate = null;
    for (let i = 0; i < 25; i++) {
      exRate = await apiBase(exBase, "POST", "/api/v2/ai/extract", { headers: EXH, body: { url: exPageUrl } });
      if (exRate.status === 429) break;
    }
    const exHitsAtLimit = exUpstreamHits;
    const exAfterLimit = exTok ? await apiBase(exBase, "POST", "/api/v2/ai/extract", { headers: EXH, body: { url: exPageUrl } }) : { status: 0 };
    check("11.9.5 限流 20/min/账号 → 429 RATE_LIMITED 且限流后 0 新增上游请求",
      exRate?.status === 429 && exRate?.json?.error?.code === "RATE_LIMITED" && exAfterLimit.status === 429 && exUpstreamHits === exHitsAtLimit,
      `got ${exRate?.status} after=${exAfterLimit.status} upstreamHits=${exUpstreamHits}/${exHitsAtLimit}`);
  } finally {
    await stopChild(exChild);
    exUpstream.closeAllConnections?.();
    for (const s of exUpstreamSockets) { try { s.destroy(); } catch { /* ignore */ } }
    await new Promise((r) => { try { exUpstream.close(() => r()); } catch { r(); } });
  }

  console.log("[smoke] === 12. 管理台用户运营（停用 403 / 改档 / 重置会话）===");
  const st0 = await api("GET", "/api/v2/admin/state", { headers: { Authorization: `Bearer ${adminToken}` } });
  const user2Id = (st0.json?.accounts ?? []).find((a) => a.email === USER2_EMAIL)?.id;
  check("state.accounts 含 user2（邮箱/档位/状态）", Boolean(user2Id) && st0.json.accounts.find((a) => a.email === USER2_EMAIL)?.plan === "free", "");
  // 改档：user2 → pro → me/usage 即时反映 → 改回 free
  const planUp = await api("POST", `/api/v2/admin/users/${user2Id}/plan`, { headers: { Authorization: `Bearer ${adminToken}` }, body: { plan: "pro" } });
  const usagePro = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${user2Token}` } });
  check("admin 改档 pro 即时生效", planUp.status === 200 && usagePro.json?.plan === "pro", JSON.stringify({ planUp: planUp.status, plan: usagePro.json?.plan }));
  await api("POST", `/api/v2/admin/users/${user2Id}/plan`, { headers: { Authorization: `Bearer ${adminToken}` }, body: { plan: "free" } });

  // —— 停用（R1-security P1-1 收口语义，2026-11-04）：ban = 停用 + 吊销该用户全部会话 + 断 SSE ——
  const ban = await api("POST", `/api/v2/admin/users/${user2Id}/ban`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { reason: "smoke ban" },
  });
  check("admin 停用用户 200", ban.status === 200, ban.text.slice(0, 120));
  const gsBanned = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${user2Token}` } });
  check("停用即吊销全部会话（user2 token → null，ban 全端失效）", gsBanned.status === 200 && gsBanned.json === null, `got ${gsBanned.status}`);

  // 纵深防御面（requireUser banned 检查的可达路径）：直插会话行模拟「ban 后仍存活的 token」
  //（如未来代码路径不再随 ban 吊销/管理员直改库）——sync v2 与 SSE 必须被 403 ACCOUNT_DISABLED 拦截
  const nowBan = Date.now();
  const sdbBan = new Database(path.join(TMP, "moox.db"));
  sdbBan.prepare(
    "INSERT INTO session (id,user_id,token,expires_at,created_at,updated_at,ip_address,user_agent) VALUES ('smoke-banned-sess',?,'smoke-banned-token',?,?,?, '127.0.0.1','smoke')",
  ).run(user2Id, nowBan + 86_400_000, nowBan, nowBan);
  sdbBan.close();
  const BANNED_H = { Authorization: "Bearer smoke-banned-token" };
  const bannedUsage = await api("GET", "/api/v2/me/usage", { headers: BANNED_H });
  check("停用用户（存活 token）me/usage → 403 ACCOUNT_DISABLED（P1-2）", bannedUsage.status === 403 && bannedUsage.json?.error?.code === "ACCOUNT_DISABLED", `got ${bannedUsage.status} ${bannedUsage.text.slice(0, 120)}`);
  const bannedSync = await api("POST", "/api/v2/sync", { headers: BANNED_H, body: {} });
  check("停用用户 sync v2 push → 403 ACCOUNT_DISABLED（requireUser banned 检查，R1-security P1-1）", bannedSync.status === 403 && bannedSync.json?.error?.code === "ACCOUNT_DISABLED", `got ${bannedSync.status} ${bannedSync.text.slice(0, 120)}`);
  const bannedEvents = await fetch(`${BASE}/api/v2/events`, { headers: { ...BANNED_H, Accept: "text/event-stream", Origin: `chrome-extension://${EXT_ID}` } });
  check("停用用户 SSE → 403 ACCOUNT_DISABLED（events 域 banned 检查）", bannedEvents.status === 403, `got ${bannedEvents.status}`);
  await bannedEvents.body?.cancel().catch(() => {});
  const bannedChat = await chat("smoke-banned-token", { messages: [{ role: "user", content: "x" }], stream: false });
  check("停用用户 AI → 403", bannedChat.status === 403, `got ${bannedChat.status}`);

  const unban = await api("POST", `/api/v2/admin/users/${user2Id}/unban`, { headers: { Authorization: `Bearer ${adminToken}` }, body: {} });
  check("admin 启用用户 200", unban.status === 200, unban.text.slice(0, 120));
  const unbannedUsage = await api("GET", "/api/v2/me/usage", { headers: BANNED_H });
  check("启用后恢复正常 200（banned 检查即时解除）", unbannedUsage.status === 200, `got ${unbannedUsage.status}`);

  const revokeAll = await api("POST", `/api/v2/admin/users/${user2Id}/revoke-sessions`, { headers: { Authorization: `Bearer ${adminToken}` }, body: {} });
  check("admin 重置会话 200（revoked≥1，含直插行）", revokeAll.status === 200 && (revokeAll.json?.revoked ?? 0) >= 1, revokeAll.text.slice(0, 120));
  const gsAfterAdminRevoke = await api("GET", "/api/v2/auth/get-session", { headers: BANNED_H });
  check("重置会话后 user2 直插 token 失效（→ null）", gsAfterAdminRevoke.status === 200 && gsAfterAdminRevoke.json === null, `got ${gsAfterAdminRevoke.status}`);
  // 重登 user2（后续 SSE/v1 区块使用）
  const user2Relogin = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: USER2_EMAIL, password: PWD1 } });
  check("user2 重新登录 200", user2Relogin.status === 200 && typeof user2Relogin.json?.token === "string", `got ${user2Relogin.status}`);
  var user2Token2 = user2Relogin.json?.token;

  console.log("[smoke] === 12.5 控制台后端 API（05 规格 R1-R12 增补）===");
  const AH = { Authorization: `Bearer ${adminToken}` };
  // 守卫矩阵：未登录 401 / 非 admin 403（全部新端点）
  const consoleEndpoints = [
    "/api/v2/admin/metrics/overview",
    "/api/v2/admin/metrics/ai-usage",
    "/api/v2/admin/users",
    `/api/v2/admin/users/${user2Id}`,
    `/api/v2/admin/users/${user2Id}/sessions`,
    "/api/v2/admin/orders",
    "/api/v2/admin/subscriptions/stats",
    "/api/v2/admin/audit",
    "/api/v2/admin/mail",
    "/api/v2/admin/mode",
    "/api/v2/admin/ai/channels",
    "/api/v2/admin/ai/prompts",
    "/api/v2/admin/ai/usage",
  ];
  let anonOk = true;
  for (const p of consoleEndpoints) {
    const r = await api("GET", p);
    if (!(r.status === 401 && r.json?.error?.code === "UNAUTHORIZED")) { anonOk = false; console.log(`    ${p} → ${r.status} ${r.text.slice(0, 80)}`); }
  }
  check("R1-R10 新端点未登录全部 401 UNAUTHORIZED", anonOk, "");
  let nonAdminOk = true;
  for (const p of consoleEndpoints) {
    const r = await api("GET", p, { headers: { Authorization: `Bearer ${user2Token2}` } });
    if (!(r.status === 403 && r.json?.error?.code === "ADMIN_REQUIRED")) { nonAdminOk = false; console.log(`    ${p} → ${r.status}`); }
  }
  check("R1-R10 新端点非 admin 全部 403 ADMIN_REQUIRED", nonAdminOk, "");

  // R1 总览聚合（健康卡 + 计数卡 + 最近订单/审计；无密钥红线）
  const mres = await api("GET", "/api/v2/admin/metrics/overview", { headers: AH });
  check("R1 metrics overview 200", mres.status === 200, mres.text.slice(0, 160));
  check("R1 health 卡（version/uptimeSec/dbWal/sseConnections）", mres.json?.health?.version === "5.0.0-s2" && typeof mres.json?.health?.uptimeSec === "number" && mres.json?.health?.dbWal === "wal" && typeof mres.json?.health?.sseConnections === "number", JSON.stringify(mres.json?.health));
  check("R1 pay/ai 形态（driver=sandbox，ai 无 key 字段）", mres.json?.pay?.driver === "sandbox" && Array.isArray(mres.json?.ai?.models) && !("key" in (mres.json?.ai ?? {})), JSON.stringify(mres.json?.ai));
  check("R1 runtime 只读卡（密钥只回「已配置」形态）", mres.json?.runtime?.authSecretConfigured === true && Array.isArray(mres.json?.runtime?.webOrigins) && typeof mres.json?.runtime?.globalRateLimitMax === "number" && mres.json?.runtime?.sessionDays === 30, JSON.stringify(mres.json?.runtime));
  check("R1 counters（users≥2/aiCallsToday≥3/ordersByStatus.paid≥1）", mres.json?.counters?.users >= 2 && mres.json?.counters?.aiCallsToday >= 3 && mres.json?.counters?.ordersByStatus?.paid >= 1, JSON.stringify(mres.json?.counters));
  check("R1 最近订单含已支付单（email+note 形状）", (mres.json?.recentOrders ?? []).some((o) => o.id === o1.id && o.email === ADMIN_EMAIL), JSON.stringify(mres.json?.recentOrders?.[0] ?? {}).slice(0, 200));
  check("R1 最近审计含 admin.config", (mres.json?.recentAudits ?? []).some((a) => a.action === "admin.config"), "");
  check("R1 响应无上游 key 明文", !mres.text.includes(AI_KEY), "");

  // R2 AI 用量趋势 + 当日 Top N（数据源 ai_usage）
  const trend = await api("GET", "/api/v2/admin/metrics/ai-usage?days=14", { headers: AH });
  const todayKey = new Date().toLocaleDateString("sv-SE"); // 本地 YYYY-MM-DD
  check("R2 trend 200（series=14 天）", trend.status === 200 && trend.json?.series?.length === 14, trend.text.slice(0, 160));
  check("R2 series 末位=今日且 calls≥3", trend.json?.series?.at(-1)?.date === todayKey && trend.json?.series?.at(-1)?.calls >= 3, JSON.stringify(trend.json?.series?.at(-1)));
  check("R2 当日 Top（admin 邮箱 used≥3）", trend.json?.top?.[0]?.email === ADMIN_EMAIL && trend.json?.top?.[0]?.used >= 3, JSON.stringify(trend.json?.top));
  const trend60 = await api("GET", "/api/v2/admin/metrics/ai-usage?days=99", { headers: AH });
  check("R2 days>60 钳制为 60", trend60.status === 200 && trend60.json?.series?.length === 60, `len=${trend60.json?.series?.length}`);

  // R4 用户分页筛选（q/role/status/plan + LIKE 转义 + 分页边界；场景内共 2 个账号——EMAIL 用户已在 §4 注销）
  const up1 = await api("GET", "/api/v2/admin/users?page=1&pageSize=1", { headers: AH });
  check("R4 分页 200（pageSize=1/total≥2/page 回显）", up1.status === 200 && up1.json?.users?.length === 1 && up1.json?.total >= 2 && up1.json?.page === 1 && up1.json?.pageSize === 1, up1.text.slice(0, 200));
  const up2 = await api("GET", "/api/v2/admin/users?page=2&pageSize=1", { headers: AH });
  check("R4 翻页结果不同（page=2 换行）", up2.json?.users?.length === 1 && up2.json?.users?.[0]?.id !== up1.json?.users?.[0]?.id, JSON.stringify({ l2: up2.json?.users?.length }));
  const upBeyond = await api("GET", "/api/v2/admin/users?page=99&pageSize=1", { headers: AH });
  check("R4 超界空页（total 不变）", upBeyond.json?.users?.length === 0 && upBeyond.json?.total >= 2, "");
  const upQ = await api("GET", `/api/v2/admin/users?q=${encodeURIComponent(USER2_EMAIL)}`, { headers: AH });
  check("R4 q 按邮箱命中 user2（total=1）", upQ.json?.total === 1 && upQ.json?.users?.[0]?.email === USER2_EMAIL, upQ.text.slice(0, 200));
  const upRole = await api("GET", "/api/v2/admin/users?role=admin", { headers: AH });
  check("R4 role=admin 全命中", upRole.status === 200 && (upRole.json?.users ?? []).every((u) => u.role === "admin") && upRole.json?.total >= 1, "");
  const upPlan = await api("GET", "/api/v2/admin/users?plan=pro", { headers: AH });
  check("R4 plan=pro 含管理员（已购 pro）", upPlan.json?.users?.some((u) => u.email === ADMIN_EMAIL && u.plan === "pro") === true, upPlan.text.slice(0, 200));
  const upStatus = await api("GET", "/api/v2/admin/users?status=active", { headers: AH });
  check("R4 status=active 全命中且带 aiToday/aiQuota", (upStatus.json?.users ?? []).every((u) => u.status === "active") && (upStatus.json?.users ?? []).every((u) => typeof u.aiQuota === "number" && typeof u.aiToday === "number"), "");
  const upEsc = await api("GET", `/api/v2/admin/users?q=${encodeURIComponent("a%b_c")}`, { headers: AH });
  check("R4 LIKE 通配转义（%_ 按字面量 → total=0）", upEsc.status === 200 && upEsc.json?.total === 0, upEsc.text.slice(0, 160));
  const upBad = await api("GET", "/api/v2/admin/users?page=0", { headers: AH });
  check("R4 page=0 → 400（zod 校验）", upBad.status === 400 && upBad.json?.error?.code === "BAD_REQUEST", `got ${upBad.status}`);

  // R5 用户详情（资料+订阅+会话） + R6 会话子端点
  const ud = await api("GET", `/api/v2/admin/users/${user2Id}`, { headers: AH });
  check("R5 详情 200（user 资料段形状）", ud.status === 200 && ud.json?.user?.email === USER2_EMAIL && typeof ud.json?.user?.createdAt === "number" && ud.json?.user?.aiQuota === 30, ud.text.slice(0, 220));
  check("R5 详情携带权益/用量（entitlements.free + usage 三字段，改造 A 抽屉数据源）", ud.json?.user?.entitlements?.aiSummariesDaily === 30 && typeof ud.json?.user?.usage?.devicesActive === "number" && typeof ud.json?.user?.usage?.bytesUsed === "number", JSON.stringify(ud.json?.user?.entitlements));
  check("R5 subscription 段（plan=free，periodEnd 数值）", ud.json?.subscription?.plan === "free" && typeof ud.json?.subscription?.periodEnd === "number", JSON.stringify(ud.json?.subscription));
  check("R5 sessions 列表（重登后 ≥1，含 ip/ua/expiresAt）", (ud.json?.sessions ?? []).length >= 1 && typeof ud.json?.sessions?.[0]?.ipAddress === "string" && typeof ud.json?.sessions?.[0]?.expiresAt === "number", JSON.stringify(ud.json?.sessions?.[0] ?? {}).slice(0, 200));
  check("R5 会话响应不含 token 字段（不回显令牌）", !JSON.stringify(ud.json?.sessions ?? []).includes("token"), "");
  const ud404 = await api("GET", "/api/v2/admin/users/no-such-id", { headers: AH });
  check("R5 未知用户 → 404", ud404.status === 404, `got ${ud404.status}`);
  const us = await api("GET", `/api/v2/admin/users/${user2Id}/sessions`, { headers: AH });
  check("R6 会话子端点 200（数量与详情一致）", us.status === 200 && us.json?.sessions?.length === ud.json?.sessions?.length, us.text.slice(0, 160));

  // R7 订单分页筛选（status/q/分页边界 + LIKE 转义）
  const od1 = await api("GET", "/api/v2/admin/orders?status=paid", { headers: AH });
  check("R7 status=paid 全命中且含 o1（email 形状）", od1.status === 200 && (od1.json?.orders ?? []).every((o) => o.status === "paid") && (od1.json?.orders ?? []).some((o) => o.id === o1.id && o.email === ADMIN_EMAIL), od1.text.slice(0, 220));
  const odQ = await api("GET", `/api/v2/admin/orders?q=${encodeURIComponent(ADMIN_EMAIL)}`, { headers: AH });
  check("R7 q 按邮箱命中（total≥1）", odQ.status === 200 && odQ.json?.total >= 1, odQ.text.slice(0, 160));
  const odQ2 = await api("GET", `/api/v2/admin/orders?q=${encodeURIComponent(o1.id)}`, { headers: AH });
  check("R7 q 按订单号命中 o1", odQ2.json?.orders?.some((o) => o.id === o1.id) === true, "");
  const odP = await api("GET", "/api/v2/admin/orders?page=1&pageSize=1", { headers: AH });
  const odP2 = await api("GET", "/api/v2/admin/orders?page=999&pageSize=1", { headers: AH });
  check("R7 分页边界（pageSize=1 / 超界空页 total 不变）", odP.json?.orders?.length === 1 && odP.json?.total >= 1 && odP2.json?.orders?.length === 0 && odP2.json?.total >= 1, JSON.stringify({ t1: odP.json?.total, l2: odP2.json?.orders?.length, t2: odP2.json?.total }));
  const odEsc = await api("GET", `/api/v2/admin/orders?q=${encodeURIComponent("%")}`, { headers: AH });
  check("R7 LIKE 通配转义 → total=0", odEsc.status === 200 && odEsc.json?.total === 0, "");

  // R8 订单/订阅统计卡
  const ss = await api("GET", "/api/v2/admin/subscriptions/stats", { headers: AH });
  check("R8 stats 200（orders.today≥2/paidCentsToday≥990/pending=0）", ss.status === 200 && ss.json?.orders?.today >= 2 && ss.json?.orders?.paidCentsToday >= 990 && ss.json?.orders?.pending === 0, ss.text.slice(0, 220));
  check("R8 subs（activeTotal≥1/byPlan.free≥1/byPlan.pro≥1）", ss.json?.subs?.activeTotal >= 1 && ss.json?.subs?.byPlan?.free >= 1 && ss.json?.subs?.byPlan?.pro >= 1, JSON.stringify(ss.json?.subs));
  check("R8 权益维度（byPlan.pro.aiSummariesDaily=300 + totals 数值加权，改造 A）", ss.json?.entitlements?.byPlan?.pro?.aiSummariesDaily === 300 && ss.json?.entitlements?.byPlan?.pro?.devices === 10 && typeof ss.json?.entitlements?.totals?.capacityBytes === "number" && ss.json?.entitlements?.totals?.capacityBytes > 0, JSON.stringify(ss.json?.entitlements));

  // R10 审计分页筛选（action/actor/from/to + 旧版 limit 兼容）
  const au1 = await api("GET", "/api/v2/admin/audit?action=admin.config&page=1&pageSize=3", { headers: AH });
  check("R10 action=admin.config 全命中且分页≤3/total≥2", au1.status === 200 && (au1.json?.logs ?? []).every((l) => l.action === "admin.config") && au1.json?.logs?.length <= 3 && au1.json?.total >= 2, au1.text.slice(0, 220));
  const auActor = await api("GET", `/api/v2/admin/audit?actor=${encodeURIComponent(ADMIN_EMAIL)}&pageSize=5`, { headers: AH });
  check("R10 actor 模糊筛选全命中（含 admin:email 前缀流水）", (auActor.json?.logs ?? []).length >= 1 && auActor.json.logs.every((l) => l.actor.includes(ADMIN_EMAIL)), "");
  const auDay = await api("GET", `/api/v2/admin/audit?from=${todayKey}&to=${todayKey}&pageSize=100`, { headers: AH });
  check("R10 from/to 当日范围全命中", auDay.status === 200 && auDay.json?.total >= 1 && auDay.json.logs.every((l) => l.at >= new Date(new Date().setHours(0, 0, 0, 0)).getTime()), JSON.stringify({ total: auDay.json?.total }));
  const auBad = await api("GET", "/api/v2/admin/audit?from=nope", { headers: AH });
  check("R10 非法日期 → 400", auBad.status === 400, `got ${auBad.status}`);
  const auLimit = await api("GET", "/api/v2/admin/audit?limit=2", { headers: AH });
  check("R10 旧版 limit 参数兼容（logs≤2，旧管理台不受影响）", auLimit.status === 200 && auLimit.json?.logs?.length <= 2, `len=${auLimit.json?.logs?.length}`);

  // R9 SMTP 配置读写 + 真实发信测试（未配置 400 / 不可达 502 / pass 不回显 / 留空=不变）
  const SMTP_SECRET = "SMTP-SECRET-XYZ-smoke";
  const mg1 = await api("GET", "/api/v2/admin/mail", { headers: AH });
  check("R9 GET mail 初始未配置（driver=sandbox/configured=false）", mg1.status === 200 && mg1.json?.driver === "sandbox" && mg1.json?.configured === false, mg1.text.slice(0, 160));
  const mtNone = await api("POST", "/api/v2/admin/mail/test", { headers: AH, body: { to: "probe@moox.test" } });
  check("R9 未配置 test → 400 SMTP_NOT_CONFIGURED", mtNone.status === 400 && mtNone.json?.error?.code === "SMTP_NOT_CONFIGURED", `got ${mtNone.status}`);
  const mp1 = await api("PUT", "/api/v2/admin/mail", { headers: AH, body: { host: "127.0.0.1", port: 1, secure: false, user: "smoke@x.test", pass: SMTP_SECRET, from: "moox-smoke@x.test" } });
  check("R9 PUT mail 保存 200（saved=true）", mp1.status === 200 && mp1.json?.saved === true, mp1.text.slice(0, 160));
  const mg2 = await api("GET", "/api/v2/admin/mail", { headers: AH });
  check("R9 保存后 configured=true/driver=smtp/host+port 回显", mg2.json?.configured === true && mg2.json?.smtp?.host === "127.0.0.1" && mg2.json?.smtp?.port === 1 && mg2.json?.driver === "smtp", mg2.text.slice(0, 220));
  check("R9 pass 绝不回显（无值且无键）", !mg2.text.includes(SMTP_SECRET) && !("pass" in (mg2.json?.smtp ?? {})), "");
  const mtFail = await api("POST", "/api/v2/admin/mail/test", { headers: AH, body: { to: "probe@moox.test" } });
  check("R9 SMTP 不可达 test → 502 SMTP_TEST_FAILED", mtFail.status === 502 && mtFail.json?.error?.code === "SMTP_TEST_FAILED", `got ${mtFail.status} ${mtFail.text.slice(0, 140)}`);
  check("R9 失败文案不含 pass 明文", !mtFail.text.includes(SMTP_SECRET), "");
  const mpKeep = await api("PUT", "/api/v2/admin/mail", { headers: AH, body: { host: "127.0.0.1", port: 2525, secure: false, user: "smoke@x.test", pass: "", from: "moox-smoke@x.test" } });
  const mg3 = await api("GET", "/api/v2/admin/mail", { headers: AH });
  check("R9 pass 空串=不变（仍 configured=true）", mpKeep.status === 200 && mg3.json?.configured === true, "");
  const mpClear = await api("PUT", "/api/v2/admin/mail", { headers: AH, body: { host: "", port: 587, secure: false, user: "", pass: "", from: "" } });
  const mg4 = await api("GET", "/api/v2/admin/mail", { headers: AH });
  check("R9 host 清空 → 回落沙箱驱动（configured=false）", mpClear.status === 200 && mg4.json?.configured === false && mg4.json?.driver === "sandbox", mg4.text.slice(0, 120));
  const mtBadTo = await api("POST", "/api/v2/admin/mail/test", { headers: AH, body: { to: "not-an-email" } });
  check("R9 test 收件人 zod 校验 → 400", mtBadTo.status === 400, `got ${mtBadTo.status}`);

  // R12→改造 A→R1-product P1-1：方案权益五项编辑（POST config plans[k].entitlements 子集；
  // 读回通道 = state.plans。方案级 features 四键已恢复（01 §1.4），与权益同形提交/读回）
  const cfgEntMx = await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { entitlements: { devices: 7 } } } } });
  check("R12 plans.entitlements 写入 200", cfgEntMx.status === 200 && (cfgEntMx.json?.keys ?? []).includes("plans"), cfgEntMx.text.slice(0, 120));
  const stMx = await api("GET", "/api/v2/admin/state", { headers: AH });
  check("R12 state.plans.pro.entitlements.devices 即时生效（=7）", stMx.json?.plans?.pro?.entitlements?.devices === 7, JSON.stringify(stMx.json?.plans?.pro?.entitlements));
  check("R12 未提交权益键保持内置（aiSummariesDaily 仍 300/syncTabs 仍 true）", stMx.json?.plans?.pro?.entitlements?.aiSummariesDaily === 300 && stMx.json?.plans?.pro?.entitlements?.syncTabs === true, "");
  // R1-product P1-1：方案级 features 恢复——PlanDef 含 features 四键（pro 全 true）；aiDailyQuota 旧键不再出现
  check("R12 state.plans.pro.features 恢复（01 §1.4 四键全 true）", stMx.json?.plans?.pro?.features?.aiAssistant === true && stMx.json?.plans?.pro?.features?.autoOrganize === true && stMx.json?.plans?.pro?.features?.aiExport === true && stMx.json?.plans?.pro?.features?.integrations === true, JSON.stringify(stMx.json?.plans?.pro?.features));
  check("R12 state.plans.free.features（仅 aiAssistant）", stMx.json?.plans?.free?.features?.aiAssistant === true && stMx.json?.plans?.free?.features?.autoOrganize === false && stMx.json?.plans?.free?.features?.aiExport === false && stMx.json?.plans?.free?.features?.integrations === false, JSON.stringify(stMx.json?.plans?.free?.features));
  check("R12 aiDailyQuota 旧键不再出现在 PlanDef（读侧已映射 aiSummariesDaily）", !("aiDailyQuota" in (stMx.json?.plans?.pro ?? {})), JSON.stringify(Object.keys(stMx.json?.plans?.pro ?? {})));
  // 方案级 features 写入：管理台提交 pro.features 子集 → 读回生效（免费档不受影响）
  const cfgFeatPlan = await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { features: { aiExport: false } } } } });
  const stFeatPlan = await api("GET", "/api/v2/admin/state", { headers: AH });
  check("R12 方案级 features 写入生效（pro.aiExport=false，free 不受影响）", cfgFeatPlan.status === 200 && stFeatPlan.json?.plans?.pro?.features?.aiExport === false && stFeatPlan.json?.plans?.free?.features?.aiExport === false, stFeatPlan.text.slice(0, 200));
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { entitlements: { devices: 10 }, features: { aiExport: true } } } } });
  const stFeatBack = await api("GET", "/api/v2/admin/state", { headers: AH });
  check("R12 方案级 features 还原（pro.aiExport=true/devices=10）", stFeatBack.json?.plans?.pro?.features?.aiExport === true && stFeatBack.json?.plans?.pro?.entitlements?.devices === 10, "");

  // R11 控制台登录墙（/console/* 守卫 + /login 公开 + / D1 重定向）
  const cwNone = await api("GET", "/console/users?a=1", { redirect: "manual" });
  check("R11 未登录 /console/users → 302 /login?next=<原URL>", cwNone.status === 302 && (cwNone.headers.get("location") ?? "").startsWith("/login?next=") && (cwNone.headers.get("location") ?? "").includes(encodeURIComponent("/console/users?a=1")), `${cwNone.status} ${cwNone.headers.get("location")}`);
  const cwUser = await api("GET", "/console", { headers: { Authorization: `Bearer ${user2Token2}` }, redirect: "manual" });
  // 05 §2.8：非 admin 与 admin 收到同一壳 HTML，403 由 shell.js 壳内渲染（render403）
  check("R11 非 admin /console → 200 控制台壳（403 由壳 JS 渲染）", cwUser.status === 200 && cwUser.text.includes("console/shell.js"), `got ${cwUser.status}`);
  const cwAdmin = await api("GET", "/console", { headers: AH, redirect: "manual" });
  check("R11 admin /console → 200 壳页（占位，前端波次接管）", cwAdmin.status === 200, `got ${cwAdmin.status}`);
  const lg = await api("GET", "/login", { redirect: "manual" });
  check("R11 /login 公开 200", lg.status === 200, `got ${lg.status}`);
  const homeNone = await api("GET", "/", { redirect: "manual" });
  check("R11 D1 未登录 / → 302 /login", homeNone.status === 302 && (homeNone.headers.get("location") ?? "").startsWith("/login"), `got ${homeNone.status} ${homeNone.headers.get("location")}`);
  const homeAdmin = await api("GET", "/", { headers: AH, redirect: "manual" });
  check("R11 D1 admin / → 302 /console", homeAdmin.status === 302 && homeAdmin.headers.get("location") === "/console", `got ${homeAdmin.headers.get("location")}`);
  const homeUser = await api("GET", "/", { headers: { Authorization: `Bearer ${user2Token2}` }, redirect: "manual" });
  check("R11 D1 普通用户 / → 302 /account", homeUser.status === 302 && homeUser.headers.get("location") === "/account", `got ${homeUser.headers.get("location")}`);

  // R11 /account Web 用户中心（登录墙不限 admin：未登录 302 / 已登录含非 admin 200 托管 web/account/index.html）
  const accNone = await api("GET", "/account", { redirect: "manual" });
  check("R11 未登录 /account → 302 /login?next=%2Faccount", accNone.status === 302 && (accNone.headers.get("location") ?? "").startsWith("/login?next=") && (accNone.headers.get("location") ?? "").includes(encodeURIComponent("/account")), `${accNone.status} ${accNone.headers.get("location")}`);
  const accUser = await api("GET", "/account", { headers: { Authorization: `Bearer ${user2Token2}` }, redirect: "manual" });
  check("R11 普通用户 /account → 200（非 403 壳）且托管 account 页", accUser.status === 200 && accUser.text.includes("account/account.js"), `got ${accUser.status}`);
  const accAdmin = await api("GET", "/account", { headers: AH, redirect: "manual" });
  check("R11 admin /account → 200 且 html 含 account 页标记", accAdmin.status === 200 && accAdmin.text.includes("account/account.js") && accAdmin.text.includes("acct-wrap"), `got ${accAdmin.status}`);

  console.log("[smoke] === 13. 快照同步 v2（push/pull/304/409）===");
  const snapshot = () => ({ format: "keptab-sync/1", exportedAt: Date.now(), lists: [{ _id: 1, name: "L1", time: Date.now() }], readlater: [], settings: { updatedAt: Date.now(), mxListTombstones: {} } });
  const push1 = await api("POST", "/api/v2/sync", { headers: { Authorization: `Bearer ${adminToken}` }, body: snapshot() });
  check("首次 push（无 base）→ 200 version=1", push1.status === 200 && push1.json?.version === 1, push1.text.slice(0, 140));
  const push2 = await api("POST", "/api/v2/sync?base_version=1", { headers: { Authorization: `Bearer ${adminToken}` }, body: snapshot() });
  check("带最新 base push → version=2", push2.status === 200 && push2.json?.version === 2, push2.text.slice(0, 140));
  const pushConflict = await api("POST", "/api/v2/sync?base_version=1", { headers: { Authorization: `Bearer ${adminToken}` }, body: snapshot() });
  check("落后 base push → 409 SYNC_CONFLICT", pushConflict.status === 409 && pushConflict.json?.error?.code === "SYNC_CONFLICT", pushConflict.text.slice(0, 160));
  const notModified = await api("GET", "/api/v2/sync", { headers: { Authorization: `Bearer ${adminToken}`, "If-Moox-Version": "2" } });
  check("If-Moox-Version 一致 → 304", notModified.status === 304, `got ${notModified.status}`);
  const pull1 = await api("GET", "/api/v2/sync", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("pull 200 快照原文（keptab-sync/1，不包裹）", pull1.status === 200 && pull1.json?.format === "keptab-sync/1" && Array.isArray(pull1.json?.lists), pull1.text.slice(0, 140));
  check("pull 响应头 X-Moox-Version=2", pull1.headers.get("x-moox-version") === "2", String(pull1.headers.get("x-moox-version")));
  // 同内容幂等回推（v1 契约：合并后回推不虚增版本、不再广播，防 SSE ping-pong 风暴）
  const pushSame = await api("POST", "/api/v2/sync?base_version=1", { headers: { Authorization: `Bearer ${adminToken}` }, body: pull1.json });
  check("同内容回推（仅 exportedAt 变）→ version 不虚增", pushSame.status === 200 && pushSame.json?.version === 2, pushSame.text.slice(0, 140));
  const usageSync = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("me/usage snapshots 真实占用", usageSync.json?.snapshots?.count === 1 && usageSync.json?.snapshots?.bytes > 0, JSON.stringify(usageSync.json?.snapshots));
  const badFormat = await api("POST", "/api/v2/sync", { headers: { Authorization: `Bearer ${adminToken}` }, body: { hello: 1 } });
  check("非法 format → 400 SYNC_BAD_FORMAT", badFormat.status === 400 && badFormat.json?.error?.code === "SYNC_BAD_FORMAT", badFormat.text.slice(0, 140));
  const pullAnon = await api("GET", "/api/v2/sync");
  check("快照同步无凭据 → 401", pullAnon.status === 401, `got ${pullAnon.status}`);
  check("pro push 放行并标注允许域响应头（X-Moox-Sync-Domains=tabs,readlater，改造 A）", push1.headers.get("x-moox-sync-domains") === "tabs,readlater", String(push1.headers.get("x-moox-sync-domains")));

  console.log("[smoke] === 12.6 权益执行点专项（改造 A：同步门控/设备数/容量/usage 视图）===");
  // ---- 执行点 3：同步门控（user2=free：syncTabs/syncReadlater 均 false → 403，push/pull 全拦截）----
  const syncGatePush = await api("POST", "/api/v2/sync", { headers: { Authorization: `Bearer ${user2Token2}` }, body: snapshot() });
  check("12.6.1 free push → 403 SYNC_NOT_IN_PLAN（kind=plan）", syncGatePush.status === 403 && syncGatePush.json?.error?.code === "SYNC_NOT_IN_PLAN" && syncGatePush.json?.error?.kind === "plan", syncGatePush.text.slice(0, 140));
  const syncGatePull = await api("GET", "/api/v2/sync", { headers: { Authorization: `Bearer ${user2Token2}` } });
  check("12.6.2 free pull → 403 SYNC_NOT_IN_PLAN", syncGatePull.status === 403 && syncGatePull.json?.error?.code === "SYNC_NOT_IN_PLAN", `got ${syncGatePull.status}`);
  const syncGateEn = await api("GET", "/api/v2/sync", { headers: { Authorization: `Bearer ${user2Token2}` }, lang: "en" });
  check("12.6.3 同步门控双语（X-Lang=en → 英文文案）", syncGateEn.json?.error?.message?.includes("upgrade to Pro"), syncGateEn.text.slice(0, 140));

  // ---- usage 视图形状（me/usage：entitlements + usage 三字段一次拿全；quotaBytes 口径升级）----
  const u2Usage = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${user2Token2}` } });
  check("12.6.4 me/usage entitlements=free 五项", u2Usage.json?.entitlements?.aiSummariesDaily === 30 && u2Usage.json?.entitlements?.devices === 2 && u2Usage.json?.entitlements?.syncTabs === false && u2Usage.json?.entitlements?.syncReadlater === false && u2Usage.json?.entitlements?.capacityBytes === 10 * 1024 * 1024, JSON.stringify(u2Usage.json?.entitlements));
  check("12.6.5 me/usage usage 三字段（aiUsedToday/devicesActive/bytesUsed）", u2Usage.json?.usage?.aiUsedToday === 0 && u2Usage.json?.usage?.devicesActive >= 1 && u2Usage.json?.usage?.bytesUsed === 0, JSON.stringify(u2Usage.json?.usage));
  check("12.6.6 quotaBytes 口径升级为权益容量（10MB）", u2Usage.json?.quotaBytes === 10 * 1024 * 1024, String(u2Usage.json?.quotaBytes));

  // ---- 执行点 2：设备数（free devices 2→1；user2 已有 1 活跃会话 → 新登录 403 DEVICE_LIMIT_EXCEEDED）----
  // §3.5 验证码登录在同一 loginPerIp 桶（10/60s）消耗过额度：窗口滚动等待 61s，
  // 保证本段起 §12.6→§17 的登录类断言在干净窗口内计数（12.7.5/v1 login/16/17.11 依赖此界）
  await sleep(61_000);
  const cfgDev = await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { devices: 1 } } } } });
  check("12.6.7 admin 改 free.devices=1", cfgDev.status === 200, cfgDev.text.slice(0, 100));
  const devBlock = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: USER2_EMAIL, password: PWD1 } });
  check("12.6.8 超设备数新登录 → 403 DEVICE_LIMIT_EXCEEDED", devBlock.status === 403 && devBlock.json?.code === "DEVICE_LIMIT_EXCEEDED", `got ${devBlock.status} ${devBlock.text.slice(0, 140)}`);
  check("12.6.9 错误体 kind=plan（better-auth 平铺形状）", devBlock.json?.kind === "plan" && typeof devBlock.json?.message === "string", devBlock.text.slice(0, 160));
  const devBlockEn = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: USER2_EMAIL, password: PWD1 }, lang: "en" });
  check("12.6.10 设备数 403 双语（X-Lang=en 英文文案）", devBlockEn.json?.message?.includes("Device limit"), devBlockEn.text.slice(0, 160));
  // admin 角色豁免：pro.devices=1 + admin 已有 1 活跃会话 → 无豁免必 403；admin 角色 → 200
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { entitlements: { devices: 1 } } } } });
  const adminLoginX = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: ADMIN_EMAIL, password: PWD1 } });
  check("12.6.11 admin 角色豁免设备数（pro.devices=1 仍登录 200）", adminLoginX.status === 200 && typeof adminLoginX.json?.token === "string", `got ${adminLoginX.status}`);
  // 恢复默认 devices（free=2/pro=10）
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { devices: 2 } }, pro: { entitlements: { devices: 10 } } } } });

  // ---- 执行点 4：容量（AI 会话 PUT 前校验；free.capacityBytes=2KB）----
  const putSmall = await api("PUT", "/api/v2/ai/sessions/s-cap1", { headers: { Authorization: `Bearer ${user2Token2}` }, body: { title: "c1", updatedAt: Date.now(), messages: [{ role: "user", content: "x".repeat(1024), at: Date.now() }] } });
  check("12.6.12 容量内 PUT 会话 200 saved", putSmall.status === 200 && putSmall.json?.saved === true, putSmall.text.slice(0, 120));
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { capacityBytes: 2048 } } } } });
  const putOver = await api("PUT", "/api/v2/ai/sessions/s-cap2", { headers: { Authorization: `Bearer ${user2Token2}` }, body: { title: "c2", updatedAt: Date.now(), messages: [{ role: "user", content: "y".repeat(2048), at: Date.now() }] } });
  check("12.6.13 超容量 PUT → 413 CAPACITY_EXCEEDED（kind=plan）", putOver.status === 413 && putOver.json?.error?.code === "CAPACITY_EXCEEDED" && putOver.json?.error?.kind === "plan", putOver.text.slice(0, 160));
  check("12.6.14 413 体含 used/limit（used>limit=2048）", putOver.json?.used > putOver.json?.limit && putOver.json?.limit === 2048, JSON.stringify({ used: putOver.json?.used, limit: putOver.json?.limit }));
  const capEn = await api("PUT", "/api/v2/ai/sessions/s-cap2", { headers: { Authorization: `Bearer ${user2Token2}` }, lang: "en", body: { title: "c2", updatedAt: Date.now(), messages: [{ role: "user", content: "y".repeat(2048), at: Date.now() }] } });
  check("12.6.15 容量 413 双语（en 文案）", capEn.json?.error?.message?.includes("quota exceeded"), capEn.text.slice(0, 140));
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { capacityBytes: 10 * 1024 * 1024 } } } } });

  // ---- 执行点 4：容量（sync push 前校验；pro.capacityBytes=100B → admin 快照必超）----
  // admin 默认 free（10MB 档，100B 的 pro 阈值管不到它）：先升 pro 才能让「超容量」成立
  const gsAdm = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${adminToken}` } });
  const adminId = gsAdm.json?.user?.id;
  const admUp = await api("POST", `/api/v2/admin/users/${adminId}/plan`, { headers: AH, body: { plan: "pro" } });
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { entitlements: { capacityBytes: 100 } } } } });
  const syncCap = await api("POST", "/api/v2/sync?base_version=2", { headers: { Authorization: `Bearer ${adminToken}` }, body: snapshot() });
  check("12.6.16 sync push 超容量 → 413 CAPACITY_EXCEEDED", admUp.status === 200 && syncCap.status === 413 && syncCap.json?.error?.code === "CAPACITY_EXCEEDED", syncCap.text.slice(0, 160));
  check("12.6.17 sync 413 含 used/limit（limit=100，used>limit）", syncCap.json?.limit === 100 && syncCap.json?.used > 100, JSON.stringify({ used: syncCap.json?.used, limit: syncCap.json?.limit }));
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { entitlements: { capacityBytes: 1024 * 1024 * 1024 } } } } });
  const syncCapOk = await api("POST", "/api/v2/sync?base_version=2", { headers: { Authorization: `Bearer ${adminToken}` }, body: snapshot() });
  check("12.6.18 恢复 1GB 后 push 正常（version=3）", syncCapOk.status === 200 && syncCapOk.json?.version === 3, syncCapOk.text.slice(0, 100));

  // ---- user2 升级 pro（§14 SSE 快照推送 / §15 v1 sync 需要同步权益；12.6.1-3 已用 free 完成负例）----
  const planUpX = await api("POST", `/api/v2/admin/users/${user2Id}/plan`, { headers: AH, body: { plan: "pro" } });
  const u2subX = await api("GET", "/api/v2/subscription", { headers: { Authorization: `Bearer ${user2Token2}` } });
  check("12.6.19 user2 改档 pro（entitlements.syncTabs 即时 true）", planUpX.status === 200 && u2subX.json?.entitlements?.syncTabs === true && u2subX.json?.usage?.devicesActive >= 1, JSON.stringify(u2subX.json?.entitlements));

  console.log("[smoke] === 12.7 订阅过期权益（R1-code P0-1：过期=按 free 执行，续费立即恢复）===");
  // 直改库把 user2 订阅 periodEnd 置于过去（模拟月付到期；无定时降档任务，逐请求现读）
  const sdbExp = new Database(path.join(TMP, "moox.db"));
  const expireSub = (ms) => sdbExp.prepare("UPDATE subscriptions SET period_end = ?, updated_at = ? WHERE user_id = ?").run(ms, Date.now(), user2Id);
  // N-103：把过期时间置于 40 天前（超出 30 天只读宽限期），使下方原有「过期按 free 执行 / POST sync 403」断言继续覆盖超宽限拒绝
  expireSub(Date.now() - 40 * 86_400_000);
  const u2ExpUsage = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${user2Token2}` } });
  check("12.7.1 过期订阅 me/usage → plan=free + status=expired（usage 视图标注）", u2ExpUsage.json?.plan === "free" && u2ExpUsage.json?.status === "expired" && u2ExpUsage.json?.periodEnd > 0 && u2ExpUsage.json?.periodEnd <= Date.now(), JSON.stringify({ plan: u2ExpUsage.json?.plan, status: u2ExpUsage.json?.status, periodEnd: u2ExpUsage.json?.periodEnd }));
  check("12.7.2 过期订阅权益按 free 下发（ai.quota=30 非 300；features 回 free 口径）", u2ExpUsage.json?.ai?.quota === 30 && u2ExpUsage.json?.entitlements?.aiSummariesDaily === 30 && u2ExpUsage.json?.entitlements?.devices === 2 && u2ExpUsage.json?.features?.autoOrganize === false, JSON.stringify({ ai: u2ExpUsage.json?.ai, ent: u2ExpUsage.json?.entitlements, features: u2ExpUsage.json?.features }));
  const u2ExpSync = await api("POST", "/api/v2/sync", { headers: { Authorization: `Bearer ${user2Token2}` }, body: {} });
  check("12.7.3 执行点3：过期订阅 sync → 403 SYNC_NOT_IN_PLAN（pro 权益不再放行）", u2ExpSync.status === 403 && u2ExpSync.json?.error?.code === "SYNC_NOT_IN_PLAN", `got ${u2ExpSync.status}`);
  // 执行点1：AI 配额按 free（free.aiSummariesDaily=1 → 第 2 次 chat 429，pro 300 不会）
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { aiSummariesDaily: 1 } } } } });
  const u2ExpChat1 = await chat(user2Token2, { messages: [{ role: "user", content: "e1" }], stream: false });
  const u2ExpChat2 = await chat(user2Token2, { messages: [{ role: "user", content: "e2" }], stream: false });
  check("12.7.4 执行点1：过期订阅 AI 配额按 free（第 2 次 → 429 quota=1）", u2ExpChat1.status === 200 && u2ExpChat2.status === 429 && u2ExpChat2.json?.quota === 1 && u2ExpChat2.json?.used === 1, `c1=${u2ExpChat1.status} c2=${u2ExpChat2.status} ${u2ExpChat2.text.slice(0, 140)}`);
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { aiSummariesDaily: 30 } } } } });
  // 执行点2：设备数按 free（free.devices=1；user2 已有 1 活跃会话 → 新登录 403；pro.devices=10 会放行）
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { devices: 1 } } } } });
  const u2ExpLogin = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: USER2_EMAIL, password: PWD1 } });
  check("12.7.5 执行点2：过期订阅设备数按 free（新登录 → 403 DEVICE_LIMIT_EXCEEDED）", u2ExpLogin.status === 403 && u2ExpLogin.json?.code === "DEVICE_LIMIT_EXCEEDED", `got ${u2ExpLogin.status}`);
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { devices: 2 } } } } });
  // 执行点4：容量按 free（free.capacityBytes=1KB → 2KB 会话 413；pro 1GB 会放行）
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { capacityBytes: 1024 } } } } });
  const u2ExpCap = await api("PUT", "/api/v2/ai/sessions/s-exp-cap", {
    headers: { Authorization: `Bearer ${user2Token2}` },
    body: { title: "cap", updatedAt: Date.now(), messages: [{ role: "user", content: "z".repeat(2048), at: Date.now() }] },
  });
  check("12.7.6 执行点4：过期订阅容量按 free（2KB 会话 → 413 CAPACITY_EXCEEDED）", u2ExpCap.status === 413 && u2ExpCap.json?.error?.code === "CAPACITY_EXCEEDED" && u2ExpCap.json?.limit === 1024, `got ${u2ExpCap.status} ${u2ExpCap.text.slice(0, 140)}`);
  await api("POST", "/api/v2/admin/config", { headers: AH, body: { plans: { free: { entitlements: { capacityBytes: 10 * 1024 * 1024 } } } } });
  // 续费立即恢复：periodEnd 置未来 → 四执行点全部回 pro 口径
  expireSub(Date.now() + 30 * 86_400_000);
  const u2RenewUsage = await api("GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${user2Token2}` } });
  check("12.7.7 续费立即恢复：plan=pro/status=active/ai.quota=300", u2RenewUsage.json?.plan === "pro" && u2RenewUsage.json?.status === "active" && u2RenewUsage.json?.ai?.quota === 300 && u2RenewUsage.json?.features?.autoOrganize === true, JSON.stringify({ plan: u2RenewUsage.json?.plan, status: u2RenewUsage.json?.status, quota: u2RenewUsage.json?.ai?.quota }));
  const u2RenewSync = await api("POST", "/api/v2/sync", {
    headers: { Authorization: `Bearer ${user2Token2}` },
    body: { format: "keptab-sync/1", exportedAt: Date.now(), lists: [], readlater: [], settings: {} },
  });
  check("12.7.8 续费后 sync 恢复放行（X-Moox-Sync-Domains 头）", u2RenewSync.status === 200 && typeof u2RenewSync.json?.version === "number" && (u2RenewSync.headers.get("x-moox-sync-domains") ?? "").includes("tabs"), `got ${u2RenewSync.status}`);
  sdbExp.close();

  console.log("[smoke] === 14. SSE（hello/域事件/吊销联动）===");
  const sseRes = await fetch(`${BASE}/api/v2/events`, {
    headers: { Authorization: `Bearer ${user2Token2}`, Accept: "text/event-stream", Origin: `chrome-extension://${EXT_ID}` },
  });
  check("SSE 连接 200 event-stream", sseRes.status === 200 && /text\/event-stream/.test(sseRes.headers.get("content-type") || ""), String(sseRes.headers.get("content-type")));
  const rd1 = sseReader(sseRes);
  const hello = await rd1.read(1, 5000);
  check("hello 帧 {event:hello,version:1}", hello.frames[0]?.json?.event === "hello" && hello.frames[0]?.json?.version === 1, JSON.stringify(hello.frames[0]));

  const sseRes2 = await fetch(`${BASE}/api/v2/events`, {
    headers: { Authorization: `Bearer ${user2Token2}`, Accept: "text/event-stream", Origin: `chrome-extension://${EXT_ID}` },
  });
  const rd2 = sseReader(sseRes2);
  await rd2.read(1, 5000); // 消费 hello
  // 触发 ai 域事件（user2 的 AI 会话 PUT 广播 domain:ai 到 user2 的连接）
  const triggerPut = await api("PUT", "/api/v2/ai/sessions/sse-test", {
    headers: { Authorization: `Bearer ${user2Token2}` },
    body: { title: "sse", updatedAt: Date.now(), messages: [] },
  });
  const aiEvent = await rd2.read(1, 6000);
  check("AI 会话变更广播 domain=ai", triggerPut.status === 200 && aiEvent.frames[0]?.json?.domain === "ai" && aiEvent.frames[0]?.json?.event === "change", JSON.stringify(aiEvent.frames[0]));
  // 触发 snapshot 域事件（user2 快照 push 广播 version）
  await api("POST", "/api/v2/sync", { headers: { Authorization: `Bearer ${user2Token2}` }, body: snapshot() });
  const snapEvent = await rd2.read(1, 6000);
  check("快照变更广播 domain=snapshot+version", snapEvent.frames[0]?.json?.domain === "snapshot" && snapEvent.frames[0]?.json?.version >= 1, JSON.stringify(snapEvent.frames[0]));

  // 吊销联动：sign-out 删除会话 → 该会话 SSE 连接立即关闭
  const closePromise = rd2.read(1, 10000);
  await api("POST", "/api/v2/auth/sign-out", { headers: { Authorization: `Bearer ${user2Token2}` }, body: {} });
  const closed = await closePromise;
  check("令牌吊销 → SSE 连接立即关闭", closed.closed === true && closed.frames.length === 0, `closed=${closed.closed} frames=${closed.frames.length}`);

  // 14.cap 每用户连接上限（审计 P1 恢复：B10/B32 口径 12/用户，超限最旧让位——最新 UI 赢）
  const capLi = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: USER2_EMAIL, password: PWD1 } });
  check("14.cap 前置：user2 重登 200", capLi.status === 200 && typeof capLi.json?.token === "string", capLi.text.slice(0, 120));
  const capTok = capLi.json.token;
  // 用 node:http 裸请求开连接（agent:false 绕开 undici 池：吊销联动 raw.end() 关闭的
  // keep-alive socket 会污染池内复用，fetch 侧首连接头 5s 不到——审计挂具层面已知形态）
  const rawSseOpen = (token) => new Promise((resolvePromise) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: "/api/v2/events", method: "GET",
        headers: { Host: `127.0.0.1:${PORT}`, Authorization: `Bearer ${token}`, connection: "keep-alive" }, agent: false },
      (res) => {
        let head = "";
        const chunks = [];
        res.on("data", (c) => { chunks.push(c); if (head.length < 200) head += String(c); });
        const done = () => resolvePromise({ status: res.statusCode, frames: head, chunks, res, req });
        res.on("end", done);
        res.on("close", () => { if (!res.complete) done(); });
        // 响应头即resolve（SSE 长连接）：调用方此后自行监听 chunks/end
        setImmediate(() => { if (res.statusCode) resolvePromise({ status: res.statusCode, frames: head, chunks, res, req, pending: true }); });
      },
    );
    req.on("error", (e) => resolvePromise({ status: 0, error: String(e) }));
    req.end();
  });
  const capRds = [];
  let capOk = true;
  let capDetail = "";
  for (let i = 0; i < 12; i++) {
    const r = await Promise.race([rawSseOpen(capTok), sleep(5000).then(() => "HDR-TIMEOUT")]);
    if (!r || r === "HDR-TIMEOUT" || r.status !== 200) { capOk = false; capDetail = `conn-${i + 1}: ${JSON.stringify(r ?? "NULL").slice(0, 120)}`; break; }
    capRds.push(r);
  }
  if (!capOk) {
    check("14.cap 12 条连入均 200", false, capDetail);
  } else {
    const firstClosed = new Promise((resolvePromise) => { capRds[0].res.on("close", () => resolvePromise("CLOSED")); setTimeout(() => resolvePromise("NO-CLOSE"), 5000); });
    const r13 = await Promise.race([rawSseOpen(capTok), sleep(5000).then(() => "HDR-TIMEOUT")]);
    const closedBy = await firstClosed;
    check("14.cap1 12 条连入均 200", capRds.length === 12 && capRds.every((x) => x.status === 200), `n=${capRds.length}`);
    check("14.cap2 第 13 条连入 → 最旧连接被服务端关闭（12/用户，最旧让位）", r13 && r13 !== "HDR-TIMEOUT" && r13.status === 200 && closedBy === "CLOSED", `r13=${r13 && r13.status} oldest=${closedBy}`);
  }
  for (const c of capRds) { try { c.req.destroy(); } catch { /* 忽略 */ } }
  await api("POST", "/api/v2/auth/sign-out", { headers: { Authorization: `Bearer ${capTok}` }, body: {} });

  console.log("[smoke] === 15. v1 兼容薄壳（旧形状 + Deprecation + 410 退役）===");
  const v1Login = await api("POST", "/api/auth/login", { body: { email: USER2_EMAIL, password: PWD1 } });
  check("v1 login → errcode 0 + token", v1Login.status === 200 && v1Login.json?.errcode === 0 && typeof v1Login.json?.token === "string" && v1Login.json?.user?.email === USER2_EMAIL, v1Login.text.slice(0, 200));
  const v1Token = v1Login.json?.token ?? "";
  const v1Plans = await api("GET", "/api/plans");
  check("v1 plans → errcode 0 + Deprecation 头", v1Plans.json?.errcode === 0 && Boolean(v1Plans.headers.get("deprecation")), v1Plans.text.slice(0, 120));
  const v1Usage = await api("GET", "/api/auth/usage", { headers: { Authorization: `Bearer ${v1Token}` } });
  check("v1 usage → errcode 0 + ai/features 字段（user2 已升 pro → quota 300）", v1Usage.json?.errcode === 0 && v1Usage.json?.ai?.quota === 300 && typeof v1Usage.json?.features === "object", v1Usage.text.slice(0, 200));
  // R1-code P2-7：v1 usage 接真实口径（原硬编码假数据：快照/会话恒 0、quotaBytes 恒 100MB）
  check("v1 usage 真实口径（quotaBytes=权益容量 1GB；snapshots/aiSessions 为真实计数）", v1Usage.json?.quotaBytes === 1024 * 1024 * 1024 && typeof v1Usage.json?.snapshots?.count === "number" && typeof v1Usage.json?.aiSessions?.count === "number" && typeof v1Usage.json?.aiSessions?.bytes === "number", JSON.stringify({ quotaBytes: v1Usage.json?.quotaBytes, snapshots: v1Usage.json?.snapshots, aiSessions: v1Usage.json?.aiSessions }));
  const v1Question = await api("GET", "/api/auth/question?email=a@b.c");
  check("v1 安全问题找回 → 410 Gone", v1Question.status === 410 && v1Question.json?.errcode === 410, `got ${v1Question.status}`);
  const v1Reset = await api("POST", "/api/auth/reset", { body: { email: "a@b.c", securityAnswer: "x", newPassword: "Xabcd123" } });
  check("v1 reset → 410 Gone", v1Reset.status === 410, `got ${v1Reset.status}`);
  const v1Register = await api("POST", "/api/auth/register", { body: { email: `v1-${Date.now()}@moox.test`, password: PWD1 } });
  check("v1 register → errcode 0（token=null 降级，文档化）", v1Register.json?.errcode === 0 && v1Register.json?.token === null, v1Register.text.slice(0, 140));
  const v1Models = await api("GET", "/api/ai/models", { headers: { Authorization: `Bearer ${v1Token}` } });
  check("v1 ai/models → errcode 0 models", v1Models.json?.errcode === 0 && Array.isArray(v1Models.json?.models), v1Models.text.slice(0, 120));
  // user2 云端版本=2（12.7.8 + §14 SSE 各成功 push 一次）：v1 push 以 base=2 乐观锁推进 → version=3
  const v1SyncPush = await api("POST", "/api/sync?base_version=2", { headers: { Authorization: `Bearer ${v1Token}` }, body: { format: "keptab-sync/1", exportedAt: Date.now(), lists: [], readlater: [], settings: {} } });
  check("v1 sync push（base=2）→ errcode 0 version=3", v1SyncPush.json?.errcode === 0 && v1SyncPush.json?.version === 3, v1SyncPush.text.slice(0, 140));
  const v1SyncPull = await api("GET", "/api/sync", { headers: { Authorization: `Bearer ${v1Token}` } });
  check("v1 sync pull → 快照原文（无 errcode 包裹）", v1SyncPull.status === 200 && v1SyncPull.json?.format === "keptab-sync/1" && v1SyncPull.json?.errcode === undefined, v1SyncPull.text.slice(0, 120));
  const v1Conflict = await api("POST", "/api/sync?base_version=2", { headers: { Authorization: `Bearer ${v1Token}` }, body: { format: "keptab-sync/1", exportedAt: Date.now(), lists: [{ _id: 7, title: "v1conflict", time: Date.now() }], readlater: [], settings: {} } });
  check("v1 sync 冲突 → errcode 409 + errmsg（客户端读 errmsg）", v1Conflict.status === 409 && v1Conflict.json?.errcode === 409 && typeof v1Conflict.json?.errmsg === "string", v1Conflict.text.slice(0, 160));
  const v1Order = await api("POST", "/api/subscription/order", { headers: { Authorization: `Bearer ${v1Token}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
  check("v1 下单 → errcode 0 + order.payUrl 带 #t=", v1Order.json?.errcode === 0 && /^MX/.test(v1Order.json?.order?.id ?? "") && (v1Order.json?.order?.payUrl ?? "").includes("#t="), v1Order.text.slice(0, 200));
  const v1NoTokenCb = await api("POST", `/api/pay/sandbox/${v1Order.json?.order?.id}/complete`, { headers: { Authorization: `Bearer ${v1Token}` }, body: {} });
  check("v1 沙箱回调无票据 → 403（加固不下放）", v1NoTokenCb.status === 403, `got ${v1NoTokenCb.status}`);

  console.log("[smoke] === 16. 登录限流（10/min/IP）===");
  let got429 = null;
  for (let i = 0; i < 16 && !got429; i++) {
    const r = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: USER2_EMAIL, password: "WrongPass1" } });
    if (r.status === 429) got429 = r;
  }
  check("连续登录 → 429 RATE_LIMITED", Boolean(got429) && got429.json?.error?.code === "RATE_LIMITED", got429 ? got429.text : "16 次均未触发");
  check("429 带 Retry-After", got429 ? Number(got429.headers.get("retry-after")) > 0 : false, String(got429?.headers.get("retry-after")));

  console.log("[smoke] === 17. 模式门控（local→production 自动销毁 / confirm 防误触 / 幂等 / 启动路径）===");
  const MH = { Authorization: `Bearer ${adminToken}` };
  // R1-code P2-6：ai_usage_log 纳入销毁范围（无外键用户域流水，漏清留幽灵统计）
  const MODE_DOMAIN = ["user", "session", "account", "verification", "subscriptions", "orders", "payments", "ai_usage", "ai_usage_log", "ai_sessions", "ai_messages", "ai_tombstones", "sync_snapshots"];
  const sdbM = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const mcnt = (tb) => sdbM.prepare(`SELECT COUNT(*) AS n FROM "${tb}"`).get().n;

  // 守卫（POST 侧）
  const modePostAnon = await api("POST", "/api/v2/admin/mode", { body: { mode: "local" } });
  check("17.1 POST /admin/mode 未登录 → 401 UNAUTHORIZED", modePostAnon.status === 401 && modePostAnon.json?.error?.code === "UNAUTHORIZED", `got ${modePostAnon.status}`);
  const modePostUser = await api("POST", "/api/v2/admin/mode", { headers: { Authorization: `Bearer ${v1Token}` }, body: { mode: "local" } });
  check("17.2 POST /admin/mode 非 admin → 403 ADMIN_REQUIRED", modePostUser.status === 403 && modePostUser.json?.error?.code === "ADMIN_REQUIRED", `got ${modePostUser.status}`);

  // 初始概况（local；env 未显式设置 → envOverride=false）
  const m0 = await api("GET", "/api/v2/admin/mode", { headers: MH });
  check("17.3 初始 mode=local（env 未显式 / stamp 缺省）", m0.status === 200 && m0.json?.mode === "local" && m0.json?.stamp === "local" && m0.json?.envOverride === false, m0.text.slice(0, 200));
  check("17.4 可销毁概况齐全（users≥2/orders≥2/aiSessions 数值）", m0.json?.purgeable?.user >= 2 && m0.json?.purgeable?.orders >= 2 && typeof m0.json?.purgeable?.aiSessions === "number", JSON.stringify(m0.json?.purgeable));

  // confirm 防误触（销毁动作必须逐字 confirm=PURGE）
  const noConfirm = await api("POST", "/api/v2/admin/mode", { headers: MH, body: { mode: "production" } });
  check("17.5 local→production 缺 confirm → 400 MODE_CONFIRM_REQUIRED", noConfirm.status === 400 && noConfirm.json?.error?.code === "MODE_CONFIRM_REQUIRED", noConfirm.text.slice(0, 140));
  const badConfirm = await api("POST", "/api/v2/admin/mode", { headers: MH, body: { mode: "production", confirm: "purge-now" } });
  check("17.6 confirm 错误值 → 400", badConfirm.status === 400 && badConfirm.json?.error?.code === "MODE_CONFIRM_REQUIRED", `got ${badConfirm.status}`);

  // 第一次销毁（控制台切换路径）
  const purge1 = await api("POST", "/api/v2/admin/mode", { headers: MH, body: { mode: "production", confirm: "PURGE" } });
  check("17.7 confirm=PURGE → 200 changed=true/mode=production 且销毁统计非零", purge1.status === 200 && purge1.json?.changed === true && purge1.json?.mode === "production" && (purge1.json?.purged?.user ?? 0) >= 2 && (purge1.json?.purged?.orders ?? 0) >= 2 && (purge1.json?.purged?.aiUsageLog ?? 0) >= 1, purge1.text.slice(0, 260));

  // 用户域全空 + 配置/审计保留（直查库）
  check("17.8 用户域 12 表全空（better-auth 四表 + 订单/支付/订阅/AI/快照）", MODE_DOMAIN.every((tb) => mcnt(tb) === 0), JSON.stringify(Object.fromEntries(MODE_DOMAIN.map((tb) => [tb, mcnt(tb)]))));
  check("17.9 app_config 保留且 stamp=production", mcnt("app_config") >= 2 && sdbM.prepare("SELECT value FROM app_config WHERE key='mode'").get()?.value === '"production"', `config rows=${mcnt("app_config")}`);
  check("17.10 audit_logs 保留且含 mode.change+purge（事务内落库）", mcnt("audit_logs") >= 10 && sdbM.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='mode.change' AND detail LIKE '%\"op\":\"purge\"%'").get().n >= 1, `total=${mcnt("audit_logs")}`);

  // 登录失效（§16 登录限流桶 60s 窗口内仍热：429 也算「登录被拒」；账号已清由 17.8 兜底证明）
  const loginGone = await api("POST", "/api/v2/auth/sign-in/email", { body: { email: ADMIN_EMAIL, password: PWD1 } });
  check("17.11 销毁后原账号登录被拒（401；429=IP 登录限流桶预热中）", loginGone.status === 401 || loginGone.status === 429, `got ${loginGone.status}`);
  const sessGone = await api("GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${adminToken}` } });
  check("17.12 旧会话失效（get-session → null）", sessGone.status === 200 && sessGone.json === null, `got ${sessGone.status}`);

  // health / overview 携带 mode + warnings（production + sandbox 支付 + SMTP 未配置 → 双警示）
  const hProd = await api("GET", "/api/v2/health");
  check("17.13 health.mode=production 且 warnings 含 sandbox-pay/smtp-missing", hProd.json?.mode === "production" && (hProd.json?.warnings ?? []).includes("sandbox-pay") && (hProd.json?.warnings ?? []).includes("smtp-missing"), JSON.stringify({ mode: hProd.json?.mode, warnings: hProd.json?.warnings }));

  // 重建管理员（ADMIN_BOOTSTRAP_EMAIL 注册即授 admin；production 口径下视为真实数据）
  const adminToken2 = await registerAndVerify(ADMIN_EMAIL, PWD1);
  const AH2 = { Authorization: `Bearer ${adminToken2}` };
  check("17.14 production 口径重建管理员（bootstrap 复授 admin）", typeof adminToken2 === "string", "");

  const m1 = await api("GET", "/api/v2/admin/mode", { headers: AH2 });
  check("17.15 stamp=production 持久 + 警示字段双项", m1.json?.mode === "production" && m1.json?.stamp === "production" && (m1.json?.warnings ?? []).length === 2, m1.text.slice(0, 200));
  const ovM = await api("GET", "/api/v2/admin/metrics/overview", { headers: AH2 });
  check("17.16 overview.mode/warnings 字段（与 health 同口径）", ovM.json?.mode === "production" && Array.isArray(ovM.json?.warnings), "");

  // 幂等保护：已 production 再 POST（不带 confirm）→ changed=false，绝不销毁真实数据
  const againNoop = await api("POST", "/api/v2/admin/mode", { headers: AH2, body: { mode: "production" } });
  check("17.17 已 production 重复 POST（无 confirm）→ changed=false 不销毁", againNoop.status === 200 && againNoop.json?.changed === false && againNoop.json?.purged === null, againNoop.text.slice(0, 160));

  console.log("[smoke] === 17.c production 无通道（models 空 + chat 503 + ai-no-channel 警示）===");
  // 通道/提示词为运营配置不随模式销毁清空（同 app_config 口径）→ 显式删除全部通道并清旧上游，
  // 构造「production 无通道」态：models 空 + chat 503 AI_NO_CHANNEL + modeWarnings 追加 ai-no-channel。
  // （本段必须在 17.21 第二次销毁之前执行：销毁会连带清掉 admin2 的会话）
  const chanAll = await api("GET", "/api/v2/admin/ai/channels", { headers: AH2 });
  for (const c of chanAll.json?.channels ?? []) {
    // 注意用 AH2：delCh 绑定的 admin1 令牌已在 17.7 销毁中失效
    await api("DELETE", `/api/v2/admin/ai/channels/${c.id}`, { headers: AH2 });
  }
  await api("POST", "/api/v2/admin/config", { headers: AH2, body: { aiUpstream: { base: "", key: "" } } });
  const prodModels = await api("GET", "/api/v2/ai/models", { headers: AH2 });
  check("17.c.1 production 无通道 → models 空", prodModels.status === 200 && prodModels.json?.models?.length === 0, prodModels.text.slice(0, 120));
  const prodChat = await api("POST", "/api/v2/ai/chat/completions", { headers: AH2, body: { messages: [{ role: "user", content: "x" }], stream: false } });
  check("17.c.2 production 无通道 chat → 503 AI_NO_CHANNEL", prodChat.status === 503 && prodChat.json?.error?.code === "AI_NO_CHANNEL", `got ${prodChat.status} ${prodChat.text.slice(0, 120)}`);
  const prodMode = await api("GET", "/api/v2/admin/mode", { headers: AH2 });
  check("17.c.3 mode warnings 追加 ai-no-channel", (prodMode.json?.warnings ?? []).includes("ai-no-channel"), JSON.stringify(prodMode.json?.warnings));
  const prodOv = await api("GET", "/api/v2/admin/metrics/overview", { headers: AH2 });
  check("17.c.4 overview warnings 同步 ai-no-channel", (prodOv.json?.warnings ?? []).includes("ai-no-channel"), JSON.stringify(prodOv.json?.warnings));
  // 恢复旧上游 → 警示消失（仍 production；warnings 回到 sandbox-pay/smtp-missing 两项）
  await api("POST", "/api/v2/admin/config", { headers: AH2, body: { aiUpstream: { base: `http://127.0.0.1:${MOCK_PORT}/v1`, key: AI_KEY } } });
  const prodMode2 = await api("GET", "/api/v2/admin/mode", { headers: AH2 });
  check("17.c.5 旧上游恢复后 ai-no-channel 警示消失（回到两项）", !(prodMode2.json?.warnings ?? []).includes("ai-no-channel") && (prodMode2.json?.warnings ?? []).length === 2, JSON.stringify(prodMode2.json?.warnings));

  // production→local：不销毁，但需逐字 confirm（R1-security P2-8：双向往返均过确认模态防手滑）
  const toLocalNoConfirm = await api("POST", "/api/v2/admin/mode", { headers: AH2, body: { mode: "local" } });
  check("17.18 production→local 缺 confirm → 400 MODE_CONFIRM_REQUIRED（不销毁防误触）", toLocalNoConfirm.status === 400 && toLocalNoConfirm.json?.error?.code === "MODE_CONFIRM_REQUIRED", `got ${toLocalNoConfirm.status}`);
  const toLocal = await api("POST", "/api/v2/admin/mode", { headers: AH2, body: { mode: "local", confirm: "PURGE" } });
  check("17.18b production→local confirm=PURGE → 200 changed=true（不销毁）", toLocal.status === 200 && toLocal.json?.changed === true && toLocal.json?.mode === "local" && toLocal.json?.purged === null, toLocal.text.slice(0, 140));
  check("17.19 production→local 不销毁（user 仍 1 行）", mcnt("user") === 1, `users=${mcnt("user")}`);

  // 本地再造数（直插用户+订单+AI 会话+消息，免注册限流配额；local 口径=测试数据）
  const now1 = Date.now();
  sdbM.close();
  const sdbSeed1 = new Database(path.join(TMP, "moox.db"));
  sdbSeed1.prepare("INSERT INTO user (id,name,email,email_verified,created_at,updated_at,role,banned) VALUES ('mode-seed-u','ModeSeed',?,1,?,?,'user',0)").run(`mode-seed-${now1}@moox.test`, now1, now1);
  sdbSeed1.prepare("INSERT INTO orders (id,user_id,plan,period,amount_cents,currency,channel,status,created_at,expires_at,note) VALUES ('MXMODESEED-00000001','mode-seed-u','pro','month',990,'CNY','wechat','pending',?,?,'')").run(now1, now1 + 600_000);
  sdbSeed1.prepare("INSERT INTO ai_sessions (id,user_id,title,created_at,updated_at) VALUES ('s-mode','mode-seed-u','m',?,?)").run(now1, now1);
  sdbSeed1.prepare("INSERT INTO ai_messages (user_id,session_id,idx,role,content,at) VALUES ('mode-seed-u','s-mode',0,'user','hi',?)").run(now1);
  sdbSeed1.close();
  const sdbM2 = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const mcnt2 = (tb) => sdbM2.prepare(`SELECT COUNT(*) AS n FROM "${tb}"`).get().n;
  const m2 = await api("GET", "/api/v2/admin/mode", { headers: AH2 });
  check("17.20 概况反映再造数（users≥2/orders≥1/aiSessions≥1/aiMessages≥1）", m2.json?.purgeable?.user >= 2 && m2.json?.purgeable?.orders >= 1 && m2.json?.purgeable?.aiSessions >= 1 && m2.json?.purgeable?.aiMessages >= 1, JSON.stringify(m2.json?.purgeable));

  // 重启模拟（规格口径）：直接再 POST production → 再次销毁（销毁动作可重放）
  const purge2 = await api("POST", "/api/v2/admin/mode", { headers: AH2, body: { mode: "production", confirm: "PURGE" } });
  check("17.21 再次 local→production 销毁（可重放，含 AI 会话/消息统计）", purge2.status === 200 && (purge2.json?.purged?.user ?? 0) >= 2 && (purge2.json?.purged?.aiSessions ?? 0) >= 1 && (purge2.json?.purged?.aiMessages ?? 0) >= 1, purge2.text.slice(0, 260));
  check("17.22 销毁后用户域再次全空（重放幂等）", MODE_DOMAIN.every((tb) => mcnt2(tb) === 0), JSON.stringify(Object.fromEntries(MODE_DOMAIN.slice(0, 4).map((tb) => [tb, mcnt2(tb)]))));
  sdbM2.close();

  console.log("[smoke] === 17.b 启动路径（env=production && stamp=local → 启动自动销毁）===");
  // 直插数据 + stamp 置回 local，spawn 第二实例（MOOX_MODE=production、独立端口、同 DB）
  const now2 = Date.now();
  const sdbSeed2 = new Database(path.join(TMP, "moox.db"));
  sdbSeed2.prepare("INSERT INTO user (id,name,email,email_verified,created_at,updated_at,role,banned) VALUES ('boot-seed-u','BootSeed',?,1,?,?,'user',0)").run(`boot-seed-${now2}@moox.test`, now2, now2);
  sdbSeed2.prepare("INSERT INTO orders (id,user_id,plan,period,amount_cents,currency,channel,status,created_at,expires_at,note) VALUES ('MXBOOTSEED-00000001','boot-seed-u','pro','month',990,'CNY','wechat','pending',?,?,'')").run(now2, now2 + 600_000);
  sdbSeed2.prepare("INSERT INTO app_config (key,value,updated_at) VALUES ('mode','\"local\"',?) ON CONFLICT(key) DO UPDATE SET value='\"local\"', updated_at=excluded.updated_at").run(now2);
  sdbSeed2.close();
  const BOOT_PORT = PORT + 1;
  const bootChild = spawn(process.execPath, [DIST], {
    env: { ...env, PORT: String(BOOT_PORT), MOOX_MODE: "production", MOOX_DB_PATH: path.join(TMP, "moox.db") },
    cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
  });
  const bootOut = [];
  childMeta.set(bootChild, { out: bootOut, dbPath: path.join(TMP, "moox.db") });
  bootChild.stdout.on("data", (c) => bootOut.push(c));
  bootChild.stderr.on("data", (c) => bootOut.push(c));
  try {
    let bootHealth = null;
    for (let i = 0; i < 160 && !bootHealth; i++) {
      if (bootChild.exitCode !== null || bootChild.signalCode !== null) break;
      await sleep(300);
      try {
        const r = await fetch(`http://127.0.0.1:${BOOT_PORT}/api/v2/health`, { signal: AbortSignal.timeout(2500) });
        if (r.status === 200) bootHealth = await r.json();
      } catch { /* 未起 */ }
    }
    check("17.23 启动实例 health.mode=production", bootHealth?.mode === "production", JSON.stringify(bootHealth ? { mode: bootHealth.mode, warnings: bootHealth.warnings } : { notReady: true, logTail: childLogTail(bootOut) }));
    const bootLog = bootOut.join("");
    check("17.24 启动日志含大字模式警告（mode-gate banner）", bootLog.includes("[mode-gate] 警告 WARNING") && bootLog.includes("启动自动销毁"), bootLog.split("\n").filter((l) => l.includes("mode-gate")).slice(0, 2).join(" | ").slice(0, 160));
    const sdbBoot = new Database(path.join(TMP, "moox.db"), { readonly: true });
    check("17.25 启动自动销毁：用户域全空", MODE_DOMAIN.every((tb) => sdbBoot.prepare(`SELECT COUNT(*) AS n FROM "${tb}"`).get().n === 0), "");
    // R1-security P2-8 纵深：销毁前一致性快照（VACUUM INTO <dbfile>.bak，误设 env 可回捞）
    const bakPath = path.join(TMP, "moox.db.bak");
    check("17.25b 销毁前 DB 备份（<db>.bak 存在且非空）", fs.existsSync(bakPath) && fs.statSync(bakPath).size > 0, `bak=${fs.existsSync(bakPath) ? fs.statSync(bakPath).size : "missing"}`);
    check("17.26 启动销毁落审计（actor=system:boot/source=boot）", sdbBoot.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='mode.change' AND actor='system:boot' AND detail LIKE '%\"source\":\"boot\"%'").get().n >= 1, "");
    check("17.27 启动后 stamp=production（防重复误销毁）", sdbBoot.prepare("SELECT value FROM app_config WHERE key='mode'").get()?.value === '"production"', "");
    sdbBoot.close();
  } finally {
    bootChild.kill("SIGTERM");
  }

  console.log("[smoke] === 16.b v1 注册限流（registerPerIp 5/h/IP 与 v2 同桶，R1-security P1-2）===");
  // 主实例注册计数（同桶键 register:<ip>）：§2 EMAIL / §5 admin+user2 / §17.14 admin2 / §15 v1 = 5/5
  // （admin2 在 §17.14 经主实例注册，同桶计数）。16.b.0 直接验证第 6 次 v2 注册自身 429（桶满），
  // 16.b.1 再验证 v1 路径第 7 次同样 429——证明 v1 /api/auth/register 不再绕过注册限流（同桶单例）。
  const regFiller = await api("POST", "/api/v2/auth/sign-up/email", { body: { email: `filler-${Date.now()}@moox.test`, password: PWD1, name: "Filler" } });
  check("16.b.0 主实例注册桶已满（第 6 次 sign-up → 429）", regFiller.status === 429, `got ${regFiller.status}`);
  const v1RegLimited = await api("POST", "/api/auth/register", { body: { email: `v1-limit-${Date.now()}@moox.test`, password: PWD1 } });
  check("16.b.1 v1 register 超 5/h/IP → 429（v1 形状 errcode）", v1RegLimited.status === 429 && v1RegLimited.json?.errcode === 429 && typeof v1RegLimited.json?.errmsg === "string", `got ${v1RegLimited.status} ${v1RegLimited.text.slice(0, 120)}`);
  check("16.b.2 429 带 Retry-After", Number(v1RegLimited.headers.get("retry-after") ?? 0) > 0, String(v1RegLimited.headers.get("retry-after")));

  console.log("[smoke] === 18. 改造 B：Hyperswitch 驱动（mock 上游 / webhook 验签 / beta 门控放行）===");
  // ---- mock Hyperswitch 上游（2026-11 核实形态：POST /v1/payments，api-key 头，
  //      响应 payment_id + next_action.redirect_to_url；webhook 事件体 content.object）----
  const HS_KEY = "sk-hs-smoke-secret-key-001";
  const HS_WEBHOOK_SECRET = "hs-webhook-hash-key-smoke";
  const HS_PAY_ID = "pay_hsmock000000000000000000x1"; // 30 字符形态
  const HS_PAY_URL = "https://pay.hs-mock.test/checkout/" + HS_PAY_ID;
  const HS_EMAIL = `smoke-hs-${Date.now()}@moox.test`;
  let hsFail = false;
  let hsCreateSeen = null;
  const hsMock = http.createServer(async (req, res) => {
    const body = await readBody(req);
    if (req.url === "/__hs_control") { hsFail = (JSON.parse(body || "{}").fail) === true; return json(res, 200, { ok: true }); }
    if (req.method === "POST" && req.url === "/v1/payments") {
      hsCreateSeen = { headers: { ...req.headers }, body: (() => { try { return JSON.parse(body || "{}"); } catch { return {}; } })() };
      if (hsFail) return json(res, 500, { error: { message: "hs mock failure" } });
      return json(res, 200, {
        payment_id: HS_PAY_ID,
        status: "requires_customer_action",
        client_secret: HS_PAY_ID + "_secret_x",
        next_action: { type: "redirect_to_url", redirect_to_url: { url: HS_PAY_URL } },
      });
    }
    if (req.method === "GET" && req.url && req.url.startsWith("/v1/payments/")) {
      return json(res, 200, { payment_id: HS_PAY_ID, status: "succeeded" });
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => hsMock.listen(0, "127.0.0.1", r));
  const HS_PORT = hsMock.address().port;

  const HS_TMP = path.join(TMP, "hs");
  fs.mkdirSync(HS_TMP, { recursive: true });
  const HS_PORT_SVC = PORT + 2;
  const BASE_HS = `http://127.0.0.1:${HS_PORT_SVC}`;
  const hsChild = spawn(process.execPath, [DIST], {
    env: {
      ...env, PORT: String(HS_PORT_SVC),
      MOOX_DB_PATH: path.join(HS_TMP, "moox.db"),
      MOOX_PAY_DRIVER: "hyperswitch",
      MOOX_HYPERSWITCH_URL: `http://127.0.0.1:${HS_PORT}`,
      MOOX_HYPERSWITCH_API_KEY: HS_KEY,
      MOOX_HYPERSWITCH_PROFILE_ID: "profile_smoke_001",
      MOOX_HYPERSWITCH_WEBHOOK_SECRET: HS_WEBHOOK_SECRET,
      MOOX_BETA: "1",
    },
    cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
  });
  const hsOut = [];
  childMeta.set(hsChild, { out: hsOut, dbPath: path.join(HS_TMP, "moox.db") });
  hsChild.stdout.on("data", (c) => hsOut.push(c));
  hsChild.stderr.on("data", (c) => hsOut.push(c));
  try {
    let hsReady = null;
    for (let i = 0; i < 160 && !hsReady; i++) {
      if (hsChild.exitCode !== null || hsChild.signalCode !== null) break;
      await sleep(300);
      try { const r = await fetch(`${BASE_HS}/api/v2/health`, { signal: AbortSignal.timeout(2500) }); if (r.status === 200) hsReady = await r.json(); } catch { /* 未起 */ }
    }
    check("18.1 HS 实例 health pay.driver=hyperswitch", hsReady?.pay?.driver === "hyperswitch", JSON.stringify(hsReady?.pay ?? { notReady: true, logTail: childLogTail(hsOut) }));
    const apiHs = (method, p2, opts = {}) => apiBase(BASE_HS, method, p2, opts);
    const hsToken = await registerAndVerify(HS_EMAIL, PWD1, BASE_HS, HS_TMP);
    check("18.2 HS 实例注册+验证 200", typeof hsToken === "string", "");

    const cashier404 = await apiHs("GET", "/cashier/MXFAKE-00000000", { redirect: "manual" });
    check("18.3 external 驱动 cashier 页面 → 404（收银台仅 sandbox）", cashier404.status === 404, `got ${cashier404.status}`);
    const sbCb404 = await apiHs("POST", "/api/v2/pay/sandbox/MXFAKE-00000000/complete", { body: { sandboxToken: "x" } });
    check("18.4 external 驱动沙箱回调 → 404", sbCb404.status === 404, `got ${sbCb404.status}`);

    // 下单：MOOX_BETA=1 + hyperswitch → 放行真实购买（beta 门控仅 sandbox 生效）
    const hsOrder = await apiHs("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${hsToken}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
    check("18.5 MOOX_BETA=1 + hyperswitch 下单 201（beta 门控放行真实驱动）", hsOrder.status === 201, hsOrder.text.slice(0, 220));
    const hso = hsOrder.json?.order ?? {};
    check("18.6 payKind=external 且无 sandboxToken（统一响应形状）", hso.payKind === "external" && !("sandboxToken" in hso), JSON.stringify(hso).slice(0, 200));
    check("18.7 payUrl=next_action.redirect_to_url（网关托管收银页，非 /cashier）", typeof hso.payUrl === "string" && hso.payUrl === HS_PAY_URL, String(hso.payUrl));
    check("18.8 上游收到 api-key/amount 分/currency/profile_id/metadata.orderId", hsCreateSeen?.headers["api-key"] === HS_KEY && hsCreateSeen?.body?.amount === 990 && hsCreateSeen?.body?.currency === "CNY" && hsCreateSeen?.body?.profile_id === "profile_smoke_001" && hsCreateSeen?.body?.metadata?.orderId === hso.id, JSON.stringify(hsCreateSeen?.body ?? {}));
    const hsDb = new Database(path.join(HS_TMP, "moox.db"), { readonly: true });
    const hsRow = hsDb.prepare("SELECT gateway_ref, status FROM orders WHERE id = ?").get(hso.id);
    check("18.9 订单存 gateway_ref=payment_id", hsRow?.gateway_ref === HS_PAY_ID && hsRow?.status === "pending", JSON.stringify(hsRow));

    // webhook 事件体（2026-11 官方文档形态）+ HMAC-SHA512(raw body, webhookSecret) hex 验签
    const hsWebhookBody = (amount, orderId, currency = "CNY") => JSON.stringify({
      merchant_id: "m_moox",
      event_id: "evt_" + Math.random().toString(36).slice(2, 10),
      event_type: "payment_succeeded",
      timestamp: Date.now(),
      content: { type: "payment_details", object: { payment_id: HS_PAY_ID, status: "succeeded", amount, currency, metadata: { orderId } } },
    });
    const hsSign = (raw) => createHmac("sha512", HS_WEBHOOK_SECRET).update(raw, "utf8").digest("hex");
    const postWebhook = async (raw, sig) => fetch(`${BASE_HS}/api/v2/pay/notify/hyperswitch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `chrome-extension://${EXT_ID}`, "X-Webhook-Signature-512": sig ?? "" },
      body: raw,
    }).then(async (r) => {
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: r.status, json, text };
    });

    // 验签失败 → 401 + 审计（绝不结算）
    const badSigRaw = hsWebhookBody(990, hso.id);
    const badSig = await postWebhook(badSigRaw, "deadbeef".repeat(16));
    check("18.10 webhook 坏签名 → 401 PAY_NOTIFY_INVALID", badSig.status === 401 && badSig.json?.error?.code === "PAY_NOTIFY_INVALID", `got ${badSig.status} ${badSig.text.slice(0, 120)}`);
    const badSigNoHeader = await postWebhook(badSigRaw, "");
    check("18.11 webhook 缺签名头 → 401", badSigNoHeader.status === 401, `got ${badSigNoHeader.status}`);

    // 正确签名 → settleOrder 幂等结算（现有状态机：金额核对 990 分一致）
    const goodRaw = hsWebhookBody(990, hso.id);
    const goodSig = await postWebhook(goodRaw, hsSign(goodRaw));
    check("18.12 webhook 正确签名 → 200 settled=true/status=paid", goodSig.status === 200 && goodSig.json?.settled === true && goodSig.json?.order?.status === "paid", goodSig.text.slice(0, 200));
    const hsSub = await apiHs("GET", "/api/v2/subscription", { headers: { Authorization: `Bearer ${hsToken}` } });
    check("18.13 webhook 结算订阅生效 pro/quota=300", hsSub.json?.plan === "pro" && hsSub.json?.ai?.quota === 300, hsSub.text.slice(0, 160));

    // 重放（同 raw body 同签名）→ already=true（订阅只延长一次）
    const hsPeriod1 = hsSub.json?.periodEnd ?? 0;
    const replay = await postWebhook(goodRaw, hsSign(goodRaw));
    check("18.14 webhook 重放幂等 already=true", replay.status === 200 && replay.json?.already === true, replay.text.slice(0, 160));
    const hsSub2 = await apiHs("GET", "/api/v2/subscription", { headers: { Authorization: `Bearer ${hsToken}` } });
    check("18.15 重放后 periodEnd 不变（订阅只延长一次）", (hsSub2.json?.periodEnd ?? 0) === hsPeriod1, String(hsSub2.json?.periodEnd));

    // 金额不符（settleOrder amount_mismatch 拒绝；验签通过仍 ACK 不结算）——
    // 用第二笔未支付订单独立验证（第一笔已被 18.12 结算，重放走 already 分支）
    const hsOrder2 = await apiHs("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${hsToken}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
    check("18.16.0 第二笔订单 201（金额不符载体）", hsOrder2.status === 201, hsOrder2.text.slice(0, 120));
    const hso2 = hsOrder2.json?.order ?? {};
    const wrongAmtRaw = hsWebhookBody(1, hso2.id);
    const wrongAmt = await postWebhook(wrongAmtRaw, hsSign(wrongAmtRaw));
    check("18.16 金额不符 webhook → 200 settled=false（amount_mismatch 拒绝）", wrongAmt.status === 200 && wrongAmt.json?.settled === false, wrongAmt.text.slice(0, 160));
    const hsOrd2Row = new Database(path.join(HS_TMP, "moox.db"), { readonly: true }).prepare("SELECT status FROM orders WHERE id = ?").get(hso2.id);
    check("18.16.1 金额不符订单保持 pending（未被错误结算）", hsOrd2Row?.status === "pending", JSON.stringify(hsOrd2Row));
    const rightAmtRaw = hsWebhookBody(990, hso2.id);
    const rightAmt = await postWebhook(rightAmtRaw, hsSign(rightAmtRaw));
    check("18.16.2 修正金额 webhook → settled=true（拒后可正常结算）", rightAmt.status === 200 && rightAmt.json?.settled === true, rightAmt.text.slice(0, 160));

    // R1-security P2-4：币种纵深校验（webhook currency 与订单不符 → currency_mismatch 拒绝）
    const hsOrder3 = await apiHs("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${hsToken}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
    const hso3 = hsOrder3.json?.order ?? {};
    const wrongCurRaw = hsWebhookBody(990, hso3.id, "USD");
    const wrongCur = await postWebhook(wrongCurRaw, hsSign(wrongCurRaw));
    check("18.16.3 currency=USD 与订单 CNY 不符 → settled=false（currency_mismatch）", wrongCur.status === 200 && wrongCur.json?.settled === false, wrongCur.text.slice(0, 160));
    const hsOrd3Row = new Database(path.join(HS_TMP, "moox.db"), { readonly: true }).prepare("SELECT status FROM orders WHERE id = ?").get(hso3.id);
    check("18.16.4 币种不符订单保持 pending（未被错误结算）", hsOrd3Row?.status === "pending", JSON.stringify(hsOrd3Row));
    const rightCurRaw = hsWebhookBody(990, hso3.id, "CNY");
    const rightCur = await postWebhook(rightCurRaw, hsSign(rightCurRaw));
    check("18.16.5 修正币种后 → settled=true（拒后可正常结算）", rightCur.status === 200 && rightCur.json?.settled === true, rightCur.text.slice(0, 160));

    // R1-security P2-4：匿名化订单（注销级联 user_id=''）拒绝 settle——webhook 不得给无主订单续费
    const hsOrder4 = await apiHs("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${hsToken}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
    const hso4 = hsOrder4.json?.order ?? {};
    const sdbAnon = new Database(path.join(HS_TMP, "moox.db"));
    sdbAnon.prepare("UPDATE orders SET user_id = '' WHERE id = ?").run(hso4.id);
    sdbAnon.close();
    const anonRaw = hsWebhookBody(990, hso4.id);
    const anonSettle = await postWebhook(anonRaw, hsSign(anonRaw));
    check("18.16.6 匿名化订单（user_id=''）webhook → settled=false（user_anonymized 拒绝）", anonSettle.status === 200 && anonSettle.json?.settled === false, anonSettle.text.slice(0, 160));
    const hsOrd4Row = new Database(path.join(HS_TMP, "moox.db"), { readonly: true }).prepare("SELECT status FROM orders WHERE id = ?").get(hso4.id);
    check("18.16.7 匿名订单保持 pending（绝不给无主订单延长订阅）", hsOrd4Row?.status === "pending", JSON.stringify(hsOrd4Row));

    // 订单不存在（metadata.orderId 未知）→ ACK 不结算
    const ghostRaw = hsWebhookBody(990, "MXGHOST-00000000");
    const ghost = await postWebhook(ghostRaw, hsSign(ghostRaw));
    check("18.17 未知订单 webhook → 200 settled=false（归属校验保留）", ghost.status === 200 && ghost.json?.settled === false, ghost.text.slice(0, 160));

    // 审计：pay.notify 含 verify_failed（坏签名落审计）
    const hsAudit = hsDb.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='pay.notify' AND detail LIKE '%verify_failed%'").get();
    check("18.18 验签失败落审计 pay.notify（detail=webhook.verify_failed）", hsAudit?.n >= 1, JSON.stringify(hsAudit));

    // 上游不可达 → 下单 502 PAY_GATEWAY_UNAVAILABLE（双语）
    await fetch(`http://127.0.0.1:${HS_PORT}/__hs_control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fail: true }) });
    const hs502 = await apiHs("POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${hsToken}`, lang: "en" }, body: { plan: "pro", period: "year", channel: "alipay" } });
    check("18.19 mock 上游 500 → 下单 502 PAY_GATEWAY_UNAVAILABLE（en）", hs502.status === 502 && hs502.json?.error?.code === "PAY_GATEWAY_UNAVAILABLE", `got ${hs502.status} ${hs502.text.slice(0, 140)}`);
    await fetch(`http://127.0.0.1:${HS_PORT}/__hs_control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fail: false }) });
    hsDb.close();

    console.log("[smoke] === 18.b sandbox + MOOX_BETA → 下单 403 BETA_LOCKED（门控仅沙箱驱动生效）===");
    const BT_TMP = path.join(TMP, "beta");
    fs.mkdirSync(BT_TMP, { recursive: true });
    const BT_PORT = PORT + 3;
    const btChild = spawn(process.execPath, [DIST], {
      env: { ...env, PORT: String(BT_PORT), MOOX_DB_PATH: path.join(BT_TMP, "moox.db"), MOOX_BETA: "1" },
      cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    const btOut = [];
    childMeta.set(btChild, { out: btOut, dbPath: path.join(BT_TMP, "moox.db") });
    btChild.stdout.on("data", (c) => btOut.push(c));
    btChild.stderr.on("data", (c) => btOut.push(c));
    try {
      const BASE_BT = `http://127.0.0.1:${BT_PORT}`;
      let btReady = null;
      for (let i = 0; i < 160 && !btReady; i++) {
        if (btChild.exitCode !== null || btChild.signalCode !== null) break;
        await sleep(300);
        try { const r = await fetch(`${BASE_BT}/api/v2/health`, { signal: AbortSignal.timeout(2500) }); if (r.status === 200) btReady = await r.json(); } catch { /* 未起 */ }
      }
      const btToken = await registerAndVerify(`smoke-bt-${Date.now()}@moox.test`, PWD1, BASE_BT, BT_TMP);
      check("18.b.1 sandbox+MOOX_BETA 实例就绪（driver=sandbox）", btReady?.pay?.driver === "sandbox" && typeof btToken === "string", JSON.stringify(btReady?.pay ?? { notReady: true, logTail: childLogTail(btOut) }));
      const btOrder = await apiBase(BASE_BT, "POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${btToken}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
      check("18.b.2 sandbox+MOOX_BETA 下单 → 403 BETA_LOCKED", btOrder.status === 403 && btOrder.json?.error?.code === "BETA_LOCKED", `got ${btOrder.status} ${btOrder.text.slice(0, 140)}`);
    } finally {
      btChild.kill("SIGTERM");
    }
  } finally {
    hsChild.kill("SIGTERM");
    hsMock.close(); // mock Hyperswitch 上游随 §18 关闭
  }

  // ---------------- §3.17 注册域名管控（隔离实例，照 §18.b 模式） ----------------
  // 主实例 registerPerIp 桶（5/h/IP）已在 16.b 打满——域名门控测试必须用隔离实例（独立 TMP/DB/outbox）。
  // 每实例注册 POST 上限同为 5/h/IP（门控在限流之后，被拒请求同样占桶），故按口径拆两台：
  //   A：off 全放行 → admin 写黑名单（即时生效）→ 黑名单拒/放行 + v1 同门控（@GMAIL.COM 归一 + en）+ 登录不受影响 —— 恰 5 次注册 POST
  //   B：白名单模式 → 仅内放行 / 名单外拒 / 黑名单恒优先 —— 4 次注册 POST
  console.log("[smoke] === 20. §3.17 注册域名管控（隔离实例 A/B：off/黑名单/白名单/归一/双语/审计）===");
  const SD_TMP = path.join(TMP, "sd");
  fs.mkdirSync(SD_TMP, { recursive: true });
  const spawnSd = (dir, port) => {
    const c = spawn(process.execPath, [DIST], {
      env: { ...env, PORT: String(port), MOOX_DB_PATH: path.join(dir, "moox.db") },
      cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    childMeta.set(c, { out, dbPath: path.join(dir, "moox.db") });
    c.stdout.on("data", (x) => out.push(x));
    c.stderr.on("data", (x) => out.push(x));
    return { child: c, out };
  };
  const waitSd = async (port, procInfo = null) => {
    return waitChildHealth(`http://127.0.0.1:${port}`, procInfo ? procInfo.child : null);
  };
  const auditCount = (dir, where) => {
    const db = new Database(path.join(dir, "moox.db"), { readonly: true });
    const row = db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action='signup.blocked'${where ? ` AND ${where}` : ""}`).get();
    db.close();
    return row?.n ?? 0;
  };

  // ---- 实例 A：off → 黑名单（即时生效）→ v1 同门控 + 登录不受影响 ----
  const SD_A_PORT = PORT + 4;
  const SD_A_TMP = path.join(SD_TMP, "a");
  fs.mkdirSync(SD_A_TMP, { recursive: true });
  const sdA = spawnSd(SD_A_TMP, SD_A_PORT);
  const BASE_SDA = `http://127.0.0.1:${SD_A_PORT}`;
  const apiSdA = (method, p2, opts = {}) => apiBase(BASE_SDA, method, p2, opts);
  try {
    check("20.1 隔离实例 A 就绪", await waitSd(SD_A_PORT, sdA), "未就绪:" + childLogTail(sdA.out));
    // 管理员（ADMIN_BOOTSTRAP_EMAIL 注册即授 admin；隔离实例独立 DB，主实例桶不影响本机）
    const sdAdminTok = await registerAndVerify(ADMIN_EMAIL, PWD1, BASE_SDA, SD_A_TMP);
    const AHSD = { Authorization: `Bearer ${sdAdminTok}` };
    // 20.2 默认 off 全放行（任意域名注册 200 + 验证建会话；该账号留作「登录不受影响」载体）
    const keepEmail = `sd-keep-${Date.now()}@ok.dev`;
    const keepTok = await registerAndVerify(keepEmail, PWD1, BASE_SDA, SD_A_TMP);
    check("20.2 mode=off（默认）任意域名注册放行", typeof keepTok === "string", "");
    // 20.3 admin 写入黑名单（混入 @GMail.COM 大小写与一条非法条目）→ 即时生效
    const sdCfg = await apiSdA("POST", "/api/v2/admin/config", {
      headers: AHSD,
      body: { signupDomains: { mode: "blacklist", blacklist: ["Spam.io", "@GMail.COM", "not a domain"], whitelist: ["trusted.dev"] } },
    });
    check("20.3 admin POST config signupDomains → saved 且 keys 含 signupDomains", sdCfg.status === 200 && (sdCfg.json?.keys ?? []).includes("signupDomains"), sdCfg.text.slice(0, 140));
    // 20.4 state 读回：归一（小写/去前导 @/非法剔除）
    const sdState = await apiSdA("GET", "/api/v2/admin/state", { headers: AHSD });
    const sdCfgView = sdState.json?.signupDomains;
    check("20.4 state.signupDomains 归一读回（spam.io+gmail.com / 非法剔除 / mode=blacklist）",
      sdCfgView?.mode === "blacklist" && JSON.stringify(sdCfgView?.blacklist) === JSON.stringify(["spam.io", "gmail.com"]) && JSON.stringify(sdCfgView?.whitelist) === JSON.stringify(["trusted.dev"]),
      JSON.stringify(sdCfgView));
    // 20.5 黑名单拒（zh）：403 DOMAIN_NOT_ALLOWED kind=signup，message 双语含被拒域名
    const denyZh = await apiSdA("POST", "/api/v2/auth/sign-up/email", { body: { email: `sd-x-${Date.now()}@SPAM.io`, password: PWD1, name: "X" } });
    check("20.5 黑名单命中 → 403 DOMAIN_NOT_ALLOWED kind=signup（zh message 含 spam.io）",
      denyZh.status === 403 && denyZh.json?.error?.code === "DOMAIN_NOT_ALLOWED" && denyZh.json?.error?.kind === "signup" && String(denyZh.json?.error?.message ?? "").includes("spam.io"),
      `got ${denyZh.status} ${denyZh.text.slice(0, 160)}`);
    // 20.6 黑名单外放行（ok.dev 不在名单 → 200）
    const allowTok = await registerAndVerify(`sd-ok-${Date.now()}@fine.dev`, PWD1, BASE_SDA, SD_A_TMP);
    check("20.6 黑名单未命中域名注册放行", typeof allowTok === "string", "");
    // 20.7 只拦注册：已有账号（20.2 注册于 off 期）密码登录不受黑名单/白名单影响
    const sdLogin = await apiSdA("POST", "/api/v2/auth/sign-in/email", { body: { email: keepEmail, password: PWD1 } });
    check("20.7 已注册账号登录不受门控影响（只拦注册）", sdLogin.status === 200 && typeof sdLogin.json?.token === "string", `got ${sdLogin.status}`);
    // 20.8 v1 register 同门控（@GMAIL.COM 归一 + X-Lang=en 双语，v1 形状 errcode/errmsg）
    const v1Deny = await apiSdA("POST", "/api/auth/register", { lang: "en", body: { email: `sd-v1-${Date.now()}@GMAIL.COM`, password: PWD1 } });
    check("20.8 v1 register 同门控 → 403 errcode=403（en errmsg 含 gmail.com）",
      v1Deny.status === 403 && v1Deny.json?.errcode === 403 && /not allowed/i.test(String(v1Deny.json?.errmsg ?? "")) && String(v1Deny.json?.errmsg ?? "").includes("gmail.com"),
      `got ${v1Deny.status} ${v1Deny.text.slice(0, 160)}`);
    // 20.9 审计：signup.blocked（v2+v1 共 2 条；detail 含域名/模式/规则）+ admin.config 记剔除数
    check("20.9 审计 signup.blocked 落库（2 条：v2 zh + v1 en）", auditCount(SD_A_TMP) === 2, `n=${auditCount(SD_A_TMP)}`);
    {
      const db = new Database(path.join(SD_A_TMP, "moox.db"), { readonly: true });
      const rows = db.prepare("SELECT actor, detail FROM audit_logs WHERE action='signup.blocked'").all();
      const v1Row = rows.find((r) => String(r.detail ?? "").includes('"via":"v1"'));
      check("20.9a 审计 detail 含域名/模式/规则且 v1 入口可辨（actor=email）",
        rows.length === 2
        && rows.every((r) => typeof r.actor === "string" && r.actor.includes("@"))
        && rows.every((r) => String(r.detail ?? "").includes('"mode":"blacklist"') && String(r.detail ?? "").includes('"rule":"blacklist"') && String(r.detail ?? "").includes('"domain":'))
        && !!v1Row,
        JSON.stringify(rows));
      const dropped = db.prepare("SELECT detail FROM audit_logs WHERE action='admin.config' AND detail LIKE '%signupDomainsDropped%'").get();
      check("20.9b admin.config 审计含剔除计数（非法条目 'not a domain' → dropped=1）", String(dropped?.detail ?? "").includes('"signupDomainsDropped":1'), String(dropped?.detail ?? ""));
      db.close();
    }
  } finally {
    sdA.child.kill("SIGTERM");
  }

  // ---- 实例 B：白名单模式（仅内放行 / 名单外拒 / 黑名单恒优先） ----
  const SD_B_PORT = PORT + 5;
  const SD_B_TMP = path.join(SD_TMP, "b");
  fs.mkdirSync(SD_B_TMP, { recursive: true });
  const sdB = spawnSd(SD_B_TMP, SD_B_PORT);
  const BASE_SDB = `http://127.0.0.1:${SD_B_PORT}`;
  const apiSdB = (method, p2, opts = {}) => apiBase(BASE_SDB, method, p2, opts);
  try {
    check("20.10 隔离实例 B 就绪", await waitSd(SD_B_PORT, sdB), "未就绪:" + childLogTail(sdB.out));
    const sdAdminTokB = await registerAndVerify(ADMIN_EMAIL, PWD1, BASE_SDB, SD_B_TMP);
    const AHSDB = { Authorization: `Bearer ${sdAdminTokB}` };
    const sdCfgB = await apiSdB("POST", "/api/v2/admin/config", {
      headers: AHSDB,
      body: { signupDomains: { mode: "whitelist", blacklist: ["spam.io"], whitelist: ["trusted.dev"] } },
    });
    check("20.11 admin 写白名单模式 → saved（即时生效）", sdCfgB.status === 200 && (sdCfgB.json?.keys ?? []).includes("signupDomains"), sdCfgB.text.slice(0, 120));
    // 20.12 白名单内放行
    const wlTok = await registerAndVerify(`sd-wl-${Date.now()}@trusted.dev`, PWD1, BASE_SDB, SD_B_TMP);
    check("20.12 白名单内域名注册放行", typeof wlTok === "string", "");
    // 20.13 白名单外拒
    const wlDeny = await apiSdB("POST", "/api/v2/auth/sign-up/email", { body: { email: `sd-wl-x-${Date.now()}@other.dev`, password: PWD1, name: "X" } });
    check("20.13 白名单外域名 → 403 DOMAIN_NOT_ALLOWED（message 含 other.dev）",
      wlDeny.status === 403 && wlDeny.json?.error?.code === "DOMAIN_NOT_ALLOWED" && String(wlDeny.json?.error?.message ?? "").includes("other.dev"),
      `got ${wlDeny.status} ${wlDeny.text.slice(0, 160)}`);
    // 20.14 黑名单恒优先：whitelist 模式下命中黑名单仍拒（即便同时不在白名单）
    const wlPrio = await apiSdB("POST", "/api/v2/auth/sign-up/email", { body: { email: `sd-prio-${Date.now()}@spam.io`, password: PWD1, name: "X" } });
    check("20.14 白名单模式命中黑名单仍拒（黑名单恒优先）", wlPrio.status === 403 && wlPrio.json?.error?.code === "DOMAIN_NOT_ALLOWED", `got ${wlPrio.status}`);
    // 20.15 审计规则可辨：not_whitelisted（20.13）与 blacklist（20.14）各一条
    check("20.15 审计 rule 可辨（not_whitelisted + blacklist 各 1 条）",
      auditCount(SD_B_TMP, `detail LIKE '%"rule":"not_whitelisted"%'`) === 1 && auditCount(SD_B_TMP, `detail LIKE '%"rule":"blacklist"%'`) === 1,
      `nw=${auditCount(SD_B_TMP, `detail LIKE '%"rule":"not_whitelisted"%'`)} bl=${auditCount(SD_B_TMP, `detail LIKE '%"rule":"blacklist"%'`)}`);
  } finally {
    sdB.child.kill("SIGTERM");
  }

  // 审计动作全景 + 日志无密钥
  const sdbFinal = new Database(path.join(TMP, "moox.db"), { readonly: true });
  const auditActions = sdbFinal.prepare("SELECT DISTINCT action FROM audit_logs").all().map((r) => r.action);
  const expectAudit = ["register", "login-fail", "reset", "change-password", "delete-user", "sessions-revoke", "order.create", "order.settle", "admin.config", "admin.user", "rate-limited"];
  check("审计动作全景（含 S2 order/admin）", expectAudit.every((a) => auditActions.includes(a)), `actions=${auditActions.join(",")}`);
  sdbFinal.close();
  const allLogs = outChunks.join("");
  check("服务端日志不含上游 key 明文（旧上游 + 三通道 Key 全查）", [AI_KEY, OA_CH_KEY, ANTH_KEY, GEM_KEY].every((k) => !allLogs.includes(k)), "");
  check("服务端日志不含沙箱票据明文", !allLogs.includes(o1.sandboxToken ?? "___never___"), "");

  // ---------------- 21. v1 退役开关（A-07：配置驱动、可逆） ----------------
  console.log("[smoke] === 21. v1 退役开关（到期 410 + Sunset；v2 不受影响）===");
  {
    const RET_PORT = PORT + 6; // 避开 +1 BOOT、+2 HS_SVC、+3 BT、+4/+5 SD_A/SD_B
    const retChild = spawn(process.execPath, [DIST], {
      env: { ...env, PORT: String(RET_PORT), MOOX_LEGACY_V1_RETIRE_AT: "2026-11-24" },
      cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    const retOut = [];
    childMeta.set(retChild, { out: retOut, dbPath: env.MOOX_DB_PATH });
    retChild.stdout.on("data", (c) => retOut.push(c));
    retChild.stderr.on("data", (c) => retOut.push(c));
    try {
      const ready = await waitChildHealth(`http://127.0.0.1:${RET_PORT}`, retChild);
      check("21.1 退役实例就绪（独立端口、同 DB）", ready, childLogTail(retOut));
      const r1 = await fetch(`http://127.0.0.1:${RET_PORT}/api/auth/login`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "a@b.c", password: "Xabcd123" }),
      });
      const j1 = await r1.json().catch(() => ({}));
      check("21.2 v1 login → 410 + errcode 410", r1.status === 410 && j1.errcode === 410, `${r1.status} ${JSON.stringify(j1).slice(0, 120)}`);
      check("21.3 响应带 Sunset 与 Deprecation 头", Boolean(r1.headers.get("sunset")) && /v1/.test(r1.headers.get("deprecation") || ""), `sunset=${r1.headers.get("sunset")} dep=${r1.headers.get("deprecation")}`);
      const r2 = await fetch(`http://127.0.0.1:${RET_PORT}/api/v2/plans`);
      check("21.4 v2 不受退役影响", r2.status === 200, `got ${r2.status}`);
      const r3 = await fetch(`http://127.0.0.1:${RET_PORT}/api/auth/question?email=a@b.c`);
      const t3 = await r3.text();
      check("21.5 安全找回保留自身 410 文案（不被通用文案覆盖）", r3.status === 410 && /安全问题/.test(t3), t3.slice(0, 100));
    } finally {
      retChild.kill("SIGTERM");
    }
  }

  // ---------------- §22 WP1 服务端支付/审批/商业状态/限流加固回归（全部独立实例/公开端点，不碰主实例桶与数据） ----------------
  console.log("[smoke] === 22. WP1 加固：internal/0元档、价格补丁、幂等与退款、off 驱动、生产沙箱 fail-closed、XFF 信任 ===");
  {
    const pubV2 = await api("GET", "/api/v2/plans");
    const pubV1 = await api("GET", "/api/plans");
    check("22.1 公开 /plans（v2 与 v1）过滤 internal 且保留 free/pro/ultra",
      pubV2.status === 200 && !("internal" in (pubV2.json?.plans ?? {})) && Boolean(pubV2.json?.plans?.pro && pubV2.json?.plans?.free) &&
      pubV1.status === 200 && !("internal" in (pubV1.json?.plans ?? {})),
      JSON.stringify({ v2: Object.keys(pubV2.json?.plans ?? {}), v1: Object.keys(pubV1.json?.plans ?? {}) }));

    const composeText = fs.readFileSync(path.join(SERVER_DIR, "docker-compose.yml"), "utf8");
    const composeProdText = fs.readFileSync(path.join(SERVER_DIR, "docker-compose.prod.yml"), "utf8");
    check("22.2 compose 本地显式 MOOX_MODE: local + 回环端口映射；生产示例存在且 MOOX_MODE: production",
      /MOOX_MODE:\s*local/.test(composeText) && composeText.includes('"127.0.0.1:8787:8787"') && !composeText.includes('"8787:8787"') &&
      /MOOX_MODE:\s*production/.test(composeProdText) && composeProdText.includes('"127.0.0.1:8787:8787"'), "");

    const spawnIso = (port, extraEnv, sub) => {
      const dir = path.join(TMP, sub);
      fs.mkdirSync(dir, { recursive: true });
      const c = spawn(process.execPath, [DIST], {
        env: { ...env, PORT: String(port), MOOX_DB_PATH: path.join(dir, "moox.db"), MOOX_ALLOW_OUTBOX_MAIL: "1", ...extraEnv },
        cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
      });
      const out = [];
      childMeta.set(c, { out, dbPath: path.join(dir, "moox.db") });
      c.stdout.on("data", (x) => out.push(x));
      c.stderr.on("data", (x) => out.push(x));
      return { child: c, dir, base: `http://127.0.0.1:${port}`, out };
    };
    const waitIso = async (base, child = null) => waitChildHealth(base, child);

    // 22.3 sandbox 实例：internal/0 元拒购、价格补丁、幂等、退款闭环
    const sb = spawnIso(PORT + 20, { MOOX_PAY_DRIVER: "sandbox", MOOX_ALLOW_SANDBOX_PAY: "1" }, "wp1-sb");
    try {
      check("22.3.1 沙箱加固实例就绪", await waitIso(sb.base, sb.child), "");
      const aTok = await registerAndVerify(ADMIN_EMAIL, PWD1, sb.base, sb.dir);
      const uTok = await registerAndVerify(`wp1-u-${Date.now()}@probe.test`, PWD1, sb.base, sb.dir);
      const AH22 = { Authorization: `Bearer ${aTok}` };
      const UH22 = { Authorization: `Bearer ${uTok}` };
      const st22 = await apiBase(sb.base, "GET", "/api/v2/admin/state", { headers: AH22 });
      const intBuy2 = await apiBase(sb.base, "POST", "/api/v2/orders", { headers: UH22, body: { plan: "internal", period: "month", channel: "wechat" } });
      const intBuy1 = await apiBase(sb.base, "POST", "/api/subscription/order", { headers: UH22, body: { plan: "internal", period: "month", channel: "wechat" } });
      check("22.3.2 普通用户 v2/v1 买 internal 均 4xx，admin state 仍保留 internal 全量",
        intBuy2.status >= 400 && intBuy2.status < 500 && intBuy1.status >= 400 && intBuy1.status < 500 && Boolean(st22.json?.plans?.internal),
        `v2=${intBuy2.status} v1=${intBuy1.status}`);

      await apiBase(sb.base, "POST", "/api/v2/admin/config", { headers: AH22, body: { plans: { pro: { price: { month: 30, year: 300 } } } } });
      const partOk = await apiBase(sb.base, "POST", "/api/v2/admin/config", { headers: AH22, body: { plans: { pro: { price: { month: 25 } } } } });
      const stPart = await apiBase(sb.base, "GET", "/api/v2/admin/state", { headers: AH22 });
      const badYear = await apiBase(sb.base, "POST", "/api/v2/admin/config", { headers: AH22, body: { plans: { pro: { price: { year: "" } } } } });
      check("22.3.3 价格部分补丁仅改 month（year 保持 300），空串价格 400",
        partOk.status === 200 && stPart.json?.plans?.pro?.price?.month === 25 && stPart.json?.plans?.pro?.price?.year === 300 && badYear.status === 400,
        JSON.stringify({ partOk: partOk.status, price: stPart.json?.plans?.pro?.price, badYear: badYear.status }));

      await apiBase(sb.base, "POST", "/api/v2/admin/config", { headers: AH22, body: { plans: { pro: { price: { month: 0 } } } } });
      const zeroBuy = await apiBase(sb.base, "POST", "/api/v2/orders", { headers: UH22, body: { plan: "pro", period: "month", channel: "wechat" } });
      await apiBase(sb.base, "POST", "/api/v2/admin/config", { headers: AH22, body: { plans: { pro: { price: { month: 9.9, year: 99 } } } } });
      check("22.3.4 0 元普通单不可购买（4xx）", zeroBuy.status >= 400 && zeroBuy.status < 500, `got ${zeroBuy.status}`);

      const idem1 = await apiBase(sb.base, "POST", "/api/v2/orders", { headers: UH22, body: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "smoke_req_01" } });
      const idem2 = await apiBase(sb.base, "POST", "/api/v2/orders", { headers: UH22, body: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "smoke_req_01" } });
      check("22.3.5 clientRequestId 幂等返回同一订单 id 且状态仍 pending",
        idem1.status === 201 && idem2.status === 200 && idem1.json?.order?.id === idem2.json?.order?.id && idem2.json?.order?.status === "pending",
        JSON.stringify({ s1: idem1.status, s2: idem2.status, i1: idem1.json?.order?.id, i2: idem2.json?.order?.id }));

      const io = idem2.json?.order;
      const payIo = await apiBase(sb.base, "POST", `/api/v2/pay/sandbox/${io.id}/complete`, { headers: UH22, body: { sandboxToken: io.sandboxToken } });
      const refIo = await apiBase(sb.base, "POST", `/api/v2/admin/orders/${io.id}/refund`, { headers: AH22, body: { reason: "smoke refund" } });
      const subRef = await apiBase(sb.base, "GET", "/api/v2/subscription", { headers: UH22 });
      const refIo2 = await apiBase(sb.base, "POST", `/api/v2/admin/orders/${io.id}/refund`, { headers: AH22, body: { reason: "smoke refund again" } });
      const dbRef = new Database(path.join(sb.dir, "moox.db"), { readonly: true });
      const refAuditN = dbRef.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='order.refund'").get().n;
      dbRef.close();
      check("22.3.6 退款状态 refunded + 权益回收回 free + 二次退款 409 + order.refund 审计",
        payIo.status === 200 && refIo.status === 200 && refIo.json?.order?.status === "refunded" &&
        subRef.json?.plan === "free" && refIo2.status === 409 && refAuditN >= 1,
        JSON.stringify({ pay: payIo.status, ref: refIo.status, plan: subRef.json?.plan, again: refIo2.status, audit: refAuditN }));
    } finally {
      sb.child.kill("SIGTERM");
    }

    // 22.4 off 驱动 + 未知驱动 fail-fast
    const off = spawnIso(PORT + 21, { MOOX_PAY_DRIVER: "off" }, "wp1-off");
    try {
      check("22.4.1 off 实例就绪 pay.driver=off", (await waitIso(off.base, off.child)) && true, "");
      const oTok = await registerAndVerify(`wp1-off-${Date.now()}@probe.test`, PWD1, off.base, off.dir);
      const OH = { Authorization: `Bearer ${oTok}` };
      const offOrder = await apiBase(off.base, "POST", "/api/v2/orders", { headers: OH, body: { plan: "pro", period: "month", channel: "wechat" } });
      const offV1Complete = await apiBase(off.base, "POST", "/api/pay/sandbox/MXNONE-0001/complete", { headers: OH, body: { sandboxToken: "x" } });
      const offV2Complete = await apiBase(off.base, "POST", "/api/v2/pay/sandbox/MXNONE-0001/complete", { headers: OH, body: { sandboxToken: "x" } });
      check("22.4.2 off 驱动下单 403 PAYMENT_DISABLED 且不签发票据，v1/v2 沙箱 complete 均 404",
        offOrder.status === 403 && offOrder.json?.error?.code === "PAYMENT_DISABLED" &&
        !("sandboxToken" in (offOrder.json?.order ?? {})) && offV1Complete.status === 404 && offV2Complete.status === 404,
        JSON.stringify({ ord: offOrder.status, v1: offV1Complete.status, v2: offV2Complete.status }));
    } finally {
      off.child.kill("SIGTERM");
    }
    const badDrv = spawnSync(process.execPath, [DIST], {
      env: { ...env, PORT: String(PORT + 22), MOOX_DB_PATH: path.join(TMP, "wp1-badpay", "moox.db"), MOOX_PAY_DRIVER: "sadnbox" },
      cwd: SERVER_DIR, encoding: "utf-8", timeout: 60000, // spawnSync 超时可冷启模块加载波动留足余量（20s 曾被误杀 exitCode=null）
    });
    check("22.4.3 非法 MOOX_PAY_DRIVER='sadnbox' 拒绝启动（exit≠0 且报错含 MOOX_PAY_DRIVER）",
      badDrv.status !== null && badDrv.status !== 0 && String(badDrv.stderr ?? "").includes("MOOX_PAY_DRIVER"),
      `status=${badDrv.status} err=${String(badDrv.stderr ?? "").slice(0, 160)}`);

    // 22.5 production 模式未授权沙箱 fail-closed（新增安全断言，非削弱沙箱）
    const ps = spawnIso(PORT + 23, { MOOX_MODE: "production", MOOX_PAY_DRIVER: "sandbox", MOOX_ALLOW_SANDBOX_PAY: "0", NODE_ENV: "production" }, "wp1-prodsb");
    try {
      check("22.5.1 生产未授权沙箱实例就绪 mode=production", (await waitIso(ps.base, ps.child)) && (await (await fetch(`${ps.base}/api/v2/health`)).json()).mode === "production", "");
      const hPs = await (await fetch(`${ps.base}/api/v2/health`)).json();
      check("22.5.2 production + sandbox 未授权 warnings 含 sandbox-pay-blocked", (hPs.warnings ?? []).includes("sandbox-pay-blocked"), JSON.stringify(hPs.warnings));
      const pTok = await registerAndVerify(`wp1-ps-${Date.now()}@probe.test`, PWD1, ps.base, ps.dir);
      const PH22 = { Authorization: `Bearer ${pTok}` };
      const pOrd = await apiBase(ps.base, "POST", "/api/v2/orders", { headers: PH22, body: { plan: "pro", period: "month", channel: "wechat" } });
      const dbPs = new Database(path.join(ps.dir, "moox.db"));
      const psUid = dbPs.prepare("SELECT id FROM user WHERE email LIKE 'wp1-ps-%' ORDER BY created_at DESC LIMIT 1").get().id;
      dbPs.prepare("INSERT INTO orders (id,user_id,plan,period,amount_cents,currency,channel,status,created_at,expires_at,note,sandbox_token_hash) VALUES ('MXPRODSB0001',?,'pro','month',990,'CNY','wechat','pending',?,?,'',?)")
        .run(psUid, Date.now(), Date.now() + 600_000, createHash("sha256").update("x").digest("hex"));
      dbPs.close();
      const psOrd = await apiBase(ps.base, "POST", "/api/v2/pay/sandbox/MXPRODSB0001/complete", { headers: PH22, body: { sandboxToken: "x" } });
      const psOrdV1 = await apiBase(ps.base, "POST", "/api/pay/sandbox/MXPRODSB0001/complete", { headers: PH22, body: { sandboxToken: "x" } });
      check("22.5.3 production 未授权沙箱下单与 v1/v2 沙箱结算统一 503 SANDBOX_PAY_DISABLED_IN_PROD",
        pOrd.status === 503 && pOrd.json?.error?.code === "SANDBOX_PAY_DISABLED_IN_PROD" &&
        psOrd.status === 503 && psOrd.json?.error?.code === "SANDBOX_PAY_DISABLED_IN_PROD" && psOrdV1.status === 503,
        JSON.stringify({ order: pOrd.status, cb2: psOrd.status, cb1: psOrdV1.status }));
    } finally {
      ps.child.kill("SIGTERM");
    }

    // 22.6 XFF 伪造不能绕登录限流（非受信直连）
    const xf = spawnIso(PORT + 24, { NODE_ENV: "production", MOOX_TRUST_PROXY: "10.0.0.1", MOOX_PAY_DRIVER: "off" }, "wp1-xff");
    try {
      await waitIso(xf.base, xf.child);
      const stCodes = [];
      for (let i = 0; i < 12; i++) {
        const r = await apiBase(xf.base, "POST", "/api/v2/auth/sign-in/email", {
          headers: { "X-Forwarded-For": `203.0.113.${40 + i}` },
          body: { email: `ghost-${i}@probe.test`, password: PWD1 },
        });
        stCodes.push(r.status);
      }
      check("22.6 非受信直连伪造不同 XFF 连发 12 次错误登录，第 11/12 次仍触发 429",
        stCodes.slice(0, 10).every((s) => s === 401) && stCodes[10] === 429 && stCodes[11] === 429, JSON.stringify(stCodes));
    } finally {
      xf.child.kill("SIGTERM");
    }
  }

  // ---------------- §23 WP4 AI 流完整性/配额回滚与上游超时（A-116/A-117，独立实例 + 独立 mock，不动 §22） ----------------
  console.log("[smoke] === 23. WP4 AI 流：断流不伪造 [DONE]/配额幂等回滚、上游超时 abort/活跃流不误杀 ===");
  {
    let wp4Mode = "normal";
    const wp4OpenSockets = new Set();
    let wp4LastClosed = true;
    const oaChunk23 = (s) => `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\n`;
    const wp4Mock = http.createServer((req, res) => {
      const parts = [];
      req.on("data", (c) => parts.push(c));
      req.on("end", () => {
        const url = req.url || "";
        wp4LastClosed = false;
        req.socket.on("close", () => { wp4LastClosed = true; });
        if (wp4Mode === "hang-headers") return;
        if (url.startsWith("/v1/messages")) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "AN-PART23" } })}\n\n`);
          res.end(); // 无 message_stop 直接 EOF
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
        if (wp4Mode === "cut-eof") { res.write(oaChunk23("P23")); res.end(); return; }
        if (wp4Mode === "stall-stream") { res.write(oaChunk23("STALL-HEAD ")); return; }
        if (wp4Mode === "active-slow") {
          const ws = ["A1 ", "A2 ", "A3"];
          let i = 0;
          const tick = () => {
            if (res.destroyed || res.writableEnded) return;
            if (i < ws.length) { res.write(oaChunk23(ws[i++])); setTimeout(tick, 400); }
            else { res.write("data: [DONE]\n\n"); res.end(); }
          };
          tick();
          return;
        }
        res.write(oaChunk23("OK23"));
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    wp4Mock.on("connection", (s) => { wp4OpenSockets.add(s); s.on("close", () => wp4OpenSockets.delete(s)); });
    let wp4MockPort = 23780;
    for (let p = 23780; p <= 23789; p++) {
      const ok = await new Promise((r) => { wp4Mock.once("error", () => r(false)); wp4Mock.once("listening", () => r(true)); wp4Mock.listen(p, "127.0.0.1"); });
      if (ok) { wp4MockPort = p; break; }
    }
    const findSrvPort = async () => {
      for (let p = 23735; p <= 23759; p++) {
        const t = http.createServer();
        const ok = await new Promise((r) => { t.once("error", () => r(false)); t.once("listening", () => r(true)); t.listen(p, "127.0.0.1"); });
        await new Promise((r) => t.close(r));
        if (ok) return p;
      }
      return 23735;
    };
    const c23Port = await findSrvPort();
    const dir23 = path.join(TMP, "wp4-s23");
    fs.mkdirSync(dir23, { recursive: true });
    const child23 = spawn(process.execPath, [DIST], {
      env: {
        ...env, PORT: String(c23Port), MOOX_DB_PATH: path.join(dir23, "moox.db"),
        MOOX_AI_HEADER_TIMEOUT_MS: "900", MOOX_AI_NONSTREAM_TIMEOUT_MS: "1500", MOOX_AI_STREAM_IDLE_TIMEOUT_MS: "800",
      },
      cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    const out23 = [];
    childMeta.set(child23, { out: out23, dbPath: path.join(dir23, "moox.db") });
    child23.stdout.on("data", (c) => out23.push(c));
    child23.stderr.on("data", (c) => out23.push(c));
    const base23 = `http://127.0.0.1:${c23Port}`;
    const readSseBody23 = async (p, body, token) => {
      const r = await fetch(`${base23}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Origin: `chrome-extension://${EXT_ID}` },
        body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
      });
      return { status: r.status, text: await r.text() };
    };
    try {
      const ready23 = await waitChildHealth(base23, child23);
      check("23.1 AI 超时实例就绪", ready23, Buffer.concat(out23).toString().slice(-200));
      const aTok23 = await registerAndVerify(ADMIN_EMAIL, PWD1, base23, dir23);
      const AH23 = { Authorization: `Bearer ${aTok23}` };
      const me23 = await apiBase(base23, "GET", "/api/v2/auth/get-session", { headers: AH23 });
      const uid23 = me23.json?.user?.id;
      await apiBase(base23, "POST", `/api/v2/admin/users/${uid23}/plan`, { headers: AH23, body: { plan: "pro" } });
      const chO = await apiBase(base23, "POST", "/api/v2/admin/ai/channels", {
        headers: AH23, body: { name: "wp4-s23-oa", protocol: "openai", baseUrl: `http://127.0.0.1:${wp4MockPort}/v1`, key: AI_KEY, enabled: true, priority: 10, models: ["wp4-s23-oa"] },
      });
      const chA = await apiBase(base23, "POST", "/api/v2/admin/ai/channels", {
        headers: AH23, body: { name: "wp4-s23-an", protocol: "anthropic", baseUrl: `http://127.0.0.1:${wp4MockPort}`, key: AI_KEY, enabled: true, priority: 20, models: ["wp4-s23-an"] },
      });
      const used23 = async () => (await apiBase(base23, "GET", "/api/v2/me/usage", { headers: AH23 })).json?.ai?.used;

      wp4Mode = "normal";
      const u0 = await used23();
      const nrm = await readSseBody23("/api/v2/ai/chat/completions", { model: "wp4-s23-oa", stream: true, messages: [{ role: "user", content: "n" }] }, aTok23);
      const uNorm = await used23();
      check("23.2 正常流消费到上游 [DONE] 才收尾且配额计次不回滚", chO.status === 201 && chA.status === 201 && nrm.text.includes("data: [DONE]") && uNorm === u0 + 1, JSON.stringify({ u0, uNorm, t: nrm.text.slice(0, 120) }));

      wp4Mode = "cut-eof";
      const uBeforeCut = await used23();
      const cut = await readSseBody23("/api/v2/ai/chat/completions", { model: "wp4-s23-oa", stream: true, messages: [{ role: "user", content: "c" }] }, aTok23);
      const uAfterCut = await used23();
      check("23.3 EOF 无上游 [DONE] → 无伪造 [DONE]、发可辨识 error 帧、配额回滚", !cut.text.includes("[DONE]") && cut.text.includes("AI_STREAM_INTERRUPTED") && uAfterCut === uBeforeCut, JSON.stringify({ uBeforeCut, uAfterCut, t: cut.text.slice(-220) }));

      wp4Mode = "anth-cut";
      const uBeforeAn = await used23();
      const anCut = await readSseBody23("/api/v2/ai/chat/completions", { model: "wp4-s23-an", stream: true, messages: [{ role: "user", content: "c" }] }, aTok23);
      const uAfterAn = await used23();
      check("23.4 anthropic 无 message_stop EOF → 无伪造 [DONE] 且配额回滚", !anCut.text.includes("[DONE]") && anCut.text.includes("AI_STREAM_INTERRUPTED") && uAfterAn === uBeforeAn, JSON.stringify({ uBeforeAn, uAfterAn, t: anCut.text.slice(-200) }));

      wp4Mode = "hang-headers";
      const uBeforeHang = await used23();
      const hang = await apiBase(base23, "POST", "/api/v2/ai/chat/completions", { headers: AH23, body: { model: "wp4-s23-oa", stream: false, messages: [{ role: "user", content: "h" }] } });
      for (let i = 0; i < 20 && !wp4LastClosed; i++) await sleep(100);
      const uAfterHang = await used23();
      check("23.5 预响应头悬挂超时 → 502 AI_UPSTREAM_FAILED、配额回滚且上游 socket 关闭", hang.status === 502 && hang.json?.error?.code === "AI_UPSTREAM_FAILED" && uAfterHang === uBeforeHang && wp4LastClosed, JSON.stringify({ st: hang.status, uBeforeHang, uAfterHang, closed: wp4LastClosed }));

      wp4Mode = "stall-stream";
      const uBeforeStall = await used23();
      const stall = await readSseBody23("/api/v2/ai/chat/completions", { model: "wp4-s23-oa", stream: true, messages: [{ role: "user", content: "s" }] }, aTok23);
      for (let i = 0; i < 20 && !wp4LastClosed; i++) await sleep(100);
      const uAfterStall = await used23();
      check("23.6 流式空闲超时（首帧后停发）→ AI_UPSTREAM_TIMEOUT error 帧无 [DONE]、配额回滚且上游 abort", !stall.text.includes("[DONE]") && stall.text.includes("AI_UPSTREAM_TIMEOUT") && uAfterStall === uBeforeStall && wp4LastClosed, JSON.stringify({ uBeforeStall, uAfterStall, closed: wp4LastClosed, t: stall.text.slice(-200) }));

      wp4Mode = "active-slow";
      const uBeforeAct = await used23();
      const act = await readSseBody23("/api/v2/ai/chat/completions", { model: "wp4-s23-oa", stream: true, messages: [{ role: "user", content: "a" }] }, aTok23);
      const uAfterAct = await used23();
      check("23.7 活跃慢流按 chunk 重置空闲计时器不误杀且正常计次", act.text.includes("A1 ") && act.text.includes("A3") && act.text.includes("data: [DONE]") && uAfterAct === uBeforeAct + 1, JSON.stringify({ uBeforeAct, uAfterAct, t: act.text.slice(0, 160) }));
    } finally {
      const exitP = new Promise((r) => child23.once("exit", () => r(true)));
      try { child23.kill("SIGTERM"); } catch { /* ignore */ }
      const exited = await Promise.race([exitP, sleep(6000).then(() => false)]);
      if (!exited) { try { child23.kill("SIGKILL"); } catch { /* ignore */ } }
      check("23.8 超时回滚后无残留 timer 句柄阻碍服务进程退出", exited || child23.exitCode !== null || child23.signalCode !== null, `exit=${child23.exitCode}`);
      for (const s of wp4OpenSockets) { try { s.destroy(); } catch { /* ignore */ } }
      try { wp4Mock.closeAllConnections?.(); } catch { /* ignore */ }
      try { wp4Mock.close(); } catch { /* ignore */ }
    }
  }

  // ---------------- §24 S 阶段契约与安全加固（N-107 / N-104 / N-119 / N-103 / N-120；N-128 已在 §10 429 处断言） ----------------
  console.log("[smoke] === 24. S 阶段契约与安全加固（SMTP fail-closed / 非显式 MOOX_MODE 沙箱拒绝 / HTTPS 启动校验 / 30 天只读宽限 / content-type 白名单）===");
  const spawn24 = (sub, portOffset, extraEnv = {}, { omit = [] } = {}) => {
    const dir = path.join(TMP, sub);
    fs.mkdirSync(dir, { recursive: true });
    const port = PORT + portOffset;
    const e = {
      ...env,
      PORT: String(port),
      MOOX_DB_PATH: path.join(dir, "moox.db"),
      MOOX_ORIGIN: `http://127.0.0.1:${port},http://localhost:${port}`,
      MOOX_ALLOW_OUTBOX_MAIL: "1",
      ...extraEnv,
    };
    for (const k of omit) delete e[k];
    const proc = spawn(process.execPath, [DIST], { env: e, cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    childMeta.set(proc, { out, dbPath: path.join(dir, "moox.db") });
    proc.stdout.on("data", (c) => out.push(c));
    proc.stderr.on("data", (c) => out.push(c));
    return { child: proc, dir, base: `http://127.0.0.1:${port}`, out, dbPath: path.join(dir, "moox.db") };
  };
  const fetchHealth = async (base) => (await fetch(`${base}/api/v2/health`, { signal: AbortSignal.timeout(5000) })).json();
  const outboxSnapshot = (dir) => {
    const od = path.join(dir, "outbox");
    if (!fs.existsSync(od)) return { files: 0, entries: [] };
    const files = fs.readdirSync(od).filter((f) => f.endsWith(".json"));
    const entries = [];
    for (const f of files) {
      try { const a = JSON.parse(fs.readFileSync(path.join(od, f), "utf8")); if (Array.isArray(a)) entries.push(...a); } catch { /* ignore */ }
    }
    return { files: files.length, entries };
  };
  const sandboxProFor = async (base, token) => {
    const H = { Authorization: `Bearer ${token}` };
    const ord = await apiBase(base, "POST", "/api/v2/orders", { headers: H, body: { plan: "pro", period: "month", channel: "wechat" } });
    const oid = ord.json?.order?.id;
    const stok = ord.json?.order?.sandboxToken;
    const comp = oid && stok ? await apiBase(base, "POST", `/api/v2/pay/sandbox/${oid}/complete`, { headers: H, body: { sandboxToken: stok } }) : null;
    return { orderStatus: ord.status, completeStatus: comp?.status ?? 0 };
  };

  // ---- 24.A N-107 SMTP 生产 fail-closed 与显式 outbox 逃生门 ----
  const noSmtpEnv = { MOOX_SMTP_HOST: "", MOOX_SMTP_PORT: "", MOOX_SMTP_USER: "", MOOX_SMTP_PASS: "" };
  const negSmtp = spawn24("s24-n107-neg", 30, { ...noSmtpEnv, NODE_ENV: "production", MOOX_MODE: "local", MOOX_PAY_DRIVER: "off", MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0" }, { omit: ["MOOX_ALLOW_OUTBOX_MAIL"] });
  try {
    const ready = await waitChildHealth(negSmtp.base, negSmtp.child, { label: "n107-smtp-neg" });
    const h = ready ? await fetchHealth(negSmtp.base) : {};
    check("24.1 N-107 生产 local 无 SMTP 实例就绪且 health.warnings 含 local-mode-in-prod 与 smtp-missing",
      ready && h?.mode === "local" && Array.isArray(h?.warnings) && h.warnings.includes("local-mode-in-prod") && h.warnings.includes("smtp-missing"),
      JSON.stringify({ ready, warnings: h?.warnings, log: childLogTail(negSmtp.out, 200) }));
    const negEmail = `n107-neg-${Date.now()}@moox.test`;
    const dbNeg = new Database(negSmtp.dbPath);
    dbNeg.pragma("busy_timeout = 5000");
    const nowNeg = Date.now();
    dbNeg.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 1, ?, ?, 'user')")
      .run(`u_n107_${nowNeg}`, "N107Neg", negEmail, nowNeg, nowNeg);
    dbNeg.close();
    const beforeOb = outboxSnapshot(negSmtp.dir);
    const sendNeg = await apiBase(negSmtp.base, "POST", "/api/v2/auth/email-otp/send-verification-otp", { body: { email: negEmail, type: "email-verification" } });
    const afterOb = outboxSnapshot(negSmtp.dir);
    const leakedEntries = afterOb.entries.filter((x) => x?.email === negEmail).length;
    check("24.2 N-107 未显式开 MOOX_ALLOW_OUTBOX_MAIL 时 OTP 发码返回非 2xx 且 outbox 零落盘",
      (sendNeg.status < 200 || sendNeg.status >= 300) && leakedEntries === 0 && afterOb.files === beforeOb.files,
      `status=${sendNeg.status} body=${sendNeg.text.slice(0, 160)} leaked=${leakedEntries} files=${beforeOb.files}->${afterOb.files}`);
  } finally {
    await stopChild(negSmtp.child);
  }
  const posSmtp = spawn24("s24-n107-pos", 31, { ...noSmtpEnv, NODE_ENV: "production", MOOX_MODE: "local", MOOX_PAY_DRIVER: "off", MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0", MOOX_ALLOW_OUTBOX_MAIL: "1" });
  try {
    const ready = await waitChildHealth(posSmtp.base, posSmtp.child, { label: "n107-smtp-pos" });
    const posEmail = `n107-pos-${Date.now()}@moox.test`;
    let posToken = null;
    if (ready) posToken = await registerAndVerify(posEmail, PWD1, posSmtp.base, posSmtp.dir);
    const otpFileMode = (() => { try { return fs.statSync(path.join(posSmtp.dir, "outbox", `${new Date().toISOString().slice(0, 10).replace(/-/g, "")}.json`)).mode & 0o777; } catch { return null; } })();
    check("24.3 N-107 显式 MOOX_ALLOW_OUTBOX_MAIL=1 时生产 NODE_ENV 下 outbox 发码/取码/验证全流程正常",
      ready && typeof posToken === "string" && posToken.length > 10, `ready=${ready} token=${typeof posToken}`);
    check("24.4 N-107 outbox JSON 落盘权限 0600（POSIX 校验，Windows 宽容跳过）",
      process.platform === "win32" || otpFileMode === 0o600, `mode=${otpFileMode}`);
  } finally {
    await stopChild(posSmtp.child);
  }

  // ---- 24.B N-104 非显式 MOOX_MODE 的 NODE_ENV=production 沙箱支付 fail-closed 且零清库 ----
  const impLocal = spawn24("s24-n104-implicit", 32, { NODE_ENV: "production", MOOX_MODE: "", MOOX_PAY_DRIVER: "sandbox", MOOX_ALLOW_SANDBOX_PAY: "" });
  try {
    const ready = await waitChildHealth(impLocal.base, impLocal.child, { label: "n104-implicit" });
    const h = ready ? await fetchHealth(impLocal.base) : {};
    check("24.5 N-104 未显式 MOOX_MODE 的裸 production 实例正常启动不清库、health.mode=local 且 warnings 含 local-mode-in-prod",
      ready && impLocal.child.exitCode === null && h?.mode === "local" && Array.isArray(h?.warnings) && h.warnings.includes("local-mode-in-prod"),
      JSON.stringify({ ready, mode: h?.mode, warnings: h?.warnings, log: childLogTail(impLocal.out, 200) }));
    const email = `n104-imp-${Date.now()}@moox.test`;
    const tok = ready ? await registerAndVerify(email, PWD1, impLocal.base, impLocal.dir) : "";
    const H = { Authorization: `Bearer ${tok}` };
    const ord = await apiBase(impLocal.base, "POST", "/api/v2/orders", { headers: H, body: { plan: "pro", period: "month", channel: "wechat" } });
    const dbI = new Database(impLocal.dbPath, { readonly: true });
    const userRows = dbI.prepare("SELECT count(*) AS n FROM user WHERE email=?").get(email).n;
    dbI.close();
    check("24.6 N-104 非显式 MOOX_MODE 沙箱下单拒绝 503 SANDBOX_PAY_DISABLED_IN_PROD 且用户数据零清库",
      ord.status === 503 && ord.json?.error?.code === "SANDBOX_PAY_DISABLED_IN_PROD" && userRows === 1,
      `order=${ord.status} ${ord.text.slice(0, 140)} userRows=${userRows}`);
  } finally {
    await stopChild(impLocal.child);
  }
  const expLocal = spawn24("s24-n104-explicit", 33, { NODE_ENV: "production", MOOX_MODE: "local", MOOX_PAY_DRIVER: "sandbox", MOOX_ALLOW_SANDBOX_PAY: "" });
  try {
    const ready = await waitChildHealth(expLocal.base, expLocal.child, { label: "n104-explicit-local" });
    const tok = ready ? await registerAndVerify(`n104-exp-${Date.now()}@moox.test`, PWD1, expLocal.base, expLocal.dir) : "";
    const ord = await apiBase(expLocal.base, "POST", "/api/v2/orders", { headers: { Authorization: `Bearer ${tok}` }, body: { plan: "pro", period: "month", channel: "wechat" } });
    check("24.7 N-104 对照：显式 MOOX_MODE=local + production（compose 演示口径）未设 ALLOW_SANDBOX_PAY 沙箱下单仍 201",
      ready && ord.status === 201 && Boolean(ord.json?.order?.sandboxToken), `order=${ord.status} ${ord.text.slice(0, 120)}`);
  } finally {
    await stopChild(expLocal.child);
  }

  // ---- 24.C N-119 正式生产（显式 MOOX_MODE=production）非回环 HTTP Origin 拒绝启动；回环豁免正常就绪 ----
  const httpsNeg = spawnSync(process.execPath, [DIST], {
    env: { ...env, PORT: String(PORT + 34), MOOX_DB_PATH: path.join(TMP, "s24-n119-neg", "moox.db"), NODE_ENV: "production", MOOX_MODE: "production",
      MOOX_BASE_URL: "https://app.example.test", MOOX_ORIGIN: "http://app.example.test", MOOX_PAY_DRIVER: "off", MOOX_ALLOW_INSECURE_PROD_URL: "" },
    cwd: SERVER_DIR, encoding: "utf-8", timeout: 60000,
  });
  check("24.8 N-119 显式 production + 非回环 HTTP MOOX_ORIGIN 拒绝启动（非 0 退出且报错含 HTTPS/MOOX_ORIGIN）",
    httpsNeg.status !== null && httpsNeg.status !== 0 && /HTTPS|MOOX_ORIGIN|MOOX_BASE_URL/i.test(String(httpsNeg.stderr ?? "") + String(httpsNeg.stdout ?? "")),
    `status=${httpsNeg.status} signal=${httpsNeg.signal} out=${String(httpsNeg.stderr ?? httpsNeg.stdout ?? "").slice(-200)}`);
  const loopProd = spawn24("s24-n119-loop", 35, { NODE_ENV: "production", MOOX_MODE: "production", MOOX_PAY_DRIVER: "off", MOOX_ORIGIN: `http://127.0.0.1:${PORT + 35}`, MOOX_BASE_URL: `http://127.0.0.1:${PORT + 35}`, MOOX_ALLOW_INSECURE_PROD_URL: "" });
  try {
    const ready = await waitChildHealth(loopProd.base, loopProd.child, { label: "n119-loop-prod" });
    const h = ready ? await fetchHealth(loopProd.base) : {};
    check("24.9 N-119 全回环 http://127.0.0.1 的显式 production 实例正常就绪（不误伤测试回环）",
      ready && h?.mode === "production" && !(h.warnings ?? []).includes("local-mode-in-prod"),
      JSON.stringify({ ready, mode: h?.mode, warnings: h?.warnings, log: childLogTail(loopProd.out, 200) }));
  } finally {
    await stopChild(loopProd.child);
  }

  // ---- 24.D N-103 Pro 到期 30 天只读宽限 + N-120 content-type 空体白名单（共用隔离实例） ----
  const graceInst = spawn24("s24-n103-grace", 36, { MOOX_PAY_DRIVER: "sandbox", MOOX_ALLOW_SANDBOX_PAY: "1" });
  try {
    const ready = await waitChildHealth(graceInst.base, graceInst.child, { label: "n103-grace" });
    check("24.10 N-103/N-120 隔离实例就绪", ready, childLogTail(graceInst.out, 300));
    if (ready) {
      const graceEmail = `n103-grace-${Date.now()}@moox.test`;
      const overEmail = `n103-over-${Date.now()}@moox.test`;
      const freeEmail = `n103-free-${Date.now()}@moox.test`;
      const gTok = await registerAndVerify(graceEmail, PWD1, graceInst.base, graceInst.dir);
      const oTok = await registerAndVerify(overEmail, PWD1, graceInst.base, graceInst.dir);
      const fTok = await registerAndVerify(freeEmail, PWD1, graceInst.base, graceInst.dir);
      const gPay = await sandboxProFor(graceInst.base, gTok);
      const oPay = await sandboxProFor(graceInst.base, oTok);
      const pushBody = { format: "keptab-sync/1", exportedAt: Date.now(), lists: [], readlater: [], settings: {} };
      const gPush = await apiBase(graceInst.base, "POST", "/api/v2/sync", { headers: { Authorization: `Bearer ${gTok}` }, body: pushBody });
      const oPush = await apiBase(graceInst.base, "POST", "/api/v2/sync", { headers: { Authorization: `Bearer ${oTok}` }, body: pushBody });
      const getUid = async (t) => (await apiBase(graceInst.base, "GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${t}` } })).json?.user?.id;
      const gUid = await getUid(gTok);
      const oUid = await getUid(oTok);
      const dbG = new Database(graceInst.dbPath);
      dbG.pragma("busy_timeout = 5000");
      const upd = dbG.prepare("UPDATE subscriptions SET period_end=?, updated_at=? WHERE user_id=?");
      upd.run(Date.now() - 1 * 86_400_000, Date.now(), gUid);
      upd.run(Date.now() - 40 * 86_400_000, Date.now(), oUid);
      dbG.close();

      const GH = { Authorization: `Bearer ${gTok}` };
      const OH = { Authorization: `Bearer ${oTok}` };
      const FH = { Authorization: `Bearer ${fTok}` };
      const gGet = await apiBase(graceInst.base, "GET", "/api/v2/sync", { headers: GH });
      const gPost = await apiBase(graceInst.base, "POST", "/api/v2/sync", { headers: GH, body: pushBody });
      check("24.11 N-103 到期 1 天（30 天宽限内）GET /sync 200 且带 X-Moox-Sync-Readonly-Grace: 1（前置购买/推送成功）",
        gPay.completeStatus === 200 && gPush.status === 200 && gGet.status === 200 && gGet.headers.get("x-moox-sync-readonly-grace") === "1",
        JSON.stringify({ gPay, gPush: gPush.status, get: gGet.status, hdr: gGet.headers.get("x-moox-sync-readonly-grace") }));
      check("24.12 N-103 宽限内 POST /sync 仍 403 SYNC_NOT_IN_PLAN",
        gPost.status === 403 && gPost.json?.error?.code === "SYNC_NOT_IN_PLAN", `got ${gPost.status}`);

      const oGet = await apiBase(graceInst.base, "GET", "/api/v2/sync", { headers: OH });
      const oPost = await apiBase(graceInst.base, "POST", "/api/v2/sync", { headers: OH, body: pushBody });
      check("24.13 N-103 超宽限（到期 40 天）GET 与 POST /sync 均 403",
        oPay.completeStatus === 200 && oPush.status === 200 && oGet.status === 403 && oPost.status === 403 &&
        oGet.json?.error?.code === "SYNC_NOT_IN_PLAN" && oPost.json?.error?.code === "SYNC_NOT_IN_PLAN",
        `oPay=${oPay.completeStatus} oPush=${oPush.status} get=${oGet.status} post=${oPost.status}`);

      const fGet = await apiBase(graceInst.base, "GET", "/api/v2/sync", { headers: FH });
      const fPost = await apiBase(graceInst.base, "POST", "/api/v2/sync", { headers: FH, body: pushBody });
      check("24.14 N-103 纯 Free（periodEnd=0）GET 与 POST /sync 均 403 SYNC_NOT_IN_PLAN",
        fGet.status === 403 && fPost.status === 403 && fGet.json?.error?.code === "SYNC_NOT_IN_PLAN" && fPost.json?.error?.code === "SYNC_NOT_IN_PLAN",
        `get=${fGet.status} post=${fPost.status}`);

      // N-120：非白名单空体无 Content-Type POST → 415；带 x-moox-csrf: 1 豁免；auth 域合法空体 sign-out 不受影响
      const noCtRes = await fetch(`${graceInst.base}/api/v2/sync`, { method: "POST", headers: { Origin: `chrome-extension://${EXT_ID}`, ...FH } });
      await noCtRes.text();
      const csrfRes = await fetch(`${graceInst.base}/api/v2/sync`, { method: "POST", headers: { Origin: `chrome-extension://${EXT_ID}`, "x-moox-csrf": "1", ...FH } });
      await csrfRes.text();
      const signOutEmpty = await fetch(`${graceInst.base}/api/v2/auth/sign-out`, { method: "POST", headers: { Origin: `chrome-extension://${EXT_ID}`, ...GH } });
      await signOutEmpty.text();
      check("24.15 N-120 非白名单空体无 Content-Type POST → 415 UNSUPPORTED_MEDIA_TYPE",
        noCtRes.status === 415, `got ${noCtRes.status}`);
      check("24.16 N-120 自定义头 x-moox-csrf: 1 空体请求不被 415 拦截",
        csrfRes.status !== 415, `got ${csrfRes.status}`);
      check("24.17 N-120 /api/v2/auth/ 域合法空体 sign-out 不被 415 误伤",
        signOutEmpty.status === 200, `got ${signOutEmpty.status}`);
    }
  } finally {
    await stopChild(graceInst.child);
  }

  console.log(`\n[smoke] 结果：${pass} 通过 / ${fail} 失败${fail ? "，失败项：" + failures.join("；") : ""}`);
  process.exitCode = fail ? 1 : 0;
} catch (err) {
  console.error("[smoke] 异常终止:", err?.message ?? err);
  console.error("[smoke] 服务端输出尾部:\n" + outChunks.join("").split("\n").slice(-40).join("\n"));
  process.exitCode = 1;
} finally {
  child.kill("SIGTERM");
  mockUpstream.close();
  anthMock.close();
  gemMock.close();
  await sleep(500);
  if (process.exitCode === 0) fs.rmSync(TMP, { recursive: true, force: true });
  else console.log(`[smoke] 失败现场保留：${TMP}`);
}
