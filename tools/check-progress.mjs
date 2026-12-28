// 漏登守卫（P-112 重写）：核对总账 docs/PROGRESS.md、首评主映射 master-mapping.json 与机器状态 docs/context/state.json 三方一致。
// 只读 git 跟踪文件，不依赖 _tpir 等本地评审目录；缺任一来源默认直接报错 exit 1（不 SKIP 空转）。
// 规则（支持整改过程中经门禁 item-add 合法登记的新发现项，同时拦死私塞幽灵行与漏登）：
//   1. 首评 master_to_sources 的每个主 ID 必须出现在 openIds ∪ closedIds（初始项未登总账 = missing）；
//   2. openIds 与 closedIds 不得相交；且 openIds ∪ closedIds 必须与 state.items 键集合**完全相等**
//      （总账私塞 state 未登记的幽灵 ID 或 state 有项但总账漏行都判 FAIL；整改新增项须在 state 与总账同时登记）；
//   3. source_to_master 引用的每个目标主 ID 必须存在于 openIds ∪ closedIds（源映射无孤儿）。
// 用法：node tools/check-progress.mjs [--ledger <PROGRESS.md路径>] [--mapping <master-mapping.json路径>] [--state <state.json路径>] [--allow-missing-sources]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function argVal(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : fallback;
}

export function sectionBetween(text, startRe, endRe) {
  const lines = text.split(/\r?\n/);
  let start = -1, end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (start === -1 && startRe.test(lines[i])) { start = i + 1; continue; }
    if (start !== -1 && endRe.test(lines[i])) { end = i; break; }
  }
  return start === -1 ? '' : lines.slice(start, end).join('\n');
}

export function parseTableIds(sectionText) {
  const ids = new Set();
  for (const line of sectionText.split(/\r?\n/)) {
    if (!line.trimStart().startsWith('|')) continue;
    const cells = line.split('|');
    if (cells.length < 3) continue;
    const first = cells[1].trim().replace(/^`|`$/g, '').trim();
    if (/^[A-Z]+-\d+[a-z]?$/.test(first)) ids.add(first);
  }
  return ids;
}

export function checkProgress({ ledgerPath, mappingPath, statePath = path.join(ROOT, 'docs/context/state.json') }) {
  const issues = [];
  if (!fs.existsSync(ledgerPath) || !fs.existsSync(mappingPath) || !fs.existsSync(statePath)) {
    return { missingSources: [!fs.existsSync(ledgerPath) ? ledgerPath : null, !fs.existsSync(mappingPath) ? mappingPath : null, !fs.existsSync(statePath) ? statePath : null].filter(Boolean), issues, checkedSources: 0 };
  }
  const ledger = fs.readFileSync(ledgerPath, 'utf8');
  const mapping = JSON.parse(fs.readFileSync(mappingPath, 'utf8'));
  const stateDoc = JSON.parse(fs.readFileSync(statePath, 'utf8'));

  const sec2 = sectionBetween(ledger, /^## 2\./, /^## 3\./);
  const sec31 = sectionBetween(ledger, /^### 3\.1/, /^#{2,3} /);
  const openIds = parseTableIds(sec2);
  const closedIds = parseTableIds(sec31);
  const ledgerAll = new Set([...openIds, ...closedIds]);

  const masterIds = new Set(Object.keys(mapping.master_to_sources || {}));
  const stateIds = new Set(Object.keys(stateDoc.items || {}));
  const s2mTargets = new Set();
  for (const v of Object.values(mapping.source_to_master || {})) {
    for (const x of [].concat(v || [])) if (typeof x === 'string') s2mTargets.add(x);
  }

  const missingFromLedger = [...masterIds].filter((id) => !ledgerAll.has(id)).sort();
  const overlap = [...openIds].filter((id) => closedIds.has(id)).sort();
  const unregisteredGhosts = [...ledgerAll].filter((id) => !stateIds.has(id)).sort();
  const missingInLedger = [...stateIds].filter((id) => !ledgerAll.has(id)).sort();
  const orphanTargets = [...s2mTargets].filter((id) => !ledgerAll.has(id)).sort();

  if (missingFromLedger.length) issues.push(`总账漏登首评 master 主 ID (${missingFromLedger.length}): ${missingFromLedger.join(',')}`);
  if (overlap.length) issues.push(`openIds 与 closedIds 相交 (${overlap.length}): ${overlap.join(',')}`);
  if (unregisteredGhosts.length) issues.push(`总账含 state.items 未登记的幽灵主 ID (${unregisteredGhosts.length}): ${unregisteredGhosts.join(',')}`);
  if (missingInLedger.length) issues.push(`state.items 有记录但总账漏行 (${missingInLedger.length}): ${missingInLedger.join(',')}`);
  if (orphanTargets.length) issues.push(`source_to_master 孤儿目标主 ID (${orphanTargets.length}): ${orphanTargets.join(',')}`);

  const lines = [
    `ASSERT PROGRESS-LEDGER-COVERAGE ${missingFromLedger.length ? 'FAIL' : 'PASS'} | masterIds=${masterIds.size} openIds=${openIds.size} closedIds=${closedIds.size}`,
    `ASSERT PROGRESS-NO-OVERLAP-GHOST ${overlap.length || unregisteredGhosts.length ? 'FAIL' : 'PASS'} | overlap=${overlap.length} unregisteredGhost=${unregisteredGhosts.length}`,
    `ASSERT PROGRESS-STATE-SYNC ${missingInLedger.length ? 'FAIL' : 'PASS'} | stateItems=${stateIds.size} ledgerAll=${ledgerAll.size} missingInLedger=${missingInLedger.length}`,
    `ASSERT PROGRESS-SOURCE-MAP-TARGETS ${orphanTargets.length ? 'FAIL' : 'PASS'} | s2mTargets=${s2mTargets.size} orphan=${orphanTargets.length}`,
  ];
  for (const l of lines) console.log(l);
  for (const iss of issues) console.error('  - ' + iss);
  return { missingSources: [], issues, checkedSources: 3, summaryLines: lines };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ledgerPath = argVal('--ledger', path.join(ROOT, 'docs/PROGRESS.md'));
  const mappingPath = argVal('--mapping', path.join(ROOT, 'docs/reviews/2026-12-26/master-mapping.json'));
  const statePath = argVal('--state', path.join(ROOT, 'docs/context/state.json'));
  const allowMissing = process.argv.includes('--allow-missing-sources');
  const res = checkProgress({ ledgerPath, mappingPath, statePath });
  if (res.missingSources.length) {
    if (!allowMissing) {
      console.error('FAIL PROGRESS-SOURCES: 必需在库来源不存在（禁止 SKIP 空转）：' + res.missingSources.join(', '));
      console.log('SUMMARY missing=1');
      process.exit(1);
    }
    console.log('==========================================');
    console.log('INACTIVE (0 sources checked, --allow-missing-sources)');
    console.log('==========================================');
    console.log('SUMMARY missing=0');
    process.exit(0);
  }
  console.log(`checked_sources=${res.checkedSources}`);
  console.log(`SUMMARY missing=${res.issues.length}`);
  process.exit(res.issues.length ? 1 : 0);
}
