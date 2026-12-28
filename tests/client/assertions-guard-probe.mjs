// P-111 负向自证探针：验证 assertions.mjs 在断言失败或 claims.md 缺失时真实退出 1，且无 SKIP 假绿。
// 独立可重复运行（自起临时浏览器与临时副本，测完清理）：
//   node tests/client/assertions-guard-probe.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(ROOT, 'tests/client/assertions.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-p111-probe-'));

const copyInto = (rel) => {
  const dst = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(ROOT, rel), dst);
};

let pass = 0, fail = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); ok ? pass++ : fail++; };

try {
  const badRoot = path.join(TMP, 'bad-repo');
  for (const f of ['common.js', 'sync.js', 'legacy-migrate.js', 'background.js', 'reader-blocks.js']) {
    copyInto(path.join('js', f).replace(/\\/g, '/'));
  }
  for (const f of ['idb-lib.js', 'blob-glue.js', 'trash.js']) copyInto('js/sw/' + f);
  for (const f of fs.readdirSync(path.join(ROOT, 'client-core'))) {
    if (f.endsWith('.js')) copyInto('client-core/' + f);
  }
  for (const rel of ['server/src/routes/sync.ts', 'server/src/index.ts', 'docs/使用说明.md']) copyInto(rel);
  // 移入子目录 bad-repo
  fs.rmSync(badRoot, { recursive: true, force: true });
  fs.mkdirSync(badRoot, { recursive: true });
  // 上面 copyInto 写到了 TMP 根，整理进 badRoot
  for (const d of ['js', 'client-core', 'server', 'docs']) fs.renameSync(path.join(TMP, d), path.join(badRoot, d));

  // 篡改 background.js 周期同步为 15 分钟，使 F-14-c 红
  const bgPath = path.join(badRoot, 'js/background.js');
  const bgOrig = fs.readFileSync(bgPath, 'utf8');
  if (!/periodInMinutes:\s*5/.test(bgOrig)) throw new Error('unexpected background.js periodInMinutes pattern');
  fs.writeFileSync(bgPath, bgOrig.replace(/periodInMinutes:\s*5/, 'periodInMinutes: 15'));

  const envBase = { ...process.env, TPIR_TMP: path.join(TMP, 'tmp-work'), NO_PROXY: '127.0.0.1,localhost' };
  const r1 = spawnSync(process.execPath, [SCRIPT, badRoot, 'wp7-neg-broken'], { encoding: 'utf-8', env: envBase, timeout: 180000 });
  const out1 = (r1.stdout || '') + (r1.stderr || '');
  const sum1 = (out1.match(/SUMMARY[^\n]*/g) || []).pop() || '';
  check(r1.status === 1 && /fail=([1-9]\d*)/.test(sum1) && /total=30/.test(sum1) && !/^ASSERT \S+ SKIP\b/m.test(out1),
    `broken copy exits 1 with fail>=1 total=30: rc=${r1.status} ${sum1}`);

  const r2 = spawnSync(process.execPath, [SCRIPT, ROOT, 'wp7-neg-noclaims'], {
    encoding: 'utf-8', timeout: 180000,
    env: { ...envBase, TPIR_CLAIMS: path.join(TMP, 'does-not-exist-claims.md') },
  });
  const out2 = (r2.stdout || '') + (r2.stderr || '');
  const sum2 = (out2.match(/SUMMARY[^\n]*/g) || []).pop() || '';
  check(r2.status === 1 && /ASSERT F-11-a FAIL/.test(out2) && /fail=([1-9]\d*)/.test(sum2) && /total=30/.test(sum2) && !/^ASSERT \S+ SKIP\b/m.test(out2),
    `missing claims.md records F-11-a FAIL (no SKIP status) and exits 1: rc=${r2.status} ${sum2}`);
} catch (e) {
  check(false, 'probe exception: ' + e.message);
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch (e) { console.warn('WARN tmp cleanup: ' + e.message); }
}

console.log(`SUMMARY probe pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
