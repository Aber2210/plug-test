// 同步引擎：快照导出 / 合并；WebDAV 通道 + 账号服务器通道
import { dbGetAll, dbPut, dbPutMany, dbDeleteMany, getReadLater, setReadLater, getRlTombstones, RL_TOMBSTONE_KEY,
         getSettings, saveSettings, storageGet, storageSet, now, httpFetch, httpErr, withRlLock, errMsg,
         planErrorFromRes } from './common.js';
import { requireSession } from './auth.js';
import { withListTombstones } from './sw/trash.js';

// 共享纯模块（A-106 单一源）。正式扩展运行始终命中 ../shared/sync-list-merge.js；
// tests/client/assertions.mjs 的裁剪临时站点只复制 js/*.js 与 client-core/、不复制 /shared/，
// 该沙箱内动态 import 404 时回退到同算法内置实现（探针对两路径做差分一致性断言）。
const FALLBACK_LIST_MERGE = (() => {
  const lv = (l) => { const v = Number(l && (l.updatedAt || l.time || 0)); return Number.isFinite(v) && v > 0 ? v : 0; };
  const clean = (raw, maxT) => {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= maxT) out[k] = v;
    }
    return out;
  };
  const dedup = (arr) => {
    const m = new Map();
    for (const x of (Array.isArray(arr) ? arr : [])) {
      if (!x || typeof x !== 'object' || x._id === undefined || x._id === null) continue;
      const k = String(x._id), p = m.get(k);
      if (!p || lv(x) > lv(p)) m.set(k, x);
    }
    return m;
  };
  return {
    mergeListSets(localLists, remoteLists, localTombstones = {}, remoteTombstones = {}, options = {}) {
      const opts = typeof options === 'number' ? { now: options } : (options || {});
      const n = Number(opts.now) || Date.now(), exp = Number(opts.exportedAt) || 0;
      const maxT = Math.min(n, exp || n) + 300000, cut = n - 90 * 86400000;
      const lt = clean(localTombstones, n + 300000), rt = clean(remoteTombstones, maxT), tombstones = {};
      for (const k of new Set([...Object.keys(lt), ...Object.keys(rt)])) {
        const t = Math.max(lt[k] || 0, rt[k] || 0);
        if (t >= cut) tombstones[k] = t;
      }
      const lm = dedup(localLists), rm = dedup(remoteLists), lists = [], toPut = [], toDelete = [];
      const keys = [...new Set([...lm.keys(), ...rm.keys()])];
      for (const k of keys) {
        const ll = lm.get(k), rl = rm.get(k), t = tombstones[k] || 0;
        const lok = !!ll && !(t > lv(ll)), rok = !!rl && !(t > lv(rl));
        let w = null;
        if (lok && rok) w = lv(rl) > lv(ll) ? rl : ll;
        else if (lok) w = ll; else if (rok) w = rl;
        if (w) lists.push(w);
        if (ll && (!w || (w === rl && ll._id !== rl._id))) toDelete.push(ll._id);
        if (w && w === rl) toPut.push(rl);
      }
      return { lists, tombstones, toPut, toDelete };
    },
  };
})();
let _listMergeModP = null;
function getListMerge() {
  if (!_listMergeModP) _listMergeModP = import('../shared/sync-list-merge.js').catch(() => FALLBACK_LIST_MERGE);
  return _listMergeModP;
}

// batch-06 C1：格式标识 keptab-sync/1 → moox-sync/1（服务端双格式兼容读）；
// 写入新标识，读取兼容旧标识（既有云快照/WebDAV 备份文件仍为旧标识）。
const SYNC_FORMAT = 'moox-sync/1';
const SYNC_FORMAT_LEGACY = 'keptab-sync/1';

// batch-07 F-02：远端墓碑时间戳必须有上界。旧实现只校验 typeof==='number'，
// 一份 t=9e15 的快照会按 t>=time 删光本机全部条目，且 GC 判 t<cutoff 对未来值恒假
// → 墓碑永不清理、并随下一次推送扩散到所有设备（不可恢复）。
// 上界取本机 now 与快照 exportedAt 的较小者 + 容差：远端无法用未来时间戳扩大删除权。
const TOMB_SKEW_MS = 5 * 60000;
const tombMax = (remote) => {
  const exported = Number(remote && remote.exportedAt) || 0;
  return Math.min(Date.now(), exported || Date.now()) + TOMB_SKEW_MS;
};
const sanitizeTombs = (raw, maxT) => {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, t] of Object.entries(raw)) {
    if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > maxT) continue;
    out[id] = t;
  }
  return out;
};

// ---------- 快照 ----------
export async function exportSnapshot() {
  const [lists, readlater, settings, tombStore, rlTombs] = await Promise.all([
    dbGetAll(), getReadLater(), getSettings(), storageGet({ mxListTombstones: {} }), getRlTombstones(),
  ]);
  // 同步元数据不进快照：WebDAV 回灌会用 A 设备的 lastSyncVersion 覆盖 B 设备的
  // 账号通道乐观锁基准，引发多余的 409-自愈循环（审查汇总 D4）。updatedAt 保留——它是
  // mergeSnapshot 判断「远端设置更新」的依据。
  const { lastSyncTime, lastSyncChannel, lastSyncVersion, _undecrypted, ...settingsClean } = settings;
  return {
    format: SYNC_FORMAT,
    exportedAt: now(),
    lists: lists || [],
    readlater: readlater || [],
    // 删除墓碑必须随快照传播：否则设备 B 的删除对设备 A 不可见，
    // 且 A 的下一次推送会把已删除的清单"复活"回云端（v4.11.0 实测）。
    settings: Object.assign({}, settingsClean, {
      // 凭据一律打码：WebDAV 服务器/账号库被拖库即泄漏用户全部 LLM API Key（审查汇总 SEC-2）
      aiApiKey: settings.aiApiKey ? '***' : '',
      webdavPassword: settings.webdavPassword ? '***' : '',
      notionToken: settings.notionToken ? '***' : '',
      aiProviderList: (settings.aiProviderList || []).map((p) =>
        Object.assign({}, p, { apiKey: p && p.apiKey ? '***' : '' })),
      aiMcpServers: (settings.aiMcpServers || []).map((m) =>
        Object.assign({}, m, { token: m && m.token ? '***' : '' })),
      mxListTombstones: tombStore.mxListTombstones || {},
      [RL_TOMBSTONE_KEY]: rlTombs,
    }),
  };
}

// 合并策略：lists 按 id 取 updatedAt||time 新者（改名/星标只写 updatedAt，不再动创建时间）；readlater 按 id 取 updatedAt 新者（旧记录缺省回落 addedAt）；
// settings 按 updatedAt 新者整体合并，但服务地址类键禁止被远端覆盖、凭据打码值不落本地
export async function mergeSnapshot(remote) {
  if (!remote || (remote.format !== SYNC_FORMAT && remote.format !== SYNC_FORMAT_LEGACY)) throw new Error(errMsg('err.sync.badFormat'));
  const remoteLists = (remote.lists || []).filter((x) => x && x._id !== undefined && x._id !== null);
  // URL 协议白名单与导入管道（options.js）一致（安全审查 P2）：javascript:/data: 等不入库
  const remoteRL = (remote.readlater || []).filter((x) => x && x.id && x.url && /^https?:/i.test(x.url));
  // A-106：清单域统一走共享纯函数 mergeListSets（listVer = updatedAt || time 唯一 LWW 键；
  // 墓碑时间 > listVer 才抑制；未来上界 + 90d GC 一轮完成），不再本地 time/远端 updatedAt 双轨比较。
  // 墓碑读-改-写放进 withListTombstones 串行队列，避免与后台覆盖导入/回收站清理并发覆盖。
  const { mergeListSets } = await getListMerge();
  let changedLists = 0;
  try {
    changedLists = await withListTombstones(async () => {
      // 锁内读本地快照 → 计算 LWW/墓碑 → 写墓碑与清单 IDB，避免与覆盖导入并发时用旧快照回写
      const curLocalLists = await dbGetAll();
      let localTombs = {};
      try { ({ mxListTombstones: localTombs = {} } = await storageGet({ mxListTombstones: {} })); } catch { /* 忽略 */ }
      const res = mergeListSets(curLocalLists, remoteLists, localTombs,
        ((remote.settings || {}).mxListTombstones), { now: now(), exportedAt: remote.exportedAt });
      if (res.toDelete.length) await dbDeleteMany(res.toDelete);
      if (res.toPut.length) await dbPutMany(res.toPut);
      try { await storageSet({ mxListTombstones: res.tombstones }); } catch { /* 忽略 */ }
      return res.toDelete.length + res.toPut.length;
    });
  } catch (e) {
    changedLists = 0;
  }
  // ---- 稍后读域（审查汇总 P0-2）----
  // 整段读-改-写进 withRlLock：与 SW 侧 markRead/add 等并发时不再互相整包覆盖（P1-4）
  const changedRL = await withRlLock(async () => {
  // 合并键 updatedAt（旧记录缺省回落 addedAt）：此前只按 addedAt 比较，而 addedAt 创建后
  // 永不变化，已读/备注/标签/AI 摘要的跨设备编辑永远合并不进来。
  const rlVer = (x) => x.updatedAt || x.addedAt || 0;
  const localRL = await getReadLater();
  const rlMap = new Map(localRL.map((x) => [String(x.id), x]));
  // 稍后读删除墓碑（与清单域同构，随快照 settings 传播）：本机删除过的条目不复活
  let rlTombs = await getRlTombstones();
  // batch-07 F-02：稍后读域同构，同一上界
  const remoteRlTombs = sanitizeTombs(((remote.settings || {})[RL_TOMBSTONE_KEY]), tombMax(remote));
  let rlTombsMerged = false;
  for (const [id, t] of Object.entries(remoteRlTombs)) {
    if (!rlTombs[id] || t > rlTombs[id]) { rlTombs[id] = t; rlTombsMerged = true; }
  }
  let deletedRlByRemote = 0;
  for (const [id, t] of Object.entries(rlTombs)) {
    const l = rlMap.get(id);
    if (l && t >= rlVer(l)) { rlMap.delete(id); deletedRlByRemote++; }
  }
  const filteredRemoteRL = remoteRL.filter((r) => {
    const t = rlTombs[String(r.id)];
    return !(typeof t === 'number' && t >= rlVer(r) && !rlMap.has(String(r.id)));
  });
  let changed = deletedRlByRemote;
  for (const r of filteredRemoteRL) {
    const key = String(r.id);
    const l = rlMap.get(key);
    if (!l || rlVer(r) > rlVer(l)) { rlMap.set(key, r); changed++; }
    else rlMap.set(key, l);
  }
  // 墓碑 GC：90 天前的墓碑不再参与合并（对应删除早已传播到所有设备），防止无限增长
  const gcCutoff = now() - 90 * 86400000;
  const gcBefore = Object.keys(rlTombs).length;
  for (const [id, t] of Object.entries(rlTombs)) {
    if (t < gcCutoff) delete rlTombs[id];
  }
  if (rlTombsMerged || deletedRlByRemote || Object.keys(rlTombs).length !== gcBefore) {
    try { await storageSet({ [RL_TOMBSTONE_KEY]: rlTombs }); } catch { /* 忽略 */ }
  }
  await setReadLater(Array.from(rlMap.values()).sort((a, b) => rlVer(b) - rlVer(a)));
  return changed;
  });

  // ---- settings 合并（审查汇总 SEC-3；batch-07 F-03 改逐键）----
  const localSettings = await getSettings();
  let settingsFromRemote = false;
  const rs = remote.settings || {};
  {
    // 服务地址类键禁止被远端覆盖：恶意/陈旧快照改掉 aiBaseUrl / accountServer，
    // 用户下一次 AI 对话或同步就会把凭据发给攻击者。跨设备配置请在本机重新填写。
    // aiProviderActive 同理（安全审查 P1-1）：远端改 id 即可让请求切到被改了地址的 Provider
    const PROTECTED = ['accountServer', 'webdavUrl', 'webdavUser', 'webdavPath', 'aiBaseUrl', 'aiProviderActive',
      'updatedAt', 'lastSyncTime', 'lastSyncChannel', 'lastSyncVersion',
      'mxListTombstones', RL_TOMBSTONE_KEY, 'settingsKeyAt', '_undecrypted', 'credTombstones'];
    // 逐键时间：远端有 settingsKeyAt 则按 key 比较；老快照/老客户端没有该字段时
    // 退回"整包 updatedAt"的旧语义，避免升级后两边永不收敛。
    const remoteKeyAt = (rs.settingsKeyAt && typeof rs.settingsKeyAt === 'object') ? rs.settingsKeyAt : null;
    const localKeyAt = (localSettings.settingsKeyAt && typeof localSettings.settingsKeyAt === 'object')
      ? localSettings.settingsKeyAt : {};
    const stamp = (map, k) => (map && typeof map[k] === 'number' ? map[k] : null);
    const patch = {};
    for (const [k, v] of Object.entries(rs)) {
      if (PROTECTED.includes(k)) continue;
      let rt, lt;
      if (remoteKeyAt) {
        // 缺键 ≠ 整包时间：缺键表示"该端从未改过这个键"。
        // batch-07 CT-IND N-01：原先缺键回落 localSettings.updatedAt，而 saveSettings 每次
        // 同步都会把 updatedAt 抬到"刚刚"，导致本机没改过的键永远压过远端（远端改动永不生效）；
        // 反向则让对端整包时间戳压过本机刚打戳的改动（回滚用户设置）。
        // 四情形：双方有戳比戳；单边有戳的判给有戳那侧；双方无戳才回落整包（保证老数据收敛）。
        const rStamp = stamp(remoteKeyAt, k);
        const lStamp = stamp(localKeyAt, k);
        if (rStamp !== null && lStamp !== null) { rt = rStamp; lt = lStamp; }
        else if (rStamp !== null) { rt = rStamp; lt = 0; }
        else if (lStamp !== null) { rt = 0; lt = lStamp; }
        else { rt = rs.updatedAt || 0; lt = localSettings.updatedAt || 0; }
      } else {
        rt = rs.updatedAt || 0;
        lt = localSettings.updatedAt || 0;
      }
      // 只采纳远端更新的键；本地时间戳由 saveSettings 统一以本机时钟重打
      // （不采纳远端时间戳：否则恶意快照可用未来时间把某个键永久钉死）
      if (rt > lt) patch[k] = v;
    }
    if (Object.keys(patch).length) {
      if ('aiApiKey' in patch) patch.aiApiKey = patch.aiApiKey === '***' ? localSettings.aiApiKey : patch.aiApiKey;
      if ('webdavPassword' in patch) patch.webdavPassword = patch.webdavPassword === '***' ? localSettings.webdavPassword : patch.webdavPassword;
      if ('notionToken' in patch) patch.notionToken = patch.notionToken === '***' ? localSettings.notionToken : patch.notionToken;
      // N-04：凭据列表的逐条墓碑。远端墓碑按本机时钟钳制（与 sanitizeTombs 同口径），
      // 两侧取较大值；有墓碑的 id 在两个方向都不再参与合并。
      const CRED_LISTS = ['aiProviderList', 'aiMcpServers'];
      const mergedCredT = {};
      {
        const localT = (localSettings.credTombstones && typeof localSettings.credTombstones === 'object') ? localSettings.credTombstones : {};
        const remoteT = (rs.credTombstones && typeof rs.credTombstones === 'object') ? rs.credTombstones : {};
        const maxT = Date.now() + 300000;
        for (const key of CRED_LISTS) {
          const m = Object.assign({}, localT[key] || {});
          for (const [id, v] of Object.entries(remoteT[key] || {})) {
            if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > maxT) continue;
            m[id] = Math.max(m[id] || 0, v);
          }
          mergedCredT[key] = m;
        }
        if (Object.keys(mergedCredT.aiProviderList).length || Object.keys(mergedCredT.aiMcpServers).length) {
          patch.credTombstones = mergedCredT;
        }
      }
      if (Array.isArray(patch.aiProviderList)) patch.aiProviderList = mergeCredList(patch.aiProviderList, localSettings.aiProviderList, 'apiKey', 'baseUrl', mergedCredT.aiProviderList);
      if (Array.isArray(patch.aiMcpServers)) patch.aiMcpServers = mergeCredList(patch.aiMcpServers, localSettings.aiMcpServers, 'token', 'url', mergedCredT.aiMcpServers);
      await saveSettings(patch);
      settingsFromRemote = true;
    }
  }
  return { changedLists, changedRL, settingsFromRemote };
}

// 凭据列表合并（Provider[].apiKey / MCP[].token）：远端打码值 '***' 不能覆盖本地真实凭据；
// 本地不存在的条目若凭据被打码，置空（用户在本机重新填写），绝不让 '***' 字面值成为可用凭据。
// 服务地址（baseUrl/url）对本地已存在的条目同样禁止远端改写（安全审查 P1-1）：
// 恶意快照「改地址 + 凭据给 '***'」的组合会让本地真实 Key 以 Bearer 头发往攻击者域名。
// batch-07 F-12：远端列表较新时，只按 id 覆盖同名条目，**保留本地独有条目**——旧实现
// 直接返回远端列表，本地刚添加、尚未上云的 Provider/MCP 会连同其 apiKey 一起消失。
// 代价：Provider 的删除没有墓碑，删除后可能被旧设备的下一次合并带回（已知限制，见 backlog）。
const mergeCredList = (remoteList, localList, credField, addrField, tomb) => {
  const dead = (x) => !!(x && tomb && tomb[String(x.id)]);
  const localById = new Map((localList || []).map((x) => [x && String(x.id), x]));
  const merged = remoteList.filter((r) => !dead(r)).map((r) => {
    if (!r || typeof r !== 'object') return r;
    const l = localById.get(String(r.id));
    const cred = r[credField] === '***' ? ((l && l[credField]) || '') : r[credField];
    const out = Object.assign({}, l || {}, r, { [credField]: cred });
    if (addrField && l && l[addrField]) out[addrField] = l[addrField];
    return out;
  });
  const seen = new Set(merged.map((x) => (x && x.id !== undefined ? String(x.id) : '')));
  for (const l of (localList || [])) {
    if (!l || typeof l !== 'object') continue;
    if (seen.has(String(l.id))) continue;
    if (dead(l)) continue;   // 有墓碑：这是已删除的条目，不再复活
    merged.push(l);   // 本地独有条目且无墓碑：远端没有 ≠ 远端删除
  }
  return merged;
};

// ---------- WebDAV ----------
function davAuth(user, password) {
  return { Authorization: 'Basic ' + btoa(`${user}:${password}`) };
}
function davBase(url) {
  const u = new URL(url);
  return { origin: u.origin, path: u.pathname.replace(/[^/]*$/, '') };
}

async function davMkcolDeep(origin, dirPath, headers) {
  const parts = dirPath.split('/').filter(Boolean);
  let cur = '';
  for (const p of parts) {
    cur += '/' + p;
    await fetch(origin + cur, { method: 'MKCOL', headers }).catch(() => {});
  }
}

export async function webdavPush() {
  const s = await getSettings();
  if (!s.webdavUrl) throw new Error(errMsg('err.sync.noDav'));
  const headers = davAuth(s.webdavUser, s.webdavPassword);
  const snapshot = await exportSnapshot();
  const { origin, path } = davBase(s.webdavUrl);
  if (path && path !== '/') await davMkcolDeep(origin, path, headers);
  // 并发保护（审查汇总 I7）：PUT 前读云端 ETag 带 If-Match——两台设备同时 push 时
  // 后者不再静默整体覆盖前者。服务器不支持 ETag（无响应头）时退化为无条件 PUT。
  let ifMatch = '';
  try {
    const pre = await httpFetch(s.webdavUrl, { method: 'HEAD', headers, timeoutMs: 20000 });
    if (pre.ok) ifMatch = pre.headers.get('etag') || '';
  } catch { /* 探测失败不阻塞推送（保持旧语义） */ }
  const res = await httpFetch(s.webdavUrl, {
    method: 'PUT',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers, ifMatch ? { 'If-Match': ifMatch } : {}),
    body: JSON.stringify(snapshot),   // 不带缩进：整包体积 -30~50%（审查汇总 SYNC-2）
  });
  if (res.status === 412) throw httpErr(412, errMsg('err.sync.davStale'));
  if (!res.ok) throw httpErr(res.status, errMsg('err.sync.davUpFail', res.status));
  await saveSettings({ lastSyncTime: now(), lastSyncChannel: 'webdav' });
  return { pushed: true, at: now() };
}

export async function webdavPull() {
  const s = await getSettings();
  if (!s.webdavUrl) throw new Error(errMsg('err.sync.noDav'));
  const headers = davAuth(s.webdavUser, s.webdavPassword);
  const res = await httpFetch(s.webdavUrl, { headers });
  if (res.status === 404) throw httpErr(404, errMsg('err.sync.davNone'));
  if (!res.ok) throw httpErr(res.status, errMsg('err.sync.davDownFail', res.status));
  if (!res.json || typeof res.json !== 'object') throw httpErr(res.status, errMsg('err.sync.davBadJson'));
  const merged = await mergeSnapshot(res.json);
  await saveSettings({ lastSyncTime: now(), lastSyncChannel: 'webdav' });
  return merged;
}

export async function webdavSync() {
  // 双向：先拉取合并，再推送合并后的最新快照。
  // 412 = 别的设备在我们 push 前抢先更新：重拉合并后再推一次（有限重试防活锁）。
  let pulled = { changedLists: 0, changedRL: 0, settingsFromRemote: false };
  try { pulled = await webdavPull(); } catch (e) {
    if (e.kind !== 'notfound') throw e;
  }
  let pushed;
  try { pushed = await webdavPush(); }
  catch (e) {
    if (e.status !== 412) throw e;
    pulled = await webdavPull();
    pushed = await webdavPush();
  }
  return { pulled, pushed };
}

// ---------- 账号服务器同步（v5：通道迁至 /api/v2/sync，契约字段保持不变——
// 乐观锁 base_version/409、304 条件拉取、X-Moox-Version 响应头均同 v1，见 00 裁决 #2；
// S1 服务端未实现该域时返回 501/404，此处给出「同步服务暂未开放」的优雅提示） ----------
export async function accountPush() {
  const session = await requireSession();
  const s = await getSettings();
  const accountServer = s.accountServer;
  if (!accountServer) throw new Error(errMsg('err.sync.noServer'));
  // 乐观锁：带上本机记录的云端版本；另一台设备抢先推送时服务端拒绝（409），
  // 提示先拉取合并，避免静默覆盖别处的更新。从未同步过（version 0）则无条件首推。
  const base = (s.lastSyncVersion || 0);
  const url = accountServer.replace(/\/$/, '') + '/api/v2/sync' + (base ? `?base_version=${encodeURIComponent(base)}` : '');
  const snapshot = await exportSnapshot();
  const res = await httpFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: JSON.stringify(snapshot),
  });
  if (res.status === 409) {
    const j = res.json || {};
    throw httpErr(409, (j.error && j.error.message) || j.errmsg || errMsg('err.sync.stale'));
  }
  // 权益执行点（CONTRACT §11.2）：403 SYNC_NOT_IN_PLAN / 413 CAPACITY_EXCEEDED（含 used/limit）
  // → planErrorFromRes 归一（口径化文案 + mxCode），页面据此走状态行/去升级分支
  const gate = planErrorFromRes(res);
  if (gate) throw gate;
  if (res.status === 501) throw httpErr(501, errMsg('err.sync.notOpen'));
  if (!res.ok) throw httpErr(res.status, errMsg('err.sync.cloudUpFail', res.status));
  const j = res.json || {};
  await saveSettings({ lastSyncTime: now(), lastSyncChannel: 'account', lastSyncVersion: j.version || base });
  return { pushed: true, at: now(), version: j.version };
}

export async function accountPull() {
  const session = await requireSession();
  const s = await getSettings();
  const accountServer = s.accountServer;
  if (!accountServer) throw new Error(errMsg('err.sync.noServer'));
  // 无变化跳过：带上本机记录的云端版本，服务端一致时返回 304，省整包下载与合并
  const base = s.lastSyncVersion || 0;
  const res = await httpFetch(accountServer.replace(/\/$/, '') + '/api/v2/sync', {
    headers: { Authorization: `Bearer ${session.token}`,
               ...(base ? { 'If-Moox-Version': String(base) } : {}) },
  });
  if (res.status === 304) {
    await saveSettings({ lastSyncTime: now(), lastSyncChannel: 'account', lastSyncVersion: base });
    return { unchanged: true, cloudVersion: base };
  }
  // 权益执行点：403 SYNC_NOT_IN_PLAN（GET /api/v2/sync 同门控，CONTRACT §11.2）
  const gate = planErrorFromRes(res);
  if (gate) throw gate;
  if (res.status === 501) throw httpErr(501, errMsg('err.sync.notOpen'));
  if (res.status === 404) throw httpErr(404, errMsg('err.sync.cloudNone'));
  if (!res.ok) throw httpErr(res.status, errMsg('err.sync.cloudDownFail', res.status));
  if (!res.json || typeof res.json !== 'object') throw httpErr(res.status, errMsg('err.sync.cloudBadJson'));
  const remote = res.json;
  const cloudVersion = parseInt(res.headers.get('X-Moox-Version') || '0', 10) || 0;
  const merged = await mergeSnapshot(remote);
  await saveSettings({ lastSyncTime: now(), lastSyncChannel: 'account', lastSyncVersion: cloudVersion });
  return Object.assign({}, merged, { cloudVersion });
}

export async function accountSync() {
  let pulled = { changedLists: 0, changedRL: 0, settingsFromRemote: false };
  try { pulled = await accountPull(); } catch (e) {
    if (e.kind !== 'notfound') throw e;
  }
  const pushed = await accountPush();
  return { pulled, pushed };
}

// ---------- 自动同步（由 background 定时触发） ----------
// 双通道各自受设置开关控制；账号通道需已登录且配置了服务器。结果按通道返回，
// 由调用方（background alarm）负责把拉取到的变更广播给打开中的页面。
export async function autoSyncIfEnabled() {
  const s = await getSettings();
  const results = {};
  if (s.webdavAutoSync === 'on') {
    try { results.webdav = await webdavSync(); }
    catch (e) { results.webdav = { error: e.message }; }
  }
  if (s.accountAutoSync === 'on') {
    try {
      const session = await requireSession();
      if (!s.accountServer) {
        results.account = { error: errMsg('err.sync.noServer') };
      } else if (session) {
        results.account = await accountSync();
      }
    } catch (e) {
      results.account = e && e.errcode === 401 ? { skipped: '未登录' } : { error: e.message };
    }
  }
  if (!results.webdav && !results.account) return { skipped: true };
  return results;
}
