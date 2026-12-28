// client-core/url.js：平台无关 URL 工具（零 chrome.* 依赖，扩展 SW 与 background 共用）。
// 与收纳 storeSide/storeCurrentWindow 过滤口径一致：排除浏览器内部页、扩展页、本地文件与脚本/数据协议。
export const isValidUrl = (u) => !!u && !/^(about|chrome|chrome-extension|edge|file|wss|ws|javascript|data):/i.test(u);
