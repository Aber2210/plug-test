import fs from 'node:fs';

const LEDGERS = ['A-201', 'A-213', 'A-212', 'A-215', 'A-202', 'A-214', 'A-210'];

let report;
try {
  const mod = await import('./probe.mjs');
  report = await mod.runAll();
} catch (e) {
  report = {
    ok: false,
    items: LEDGERS.map((id) => ({ ledgerId: id, pass: false, rc: 2, harnessError: true, error: String((e && (e.stack || e.message)) || e).slice(0, 1500) })),
  };
}

const out = {
  seat: 'confirm-rem-b',
  at: new Date().toISOString(),
  headless: process.env.MOOX_HEADLESS || 'default',
  items: report.items,
};
fs.writeFileSync('cf-results.json', JSON.stringify(out, null, 2) + '\n', 'utf8');
for (const it of report.items) {
  console.log(`CF_ITEM ${it.ledgerId} pass=${it.pass} rc=${it.rc} harnessError=${Boolean(it.harnessError)}`);
}
console.log('CF_RESULTS_JSON_BEGIN');
console.log(JSON.stringify(out));
console.log('CF_RESULTS_JSON_END');
// Exit 0 so upload-artifact always runs and base-red item verdicts are read from structured results.
process.exit(0);
