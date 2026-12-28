// Unified runner for S-REMAIN targeted regression suites (runs on GitHub Actions).
// Modes:
//   fixed: all selected scripts/tests must pass (exit 0) -> suite exits 0 else 1.
//   base-red: selected scripts/tests are expected to exhibit product assertion failures.
//     A valid red has rc === 1 (assertion failure). rc === 2 or timeout/signal is treated as HARNESS ERROR and fails base-red run.
//     Exit 0 iff >=1 selected and every selected item produced a valid red (unless --allow-some-red, then >=1 valid red and 0 harness errors).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SERVER_DIR = path.join(ROOT, 'server');

function argVal(flag, def = '') {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const kind = argVal('--kind', 'node'); // node | browser | all
const mode = argVal('--mode', 'fixed'); // fixed | base-red
const outPath = path.resolve(argVal('--out', path.join(os.tmpdir(), `remain-suite-${kind}-${mode}.json`)));
const filter = argVal('--filter', '');
const allowSomeRed = process.argv.includes('--allow-some-red');
const timeoutMs = Number(argVal('--timeout-ms', '180000')) || 180000;

const items = [];
if (kind === 'node' || kind === 'all') {
  const remainDir = path.join(ROOT, 'tests', 'remain');
  if (fs.existsSync(remainDir)) {
    for (const f of fs.readdirSync(remainDir).filter((x) => x.endsWith('.mjs')).sort()) {
      items.push({ id: `remain/${f}`, file: path.join(remainDir, f), type: 'mjs-script' });
    }
  }
  const tsDir = path.join(ROOT, 'tests', 'server-ts');
  if (fs.existsSync(tsDir)) {
    for (const f of fs.readdirSync(tsDir).filter((x) => x.startsWith('s-server-remain-') && x.endsWith('.test.ts')).sort()) {
      items.push({ id: `server-ts/${f}`, file: path.join(tsDir, f), type: 'ts-test' });
    }
  }
  const shDir = path.join(ROOT, 'tests', 'shared');
  if (fs.existsSync(shDir)) {
    for (const f of fs.readdirSync(shDir).filter((x) => x.startsWith('s-remain-') && x.endsWith('.test.mjs')).sort()) {
      items.push({ id: `shared/${f}`, file: path.join(shDir, f), type: 'mjs-test' });
    }
  }
}
if (kind === 'browser' || kind === 'all') {
  const brDir = path.join(ROOT, 'tests', 'remain-browser');
  if (fs.existsSync(brDir)) {
    for (const f of fs.readdirSync(brDir).filter((x) => x.endsWith('.mjs')).sort()) {
      items.push({ id: `remain-browser/${f}`, file: path.join(brDir, f), type: 'mjs-script' });
    }
  }
}

const selected = filter ? items.filter((x) => x.id.includes(filter)) : items;
const allowEmpty = process.argv.includes('--allow-empty') || process.env.REMAIN_ALLOW_EMPTY === '1';
if (!selected.length) {
  if (allowEmpty) {
    console.log(`REMAIN_SUITE_SUMMARY mode=${mode} kind=${kind} total=0 pass=0 fail=0 harnessErrors=0 ok=true rc=0 note=ALLOW_EMPTY_HARNESS_ONLY out=${outPath}`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({ mode, kind, total: 0, pass: 0, fail: 0, harnessErrors: 0, ok: true, rc: 0, allowEmpty: true, results: [] }, null, 2) + '\n', 'utf8');
    process.exit(0);
  }
  console.error(`REMAIN_SUITE FAIL: 0 selected items (kind=${kind}, filter=${filter}) — refuse empty green`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
const results = [];

for (const it of selected) {
  const t0 = Date.now();
  const resultJsonPath = path.join(os.tmpdir(), `remain-item-${process.pid}-${results.length}.json`);
  try { fs.rmSync(resultJsonPath, { force: true }); } catch { /* ignore */ }
  let argv;
  if (it.type === 'mjs-script') {
    argv = [process.execPath, it.file];
  } else if (it.type === 'ts-test') {
    argv = [process.execPath, '--import', 'tsx', '--test', it.file];
  } else {
    argv = [process.execPath, '--test', it.file];
  }
  const env = { ...process.env, REMAIN_RESULT_JSON: resultJsonPath, NO_PROXY: '127.0.0.1,localhost' };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd: it.type === 'ts-test' ? SERVER_DIR : ROOT,
    env, encoding: 'utf-8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024,
  });
  const stdout = String(r.stdout || '');
  const stderr = String(r.stderr || '');
  let parsed = null;
  const mRes = [...stdout.matchAll(/^REMAIN_RESULT (\{.*\})$/gm)].pop();
  if (mRes) { try { parsed = JSON.parse(mRes[1]); } catch { parsed = null; } }
  if (!parsed && fs.existsSync(resultJsonPath)) {
    try { parsed = JSON.parse(fs.readFileSync(resultJsonPath, 'utf8')); } catch { /* ignore */ }
  }
  let rc = r.status;
  let harnessError = false;
  if (r.error || rc === null || r.signal) {
    rc = 2;
    harnessError = true;
  } else if (it.type === 'mjs-script' && rc === 2) {
    harnessError = true;
  }
  // For node:test files: detect non-test harness load crashes (module not found / syntax error) vs assertion failures
  if (it.type !== 'mjs-script' && rc !== 0) {
    if (/Cannot find module|ERR_MODULE_NOT_FOUND|SyntaxError:|Failed to load url/i.test(stderr)) harnessError = true;
  }
  const pass = rc === 0 && !harnessError;
  const rec = {
    id: it.id, pass, rc, harnessError, durationMs: Date.now() - t0,
    detail: parsed ? JSON.stringify(parsed).slice(0, 1200) : stdout.slice(-1200),
  };
  results.push(rec);
  console.log(`REMAIN_ITEM ${it.id} pass=${pass} rc=${rc} harnessError=${harnessError} (${((Date.now() - t0) / 1000).toFixed(1)}s) ${it.pass === undefined ? '' : ''}`);
  if (harnessError || (!pass && mode === 'base-red' && rc !== 1)) {
    console.log(`  [stderr tail] ${stderr.slice(-900).replace(/\r?\n/g, ' | ')}`);
    console.log(`  [stdout tail] ${stdout.slice(-900).replace(/\r?\n/g, ' | ')}`);
  }
}

let ok = true;
if (mode === 'fixed') {
  ok = results.every((x) => x.pass);
} else {
  const harnessErrs = results.filter((x) => x.harnessError);
  const reds = results.filter((x) => !x.pass && !x.harnessError);
  const greens = results.filter((x) => x.pass);
  ok = harnessErrs.length === 0 && reds.length >= 1 && (allowSomeRed || greens.length === 0);
  console.log(`BASE_RED_ANALYSIS reds=${reds.length} greens=${greens.length} harnessErrors=${harnessErrs.length}`);
}

const summary = {
  mode, kind, total: results.length,
  pass: results.filter((x) => x.pass).length,
  fail: results.filter((x) => !x.pass).length,
  harnessErrors: results.filter((x) => x.harnessError).length,
  failIds: results.filter((x) => !x.pass).map((x) => x.id),
  ok, rc: ok ? 0 : 1, results,
};
fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(`REMAIN_SUITE_SUMMARY mode=${mode} kind=${kind} total=${summary.total} pass=${summary.pass} fail=${summary.fail} harnessErrors=${summary.harnessErrors} ok=${summary.ok} rc=${summary.rc} out=${outPath}`);
process.exit(summary.rc);
