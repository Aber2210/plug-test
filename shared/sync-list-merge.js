// 共享纯模块：清单修改版本与 LWW + 删除墓碑合并（A-106 / A-110 / RED-04）。
// 字段契约（两端唯一语义）：
//   - time      ：清单卡片展示/创建日期语义，不因改名、星标、归档、标签增删等修改而改写。
//   - updatedAt ：唯一 LWW 修改版本字段。本地用户真实编辑发生时写入当前时间 now。
//                 存量老数据缺 updatedAt 时读取回退 l.time（listVer），禁止用 Date.now() 盲目回填
//                 以免本地陈旧老数据压过云端新数据。
// 本文件不依赖 DOM / chrome.* / IndexedDB，可在扩展、Web 与 Node 测试中直接运行。
// 本文件为唯一源，由 tools/sync-tokens.mjs 分发到 server/src/web/shared/sync-list-merge.js。

export const TOMB_SKEW_MS = 5 * 60 * 1000;
export const TOMB_GC_MS = 90 * 86400000;

export function listVer(l) {
  if (!l || typeof l !== 'object') return 0;
  const v = Number(l.updatedAt || l.time || 0);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

// 只更新 LWW 版本字段 updatedAt，保留 time 展示日期不变；返回原对象引用便于链式写库。
export function touchList(l, now = Date.now()) {
  if (l && typeof l === 'object') l.updatedAt = now;
  return l;
}

// 改名只更新标题与 updatedAt，不动 time（卡片日期保持原语义）。
export function renameListFields(l, title, now = Date.now()) {
  if (l && typeof l === 'object') {
    l.title = title;
    l.updatedAt = now;
  }
  return l;
}

// 远端/共享墓碑清洗：有限正数且不超过上界 maxT（now 与 exportedAt 较小者 + 5min 容差）。
export function sanitizeTombs(raw, maxT) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || (Number.isFinite(maxT) && v > maxT)) continue;
    out[k] = v;
  }
  return out;
}

// 合并两侧墓碑（同 id 取较大值），按 90 天窗口 GC；返回全新对象不改动入参。
export function mergeTombMaps(localTombs, remoteTombs, { now = Date.now(), exportedAt = 0 } = {}) {
  const n = Number(now) || Date.now();
  const exp = Number(exportedAt) || 0;
  const maxT = Math.min(n, exp || n) + TOMB_SKEW_MS;
  // 本地墓碑只按本机 now 上界清洗：远端 exportedAt 偏旧绝不能洗掉本机刚写的删除墓碑（否则回写后清单复活）
  const l = sanitizeTombs(localTombs, n + TOMB_SKEW_MS);
  const r = sanitizeTombs(remoteTombs, maxT);
  const out = {};
  const cutoff = n - TOMB_GC_MS;
  for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
    const t = Math.max(l[k] || 0, r[k] || 0);
    if (t >= cutoff) out[k] = t;
  }
  return out;
}

function dedupById(arr) {
  const map = new Map();
  for (const item of (Array.isArray(arr) ? arr : [])) {
    if (!item || typeof item !== 'object' || item._id === undefined || item._id === null) continue;
    const key = String(item._id);
    const prev = map.get(key);
    if (!prev || listVer(item) > listVer(prev)) map.set(key, item); // 同版本保留先出现者
  }
  return map;
}

/**
 * 纯函数清单集合合并：LWW（listVer = updatedAt || time）+ 墓碑抑制。
 * 规则：
 *   - 墓碑抑制条件统一为 tombTime > listVer(item)（严格大于）：本地撤销/还原或覆盖导入把
 *     updatedAt 刷新为 now 后，旧墓碑（含同一毫秒或更早写入的墓碑）不会把新内容误杀。
 *   - 本地与远端候选均未被墓碑抑制时，listVer 大者胜；version 相等时本地已有项优先（确定性平局规则）。
 *   - 本地墓碑按本机 now+容差上界校验、远端墓碑按 min(now, exportedAt)+容差上界校验后按 max 合并并做 90 天 GC，只跑一轮。
 *
 * @param {Array} localLists
 * @param {Array} remoteLists
 * @param {Object} localTombstones
 * @param {Object} remoteTombstones 远端快照 settings.mxListTombstones（可选）
 * @param {Object|number} options { now, exportedAt }（兼容直接传 now 数值）
 * @returns {{ lists: Array, tombstones: Object, toPut: Array, toDelete: Array }}
 *   lists     合并后应存在的完整清单集合（保留 _id 原始类型；本地存活顺序在前、远端独有追加在后）
 *   tombstones 合并后应持久化的墓碑表
 *   toPut     远端胜出或远端独有、需要写入本地库的清单
 *   toDelete  被墓碑抑制且无胜出远端的本地 _id 列表（需从本地库删除）
 */
export function mergeListSets(localLists, remoteLists, localTombstones = {}, remoteTombstones = {}, options = {}) {
  const opts = typeof options === 'number' ? { now: options } : (options || {});
  const now = Number(opts.now) || Date.now();
  const tombstones = mergeTombMaps(localTombstones, remoteTombstones, { now, exportedAt: opts.exportedAt });
  const lMap = dedupById(localLists);
  const rMap = dedupById(remoteLists);
  const keys = [];
  const seenKey = new Set();
  for (const k of [...lMap.keys(), ...rMap.keys()]) {
    if (!seenKey.has(k)) { seenKey.add(k); keys.push(k); }
  }
  const lists = [];
  const toPut = [];
  const toDelete = [];
  for (const key of keys) {
    const ll = lMap.get(key);
    const rl = rMap.get(key);
    const t = tombstones[key] || 0;
    const localOk = !!ll && !(t > listVer(ll));
    const remoteOk = !!rl && !(t > listVer(rl));
    let winner = null;
    if (localOk && remoteOk) winner = listVer(rl) > listVer(ll) ? rl : ll;
    else if (localOk) winner = ll;
    else if (remoteOk) winner = rl;
    if (winner) lists.push(winner);
    // 远端胜出但 _id 键类型与本地不同（如 '123' 与 123）时也需先删本地旧键，防双键并存
    if (ll && (!winner || (winner === rl && ll._id !== rl._id))) toDelete.push(ll._id);
    if (winner && winner === rl) toPut.push(rl);
  }
  return { lists, tombstones, toPut, toDelete };
}

export function rlVer(x) {
  if (!x || typeof x !== 'object') return 0;
  const v = Number(x.updatedAt || x.addedAt || 0);
  return Number.isFinite(v) ? v : 0;
}

/**
 * 稍后读纯函数合并（扩展 js/sync.js 与 Web app.js 共用单源）：
 * - rlVer = updatedAt || addedAt || 0；同 id 版本大者胜，平局保留本地项。
 * - 墓碑抑制 t >= rlVer(item)，本地与远端合并后的存活集合内不再复活；90 天 GC 与未来上界清洗由 mergeTombMaps 统一完成。
 * - 端差异通过 options.validateUrl(item) 注入（默认仅放行 http(s) URL 的非空 id 条目）；
 *   options.sortByVersion 默认 true（扩展按 rlVer 倒序持久化；Web 若需保留插入序可显式传 false）。
 *
 * @returns {{ items: Array, tombstones: Object, changed: number, deletedLocal: number, remoteUpdated: number }}
 */
export function mergeReadLaterSets(localItems = [], remoteItems = [], localTombstones = {}, remoteTombstones = {}, options = {}) {
  const opts = options || {};
  const now = Number(opts.now) || Date.now();
  const exportedAt = Number(opts.exportedAt) || 0;
  const validateUrl = typeof opts.validateUrl === 'function'
    ? opts.validateUrl
    : (x) => !!(x && x.id && x.url && /^https?:/i.test(x.url));
  const tombstones = mergeTombMaps(localTombstones, remoteTombstones, { now, exportedAt });
  const map = new Map();
  for (const x of (Array.isArray(localItems) ? localItems : [])) {
    if (x && typeof x === 'object' && x.id !== undefined && x.id !== null) map.set(String(x.id), x);
  }
  let deletedLocal = 0;
  for (const [id, t] of Object.entries(tombstones)) {
    const l = map.get(id);
    if (l && t >= rlVer(l)) { map.delete(id); deletedLocal++; }
  }
  let remoteUpdated = 0;
  for (const r of (Array.isArray(remoteItems) ? remoteItems : [])) {
    if (!validateUrl(r)) continue;
    const key = String(r.id);
    const t = tombstones[key];
    if (typeof t === 'number' && t >= rlVer(r) && !map.has(key)) continue;
    const l = map.get(key);
    if (!l || rlVer(r) > rlVer(l)) { map.set(key, r); remoteUpdated++; }
  }
  let items = Array.from(map.values());
  if (opts.sortByVersion !== false) items = items.sort((a, b) => rlVer(b) - rlVer(a));
  return { items, tombstones, changed: deletedLocal + remoteUpdated, deletedLocal, remoteUpdated };
}
