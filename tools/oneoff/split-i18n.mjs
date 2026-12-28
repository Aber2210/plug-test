// 一次性：把 js/i18n.js 的 STRINGS 拆成 js/i18n/zh.js + en.js（A-04 第一刀）
// 只搬数据，不改键值；i18n.js 保留 t()/getLang()/setLang()。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const src = path.join(ROOT, 'js/i18n.js');
const lines = fs.readFileSync(src, 'utf8').split(/\r?\n/);

const iOpen = lines.findIndex((l) => l.trim() === 'const STRINGS = {');
const iZh = lines.findIndex((l) => l.trim() === 'zh: {');
const iEn = lines.findIndex((l) => l.trim() === 'en: {');
const iEnd = lines.findIndex((l, i) => i > iEn && l.trim() === '};');
if ([iOpen, iZh, iEn, iEnd].some((i) => i < 0)) throw new Error('边界没找到');

// zh 体：iZh+1 .. iEn-1（末行是 "  },"，去掉）
const zhLines = lines.slice(iZh + 1, iEn);
if (zhLines[zhLines.length - 1].trim() !== '},') throw new Error('zh 结尾不是 },');
zhLines.pop();

// en 体：iEn+1 .. iEnd-1（末行同样是 "  },"）
const enLines = lines.slice(iEn + 1, iEnd);
if (enLines[enLines.length - 1].trim() !== '},') throw new Error('en 结尾不是 },');
enLines.pop();

const header = (name) => `// ${name} 字典（由 js/i18n.js 拆出，A-04）。改键时同步另一语言与 js/nav-boot.js 的 nav.* 镜像。\n`;

fs.mkdirSync(path.join(ROOT, 'js/i18n'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'js/i18n/zh.js'), `${header('中文')}export const ZH = {\n${zhLines.join('\n')}\n};\n`);
fs.writeFileSync(path.join(ROOT, 'js/i18n/en.js'), `${header('English')}export const EN = {\n${enLines.join('\n')}\n};\n`);

const head = lines.slice(0, iOpen);
const tail = lines.slice(iEnd + 1);
const mid = [
  "import { ZH } from './i18n/zh.js';",
  "import { EN } from './i18n/en.js';",
  '',
  '// 两语言字典分文件维护（A-04）；此处只做聚合与取词。',
  'const STRINGS = { zh: ZH, en: EN };',
];
fs.writeFileSync(src, [...head, ...mid, ...tail].join('\n'));

console.log(JSON.stringify({ zh: zhLines.length, en: enLines.length, i18n: head.length + mid.length + tail.length }));
