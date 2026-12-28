#!/usr/bin/env node
/**
 * `test:all` 聚合测试 runner（N-110 测试门禁部分）。
 *
 * 替代原 `&&` 单链：默认 no-bail（任一失败仍继续跑完所有步骤，杜绝 `&&` 掩盖后续失败，
 * 同时末尾汇总明确失败列表并以非 0 退出）。保留原有基础步骤顺序并追加移动 Web 与 S 旅程浏览器探针，
 * 步骤总数以 getDefaultSteps() 与 results.length 动态为准，不新增任何跳步参数。
 *
 * 冷启弹性保护：仅当 `smoke` 步骤输出含 `SMOKE_ENV_NOT_READY` 且 0 断言执行时自动重试 1 次，
 * 报告中显式标注 `smoke retried=1 (first attempt env-not-ready)`；正常断言失败绝不重试。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);
export const SERVER_DIR = path.resolve(path.dirname(SELF_PATH), "..");

/** test:all 默认步骤（保留原有基础步骤顺序，末尾追加 test:mobile 与 test:wsjourney，步骤数动态） */
const DEFAULT_STEP_SCRIPTS = [
  "npm run test:context-gate",
  "npm run test:esm",
  "npm run tokens:check",
  "npm run test:version",
  "npm run test:typecheck",
  "npm run test:unit",
  "node ../tools/check-progress.mjs",
  "npm run test:i18n",
  "npm run test:blob",
  "npm run test:sw",
  "npm run test:client",
  "npm run test:boot",
  "npm run build",
  "npm run smoke",
  "npm run test:aistop",
  "npm run test:ext",
  "npm run test:mobile",
  "npm run test:wsjourney",
];

export function getDefaultSteps() {
  return DEFAULT_STEP_SCRIPTS.map((script) => {
    const name = script.startsWith("npm run ") ? script.slice("npm run ".length) : "check-progress";
    return { name, script };
  });
}

/** 跨平台解析 npm-cli.js 绝对路径，避免 shell 引号与 cmd.exe 差异 */
export function resolveNpmCli(env = process.env, nodeExec = process.execPath) {
  const candidates = [];
  if (env.npm_execpath && env.npm_execpath.endsWith(".js")) candidates.push(env.npm_execpath);
  const nodeDir = path.dirname(nodeExec);
  candidates.push(path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"));
  // POSIX 常见布局：<prefix>/bin/node → <prefix>/lib/node_modules/npm/bin/npm-cli.js
  candidates.push(path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  for (const dir of [nodeDir, path.dirname(nodeDir)]) {
    candidates.push(path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
  }
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return path.resolve(c); } catch { /* ignore */ }
  }
  throw new Error(`cannot locate npm-cli.js (npm_execpath=${env.npm_execpath || "unset"}, node=${nodeExec})`);
}

/** 把步骤描述解析为直接 spawn 的 argv（不经 shell） */
export function resolveStepCommand(step, { env = process.env, nodeExec = process.execPath } = {}) {
  if (step.command && Array.isArray(step.args)) {
    return { command: step.command, args: [...step.args] };
  }
  const script = String(step.script || "");
  if (script.startsWith("npm run ")) {
    const scriptName = script.slice("npm run ".length).trim();
    return { command: nodeExec, args: [resolveNpmCli(env, nodeExec), "run", scriptName] };
  }
  if (script.startsWith("node ")) {
    const rest = script.slice("node ".length).trim();
    return { command: nodeExec, args: [rest] };
  }
  throw new Error(`unsupported step script format: ${script}`);
}

/** 仅「纯实例未就绪超时且 0 断言执行」判定为可重试环境未就绪 */
export function isZeroAssertionEnvNotReady(output) {
  const text = String(output || "");
  if (!text.includes("SMOKE_ENV_NOT_READY")) return false;
  const passMatch = text.match(/\[smoke\] 结果：(\d+) 通过/);
  const passCount = passMatch ? Number(passMatch[1]) : 0;
  const checkLines = (text.match(/^\s*✓\s/gm) || []).length + (text.match(/^\s*✗\s/gm) || []).length;
  return passCount === 0 && checkLines === 0;
}

class TailBuffer {
  constructor(maxLines = 80) {
    this.maxLines = maxLines;
    this.lines = [];
    this.partial = "";
  }
  push(chunk) {
    this.partial += String(chunk);
    const parts = this.partial.split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    for (const line of parts) {
      this.lines.push(line);
      if (this.lines.length > this.maxLines) this.lines.shift();
    }
  }
  end() {
    if (this.partial) {
      this.lines.push(this.partial);
      this.partial = "";
      if (this.lines.length > this.maxLines) this.lines.shift();
    }
    return this.lines.join("\n");
  }
}

function runOneProcess(command, args, { cwd, logFile, spawnImpl }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tail = new TailBuffer(80);
    let allOutput = "";
    let outStream = null;
    let streamFailed = false;
    if (logFile) {
      try {
        outStream = fs.createWriteStream(logFile, { flags: "a" });
        // 必须挂 error 监听：EACCES/EISDIR 等异步打开/写入错误通过事件抛出，不监听会使整个 runner 未捕获崩溃
        outStream.on("error", (err) => {
          streamFailed = true;
          const msg = `log stream error: ${err?.message ?? err}\n`;
          try { process.stderr.write(msg); } catch { /* ignore */ }
          tail.push(msg);
        });
      } catch { outStream = null; streamFailed = true; }
    }
    const safeStreamWrite = (chunk) => {
      if (outStream && !streamFailed) {
        try { outStream.write(chunk); } catch { streamFailed = true; }
      }
    };
    const finishStream = () => new Promise((done) => {
      if (!outStream || streamFailed) return done();
      let called = false;
      const fin = () => { if (!called) { called = true; done(); } };
      outStream.once("close", fin);
      outStream.once("error", fin);
      outStream.once("finish", fin);
      try { outStream.end(fin); } catch { fin(); }
      // 防御异常阻塞：兜底定时器保证 close 分支 resolve（unref 不拖进程）
      const timer = setTimeout(fin, 5000);
      if (timer && typeof timer.unref === "function") timer.unref();
    });
    let child;
    try {
      const env = { ...process.env };
      const nodeDir = path.dirname(process.execPath);
      env.PATH = nodeDir + path.delimiter + (env.PATH || "");
      child = spawnImpl(command, args, { cwd, env, stdio: ["inherit", "pipe", "pipe"], shell: false });
    } catch (err) {
      const msg = `spawn error: ${err?.message ?? err}`;
      process.stdout.write(msg + "\n");
      tail.push(msg);
      Promise.resolve(finishStream()).then(() => {
        resolve({ status: 1, signal: null, durationMs: Date.now() - t0, output: msg, tail: tail.end() });
      });
      return;
    }
    const onData = (dest) => (chunk) => {
      dest.write(chunk);
      safeStreamWrite(chunk);
      tail.push(chunk);
      allOutput += String(chunk);
      // 防御极端日志撑爆内存（保留首尾各 2MB 足够判定 smoke 就绪标记）
      if (allOutput.length > 8 * 1024 * 1024) allOutput = allOutput.slice(0, 2 * 1024 * 1024) + allOutput.slice(-6 * 1024 * 1024);
    };
    child.stdout?.on("data", onData(process.stdout));
    child.stderr?.on("data", onData(process.stderr));
    child.on("error", (err) => {
      const msg = `child error: ${err?.message ?? err}\n`;
      process.stdout.write(msg);
      safeStreamWrite(msg);
      tail.push(msg);
      allOutput += msg;
    });
    child.on("close", (code, signal) => {
      // 等待日志流 flush 完成后再 resolve，保证 runSteps 随后 copyFileSync 到 .attempt-1.log 完整不截断
      Promise.resolve(finishStream()).then(() => {
        resolve({
          status: code === null ? 1 : code,
          signal: signal || null,
          durationMs: Date.now() - t0,
          output: allOutput,
          tail: tail.end(),
        });
      }, () => {
        resolve({ status: code === null ? 1 : code, signal: signal || null, durationMs: Date.now() - t0, output: allOutput, tail: tail.end() });
      });
    });
  });
}

function stepLogBase(logDir, index, name) {
  const safe = String(name).replace(/[^A-Za-z0-9_.-]+/g, "_");
  return path.join(logDir, `${String(index + 1).padStart(2, "0")}-${safe}`);
}

/**
 * 顺序执行步骤集合。默认 no-bail；opts.bail=true 时首败即停。
 * 返回 { results, passed, failed, retried, rc }，绝不因单步测试失败 reject。
 */
export async function runSteps(steps, opts = {}) {
  const cwd = opts.cwd || SERVER_DIR;
  const bail = Boolean(opts.bail);
  const logDir = opts.logDir || process.env.MOOX_TEST_ALL_LOG_DIR || "";
  const retrySmokeEnvNotReady = opts.retrySmokeEnvNotReady !== false;
  const maxTailLines = Number(opts.tailLines || 80);
  if (logDir) fs.mkdirSync(logDir, { recursive: true });

  const results = [];
  let retriedTotal = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const { command, args } = resolveStepCommand(step, opts);
    const label = `${String(i + 1).padStart(2, "0")}/${String(steps.length).padStart(2, "0")} ${step.name}`;
    console.log(`\n[test-all] >>> ${label} : ${step.script} (${command} ${args.join(" ")})`);
    const baseLog = logDir ? stepLogBase(logDir, i, step.name) : null;
    if (baseLog && fs.existsSync(`${baseLog}.log`)) { try { fs.unlinkSync(`${baseLog}.log`); } catch { /* ignore */ } }

    let attempt = await runOneProcess(command, args, { cwd, logFile: baseLog ? `${baseLog}.log` : "", spawnImpl: opts.spawnImpl || spawn });
    const tail1 = new TailBuffer(maxTailLines);
    tail1.push(attempt.tail || "");
    let retried = 0;
    let attempt1Info = null;

    const canRetry = retrySmokeEnvNotReady && step.name === "smoke" && attempt.status !== 0 &&
      isZeroAssertionEnvNotReady(attempt.output);
    if (canRetry) {
      retried = 1;
      retriedTotal += 1;
      attempt1Info = { status: attempt.status, durationMs: attempt.durationMs };
      if (logDir) {
        try { fs.copyFileSync(`${baseLog}.log`, `${baseLog}.attempt-1.log`); } catch { /* ignore */ }
      }
      console.log(`\n[test-all] smoke retried=1 (first attempt env-not-ready) — previous rc=${attempt.status} kept in summary/logs\n`);
      // 第二次尝试写入独立 attempt-2 日志并追加合并到主 log，保留首跑输出
      attempt = await runOneProcess(command, args, { cwd, logFile: baseLog ? `${baseLog}.attempt-2.log` : "", spawnImpl: opts.spawnImpl || spawn });
      if (baseLog) {
        try { fs.appendFileSync(`${baseLog}.log`, `\n--- smoke retry attempt 2 (first attempt rc=${attempt1Info.status}) ---\n` + attempt.output + "\n"); } catch { /* ignore */ }
      }
    }
    const tailText = retried ? attempt.tail : tail1.end();
    const status = attempt.status;
    const ok = status === 0;
    results.push({
      name: step.name,
      script: step.script,
      status,
      signal: attempt.signal || null,
      durationMs: (attempt1Info ? attempt1Info.durationMs : 0) + attempt.durationMs,
      retried,
      ok,
      tail: tailText,
      attempt1: attempt1Info,
    });
    console.log(`[test-all] ${ok ? "PASS" : "FAIL"} ${step.name} (${(attempt.durationMs / 1000).toFixed(1)}s, rc=${status})${retried ? " [retried=1]" : ""}`);

    if (!ok && bail) {
      console.log(`[test-all] --bail enabled: stopping after first failed step ${step.name}`);
      break;
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failedList = results.filter((r) => !r.ok);
  const failed = failedList.length;
  console.log("\n================ test:all summary ================");
  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(20)} ${(r.durationMs / 1000).toFixed(1).padStart(7)}s  status=${r.status}${r.retried ? "  (retried=1)" : ""}`);
  }
  const smokeResult = results.find((r) => r.name === "smoke" && r.retried);
  if (smokeResult) {
    console.log(`smoke retried=${smokeResult.retried} (first attempt env-not-ready) firstRc=${smokeResult.attempt1?.status}`);
  }
  for (const r of failedList) {
    console.log(`\n--- FAIL tail (${r.name}, last ${maxTailLines} lines, status=${r.status}) ---\n${r.tail}\n--- end tail ---`);
  }
  if (failedList.length) {
    console.log(`\nFailed steps: ${failedList.map((r) => `${r.name}(rc=${r.status})`).join(", ")}`);
  }
  const rc = failed > 0 ? 1 : 0;
  console.log(`SUMMARY test-all steps=${results.length} passed=${passed} failed=${failed} retried=${retriedTotal} rc=${rc}`);
  return { results, passed, failed, retried: retriedTotal, rc };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF_PATH)) {
  const bail = process.argv.slice(2).includes("--bail");
  runSteps(getDefaultSteps(), { bail }).then(
    (summary) => { process.exitCode = summary.rc; },
    (err) => { console.error(`[test-all] runner fatal error: ${err?.stack || err}`); process.exit(1); },
  );
}
