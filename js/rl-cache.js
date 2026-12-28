// 稍后读阅读全文缓存（阶段 A，2026-11-15）：IndexedDB 原生二进制 + gzip + LRU 字节预算。
// 设计约束（审计 + 调研结论）：
//   · 解析在首次阅读时做一次，缓存净化产物——再打开 0 网络瞬时渲染，断网可读，
//     原站删文/改版不影响已存内容（抓取失败回落陈旧缓存，见 background.reader）
//   · 内容与元数据物理隔离：缓存只进 rlContent 存储，永不进 readlater 数组/同步快照
//   · LRU 字节预算（RLC_BUDGET）：超预算按「最近访问时间最旧」先逐出，防止无限膨胀
//     （chrome.storage.local 无 unlimitedStorage 时 10MB 上限，manifest 已加 unlimitedStorage，
//     预算仍自管——不做配额猜谜）
import { rlContentGet, rlContentPut, rlContentDelete, rlContentGetAll, rlContentClear } from './common.js';

// 缓存字节预算：500 条 × 平均 ~40KB gzip ≈ 20MB，留余量取 24MB
const RLC_BUDGET = 24 * 1024 * 1024;

// gzip 压缩/解压（CompressionStream，Chrome 80+；SW 与页面均可用）
async function gzipStr(s) {
  const cs = new CompressionStream('gzip');
  const buf = await new Response(new Blob([s]).stream().pipeThrough(cs)).arrayBuffer();
  return new Uint8Array(buf);
}
async function gunzipStr(u8) {
  const ds = new DecompressionStream('gzip');
  const buf = await new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer();
  return new TextDecoder().decode(buf);
}

// LRU 索引随内容同库存一条（id='__index'）：{ id, entries: { [itemId]: { bytes, ts, url } } }
// 与内容记录同事务不可行（两条记录两个 put 也无需原子——最坏情况索引略偏差，下次 put 修正）
const INDEX_ID = '__index';
async function readIndex() {
  const rec = await rlContentGet(INDEX_ID).catch(() => null);
  return (rec && rec.entries) || {};
}
async function writeIndex(entries) {
  await rlContentPut({ id: INDEX_ID, entries }).catch(() => { /* 索引写失败不影响内容 */ });
}

// 命中：取记录 + 解压 + 刷新访问时间
export async function rlCacheGet(id) {
  if (!id) return null;
  const rec = await rlContentGet(id).catch(() => null);
  if (!rec || !rec.gz) return null;
  const payload = JSON.parse(await gunzipStr(rec.gz));
  // 访问时间刷新（LRU 依据）；失败不影响返回
  readIndex().then((entries) => {
    if (entries[id]) { entries[id].ts = Date.now(); return writeIndex(entries); }
  }).catch(() => {});
  return { url: rec.url, payload };
}

// 写入：gzip + 索引更新 + 预算逐出。缓存写失败静默（阅读主流程不依赖缓存）
export async function rlCachePut(id, url, payload) {
  if (!id || !url || !payload) return;
  const gz = await gzipStr(JSON.stringify(payload));
  const bytes = gz.byteLength;
  if (bytes > RLC_BUDGET * 0.5) return;   // 单条异常巨大（>12MB）不入缓存
  await rlContentPut({ id, url, gz, bytes, ts: Date.now() });
  const entries = await readIndex();
  entries[id] = { bytes, ts: Date.now(), url };
  // LRU 逐出：超预算按 ts 最旧先删（跳过自己）
  let total = Object.values(entries).reduce((a, e) => a + (e.bytes || 0), 0);
  if (total > RLC_BUDGET) {
    const byOld = Object.entries(entries)
      .filter(([k]) => k !== id)
      .sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0));
    for (const [k, e] of byOld) {
      if (total <= RLC_BUDGET) break;
      total -= e.bytes || 0;
      delete entries[k];
      await rlContentDelete(k).catch(() => {});
    }
  }
  await writeIndex(entries);
}

// 条目删除时同步清缓存（background 'readlater.remove' 调用）
export async function rlCacheDrop(id) {
  if (!id) return;
  await rlContentDelete(id).catch(() => {});
  const entries = await readIndex();
  if (entries[id]) { delete entries[id]; await writeIndex(entries).catch(() => {}); }
}

// 覆盖式导入/同步全量替换后清空（孤儿缓存统一清）；其余合并场景保留（命中校验 url 一致才用）
export async function rlCacheClearAll() {
  await rlContentClear().catch(() => {});
  await writeIndex({}).catch(() => {});
}

// 用量统计（阶段 C 设置页展示；Stow 模式 size-capped & clearable 的「visible」半边）
export async function rlCacheStats() {
  const entries = await readIndex();
  let count = 0, bytes = 0;
  for (const [k, e] of Object.entries(entries)) {
    if (k === INDEX_ID) continue;
    count++;
    bytes += e.bytes || 0;
  }
  return { count, bytes, budget: RLC_BUDGET };
}
