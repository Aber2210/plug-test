// Moox 后台消息路由 + 右键菜单（一级平铺入口 +「更多收纳」子项，构建见 js/sw/menus.js）
// 由 service_worker.js 末尾 import（模块形式，共享 SW 生命周期）
import * as auth from './auth.js';
import * as sync from './sync.js';
import * as ai from './ai.js';
import { getReadLater, setReadLater, addReadLater, addRlTombstones, getRlTombstones, getSettings, saveSettings, openDb, uid,
         getActiveAi, withRlLock, dbGetAll, dbPut, storageGet, storageSet, now, nextListId, normalizeListId, errMsg, RL_TOMBSTONE_KEY, normalizeUrl } from './common.js';
import { bgT, buildContextMenus, refreshNoteMenuEnabled, setPageMenuEnabled, setSwLang } from './sw/menus.js';
import { siteSelectorFor, CHALLENGE_RE, GENERIC_SELECTORS } from './site-rules.js';
import { purgeExpiredTrash, purgeExpiredTrashThrottled, updateListTombstones, withListTombstones } from './sw/trash.js';
import { touchList, listVer } from '../shared/sync-list-merge.js';
import { rlCacheGet, rlCachePut, rlCacheDrop, rlCacheClearAll, rlCacheStats } from './rl-cache.js';
import { extractReadableBlocks } from './extract-blocks.js';
import { dbgInit, dbgWarn } from './debug-log.js';   // batch-05 B1：静默吞咽点留痕（storage 开关 mooxDebugLog）
import { isValidUrl } from '../client-core/url.js';

const MAIN_PAGE = 'moox.html';

// ---------------- 变更触发即时同步（B4） ----------------
// 本地数据变更后 30 秒（去抖一次性 alarm）执行一次 autoSyncIfEnabled；
// 最小间隔 55s 护栏（60s 节流窗口留 5s 触发容差，见 AUTO_SYNC_GUARD_MS）防抖动。周期轮询从 30 分钟缩到 5 分钟（304/乐观锁保护下成本极低）。
let autoSyncPending = false;
let lastAutoSyncAt = 0;
// N-09：alarm 触发时刻可能比预定边界早几毫秒（调度/时钟粒度），严格 `< 60000` 会让这次
// 推送被丢弃且不再重排 → 本地变更最多等 5 分钟。护栏留 5s 容差。
const AUTO_SYNC_WINDOW_MS = 60000;
const AUTO_SYNC_GUARD_MS = 55000;
let remotePullInFlight = false;   // SSE 触发的远端拉取进行中标记（多页并发合并）

// SW 冷启动即预热设置：errMsg 语言缓存（_errLang）随 getSettings 刷新，避免唤醒后
// 首个请求的错误文案落在默认语言（v4.18.1 实测：冷启动后首个空字段登录报中文）。
// 非 await，不阻塞监听器注册（MV3 禁顶层 await）。
getSettings().catch((e) => dbgWarn('settings', '预热设置失败', e?.message ?? e));
dbgInit();   // batch-05 B1：debug 日志开关预热（fire-and-forget）

function scheduleAutoSync() {
  if (autoSyncPending) return;
  // batch-07 F-10：落在 60s 节流窗口内时旧实现直接 return（既不建 alarm 也不重排），
  // 窗口内的本地变更只能等 5 分钟周期 → 与手册「本地变更后 30 秒去抖推送」不符。
  // 改为把本次推送排到窗口边界（handler 的 55s 护栏见下方 alarm 监听）。
  const since = Date.now() - lastAutoSyncAt;
  const delayMs = since < AUTO_SYNC_WINDOW_MS ? (AUTO_SYNC_WINDOW_MS - since) : 30000;
  autoSyncPending = true;
  try {
    chrome.alarms.create('kt-autosync-once', { delayInMinutes: delayMs / 60000 });
  } catch (e) { autoSyncPending = false; dbgWarn('autosync', 'alarm 创建失败', e?.message ?? e); }
}

// ---------------- 页面实时跟随：SW 侧数据变更后广播 ----------------
// IndexedDB 没有变更事件：右键菜单/快捷键收纳、同步 pull、自动 AI 总结等写入都发生在 SW，
// 已打开的扩展页原本感知不到。广播 mx-data-changed（data=变更的数据域），
// 主页监听 'lists'、稍后读页监听 'readlater'。发送目标无接收方是常态（没开对应页），静默即可。
const notifyPages = (what) => {
  try { chrome.runtime.sendMessage({ type: 'mx-data-changed', data: what }, () => void chrome.runtime.lastError); }
  catch { /* 忽略 */ }
};

// AI 会话云端变更中继（B32）：SSE ai 域事件 → 广播 ai-chats，助手页监听后自行拉取合并
// （合并在 aipage.js，SW 不经手会话数据）；连续事件防抖合并。
let aiChangedTimer = 0;

// 右键菜单操作缺少可见反馈（用户报"右键加入阅读列表无效"）：徽标短暂闪一下再恢复真实计数
let badgeFlashTimer = 0;
async function flashBadge(text, color) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: color || '#30a46c' });
    await chrome.action.setBadgeText({ text });
    clearTimeout(badgeFlashTimer);
    badgeFlashTimer = setTimeout(() => { updateReadLaterBadge().catch(() => {}); }, 1400);
  } catch { /* 忽略 */ }
}

// 保存时把当前标签页的渲染后 DOM 写入本地读者缓存（2026-11-28，U-A）：
// 反爬站点在 SW 里直抓会被拦，但用户浏览器已通过验证——此时直接留存 DOM，后续阅读/总结零抓取。
async function cacheTabDom(tabId, id, url) {
  if (tabId == null || !id) return false;
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const html = document.documentElement ? document.documentElement.outerHTML : '';
        const text = (document.body && document.body.innerText) || '';
        return { html: html.slice(0, 800000), text: text.slice(0, 40000) };
      },
    });
    const v = r && r.result;
    if (!v || !v.html || v.html.length < 500) return false;
    await rlCachePut(id, url, { html: v.html, text: v.text, rawLen: v.html.length });
    return true;
  } catch { return false; }
}

// 页面资格检测（2026-11-29）：只有"像文章"的页面才允许「稍后阅读此页面 / AI 总结此页面」。
// P-109：Map 键改为单 tab.id，value 存 { url, ok, at }；命中必须 url 一致且 30s 内，
// 导航换 URL 覆盖同一 tabId 键；标签关闭/替换删除键，Map 大小恒 ≤ 打开标签数。
const pageEligibleCache = new Map(); // key tab.id -> { url, ok, at }
async function tabEligible(tab) {
  if (!tab || tab.id == null || !tab.url || !isValidUrl(tab.url)) return false;
  const key = tab.id;
  const hit = pageEligibleCache.get(key);
  if (hit && hit.url === tab.url && Date.now() - hit.at < 30000) return hit.ok;
  let ok = false;
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (generic) => {
        const body = document.body;
        if (!body) return false;
        const txt = body.innerText || '';
        const text = txt.replace(/\s+/g, '');
        if (/安全验证|访问行为触发了安全机制|Just a moment|Checking your browser/i.test(txt.slice(0, 500))) return false;
        let strong = !!document.querySelector('article');
        try {
          const og = document.querySelector('meta[property="og:type"]');
          if (og && /article/i.test(og.getAttribute('content') || '')) strong = true;
          if (document.querySelector('meta[property="article:published_time"], meta[name="author"]')) strong = true;
          for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
            if (/"(Article|NewsArticle|BlogPosting)"/.test(s.textContent || '')) { strong = true; break; }
          }
        } catch { /* 忽略 */ }
        const minLen = strong ? 250 : 600;
        if (text.length < minLen) return false;
        let linkLen = 0;
        for (const a of document.querySelectorAll('a')) linkLen += (a.innerText || '').length;
        const density = linkLen / Math.max(1, text.length);
        if (density > (strong ? 0.5 : 0.45)) return false;
        if (strong) return true;
        const pCount = document.querySelectorAll('p').length;
        const hasMain = !!document.querySelector('main, [role="main"], ' + generic);
        return hasMain || pCount >= 5;
      },
      args: [GENERIC_SELECTORS],
    });
    ok = !!(r && r.result);
  } catch { ok = false; }
  pageEligibleCache.set(key, { url: tab.url, ok, at: Date.now() });
  return ok;
}
try {
  chrome.tabs.onRemoved?.addListener((tabId) => { pageEligibleCache.delete(tabId); });
  chrome.tabs.onReplaced?.addListener((addedTabId, removedTabId) => { pageEligibleCache.delete(removedTabId); });
} catch { /* SW 回收边界 */ }

let menuEligTimer = 0;
async function refreshPageMenuByTab(tab) {
  clearTimeout(menuEligTimer);
  menuEligTimer = setTimeout(async () => {
    const ok = await tabEligible(tab).catch(() => false);
    setPageMenuEnabled(ok);
  }, 250);
}
try {
  chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    try { const tab = await chrome.tabs.get(tabId); await refreshPageMenuByTab(tab); } catch { /* 忽略 */ }
  });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.status === 'complete' || info.url) refreshPageMenuByTab(tab);
  });
} catch { /* SW 回收边界 */ }

// ---------------- 稍后读待读角标（工具栏图标 + 通知反馈） ----------------
async function updateReadLaterBadge() {
  try {
    const items = await getReadLater();
    const pending = items.filter((x) => !x.readAt).length;
    if (pending > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: '#5b8cff' });
      await chrome.action.setBadgeText({ text: String(pending) });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch { /* 角标失败不影响功能 */ }
}


// ---------------- 遗留 moox 库迁移（P0 修复兜底） ----------------
// 历史注（batch-06 C1 已终结）：v4.10.0 时代曾存在 `moox` 库与 `keptab` 库双库分裂
//（v4.10 前遗留核心写 moox、页面读 keptab，SW 启动并入 keptab）——batch-06 已统一为 `moox` 单库。
async function migrateLegacyMooxDb() {
  try {
    const { mxLegacyDbMigrated } = await storageGet({ mxLegacyDbMigrated: false });
    if (mxLegacyDbMigrated) return;
    const legacyLists = await new Promise((resolve) => {
      // 先查存在再打开：盲目 open 会凭空创建一个空的遗留库
      indexedDB.databases().then((dbs) => {
        if (!dbs.some((d) => d.name === 'moox')) { resolve([]); return; }
        const req = indexedDB.open('moox');
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('lists')) { db.close(); resolve([]); return; }
          const tx = db.transaction('lists', 'readonly');
          const rq = tx.objectStore('lists').getAll();
          rq.onsuccess = () => { db.close(); resolve(rq.result || []); };
          rq.onerror = () => { db.close(); resolve([]); };
        };
        req.onerror = () => resolve([]);
      }).catch(() => resolve([]));
    });
    if (legacyLists.length) {
      const local = await dbGetAll();
      const have = new Set(local.map((l) => String(l._id)));
      let n = 0;
      for (const l of legacyLists) {
        if (!l || l._id === undefined || have.has(String(l._id))) continue;
        const rec = Object.assign({}, l);
        if (typeof rec._id !== 'number') rec._id = normalizeListId(rec._id);
        await dbPut(rec);
        n++;
      }
      if (n) console.info('[migrate] 已从遗留 moox 库迁回清单:', n);
    }
    await storageSet({ mxLegacyDbMigrated: true });
  } catch (e) { dbgWarn('migrate', '迁移失败，下次 SW 唤醒自动重试', e?.message ?? e); }
}
migrateLegacyMooxDb();

// ---------------- 消息路由 ----------------
// /api/v2/me/usage 合并响应适配（02 §4.2）：旧消费方（readlater 权益门控 / options 门控）
// 读取 `.subscription.features`——在合并响应上附 subscription 视图别名，字段一一映射，
// 消费方零改动。account.js 直接读顶层字段（plan/ai/features），两种取法同源等价。
const withSubView = (u) => (u && u.plan !== undefined ? Object.assign({}, u, {
  subscription: {
    plan: u.plan, planName: u.planName, status: u.status, periodEnd: u.periodEnd,
    ai: u.ai, features: u.features,
  },
}) : u);

// ---------------- WP5：导入清洗、清单原子导入、批量稍后读与 IDB add 冲突重试 ----------------
const isHttpUrl = (u) => {
  if (typeof u !== 'string' || !u) return false;
  try { const p = new URL(u).protocol; return p === 'http:' || p === 'https:'; } catch { return false; }
};
const finiteNonNeg = (v, dflt) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : dflt; };

// A-111：单一纯清洗函数，供 readlater.importMerge / replaceAll / addBatch / 预览 / 同步入口共用。
// 严格 http(s) URL 解析；id 归一为 String；字符串限长；tags 强制字符串数组去重 ≤20；时间戳有限非负。
export function sanitizeReadLaterItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const url = String(raw.url ?? '').trim();
  if (!isHttpUrl(url)) return null;
  if (raw.id === undefined || raw.id === null || String(raw.id).trim() === '') return null;
  const id = String(raw.id).slice(0, 128);
  const addedAt = finiteNonNeg(raw.addedAt, finiteNonNeg(raw.createdAt, now())) || now();
  const updatedAt = finiteNonNeg(raw.updatedAt, 0) || addedAt;
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((x) => String(x).trim()).filter(Boolean))].slice(0, 20) : [];
  const out = {
    id, url,
    title: String(raw.title || url).slice(0, 500),
    addedAt, updatedAt,
    readAt: finiteNonNeg(raw.readAt, 0),
    tags,
    note: raw.note == null ? '' : String(raw.note).slice(0, 2000),
    aiSummary: raw.aiSummary == null ? '' : String(raw.aiSummary).slice(0, 50000),
    groupId: raw.groupId == null ? '' : String(raw.groupId).slice(0, 128),
  };
  if (raw.order !== undefined && Number.isFinite(Number(raw.order))) out.order = Number(raw.order);
  if (raw.favIconUrl) out.favIconUrl = String(raw.favIconUrl).slice(0, 2000);
  return out;
}

const rlVerOf = (x) => Number((x && (x.updatedAt || x.addedAt)) || 0) || 0;

// 在 withRlLock 内完成一次 O(n+k) 批量添加：预计算 normalizedUrl Set，O(1) 去重并同步维护 Set。
async function addReadLaterBatchInLock(rawItems) {
  const input = Array.isArray(rawItems) ? rawItems : [];
  let items = await getReadLater();
  const seenUrls = new Set(items.map((x) => normalizeUrl(x.url)));
  let added = 0, duplicated = 0, invalid = 0;
  const entries = [];
  for (const raw of input) {
    const rawUrl = raw && typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!isHttpUrl(rawUrl)) { invalid++; continue; }
    const url = normalizeUrl(rawUrl);
    if (seenUrls.has(url)) { duplicated++; continue; }
    seenUrls.add(url);
    const t = now();
    const tags = Array.isArray(raw.tags)
      ? [...new Set(raw.tags.map((x) => String(x).trim()).filter(Boolean))].slice(0, 20) : [];
    const entry = {
      id: uid(), url, title: String(raw.title || url).slice(0, 500),
      addedAt: t, updatedAt: t, readAt: 0, tags,
      note: raw.note == null ? '' : String(raw.note).slice(0, 2000),
      aiSummary: '',
    };
    if (raw.groupId) entry.groupId = String(raw.groupId).slice(0, 128);
    items.unshift(entry);   // 与逐条 addReadLater 的 unshift 顺序一致
    entries.push(entry);
    added++;
  }
  if (added) await setReadLater(items);
  return { added, skipped: duplicated + invalid, duplicated, invalid,
    entries: entries.map((e) => ({ id: e.id, url: e.url, title: e.title })) };
}

// A-122：新建清单统一走 IDB objectStore.add，捕获 ConstraintError 后重新 nextListId() 重试（最多 maxRounds 轮）。
// 批量记录先在内存维护已用 ID Set 预去重，再按轮次单事务写入（冲突请求 preventDefault 不中止整批其余记录）。
async function idbAddNewBatchOnce(db, records) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction('lists', 'readwrite'); } catch (e) { reject(e); return; }
    const store = tx.objectStore('lists');
    const failedIdx = [];
    records.forEach((rec, i) => {
      const req = store.add(rec);
      req.onerror = (ev) => {
        if (req.error && req.error.name === 'ConstraintError') {
          failedIdx.push(i);
          try { ev.preventDefault(); ev.stopPropagation(); } catch { /* 忽略 */ }
        }
      };
    });
    tx.oncomplete = () => resolve(failedIdx);
    tx.onerror = () => reject(tx.error || new Error('清单 add 事务失败'));
    tx.onabort = () => reject(tx.error || new Error('清单 add 事务中止'));
  });
}

async function addNewListRecords(rawRecords, maxRounds = 8) {
  if (!rawRecords.length) return [];
  const db = await openDb();
  const existing = await dbGetAll();
  const usedIds = new Set(existing.map((l) => String(l._id)));
  const allocId = () => {
    for (let i = 0; i < 100000; i++) {
      const id = nextListId();
      if (!usedIds.has(String(id))) { usedIds.add(String(id)); return id; }
    }
    throw new Error('无法分配唯一清单 ID');
  };
  const records = rawRecords.map((r) => Object.assign({}, r));
  for (const r of records) r._id = allocId();
  let pending = records.map((_, i) => i);
  for (let round = 0; round < maxRounds && pending.length; round++) {
    const conflictPos = await idbAddNewBatchOnce(db, pending.map((i) => records[i]));
    if (!conflictPos.length) { pending = []; break; }
    pending = conflictPos.map((pos) => pending[pos]);
    for (const i of pending) records[i]._id = allocId();   // 冲突项重新生成 nextListId 再重试
  }
  if (pending.length) throw new Error('清单 ID 冲突重试超限');
  return records;
}

// A-110：清单导入在 SW 内统一串行锁 + 墓碑锁队列完成，options.js 不再在页面上下文直改 IDB/清墓碑。
let _listImportQueue = Promise.resolve();
function withListImportLock(fn) {
  const p = _listImportQueue.then(fn, fn);
  _listImportQueue = p.catch(() => {});
  return p;
}

function sanitizeImportedList(raw, { overwrite = false, nowTs = now() } = {}) {
  const rawTabs = Array.isArray(raw && raw.tabs) ? raw.tabs : [];
  const tabs = rawTabs.filter((tb) => tb && typeof tb.url === 'string' && isHttpUrl(tb.url.trim()))
    .map((tb) => Object.assign({}, tb, { url: tb.url.trim(), title: String(tb.title || tb.url).slice(0, 500) }));
  const t0 = finiteNonNeg(raw.time, nowTs) || nowTs;
  const out = Object.assign({}, raw, {
    _id: (typeof raw._id === 'number' && Number.isSafeInteger(raw._id) && raw._id > 0) ? raw._id : normalizeListId(raw._id),
    title: raw.title == null ? '' : String(raw.title).slice(0, 500),
    tabs, urls: tabs.map((tb) => tb.url),
    time: t0,
    createdAt: finiteNonNeg(raw.createdAt, t0) || t0,
    tags: Array.isArray(raw.tags) ? [...new Set(raw.tags.map((x) => String(x).trim()).filter(Boolean))].slice(0, 20) : [],
    updatedAt: overwrite ? nowTs : (listVer(raw) || t0),
  });
  return out;
}

function idbWriteListsTx(records, deleteKeys = []) {
  return new Promise((resolve, reject) => {
    openDb().then((db) => {
      let tx;
      try { tx = db.transaction('lists', 'readwrite'); } catch (e) { reject(e); return; }
      const store = tx.objectStore('lists');
      for (const k of deleteKeys) store.delete(k);
      for (const rec of records) store.put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('清单批量写入事务失败'));
      tx.onabort = () => reject(tx.error || new Error('清单批量写入事务中止'));
    }).catch(reject);
  });
}

async function importListsAtomic({ lists = [], mode = 'merge', domainLists = true } = {}) {
  const rawIn = Array.isArray(lists) ? lists : [];
  if (!domainLists) return { count: 0, added: 0, updated: 0, deleted: 0, skipped: 0 };
  const nowTs = now();
  if (mode === 'overwrite') {
    // 先算导入 ID 集：对“原有但不在导入集合”的本地 ID 写 now 墓碑（与已有取 max，绝不清空 map）；
    // 导入项 updatedAt 规范化为 now，并清除“导入集合内同 id”的本地旧墓碑（该项已恢复存活）。
    let summary = null;
    await withListImportLock(() => updateListTombstones(async (draftTombs) => {
      const cur = await dbGetAll();
      const curByKey = new Map(cur.map((l) => [String(l._id), l._id]));
      const map = new Map();
      for (const raw of rawIn) {
        if (!raw || typeof raw !== 'object') continue;
        const s = sanitizeImportedList(raw, { overwrite: true, nowTs });
        map.set(String(s._id), s);   // 同 id 文件内后项覆盖前项（同 Set 去重）
      }
      const incomingIds = new Set(map.keys());
      let deleted = 0, added = 0, updated = 0;
      for (const [k, origId] of curByKey) {
        if (!incomingIds.has(k)) {
          draftTombs[k] = Math.max(Number(draftTombs[k]) || 0, nowTs);
          deleted++;
        } else delete draftTombs[k];
      }
      for (const [k] of map) { if (curByKey.has(k)) updated++; else added++; }
      const records = [...map.values()];
      const toDeleteKeys = [...curByKey.entries()].filter(([k]) => !incomingIds.has(k)).map(([, v]) => v);
      await idbWriteListsTx(records, toDeleteKeys);
      summary = { count: records.length, added, updated, deleted, skipped: Math.max(0, rawIn.length - records.length) };
    }));
    return summary;
  }
  if (mode === 'append') {
    return await withListImportLock(async () => {
      const records = [];
      for (const raw of rawIn) {
        if (!raw || typeof raw !== 'object') continue;
        const s = sanitizeImportedList(raw, { overwrite: false, nowTs });
        s.updatedAt = nowTs;
        records.push(s);
      }
      const written = await addNewListRecords(records);   // objectStore.add + ConstraintError 重试 + Set 去重
      return { count: written.length, added: written.length, updated: 0, deleted: 0, skipped: rawIn.length - written.length };
    });
  }
  // merge：按 listVer 合并，受墓碑抑制；单事务一次写 winners，不在页面循环 dbPut
  return await withListImportLock(async () => {
    const cur = await dbGetAll();
    const curMap = new Map(cur.map((l) => [String(l._id), l]));
    const stage = new Map();
    for (const raw of rawIn) {
      if (!raw || typeof raw !== 'object') continue;
      const s = sanitizeImportedList(raw, { overwrite: false, nowTs });
      const k = String(s._id), prev = stage.get(k);
      if (!prev || listVer(s) >= listVer(prev)) stage.set(k, s);
    }
    let skippedOlder = 0;
    const winners = [];
    // 在墓碑锁内一次性读取墓碑快照（只读不写），写入 winners 单事务
    const tombsSnapshot = await withListTombstones(async () => {
      try { const r = await storageGet({ mxListTombstones: {} }); return r.mxListTombstones || {}; } catch { return {}; }
    });
    for (const [k, item] of stage) {
      const t = tombsSnapshot[k];
      if (typeof t === 'number' && t > listVer(item)) { skippedOlder++; continue; }
      const ex = curMap.get(k);
      if (ex && listVer(item) < listVer(ex)) { skippedOlder++; continue; }
      winners.push(item);
    }
    if (winners.length) await idbWriteListsTx(winners, []);
    const added = winners.filter((w) => !curMap.has(String(w._id))).length;
    return { count: winners.length, added, updated: winners.length - added, deleted: 0,
      skipped: rawIn.length - winners.length, skippedOlder };
  });
}

// A-112：纯函数计算删除分组后的分组数组（子分组上提到被删组 parentId || ''），并强制树不变量：
// 任何非空 parentId 必须在结果组 ID 集合内、无自环、无环。
export function computeGroupDeletion(groups, groupId) {
  const arr = Array.isArray(groups) ? groups : [];
  const target = arr.find((g) => g && String(g.id) === String(groupId));
  const liftTo = target ? String(target.parentId || '') : '';
  const out = [];
  for (const g of arr) {
    if (!g || String(g.id) === String(groupId)) continue;
    const copy = Object.assign({}, g);
    copy.parentId = (copy.parentId || '') === groupId || String(copy.parentId || '') === String(groupId) ? liftTo : String(copy.parentId || '');
    out.push(copy);
  }
  const ids = new Set(out.map((g) => String(g.id)));
  const byId = new Map(out.map((g) => [String(g.id), g]));
  for (const g of out) {
    const pid = String(g.parentId || '');
    if (pid && (!ids.has(pid) || pid === String(g.id))) g.parentId = '';
  }
  // 环检测（防御存量脏 parentId）：沿父链走，发现环则断开当前节点父链
  for (const start of out) {
    const path = new Set();
    let cur = start;
    while (cur) {
      const cid = String(cur.id);
      if (path.has(cid)) { start.parentId = ''; break; }
      path.add(cid);
      const pid = String(cur.parentId || '');
      cur = pid ? byId.get(pid) : null;
      if (cur && path.has(String(cur.id))) { cur.parentId = ''; break; }
    }
  }
  return out;
}

async function deleteGroupAtomic(groupId) {
  let result;
  await withRlLock(async () => {
    const s = await getSettings();
    const nextGroups = computeGroupDeletion(s.rlGroups || [], groupId);
    const stamp = now();
    const items = await getReadLater();
    for (const it of items) {
      if (String(it.groupId || '') === String(groupId)) { it.groupId = ''; it.updatedAt = stamp; }
    }
    // 锁内一次写 items + 一次 saveGroups（saveSettings），中途失败不留页面侧 N 次半改状态
    await setReadLater(items);
    await saveSettings({ rlGroups: nextGroups });
    result = { items, groups: nextGroups };
  });
  updateReadLaterBadge();
  notifyPages('readlater');
  scheduleAutoSync();
  return result;
}

// A-118：摘要写回锁内 helper（不自行加锁）与加锁 wrapper 分离，杜绝嵌套 withRlLock 死锁。
async function writeSummaryToReadLaterInLock({ id = null, url = '', summary = '' }) {
  const items = await getReadLater();
  let hit = null;
  if (id !== null && id !== undefined && id !== '') hit = items.find((x) => String(x.id) === String(id)) || null;
  if (!hit && url) {
    const key = normalizeUrl(url);
    hit = items.find((x) => normalizeUrl(x.url) === key) || null;
  }
  if (!hit) return false;
  hit.aiSummary = String(summary ?? '');
  hit.updatedAt = now();
  await setReadLater(items);
  return true;
}
function afterSummaryWritten() {
  notifyPages('readlater');
  scheduleAutoSync(); // aiSummary 进同步快照
}
export async function writeSummaryToReadLater(target) {
  const ok = await withRlLock(() => writeSummaryToReadLaterInLock(target || {}));
  if (ok) afterSummaryWritten();
  return ok;
}

const handlers = {
  'alive': async () => 'alive',
  // ---- 便签收纳（主页空状态引导等页面入口复用右键菜单同一实现） ----
  'notes.storeAll': async () => storeCurrentWindow(),
  // ---- 订阅（v4.12.0；v5 起统一走 /api/v2/me/usage 合并响应 + /api/v2/plans、/api/v2/orders） ----
  'subscription.get': () => auth.getUsage().then(withSubView),
  'subscription.plans': () => auth.getPlans(),
  'subscription.order': (d) => auth.createOrder((d || {}).plan, (d || {}).period || 'month', (d || {}).channel, (d || {}).clientRequestId),
  // ---- AI（F2 v4.17：服务端下发模型列表；页面统一经 SW 走，附会话令牌鉴权） ----
  'ai.models': () => ai.serverAiModels(),
  // ---- 稍后读 ----
  'readlater.add': async (d) => {
    const r = await addReadLater(d);
    updateReadLaterBadge();
    notifyPages('readlater');
    scheduleAutoSync();
    // rlAutoSummarize：新条目自动 AI 总结（后台执行，不阻塞返回）。
    // F2 v4.17：AI 走账号服务器代理，getActiveAi 为 async——未登录/未配置时抛 401，
    // 此时静默跳过（不打扰用户），页内手动总结仍会给出明确报错
    if (r && !r.duplicated && r.entry) {
      // 阶段 B：保存即预解析（rightread 模式，fire-and-forget）——首读零等待 + 跨设备内容就绪
      ai.prefetchServerArticle(r.entry.url).catch((e) => dbgWarn('ai-prefetch', '预取失败', r.entry.url, e?.message ?? e));
      getSettings().then(async (s) => {
        if (s.rlAutoSummarize !== 'on') return;
        try {
          const act = await getActiveAi(s);
          if (!act || !act.apiKey) return;
          await ai.summarizeReadLaterItem({ id: r.entry.id });
          updateReadLaterBadge(); notifyPages('readlater');
        } catch (e) { dbgWarn('ai-summary', '自动总结跳过（未登录/服务不可用）', e?.message ?? e); }
      }).catch(() => {});
    }
    return r;
  },
  'readlater.list': () => getReadLater(),
  // P-110：批量加稍后读一次锁一次写一次广播，Set 预去重 O(n+k)，只回传摘要
  'readlater.addBatch': async (d) => {
    const r = await withRlLock(() => addReadLaterBatchInLock((d || {}).items));
    if (r.added) { updateReadLaterBadge(); notifyPages('readlater'); scheduleAutoSync(); }
    return r;
  },
  // A-111：预览与确认共用同一 sanitizeReadLaterItem（预览返回清洗后条目，确认直接提交该数组）
  'readlater.previewImport': (d) => {
    const rawIn = Array.isArray((d || {}).items) ? (d || {}).items : [];
    const clean = [];
    for (const r of rawIn) { const s = sanitizeReadLaterItem(r); if (s) clean.push(s); }
    // 同 id 去重与 importMerge 合并后的有效条数口径一致（预览展示去重后有效数）
    const dedup = new Map();
    for (const s of clean) { const k = String(s.id), p = dedup.get(k); if (!p || s.updatedAt >= p.updatedAt) dedup.set(k, s); }
    return { items: [...dedup.values()], total: rawIn.length, valid: dedup.size, skipped: rawIn.length - dedup.size };
  },
  // A-110/A-122：清单导入/覆盖/追加统一经 SW 原子服务（列表锁 + 墓碑锁 + 单事务写入）
  'lists.import': async (d) => {
    const r = await importListsAtomic(d || {});
    notifyPages('lists');
    scheduleAutoSync();
    return r;
  },
  // 阶段 C：阅读缓存用量/清除（设置页「阅读缓存」组；Stow 模式 visible+clearable）
  'rl.cacheStats': () => rlCacheStats(),
  'rl.cacheClear': async () => { await rlCacheClearAll(); return { ok: true }; },
  'readlater.remove': ({ id }) => withRlLock(async () => {
    // P-110：锁内只读一次全表，find 与 filter 共用同一数组；id 按 String 归一比较
    const cur = await getReadLater();
    const key = String(id);
    const removed = cur.find((x) => String(x.id) === key);
    const items = cur.filter((x) => String(x.id) !== key);
    if (removed) await addRlTombstones([removed.id]); // 删除墓碑：防云端 pull 复活
    await setReadLater(items);
    rlCacheDrop(id).catch(() => {});   // 阶段 A：阅读缓存随条目删除
    if (removed && /^https?:/i.test(removed.url)) {
      ai.deleteServerArticle(removed.url).catch(() => {});   // 阶段 B：服务端全文/资产清理（fire-and-forget）
    }
    updateReadLaterBadge();
    notifyPages('readlater');
    scheduleAutoSync();
    return items;
  }),
  'readlater.clear': () => withRlLock(async () => {
    const items = await getReadLater();
    await addRlTombstones(items.map((x) => x.id));
    await setReadLater([]);
    rlCacheClearAll().catch(() => {});   // 阶段 A：全清时阅读缓存一并清空
    updateReadLaterBadge(); notifyPages('readlater'); scheduleAutoSync(); return [];
  }),
  // 导入合并（v4.18.1：此前设置页在页面上下文直接整包读改写 readlater，绕过 withRlLock——
  // 与 SW 侧自动 AI 总结/同步 pull 的写入存在丢失更新窗口。移入 SW 后与所有其他稍后读
  // 写入在同一锁内串行；合并语义不变：按 id 取 updatedAt 新者，墓碑防复活）
  'readlater.importMerge': async ({ items } = {}) => {
    const r = await withRlLock(async () => {
      const rawIn = Array.isArray(items) ? items : [];
      const total = rawIn.length;
      // 先经同一 sanitizeReadLaterItem 清洗（拒绝 javascript:/data:/vbscript:、归一 String(id) 与字段类型）
      const stage = new Map();
      for (const raw of rawIn) {
        const s = sanitizeReadLaterItem(raw);
        if (!s) continue;
        const k = String(s.id), prev = stage.get(k);
        if (!prev || rlVerOf(s) >= rlVerOf(prev)) stage.set(k, s);
      }
      const curRl = await getReadLater();
      const map = new Map(curRl.map((x) => [String(x.id), x]));
      const tombs = await getRlTombstones();
      let merged = 0, added = 0, updated = 0;
      for (const [key, s] of stage) {
        if (typeof tombs[key] === 'number' && tombs[key] >= rlVerOf(s)) continue;
        const ex = map.get(key);
        if (ex && rlVerOf(s) < rlVerOf(ex)) continue;
        if (ex) updated++; else added++;
        map.set(key, s);
        merged++;
      }
      if (merged) await setReadLater(Array.from(map.values()));
      return { merged, added, updated, skipped: total - merged, total };
    });
    updateReadLaterBadge();
    notifyPages('readlater');
    scheduleAutoSync(); // A-111：导入合并后触发 30s 去抖自动同步（每次调用一次）
    return r;
  },
  // A-110 覆盖导入：真覆盖语义 = 对“原有但不在导入集”的本地 ID 写 now 墓碑（取 max）并保留全部既有墓碑，
  // 不再清空墓碑 map；导入集合内同 id 条目清除自身旧墓碑并刷新 updatedAt=now，保证不被旧墓碑误杀。
  'readlater.replaceAll': async ({ items } = {}) => {
    const r = await withRlLock(async () => {
      const rawIn = Array.isArray(items) ? items : [];
      const nowTs = now();
      const map = new Map();
      for (const raw of rawIn) {
        const s = sanitizeReadLaterItem(raw);
        if (!s) continue;
        s.updatedAt = nowTs;
        map.set(String(s.id), s);
      }
      const incoming = [...map.values()];
      const cur = await getReadLater();
      const prevTombs = await getRlTombstones();
      const nextTombs = Object.assign({}, prevTombs);
      const incomingIds = new Set(map.keys());
      let deleted = 0;
      for (const x of cur) {
        const k = String(x.id);
        if (!incomingIds.has(k)) { nextTombs[k] = Math.max(Number(nextTombs[k]) || 0, nowTs); deleted++; }
      }
      for (const k of incomingIds) delete nextTombs[k];   // 仅清除导入集合内 ID 的墓碑（已重新存活）
      await storageSet({ [RL_TOMBSTONE_KEY]: nextTombs });
      try { await setReadLater(incoming); }
      catch (e) { try { await storageSet({ [RL_TOMBSTONE_KEY]: prevTombs }); } catch { /* 忽略 */ } throw e; }
      return { count: incoming.length, skipped: rawIn.length - incoming.length, deleted, total: rawIn.length };
    });
    rlCacheClearAll().catch(() => {});
    updateReadLaterBadge();
    notifyPages('readlater');
    scheduleAutoSync();
    return r;
  },
  // 批量操作（B7）：remove / read / unread / addTags；单次写库 + 一次广播
  'readlater.batch': (d = {}) => {
    if (d.action === 'deleteGroup') return deleteGroupAtomic(d.groupId);
    return withRlLock(async () => {
      let items = await getReadLater();
      const idSet = new Set((d.ids || []).map(String));
      const { action, tags, groupId, orders } = d;
      if (action === 'order') {
        const stamp = now();
        for (const it of items) {
          if (orders && Object.prototype.hasOwnProperty.call(orders, String(it.id))) {
            it.order = Number(orders[String(it.id)]);
            it.updatedAt = stamp;
          }
        }
      } else if (action === 'remove') {
        items = items.filter((x) => !idSet.has(String(x.id)));
        await addRlTombstones([...idSet]);
      } else {
        const stamp = now();
        for (const it of items) {
          if (!idSet.has(String(it.id))) continue;
          if (action === 'read') { it.readAt = it.readAt || Date.now(); it.updatedAt = stamp; }
          else if (action === 'unread') { it.readAt = 0; it.updatedAt = stamp; }
          else if (action === 'group') { it.groupId = String(groupId || ''); it.updatedAt = stamp; }
          else if (action === 'addTags') {
            const clean = (Array.isArray(tags) ? tags : []).map((x) => String(x).trim()).filter(Boolean);
            const cur = Array.isArray(it.tags) ? it.tags : [];
            for (const tg of clean) if (!cur.includes(tg)) cur.push(tg);
            it.tags = cur.slice(0, 20);
            it.updatedAt = stamp;
          }
        }
      }
      await setReadLater(items);
      updateReadLaterBadge();
      notifyPages('readlater');
      scheduleAutoSync();
      return items;
    });
  },
  'readlater.markRead': ({ id, read }) => withRlLock(async () => {
    const items = await getReadLater();
    const key = String(id);
    const it = items.find((x) => String(x.id) === key);
    if (it) { it.readAt = read === false ? 0 : Date.now(); it.updatedAt = now(); }
    await setReadLater(items);
    updateReadLaterBadge();
    notifyPages('readlater');
    scheduleAutoSync(); // readAt 进同步快照：已读状态变更也要触发 30s 去抖同步
    return items;
  }),
  'readlater.update': ({ id, note, tags, groupId, order }) => withRlLock(async () => {
    const items = await getReadLater();
    const key = String(id);
    const it = items.find((x) => String(x.id) === key);
    if (!it) throw new Error(errMsg('err.rl.notFound'));
    if (note !== undefined) it.note = String(note || '').slice(0, 2000);
    if (tags !== undefined) it.tags = (Array.isArray(tags) ? tags : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 20);
    // 分组与手动排序（2026-11-25）：groupId='' 表示未分组；order 为该分组内的显式序（小在前）
    if (groupId !== undefined) it.groupId = String(groupId || '');
    if (order !== undefined) it.order = Number(order);
    it.updatedAt = now(); // 合并按 updatedAt LWW：备注/标签编辑必须刷新，否则跨设备不收敛
    await setReadLater(items);
    notifyPages('readlater');
    scheduleAutoSync();
    return items;
  }),
  // ---- AI ----
  'ai.analyze': (d) => ai.analyze(d || {}),
  'ai.organize': (d) => ai.organize(d || {}),
  // 阅读视图正文提取（v4.15.0 → v5.2 架构：权威提取上移页面侧 DOM 引擎）：
  // SW 只做通道选择与原始 HTML 获取（charset 修正后），页面 DOMParser 全解析 + 打分选区 +
  // 白名单重建（js/reader-engine.js）；正则引擎留作页面侧回落。
  // 通道：① 本地缓存 → ② 已打开标签渲染 DOM（raw）→ ③ 服务端全文库（已净化 html）→
  // ④ 直抓（壳 → 隐藏标签渲染重试）。全部失败 → 陈旧缓存兜底。
  'readlater.reader': async ({ url, id, refresh } = {}) => {
    if (!url || !/^https?:/i.test(url)) throw new Error(errMsg('err.ai.badUrl'));
    let _rdHost = '';
    try { const _ru = new URL(String(url)); _rdHost = _ru.hostname; if (_ru.protocol !== 'http:' && _ru.protocol !== 'https:') throw new Error('proto'); } catch { throw new Error(errMsg('err.ai.badUrl')); }
    // 内网/私有地址在任何阅读通道（缓存/已开标签/服务端/直抓/隐藏标签）之前统一硬拒，绝不回落绕过过滤
    if (ai.isPrivateHost(_rdHost)) throw new Error(errMsg('err.ai.intranet'));
    if (!refresh && id) {
      try {
        const hit = await rlCacheGet(id);
        // 旧格式缓存的 SPA 壳没有 degraded 标记：命中时同样做壳检测（html 长度作 rawLen 代理），壳 → 重取
        if (hit && hit.url === url && !hit.payload?.degraded
            && !ai.isLikelySpaShell(hit.payload?.text, hit.payload?.rawLen ?? hit.payload?.html?.length)) return hit.payload;
      } catch { /* 缓存读失败走抓取 */ }
    }
    // ② tab 渲染 DOM（页面当前打开时最忠实）——交页面引擎（degraded 由引擎输出判定）
    try {
      const dom = await renderedHtmlFromTab(url);
      if (dom) return { raw: dom, rawLen: dom.length };
    } catch (e) { dbgWarn('spa-tab', 'executeScript 失败回落', e?.message ?? e); }
    // ③ 服务端全文库（登录态；已净化 html，失败静默回落）
    try {
      const srv = await ai.fetchServerArticle(url);
      if (srv) {
        const payload = ai.isLikelySpaShell(srv.text, srv.rawLen) ? Object.assign({ degraded: true }, srv) : srv;
        if (id && !payload.degraded) rlCachePut(id, url, payload).catch(() => {});
        return payload;
      }
    } catch (e) { dbgWarn('spa-server', '服务端通道异常回落直抓', e?.message ?? e); }
    // ④ 直抓原始 HTML（charset 修正）；壳 → 隐藏标签渲染重试（B1.5）
    try {
      const raw = await ai.fetchPageRaw(url);
      let shell = ai.isLikelySpaShell(extractReadableBlocks(raw).join('\n\n'), raw.length);
      if (shell) {
        const dom = await renderedHtmlViaHiddenTab(url).catch(() => null);
        if (dom) return { raw: dom, rawLen: dom.length };
      }
      return { raw, rawLen: raw.length };
    } catch (e) {
      // 直抓失败（网络/协议拒收）→ 隐藏渲染兜底
      try {
        const dom = await renderedHtmlViaHiddenTab(url);
        if (dom) return { raw: dom, rawLen: dom.length };
      } catch { /* 隐藏渲染也失败 */ }
      if (id) {
        const hit = await rlCacheGet(id).catch(() => null);
        if (hit) return hit.payload;   // 陈旧缓存兜底（url 可能已变，仍优于无内容）
      }
      throw e;
    }
  },
  // 页面引擎产物回填缓存（raw 通道的缓存职责随提取上移到页面）
  'rl.cachePut': async ({ id, url, payload } = {}) => {
    if (id && url && payload && payload.html && !payload.degraded) {
      await rlCachePut(id, url, payload).catch(() => { /* 缓存写失败不影响阅读 */ });
    }
    return { ok: true };
  },
  'ai.summarizeReadLater': async (d) => {
    // ai.summarizeReadLaterItem 内部已自行持 withRlLock 写回（不可外层再包锁以免死锁）；
    // 与 showAiResult 共享 afterSummaryWritten 广播与 scheduleAutoSync 收尾。
    const r = await ai.summarizeReadLaterItem(d || {});
    afterSummaryWritten();
    return r;
  },
  // ---- 账号（v5：/api/v2/auth/* better-auth 契约；本机账号/安全问题/邀请码域已移除） ----
  // 注册三段式：signup（建号+自动发码）→ sendOtp（重发）→ verifyEmail（拿 token 建会话）
  'auth.signup': (d) => auth.signUpEmail(d || {}),
  'auth.sendOtp': (d) => auth.sendVerificationOtp((d || {}).email, (d || {}).type || 'email-verification'),
  'auth.verifyEmail': (d) => auth.verifyEmail(d || {}),
  'auth.login': (d) => auth.login(d || {}),
  'auth.signInOtp': (d) => auth.signInEmailOtp(d || {}),   // B40 验证码免密登录（signInEmailOTP）
  'auth.logout': () => auth.logout(),
  'auth.session': () => auth.getSession(),
  // 找回两步：requestReset（发码）→ reset（码+新密码；服务端吊销该账号全部会话）
  'auth.requestReset': (d) => auth.requestPasswordReset((d || {}).email),
  'auth.reset': (d) => auth.resetPassword(d || {}),
  'auth.changePassword': (d) => auth.changePassword(d || {}),
  'auth.sessions': () => auth.listSessions(),
  'auth.revokeSession': (d) => auth.revokeSession(d || {}),
  'auth.revokeOthers': () => auth.revokeOtherSessions(),
  'auth.usage': () => auth.getUsage().then(withSubView),     // B33 用户侧后台（v2 合并响应）
  'auth.deleteAccount': (d) => auth.deleteAccount(d || {}),   // B33 注销账号
  // ---- 同步 ----（pull 合并进本机后广播，打开中的页面实时跟随）
  'sync.webdav': async () => { const r = await sync.webdavSync(); if (r.pulled && r.pulled.changedLists) notifyPages('lists'); return r; },
  'sync.webdav.push': () => sync.webdavPush(),
  'sync.webdav.pull': async () => { const r = await sync.webdavPull(); if (r.changedLists) notifyPages('lists'); return r; },
  'sync.account': async () => { const r = await sync.accountSync({ manual: true }); if (r.pulled && r.pulled.changedLists) notifyPages('lists'); return r; },
  'sync.account.push': () => sync.accountPush({ manual: true }),
  'sync.account.pull': async (d) => {
    const r = await sync.accountPull({ manual: true, replaceLocal: !!(d && d.replaceLocal) });
    if (r && (r.changedLists || r.replaced)) notifyPages('lists');
    if (r && (r.changedRL || r.replaced)) notifyPages('readlater');
    return r;
  },
  'sync.export': () => sync.exportSnapshot(),
  'sync.settings': () => getSettings(),
  'sync.auto': () => sync.autoSyncIfEnabled(), // 手动触发一次「按设置的自动同步」；也供诊断
  'sync.scheduleAuto': () => { scheduleAutoSync(); return { scheduled: true }; },
  // 页面侧写入（如导入）后请求广播：IndexedDB/storage 无跨页变更事件，页面写库后
  // 打开中的主页/稍后读页原本感知不到（P1-6）
  'data.notifyChanged': (d) => { notifyPages((d || {}).what); return { ok: true }; },
  'trash.purgeNow': () => purgeExpiredTrash(), // 手动/测试触发一次超龄清理
  // SSE 实时通知触发的远端变更拉取（B5）：多页同时在线时合并为一次；
  // 拉取后的回推若内容与云端一致，服务端同内容去重不会虚增版本、也不会再触发通知。
  'sync.remoteChanged': async () => {
    if (remotePullInFlight) return { skipped: '拉取进行中' };
    const s = await getSettings();
    if (s.accountAutoSync !== 'on') return { skipped: '自动同步未开启' };
    let session = null;
    try { session = await auth.requireSession(); } catch { return { skipped: '未登录' }; }
    if (!session || !s.accountServer) return { skipped: '未配置账号服务器' };
    remotePullInFlight = true;
    try {
      const r = await sync.accountSync({ manual: false, source: 'sse' });
      if (r.pulled && r.pulled.changedLists) notifyPages('lists');
      if (r.pulled && r.pulled.changedRL) notifyPages('readlater');
      return r;
    } finally { remotePullInFlight = false; }
  },
  // AI 会话域实时通知（B32）：SSE ai 域 → 防抖广播；合并逻辑在助手页（cloudCtx 二次闸门：
  // 未开 aiCloudSync / 非远程账号的页面收到广播也不会发请求）。
  'ai.remoteChanged': async () => {
    clearTimeout(aiChangedTimer);
    aiChangedTimer = setTimeout(() => notifyPages('ai-chats'), 800);
    return { relayed: true };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 与 vendor 监听器同规：仅接受同扩展来源（内容脚本/扩展页 sender.id 均为本扩展）
  if (sender && sender.id && sender.id !== chrome.runtime.id) return;
  const { type, data } = msg || {};
  const fn = handlers[type];
  if (!fn) return;
  Promise.resolve()
    .then(() => fn(data, sender))
    .then((result) => sendResponse({ data: result }))
    .catch((e) => {
      // 401 统一走 err.kind（02 §4.4）：令牌已被吊销/轮换/过期——清掉本地会话，
      // 各页下一次 auth.session 探测即回到登录引导，不再反复拿死令牌请求服务端。
      // 仅限 401（403 可能是权限类业务拒绝，不动会话）。
      if (e && e.errcode === 401 && e.kind === 'auth') {
        auth.clearLocalSession().catch(() => {});
      }
      // mxCode 随错误通道透传（权益执行点机器码，CONTRACT §11.2/§12.1）：页面按码分支
      //（登录 DEVICE_LIMIT_EXCEEDED 红字 / 同步 SYNC_NOT_IN_PLAN 状态行 / BETA_LOCKED 沙箱文案）
      sendResponse({ errcode: e.errcode || 500, errmsg: e.message || String(e),
        ...(e && e.mxCode ? { mxCode: e.mxCode } : {}) });
    });
  return true; // async response
});

// ---------------- 网页悬停菜单：内容脚本按需注册（P1-5） ----------------
// 旧方案：manifest 静态 content_scripts 注入所有网页，即使功能关闭（默认 off）每个页面都要下载执行。
// 新方案：设置开启时 chrome.scripting 动态注册（并立即注入已打开的页面），关闭时注销——日常零开销。
const HOVER_SCRIPT = { id: 'mx-hover', matches: ['http://*/*', 'https://*/*'],
  js: ['js/hover.js'], runAt: 'document_idle', persistAcrossSessions: true };

async function syncHoverScript() {
  try {
    const s = await getSettings();
    const on = s.webHoverMenu === 'on';
    const registered = await chrome.scripting.getRegisteredContentScripts();
    const has = registered.some((x) => x.id === HOVER_SCRIPT.id);
    if (on && !has) {
      await chrome.scripting.registerContentScripts([HOVER_SCRIPT]);
      // registerContentScripts 只对之后的导航生效：立即注入当前已打开的网页
      const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
      for (const tab of tabs) {
        try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['js/hover.js'] }); }
        catch { /* 受限页面/已注入忽略 */ }
      }
    } else if (!on && has) {
      await chrome.scripting.unregisterContentScripts({ ids: [HOVER_SCRIPT.id] });
    }
  } catch { /* scripting 不可用时忽略 */ }
}

// ---------------- omnibox：地址栏 `11` + 空格 + 关键词 搜索 Moox 库 ----------------
const omniboxSuggest = async (text) => {
  const kw = (text || '').trim().toLowerCase();
  if (!kw) return [];
  try {
    const lists = await dbGetAll();
    const hits = [];
    for (const l of lists) {
      for (const t of l.tabs || []) {
        const hay = `${t.title || ''} ${t.url || ''}`.toLowerCase();
        if (hay.includes(kw)) {
          hits.push({ title: t.title || t.url, url: t.url, list: l.title || bgT('unnamed') });
          if (hits.length >= 8) return hits;
        }
      }
    }
    return hits;
  } catch { return []; }
};

try {
  chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
    const hits = await omniboxSuggest(text);
    suggest(hits.map((h) => ({ content: h.url, description: `${h.title} — ${h.list}` })));
  });
  chrome.omnibox.onInputEntered.addListener(async (text) => {
    const kw = (text || '').trim();
    const url = pageUrl(MAIN_PAGE) + (kw ? `?q=${encodeURIComponent(kw)}` : '');
    const pages = await chrome.tabs.query({ url: pageUrl(MAIN_PAGE) + '*' });
    // B26 SPA：优先无 hash 的主页 tab（其余是 moox.html#/视图）
    const pages2 = pages.filter((p) => !(p.url || '').includes('#'));
    const target = pages2[0] || pages[0];
    if (target) {
      await chrome.tabs.update(target.id, { active: true });
      await chrome.windows.update(target.windowId, { focused: true });
      if (kw) { try { await chrome.tabs.sendMessage(target.id, { type: 'mx-omnibox-search', data: kw }); } catch { /* 页面未就绪则忽略 */ } }
    } else {
      await chrome.tabs.create({ url });
    }
  });
} catch { /* omnibox 不可用忽略 */ }

// ---------------- 便签收纳（右键菜单用，与原核心语义一致） ----------------
const pageUrl = (p) => chrome.runtime.getURL(p);
const faviconOf = (url) => `${pageUrl('/_favicon/')}?pageUrl=${encodeURIComponent(url)}&size=16`;

const normalizeTab = (t) => {
  const pageUrl2 = t.pendingUrl || t.url; // 尚未提交导航的标签只有 pendingUrl（与遗留核心 K() 同语义）
  return {
    url: pageUrl2, title: t.title || pageUrl2, favIconUrl: faviconOf(pageUrl2),
    pinned: !!t.pinned, muted: !!(t.mutedInfo && t.mutedInfo.muted),
  };
};

// 清单数据变更刷新 LWW 版本 updatedAt（不动卡片展示 time，与 home.js 共用 touchList）
const touch = (l) => touchList(l, now());

// 主页单实例互斥（用户反馈 2026-11-15：「可能会重复打开 moox 标签页，当前开启了 4 个」）：
// SW 存活期内快速连点只允许一次 create——查询/聚焦路径不经过锁（幂等），仅 create 路径需要。
let _openingMainPage = false;
// tab 渲染 DOM 提取（B1，用户反馈 2026-11-15：SPA 页阅读视图抓到加载壳/提取不全）：
// 静态抓取对 JS 渲染页是盲区，而已打开标签的 DOM 是渲染后的完整真相。
// 按 URL 前缀（去 hash/query 尾随差异）找普通窗口里的活动标签，executeScript 取 outerHTML。
// restricted 页（chrome:// 等）会抛错 → 返回 null 走静态通道。
async function renderedHtmlFromTab(url) {
  const base = String(url || '').split('#')[0].split('?')[0];
  if (!/^https?:\/\//i.test(base)) return null;
  const tabs = await chrome.tabs.query({ url: base + '*' });
  const tab = tabs.find((t) => !t.incognito && /^https?:/i.test(t.url || '')
    && String(t.url || '').split('#')[0].split('?')[0] === base);
  if (!tab) return null;
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => document.documentElement.outerHTML,
  });
  const html = results && results[0] && results[0].result;
  return typeof html === 'string' && html.length > 500 ? html : null;
}

// 隐藏标签渲染（B1.5，用户追问「除了本地还有什么办法」2026-11-15）：
// SPA 页静态抓取只有加载壳且原标签未必开着——后台开一个非活动标签让浏览器真正执行 JS，
// 等渲染稳定后 executeScript 取 DOM，随即关闭（SingleFile 全页归档同款思路）。
// 优势：零服务端依赖（用用户浏览器）；隐藏标签共享浏览器 cookie jar——登录态页面
// （如 AMD Cloud）也能渲染出登录后内容，这是服务端无头渲染做不到的。
const RENDER_SETTLE_MS = 3500;    // JS 框架渲染稳定窗（status complete 后追加）
const RENDER_MAX_WAIT_MS = 9000;  // complete 等待总超时
let _renderTabBusy = false;       // 一次只开一个隐藏标签（防连点叠开）

async function renderedHtmlViaHiddenTab(url) {
  if (_renderTabBusy) return null;
  // 纵深防御：隐藏标签入口同样校验协议与内网地址；重定向到内网时关标签且不读取 DOM
  const _urlSafe = (u) => {
    try { const x = new URL(String(u || '')); return (x.protocol === 'http:' || x.protocol === 'https:') && !ai.isPrivateHost(x.hostname); } catch { return false; }
  };
  if (!_urlSafe(url)) return null;
  const normalWin = (await chrome.windows.getAll({ windowTypes: ['normal'] })).find((w) => !w.incognito);
  if (!normalWin) return null;
  _renderTabBusy = true;
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url, active: false, windowId: normalWin.id });
    tabId = tab.id;
    const t0 = Date.now();
    let completed = false;
    while (Date.now() - t0 < RENDER_MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, 500));
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t) return null;
      if (t.url && !_urlSafe(t.url)) return null;
      if (t.status === 'complete') { completed = true; break; }
    }
    if (!completed) return null;
    await new Promise((r) => setTimeout(r, RENDER_SETTLE_MS));
    const tEnd = await chrome.tabs.get(tabId).catch(() => null);
    if (tEnd && tEnd.url && !_urlSafe(tEnd.url)) return null;
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({ href: location.href, html: document.documentElement.outerHTML }),
    });
    const pack = results && results[0] && results[0].result;
    if (!pack || typeof pack.html !== 'string' || pack.html.length <= 500) return null;
    if (!_urlSafe(pack.href)) return null;
    return pack.html;
  } catch {
    return null;
  } finally {
    if (tabId != null) chrome.tabs.remove(tabId).catch(() => { /* 已关 */ });
    _renderTabBusy = false;
  }
}

async function openMainPage() {
  const pages = await chrome.tabs.query({ url: pageUrl(MAIN_PAGE) + '*' });
  // 迭代四（隐身修复，用户实测 2026-11-14）：隐身窗口内的扩展页读的是隐身内存分区
  // （IndexedDB 与常驻库隔离）——把主页开在那里 = 列表恒空（「跳转到了插件页但没加进列表」）。
  // 只把普通窗口里的 Moox 页作为聚焦目标；隐身窗口焦点时新开一个普通窗口承载主页。
  const homePages = pages.filter((p) => !(p.url || '').includes('#') && !p.incognito);
  // A-201：普通打开候选池绝不退化到隐身标签（anyPages 含 p.incognito 时会把焦点切到隐身空列表页）；
  // homePages 为空时落入下方分支，复用普通 Moox 页或在普通窗口新建主页（仅隐身窗口则新建普通窗口）。
  if (homePages.length) {
    // 单实例（用户规格）：普通窗口里已有 Moox 主页一律聚焦，绝不重复开
    const win = await chrome.windows.getLastFocused().catch(() => null);
    const pool = homePages;
    const inWin = pool.find((p) => win && p.windowId === win.id && !win.incognito) || pool[0];
    const settings = await getSettings();
    if (settings.moveMooxToCurrentWindowOnOpen === 'move' && win && !win.incognito && inWin.windowId !== win.id) {
      try { await chrome.tabs.move(inWin.id, { windowId: win.id, index: -1 }); } catch { /* 移动失败保持原窗口 */ }
    }
    await chrome.tabs.update(inWin.id, { active: true });
    await chrome.windows.update(inWin.windowId, { focused: true });
    return;
  }
  // 无任何 Moox 页：按用户规格（2026-11-15）——存在正常模式窗口就在其中开 tab（不另开窗口）；
  // 只有「无正常模式窗口」（仅隐身/无窗口）才新建窗口承载。
  if (_openingMainPage) return;
  _openingMainPage = true;
  try {
    // 双查防竞态：锁后复查，连点窗口期内其它分支已完成 create 则直接聚焦
    const recheck = await chrome.tabs.query({ url: pageUrl(MAIN_PAGE) + '*' });
    const existing = recheck.find((p) => !p.incognito && !(p.url || '').includes('#')) || recheck.find((p) => !p.incognito);
    if (existing) {
      await chrome.tabs.update(existing.id, { active: true });
      await chrome.windows.update(existing.windowId, { focused: true });
      return;
    }
    const win = await chrome.windows.getLastFocused().catch(() => null);
    if (!win || win.incognito) {
      await chrome.windows.create({ url: pageUrl(MAIN_PAGE), focused: true });
      return;
    }
    await chrome.tabs.create({ url: pageUrl(MAIN_PAGE), active: true });
  } finally {
    _openingMainPage = false;
  }
}

// 按浏览器标签组分组收纳：每组一个清单（组名为标题），未分组归入无标题清单
async function storeBatches(tabs, { close = true } = {}) {
  const settings = await getSettings();
  // pendingUrl：尚未提交导航的标签 url 为空/中间态，按目标 URL 收纳，避免静默丢失
  let list = tabs
    .map((t) => (t.pendingUrl && (!t.url || !/^https?:/i.test(t.url)) ? Object.assign({}, t, { url: t.pendingUrl }) : t))
    .filter((t) => t.url && isValidUrl(t.url));
  if (settings.pinnedTabs !== 'allow') list = list.filter((t) => !t.pinned);
  if (!list.length) return { stored: 0 };

  const groupsMap = new Map();
  for (const t of list) {
    const gid = t.groupId && t.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE ? t.groupId : '';
    if (!groupsMap.has(gid)) groupsMap.set(gid, []);
    groupsMap.get(gid).push(t);
  }
  let stored = 0;
  const newListRecords = [];
  for (const [gid, arr] of groupsMap) {
    let title = '';
    if (gid) {
      try {
        const gs = await chrome.tabGroups.query({ windowId: arr[0].windowId });
        const grp = gs.find((x) => x.id === gid);
        title = grp && grp.title ? grp.title : '';
      } catch { title = ''; }
    }
    let tabsArr = arr.map(normalizeTab);
    const duplicates = [];
    if (settings.duplicatedTabs !== 'allow') {
      const seen = new Set();
      tabsArr = tabsArr.filter((t) => {
        if (seen.has(t.url)) { duplicates.push(t); return false; }
        seen.add(t.url); return true;
      });
    }
    if (!tabsArr.length) continue;
    // 原版页面用 parseInt(id,10) 解析清单 ID，必须用数字 _id（nextListId 单调唯一），
    // 十六进制字符串或裸 Date.now() 同毫秒碰撞会导致删除/恢复静默失效、互相覆盖
    const t0 = Date.now();
    newListRecords.push({
      title, tabs: tabsArr,
      urls: tabsArr.map((t) => t.url), tags: [],
      time: t0, updatedAt: t0, lock: false, star: false,
    });
    stored += tabsArr.length;
    // updateTitleOnDuplicate：重复 URL 的标题在所有副本间更新为最新（树图 #4）。
    // 标题变更属于数据变更：time 必须同步更新，否则同步合并「取新者」会判旧（与 home.js touch 同理）
    if (settings.updateTitleOnDuplicate === 'latest' && duplicates.length) {
      try {
        const all = await dbGetAll();
        for (const l of all) {
          let changed = false;
          for (const t of l.tabs || []) {
            const dup = duplicates.find((d) => d.url === t.url);
            if (dup && dup.title && t.title !== dup.title) { t.title = dup.title; changed = true; }
          }
          if (changed) await dbPut(touch(l));
        }
      } catch { /* 标题同步失败不影响收纳 */ }
    }
    // 注：原 vendor 会把清单编码进浏览器历史（chrome.history.addUrl）当备份——
    // 清单标题/URL 进历史有隐私风险（历史云同步会上云），且 IndexedDB 才是权威存储，
    // 全库无任何读取方，已整体移除（manifest 同步删掉 history 权限）。
  }
  if (newListRecords.length) await addNewListRecords(newListRecords);   // A-122：objectStore.add 冲突重试，绝不 put 覆盖
  if (close) {
    const ids = list.filter((t) => t.id !== undefined).map((t) => t.id);
    if (ids.length) {
      try { await chrome.tabs.remove(ids); } catch { /* 标签可能已被用户关闭 */ }
    }
  }
  if (stored > 0) notifyPages('lists'); // 打开中的主页实时跟随（含标题同步等本批全部写入）
  return { stored };
}

const qWindow = () => chrome.tabs.query({ lastFocusedWindow: true });
// 迭代四（隐身修复后续）：openMainPage 会把焦点切到主页窗口——收纳目标必须是
// 点击时所在的窗口（先捕获 windowId 再开页），否则隐身窗口的标签漏收。
async function storeTabsOfWindow(windowId, opts) {
  return storeBatches(await chrome.tabs.query({ windowId }), opts);
}
async function storeCurrentWindow(opts) {
  const win = await chrome.windows.getLastFocused();
  return storeTabsOfWindow(win.id, opts);
}
const qHighlighted = () => chrome.tabs.query({ highlighted: true, lastFocusedWindow: true });

async function storeHighlighted() {
  return storeBatches(await qHighlighted());
}
async function storeSide(side) {
  const tabs = await qWindow();
  const active = tabs.find((t) => t.active);
  if (!active) return { stored: 0 };
  const pick = tabs.filter((t) => side === 'left' ? t.index < active.index
    : side === 'right' ? t.index > active.index : t.id !== active.id);
  return storeBatches(pick);
}
// 收纳当前标签（菜单：收纳当前标签）——此前没有单项入口，只有整窗/一侧/全部
async function storeCurrentTab(tab) {
  const url = tab && tab.url;
  if (!url || !isValidUrl(url)) return;
  const title = (tab && tab.title) || url;
  const t0 = Date.now();
  await addNewListRecords([{ title, tabs: [normalizeTab({ url, title })],
    urls: [url], tags: [], time: t0, updatedAt: t0, lock: false, star: false }]);
  notifyPages('lists');
  flashBadge('✓');
}

async function storeAllWindows() {
  const wins = await chrome.windows.getAll({ populate: true });
  let total = { stored: 0 };
  for (const w of wins) {
    const r = await storeBatches(w.tabs || []);
    total.stored += r.stored || 0;
  }
  return total;
}

// ---------------- 工具栏图标 / 快捷键（统一入口，替代遗留核心双轨路径） ----------------
// v4.11.0 起遗留核心不再注册 chrome.action.onClicked / chrome.commands 监听（其写库路径已停用）；
// 图标、快捷键、右键菜单、主页空状态按钮统一走 storeBatches 一套实现：
// pendingUrl 兜底、tabGroups 分组、去重、notifyPages 实时刷新，行为不可能再分叉。
function flashErrorBadge(context) {
  console.warn('[mx] 动作失败:', context, context && context.message);
  try {
    chrome.action.setBadgeBackgroundColor({ color: '#e5484d' })
      .then(() => chrome.action.setBadgeText({ text: '!' }))
      .then(() => {
        // MV3 下 setTimeout 不保持 SW 存活：5 秒内 SW 被回收则清角标逻辑永不执行。
        // 追加一个兜底 alarm（Chrome 120+ 最小 30s，只能做兜底不能替代上面的 5s 清理），
        // SW 被杀后由 alarm 唤醒补清，避免角标 '!' 永久残留
        try { chrome.alarms.create('kt-badge-clear', { delayInMinutes: 0.5 }); } catch { /* 忽略 */ }
        setTimeout(() => {
          // 清除前校验角标仍是 '!'：期间待读数角标若已被设置，不能把它一起清掉
          Promise.resolve(chrome.action.getBadgeText({}))
            .then((cur) => { if (cur === '!') return chrome.action.setBadgeText({ text: '' }); })
            .catch(() => {});
        }, 5000); })
      .catch(() => {});
  } catch { /* 角标不可用则忽略 */ }
}

async function runStashAction(name) {
  // browserAction 设置项与命令名共用同一取值（与原版遗留核心 pe/me 语义一致）。
  // Bug3b：未知值（历史版本遗留的脏数据）此前会落入 default 分支静默返回——
  // 表现为左击工具栏图标毫无反应；这里兜底为「收纳当前窗口全部标签」。
  const KNOWN_ACTIONS = ['show-lists', 'store-all-tabs', 'store-highlighted-tabs', 'store-all-tabs-in-all-windows'];
  if (!KNOWN_ACTIONS.includes(name)) name = 'store-all-tabs';
  switch (name) {
    case 'show-lists': return openMainPage();
    case 'store-all-tabs': {
      // 收纳目标 = 点击时所在窗口（先捕获——openMainPage 会切焦点；
      // 隐身窗口在「允许隐身模式」下也能按 windowId 查到）。
      const srcWin = await chrome.windows.getLastFocused();
      await openMainPage();
      return storeTabsOfWindow(srcWin.id);
    }
    case 'store-highlighted-tabs': return storeHighlighted();
    case 'store-all-tabs-in-all-windows':
      await openMainPage();
      return storeAllWindows();
    default: return { stored: 0 };
  }
}

// 隐身模式未授权检测（迭代四，用户反馈 2026-11-14）：未开启「允许隐身模式」时，
// 隐身窗口的标签对 SW 完全不可见（tabs.query 返回 0 条）——点击图标的净效果是
// 「打开了 Moox 页面但什么都没收进列表」，且此前完全静默。写 storage 提示标记，
// 主页 refresh 时读取并 toast 一次性提示（主页侧 js/home.js 读 mxIncognitoHint）。
async function stashIncognitoHintIfNeeded() {
  try {
    const allowed = await new Promise((resolve) => {
      try { chrome.extension.isAllowedIncognitoAccess((ok) => resolve(Boolean(ok))); }
      catch { resolve(true); }
    });
    if (!allowed) await storageSet({ mxIncognitoHint: Date.now() });
  } catch { /* 查询不可用忽略 */ }
}

// ---------------- 阶段 C：未读全文预读队列（2026-11-15 设计方案阶段 C 落地） ----------------
// 导入/同步来的条目没有走 readlater.add 的即时预解析——定时 alarm 补位：
// 每 30 分钟一轮 × 未读最新 5 条（GET 先查库，已有零配额；404 才 POST upsert），
// 登录态才跑；服务端不可达即停（本轮放弃，下轮再试）。阅读命中预热库 → 零等待。
let _prefetchRunning = false;
async function runRlPrefetch() {
  if (_prefetchRunning) return;
  _prefetchRunning = true;
  try {
    const unread = (await getReadLater())
      .filter((x) => !(x.readAt > 0))
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
      .slice(0, 5);
    for (const it of unread) {
      const r = await ai.prefetchArticleIfMissing(it.url).catch(() => 'err');
      if (r === 'err' || r === 'skip') break;   // 服务端不可达/未登录：本轮放弃
    }
  } catch { /* 静默 */ } finally {
    _prefetchRunning = false;
  }
}
try {
  // 注意：不能每次 SW 唤醒都 create——同名重建会重置 30 分钟计时，SW 频繁唤醒下永不触发
  chrome.alarms.get('rl-prefetch').then((existing) => {
    if (!existing) chrome.alarms.create('rl-prefetch', { periodInMinutes: 30 });
  }).catch(() => {});
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === 'rl-prefetch') runRlPrefetch().catch(() => {});
  });
} catch { /* alarms 不可用则忽略 */ }

try {
  chrome.action.onClicked.addListener(async () => {
    try {
      await stashIncognitoHintIfNeeded();
      const s = await getSettings();
      await runStashAction(s.browserAction || 'store-all-tabs');
    } catch (e) { flashErrorBadge(e); }
  });
  chrome.commands.onCommand.addListener(async (cmd) => {
    try { await runStashAction(cmd); } catch (e) { flashErrorBadge(e); }
  });
} catch { /* action/commands 不可用时忽略 */ }



// 总结任务的实时状态：running / done / error。写 storage 并广播，已打开的 AI 页无需手动刷新
async function setAiTask(task) {
  const rec = Object.assign({ at: now() }, task);
  await storageSet({ aiTask: rec });
  notifyPages('ai-task');
  return rec;
}

async function showAiResult(entry, replaceId) {
  const rec = Object.assign({ at: now(), id: 's' + Date.now().toString(36) }, entry);
  // 结果保留成列表：此前单槽 aiLastResult 会被下一次总结覆盖（用户实测"前一条总结被清掉"）
  const prev = (await storageGet({ aiResults: [] })).aiResults || [];
  // 重试成功：去掉原来那条失败记录，避免同一链接留下两条
  const base = replaceId ? prev.filter((x) => x.id !== replaceId) : prev;
  const list = [rec, ...base].slice(0, 20);
  await storageSet({ aiLastResult: rec, aiResults: list });
  await setAiTask(Object.assign({ state: 'done' }, { url: entry.url, title: entry.title }));
  // A-118：showAiResult 摘要写回放入 withRlLock（经 writeSummaryToReadLater wrapper），
  // 锁内重读最新 items 只改目标项 aiSummary 与 updatedAt，写后统一 notify + scheduleAutoSync。
  try { await writeSummaryToReadLater({ id: entry.rlId || entry.itemId || null, url: entry.url, summary: entry.summary }); }
  catch { /* 写回失败不阻塞 */ }
  await focusOrOpenExt('#/readlater');
}

// 打开/聚焦插件页（单实例）：已有 moox.html 时改 hash 并聚焦，不再新开一个插件页
async function focusOrOpenExt(hash) {
  const base = pageUrl('moox.html');
  const pages = await chrome.tabs.query({ url: base + '*' });
  const pool = pages.filter((p) => !p.incognito);
  const hit = pool.find((p) => (p.url || '').includes(hash)) || pool[0];
  if (hit) {
    try { await chrome.tabs.update(hit.id, { url: base + hash, active: true }); } catch { /* 页面已失效则走新建 */ }
    try { await chrome.windows.update(hit.windowId, { focused: true }); } catch { /* 窗口已关闭 */ }
    return;
  }
  await chrome.tabs.create({ url: base + hash, active: true });
}

// 右键 AI 总结（安全/程序审查 P1）：analyze 的失败必须在本函数内接住——此前 await 写在
// showAiResult 的实参里，求值先于调用，reject 直接穿透到外层 catch（只闪角标），
// 「总结失败也打开 AI 页并显示原因」的兜底从未生效
async function summarizeToAiPage(url, title, tabId, replaceId) {
  let summary;
  // 直接 AI 解读 = 默认收藏：统一在稍后读管理，避免总结结果散落两处
  try { await addReadLater({ url, title: title || url }); } catch { /* 入库失败不阻塞总结 */ }
  // 页面已经开着就从中取正文：按 URL 再抓一次会撞上反爬（用户实测 36氪 被火山引擎安全检测拦截）
  let text = '';
  if (tabId != null) {
    try {
      // A-301：仅当候选 tab 当前地址与目标 url 基地址一致时才取该 tab DOM，避免误把宿主当前页正文喂给目标链接
      const candidate = await chrome.tabs.get(tabId);
      const tabBase = String((candidate && candidate.url) || '').split('#')[0].split('?')[0];
      const wantBase = String(url || '').split('#')[0].split('?')[0];
      if (tabBase && tabBase === wantBase) {
        // U-14：按 host 用站点规则选正文容器（此前只有 article/main/body，财新这类会抓到侧栏噪声）
        const siteSel = siteSelectorFor(url);
        const [r] = await chrome.scripting.executeScript({
          target: { tabId },
          func: (sel, generic) => {
            const cands = [sel, 'article', 'main', '[role="main"]', ...generic.split(',')].filter(Boolean);
            let pick = null;
            for (const s of cands) {
              try {
                const n = document.querySelector(s);
                if (n && (n.innerText || '').trim().length > 120) { pick = n; break; }
              } catch { /* 选择器非法则跳过 */ }
            }
            pick = pick || document.body;
            // 去掉正文容器内的导航/侧栏/页脚（站点常把推荐位塞进正文列）
            const clone = pick.cloneNode(true);
            for (const junk of clone.querySelectorAll('nav, aside, footer, header, form, .recommend, .related, .sidebar, .ad, [class*="comment"]')) junk.remove();
            const s = (clone.innerText || '').replace(/\n{3,}/g, '\n\n');
            return s.slice(0, 12000);
          },
          args: [siteSel, GENERIC_SELECTORS],
        });
        text = (r && r.result) || '';
      }
    } catch { text = ''; }   // 受限页（chrome:// 等）取不到就回落到 URL 抓取
  }
  // 验证页/反爬拦截：明确失败，不把"请完成安全验证"当正文总结
  if (text && CHALLENGE_RE.test(text.slice(0, 800))) {
    text = '';
    const err = new Error('页面被安全验证拦截，请先在浏览器里通过验证后重试');
    err.code = 'CHALLENGE';
    await setAiTask({ url, title, state: 'error', error: err.message }).catch(() => {});
    try {
      const prev = (await storageGet({ aiResults: [] })).aiResults || [];
      const list = [Object.assign({ id: 's' + Date.now().toString(36), at: now(), url, title, summary: err.message, state: 'error' }), ...prev].slice(0, 20);
      await storageSet({ aiResults: list, aiLastResult: list[0] || null });
    } catch { /* 忽略 */ }
    await focusOrOpenExt('#/ai');
    return;
  }
  await setAiTask({ url, title, state: 'running' }).catch(() => {});
  try {
    summary = (await ai.analyze({ url, title, text: text || undefined })).summary;
  } catch (e) {
    // 失败不再伪装成一条"总结"：单独记错误状态，页面出「重试」按钮
    // 关键：必须同时写进 aiResults（state=error），否则列表里那条失败记录不存在，
    // 行级重试图标的判断（result.state === 'error'）永远不成立 → 图标永不出现。
    try {
      const prev = (await storageGet({ aiResults: [] })).aiResults || [];
      let list;
      if (replaceId) {
        list = prev.map((x) => (x.id === replaceId
          ? Object.assign({}, x, { state: 'error', summary: e.message, at: now() })
          : x));
      } else {
        list = [Object.assign({ id: 's' + Date.now().toString(36), at: now(), url, title, summary: e.message, state: 'error' }), ...prev]
          .slice(0, 20);
      }
      await storageSet({ aiResults: list, aiLastResult: list[0] || null });
    } catch { /* 写失败不影响任务卡提示 */ }
    await setAiTask({ url, title, state: 'error', error: e.message }).catch(() => {});
    await focusOrOpenExt('#/ai');
    return;
  }
  await showAiResult({ url, title, summary }, replaceId).catch(() => {});
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    switch (info.menuItemId) {
      // 一级平铺菜单（与 js/sw/menus.js 创建的菜单 ID 一致）
      case 'mx-open': return openMainPage();
      case 'mx-store-current': return void await storeCurrentTab(tab);
      case 'mx-rl-add-page': {
        const url = info.pageUrl || (tab && tab.url);
        if (url) {
          const r = await addReadLater({ url, title: (tab && tab.title) || url });
          // 先留存当前页 DOM（用户已通过验证的页面最可靠），失败不影响保存
          if (r && r.entry && tab && tab.id != null) await cacheTabDom(tab.id, r.entry.id, r.entry.url);
          updateReadLaterBadge();
          notifyPages('readlater');
          scheduleAutoSync();
          flashBadge(r && r.duplicated ? '=' : '+', r && r.duplicated ? '#8a8f98' : '#30a46c');
        }
        return;
      }
      case 'mx-rl-add-link': {
        if (info.linkUrl) {
          const r = await addReadLater({ url: info.linkUrl, title: info.linkText || info.linkUrl });
          updateReadLaterBadge();
          notifyPages('readlater');
          scheduleAutoSync();
          flashBadge(r && r.duplicated ? '=' : '+', r && r.duplicated ? '#8a8f98' : '#30a46c');
        }
        return;
      }
      case 'mx-ai-add-page': {
        const url = info.pageUrl || (tab && tab.url);
        if (url) await summarizeToAiPage(url, (tab && tab.title) || url, tab && tab.id);
        return;
      }
      case 'mx-ai-add-link': {
        if (info.linkUrl) await summarizeToAiPage(info.linkUrl, info.linkText || info.linkUrl, null);
        return;
      }
      // 「更多收纳」子项（menus.js 在 mx-store-more 下创建）
      case 'note-store-all': return void await storeCurrentWindow();
      case 'note-store-highlighted': return void await storeHighlighted();
      case 'note-store-left': return void await storeSide('left');
      case 'note-store-right': return void await storeSide('right');
      case 'note-store-both': return void await storeSide('both');
      case 'note-store-allwindows': return void await storeAllWindows();
      case 'note-save-link': {
        const url = info.linkUrl;
        if (url && isValidUrl(url)) {
          const t0 = Date.now();
          await addNewListRecords([{ title: info.linkText || url, tabs: [normalizeTab({ url, title: info.linkText || url })],
            urls: [url], tags: [], time: t0, updatedAt: t0, lock: false, star: false }]);
          notifyPages('lists');
        }
        return;
      }
      default: return;
    }
  } catch (e) {
    // 菜单动作失败不再完全静默：工具栏角标「!」提示 5 秒（无 notifications 权限的最小可见反馈）
    flashErrorBadge(e);
  }
});

// 首装引导（P2-12）：曾尝试 onInstalled 自动打开主页，已回退——e2e 套件与
// omnibox/openMainPage 均按「唯一 moox.html tab」的拓扑假设工作，自动开 tab 破坏该假设；
// 且空库引导（主页空状态 + 一键收纳按钮）已覆盖首次价值引导，自动弹页反而打扰。
// 菜单构建 + 设置变更重建
buildContextMenus().then(refreshNoteMenuEnabled); // 构建后立即按当前标签位置校正置灰态（Bug5）
syncHoverScript();
updateReadLaterBadge(); // SW 每次唤醒刷新待读角标
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      buildContextMenus().then(refreshNoteMenuEnabled);
      syncHoverScript(); // 网页悬停菜单开关 → 内容脚本注册跟随
      manageAutosyncAlarm(); // 自动同步开关变化 → 周期闹钟跟随（关闭即清除）
      const l = (changes.settings.newValue || {}).mxLang; // 语言切换 → SW 侧文案（菜单/omnibox）跟随
      setSwLang(l);
    }
    if (area === 'local' && (changes.readlater || changes.settings)) updateReadLaterBadge();
  });
} catch { /* 忽略 */ }

// 周期自动同步闹钟管理（SW-2 瘦身）：仅当双通道自动同步开启时保留 5 分钟闹钟，
// 否则清除——288 次/天的无效 SW 唤醒（每次都跑菜单重建/角标/迁移探测全套）消失。
// 周期若与代码不一致（老版本升级：曾经是 30 分钟）必须重建——create 同名即覆盖。
async function manageAutosyncAlarm() {
  try {
    const s = await getSettings();
    const on = s.webdavAutoSync === 'on' || s.accountAutoSync === 'on';
    const alarm = await chrome.alarms.get('kt-autosync');
    if (on && (!alarm || alarm.periodInMinutes !== 5)) {
      await chrome.alarms.create('kt-autosync', { periodInMinutes: 5 });
    } else if (!on && alarm) {
      await chrome.alarms.clear('kt-autosync');
    }
  } catch { /* alarms 不可用忽略 */ }
}
manageAutosyncAlarm();
try {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === 'kt-badge-clear') {
      // flashErrorBadge 的兜底：SW 若在 5s setTimeout 到期前被回收，这里唤醒后补清残留 '!'
      Promise.resolve(chrome.action.getBadgeText({}))
        .then((cur) => { if (cur === '!') return chrome.action.setBadgeText({ text: '' }); })
        .catch(() => {});
      return;
    }
    if (alarm.name !== 'kt-autosync' && alarm.name !== 'kt-autosync-once') return;
    if (alarm.name === 'kt-autosync-once') autoSyncPending = false;
    if (Date.now() - lastAutoSyncAt < AUTO_SYNC_GUARD_MS && alarm.name === 'kt-autosync-once') return;
    lastAutoSyncAt = Date.now();
    try {
      const r = await sync.autoSyncIfEnabled();
      // 自动同步拉到数据后同样广播（与消息处理器行为一致），打开中的页面实时跟随
      // batch-07 F-07：account 分支返回 {pulled,pushed}（与 webdav 同形），
      // 旧写法取 r.account.changedLists 恒 undefined → 周期同步拉到的变更从不广播。
      const pulled = (r.account && r.account.pulled && r.account.pulled.changedLists)
        || (r.webdav && r.webdav.pulled && r.webdav.pulled.changedLists);
      const pulledRL = (r.account && r.account.pulled && r.account.pulled.changedRL)
        || (r.webdav && r.webdav.pulled && r.webdav.pulled.changedRL);
      if (pulled) notifyPages('lists');
      if (pulledRL) notifyPages('readlater');
    } catch { /* 自动同步失败不影响功能 */ }
  });
} catch { /* alarms 不可用时忽略 */ }

// 回收站超龄自动清理：每日 alarm 必跑；SW 唤醒补跑 12h 节流（D9：此前每次唤醒全表扫回收站）
try {
  chrome.alarms.get('kt-trash-purge', (alarm) => {
    if (!alarm) {
      try { chrome.alarms.create('kt-trash-purge', { periodInMinutes: 60 * 24 }); } catch { /* 忽略 */ }
    }
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== 'kt-trash-purge') return;
    purgeExpiredTrash().catch(() => {});
  });
  purgeExpiredTrashThrottled();
} catch { /* 忽略 */ }

// 供 Node/VM 探针与集成测试直接调用的内部纯函数/锁内服务导出（产品代码不依赖此出口）
export { tabEligible, pageEligibleCache, addReadLaterBatchInLock, addNewListRecords, importListsAtomic, openMainPage };
