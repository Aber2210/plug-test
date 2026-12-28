// WP7 测试门禁单测（P-111/P-112/P-113/P-114/P-115/P-116/U-109 静态门禁自测，可独立重复运行）。
// 运行：node --test tests/shared/gates-unit.test.mjs（或 cd server && npm run test:unit）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'moox-wp7-gates-'));
test.after(() => { try { fs.rmSync(TMP_BASE, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

const nodeRun = (args, opts = {}) => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // 避免在 node --test 内嵌套 spawn node --test 时被父 runner 接管导致假退出码 0
  return spawnSync(process.execPath, args, { encoding: 'utf-8', timeout: 60000, env, ...opts });
};
const psFiles = () => fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.ps1')).map((f) => path.join(ROOT, 'tests', f));

test('P-112 check-progress: 当前总账双向核对通过且输出 SUMMARY missing=0', () => {
  const r = nodeRun([path.join(ROOT, 'tools/check-progress.mjs')]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /SUMMARY missing=0/);
  assert.match(r.stdout, /checked_sources=3/);
});

test('P-112 check-progress: 漏登主 ID / 重叠 / 幽灵 ID / 缺来源均 exit 1（绝不 SKIP 空转）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'docs/PROGRESS.md'), 'utf8');
  // 动态从 §2 未关闭表取一个真实 open ID（不硬编码 A-101：总账批次关闭后 A-101 已移入 §3.1）
  const sec2Text = (src.split(/^## 2\./m)[1] || '').split(/^## 3\./m)[0];
  const openIdMatch = sec2Text.match(/^\|\s*`([A-Z]+-\d+)`\s*\|/m);
  assert.ok(openIdMatch, '§2 至少应存在一个 open 主 ID 供变异测试');
  const OPEN_ID = openIdMatch[1];
  // 1) 漏登一个 ID：从总账中删掉一个真实在册 ID 行（取 §3.1 中已存在的主 ID 删 closed 行同样会触发 missingFromLedger）
  const closedIdMatch = src.match(/^\|\s*`([A-Z]+-\d+)`\s*\|\s*[^|]+\|[^\n]*\|[^\n]*确认方：/m);
  const REMOVE_ID = closedIdMatch ? closedIdMatch[1] : OPEN_ID;
  const missingOne = src.split(/\r?\n/).filter((l) => !l.startsWith('| `' + REMOVE_ID + '` |')).join('\n');
  assert.notEqual(missingOne, src);
  const lp = path.join(TMP_BASE, 'ledger-missing.md');
  fs.writeFileSync(lp, missingOne);
  const r1 = nodeRun([path.join(ROOT, 'tools/check-progress.mjs'), '--ledger', lp]);
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /SUMMARY missing=[1-9]/);

  // 2) closedIds 与 openIds 相交：在 3.1 表头下插入一行当前 §2 真实 open 的 ID
  const withOverlap = src.replace(/(### 3\.1[^\n]*\r?\n(?:\r?\n)?\| ID[^\n]*\r?\n\|[^\n]*\r?\n)/, '$1| `' + OPEN_ID + '` | 重复 | 已关闭 | fake |\n');
  assert.notEqual(withOverlap, src, 'overlap fixture must actually insert an overlapping row (CRLF/LF safe)');
  const lp2 = path.join(TMP_BASE, 'ledger-overlap.md');
  fs.writeFileSync(lp2, withOverlap);
  const r2 = nodeRun([path.join(ROOT, 'tools/check-progress.mjs'), '--ledger', lp2]);
  assert.equal(r2.status, 1, 'overlap should exit 1: ' + r2.stdout + r2.stderr);

  // 3) 缺 ledger 文件：无 --allow-missing-sources 时 exit 1
  const r3 = nodeRun([path.join(ROOT, 'tools/check-progress.mjs'), '--ledger', path.join(TMP_BASE, 'no-such.md')]);
  assert.equal(r3.status, 1);

  // 4) 私塞未在 state.items 登记的幽灵行：必须被三源核对拦截 exit 1
  const withGhost = src.replace(/\r?\n## 3\. /, '\n| `U-999` | 幽灵测试 | 未登记项 | fake | 未修 |\n\n## 3. ');
  assert.notEqual(withGhost, src, 'ghost fixture must actually insert an unregistered row (CRLF/LF safe)');
  const lp4 = path.join(TMP_BASE, 'ledger-ghost.md');
  fs.writeFileSync(lp4, withGhost);
  const r4 = nodeRun([path.join(ROOT, 'tools/check-progress.mjs'), '--ledger', lp4]);
  assert.equal(r4.status, 1, 'unregistered ghost row should exit 1: ' + r4.stdout + r4.stderr);
});

test('P-116 check-esm: 白名单只扫产品源，根临时 _tmp 目录与坏副本语法错误不污染计数', () => {
  const r0 = nodeRun(['--experimental-vm-modules', path.join(ROOT, 'tools/check-esm.mjs'), '--repo', ROOT]);
  assert.equal(r0.status, 0, r0.stdout);
  const m = r0.stdout.match(/PASS esm-parse: (\d+) 个模块语法正常/);
  assert.ok(m && Number(m[1]) >= 90, r0.stdout);
  const baseCount = Number(m[1]);

  // 临时根目录含坏语法文件在 _tmp_probe_* 与 _tpir：模块数不变
  const probeDir = path.join(ROOT, '_tmp_esm_probe_' + process.pid);
  try {
    fs.mkdirSync(probeDir, { recursive: true });
    fs.writeFileSync(path.join(probeDir, 'bad.js'), 'const x = async + function {{{\n');
    fs.writeFileSync(path.join(ROOT, '_tmp_root_bad_' + process.pid + '.js'), 'export default {{{\n');
    const r1 = nodeRun(['--experimental-vm-modules', path.join(ROOT, 'tools/check-esm.mjs'), '--repo', ROOT]);
    assert.equal(r1.status, 0, r1.stdout);
    assert.match(r1.stdout, new RegExp(`PASS esm-parse: ${baseCount} 个模块语法正常`));
  } finally {
    try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(ROOT, `_tmp_root_bad_${process.pid}.js`), { force: true }); } catch {}
  }

  // 隔离副本：白名单内产品文件坏语法必须报错 exit 1；vendor 坏语法跳过
  const fakeRoot = path.join(TMP_BASE, 'esm-repo');
  fs.mkdirSync(path.join(fakeRoot, 'js'), { recursive: true });
  fs.mkdirSync(path.join(fakeRoot, 'client-core/vendor'), { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'js/ok.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(fakeRoot, 'client-core/vendor/v.js'), 'syntax error {{{\n');
  fs.writeFileSync(path.join(fakeRoot, 'service_worker.js'), 'import "./js/ok.js";\n');
  let r2 = nodeRun(['--experimental-vm-modules', path.join(ROOT, 'tools/check-esm.mjs'), fakeRoot]);
  assert.equal(r2.status, 0, r2.stdout);
  assert.match(r2.stdout, /2 个模块语法正常/);

  fs.writeFileSync(path.join(fakeRoot, 'js/bad.js'), 'export async function broken( {\n');
  r2 = nodeRun(['--experimental-vm-modules', path.join(ROOT, 'tools/check-esm.mjs'), fakeRoot]);
  assert.equal(r2.status, 1, 'bad product syntax must fail: ' + r2.stdout);
});

test('P-115 + ADJ-11: 所有含中文 .ps1 为单 UTF-8 BOM，$failed 均 @()，无硬编码盘符路径', () => {
  for (const f of psFiles()) {
    const buf = fs.readFileSync(f);
    const name = path.basename(f);
    const txt = buf.toString('utf8');
    const nonAscii = [...txt].some((c) => c.codePointAt(0) > 127);
    const hasBom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
    if (nonAscii) assert.ok(hasBom, `${name} 含非 ASCII 必须带 UTF-8 BOM`);
    assert.ok(!(hasBom && buf[3] === 0xEF && buf[4] === 0xBB && buf[5] === 0xBF), `${name} 双 BOM`);
    const bareRe = /\$failed\s*=\s*(?!@\()[^\r\n|]*Where-Object/;
    assert.ok(!bareRe.test(txt), `${name} 存在未 @() 包裹的 $failed Where-Object`);
    for (const line of txt.split(/\r?\n/)) {
      if (line.trimStart().startsWith('#')) continue;
      assert.ok(!/'D:[\\/]Agent/.test(line), `${name} 非注释行仍有硬编码主仓路径: ${line}`);
    }
  }
});

test('U-109 check-version 与 P-113 test:all 接线完整性', async () => {
  const rv = nodeRun([path.join(ROOT, 'tools/check-version.mjs')]);
  assert.equal(rv.status, 0, rv.stdout);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/package.json'), 'utf8'));
  // N-110：test:all 改为聚合 runner（不 && 早退，16 步全部执行后再汇总退出码）。断言入口指向 runner 且步骤表完整覆盖原 16 步。
  assert.equal(pkg.scripts['test:all'].trim(), 'node scripts/run-test-all.mjs', 'test:all 必须由聚合 runner 驱动');
  const { pathToFileURL } = await import('node:url');
  const runnerMod = await import(pathToFileURL(path.join(ROOT, 'server/scripts/run-test-all.mjs')).href);
  const steps = runnerMod.getDefaultSteps();
  assert.ok(Array.isArray(steps), 'getDefaultSteps() 必须返回数组');
  const joined = steps.map((st) => (typeof st === 'string' ? st : String(st.script || st.name || ''))).join(' && ');
  for (const s of ['test:typecheck', 'test:unit', 'test:version', 'tokens:check', 'test:esm', 'test:i18n', 'test:blob', 'test:sw', 'test:client', 'test:boot', 'build', 'smoke', 'test:aistop', 'test:ext', 'test:context-gate']) {
    assert.ok(joined.includes(s), `test:all 聚合步骤缺少 ${s}`);
  }
  assert.ok(steps.length >= 16, `聚合步骤数不应少于原 16 步，实得 ${steps.length}`);
  // run-unit 包装器确实能发现并运行测试（直接跑当前 tests/shared 单测列表，失败码透传）
  const files = fs.readdirSync(path.join(ROOT, 'tests/shared')).filter((f) => f.endsWith('.test.mjs'));
  assert.ok(files.length >= 4, 'tests/shared/*.test.mjs 应 >=4 个');
  // 失败用例确实让 node --test 非零退出（不静默放行）
  const badTest = path.join(TMP_BASE, 'fail-probe.test.mjs');
  fs.writeFileSync(badTest, "import test from 'node:test'; import assert from 'node:assert'; test('red', () => assert.equal(1, 2));\n");
  const rf = nodeRun(['--test', badTest]);
  assert.notEqual(rf.status, 0, '失败测试必须非零退出');

  // run-unit.mjs 包装器端到端：临时目录结构下放失败用例必须 exit != 0，空目录也必须 exit != 0
  const fakeRoot = path.join(TMP_BASE, 'rununit-repo');
  fs.mkdirSync(path.join(fakeRoot, 'server/scripts'), { recursive: true });
  fs.mkdirSync(path.join(fakeRoot, 'tests/shared'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'server/scripts/run-unit.mjs'), path.join(fakeRoot, 'server/scripts/run-unit.mjs'));
  const rEmpty = nodeRun([path.join(fakeRoot, 'server/scripts/run-unit.mjs')]);
  assert.equal(rEmpty.status, 1, 'empty test dir must exit 1');
  fs.copyFileSync(badTest, path.join(fakeRoot, 'tests/shared/fail.test.mjs'));
  const rFail = nodeRun([path.join(fakeRoot, 'server/scripts/run-unit.mjs')]);
  assert.equal(rFail.status, 1, 'run-unit.mjs must propagate test failure exit 1: ' + (rFail.stdout || '') + (rFail.stderr || ''));
});

test('P-114 e2e-verdict: 早停 NO_TARGET / 0 断言判 FAILED 而非 KNOWN-LIMITED（PS 5.1 实测）', () => {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `. '${path.join(ROOT, 'tests/e2e-verdict.ps1').replace(/'/g, "''")}'`,
    "$rule = @{ MinExecuted = 6; MaxFailures = 3; AllowedNames = @('reader overlay opens with extracted article'); DetailPattern = '^(NO_TARGET|EVAL_TIMEOUT)' }",
    '$v1 = Get-E2ESuiteVerdict -Run1 @{ Code = 1; Text = "NO_TARGET\\n" } -KnownLimit $rule',
    "if ($v1.Status -ne 'FAILED' -or -not $v1.NotRun) { exit 11 }",
    '$partial = "FAIL reader overlay opens with extracted article :: NO_TARGET\\n---- B36 summary: 5/5 passed ----\\n"',
    '$v2 = Get-E2ESuiteVerdict -Run1 @{ Code = 1; Text = $partial } -Run2 @{ Code = 1; Text = $partial } -KnownLimit $rule',
    "if ($v2.Status -ne 'FAILED') { exit 12 }",
    '$badDetail = "FAIL reader overlay opens with extracted article :: TypeError boom\\n---- B36 summary: 5/6 passed ----\\n"',
    '$v3 = Get-E2ESuiteVerdict -Run1 @{ Code = 1; Text = $badDetail } -Run2 @{ Code = 1; Text = $badDetail } -KnownLimit $rule',
    "if ($v3.Status -ne 'FAILED') { exit 13 }",
    'exit 0',
  ];
  // PowerShell 双引号字符串换行用反引号 n，写入纯 ASCII 临时脚本文件
  const body = lines.join('\n').replace(/\\n"/g, '`n"');
  const script = path.join(TMP_BASE, 'verdict-probe.ps1');
  fs.writeFileSync(script, body, 'utf8');
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { encoding: 'utf-8', timeout: 30000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
