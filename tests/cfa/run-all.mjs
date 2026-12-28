// Orchestrator for independent non-fixer confirmation probes (confirm-rem-a).
// Runs all 4 sub-probes in isolated child processes, catches every failure, writes cf-results.json, always exits 0.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const selfDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(selfDir, '..', '..');
const serverDir = path.join(rootDir, 'server');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-a-results-'));
const t0 = Date.now();

function runNode(args, cwd, timeoutMs, extraEnv = {}) {
  return new Promise((resolve) => {
    const s0 = Date.now();
    let child;
    try {
      child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -999, stdout: '', stderr: String(e), elapsedMs: Date.now() - s0 });
      return;
    }
    let out = '', err = '';
    child.stdout.on('data', (d) => { if (out.length < 20 * 1024 * 1024) out += String(d); });
    child.stderr.on('data', (d) => { if (err.length < 20 * 1024 * 1024) err += String(d); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err, elapsedMs: Date.now() - s0 });
    });
  });
}

const allIds = [
  'A-203', 'A-211', 'A-204', 'A-221', 'A-222', 'A-223', 'A-224', 'A-225', 'A-226', 'A-227', 'A-228',
  'A-205', 'A-229', 'A-230', 'A-220', 'A-216', 'A-218', 'A-217', 'A-235', 'A-236', 'A-237', 'A-238',
  'A-239', 'A-240', 'A-219', 'P-201',
];
const merged = {};

async function runSub(label, ids, script, useTsx, cwd, timeoutMs, extraEnv = {}) {
  const outFile = path.join(outDir, `${label}.json`);
  const args = useTsx ? ['--import', 'tsx', path.join(selfDir, script), outFile] : [path.join(selfDir, script), outFile];
  const r = await runNode(args, cwd, timeoutMs, extraEnv);
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch (e) {
    console.log(`CF_SUBPROBE_PARSE_ERROR ${label}: ${e.message}`);
  }
  console.log(`CF_SUBPROBE_DONE ${label} exitCode=${r.code} elapsedMs=${r.elapsedMs} parsed=${!!parsed}`);
  if (r.stderr && (!parsed || Object.values(parsed).some((v) => v.harnessError))) {
    console.log(`CF_SUBPROBE_STDERR ${label}: ${r.stderr.slice(-2500)}`);
  }
  for (const id of ids) {
    if (parsed && parsed[id]) {
      merged[id] = parsed[id];
    } else {
      merged[id] = { pass: false, harnessError: true, checks: [], metrics: {}, error: `${label} subprobe failed or missing item; exitCode=${r.code}; stderr=${r.stderr.slice(-1200)}; stdout=${r.stdout.slice(-800)}` };
    }
  }
}

async function main() {
  await runSub('client', ['A-203', 'A-211'], 'probe-client.mjs', false, rootDir, 120000);
  await runSub('modepay', ['A-204', 'A-221', 'A-222', 'A-223', 'A-224', 'A-225', 'A-226', 'A-227', 'A-228', 'A-205', 'A-229', 'A-230', 'A-220'], 'probe-mode-pay.mts', true, serverDir, 120000, { NODE_ENV: 'test' });
  await runSub('legacy', ['A-219'], 'probe-legacy.mts', true, serverDir, 120000, { NODE_ENV: 'test' });
  await runSub('scripts', ['A-216', 'A-218', 'A-217', 'A-235', 'A-236', 'A-237', 'A-238', 'A-239', 'A-240', 'P-201'], 'probe-scripts.mjs', false, rootDir, 650000, { NODE_ENV: 'test' });

  const passIds = [], failIds = [];
  for (const id of allIds) {
    const v = merged[id] || { pass: false, harnessError: true, error: 'missing from merge' };
    merged[id] = v;
    if (v.pass) passIds.push(id); else failIds.push(id);
    console.log(`CF_ITEM ${id} pass=${v.pass} harnessError=${!!v.harnessError}`);
    for (const c of v.checks || []) {
      if (!c.pass) console.log(`CF_FAIL ${id} | ${c.name} | ${c.detail}`);
    }
    if (v.error) console.log(`CF_ERROR ${id} | ${String(v.error).slice(0, 1200)}`);
  }
  const summary = {
    total: allIds.length, passCount: passIds.length, failCount: failIds.length, passIds, failIds,
    elapsedMs: Date.now() - t0, items: merged,
  };
  fs.writeFileSync(path.join(rootDir, 'cf-results.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log(`CF_SUMMARY total=${allIds.length} pass=${passIds.length} fail=${failIds.length} elapsedMs=${summary.elapsedMs}`);
  console.log('CF_JSON_BEGIN' + JSON.stringify(summary) + 'CF_JSON_END');
}

main().catch((e) => {
  console.log('CF_ORCHESTRATOR_FATAL ' + String(e?.stack || e));
  try { fs.writeFileSync(path.join(rootDir, 'cf-results.json'), JSON.stringify({ fatal: String(e) }), 'utf8'); } catch {}
}).finally(() => process.exit(0));
