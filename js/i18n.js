// Moox 多语言（R24/R25，暂时只中/英）：字典 + t() 插值 + 语言读取/切换/跟随
// 取词顺序：sessionStorage 缓存（同步）→ 本模块顶层 await 读 chrome.storage 权威值校正。
// 因为所有页面文案都在模块求值之后才渲染，权威语言在首帧渲染前必然就绪，零闪烁。
// 切换语言 = 写设置 + 写缓存 + 整页刷新；其他 Moox 页通过 storage.onChanged 跟随刷新。
// SW 侧（右键菜单）不 import 本模块，background.js 内置同义 map 读 settings.mxLang。
import { saveSettings } from './common.js';

import { ZH } from './i18n/zh.js';
import { EN } from './i18n/en.js';

// 两语言字典分文件维护（A-04）；此处只做聚合与取词。
const STRINGS = { zh: ZH, en: EN };

const LANGS = ['zh', 'en'];

let lang = 'zh';
try { lang = LANGS.includes(sessionStorage.getItem('mxLangCache')) ? sessionStorage.getItem('mxLangCache') : 'zh'; } catch { /* 忽略 */ }

// 权威值校正：渲染开始前完成（本模块被 ui.js 顶层导入，页面 JS 均在其求值后才运行）
try {
  const { settings } = await chrome.storage.local.get({ settings: {} });
  const l = LANGS.includes(settings.mxLang) ? settings.mxLang : 'zh';
  lang = l;
  try { sessionStorage.setItem('mxLangCache', l); } catch { /* 忽略 */ }
} catch { /* 非扩展环境（直开页面）用缓存值 */ }

export const getLang = () => lang;

// 取词 + 插值：当前语言 → 中文兜底 → 键名；{0}/{1}… 依次替换为附加参数
export const t = (key, ...args) => {
  const s = STRINGS[lang]?.[key] ?? STRINGS.zh[key] ?? key;
  return args.length ? s.replace(/\{(\d+)\}/g, (m, i) => (args[+i] ?? m)) : s;
};

// 切换语言：写缓存（下次首帧前生效）+ 写设置 + 本页刷新
export async function setLang(next) {
  if (!LANGS.includes(next)) next = 'zh';
  lang = next; // 先更新自身，避免下方 storage.onChanged 把本页也触发一次重复刷新
  try { sessionStorage.setItem('mxLangCache', next); } catch { /* 忽略 */ }
  try { await saveSettings({ mxLang: next }); } catch { /* 忽略 */ }
  location.reload();
}

// 其他 Moox 页切换语言时，本页跟随刷新（只在值真正变化时触发，
// 日常任意设置保存都会写 settings 对象，不能见 changes.settings 就刷）
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const prev = (changes.settings.oldValue || {}).mxLang;
    const next = (changes.settings.newValue || {}).mxLang;
    if (LANGS.includes(next) && next !== prev && next !== lang) location.reload();
  });
} catch { /* 忽略 */ }
