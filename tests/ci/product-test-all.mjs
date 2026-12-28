// Runs the canonical test:all steps from server/scripts/run-test-all.mjs minus ONLY `test:context-gate`.
// Rationale: `test:context-gate` verifies host-local untracked quarantine/snapshot directories (.git/moox-*, artifacts/tpir/round-01)
// that are physically not part of any git clone; it runs locally under AGENTS.md §5. All other 17 steps run UNMODIFIED here.
// Usage: node tests/ci/product-test-all.mjs [--out <summary.json>] [--log-dir <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SERVER_DIR = path.join(ROOT, 'server');

function argVal(flag, def) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : def;
}
const outJson = argVal('--out', path.join(os.tmpdir(), 'product-test-all-summary.json'));
const logDir = argVal('--log-dir', path.join(os.tmpdir(), 'product-test-all-logs'));
fs.mkdirSync(logDir, { recursive: true });
fs.mkdirSync(path.dirname(outJson), { recursive: true });

const mod = await import(pathToFileURL(path.join(SERVER_DIR, 'scripts', 'run-test-all.mjs')).href);
const allSteps = mod.getDefaultSteps();
if (!Array.isArray(allSteps) || allSteps.length !== 18) {
  console.error(`REFUSE: expected canonical 18 default steps, got ${Array.isArray(allSteps) ? allSteps.length : typeof allSteps}`);
  process.exit(2);
}
const excluded = allSteps.filter((s) => s.name === 'test:context-gate');
if (excluded.length !== 1) {
  console.error('REFUSE: expected exactly one test:context-gate step in default steps');
  process.exit(2);
}
const steps = allSteps.filter((s) => s.name !== 'test:context-gate');
if (steps.length !== 17) {
  console.error('REFUSE: expected 17 product/product-governance steps after excluding test:context-gate');
  process.exit(2);
}

console.log('product-test-all: running canonical steps EXCEPT test:context-gate (context-ledger governance gate runs locally per AGENTS.md §5). Steps:', steps.map((s) => s.name).join(', '));

const results = [];
for (let i = 0; i < steps.length; i++) {
  const st = steps[i];
  const resolved = mod.resolveStepCommand(st, { env: process.env, nodeExec: process.execPath });
  const t0 = Date.now();
  const logPath = path.join(logDir, `${String(i + 1).padStart(2, '0')}-${st.name.replace(/[^a-z0-9-]/gi, '_')}.log`);
  console.log(`[product-test-all] >>> ${i + 1}/${steps.length} ${st.name} : ${st.script}`);
  const passStep = await new Promise((resolve) => {
    const child = spawn(resolved.command, resolved.args, {
      cwd: SERVER_DIR,
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outStream = fs.createWriteStream(logPath, { flags: 'w' });
    child.stdout.on('data', (d) => { outStream.write(d); process.stdout.write(d); });
    child.stderr.on('data', (d) => { outStream.write(d); process.stderr.write(d); });
    child.on('error', (err) => {
      outStream.end(`\nSPAWN_ERROR ${err.message}\n`);
      resolve({ rc: -999, err: String(err.message || err) });
    });
    child.on('close', (code, signal) => {
      outStream.end(`\nSTEP_RC=${code} SIGNAL=${signal || ''}\n`, () => resolve({ rc: code == null ? -998 : code, signal }));
    });
  });
  const rec = { name: st.name, script: st.script, rc: passStep.rc, pass: passStep.rc === 0, durationMs: Date.now() - t0, logFile: path.basename(logPath), signal: passStep.signal || null };
  results.push(rec);
  console.log(`[product-test-all] <<< ${st.name} pass=${rec.pass} rc=${rec.rc} (${(rec.durationMs / 1000).toFixed(1)}s)`);
}

const passed = results.filter((r) => r.pass).length;
const failed = results.length - passed;
const failNames = results.filter((r) => !r.pass).map((r) => r.name);
const rc = failed === 0 ? 0 : 1;
const summary = { steps: results.length, passed, failed, failedNames: failNames, rc };
fs.writeFileSync(outJson, JSON.stringify({ summary, results, logDir }, null, 2) + '\n', 'utf8');
console.log(`SUMMARY product-test-all steps=${results.length} passed=${passed} failed=${failed} rc=${rc} failedNames=${JSON.stringify(failNames)} out=${outJson}`);
process.exit(rc);
