#!/usr/bin/env node
/**
 * WP9 串行收尾独立可重跑探针（U-124 支付回跳、U-110 配额提示、403 壳链接、P-120 死代码、
 * sync.js 单源静态 import 契约（P-121 消除 FALLBACK 多轨）、overwriteConfirm 词典）。
 *
 * 前置：cd server && npm run build（探针使用 dist/index.js 起真实服务端）。
 * 运行：node tests/probes/wp9-final-probe.mjs
 * 退出码：0 = 全部断言通过；1 = 存在失败（严格 process.exit(fail ? 1 : 0)）。
 * 端口：通过 OS listen(0) 动态自选两个空闲端口（被测服务 + 本地 Hyperswitch mock）。
 * 清理：仅按记录的 child.pid 终止服务子进程、关闭本脚本启动的 browser，删除临时目录与 esbuild 临时产物。
 */
import { spawn, execFileSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const ROOT = path.dirname(SERVER_DIR);
const require = createRequire(path.join(SERVER_DIR, "package.json"));
const esbuild = require("esbuild");

const DIST = path.join(SERVER_DIR, "dist", "index.js");
const NODE_DIR = path.dirname(process.execPath);
const EVIDENCE_DIR = process.env.MOOX_PROBE_EVIDENCE_DIR || path.join(os.tmpdir(), "moox-probe-evidence", "wp9-final-probe");
const LOG_DIR = path.join(EVIDENCE_DIR, "wp-logs");
const GATE_DIR = path.join(EVIDENCE_DIR, "gates");
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(GATE_DIR, { recursive: true });
const SHOT_PATH = path.join(GATE_DIR, "WP9-features-hint.png");
const OUT_LOG = path.join(LOG_DIR, "WP9-probe.log");

const logLines = [];
const origLog = console.log.bind(console);
const origErr = console.error.bind(console);
function tee(...args) {
  const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  logLines.push(line);
  origLog(...args);
}
console.log = tee;

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name} ${String(extra).slice(0, 400)}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pickPorts(count) {
  const out = [];
  while (out.length < count) {
    const p = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => { const port = srv.address().port; srv.close(() => resolve(port)); });
    });
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function resolveNodeModulesDir(startDir) {
  let cur = path.resolve(startDir);
  for (;;) {
    const cand = path.join(cur, "node_modules");
    if (fs.existsSync(path.join(cand, "esbuild", "package.json"))) return cand;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return path.join(SERVER_DIR, "node_modules");
}
const NODE_MODULES_DIR = resolveNodeModulesDir(SERVER_DIR);
function findUpAsset(relPath, startDir) {
  let cur = path.resolve(startDir);
  for (;;) {
    const cand = path.join(cur, relPath);
    if (fs.existsSync(cand)) return cand;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return path.join(ROOT, relPath);
}
async function api(base, method, p, { body, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (!h.Origin) h.Origin = base;
  const res = await fetch(`${base}${p}`, {
    method, headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text, headers: res.headers };
}

function cookieHeaderFrom(res) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return list.map((s) => s.split(";")[0]).filter(Boolean).join("; ");
}

function pwCookiesFromHeader(cookieHeader) {
  return cookieHeader.split(";").map((s) => s.trim()).filter(Boolean).map((kv) => {
    const i = kv.indexOf("=");
    return { name: kv.slice(0, i), value: kv.slice(i + 1), url: "" };
  });
}

function readOtp(dir, type, email) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const file = path.join(dir, "outbox", `${day}.json`);
  if (!fs.existsSync(file)) return null;
  const arr = JSON.parse(fs.readFileSync(file, "utf8"));
  return arr.filter((e) => e.type === type && e.email === email).at(-1)?.otp ?? null;
}

async function main() {
  check("前置：dist/index.js 已构建（npm run build 后运行）", fs.existsSync(DIST), DIST);
  if (!fs.existsSync(DIST)) return;

  const [PORT, HS_PORT] = await pickPorts(2);
  const BASE = `http://127.0.0.1:${PORT}`;
  const HS_BASE = `http://127.0.0.1:${HS_PORT}`;
  const ADMIN_EMAIL = `wp9-admin-${Date.now()}@moox.test`;
  const USER_EMAIL = `wp9-user-${Date.now()}@moox.test`;
  const ADMIN_PWD = "AdminPass123x";
  const USER_PWD = "MooxUser123x";
  const SECRET = "wp9-probe-secret-0123456789abcdef0123456789abcdef";

  // 资源句柄统一在 try 外声明、try 内创建，确保构建/监听/import 失败也走 finally 清理
  let TMP = "";
  let bundleDir = "";
  let mockHs = null;
  let srv = null;
  let swChildProc = null;
  let hsBodySeen = null;
  const srvLogs = [];
  let browser = null;
  const childrenPids = [];
  try {
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wp9-final-probe-"));
    mockHs = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/payments") {
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          try { hsBodySeen = JSON.parse(raw); } catch { hsBodySeen = { _raw: raw }; }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            payment_id: "pay_" + "9".repeat(27),
            status: "requires_payment_method",
            next_action: { type: "redirect_to_url", redirect_to_url: "http://checkout.mock.invalid/pay_9" },
          }));
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "pending" }));
    });
    await new Promise((resolve, reject) => { mockHs.once("error", reject); mockHs.listen(HS_PORT, "127.0.0.1", resolve); });

    // 直接单元级验证 HyperswitchGateway.createOrder（esbuild 打包 src/services/payments.ts）
    bundleDir = path.join(SERVER_DIR, `.wp9-probe-cache-${Date.now()}`);
    fs.mkdirSync(bundleDir, { recursive: true });
    const bundleFile = path.join(bundleDir, "payments.mjs");
    await esbuild.build({
      stdin: {
        contents: `export { HyperswitchGateway } from ${JSON.stringify(path.join(SERVER_DIR, "src/services/payments.ts").replace(/\\/g, "/"))};`,
        resolveDir: SERVER_DIR, loader: "ts",
      },
      bundle: true, format: "esm", platform: "node", target: "node22",
      outfile: bundleFile, packages: "external",
      nodePaths: [NODE_MODULES_DIR], logLevel: "silent",
    });
    const payMod = await import(pathToFileURL(bundleFile).href);
    // ---- 1. U-124：单元级 return_url + git 基线说明 ----
    hsBodySeen = null;
    const unitGw = new payMod.HyperswitchGateway({ url: HS_BASE + "/", apiKey: "unit-key", profileId: "pro_unit", webhookSecret: "" });
    const unitRes = await unitGw.createOrder({ orderId: "MXWP9UNIT-01", amountCents: 990, channel: "wechat", publicOrigin: BASE + "/" });
    const unitRet = new URL(hsBodySeen.return_url);
    check("U-124 单元：createOrder 请求体 return_url pathname === '/account' 且保留 ?pay=<orderId>",
      unitRet.pathname === "/account" && unitRet.searchParams.get("pay") === "MXWP9UNIT-01" && !hsBodySeen.cancel_url,
      JSON.stringify({ return_url: hsBodySeen.return_url }));
    check("U-124 单元：无 cancel_url 或其它 /status 回跳字段", !JSON.stringify(hsBodySeen).includes("/status"), JSON.stringify(hsBodySeen));

    let gitBaselineNote = "git show 不可用（跳过）";
    try {
      const headSrc = execFileSync("git", ["show", "HEAD:server/src/services/payments.ts"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const m = headSrc.match(/const returnUrl = `([^`]+)`;/);
      gitBaselineNote = `当前 HEAD 源码 returnUrl 模板 = ${m ? m[1] : "(未匹配)"}（修复前 HEAD 历史值为 /status?pay=...，已下线页实测 404 见下）`;
    } catch { /* ignore */ }
    console.log("  [基线] " + gitBaselineNote);

    // ---- 起真实 dist/index.js（hyperswitch 驱动指向本地 mock） ----
    const env = {
      ...process.env,
      PATH: NODE_DIR + path.delimiter + (process.env.PATH || ""),
      NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
      PORT: String(PORT), NODE_ENV: "development", MOOX_HOST: "127.0.0.1",
      MOOX_DB_PATH: path.join(TMP, "moox.db"), MOOX_ORIGIN: BASE, MOOX_BASE_URL: BASE,
      MOOX_AUTH_SECRET: SECRET, MOOX_AUTO_APPROVE_SIGNUP: "1",
      MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0", MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
      ADMIN_BOOTSTRAP_EMAIL: ADMIN_EMAIL,
      MOOX_PAY_DRIVER: "hyperswitch",
      MOOX_HYPERSWITCH_URL: HS_BASE, MOOX_HYPERSWITCH_API_KEY: "wp9-mock-key",
      MOOX_HYPERSWITCH_PROFILE_ID: "pro_wp9", MOOX_HYPERSWITCH_WEBHOOK_SECRET: "",
    };
    delete env.MOOX_MODE;
    delete env.MOOX_ALLOW_SANDBOX_PAY;
    srv = spawn(process.execPath, [DIST], { cwd: SERVER_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
    childrenPids.push(srv.pid);
    srv.stdout.on("data", (c) => srvLogs.push(c.toString()));
    srv.stderr.on("data", (c) => srvLogs.push(c.toString()));
    const t0 = Date.now();
    let healthy = false;
    // 冷启弹性：本机 EDR 下子进程模块加载/首次监听可达 60s+（sa-testops 实测 ~66s），预算 120s 且子进程早退即停
    while (Date.now() - t0 < 120000) {
      if (srv.exitCode !== null || srv.signalCode !== null) break;
      try { const r = await fetch(`${BASE}/api/v2/health`, { signal: AbortSignal.timeout(2500) }); if (r.ok) { healthy = true; break; } } catch { /* retry */ }
      await sleep(300);
    }
    if (!healthy) throw new Error("服务启动超时：" + srvLogs.join("").slice(-2000) + " exitCode=" + srv.exitCode);

    async function registerAndLogin(email, password, name) {
      const su = await api(BASE, "POST", "/api/v2/auth/sign-up/email", { body: { email, password, name } });
      if (su.status !== 200 && su.status !== 201) throw new Error("sign-up failed: " + su.text.slice(0, 200));
      await sleep(250);
      const otp = readOtp(TMP, "email-verification", email);
      const vf = await api(BASE, "POST", "/api/v2/auth/email-otp/verify-email", { body: { email, otp } });
      if (!vf.json?.token) throw new Error("verify failed: " + vf.text.slice(0, 200));
      const si = await api(BASE, "POST", "/api/v2/auth/sign-in/email", { body: { email, password } });
      const cookie = cookieHeaderFrom(si);
      const gs = await api(BASE, "GET", "/api/v2/auth/get-session", { headers: { Cookie: cookie } });
      return { cookie, userId: gs.json?.user?.id, role: gs.json?.user?.role };
    }

    const admin = await registerAndLogin(ADMIN_EMAIL, ADMIN_PWD, "WP9 Admin");
    const user = await registerAndLogin(USER_EMAIL, USER_PWD, "WP9 User");
    check("夹具：admin 角色就绪、普通用户注册登录成功", admin.role === "admin" && !!user.userId && (user.role ?? "user") !== "admin", JSON.stringify({ ar: admin.role, ur: user.role }));

    // 真实服务下订单：捕获服务端发往 Hyperswitch 的 return_url
    hsBodySeen = null;
    const ord = await api(BASE, "POST", "/api/v2/orders", {
      headers: { Cookie: user.cookie }, body: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "wp9_hs_order_1" },
    });
    const orderId = ord.json?.order?.id;
    const srvReturnUrl = hsBodySeen?.return_url || "";
    check("U-124 集成：POST /api/v2/orders（hyperswitch）下单成功（200/201）且 payKind=external",
      (ord.status === 200 || ord.status === 201) && !!orderId && ord.json?.order?.payKind === "external", `${ord.status} ${ord.text.slice(0, 250)}`);
    const srvRetU = srvReturnUrl ? new URL(srvReturnUrl) : null;
    check("U-124 集成：网关收到 return_url 指向 /account 而非 /status，且 ?pay=订单号",
      !!srvRetU && srvRetU.pathname === "/account" && srvRetU.searchParams.get("pay") === orderId && !srvReturnUrl.includes("/status"),
      srvReturnUrl);

    // 带真实用户 cookie 访问新旧两个地址
    const retRes = srvRetU ? await fetch(`${BASE}${srvRetU.pathname}${srvRetU.search}`, { headers: { Cookie: user.cookie }, redirect: "manual" }) : null;
    const retHtml = retRes ? await retRes.text() : "";
    check("U-124 存活：带用户会话 GET 新回跳地址 /account?pay=<id> → HTTP 200 HTML（非 404/302）",
      !!retRes && retRes.status === 200 && (retRes.headers.get("content-type") || "").includes("text/html") && /<html/i.test(retHtml),
      `${retRes?.status} ${retRes?.headers.get("content-type")}`);
    const oldStatus = await fetch(`${BASE}/status?pay=${encodeURIComponent(orderId || "SYN")}`, { headers: { Cookie: user.cookie }, redirect: "manual" });
    await oldStatus.text();
    check("U-124 红证据对照：同一用户会话 GET 旧回跳地址 /status?pay=... → HTTP 404 死链（证明修复必要性）",
      oldStatus.status === 404, String(oldStatus.status));

    // server/src 全局无残留返回给浏览器的硬编码 '/status' 页面死链
    const { execFileSync: exSync } = await import("node:child_process");
    let statusGrep = "";
    try {
      statusGrep = exSync("git", ["grep", "-n", "-E", "href: '/status|'/status\\?|\"/status\\?|redirect\\('/status", "--", "server/src"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { statusGrep = e.stdout || ""; }
    check("U-124 扫尾：server/src 无硬编码 '/status' 页面 href/redirect/query 死链（#/status 与 API 除外）", statusGrep.trim() === "", statusGrep);

    // smoke / wp1-sec-probe 不含 /status?pay 断言确认
    const smokeTxt = fs.readFileSync(path.join(SERVER_DIR, "scripts/smoke.mjs"), "utf8");
    const wp1Txt = fs.readFileSync(path.join(ROOT, "tests", "probes", "wp1-sec-probe.mjs"), "utf8");
    check("U-124 测试兼容：smoke.mjs 与 wp1-sec-probe.mjs 无 '/status?pay' 旧断言（无需改这两个文件）",
      !smokeTxt.includes("/status?pay") && !wp1Txt.includes("/status?pay"));

    // ---- 启动 Chromium ----
    process.env.NO_PROXY = "127.0.0.1,localhost";
    process.env.no_proxy = "127.0.0.1,localhost";
    const { chromium } = await import(pathToFileURL(findUpAsset(path.join(".e2e-tools", "node_modules", "playwright-core", "index.mjs"), ROOT)).href);
    browser = await chromium.launch({
      executablePath: findUpAsset(path.join(".chromium-e2e", "chrome-win", "chrome.exe"), ROOT),
      headless: true,
      env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
    });
    const mkCtx = async (cookie) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      const cookies = pwCookiesFromHeader(cookie).map((c) => ({ ...c, url: BASE }));
      await ctx.addCookies(cookies);
      return ctx;
    };

    // ---- 2. U-110 features.js 配额提示与 -1 保存 ----
    const featuresJsSrc = fs.readFileSync(path.join(SERVER_DIR, "src/web/console/pages/features.js"), "utf8");
    check("U-110 静态：features.js aiSummariesDaily min=-1、双语提示文案、提交校验允许 -1（其它权益字段保持 ≥0）",
      featuresJsSrc.includes("min: ek === 'aiSummariesDaily' ? '-1' : '0'")
      && featuresJsSrc.includes("0 = 禁用，-1 = 不限") && featuresJsSrc.includes("0 = disabled, -1 = unlimited")
      && featuresJsSrc.includes("ek === 'aiSummariesDaily' ? n < -1 : n < 0"), "");

    const adminCtx = await mkCtx(admin.cookie);
    const fpage = await adminCtx.newPage();
    const fErrs = [];
    fpage.on("pageerror", (e) => fErrs.push(String(e?.message || e)));
    await fpage.goto(`${BASE}/console#/features`, { waitUntil: "networkidle" });
    await fpage.waitForSelector(".c-plan-edit .c-form-grid", { timeout: 20000 });
    await fpage.waitForFunction(() => [...document.querySelectorAll(".c-plan-edit input.inp[type=number]")].some((i) => i.min === "-1"), null, { timeout: 15000 });

    const uiCheck = await fpage.evaluate(() => {
      const out = { plans: [], grids: [] };
      for (const card of document.querySelectorAll(".c-plan-edit")) {
        const planKey = card.querySelector("code.cell-mono")?.textContent?.trim() || "";
        const fields = [...card.querySelectorAll(".c-form-grid > .kt-field")];
        const infos = fields.map((fw) => {
          const inp = fw.querySelector("input.inp");
          const hint = fw.querySelector(".hint");
          const label = fw.querySelector("label");
          return { type: inp?.type, min: inp?.min, label: label?.textContent || "", hintText: hint?.textContent || "", hasHint: !!hint };
        });
        // 权益数字三项 = fields 的后三项（前三是名称/月价/年价）
        const aiF = fields[3], devF = fields[4], capF = fields[5];
        const aiInp = aiF.querySelector("input"), devInp = devF.querySelector("input"), capInp = capF.querySelector("input");
        const aiOrigVal = aiInp.value, devOrigVal = devInp.value;
        aiInp.value = "-1";
        aiInp.dispatchEvent(new Event("input", { bubbles: true }));
        const validNeg1 = aiInp.checkValidity() && aiInp.value === "-1";
        aiInp.value = "-2";
        const invalidNeg2 = !aiInp.checkValidity() && aiInp.validity.rangeUnderflow;
        aiInp.value = "0";
        const validZero = aiInp.checkValidity();
        devInp.value = "-1";
        const devRejectsNeg1 = !devInp.checkValidity();
        devInp.value = String(Math.max(0, Number(devInp.defaultValue) || 2));
        out.plans.push({
          planKey,
          aiMin: infos[3]?.min, devMin: infos[4]?.min, capMin: infos[5]?.min,
          aiHint: infos[3]?.hintText, devHasHint: infos[4]?.hasHint, capHasHint: infos[5]?.hasHint,
          validNeg1, invalidNeg2, validZero, devRejectsNeg1,
        });

        // getComputedStyle 栅格与对齐三问核验（默认 zh 文案态）；先滚入视口确保 elementFromPoint 坐标有效
        const grid = card.querySelector(".c-form-grid");
        grid.scrollIntoView({ block: "center" });
        const gcs = getComputedStyle(grid);
        const fieldRows = [...grid.children].map((fw) => {
          const l = fw.querySelector("label"), inp = fw.querySelector("input.inp"), hint = fw.querySelector(".hint");
          const lr = l.getBoundingClientRect(), ir = inp.getBoundingClientRect();
          const hr = hint ? hint.getBoundingClientRect() : null;
          const hit = document.elementFromPoint(ir.left + ir.width / 2, ir.top + ir.height / 2);
          const hcs = hint ? getComputedStyle(hint) : null;
          return { labelLeft: lr.left, labelTop: lr.top, labelRight: lr.right, inpLeft: ir.left, inpRight: ir.right, inpTop: ir.top, inpBottom: ir.bottom, inpW: ir.width, inpH: ir.height, hintText: hint?.textContent || "", hintTop: hr?.top ?? null, hintBottom: hr?.bottom ?? null, hintVisible: !!hint && hcs.display !== "none" && hr.height > 0 && hcs.visibility !== "hidden", inputHitOk: hit === inp || inp.contains(hit) };
        });
        out.grids.push({ planKey, display: gcs.display, fieldRows });
        aiInp.value = aiOrigVal;
        devInp.value = devOrigVal;
      }
      return out;
    });
    check("U-110 DOM：所有方案 aiSummariesDaily min='-1' 且仅该字段带配额提示（devices/capacityMB min='0' 不写反）",
      uiCheck.plans.length >= 2 && uiCheck.plans.every((p) => p.aiMin === "-1" && p.devMin === "0" && p.capMin === "0" && p.aiHint.includes("-1") && p.aiHint.includes("0") && !p.devHasHint && !p.capHasHint),
      JSON.stringify(uiCheck.plans.map((p) => ({ k: p.planKey, a: p.aiMin, h: p.aiHint }))));
    check("U-110 DOM：aiSummariesDaily 输入 -1 checkValidity()=true，-2 rangeUnderflow=false 被拦，0 合法；devices 拒绝 -1",
      uiCheck.plans.every((p) => p.validNeg1 && p.invalidNeg2 && p.validZero && p.devRejectsNeg1), JSON.stringify(uiCheck.plans));

    let gridAlignOk = true;
    const gridDiag = [];
    for (const g of uiCheck.grids) {
      if (g.display !== "grid") gridAlignOk = false;
      const rows = g.fieldRows;
      const w0 = rows[0].inpW, h0 = rows[0].inpH;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        // 每个控件 label 左缘 === input 左缘（同列左对齐），input 尺寸一致，中心不被遮挡
        if (Math.abs(r.labelLeft - r.inpLeft) > 1 || Math.abs(r.inpW - w0) > 1 || Math.abs(r.inpH - h0) > 1 || !r.inputHitOk) gridAlignOk = false;
        if (r.hintText && (!r.hintVisible || r.hintTop < r.inpBottom - 1)) gridAlignOk = false;
        if (!r.hintText && r.hintTop !== null) gridAlignOk = false;
        // 同 grid 行内（labelTop 差 <2）顶缘对齐一致，无交叉重叠
        for (let j = i + 1; j < rows.length; j++) {
          const s = rows[j];
          if (Math.abs(s.labelTop - r.labelTop) < 2) {
            if (Math.abs(s.inpTop - r.inpTop) > 1) gridAlignOk = false;
          } else if (s.inpTop > r.inpTop) {
            // s 在下一行：上一行 hint 底缘不得压到下一行 label 顶缘（不重叠）
            if (r.hintBottom != null && r.hintBottom > s.labelTop + 1) gridAlignOk = false;
          }
        }
      }
      gridDiag.push({ plan: g.planKey, tops: rows.map((r) => Math.round(r.inpTop)), lefts: rows.map((r) => Math.round(r.inpLeft)) });
    }
    check("U-110 计算样式：.c-form-grid display=grid、同行 label/input 顶缘对齐、同宽同高、hint 可见且不压下一行、中心无遮挡",
      gridAlignOk, JSON.stringify(gridDiag));

    // 英文提示文案检查
    const enCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await enCtx.addInitScript(() => { try { localStorage.setItem("mxWebLang", "en"); } catch { /* ignore */ } });
    await enCtx.addCookies(pwCookiesFromHeader(admin.cookie).map((c) => ({ ...c, url: BASE })));
    const enPage = await enCtx.newPage();
    await enPage.goto(`${BASE}/console#/features`, { waitUntil: "networkidle" });
    await enPage.waitForSelector(".c-plan-edit .c-form-grid .hint", { timeout: 20000 });
    const enHintOk = await enPage.evaluate(() => {
      const hints = [...document.querySelectorAll(".c-plan-edit .c-form-grid .hint")].map((e) => e.textContent);
      return hints.length >= 2 && hints.every((t) => t.includes("0 = disabled, -1 = unlimited"));
    });
    check("U-110 双语：mxWebLang=en 时配额提示显示英文且不含中文硬编码混排", enHintOk, "");
    await enCtx.close();

    // 真实点击保存 pro 方案 aiSummariesDaily = -1 → 服务端持久化回读 -1
    const proCardIdx = await fpage.evaluate(() => {
      const cards = [...document.querySelectorAll(".c-plan-edit")];
      const idx = cards.findIndex((c) => c.querySelector("code.cell-mono")?.textContent?.trim() === "pro");
      const cardsAll = cards;
      cardsAll.forEach((c) => c.setAttribute("data-wp9-plan", c.querySelector("code.cell-mono")?.textContent?.trim() || ""));
      return idx;
    });
    check("U-110 保存准备：定位 pro 方案卡片", proCardIdx >= 0, String(proCardIdx));
    const proAiInp = fpage.locator('.c-plan-edit[data-wp9-plan="pro"] .c-form-grid > .kt-field').nth(3).locator("input.inp");
    await proAiInp.fill("-1");
    await fpage.evaluate(() => {
      const card = document.querySelector('.c-plan-edit[data-wp9-plan="pro"]');
      card.scrollIntoView({ block: "start", behavior: "instant" });
      window.scrollBy(0, -110); // 避开 sticky 顶栏遮挡卡片头部与输入框
    });
    await fpage.waitForTimeout(200);
    await fpage.screenshot({ path: SHOT_PATH, fullPage: false });
    check("U-110 截图已落盘", fs.existsSync(SHOT_PATH) && fs.statSync(SHOT_PATH).size > 10000, SHOT_PATH);

    // 找不在 .kt-card 内的底部保存按钮
    const saveHandle = await fpage.evaluateHandle(() => [...document.querySelectorAll("button.kt-btn.primary")].find((b) => !b.closest(".kt-card")));
    const saveEl = saveHandle.asElement();
    if (saveEl) await saveEl.scrollIntoViewIfNeeded();
    const [saveResp] = await Promise.all([
      fpage.waitForResponse((r) => r.url().includes("/api/v2/admin/config") && r.request().method() === "POST", { timeout: 15000 }),
      saveEl ? saveEl.click() : Promise.reject(new Error("save button not found")),
    ]);
    const reqBody = saveResp.request().postDataJSON();
    check("U-110 保存：点击保存发出 POST /api/v2/admin/config 200 且 pro.aiSummariesDaily=-1（未被 n<0 拦截）",
      saveResp.status() === 200 && reqBody?.plans?.pro?.entitlements?.aiSummariesDaily === -1,
      `${saveResp.status()} ${JSON.stringify(reqBody?.plans?.pro?.entitlements)}`);
    const stAfter = await api(BASE, "GET", "/api/v2/admin/state", { headers: { Cookie: admin.cookie } });
    check("U-110 持久化：/api/v2/admin/state 回读 pro.entitlements.aiSummariesDaily === -1",
      stAfter.status === 200 && stAfter.json?.plans?.pro?.entitlements?.aiSummariesDaily === -1,
      String(stAfter.json?.plans?.pro?.entitlements?.aiSummariesDaily));
    check("U-110 页面无 pageerror", fErrs.length === 0, fErrs.join(";"));
    await adminCtx.close();

    // ---- 3. shell.js render403 链接与跳转 ----
    const userCtx = await mkCtx(user.cookie);
    const upage = await userCtx.newPage();
    const uErrs = [];
    upage.on("pageerror", (e) => uErrs.push(String(e?.message || e)));
    await upage.goto(`${BASE}/console`, { waitUntil: "networkidle" });
    await upage.waitForSelector(".c-f403", { timeout: 20000 });
    const hrefs = await upage.evaluate(() => ({
      brand: document.querySelector("a.c-side-brand")?.getAttribute("href"),
      actionHrefs: [...document.querySelectorAll(".c-f403-actions a")].map((a) => a.getAttribute("href")),
      rawHtmlHasOld: document.getElementById("side").innerHTML.includes('href="/ai"'),
    }));
    check("403 壳 DOM：品牌 href='/app'、动作链接精确为 ['/login', '/assistant']",
      hrefs.brand === "/app" && JSON.stringify(hrefs.actionHrefs) === JSON.stringify(["/login", "/assistant"]),
      JSON.stringify(hrefs));
    // 目标页面普通用户均可达 200
    for (const p of ["/app", "/assistant"]) {
      const r = await fetch(`${BASE}${p}`, { headers: { Cookie: user.cookie }, redirect: "manual" });
      await r.text();
      check(`403 壳目标可达：普通用户 GET ${p} → 200`, r.status === 200, String(r.status));
    }
    // 点击「退出登录」按钮 → 吊销会话并落 /login（无 next=%2Fconsole 死循环参数）
    await Promise.all([
      upage.waitForURL((u) => new URL(u).pathname === "/login", { timeout: 20000 }),
      upage.locator(".c-f403-actions button").click(),
    ]);
    await upage.waitForTimeout(500);
    const afterLogout = new URL(upage.url());
    check("403 壳退出：location.replace 落 '/login' 且无 next=%2Fconsole 参数、不循环回 403",
      afterLogout.pathname === "/login" && !afterLogout.search.includes("next") && !upage.url().includes("console"),
      upage.url());
    check("403 壳页面无 pageerror", uErrs.length === 0, uErrs.join(";"));
    await userCtx.close();

    // ---- 5. P-120 死 handler 与死导出实证 ----
    // chrome 桩加载真实 background.js（在独立子进程执行避免污染探针主进程模块缓存/定时器）
    const swScript = `
      import path from 'node:path';
      import { pathToFileURL } from 'node:url';
      const ROOT = ${JSON.stringify(ROOT)};
      const store = new Map();
      store.set('settings', { contextMenuEnabled: 'on', mxLang: 'zh', trashAutoPurgeDays: 0, updatedAt: 1 });
      const listeners = { message: [] };
      const clone = (v) => (typeof v === 'undefined' ? v : JSON.parse(JSON.stringify(v)));
      const storageLocal = {
        async get(keys) {
          if (keys == null) return clone(Object.fromEntries(store));
          if (typeof keys === 'string') return { [keys]: clone(store.get(keys)) };
          const out = {}; for (const [k, d] of Object.entries(keys)) out[k] = store.has(k) ? clone(store.get(k)) : clone(d); return out;
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, clone(v)); },
        async remove(k) { for (const x of [].concat(k)) store.delete(x); },
      };
      globalThis.chrome = {
        runtime: { id: 'test-ext', lastError: null, getURL: (p) => 'chrome-extension://test-ext/' + String(p).replace(/^\\//, ''), getManifest: () => ({}), onMessage: { addListener: (f) => listeners.message.push(f) }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, sendMessage: async () => undefined },
        storage: { local: storageLocal, session: storageLocal, onChanged: { addListener() {} } },
        alarms: { get: (n, cb) => { if (cb) cb(undefined); }, create() {}, clear: async () => true, onAlarm: { addListener() {} } },
        contextMenus: { removeAll: async () => {}, create: (o, cb) => { if (cb) cb(); }, update() {}, onClicked: { addListener() {} } },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setIcon: async () => {}, setTitle: async () => {} },
        tabs: { query: async () => [], get: async () => ({}), create: async () => ({}), update: async () => ({}), sendMessage: async () => undefined, onActivated: { addListener() {} }, onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
        windows: { getLastFocused: async () => ({ id: 1, tabs: [] }), getAll: async () => [], update: async () => ({}), onFocusChanged: { addListener() {} } },
        omnibox: { onInputChanged: { addListener() {} }, onInputEntered: { addListener() {} } },
        i18n: { getMessage: () => '' }, notifications: { create() {}, onClicked: { addListener() {} } },
        scripting: { executeScript: async () => [], registerContentScripts: async () => {}, unregisterContentScripts: async () => {} },
        permissions: { request: async () => true, contains: async () => true },
        commands: { onCommand: { addListener() {} } },
      };
      await import(pathToFileURL(path.join(ROOT, 'js/background.js')).href);
      await new Promise((r) => setTimeout(r, 150));
      const reply = (msg) => new Promise((resolve) => {
        let done = false;
        const send = (v) => { if (!done) { done = true; resolve({ replied: true, value: v }); } };
        const ret = listeners.message[0](msg, { id: 'test-ext' }, send);
        if (ret !== true) setTimeout(() => { if (!done) { done = true; resolve({ replied: false, value: 'no_reply', ret }); } }, 80);
        setTimeout(() => { if (!done) { done = true; resolve({ replied: false, value: 'timeout', ret }); } }, 1500);
      });
      const removedTypes = ['ui.openReadLater', 'ui.openAiPage', 'ai.retrySummarize', 'ai.ask'];
      const removedRes = {};
      for (const t of removedTypes) removedRes[t] = await reply({ type: t, data: {} });
      const alive = await reply({ type: 'alive' });
      const purge = await reply({ type: 'trash.purgeNow' });
      const syncAuto = await reply({ type: 'sync.auto' });
      const aiMod = await import(pathToFileURL(path.join(ROOT, 'js/ai.js')).href);
      const dbgMod = await import(pathToFileURL(path.join(ROOT, 'js/debug-log.js')).href);
      console.log('WP9_SW_JSON:' + JSON.stringify({
        removedRes, alive, purge, syncAuto,
        aiExports: { ask: typeof aiMod.ask, fetchPageRich: typeof aiMod.fetchPageRich, richFromHtml: typeof aiMod.richFromHtml, chatExportAbsent: typeof aiMod.chat },
        dbgExports: { dbgInit: typeof dbgMod.dbgInit, dbgWarn: typeof dbgMod.dbgWarn, dbgLog: typeof dbgMod.dbgLog, dbgSetEnabled: typeof dbgMod.dbgSetEnabled },
      }));
      process.exit(0);
    `;
    const swChild = spawn(process.execPath, ["--input-type=module", "-e", swScript], { cwd: ROOT, env: { ...process.env, NO_PROXY: "127.0.0.1,localhost" }, stdio: ["ignore", "pipe", "pipe"] });
    swChildProc = swChild;
    childrenPids.push(swChild.pid);
    let swOut = "", swErr = "";
    swChild.stdout.on("data", (c) => { swOut += c; });
    swChild.stderr.on("data", (c) => { swErr += c; });
    await new Promise((resolve) => { swChild.on("exit", resolve); setTimeout(resolve, 25000); });
    const swLine = swOut.split("\n").find((l) => l.startsWith("WP9_SW_JSON:"));
    const swJson = swLine ? JSON.parse(swLine.slice("WP9_SW_JSON:".length)) : null;
    check("P-120 SW 实测：4 个已删 handler 均不在路由表（不占用消息通道/无业务响应）",
      !!swJson && Object.values(swJson.removedRes).every((r) => r.replied === false && r.value === "no_reply"),
      JSON.stringify(swJson?.removedRes || swErr.slice(-400)));
    check("P-120 保留项实测：alive、trash.purgeNow、sync.auto 正常响应",
      !!swJson && swJson.alive?.value?.data === "alive" && swJson.purge?.replied === true && swJson.syncAuto?.replied === true,
      JSON.stringify({ alive: swJson?.alive, purge: swJson?.purge, syncAuto: swJson?.syncAuto }));
    check("P-120 导出清理实测：ai.js 无 ask/fetchPageRich（保留 richFromHtml），debug-log 无 dbgLog/dbgSetEnabled（保留 dbgInit/dbgWarn）",
      !!swJson && swJson.aiExports.ask === "undefined" && swJson.aiExports.fetchPageRich === "undefined" && swJson.aiExports.richFromHtml === "function"
      && swJson.dbgExports.dbgLog === "undefined" && swJson.dbgExports.dbgSetEnabled === "undefined"
      && swJson.dbgExports.dbgInit === "function" && swJson.dbgExports.dbgWarn === "function",
      JSON.stringify(swJson ? { ai: swJson.aiExports, dbg: swJson.dbgExports } : null));

    // 服务端已删死导出源码确认 + sessionsUsage 保留确认
    const svcSrc = (rel) => fs.readFileSync(path.join(SERVER_DIR, "src", rel), "utf8");
    check("P-120 服务端：syncUsage/listOrdersForAdmin/normalizeProtocol/ENTITLEMENT_KEYS 已删除；sessionsUsage 因 wp4-ai-probe 引用保留",
      !/export function syncUsage\b/.test(svcSrc("services/sync.ts"))
      && !/export function listOrdersForAdmin\b/.test(svcSrc("services/orders.ts"))
      && !/export function normalizeProtocol\b/.test(svcSrc("services/channels.ts"))
      && !/export const ENTITLEMENT_KEYS\b/.test(svcSrc("services/features.ts"))
      && /export function sessionsUsage\b/.test(svcSrc("services/ai-sessions.ts")));

    // ---- 4. P-121 / N-121 消除 FALLBACK 多轨后改为单源契约断言 ----
    // sync.js 顶层静态 import 唯一共享源 shared/sync-list-merge.js，不再保留本地 FALLBACK_LIST_MERGE 副本。
    const syncSrc = fs.readFileSync(path.join(ROOT, "js/sync.js"), "utf8");
    const staticImportOk = /^import\s*\{[^}]*\bmergeListSets\b[^}]*\}\s*from\s*['"]\.\.\/shared\/sync-list-merge\.js['"]/m.test(syncSrc);
    check("单源契约：sync.js 顶层静态 import ../shared/sync-list-merge.js 且不再含本地 FALLBACK_LIST_MERGE 副本定义",
      staticImportOk && !/const\s+FALLBACK_LIST_MERGE\s*=/.test(syncSrc) && !syncSrc.includes("_listMergeModP"),
      JSON.stringify({ staticImportOk, hasFallbackDef: /const\s+FALLBACK_LIST_MERGE\s*=/.test(syncSrc) }));
    const sharedMod = await import(pathToFileURL(path.join(ROOT, "shared/sync-list-merge.js")).href);
    check("单源契约：shared/sync-list-merge.js 导出 mergeListSets / mergeTombMaps 为函数",
      typeof sharedMod.mergeListSets === "function" && typeof sharedMod.mergeTombMaps === "function", "");

    const NOW = 1_800_000_000_000;
    const DAY = 86_400_000;
    // 独立参考模型（按 shared/sync-list-merge.js 文档契约独立实现）做差分，保持 LWW/墓碑行为检验强度
    const TOMB_SKEW = 5 * 60 * 1000, TOMB_GC = 90 * 86400000;
    const refVer = (l) => { const v = Number(l && (l.updatedAt || l.time) || 0); return Number.isFinite(v) && v > 0 ? v : 0; };
    const refSan = (raw, maxT) => {
      const o = {};
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return o;
      for (const [k, v] of Object.entries(raw)) {
        if (k === "__proto__" || k === "prototype" || k === "constructor") continue;
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || (Number.isFinite(maxT) && v > maxT)) continue;
        o[k] = v;
      }
      return o;
    };
    const refMerge = (localLists, remoteLists, localTombs = {}, remoteTombs = {}, opts = {}) => {
      const o = typeof opts === "number" ? { now: opts } : (opts || {});
      const now = Number(o.now) || Date.now(), exp = Number(o.exportedAt) || 0;
      const lT = refSan(localTombs, now + TOMB_SKEW), rT = refSan(remoteTombs, Math.min(now, exp || now) + TOMB_SKEW);
      const tombstones = {};
      const cutoff = now - TOMB_GC;
      for (const k of new Set([...Object.keys(lT), ...Object.keys(rT)])) {
        const t = Math.max(lT[k] || 0, rT[k] || 0);
        if (t >= cutoff) tombstones[k] = t;
      }
      const dedup = (arr) => { const m = new Map(); for (const it of Array.isArray(arr) ? arr : []) { if (!it || typeof it !== "object" || it._id == null) continue; const k = String(it._id); const p = m.get(k); if (!p || refVer(it) > refVer(p)) m.set(k, it); } return m; };
      const lm = dedup(localLists), rm = dedup(remoteLists), keys = [...lm.keys()];
      for (const k of rm.keys()) if (!lm.has(k)) keys.push(k);
      const lists = [], toPut = [], toDelete = [];
      for (const k of keys) {
        const ll = lm.get(k), rl = rm.get(k), t = tombstones[k] || 0;
        const lok = !!ll && !(t > refVer(ll)), rok = !!rl && !(t > refVer(rl));
        let w = null;
        if (lok && rok) w = refVer(rl) > refVer(ll) ? rl : ll; else if (lok) w = ll; else if (rok) w = rl;
        if (w) lists.push(w);
        if (ll && (!w || (w === rl && ll._id !== rl._id))) toDelete.push(ll._id);
        if (w && w === rl) toPut.push(rl);
      }
      return { lists, tombstones, toPut, toDelete };
    };
    const v1 = sharedMod.mergeListSets([{ _id: "l", title: "local-old", updatedAt: NOW - 100 }], [{ _id: "l", title: "remote-new", updatedAt: NOW - 50 }], {}, {}, { now: NOW });
    const v2 = sharedMod.mergeListSets([{ _id: "t1", updatedAt: NOW - 100 }], [{ _id: "t1", updatedAt: NOW - 120 }], { t1: NOW - 50 }, {}, { now: NOW });
    const v3 = sharedMod.mergeListSets([{ _id: "t2", updatedAt: NOW - 100 }], [], { t2: NOW - 100 }, {}, { now: NOW });
    const v4 = sharedMod.mergeListSets([{ _id: "eq", title: "L", updatedAt: NOW - 100 }], [{ _id: "eq", title: "R", updatedAt: NOW - 100 }], {}, {}, { now: NOW });
    check("单源行为向量：LWW 新者胜、墓碑严格大于才删、墓碑==版本不杀、平局本地优先",
      v1.lists.length === 1 && v1.lists[0].title === "remote-new"
      && v2.lists.length === 0 && v2.toDelete.includes("t1")
      && v3.lists.length === 1
      && v4.lists.length === 1 && v4.lists[0].title === "L",
      JSON.stringify({ v1: v1.lists, v2l: v2.lists.length, v2d: v2.toDelete, v3: v3.lists.length, v4: v4.lists }));

    let seed = 20261226;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const pickV = (arr) => arr[Math.floor(rand() * arr.length)];
    const mkList = (i) => {
      const l = { _id: pickV([i, String(i), "list-" + (i % 6)]), title: "t" + i, time: NOW - Math.floor(rand() * 5) * DAY };
      const uMode = Math.floor(rand() * 5);
      if (uMode === 0) l.updatedAt = NOW - Math.floor(rand() * 4) * DAY;
      else if (uMode === 1) l.updatedAt = NOW - 5 * DAY;
      else if (uMode === 2) l.updatedAt = 0;
      else if (uMode === 3) l.updatedAt = -10;
      return l;
    };
    const mkTombs = () => {
      const t = {};
      const keys = ["0", "1", "2", "3", "4", "5", "list-1", "list-3", "__proto__", "constructor"];
      for (const k of keys) {
        if (rand() < 0.45) {
          t[k] = pickV([NOW - 1, NOW, NOW + 1000, NOW + 10 * 60 * 1000, NOW + 60 * 60 * 1000, NOW - 100 * DAY, NOW - 89 * DAY, 0, -5, "bad"]);
        }
      }
      return t;
    };
    const cases = [];
    cases.push([[], [], {}, {}, { now: NOW, exportedAt: NOW }]);
    cases.push([[{ _id: "a", updatedAt: NOW - 1000 }], [], { a: NOW - 1000 }, {}, { now: NOW, exportedAt: NOW }]);
    cases.push([[{ _id: "a", updatedAt: NOW - 1001 }], [], { a: NOW - 1000 }, {}, { now: NOW, exportedAt: NOW }]);
    cases.push([[{ _id: "a", time: 1000, updatedAt: 2000 }], [{ _id: "a", time: 5000 }], {}, {}, { now: NOW }]);
    cases.push([[{ _id: 123, updatedAt: 500 }], [{ _id: "123", updatedAt: 600 }], {}, {}, { now: NOW }]);
    cases.push([[{ _id: "x", updatedAt: 100 }], [{ _id: "x", updatedAt: 100 }], {}, {}, NOW]);
    cases.push([[{ _id: "m" }], [{ _id: "m", updatedAt: 9e15 }], {}, { m: 9e15 }, { now: NOW, exportedAt: NOW - DAY }]);
    cases.push([null, undefined, null, undefined, { now: NOW }]);
    for (let c = 0; c < 36; c++) {
      const n1 = Math.floor(rand() * 8), n2 = Math.floor(rand() * 8);
      const l = Array.from({ length: n1 }, (_, i) => (rand() < 0.1 ? null : mkList(i)));
      const r = Array.from({ length: n2 }, (_, i) => (rand() < 0.1 ? { noId: true } : mkList(i + (c % 3))));
      cases.push([l, r, mkTombs(), mkTombs(), c % 4 === 0 ? NOW - 1000 : { now: NOW - (c % 5) * 1000, exportedAt: c % 3 === 0 ? 0 : NOW - 2000 }]);
    }
    let diffFail = 0;
    for (let i = 0; i < cases.length; i++) {
      try {
        const got = sharedMod.mergeListSets(...cases[i]);
        const exp = refMerge(...cases[i]);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(got)), JSON.parse(JSON.stringify(exp)));
      } catch (e) { diffFail++; console.log(`    ref diff case #${i}: ${e.message.slice(0, 200)}`); }
    }
    check(`单源行为差分：${cases.length} 组 LWW/墓碑/平局/未来截断/GC/键类型样例与独立参考模型结果完全一致（0 偏差）`, diffFail === 0, `diffFail=${diffFail}`);

    // ---- 6. 词典 overwriteConfirm 中英检查 ----
    const { ZH } = await import(pathToFileURL(path.join(ROOT, "js/i18n/zh.js")).href);
    const { EN } = await import(pathToFileURL(path.join(ROOT, "js/i18n/en.js")).href);
    const zhv = ZH["opts.import.overwriteConfirm"], envVal = EN["opts.import.overwriteConfirm"];
    const sameKeys = Object.keys(ZH).length === Object.keys(EN).length && Object.keys(ZH).every((k) => k in EN);
    check("词典：opts.import.overwriteConfirm 中文含本地条目删除+云端同步+备份提示，英文对应准确，无换行且 zh/en 键集合一致",
      typeof zhv === "string" && typeof envVal === "string" && !zhv.includes("\n") && !envVal.includes("\n")
      && zhv.includes("本地条目") && zhv.includes("删除") && zhv.includes("云端") && zhv.includes("备份")
      && /deleted/i.test(envVal) && /sync to the cloud/i.test(envVal) && /back up/i.test(envVal) && zhv !== envVal && sameKeys,
      JSON.stringify({ zhv, env: envVal }));
  } catch (err) {
    console.error("WP9 探针异常中断：", err?.stack || err);
    check("探针主流程无未捕获异常", false, String(err?.message || err));
  } finally {
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
    if (srv && srv.exitCode === null && srv.signalCode === null) {
      const exited = new Promise((r) => srv.once("exit", () => r()));
      try { srv.kill("SIGTERM"); } catch { /* ignore */ }
      await Promise.race([exited, sleep(5000)]);
      if (srv.exitCode === null && srv.signalCode === null) { try { srv.kill("SIGKILL"); } catch { /* ignore */ } }
    }
    if (swChildProc && swChildProc.exitCode === null && swChildProc.signalCode === null) {
      try { swChildProc.kill("SIGKILL"); } catch { /* ignore */ }
    }
    if (mockHs) {
      try { mockHs.closeAllConnections?.(); } catch { /* ignore */ }
      if (mockHs.listening) await Promise.race([new Promise((r) => mockHs.close(() => r())), sleep(2000)]).catch(() => {});
    }
    if (bundleDir) { try { fs.rmSync(bundleDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    if (TMP) { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } }
  }

  console.log(`\nSUMMARY WP9-probe pass=${pass} fail=${fail} total=${pass + fail}`);
  fs.writeFileSync(OUT_LOG, logLines.join("\n") + "\n", "utf8");
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL", e?.stack || e);
  try { fs.writeFileSync(OUT_LOG, logLines.join("\n") + "\nFATAL " + String(e?.stack || e) + "\n", "utf8"); } catch { /* ignore */ }
  process.exit(1);
});
