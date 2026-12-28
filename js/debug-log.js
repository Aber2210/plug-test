// batch-05 B1：最小 debug logger（架构勘察 B1——扩展端错误吞咽 ~130 处、无日志体系）。
// 设计：storage 开关（mooxDebugLog，默认 off）+ 级别缓存（off 时零开销同步检查）；
// 无顶层 chrome 依赖（SW 与页面均可加载；chrome 不可用的环境静默降级为 no-op）。
// 用法：import { dbgInit, dbgWarn } from './debug-log.js';
//       dbgInit();
//       dbgWarn('迁移', 'headless 迁移失败', err?.message ?? err);

const KEY = 'mooxDebugLog';
let enabled = null;   // null = 未初始化；布尔 = 缓存开关

function chromeOrNull() {
  try { return (typeof chrome !== 'undefined' && chrome?.storage?.local) ? chrome : null; } catch { return null; }
}

/** 启动时初始化开关（fire-and-forget；不阻塞调用方）。 */
export function dbgInit() {
  const c = chromeOrNull();
  if (!c) { enabled = false; return; }
  try {
    c.storage.local.get(KEY).then((r) => { enabled = Boolean(r && r[KEY]); }).catch(() => { enabled = false; });
  } catch { enabled = false; }
}

function emit(tag, args) {
  if (enabled !== true) return;
  console.warn(`[moox:${tag}]`, ...args);
}

/** warn 级：吞咽点留痕（静默 catch 的最低限度可观测性）。 */
export function dbgWarn(tag, ...args) { emit(tag, args); }
