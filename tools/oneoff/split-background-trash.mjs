// 一次性：把 background.js 的回收站清理块搬到 js/sw/trash.js 并改成 import（A-04 第二刀）
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const p = path.join(ROOT, 'js/background.js');
let lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);

// 1) 删除 71-122 区（"// ---------------- 回收站 30 天自动清理（B15）" 到 purgeExpiredTrash 结束的空行）
const a = lines.findIndex((l) => l.startsWith('// ---------------- 回收站 30 天自动清理'));
const b = lines.findIndex((l, i) => i > a && l.trim() === '' && lines[i + 1] && lines[i + 1].startsWith('// ---------------- 遗留'));
if (a < 0 || b < 0) throw new Error('清理块边界没找到');
lines.splice(a, b - a);

// 2) 删除 purgeExpiredTrashThrottled 定义（保留其后的 alarm 接线）
const c = lines.findIndex((l) => l.startsWith('async function purgeExpiredTrashThrottled()'));
const d = lines.findIndex((l, i) => i > c && l.trim() === '}');
if (c < 0 || d < 0) throw new Error('节流块边界没找到');
lines.splice(c, d - c + 1);

// 3) 加 import（放在 common.js 的 import 之后）
const imp = lines.findIndex((l) => l.includes("} from './common.js';"));
if (imp < 0) throw new Error('common import 没找到');
lines.splice(imp + 1, 0, "import { purgeExpiredTrash, purgeExpiredTrashThrottled } from './sw/trash.js';");

fs.writeFileSync(p, lines.join('\n'));
console.log(JSON.stringify({ remaining: lines.length }));
