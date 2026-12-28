// 同步引擎：快照导出 / 合并；WebDAV 通道 + 账号服务器通道
import { dbGetAll, dbPutMany, dbDeleteMany, getReadLater, setReadLater, getRlTombstones, RL_TOMBSTONE_KEY,
         getSettings, saveSettings, storageGet, storageSet, now, httpFetch, httpErr, withRlLock, errMsg,
         planErrorFromRes } from './common.js';
import { requireSession, getSession } from './auth.js';
import { withListTombstones } from './sw/trash.js';
// N-121：共享纯模块唯一静态源，删除本地 FALLBACK_LIST_MERGE 回退副本（tests/client/assertions.mjs 已同步复制 shared/）。
import { mergeListSets, mergeReadLaterSets } from '../shared/sync-list-merge.js';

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
  const [lists, readlater, settings, tombStore, rlTombs, session] = await Promise.all([
    dbGetAll(), getReadLater(), getSettings(), storageGet({ mxListTombstones: {} }), getRlTombstones(),
    getSession().catch(() => null),
  ]);
  // 同步元数据不进快照：WebDAV 回灌会用 A 设备的 lastSyncVersion 覆盖 B 设备的
  // 账号通道乐观锁基准，引发多余的 409-自愈循环（审查汇总 D4）。updatedAt 保留——它是
  // mergeSnapshot 判断「远端设置更新」的依据。
  const { lastSyncTime, lastSyncChannel, lastSyncVersion, _undecrypted, ...settingsClean } = settings;
  return {
    format: SYNC_FORMAT,
    ownerId: sessionUidOf(session) || null,   // N-102：快照归属账号 uid（纯匿名导出为 null；moox-sync/1 向后兼容新增字段）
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
// settings 按 updatedAt 新者整体合并，但服务地址类键禁止被远端覆盖、凭据打码值不落本地。
// N-102：本函数绝不读取 remote.version / remote.ownerId 覆盖本地游标（游标只存 mxAccountSyncCursors[uid]）；
// 导入他人带 ownerId 的快照走普通 mergeSnapshot（LWW 合并为本地数据）时不会继承其版本游标。
// G3 修复：同步合并本地状态快照与切号回滚（用于 mergeSnapshot / replaceLocal 的并发切号守卫）
const _switchErr = () => { const e = new Error('ACCOUNT_SWITCHED'); e.mxAccountSwitch = true; return e; };
async function _captureSyncLocalSnap() {
  const st = await storageGet({ mxListTombstones: {}, mxRlTombstones: {}, mxAccountSyncCursors: {}, mxLocalDataOwner: null, settings: {} });
  const [lists, rl] = await Promise.all([dbGetAll(), getReadLater()]);
  return {
    lists: lists || [], rl: rl || [],
    listTombs: st.mxListTombstones || {}, rlTombs: st.mxRlTombstones || {},
    cursors: st.mxAccountSyncCursors || {}, owner: st.mxLocalDataOwner === undefined ? null : st.mxLocalDataOwner,
    // A-303：mergeSnapshot 内 saveSettings 会写入非保护设置键及 settingsKeyAt/credTombstones/updatedAt。
    // 快照 chrome.storage 原始 settings（含 enc:v1 信封，不取 getSettings 解密明文），回滚时原样写回不破坏加密信封。
    settingsRaw: st.settings && typeof st.settings === 'object' ? st.settings : null,
  };
}
async function _restoreSyncLocalSnap(snap, guard = null) {
  if (!snap) return;
  // A-303：恢复前及每段锁内/写前复核 guard；切号或会话失效后绝不把旧快照盖到新账号/新会话数据上。
  const _rollbackAllowed = async () => {
    if (!guard) return true;
    try { return await _guardCurrent(guard); } catch { return false; }
  };
  if (!(await _rollbackAllowed())) return;
  try {
    await withListTombstones(async () => {
      if (!(await _rollbackAllowed())) return;
      const cur = await dbGetAll();
      if (!(await _rollbackAllowed())) return;
      const ids = (cur || []).map((x) => x && x._id).filter((v) => v !== undefined && v !== null);
      if (ids.length) await dbDeleteMany(ids);
      if (snap.lists.length) await dbPutMany(snap.lists);
      if (!(await _rollbackAllowed())) return;
      await storageSet({ mxListTombstones: snap.listTombs });
    });
  } catch { /* 尽力回滚 */ }
  if (!(await _rollbackAllowed())) return;
  try {
    await withRlLock(async () => {
      if (!(await _rollbackAllowed())) return;
      await storageSet({ readlater: snap.rl, readlaterUpdatedAt: Date.now(), mxRlTombstones: snap.rlTombs });
    });
  } catch { /* 尽力回滚 */ }
  if (!(await _rollbackAllowed())) return;
  try {
    await storageSet({ mxAccountSyncCursors: snap.cursors, mxLocalDataOwner: snap.owner });
  } catch { /* 尽力回滚 */ }
  if (snap.settingsRaw && (await _rollbackAllowed())) {
    try { await storageSet({ settings: snap.settingsRaw }); } catch { /* 尽力回滚 */ }
  }
}

export async function mergeSnapshot(remote, guard = null) {
  if (!remote || (remote.format !== SYNC_FORMAT && remote.format !== SYNC_FORMAT_LEGACY)) throw new Error(errMsg('err.sync.badFormat'));
  const _snapBefore = await _captureSyncLocalSnap();
  const _mustKeep = async () => { if (guard && !(await _guardCurrent(guard))) throw _switchErr(); };
  try {
  const remoteLists = (remote.lists || []).filter((x) => x && x._id !== undefined && x._id !== null);
  // URL 协议白名单与导入管道（options.js）一致（安全审查 P2）：javascript:/data: 等不入库
  const remoteRL = (remote.readlater || []).filter((x) => x && x.id && x.url && /^https?:/i.test(x.url));
  // A-106：清单域统一走共享纯函数 mergeListSets（listVer = updatedAt || time 唯一 LWW 键；
  // 墓碑时间 > listVer 才抑制；未来上界 + 90d GC 一轮完成），不再本地 time/远端 updatedAt 双轨比较。
  // 墓碑读-改-写放进 withListTombstones 串行队列，避免与后台覆盖导入/回收站清理并发覆盖。
  let changedLists = 0;
  await _mustKeep();
  changedLists = await withListTombstones(async () => {
    await _mustKeep();
    const curLocalLists = await dbGetAll();
    let localTombs = {};
    try { ({ mxListTombstones: localTombs = {} } = await storageGet({ mxListTombstones: {} })); } catch { /* 忽略 */ }
    const res = mergeListSets(curLocalLists, remoteLists, localTombs,
      ((remote.settings || {}).mxListTombstones), { now: now(), exportedAt: remote.exportedAt });
    await _mustKeep();
    if (res.toDelete.length) await dbDeleteMany(res.toDelete);
    if (res.toPut.length) await dbPutMany(res.toPut);
    await _mustKeep();
    await storageSet({ mxListTombstones: res.tombstones });
    return res.toDelete.length + res.toPut.length;
  });
  // ---- 稍后读域（审查汇总 P0-2）----
  // 整段读-改-写进 withRlLock：与 SW 侧 markRead/add 等并发时不再互相整包覆盖（P1-4）
  await _mustKeep();
  const changedRL = await withRlLock(async () => {
    await _mustKeep();
    const localRL = await getReadLater();
    const localTombs = await getRlTombstones();
    const res = mergeReadLaterSets(localRL, remoteRL, localTombs,
      ((remote.settings || {})[RL_TOMBSTONE_KEY]), { now: now(), exportedAt: remote.exportedAt });
    await _mustKeep();
    await storageSet({ [RL_TOMBSTONE_KEY]: res.tombstones, readlater: res.items, readlaterUpdatedAt: now() });
    return res.changed;
  });
  await _mustKeep();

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
      await _mustKeep();
      await saveSettings(patch);
      await _mustKeep();
      settingsFromRemote = true;
    }
  }
    await _mustKeep();
    return { changedLists, changedRL, settingsFromRemote };
  } catch (e) {
    // A-303：仅在未传 guard 或 guard 仍有效时回滚；切号导致的 _switchErr / guard 失效不回滚旧快照。
    if (!guard || (await _guardCurrent(guard).catch(() => false))) {
      await _restoreSyncLocalSnap(_snapBefore, guard);
    }
    throw e;
  }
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
    if (addrField && l) out[addrField] = l[addrField] === undefined || l[addrField] === null ? '' : l[addrField];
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
  // RFC 7617 / WebDAV 服务端按 UTF-8 解析凭证；btoa 仅接受 Latin1，须先把 UTF-8 字节转成二进制串。
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { Authorization: 'Basic ' + btoa(binary) };
}
function davBase(url) {
  const u = new URL(url);
  return { origin: u.origin, path: u.pathname.replace(/[^/]*$/, '') };
}

// A-304：MKCOL 走统一 httpFetch（显式 15s 超时，覆盖响应头与响应体阶段），避免裸 fetch 挂起导致 push 永久卡死。
// 2xx（含 200/201/204）或 405（WebDAV 目录已存在）视为该层目录就绪；其余非 2xx 与网络/超时错误告警并抛出中止推送。
async function davMkcolDeep(origin, dirPath, headers) {
  const parts = dirPath.split('/').filter(Boolean);
  let cur = '';
  for (const p of parts) {
    cur += '/' + p;
    let res;
    try {
      res = await httpFetch(origin + cur, { method: 'MKCOL', headers, timeoutMs: 15000 });
    } catch (e) {
      try { console.warn('[mx:sync] WebDAV MKCOL 请求失败（网络/超时），中止推送', cur, e && e.message); } catch { /* 忽略 */ }
      throw e;
    }
    if (res.ok || res.status === 405) continue;
    try { console.warn('[mx:sync] WebDAV MKCOL 返回异常状态码，中止推送', { path: cur, status: res.status }); } catch { /* 忽略 */ }
    throw httpErr(res.status, `WebDAV MKCOL failed: HTTP ${res.status} (${cur})`);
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

// ---------- N-102 账号归属游标与换号防线 ----------
// 顶层键契约（不进 settings，避免随快照合并带走）：
//   mxAccountSyncCursors: { [uid]: number } —— 每账号独立云端版本游标（If-Moox-Version / base_version 唯一来源）
//   mxLocalDataOwner: string | null         —— 当前本机清单/稍后读归属 uid；空串/null = 纯匿名本机数据
const CURSORS_KEY = 'mxAccountSyncCursors';
const OWNER_KEY = 'mxLocalDataOwner';

export function sessionUidOf(session) {
  if (!session || typeof session !== 'object') return '';
  const v = (session.user && session.user.id !== undefined && session.user.id !== null ? session.user.id : undefined)
    ?? session.uid ?? session.userId ?? session.user_id ?? session.id;
  return v !== undefined && v !== null && String(v) !== '' ? String(v) : '';
}
const sessionFastKey = (session) => sessionUidOf(session)
  || (session && session.email ? 'email:' + String(session.email).toLowerCase() : '')
  || (session && session.token ? 'tok:' + String(session.token) : '');

const resolveAccountUid = async (session, accountServer) => {
  const direct = sessionUidOf(session);
  if (direct) return direct;
  // 旧会话记录只存了 email/token 没有 uid：向 /get-session 查一次并把 uid 缓存回 kt_session（不动加密 token）
  try {
    const base = String(accountServer || '').replace(/\/$/, '');
    if (base && session && session.token) {
      const res = await httpFetch(base + '/api/v2/auth/get-session', {
        headers: { Authorization: 'Bearer ' + session.token }, timeoutMs: 8000,
      });
      const uid = res && res.ok && res.json && res.json.user && res.json.user.id;
      if (uid !== undefined && uid !== null && String(uid) !== '') {
        const uidStr = String(uid);
        try {
          const cur = await storageGet({ kt_session: null });
          if (cur.kt_session && cur.kt_session.token) {
            await storageSet({ kt_session: Object.assign({}, cur.kt_session, { uid: uidStr }) });
          }
        } catch { /* 缓存失败不影响本次同步 */ }
        return uidStr;
      }
    }
  } catch { /* get-session 不可达时回落稳定本地标识 */ }
  if (session && session.email) return 'email:' + String(session.email).toLowerCase();
  if (session && session.token) return 'tok:' + String(session.token).slice(-16);
  return '';
};

export async function getAccountCursor(uid) {
  if (!uid) return 0;
  const st = await storageGet({ [CURSORS_KEY]: {} });
  const map = (st[CURSORS_KEY] && typeof st[CURSORS_KEY] === 'object') ? st[CURSORS_KEY] : {};
  const cur = map[uid];
  if (typeof cur === 'number' && Number.isFinite(cur) && cur >= 0) return cur;
  // 首次迁移某 uid 的旧单一 settings.lastSyncVersion：仅当本机数据本来就属于该 uid（mxLocalDataOwner === uid）才继承；
  // 否则初始游标为 0 —— 杜绝把账号 A 的 lastSyncVersion 当作 B 的 base_version / If-Moox-Version。
  const ownerRow = await storageGet({ [OWNER_KEY]: null });
  if (ownerRow[OWNER_KEY] && String(ownerRow[OWNER_KEY]) === String(uid)) {
    const s = await getSettings();
    return Number(s.lastSyncVersion) || 0;
  }
  return 0;
}

const _writeCursorAndState = async (uid, version, extraSettings = {}) => {
  const st = await storageGet({ [CURSORS_KEY]: {} });
  const map = (st[CURSORS_KEY] && typeof st[CURSORS_KEY] === 'object') ? Object.assign({}, st[CURSORS_KEY]) : {};
  map[uid] = Number(version) || 0;
  await storageSet({ [CURSORS_KEY]: map, mxAccountSyncNotice: null });
  await saveSettings(Object.assign({ lastSyncVersion: map[uid] }, extraSettings));
};

// 模块级代次：chrome.storage 中 kt_session 或 mxAccountEpoch 变化时递增（同上下文 + 跨上下文 onChanged 均触发）。
let syncEpoch = 0;
let _guardListenerBound = false;
export function initSyncOwnerGuard() {
  if (_guardListenerBound) return;
  _guardListenerBound = true;
  try {
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area && area !== 'local') return;
      if (changes && (changes.kt_session || changes.mxAccountEpoch)) syncEpoch++;
    });
  } catch { /* Node 测试环境无 chrome.storage.onChanged 时不崩 */ }
}
initSyncOwnerGuard();
export const getSyncEpoch = () => syncEpoch;

const _captureGuard = async (session) => {
  const st = await storageGet({ mxAccountEpoch: 0 }).catch(() => ({ mxAccountEpoch: 0 }));
  return { epoch: syncEpoch, storageEpoch: st.mxAccountEpoch || 0, sessionKey: sessionFastKey(session) };
};

// 网络 await 返回后写本地库/游标前必须过此校验：代次未变、mxAccountEpoch 未变、当前会话身份未变。
const _guardCurrent = async (guard) => {
  if (!guard || guard.epoch !== syncEpoch) return false;
  try {
    const st = await storageGet({ mxAccountEpoch: 0 });
    if ((st.mxAccountEpoch || 0) !== guard.storageEpoch) return false;
    const cur = await getSession();
    if (!cur || !cur.token || sessionFastKey(cur) !== guard.sessionKey) return false;
    return true;
  } catch { return false; }
};

// 产品语义（写清规则）：
// - mxLocalDataOwner 非空且 !== 当前 uid（本机属于前一账号 A，现为 B）：
//   自动同步（manual=false）绝不 push 也不自动合并覆盖本机，返回 skipped + LOCAL_OWNER_MISMATCH 并写顶层 mxAccountSyncNotice（不改 settings 不触发调度）；
//   手动同步返回结构化冲突 { ok:false, code:'LOCAL_OWNER_MISMATCH', conflict:true }，由 UI 弹备份/云端重置确认。
// - mxLocalDataOwner 为空（纯匿名本机数据）：用户手动点同步、或显式开启 accountAutoSync（开关本身视为同意把本机数据并入当前账号）时，
//   允许首次合并并绑定 owner=uid（首次合并打日志说明）；未开启自动同步的后台来源则保守跳过返回 LOCAL_OWNER_UNBOUND。
const _ownerPrecheck = async (uid, s, opts) => {
  const manual = opts.manual === true;
  const st = await storageGet({ [OWNER_KEY]: null });
  const owner = st[OWNER_KEY] ? String(st[OWNER_KEY]) : '';
  if (owner && owner !== String(uid)) {
    if (opts.replaceLocal === true) {
      if (!manual) return { conflictObj: { ok: false, code: 'LOCAL_OWNER_MISMATCH', prevOwner: owner, owner: String(uid) } };
      return null;   // 用户已确认「以当前账号云端为准重置本机」→ 放行 accountPull 走无墓碑替换路径
    }
    const base = { ok: false, code: 'LOCAL_OWNER_MISMATCH', prevOwner: owner, owner: String(uid), conflict: true };
    try { await storageSet({ mxAccountSyncNotice: Object.assign({}, base, { skipped: !manual, at: now() }) }); } catch { /* 忽略 */ }
    return { conflictObj: manual ? base : Object.assign({ skipped: true }, base) };
  }
  if (!owner && !manual && s.accountAutoSync !== 'on' && opts.allowBindAnonymous !== true) {
    const skipObj = { ok: false, skipped: true, code: 'LOCAL_OWNER_UNBOUND' };
    return { conflictObj: skipObj };
  }
  if (!owner) {
    try { console.info('[mx:sync] 首次合并匿名本机数据并绑定账号归属（手动同步或显式开启 accountAutoSync）', { uid: String(uid), manual }); } catch { /* 忽略 */ }
  }
  return null;
};

const _abortedResult = (extra = {}) => Object.assign({ aborted: true, code: 'ACCOUNT_SWITCHED' }, extra);

// 用 B 云端快照直接替换本机清单/稍后读（用户显式确认后调用）：
// 直接按远端状态落库（本地差集不生成墓碑；本机墓碑清空，只保留远端快照带来的墓碑），
// 防止「把 A 的清单删掉」被当作删除墓碑 push 回 B 云端。
async function _replaceLocalWithRemoteSnapshot(remote, uid, cloudVersion, guard) {
  if (!remote || (remote.format !== SYNC_FORMAT && remote.format !== SYNC_FORMAT_LEGACY)) {
    throw new Error(errMsg('err.sync.badFormat'));
  }
  const snapBefore = await _captureSyncLocalSnap();
  try {
    if (!(await _guardCurrent(guard))) throw _switchErr();
    const remoteLists = (remote.lists || []).filter((x) => x && x._id !== undefined && x._id !== null);
    const remoteRL = (remote.readlater || []).filter((x) => x && x.id && x.url && /^https?:/i.test(x.url));
    const exp = remote.exportedAt;

    const localBefore = await withListTombstones(async () => {
      if (!(await _guardCurrent(guard))) throw _switchErr();
      const curLocal = await dbGetAll();
      const allIds = (curLocal || []).map((l) => l && l._id).filter((v) => v !== undefined && v !== null);
      if (allIds.length) await dbDeleteMany(allIds);
      if (remoteLists.length) await dbPutMany(remoteLists.map((l) => Object.assign({}, l)));
      const listTombs = sanitizeTombs((remote.settings || {}).mxListTombstones, tombMax(remote));
      if (!(await _guardCurrent(guard))) throw _switchErr();
      await storageSet({ mxListTombstones: listTombs });
      return (curLocal || []).length;
    });
    if (!(await _guardCurrent(guard))) throw _switchErr();

    const rlCount = await withRlLock(async () => {
      if (!(await _guardCurrent(guard))) throw _switchErr();
      const rTombs = (remote.settings || {})[RL_TOMBSTONE_KEY];
      const res = mergeReadLaterSets([], remoteRL, {}, rTombs, { now: now(), exportedAt: exp });
      await storageSet({ [RL_TOMBSTONE_KEY]: res.tombstones, readlater: res.items, readlaterUpdatedAt: now() });
      return res.items.length;
    });
    if (!(await _guardCurrent(guard))) throw _switchErr();

    // 归属与游标合并为一次 storage 写入，前后均复核 guard
    const stC = await storageGet({ mxAccountSyncCursors: {} });
    const mapC = Object.assign({}, (stC && stC.mxAccountSyncCursors) || {}, { [String(uid)]: Number(cloudVersion) || 0 });
    if (!(await _guardCurrent(guard))) throw _switchErr();
    await storageSet({ mxAccountSyncCursors: mapC, mxLocalDataOwner: String(uid), mxAccountSyncNotice: null });
    await saveSettings({ lastSyncVersion: mapC[String(uid)], lastSyncTime: now(), lastSyncChannel: 'account' });
    if (!(await _guardCurrent(guard))) throw _switchErr();
    return { replaced: true, changedLists: localBefore, changedRL: rlCount, cloudVersion, ownerId: String(uid) };
  } catch (e) {
    // A-303：与 mergeSnapshot 同口径——guard 失效时不回滚旧快照，避免覆盖切号后新数据。
    if (!guard || (await _guardCurrent(guard).catch(() => false))) {
      await _restoreSyncLocalSnap(snapBefore, guard);
    }
    if (e && e.mxAccountSwitch) return _abortedResult({ replaced: false, changedLists: 0, changedRL: 0, cloudVersion });
    throw e;
  }
}

// ---------- 账号服务器同步（v5：通道迁至 /api/v2/sync，契约字段保持不变——
// 乐观锁 base_version/409、304 条件拉取、X-Moox-Version 响应头均同 v1，见 00 裁决 #2） ----------
// opts.manual：true = 用户显式点击同步/拉取/上传；false = alarm / SSE / accountSync 内部自动路径。
export async function accountPush(opts = {}) {
  const manual = opts.manual === true || opts.manual === undefined;   // 直接调用 accountPush() 默认视为手动动作
  const session = await requireSession();
  const s = await getSettings();
  const accountServer = s.accountServer;
  if (!accountServer) throw new Error(errMsg('err.sync.noServer'));
  const uid = String(await resolveAccountUid(session, accountServer));
  if (!uid) return Object.assign({ skipped: true }, { code: 'NO_ACCOUNT_UID' });
  const pre = await _ownerPrecheck(uid, s, Object.assign({}, opts, { manual }));
  if (pre) return pre.conflictObj;

  // 游标一律从 mxAccountSyncCursors[uid] 读取（含受归属约束的旧 lastSyncVersion 一次性迁移）
  const base = await getAccountCursor(uid);
  const url = accountServer.replace(/\/$/, '') + '/api/v2/sync' + (base ? `?base_version=${encodeURIComponent(base)}` : '');
  const snapshot = await exportSnapshot();
  snapshot.ownerId = uid;
  const guard = await _captureGuard(session);
  const res = await httpFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: JSON.stringify(snapshot),
  });
  if (res.status === 409) {
    const j = res.json || {};
    throw httpErr(409, (j.error && j.error.message) || j.errmsg || errMsg('err.sync.stale'));
  }
  const gate = planErrorFromRes(res);
  if (gate) throw gate;
  if (res.status === 501) throw httpErr(501, errMsg('err.sync.notOpen'));
  if (!res.ok) throw httpErr(res.status, errMsg('err.sync.cloudUpFail', res.status));
  if (!(await _guardCurrent(guard))) return _abortedResult({ pushed: false });
  const j = res.json || {};
  const nextVer = Number(j.version || base) || 0;
  await _writeCursorAndState(uid, nextVer, { lastSyncTime: now(), lastSyncChannel: 'account' });
  // A-305：_writeCursorAndState 内部多次异步读写，写 OWNER_KEY 前紧邻复核切号守卫
  if (!(await _guardCurrent(guard))) return _abortedResult({ pushed: false });
  await storageSet({ [OWNER_KEY]: uid });   // 成功推送后绑定归属（匿名首次并入也在此落定）
  return { pushed: true, at: now(), version: j.version, ownerId: uid };
}

export async function accountPull(opts = {}) {
  const manual = opts.manual === true || opts.manual === undefined;
  const replaceLocal = opts.replaceLocal === true && manual;   // 云端替换本机只允许手动显式确认触发
  const session = await requireSession();
  const s = await getSettings();
  const accountServer = s.accountServer;
  if (!accountServer) throw new Error(errMsg('err.sync.noServer'));
  const uid = String(await resolveAccountUid(session, accountServer));
  if (!uid) return Object.assign({ skipped: true, changedLists: 0, changedRL: 0 }, { code: 'NO_ACCOUNT_UID' });
  const pre = await _ownerPrecheck(uid, s, { manual, replaceLocal });
  if (pre) return Object.assign({ changedLists: 0, changedRL: 0 }, pre.conflictObj);

  // 无变化跳过：带上本账号游标；replaceLocal 强制不带版本头拉全量快照（本地内容归属已换，不能依赖 304）
  const base = replaceLocal ? 0 : await getAccountCursor(uid);
  const guard = await _captureGuard(session);
  const res = await httpFetch(accountServer.replace(/\/$/, '') + '/api/v2/sync', {
    headers: { Authorization: `Bearer ${session.token}`,
               ...(base ? { 'If-Moox-Version': String(base) } : {}) },
  });
  if (res.status === 304) {
    if (!(await _guardCurrent(guard))) return _abortedResult({ unchanged: false, cloudVersion: base });
    await _writeCursorAndState(uid, base, { lastSyncTime: now(), lastSyncChannel: 'account' });
    // A-305：写 OWNER_KEY 前紧邻复核切号守卫
    if (!(await _guardCurrent(guard))) return _abortedResult({ unchanged: false, cloudVersion: base });
    await storageSet({ [OWNER_KEY]: uid });
    return { unchanged: true, cloudVersion: base };
  }
  const gate = planErrorFromRes(res);
  if (gate) throw gate;
  if (res.status === 501) throw httpErr(501, errMsg('err.sync.notOpen'));
  if (res.status === 404) throw httpErr(404, errMsg('err.sync.cloudNone'));
  if (!res.ok) throw httpErr(res.status, errMsg('err.sync.cloudDownFail', res.status));
  if (!res.json || typeof res.json !== 'object') throw httpErr(res.status, errMsg('err.sync.cloudBadJson'));
  const remote = res.json;
  const cloudVersion = parseInt(res.headers.get('X-Moox-Version') || '0', 10) || 0;
  if (!(await _guardCurrent(guard))) return _abortedResult({ changedLists: 0, changedRL: 0, cloudVersion });
  if (replaceLocal) {
    return _replaceLocalWithRemoteSnapshot(remote, uid, cloudVersion, guard);
  }
  let merged;
  try {
    merged = await mergeSnapshot(remote, guard);
  } catch (e) {
    if (e && e.mxAccountSwitch) return _abortedResult({ changedLists: 0, changedRL: 0, cloudVersion });
    throw e;
  }
  if (!(await _guardCurrent(guard))) return _abortedResult({ changedLists: 0, changedRL: 0, cloudVersion, postMerge: true });
  await _writeCursorAndState(uid, cloudVersion, { lastSyncTime: now(), lastSyncChannel: 'account' });
  // A-305：写 OWNER_KEY 前紧邻复核切号守卫
  if (!(await _guardCurrent(guard))) return _abortedResult({ changedLists: 0, changedRL: 0, cloudVersion, postMerge: true });
  await storageSet({ [OWNER_KEY]: uid });
  return Object.assign({}, merged, { cloudVersion, ownerId: uid });
}

export async function accountSync(opts = {}) {
  const o = Object.assign({}, opts);
  if (o.manual === undefined) o.manual = true;   // 页面显式 sync.account 消息由 background 显式传 manual:true
  const pulled = await accountPull(o).catch((e) => {
    if (e && e.kind === 'notfound') return { changedLists: 0, changedRL: 0, settingsFromRemote: false };
    throw e;
  });
  if (pulled && (pulled.aborted || pulled.skipped || pulled.code === 'LOCAL_OWNER_MISMATCH' || pulled.code === 'LOCAL_OWNER_UNBOUND')) {
    return { pulled, pushed: null, code: pulled.code, skipped: pulled.skipped, conflict: pulled.conflict, prevOwner: pulled.prevOwner };
  }
  const pushed = await accountPush(o);
  return { pulled, pushed };
}

// 供用户在「本机数据属于前一账号」冲突弹窗中点击「以当前账号云端为准重置本机显示」后调用（background 消息 sync.account.pullReplace）
export const pullAccountCloudReplace = () => accountPull({ manual: true, replaceLocal: true });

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
        results.account = await accountSync({ manual: false, source: 'auto' });
      }
    } catch (e) {
      results.account = e && e.errcode === 401 ? { skipped: '未登录' } : { error: e.message };
    }
  }
  if (!results.webdav && !results.account) return { skipped: true };
  return results;
}
