#!/usr/bin/env node
/**
 * WP1 专属安全/支付/商业状态/限流/设备/退款/幂等/指标加固探针（可独立重复运行）。
 * 用法（在 server/ 目录或仓库根均可）：
 *   node tests/probes/wp1-sec-probe.mjs [--dist dist/index.js] [--label fixed]
 * - 自动在系统临时目录建独立 SQLite/DB 目录，端口仅用 23100–23190；
 * - 测完只按本脚本 spawn 记录的 child.pid 终止进程（绝不按进程名全局杀），清理临时目录与单测 bundle；
 * - 既可对修复前基线 dist 跑出红（退出码 1），也可对修复后 dist 跑出绿（退出码 0）。
 */
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const ROOT = path.dirname(SERVER_DIR);
const require = createRequire(path.join(SERVER_DIR, "package.json"));
const Database = require("better-sqlite3");
const esbuild = require("esbuild");
const argv = process.argv.slice(2);
const argVal = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DIST = path.resolve(SERVER_DIR, argVal("--dist", path.join("dist", "index.js")));
const SRC_DIR = path.resolve(SERVER_DIR, argVal("--src", "src"));
const LABEL = argVal("--label", "run");
if (!fs.existsSync(DIST)) {
  console.error(`[wp1-probe] dist 不存在：${DIST}`);
  process.exit(2);
}

async function pickBasePort(span = 16) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const base = 28900 + Math.floor(Math.random() * 80);
    const held = [];
    let ok = true;
    for (let off = 0; off < span; off++) {
      const l = await new Promise((res) => { const t = net.createServer(); t.once("error", () => res(null)); t.listen(base + off, "127.0.0.1", () => res(t)); });
      if (!l) { ok = false; break; }
      held.push(l);
    }
    for (const l of held) await new Promise((r) => l.close(r));
    if (ok) return base;
  }
  throw new Error("no free consecutive port block for wp1");
}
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
const BASE_PORT = await pickBasePort(16);
const P = (off) => BASE_PORT + off;
const EXT_ID = "wp1probeextid00000000000000";
const SECRET = "wp1-probe-secret-not-for-production-0123456789abcdef";
const PWD = "MooxPass123";
const ADMIN_EMAIL = `wp1-admin-${Date.now()}@probe.test`;

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "moox-wp1-probe-"));
const children = new Set();
const httpServers = [];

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

async function api(base, method, p, { body, headers = {}, lang } = {}) {
  const h = { ...headers };
  if (!h.Origin && !h.origin) h.Origin = `chrome-extension://${EXT_ID}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (lang) h["X-Lang"] = lang;
  const res = await fetch(`${base}${p}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text, headers: res.headers };
}

function reqWithHost(port, hostHeader, p = "/api/v2/health") {
  return new Promise((resolve) => {
    const r = http.request({
      host: "127.0.0.1", port, path: p, method: "GET", agent: false,
      headers: { Host: hostHeader },
    }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode, body: b }));
    });
    r.on("error", (e) => resolve({ status: 0, body: String(e) }));
    r.end();
  });
}

async function waitHealth(base, timeoutMs = 120000, child = null) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child && child.exitCode !== null) return null;
    try {
      const r = await api(base, "GET", "/api/v2/health");
      if (r.status === 200) return r.json;
    } catch { /* not ready */ }
    await sleep(250);
  }
  return null;
}

function spawnServer(port, overrides = {}, tag = "srv") {
  const dir = path.join(TMP_ROOT, `${tag}-${port}`);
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
    MOOX_ALLOW_OUTBOX_MAIL: "1", // N-107：测试实例显式允许 outbox 取码，验证支付门控而非 SMTP 逃生门
    MOOX_LEGACY_V1_RETIRE_AT: "",
    ...overrides,
  };
  // 清理外部 shell 可能带入的干扰项（仅当 overrides 未显式指定时）
  if (!("MOOX_PAY_DRIVER" in overrides)) env.MOOX_PAY_DRIVER = "sandbox";
  if (!("MOOX_ALLOW_SANDBOX_PAY" in overrides)) delete env.MOOX_ALLOW_SANDBOX_PAY;
  if (!("MOOX_MODE" in overrides)) delete env.MOOX_MODE;
  if (!("MOOX_TRUST_PROXY" in overrides)) delete env.MOOX_TRUST_PROXY;

  const child = spawn(process.execPath, [DIST], {
    cwd: SERVER_DIR, env, stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  const logs = [];
  child.stdout.on("data", (c) => logs.push(c.toString()));
  child.stderr.on("data", (c) => logs.push(c.toString()));
  const base = `http://127.0.0.1:${port}`;
  return { child, dir, base, logs, port };
}

async function stopServer(s) {
  if (!s || s.child.exitCode !== null || s.child.signalCode !== null) return;
  const exited = new Promise((r) => s.child.once("exit", () => r()));
  s.child.kill("SIGTERM");
  const timeout = sleep(5000).then(() => "timeout");
  if ((await Promise.race([exited.then(() => "exit"), timeout])) === "timeout") {
    try { s.child.kill("SIGKILL"); } catch { /* ignore */ }
    await Promise.race([exited, sleep(2000)]);
  }
}

function readOtp(dir, type, email) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const file = path.join(dir, "outbox", `${day}.json`);
  if (!fs.existsSync(file)) return null;
  const arr = JSON.parse(fs.readFileSync(file, "utf8"));
  const hits = arr.filter((e) => e.type === type && e.email === email);
  return hits[hits.length - 1]?.otp ?? null;
}

async function registerAndVerify(base, dir, email, password = PWD) {
  const r1 = await api(base, "POST", "/api/v2/auth/sign-up/email", { body: { email, password, name: "Probe" } });
  if (r1.status !== 200 && r1.status !== 201) throw new Error(`sign-up failed ${r1.status}: ${r1.text.slice(0, 200)}`);
  await sleep(200);
  const otp = readOtp(dir, "email-verification", email);
  const r2 = await api(base, "POST", "/api/v2/auth/email-otp/verify-email", { body: { email, otp } });
  if (!r2.json?.token) throw new Error(`verify-email failed: ${r2.text.slice(0, 200)}`);
  const tok = r2.json.token;
  const gs = await api(base, "GET", "/api/v2/auth/get-session", { headers: { Authorization: `Bearer ${tok}` } });
  return { token: tok, userId: gs.json?.user?.id, role: gs.json?.user?.role };
}

function dbOpen(dir, readonly = false) {
  return new Database(path.join(dir, "moox.db"), readonly ? { readonly: true } : {});
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function seedPendingOrder(dir, userId, token, plan = "pro") {
  const id = "MXPROBE" + crypto.randomBytes(6).toString("hex").toUpperCase();
  const now = Date.now();
  const db = dbOpen(dir);
  db.prepare(`INSERT INTO orders (id,user_id,plan,period,amount_cents,currency,channel,status,created_at,expires_at,note,sandbox_token_hash)
    VALUES (?,?,?,'month',990,'CNY','wechat','pending',?,?, '',?)`).run(id, userId, plan, now, now + 600_000, sha256(token));
  db.close();
  return id;
}

/** 打开一条 SSE 连接并在收到首帧后 resolve（返回关闭函数） */
function openSse(base, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const r = http.request({
      host: u.hostname, port: Number(u.port), path: "/api/v2/events", method: "GET", agent: false,
      headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream", Origin: `chrome-extension://${EXT_ID}` },
    }, (res) => {
      let buf = "";
      const onData = (c) => {
        buf += c.toString();
        if (buf.includes("data:")) {
          res.removeListener("data", onData);
          resolve({
            status: res.statusCode,
            close: () => { try { r.destroy(); } catch { /* ignore */ } },
          });
        }
      };
      res.on("data", onData);
      res.on("end", () => { if (!buf.includes("data:")) resolve({ status: res.statusCode, closed: true, close: () => {} }); });
    });
    r.on("error", () => {});
    r.end();
    setTimeout(() => reject(new Error("SSE open timeout")), 8000);
  });
}

async function runUnitChecks() {
  console.log(`\n[wp1-probe:${LABEL}] === U0 纯单元级检查（FixedWindowLimiter / SMTP 超时 / errors 回退） ===`);
  const stubDir = path.join(SERVER_DIR, `.wp1-unit-${process.pid}`);
  fs.mkdirSync(stubDir, { recursive: true });
  try {
    const outfile = path.join(stubDir, "unit.mjs");
    await esbuild.build({
      stdin: {
        contents: [
          `export { FixedWindowLimiter } from "./plugins/rate-limit.ts";`,
          `export { SmtpMailProvider } from "./services/mail.ts";`,
          `export { sendError } from "./lib/errors.ts";`,
        ].join("\n"),
        resolveDir: SRC_DIR,
        loader: "ts",
      },
      bundle: true, format: "esm", platform: "node", target: "node22",
      outfile,
      external: ["better-sqlite3", "pino", "@fastify/rate-limit"],
      plugins: [{
        name: "nodemailer-capture",
        setup(b) {
          b.onResolve({ filter: /^nodemailer$/ }, () => ({ path: "nm-stub", namespace: "nm" }));
          b.onLoad({ filter: /.*/, namespace: "nm" }, () => ({
            contents: `export default { createTransport(opts) { globalThis.__wp1SmtpOpts = opts; return { sendMail: async () => ({}) }; } };`,
            loader: "js",
          }));
        },
      }],
    });
    const mod = await import(pathToFileURL(outfile).href);

    // 1) P-106 原子 cost 扣减 + 超限不扣
    const lim = new mod.FixedWindowLimiter(60_000, 20);
    const r1 = lim.check("w", 1, 10_000);
    const r2 = lim.check("w", 19, 10_000);
    const r3 = lim.check("w", 1, 10_000);
    const r4 = lim.check("w", 1, 10_000);
    check("P-106 check(key,cost) 单次原子扣减（1+19=20 放行，第 21 起拒绝且不半扣）",
      r1 === null && r2 === null && typeof r3 === "number" && typeof r4 === "number", JSON.stringify({ r1, r2, r3, r4 }));

    // 2) P-106 maxEntries 硬上界 + 惰性过期 sweep
    const capLim = new mod.FixedWindowLimiter(1000, 5, { maxEntries: 200 });
    for (let i = 0; i < 10_000; i++) capLim.check(`k:${i}`, 1, 10_000);
    const sizeAtCap = capLim.size;
    // 推进时间超过 windowMs，制造新键触发惰性清理
    let afterSweeps = 0;
    for (let i = 0; i < 128; i++) {
      const rr = capLim.check(`new:${i}`, 1, 12_000);
      if (rr === null) afterSweeps++;
    }
    check("P-106 maxEntries 硬上界恒不超 200 且过期键惰性回收后新请求放行",
      typeof sizeAtCap === "number" && sizeAtCap <= 200 && afterSweeps >= 100 && capLim.size <= 200,
      `sizeAtCap=${sizeAtCap} afterSweeps=${afterSweeps} sizeNow=${capLim.size}`);

    // 3) A-107 SMTP 超时参数
    globalThis.__wp1SmtpOpts = null;
    new mod.SmtpMailProvider({ host: "127.0.0.1", port: 587, secure: false, user: "u", pass: "p", from: "u@x" }, { info() {} });
    const so = globalThis.__wp1SmtpOpts || {};
    check("A-107 SMTP transport 显式超时（connection/greeting/socketTimeout）",
      typeof so.connectionTimeout === "number" && so.connectionTimeout <= 10_000 &&
      typeof so.greetingTimeout === "number" && so.greetingTimeout <= 10_000 &&
      typeof so.socketTimeout === "number" && so.socketTimeout <= 20_000, JSON.stringify(so));

    // 4) U-111 未知错误码 message 回退人类可读文案、code 保留机器码
    const mkReply = () => ({ status: 0, body: null, header() { return this; }, code(c) { this.status = c; return this; }, send(b) { this.body = b; return b; } });
    const rZh = mkReply();
    mod.sendError({ headers: { "x-lang": "zh" } }, rZh, 400, "SOME_UNLISTED_CODE_XYZ");
    const rEn = mkReply();
    mod.sendError({ headers: { "x-lang": "en" } }, rEn, 400, "SOME_UNLISTED_CODE_XYZ");
    check("U-111 errors.ts 未知 code 保留机器 code 且 message 为本地化通用文案",
      rZh.body?.error?.code === "SOME_UNLISTED_CODE_XYZ" && rZh.body?.error?.message !== "SOME_UNLISTED_CODE_XYZ" &&
      rEn.body?.error?.code === "SOME_UNLISTED_CODE_XYZ" && rEn.body?.error?.message !== "SOME_UNLISTED_CODE_XYZ" &&
      /[\u4e00-\u9fa5]/.test(rZh.body?.error?.message ?? "") && /[a-zA-Z]/.test(rEn.body?.error?.message ?? ""),
      JSON.stringify({ zh: rZh.body, en: rEn.body }));
  } finally {
    fs.rmSync(stubDir, { recursive: true, force: true });
  }
}

async function main() {
  console.log(`[wp1-probe:${LABEL}] dist=${DIST} basePort=${BASE_PORT} tmp=${TMP_ROOT}`);
  await runUnitChecks();

  // ---------------- 主实例 A：sandbox + autoApprove=1 + MOOX_ALLOW_SANDBOX_PAY=1 ----------------
  console.log(`\n[wp1-probe:${LABEL}] === A. 主实例（公开目录/白名单/价格补丁/幂等/退款/SSE/IPv6/票据顺序） ===`);
  const a = spawnServer(P(0), { MOOX_ALLOW_SANDBOX_PAY: "1", MOOX_PAY_DRIVER: "sandbox" }, "main");
  try {
    const h = await waitHealth(a.base, 120000, a.child);
    check("A.0 主实例就绪", Boolean(h), a.logs.join("").slice(-800));
    if (!h) throw new Error(`主实例未就绪：${a.logs.join("").slice(-800)}`);

    const admin = await registerAndVerify(a.base, a.dir, ADMIN_EMAIL);
    const AH = { Authorization: `Bearer ${admin.token}` };
    const u1 = await registerAndVerify(a.base, a.dir, `wp1-u1-${Date.now()}@probe.test`);
    const UH = { Authorization: `Bearer ${u1.token}` };

    // A-104 公开 plans 过滤 internal
    const pv2 = await api(a.base, "GET", "/api/v2/plans");
    const pv1 = await api(a.base, "GET", "/api/plans");
    const st = await api(a.base, "GET", "/api/v2/admin/state", { headers: AH });
    check("A-104 公开 /plans（v2 与 v1）不含 internal，保留 free/pro/ultra；admin state 全量含 internal",
      pv2.status === 200 && !("internal" in (pv2.json?.plans ?? {})) && Boolean(pv2.json?.plans?.pro && pv2.json?.plans?.free && pv2.json?.plans?.ultra) &&
      !("internal" in (pv1.json?.plans ?? {})) && Boolean(st.json?.plans?.internal),
      JSON.stringify({ v2: Object.keys(pv2.json?.plans ?? {}), v1: Object.keys(pv1.json?.plans ?? {}), adminHasInternal: Boolean(st.json?.plans?.internal) }));

    // A-104 internal 下单拒绝（v2 与 v1）
    const intV2 = await api(a.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "internal", period: "month", channel: "wechat" } });
    const intV1 = await api(a.base, "POST", "/api/subscription/order", { headers: UH, body: { plan: "internal", period: "month", channel: "wechat" } });
    check("A-104 普通用户 v2/v1 购买 internal 均 4xx 拒绝",
      intV2.status >= 400 && intV2.status < 500 && intV1.status >= 400 && intV1.status < 500,
      `v2=${intV2.status} v1=${intV1.status}`);

    // A-123 价格补丁语义
    const pSet = await api(a.base, "POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { price: { month: 30, year: 300 } } } } });
    const pPart = await api(a.base, "POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { price: { month: 25 } } } } });
    const stAfterPart = await api(a.base, "GET", "/api/v2/admin/state", { headers: AH });
    const pricePart = stAfterPart.json?.plans?.pro?.price ?? {};
    const pEmpty = await api(a.base, "POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { price: { year: "" } } } } });
    const pBad = await api(a.base, "POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { price: { year: "abc" } } } } });
    const stAfterBad = await api(a.base, "GET", "/api/v2/admin/state", { headers: AH });
    const priceAfterBad = stAfterBad.json?.plans?.pro?.price ?? {};
    check("A-123 price 部分补丁只改 month 不动 year；空串/NaN 拒绝 400 且原价格不变",
      pSet.status === 200 && pPart.status === 200 && pricePart.month === 25 && pricePart.year === 300 &&
      pEmpty.status === 400 && pBad.status === 400 && priceAfterBad.year === 300 && priceAfterBad.month === 25,
      JSON.stringify({ pEmpty: pEmpty.status, pBad: pBad.status, pricePart, priceAfterBad }));

    // A-104 0 元价格不可购（先把 pro month 设为 0，下单应拒；恢复后正常可购）
    await api(a.base, "POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { price: { month: 0, year: 99 } } } } });
    const zeroOrder = await api(a.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat" } });
    check("A-104 被改成 0 元的 month 档普通用户不可下单（4xx）", zeroOrder.status >= 400 && zeroOrder.status < 500, `got ${zeroOrder.status}`);
    await api(a.base, "POST", "/api/v2/admin/config", { headers: AH, body: { plans: { pro: { price: { month: 9.9, year: 99 } } } } });

    // A-107 clientRequestId 幂等
    const cr1 = await api(a.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "wp1_req_0001" } });
    const cr2 = await api(a.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "wp1_req_0001" } });
    const crBad = await api(a.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "bad id!" } });
    let rowCount = -1;
    {
      const db = dbOpen(a.dir, true);
      rowCount = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND status = 'pending'").get(u1.userId).n;
      db.close();
    }
    const id1 = cr1.json?.order?.id;
    check("A-107 同 user+clientRequestId 重复下单幂等返回同一 pending 订单（不重复建单）且非法键 400",
      cr1.status === 201 && cr2.status >= 200 && cr2.status < 300 && id1 && cr2.json?.order?.id === id1 && rowCount === 1 && crBad.status === 400,
      JSON.stringify({ s1: cr1.status, s2: cr2.status, id1, id2: cr2.json?.order?.id, rowCount, bad: crBad.status }));

    // 用首次票据支付 id1 → 再买 id2 并支付 → 退款 id2 保留 pro，再退款 id1 回落 free
    const c1 = await api(a.base, "POST", `/api/v2/pay/sandbox/${id1}/complete`, { headers: UH, body: { sandboxToken: cr2.json?.order?.sandboxToken ?? cr1.json?.order?.sandboxToken } });
    const crYear = await api(a.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "year", channel: "wechat", clientRequestId: "wp1_req_0002" } });
    const id2 = crYear.json?.order?.id;
    const c2 = await api(a.base, "POST", `/api/v2/pay/sandbox/${id2}/complete`, { headers: UH, body: { sandboxToken: crYear.json?.order?.sandboxToken } });
    const subTwo = await api(a.base, "GET", "/api/v2/subscription", { headers: UH });
    const ref1 = await api(a.base, "POST", `/api/v2/admin/orders/${id2}/refund`, { headers: AH, body: { reason: "probe partial refund" } });
    const subAfterRef1 = await api(a.base, "GET", "/api/v2/subscription", { headers: UH });
    const ref2 = await api(a.base, "POST", `/api/v2/admin/orders/${id1}/refund`, { headers: AH, body: { reason: "probe full refund" } });
    const subAfterRef2 = await api(a.base, "GET", "/api/v2/subscription", { headers: UH });
    const refAgain = await api(a.base, "POST", `/api/v2/admin/orders/${id1}/refund`, { headers: AH, body: { reason: "again" } });
    const auditRef = await api(a.base, "GET", "/api/v2/admin/audit?action=order.refund&limit=10", { headers: AH });
    check("A-124 退款置 status='refunded'、部分退款保留剩余付费档、全额退款回落 free、二次退款 409 且审计 action='order.refund'",
      c1.status === 200 && c2.status === 200 && subTwo.json?.plan === "pro" &&
      ref1.status === 200 && ref1.json?.order?.status === "refunded" && ref1.json?.plan === "pro" &&
      subAfterRef1.json?.plan === "pro" &&
      ref2.status === 200 && ref2.json?.plan === "free" && subAfterRef2.json?.plan === "free" &&
      refAgain.status === 409 && (auditRef.json?.total ?? 0) >= 2,
      JSON.stringify({ c1: c1.status, c2: c2.status, ref1: ref1.status, ref1Body: ref1.text.slice(0, 150), sub1: subAfterRef1.json?.plan, sub2: subAfterRef2.json?.plan, refAgain: refAgain.status, auditTotal: auditRef.json?.total }));

    // 迁移与唯一部分索引核验
    {
      const db = dbOpen(a.dir, true);
      const idxRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_orders_user_client_req'").get();
      const cols = db.prepare("PRAGMA table_info(orders)").all().map((c) => c.name);
      db.close();
      check("A-124/A-107 迁移落库：refunded_at/client_request_id 列与部分唯一索引存在且 CHECK 允许 refunded",
        Boolean(idxRow?.sql && /WHERE .*client_request_id.*IS NOT NULL/i.test(idxRow.sql)) && cols.includes("refunded_at") && cols.includes("client_request_id"),
        JSON.stringify({ idx: idxRow?.sql, cols: cols.length }));
    }

    // U-111 票据端点先鉴权后验票、统一错误防枚举
    const t3 = await api(a.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat" } });
    const t3id = t3.json?.order?.id;
    const t3tok = t3.json?.order?.sandboxToken;
    const anonGood = await api(a.base, "GET", `/api/v2/pay/sandbox/${t3id}/ticket`, { headers: { "X-Sandbox-Token": t3tok } });
    const anonBad = await api(a.base, "GET", `/api/v2/pay/sandbox/${t3id}/ticket`, { headers: { "X-Sandbox-Token": "wrong" } });
    const anonMissing = await api(a.base, "GET", `/api/v2/pay/sandbox/MXNOPE-00000000/ticket`, { headers: { "X-Sandbox-Token": "wrong" } });
    check("U-111 票据端点未登录对有效/无效/不存在订单票据统一 401 同响应",
      anonGood.status === 401 && anonBad.status === 401 && anonMissing.status === 401 && anonGood.text === anonMissing.text && anonBad.text === anonMissing.text,
      JSON.stringify({ good: anonGood.status, bad: anonBad.status, miss: anonMissing.status }));

    // U-111 错误码与 IPv6 Host
    const badRole = await api(a.base, "POST", `/api/v2/admin/users/${u1.userId}/role`, { headers: AH, body: { role: "superuser" } });
    check("U-111 BAD_ROLE 返回机器 code=BAD_ROLE 但 message 非机器码",
      badRole.status === 400 && badRole.json?.error?.code === "BAD_ROLE" && badRole.json?.error?.message !== "BAD_ROLE", badRole.text.slice(0, 160));
    const v6Host = await reqWithHost(a.port, `[::1]:${a.port}`);
    const evilHost = await reqWithHost(a.port, `evil.example:${a.port}`);
    check("U-111 Host='[::1]:port' 本机开发环境通过、陌生 Host 拒绝",
      v6Host.status === 200 && evilHost.status === 403, `v6=${v6Host.status} evil=${evilHost.status}`);

    // P-122 SSE 真实连接数
    const hBeforeSse = await api(a.base, "GET", "/api/v2/health");
    const baseConn = hBeforeSse.json?.sse?.connections ?? 0;
    const baseSess = hBeforeSse.json?.sse?.sessions ?? 0;
    const sse3 = await Promise.all([openSse(a.base, u1.token), openSse(a.base, u1.token), openSse(a.base, u1.token)]);
    await sleep(400);
    const hDuringSse = await api(a.base, "GET", "/api/v2/health");
    for (const s of sse3) s.close();
    let hAfterSse = null;
    for (let i = 0; i < 20; i++) {
      await sleep(200);
      hAfterSse = await api(a.base, "GET", "/api/v2/health");
      if ((hAfterSse.json?.sse?.connections ?? -1) <= baseConn) break;
    }
    check("P-122 同用户 3 条 SSE 连接 health.sse.connections 增量=3、关闭后回落",
      hDuringSse.json?.sse?.connections === baseConn + 3 &&
      hAfterSse?.json?.sse?.connections <= baseConn,
      JSON.stringify({ baseConn, during: hDuringSse.json?.sse, after: hAfterSse?.json?.sse }));

    // A-120 主实例顺带查 me/usage 正常口径
    const muOk = await api(a.base, "GET", "/api/v2/me/usage", { headers: UH });
    check("A-102 已审批正常用户 me/usage 200", muOk.status === 200, `got ${muOk.status}`);
    void baseSess;
  } finally {
    await stopServer(a);
  }

  // ---------------- B. pending 审批门控与审批后恢复旅程 ----------------
  console.log(`\n[wp1-probe:${LABEL}] === B. pending 审批一致性（MOOX_AUTO_APPROVE_SIGNUP=0） ===`);
  const b = spawnServer(P(1), { MOOX_AUTO_APPROVE_SIGNUP: "0", MOOX_PAY_DRIVER: "sandbox" }, "pending");
  try {
    const hb = await waitHealth(b.base);
    if (!hb) throw new Error("pending 实例未就绪");
    const bAdmin = await registerAndVerify(b.base, b.dir, ADMIN_EMAIL);
    const BA = { Authorization: `Bearer ${bAdmin.token}` };
    const pUser = await registerAndVerify(b.base, b.dir, `wp1-pend-${Date.now()}@probe.test`);
    const PH = { Authorization: `Bearer ${pUser.token}` };
    check("A-102 默认审批=0 新用户 role='pending' 且 get-session 可读会话",
      pUser.role === "pending", `role=${pUser.role}`);

    const mu = await api(b.base, "GET", "/api/v2/me/usage", { headers: PH });
    const sub2 = await api(b.base, "GET", "/api/v2/subscription", { headers: PH });
    const sub1 = await api(b.base, "GET", "/api/subscription", { headers: PH });
    const ord2 = await api(b.base, "POST", "/api/v2/orders", { headers: PH, body: { plan: "pro", period: "month", channel: "wechat" } });
    const ord1 = await api(b.base, "POST", "/api/subscription/order", { headers: PH, body: { plan: "pro", period: "month", channel: "wechat" } });
    const me1 = await api(b.base, "GET", "/api/auth/me", { headers: PH });
    const syn2 = await api(b.base, "POST", "/api/v2/sync", { headers: PH, body: { format: "keptab-sync/1" } });
    const ai1 = await api(b.base, "POST", "/api/ai/chat/completions", { headers: PH, body: { messages: [{ role: "user", content: "hi" }], stream: false } });
    const ssePend = await openSse(b.base, pUser.token).then((r) => { r.close(); return r.status; }).catch(() => 0);
    const plansPub = await api(b.base, "GET", "/api/v2/plans", { headers: PH });

    check("A-102 pending 业务端点（me/usage、v2/v1 subscription、v2/v1 下单、v1 me、v2 sync、SSE、v1 AI）统一 403 且机器码 ACCOUNT_PENDING",
      mu.status === 403 && mu.json?.error?.code === "ACCOUNT_PENDING" &&
      sub2.status === 403 && sub2.json?.error?.code === "ACCOUNT_PENDING" &&
      sub1.status === 403 && ord2.status === 403 && ord2.json?.error?.code === "ACCOUNT_PENDING" &&
      ord1.status === 403 && me1.status === 403 && syn2.status === 403 && syn2.json?.error?.code === "ACCOUNT_PENDING" &&
      ssePend === 403 && ai1.status === 403 && plansPub.status === 200,
      JSON.stringify({ mu: mu.status, sub2: sub2.status, sub1: sub1.status, ord2: ord2.status, ord1: ord1.status, me1: me1.status, syn2: syn2.status, ssePend, ai1: ai1.status, plans: plansPub.status }));

    // 管理员审批转正 → 原会话保留且刷新后 me/usage 立即 200（ADJ-03 刷新恢复链路）
    const approve = await api(b.base, "POST", `/api/v2/admin/users/${pUser.userId}/role`, { headers: BA, body: { role: "user" } });
    const muAfter = await api(b.base, "GET", "/api/v2/me/usage", { headers: PH });
    check("A-102 管理员审批转正后用户刷新（原会话）me/usage 恢复 200", approve.status === 200 && muAfter.status === 200,
      `approve=${approve.status} after=${muAfter.status} body=${muAfter.text.slice(0, 120)}`);
  } finally {
    await stopServer(b);
  }

  // ---------------- C1. MOOX_PAY_DRIVER=off 显式关闭 ----------------
  console.log(`\n[wp1-probe:${LABEL}] === C. 支付驱动门控（off / hyperswitch v1 沙箱完成 / 非法驱动 fail-fast） ===`);
  const cOff = spawnServer(P(2), { MOOX_PAY_DRIVER: "off" }, "off");
  try {
    const h = await waitHealth(cOff.base);
    const u = h ? await registerAndVerify(cOff.base, cOff.dir, `wp1-off-${Date.now()}@probe.test`) : { token: "", userId: "" };
    const UH = { Authorization: `Bearer ${u.token}` };
    const o2 = await api(cOff.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat" } });
    const o1 = await api(cOff.base, "POST", "/api/subscription/order", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat" } });
    // 种子 pending 单（带有效票据哈希），off 下 v1 complete 绝不能结算
    const seedId = seedPendingOrder(cOff.dir, u.userId, "off-seed-token", "pro");
    const v1Complete = await api(cOff.base, "POST", `/api/pay/sandbox/${seedId}/complete`, { headers: UH, body: { sandboxToken: "off-seed-token" } });
    const v2Complete = await api(cOff.base, "POST", `/api/v2/pay/sandbox/${seedId}/complete`, { headers: UH, body: { sandboxToken: "off-seed-token" } });
    const cashier = await api(cOff.base, "GET", `/cashier/${seedId}`, { redirect: "manual" });
    const subAfter = await api(cOff.base, "GET", "/api/v2/subscription", { headers: UH });
    check("A-101 off 驱动下单 v2/v1 拒付（403 PAYMENT_DISABLED）、v1/v2 沙箱 complete 404、不签发票据、订阅不升级",
      h?.pay?.driver === "off" &&
      o2.status === 403 && o2.json?.error?.code === "PAYMENT_DISABLED" &&
      o1.status === 403 &&
      v1Complete.status === 404 && v2Complete.status === 404 &&
      cashier.status === 404 && subAfter.json?.plan !== "pro",
      JSON.stringify({ v2Order: o2.status, v2Text: o2.text.slice(0, 120), v1Order: o1.status, v1Cb: v1Complete.status, v2Cb: v2Complete.status, cashier: cashier.status, plan: subAfter.json?.plan }));
  } finally {
    await stopServer(cOff);
  }

  // C2. hyperswitch 驱动下 v1 沙箱 complete 也 404（A-101 旁路）
  const cHs = spawnServer(P(3), { MOOX_PAY_DRIVER: "hyperswitch" }, "hs");
  try {
    const h = await waitHealth(cHs.base);
    const u = h ? await registerAndVerify(cHs.base, cHs.dir, `wp1-hs-${Date.now()}@probe.test`) : { token: "", userId: "" };
    const UH = { Authorization: `Bearer ${u.token}` };
    const seedId = seedPendingOrder(cHs.dir, u.userId, "hs-seed-token", "pro");
    const v1Complete = await api(cHs.base, "POST", `/api/pay/sandbox/${seedId}/complete`, { headers: UH, body: { sandboxToken: "hs-seed-token" } });
    const subAfter = await api(cHs.base, "GET", "/api/v2/subscription", { headers: UH });
    check("A-101 hyperswitch 驱动下 v1 沙箱 complete 返 404 且订单不结算（v1 sandboxOnly 补齐）",
      h?.pay?.driver === "hyperswitch" && v1Complete.status === 404 && subAfter.json?.plan !== "pro",
      `v1Complete=${v1Complete.status} body=${v1Complete.text.slice(0, 120)} plan=${subAfter.json?.plan}`);
  } finally {
    await stopServer(cHs);
  }

  // C3. 未知驱动字符串 fail-fast 拒绝启动
  {
    const badPort = P(4);
    const bad = spawnServer(badPort, { MOOX_PAY_DRIVER: "sadnbox" }, "bad-driver");
    let exitedCode = null;
    bad.child.on("exit", (c) => { exitedCode = c; });
    for (let i = 0; i < 60 && exitedCode === null; i++) await sleep(200);
    if (exitedCode === null) {
      // 12s 仍未退出：确认是否起来监听了（基线未 fail-fast 时 health 可达）
      const hBad = await waitHealth(bad.base, 1500);
      await stopServer(bad);
      check("A-101 MOOX_PAY_DRIVER='sadnbox' 非法拼写 zod fail-fast 拒绝启动（非 0 退出）", false, `进程仍在运行 health=${JSON.stringify(hBad?.pay ?? null)}`);
    } else {
      const out = bad.logs.join("");
      check("A-101 MOOX_PAY_DRIVER='sadnbox' 非法拼写 zod fail-fast 拒绝启动（非 0 退出）",
        exitedCode !== 0 && out.includes("MOOX_PAY_DRIVER"), `exitCode=${exitedCode} out=${out.slice(0, 200)}`);
    }
  }

  // ---------------- D. production 模式未授权沙箱 fail-closed ----------------
  console.log(`\n[wp1-probe:${LABEL}] === D. production 模式沙箱支付 fail-closed（MOOX_ALLOW_SANDBOX_PAY 未设） ===`);
  const prod = spawnServer(P(5), { MOOX_MODE: "production", MOOX_PAY_DRIVER: "sandbox", MOOX_ALLOW_SANDBOX_PAY: "0", NODE_ENV: "production" }, "prod-sandbox");
  try {
    const h = await waitHealth(prod.base);
    const u = h ? await registerAndVerify(prod.base, prod.dir, `wp1-prod-${Date.now()}@probe.test`) : { token: "", userId: "" };
    const UH = { Authorization: `Bearer ${u.token}` };
    const ord = await api(prod.base, "POST", "/api/v2/orders", { headers: UH, body: { plan: "pro", period: "month", channel: "wechat" } });
    const seedId = seedPendingOrder(prod.dir, u.userId, "prod-seed-token", "pro");
    const cb2 = await api(prod.base, "POST", `/api/v2/pay/sandbox/${seedId}/complete`, { headers: UH, body: { sandboxToken: "prod-seed-token" } });
    const cb1 = await api(prod.base, "POST", `/api/pay/sandbox/${seedId}/complete`, { headers: UH, body: { sandboxToken: "prod-seed-token" } });
    const subP = await api(prod.base, "GET", "/api/v2/subscription", { headers: UH });
    check("P-104 effectiveMode=production + sandbox 未授权：下单与 v1/v2 沙箱结算拒绝（SANDBOX_PAY_DISABLED_IN_PROD）、不升级、warnings 含门控警示",
      h?.mode === "production" && (h?.warnings ?? []).includes("sandbox-pay-blocked") &&
      ord.status === 503 && ord.json?.error?.code === "SANDBOX_PAY_DISABLED_IN_PROD" &&
      cb2.status === 503 && cb2.json?.error?.code === "SANDBOX_PAY_DISABLED_IN_PROD" &&
      cb1.status === 503 && subP.json?.plan !== "pro",
      JSON.stringify({ mode: h?.mode, warnings: h?.warnings, ord: ord.status, cb2: cb2.status, cb1: cb1.status, plan: subP.json?.plan }));
  } finally {
    await stopServer(prod);
  }

  // ---------------- E. trustProxy / XFF 伪造限流绕过 ----------------
  console.log(`\n[wp1-probe:${LABEL}] === E. A-105 trustProxy 受信反代白名单与伪造 XFF 限流 ===`);
  const xUntrusted = spawnServer(P(6), { NODE_ENV: "production", MOOX_TRUST_PROXY: "10.0.0.1", MOOX_PAY_DRIVER: "off" }, "xff-untrusted");
  try {
    const h = await waitHealth(xUntrusted.base);
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      const r = await api(xUntrusted.base, "POST", "/api/v2/auth/sign-in/email", {
        headers: { "X-Forwarded-For": `203.0.113.${10 + i}` },
        body: { email: `no-such-${i}@probe.test`, password: PWD },
      });
      statuses.push(r.status);
    }
    check("A-105 非受信直连（trustProxy 不含 127.0.0.1）伪造不同 XFF 连发 12 次第 11/12 次仍 429",
      Boolean(h) && statuses.slice(0, 10).every((s) => s === 401) && statuses[10] === 429 && statuses[11] === 429,
      JSON.stringify(statuses));
  } finally {
    await stopServer(xUntrusted);
  }

  const xTrusted = spawnServer(P(7), { NODE_ENV: "production", MOOX_TRUST_PROXY: "127.0.0.1,::1", MOOX_PAY_DRIVER: "off" }, "xff-trusted");
  try {
    const h = await waitHealth(xTrusted.base);
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      const r = await api(xTrusted.base, "POST", "/api/v2/auth/sign-in/email", {
        headers: { "X-Forwarded-For": `198.51.100.${20 + i}` },
        body: { email: `no-such-${i}@probe.test`, password: PWD },
      });
      statuses.push(r.status);
    }
    check("A-105 受信反代（MOOX_TRUST_PROXY 含来源 127.0.0.1）才采用 XFF（不同受信转发 IP 独立桶不误伤同反代其他用户）",
      Boolean(h) && statuses.every((s) => s === 401), JSON.stringify(statuses));
  } finally {
    await stopServer(xTrusted);
  }

  // ---------------- F. A-120 设备数：过期会话不计入 + 并发登录不超配 ----------------
  console.log(`\n[wp1-probe:${LABEL}] === F. A-120 活跃设备过滤过期会话与并发设备上限 ===`);
  const dev = spawnServer(P(8), { MOOX_AUTO_APPROVE_SIGNUP: "1", MOOX_PAY_DRIVER: "off" }, "device");
  try {
    const h = await waitHealth(dev.base);
    const dEmail = `wp1-dev-${Date.now()}@probe.test`;
    const du = await registerAndVerify(dev.base, dev.dir, dEmail);
    const now = Date.now();
    {
      const db = dbOpen(dev.dir);
      for (let i = 0; i < 2; i++) {
        db.prepare(`INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) VALUES (?,?,?,?,?,?)`)
          .run(`exp-sess-${i}-${now}`, now - 86_400_000, `expired-tok-${i}-${now}`, now - 172_800_000, now - 86_400_000, du.userId);
      }
      db.close();
    }
    const loginAfterExpired = await api(dev.base, "POST", "/api/v2/auth/sign-in/email", { body: { email: dEmail, password: PWD } });
    check("A-120 已有 2 条已过期会话（free devices=2）登录仍放行 200（不被过期行误锁门外）",
      Boolean(h) && loginAfterExpired.status === 200, `got ${loginAfterExpired.status} ${loginAfterExpired.text.slice(0, 140)}`);

    // 清空该用户会话后 6 并发登录（free devices=2）→ 活跃未过期会话恒 ≤ 2
    {
      const db = dbOpen(dev.dir);
      db.prepare("DELETE FROM session WHERE user_id = ?").run(du.userId);
      db.close();
    }
    const burst = await Promise.all(Array.from({ length: 6 }, () =>
      api(dev.base, "POST", "/api/v2/auth/sign-in/email", { body: { email: dEmail, password: PWD } })));
    let activeCount = -1;
    {
      const db = dbOpen(dev.dir, true);
      activeCount = db.prepare("SELECT COUNT(*) AS n FROM session WHERE user_id = ? AND expires_at > ?").get(du.userId, Date.now()).n;
      db.close();
    }
    const okCount = burst.filter((r) => r.status === 200).length;
    const devLimitCount = burst.filter((r) => r.status === 403 && r.json?.code === "DEVICE_LIMIT_EXCEEDED").length;
    check("A-120 6 个并发密码登录后活跃会话数 ≤ free.devices(2) 且超限请求为 403 DEVICE_LIMIT_EXCEEDED",
      activeCount <= 2 && activeCount >= 1 && okCount === activeCount && okCount + devLimitCount === 6,
      JSON.stringify({ activeCount, okCount, devLimitCount, statuses: burst.map((r) => r.status) }));
  } finally {
    await stopServer(dev);
  }

  console.log(`\n[wp1-probe:${LABEL}] 结果：${pass} 通过 / ${fail} 失败${fail ? "，失败项：" + failures.join("；") : ""}`);
  process.exitCode = fail ? 1 : 0;
}

try {
  await main();
  process.exitCode = fail ? 1 : 0;
} catch (err) {
  console.error("[wp1-probe] 异常终止:", err?.stack || err);
  process.exitCode = 2;
} finally {
  for (const s of httpServers) { try { s.close(); } catch { /* ignore */ } }
  // 兜底确保所有子进程退出（仅按记录的 child.pid）
  const alive = [...children].filter((c) => c.exitCode === null && c.signalCode === null);
  await Promise.all(alive.map((c) => new Promise((resolve) => {
    const t = setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* ignore */ } resolve(); }, 4000);
    c.once("exit", () => { clearTimeout(t); resolve(); });
    try { c.kill("SIGTERM"); } catch { /* ignore */ }
  })));
  await sleep(300);
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* Windows 句柄延迟时尽力清理 */ }
}
