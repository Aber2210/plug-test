// confirm-21-a top-level orchestrator (runs ONLY on GitHub Actions windows-latest).
// Executes all 7 ledger probes and writes cf21a-results.json.
// Exit convention: exits 0 whenever probes complete and JSON is written (both fixed and base runs
// conclude "success"); per-item verdict data is carried by artifact pass / harnessError fields.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
process.env.MOOX_EDGE = process.env.MOOX_EDGE || edgePath;
process.env.MOOX_CHROME = process.env.MOOX_CHROME || edgePath;
process.env.TPIR_CHROME = process.env.TPIR_CHROME || edgePath;
process.env.MOOX_PW = process.env.MOOX_PW || path.join(ROOT, '.e2e-tools', 'node_modules', 'playwright-core');
process.env.MOOX_HEADLESS = process.env.MOOX_HEADLESS || '1';

const { startMockServer, launchExt, sleep } = await import('./browser-lib.mjs');
const { probeBgItems } = await import('./bg-harness.mjs');
const { probeA312, probeA315, probeA302, probeA314 } = await import('./ext-items.mjs');
const { probeA310 } = await import('./login-item.mjs');

const LEDGER = ['A-301', 'A-313', 'A-302', 'A-314', 'A-312', 'A-315', 'A-310'];
const items = {};

function failRecord(ledgerId, e) {
  return {
    ledgerId,
    pass: false,
    harnessError: true,
    checks: [{ name: '探针顶层执行异常（非产品断言结果）', pass: false, harnessError: true, detail: String((e && (e.stack || e.message)) || e).slice(0, 800) }],
    detail: '顶层异常: ' + String((e && e.message) || e).slice(0, 300),
  };
}

let srv = null;
let ext = null;

try {
  srv = await startMockServer({ state: { plan: 'free' } });
  ext = await launchExt({ mockBase: srv.base, name: 'cf21a-ext' });
  const extId = ext.extId;
  const appUrl = ext.appUrl;

  // Seed a local remote-mode session so account dashboard renders the free-plan entitlement cards.
  const seedPage = await ext.ctx.newPage();
  await seedPage.goto('chrome-extension://' + extId + '/legal.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await seedPage.evaluate(async () => {
    await chrome.storage.local.set({
      kt_session: {
        email: 'cf21a.user@example.test',
        token: 'plain-cf21a-session-token-1234567890',
        loginAt: Date.now(),
        mode: 'remote',
        user: { id: 'u-cf21a-ext', email: 'cf21a.user@example.test', role: 'user', emailVerified: true },
      },
    });
  });
  await seedPage.close().catch(() => {});

  try { items['A-312'] = await probeA312(ext.ctx, appUrl); } catch (e) { items['A-312'] = failRecord('A-312', e); }
  console.log('CF21A_ITEM_DONE A-312', JSON.stringify({ pass: items['A-312'].pass, harnessError: items['A-312'].harnessError }));

  try { items['A-315'] = await probeA315(ext.ctx, appUrl); } catch (e) { items['A-315'] = failRecord('A-315', e); }
  console.log('CF21A_ITEM_DONE A-315', JSON.stringify({ pass: items['A-315'].pass, harnessError: items['A-315'].harnessError }));

  try {
    const bg = await probeBgItems(ext.ctx, extId, ROOT);
    items['A-301'] = bg.A301;
    items['A-313'] = bg.A313;
  } catch (e) {
    items['A-301'] = items['A-301'] || failRecord('A-301', e);
    items['A-313'] = items['A-313'] || failRecord('A-313', e);
  }
  console.log('CF21A_ITEM_DONE A-301/A-313', JSON.stringify({
    a301: { pass: items['A-301'].pass, harnessError: items['A-301'].harnessError },
    a313: { pass: items['A-313'].pass, harnessError: items['A-313'].harnessError },
  }));

  try { items['A-302'] = await probeA302(ext.ctx, extId); } catch (e) { items['A-302'] = failRecord('A-302', e); }
  console.log('CF21A_ITEM_DONE A-302', JSON.stringify({ pass: items['A-302'].pass, harnessError: items['A-302'].harnessError }));

  try { items['A-314'] = await probeA314(ext.ctx, extId); } catch (e) { items['A-314'] = failRecord('A-314', e); }
  console.log('CF21A_ITEM_DONE A-314', JSON.stringify({ pass: items['A-314'].pass, harnessError: items['A-314'].harnessError }));
} catch (e) {
  const msg = '扩展基建启动异常: ' + String((e && (e.stack || e.message)) || e).slice(0, 600);
  for (const id of ['A-301', 'A-313', 'A-302', 'A-314', 'A-312', 'A-315']) {
    if (!items[id]) items[id] = { ledgerId: id, pass: false, harnessError: true, checks: [{ name: '扩展基建启动异常', pass: false, harnessError: true, detail: msg }], detail: msg };
  }
} finally {
  if (ext) await Promise.race([ext.close().catch(() => {}), sleep(10000)]);
}

try { items['A-310'] = await probeA310(ROOT); } catch (e) { items['A-310'] = failRecord('A-310', e); }
if (srv) await Promise.race([srv.close().catch(() => {}), sleep(5000)]).catch(() => {});

const results = LEDGER.map((id) => ({
  id,
  ledgerId: id,
  pass: Boolean(items[id] && items[id].pass),
  harnessError: Boolean(!items[id] || items[id].harnessError),
  checks: items[id] ? items[id].checks : [],
  detail: items[id] ? items[id].detail : 'missing record',
}));
const payload = {
  seat: 'confirm-21-a',
  role: process.env.CF21A_ROLE || 'unknown',
  branch: process.env.GITHUB_REF_NAME || '',
  runId: process.env.GITHUB_RUN_ID ? Number(process.env.GITHUB_RUN_ID) : null,
  runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '',
  commitSha: process.env.GITHUB_SHA || '',
  pass: results.every((r) => r.pass),
  harnessError: results.some((r) => r.harnessError),
  passCount: results.filter((r) => r.pass).length,
  items: Object.fromEntries(results.map((r) => [r.ledgerId, { pass: r.pass, harnessError: r.harnessError, checks: r.checks, detail: r.detail }])),
  results,
};

const outPath = path.join(process.cwd(), 'cf21a-results.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
const compact = {};
for (const r of results) compact[r.ledgerId] = { pass: r.pass, harnessError: r.harnessError };
console.log('CF21A_SUMMARY ' + JSON.stringify(compact));
console.log('CF21A_RESULTS_FILE ' + outPath);
process.exit(0);
