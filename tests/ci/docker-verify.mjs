#!/usr/bin/env node
// A-242 (ENV-DOCKER-DAEMON): real Docker build / container run / volume persistence / SSRF / Chromium verification.
// Designed for GitHub Actions ubuntu-latest with a real Docker daemon: `node tests/ci/docker-verify.mjs`.
// Uses only Node.js built-in modules and the `docker` CLI (no host npm dependencies required).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const IMAGE_TAG = "moox-server:ci";
const COMPOSE_PROJECT = "moox-remain-ci";
const COMPOSE_SERVICE = "moox-server";
const COMPOSE_FILE = path.join("server", "docker-compose.yml");
const COMPOSE_AUTH_SECRET = crypto.randomBytes(32).toString("hex");
const COMPOSE_BASE_ENV = {
  MOOX_AUTH_SECRET: COMPOSE_AUTH_SECRET,
  MOOX_ORIGIN: "http://127.0.0.1:8787",
  MOOX_BASE_URL: "http://127.0.0.1:8787",
  MOOX_AUTO_APPROVE_SIGNUP: "1",
  MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0",
  MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
  MOOX_ALLOW_OUTBOX_MAIL: "1",
};
const PID = process.pid;

const CONT_A = `moox-ci-rem-${PID}-a`;
const VOL_A = `moox-ci-rem-data-${PID}`;
const CONT_RENDER = `moox-ci-rem-${PID}-render`;
const VOL_RENDER = `moox-ci-rem-render-${PID}`;

const flags = {
  buildOk: false,
  nonRootOk: false,
  dataWritableOk: false,
  dbTablesOk: false,
  webLoginWallOk: false,
  localHealthOk: false,
  sandboxPayLifecycleOk: false,
  restartPersistenceOk: false,
  composeHealthyOk: false,
  ssrfDefaultBlocksPrivateOk: false,
  chromiumJsRenderOk: false,
};

const report = {
  dockerCliAvailable: false,
  dockerDaemonAvailable: false,
  dockerVersion: { client: null, server: null, rawTail: "" },
  imageUser: "",
  buildMs: 0,
  containerUser: "",
  startupMs: 0,
  cases: [],
  allPass: false,
  harnessError: null,
  metrics: {
    ...flags,
    sandboxedChromiumOk: false,
    fallbackNoSandboxChromiumOk: false,
    sandboxError: null,
    sandboxNote: "",
  },
  cleanup: { actions: [], ok: true },
  logTails: {},
};

const state = {
  removedA: false,
  removedVolA: false,
  removedRender: false,
  removedVolRender: false,
  composeUpAttempted: false,
  removed: false,
  mockServers: [],
};

const usedPorts = new Set([8787]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tail = (s, n = 3000) => {
  const str = String(s || "");
  return str.length > n ? str.slice(-n) : str;
};

function recordCase(id, pass, detail) {
  const entry = { id, pass: Boolean(pass), detail };
  report.cases.push(entry);
  console.info(`[docker-verify] ${entry.pass ? "PASS" : "FAIL"} ${id}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}

function runDocker(args, opts = {}) {
  const r = spawnSync("docker", args, {
    cwd: opts.cwd || ROOT,
    env: args[0] === "compose" ? { ...process.env, ...COMPOSE_BASE_ENV, ...(opts.env || {}) } : (opts.env || process.env),
    encoding: "utf8",
    timeout: opts.timeout || 120_000,
    maxBuffer: opts.maxBuffer || 64 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = typeof r.stdout === "string" ? r.stdout : "";
  const stderr = typeof r.stderr === "string" ? r.stderr : "";
  return {
    rc: typeof r.status === "number" ? r.status : -1,
    stdout,
    stderr,
    error: r.error ? String(r.error.message || r.error) : "",
  };
}

function dockerExec(container, args, opts = {}) {
  // docker exec [OPTIONS] CONTAINER COMMAND [ARGS...]: container MUST precede command args
  return runDocker(["exec", container, ...args], opts);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => {
        if (usedPorts.has(port) || port === 8787) getFreePort().then(resolve, reject);
        else {
          usedPorts.add(port);
          resolve(port);
        }
      });
    });
  });
}

async function httpJson(url, opts = {}) {
  const method = opts.method || "GET";
  const headers = { ...(opts.headers || {}) };
  let body;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      redirect: opts.redirect || "manual",
      signal: AbortSignal.timeout(opts.timeoutMs || 20_000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON response */ }
    return {
      status: res.status,
      ok: res.ok,
      headers: Object.fromEntries(res.headers.entries()),
      text,
      json,
    };
  } catch (e) {
    return { status: 0, ok: false, headers: {}, text: "", json: null, error: String(e && e.message ? e.message : e) };
  }
}

async function inspectContainer(nameOrId) {
  const r = runDocker(["inspect", nameOrId], { timeout: 30_000 });
  if (r.rc !== 0) return null;
  try { return JSON.parse(r.stdout)[0] || null; } catch { return null; }
}

async function waitForHealth(baseUrl, container, timeoutMs) {
  const started = Date.now();
  let lastStatus = 0;
  let lastError = "";
  while (Date.now() - started < timeoutMs) {
    const running = runDocker(["inspect", "-f", "{{.State.Running}}", container], { timeout: 15_000 });
    if (running.rc !== 0 || running.stdout.trim() !== "true") {
      const logs = runDocker(["logs", "--tail", "200", container], { timeout: 20_000 });
      return {
        ok: false,
        startupMs: Date.now() - started,
        reason: `container not running (inspect rc=${running.rc}, state=${running.stdout.trim()})`,
        logs: tail((logs.stdout || "") + "\n" + (logs.stderr || ""), 3000),
      };
    }
    const h = await httpJson(`${baseUrl}/api/v2/health`, { timeoutMs: 4000 });
    if (h.status === 200 && h.json && h.json.status === "ok") {
      return { ok: true, startupMs: Date.now() - started, health: h.json };
    }
    lastStatus = h.status;
    lastError = h.error || tail(h.text, 200);
    await sleep(1000);
  }
  const logs = runDocker(["logs", "--tail", "200", container], { timeout: 20_000 });
  return {
    ok: false,
    startupMs: Date.now() - started,
    reason: `health timeout after ${timeoutMs}ms (lastStatus=${lastStatus}, lastError=${lastError})`,
    logs: tail((logs.stdout || "") + "\n" + (logs.stderr || ""), 3000),
  };
}

function findDbFile(container) {
  const r = dockerExec(container, ["ls", "/app/data"], { timeout: 20_000 });
  if (r.rc !== 0) return null;
  const files = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter((n) => /^[\w.-]+\.db$/.test(n));
  return files.length ? `/app/data/${files[0]}` : null;
}

function querySqliteReadonly(container, dbPath, queries) {
  const payload = Buffer.from(JSON.stringify({ dbPath, queries }), "utf8").toString("base64");
  const script = [
    "const Database = require('better-sqlite3');",
    "const p = JSON.parse(Buffer.from(process.env.CI_QB64, 'base64').toString('utf8'));",
    "const db = new Database(p.dbPath, { readonly: true, fileMustExist: true });",
    "db.pragma('busy_timeout = 3000');",
    "const out = p.queries.map((q) => db.prepare(q).all());",
    "db.close();",
    "process.stdout.write(JSON.stringify(out));",
  ].join("\n");
  const r = runDocker(["exec", "-w", "/app", "-e", `CI_QB64=${payload}`, container, "node", "-e", script], { timeout: 60_000 });
  if (r.rc !== 0) return { ok: false, error: tail(r.stderr || r.error || r.stdout, 2000), rows: null };
  try {
    return { ok: true, rows: JSON.parse(r.stdout.trim()), raw: r.stdout };
  } catch (e) {
    return { ok: false, error: `JSON parse failed: ${e.message}; out=${tail(r.stdout, 500)}`, rows: null };
  }
}

async function readOtpFromOutbox(container, email, timeoutMs = 15_000) {
  const script = [
    "const fs = require('fs');",
    "const path = require('path');",
    "const dir = '/app/data/outbox';",
    "const email = process.env.TARGET_EMAIL;",
    "const hits = [];",
    "if (fs.existsSync(dir)) {",
    "  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {",
    "    try {",
    "      const arr = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));",
    "      if (Array.isArray(arr)) for (const e of arr) if (e && e.email === email && typeof e.otp === 'string' && e.otp) hits.push({ otp: e.otp, type: e.type || '' });",
    "    } catch {} }",
    "}",
    "const pref = hits.filter((h) => h.type === 'email-verification');",
    "const chosen = (pref.length ? pref : hits).pop() || null;",
    "process.stdout.write(JSON.stringify({ otp: chosen ? chosen.otp : null, count: hits.length }));",
  ].join("\n");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = runDocker(["exec", "-e", `TARGET_EMAIL=${email}`, container, "node", "-e", script], { timeout: 30_000 });
    if (r.rc === 0) {
      try {
        const parsed = JSON.parse(r.stdout.trim());
        if (parsed && parsed.otp) return parsed.otp;
      } catch { /* retry */ }
    }
    await sleep(700);
  }
  return null;
}

async function registerAndVerify(baseUrl, container, tag) {
  const email = `${tag}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}@probe.test`;
  const password = "unit-test-Pass1";
  const result = { email, password, signUpStatus: 0, sendOtpStatus: null, verifyStatus: 0, signInStatus: null, token: "", userId: "", ok: false };

  const su = await httpJson(`${baseUrl}/api/v2/auth/sign-up/email`, {
    method: "POST",
    headers: { Origin: baseUrl },
    body: { email, password, name: tag },
  });
  result.signUpStatus = su.status;
  result.signUpBody = tail(su.text, 400);

  let otp = result.signUpStatus >= 200 && result.signUpStatus < 300
    ? await readOtpFromOutbox(container, email, 15_000)
    : null;

  if (!otp) {
    const so = await httpJson(`${baseUrl}/api/v2/auth/email-otp/send-verification-otp`, {
      method: "POST",
      headers: { Origin: baseUrl },
      body: { email, type: "email-verification" },
    });
    result.sendOtpStatus = so.status;
    otp = await readOtpFromOutbox(container, email, 15_000);
  }

  if (otp) {
    const vf = await httpJson(`${baseUrl}/api/v2/auth/email-otp/verify-email`, {
      method: "POST",
      headers: { Origin: baseUrl },
      body: { email, otp },
    });
    result.verifyStatus = vf.status;
    if (vf.json && typeof vf.json.token === "string" && vf.json.token) result.token = vf.json.token;
    result.verifyBody = tail(vf.text, 400);
  }

  if (!result.token) {
    const si = await httpJson(`${baseUrl}/api/v2/auth/sign-in/email`, {
      method: "POST",
      headers: { Origin: baseUrl },
      body: { email, password },
    });
    result.signInStatus = si.status;
    if (si.json && typeof si.json.token === "string" && si.json.token) result.token = si.json.token;
  }

  if (result.token) {
    const gs = await httpJson(`${baseUrl}/api/v2/auth/get-session`, {
      headers: { Authorization: `Bearer ${result.token}` },
    });
    result.getSessionStatus = gs.status;
    result.userId = gs.json && gs.json.user && gs.json.user.id ? String(gs.json.user.id) : "";
  }
  result.ok = Boolean(result.token);
  return result;
}

function startMockServer(marker) {
  const hits = [];
  const pad = "a".repeat(9000);
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Demo SPA</title></head><body><div id="app">Loading...</div>` +
    `<script>/*${pad}*/setTimeout(function(){var h=document.createElement('h1');h.textContent='${marker}';document.body.appendChild(h);` +
    `var p=document.createElement('p');p.textContent='Rendered article body paragraph with substantial content for extraction verification. '.repeat(30);document.body.appendChild(p);},300);</script></body></html>`;
  const srv = http.createServer((req, res) => {
    hits.push(String(req.url || ""));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (String(req.url || "").startsWith("/spa")) res.end(html);
    else res.end(`<html><body>CANARY_PRIVATE_BODY_${marker}</body></html>`);
  });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "0.0.0.0", () => {
      state.mockServers.push(srv);
      resolve({ srv, port: srv.address().port, hits });
    });
  });
}

function chromiumDump(container, extraFlags) {
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>loading<script>document.body.setAttribute('data-js','JS_OK');document.body.textContent='JS executed OK';</script></body></html>`;
  const dataUrl = `data:text/html,${encodeURIComponent(html)}`;
  const args = JSON.stringify(["--headless=new", "--disable-gpu", ...extraFlags, "--dump-dom", dataUrl]);
  const script = [
    "const { execFileSync } = require('node:child_process');",
    `const args = ${args};`,
    "let out = '', err = '', ok = true;",
    "try { out = execFileSync('/usr/bin/chromium', args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }); }",
    "catch (e) { ok = false; out = String(e.stdout || ''); err = String(e.stderr || e.message || e); }",
    "process.stdout.write(JSON.stringify({ ok, stdout: out, error: err.slice(0, 2000) }));",
  ].join("\n");
  const r = dockerExec(container, ["node", "-e", script], { timeout: 90_000 });
  let parsed = null;
  try { parsed = JSON.parse(r.stdout.trim()); } catch { /* fall through */ }
  if (!parsed) {
    return { ok: false, domHasMarker: false, error: tail(r.stderr || r.error || r.stdout, 2000), dom: "" };
  }
  const dom = String(parsed.stdout || "");
  return {
    ok: Boolean(parsed.ok),
    domHasMarker: /data-js=["']JS_OK["']/.test(dom),
    error: String(parsed.error || ""),
    dom: tail(dom, 800),
  };
}

function composeArgs(sub) {
  return ["compose", "-p", COMPOSE_PROJECT, "-f", COMPOSE_FILE, ...sub];
}

async function cleanupAll() {
  const act = (label, fn) => {
    try {
      const res = fn();
      report.cleanup.actions.push({ target: label, rc: res.rc, detail: tail((res.stdout || "") + (res.stderr || "") + (res.error || ""), 400).trim() });
    } catch (e) {
      report.cleanup.ok = false;
      report.cleanup.actions.push({ target: label, rc: -1, detail: String(e && e.message ? e.message : e) });
    }
  };

  for (const srv of state.mockServers.splice(0)) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 3000);
      try {
        srv.close(() => { clearTimeout(t); resolve(); });
        if (srv.closeAllConnections) srv.closeAllConnections();
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  }

  if (!state.removedRender) {
    act(`docker rm -f ${CONT_RENDER}`, () => runDocker(["rm", "-f", CONT_RENDER], { timeout: 60_000 }));
    state.removedRender = true;
  }
  if (!state.removedVolRender) {
    act(`docker volume rm ${VOL_RENDER}`, () => runDocker(["volume", "rm", VOL_RENDER], { timeout: 60_000 }));
    state.removedVolRender = true;
  }
  if (state.composeUpAttempted) {
    const r = runDocker(composeArgs(["down", "-v"]), { timeout: 180_000 });
    report.logTails.composeDown = tail((r.stdout || "") + "\n" + (r.stderr || ""), 3000);
    report.cleanup.actions.push({ target: `compose down -v (${COMPOSE_PROJECT})`, rc: r.rc, detail: tail(r.stderr || r.stdout, 400).trim() });
    // Verify compose service container is actually gone (only our fixed project/service name).
    const left = runDocker(composeArgs(["ps", "-q", COMPOSE_SERVICE]), { timeout: 30_000 });
    if (left.rc === 0 && left.stdout.trim()) {
      const cid = left.stdout.trim().split(/\r?\n/)[0];
      act(`docker rm -f leftover compose cid ${cid}`, () => runDocker(["rm", "-f", cid], { timeout: 60_000 }));
    }
  }
  if (!state.removedA) {
    act(`docker rm -f ${CONT_A}`, () => runDocker(["rm", "-f", CONT_A], { timeout: 60_000 }));
    state.removedA = true;
  }
  if (!state.removedVolA) {
    act(`docker volume rm ${VOL_A}`, () => runDocker(["volume", "rm", VOL_A], { timeout: 60_000 }));
    state.removedVolA = true;
  }
  if (report.cleanup.actions.some((a) => a.rc !== 0)) {
    // Non-zero can be a benign "already removed" race; flag for visibility without faking allPass impact.
    report.cleanup.nonZeroCount = report.cleanup.actions.filter((a) => a.rc !== 0).length;
  }
}

function writeReport() {
  const requiredFlags = [
    "buildOk", "nonRootOk", "dataWritableOk", "dbTablesOk", "webLoginWallOk", "localHealthOk",
    "sandboxPayLifecycleOk", "restartPersistenceOk", "composeHealthyOk", "ssrfDefaultBlocksPrivateOk", "chromiumJsRenderOk",
  ];
  report.metrics = { ...report.metrics, ...flags };
  Object.assign(report, flags);
  report.allPass = Boolean(
    report.dockerCliAvailable &&
    report.dockerDaemonAvailable &&
    !report.harnessError &&
    requiredFlags.every((k) => flags[k] === true)
  );

  const out = process.env.DOCKER_REPORT_OUT || path.join(process.env.RUNNER_TEMP || os.tmpdir(), "docker-verify-report.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2), "utf8");

  const passCount = report.cases.filter((c) => c.pass).length;
  process.stdout.write(`DOCKER_VERIFY_SUMMARY allPass=${report.allPass} pass=${passCount}/${report.cases.length} daemon=${report.dockerDaemonAvailable}\n`);
  console.info(`[docker-verify] report written to ${out}`);
}

async function main() {
  // 1. Environment / daemon check
  const cliVer = runDocker(["--version"], { timeout: 30_000 });
  report.dockerCliAvailable = cliVer.rc === 0 && !cliVer.error;
  const ver = runDocker(["version", "--format", "{{json .}}"], { timeout: 60_000 });
  report.logTails.dockerVersion = tail((ver.stdout || "") + "\n" + (ver.stderr || ""), 2000);
  try {
    const parsed = JSON.parse(ver.stdout.trim());
    report.dockerVersion = {
      client: parsed.Client && parsed.Client.Version ? parsed.Client.Version : null,
      server: parsed.Server && parsed.Server.Version ? parsed.Server.Version : null,
      rawTail: report.logTails.dockerVersion,
    };
    report.dockerDaemonAvailable = report.dockerCliAvailable && Boolean(parsed.Server && parsed.Server.Version);
  } catch {
    report.dockerDaemonAvailable = false;
  }
  if (!report.dockerDaemonAvailable) {
    recordCase("dockerDaemonAvailable", false, `docker CLI available=${report.dockerCliAvailable}, daemon unavailable: ${report.logTails.dockerVersion}`);
    return;
  }
  recordCase("dockerDaemonAvailable", true, `client=${report.dockerVersion.client}, server=${report.dockerVersion.server}`);

  // 2. Build image
  const bStart = Date.now();
  const build = runDocker(["build", "-t", IMAGE_TAG, "-f", "server/Dockerfile", "."], { timeout: 20 * 60 * 1000 });
  report.buildMs = Date.now() - bStart;
  report.logTails.build = tail((build.stdout || "") + "\n" + (build.stderr || "") + (build.error ? `\n${build.error}` : ""), 6000);
  flags.buildOk = build.rc === 0;
  if (build.rc === 0) {
    const imgInspect = runDocker(["image", "inspect", IMAGE_TAG, "--format", "{{.Config.User}}"], { timeout: 30_000 });
    report.imageUser = imgInspect.stdout.trim();
  }
  recordCase("buildOk", flags.buildOk, `rc=${build.rc}, buildMs=${report.buildMs}, imageUser=${report.imageUser}`);
  if (!flags.buildOk) return;

  // 3. Single container run with named volume + random host port
  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const authSecretA = crypto.randomBytes(32).toString("hex");
  const envA = {
    NODE_ENV: "production",
    MOOX_MODE: "local",
    MOOX_HOST: "0.0.0.0",
    PORT: "8787",
    MOOX_AUTH_SECRET: authSecretA,
    MOOX_ORIGIN: baseA,
    MOOX_BASE_URL: baseA,
    MOOX_PAY_DRIVER: "sandbox",
    MOOX_ALLOW_OUTBOX_MAIL: "1",
    MOOX_AUTO_APPROVE_SIGNUP: "1",
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0",
    MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
  };
  const runArgsA = ["run", "-d", "--name", CONT_A, "--add-host=host.docker.internal:host-gateway", "-v", `${VOL_A}:/app/data`, "-p", `127.0.0.1:${portA}:8787`];
  for (const [k, v] of Object.entries(envA)) runArgsA.push("-e", `${k}=${v}`);
  runArgsA.push(IMAGE_TAG);
  const runA = runDocker(runArgsA, { timeout: 60_000 });
  if (runA.rc !== 0) {
    report.logTails.containerARun = tail(runA.stderr || runA.stdout, 3000);
    recordCase("containerRun", false, `docker run failed: ${report.logTails.containerARun}`);
    return;
  }

  const healthA = await waitForHealth(baseA, CONT_A, 180_000);
  report.startupMs = healthA.startupMs;
  if (!healthA.ok) {
    report.logTails.containerAStartup = healthA.logs;
    recordCase("containerStartup", false, `startup failed in ${report.startupMs}ms: ${healthA.reason}`);
    return;
  }
  recordCase("containerStartup", true, `health 200 in ${report.startupMs}ms`);

  // a) non-root
  let whoami = dockerExec(CONT_A, ["whoami"], { timeout: 20_000 });
  if (whoami.rc !== 0 || !String(whoami.stdout || "").trim()) {
    whoami = dockerExec(CONT_A, ["sh", "-c", "id -un 2>/dev/null || node -e 'process.stdout.write(require(\"os\").userInfo().username)'"], { timeout: 20_000 });
  }
  const contInfoA = await inspectContainer(CONT_A);
  const cfgUserA = contInfoA && contInfoA.Config ? contInfoA.Config.User : "";
  report.containerUser = (whoami.stdout || "").trim();
  flags.nonRootOk = whoami.rc === 0 && report.containerUser === "node" && cfgUserA === "node";
  recordCase("nonRoot", flags.nonRootOk, `whoami=${report.containerUser}, inspect.Config.User=${cfgUserA}`);

  // b) /app/data volume mount & writable + .db present
  const writeTest = dockerExec(CONT_A, ["sh", "-c", "test -w /app/data && touch /app/data/.ci_write_ok && rm -f /app/data/.ci_write_ok"], { timeout: 30_000 });
  const dbPathA = findDbFile(CONT_A);
  const mountsA = contInfoA && Array.isArray(contInfoA.Mounts) ? contInfoA.Mounts : [];
  const dataMountA = mountsA.find((m) => m.Destination === "/app/data");
  flags.dataWritableOk = writeTest.rc === 0 && Boolean(dbPathA) && Boolean(dataMountA);
  recordCase("dataWritableAndVolume", flags.dataWritableOk, `writeRc=${writeTest.rc}, dbFile=${dbPathA}, mount=${dataMountA ? `${dataMountA.Type}:${dataMountA.Name}` : "none"}`);

  // c) core DB tables via better-sqlite3 inside container
  if (dbPathA) {
    const q = querySqliteReadonly(CONT_A, dbPathA, [
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ]);
    const names = q.ok && Array.isArray(q.rows && q.rows[0]) ? q.rows[0].map((r) => String(r.name)) : [];
    const requiredTables = ["user", "subscriptions", "orders", "audit_logs", "sync_snapshots"];
    const missing = requiredTables.filter((t) => !names.includes(t));
    flags.dbTablesOk = q.ok && names.length >= 20 && missing.length === 0;
    report.metrics.dbTableCount = names.length;
    report.metrics.dbTablesMissing = missing;
    recordCase("dbTables", flags.dbTablesOk, q.ok ? `tableCount=${names.length}, missing=${JSON.stringify(missing)}` : q.error);
  } else {
    recordCase("dbTables", false, "no .db file found in /app/data");
  }

  // d) static / login wall / local health semantics
  const loginRes = await httpJson(`${baseA}/login`);
  const rootRes = await httpJson(`${baseA}/`, { redirect: "manual" });
  const appRes = await httpJson(`${baseA}/app`, { redirect: "manual" });
  const healthJson = await httpJson(`${baseA}/api/v2/health`);
  const loginHtmlOk = loginRes.status === 200 && /<html[\s>]/i.test(loginRes.text);
  const rootRedirOk = rootRes.status === 302 && String(rootRes.headers.location || "").includes("/login");
  const appRedirOk = appRes.status === 302 && String(appRes.headers.location || "").includes("/login");
  flags.webLoginWallOk = loginHtmlOk && rootRedirOk && appRedirOk;
  report.metrics.loginWallStatuses = { login: loginRes.status, root: rootRes.status, app: appRes.status, rootLocation: rootRes.headers.location, appLocation: appRes.headers.location };
  recordCase("webLoginWall", flags.webLoginWallOk, JSON.stringify(report.metrics.loginWallStatuses));

  const warnings = healthJson.json && Array.isArray(healthJson.json.warnings) ? healthJson.json.warnings : [];
  flags.localHealthOk = healthJson.status === 200 && healthJson.json && healthJson.json.mode === "local" && !warnings.includes("sandbox-pay-blocked");
  recordCase("localHealth", Boolean(flags.localHealthOk), `status=${healthJson.status}, mode=${healthJson.json && healthJson.json.mode}, warnings=${JSON.stringify(warnings)}`);

  // e) sandbox payment lifecycle + auth token (reused later for SSRF + restart persistence checks)
  const regA = await registerAndVerify(baseA, CONT_A, "ci-pay");
  report.metrics.authFlowA = { signUpStatus: regA.signUpStatus, sendOtpStatus: regA.sendOtpStatus, verifyStatus: regA.verifyStatus, signInStatus: regA.signInStatus, hasToken: Boolean(regA.token) };
  let orderId = "";
  let payStatuses = { order: 0, complete: 0 };
  let completePaidStatus = "";
  if (regA.ok) {
    const oc = await httpJson(`${baseA}/api/v2/orders`, {
      method: "POST",
      headers: { Origin: baseA, Authorization: `Bearer ${regA.token}` },
      body: { plan: "pro", period: "month", channel: "wechat" },
    });
    payStatuses.order = oc.status;
    const ord = oc.json && oc.json.order ? oc.json.order : null;
    orderId = ord && ord.id ? String(ord.id) : "";
    const sandboxToken = ord && typeof ord.sandboxToken === "string" ? ord.sandboxToken : "";
    report.metrics.orderCreateBodyTail = tail(oc.text, 500);
    if (orderId && sandboxToken) {
      const cp = await httpJson(`${baseA}/api/v2/pay/sandbox/${encodeURIComponent(orderId)}/complete`, {
        method: "POST",
        headers: { Origin: baseA, Authorization: `Bearer ${regA.token}` },
        body: { sandboxToken },
      });
      payStatuses.complete = cp.status;
      completePaidStatus = cp.json && cp.json.order ? String(cp.json.order.status || "") : "";
      report.metrics.orderCompleteBodyTail = tail(cp.text, 500);
    }
  }
  flags.sandboxPayLifecycleOk = Boolean(
    regA.ok && regA.signUpStatus >= 200 && regA.signUpStatus < 300 && regA.verifyStatus === 200 &&
    payStatuses.order === 201 && Boolean(orderId) && payStatuses.complete === 200 && completePaidStatus === "paid"
  );
  report.metrics.sandboxPayStatuses = { ...payStatuses, completeOrderStatus: completePaidStatus };
  recordCase("sandboxPayLifecycle", flags.sandboxPayLifecycleOk, JSON.stringify({ ...report.metrics.authFlowA, ...payStatuses, completeOrderStatus: completePaidStatus, orderId }));

  // g) default SSRF guard blocks private target (no MOOX_RENDER_ALLOW_PRIVATE set on container A)
  const mockA = await startMockServer("SSRF_PRIVATE");
  const ssrfTargets = [`http://host.docker.internal:${mockA.port}/`, `http://127.0.0.1:${portA}/api/v2/health`];
  const ssrfResults = [];
  if (regA.ok) {
    for (const targetUrl of ssrfTargets) {
      const r = await httpJson(`${baseA}/api/v2/rl/article`, {
        method: "POST",
        headers: { Origin: baseA, Authorization: `Bearer ${regA.token}` },
        body: { url: targetUrl },
        timeoutMs: 30_000,
      });
      const code = r.json && r.json.error ? String(r.json.error.code || "") : "";
      const blocked = (r.status === 403 && (code === "EXTRACT_INTRANET" || code === "EXTRACT_INTRANET_RED")) ||
        (r.status !== 200 && code.startsWith("EXTRACT_INTRANET"));
      ssrfResults.push({ targetUrl, status: r.status, code, bodyTail: tail(r.text, 300), blocked });
    }
  }
  flags.ssrfDefaultBlocksPrivateOk = regA.ok && ssrfResults.length === ssrfTargets.length && ssrfResults.every((x) => x.blocked) && mockA.hits.length === 0;
  report.metrics.ssrfDefaultResults = ssrfResults;
  report.metrics.ssrfMockHits = mockA.hits.length;
  recordCase("ssrfDefaultBlocksPrivate", flags.ssrfDefaultBlocksPrivateOk, JSON.stringify({ results: ssrfResults, mockHits: mockA.hits.length }));

  // f) restart persistence: restart container A, re-check health + DB paid order & subscription plan
  const restartStart = Date.now();
  const rst = runDocker(["restart", CONT_A], { timeout: 120_000 });
  let restartHealth = { ok: false, startupMs: 0, reason: `restart rc=${rst.rc}` };
  if (rst.rc === 0) restartHealth = await waitForHealth(baseA, CONT_A, 180_000);
  report.metrics.restartMs = Date.now() - restartStart;
  if (!restartHealth.ok) report.logTails.containerARestart = restartHealth.logs || tail(rst.stderr, 2000);
  const dbPathAfter = findDbFile(CONT_A);
  let paidCount = 0;
  let subPlan = "";
  let orderPlan = "";
  if (restartHealth.ok && dbPathAfter && orderId) {
    const pq = querySqliteReadonly(CONT_A, dbPathAfter, [
      `SELECT COUNT(*) AS c FROM orders WHERE id = '${orderId.replace(/[^A-Za-z0-9_-]/g, "")}' AND status = 'paid'`,
      `SELECT plan FROM subscriptions WHERE user_id = (SELECT user_id FROM orders WHERE id = '${orderId.replace(/[^A-Za-z0-9_-]/g, "")}')`,
      `SELECT plan FROM orders WHERE id = '${orderId.replace(/[^A-Za-z0-9_-]/g, "")}'`,
    ]);
    if (pq.ok) {
      paidCount = Number(pq.rows && pq.rows[0] && pq.rows[0][0] && pq.rows[0][0].c) || 0;
      subPlan = pq.rows && pq.rows[1] && pq.rows[1][0] ? String(pq.rows[1][0].plan || "") : "";
      orderPlan = pq.rows && pq.rows[2] && pq.rows[2][0] ? String(pq.rows[2][0].plan || "") : "";
    }
    report.metrics.persistQuery = { ok: pq.ok, error: pq.error || null };
  }
  flags.restartPersistenceOk = Boolean(rst.rc === 0 && restartHealth.ok && paidCount >= 1 && subPlan && subPlan !== "free" && subPlan === (orderPlan || subPlan));
  report.metrics.persistResult = { restartRc: rst.rc, restartHealthOk: restartHealth.ok, paidCount, subPlan, orderPlan };
  recordCase("restartPersistence", flags.restartPersistenceOk, JSON.stringify(report.metrics.persistResult));

  // Remove container A + its named volume before compose to free resources / ports (serial execution)
  runDocker(["rm", "-f", CONT_A], { timeout: 60_000 });
  state.removedA = true;
  runDocker(["volume", "rm", VOL_A], { timeout: 60_000 });
  state.removedVolA = true;

  // 4. docker compose demo stack
  state.composeUpAttempted = true;
  const composeEnv = {
    ...process.env,
    MOOX_AUTH_SECRET: COMPOSE_AUTH_SECRET,
    MOOX_ORIGIN: "http://127.0.0.1:8787",
    MOOX_BASE_URL: "http://127.0.0.1:8787",
    MOOX_AUTO_APPROVE_SIGNUP: "1",
    MOOX_OTP_RESEND_COOLDOWN_SECONDS: "0",
    MOOX_GLOBAL_RATE_LIMIT_MAX: "1000000",
    MOOX_ALLOW_OUTBOX_MAIL: "1",
  };
  const up = runDocker(composeArgs(["up", "-d", "--build"]), { cwd: ROOT, env: composeEnv, timeout: 20 * 60 * 1000 });
  report.logTails.composeUp = tail((up.stdout || "") + "\n" + (up.stderr || "") + (up.error ? `\n${up.error}` : ""), 6000);

  let composeCid = "";
  let composeHealthOk = false;
  let composeHealthStatus = "none";
  if (up.rc === 0) {
    // First service URL readiness (<=120s)
    const hStart = Date.now();
    while (Date.now() - hStart < 120_000 && !composeHealthOk) {
      const h = await httpJson("http://127.0.0.1:8787/api/v2/health", { timeoutMs: 4000 });
      if (h.status === 200 && h.json && h.json.status === "ok") composeHealthOk = true;
      else await sleep(1000);
    }
    report.metrics.composeHttpHealthMs = Date.now() - hStart;

    const ps = runDocker(composeArgs(["ps", "-q", COMPOSE_SERVICE]), { timeout: 30_000 });
    composeCid = (ps.stdout || "").trim().split(/\r?\n/).filter(Boolean)[0] || "";
    if (!composeCid) {
      const psAll = runDocker(composeArgs(["ps", "-q"]), { timeout: 30_000 });
      composeCid = (psAll.stdout || "").trim().split(/\r?\n/).filter(Boolean)[0] || "";
    }

    // Docker HEALTHCHECK status polling (<=90s)
    const hPollStart = Date.now();
    let inspectOk = false;
    while (Date.now() - hPollStart < 90_000) {
      const ci = composeCid ? await inspectContainer(composeCid) : null;
      composeHealthStatus = ci && ci.State && ci.State.Health ? String(ci.State.Health.Status) : "none";
      if (composeHealthStatus === "healthy") {
        inspectOk = true;
        break;
      }
      await sleep(2000);
    }
    report.metrics.composeHealthPollMs = Date.now() - hPollStart;
    report.metrics.composeHealthStatus = composeHealthStatus;

    const ciFinal = composeCid ? await inspectContainer(composeCid) : null;
    const cfgUser = ciFinal && ciFinal.Config ? ciFinal.Config.User : "";
    const mounts = ciFinal && Array.isArray(ciFinal.Mounts) ? ciFinal.Mounts : [];
    const dataMount = mounts.find((m) => m.Destination === "/app/data");
    flags.composeHealthyOk = Boolean(up.rc === 0 && composeHealthOk && inspectOk && cfgUser === "node" && dataMount);
    report.metrics.composeContainer = { id: composeCid, user: cfgUser, dataMount: dataMount ? { type: dataMount.Type, name: dataMount.Name } : null };

    if (!flags.composeHealthyOk) {
      const clogs = runDocker(composeArgs(["logs", "--tail", "150"]), { timeout: 30_000 });
      report.logTails.composeLogs = tail((clogs.stdout || "") + "\n" + (clogs.stderr || ""), 3000);
    }
  } else {
    const cps = runDocker(composeArgs(["ps", "-a"]), { timeout: 30_000 });
    const clogs = runDocker(composeArgs(["logs", "--tail", "150"]), { timeout: 30_000 });
    report.logTails.composeLogs = tail(`${cps.stdout}\n${clogs.stdout}\n${clogs.stderr}`, 3000);
  }
  recordCase("composeHealthy", flags.composeHealthyOk, JSON.stringify({ upRc: up.rc, httpHealthOk: composeHealthOk, healthStatus: composeHealthStatus, ...(report.metrics.composeContainer || {}) }));

  // 5. Chromium inside compose container
  if (composeCid) {
    const binTest = dockerExec(composeCid, ["sh", "-c", "test -x /usr/bin/chromium && ls -l /usr/bin/chromium"], { timeout: 20_000 });
    const verTest = dockerExec(composeCid, ["/usr/bin/chromium", "--version"], { timeout: 60_000 });
    report.metrics.chromiumBinary = {
      present: binTest.rc === 0,
      versionRc: verTest.rc,
      version: (verTest.stdout || "").trim() || tail(verTest.stderr, 200),
    };

    if (binTest.rc === 0) {
      const sbx = chromiumDump(composeCid, []);
      report.metrics.sandboxedChromiumOk = sbx.ok && sbx.domHasMarker;
      report.metrics.sandboxedChromiumDetail = { ok: sbx.ok, error: tail(sbx.error, 1000), domTail: sbx.dom };
      let fallback = null;
      if (!report.metrics.sandboxedChromiumOk) {
        report.metrics.sandboxError = tail(sbx.error || "sandboxed chromium exited non-zero or missing marker", 1500);
        fallback = chromiumDump(composeCid, ["--no-sandbox"]);
        report.metrics.fallbackNoSandboxChromiumOk = fallback.ok && fallback.domHasMarker;
        report.metrics.fallbackChromiumDetail = { ok: fallback.ok, error: tail(fallback.error, 1000), domTail: fallback.dom };
        report.metrics.sandboxNote = `Sandboxed Chromium (--headless=new --disable-gpu --dump-dom without --no-sandbox) did NOT render JS_OK in CI container as non-root user node; sandboxError=${report.metrics.sandboxError}. Fell back to explicit --no-sandbox for isolated data: URL engine test; fallbackNoSandboxChromiumOk=${report.metrics.fallbackNoSandboxChromiumOk}. sandboxedChromiumOk is reported truthfully as false.`;
      } else {
        report.metrics.sandboxNote = "Sandboxed Chromium (setuid/userns sandbox retained, no --no-sandbox) rendered JS_OK marker successfully as non-root node user.";
      }
      flags.chromiumJsRenderOk = Boolean(report.metrics.sandboxedChromiumOk || report.metrics.fallbackNoSandboxChromiumOk);
    } else {
      report.metrics.sandboxNote = "Chromium binary /usr/bin/chromium not present/executable in built image.";
    }
    recordCase("chromiumJsRender", flags.chromiumJsRenderOk, JSON.stringify({ sandboxedChromiumOk: report.metrics.sandboxedChromiumOk, fallbackNoSandboxChromiumOk: report.metrics.fallbackNoSandboxChromiumOk, version: report.metrics.chromiumBinary.version }));

    // 5b. Application reader render path on a dedicated isolated test container with explicit private-render escape hatch
    try {
      const marker = `SPA_RENDER_MARK_CI_${crypto.randomBytes(3).toString("hex")}`;
      const mockB = await startMockServer(marker);
      const renderPort = await getFreePort();
      const baseR = `http://127.0.0.1:${renderPort}`;
      const envR = {
        ...envA,
        MOOX_ORIGIN: baseR,
        MOOX_BASE_URL: baseR,
        MOOX_AUTH_SECRET: crypto.randomBytes(32).toString("hex"),
        MOOX_RENDER_ALLOW_PRIVATE: "1",
        MOOX_EXTRACT_ALLOW_PRIVATE: "1",
      };
      if (!report.metrics.sandboxedChromiumOk) envR.MOOX_RENDER_NO_SANDBOX = "1";

      const argsR = ["run", "-d", "--name", CONT_RENDER, "--add-host=host.docker.internal:host-gateway", "-v", `${VOL_RENDER}:/app/data`, "-p", `127.0.0.1:${renderPort}:8787`];
      for (const [k, v] of Object.entries(envR)) argsR.push("-e", `${k}=${v}`);
      argsR.push(IMAGE_TAG);
      const runR = runDocker(argsR, { timeout: 60_000 });
      const appTest = {
        attempted: true,
        container: CONT_RENDER,
        sandboxEscapeUsed: Boolean(envR.MOOX_RENDER_NO_SANDBOX),
        staticExtractAllowPrivateUsed: true,
        note: "MOOX_RENDER_ALLOW_PRIVATE=1 only lifts render() private gate; static extractPageText also needs MOOX_EXTRACT_ALLOW_PRIVATE=1 for loopback host fixture (both set only on this isolated test container).",
      };
      report.metrics.appRenderTest = appTest;
      if (runR.rc === 0) {
        const hR = await waitForHealth(baseR, CONT_RENDER, 120_000);
        appTest.startupMs = hR.startupMs;
        appTest.healthOk = hR.ok;
        if (hR.ok) {
          const regR = await registerAndVerify(baseR, CONT_RENDER, "ci-render");
          appTest.registerOk = regR.ok;
          if (regR.ok) {
            const targetUrl = `http://host.docker.internal:${mockB.port}/spa-${Date.now()}`;
            const rr = await httpJson(`${baseR}/api/v2/rl/article`, {
              method: "POST",
              headers: { Origin: baseR, Authorization: `Bearer ${regR.token}` },
              body: { url: targetUrl },
              timeoutMs: 60_000,
            });
            appTest.status = rr.status;
            appTest.hasMarker = Boolean(rr.json && typeof rr.json.text === "string" && rr.json.text.includes("SPA_RENDER_MARK_"));
            appTest.pass = rr.status === 200 && appTest.hasMarker;
            appTest.textSnippet = rr.json && typeof rr.json.text === "string" ? rr.json.text.slice(0, 300) : tail(rr.text, 300);
            appTest.shellFlag = rr.json ? rr.json.shell : null;
          }
        }
        if (!appTest.pass) {
          const rlogs = runDocker(["logs", "--tail", "80", CONT_RENDER], { timeout: 20_000 });
          appTest.logTail = tail((rlogs.stdout || "") + "\n" + (rlogs.stderr || ""), 2000);
        }
      } else {
        appTest.pass = false;
        appTest.runError = tail(runR.stderr, 1000);
      }
    } catch (e) {
      report.metrics.appRenderTest = { attempted: true, pass: false, error: String(e && e.stack ? e.stack : e) };
    }
    // Clean up render-only container and volume promptly
    runDocker(["rm", "-f", CONT_RENDER], { timeout: 60_000 });
    state.removedRender = true;
    runDocker(["volume", "rm", VOL_RENDER], { timeout: 60_000 });
    state.removedVolRender = true;
  } else {
    report.metrics.chromiumBinary = { present: false, error: "compose container id not found" };
    recordCase("chromiumJsRender", false, "compose container id not found");
  }
}

main()
  .catch((err) => {
    report.harnessError = String(err && err.stack ? err.stack : err);
  })
  .finally(async () => {
    try {
      await cleanupAll();
    } catch (e) {
      report.cleanup.ok = false;
      report.cleanup.error = String(e && e.stack ? e.stack : e);
    }
    try {
      writeReport();
    } catch (e) {
      console.error(`[docker-verify] failed to write report: ${String(e && e.stack ? e.stack : e)}`);
      process.exit(1);
    }
    process.exit(report.allPass ? 0 : 1);
  });
