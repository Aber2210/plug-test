import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, "..", "..");
const serverDir = path.join(rootDir, "server");
const tsDir = path.join(rootDir, "tests", "server-ts");

test("s-server-ts: server TypeScript unit/integration suites (tsx --test)", { timeout: 15 * 60 * 1000 }, () => {
  if (!existsSync(tsDir)) return;
  const tsFiles = readdirSync(tsDir)
    .filter((f) => f.startsWith("s-server") && f.endsWith(".test.ts"))
    .sort()
    .map((f) => path.join(tsDir, f));
  assert.ok(tsFiles.length > 0, "expected at least one tests/server-ts/s-server*.test.ts file");

  // 关键：必须清除 NODE_TEST_CONTEXT，否则 node --test 子进程认为自身在测试 worker 内而拒绝递归跑文件并秒退 0（假绿）。
  const env = { ...process.env, NODE_ENV: "test" };
  delete env.NODE_TEST_CONTEXT;

  const r = spawnSync(process.execPath, ["--import", "tsx", "--test", ...tsFiles], {
    cwd: serverDir,
    encoding: "utf8",
    env,
    timeout: 15 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  assert.equal(r.status, 0, `tsx --test failed: status=${r.status} signal=${r.signal} error=${r.error?.message ?? ""}`);
  const passMatch = /# pass (\d+)/.exec(r.stdout ?? "");
  const failMatch = /# fail (\d+)/.exec(r.stdout ?? "");
  assert.ok(passMatch && Number(passMatch[1]) >= 10, `inner TS tests must really execute (pass>=10), got pass=${passMatch?.[1]}`);
  assert.equal(failMatch?.[1], "0", `inner TS tests must have 0 failures, got fail=${failMatch?.[1]}`);
});
