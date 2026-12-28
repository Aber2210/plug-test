#!/usr/bin/env node
/**
 * X↔S2 契约交叉核验（波次 V）：起真实服务（node dist/index.js），按「插件端实际读取的字段路径」
 * 逐字段断言服务端产出（消费路径来源：js/auth.js / js/account.js / js/common.js / js/sync.js /
 * js/ui.js / js/options.js，契约依据 server/CONTRACT.md）。
 *
 * 六条并行开发契约问题的实测核销（X 交付时提出）：
 *   ① /api/v2/orders 下单响应 sandboxToken 位置（X 按 {order:{…,sandboxToken}} 消费）
 *   ② /api/v2/plans 响应形状（X 按 {plans,paymentChannels} 消费）
 *   ③ better-auth 原生错误码实测普查（X 端 i18n 覆盖核对）
 *   ④ send-verification-otp / request-password-reset 对不存在邮箱的行为（枚举保护）
 *   ⑤ 「当前会话」判定（list-sessions 与 get-session 哈希 token 比对）
 *   ⑥ usage.createdAt 秒级 epoch（X 按秒消费）
 *
 * 用法：node scripts/xcheck.mjs [--port 8797] [--keep]
 * 退出码：0 = 全部通过；1 = 存在失败。
 */
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(__dirname, "..");
const DIST = join(SERVER_DIR, "dist", "index.js");

// ---- 参数 ----
const args = process.argv.slice(2);
const argOf = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const PORT_ARG = argOf("--port", "");
let PORT = 0;
const KEEP = args.includes("--keep");
const EXT_ID = "xcheckext000000000000000000000000"; // 模拟扩展 Origin（MOOX_EXTENSION_IDS 白名单）
const ORIGIN = `chrome-extension://${EXT_ID}`;

// ---- 结果收集 ----
let pass = 0, fail = 0;
const failures = [];
const census = []; // ③ 错误码实测普查：{where, status, code, message}
function ok(name, detail = "") { pass++; console.log(`  ✓ ${name}${detail ? " — " + detail : ""}`); }
function bad(name, detail = "") { fail++; failures.push(`${name}: ${detail}`); console.log(`  ✗ ${name} — ${detail}`); }
function check(name, cond, detail = "") { cond ? ok(name, detail) : bad(name, detail || "断言不成立"); }
function censusError(where, res, j) {
  const code = (j && j.error && j.error.code) || (j && j.code) || "";
  census.push({ where, status: res.status, code, message: (j && j.error && j.error.message) || (j && j.message) || "" });
  return code;
}

// ---- HTTP 助手（模拟插件端 httpFetch/auth.js remote 的发送形态）----
async function req(method, path, { token, body, headers = {}, noOrigin = false, signal } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h["Authorization"] = `Bearer ${token}`;
  // 插件浏览器自动携带 Origin（origin-guard 校验白名单）；无 Origin 视为非浏览器 Bearer 客户端放行到凭据层（CONTRACT §0/§2.4）
  if (!noOrigin && h["Origin"] == null) h["Origin"] = ORIGIN;
  // A-316：15s 超时保护，避免服务端挂起导致整个核验脚本无限等待；超时会抛错进入主 try/finally 清理子进程与临时目录
  const timeoutSignal = AbortSignal.timeout(15000);
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON（SSE/快照原文） */ }
  return { status: res.status, headers: res.headers, text, json };
}

function outboxRead(dataDir) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const file = join(dataDir, "outbox", `${day}.json`);
  if (!existsSync(file)) return [];
  try { const a = JSON.parse(readFileSync(file, "utf8")); return Array.isArray(a) ? a : []; } catch { return []; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 探测本机可绑定端口（port=0 取空闲临时端口）；显式 --port 被占用时拒绝复用外部监听
function probeBindablePort(port) {
  return new Promise((resolveP) => {
    const srv = net.createServer();
    srv.once("error", (e) => resolveP({ ok: false, code: (e && e.code) || "" }));
    srv.listen(port, "127.0.0.1", () => {
      const addr = srv.address();
      const p = addr && typeof addr === "object" ? addr.port : port;
      srv.close(() => resolveP({ ok: true, port: p }));
    });
  });
}

// ---- 主流程 ----
if (PORT_ARG) {
  const explicit = Number(PORT_ARG);
  const chk = Number.isInteger(explicit) && explicit > 0 && explicit < 65536
    ? await probeBindablePort(explicit)
    : { ok: false, code: "EINVAL" };
  if (!chk.ok) {
    console.error(`[xcheck] 显式 --port ${PORT_ARG} 已被占用或非法（${chk.code}），拒绝连接既有监听实例`);
    process.exit(1);
  }
  PORT = explicit;
} else {
  const free = await probeBindablePort(0);
  if (!free.ok || !free.port) {
    console.error("[xcheck] 无法分配空闲临时端口");
    process.exit(1);
  }
  PORT = free.port;
}

const dataDir = mkdtempSync(join(tmpdir(), "moox-xcheck-"));
const child = spawn(process.execPath, [DIST], {
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    PORT: String(PORT),
    NODE_ENV: "development",
    MOOX_HOST: "127.0.0.1",
    MOOX_DB_PATH: join(dataDir, "moox.db"),
    MOOX_EXTENSION_IDS: EXT_ID,
    ADMIN_BOOTSTRAP_EMAIL: "xcheck-admin@moox.test",
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0", // 枚举保护用例需要连续发码；冷却阈值由 smoke 覆盖
    MOOX_AUTO_APPROVE_SIGNUP: "1", // 恢复设计初衷：已审批普通用户全旅程交叉核验
    MOOX_ALLOW_OUTBOX_MAIL: "1",
  },
});
let stderrTail = "";
child.stdout.on("data", () => {});
child.stderr.on("data", (d) => { stderrTail = (stderrTail + String(d)).slice(-4000); });

let serverUp = false;
let readyError = null;
for (let i = 0; i < 100; i++) {
  if (child.exitCode !== null || child.signalCode !== null) {
    readyError = new Error(`服务子进程提前退出 code=${child.exitCode} signal=${child.signalCode} stderr=${stderrTail.slice(-800)}`);
    break;
  }
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/v2/health`, { signal: AbortSignal.timeout(2500) });
    if (r.ok) {
      if (child.exitCode === null && child.signalCode === null) serverUp = true;
      else readyError = new Error(`服务子进程在就绪响应后退出 stderr=${stderrTail.slice(-800)}`);
      break;
    }
  } catch { /* 未就绪 */ }
  await sleep(200);
}
if (!serverUp && !readyError) {
  readyError = new Error(`服务 20 秒内未就绪（node dist/index.js 启动失败）stderr=${stderrTail.slice(-800)}`);
}

try {
  if (!serverUp) throw readyError || new Error("服务未就绪");
  if (child.exitCode !== null || child.signalCode !== null) throw new Error(`服务就绪后子进程已退出 code=${child.exitCode} stderr=${stderrTail.slice(-800)}`);
  const email = `xcheck-${Date.now()}@moox.test`;
  const password = "Xcheck123a";
  const adminEmail = "xcheck-admin@moox.test";

  console.log(`[xcheck] 服务已就绪 http://127.0.0.1:${PORT}（DB: ${dataDir}）\n`);
  console.log("=== 0. health ===");
  {
    const h = (await req("GET", "/api/v2/health")).json;
    check("health.status=ok", h && h.status === "ok");
    check("health.version=5.0.0-s2", h && h.version === "5.0.0-s2", h && h.version);
    check("health.db.ok", h && h.db && h.db.ok === true);
    check("health 不含上游 key 字段", h && h.ai && !("key" in h.ai) && !("apiKey" in h.ai));
  }

  console.log("\n=== 1. /api/v2/plans 形状（契约问题②：X 按 {plans,paymentChannels} 消费） ===");
  const plansR = await req("GET", "/api/v2/plans");
  {
    const p = plansR.json || {};
    check("plans 200", plansR.status === 200);
    check("顶层 plans 对象（account.js p.plans）", p.plans && typeof p.plans === "object" && p.plans.free && p.plans.pro);
    check("顶层 paymentChannels 数组（account.js p.paymentChannels）", Array.isArray(p.paymentChannels) && p.paymentChannels.includes("wechat") && p.paymentChannels.includes("alipay"), JSON.stringify(p.paymentChannels));
    check("plans.free.aiDailyQuota=30（paintAiBoard 回退值同源）", p.plans && p.plans.free && p.plans.free.aiDailyQuota === 30);
    check("plans.pro.aiDailyQuota=300（看板 proQuota 消费）", p.plans && p.plans.pro && p.plans.pro.aiDailyQuota === 300);
    check("plans.pro.price.{month,year}（方案卡按钮消费 conf.price[period]）", p.plans && p.plans.pro && typeof p.plans.pro.price === "object" && p.plans.pro.price.month > 0 && p.plans.pro.price.year > 0);
    check("plans.*.features 含插件消费的三键（cfeat.autoOrganize/aiExport/integrations）", p.plans && p.plans.pro && ["autoOrganize", "aiExport", "integrations"].every((k) => k in (p.plans.pro.features || {})));
  }

  console.log("\n=== 2. 注册三段式（auth.js signUpEmail → verifyEmail） ===");
  {
    const r = (await req("POST", "/api/v2/auth/sign-up/email", { body: { email, password, name: "Xcheck" } }));
    const j = r.json || {};
    check("sign-up 200 且 token===null（注册不产生会话）", r.status === 200 && j.token === null);
    check("user.emailVerified=false（auth.js 读 r.user.emailVerified）", j.user && j.user.emailVerified === false);
    // 重复邮箱 → 枚举保护（CONTRACT §3.1）
    const r2 = (await req("POST", "/api/v2/auth/sign-up/email", { body: { email, password, name: "Dup" } }));
    const j2 = r2.json || {};
    check("重复邮箱注册仍 200（枚举保护）", r2.status === 200 && j2.token === null);
    check("重复邮箱返回合成 user（id 与真实不同）", j2.user && j.user && j2.user.id !== j.user.id);
  }
  let otp = "";
  {
    await sleep(300);
    const entries = outboxRead(dataDir).filter((e) => e.email === email && e.type === "email-verification");
    check("沙箱 outbox 已落码（type=email-verification）", entries.length > 0);
    otp = entries.length ? entries[entries.length - 1].otp : "";
  }
  {
    // 错码 → better-auth 原生错误（③普查：INVALID_OTP）
    const wrong = await req("POST", "/api/v2/auth/email-otp/verify-email", { body: { email, otp: "000000" } });
    censusError("verify-email 错码", wrong, wrong.json);
    check("verify-email 错码 400 code=INVALID_OTP（平铺形状）", wrong.status === 400 && wrong.json && wrong.json.code === "INVALID_OTP" && typeof wrong.json.message === "string");
  }
  let token = "";
  {
    const r = await req("POST", "/api/v2/auth/email-otp/verify-email", { body: { email, otp } });
    const j = r.json || {};
    check("verify-email 200 {status,token,user}", r.status === 200 && j.status === true && typeof j.token === "string");
    check("user.emailVerified=true", j.user && j.user.emailVerified === true);
    token = j.token || "";
  }

  console.log("\n=== 3. 会话判定（令牌治理后契约：list-sessions 无 token 原值，current 服务端标注） ===");
  {
    const cur = (await req("GET", "/api/v2/auth/get-session", { token })).json;
    check("get-session 200 {session,user}", cur && cur.session && cur.user);
    const list = (await req("GET", "/api/v2/auth/list-sessions", { token })).json;
    // 令牌治理（R1-product P1-2 + 6bd2ae3 插件迁移）：响应剔除 token 原值，保留
    // id/ipAddress/userAgent/时间，current 由服务端比对请求会话标注（客户端不再自算）
    check("list-sessions 为数组且含 .id/.ipAddress/.createdAt/.current（account.js 消费字段）", Array.isArray(list) && list.length >= 1 && "id" in list[0] && "ipAddress" in list[0] && "createdAt" in list[0] && "current" in list[0]);
    check("list-sessions 不含 token 原值（红线）", Array.isArray(list) && list.every((s) => !("token" in s)));
    // 双会话强化（B40-code P2）：单会话下「恰一项 current」平凡成立——再登一次凑两会话再断言
    const s2r = await req("POST", "/api/v2/auth/sign-in/email", { body: { email, password } });
    const list2 = (await req("GET", "/api/v2/auth/list-sessions", { token })).json;
    check("双会话下两项且恰一项 current 且为 get-session 会话", s2r.status === 200 && Array.isArray(list2) && list2.length === 2 && list2.filter((s) => s.current === true).length === 1 && list2.some((s) => s.current === true && s.id === (cur && cur.session && cur.session.id)), JSON.stringify(Array.isArray(list2) ? list2.map((s) => s.current) : list2));
    await req("POST", "/api/v2/auth/sign-out", { token: (s2r.json && s2r.json.token) || "" });
    const list3 = (await req("GET", "/api/v2/auth/list-sessions", { token })).json;
    check("第二会话登出后列表回落一项（current 不变）", Array.isArray(list3) && list3.length === 1 && list3[0].current === true, JSON.stringify(list3));
    check("current 服务端标注：恰一项 true 且为当前会话", Array.isArray(list) && list.filter((s) => s.current === true).length === 1 && list.some((s) => s.current === true && s.id === (cur && cur.session && cur.session.id)));
    const anon = await req("GET", "/api/v2/auth/get-session", {});
    check("无凭据 get-session → 200 + body null（非 401）", anon.status === 200 && anon.json === null);
    const usageAnon = await req("GET", "/api/v2/me/usage", {});
    check("无凭据 me/usage → 401 UNAUTHORIZED（登录态探测）", usageAnon.status === 401 && usageAnon.json && usageAnon.json.error && usageAnon.json.error.code === "UNAUTHORIZED");
  }

  console.log("\n=== 4. /api/v2/me/usage + /api/v2/subscription（契约问题⑥：createdAt 秒级 epoch） ===");
  {
    const u = (await req("GET", "/api/v2/me/usage", { token })).json || {};
    check("ai.{daily,date,used,quota}（account.js u.ai.used/quota）", u.ai && typeof u.ai.used === "number" && typeof u.ai.quota === "number");
    check("snapshots/aiSessions {count,bytes}（usageBox 行）", u.snapshots && u.aiSessions && "count" in u.snapshots && "bytes" in u.aiSessions);
    check("davBytes/quotaBytes/tokens/serverVersion（usageBox 行）", "davBytes" in u && "quotaBytes" in u && "tokens" in u && typeof u.serverVersion === "string");
    const sec = (v) => Number.isInteger(v) && v > 1e9 && v < 1e11; // 秒级 2001~5138 年
    check("usage.createdAt 为秒级 epoch（account.js ×1000 渲染）", sec(u.createdAt), String(u.createdAt));
    check("usage.user.createdAt 同为秒级", u.user && sec(u.user.createdAt), String(u.user && u.user.createdAt));
    check("features.aiAssistant 存在（ui.js 显隐消费）", u.features && "aiAssistant" in u.features);
    check("plan/planName/status（套餐徽标消费）", u.plan === "free" && typeof u.planName === "string" && u.status === "active");
    const withSub = { ...u, subscription: { plan: u.plan, planName: u.planName, status: u.status, periodEnd: u.periodEnd, ai: u.ai, features: u.features } };
    check("withSubView 别名字段齐备（options.js 读 .subscription.features）", withSub.subscription.features && "aiAssistant" in withSub.subscription.features);
    const s = (await req("GET", "/api/v2/subscription", { token })).json || {};
    check("subscription 视图 {plan,planName,status,periodEnd,ai,features,paymentChannels}", s.plan === "free" && s.ai && s.features && Array.isArray(s.paymentChannels));
  }

  console.log("\n=== 5. 下单与订单（契约问题①：sandboxToken 实际位置） ===");
  let order = null, sandboxToken = "";
  {
    const bad1 = await req("POST", "/api/v2/orders", { token, body: { plan: "free", period: "month", channel: "wechat" } });
    censusError("orders plan=free", bad1, bad1.json);
    check("plan=free → 400 PLAN_NOT_FOUND", bad1.status === 400 && bad1.json && bad1.json.error && bad1.json.error.code === "PLAN_NOT_FOUND");
    const bad2 = await req("POST", "/api/v2/orders", { token, body: { plan: "pro", period: "week", channel: "wechat" } });
    check("period=week → 400 PERIOD_INVALID", bad2.status === 400 && bad2.json && bad2.json.error && bad2.json.error.code === "PERIOD_INVALID");
    const bad3 = await req("POST", "/api/v2/orders", { token, body: { plan: "pro", period: "month", channel: "paypal" } });
    check("channel=paypal → 400 CHANNEL_INVALID", bad3.status === 400 && bad3.json && bad3.json.error && bad3.json.error.code === "CHANNEL_INVALID");

    const r = await req("POST", "/api/v2/orders", { token, body: { plan: "pro", period: "month", channel: "wechat" } });
    const body = r.json || {};
    order = body.order || null; // account.js：`order = r.order || r`
    check("下单 201 且存在顶层 order 对象（openPayDialog 消费路径）", r.status === 201 && order && typeof order === "object");
    check("① order.sandboxToken 位于 order 内（非顶层）", order && typeof order.sandboxToken === "string" && order.sandboxToken.length > 10);
    sandboxToken = (order && order.sandboxToken) || "";
    check("order.payUrl = <origin>/cashier/<id>#t=<sandboxToken>（收银台开票链）", order && order.payUrl === `http://127.0.0.1:${PORT}/cashier/${order.id}#t=${sandboxToken}`, order && order.payUrl);
    const qrU = (() => { try { return order && order.qrContent ? new URL(order.qrContent) : null; } catch { return null; } })();
    const qrTok = qrU ? new URLSearchParams(qrU.hash.replace(/^#/, "")).get("t") : null;
    check("order.qrContent 形如 <origin>/cashier/<id>?ch=wechat#t=<非空token>",
      Boolean(qrU) && qrU.origin === `http://127.0.0.1:${PORT}` && qrU.pathname === `/cashier/${order.id}` &&
      qrU.searchParams.get("ch") === "wechat" && typeof qrTok === "string" && qrTok.length > 0,
      order && order.qrContent);
    check("order.amount === amountCents/100（弹窗 ¥ 渲染）", order && order.amount === Math.round(order.amountCents) / 100 && order.amountCents > 0);
    check("order.status=pending · expiresAt-createdAt=15min（倒计时消费）", order && order.status === "pending" && order.expiresAt - order.createdAt === 15 * 60 * 1000);
    check("下单响应无 token 哈希泄漏", !("sandboxTokenHash" in (order || {})));

    const poll = await req("GET", `/api/v2/orders/${encodeURIComponent(order.id)}`, { token });
    check("订单轮询 {order:{status…}} 且不回带票据", poll.status === 200 && poll.json && poll.json.order && poll.json.order.status === "pending" && !("sandboxToken" in poll.json.order));
    const others = await req("GET", "/api/v2/orders/MXNOTEXIST-00000000", { token });
    check("他人/不存在订单 → 404（不泄露存在性）", others.status === 404);
  }

  console.log("\n=== 6. 沙箱支付闭环（红线 1：登录+归属+一次性票据+幂等） ===");
  {
    const noTok = await req("POST", `/api/v2/pay/sandbox/${order.id}/complete`, { token, body: {} });
    censusError("complete 无票据", noTok, noTok.json);
    check("无票据 → 403 SANDBOX_TOKEN_INVALID", noTok.status === 403 && noTok.json && noTok.json.error && noTok.json.error.code === "SANDBOX_TOKEN_INVALID");
    const wrongTok = await req("POST", `/api/v2/pay/sandbox/${order.id}/complete`, { token, body: { sandboxToken: "bogus-token" } });
    check("错票据 → 403 SANDBOX_TOKEN_INVALID", wrongTok.status === 403 && wrongTok.json.error.code === "SANDBOX_TOKEN_INVALID");
    const noAuth = await req("POST", `/api/v2/pay/sandbox/${order.id}/complete`, { body: { sandboxToken } });
    check("无登录 → 401（红线：回调必须登录态）", noAuth.status === 401);

    const pay = await req("POST", `/api/v2/pay/sandbox/${order.id}/complete`, { token, body: { sandboxToken } });
    check("正确票据 → {order:{status:paid},already:false}", pay.status === 200 && pay.json && pay.json.order && pay.json.order.status === "paid" && pay.json.already === false);
    const again = await req("POST", `/api/v2/pay/sandbox/${order.id}/complete`, { token, body: { sandboxToken } });
    check("重复回调 → already:true（幂等，不二次延长）", again.status === 200 && again.json.already === true);
    const burnt = await req("GET", `/api/v2/pay/sandbox/${order.id}/ticket`, { token, headers: { "X-Sandbox-Token": sandboxToken } });
    check("settle 后票据即焚（ticket 端点 403）", burnt.status === 403);

    const u = (await req("GET", "/api/v2/me/usage", { token })).json || {};
    check("支付后 plan=pro · ai.quota=300 · status=active", u.plan === "pro" && u.ai && u.ai.quota === 300 && u.status === "active");
    check("periodEnd 已延长至未来（订阅生效）", typeof u.periodEnd === "number" && u.periodEnd > Date.now());
  }

  console.log("\n=== 7. AI 域（js/common.js aiChatStream / aiCloud* 消费契约） ===");
  {
    const m = await req("GET", "/api/v2/ai/models", { token });
    check("models → {models:[{id,label}]}（aipage 选项消费）", m.status === 200 && Array.isArray(m.json.models) && m.json.models.length > 0 && "id" in m.json.models[0] && "label" in m.json.models[0]);

    const notAllowed = await req("POST", "/api/v2/ai/chat/completions", { token, body: { model: "gpt-9", messages: [{ role: "user", content: "hi" }] } });
    censusError("chat 越界模型", notAllowed, notAllowed.json);
    check("越界模型 → 400 MODEL_NOT_ALLOWED（服务端强制白名单）", notAllowed.status === 400 && notAllowed.json.error.code === "MODEL_NOT_ALLOWED");

    const chat = await fetch(`http://127.0.0.1:${PORT}/api/v2/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Origin: ORIGIN },
      body: JSON.stringify({ model: "moox-lite", stream: true, messages: [{ role: "user", content: "你好" }] }),
    });
    const ct = chat.headers.get("content-type") || "";
    const bodyText = await chat.text();
    const deltas = [...bodyText.matchAll(/data: (\{.*?\})\n/g)].map((x) => { try { return JSON.parse(x[1]); } catch { return null; } }).filter(Boolean);
    const assembled = deltas.map((d) => d.choices && d.choices[0] && d.choices[0].delta && d.choices[0].delta.content || "").join("");
    check("chat SSE content-type=text/event-stream（aiChatStream 分支判定）", /text\/event-stream/.test(ct));
    check("SSE 帧 delta.content 可拼接 + 以 [DONE] 结束（common.js 解析路径）", assembled.includes("你好") && bodyText.includes("data: [DONE]"), `content="${assembled.slice(0, 40)}…"`);

    const sessId = "sx-check-1";
    const put = await req("PUT", `/api/v2/ai/sessions/${sessId}`, { token, body: { title: "Xcheck", createdAt: Date.now(), updatedAt: Date.now(), messages: [{ role: "user", content: "会话云同步", at: Date.now() }] } });
    check("PUT sessions → {saved:true,updatedAt}（aiCloudPush）", put.status === 200 && put.json && put.json.saved === true && typeof put.json.updatedAt === "number");
    const stale = await req("PUT", `/api/v2/ai/sessions/${sessId}`, { token, body: { title: "Old", createdAt: 1, updatedAt: 1, messages: [] } });
    check("旧 updatedAt 覆写 → {saved:false,reason:stale}（LWW）", stale.status === 200 && stale.json && stale.json.saved === false && stale.json.reason === "stale");
    const pull = await req("GET", "/api/v2/ai/sessions?full=1", { token });
    const pj = pull.json || {};
    check("GET sessions → {sessions:[{id,title,messages:[{role,content,at}]}],deleted:{}}（aiCloudPull）", Array.isArray(pj.sessions) && pj.sessions.some((s) => s.id === sessId && s.messages && s.messages[0] && s.messages[0].content === "会话云同步") && pj.deleted && typeof pj.deleted === "object");
    const del = await req("DELETE", `/api/v2/ai/sessions/${sessId}`, { token });
    check("DELETE sessions/:id → {deleted:true}（aiCloudDelete）", del.status === 200 && del.json && del.json.deleted === true);
    const pull2 = (await req("GET", "/api/v2/ai/sessions?full=1", { token })).json || {};
    check("删除后 deleted 墓碑含 id（B36 删除传播）", pull2.deleted && typeof pull2.deleted[sessId] === "number");
    const u2 = (await req("GET", "/api/v2/me/usage", { token })).json || {};
    check("AI 调用已计数（usage.ai.used≥1）", u2.ai && u2.ai.used >= 1, `used=${u2.ai && u2.ai.used}`);
  }

  console.log("\n=== 8. 快照同步 v2（js/sync.js 账号通道契约） ===");
  {
    // lists.time 固定 =「同内容」口径（仅 exportedAt 变，服务端归一比较剔除易变字段）
    const snap = (time = 1700000000000) => ({ format: "keptab-sync/1", version: 0, exportedAt: new Date().toISOString(), lists: [{ _id: 1, title: "xcheck", time }], readlater: [], tombstones: { lists: {}, readlater: {} } });
    const push1 = await req("POST", "/api/v2/sync?base_version=0", { token, body: snap() });
    check("push base=0 → {version:1}", push1.status === 200 && push1.json && push1.json.version === 1);
    const pushSame1 = await req("POST", "/api/v2/sync?base_version=0", { token, body: snap() });
    check("同内容回推（仅 exportedAt 变）→ 幂等不增版本（v1 契约，防 SSE ping-pong）", pushSame1.status === 200 && pushSame1.json && pushSame1.json.version === 1, JSON.stringify(pushSame1.json));
    // base=0 语义 =「从未同步」→ 恒接受（服务端曾重置时自愈）；乐观锁 409 仅在 base>0 且落后时触发
    const push2 = await req("POST", "/api/v2/sync?base_version=0", { token, body: snap(1800000000000) });
    check("内容已变的 base=0 → 接受自愈 {version:2}（js/sync.js base 缺省语义）", push2.status === 200 && push2.json && push2.json.version === 2);
    const conflict = await req("POST", "/api/v2/sync?base_version=1", { token, body: snap(1900000000000) });
    censusError("sync 冲突", conflict, conflict.json);
    check("落后 push（base=1 < 云端2）→ 409 {error:{code:SYNC_CONFLICT},cloudVersion:2}（sync.js 读 error.message）", conflict.status === 409 && conflict.json.error && conflict.json.error.code === "SYNC_CONFLICT" && conflict.json.cloudVersion === 2 && typeof conflict.json.error.message === "string");
    // 同内容幂等回推（v1 契约：合并后回推不虚增版本，防 SSE ping-pong 风暴；比较剔除 exportedAt/settings.updatedAt）
    const pushSame = await req("POST", "/api/v2/sync?base_version=0", { token, body: snap(1800000000000) });
    check("同内容回推（合并后回推口径）→ version 不虚增", pushSame.status === 200 && pushSame.json && pushSame.json.version === 2, JSON.stringify(pushSame.json));
    const pull304 = await req("GET", "/api/v2/sync", { token, headers: { "If-Moox-Version": "2" } });
    check("If-Moox-Version=2 → 304 + X-Moox-Version 头", pull304.status === 304 && pull304.headers.get("x-moox-version") === "2");
    const pull = await req("GET", "/api/v2/sync", { token });
    check("pull 200 = 快照原文（不包裹，format===keptab-sync/1）+ X-Moox-Version", pull.status === 200 && pull.json && pull.json.format === "keptab-sync/1" && pull.headers.get("x-moox-version") === "2");
  }

  console.log("\n=== 9. 枚举保护（契约问题④：不存在邮箱的发码行为） ===");
  {
    const ghost = `ghost-${Date.now()}@moox.test`;
    const s1 = await req("POST", "/api/v2/auth/email-otp/send-verification-otp", { body: { email: ghost, type: "email-verification" } });
    check("send-verification-otp（不存在邮箱）→ 200 不泄露存在性", s1.status === 200 && s1.json && s1.json.success === true, JSON.stringify(s1.json));
    const s2 = await req("POST", "/api/v2/auth/email-otp/request-password-reset", { body: { email: ghost } });
    check("request-password-reset（不存在邮箱）→ 200 不泄露存在性", s2.status === 200 && s2.json && s2.json.success === true, JSON.stringify(s2.json));
    await sleep(400);
    const leaked = outboxRead(dataDir).filter((e) => e.email === ghost);
    check("outbox 无 ghost 邮箱条目（响应 200 且无实际发码 = 双重枚举保护）", leaked.length === 0, `outbox 条目=${leaked.length}`);
    const rp = await req("POST", "/api/v2/auth/email-otp/reset-password", { body: { email: ghost, otp: "123456", password: "NewPass123a" } });
    censusError("reset-password ghost", rp, rp.json);
    check("ghost + 任意码 reset → 400（不产生会话/账号）", rp.status === 400);
  }

  console.log("\n=== 10. 错误码普查补充（契约问题③：better-auth 原生码 × i18n 覆盖） ===");
  {
    const wrongPwd = await req("POST", "/api/v2/auth/sign-in/email", { body: { email, password: "WrongPass9x" } });
    censusError("登录密码错误", wrongPwd, wrongPwd.json);
    check("密码错误 → 401 INVALID_EMAIL_OR_PASSWORD", wrongPwd.status === 401 && wrongPwd.json && wrongPwd.json.code === "INVALID_EMAIL_OR_PASSWORD");
    const ghostLogin = await req("POST", "/api/v2/auth/sign-in/email", { body: { email: `no-${Date.now()}@moox.test`, password: "WrongPass9x" } });
    check("账号不存在 → 同码同文案（不可枚举）", ghostLogin.status === 401 && ghostLogin.json.code === wrongPwd.json.code && ghostLogin.json.message === wrongPwd.json.message);
    const noOrigin = await req("POST", "/api/v2/auth/sign-in/email", { body: { email, password }, noOrigin: true });
    censusError("登录无 Origin", noOrigin, noOrigin.json);
    check("POST 无 Origin → 200 放行到凭据校验（CONTRACT §0/§2.4 非浏览器 Bearer 客户端策略）", noOrigin.status === 200 && noOrigin.json && typeof noOrigin.json.token === "string", JSON.stringify(noOrigin.json));
    const valErr = await req("POST", "/api/v2/auth/sign-in/email", { body: { email: "not-an-email", password: "x" } });
    censusError("登录参数非法", valErr, valErr.json);
    check("非法邮箱 → 400 INVALID_EMAIL（better-auth 端点级校验，平铺形状）", valErr.status === 400 && valErr.json && valErr.json.code === "INVALID_EMAIL", JSON.stringify(valErr.json));
    const cp = await req("POST", "/api/v2/auth/change-password", { token, body: { currentPassword: "WrongPass9x", newPassword: "Xcheck456b", revokeOtherSessions: true } });
    censusError("改密旧密码错误", cp, cp.json);
    check("改密旧密码错误 → 400 INVALID_PASSWORD", cp.status === 400 && cp.json && cp.json.code === "INVALID_PASSWORD", JSON.stringify(cp.json));
    // 改密成功 = 会话轮换（auth.js 必须落盘新 token）
    const cpOk = await req("POST", "/api/v2/auth/change-password", { token, body: { currentPassword: password, newPassword: "Xcheck456b", revokeOtherSessions: true } });
    check("改密成功响应携带新 token（auth.js 立即落盘）", cpOk.status === 200 && cpOk.json && typeof cpOk.json.token === "string");
    const oldDead = await req("GET", "/api/v2/auth/get-session", { token });
    check("旧 token 立即失效（get-session → null）", oldDead.status === 200 && oldDead.json === null);
    token = cpOk.json.token;
  }

  console.log("\n=== 11. SSE（common.js connectSyncEvents 消费：hello 帧 + Bearer 鉴权） ===");
  {
    const ctrl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${PORT}/api/v2/events`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream", Origin: ORIGIN },
      signal: AbortSignal.any([AbortSignal.timeout(10000), ctrl.signal]),
    });
    const reader = res.body.getReader();
    let firstTimer = null;
    const firstTimeout = new Promise((_, rej) => {
      firstTimer = setTimeout(() => rej(new Error("SSE first frame timeout")), 10000);
    });
    let firstValue = null;
    try {
      const chunk = await Promise.race([reader.read(), firstTimeout]);
      firstValue = chunk.value;
    } catch (e) {
      check("SSE hello 首帧超时保护（10s 内必须到达）", false, String((e && e.message) || e));
      try { ctrl.abort(); } catch { /* 忽略 */ }
    } finally {
      if (firstTimer) clearTimeout(firstTimer);
    }
    const first = new TextDecoder().decode(firstValue || new Uint8Array());
    check("SSE content-type=text/event-stream", /text\/event-stream/.test(res.headers.get("content-type") || ""));
    check("hello 帧 {event:'hello',version:1}（connectSyncEvents 首帧）", first.includes('"event":"hello"') && first.includes('"version":1'), first.trim().slice(0, 80));
    ctrl.abort();
    const anon = await fetch(`http://127.0.0.1:${PORT}/api/v2/events`, { signal: AbortSignal.timeout(10000) });
    check("无凭据 SSE → 401", anon.status === 401);
  }

  console.log("\n=== 12. 管理台（P0-6：角色化 + 无密钥回显） ===");
  {
    const denied = await req("GET", "/api/v2/admin/state", { token });
    check("非 admin → 403 ADMIN_REQUIRED", denied.status === 403 && denied.json && denied.json.error && denied.json.error.code === "ADMIN_REQUIRED");
    // admin 引导账号注册（ADMIN_BOOTSTRAP_EMAIL 自动授 admin 角色）
    const reg = await req("POST", "/api/v2/auth/sign-up/email", { body: { email: adminEmail, password: "Admin1234a", name: "Admin" } });
    check("admin 引导账号注册 200", reg.status === 200);
    await sleep(300);
    const entries = outboxRead(dataDir).filter((e) => e.email === adminEmail && e.type === "email-verification");
    const aOtp = entries.length ? entries[entries.length - 1].otp : "";
    const ver = await req("POST", "/api/v2/auth/email-otp/verify-email", { body: { email: adminEmail, otp: aOtp } });
    const adminToken = (ver.json && ver.json.token) || "";
    check("admin 登录态就绪", !!adminToken);
    const state = await req("GET", "/api/v2/admin/state", { token: adminToken });
    const st = state.json || {};
    check("admin/state 200 六区数据齐备", state.status === 200 && st.features && st.plans && Array.isArray(st.accounts) && Array.isArray(st.orders) && st.stats && st.payChannels && st.aiModels);
    check("aiUpstream 仅 {base,hasKey}（不回显 key）", st.aiUpstream && "base" in st.aiUpstream && "hasKey" in st.aiUpstream && !("key" in st.aiUpstream));
    const raw = JSON.stringify(st);
    check("响应体无 sandboxTokenHash/adminKey/aiKey 泄漏", !raw.includes("sandboxTokenHash") && !raw.toLowerCase().includes("adminkey") && !raw.includes("insecure-dev-secret"));
    check("订单视图含 email+note（运营字段）", Array.isArray(st.orders) && st.orders.length >= 1 && "note" in st.orders[0] && "email" in st.orders[0]);
    const cfg = await req("POST", "/api/v2/admin/config", { token: adminToken, body: { features: { aiAssistant: true, autoOrganize: false, aiExport: false, integrations: false } } });
    check("admin/config 写入即时生效（200）", cfg.status === 200, JSON.stringify(cfg.json));
    const feat = (await req("GET", "/api/v2/me/usage", { token })).json || {};
    check("features 覆盖层生效（free.autoOrganize=false）", feat.features && feat.features.autoOrganize === false);
    // 还原，避免影响浏览器走查
    await req("POST", "/api/v2/admin/config", { token: adminToken, body: { features: { aiAssistant: true, autoOrganize: true, aiExport: false, integrations: false } } });
  }

  console.log("\n=== 13. 守卫与 v1 兼容抽查（红线 3 + Deprecation） ===");
  {
    const evil = await req("GET", "/api/v2/plans", { headers: { Origin: "https://evil.example" } });
    check("跨白名单 Origin → 403 ORIGIN_FORBIDDEN", evil.status === 403 && evil.json.error.code === "ORIGIN_FORBIDDEN");
    // fetch/undici 不允许覆写 Host：用 node:http 原生构造 DNS rebinding 请求
    const rebinding = await new Promise((resolve2) => {
      import("node:http").then(({ request }) => {
        const r = request({ host: "127.0.0.1", port: PORT, path: "/api/v2/health", method: "GET", headers: { Host: "evil.example" } }, (res) => {
          let buf = "";
          res.on("data", (c) => (buf += c));
          res.on("end", () => resolve2({ status: res.statusCode, json: (() => { try { return JSON.parse(buf); } catch { return null; } })() }));
        });
        r.on("error", () => resolve2({ status: 0, json: null }));
        r.end();
      });
    });
    check("DNS rebinding Host → 403 HOST_FORBIDDEN", rebinding.status === 403 && rebinding.json && rebinding.json.error && rebinding.json.error.code === "HOST_FORBIDDEN");
    const txt = await fetch(`http://127.0.0.1:${PORT}/api/v2/orders`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Authorization: `Bearer ${token}`, Origin: ORIGIN },
      body: JSON.stringify({ plan: "pro", period: "month", channel: "wechat" }),
    });
    const txtJson = await txt.json().catch(() => null);
    check("text/plain 写请求 → 415 UNSUPPORTED_MEDIA_TYPE", txt.status === 415 && txtJson && txtJson.error && txtJson.error.code === "UNSUPPORTED_MEDIA_TYPE");
    const v1 = await req("GET", "/api/plans");
    check("v1 /api/plans → errcode 形状 + Deprecation 头（legacy 薄壳）", v1.status === 200 && v1.json && "errcode" in v1.json && !!v1.headers.get("deprecation"));
    const q410 = await req("GET", "/api/auth/question");
    const q410b = await req("POST", "/api/auth/reset", { body: { email, answer: "x" } });
    check("v1 安全问题找回（GET question / POST reset）→ 410 Gone（域整体退役）", q410.status === 410 && q410b.status === 410);
  }

  console.log("\n=== ③ 错误码普查汇总（better-auth 原生 vs 自封装） ===");
  for (const c of census) console.log(`  · [${c.where}] HTTP ${c.status} code=${c.code || "(无)"} msg="${(c.message || "").slice(0, 60)}"`);

  console.log(`\n[xcheck] 结果：${pass} 通过 / ${fail} 失败${fail ? "\n失败项：\n  - " + failures.join("\n  - ") : ""}`);
} catch (e) {
  fail++;
  console.error(`[xcheck] 异常终止：${e && e.stack || e}`);
} finally {
  try { child.kill(); } catch { /* 已退出 */ }
  await sleep(300);
  if (!KEEP) { try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟，忽略 */ } }
  else console.log(`[xcheck] 数据保留于 ${dataDir}`);
}
process.exit(fail ? 1 : 0);
