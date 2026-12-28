/**
 * 静态资源部署戳（B42，控制台切语言崩溃根治）：
 * 以 webDir 全部文件的 max-mtime 计算内容戳——任何文件变更/部署都会生成新的
 * URL 命名空间（/web/v-<stamp>/…，onRequest 重写回真实路径），使浏览器侧
 * 历史缓存（含 max-age=NaN 时代永不重验的中毒条目）对新 URL 整体失效。
 * HTML 入口恒 no-cache（每次拿到当前戳）；同名资源在戳内不变可正常协商缓存。
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION } from "../config.js";

export function computeAssetVer(webDir: string): string {
  let maxM = 0;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (st.mtimeMs > maxM) maxM = st.mtimeMs;
    }
  };
  try { walk(webDir); } catch { /* 目录不可读：退化为纯版本号戳 */ }
  return `v-${APP_VERSION.replace(/\./g, "")}-${Math.floor(maxM / 1000).toString(36)}`;
}
