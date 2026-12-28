// 一次性：把右键菜单块从 background.js 搬到 js/sw/menus.js（A-04 第三刀）
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const bg = path.join(ROOT, 'js/background.js');
let lines = fs.readFileSync(bg, 'utf8').split(/\r?\n/);

const start = lines.findIndex((l) => l.startsWith('// ---------------- 右键菜单（三组'));
const endMark = lines.findIndex((l, i) => i > start && l.trim() === '} catch { /* 事件 API 不可用忽略 */ }');
if (start < 0 || endMark < 0) throw new Error('菜单块边界没找到');

const block = lines.slice(start, endMark + 1);
const rest = [...lines.slice(0, start), ...lines.slice(endMark + 1)];

// 组装 menus.js：块原样搬入，加 export 与依赖导入
let body = block.join('\n')
  .replace('async function buildContextMenus()', 'export async function buildContextMenus()')
  .replace('const bgT = (key)', 'export const bgT = (key)');

const header = `// 右键菜单（三组：便签列表 / 稍后阅读 / AI总结）+ 子项动态置灰。
// 从 background.js 拆出（A-04），逻辑未改；import 本模块即完成 tabs/windows 刷新监听注册。
import { getSettings } from '../common.js';

`;

fs.writeFileSync(path.join(ROOT, 'js/sw/menus.js'), header + body + '\n');

// background：删除块，加导入
const imp = rest.findIndex((l) => l.includes("} from './common.js';"));
if (imp < 0) throw new Error('common import 没找到');
rest.splice(imp + 1, 0, "import { bgT, buildContextMenus } from './sw/menus.js';");
fs.writeFileSync(bg, rest.join('\n'));

console.log(JSON.stringify({ moved: block.length, remaining: rest.length }));
