// L1 复评新发现修复回归探针（服务端 + 纯逻辑模块；支持 L1_SRC_ROOT 指向基线源码副本做基线红/修复绿对照）。
// 运行：node --import ./node_modules/tsx/dist/loader.mjs scripts/l1-regression-probe.mts   （cwd = server）
// 特征：全程仅使用 OS 随机空闲端口（listen 0）或内存 app.inject，不占固定端口，不触碰 TPIR 冻结目录。
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { eq } from "drizzle-orm";
import Fastify from "fastify";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(process.env.L1_SRC_ROOT || path.join(HERE, "..", ".."));
const SRV = path.join(SRC, "server");
const imp = (rel: string) => import(pathToFileURL(path.join(SRC, rel)).href);

let pass = 0, fail = 0;
const failures: string[] = [];
function check(id: string, ok: boolean, detail: unknown) {
  const line = `ASSERT ${id} ${ok ? "PASS" : "FAIL"} | ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 300)}`;
  console.log(line);
  if (ok) pass++; else { fail++; failures.push(id); }
}
async function checkAsync(id: string, fn: () => Promise<{ ok: boolean; detail: unknown }> | { ok: boolean; detail: unknown }) {
  try { const r = await fn(); check(id, r.ok, r.detail); }
  catch (e) { check(id, false, "THREW: " + ((e as Error)?.stack || String(e)).slice(0, 400)); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "moox-l1-probe-"));
delete process.env.MOOX_MODE;
process.env.MOOX_ALLOW_SANDBOX_PAY = "1";

// ---------- DB helper ----------
const { openDb } = await imp("server/src/db/index.ts");
const schema = await imp("server/src/db/schema.ts");

function freshDb(name: string) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  const { db, sqlite } = openDb(path.join(dir, "test.db"));
  migrate(db, { migrationsFolder: path.join(SRV, "migrations") });
  return { db, sqlite };
}
function seedUser(db: any, id: string, role = "user") {
  db.insert(schema.user).values({ id, name: id, email: `${id}@l1.test`, role }).run();
}
const mkRuntime = async (db: any, envBase = "https://env-upstream.example/v1") => {
  const { RuntimeConfig } = await imp("server/src/services/runtime-config.ts");
  return new RuntimeConfig(db, { base: envBase, key: "env-key", models: ["m1", "m2"] }, {}, { host: "", port: 0, secure: false, user: "", pass: "", from: "" });
};

// ---------- 1. mergeTombMaps 本地新墓碑不被远端旧 exportedAt 洗掉 + FALLBACK 一致 ----------
await checkAsync("L1-TOMB-01", async () => {
  const { mergeTombMaps, mergeListSets } = await imp("shared/sync-list-merge.js");
  const now = 1700000000000;
  const exportedAt = now - 10 * 60 * 1000; // 远端快照 10 分钟前导出
  const localTombs = { L1: now - 60000 };    // 本机 1 分钟前刚删除
  const remoteLists = [{ _id: "L1", title: "old", time: now - 3600000, updatedAt: now - 3600000 }];
  const merged = mergeTombMaps(localTombs, {}, { now, exportedAt });
  const sets = mergeListSets([], remoteLists, localTombs, {}, { now, exportedAt });
  // 远端未来恶意墓碑仍须被 min(now, exportedAt)+skew 拦截
  const capped = mergeTombMaps({}, { evil: now + 3600000 }, { now, exportedAt });
  const ok = merged.L1 === localTombs.L1
    && sets.tombstones.L1 === localTombs.L1
    && sets.lists.length === 0
    && capped.evil === undefined;

  // P-121 / N-121：sync.js 已改为顶层静态 import 唯一共享源 shared/sync-list-merge.js，删除 FALLBACK 本地副本
  const syncSrc = fs.readFileSync(path.join(SRC, "js/sync.js"), "utf8");
  const staticImportOk = /^import\s*\{[^}]*\bmergeListSets\b[^}]*\}\s*from\s*["']\.\.\/shared\/sync-list-merge\.js["']/m.test(syncSrc);
  const noFallback = !/const\s+FALLBACK_LIST_MERGE\s*=/.test(syncSrc) && !syncSrc.includes("_listMergeModP");
  // 共享单源函数二次确认：同墓碑输入下 mergeListSets 返回完全一致且不依赖本地回退副本
  const singleSets = mergeListSets([], remoteLists, localTombs, {}, { now, exportedAt });
  const singleOk = singleSets.tombstones.L1 === localTombs.L1 && singleSets.lists.length === 0
    && JSON.stringify(singleSets) === JSON.stringify(sets);
  return { ok: ok && staticImportOk && noFallback && singleOk, detail: { sharedTomb: merged.L1, sharedLists: sets.lists.length, staticImportOk, noFallback, singleOk } };
});

// ---------- 2. orders: 外部网关 pending 不关单、幂等重放返回 checkoutUrl、沙箱同方案周期关旧、payChannels 门控 ----------
await checkAsync("L1-ORD-01", async () => {
  const { db, sqlite } = freshDb("ord1");
  try {
    seedUser(db, "u1");
    const runtime = await mkRuntime(db);
    const { createOrder } = await imp("server/src/services/orders.ts");
    const ctxBase = { userId: "u1", actorEmail: "u1@l1.test", publicOrigin: "https://app.l1.test" };
    const r1 = await createOrder(db, runtime, { driver: "sandbox", payKind: "cashier", createOrder: (c: any) => ({ payUrl: `${c.publicOrigin}/cashier/${c.orderId}`, qrContent: "q" }), async queryOrder() { return { status: "pending" }; } } as any, { ...ctxBase, input: { plan: "pro", period: "month", channel: "wechat" } });
    const r2 = await createOrder(db, runtime, { driver: "sandbox", payKind: "cashier", createOrder: (c: any) => ({ payUrl: `${c.publicOrigin}/cashier/${c.orderId}`, qrContent: "q" }), async queryOrder() { return { status: "pending" }; } } as any, { ...ctxBase, input: { plan: "pro", period: "year", channel: "wechat" } });
    const r3 = await createOrder(db, runtime, { driver: "sandbox", payKind: "cashier", createOrder: (c: any) => ({ payUrl: `${c.publicOrigin}/cashier/${c.orderId}`, qrContent: "q" }), async queryOrder() { return { status: "pending" }; } } as any, { ...ctxBase, input: { plan: "ultra", period: "year", channel: "wechat" } });
    const r4 = await createOrder(db, runtime, { driver: "sandbox", payKind: "cashier", createOrder: (c: any) => ({ payUrl: `${c.publicOrigin}/cashier/${c.orderId}`, qrContent: "q" }), async queryOrder() { return { status: "pending" }; } } as any, { ...ctxBase, input: { plan: "pro", period: "year", channel: "wechat" } });
    if (!r1.ok || !r2.ok || !r3.ok || !r4.ok) return { ok: false, detail: { r1, r2, r3, r4 } };
    const o1 = db.select().from(schema.orders).where(eq(schema.orders.id, (r1 as any).order.id)).get();
    const o2 = db.select().from(schema.orders).where(eq(schema.orders.id, (r2 as any).order.id)).get();
    const o2b = db.select().from(schema.orders).where(eq(schema.orders.id, (r4 as any).order.id)).get();
    // o1(pro/month) 不被 pro/year、ultra/year 关闭；o2(pro/year) 被同方案同周期 o2b 关闭
    return {
      ok: o1.status === "pending" && o2.status === "closed" && o2b.status === "pending",
      detail: { o1: o1.status, o2: o2.status, o2b: o2b.status },
    };
  } finally { sqlite.close(); }
});

await checkAsync("L1-ORD-02", async () => {
  const { db, sqlite } = freshDb("ord2");
  try {
    seedUser(db, "u1");
    const runtime = await mkRuntime(db);
    const { createOrder } = await imp("server/src/services/orders.ts");
    let seq = 0;
    const extGw: any = {
      driver: "hyperswitch", payKind: "external",
      async createOrder() { seq++; return { payUrl: `https://hs.example/checkout/${seq}`, qrContent: `https://hs.example/checkout/${seq}`, gatewayRef: `pay_${seq}` }; },
      async queryOrder(ref: string) { return { status: "pending", checkoutUrl: `https://hs.example/replayed-${ref}` }; },
    };
    const ctx = { userId: "u1", actorEmail: "u1@l1.test", publicOrigin: "https://app.l1.test" };
    const e1 = await createOrder(db, runtime, extGw, { ...ctx, input: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "req-ext-1" } });
    if (!e1.ok) return { ok: false, detail: e1 };
    const e1Id = (e1 as any).order.id;
    const e1Ref = db.select().from(schema.orders).where(eq(schema.orders.id, e1Id)).get().gatewayRef;
    // 再次下外部新单（不同 clientRequestId）：旧 external pending 不得被本地关闭
    const e2 = await createOrder(db, runtime, extGw, { ...ctx, input: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "req-ext-2" } });
    // 幂等重放 e1 的 clientRequestId：必须返回非空可用 checkoutUrl（来自网关查单）
    const replay = await createOrder(db, runtime, extGw, { ...ctx, input: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "req-ext-1" } });
    const e1Row = db.select().from(schema.orders).where(eq(schema.orders.id, e1Id)).get();
    const replayUrl = replay.ok ? (replay as any).order.payUrl : "";
    return {
      ok: e2.ok && e1Row.status === "pending" && replay.ok && replayUrl === `https://hs.example/replayed-${e1Ref}` && (replay as any).order.id === e1Id,
      detail: { e2ok: e2.ok, e1Status: e1Row.status, replayOk: replay.ok, replayUrl },
    };
  } finally { sqlite.close(); }
});

await checkAsync("L1-ORD-03", async () => {
  const { db, sqlite } = freshDb("ord3");
  try {
    seedUser(db, "u1");
    const runtime = await mkRuntime(db);
    runtime.setAdminPatch({ payChannels: ["alipay"] });
    const { createOrder } = await imp("server/src/services/orders.ts");
    const sbGw: any = { driver: "sandbox", payKind: "cashier", createOrder: (c: any) => ({ payUrl: "u", qrContent: "q" }), async queryOrder() { return { status: "pending" }; } };
    const bad = await createOrder(db, runtime, sbGw, { userId: "u1", actorEmail: "u1@l1.test", publicOrigin: "https://app.l1.test", input: { plan: "pro", period: "month", channel: "wechat" } });
    return { ok: !bad.ok && bad.code === "channel_invalid", detail: bad };
  } finally { sqlite.close(); }
});

// ---------- 3. settleOrder：真实网关 notify 对 closed/过期单可交付，refunded 拒、沙箱 closed 仍拒、金额不符仍拒 ----------
await checkAsync("L1-PAY-01", async () => {
  const { db, sqlite } = freshDb("pay1");
  try {
    seedUser(db, "u1");
    const { settleOrder } = await imp("server/src/services/payments.ts");
    const now = Date.now();
    const mkOrder = (id: string, status: string, expiresAt: number) => {
      db.insert(schema.orders).values({
        id, userId: "u1", plan: "pro", period: "month", amountCents: 990, currency: "CNY", channel: "wechat",
        status, gatewayRef: null, createdAt: now - 3600000, expiresAt, paidAt: null, settledAt: null,
        sandboxTokenHash: null, note: "", refundedAt: status === "refunded" ? now - 1000 : null, clientRequestId: null,
      }).run();
    };
    mkOrder("MXCLOSED", "closed", now + 600000);
    mkOrder("MXCLOSED2", "closed", now + 600000);
    mkOrder("MXEXP", "pending", now - 1000);
    mkOrder("MXREFUND", "refunded", now + 600000);
    mkOrder("MXSB", "closed", now + 600000);

    const rClosed = settleOrder(db, "MXCLOSED", { source: "notify", allowClosedGatewayPaid: true, amountCents: 990, currency: "CNY", actor: "hs" } as any);
    const rExp = settleOrder(db, "MXEXP", { source: "notify", allowClosedGatewayPaid: true, amountCents: 990, currency: "CNY", actor: "hs" } as any);
    const rRefund = settleOrder(db, "MXREFUND", { source: "notify", allowClosedGatewayPaid: true, amountCents: 990, currency: "CNY", actor: "hs" } as any);
    const rSb = settleOrder(db, "MXSB", { source: "sandbox", allowClosedGatewayPaid: true, actor: "u1" } as any);
    const rAmt = settleOrder(db, "MXCLOSED2", { source: "notify", allowClosedGatewayPaid: true, amountCents: 1, currency: "CNY", actor: "hs" } as any);
    const sub = db.select().from(schema.subscriptions).where(eq(schema.subscriptions.userId, "u1")).get();
    return {
      ok: rClosed.ok && rExp.ok && !rRefund.ok && rRefund.code === "closed" && !rSb.ok && rSb.code === "closed" && !rAmt.ok && Boolean(sub && sub.plan === "pro" && sub.periodEnd > now + 50 * 86400000),
      detail: { rClosed: rClosed.ok, rExp: rExp.ok, rRefund, rSb, sub },
    };
  } finally { sqlite.close(); }
});

// ---------- 4. Hyperswitch fetch 超时 signal + queryOrder 回传 checkoutUrl ----------
await checkAsync("L1-PAY-02", async () => {
  const { HyperswitchGateway, GatewayUnavailableError } = await imp("server/src/services/payments.ts");
  const origFetch = globalThis.fetch;
  const prevT = process.env.MOOX_PAY_GATEWAY_TIMEOUT_MS;
  process.env.MOOX_PAY_GATEWAY_TIMEOUT_MS = "1000";
  const seenSignals: boolean[] = [];
  let mode = "hang";
  globalThis.fetch = ((url: string, init: any) => {
    seenSignals.push(Boolean(init && init.signal && typeof init.signal.addEventListener === "function"));
    if (mode === "hang") {
      return new Promise((_, reject) => {
        const sig = init?.signal;
        if (!sig) return; // 基线无 signal：永不 resolve，由外层 race 超时判红
        sig.addEventListener("abort", () => reject(new DOMException("aborted", "TimeoutError")), { once: true });
      });
    }
    return Promise.resolve(new Response(JSON.stringify({ status: "requires_action", next_action: { type: "redirect_to_url", redirect_to_url: "https://hs.example/pay-page-1" } }), { status: 200, headers: { "content-type": "application/json" } }));
  }) as any;
  try {
    const gw = new HyperswitchGateway({ url: "https://hs-mock.local", apiKey: "k", webhookSecret: "s", profileId: "" });
    const t0 = Date.now();
    let createThrew = false, createTimedOutHang = false;
    try {
      await Promise.race([
        gw.createOrder({ orderId: "MXT1", amountCents: 990, channel: "wechat", publicOrigin: "https://app.l1.test" }),
        new Promise((_, rej) => setTimeout(() => { createTimedOutHang = true; rej(new Error("race-timeout")); }, 3500)),
      ]);
    } catch (e) {
      if (e instanceof GatewayUnavailableError && !createTimedOutHang) createThrew = true;
    }
    const elapsed = Date.now() - t0;
    mode = "json";
    const q = await gw.queryOrder("pay_abc123");
    return {
      ok: createThrew && elapsed < 3000 && seenSignals.every(Boolean) && (q as any).checkoutUrl === "https://hs.example/pay-page-1",
      detail: { createThrew, elapsed, seenSignals, checkoutUrl: (q as any).checkoutUrl },
    };
  } finally {
    globalThis.fetch = origFetch;
    if (prevT === undefined) delete process.env.MOOX_PAY_GATEWAY_TIMEOUT_MS; else process.env.MOOX_PAY_GATEWAY_TIMEOUT_MS = prevT;
  }
});

// ---------- 5. mail.ts 写盘失败不毒化后续队列 ----------
await checkAsync("L1-MAIL-01", async () => {
  const { SandboxMailProvider } = await imp("server/src/services/mail.ts");
  const dir = path.join(TMP, "outbox");
  const logger: any = { info() {}, warn() {}, error() {} };
  const provider = new SandboxMailProvider(dir, logger);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const targetFile = path.join(dir, `${day}.json`);
  // 预置同名目录使第一次 writeFileSync 必失败（EISDIR/EPERM）
  fs.mkdirSync(targetFile, { recursive: true });
  let firstRejected = false;
  try { await provider.sendMail({ to: "a@l1.test", subject: "s1", text: "t1" }); } catch { firstRejected = true; }
  fs.rmdirSync(targetFile); // 排除故障
  let secondOk = true;
  try { await provider.sendMail({ to: "b@l1.test", subject: "s2", text: "t2" }); } catch { secondOk = false; }
  const arr = JSON.parse(fs.readFileSync(targetFile, "utf8"));
  return { ok: firstRejected && secondOk && Array.isArray(arr) && arr.length === 1 && arr[0].email === "b@l1.test", detail: { firstRejected, secondOk, count: arr.length } };
});

// ---------- 6. runtime-config: setAdminPatch 事务回滚 + aiUpstream.base 空串回退 env ----------
await checkAsync("L1-CFG-01", async () => {
  const { db, sqlite } = freshDb("cfg1");
  try {
    const runtime = await mkRuntime(db, "https://env-base.example/v1");
    let threw = false;
    try {
      runtime.setAdminPatch({ features: { aiAssistant: false }, plans: { pro: { price: { month: -5 } } }, loginNote: [] });
    } catch { threw = true; }
    const rows = db.select().from(schema.appConfig).all();
    const dbHasFeatures = rows.some((r: any) => r.key === "features");
    const dbHasPlans = rows.some((r: any) => r.key === "plans");
    const memFeatureOk = runtime.featuresOverride.aiAssistant !== false;

    // 契约：显式 base 写入后，只改 key（不传 base）保留 base；显式传 base:'' 清空上游走沙箱（UI 留空=沙箱语义）
    runtime.setAdminPatch({ aiUpstream: { base: "https://admin-base.example/v1", key: "sk-admin-1" } });
    runtime.setAdminPatch({ aiUpstream: { key: "sk-admin-new" } });
    const upKeyOnly = runtime.aiUpstream;
    runtime.setAdminPatch({ aiUpstream: { base: "" } });
    const upAfterClear = runtime.aiUpstream;
    return {
      ok: threw && !dbHasFeatures && !dbHasPlans && memFeatureOk
        && upKeyOnly.base === "https://admin-base.example/v1" && upKeyOnly.key === "sk-admin-new"
        && upAfterClear.base === "",
      detail: { threw, dbHasFeatures, dbHasPlans, memFeatureOk, upKeyOnly: { base: upKeyOnly.base, key: upKeyOnly.key }, clearBase: upAfterClear.base },
    };
  } finally { sqlite.close(); }
});

// ---------- 7. ai-sessions: 更新未传 createdAt 保留原创建时间 ----------
await checkAsync("L1-AIS-01", async () => {
  const { db, sqlite } = freshDb("ais1");
  try {
    seedUser(db, "u1");
    const { putSession } = await imp("server/src/services/ai-sessions.ts");
    const now = Date.now();
    const r1 = putSession(db, "u1", "s1", { title: "t1", createdAt: now - 500000, updatedAt: now - 400000, messages: [{ role: "user", content: "hi", at: 1 }] }, now - 399000);
    const r2 = putSession(db, "u1", "s1", { title: "t2", updatedAt: now - 1000, messages: [{ role: "user", content: "hi2", at: 2 }] }, now);
    const row = db.select().from(schema.aiSessions).where(eq(schema.aiSessions.id, "s1")).get();
    return { ok: r1.saved === true && r2.saved === true && row.createdAt === now - 500000, detail: { r1, r2, createdAt: row.createdAt, expected: now - 500000 } };
  } finally { sqlite.close(); }
});

// ---------- 8. extractReadableHtml 超 cap 无靠后 > 时也硬截断且无半截标签 ----------
await checkAsync("L1-EXT-01", async () => {
  const { extractReadableHtml } = await imp("server/src/services/extract.ts");
  // <p> 后连续 1500 字纯文本无内部 '>'：lastIndexOf('>', cap)=2（<=cap*0.6），基线不截断返回 1507 字 > cap，修复后硬截到 <=500
  const html = "<article><p>" + "x".repeat(1500) + "</p></article>";
  const cap = 500;
  const out = extractReadableHtml(html, "https://example.com/a", cap);
  const lastLt = out.lastIndexOf("<");
  const dangling = lastLt >= 0 && out.indexOf(">", lastLt) === -1;
  return { ok: out.length <= cap && !dangling && out.length > 0, detail: { len: out.length, cap, dangling } };
});

// ---------- 9. 全局 rate-limit keyGenerator 使用 IPv6 /64 归一桶 ----------
await checkAsync("L1-RL-01", async () => {
  const { registerGlobalRateLimit, normalizeIpForBucket, ipBucketKey } = await imp("server/src/plugins/rate-limit.ts");
  const app = Fastify({ logger: false });
  await registerGlobalRateLimit(app, app.log, 2);
  app.get("/ping", async () => ({ ok: true }));
  const app2 = Fastify({ logger: false });
  await registerGlobalRateLimit(app2, app2.log, 2);
  app2.get("/ping", async () => ({ ok: true }));
  await Promise.all([app.ready(), app2.ready()]);
  try {
    const a1 = await app.inject({ method: "GET", url: "/ping", remoteAddress: "2001:db8::1" });
    const a2 = await app.inject({ method: "GET", url: "/ping", remoteAddress: "2001:db8::2" });
    const a3 = await app.inject({ method: "GET", url: "/ping", remoteAddress: "2001:db8::3" });
    const v4 = await app.inject({ method: "GET", url: "/ping", remoteAddress: "203.0.113.9" });
    // IPv4-mapped（::ffff:x.x.x.x）不得全部折叠进同一 ::/64 桶：两个不同 IPv4 各请求互不挤占对方额度
    const m1 = await app2.inject({ method: "GET", url: "/ping", remoteAddress: "::ffff:203.0.113.1" });
    const m1b = await app2.inject({ method: "GET", url: "/ping", remoteAddress: "::ffff:203.0.113.1" });
    const m2 = await app2.inject({ method: "GET", url: "/ping", remoteAddress: "::ffff:198.51.100.2" });
    const normOk = normalizeIpForBucket("2001:db8::1") === normalizeIpForBucket("2001:db8::2")
      && String(normalizeIpForBucket("2001:db8::1")).startsWith("2001:db8") && String(normalizeIpForBucket("2001:db8::1")).endsWith("::/64")
      && normalizeIpForBucket("::ffff:203.0.113.7") === "203.0.113.7"
      && normalizeIpForBucket("::ffff:cb00:7107") === "203.0.113.7"
      && normalizeIpForBucket("::1") === "::1"
      && ipBucketKey("login:", "::ffff:203.0.113.1") !== ipBucketKey("login:", "::ffff:198.51.100.1");
    return { ok: a1.statusCode === 200 && a2.statusCode === 200 && a3.statusCode === 429 && v4.statusCode === 200
      && m1.statusCode === 200 && m1b.statusCode === 200 && m2.statusCode === 200 && normOk,
      detail: { v6s: [a1.statusCode, a2.statusCode, a3.statusCode, v4.statusCode], mappedS: [m1.statusCode, m1b.statusCode, m2.statusCode], normOk } };
  } finally { await Promise.all([app.close(), app2.close()]); }
});

// ---------- 10. ai-proxy openai 非流式坏 JSON 回滚配额并发 502；合法 JSON 正常成功 ----------
await checkAsync("L1-AIP-01", async () => {
  const { db, sqlite } = freshDb("aip1");
  let upServer: http.Server | null = null;
  let app: any = null;
  try {
    seedUser(db, "u1");
    const runtime = await mkRuntime(db);
    let upMode = "bad";
    upServer = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (upMode === "bad") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("<<<definitely-not-json>>>");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "m-badjson", choices: [{ index: 0, message: { role: "assistant", content: "ok-answer" }, finish_reason: "stop" }] }));
        }
      });
    });
    await new Promise<void>((r) => upServer!.listen(0, "127.0.0.1", () => r()));
    const upPort = (upServer.address() as any).port;
    db.insert(schema.aiChannels).values({
      id: "ch-badjson", name: "badjson", protocol: "openai", baseUrl: `http://127.0.0.1:${upPort}/v1`, apiKey: "sk-up-test",
      enabled: true, priority: 10, modelsJson: JSON.stringify([{ id: "m-badjson", label: "m-badjson" }]),
      lastFetchAt: null, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();

    const { handleChatCompletion, AiRateLimiter } = await imp("server/src/services/ai-proxy.ts");
    app = Fastify({ logger: false });
    const limiter = new AiRateLimiter();
    app.post("/chat", async (req: any, reply: any) => {
      await handleChatCompletion(req, reply, { db, runtime, limiter, userId: "u1", disabled: false });
      return reply;
    });
    await app.ready();

    const sumUsed = () => db.select().from(schema.aiUsage).where(eq(schema.aiUsage.userId, "u1")).all().reduce((s: number, r: any) => s + (r.used || 0), 0);
    const before = sumUsed();
    const badResp = await app.inject({ method: "POST", url: "/chat", payload: { model: "m-badjson", stream: false, messages: [{ role: "user", content: "hi" }] } });
    const afterBad = sumUsed();
    upMode = "ok";
    const okResp = await app.inject({ method: "POST", url: "/chat", payload: { model: "m-badjson", stream: false, messages: [{ role: "user", content: "hi" }] } });
    const afterOk = sumUsed();
    return {
      ok: badResp.statusCode === 502 && afterBad === before && okResp.statusCode === 200 && afterOk === before + 1,
      detail: { badStatus: badResp.statusCode, before, afterBad, okStatus: okResp.statusCode, afterOk, body: badResp.body.slice(0, 120) },
    };
  } finally {
    if (app) await app.close();
    if (upServer) { (upServer as any).closeAllConnections?.(); await new Promise<void>((r) => upServer!.close(() => r())); }
    sqlite.close();
  }
});

// ---------- 11. 客户端/前端静态与契约核验 ----------
await checkAsync("L1-SRC-01", async () => {
  const aiJs = fs.readFileSync(path.join(SRC, "js/ai.js"), "utf8");
  const appJs = fs.readFileSync(path.join(SRC, "server/src/web/app/app.js"), "utf8");
  const shellJs = fs.readFileSync(path.join(SRC, "server/src/web/console/shell.js"), "utf8");
  const optJs = fs.readFileSync(path.join(SRC, "js/options.js"), "utf8");
  const rlJs = fs.readFileSync(path.join(SRC, "js/readlater.js"), "utf8");
  const { MSG_TIMEOUTS } = await imp("client-core/timeouts.js");
  const t1 = aiJs.includes("MSG_TIMEOUTS.aiHttpMs") && !/setTimeout\(\(\) => ctrl\.abort\(\), 30000\)/.test(aiJs) && MSG_TIMEOUTS.aiHttpMs > 60000 && MSG_TIMEOUTS.aiHttpMs < MSG_TIMEOUTS.aiTaskMs && MSG_TIMEOUTS.aiTaskMs >= 70000;
  const t2 = appJs.includes("'ap.readerLoading': '正在加载正文…'") && appJs.includes("'ap.readerLoading': 'Loading article…'");
  const t3 = /ME\?\.role === 'ops' \? t\('c\.role\.ops'\)/.test(shellJs);
  const t4 = ["'webdavUser'", "'aiProviderActive'", "'settingsKeyAt'", "'credTombstones'"].every((k) => optJs.includes(k));
  const t5 = rlJs.includes("document.querySelector('.mx-dialog-mask, .mx-reader')");
  return { ok: t1 && t2 && t3 && t4 && t5, detail: { t1, t2, t3, t4, t5 } };
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录残留不影响 */ }
console.log(`SUMMARY L1-REGRESSION pass=${pass} fail=${fail}${fail ? " ids=" + failures.join(",") : ""}`);
process.exit(fail ? 1 : 0);
