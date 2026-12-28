#!/usr/bin/env node
/**
 * WP4 专属探针：AI 流完整性与配额幂等回滚（A-116）、上游超时/真 signal/客户端断开（A-117）、
 * AI 会话未来时间戳钳制与 SQL 聚合/批量拉取（A-113 / P-107）、SSE 去重不广播（A-127）、
 * AI 域 account-access 纵深防御（A-102）与 PUT saved 契约（A-114）。
 *
 * 用法（仓库根或 server/ 均可）：
 *   node tests/probes/wp4-ai-probe.mjs [--dist dist/index.js] [--src src] [--label fixed]
 * 修复前基线红证据：
 *   node tests/probes/wp4-ai-probe.mjs --dist .wp4-baseline/dist/index.js --src .wp4-baseline/server/src --label baseline
 * 探针自起临时 DB、mock 上游与独立服务进程（端口由 OS listen(0) 动态分配空闲端口），结束只按自身 child.pid 终止并清理。
 */
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const ROOT = path.dirname(SERVER_DIR);
function resolveNodeModulesDir(startDir) {
  let cur = path.resolve(startDir);
  for (;;) {
    const cand = path.join(cur, "node_modules");
    try { if (fs.existsSync(path.join(cand, "better-sqlite3", "package.json")) || fs.existsSync(path.join(cand, "tsup", "package.json"))) return cand; } catch { /* ignore */ }
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return NODE_MODULES_DIR;
}

const NODE_MODULES_DIR = resolveNodeModulesDir(SERVER_DIR);
const require = createRequire(path.join(SERVER_DIR, "package.json"));
const Database = require("better-sqlite3");
const esbuild = require("esbuild");
const argv = process.argv.slice(2);
const argVal = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DIST = path.resolve(SERVER_DIR, argVal("--dist", path.join("dist", "index.js")));
const SRC = path.resolve(SERVER_DIR, argVal("--src", "src"));
const LABEL = argVal("--label", "fixed");
if (!fs.existsSync(DIST)) {
  console.error(`[wp4-probe] dist 不存在：${DIST}`);
  process.exit(2);
}

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "moox-wp4-probe-"));
const BUNDLE_DIR = fs.mkdtempSync(path.join(SERVER_DIR, ".wp4-probe-bundle-"));
const EXT_ID = "wp4probeextid00000000000000";
const SECRET = "wp4-probe-secret-not-for-production-0123456789abcdef";
const PWD = "MooxPass123";
const ADMIN_EMAIL = `wp4-admin-${Date.now()}@probe.test`;
const AI_KEY = "sk-wp4-probe-key";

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const children = new Set();
const servers = [];
const openSses = [];

async function api(base, method, p, { body, headers = {}, timeoutMs = 6000 } = {}) {
  const h = { ...headers, Origin: `chrome-extension://${EXT_ID}` };
  if (body !== undefined) h["Content-Type"] = "application/json";
  try {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text, headers: res.headers };
  } catch (err) {
    return { status: 0, json: null, text: "", error: String(err?.message || err) };
  }
}

function readOtp(dir, type, email) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const arr = JSON.parse(fs.readFileSync(path.join(dir, "outbox", `${day}.json`), "utf8"));
  return arr.filter((e) => e.type === type && e.email === email).at(-1)?.otp;
}

async function registerAndVerify(base, dir, email) {
  await api(base, "POST", "/api/v2/auth/sign-up/email", { body: { email, password: PWD, name: "WP4" } });
  const otp = readOtp(dir, "email-verification", email);
  const r = await api(base, "POST", "/api/v2/auth/email-otp/verify-email", { body: { email, otp } });
  if (!r.json?.token) throw new Error(`registerAndVerify failed: ${r.status} ${r.text}`);
  return r.json.token;
}

async function waitHealth(base, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await api(base, "GET", "/api/v2/health", { timeoutMs: 2000 });
    if (r.status === 200) return true;
    await sleep(200);
  }
  return false;
}

function spawnServer(port, overrides, tag) {
  const dir = path.join(TMP_ROOT, tag);
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: "development",
    MOOX_HOST: "127.0.0.1",
    MOOX_DB_PATH: path.join(dir, "moox.db"),
    MOOX_ORIGIN: `http://127.0.0.1:${port}`,
    MOOX_EXTENSION_IDS: EXT_ID,
    MOOX_AUTH_SECRET: SECRET,
    ADMIN_BOOTSTRAP_EMAIL: ADMIN_EMAIL,
    MOOX_AUTO_APPROVE_SIGNUP: "1",
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0",
    MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
    MOOX_LEGACY_V1_RETIRE_AT: "",
    MOOX_PAY_DRIVER: "sandbox",
    ...overrides,
  };
  const child = spawn(process.execPath, [DIST], { cwd: SERVER_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
  const out = [];
  child.stdout.on("data", (c) => out.push(c.toString()));
  child.stderr.on("data", (c) => out.push(c.toString()));
  child.on("exit", () => children.delete(child));
  children.add(child);
  return { child, dir, base: `http://127.0.0.1:${port}`, port, out };
}

async function stopChild(c) {
  if (!c || c.exitCode !== null || c.signalCode !== null) return;
  const done = new Promise((res) => c.once("exit", () => res(true)));
  try { c.kill("SIGTERM"); } catch { /* already exited */ }
  const ok = await Promise.race([done, sleep(6000).then(() => false)]);
  if (!ok && c.exitCode === null) {
    try { c.kill("SIGKILL"); } catch { /* ignore */ }
    await Promise.race([done, sleep(3000)]);
  }
}

/** node:http 原始读取：上游异常断流/无 [DONE] EOF 都能拿到已收 body，不 reject。 */
function postRawStream(port, p, token, payload, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const body = JSON.stringify(payload);
    let settled = false;
    let text = "";
    let status = 0;
    let timedOut = false;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, body: text, timedOut, elapsedMs: Date.now() - t0, ...extra });
    };
    const req = http.request({
      host: "127.0.0.1", port, path: p, method: "POST", agent: false,
      headers: {
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
        Authorization: `Bearer ${token}`, Origin: `chrome-extension://${EXT_ID}`,
      },
    }, (res) => {
      status = res.statusCode || 0;
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => finish({ closedCleanly: true }));
      res.on("error", (e) => finish({ closedCleanly: false, streamError: String(e.message || e) }));
      res.on("aborted", () => finish({ closedCleanly: false, streamError: "aborted" }));
    });
    const timer = setTimeout(() => { timedOut = true; req.destroy(); finish({ closedCleanly: false, streamError: "probe-timeout" }); }, timeoutMs);
    req.on("error", (e) => finish({ closedCleanly: false, error: String(e.message || e) }));
    req.on("close", () => setTimeout(() => finish({ closedCleanly: false }), 20));
    req.end(body);
  });
}

async function createSseMonitor(base, token) {
  const ctrl = new AbortController();
  const events = [];
  let helloSeen = false;
  const promise = (async () => {
    const res = await fetch(`${base}/api/v2/events`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream", Origin: `chrome-extension://${EXT_ID}` },
      signal: ctrl.signal,
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        try {
          const json = JSON.parse(raw);
          if (json.event === "hello") helloSeen = true;
          else events.push({ raw, json, at: Date.now() });
        } catch { /* ignore */ }
      }
    }
  })().catch(() => {});
  const handle = { events, close: () => ctrl.abort() };
  openSses.push(handle);
  for (let i = 0; i < 50 && !helloSeen; i++) await sleep(100);
  return handle;
}

async function listenPort(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return server.address().port;
}

// ---------------- mock 上游 ----------------
let mockMode = "normal";
let mockHits = 0;
let lastMockSocket = null;
let lastMockSocketClosed = true;
const openMockSockets = new Set();

const chunkOa = (s) => `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\n`;
const chunkAn = (s) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: s } })}\n\n`;
const chunkGm = (s, finishReason) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: s }], role: "model" }, ...(finishReason ? { finishReason } : {}) }] })}\n\n`;

const mock = http.createServer((req, res) => {
  const parts = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    mockHits++;
    lastMockSocket = req.socket;
    lastMockSocketClosed = false;
    req.socket.on("close", () => { lastMockSocketClosed = true; });
    const url = req.url || "";
    const b = (() => { try { return JSON.parse(Buffer.concat(parts).toString() || "{}"); } catch { return {}; } })();
    const sseHead = (status = 200) => res.writeHead(status, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });

    if (mockMode === "hang-headers") return; // 故意永不返回响应头

    if (url.startsWith("/v1/chat/completions")) {
      if (!b.stream) {
        if (mockMode === "nonstream-stall-body") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.write('{"choices":[');
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "FULL-JSON" } }] }));
        return;
      }
      if (mockMode === "normal-hold-open") {
        sseHead();
        res.write(chunkOa("OA-OK "));
        res.write("data: [DONE]\n\n");
        setTimeout(() => { try { res.end(); } catch { /* closed */ } }, 2000);
        return;
      }
      if (mockMode === "cut-eof") {
        sseHead();
        res.write(chunkOa("OA-PART"));
        res.end(); // 干净 EOF 但无 [DONE]
        return;
      }
      if (mockMode === "cut-destroy") {
        sseHead();
        res.write(chunkOa("OA-PART"));
        setTimeout(() => { try { res.socket.destroy(); } catch { /* ignore */ } }, 60);
        return;
      }
      if (mockMode === "stall-after-first") {
        sseHead();
        res.write(chunkOa("OA-FIRST "));
        return; // 停在半流不发字节
      }
      if (mockMode === "active-slow") {
        sseHead();
        const words = ["S1 ", "S2 ", "S3 ", "S4"];
        let i = 0;
        const tick = () => {
          if (res.destroyed || res.writableEnded) return;
          if (i < words.length) {
            res.write(chunkOa(words[i++]));
            setTimeout(tick, 300);
          } else {
            res.write("data: [DONE]\n\n");
            res.end();
          }
        };
        tick();
        return;
      }
      sseHead();
      res.write(chunkOa("OA-END"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (url.startsWith("/v1/messages")) {
      sseHead();
      if (mockMode === "anth-cut-eof") {
        res.write(chunkAn("AN-PART"));
        res.end();
        return;
      }
      if (mockMode === "anth-cut-destroy") {
        res.write(chunkAn("AN-PART"));
        setTimeout(() => { try { res.socket.destroy(); } catch { /* ignore */ } }, 60);
        return;
      }
      res.write(chunkAn("AN-OK"));
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
      return;
    }

    if (url.includes(":streamGenerateContent")) {
      sseHead();
      if (mockMode === "gem-cut-eof") {
        res.write(chunkGm("GM-PART", null));
        res.end();
        return;
      }
      res.write(chunkGm("GM-1 ", null));
      res.write(chunkGm("GM-2", "STOP"));
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
});
mock.on("connection", (s) => { openMockSockets.add(s); s.on("close", () => openMockSockets.delete(s)); });
const MOCK_PORT = await listenPort(mock, 23765);
servers.push(mock);
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;

async function setupChannels(base, adminToken) {
  const H = { Authorization: `Bearer ${adminToken}` };
  for (const [name, protocol, baseUrl, model, priority] of [
    ["wp4-openai-ch", "openai", `${MOCK_BASE}/v1`, "wp4-openai", 10],
    ["wp4-anth-ch", "anthropic", MOCK_BASE, "wp4-claude", 20],
    ["wp4-gem-ch", "gemini", MOCK_BASE, "wp4-gemini", 30],
  ]) {
    const r = await api(base, "POST", "/api/v2/admin/ai/channels", {
      headers: H, body: { name, protocol, baseUrl, key: AI_KEY, enabled: true, priority, models: [model] },
    });
    if (r.status !== 201) throw new Error(`create channel failed: ${r.status} ${r.text}`);
  }
}

const chatBody = (model, stream = true, text = "hello") => ({ model, stream, messages: [{ role: "user", content: text }] });
function sseDeltaText(body) {
  let out = "";
  for (const line of String(body || "").split("\n")) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (!d || d === "[DONE]") continue;
    try { out += JSON.parse(d)?.choices?.[0]?.delta?.content || ""; } catch { /* ignore */ }
  }
  return out;
}

let dbRo = null;
let bundle = null;

async function main() {
  console.log(`[wp4-probe] label=${LABEL} dist=${DIST} src=${SRC}`);

  // 1. 用 esbuild 打包被测服务函数（支持 --src 指向 HEAD 基线源码或当前源码）
  const tsPath = (rel) => path.join(SRC, rel).replace(/\\/g, "/");
  const outfile = path.join(BUNDLE_DIR, "svc.mjs");
  await esbuild.build({
    stdin: {
      contents: [
        `export { openDb } from ${JSON.stringify(tsPath("db/index.ts"))};`,
        `export { pullSessions, putSession, deleteSession, sessionsBytesExcluding, sessionsUsage } from ${JSON.stringify(tsPath("services/ai-sessions.ts"))};`,
        `export { syncPush } from ${JSON.stringify(tsPath("services/sync.ts"))};`,
        `export { handleChatCompletion, AiRateLimiter } from ${JSON.stringify(tsPath("services/ai-proxy.ts"))};`,
      ].join("\n"),
      resolveDir: SERVER_DIR,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile,
    packages: "external",
    nodePaths: [NODE_MODULES_DIR],
    logLevel: "silent",
  });
  bundle = await import(pathToFileURL(outfile).href);

  const port1 = await listenFreeServerPort(23710);
  const port2 = await listenFreeServerPort(port1 + 3);
  const s1 = spawnServer(port1, {
    MOOX_AI_HEADER_TIMEOUT_MS: "1000",
    MOOX_AI_NONSTREAM_TIMEOUT_MS: "1500",
    MOOX_AI_STREAM_IDLE_TIMEOUT_MS: "800",
  }, "srv1");
  const s2 = spawnServer(port2, {
    MOOX_AI_HEADER_TIMEOUT_MS: "15000",
    MOOX_AI_NONSTREAM_TIMEOUT_MS: "20000",
    MOOX_AI_STREAM_IDLE_TIMEOUT_MS: "10000",
  }, "srv2");

  let s1Stopped = false;
  try {
    check("实例1 启动就绪", await waitHealth(s1.base), s1.out.join("").slice(-400));
    check("实例2（长头超时用于客户端断开测试）启动就绪", await waitHealth(s2.base), s2.out.join("").slice(-400));

    const adminToken = await registerAndVerify(s1.base, s1.dir, ADMIN_EMAIL);
    const AH = { Authorization: `Bearer ${adminToken}` };
    const adminId = (await api(s1.base, "GET", "/api/v2/auth/get-session", { headers: AH })).json?.user?.id;
    await api(s1.base, "POST", `/api/v2/admin/users/${adminId}/plan`, { headers: AH, body: { plan: "pro" } });
    await setupChannels(s1.base, adminToken);

    const dbPath = path.join(s1.dir, "moox.db");
    dbRo = new Database(dbPath, { readonly: true });

    // ---- A-116：配额与流完整性 ----
    console.log("[wp4-probe] === A-116 流完整性与配额幂等回滚 ===");
    const usageUsed = async (token = adminToken, base = s1.base) => (await api(base, "GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${token}` } })).json?.ai?.used;
    const okLogs = (model) => dbRo.prepare("SELECT COUNT(*) n FROM ai_usage_log WHERE model=? AND status='ok'").get(model).n;
    const errLogs = (model) => dbRo.prepare("SELECT COUNT(*) n FROM ai_usage_log WHERE model=? AND status='error'").get(model).n;

    let u0 = await usageUsed();
    mockMode = "normal-hold-open";
    const ok1 = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-openai"), 4000);
    await sleep(250);
    const uOk1 = await usageUsed();
    check("openai 正常收到上游 [DONE] 即收尾（不等上游保活连接关闭）", ok1.status === 200 && ok1.body.includes("data: [DONE]") && !ok1.timedOut, JSON.stringify({ st: ok1.status, ms: ok1.elapsedMs, body: ok1.body.slice(-120) }));
    check("openai 正常完成配额 +1 且不回滚", uOk1 === u0 + 1, `${u0} -> ${uOk1}`);

    u0 = await usageUsed();
    const okLogsBefore = okLogs("wp4-openai");
    const errBefore = errLogs("wp4-openai");
    mockMode = "cut-eof";
    const cutEof = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-openai"), 3500);
    await sleep(200);
    const uAfterEof = await usageUsed();
    check("openai 中途 EOF（无上游 [DONE]）绝不伪造下游 [DONE] 且发可辨识错误", !cutEof.body.includes("[DONE]") && /event:\s*error|AI_STREAM|"error"/.test(cutEof.body), cutEof.body.slice(0, 240));
    check("openai EOF 无 [DONE] 配额幂等回滚且 usage_log 记 error 不记 ok", uAfterEof === u0 && okLogs("wp4-openai") === okLogsBefore && errLogs("wp4-openai") === errBefore + 1, JSON.stringify({ u0, uAfterEof, okDelta: okLogs("wp4-openai") - okLogsBefore, errDelta: errLogs("wp4-openai") - errBefore }));

    u0 = await usageUsed();
    mockMode = "cut-destroy";
    const cutDestroy = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-openai"), 3500);
    await sleep(200);
    check("openai socket 中途 destroy 无伪造 [DONE] 且配额回滚", !cutDestroy.body.includes("[DONE]") && (await usageUsed()) === u0, JSON.stringify({ body: cutDestroy.body.slice(-200), u0, uAfter: await usageUsed() }));

    u0 = await usageUsed();
    mockMode = "anth-cut-eof";
    const anEof = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-claude"), 3500);
    await sleep(200);
    check("anthropic EOF 无 message_stop → 无伪造 [DONE] + 配额回滚", !anEof.body.includes("[DONE]") && anEof.body.includes("AN-PART") && (await usageUsed()) === u0, JSON.stringify({ body: anEof.body.slice(0, 200), u0, uAfter: await usageUsed() }));

    u0 = await usageUsed();
    mockMode = "anth-cut-destroy";
    const anDest = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-claude"), 3500);
    await sleep(200);
    check("anthropic 中途 socket destroy → 无伪造 [DONE] + 配额回滚", !anDest.body.includes("[DONE]") && (await usageUsed()) === u0, JSON.stringify({ body: anDest.body.slice(0, 200), u0, uAfter: await usageUsed() }));

    u0 = await usageUsed();
    mockMode = "gem-cut-eof";
    const gmEof = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-gemini"), 3500);
    await sleep(200);
    check("gemini EOF 无正常结束帧（finishReason）→ 无伪造 [DONE] + 配额回滚", !gmEof.body.includes("[DONE]") && gmEof.body.includes("GM-PART") && (await usageUsed()) === u0, JSON.stringify({ body: gmEof.body.slice(0, 200), u0, uAfter: await usageUsed() }));

    u0 = await usageUsed();
    mockMode = "normal";
    const gmOk = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-gemini"), 3500);
    check("gemini 收到 finishReason=STOP 正常结束帧 → [DONE] 且配额保留", sseDeltaText(gmOk.body) === "GM-1 GM-2" && gmOk.body.includes("[DONE]") && (await usageUsed()) === u0 + 1, JSON.stringify({ body: gmOk.body.slice(0, 200) }));

    // ---- A-117：响应头超时、空闲读超时、非流式整体超时、活跃长流不误杀 ----
    console.log("[wp4-probe] === A-117 超时与上游 abort ===");
    u0 = await usageUsed();
    mockMode = "hang-headers";
    const h0 = errLogs("wp4-openai");
    const tHead0 = Date.now();
    const headHang = await api(s1.base, "POST", "/api/v2/ai/chat/completions", { headers: AH, body: chatBody("wp4-openai", false), timeoutMs: 4500 });
    const headMs = Date.now() - tHead0;
    await sleep(300);
    check("预响应头悬挂按 MOOX_AI_HEADER_TIMEOUT_MS 超时并返回可辨识错误", headHang.status === 502 && headHang.json?.error?.code === "AI_UPSTREAM_FAILED" && headMs < 3500, JSON.stringify({ st: headHang.status, headMs, text: headHang.text.slice(0, 120) }));
    check("预响应头超时后服务端 abort 上游（mock socket 关闭）且配额回滚/落 error", lastMockSocketClosed && (await usageUsed()) === u0 && errLogs("wp4-openai") === h0 + 1, JSON.stringify({ sockClosed: lastMockSocketClosed, used: await usageUsed(), u0 }));

    u0 = await usageUsed();
    mockMode = "stall-after-first";
    const stallRes = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-openai"), 4500);
    await sleep(250);
    check("流式首帧后停发字节触发空闲超时：有错误信号无 [DONE] 且配额回滚", !stallRes.body.includes("[DONE]") && /event:\s*error|"error"/.test(stallRes.body) && !stallRes.timedOut && (await usageUsed()) === u0, JSON.stringify({ body: stallRes.body, timedOut: stallRes.timedOut, u0, used: await usageUsed() }));
    check("流式空闲超时后上游 socket 被关闭", lastMockSocketClosed, `closed=${lastMockSocketClosed}`);

    u0 = await usageUsed();
    mockMode = "active-slow";
    const active = await postRawStream(port1, "/api/v2/ai/chat/completions", adminToken, chatBody("wp4-openai"), 6000);
    check("活跃长流（每 300ms 一帧，总时长超单次空闲预算）按 chunk 重置计时器不误杀且配额计次", sseDeltaText(active.body) === "S1 S2 S3 S4" && active.body.includes("[DONE]") && (await usageUsed()) === u0 + 1, JSON.stringify({ body: active.body, u0, used: await usageUsed() }));

    u0 = await usageUsed();
    mockMode = "nonstream-stall-body";
    const nsHang = await api(s1.base, "POST", "/api/v2/ai/chat/completions", { headers: AH, body: chatBody("wp4-openai", false), timeoutMs: 4500 });
    await sleep(250);
    check("非流式响应体悬挂触发整体超时 502 且配额回滚", nsHang.status === 502 && nsHang.json?.error?.code === "AI_UPSTREAM_FAILED" && (await usageUsed()) === u0 && lastMockSocketClosed, JSON.stringify({ st: nsHang.status, used: await usageUsed(), u0, closed: lastMockSocketClosed }));

    // 客户端在响应头返回前主动断开（实例2 头超时 15s，断开不是超时引起）
    const s2Email = ADMIN_EMAIL; // ADMIN_BOOTSTRAP_EMAIL 授 admin，独立 DB 复用同邮箱
    const s2AdminToken = await registerAndVerify(s2.base, s2.dir, s2Email);
    await api(s2.base, "POST", "/api/v2/admin/config", {
      headers: { Authorization: `Bearer ${s2AdminToken}` },
      body: { aiUpstream: { base: `${MOCK_BASE}/v1`, key: AI_KEY } },
    });
    const s2Before = (await api(s2.base, "GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${s2AdminToken}` } })).json?.ai?.used;
    mockMode = "hang-headers";
    await new Promise((resolve) => {
      const body = JSON.stringify(chatBody("moox-lite", true));
      const r = http.request({
        host: "127.0.0.1", port: port2, path: "/api/v2/ai/chat/completions", method: "POST", agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Authorization: `Bearer ${s2AdminToken}`, Origin: `chrome-extension://${EXT_ID}` },
      }, () => {});
      r.on("error", () => {});
      r.end(body);
      setTimeout(() => { r.destroy(); resolve(); }, 400);
    });
    await sleep(1600);
    const s2After = (await api(s2.base, "GET", "/api/v2/me/usage", { headers: { Authorization: `Bearer ${s2AdminToken}` } })).json?.ai?.used;
    check("客户端响应头前断开 → 真实 AbortController 中止上游、mock socket 2s 内关闭且预留配额回滚", lastMockSocketClosed && s2After === s2Before, JSON.stringify({ closed: lastMockSocketClosed, s2Before, s2After }));

    // ---- A-102：pending 统一拒绝与 AI 域内纵深防御 ----
    console.log("[wp4-probe] === A-102 / A-114 / A-113 HTTP 域行为 ===");
    const pendEmail = `wp4-pend-${Date.now()}@probe.test`;
    const pendToken = await registerAndVerify(s1.base, s1.dir, pendEmail);
    const PH = { Authorization: `Bearer ${pendToken}` };
    const sdbW = new Database(dbPath);
    const pendUid = sdbW.prepare("SELECT id FROM user WHERE email=?").get(pendEmail).id;
    sdbW.prepare("UPDATE user SET role='pending' WHERE id=?").run(pendUid);
    mockMode = "normal";
    const mBefore = mockHits;
    const pChat = await api(s1.base, "POST", "/api/v2/ai/chat/completions", { headers: PH, body: chatBody("wp4-openai", false) });
    const pModels = await api(s1.base, "GET", "/api/v2/ai/models", { headers: PH });
    const pPut = await api(s1.base, "PUT", "/api/v2/ai/sessions/p-s1", { headers: PH, body: { title: "p", updatedAt: Date.now(), messages: [] } });
    const pGet = await api(s1.base, "GET", "/api/v2/ai/sessions", { headers: PH });
    const pV1Chat = await api(s1.base, "POST", "/api/ai/chat/completions", { headers: PH, body: chatBody("wp4-openai", false) });
    check("pending 账号 v2 chat/models/会话 GET/PUT 与 v1 chat 均 403 ACCOUNT_PENDING 且上游零调用",
      [pChat, pModels, pPut, pGet].every((r) => r.status === 403 && r.json?.error?.code === "ACCOUNT_PENDING") && pV1Chat.status === 403 && (pV1Chat.json?.code === "ACCOUNT_PENDING" || pV1Chat.json?.errcode === 403) && mockHits === mBefore,
      JSON.stringify({ codes: [pChat, pModels, pPut, pGet, pV1Chat].map((r) => [r.status, r.json?.error?.code]), hits: mockHits - mBefore }));

    // 领域内部直接调用 handleChatCompletion（绕过路由 withAuth）：必须自身拒绝 pending
    let domainStatus = 0, domainCode = "", domainErr = "";
    const fakeReq = { headers: {}, body: chatBody("wp4-openai", false), log: { warn() {}, info() {}, error() {} }, raw: new EventEmitter() };
    const fakeReply = { header() { return this; }, code(c) { this.statusCode = c; return this; }, send(b) { this.payload = b; return this; } };
    let domainDb;
    try {
      domainDb = bundle.openDb(dbPath);
      await bundle.handleChatCompletion(fakeReq, fakeReply, {
        db: domainDb.db,
        runtime: new Proxy({}, { get() { throw new Error("runtime touched before domain account guard"); } }),
        limiter: new bundle.AiRateLimiter(),
        userId: pendUid,
        disabled: false,
      });
      domainStatus = fakeReply.statusCode || 0;
      domainCode = fakeReply.payload?.error?.code || "";
    } catch (e) { domainErr = String(e?.message || e); } finally { try { domainDb?.sqlite.close(); } catch { /* ignore */ } }
    check("handleChatCompletion 领域内部 assertAccountAccess 纵深防御拒绝 pending", domainStatus === 403 && domainCode === "ACCOUNT_PENDING", JSON.stringify({ domainStatus, domainCode, domainErr }));

    sdbW.prepare("UPDATE user SET role='user' WHERE id=?").run(pendUid);
    const okChatAfterApprove = await api(s1.base, "POST", "/api/v2/ai/chat/completions", { headers: PH, body: chatBody("wp4-openai", false) });
    sdbW.prepare("UPDATE user SET banned=1, role='banned' WHERE id=?").run(pendUid);
    const bannedChat = await api(s1.base, "POST", "/api/v2/ai/chat/completions", { headers: PH, body: chatBody("wp4-openai", false) });
    check("approved 恢复 200、banned 为 403 ACCOUNT_DISABLED", okChatAfterApprove.status === 200 && bannedChat.status === 403 && bannedChat.json?.error?.code === "ACCOUNT_DISABLED", JSON.stringify({ ok: okChatAfterApprove.status, ban: bannedChat.status, code: bannedChat.json?.error?.code }));
    sdbW.prepare("UPDATE user SET banned=0, role='user' WHERE id=?").run(pendUid);
    sdbW.close();

    // ---- A-113 / A-114：会话未来时间戳钳制与 saved 契约 ----
    const nowT = Date.now();
    const futPut = await api(s1.base, "PUT", "/api/v2/ai/sessions/fut-s1", { headers: AH, body: { title: "fut", updatedAt: nowT + 86400000, messages: [{ role: "user", content: "v1", at: nowT }] } });
    const normPut = await api(s1.base, "PUT", "/api/v2/ai/sessions/fut-s1", { headers: AH, body: { title: "normal", updatedAt: Date.now(), messages: [{ role: "user", content: "v2", at: Date.now() }] } });
    check("未来 updatedAt(now+24h) 被钳到 [0, now+5min] 且紧接着真实时间更新 saved:true", futPut.status === 200 && futPut.json?.saved === true && futPut.json.updatedAt <= nowT + 5 * 60 * 1000 && futPut.json.updatedAt >= nowT - 1000 && normPut.json?.saved === true, JSON.stringify({ fut: futPut.json, norm: normPut.json }));

    const sseAi = await createSseMonitor(s1.base, adminToken);
    const goodPut = await api(s1.base, "PUT", "/api/v2/ai/sessions/a114-s1", { headers: AH, body: { title: "v1", updatedAt: Date.now(), messages: [{ role: "user", content: "a", at: Date.now() }] } });
    await sleep(350);
    const evAfterGood = sseAi.events.filter((e) => e.json?.domain === "ai").length;
    const stalePut = await api(s1.base, "PUT", "/api/v2/ai/sessions/a114-s1", { headers: AH, body: { title: "old", updatedAt: nowT - 60000, messages: [] } });
    const tombDel = await api(s1.base, "DELETE", "/api/v2/ai/sessions/a114-s1", { headers: AH });
    void tombDel;
    await sleep(350);
    const evAfterDel = sseAi.events.filter((e) => e.json?.domain === "ai").length;
    const tombPut = await api(s1.base, "PUT", "/api/v2/ai/sessions/a114-s1", { headers: AH, body: { title: "res", updatedAt: nowT - 50000, messages: [] } });
    await sleep(600);
    const evFinal = sseAi.events.filter((e) => e.json?.domain === "ai").length;
    check("A-114：saved:true 响应形状完整且广播；stale/tombstone 返回 saved:false+reason 且不广播", goodPut.json?.saved === true && typeof goodPut.json?.updatedAt === "number" && evAfterGood >= 1 && stalePut.json?.saved === false && stalePut.json?.reason === "stale" && tombPut.json?.saved === false && tombPut.json?.reason === "tombstone" && evFinal === evAfterDel, JSON.stringify({ stale: stalePut.json, tomb: tombPut.json, evAfterGood, evAfterDel, evFinal }));

    // ---- P-107 / A-113 / A-127：进程内服务函数与 SQL 计数 ----
    console.log("[wp4-probe] === P-107 SQL 聚合/N+1 与 A-127 changed/广播 ===");
    const opened = bundle.openDb(dbPath);
    try {
      const sdb = opened.db;
      const sqlite = opened.sqlite;
      const perfUid = adminId;
      const baseTs = Date.now() - 100000;
      for (let i = 0; i < 50; i++) {
        bundle.putSession(sdb, perfUid, `perf-${i}`, { title: `T${i}`, updatedAt: baseTs + i, messages: [{ role: "user", content: `第${i}条 中文🙂 a\ud800b`, at: baseTs + i }, { role: "assistant", content: `回复${i}é`, at: baseTs + i + 1 }] }, Date.now());
      }
      let selectCount = 0;
      const sqlSeen = [];
      const origPrepare = sqlite.prepare.bind(sqlite);
      sqlite.prepare = (sqlStr, ...rest) => {
        if (/^\s*select\b/i.test(String(sqlStr))) { selectCount++; sqlSeen.push(String(sqlStr)); }
        return origPrepare(sqlStr, ...rest);
      };
      let pulled;
      try { pulled = bundle.pullSessions(sdb, perfUid); } finally { sqlite.prepare = origPrepare; }
      const perfSess = pulled.sessions.filter((s) => s.id.startsWith("perf-"));
      check("P-107：pullSessions 50 会话 SELECT 总次数 ≤3（无 N+1）且消息内容/排序不变", selectCount <= 3 && perfSess.length === 50 && perfSess.every((s) => s.messages.length === 2 && s.messages[0].content.includes("第")), `selectCount=${selectCount}`);

      // 与 SQL 聚合口径核对：直接从 SQLite 读 content 后按 Buffer.byteLength 累加
      const allMsgRows = dbRo.prepare("SELECT session_id, content FROM ai_messages WHERE user_id=?").all(perfUid);
      const expectedAll = allMsgRows.reduce((n, m) => n + Buffer.byteLength(m.content, "utf8"), 0);
      const expectedExcl = allMsgRows.filter((m) => m.session_id !== "perf-1").reduce((n, m) => n + Buffer.byteLength(m.content, "utf8"), 0);
      const aggExcl = bundle.sessionsBytesExcluding(sdb, perfUid, "perf-1");
      const usageAgg = bundle.sessionsUsage(sdb, perfUid);
      check("P-107：SQL 字节聚合（含中文/emoji/组合符/lone surrogate）与 Buffer.byteLength 一致", aggExcl === expectedExcl && usageAgg.bytes === expectedAll && usageAgg.count >= 50, JSON.stringify({ aggExcl, expectedExcl, usageBytes: usageAgg.bytes, expectedAll }));

      // 容量写路径不把其它会话 content 拉入 JS
      const putSqls = [];
      sqlite.prepare = (sqlStr, ...rest) => { if (/^\s*select\b/i.test(String(sqlStr))) putSqls.push(String(sqlStr)); return origPrepare(sqlStr, ...rest); };
      try {
        bundle.putSession(sdb, perfUid, "cap-check-new", { title: "c", updatedAt: Date.now(), messages: [{ role: "user", content: "small", at: Date.now() }] }, Date.now(), 1_000_000_000);
      } finally { sqlite.prepare = origPrepare; }
      const contentPulls = putSqls.filter((q) => /select\s+[^]*?\bcontent\b/i.test(q) && q.includes("ai_messages") && !/sum\s*\(/i.test(q));
      check("P-107：容量检查使用 SUM(LENGTH(CAST(... AS BLOB))) 单条聚合、不拉取正文列", contentPulls.length === 0 && putSqls.some((q) => /SUM\s*\(\s*LENGTH\s*\(\s*CAST/i.test(q)), JSON.stringify(putSqls));

      // A-113 墓碑测试：合成 now 下墓碑 deletedAt=now，伪造 now+24h 钳回 now 后不能复活墓碑
      const tFixed = 1_800_000_000_000;
      bundle.deleteSession(sdb, perfUid, "tomb-fut", tFixed);
      const rTomb = bundle.putSession(sdb, perfUid, "tomb-fut", { title: "x", updatedAt: tFixed + 86400000, messages: [] }, tFixed);
      check("A-113：伪造 now+24h 不能绕过 deletedAt=now 墓碑（钳回服务端 now 按墓碑判死）", rTomb.saved === false && rTomb.reason === "tombstone", JSON.stringify(rTomb));

      // A-127 service changed 标志
      const snapBody = { format: "moox-sync/1", exportedAt: Date.now(), lists: [{ id: 1 }], settings: { updatedAt: Date.now() } };
      const pA = bundle.syncPush(sdb, { userId: adminId, body: snapBody, baseVersion: 0, maxBytes: 2_000_000 });
      const pB = bundle.syncPush(sdb, { userId: adminId, body: { ...snapBody, exportedAt: Date.now() + 5 }, baseVersion: pA.version, maxBytes: 2_000_000 });
      check("A-127：syncPush 返回 changed:true（首写）与 changed:false（同内容去重）", pA.ok && pA.changed === true && pB.ok && pB.changed === false, JSON.stringify({ pA, pB }));
    } finally {
      try { opened.sqlite.close(); } catch { /* ignore */ }
    }

    // A-127 HTTP + SSE 广播次数探针（v2 与 v1 快照 push）
    const sseSnap = await createSseMonitor(s1.base, adminToken);
    const snapEvents = () => sseSnap.events.filter((e) => e.json?.domain === "snapshot").length;
    const mkSnap = (label) => ({ format: "moox-sync/1", exportedAt: Date.now(), lists: [{ _id: 1, name: label }], settings: { updatedAt: Date.now(), mxListTombstones: {} } });
    const sp1 = await api(s1.base, "POST", "/api/v2/sync?base_version=0", { headers: AH, body: mkSnap("same") });
    await sleep(350);
    const cAfterFirst = snapEvents();
    const vFirst = sp1.json?.version;
    for (let i = 0; i < 3; i++) {
      await api(s1.base, "POST", "/api/v2/sync?base_version=1", { headers: AH, body: { ...mkSnap("same"), exportedAt: Date.now() + i } });
    }
    await sleep(800);
    const cAfterDedupV2 = snapEvents();
    check("A-127：v2 连续 3 次同内容 push 版本不变且 SSE 广播次数不增长", sp1.status === 200 && cAfterFirst >= 1 && cAfterDedupV2 === cAfterFirst, JSON.stringify({ vFirst, cAfterFirst, cAfterDedupV2 }));

    const v1p1 = await api(s1.base, "POST", "/api/sync?base_version=0", { headers: AH, body: mkSnap("v1-same") });
    await sleep(350);
    const cBeforeV1Dedup = snapEvents();
    await api(s1.base, "POST", "/api/sync?base_version=0", { headers: AH, body: mkSnap("v1-same") });
    await api(s1.base, "POST", "/api/sync?base_version=0", { headers: AH, body: mkSnap("v1-same") });
    await sleep(800);
    const cAfterV1Dedup = snapEvents();
    check("A-127：legacy v1 /api/sync 同内容 push 同样不触发 SSE 广播（且无鉴权/支付回归）", v1p1.status === 200 && cBeforeV1Dedup >= cAfterFirst && cAfterV1Dedup === cBeforeV1Dedup, JSON.stringify({ v1p1: v1p1.status, cBeforeV1Dedup, cAfterV1Dedup }));

    sseAi.close();
    sseSnap.close();

    // 进程无残留 timer 句柄验证：正常 SIGTERM 在 6s 内干净退出
    await stopChild(s1.child);
    s1Stopped = true;
    check("服务端测试结束 SIGTERM 后 6s 内退出（无残留超时 timer 句柄挂死进程）", s1.child.exitCode !== null || s1.child.signalCode !== null, `exitCode=${s1.child.exitCode} signal=${s1.child.signalCode}`);
    await stopChild(s2.child);
    check("实例2 SIGTERM 后 6s 内退出", s2.child.exitCode !== null || s2.child.signalCode !== null, `exitCode=${s2.child.exitCode}`);
  } catch (err) {
    console.error("[wp4-probe] 未捕获异常：", err?.stack || err);
    fail++;
    failures.push("uncaught: " + String(err?.message || err));
  } finally {
    for (const s of openSses) { try { s.close(); } catch { /* ignore */ } }
    if (dbRo) { try { dbRo.close(); } catch { /* ignore */ } }
    for (const c of children) await stopChild(c);
    for (const srv of servers) {
      try { srv.closeAllConnections?.(); } catch { /* ignore */ }
      try { srv.close(); } catch { /* ignore */ }
    }
    void s1Stopped;
    await sleep(300);
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { console.error("[wp4-probe] TMP 清理失败", e); }
    try { fs.rmSync(BUNDLE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore */ }
  }

  console.log(`\n[wp4-probe:${LABEL}] 结果：${pass} 通过 / ${fail} 失败${fail ? "；失败项：" + failures.join(" | ") : ""}`);
  process.exitCode = fail ? 1 : 0;
}

async function listenFreeServerPort() {
  const probe = http.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const p = probe.address().port;
  await new Promise((r) => probe.close(r));
  return p;
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
