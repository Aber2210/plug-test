import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { openDb } from "../../server/src/db/index.js";
import { loadConfig } from "../../server/src/config.js";
import { RuntimeConfig } from "../../server/src/services/runtime-config.js";
import {
  MailNotConfiguredError, RuntimeMailProvider, SandboxMailProvider,
} from "../../server/src/services/mail.js";
import { registerSyncRoutes } from "../../server/src/routes/sync.js";
import type { Auth } from "../../server/src/lib/auth-types.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const Fastify = requireFromServer("fastify") as typeof import("fastify").default;
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");
const DAY = 86_400_000;

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as never;

function saveEnv(keys: string[]) {
  const s: Record<string, string | undefined> = {};
  for (const k of keys) s[k] = process.env[k];
  return s;
}
function restoreEnv(s: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(s)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

// A-320：better-auth 后台异步发信落盘可能晚于接口响应返回，轮询等待 outbox 文件出现，避免裸 readdirSync 竞态
async function waitForOutboxFiles(dir: string, timeoutMs = 3000): Promise<string[]> {
  const outbox = path.join(dir, "outbox");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const files = fs.existsSync(outbox) ? fs.readdirSync(outbox).filter((f) => f.endsWith(".json")) : [];
    if (files.length > 0 || Date.now() >= deadline) return files;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForOtp(dir: string, email: string, timeoutMs = 3000): Promise<string> {
  const outbox = path.join(dir, "outbox");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const files = fs.existsSync(outbox) ? fs.readdirSync(outbox).filter((f) => f.endsWith(".json")) : [];
    for (const f of files) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(outbox, f), "utf8"));
        if (!Array.isArray(parsed)) continue;
        const match = parsed
          .filter((m): m is { email: string; type: string; otp: string } => {
            if (!m || typeof m !== "object") return false;
            const rec = m as Record<string, unknown>;
            return rec.email === email && rec.type === "email-verification" && typeof rec.otp === "string" && rec.otp.length > 0;
          })
          .at(-1);
        if (match) return match.otp;
      } catch { /* 文件正在写入暂不可解析时跳过本次迭代 */ }
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for email-verification OTP of ${email} in ${outbox}`);
}

test("N-107 SandboxMailProvider / RuntimeMailProvider: prod without flag rejects SMTP_NOT_CONFIGURED and writes nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-mail-test-"));
  const outbox = path.join(dir, "outbox");
  const snap = saveEnv(["NODE_ENV", "MOOX_ALLOW_OUTBOX_MAIL"]);
  try {
    process.env.NODE_ENV = "production";
    delete process.env.MOOX_ALLOW_OUTBOX_MAIL;

    const sb = new SandboxMailProvider(outbox, noopLogger);
    await assert.rejects(sb.sendVerificationOTP({ email: "a@b.test", otp: "123456", type: "sign-in" }), (err: unknown) => {
      const e = err as { code?: string; statusCode?: number };
      assert.equal(e.code, "SMTP_NOT_CONFIGURED");
      assert.equal(e.statusCode, 503);
      return true;
    });
    await assert.rejects(sb.sendMail({ to: "a@b.test", subject: "s", text: "t" }), (err: unknown) => (err as { code?: string }).code === "SMTP_NOT_CONFIGURED");
    assert.ok(!fs.existsSync(outbox) || fs.readdirSync(outbox).filter((f) => f.endsWith(".json")).length === 0, "no outbox json file written in prod fail-closed");

    const cfg = loadConfig({ NODE_ENV: "production", MOOX_AUTH_SECRET: "k".repeat(40), MOOX_DB_PATH: path.join(dir, "moox.db") });
    const rt = new RuntimeMailProvider(cfg, noopLogger, () => ({ host: "", port: 0, secure: false, user: "", pass: "", from: "" }));
    await assert.rejects(rt.sendVerificationOTP({ email: "a@b.test", otp: "123456", type: "sign-in" }), (err: unknown) => (err as { code?: string }).code === "SMTP_NOT_CONFIGURED");
    await assert.rejects(rt.sendTestMail("a@b.test"), (err: unknown) => err instanceof MailNotConfiguredError);

    process.env.MOOX_ALLOW_OUTBOX_MAIL = "1";
    await rt.sendVerificationOTP({ email: "a@b.test", otp: "654321", type: "sign-in" });
    const files = fs.readdirSync(outbox).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1, `expected 1 outbox json file, got ${files}`);
    const arr = JSON.parse(fs.readFileSync(path.join(outbox, files[0]!), "utf8")) as Array<{ otp?: string }>;
    assert.equal(arr.at(-1)?.otp, "654321", "outbox stays JSON array format for OTP lookup");
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(outbox, files[0]!)).mode & 0o777;
      assert.equal(mode, 0o600, `outbox mode must be 0600, got ${mode.toString(8)}`);
    }
    const oldName = new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10).replace(/-/g, "") + ".json";
    const newName = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10).replace(/-/g, "") + ".json";
    fs.writeFileSync(path.join(outbox, oldName), "[]");
    fs.writeFileSync(path.join(outbox, newName), "[]");
    await rt.sendMail({ to: "a@b.test", subject: "receipt", text: "hello" });
    assert.ok(!fs.existsSync(path.join(outbox, oldName)), ">7d old outbox file removed");
    assert.ok(fs.existsSync(path.join(outbox, newName)), "recent outbox file kept");

    process.env.NODE_ENV = "development";
    delete process.env.MOOX_ALLOW_OUTBOX_MAIL;
    await rt.sendVerificationOTP({ email: "b@b.test", otp: "111222", type: "email-verification" });
  } finally {
    restoreEnv(snap);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function buildSyncApp(subRows: Array<{ userId: string; plan: string; periodEnd: number }>) {
  const { db, sqlite } = openDb(":memory:");
  migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
  const now = Date.now();
  for (const r of subRows) {
    sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)").run(r.userId, r.userId, `${r.userId}@moox.test`, now, now);
    sqlite.prepare("INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(r.userId, r.plan, r.periodEnd, now, now);
    sqlite.prepare("INSERT INTO sync_snapshots (user_id, version, data, size, created_at, updated_at) VALUES (?, 2, ?, 40, ?, ?)").run(r.userId, JSON.stringify({ format: "moox-sync/1", lists: [] }), now, now);
  }
  const runtime = new RuntimeConfig(db, { base: "", key: "", models: [] }, {}, { host: "", port: 0, secure: false, user: "", pass: "", from: "" });
  const app = Fastify();
  const auth = {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const uid = headers.get("x-test-uid");
        return uid ? { user: { id: uid, email: `${uid}@moox.test`, role: "user" }, session: { id: `s-${uid}` } } : null;
      },
    },
  } as unknown as Auth;
  registerSyncRoutes(app, { auth, db, runtime, maxBytes: 2 * 1024 * 1024, retentionDays: 90 });
  await app.ready();
  return { app, sqlite };
}

test("N-103 GET /api/v2/sync 30-day readonly grace for expired paid subs; POST & pure Free & >30d rejected", async () => {
  const now = Date.now();
  const { app, sqlite } = await buildSyncApp([
    { userId: "u-grace", plan: "pro", periodEnd: now - 5 * DAY },
    { userId: "u-expire-edge", plan: "pro", periodEnd: now - 29 * DAY },
    { userId: "u-too-old", plan: "pro", periodEnd: now - 31 * DAY },
    { userId: "u-free", plan: "free", periodEnd: 0 },
  ]);
  try {
    const g1 = await app.inject({ method: "GET", url: "/api/v2/sync", headers: { "x-test-uid": "u-grace" } });
    assert.equal(g1.statusCode, 200, `grace GET expected 200, got ${g1.statusCode} body=${g1.body}`);
    assert.equal(g1.headers["x-moox-sync-readonly-grace"], "1");

    const p1 = await app.inject({ method: "POST", url: "/api/v2/sync?base_version=2", headers: { "x-test-uid": "u-grace", "content-type": "application/json" }, payload: "{}" });
    assert.equal(p1.statusCode, 403, "grace POST must still be 403");
    assert.equal((p1.json() as { error: { code: string } }).error.code, "SYNC_NOT_IN_PLAN");

    const gEdge = await app.inject({ method: "GET", url: "/api/v2/sync", headers: { "x-test-uid": "u-expire-edge" } });
    assert.equal(gEdge.statusCode, 200);
    assert.equal(gEdge.headers["x-moox-sync-readonly-grace"], "1");

    const gOld = await app.inject({ method: "GET", url: "/api/v2/sync", headers: { "x-test-uid": "u-too-old" } });
    assert.equal(gOld.statusCode, 403, ">30d expired GET must be 403");

    const gFree = await app.inject({ method: "GET", url: "/api/v2/sync", headers: { "x-test-uid": "u-free" } });
    assert.equal(gFree.statusCode, 403, "pure Free (periodEnd=0) GET must be 403");
    const pFree = await app.inject({ method: "POST", url: "/api/v2/sync", headers: { "x-test-uid": "u-free", "content-type": "application/json" }, payload: "{}" });
    assert.equal(pFree.statusCode, 403);
  } finally {
    await app.close();
    sqlite.close();
  }
});

// ---- Real spawned server HTTP checks ----

async function getFreePort(): Promise<number> {
  for (let p = 28601; p <= 28649; p++) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(false));
      s.once("listening", () => s.close(() => resolve(true)));
      s.listen(p, "127.0.0.1");
    });
    if (ok) return p;
  }
  throw new Error("no free port in 28601-28649");
}

async function waitReady(port: number, child: ChildProcess, getLog: () => string, timeoutMs = 120000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`server exited early code=${child.exitCode}\n${getLog().slice(-1500)}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/v2/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server health timeout\n${getLog().slice(-2000)}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    new Promise<void>((r) => setTimeout(() => {
      if (child.exitCode === null) { try { process.kill(child.pid!, "SIGKILL"); } catch { /* ignore */ } }
      r();
    }, 5000)),
  ]);
}

test("N-107 real prod HTTP OTP send: non-2xx & zero outbox files without flag; 200 + outbox with MOOX_ALLOW_OUTBOX_MAIL=1", { timeout: 360000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-prod-mail-http-"));
  const dbPath = path.join(dir, "moox.db");
  const port = await getFreePort();
  const outboxDir = path.join(dir, "outbox");
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: "production",
    MOOX_MODE: "local",
    MOOX_PAY_DRIVER: "off",
    MOOX_DB_PATH: dbPath,
    MOOX_ORIGIN: `http://127.0.0.1:${port}`,
    MOOX_AUTH_SECRET: "prod-mail-http-secret-0123456789abcdef",
    MOOX_AUTO_APPROVE_SIGNUP: "1",
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0",
    MOOX_GLOBAL_RATE_LIMIT_MAX: "100000",
  };
  delete baseEnv.MOOX_ALLOW_OUTBOX_MAIL;

  let log = "";
  let child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: serverDir, env: baseEnv, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (d) => { log += d.toString(); });
  child.stderr!.on("data", (d) => { log += d.toString(); });
  try {
    await waitReady(port, child, () => log);
    const su = await fetch(`http://127.0.0.1:${port}/api/v2/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "prodotp@moox.test", password: "Passw0rd123", name: "P" }),
    });
    assert.ok(su.status === 200, `sign-up response ${su.status}`);
    const r1 = await fetch(`http://127.0.0.1:${port}/api/v2/auth/email-otp/send-verification-otp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "prodotp@moox.test", type: "sign-in" }),
    });
    const r1Text = await r1.text();
    const files1 = fs.existsSync(outboxDir) ? fs.readdirSync(outboxDir).filter((f) => f.endsWith(".json")) : [];
    console.info(`[N-107 evidence] prod OTP fail-closed HTTP status=${r1.status} body=${r1Text} outboxJsonFiles=${files1.length}`);
    assert.ok(r1.status >= 400, `expected non-2xx OTP send in prod without SMTP/escape hatch, got ${r1.status} ${r1Text} (files=${files1.length})`);
    assert.equal(files1.length, 0, `expected zero outbox files, got ${files1}`);

    await stopChild(child);
    log = "";
    child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: serverDir, env: { ...baseEnv, MOOX_ALLOW_OUTBOX_MAIL: "1" }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (d) => { log += d.toString(); });
    child.stderr!.on("data", (d) => { log += d.toString(); });
    await waitReady(port, child, () => log);
    const r2 = await fetch(`http://127.0.0.1:${port}/api/v2/auth/email-otp/send-verification-otp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "prodotp@moox.test", type: "sign-in" }),
    });
    const r2Text = await r2.text();
    assert.equal(r2.status, 200, `escape hatch OTP send should be 200: ${r2Text}`);
    const files2 = await waitForOutboxFiles(dir);
    assert.ok(files2.length >= 1, "escape hatch writes outbox json file");
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("N-104 real bare prod HTTP: MOOX_MODE unset -> sandbox settle rejected, data kept, warnings non-empty", { timeout: 360000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-bare-prod-http-"));
  const dbPath = path.join(dir, "moox.db");
  const port = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: "production",
    MOOX_PAY_DRIVER: "sandbox",
    MOOX_DB_PATH: dbPath,
    MOOX_ORIGIN: `http://127.0.0.1:${port}`,
    MOOX_AUTH_SECRET: "bare-prod-http-secret-0123456789abcdef",
    MOOX_AUTO_APPROVE_SIGNUP: "1",
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0",
    MOOX_ALLOW_OUTBOX_MAIL: "1",
    MOOX_GLOBAL_RATE_LIMIT_MAX: "100000",
  };
  delete env.MOOX_MODE;
  delete env.MOOX_ALLOW_SANDBOX_PAY;

  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: serverDir, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout!.on("data", (d) => { log += d.toString(); });
  child.stderr!.on("data", (d) => { log += d.toString(); });
  try {
    await waitReady(port, child, () => log);
    const h = await (await fetch(`http://127.0.0.1:${port}/api/v2/health`)).json() as { mode: string; warnings: string[] };
    assert.equal(h.mode, "local");
    assert.ok(h.warnings.includes("local-mode-in-prod"), `health warnings must contain local-mode-in-prod: ${JSON.stringify(h.warnings)}`);

    // Full chain: register + OTP verify + sandbox order creation must be rejected (fail-closed), user data kept
    const email = "bareprod@moox.test";
    const su = await fetch(`http://127.0.0.1:${port}/api/v2/auth/sign-up/email`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "Passw0rd123", name: "BP" }),
    });
    assert.equal(su.status, 200);
    const otp = await waitForOtp(dir, email);
    const ver = await fetch(`http://127.0.0.1:${port}/api/v2/auth/email-otp/verify-email`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, otp }),
    });
    const verJson = await ver.json() as { token?: string };
    assert.equal(ver.status, 200);
    const tok = verJson.token!;
    const ord = await fetch(`http://127.0.0.1:${port}/api/v2/orders`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
      body: JSON.stringify({ plan: "pro", period: "month", channel: "wechat" }),
    });
    const ordJson = await ord.json() as { error?: { code?: string } };
    assert.equal(ord.status, 503, `bare prod sandbox order must be 503 rejected, got ${ord.status} ${JSON.stringify(ordJson)}`);
    assert.equal(ordJson.error?.code, "SANDBOX_PAY_DISABLED_IN_PROD");
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("N-119 real process fail-fast: explicit prod with non-loopback http MOOX_ORIGIN/MOOX_BASE_URL exits non-zero", { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-https-failfast-"));
  try {
    for (const extra of [
      { MOOX_ORIGIN: "http://moox.example.com", MOOX_BASE_URL: "https://moox.example.com" },
      { MOOX_ORIGIN: "https://moox.example.com", MOOX_BASE_URL: "http://moox.example.com" },
    ]) {
      const port = await getFreePort();
      const res = await new Promise<{ code: number | null; out: string }>((resolve) => {
        const c = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
          cwd: serverDir,
          env: {
            ...process.env,
            PORT: String(port),
            NODE_ENV: "production",
            MOOX_MODE: "production",
            MOOX_DB_PATH: path.join(dir, `ff-${port}.db`),
            MOOX_AUTH_SECRET: "https-failfast-secret-0123456789abcdef",
            ...extra,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        c.stdout!.on("data", (d) => { out += d.toString(); });
        c.stderr!.on("data", (d) => { out += d.toString(); });
        const timer = setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* ignore */ } }, 90000);
        c.on("exit", (code) => { clearTimeout(timer); resolve({ code, out }); });
      });
      assert.ok(res.code !== null && res.code !== 0, `expected non-zero exit for ${JSON.stringify(extra)}, got ${res.code}`);
      assert.ok(res.out.includes("MOOX_ORIGIN") || res.out.includes("MOOX_BASE_URL"), `stderr/stdout should name offending var: ${res.out.slice(-500)}`);
      console.info(`[N-119 evidence] fail-fast rc=${res.code} matched var OK`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
