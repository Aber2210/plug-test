// 设计令牌一致性检查（P1）：两端产物必须与 shared 完全一致，防止再次分叉。
// 用法：node tools/check-tokens.mjs（CI/提交前跑）
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// 换行符归一后比较逻辑内容：Windows core.autocrlf=true 下 git archive/checkout 可能给出 CRLF，而生成横幅常量用 \n；
// 只消除平台换行符误报，真实内容差异仍严格 !== 判 drift（负向变异测试在 gates/回归中覆盖）
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const header = '/* 自动生成，勿手改：由 tools/sync-tokens.mjs 从 shared/tokens.css 生成 */\n';
const shared = read('shared/tokens.css');
const extras = read('server/src/web/tokens-extra.css');

const expectPlugin = header + shared;
const expectWeb = header + shared + '\n\n' + extras;

let fail = 0;
for (const [file, expect] of [['css/tokens.css', expectPlugin], ['server/src/web/tokens.css', expectWeb]]) {
  let actual = '';
  try { actual = read(file); } catch { actual = ''; }
  if (actual !== expect) {
    console.error(`FAIL tokens drift: ${file}`);
    fail++;
  }
}

// 共享组件 CSS 一致性（P2-5）
try {
  const rlShared = read('shared/views/readlater/readlater.css');
  const rlWeb = read('server/src/web/shared/readlater.css');
  if (rlShared !== rlWeb) { console.error('FAIL shared css drift: server/src/web/shared/readlater.css'); fail++; }
} catch (e) { console.error('FAIL shared css missing:', e.message); fail++; }


// 共享视图 JS 一致性（P2-8d；清单常量与 sync-tokens.mjs 一一对应）
const SHARED_VIEW_JS_FILES = ['logic.js', 'summary.js', 'item.js', 'icons.js', 'adapter.js'];
for (const f of SHARED_VIEW_JS_FILES) {
  try {
    if (read('shared/views/readlater/' + f) !== read('server/src/web/shared/' + f)) {
      console.error('FAIL shared js drift: ' + f); fail++;
    }
  } catch (e) { console.error('FAIL shared js missing: ' + f); fail++; }
}

// A-106 共享清单 LWW 合并纯模块：逐字节一致
const SHARED_BYTE_COPIES = [
  { src: 'shared/sync-list-merge.js', targets: ['server/src/web/shared/sync-list-merge.js'] },
];
for (const item of SHARED_BYTE_COPIES) {
  for (const target of item.targets) {
    try {
      if (read(item.src) !== read(target)) { console.error('FAIL shared js drift: ' + target); fail++; }
    } catch { console.error('FAIL shared js missing: ' + target); fail++; }
  }
}

// ADJ-07 / A-130 高亮模块受控分发（带横幅，两端产物逐字节一致且等于横幅+源）
const GENERATED_JS_BANNER = '// 自动生成，勿手改：由 tools/sync-tokens.mjs 从 shared/ 源文件分发\n';
const SHARED_BANNER_DIST = [
  { src: 'shared/highlight.js', targets: ['js/highlight.js', 'server/src/web/app/hl.js'] },
];
for (const item of SHARED_BANNER_DIST) {
  try {
    const expected = GENERATED_JS_BANNER + read(item.src);
    for (const target of item.targets) {
      if (read(target) !== expected) { console.error('FAIL highlight drift: ' + target); fail++; }
    }
  } catch (e) { console.error('FAIL highlight missing: ' + e.message); fail++; }
}


// 共享聊天视图一致性（P3-1）
for (const f of ['md.js', 'ops.js', 'message.js', 'chat.css']) {
  try {
    if (read('shared/views/chat/' + f) !== read('server/src/web/shared/chat/' + f)) {
      console.error('FAIL shared chat drift: ' + f); fail++;
    }
  } catch (e) { console.error('FAIL shared chat missing: ' + f); fail++; }
}

if (fail) {
  console.error('修复：node tools/sync-tokens.mjs');
  process.exit(1);
}
console.log('PASS tokens: 两端与 shared 一致');
