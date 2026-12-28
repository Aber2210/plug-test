#!/usr/bin/env node
// WP4B Web 登录/注册/落地/pending 引导 + U-108 api() 超时/取消独立可重跑探针。
// 自起隔离临时 DB 的 dist/index.js（MOOX_AUTO_APPROVE_SIGNUP=0），驱动 .chromium-e2e Chromium。
// 运行：先 cd server && npm run build，再 node tests/probes/wp4b-web-probe.mjs（退出码 0=全绿）。
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const ROOT = path.dirname(SERVER_DIR);
const DIST = path.join(SERVER_DIR, "dist", "index.js");
const NODE_DIR = path.dirname(process.execPath);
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


const require = createRequire(path.join(SERVER_DIR, "package.json"));
const Database = require("better-sqlite3");
const { chromium } = await import(
  pathToFileURL(findUpAsset(path.join(".e2e-tools", "node_modules", "playwright-core", "index.mjs"), ROOT)).href
);

const PORT = await getFreePort();
const SLOW_PORT = await getFreePort(new Set([PORT]));
const BASE = `http://127.0.0.1:${PORT}`;
const SLOW_BASE = `http://127.0.0.1:${SLOW_PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wp4b-probe-"));
const ADMIN_EMAIL = `wp4b-admin-${Date.now()}@moox.test`;
const REG_EMAIL = `wp4b-reg-${Date.now()}@moox.test`;
const ADMIN_PWD = "AdminPass123x";
const USER_PWD = "MooxUser123x";
const OUT_JSON = process.env.WP4B_EVIDENCE_OUT
  || path.join(process.env.MOOX_PROBE_EVIDENCE_DIR || path.join(os.tmpdir(), "moox-probe-evidence", "wp4b-web-probe"), "WP4B-web-probe.json");
fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
const OUT_SHOT = path.join(path.dirname(OUT_JSON), "WP4B-login.png");
const OUT_GATE_SHOT = path.join(path.dirname(OUT_JSON), "WP4B-pending-gate.png");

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const failures = [];
const evidence = { base: BASE, pass: 0, fail: 0, computedStyles: {}, journeys: {}, apiTimeout: {}, links: {} };
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name} ${String(extra).slice(0, 300)}`); }
}

async function apiReq(method, p, { body, headers = {}, redirect = "manual" } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${p}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text, headers: res.headers };
}

function readOtp(type, email) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const file = path.join(TMP, "outbox", `${day}.json`);
  if (!fs.existsSync(file)) return null;
  const arr = JSON.parse(fs.readFileSync(file, "utf8"));
  return arr.filter((e) => e.type === type && e.email === email).at(-1)?.otp ?? null;
}

async function waitHealth(timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(`${BASE}/api/v2/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error("server not ready: " + srvLogs.join("").slice(-3000));
}

async function waitStylesReady(page) {
  await page.waitForFunction(() => {
    const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
    const main = document.querySelector("main");
    const mw = main ? getComputedStyle(main).maxWidth : "none";
    return links.length > 0 && links.every((l) => l.sheet && l.sheet.cssRules.length > 0) && mw !== "none";
  }, null, { timeout: 30000 });
}

// 慢响应 mock（真实 HTTP 流：先发 headers 延迟 body，专测 U-108 body 阶段超时；带 CORS credentials 头）
const slowServer = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", BASE);
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  if (req.url === "/slow-body") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.flushHeaders();
    setTimeout(() => { try { res.end(JSON.stringify({ late: true })); } catch { /* closed */ } }, 2500);
    return;
  }
  if (req.url === "/slow-headers") {
    setTimeout(() => { try { res.writeHead(200); res.end("{}"); } catch { /* closed */ } }, 4000);
    return;
  }
  if (req.url === "/bad-status") {
    res.writeHead(422, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "DEMO_ERR", message: "demo bad" } }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ from: "mock", ok: true }));
});

let srv = null;
let browser = null;
let db = null;
const srvLogs = [];
const openPages = [];

async function collectStyles(page, label, selectors) {
  return page.evaluate(({ label, selectors }) => {
    const rows = selectors.map((sel) => {
      const node = document.querySelector(sel);
      if (!node) return { sel, missing: true };
      const cs = getComputedStyle(node);
      const r = node.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        sel, width: Number(cs.width.replace("px", "")), height: Number(cs.height.replace("px", "")),
        rectWidth: r.width, rectHeight: r.height, left: r.left, right: r.right, top: r.top, display: cs.display,
        visible: cs.display !== "none" && r.width > 0 && r.height > 0,
        centerHitsSelf: !!hit && (hit === node || node.contains(hit)),
      };
    });
    return { label, rows };
  }, { label, selectors });
}
function assertUniformWidthsHeights(name, data, { compareToInputs = null, row = false } = {}) {
  const vis = data.rows.filter((r) => r.visible);
  check(`${name} 控件均可见`, vis.length === data.rows.length, JSON.stringify(data.rows));
  if (!vis.length) return;
  const w0 = vis[0].rectWidth, h0 = vis[0].rectHeight;
  const sameW = vis.every((r) => Math.abs(r.rectWidth - w0) < 0.6);
  const sameH = vis.every((r) => Math.abs(r.rectHeight - h0) < 0.6);
  check(`${name} 同宽同高`, sameW && sameH, JSON.stringify(vis));
  if (row) {
    const t0 = vis[0].top;
    check(`${name} 同行顶缘对齐`, vis.every((r) => Math.abs(r.top - t0) < 0.6), JSON.stringify(vis.map((r) => r.top)));
  } else {
    const left0 = vis[0].left;
    check(`${name} 左缘对齐`, vis.every((r) => Math.abs(r.left - left0) < 0.6), JSON.stringify(vis.map((r) => r.left)));
  }
  check(`${name} 中心无遮挡(elementFromPoint)`, vis.every((r) => r.centerHitsSelf), JSON.stringify(vis));
  if (compareToInputs) {
    const matched = vis.every((b) => Math.abs(b.rectWidth - compareToInputs.rectWidth) < 0.6 && Math.abs(b.rectHeight - compareToInputs.rectHeight) < 0.6);
    check(`${name} 按钮与输入框同宽同高`, matched, JSON.stringify({ buttons: vis.map((b) => [b.rectWidth, b.rectHeight]), input: [compareToInputs.rectWidth, compareToInputs.rectHeight] }));
  }
}

async function passwordLogin(page, email, pwd, expectedPath) {
  await waitStylesReady(page);
  await page.fill("#lg-email", email);
  await page.fill("#lg-pwd", pwd);
  const [resp] = await Promise.all([
    page.waitForNavigation({ timeout: 20000 }).catch(() => null),
    page.click("#lg-btn"),
  ]);
  await page.waitForURL((u) => new URL(u).pathname === expectedPath, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(500);
  const loginMsg = await page.evaluate(() => document.getElementById("lg-msg")?.textContent || "").catch(() => "");
  return { url: page.url(), status: resp ? resp.status() : null, loginMsg };
}

async function signOutPage(page) {
  try {
    await page.evaluate(async () => {
      await fetch("/api/v2/auth/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", credentials: "same-origin" }).catch(() => {});
    });
  } catch { /* ignore */ }
}

async function gotoLogin(page, pathAndQuery = "/login") {
  await page.goto(`${BASE}${pathAndQuery}`, { waitUntil: "networkidle" });
  await waitStylesReady(page);
  await page.waitForSelector("#lg-email", { state: "attached", timeout: 15000 });
}

async function main() {
  check("前置：dist/index.js 已构建", fs.existsSync(DIST), DIST);
  await new Promise((resolve, reject) => {
    slowServer.once("error", reject);
    slowServer.listen(SLOW_PORT, "127.0.0.1", resolve);
  });

  const env = {
    ...process.env,
    PATH: NODE_DIR + path.delimiter + (process.env.PATH || ""),
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    PORT: String(PORT),
    NODE_ENV: "development",
    MOOX_HOST: "127.0.0.1",
    MOOX_DB_PATH: path.join(TMP, "moox.db"),
    MOOX_ORIGIN: `${BASE},http://localhost:${PORT}`,
    MOOX_AUTH_SECRET: "wp4b-probe-secret-0123456789abcdef0123456789abcdef",
    MOOX_AUTO_APPROVE_SIGNUP: "0",
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0",
    MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
    MOOX_PAY_DRIVER: "sandbox",
    ADMIN_BOOTSTRAP_EMAIL: ADMIN_EMAIL,
  };
  delete env.MOOX_MODE;
  delete env.MOOX_ALLOW_SANDBOX_PAY;

  srv = spawn(process.execPath, [DIST], { cwd: SERVER_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
  srv.stdout.on("data", (c) => srvLogs.push(c.toString()));
  srv.stderr.on("data", (c) => srvLogs.push(c.toString()));
  await waitHealth();
  check("隔离服务启动（MOOX_AUTO_APPROVE_SIGNUP=0）", true);

  // ---- 1. 路由与重定向 HTTP 断言 ----
  const homeAnon = await apiReq("GET", "/");
  check("未登录 GET / → 302 /login（不塞 next=/console）", homeAnon.status === 302 && homeAnon.headers.get("location") === "/login", `${homeAnon.status} ${homeAnon.headers.get("location")}`);
  const aiGet = await apiReq("GET", "/ai");
  check("GET /ai → 302 /assistant", aiGet.status === 302 && aiGet.headers.get("location") === "/assistant", `${aiGet.status} ${aiGet.headers.get("location")}`);
  const aiSub = await apiReq("GET", "/ai/legacy?x=1");
  check("GET /ai/* → 302 /assistant", aiSub.status === 302 && aiSub.headers.get("location") === "/assistant");
  const admGet = await apiReq("GET", "/admin");
  check("GET /admin → 302 /console", admGet.status === 302 && admGet.headers.get("location") === "/console", `${admGet.status}`);
  const healthPub = await apiReq("GET", "/api/v2/health");
  check("公开 /api/v2/health 200 JSON", healthPub.status === 200 && !!healthPub.json, `${healthPub.status}`);
  const loginHtml = await apiReq("GET", "/login");
  check("/login 200 且无 /ai、/status 死链", loginHtml.status === 200 && !loginHtml.text.includes('href="/ai"') && !loginHtml.text.includes('href="/status"') && loginHtml.text.includes('href="/assistant"') && loginHtml.text.includes('href="/api/v2/health"'));

  // 管理员夹具（bootstrap email 建号即 admin，走真实注册+OTP 验证）
  const adminSu = await apiReq("POST", "/api/v2/auth/sign-up/email", { body: { email: ADMIN_EMAIL, password: ADMIN_PWD, name: "Admin" }, headers: { Origin: BASE } });
  check("admin 注册 2xx", adminSu.status >= 200 && adminSu.status < 300, adminSu.text.slice(0, 200));
  await sleep(150);
  const adminOtp = readOtp("email-verification", ADMIN_EMAIL);
  const adminVf = await apiReq("POST", "/api/v2/auth/email-otp/verify-email", { body: { email: ADMIN_EMAIL, otp: adminOtp }, headers: { Origin: BASE } });
  check("admin OTP 验证建会话", adminVf.status >= 200 && adminVf.status < 300 && typeof adminVf.json?.token === "string", adminVf.text.slice(0, 200));

  // Chromium 启动
  process.env.NO_PROXY = "127.0.0.1,localhost";
  process.env.no_proxy = "127.0.0.1,localhost";
  browser = await chromium.launch({
    executablePath: findUpAsset(path.join(".chromium-e2e", "chrome-win", "chrome.exe"), ROOT),
    headless: true,
    env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
  });

  const newPage = async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e?.message || e)));
    openPages.push({ ctx, page, errs });
    return { ctx, page, errs };
  };

  // ---- 2. 管理员密码登录默认落地 + 登录页计算样式 ----
  const admin1 = await newPage();
  await gotoLogin(admin1.page, "/login");
  evidence.journeys.adminLoginStart = admin1.page.url();
  const pwdStyles = await collectStyles(admin1.page, "pwd", ["#lg-email", "#lg-pwd"]);
  const btnStyles = await collectStyles(admin1.page, "pwdBtn", ["#lg-btn"]);
  assertUniformWidthsHeights("密码表单输入框", pwdStyles);
  assertUniformWidthsHeights("密码提交按钮", btnStyles, { compareToInputs: pwdStyles.rows[0] });
  evidence.computedStyles.passwordInputs = pwdStyles.rows;
  evidence.computedStyles.passwordButton = btnStyles.rows;
  const labelLefts = await admin1.page.evaluate(() => ["l-email", "l-pwd"].map((id) => document.getElementById(id).getBoundingClientRect().left));
  evidence.computedStyles.labelLefts = labelLefts;
  check("标签左缘与输入框/按钮左缘对齐", labelLefts.every((l) => Math.abs(l - pwdStyles.rows[0].left) < 0.6), JSON.stringify({ labelLefts, inputLeft: pwdStyles.rows[0].left }));
  const tabStyles = await collectStyles(admin1.page, "tabs", ["#tab-pwd", "#tab-otp", "#tab-reg", "#tab-reset"]);
  const tabTexts = await admin1.page.evaluate(() => ["tab-pwd", "tab-otp", "tab-reg", "tab-reset"].map((id) => document.getElementById(id).textContent.trim()));
  check("四个模式标签文案齐全且已翻译", tabTexts.every((s) => s.length > 0 && !s.startsWith("login.")), JSON.stringify(tabTexts));
  assertUniformWidthsHeights("四个模式标签", tabStyles, { row: true });
  evidence.computedStyles.tabs = tabStyles.rows;
  await admin1.page.screenshot({ path: OUT_SHOT, fullPage: true });

  const admLand = await passwordLogin(admin1.page, ADMIN_EMAIL, ADMIN_PWD, "/console");
  evidence.journeys.adminDefaultLanding = admLand;
  check("admin 无 next 密码登录默认落 /console 且非 403", new URL(admLand.url).pathname === "/console" && admLand.status === 200, JSON.stringify(admLand));
  check("admin 密码登录无 pageerror", admin1.errs.length === 0, admin1.errs.join(";"));
  await admin1.ctx.close();

  const admin2 = await newPage();
  await gotoLogin(admin2.page, `/login?next=${encodeURIComponent("/assistant")}`);
  const admNext = await passwordLogin(admin2.page, ADMIN_EMAIL, ADMIN_PWD, "/assistant");
  evidence.journeys.adminNextAssistant = admNext;
  check("admin next=/assistant 登录后回跳 /assistant（200）", new URL(admNext.url).pathname === "/assistant" && admNext.status === 200, JSON.stringify(admNext));
  await admin2.ctx.close();

  // ---- 3. 普通用户注册 → pending 专属视图 → 审批 → 刷新恢复 ----
  const u = await newPage();
  await gotoLogin(u.page, "/login");
  await u.page.click("#lg-reg");
  check("点击底部注册入口 1 次到达可用注册表单", await u.page.locator("#pane-reg").isVisible(), "pane-reg not visible");
  await u.page.fill("#lg-reg-email", REG_EMAIL);
  await u.page.fill("#lg-reg-pwd", USER_PWD);
  await u.page.fill("#lg-reg-pwd2", USER_PWD);
  await u.page.click("#lg-reg-btn");
  await u.page.locator("#reg-verify").waitFor({ state: "visible", timeout: 15000 });
  check("注册提交后展示邮箱验证码输入区", await u.page.locator("#lg-reg-otp").isVisible(), await u.page.locator("#lg-msg").innerText());
  const regStyle = await collectStyles(u.page, "reg", ["#lg-reg-email", "#lg-reg-pwd", "#lg-reg-pwd2", "#lg-reg-otp"]);
  const regBtn = await collectStyles(u.page, "regBtn", ["#lg-reg-btn", "#lg-reg-verify-btn"]);
  assertUniformWidthsHeights("注册表单全部输入框", regStyle);
  assertUniformWidthsHeights("注册表单提交/验证按钮", regBtn, { compareToInputs: regStyle.rows[0] });
  evidence.computedStyles.registerInputs = regStyle.rows;
  evidence.computedStyles.registerButtons = regBtn.rows;

  await sleep(150);
  const regOtp = readOtp("email-verification", REG_EMAIL);
  check("outbox 取到注册验证码", typeof regOtp === "string" && regOtp.length === 6, `otp=${regOtp}`);
  await u.page.fill("#lg-reg-otp", regOtp);
  let sessionPollCount = 0;
  u.page.on("request", (req) => { if (req.url().includes("/auth/get-session")) sessionPollCount++; });
  await u.page.click("#lg-reg-verify-btn");
  await u.page.locator('#account-gate-card[data-gate-kind="pending"]').waitFor({ state: "visible", timeout: 15000 });
  await u.page.waitForTimeout(300);
  const gateText = await u.page.locator("#account-gate-card").innerText();
  check("OTP 验证后进入 pending 专属待审核视图（含邮箱）", gateText.includes("待管理员审核") && gateText.includes(REG_EMAIL), gateText);
  sessionPollCount = 0;
  await u.page.waitForTimeout(1300);
  evidence.journeys.pendingIdleGetSessionRequests = sessionPollCount;
  check("待审核视图无自动轮询（1.3s 内 0 次自动 get-session）", sessionPollCount === 0, `count=${sessionPollCount}`);

  const pendingApi = await u.page.evaluate(async () => {
    const read = async (url) => { const r = await fetch(url, { credentials: "same-origin" }); const j = await r.json().catch(() => null); return { status: r.status, code: j?.error?.code || j?.code || "" }; };
    return {
      usage: await read("/api/v2/me/usage"),
      sub: await read("/api/v2/subscription"),
      plans: await read("/api/v2/plans"),
    };
  });
  evidence.journeys.pendingApiStatuses = pendingApi;
  check("pending 业务 API 仍 403 ACCOUNT_PENDING（me/usage 与 subscription 口径一致）", pendingApi.usage.status === 403 && pendingApi.usage.code === "ACCOUNT_PENDING" && pendingApi.sub.status === 403 && pendingApi.sub.code === "ACCOUNT_PENDING", JSON.stringify(pendingApi));
  check("公开 /plans 对 pending 正常 200", pendingApi.plans.status === 200, String(pendingApi.plans.status));

  const guardedPages = await u.page.evaluate(async () => {
    const out = {};
    for (const p of ["/app", "/account", "/assistant", "/console"]) {
      const r = await fetch(p, { credentials: "same-origin" });
      const t = await r.text();
      out[p] = { status: r.status, gate: t.includes('data-moox-gate="pending"'), forbidden403: t.includes("当前账号不是管理员") };
    }
    return out;
  });
  evidence.journeys.pendingGuardedPages = guardedPages;
  check("pending 访问 /app /account /assistant /console 均 200 专属门控页", Object.values(guardedPages).every((x) => x.status === 200 && x.gate && !x.forbidden403), JSON.stringify(guardedPages));

  const pendLogin = await newPage();
  await gotoLogin(pendLogin.page, "/login");
  await pendLogin.page.fill("#lg-email", REG_EMAIL);
  await pendLogin.page.fill("#lg-pwd", USER_PWD);
  await pendLogin.page.click("#lg-btn");
  await pendLogin.page.locator('#account-gate-card[data-gate-kind="pending"]').waitFor({ state: "visible", timeout: 15000 });
  check("pending 账号密码登录也进入同一专属待审核视图", true);
  await pendLogin.page.click(".gate-refresh-btn");
  await pendLogin.page.waitForTimeout(500);
  const stillTxt = await pendLogin.page.locator("#account-gate-card .login-msg").innerText();
  check("未审批时手动刷新给出明确提示且留在引导页", stillTxt.includes("尚未通过审核") && new URL(pendLogin.page.url()).pathname === "/login", stillTxt);
  await pendLogin.page.click(".gate-out-btn");
  await pendLogin.page.waitForURL((url) => new URL(url).pathname === "/login" && url.search === "", { timeout: 15000 });
  await pendLogin.page.waitForSelector("#lg-email", { state: "visible", timeout: 15000 });
  const afterOut = await pendLogin.page.evaluate(async () => { const r = await fetch("/api/v2/auth/get-session"); return { hasCard: !!document.querySelector("#account-gate-card"), sess: (await r.json())?.user || null }; });
  check("待审核页退出登录按钮注销会话并回登录表单", afterOut.hasCard === false && afterOut.sess === null, JSON.stringify(afterOut));
  await pendLogin.ctx.close();

  // 先在 /app 上呈现待审核门控页（审批前）
  await u.page.goto(`${BASE}/app`, { waitUntil: "networkidle" });
  await u.page.locator("#account-gate-card").waitFor({ state: "visible", timeout: 15000 });
  await waitStylesReady(u.page);
  const gateCardStyles = await collectStyles(u.page, "gate", [".gate-refresh-btn", ".gate-out-btn"]);
  assertUniformWidthsHeights("门控页刷新/退出按钮", gateCardStyles);
  evidence.computedStyles.gateButtons = gateCardStyles.rows;
  await u.page.screenshot({ path: OUT_GATE_SHOT, fullPage: true });

  // 管理员审批（测试夹具直改临时 DB role user，不吊销会话）
  db = new Database(path.join(TMP, "moox.db"));
  db.prepare('UPDATE "user" SET role = ? WHERE email = ?').run("user", REG_EMAIL);
  const updatedRole = db.prepare('SELECT role FROM "user" WHERE email = ?').get(REG_EMAIL)?.role;
  check("测试夹具将临时 DB 用户 role 改为 user（模拟管理员审批）", updatedRole === "user");

  // 点击门控页「刷新审核状态」→ 原会话直接恢复并进入 /app 正常页
  await u.page.click(".gate-refresh-btn");
  await u.page.waitForURL((url) => new URL(url).pathname === "/app", { timeout: 20000 });
  await u.page.waitForFunction(() => !document.querySelector("#account-gate-card") && !!document.getElementById("ap-rl"), null, { timeout: 20000 });
  await u.page.waitForTimeout(400);
  const appState = await u.page.evaluate(() => ({ hasShell: !!document.getElementById("ap-rl"), textHead: document.body.innerText.slice(0, 300), hasForbidden: document.body.innerText.includes("当前账号不是管理员") }));
  evidence.journeys.afterApprovalLanding = { url: u.page.url(), ...appState };
  check("审批后点刷新自动恢复原目标 /app（200 无 403 壳）", appState.hasShell && !appState.hasForbidden, JSON.stringify(appState));
  await u.page.reload({ waitUntil: "networkidle" });
  const afterReload = await u.page.evaluate(() => ({ hasCard: !!document.querySelector("#account-gate-card"), hasShell: !!document.getElementById("ap-rl") }));
  check("审批转正后刷新页面仍正常（原会话保留有效）", !afterReload.hasCard && afterReload.hasShell, JSON.stringify(afterReload));
  await u.page.goto(`${BASE}/account`, { waitUntil: "networkidle" });
  await u.page.waitForSelector(".acct-email", { state: "visible", timeout: 20000 }).catch(() => {});
  const acctState = await u.page.evaluate(() => ({ email: document.querySelector(".acct-email")?.textContent || "", profileText: document.getElementById("card-profile")?.textContent || "", gate: !!document.querySelector("#account-gate-card"), cards: document.querySelectorAll(".kt-card").length }));
  check("审批转正后 /account 正常渲染用户中心四卡（非门控页）", acctState.email === REG_EMAIL && !acctState.gate && acctState.cards >= 4, JSON.stringify(acctState));
  check("普通用户注册→pending→审批恢复全程无 pageerror", u.errs.length === 0, u.errs.join(";"));
  await u.ctx.close();

  // ---- 4. 未登录 / → /login 默认普通用户落 /app；next=/assistant 回跳；next=/console 防呆 ----
  const dflt = await newPage();
  await dflt.page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await waitStylesReady(dflt.page);
  evidence.journeys.anonRootLandedUrl = dflt.page.url();
  check("未登录浏览器访问 / 最终停在 /login（无 next=/console）", new URL(dflt.page.url()).pathname === "/login" && !dflt.page.url().includes("next="), dflt.page.url());
  const uDefault = await passwordLogin(dflt.page, REG_EMAIL, USER_PWD, "/app");
  evidence.journeys.normalUserDefaultAfterRoot = uDefault;
  const dfltBody = await dflt.page.locator("body").innerText();
  check("普通用户从 / 登录后默认落地 200 页面且无 403 文案", new URL(uDefault.url).pathname === "/app" && uDefault.status === 200 && !dfltBody.includes("当前账号不是管理员") && !dfltBody.includes("403"), JSON.stringify({ ...uDefault, head: dfltBody.slice(0, 120) }));
  await signOutPage(dflt.page);
  await dflt.ctx.close();

  const nextAi = await newPage();
  await gotoLogin(nextAi.page, `/login?next=${encodeURIComponent("/assistant")}`);
  const uNextAi = await passwordLogin(nextAi.page, REG_EMAIL, USER_PWD, "/assistant");
  evidence.journeys.userNextAssistant = uNextAi;
  check("普通用户 next=/assistant 登录后回跳 /assistant 200", new URL(uNextAi.url).pathname === "/assistant" && uNextAi.status === 200, JSON.stringify(uNextAi));
  await signOutPage(nextAi.page);
  await nextAi.ctx.close();

  const nextCon = await newPage();
  await gotoLogin(nextCon.page, `/login?next=${encodeURIComponent("/console")}`);
  const uNextCon = await passwordLogin(nextCon.page, REG_EMAIL, USER_PWD, "/app");
  evidence.journeys.userNextConsoleGuard = uNextCon;
  check("普通用户显式 next=/console 也防呆跳 /app（不进 403 壳）", new URL(uNextCon.url).pathname === "/app" && uNextCon.status === 200, JSON.stringify(uNextCon));
  await signOutPage(nextCon.page);
  await nextCon.ctx.close();

  // ---- 5. 验证码登录 tab 闭环（已审批用户） ----
  const otpCtx = await newPage();
  await gotoLogin(otpCtx.page, "/login");
  await otpCtx.page.click("#tab-otp");
  check("切换到验证码登录面板", await otpCtx.page.locator("#pane-otp").isVisible());
  await otpCtx.page.fill("#lg-otp-email", REG_EMAIL);
  await otpCtx.page.click("#lg-otp-send");
  await otpCtx.page.waitForFunction(() => document.getElementById("lg-msg").textContent.includes("验证码已发送"), null, { timeout: 10000 });
  await sleep(150);
  const signInOtp = readOtp("sign-in", REG_EMAIL);
  await otpCtx.page.fill("#lg-otp", signInOtp || "");
  const [otpResp] = await Promise.all([
    otpCtx.page.waitForNavigation({ timeout: 15000 }).catch(() => null),
    otpCtx.page.click("#lg-otp-btn"),
  ]);
  await otpCtx.page.waitForURL((url) => new URL(url).pathname === "/app", { timeout: 10000 }).catch(() => {});
  check("邮箱验证码登录全流程 → /app", new URL(otpCtx.page.url()).pathname === "/app" && (!otpResp || otpResp.status() === 200), `${otpCtx.page.url()} status=${otpResp?.status()}`);

  // ---- 6. 链接 A2D 审计（/login 所有内部 a[href] 非 404） ----
  const auditPage = await newPage();
  await gotoLogin(auditPage.page, "/login");
  const hrefs = await auditPage.page.$$eval("a[href]", (as) => as.map((a) => a.getAttribute("href")).filter((h) => h && h.startsWith("/")));
  for (const h of hrefs) {
    const r = await apiReq("GET", h);
    evidence.links[h] = { status: r.status, location: r.headers.get("location") };
    check(`A2D 链接 ${h} 非 404`, r.status !== 404, `status=${r.status}`);
  }
  check("A2D 链接 /assistant 对未登录跳登录合理", evidence.links["/assistant"]?.status === 302 && evidence.links["/assistant"]?.location?.startsWith("/login?next="), JSON.stringify(evidence.links["/assistant"]));
  check("/login 链接 /ai、/status 零残留", !hrefs.some((h) => h === "/ai" || h === "/status"), JSON.stringify(hrefs));

  // ---- 7. U-108 api() 超时 / 外部取消 / 返回形状（页面内 mock fetch 模拟原生 signal abort 行为） ----
  const apiTests = await auditPage.page.evaluate(async () => {
    const { api } = await import("/web/common.js");
    const origFetch = window.fetch;
    const calls = [];
    // 模拟原生 fetch：signal abort 时 headers 或 body 读取立即 reject DOMException AbortError
    window.fetch = (url, init = {}) => {
      const sig = init.signal;
      calls.push({ url: String(url), credentials: init.credentials, signalIsNative: sig instanceof AbortSignal });
      if (sig?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
      const abortable = (onOk, onAbort) => new Promise((resolve, reject) => {
        const t = setTimeout(() => { sig?.removeEventListener("abort", h); resolve(onOk()); }, 2000);
        const h = () => { clearTimeout(t); reject(new DOMException("aborted", "AbortError")); };
        sig?.addEventListener("abort", h, { once: true });
      });
      if (String(url).includes("slow-body")) {
        return Promise.resolve({
          status: 200, ok: true, headers: new Headers(),
          text: () => abortable(() => '{"late":1}'),
        });
      }
      if (String(url).includes("slow-headers")) {
        return abortable(() => ({ status: 200, ok: true, headers: new Headers(), text: async () => "{}" }));
      }
      if (String(url).includes("bad-status")) {
        return Promise.resolve({ status: 422, ok: false, headers: new Headers(), text: async () => JSON.stringify({ error: { code: "DEMO_ERR", message: "demo bad" } }) });
      }
      return Promise.resolve({ status: 200, ok: true, headers: new Headers(), text: async () => '{"from":"mock","ok":true}' });
    };
    const out = { calls };
    try {
      let t0 = performance.now();
      try { await api("/slow-body", { timeoutMs: 120 }); out.slowBody = { resolved: true }; }
      catch (e) { out.slowBody = { kind: e.kind, elapsed: Math.round(performance.now() - t0), msg: e.message }; }

      t0 = performance.now();
      try { await api("/slow-headers", { timeoutMs: 100 }); out.slowHeaders = { resolved: true }; }
      catch (e) { out.slowHeaders = { kind: e.kind, elapsed: Math.round(performance.now() - t0) }; }

      t0 = performance.now();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 50);
      try { await api("/slow-body", { timeoutMs: 5000, signal: ac.signal }); out.extAbort = { resolved: true }; }
      catch (e) { out.extAbort = { kind: e.kind, elapsed: Math.round(performance.now() - t0) }; }
      finally { clearTimeout(timer); }

      const acPre = new AbortController();
      acPre.abort();
      try { await api("/fast", { signal: acPre.signal }); out.preAbort = { resolved: true }; }
      catch (e) { out.preAbort = { kind: e.kind }; }

      const fast = await api("/fast");
      out.fast = {
        keys: Object.keys(fast).sort(),
        hasHeadersGet: typeof fast.headers?.get === "function",
        status: fast.status, ok: fast.ok, jsonFrom: fast.json?.from, textHasMock: fast.text.includes("mock"),
        credentials: calls.at(-1)?.credentials,
      };
      const bad = await api("/bad-status");
      out.bad = { status: bad.status, ok: bad.ok, code: bad.json?.error?.code, keys: Object.keys(bad).sort() };

      // 跨域 mxApiBase 时 credentials 保持 include 契约（只校验透传参数，不实际发请求）
      localStorage.setItem("mxApiBase", "https://api.example.test");
      await api("/fast").catch(() => {});
      out.crossBaseCredentials = calls.at(-1)?.credentials;
    } finally {
      window.fetch = origFetch;
      localStorage.removeItem("mxApiBase");
    }
    return out;
  });
  evidence.apiTimeout = apiTests;
  check("api() 慢 body 阶段 120ms 超时 reject kind='timeout'", apiTests.slowBody?.kind === "timeout" && apiTests.slowBody.elapsed < 1500, JSON.stringify(apiTests.slowBody));
  check("api() 慢 headers 100ms 超时 kind='timeout'", apiTests.slowHeaders?.kind === "timeout" && apiTests.slowHeaders.elapsed < 1200, JSON.stringify(apiTests.slowHeaders));
  check("api() 外部 signal 50ms abort kind='abort'（不误标 timeout）", apiTests.extAbort?.kind === "abort" && apiTests.extAbort.elapsed < 1000, JSON.stringify(apiTests.extAbort));
  check("api() 预取消 signal 立即 kind='abort'", apiTests.preAbort?.kind === "abort", JSON.stringify(apiTests.preAbort));
  check("api() 快请求返回完整 {status,ok,json,text,headers} 形状", JSON.stringify(apiTests.fast?.keys) === JSON.stringify(["headers", "json", "ok", "status", "text"]) && apiTests.fast.ok && apiTests.fast.status === 200 && apiTests.fast.jsonFrom === "mock" && apiTests.fast.hasHeadersGet, JSON.stringify(apiTests.fast));
  check("api() HTTP 422 非 2xx 仍 resolve 同形状返回体", apiTests.bad?.status === 422 && apiTests.bad.ok === false && apiTests.bad.code === "DEMO_ERR", JSON.stringify(apiTests.bad));
  check("api() credentials 契约保持（同源 same-origin / 跨源 include）", apiTests.fast?.credentials === "same-origin" && apiTests.crossBaseCredentials === "include", JSON.stringify({ same: apiTests.fast?.credentials, cross: apiTests.crossBaseCredentials }));

  await signOutPage(otpCtx.page);
  check("审计页无 pageerror", auditPage.errs.length === 0, auditPage.errs.join(";"));
  await auditPage.ctx.close();
  await otpCtx.ctx.close();
}

try {
  await main();
} catch (err) {
  fail++;
  failures.push("FATAL: " + (err?.stack || err));
  console.error("FATAL:", err?.stack || err);
} finally {
  evidence.pass = pass;
  evidence.fail = fail;
  evidence.failures = failures;
  try {
    fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
    fs.writeFileSync(OUT_JSON, JSON.stringify(evidence, null, 2), "utf8");
  } catch (e) { console.error("write evidence failed:", e); }
  for (const { ctx } of openPages) { try { await ctx.close(); } catch { /* ignore */ } }
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  if (db) { try { db.close(); } catch { /* ignore */ } }
  try { slowServer.closeAllConnections?.(); slowServer.close(); } catch { /* ignore */ }
  if (srv && srv.exitCode === null && srv.signalCode === null) {
    const exited = new Promise((r) => srv.once("exit", () => r()));
    srv.kill("SIGTERM");
    const which = await Promise.race([exited.then(() => "exit"), sleep(4000).then(() => "timeout")]);
    if (which === "timeout" && srv.exitCode === null) { try { srv.kill("SIGKILL"); } catch { /* ignore */ } }
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n[WP4B web probe] ${pass} 通过 / ${fail} 失败`);
if (fail) console.log("失败项:", failures.join("；"));
process.exit(fail ? 1 : 0);
