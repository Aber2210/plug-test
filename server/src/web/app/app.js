// Web 工作台（/app，登录即可用）：清单 + 稍后读，数据 = 云快照（batch-06 C1 后写 moox-sync/1，读双格式兼容历史 keptab-sync/1）。
// 数据层（本文件）：GET/POST /api/v2/sync（乐观锁 base_version/409/304）+ 内存工作副本 +
// 轻量 LWW 合并（语义对齐扩展 sync.js mergeSnapshot：lists 按 updatedAt||time（listVer）、readlater 按 updatedAt||addedAt、
// 墓碑阻止复活；web 非墓碑 settings 按 settingsKeyAt LWW 合并（打码凭据 '***' 不回盖本地值），两类墓碑单独合并——打码凭据 '***' 的回推
// 与扩展自身往返一致，扩展侧合并已防 '***' 落地）+ EventSource SSE 跟随（cookie 会话）。
// 推送时机：编辑防抖 800ms；冲突（409）→ 拉取合并 → 重推（有限次）。渲染全 textContent/createElement。
import { initTheme, getThemePref, setThemePref, el, api, errMsg, toggleLang, toast } from '../common.js';
import { createItemNode } from '../shared/item.js';
import { createIconButton } from '../shared/icons.js';
import { touchList, renameListFields, mergeListSets, mergeReadLaterSets } from '../shared/sync-list-merge.js';

initTheme();

const $ = (id) => document.getElementById(id);
// batch-06 C1：写 moox-sync/1（新），读双格式兼容（服务端存量快照/缓存为 keptab-sync/1）
const SYNC_FORMAT = 'moox-sync/1';
const SYNC_FORMAT_LEGACY = 'keptab-sync/1';
const LIST_CAP = 80;   // 稍后读注入/展示条数上限（与规格 §2.1 档 2 同口径）

/* ---------- 自包含小字典（zh/en；语言沿用 mxWebLang，切换复用 common.js toggleLang 整页刷新） ---------- */
const DICT = {
  zh: {
    'ap.title': '工作台', 'ap.tab.lists': '清单', 'ap.tab.rl': '稍后读',
    'ap.newListPh': '新清单名称…', 'ap.addList': '添加清单', 'ap.showArchived': '显示已归档',
    'ap.rename': '重命名', 'ap.star': '星标', 'ap.unstar': '取消星标', 'ap.archive': '归档', 'ap.unarchive': '取消归档',
    'ap.del': '删除', 'ap.confirmDel': '删除清单「{0}」？其标签页将一并移除（对端设备同步删除）。',
    'ap.open': '打开', 'ap.copyAll': '复制全部链接', 'ap.copied': '已复制 {0} 条链接',
    'ap.newUrlPh': 'https://…', 'ap.newTitlePh': '标题（可留空）', 'ap.addRl': '添加稍后读',
    'ap.badUrl': '仅支持 http(s) 链接', 'ap.markRead': '标为已读', 'ap.markUnread': '标为未读',
    'ap.filter.all': '全部', 'ap.filter.unread': '未读', 'ap.filter.read': '已读',
    'ap.rlEmpty': '暂无稍后读条目', 'ap.listsEmpty': '暂无清单——先在扩展端收纳，或直接添加',
    'ap.syncIdle': '已同步', 'ap.syncDirty': '有未同步更改…', 'ap.syncPushing': '同步中…', 'ap.syncOfflineDirty': '离线 · 本地已保存（待同步）', 'ap.syncFail': '同步失败 · 待重试', 'ap.syncIdleTime': '已同步 {0}', 'ap.offlineBanner': '当前离线 · 显示本账号本地缓存副本（联网并验证会话后恢复同步）', 'ap.signOut': '退出',
    'ap.syncOffline': '离线中 · 恢复连接后自动同步',
    'ap.syncPaused': '自动同步已暂停 · 点此重试',
    'ap.foot': '数据经 Moox 云快照存储；与扩展端共用同一份数据。',
    'ap.archivedBadge': '已归档', 'ap.lockBadge': '锁定', 'ap.starBadge': '星标',
    'ap.loadFail': '加载失败：{0}',
    'ap.searchPh': '搜索（标题 / 链接 / 标签）…', 'ap.searchNoMatch': '无匹配结果',
    'ap.install': '安装到本机',
    'ap.batchRead': '批量标已读', 'ap.batchDel': '批量删除', 'ap.batchSel': '已选 {0} 条',
    'ap.undo': '撤销', 'ap.undoRestore': '已撤销删除',
    'ap.batchAi': '✨ 总结全部未读', 'ap.batchAiStop': '⏹ 停止', 'ap.batchAiProgress': '总结中 {0}/{1}…',
    'ap.batchAiDone': '已总结 {0} 条未读', 'ap.batchAiNone': '没有未读条目', 'ap.batchAiQuota': '总结 {0} 条后配额用尽，明天继续',
    'ap.read': '阅读', 'ap.aiSum': '✨ 总结', 'ap.aiBusy': '总结中…', 'ap.readerTitle': '阅读视图',
    'ap.readerLoading': '正在加载正文…', 'ap.readerFail': '正文提取失败：{0}', 'ap.readerClose': '关闭', 'ap.readerOpen': '打开原页', 'ap.readerCachedNote': '离线/缓存副本 · 更新于 {0}（原文暂未重新抓取，可点击重试）', 'ap.readerBackList': '返回列表', 'ap.readerOpenWeb': '打开原网页', 'ap.retry': '重试',
    'ap.summarizeFail': '总结失败：{0}', 'ap.markedRead': '已标记已读', 'ap.markedUnread': '已标记未读',
    // shared/views/readlater 组件用到的词条（与插件 rl.* 同名，值就近复用）
    'rl.readerTitle': '阅读视图', 'rl.savedAt': '收藏于 {0}', 'rl.savedAtWith': '{0} · 收藏于 {1}',
    'rl.read': '已读', 'rl.unread': '未读', 'rl.markRead': '标为已读', 'rl.markUnread': '标为未读',
    'rl.delete': '删除', 'rl.confirmRemove': '删除「{0}」？', 'rl.deleted': '已删除', 'rl.pickTitle': '选择',
    'rl.aiSummary': '✨ 总结', 'rl.aiDone': '已生成总结', 'rl.aiFail': '总结失败：{0}',
  },
  en: {
    'ap.title': 'Workspace', 'ap.tab.lists': 'Lists', 'ap.tab.rl': 'Read Later',
    'ap.newListPh': 'New list name…', 'ap.addList': 'Add list', 'ap.showArchived': 'Show archived',
    'ap.rename': 'Rename', 'ap.star': 'Star', 'ap.unstar': 'Unstar', 'ap.archive': 'Archive', 'ap.unarchive': 'Unarchive',
    'ap.del': 'Delete', 'ap.confirmDel': 'Delete list "{0}"? Its tabs go too (synced to other devices).',
    'ap.open': 'Open', 'ap.copyAll': 'Copy all links', 'ap.copied': 'Copied {0} links',
    'ap.newUrlPh': 'https://…', 'ap.newTitlePh': 'Title (optional)', 'ap.addRl': 'Add',
    'ap.badUrl': 'Only http(s) links are supported', 'ap.markRead': 'Mark read', 'ap.markUnread': 'Mark unread',
    'ap.filter.all': 'All', 'ap.filter.unread': 'Unread', 'ap.filter.read': 'Read',
    'ap.rlEmpty': 'No read-later items yet', 'ap.listsEmpty': 'No lists yet — stash from the extension, or add one here',
    'ap.syncIdle': 'Synced', 'ap.syncDirty': 'Unsynced changes…', 'ap.syncPushing': 'Syncing…', 'ap.syncOfflineDirty': 'Offline · saved locally (pending sync)', 'ap.syncFail': 'Sync failed · retry pending', 'ap.syncIdleTime': 'Synced {0}', 'ap.offlineBanner': 'Offline · showing local cached copy for this account (sync resumes after reconnect and session check)', 'ap.signOut': 'Sign out',
    'ap.syncOffline': 'Offline · will sync when reconnected',
    'ap.syncPaused': 'Auto-sync paused · click to retry',
    'ap.foot': 'Data is stored as a Moox cloud snapshot; shared live with the extension.',
    'ap.archivedBadge': 'Archived', 'ap.lockBadge': 'Locked', 'ap.starBadge': 'Star',
    'ap.loadFail': 'Failed to load: {0}',
    'ap.searchPh': 'Search (title / link / tag)…', 'ap.searchNoMatch': 'No matches',
    'ap.install': 'Install app',
    'ap.batchRead': 'Mark read', 'ap.batchDel': 'Delete', 'ap.batchSel': '{0} selected',
    'ap.undo': 'Undo', 'ap.undoRestore': 'Delete undone',
    'ap.batchAi': '✨ Summarize all unread', 'ap.batchAiStop': '⏹ Stop', 'ap.batchAiProgress': 'Summarizing {0}/{1}…',
    'ap.batchAiDone': 'Summarized {0} unread items', 'ap.batchAiNone': 'No unread items', 'ap.batchAiQuota': 'Stopped after {0} — quota exhausted, continue tomorrow',
    'ap.read': 'Read', 'ap.aiSum': '✨ Summarize', 'ap.aiBusy': 'Summarizing…', 'ap.readerTitle': 'Reader',
    'ap.readerLoading': 'Loading article…', 'ap.readerFail': 'Extraction failed: {0}', 'ap.readerClose': 'Close', 'ap.readerOpen': 'Open original', 'ap.readerCachedNote': 'Cached copy · updated {0} (showing cached version)', 'ap.readerBackList': 'Back to list', 'ap.readerOpenWeb': 'Open original page', 'ap.retry': 'Retry',
    'ap.summarizeFail': 'Summary failed: {0}', 'ap.markedRead': 'Marked read', 'ap.markedUnread': 'Marked unread',
    'rl.readerTitle': 'Reader', 'rl.savedAt': 'Saved {0}', 'rl.savedAtWith': '{0} · saved {1}',
    'rl.read': 'Read', 'rl.unread': 'Unread', 'rl.markRead': 'Mark read', 'rl.markUnread': 'Mark unread',
    'rl.delete': 'Delete', 'rl.confirmRemove': 'Delete {0}?', 'rl.deleted': 'Deleted', 'rl.pickTitle': 'Select',
    'rl.aiSummary': '✨ Summarize', 'rl.aiDone': 'Summary ready', 'rl.aiFail': 'Summary failed: {0}',
  },
};
const lang = localStorage.getItem('mxWebLang') === 'en' ? 'en' : 'zh';
const tt = (k, ...args) => {
  const s = (DICT[lang] && DICT[lang][k]) ?? DICT.zh[k] ?? k;
  return s.replace(/\{(\d)\}/g, (m, i) => (args[Number(i)] != null ? String(args[Number(i)]) : m));
};
/* ---------- 共享组件 kit（P2-8d）：Web 缺失的 UI 原语，最小实现 ---------- */
const rlIconBtn = (name, label, onclick, cls = '') => createIconButton(el, name, label, onclick, cls);
const fmtTime = (ts) => new Date(ts || Date.now()).toLocaleString();
// favicon：CSP 只允许 self/data:，用站点首字母生成 SVG data-URI（不外链第三方）
const favicon = (url) => {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    const ch = (host[0] || '?').toUpperCase();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="6" fill="#5b6472"/><text x="16" y="22" font-size="15" fill="#fff" text-anchor="middle" font-family="sans-serif">' + ch + '</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  } catch { return ''; }
};


/* ---------- 数据层 ---------- */
let version = 0;      // 云端版本（乐观锁基准；0 = 从未同步）
let snap = null;      // 工作副本（keptab-sync/1 形状）
let pushTimer = 0;
let retryTimer = 0;
let retryAttempt = 0;
let retryPaused = false;
let editSeq = 0;            // 本地编辑代次：推送在途时的新编辑不被成功响应误清 dirty
let pushChain = Promise.resolve();
let dirty = false;
let pushSeq = 0;
let rlFilter = 'all'; // all | unread | read
let showArchived = false;
let keyword = '';     // 关键字筛选（清单/稍后读共用；标题/链接/标签）
let dragCtx = null;   // { listId, idx } 拖拽中的标签页
// N-102：按账号命名空间的会话/副本归属（currentUid 仅在 get-session 确认 user.id 后非空）
let currentUid = null;        // 当前已确认会话 user.id
let storeOwnerId = null;      // 当前内存 snap/version/dirty 所属 uid
let lastSyncAt = 0;           // 最近一次云端收敛时间戳（用于「已同步 HH:mm」）
let lastPushFailed = false;   // 上次推送失败标志
let offlineMode = false;      // 离线/网络失败保护态：只展示本地副本，禁云同步
let syncAbort = new AbortController();
let legacyChecked = false;    // 旧全局 mxAppState 迁移/隔离每页会话只执行一次
let uiReady = false;
let activeReaderCleanup = null; // 当前打开的阅读器本地清理函数（防重开叠加监听）

function seedEmpty() {
  snap = { format: SYNC_FORMAT, exportedAt: Date.now(), lists: [], readlater: [],
    settings: { mxListTombstones: {}, mxRlTombstones: {} } };
  version = 0;
}

const rlVer = (x) => x.updatedAt || x.addedAt || 0;

async function pullSnapshot() {
  if (!ownerOk()) return false;   // N-102：归属未确认一致绝不发条件 GET
  const pullOwner = storeOwnerId;
  const signal = syncAbort.signal;
  const headers = version ? { 'If-Moox-Version': String(version) } : {};
  const r = await api('/api/v2/sync', { headers, signal });
  if (signal.aborted || !ownerOk() || storeOwnerId !== pullOwner) return false;
  if (r.status === 401) { handleSessionExpired(); return false; }
  if (r.status === 304) { if (!dirty) { lastSyncAt = Date.now(); paintSync(); } return false; }
  if (r.status === 404) { if (!snap) seedEmpty(); return false; }
  if (!r.ok) { const e = new Error(errMsg(r)); e.status = r.status; throw e; }
  const remote = r.json;
  if (snapshotOwnerMismatch(remote)) {
    console.warn('[moox-app] 拒绝合并归属不匹配的云端快照（owner_mismatch）');
    return false;
  }
  const cloudVersion = parseInt(r.headers.get('X-Moox-Version') || '0', 10) || 0;
  if (dirty && snap) mergeRemote(remote, cloudVersion);
  else { snap = remote; version = cloudVersion; }
  // 设置域同步（读侧）：快照 mxLang → web 默认语言（用户显式设置 mxWebLang 时以本地为准）
  if (!localStorage.getItem('mxWebLang') && snap.settings && snap.settings.mxLang) {
    const snapLang = snap.settings.mxLang === 'en' ? 'en' : 'zh';
    if (snapLang !== lang) { localStorage.setItem('mxWebLang', snapLang); location.reload(); return true; }
  }
  if (!dirty) { lastSyncAt = Date.now(); lastPushFailed = false; }
  persistState();
  return true;
}

function hasExplicitOwner(oid) {
  return (typeof oid === 'string' && oid.trim() !== '') || (typeof oid === 'number' && Number.isFinite(oid));
}
/** 快照显式携带非空 ownerId 且与指定/当前已确认 uid 不一致 → true（缺省 ownerId 的旧快照兼容放行） */
function snapshotOwnerMismatch(remote, uid = currentUid) {
  if (!remote || typeof remote !== 'object' || !hasExplicitOwner(remote.ownerId)) return false;
  return !uid || String(remote.ownerId) !== String(uid);
}

/** 轻量 LWW 合并（与扩展 mergeSnapshot 共用 shared/sync-list-merge.js 纯函数；非墓碑 settings 按逐键 settingsKeyAt LWW 合并，两类墓碑单独合并） */
function mergeRemote(remote, cloudVersion) {
  if (snapshotOwnerMismatch(remote)) {
    console.warn('[moox-app] 拒绝合并归属不匹配的远端快照（owner_mismatch）');
    return false;
  }
  const cv = Number(cloudVersion);
  if (!remote || (remote.format !== SYNC_FORMAT && remote.format !== SYNC_FORMAT_LEGACY) || !snap) {
    snap = remote || snap;
    if (Number.isFinite(cv) && cv >= 0) version = cv;
    return true;
  }
  if (!snap.settings || typeof snap.settings !== 'object') snap.settings = {};
  // 非墓碑设置逐键 LWW（对齐 js/sync.js：服务地址/簿记/墓碑键禁覆盖；四情形 settingsKeyAt 比较，缺键视为未修改）
  const rs = (remote.settings && typeof remote.settings === 'object' && !Array.isArray(remote.settings)) ? remote.settings : {};
  const ls = snap.settings;
  const SETTINGS_LWW_SKIP = new Set(['accountServer', 'webdavUrl', 'webdavUser', 'webdavPath', 'aiBaseUrl', 'aiProviderActive',
    'updatedAt', 'lastSyncTime', 'lastSyncChannel', 'lastSyncVersion',
    'mxListTombstones', 'mxRlTombstones', 'settingsKeyAt', '_undecrypted', 'credTombstones']);
  const isSafeKey = (k) => k !== '__proto__' && k !== 'prototype' && k !== 'constructor';
  const remoteKeyAt = (rs.settingsKeyAt && typeof rs.settingsKeyAt === 'object' && !Array.isArray(rs.settingsKeyAt)) ? rs.settingsKeyAt : null;
  const localKeyAt = (ls.settingsKeyAt && typeof ls.settingsKeyAt === 'object' && !Array.isArray(ls.settingsKeyAt)) ? ls.settingsKeyAt : {};
  const mergedKeyAt = {};
  for (const [k, v] of Object.entries(localKeyAt)) {
    if (isSafeKey(k) && typeof v === 'number' && Number.isFinite(v)) mergedKeyAt[k] = v;
  }
  if (remoteKeyAt) {
    for (const [k, v] of Object.entries(remoteKeyAt)) {
      if (!isSafeKey(k) || typeof v !== 'number' || !Number.isFinite(v)) continue;
      if (!(k in mergedKeyAt) || v > mergedKeyAt[k]) mergedKeyAt[k] = v;
    }
  }
  const keyStamp = (map, k) => (map && typeof map[k] === 'number' && Number.isFinite(map[k]) ? map[k] : null);
  for (const [k, v] of Object.entries(rs)) {
    if (SETTINGS_LWW_SKIP.has(k) || !isSafeKey(k)) continue;
    const hasLocal = ls[k] !== undefined;
    let rt, lt;
    if (remoteKeyAt) {
      const rStamp = keyStamp(remoteKeyAt, k);
      const lStamp = keyStamp(localKeyAt, k);
      if (rStamp !== null && lStamp !== null) { rt = rStamp; lt = lStamp; }
      else if (rStamp !== null) { rt = rStamp; lt = 0; }
      else if (lStamp !== null) { rt = 0; lt = lStamp; }
      else { rt = Number(rs.updatedAt || remote.updatedAt || 0); lt = Number(ls.updatedAt || 0); }
    } else {
      rt = Number(rs.updatedAt || remote.updatedAt || 0);
      lt = Number(ls.updatedAt || 0);
    }
    if (!hasLocal || (rt > lt && ls[k] !== v)) {
      if (v === '***' && hasLocal) continue;
      ls[k] = v;
    }
  }
  ls.settingsKeyAt = mergedKeyAt;
  const tNow = Date.now(), tExp = Number(remote.exportedAt) || 0;
  const mergedLists = mergeListSets(snap.lists || [], remote.lists || [],
    snap.settings.mxListTombstones || {}, (remote.settings || {}).mxListTombstones || {},
    { now: tNow, exportedAt: tExp });
  snap.lists = mergedLists.lists;
  snap.settings.mxListTombstones = mergedLists.tombstones;

  // 稍后读合并：与扩展/服务端共用 shared/sync-list-merge.js 的 mergeReadLaterSets（N-121 Web 消费接缝）
  const rlMerged = mergeReadLaterSets(snap.readlater || [], remote.readlater || [],
    (snap.settings || {}).mxRlTombstones || {}, (remote.settings || {}).mxRlTombstones || {},
    { now: tNow, exportedAt: tExp, sortByVersion: false });
  snap.readlater = rlMerged.items;
  snap.settings.mxRlTombstones = rlMerged.tombstones;
  if (Number.isFinite(cv) && cv >= 0) version = cv;   // 合并后以合法云端版本为基准重推
  return true;
}

const PUSH_MAX_RETRY = 5;          // 连续失败上限：超过后暂停，等 online 事件或用户点击状态行重试
const PUSH_RETRY_BASE_MS = 1000;   // 指数退避 1s → 2s → 4s → 8s → 16s…
const PUSH_RETRY_MAX_MS = 30000;   // 单次退避上限 30s

// 新编辑/手动重试先取消旧计时器并清零退避预算（P-105 单一 retryTimer）
function schedulePush() {
  dirty = true;
  lastPushFailed = false;
  retryPaused = false;
  retryAttempt = 0;
  editSeq++;
  persistState();   // 同步落 LS：编辑在任何中断（刷新/断网/关页）后都可恢复重推
  paintSync();
  clearTimeout(pushTimer);
  clearTimeout(retryTimer);
  retryTimer = 0;
  pushTimer = setTimeout(() => { pushTimer = 0; pump(); }, 800);
}

function retryDelayMs(attempt) {
  const base = Math.min(PUSH_RETRY_MAX_MS, PUSH_RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.round(base * (0.85 + Math.random() * 0.3));   // ±15% jitter，避免多客户端同拍重试
}

// 网络异常 / 5xx / 429 / 409 拉取失败统一走有界退避；达到上限保留 dirty=true 落 LS 并暂停
function onPushRetryableFailure(message) {
  retryAttempt++;
  dirty = true;
  lastPushFailed = true;
  clearTimeout(retryTimer);
  retryTimer = 0;
  if (retryAttempt > PUSH_MAX_RETRY) {
    retryPaused = true;
    persistState();
    paintSync();
    if (message) toast(message, false);
    return;
  }
  persistState();
  retryTimer = setTimeout(() => { retryTimer = 0; pump(); }, retryDelayMs(retryAttempt));
  paintSync();
}

function retryNow() {
  clearTimeout(retryTimer); retryTimer = 0;
  clearTimeout(pushTimer); pushTimer = 0;
  retryAttempt = 0;
  retryPaused = false;
  paintSync();
  if (dirty) pump();
}

// 单次推送尝试（由 pump 串行链调用；绝不递归调用 doPush）
async function doPush() {
  if (!snap || !dirty || !ownerOk()) { paintSync(); return; }   // N-102：owner 不一致绝不 POST
  if (typeof navigator !== 'undefined' && navigator.onLine === false) { paintSync(); return; }
  const pushOwner = storeOwnerId;
  if (snapshotOwnerMismatch(snap, pushOwner)) {
    console.warn('[moox-app] 拒绝推送归属不匹配的本地快照（owner_mismatch）');
    lastPushFailed = true;
    paintSync();
    return;
  }
  const signal = syncAbort.signal;
  const alive = () => !signal.aborted && ownerOk() && storeOwnerId === pushOwner;
  const seq = ++pushSeq;
  const editAtStart = editSeq;
  snap.exportedAt = Date.now();
  if (!hasExplicitOwner(snap.ownerId)) snap.ownerId = pushOwner;
  const url = '/api/v2/sync' + (version ? `?base_version=${version}` : '');
  paintSync(true);
  let r;
  try {
    r = await api(url, { method: 'POST', body: snap, signal });
    if (!alive()) return;
    if (r && r.status === 401) { handleSessionExpired(); return; }
    if (r && r.status === 409) {
      // 拉取云端最新完整快照（不带 If-Moox-Version 防 304 空体）后合并再重推
      const pr = await api('/api/v2/sync', { signal });
      if (!alive() || seq !== pushSeq) return;
      if (pr && pr.status === 401) { handleSessionExpired(); return; }
      const rawPv = pr && pr.headers && typeof pr.headers.get === 'function' ? pr.headers.get('X-Moox-Version') : null;
      const pv = rawPv === null || rawPv === '' ? NaN : Number(rawPv);
      if (!pr || !pr.ok || !pr.json || typeof pr.json !== 'object' || !Number.isFinite(pv) || pv < 0) {
        onPushRetryableFailure();
        return;
      }
      if (!mergeRemote(pr.json, pv)) { lastPushFailed = true; paintSync(); return; }
      dirty = true;
      retryAttempt++;
      if (retryAttempt > PUSH_MAX_RETRY) { retryPaused = true; lastPushFailed = true; persistState(); paintSync(); return; }
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { retryTimer = 0; pump(); }, 50);
      persistState();
      paintSync();
      return;
    }
    if (!r || !r.ok) {
      if (seq === pushSeq) {
        lastPushFailed = true;
        const st = (r && r.status) || 0;
        if (st >= 500 || st === 0 || st === 429) onPushRetryableFailure(r && errMsg(r));
        else { clearTimeout(retryTimer); retryTimer = 0; persistState(); paintSync(); if (r) toast(errMsg(r), false); }
      }
      return;
    }
  } catch (e) {
    if (isAbortErr(e)) return;
    if (seq === pushSeq && alive()) onPushRetryableFailure();
    return;
  }
  if (!alive() || seq !== pushSeq) return;
  const nextVer = Number(r.json && r.json.version);
  version = Number.isFinite(nextVer) && nextVer >= 0 ? nextVer : version + 1;
  retryAttempt = 0;
  retryPaused = false;
  lastPushFailed = false;
  lastSyncAt = Date.now();
  clearTimeout(retryTimer); retryTimer = 0;
  // 只有推送期间没有新编辑才清 dirty；有新编辑则 dirty 保持 true 并排下一次 pump
  if (editSeq === editAtStart) dirty = false;
  persistState();
  paintSync();
  if (dirty) pump();
}

function paintSync(pushing) {
  const node = $('ap-sync');
  if (!node) return;
  if (pushing) { node.textContent = tt('ap.syncPushing'); node.onclick = null; return; }
  if (!navigator.onLine || offlineMode) {
    node.textContent = dirty ? tt('ap.syncOfflineDirty') : tt('ap.syncOffline');
    node.onclick = null;
    return;
  }
  if (dirty) {
    node.textContent = lastPushFailed ? tt('ap.syncFail') : (retryPaused ? tt('ap.syncPaused') : tt('ap.syncDirty'));
    node.onclick = (retryPaused || lastPushFailed) ? () => retryNow() : null;
    return;
  }
  const d = new Date(lastSyncAt || Date.now());
  const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  node.textContent = tt('ap.syncIdleTime', hhmm);
  node.onclick = null;
}

/* ---------- 修改器（mutate → schedulePush → render） ---------- */
function addList() {
  const input = $('ap-newlist');
  const title = (input.value || '').trim();
  if (!title) return;
  const t0 = Date.now();
  let lid = t0 * 1000 + Math.floor(Math.random() * 999);
  while (snap.lists.some((x) => x._id === lid)) lid = (lid + 1) % 4503599627370496;
  snap.lists.push({ _id: lid, title, tabs: [], time: t0, updatedAt: t0, createdAt: t0, star: false, lock: false, archived: false });
  input.value = '';
  schedulePush(); renderLists();
  input.focus();
}

function renameList(id) {
  const l = snap.lists.find((x) => String(x._id) === String(id));
  if (!l) return;
  const name = window.prompt(tt('ap.rename'), l.title || '');
  if (name === null) return;
  const t = name.trim();
  if (!t || t === l.title) return;
  renameListFields(l, t, Date.now());   // 只更新 title 与 updatedAt，不动卡片展示 time
  schedulePush(); renderLists();
}

function toggleFlag(id, field) {
  const l = snap.lists.find((x) => String(x._id) === String(id));
  if (!l) return;
  l[field] = !l[field]; touchList(l, Date.now());   // LWW 只写 updatedAt
  schedulePush(); renderLists();
}

function delList(id) {
  const l = snap.lists.find((x) => String(x._id) === String(id));
  if (!l) return;
  if (!window.confirm(tt('ap.confirmDel', l.title || ''))) return;
  const tombId = String(id);
  snap.lists = snap.lists.filter((x) => String(x._id) !== String(id));
  if (!snap.settings || typeof snap.settings !== 'object') snap.settings = {};
  if (!snap.settings.mxListTombstones || typeof snap.settings.mxListTombstones !== 'object') snap.settings.mxListTombstones = {};
  snap.settings.mxListTombstones[tombId] = Date.now();
  // 撤销缓冲（5s）：复活语义 = updatedAt 新于墓碑即胜出（与 readlater 撤销同构）

  schedulePush(); renderLists();
}



/** 拖拽落点：把标签页从源清单移到目标清单的 dstIdx 位置（同清单 = 重排）；两端 updatedAt 刷新推送（time 不动） */
function moveTab(src, dstId, dstIdx) {
  const from = snap.lists.find((x) => String(x._id) === src.listId);
  const to = snap.lists.find((x) => String(x._id) === dstId);
  if (!from || !to) return;
  if (String(from._id) === String(to._id) && src.idx === dstIdx) return;
  const tab = (from.tabs || []).splice(src.idx, 1)[0];
  if (!tab) return;
  let at = dstIdx;
  if (String(from._id) === String(to._id) && src.idx < dstIdx) at -= 1;
  to.tabs = to.tabs || [];
  to.tabs.splice(Math.max(0, Math.min(at, to.tabs.length)), 0, tab);
  const listUrls = (l) => [...new Set((l.tabs || []).map((t) => t && t.url).filter(Boolean))];
  from.urls = listUrls(from);
  to.urls = listUrls(to);
  const t0 = Date.now(); touchList(from, t0); touchList(to, t0);
  schedulePush(); renderLists();
}

function addRl() {
  const urlInput = $('ap-newrl-url');
  const url = (urlInput.value || '').trim();
  if (!/^https?:/i.test(url)) { toast(tt('ap.badUrl'), false); return; }
  const titleInput = $('ap-newrl-title');
  const t0 = Date.now();
  snap.readlater.push({
    id: t0.toString(36) + Math.floor(Math.random() * 1e6).toString(36),
    url, title: (titleInput.value || '').trim() || url,
    addedAt: t0, updatedAt: t0, readAt: 0, tags: [], note: '', aiSummary: '',
  });
  urlInput.value = ''; titleInput.value = '';
  schedulePush(); renderRl();
  urlInput.focus();
}

function toggleRlRead(id) {
  const it = snap.readlater.find((x) => String(x.id) === String(id));
  if (!it) return;
  it.readAt = it.readAt > 0 ? 0 : Date.now();
  it.updatedAt = Date.now();
  schedulePush(); renderRl();
}

function delRl(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(String);
  const removed = [];
  if (!snap.settings || typeof snap.settings !== 'object') snap.settings = {};
  if (!snap.settings.mxRlTombstones || typeof snap.settings.mxRlTombstones !== 'object') snap.settings.mxRlTombstones = {};
  const t = Date.now();
  for (const id of list) {
    const it = snap.readlater.find((x) => String(x.id) === id);
    if (!it) continue;
    removed.push(it);
    snap.readlater = snap.readlater.filter((x) => String(x.id) !== id);
    snap.settings.mxRlTombstones[id] = t;
  }
  if (!removed.length) return;
  // 撤销缓冲（5s）：复活语义 = 条目以新 updatedAt 重加（新于墓碑即胜出），任何推送时序下都成立
  undoBuf = { items: removed, tombs: list };
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { undoBuf = null; paintBatch(); }, 5000);
  rlSel.clear();
  schedulePush(); renderRl(); paintBatch(); paintUndo();
}

function batchMarkRead() {
  const ids = [...rlSel];
  if (!ids.length) return;
  const t = Date.now();
  for (const id of ids) {
    const it = snap.readlater.find((x) => String(x.id) === id);
    if (it && !(it.readAt > 0)) { it.readAt = t; it.updatedAt = t; }
  }
  rlSel.clear();
  schedulePush(); renderRl(); paintBatch();
  toast(tt('ap.markedRead'));
}

function batchDelete() {
  if (!rlSel.size) return;
  delRl([...rlSel]);
}

function toggleRlSel(id, checked) {
  if (checked) rlSel.add(id); else rlSel.delete(id);
  paintBatch();
}

function paintBatch() {
  const bar = document.getElementById('ap-batchbar');
  if (!bar) return;
  const n = rlSel.size;
  bar.classList.toggle('hidden', n === 0);
  bar.querySelector('.app-batchsel').textContent = tt('ap.batchSel', n);
  const ops = bar.querySelector('.app-batchops');
  ops.innerHTML = '';
  if (n > 0) ops.append(
    el('button', { class: 'kt-btn', type: 'button', onclick: () => batchMarkRead() }, tt('ap.batchRead')),
    el('button', { class: 'kt-btn danger', type: 'button', onclick: () => batchDelete() }, tt('ap.batchDel')));
}

function paintUndo() {
  const bar = document.getElementById('ap-undobar');
  if (!bar) return;
  bar.classList.toggle('hidden', !undoBuf);
  if (undoBuf) bar.querySelector('span').textContent = tt('ap.undoRestore') + ' (' + undoBuf.items.length + ')';
}

function undoDelete() {
  if (!undoBuf) return;
  clearTimeout(undoTimer);
  const t = Date.now();
  for (const it of undoBuf.items) {
    snap.readlater.push(Object.assign({}, it, { updatedAt: t }));   // 新 updatedAt > 墓碑 → 各端合并复活
    delete (snap.settings.mxRlTombstones || {})[String(it.id)];
  }
  undoBuf = null;
  schedulePush(); renderRl(); paintBatch();
  toast(tt('ap.undoRestore'));
}

/* ---------- AI 总结与阅读视图（Phase 2 深化 2；抽取走 /api/v2/ai/extract，SSRF 防护在服务端） ---------- */
let busyRow = null;   // 正在总结的条目 id

async function aiSummarize(it, rowEl) {
  const itemId = it && it.id;
  if (busyRow === itemId) return;
  busyRow = itemId;
  const btn = rowEl && rowEl.querySelector('.app-ai');
  if (btn) { btn.disabled = true; btn.textContent = tt('ap.aiBusy'); }
  try {
    const ex = await api('/api/v2/ai/extract', { method: 'POST', body: { url: it.url, limit: 8000 } });
    if (!ex.ok) throw new Error(errMsg(ex));
    const pageText = (ex.json && ex.json.text) || '';
    const models = await api('/api/v2/ai/models');
    const model = (models.json && models.json.models && models.json.models[0] && models.json.models[0].id) || undefined;
    const chat = await api('/api/v2/ai/chat/completions', { method: 'POST', body: {
      model, stream: false,
      messages: [
        { role: 'system', content: '你是阅读助手。输出：1) 一句话总结 2) 核心要点（分点）3) 适合谁阅读。语言跟随用户。' },
        { role: 'user', content: `标题：${it.title || '(无)'}
链接：${it.url}
正文节选：${pageText || '（未能抓取正文，仅凭标题分析）'}` },
      ],
    } });
    if (!chat.ok) throw new Error(errMsg(chat));
    const summary = (((chat.json || {}).choices || [])[0] || {}).message?.content || '';
    if (!summary) throw new Error(tt('ap.aiBusy'));
    const target = ((snap && Array.isArray(snap.readlater)) ? snap.readlater : []).find((x) => x && String(x.id) === String(itemId));
    if (!target) {
      busyRow = null;
      renderRl();   // 条目已在拉取中删除：不写脱离对象、不制造脏推送
      return;
    }
    target.aiSummary = summary;
    target.aiSummarizedAt = Date.now();
    target.updatedAt = Date.now();   // 同步合并按 updatedAt LWW：摘要写回必须刷新
    schedulePush();
    renderRl();
  } catch (e) {
    busyRow = null;
    renderRl();   // 失败也要复位按钮态（renderRl 按当前 thread/状态重建行）
    toast(tt('ap.summarizeFail', String((e && e.message) || e)), false);
    return;
  }
  busyRow = null;
}

const fmtStamp = (ts) => {
  const n = Number(ts);
  const d = new Date(n > 0 && n < 1e11 ? n * 1000 : (n || Date.now()));
  const pad = (v) => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
};

function openReader(it) {
  if (activeReaderCleanup) activeReaderCleanup();
  document.querySelectorAll('.app-reader').forEach((n) => n.remove());
  let closed = false;
  let loadSeq = 0;
  const readerCtrl = new AbortController();

  const body = el('div', { class: 'app-reader-body' }, el('div', { class: 'app-empty' }, tt('ap.readerLoading')));
  const overlay = el('div', { class: 'app-reader' },
    el('div', { class: 'app-reader-head' },
      el('button', { class: 'kt-btn app-reader-close-btn', type: 'button', 'data-reader-close': '1' }, tt('ap.readerClose')),
      el('div', { class: 'app-reader-head-main' },
        el('div', { class: 'app-reader-title' }, it.title || it.url),
        el('div', { class: 'app-reader-url' }, it.url)),
      el('a', { class: 'kt-btn app-reader-open', href: it.url, target: '_blank', rel: 'noopener' }, tt('ap.readerOpen'))),
    body,
    el('div', { class: 'app-reader-foot' },
      el('button', { class: 'kt-btn primary', type: 'button', 'data-reader-close': '1' }, tt('ap.readerBackList'))));
  document.body.append(overlay);
  try { history.pushState({ ...(history.state || {}), mooxReader: 1 }, '', location.href); } catch { /* 忽略 */ }

  const cleanupLocal = () => {
    if (closed) return;
    closed = true;
    loadSeq++;
    try { readerCtrl.abort(); } catch { /* ignore */ }
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('popstate', onPop);
    if (activeReaderCleanup === cleanupLocal) activeReaderCleanup = null;
  };
  const closeByUser = () => {
    cleanupLocal();
    // 本地清理先做完（移除监听），再消费 pushState 压入的历史项；popstate 路径绝不再 back
    try { if (history.state && history.state.mooxReader) history.back(); } catch { /* ignore */ }
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeByUser(); } };
  const onPop = () => { if (!closed && overlay.isConnected) cleanupLocal(); };
  document.addEventListener('keydown', onKey);
  window.addEventListener('popstate', onPop);
  overlay.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('[data-reader-close]')) closeByUser();
  });
  activeReaderCleanup = cleanupLocal;

  const renderPayload = (json, cached) => {
    body.innerHTML = '';
    if (cached) {
      const note = el('div', { class: 'app-reader-cache-note', 'data-cache-note': '1' },
        el('span', {}, tt('ap.readerCachedNote', fmtStamp(json.fetchedAt))),
        el('button', { class: 'kt-btn app-reader-note-retry', type: 'button', onclick: () => runLoad() }, tt('ap.retry')));
      body.append(note);
    }
    if (json.html) {
      body.insertAdjacentHTML('beforeend', json.html);
      import('./hl.js').then(({ highlightCodeBlocks }) => highlightCodeBlocks(body)).catch(() => {});
    } else {
      const paras = String(json.text || '').split('\n\n').filter(Boolean);
      if (!paras.length) { renderFail('empty'); return; }
      for (const p of paras) body.append(p.startsWith('\t') ? el('pre', { class: 'app-reader-code' }, p.replace(/^\t/, '')) : el('p', {}, p));
    }
  };
  const renderFail = (reason) => {
    if (closed || !overlay.isConnected) return;
    body.innerHTML = '';
    body.append(
      el('div', { class: 'app-empty' }, tt('ap.readerFail', reason || 'fetch')),
      el('div', { class: 'app-reader-fail-actions' },
        el('button', { class: 'kt-btn primary', type: 'button', 'data-reader-close': '1' }, tt('ap.readerBackList')),
        el('button', { class: 'kt-btn', type: 'button', onclick: () => runLoad() }, tt('ap.retry')),
        el('a', { class: 'kt-btn', href: it.url, target: '_blank', rel: 'noopener' }, tt('ap.readerOpenWeb'))));
  };

  async function runLoad() {
    if (closed) return;
    const mySeq = ++loadSeq;
    const stale = () => closed || mySeq !== loadSeq || !overlay.isConnected;
    body.innerHTML = '';
    body.append(el('div', { class: 'app-empty' }, tt('ap.readerLoading')));
    const offline = () => navigator.onLine === false;
    let postRes = null;
    if (!offline()) {
      try { postRes = await api('/api/v2/rl/article', { method: 'POST', body: { url: it.url }, signal: readerCtrl.signal }); }
      catch (e) { if (e && e.kind === 'abort') return; postRes = null; }
    }
    if (stale()) return;
    if (postRes && postRes.ok && postRes.json && postRes.json.html) { renderPayload(postRes.json, false); return; }

    // ② 404 未存且在线：可尝试一次实时抽取（15s 超时）；502/网络失败/离线直接跳过省时间
    if (!offline() && postRes && postRes.status === 404) {
      let ex = null;
      try { ex = await api('/api/v2/ai/extract', { method: 'POST', body: { url: it.url, rich: true, limit: 40000 }, timeoutMs: 15000, signal: readerCtrl.signal }); }
      catch (e) { if (e && e.kind === 'abort') return; ex = null; }
      if (stale()) return;
      if (ex && ex.ok && ex.json && (ex.json.html || ex.json.text)) { renderPayload(ex.json, false); return; }
    }

    // ③ 回退 GET /api/v2/rl/article?url=...（不受新鲜度限制的陈旧缓存）
    let getRes = null;
    try { getRes = await api('/api/v2/rl/article?url=' + encodeURIComponent(it.url), { signal: readerCtrl.signal, timeoutMs: 15000 }); }
    catch (e) { if (e && e.kind === 'abort') return; getRes = null; }
    if (stale()) return;
    if (getRes && getRes.ok && getRes.json && (getRes.json.html || getRes.json.text)) {
      renderPayload(getRes.json, true);
      return;
    }
    renderFail(offline() || !getRes ? (offline() ? 'offline' : 'network') : ('HTTP ' + getRes.status));
  }

  runLoad().catch(() => {});
}

/* ---------- AI 批量总结（深化 4，对齐扩展「总结全部未读」）：逐条 extract→chat→aiSummary ---------- */
// 配额友好：单次最多 5 条（free 30/日、pro 300/日口径下均可承受）；逐条写 aiSummary + updatedAt，
// 全部完成后一次推送（部分进度由离线持久化兜底——中断后 reload 自动重推已完成的条目）。
const BATCH_AI_MAX = 5;

async function batchAiSummarize() {
  if (batchAiAbort) {
    if (batchAiAbort.abort && typeof batchAiAbort.abort.abort === 'function') batchAiAbort.abort.abort();
    return;
  }
  const unread = snap.readlater.filter((x) => !(x.readAt > 0) && !(x.aiSummary)).slice(0, BATCH_AI_MAX);
  if (!unread.length) { toast(tt('ap.batchAiNone')); return; }
  const abort = new AbortController();
  const run = { abort, done: 0, total: unread.length };
  batchAiAbort = run;
  const btn = document.getElementById('ap-batchai');
  const paint = () => { if (btn) btn.textContent = tt('ap.batchAiProgress', run.done, run.total); };
  paint();
  let quotaHit = false;
  let modelsFailed = false;
  try {
    let model;
    try {
      const models = await api('/api/v2/ai/models');
      model = (models.json && models.json.models && models.json.models[0] && models.json.models[0].id) || undefined;
    } catch (e) {
      modelsFailed = true;
      if (!abort.signal.aborted && batchAiAbort === run) {
        toast(tt('ap.summarizeFail', String((e && e.message) || e)), false);
      }
      return;
    }
    for (const it of unread) {
      if (abort.signal.aborted || batchAiAbort !== run) break;
      try {
        const ex = await api('/api/v2/ai/extract', { method: 'POST', body: { url: it.url, limit: 8000 } });
        if (abort.signal.aborted || batchAiAbort !== run) break;
        const pageText = (ex.ok && ex.json && ex.json.text) || '';
        const chat = await api('/api/v2/ai/chat/completions', { method: 'POST', body: {
          model, stream: false,
          messages: [
            { role: 'system', content: '你是阅读助手。输出：1) 一句话总结 2) 核心要点（分点）3) 适合谁阅读。语言跟随用户。' },
            { role: 'user', content: `标题：${it.title || '(无)'}
链接：${it.url}
正文节选：${pageText || '（未能抓取正文，仅凭标题分析）'}` },
          ],
        } });
        if (abort.signal.aborted || batchAiAbort !== run) break;
        if (chat.status === 429) { quotaHit = true; break; }
        if (!chat.ok) throw new Error(errMsg(chat));
        const summary = (((chat.json || {}).choices || [])[0] || {}).message?.content || '';
        if (summary) {
          const target = ((snap && snap.readlater) || []).find((x) => x && String(x.id) === String(it.id));
          if (target) {
            const ts = Date.now();
            target.aiSummary = summary;
            target.aiSummarizedAt = ts;
            target.updatedAt = ts;
          }
        }
      } catch (e) {
        if (abort.signal.aborted || batchAiAbort !== run) break;
        toast(tt('ap.summarizeFail', String((e && e.message) || e)), false);
      }
      run.done += 1;
      if (batchAiAbort === run) paint();
    }
  } finally {
    if (batchAiAbort === run) {
      const done = run.done;
      const wasAborted = abort.signal.aborted;
      batchAiAbort = null;
      if (btn) btn.textContent = tt('ap.batchAi');
      if (!modelsFailed) schedulePush();
      renderRl();
      if (quotaHit) toast(tt('ap.batchAiQuota', done));
      else if (!modelsFailed && !wasAborted && done > 0) toast(tt('ap.batchAiDone', done));
    }
  }
}

/* ---------- 渲染 ---------- */
function domain(u) { try { return new URL(u).hostname; } catch { return ''; } }

function renderLists() {
  const box = $('ap-lists');
  if (!box) return;
  box.innerHTML = '';
  let lists = (snap ? snap.lists : []).slice().sort((a, b) => (b.time || 0) - (a.time || 0));
  const kw = keyword.toLowerCase();
  if (kw) {
    const hit = (l) => (l.title || '').toLowerCase().includes(kw)
      || (l.tabs || []).some((tb) => ((tb.title || '') + (tb.url || '')).toLowerCase().includes(kw));
    lists = lists.filter(hit);
  }
  const visible = lists.filter((l) => showArchived || !l.archived);
  if (!visible.length) { box.append(el('div', { class: 'app-empty' }, kw ? tt('ap.searchNoMatch') : tt('ap.listsEmpty'))); return; }
  for (const l of visible) {
    const badges = el('span', { class: 'card-badges' },
      l.star ? el('span', { class: 'badge star' }, '★ ' + tt('ap.starBadge')) : null,
      l.lock ? el('span', { class: 'badge' }, '🔒 ' + tt('ap.lockBadge')) : null,
      l.archived ? el('span', { class: 'badge archived' }, tt('ap.archivedBadge')) : null);
    const ops = el('span', { class: 'card-ops' },
      el('button', { class: 'kt-btn', type: 'button', onclick: () => renameList(l._id) }, tt('ap.rename')),
      el('button', { class: 'kt-btn', type: 'button', onclick: () => toggleFlag(l._id, 'star') }, l.star ? tt('ap.unstar') : tt('ap.star')),
      el('button', { class: 'kt-btn', type: 'button', onclick: () => toggleFlag(l._id, 'archived') }, l.archived ? tt('ap.unarchive') : tt('ap.archive')),
      el('button', { class: 'kt-btn', type: 'button', title: tt('ap.copyAll'), onclick: () => {
        const urls = (l.tabs || []).map((x) => x.url).filter(Boolean).join('\n');
        if (urls) navigator.clipboard.writeText(urls).then(() => toast(tt('ap.copied', (l.tabs || []).length))).catch(() => {});
      } }, tt('ap.copyAll')),
      el('button', { class: 'kt-btn danger', type: 'button', onclick: () => delList(l._id) }, tt('ap.del')));
    const tabs = l.tabs || [];
    const li = (tb, idx) => {
      const node = el('li', {},
        el('a', { href: tb.url, target: '_blank', rel: 'noopener' }, tb.title || tb.url));
      node.draggable = true;
      node.addEventListener('dragstart', (e) => {
        dragCtx = { listId: String(l._id), idx: idx };
        e.dataTransfer.setData('text/plain', 'mx-tab');
        e.dataTransfer.effectAllowed = 'move';
        node.classList.add('dragging');
      });
      node.addEventListener('dragend', () => { dragCtx = null; node.classList.remove('dragging'); });
      node.addEventListener('dragover', (e) => { if (dragCtx) e.preventDefault(); });
      node.addEventListener('drop', (e) => {
        e.preventDefault(); e.stopPropagation();
        if (dragCtx) moveTab(dragCtx, String(l._id), idx);   // 落到行前 = 插入该位（同清单即重排）
      });
      return node;
    };
    const rows = tabs.length
      ? tabs.map(li)
      : [el('li', { class: 'empty' }, '—')];
    const card = el('div', { class: 'mx-webcard' },
      el('div', { class: 'card-head' },
        el('h3', { class: 'card-title', title: tt('ap.rename'), onclick: () => renameList(l._id) }, l.title || '—'),
        badges,
        el('span', { class: 'badge' }, String(tabs.length))),
      ops,
      el('ul', {}, ...rows));
    // 卡片级落点 = 追加到末尾（行级落点 = 精确插入）
    card.addEventListener('dragover', (e) => { if (dragCtx) { e.preventDefault(); card.classList.add('drag-over'); } });
    card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
    card.addEventListener('drop', (e) => {
      e.preventDefault(); card.classList.remove('drag-over');
      if (dragCtx) moveTab(dragCtx, String(l._id), tabs.length);
    });
    box.append(card);
  }
}

function renderRl() {
  const box = $('ap-rl');
  if (!box) return;
  box.innerHTML = '';
  let shown = (snap ? snap.readlater : []).slice().sort((a, b) => rlVer(b) - rlVer(a));
  const kw = keyword.toLowerCase();
  if (kw) shown = shown.filter((x) => ((x.title || '') + (x.url || '') + (x.tags || []).join('|')).toLowerCase().includes(kw));
  if (rlFilter === 'unread') shown = shown.filter((x) => !(x.readAt > 0));
  if (rlFilter === 'read') shown = shown.filter((x) => x.readAt > 0);
  const batchBar = el('div', { class: 'app-batchbar hidden', id: 'ap-batchbar' },
    el('span', { class: 'app-batchsel' }), el('span', { class: 'app-batchops' }));
  const undoBar = el('div', { class: 'app-undobar hidden', id: 'ap-undobar' },
    el('span', {}), el('button', { class: 'kt-btn', type: 'button', id: 'ap-undo', onclick: () => undoDelete() }, tt('ap.undo')));
  box.prepend(undoBar); box.prepend(batchBar);
  if (!shown.length) { box.append(el('div', { class: 'app-empty' }, kw ? tt('ap.searchNoMatch') : tt('ap.rlEmpty'))); paintBatch(); return; }
  for (const it of shown.slice(0, LIST_CAP)) {
    // 共享行组件（P2-8d）：与插件同一份渲染；Web 只接 open/已读/删除/勾选/总结
    const rowNode = createItemNode(it, {
      ui: { el, t: tt, favicon, rlIconBtn, buildMenuButton: () => null, confirmDialog: null, toast, fmtTime },
      summary: { createSummaryBlock: () => null, deps: {} },
      state: { groups: [], selected: rlSel, showUrl: true, featOn: () => false },
      actions: {
        open: (x) => openReader(x),
        toggleRead: (x) => toggleRlRead(x.id),
        remove: (x) => { if (window.confirm(tt('rl.confirmRemove', x.title || x.url))) delRl(x.id); },
        summarize: (x) => aiSummarize(x, null),
        select: (x, checked) => toggleRlSel(String(x.id), checked),
      },
    });
    const pick = rowNode.querySelector && rowNode.querySelector('.rl-pick');
    if (pick && !pick.closest('label')) {
      const lbl = el('label', { class: 'app-rl-pick-label' });
      pick.replaceWith(lbl); lbl.append(pick);
    }
    box.append(rowNode);
    if (it.aiSummary) box.append(el('div', { class: 'rl-summary' }, it.aiSummary));
  }
  paintBatch();
  paintUndo();
}

/* ---------- 视图切换 / 事件 / SSE ---------- */
function showView(which) {
  $('view-lists').classList.toggle('hidden', which !== 'lists');
  $('view-rl').classList.toggle('hidden', which !== 'rl');
  $('ap-tab-lists').classList.toggle('active', which === 'lists');
  $('ap-tab-rl').classList.toggle('active', which === 'rl');
}

function connectSse() {
  if (!ownerOk() || offlineMode) return;   // N-102：SSE 跟随也校验归属
  try {
    if (es) { try { es.close(); } catch { /* ignore */ } es = null; }
    const sseOwner = storeOwnerId;
    es = new EventSource('/api/v2/events');
    es.addEventListener('change', (ev) => {
      if (!ownerOk() || storeOwnerId !== sseOwner) return;
      let domainName = '';
      try { domainName = JSON.parse(ev.data || '{}').domain || ''; } catch { /* 忽略 */ }
      if (domainName && domainName !== 'snapshot') return;
      pushChain = pushChain.then(async () => {
        if (!ownerOk() || storeOwnerId !== sseOwner) return;
        try {
          const changed = await pullSnapshot();
          if (changed && ownerOk() && storeOwnerId === sseOwner) { renderLists(); renderRl(); paintSync(); }
        } catch { /* 跟随失败静默（下次 SSE 事件再拉） */ }
      });
    });
  } catch { /* SSE 不可用（代理/网络）：退化为手动刷新 */ }
}

let es = null;
let rlSel = new Set();        // 稍后读多选（键 = 条目 id；render 时清理失效键）
let undoBuf = null;           // { items, tombs } 删除撤销缓冲（5s）
let undoTimer = 0;
let batchAiAbort = null;   // { abort: AbortController, done: n, total: n }

/* ---------- 离线编辑（快照即状态）：工作副本落 localStorage，刷新/断网不丢 ---------- */
const LS_STATE = 'mxAppState';
function stateKey(uid) { return 'mxAppState:' + uid; }
function metaKey(uid) { return 'mxSyncMeta:' + uid; }
function isAbortErr(e) { return !!(e && e.kind === 'abort'); }
function ownerOk() { return !!(currentUid && storeOwnerId && currentUid === storeOwnerId); }

function persistState() {
  if (!snap || !storeOwnerId) return;
  const owner = storeOwnerId;
  try {
    localStorage.setItem(stateKey(owner), JSON.stringify({ snap, version, dirty, at: Date.now(), ownerId: owner }));
    localStorage.setItem(metaKey(owner), JSON.stringify({ ownerId: owner, serverVersion: version, updatedAt: Date.now() }));
  } catch { /* 配额满/隐私模式：丢弃持久化，仅影响离线恢复 */ }
}

function restoreStateForUid(uid) {
  snap = null; version = 0; dirty = false; storeOwnerId = uid;
  try {
    const raw = localStorage.getItem(stateKey(uid));
    if (raw) {
      const st = JSON.parse(raw);
      if (st && String(st.ownerId) === String(uid) && st.snap &&
          (st.snap.format === SYNC_FORMAT || st.snap.format === SYNC_FORMAT_LEGACY) &&
          !snapshotOwnerMismatch(st.snap, uid)) {
        snap = st.snap; version = Number(st.version) || 0; dirty = !!st.dirty;
        if (!dirty && Number(st.at) > 0) lastSyncAt = Number(st.at);
      }
    }
  } catch { /* 坏档忽略 */ }
  if (!snap) { seedEmpty(); version = 0; }   // 无本地 snap 时 version 必须归零，防条件 GET 304 空副本
}

// 旧全局 mxAppState 一次性迁移/隔离：能证明 ownerId===uid 才迁入；无 ownerId 一律改名隔离为 orphan，绝不加载给当前账号
function migrateLegacyState(uid) {
  if (legacyChecked || !uid) return;
  legacyChecked = true;
  try {
    const raw = localStorage.getItem(LS_STATE);
    if (!raw) return;
    let st = null;
    try { st = JSON.parse(raw); } catch { st = null; }
    if (st && st.ownerId && String(st.ownerId) === String(uid) && st.snap) {
      if (!localStorage.getItem(stateKey(uid))) {
        localStorage.setItem(stateKey(uid), JSON.stringify({
          snap: st.snap, version: Number(st.version) || 0, dirty: !!st.dirty, at: Number(st.at) || Date.now(), ownerId: uid,
        }));
      } else {
        localStorage.setItem('mxAppState:orphan:' + Date.now(), raw);
      }
    } else {
      localStorage.setItem('mxAppState:orphan:' + Date.now(), raw);
    }
    localStorage.removeItem(LS_STATE);
  } catch { /* 忽略 */ }
}

function clearPrivateHtmlCaches() {
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_PRIVATE_CACHE' });
    }
    if (window.caches && typeof caches.keys === 'function') {
      caches.keys().then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('app-') && k.endsWith('-html')).map((k) => caches.delete(k))
      )).catch(() => {});
    }
  } catch { /* ignore */ }
}

function teardownOwner({ keepUidState = true } = {}) {
  try { syncAbort.abort(); } catch { /* ignore */ }
  syncAbort = new AbortController();
  pushSeq++; editSeq++;
  clearTimeout(pushTimer); pushTimer = 0;
  clearTimeout(retryTimer); retryTimer = 0;
  if (es) { try { es.close(); } catch { /* ignore */ } es = null; }
  if (keepUidState && snap && storeOwnerId) persistState();
  snap = null; version = 0; dirty = false; storeOwnerId = null;
  retryAttempt = 0; retryPaused = false; lastPushFailed = false;
}

function handleSessionExpired() {
  if (navigator.onLine === false) { enterOfflineMode(); return; }
  teardownOwner({ keepUidState: true });
  currentUid = null; offlineMode = false;
  clearPrivateHtmlCaches();
  location.replace('/login?next=' + encodeURIComponent('/app'));
}

function setOfflineBanner(show) {
  let b = document.querySelector('[data-offline-banner]');
  if (show) {
    if (!b) {
      b = el('div', { class: 'mx-warn app-offline-banner', 'data-offline-banner': '1', role: 'status' }, tt('ap.offlineBanner'));
      const tabs = $('ap-tabs');
      if (tabs && tabs.parentNode) tabs.insertAdjacentElement('afterend', b);
      else (document.querySelector('.app-wrap') || document.body).prepend(b);
    }
  } else if (b) b.remove();
}

function pump() { pushChain = pushChain.then(() => doPush()).catch(() => {}); }

/* ---------- 启动 ---------- */
function ensureUserLinks(user) {
  const links = $('ap-links');
  if (links.querySelector('a[data-ap-acct="1"]')) {
    const hasConsole = links.querySelector('a[data-ap-console="1"]');
    if (user && (user.role ?? 'user') === 'admin' && !hasConsole) {
      const a = el('a', { href: '/console', text: 'Console' });
      a.dataset.apConsole = '1';
      const signBtn = links.querySelector('#ap-signout');
      links.insertBefore(a, signBtn);
    }
    return;
  }
  const acc = el('a', { href: '/account', text: tt('ap.title') === 'Workspace' ? 'Account' : '用户中心' });
  acc.dataset.apAcct = '1';
  links.append(acc);
  if (user && (user.role ?? 'user') === 'admin') {
    const a = el('a', { href: '/console', text: 'Console' });
    a.dataset.apConsole = '1';
    links.append(a);
  }
  const outBtn = el('button', { class: 'kt-btn', type: 'button', id: 'ap-signout' }, tt('ap.signOut'));
  outBtn.addEventListener('click', async () => {
    outBtn.disabled = true;
    teardownOwner({ keepUidState: true });
    currentUid = null; offlineMode = false;
    clearPrivateHtmlCaches();
    try { await api('/api/v2/auth/sign-out', { method: 'POST', body: {} }); } catch { /* 忽略 */ }
    location.replace('/login');
  });
  links.append(outBtn);
}

function setupUi() {
  if (uiReady) return;
  uiReady = true;
  $('ap-title').textContent = tt('ap.title');
  $('ap-tab-lists').textContent = '📋 ' + tt('ap.tab.lists');
  $('ap-tab-rl').textContent = '📑 ' + tt('ap.tab.rl');
  $('ap-addlist').textContent = tt('ap.addList');
  $('ap-addrl').textContent = tt('ap.addRl');
  $('ap-newlist').placeholder = tt('ap.newListPh');
  $('ap-newrl-url').placeholder = tt('ap.newUrlPh');
  $('ap-newrl-title').placeholder = tt('ap.newTitlePh');
  $('ap-show-archived-label').textContent = tt('ap.showArchived');
  $('ap-foot').textContent = tt('ap.foot');
  const filters = $('ap-rl-filters').querySelectorAll('button');
  filters[0].textContent = tt('ap.filter.all');
  filters[1].textContent = tt('ap.filter.unread');
  filters[2].textContent = tt('ap.filter.read');
  document.title = 'Moox · ' + tt('ap.title');

  ensureUserLinks(null);

  const langPill = $('ap-lang');
  langPill.textContent = lang === 'en' ? 'EN' : '中';
  langPill.addEventListener('click', () => toggleLang());
  const themeBtn = $('ap-theme');
  themeBtn.setAttribute('aria-label', 'Theme');
  const paintTheme = () => { themeBtn.textContent = getThemePref() === 'dark' ? '☀' : '🌙'; };
  themeBtn.addEventListener('click', () => { setThemePref(getThemePref() === 'dark' ? 'light' : 'dark'); applyTheme(); paintTheme(); });
  paintTheme();

  $('ap-tab-lists').addEventListener('click', () => showView('lists'));
  $('ap-tab-rl').addEventListener('click', () => showView('rl'));
  $('ap-addlist').addEventListener('click', addList);
  $('ap-newlist').addEventListener('keydown', (e) => { if (e.key === 'Enter') addList(); });
  $('ap-addrl').addEventListener('click', addRl);
  $('ap-newrl-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') addRl(); });
  $('ap-show-archived').addEventListener('change', (e) => { showArchived = e.target.checked; renderLists(); });
  $('ap-search').placeholder = tt('ap.searchPh');
  $('ap-search').addEventListener('input', (e) => {
    keyword = (e.target.value || '').trim();
    renderLists(); renderRl();
  });
  for (const b of filters) b.addEventListener('click', () => {
    rlFilter = b.dataset.filter;
    for (const x of filters) x.classList.toggle('active', x === b);
    renderRl();
  });
  filters[0].classList.add('active');

  // AI 批量总结按钮独立放在筛选 chips 轨道之外，避免挤压 chips 或混入横滚
  const batchAiBtn = el('button', { class: 'kt-btn', type: 'button', id: 'ap-batchai' }, tt('ap.batchAi'));
  batchAiBtn.addEventListener('click', () => batchAiSummarize());
  const batchRow = el('div', { class: 'app-batch-ai-row' }, batchAiBtn);
  $('ap-rl-filters').insertAdjacentElement('afterend', batchRow);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  let installEvt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvt = e;
    const btn = $('ap-install');
    if (btn) { btn.textContent = tt('ap.install'); btn.classList.remove('hidden'); }
  });
  $('ap-install').addEventListener('click', async () => {
    if (!installEvt) return;
    installEvt.prompt();
    await installEvt.userChoice.catch(() => {});
    installEvt = null;
    $('ap-install').classList.add('hidden');
  });

  window.addEventListener('online', () => { revalidateOnline().catch(() => {}); });
  window.addEventListener('offline', () => {
    offlineMode = true;
    setOfflineBanner(true);
    paintSync();
  });
}

async function enterOnlineUser(user) {
  const uid = String(user.id);
  if ((storeOwnerId && storeOwnerId !== uid) || (currentUid && currentUid !== uid)) {
    teardownOwner({ keepUidState: true });
    clearPrivateHtmlCaches();
  }
  currentUid = uid;
  offlineMode = false;
  setOfflineBanner(false);
  migrateLegacyState(uid);
  restoreStateForUid(uid);
  try { localStorage.setItem('mxAppLastUid', uid); } catch { /* 忽略 */ }
  ensureUserLinks(user);
  const mob = window.matchMedia('(max-width: 720px)').matches;
  showView(mob ? 'rl' : 'lists');
  renderLists(); renderRl(); paintSync();

  try {
    await pullSnapshot();
  } catch (e) {
    if (isAbortErr(e)) return;
    if (location.href.indexOf('/login') >= 0) return;
    offlineMode = true;
    setOfflineBanner(true);
    renderLists(); renderRl(); paintSync();
    return;
  }
  if (offlineMode) { setOfflineBanner(true); renderLists(); renderRl(); paintSync(); return; }
  if (dirty && ownerOk()) pump();
  showView(window.matchMedia('(max-width: 720px)').matches ? 'rl' : 'lists');
  renderLists(); renderRl(); paintSync();
  connectSse();
}

function enterOfflineMode() {
  teardownOwner({ keepUidState: true });
  currentUid = null;          // 未确认会话 → ownerOk() 恒 false，任何 push/pull/SSE 都被拦截
  offlineMode = true;
  let lastUid = null;
  try { lastUid = localStorage.getItem('mxAppLastUid'); } catch { /* 忽略 */ }
  if (lastUid) restoreStateForUid(lastUid);
  setOfflineBanner(true);
  showView(window.matchMedia('(max-width: 720px)').matches ? 'rl' : 'lists');
  renderLists(); renderRl(); paintSync();
}

async function revalidateOnline() {
  if (navigator.onLine === false) { offlineMode = true; setOfflineBanner(true); paintSync(); return; }
  let sess = null;
  try { sess = await api('/api/v2/auth/get-session', { timeoutMs: 12000 }); }
  catch { offlineMode = true; setOfflineBanner(true); paintSync(); return; }
  const user = sess && sess.ok && sess.json ? sess.json.user : null;
  if (!user || !user.id) {
    if (sess && (sess.status === 401 || sess.ok)) {
      teardownOwner({ keepUidState: true }); currentUid = null; clearPrivateHtmlCaches();
      location.replace('/login?next=' + encodeURIComponent('/app'));
    }
    return;
  }
  if (currentUid !== String(user.id) || storeOwnerId !== String(user.id)) {
    await enterOnlineUser(user);
    return;
  }
  offlineMode = false; setOfflineBanner(false);
  clearTimeout(retryTimer); retryTimer = 0; retryAttempt = 0; retryPaused = false;
  paintSync();
  try { await pullSnapshot(); } catch { offlineMode = true; setOfflineBanner(true); paintSync(); return; }
  renderLists(); renderRl(); paintSync();
  if (dirty && ownerOk()) pump();
  connectSse();
}

async function main() {
  setupUi();

  let sess = null, netErr = false;
  if (navigator.onLine !== false) {
    try { sess = await api('/api/v2/auth/get-session', { timeoutMs: 15000 }); }
    catch { netErr = true; }
  } else netErr = true;

  const user = sess && sess.ok && sess.json ? sess.json.user : null;
  if (user && user.id && !netErr) {
    await enterOnlineUser(user);
    return;
  }
  // 只有在线且明确 401 或 get-session 200 无 user 才跳 /login；网络错误/超时/5xx/离线一律留在 /app
  const explicitUnauth = sess && (sess.status === 401 || (sess.ok && (!sess.json || !sess.json.user)));
  if (explicitUnauth && navigator.onLine !== false && !netErr) {
    clearPrivateHtmlCaches();
    location.replace('/login?next=' + encodeURIComponent('/app'));
    return;
  }
  enterOfflineMode();
}

main().catch((e) => toast(String(e && e.message), false));
