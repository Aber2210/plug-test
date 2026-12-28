// 设计令牌分发（P1）：shared/tokens.css 为唯一来源，生成两端产物。
// 用法：node tools/sync-tokens.mjs
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// 源读取统一 LF，使生成产物内容确定、不受本机 core.autocrlf 检出换行差异影响
const readLf = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const shared = readLf('shared/tokens.css');
const extrasPath = path.join(root, 'server/src/web/tokens-extra.css');
const extras = readLf('server/src/web/tokens-extra.css');

const header = '/* 自动生成，勿手改：由 tools/sync-tokens.mjs 从 shared/tokens.css 生成 */\n';

fs.writeFileSync(path.join(root, 'css/tokens.css'), header + shared, 'utf8');
fs.writeFileSync(path.join(root, 'server/src/web/tokens.css'), header + shared + '\n\n' + extras, 'utf8');
console.log('tokens synced → css/tokens.css, server/src/web/tokens.css');
// 共享组件 CSS 同步（P2-5）：readlater 组件样式供 Web 端 import
const rlCss = fs.readFileSync(path.join(root, 'shared/views/readlater/readlater.css'), 'utf8');
fs.mkdirSync(path.join(root, 'server/src/web/shared'), { recursive: true });
fs.writeFileSync(path.join(root, 'server/src/web/shared/readlater.css'), rlCss, 'utf8');
// 共享视图 JS（P2-8d）：Web 端 import 同一份逻辑/组件（单一清单常量，check-tokens 同源校验）
export const SHARED_VIEW_JS_FILES = ['logic.js', 'summary.js', 'item.js', 'icons.js', 'adapter.js'];
for (const f of SHARED_VIEW_JS_FILES) {
  const src = fs.readFileSync(path.join(root, 'shared/views/readlater', f), 'utf8');
  fs.writeFileSync(path.join(root, 'server/src/web/shared', f), src, 'utf8');
}
// 纯字节复制清单（A-106）：源与目标逐字节一致
export const SHARED_BYTE_COPIES = [
  { src: 'shared/sync-list-merge.js', targets: ['server/src/web/shared/sync-list-merge.js'] },
];
// 带生成横幅分发清单（ADJ-07 / A-130）：保持两端原 import 路径不变
export const GENERATED_JS_BANNER = '// 自动生成，勿手改：由 tools/sync-tokens.mjs 从 shared/ 源文件分发\n';
export const SHARED_BANNER_DIST = [
  { src: 'shared/highlight.js', targets: ['js/highlight.js', 'server/src/web/app/hl.js'] },
];
for (const item of SHARED_BYTE_COPIES) {
  const content = fs.readFileSync(path.join(root, item.src), 'utf8');
  for (const target of item.targets) fs.writeFileSync(path.join(root, target), content, 'utf8');
}
for (const item of SHARED_BANNER_DIST) {
  const content = GENERATED_JS_BANNER + fs.readFileSync(path.join(root, item.src), 'utf8');
  for (const target of item.targets) fs.writeFileSync(path.join(root, target), content, 'utf8');
}
console.log('shared js synced → sync-list-merge.js, highlight.js (2 targets)');
// 共享聊天视图（P3-1）：Markdown 渲染 + 消息操作
fs.mkdirSync(path.join(root, 'server/src/web/shared/chat'), { recursive: true });
for (const f of ['md.js', 'ops.js', 'message.js', 'chat.css']) {
  fs.copyFileSync(path.join(root, 'shared/views/chat', f), path.join(root, 'server/src/web/shared/chat', f));
}
