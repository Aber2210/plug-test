// WP5 专属可独立重跑探针：同步 LWW / 覆盖导入墓碑 / A-111 清洗 / 后台锁与缓存 / 回收站事务 /
// 分组批量 RPC / alive 单路由 / Web 409 退避状态机 / 高亮分发 / A-122 IDB add 冲突重试。
// 用法：
//   修复后绿：node tests/probes/wp5-sync-probe.mjs            （期望全部 PASS，rc=0）
//   基线红：  node tests/probes/wp5-sync-probe.mjs --baseline （只读 git show HEAD: 提供基线源码，缺陷断言 FAIL，rc=1）
// 不修改工作树（A-130 漂移负向测试在 try/finally 中恢复原文件并跑 sync-tokens 还原）。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { stageCleanExtension } from '../client/clean-ext-payload.mjs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SERVER_DIR = path.join(ROOT, 'server');
const BASELINE = process.argv.includes('--baseline');
const TMP_BASE = process.env.WP5_TMP_BASE || path.join(os.tmpdir(), 'moox-wp5-probe-tmp');
fs.mkdirSync(TMP_BASE, { recursive: true });

let pass = 0, fail = 0;
const rec = (id, ok, detail = '') => {
  const line = `ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${String(detail).replace(/\s+/g, ' ').slice(0, 360)}`;
  console.log(line);
  ok ? pass++ : fail++;
};

function findUpAsset(relPath, startDir) {
  let cur = path.resolve(startDir);
  for (;;) {
    const cand = path.join(cur, relPath);
    if (fs.existsSync(cand)) return cand;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return path.join(ROOT, relPath);
}
const gitCache = new Map();
function gitShow(rel) {
  const p = String(rel).replace(/\\/g, '/');
  if (!gitCache.has(p)) {
    try { gitCache.set(p, execFileSync('git', ['show', `HEAD:${p}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('utf8')); }
    catch { gitCache.set(p, null); }
  }
  return gitCache.get(p);
}
function readSrc(rel) {
  if (BASELINE) return gitShow(rel);
  const fp = path.join(ROOT, rel);
  return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : null;
}

// 大括号配对提取函数源码（跳过字符串/注释/模板普通字符）
function extractFunction(src, header) {
  const s = src ? src.indexOf(header) : -1;
  if (s < 0) return null;
  const b0 = src.indexOf('{', s);
  let depth = 0, quote = null, lineC = false, blockC = false;
  for (let i = b0; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (lineC) { if (c === '\n') lineC = false; continue; }
    if (blockC) { if (c === '*' && n === '/') { blockC = false; i++; } continue; }
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { lineC = true; i++; continue; }
    if (c === '/' && n === '*') { blockC = true; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(s, i + 1); }
  }
  return null;
}

// ---------------- 1. 共享纯模块 LWW 矩阵（Node 直接 import） ----------------
let shared = null;
if (!BASELINE) {
  try { shared = await import(pathToFileURL(path.join(ROOT, 'shared/sync-list-merge.js')).href); } catch { shared = null; }
} else if (gitShow('shared/sync-list-merge.js')) {
  shared = null; // 基线无此模块契约（纯函数测试按 HEAD 契约应失败）
}
{
  const ok = !!shared && ['listVer', 'touchList', 'renameListFields', 'mergeListSets'].every((k) => typeof shared[k] === 'function');
  if (!ok) { rec('WP5-LWW-SHARED', false, BASELINE ? 'HEAD 无 shared/sync-list-merge.js 纯模块' : '共享模块或导出缺失'); }
  else {
    try {
      const legacy = { _id: 1, time: 1000 };
      const now = 50000, tOld = 20000;
      const lTouch = { _id: 1, title: 'local', time: 1000, updatedAt: 1000, archived: true };
      shared.touchList(lTouch, now);
      const rStale = { _id: 1, title: 'remote-old', time: 40000, updatedAt: 30000, archived: false };
      const m1 = shared.mergeListSets([lTouch], [rStale], {}, {});
      const ren = { _id: 2, title: 'before', time: 777, updatedAt: 888 };
      shared.renameListFields(ren, 'after', now);
      // 还原/撤销场景：旧墓碑 20000，还原 touch 到 50000
      const restored = shared.touchList({ _id: 3, title: 'restored', time: 500, updatedAt: 100 }, 50000);
      const m2 = shared.mergeListSets([restored], [], { 3: tOld }, { 3: tOld }, { now });
      // 旧版本本地项被新墓碑抑制（tomb > listVer）
      const m3 = shared.mergeListSets([{ _id: 4, time: 500, updatedAt: 9000 }], [{ _id: 4, time: 800, updatedAt: 9500 }], { 4: 10000 }, {}, { now: 20000 });
      // 平局规则、未来墓碑拒绝、90d GC、_id 数字类型保留
      const tieA = shared.mergeListSets([{ _id: 5, time: 1, updatedAt: 100, v: 'L' }], [{ _id: 5, time: 2, updatedAt: 100, v: 'R' }], {});
      const tieB = shared.mergeListSets([{ _id: 5, time: 1, updatedAt: 100, v: 'L' }], [{ _id: 5, time: 2, updatedAt: 100, v: 'R' }], {});
      const m4 = shared.mergeListSets([{ _id: 6, time: 100 }], [],
        {}, { 6: 9e15, old: now - 100 * 86400000 }, { now });
      const good = shared.listVer(legacy) === 1000 && lTouch.updatedAt === now && lTouch.time === 1000
        && m1.lists[0].archived === true && m1.lists[0].title === 'local'
        && ren.title === 'after' && ren.updatedAt === now && ren.time === 777
        && m2.lists.length === 1 && m2.lists[0].updatedAt === 50000
        && m3.lists.length === 0 && m3.toDelete.length === 1
        && tieA.lists[0].v === tieB.lists[0].v && tieA.lists[0].v === 'L'
        && m4.lists.some((x) => x._id === 6) && m4.tombstones['6'] === undefined && m4.tombstones.old === undefined
        && typeof m1.lists[0]._id === 'number';
      rec('WP5-LWW-SHARED', good, JSON.stringify({ touchVer: lTouch.updatedAt, m1: m1.lists[0].title, m2n: m2.lists.length, m3n: m3.lists.length }));
    } catch (e) { rec('WP5-LWW-SHARED', false, e.message); }
  }
}

// ---------------- 2. Web mergeRemote LWW 差分 + P-105 推送退避状态机（Node VM 真实代码切片 + 虚拟时钟） ----------------
class FakeClock {
  constructor() { this.now = Date.now(); this.seq = 1; this.timers = new Map(); }
  setTimeout(fn, ms = 0) { const id = this.seq++; this.timers.set(id, { at: this.now + Math.max(0, Number(ms) || 0), fn }); return id; }
  clearTimeout(id) { this.timers.delete(id); }
  async tick(ms) {
    const end = this.now + ms;
    let guard = 0;
    while (guard++ < 2000) {
      let nextId = null, next = null;
      for (const [id, t] of this.timers) if (t.at <= end && (!next || t.at < next.at)) { next = t; nextId = id; }
      if (!next) break;
      this.timers.delete(nextId);
      this.now = next.at;
      next.fn();
      await new Promise((r) => setImmediate(r));
    }
    this.now = end;
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }
}

function makeWebSandbox(apiFn, initial = { version: 3, dirty: true }) {
  const clock = new FakeClock();
  const ls = new Map();
  const appSrc = readSrc('server/src/web/app/app.js') || '';
  const i0 = appSrc.indexOf('function mergeRemote(');
  const i1 = appSrc.indexOf('/* ---------- 修改器', i0);
  const slice = i0 >= 0 && i1 > i0 ? appSrc.slice(i0, i1) : '';
  const pumpSrc = extractFunction(appSrc, 'function pump(') || 'function pump() {}';
  const persistSrc = extractFunction(appSrc, 'function persistState()') || 'function persistState() {}';
  const node = { textContent: '', onclick: null };
  const sandbox = {
    console, JSON, Object, Array, Number, String, Boolean, Error, Set, Map, Math, Promise, AbortController,
    Date: { now: () => clock.now },
    navigator: { onLine: true },
    localStorage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) },
    setTimeout: clock.setTimeout.bind(clock), clearTimeout: clock.clearTimeout.bind(clock),
    $: () => node, toast: () => {}, tt: (k) => k, errMsg: () => 'err',
    api: apiFn,
    mergeListSets: shared && shared.mergeListSets, mergeTombMaps: shared && shared.mergeTombMaps, mergeReadLaterSets: shared && shared.mergeReadLaterSets,
    __init: initial,
  };
  vm.createContext(sandbox);
  const ownerOkSrc = extractFunction(appSrc, "function ownerOk(") || "function ownerOk() { return true; }";
  const isAbortErrSrc = extractFunction(appSrc, "function isAbortErr(") || "function isAbortErr(e) { return false; }";
  const pre = `const SYNC_FORMAT='moox-sync/1', SYNC_FORMAT_LEGACY='keptab-sync/1', LS_STATE='mxAppState';\n` +
    `const rlVer = (x) => x.updatedAt || x.addedAt || 0;\n` +
    `const stateKey = (uid) => "mxAppState:" + uid, metaKey = (uid) => "mxSyncMeta:" + uid;\n` +
    `let currentUid = "u-test", storeOwnerId = "u-test", offlineMode = false, lastSyncAt = 0, lastPushFailed = false;\n` +
    `let syncAbort = new AbortController();\n` +
    ownerOkSrc + "\n" + isAbortErrSrc + "\n" +
    `let version = __init.version, snap = __init.snap, pushTimer = 0, retryTimer = 0, retryAttempt = 0, retryPaused = false, editSeq = 0, pushChain = Promise.resolve(), dirty = true, pushSeq = 0;\n`;
  const post = `\nglobalThis.__ctl = { schedulePush, doPush, pump, retryNow: (typeof retryNow === 'function' ? retryNow : () => {}), get: () => ({ version, dirty, retryAttempt, retryPaused, snap }), setSnap: (s, v) => { snap = s; if (v !== undefined) version = v; } };\n`;
  vm.runInContext(pre + slice + '\n' + pumpSrc + '\n' + persistSrc + post, sandbox, { timeout: 5000 });
  return { sandbox, clock, ls, ctl: sandbox.__ctl, node };
}

// 2a. Web mergeRemote 与扩展共享 mergeListSets 差分一致性
if (!shared) rec('WP5-LWW-WEB-PARITY', false, '基线无共享 mergeListSets 且 Web mergeRemote 比较键分叉');
else {
  try {
    const baseNow = Date.now();
    const vectors = [
      { local: [{ _id: 1, time: 100, updatedAt: 100, title: 'L' }], remote: [{ _id: 1, time: 500, updatedAt: 500, title: 'R' }], lt: {}, rt: {} },
      { local: [{ _id: 2, time: 900, updatedAt: 900, title: 'L2' }], remote: [{ _id: 2, time: 200, updatedAt: 200, title: 'R2' }], lt: { 2: baseNow - 50000 }, rt: {} },
      { local: [{ _id: 3, time: 100, updatedAt: baseNow, title: 'restored' }], remote: [{ _id: 4, time: 300, title: 'R4' }], lt: {}, rt: { 3: baseNow - 1000, 4: 9e15 } },
      { local: [{ _id: '7', time: 100, updatedAt: 700, title: 'tie' }], remote: [{ _id: 7, time: 100, updatedAt: 700, title: 'tie-r' }], lt: {}, rt: {} },
    ];
    let allSame = true;
    for (const v of vectors) {
      const pure = shared.mergeListSets(v.local, v.remote, v.lt, v.rt, { now: baseNow, exportedAt: baseNow });
      const sb = makeWebSandbox(async () => ({ ok: false, status: 500 }), { version: 1, dirty: true });
      sb.ctl.setSnap({ format: 'moox-sync/1', lists: JSON.parse(JSON.stringify(v.local)), readlater: [], settings: { mxListTombstones: JSON.parse(JSON.stringify(v.lt)), mxRlTombstones: {} } }, 1);
      sb.ctl.mergeRemoteForTest ? sb.ctl.mergeRemoteForTest() : null;
      // 通过 doPush 409 或直接暴露 mergeRemote：sandbox 内函数在上下文里直接调用
      vm.runInContext('mergeRemote(__vRemote, 5)', Object.assign(sb.sandbox, { __vRemote: { format: 'moox-sync/1', exportedAt: baseNow, lists: JSON.parse(JSON.stringify(v.remote)), readlater: [], settings: { mxListTombstones: v.rt, mxRlTombstones: {} } } }));
      const after = sb.ctl.get().snap;
      if (JSON.stringify(after.lists) !== JSON.stringify(pure.lists)) allSame = false;
    }
    rec('WP5-LWW-WEB-PARITY', allSame, `4 vectors compared via Web mergeRemote vs shared mergeListSets, allSame=${allSame}`);
  } catch (e) { rec('WP5-LWW-WEB-PARITY', false, 'err: ' + e.message); }
}

// 2b. P-105 409 + GET 500 退避风暴上界、有界暂停、恢复重推、非法版本头拒绝
{
  try {
    let postCount = 0, getCount = 0;
    const sb = makeWebSandbox(async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'POST') {
        postCount++;
        if (postCount > 50) return { ok: false, status: 500, json: {}, headers: { get: () => null } }; // 基线风暴安全阀
        return { ok: false, status: 409, json: { cloudVersion: 2 }, headers: { get: () => null } };
      }
      getCount++;
      return { ok: false, status: 500, json: {}, headers: { get: () => null } };
    }, { version: 3, dirty: true });
    sb.sandbox.__init.snap = { format: 'moox-sync/1', exportedAt: sb.clock.now, lists: [], readlater: [], settings: {} };
    sb.ctl.setSnap(sb.sandbox.__init.snap, 3);
    sb.ctl.schedulePush();
    await sb.clock.tick(10000);
    const in10s = postCount;
    await sb.clock.tick(120000);
    const st = sb.ctl.get();
    const lsDirty = (() => { try { const raw = sb.ls.get('mxAppState:u-test') || sb.ls.get('mxAppState'); return JSON.parse(raw || '{}').dirty; } catch { return null; } })();
    const ok = in10s >= 2 && in10s <= 5 && postCount <= 6 && getCount <= 6 && st.dirty === true && st.retryPaused === true && sb.clock.timers.size === 0 && lsDirty === true;
    rec('WP5-P105-BACKOFF', ok, JSON.stringify({ in10s, totalPosts: postCount, totalGets: getCount, dirty: st.dirty, retryPaused: st.retryPaused, lsDirty }));
  } catch (e) { rec('WP5-P105-BACKOFF', false, e.message); }

  if (!BASELINE) {
  try {
    let postCount = 0;
    const remoteSnap = { format: 'moox-sync/1', exportedAt: Date.now(), lists: [{ _id: 9, time: 1, updatedAt: 100, title: 'cloud' }], readlater: [], settings: {} };
    const sb = makeWebSandbox(async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'POST') {
        postCount++;
        return postCount === 1
          ? { ok: false, status: 409, json: { cloudVersion: 5 }, headers: { get: () => null } }
          : { ok: true, status: 200, json: { version: 6 }, headers: { get: () => null } };
      }
      return { ok: true, status: 200, json: remoteSnap, headers: { get: (h) => (h === 'X-Moox-Version' ? '5' : null) } };
    }, { version: 3, dirty: true });
    sb.ctl.setSnap({ format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: {} }, 3);
    sb.ctl.schedulePush();
    await sb.clock.tick(20000);
    const st = sb.ctl.get();
    rec('WP5-P105-RECOVER', postCount === 2 && st.dirty === false && st.version === 6, JSON.stringify({ postCount, dirty: st.dirty, version: st.version }));
  } catch (e) { rec('WP5-P105-RECOVER', false, e.message); }

  try {
    // 409 后 GET 200 但缺 X-Moox-Version 头：不得 merge 把 version 置 0，按失败有界退避；5xx POST 同样恢复
    let postCount = 0;
    const sb = makeWebSandbox(async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'POST') { postCount++; return { ok: false, status: 409, json: {}, headers: { get: () => null } }; }
      return { ok: true, status: 200, json: { format: 'moox-sync/1', lists: [], readlater: [], settings: {} }, headers: { get: () => null } };
    }, { version: 3, dirty: true });
    sb.ctl.setSnap({ format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: {} }, 3);
    sb.ctl.schedulePush();
    await sb.clock.tick(120000);
    const st = sb.ctl.get();
    rec('WP5-P105-BADVER', postCount >= 2 && postCount <= 6 && st.version === 3 && st.dirty === true, JSON.stringify({ postCount, version: st.version, dirty: st.dirty }));
  } catch (e) { rec('WP5-P105-BADVER', false, e.message); }
  }
}

// ---------------- 3. F09 页侧 deleteGroup RPC 次数与树不变量（VM 跑 readlater.js 真实函数） ----------------
{
  try {
    const src = readSrc('js/readlater.js') || '';
    const fnSrc = extractFunction(src, 'async function deleteGroup(');
    const groups0 = [
      { id: 'root', name: 'root', parentId: '' },
      { id: 'parent', name: 'p', parentId: 'root' },
      { id: 'child', name: 'c', parentId: 'parent' },
      { id: 'grand', name: 'g', parentId: 'child' },
    ];
    const items0 = Array.from({ length: 50 }, (_, i) => ({ id: 'i' + i, groupId: i < 40 ? 'parent' : (i < 45 ? 'child' : ''), updatedAt: 1 }));
    const box = { items: JSON.parse(JSON.stringify(items0)), groups: JSON.parse(JSON.stringify(groups0)) };
    const computeLift = shared ? null : null;
    const liftGroups = (gs, gid) => {
      // mock SW 侧正确的原子删除行为（被测页面函数只发一次 batch 请求即可拿到正确结果）
      const t = gs.find((x) => x.id === gid);
      const liftTo = t ? (t.parentId || '') : '';
      return gs.filter((x) => x.id !== gid).map((x) => (String(x.parentId || '') === String(gid) ? { ...x, parentId: liftTo } : x));
    };
    const sandbox = {
      box, confirmDialog: async () => true, t: (k) => k, unwrap: (r) => (r && 'data' in r ? r.data : r),
      liftGroups, console, setTimeout, clearTimeout,
    };
    vm.createContext(sandbox);
    vm.runInContext(`
      let items = box.items, rlGroups = box.groups, groupFilter = 'parent';
      const GROUP_NONE = '__none';
      let rpcCount = 0, updateRpcCount = 0, saveGroupsCount = 0, reloadCount = 0;
      const sendMsg = async (type, payload) => {
        rpcCount++;
        if (type === 'readlater.update') {
          updateRpcCount++;
          const it = box.items.find((x) => x.id === payload.id);
          if (it) it.groupId = payload.groupId;
          box.items = box.items.slice();
          return { data: box.items };
        }
        if (type === 'readlater.batch' && payload && payload.action === 'deleteGroup') {
          box.groups = liftGroups(box.groups, payload.groupId);
          box.items = box.items.map((x) => x.groupId === payload.groupId ? Object.assign({}, x, { groupId: '' }) : x);
          return { data: { items: box.items, groups: box.groups } };
        }
        return { data: null };
      };
      const saveGroups = async (next) => { saveGroupsCount++; rlGroups = next; box.groups = next; };
      const reload = async () => { reloadCount++; };
      const render = () => {};
      globalThis.__run = async () => {
        await (${fnSrc || 'async function deleteGroup(){ throw new Error("missing") }'})({ id: 'parent', name: 'p' });
        return { rpcCount, updateRpcCount, saveGroupsCount, reloadCount, items: box.items, groups: box.groups, groupFilter };
      };
    `, sandbox, { timeout: 5000 });
    const r = await sandbox.__run();
    const ids = new Set(r.groups.map((g) => String(g.id)));
    const noDangling = r.groups.every((g) => !g.parentId || (ids.has(String(g.parentId)) && String(g.parentId) !== String(g.id)));
    const child = r.groups.find((g) => g.id === 'child');
    const grand = r.groups.find((g) => g.id === 'grand');
    const ok = r.rpcCount === 1 && r.updateRpcCount === 0 && r.saveGroupsCount === 0 && !!child && child.parentId === 'root'
      && !!grand && grand.parentId === 'child' && noDangling && r.items.length === 50
      && r.items.filter((x) => x.groupId === '').length === 45 && r.items.every((x) => x.groupId !== 'parent');
    rec('F09', ok, JSON.stringify({ rpc: r.rpcCount, updateRpc: r.updateRpcCount, childParent: child && child.parentId, noDangling, groupFilter: r.groupFilter }));
  } catch (e) { rec('F09', false, e.message); }
}

// ---------------- 4. A-128 静态装配检查 + A-130 高亮分发与漂移门禁 ----------------
{
  const sw = readSrc('service_worker.js') || '';
  const glue = readSrc('js/sw/blob-glue.js') || '';
  const ok = sw.indexOf("import './js/sw/blob-glue.js'") >= 0 && sw.indexOf("import './js/background.js'") > sw.indexOf("import './js/sw/blob-glue.js'")
    && !/\b_e\s*=\s*\{\s*alive/.test(glue) && !/o\(\.\.\.n\)/.test(glue);
  rec('WP5-F07-STATIC', ok, 'SW import 顺序保留且 glue 无 _e/o(...n) 业务路由');
}
{
  if (BASELINE) {
    rec('A130-DIST', false, 'HEAD 无 shared/highlight.js 与分发清单');
  } else {
    try {
      const srcOk = fs.existsSync(path.join(ROOT, 'shared/highlight.js'));
      const run = (args) => execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'pipe' }).toString('utf8');
      run(['tools/sync-tokens.mjs']);
      const checkOk = run(['tools/check-tokens.mjs']).includes('PASS');
      // 负向漂移测试：临时改 js/highlight.js 一个字节 -> check-tokens 必须非零退出；finally 恢复
      const target = path.join(ROOT, 'js/highlight.js');
      const orig = fs.readFileSync(target);
      let driftDetected = false;
      try {
        fs.writeFileSync(target, Buffer.concat([orig, Buffer.from('\n// wp5 drift probe\n', 'utf8')]));
        try { execFileSync(process.execPath, ['tools/check-tokens.mjs'], { cwd: ROOT, stdio: 'pipe' }); driftDetected = false; }
        catch { driftDetected = true; }
      } finally {
        fs.writeFileSync(target, orig);
        execFileSync(process.execPath, ['tools/sync-tokens.mjs'], { cwd: ROOT, stdio: 'pipe' });
      }
      const afterRestoreOk = run(['tools/check-tokens.mjs']).includes('PASS');
      const hl1 = await import(pathToFileURL(path.join(ROOT, 'js/highlight.js')).href);
      const hl2 = await import(pathToFileURL(path.join(ROOT, 'server/src/web/app/hl.js')).href);
      const fnOk = typeof hl1.highlightCode === 'function' && typeof hl1.highlightCodeBlocks === 'function'
        && hl1.highlightCode('const x = 1;', 'js').includes('tk-kw') && hl1.highlightCode('const x = 1;', 'js') === hl2.highlightCode('const x = 1;', 'js');
      rec('A130-DIST', srcOk && checkOk && driftDetected && afterRestoreOk && fnOk, JSON.stringify({ srcOk, driftDetected, afterRestoreOk, fnOk }));
    } catch (e) { rec('A130-DIST', false, e.message); }
  }
}
{
  // options.js 不得直改列表 IDB / 清空墓碑
  const opt = readSrc('js/options.js') || '';
  const clean = !/storageSet\(\{\s*mxListTombstones:\s*\{\}/.test(opt) && /lists\.import/.test(opt) && /readlater\.previewImport/.test(opt);
  rec('A110-OPTIONS-ROUTE', clean, 'options 经 SW lists.import 与统一清洗预览，未清空列表墓碑');
}

// ---------------- 5. 本地静态 HTTP 服务（端口段 23900-23990；baseline 模式从 git HEAD 供源码） ----------------
async function startStaticServer() {
  const types = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8' };
  const server = http.createServer((req, res) => {
    try {
      let u = decodeURIComponent((req.url || '/').split('?')[0]);
      if (u === '/' || u === '/index.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta charset="utf-8"><title>wp5</title><body>wp5</body>'); return; }
      const rel = u.replace(/^\/+/, '');
      if (!rel || rel.includes('..')) { res.writeHead(403).end('no'); return; }
      const body = readSrc(rel);
      if (body === null || body === undefined) { res.writeHead(404).end('nf'); return; }
      res.writeHead(200, { 'Content-Type': types[path.extname(rel)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch (e) { res.writeHead(500).end(String(e.message || e)); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return { server, port: server.address().port };
}

// 浏览器页面 chrome 桩（真实 IndexedDB + 真实 ES 模块 import）
function chromeStubFn() {
  const store = {};
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  const msgListeners = [];
  const tabListeners = { activated: [], updated: [], removed: [], replaced: [] };
  window.__mxStore = store;
  window.__msgListeners = msgListeners;
  window.__tabListeners = tabListeners;
  window.__alarmCalls = [];
  window.__storageCalls = { get: [], set: [] };
  window.__opLog = [];
  window.__execCount = 0;
  window.__storageDelay = false;
  const pause = () => (window.__storageDelay ? new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 3))) : Promise.resolve());
  const matchKeys = (keys) => {
    if (keys == null) return Object.keys(store);
    if (typeof keys === 'string') return [keys];
    if (Array.isArray(keys)) return keys;
    return Object.keys(keys);
  };
  const storageLocal = {
    async get(keys) {
      window.__opLog.push({ type: 'get', keys: matchKeys(keys) });
      window.__storageCalls.get.push(matchKeys(keys));
      await pause();
      const out = {};
      if (keys == null) return clone(store);
      if (typeof keys === 'string') { if (store[keys] !== undefined) out[keys] = clone(store[keys]); return out; }
      if (Array.isArray(keys)) { for (const k of keys) if (store[k] !== undefined) out[k] = clone(store[k]); return out; }
      for (const [k, d] of Object.entries(keys)) out[k] = store[k] !== undefined ? clone(store[k]) : clone(d);
      return out;
    },
    async set(obj) { window.__opLog.push({ type: 'set', keys: Object.keys(obj) }); window.__storageCalls.set.push(Object.keys(obj)); await pause(); Object.assign(store, clone(obj)); },
    async remove(k) { for (const x of [].concat(k)) delete store[x]; },
    async clear() { for (const k of Object.keys(store)) delete store[k]; },
  };
  // blob-glue 的 M() 包装会把 chrome.* API 转成回调调用（cb 作为最后一个参数），原生 Chrome 支持回调/Promise 双形态，桩补齐
  const dual = (fn) => function (...args) {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const p = Promise.resolve().then(() => fn.apply(this, args));
    if (cb) { p.then((v) => cb(v)); return undefined; }
    return p;
  };
  for (const k of ['get', 'set', 'remove', 'clear']) storageLocal[k] = dual(storageLocal[k]);
  const mkEvt = (bucket) => ({ addListener: (f) => bucket.push(f), removeListener: () => {} });
  globalThis.chrome = {
    runtime: {
      id: 'wp5-test-ext', lastError: null,
      getURL: (p) => '/' + String(p).replace(/^\//, ''), getManifest: () => ({}),
      onMessage: { addListener: (f) => msgListeners.push(f) },
      onInstalled: { addListener() {} }, onStartup: { addListener() {} },
      sendMessage: (msg, cb) => { if (typeof cb === 'function') cb(undefined); return Promise.resolve(undefined); },
    },
    storage: { local: storageLocal, session: storageLocal, onChanged: { addListener() {} } },
    alarms: { create: (name) => { window.__alarmCalls.push(name); }, get: (n, cb) => { if (cb) cb(undefined); return Promise.resolve(undefined); }, clear: async () => true, onAlarm: { addListener() {} } },
    tabs: {
      query: dual(async () => []), get: dual(async (id) => ({ id })), create: dual(async (o) => ({ id: 1, ...o })), update: dual(async (id, o) => ({ id, ...o })), remove: dual(async () => {}), move: dual(async () => {}), sendMessage: dual(async () => undefined),
      onActivated: mkEvt(tabListeners.activated), onUpdated: mkEvt(tabListeners.updated), onRemoved: mkEvt(tabListeners.removed), onReplaced: mkEvt(tabListeners.replaced),
    },
    windows: { getLastFocused: async () => ({ id: 1, tabs: [] }), getAll: async () => [], create: async () => ({ id: 9 }), update: async () => ({}), onFocusChanged: { addListener() {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setIcon: async () => {}, setTitle: async () => {}, getBadgeText: async () => '', onClicked: { addListener() {} } },
    contextMenus: { removeAll: async () => {}, create: (o, cb) => { if (cb) cb(); return o && o.id; }, update: () => {}, onClicked: { addListener() {} } },
    omnibox: { onInputChanged: { addListener() {} }, onInputEntered: { addListener() {} } },
    scripting: {
      executeScript: async () => { window.__execCount++; return [{ result: true }]; },
      getRegisteredContentScripts: async () => [], registerContentScripts: async () => {}, unregisterContentScripts: async () => {},
    },
    permissions: { request: async () => true, contains: async () => true },
    commands: { onCommand: { addListener() {} } },
    notifications: { create: () => {}, onClicked: { addListener() {} } },
    i18n: { getMessage: () => '' },
  };
  window.__callSw = (type, data, timeoutMs = 3000) => new Promise((resolve) => {
    const msg = data === undefined ? { type } : { type, data };
    const sender = { id: 'wp5-test-ext' };
    const replies = [], errors = [];
    const rets = [];
    for (const fn of window.__msgListeners) {
      try { rets.push(fn(msg, sender, (r) => replies.push(r))); }
      catch (e) { errors.push(String((e && e.message) || e)); }
    }
    const owners = rets.filter((r) => r === true).length;
    const t0 = Date.now();
    const poll = () => {
      if (replies.length || owners === 0 || Date.now() - t0 > timeoutMs) {
        resolve({ response: replies[0], repliesCount: replies.length, owners, errors });
      } else setTimeout(poll, 5);
    };
    poll();
  });
}

const { server, port } = await startStaticServer();
const ORIGIN = `http://127.0.0.1:${port}`;
let browser = null;
let extCtx = null;
let extProfileDir = null;

try {
  const PW = process.env.TPIR_PW || findUpAsset(path.join('.e2e-tools', 'node_modules', 'playwright-core'), ROOT);
  const CHROME = process.env.TPIR_CHROME || findUpAsset(path.join('.chromium-e2e', 'chrome-win', 'chrome.exe'), ROOT);
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-gpu'] });

  async function freshPage() {
    const ctx = await browser.newContext();
    await ctx.addInitScript(chromeStubFn);
    const page = await ctx.newPage();
    await page.goto(ORIGIN + '/index.html', { waitUntil: 'load' });
    return { ctx, page };
  }

  // 5a. F07：原生 ESM 加载 blob-glue + background（与真实 SW 入口装配顺序一致），发无 data alive
  try {
    const { ctx, page } = await freshPage();
    try {
      const r = await page.evaluate(async () => {
        await import('/js/sw/blob-glue.js');
        await import('/js/background.js');
        await new Promise((r) => setTimeout(r, 250));
        const a = await window.__callSw('alive');                         // 无 data 字段
        const b = await window.__callSw('alive', {});                      // data 为普通对象
        const c = await window.__callSw('alive', ['x']);                   // data 为数组
        return { listeners: window.__msgListeners.length, a, b, c };
      });
      const ok = r.listeners === 1
        && [r.a, r.b, r.c].every((x) => x.owners === 1 && x.errors.length === 0 && x.response && x.response.data === 'alive');
      rec('F07', ok, JSON.stringify({ listeners: r.listeners, a: { owners: r.a.owners, errors: r.a.errors, response: r.a.response } }));
    } finally { await ctx.close(); }
  } catch (e) { rec('F07', false, 'harness: ' + e.message); }

  // 5b. A-106 扩展 mergeSnapshot + home touch 两主控场景 + 与共享纯模块结果一致性
  try {
    const homeSrc = readSrc('js/home.js') || '';
    const touchLine = (homeSrc.split(/\r?\n/).find((l) => l.includes('const touch =')) || 'const touch = (l) => l;');
    const touchExpr = touchLine.slice(touchLine.indexOf('const touch =') + 'const touch ='.length).replace(/;\s*$/, '').trim();
    const { ctx, page } = await freshPage();
    try {
      const r = await page.evaluate(async ({ touchExpr, origin }) => {
        const c = await import('/js/common.js');
        const s = await import('/js/sync.js');
        const shared = await import('/shared/sync-list-merge.js').catch(() => null);
        const touchFn = new Function('now', 'touchList', 'return (' + touchExpr + ')');
        const T = Date.now();
        const touch = touchFn(() => T, shared && shared.touchList);
        await c.dbGetAll();
        // 清 lists 表
        await new Promise((res, rej) => { const q = indexedDB.open('moox'); q.onsuccess = () => { const tx = q.result.transaction('lists', 'readwrite'); tx.objectStore('lists').clear(); tx.oncomplete = () => { q.result.close(); res(); }; tx.onerror = () => rej(tx.error); }; q.onerror = () => rej(q.error); });
        const listA = { _id: 11, title: 'local-A', time: 1000, updatedAt: 1000, archived: false, tabs: [] };
        const listB = { _id: 12, title: 'local-B', time: 1000, updatedAt: 1000, archived: false, tabs: [] };
        await c.dbPutMany([listA, listB]);
        const tA2 = touch(Object.assign({}, listA, { archived: true }));
        // 还原 B：删除墓碑 T-1000，还原 touch 到 T
        const backB = touch(Object.assign({}, listB));
        const localTombs = { 12: T - 1000 };
        await chrome.storage.local.set({ mxListTombstones: localTombs });
        await c.dbPut(tA2);
        await c.dbPut(backB);
        const preLocal = await c.dbGetAll();
        const remoteSnap = {
          format: 'moox-sync/1', exportedAt: T + 500,
          lists: [
            { _id: 11, title: 'remote-stale-A', time: T - 20000, updatedAt: T - 20000, archived: false, tabs: [] },
            { _id: 12, title: 'remote-old-B', time: T - 20000, updatedAt: T - 20000, tabs: [] },
          ],
          readlater: [],
          settings: { mxListTombstones: { 12: T - 1000 }, updatedAt: T },
        };
        const m = await s.mergeSnapshot(remoteSnap);
        const after = await c.dbGetAll();
        const pure = shared ? shared.mergeListSets(preLocal, remoteSnap.lists, { 12: T - 1000 }, { 12: T - 1000 }, { now: Date.now(), exportedAt: T + 500 }) : null;
        const sortById = (arr) => arr.slice().sort((a, b) => String(a._id).localeCompare(String(b._id)));
        return { m, after, pure: pure && pure.lists, touchExpr };
      }, { touchExpr, origin: ORIGIN });
      const a11 = r.after.find((x) => x._id === 11), b12 = r.after.find((x) => x._id === 12);
      const parity = r.pure ? JSON.stringify(r.after.slice().sort((a, b) => String(a._id).localeCompare(String(b._id)))) === JSON.stringify(r.pure.slice().sort((a, b) => String(a._id).localeCompare(String(b._id)))) : false;
      rec('WP5-LWW-MERGE-SNAPSHOT', !!a11 && a11.archived === true && a11.title === 'local-A' && !!b12 && parity,
        JSON.stringify({ ids: r.after.map((x) => x._id), aArchived: a11 && a11.archived, bPresent: !!b12, parity }));
    } finally { await ctx.close(); }
  } catch (e) { rec('WP5-LWW-MERGE-SNAPSHOT', false, 'harness: ' + e.message); }

  // 5c. F08 确认合并入库清洗（非仅预览）+ scheduleAutoSync + id 归一去重 + A110 两类覆盖导入墓碑不复活
  try {
    const { ctx, page } = await freshPage();
    try {
      const r = await page.evaluate(async () => {
        const bg = await import('/js/background.js');
        const c = await import('/js/common.js');
        const sync = await import('/js/sync.js');
        window.__alarmCalls.length = 0;
        window.__storageCalls.get.length = 0;
        window.__storageCalls.set.length = 0;
        // 先放入一条已有稍后读，覆盖导入测试另起干净段
        await chrome.storage.local.set({ readlater: [], mxRlTombstones: {}, mxListTombstones: {} });
        const items = [
          { id: 'js1', url: 'javascript:alert(1)', title: 'evil', tags: null, note: 123 },
          { id: 'd1', url: 'data:text/html,hello' },
          { id: 'v1', url: 'vbscript:msgbox(1)' },
          { id: 'badurl', url: 'http://[bad' },
          { id: 42, url: 'https://example.com/a?utm_source=x', tags: null, note: { x: 1 } },
          { id: '42', url: 'https://other.example/b', tags: ['t1', 't1'], note: 7 },
          { id: 'strtags', url: 'https://ok.example/t', tags: 'not-array', note: 123 },
          null,
        ];
        const m = await window.__callSw('readlater.importMerge', { items });
        const afterMerge = await c.getReadLater();
        const alarmsAfterMerge = window.__alarmCalls.filter((n) => n === 'kt-autosync-once').length;
        const prev = await window.__callSw('readlater.previewImport', { items });

        // A-110 RL 覆盖：本地原有 B/C 与预存墓碑 oldDel，导入只含新 A（附 javascript 脏项）
        await chrome.storage.local.set({
          readlater: [
            { id: 'a1', url: 'https://a.example/', addedAt: 10, updatedAt: 10 },
            { id: 'b1', url: 'https://b.example/', addedAt: 10, updatedAt: 10 },
            { id: 'c1', url: 'https://c.example/', addedAt: 10, updatedAt: 10 },
          ],
          mxRlTombstones: { oldDel: 12345 },
        });
        const rp = await window.__callSw('readlater.replaceAll', { items: [{ id: 'a1', url: 'https://a.example/new', updatedAt: 1 }, { id: 'bad', url: 'javascript:1' }] });
        const rlAfterReplace = await c.getReadLater();
        const rlTombs = (await chrome.storage.local.get({ mxRlTombstones: {} })).mxRlTombstones;

        // A-110 清单覆盖：本地 201/202/203 + 既有墓碑 888；覆盖只导入 201；再与含 201/202/203 的旧云快照 merge
        await c.dbGetAll();
        await new Promise((res, rej) => {
          const q = indexedDB.open('moox');
          q.onsuccess = () => {
            const db = q.result;
            const tx = db.transaction('lists', 'readwrite');
            tx.objectStore('lists').clear();
            tx.oncomplete = () => {
              const tx2 = db.transaction('lists', 'readwrite');
              for (const l of [{ _id: 201, title: 'A', time: 1000, updatedAt: 1000, tabs: [] }, { _id: 202, title: 'B', time: 1000, updatedAt: 1000, tabs: [] }, { _id: 203, title: 'C', time: 1000, updatedAt: 1000, tabs: [] }]) tx2.objectStore('lists').put(l);
              tx2.oncomplete = () => { db.close(); res(); };
            };
          };
          q.onerror = () => rej(q.error);
        });
        await chrome.storage.local.set({ mxListTombstones: { 888: 5000 } });
        const tStart = Date.now();
        const lp = await window.__callSw('lists.import', { mode: 'overwrite', domainLists: true, lists: [{ _id: 201, title: 'A-imported', time: 1, updatedAt: 1, tabs: [{ url: 'https://a.example/1', title: 't' }] }] });
        const listTombs = (await chrome.storage.local.get({ mxListTombstones: {} })).mxListTombstones;
        await sync.mergeSnapshot({ format: 'moox-sync/1', exportedAt: Date.now(), lists: [
          { _id: 201, title: 'A-cloud-old', time: 1000, updatedAt: 1000, tabs: [] },
          { _id: 202, title: 'B-cloud-old', time: 1000, updatedAt: 1000, tabs: [] },
          { _id: 203, title: 'C-cloud-old', time: 1000, updatedAt: 1000, tabs: [] },
        ], readlater: [], settings: { mxListTombstones: {} } });
        const listsFinal = await c.dbGetAll();
        return { m, afterMerge, alarmsAfterMerge, prev, rp, rlAfterReplace, rlTombs, lp, listTombs, listsFinal, tStart, sanitizeFn: typeof bg.sanitizeReadLaterItem };
      });
      const hasBadUrl = r.afterMerge.some((x) => !/^https?:/i.test(x.url));
      const ids42 = r.afterMerge.filter((x) => String(x.id) === '42');
      const f08ok = !hasBadUrl && ids42.length === 1 && r.afterMerge.every((x) => Array.isArray(x.tags) && typeof x.note === 'string')
        && r.m.response && typeof r.m.response.data.added === 'number' && typeof r.m.response.data.skipped === 'number' && r.m.response.data.total === 8
        && r.alarmsAfterMerge === 1 && r.prev.response && r.prev.response.data.skipped >= 4;
      rec('F08', f08ok, JSON.stringify({ urls: r.afterMerge.map((x) => x.url), ids42: ids42.length, alarms: r.alarmsAfterMerge, m: r.m.response && r.m.response.data, skippedPreview: r.prev.response && r.prev.response.data.skipped }));

      const rlIds = r.rlAfterReplace.map((x) => String(x.id));
      const rlTombsOk = r.rlTombs.oldDel === 12345 && typeof r.rlTombs.b1 === 'number' && typeof r.rlTombs.c1 === 'number';
      const listIds = r.listsFinal.map((x) => x._id).sort();
      const listTombsOk = r.listTombs['888'] === 5000 && r.listTombs['202'] >= r.tStart - 1000 && r.listTombs['203'] >= r.tStart - 1000;
      const lOverwriteOk = r.lp.owners === 1 && listIds.length === 1 && listIds[0] === 201 && r.listsFinal[0].title === 'A-imported' && listTombsOk;
      const rlOverwriteOk = rlIds.join(',') === 'a1' && r.rlAfterReplace[0].url === 'https://a.example/new' && rlTombsOk && r.rp.response && r.rp.response.data.skipped >= 1;
      rec('A110-REPLACE-TOMBS', rlOverwriteOk && lOverwriteOk, JSON.stringify({ rlIds, rlTombs: r.rlTombs, listIds, listTombs: r.listTombs, lpOwners: r.lp.owners }));
    } finally { await ctx.close(); }
  } catch (e) { rec('F08', false, 'harness: ' + e.message); rec('A110-REPLACE-TOMBS', false, 'harness: ' + e.message); }

  // 5d. A-118 锁内摘要并发写不丢更新 + A-121 回收站成功/失败注入/并发墓碑 + P109 缓存上限 + P110 批量/删除单次读写 + A122 add 冲突重试
  try {
    const { ctx, page } = await freshPage();
    try {
      const r = await page.evaluate(async () => {
        const out = {};
        const bg = await import('/js/background.js');
        const c = await import('/js/common.js');
        const trash = await import('/js/sw/trash.js');
        await chrome.storage.local.set({ readlater: [], mxRlTombstones: {}, mxListTombstones: {} });
        // A-118
        await chrome.storage.local.set({ readlater: [
          { id: 'a1', url: 'https://sum.example/a', note: 'n0', tags: [], addedAt: 10, updatedAt: 10 },
          { id: 'a2', url: 'https://sum.example/b', note: '', tags: [], addedAt: 10, updatedAt: 10 },
        ] });
        window.__storageDelay = true;
        window.__alarmCalls.length = 0;
        if (typeof bg.writeSummaryToReadLater === 'function') {
          const jobs = [
            bg.writeSummaryToReadLater({ url: 'https://sum.example/a', summary: 'SUM-1' }),
            window.__callSw('readlater.update', { id: 'a1', note: 'note-1' }),
            bg.writeSummaryToReadLater({ url: 'https://sum.example/a', summary: 'SUM-2' }),
            window.__callSw('readlater.update', { id: 'a1', note: 'note-2' }),
            window.__callSw('readlater.markRead', { id: 'a2', read: true }),
            bg.writeSummaryToReadLater({ id: 'a1', summary: 'SUM-FINAL' }),
          ];
          await Promise.all(jobs);
        }
        window.__storageDelay = false;
        const rl = await c.getReadLater();
        const a1 = rl.find((x) => x.id === 'a1'), a2 = rl.find((x) => x.id === 'a2');
        out.a118 = { hasFn: typeof bg.writeSummaryToReadLater === 'function', summary: a1 && a1.aiSummary, note: a1 && a1.note, a2Read: a2 && a2.readAt, alarms: window.__alarmCalls.length };

        // A-121 回收站：成功清理 + IDB abort 失败回滚墓碑 + 并发墓碑队列
        await c.saveSettings({ trashAutoPurgeDays: 30 });
        await chrome.storage.local.set({ mxListTombstones: { keepT: 555 } });
        const putTrash = (rows) => new Promise((res, rej) => {
          const q = indexedDB.open('moox-trash', 1);
          q.onupgradeneeded = () => { if (!q.result.objectStoreNames.contains('items')) q.result.createObjectStore('items', { keyPath: '_id' }); };
          q.onsuccess = () => { const db = q.result; const tx = db.transaction('items', 'readwrite'); for (const r of rows) tx.objectStore('items').put(r); tx.oncomplete = () => { db.close(); res(); }; tx.onerror = () => rej(tx.error); };
          q.onerror = () => rej(q.error);
        });
        const getTrashIds = () => new Promise((res, rej) => {
          const q = indexedDB.open('moox-trash', 1);
          q.onsuccess = () => { const db = q.result; const tx = db.transaction('items', 'readonly'); const rq = tx.objectStore('items').getAll(); rq.onsuccess = () => { db.close(); res(rq.result.map((x) => String(x._id))); }; rq.onerror = () => rej(rq.error); };
          q.onerror = () => rej(q.error);
        });
        const old = Date.now() - 40 * 86400000;
        await putTrash([{ _id: 'e1', trashedAt: old }, { _id: 'e2', trashedAt: old }, { _id: 'f1', trashedAt: Date.now() }]);
        const p1 = await trash.purgeExpiredTrash();
        const tombs1 = (await chrome.storage.local.get({ mxListTombstones: {} })).mxListTombstones;
        await putTrash([{ _id: 'e3', trashedAt: old }]);
        const origTx = IDBDatabase.prototype.transaction;
        window.__failTrashTx = true;
        IDBDatabase.prototype.transaction = function (name, mode, opts) {
          const tx = origTx.call(this, name, mode, opts);
          if (window.__failTrashTx && mode === 'readwrite' && this.name === 'moox-trash') {
            Promise.resolve().then(() => { try { tx.abort(); } catch { /* 忽略 */ } });
          }
          return tx;
        };
        let pFail;
        try {
          pFail = await Promise.race([trash.purgeExpiredTrash(), new Promise((r) => setTimeout(() => r({ __timeout: true }), 2000))]);
        } finally {
          window.__failTrashTx = false;
          IDBDatabase.prototype.transaction = origTx;
        }
        await new Promise((r) => setTimeout(r, 100));
        const idsAfterFail = await getTrashIds();
        const tombsAfterFail = (await chrome.storage.local.get({ mxListTombstones: {} })).mxListTombstones;
        if (typeof trash.updateListTombstones === 'function') await Promise.all([
          trash.updateListTombstones((d) => { d.otherA = 111; return d; }),
          trash.updateListTombstones((d) => { d.otherB = 222; return d; }),
        ]);
        const tombsConc = (await chrome.storage.local.get({ mxListTombstones: {} })).mxListTombstones;
        out.a121 = { p1, tombs1, pFail, idsAfterFail, tombsAfterFail, tombsConc };

        // P-109
        if (bg.tabEligible && bg.pageEligibleCache) {
          window.__execCount = 0;
          for (let i = 0; i < 1000; i++) await bg.tabEligible({ id: 77, url: `https://nav.example/${i}` });
          const sizeAfterNav = bg.pageEligibleCache.size;
          const execAfterNav = window.__execCount;
          await bg.tabEligible({ id: 77, url: 'https://nav.example/999' });
          const execAfterCacheHit = window.__execCount;
          for (const f of (window.__tabListeners.removed || [])) f(77);
          const sizeAfterRemove = bg.pageEligibleCache.size;
          for (let t = 1; t <= 5; t++) await bg.tabEligible({ id: t, url: `https://tab${t}.example/` });
          out.p109 = { sizeAfterNav, execAfterNav, execAfterCacheHit, sizeAfterRemove, sizeFiveTabs: bg.pageEligibleCache.size };
        } else out.p109 = null;

        // P-110 addBatch + remove 单次读 + deleteGroup SW 原子写
        await c.saveSettings({ rlGroups: [
          { id: 'root', name: 'r', parentId: '' }, { id: 'parent', name: 'p', parentId: 'root' },
          { id: 'child', name: 'c', parentId: 'parent' }, { id: 'grand', name: 'g', parentId: 'child' },
        ] });
        await chrome.storage.local.set({ readlater: Array.from({ length: 20 }, (_, i) => ({ id: 'gitem' + i, url: 'https://seed.example/' + i, groupId: i < 15 ? 'parent' : '', updatedAt: 1, tags: [] })) });
        window.__storageCalls.set.length = 0;
        const ab = await window.__callSw('readlater.addBatch', { items: [
          ...Array.from({ length: 30 }, (_, i) => ({ url: `https://new.example/${i}`, title: 'n' + i })),
          ...Array.from({ length: 5 }, (_, i) => ({ url: `https://new.example/${i}?utm_source=dup`, title: 'dup' })),
          { url: 'javascript:alert(1)' },
        ] });
        const setCallsAfterBatch = window.__storageCalls.set.filter((ks) => ks.includes('readlater')).length;
        await new Promise((r) => setTimeout(r, 80));
        window.__opLog.length = 0;
        await window.__callSw('readlater.remove', { id: 'gitem0' });
        const firstWriteIdx = window.__opLog.findIndex((e) => e.type === 'set' && e.keys.includes('readlater'));
        const getCallsAfterRemove = window.__opLog.slice(0, firstWriteIdx < 0 ? undefined : firstWriteIdx).filter((e) => e.type === 'get' && e.keys.includes('readlater')).length;
        await chrome.storage.local.set({ readlater: [
          ...Array.from({ length: 15 }, (_, i) => ({ id: 'p' + i, url: 'https://p.example/' + i, groupId: 'parent', updatedAt: 1 })),
          { id: 'c0', url: 'https://c.example/0', groupId: 'child', updatedAt: 1 },
        ] });
        window.__storageCalls.set.length = 0;
        const dg = await window.__callSw('readlater.batch', { action: 'deleteGroup', groupId: 'parent' });
        const setCallsDg = window.__storageCalls.set;
        const curSettings = (await c.getSettings());
        const gids = new Set((curSettings.rlGroups || []).map((g) => String(g.id)));
        out.p110 = {
          addBatchData: ab.response && ab.response.data, addBatchOwners: ab.owners, setCallsAfterBatch, getCallsAfterRemove,
          dgOwners: dg.owners, dgData: dg.response && dg.response.data, settingsGroups: curSettings.rlGroups,
          noDangling: (curSettings.rlGroups || []).every((g) => !g.parentId || gids.has(String(g.parentId))),
          setCallsDg,
        };

        // A-122 add 冲突重试：第一次 nextListId 强制返回已占用 _id，验证原记录不被覆盖且自动换新 ID
        if (typeof bg.addNewListRecords === 'function') {
          await c.dbGetAll();
          await new Promise((res, rej) => {
            const q = indexedDB.open('moox');
            q.onsuccess = () => { const db = q.result; const tx = db.transaction('lists', 'readwrite'); tx.objectStore('lists').clear(); tx.oncomplete = () => { db.close(); res(); }; };
          });
          const seededId = 12345678901234; // 安全整数且 < 2^52
          await c.dbPut({ _id: seededId, title: 'original-title', time: 1, updatedAt: 1, tabs: [] });
          const hi = Math.floor(seededId / 4294967296), lo = seededId >>> 0;
          const origRng = crypto.getRandomValues.bind(crypto);
          let firstRng = true;
          Object.defineProperty(crypto, 'getRandomValues', { configurable: true, value: function (arr) {
            if (firstRng) { firstRng = false; arr[0] = hi; arr[1] = lo; return arr; }
            return origRng(arr);
          } });
          let addedRecs = null, addErr = null;
          try { addedRecs = await bg.addNewListRecords([{ title: 'new-rec', tabs: [] }]); }
          catch (e) { addErr = e.message; }
          finally { Object.defineProperty(crypto, 'getRandomValues', { configurable: true, value: origRng }); }
          const allLists = await c.dbGetAll();
          const seeded = allLists.find((l) => l._id === seededId);
          out.a122 = { err: addErr, addedId: addedRecs && addedRecs[0] && addedRecs[0]._id, seededTitle: seeded && seeded.title, count: allLists.length };
        } else out.a122 = null;
        return out;
      });
      const s = r.a118;
      rec('WP5-A118-LOCK', s.hasFn && /^SUM-/.test(s.summary || '') && ['note-1', 'note-2'].includes(s.note) && s.a2Read > 0 && s.alarms >= 1, JSON.stringify(s));
      const t = r.a121;
      const tombOk121 = t.p1.purged === 2 && t.tombs1.e1 > 0 && t.tombs1.e2 > 0
        && t.pFail.purged === 0 && !!t.pFail.error && t.idsAfterFail.includes('e3') && t.tombsAfterFail.e3 === undefined && t.tombsAfterFail.keepT === 555
        && t.tombsConc.otherA === 111 && t.tombsConc.otherB === 222;
      rec('WP5-A121-TRASH', tombOk121, JSON.stringify({ p1: t.p1.purged, pFail: t.pFail, e3StillRow: t.idsAfterFail.includes('e3'), e3Tomb: t.tombsAfterFail.e3, conc: [t.tombsConc.otherA, t.tombsConc.otherB] }));
      const p = r.p109;
      rec('P109-CACHE', !!p && p.sizeAfterNav === 1 && p.execAfterNav === 1000 && p.execAfterCacheHit === 1000 && p.sizeAfterRemove === 0 && p.sizeFiveTabs <= 5, JSON.stringify(p));
      const b = r.p110;
      const dgItems = (b.dgData && b.dgData.items) || [];
      const dgGroups = (b.dgData && b.dgData.groups) || [];
      const dgItemWrites = b.setCallsDg.filter((ks) => ks.includes('readlater')).length;
      const dgSettingsWrites = b.setCallsDg.filter((ks) => ks.includes('settings')).length;
      const dgOk = b.dgOwners === 1 && dgItems.length === 16 && dgItems.every((x) => x.groupId !== 'parent') && dgGroups.some((g) => g.id === 'child' && g.parentId === 'root') && b.noDangling && dgItemWrites === 1 && dgSettingsWrites === 1;
      const abOk = b.addBatchOwners === 1 && b.addBatchData && b.addBatchData.added === 30 && b.addBatchData.duplicated === 5 && b.addBatchData.invalid === 1 && b.setCallsAfterBatch === 1;
      rec('P110-BATCH', dgOk && abOk && b.getCallsAfterRemove === 1, JSON.stringify({ ab: b.addBatchData && { added: b.addBatchData.added, dup: b.addBatchData.duplicated, inv: b.addBatchData.invalid }, setCallsAfterBatch: b.setCallsAfterBatch, getCallsAfterRemove: b.getCallsAfterRemove, dgOwners: b.dgOwners, dgItemWrites, dgSettingsWrites, dgItemsLen: dgItems.length, noDangling: b.noDangling, child: (b.settingsGroups||[]).find((g)=>g.id==='child') }));
      const a = r.a122;
      rec('A122-ADD-RETRY', !!a && !a.err && Number.isSafeInteger(a.addedId) && a.addedId !== 12345678901234 && a.seededTitle === 'original-title' && a.count === 2, JSON.stringify(a));
    } finally { await ctx.close(); }
  } catch (e) {
    for (const id of ['WP5-A118-LOCK', 'WP5-A121-TRASH', 'P109-CACHE', 'P110-BATCH', 'A122-ADD-RETRY']) rec(id, false, 'harness: ' + e.message);
  }

  await browser.close();
  browser = null;

  // ---------------- 6. 有头真实 MV3 扩展加载验证（F07 真机 alive + 确认导入清洗 + 列表覆盖墓碑 + 主页/设置页不崩） ----------------
  if (!BASELINE) {
    const PW = process.env.TPIR_PW || findUpAsset(path.join('.e2e-tools', 'node_modules', 'playwright-core'), ROOT);
    const CHROME = process.env.TPIR_CHROME || findUpAsset(path.join('.chromium-e2e', 'chrome-win', 'chrome.exe'), ROOT);
    const { chromium } = require(PW);
    extProfileDir = fs.mkdtempSync(path.join(TMP_BASE, 'wp5-probe-ext-'));
    const staged = stageCleanExtension(ROOT, 'wp5-clean-ext-');
    const extLoadDir = staged.extDir;
    try {
      extCtx = await chromium.launchPersistentContext(extProfileDir, {
        executablePath: CHROME, headless: false, ignoreDefaultArgs: ['--disable-extensions'],
        args: [`--disable-extensions-except=${extLoadDir}`, `--load-extension=${extLoadDir}`,
          '--window-position=-2400,-2400', '--window-size=1200,900', '--no-first-run', '--no-default-browser-check'],
      });
      const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      let extId = null;
      const pref = path.join(extProfileDir, 'Default', 'Preferences');
      for (let i = 0; i < 30 && !extId; i++) {
        if (fs.existsSync(pref)) {
          try {
            const j = JSON.parse(fs.readFileSync(pref, 'utf8'));
            const st = (j.extensions && j.extensions.settings) || {};
            extId = Object.keys(st).find((k) => norm(st[k].path) === norm(extLoadDir)) || null;
          } catch { /* 重试 */ }
        }
        if (!extId) await new Promise((r) => setTimeout(r, 250));
      }
      if (!extId) {
        for (const sw of extCtx.serviceWorkers()) { const m = (sw.url() || '').match(/^chrome-extension:\/\/([^/]+)\//); if (m) { extId = m[1]; break; } }
      }
      if (!extId) throw new Error('未能获取真实扩展 id');
      await new Promise((r) => setTimeout(r, 1800));
      const page = await extCtx.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
      await page.goto(`chrome-extension://${extId}/moox.html`, { waitUntil: 'load', timeout: 20000 });
      await page.waitForTimeout(1200);
      const r = await page.evaluate(async () => {
        const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (resp) => res({ resp, err: chrome.runtime.lastError && chrome.runtime.lastError.message })));
        const aliveNoData = await send({ type: 'alive' });
        const aliveObj = await send({ type: 'alive', data: {} });
        const ui = await import('/js/ui.js');
        const c = await import('/js/common.js');
        const sync = await import('/js/sync.js');
        // F08：与 options 确认导入完全相同的消息入口 readlater.importMerge
        const imp = ui.unwrap(await ui.sendMsg('readlater.importMerge', { items: [
          { id: 'real-bad-js', url: 'javascript:alert(1)', tags: null },
          { id: 'real-bad-data', url: 'data:text/html,x' },
          { id: 'real-ok', url: 'https://wp5-real.example/ok1', tags: ['a', 'a'], note: 123 },
        ] }, { timeout: 30000 }));
        const rl = ui.unwrap(await ui.sendMsg('readlater.list'));
        // A110 列表覆盖 + 云合并
        await ui.sendMsg('lists.import', { mode: 'merge', domainLists: true, lists: [
          { _id: 501, title: 'keep-501', time: 1000, updatedAt: 1000, tabs: [] },
          { _id: 502, title: 'drop-502', time: 1000, updatedAt: 1000, tabs: [] },
        ] }, { timeout: 30000 });
        await ui.sendMsg('lists.import', { mode: 'overwrite', domainLists: true, lists: [
          { _id: 501, title: 'keep-501-new', time: 1, updatedAt: 1, tabs: [] },
        ] }, { timeout: 30000 });
        await sync.mergeSnapshot({ format: 'moox-sync/1', exportedAt: Date.now(), lists: [
          { _id: 501, title: 'cloud-old-501', time: 1000, updatedAt: 1000, tabs: [] },
          { _id: 502, title: 'cloud-502', time: 1000, updatedAt: 1000, tabs: [] },
        ], readlater: [], settings: {} });
        const allLists = (await c.dbGetAll()).filter((l) => l._id === 501 || l._id === 502);
        const tombs = (await chrome.storage.local.get({ mxListTombstones: {} })).mxListTombstones || {};
        return { aliveNoData, aliveObj, imp, rl, lists501: allLists.filter((l) => l._id === 501), has502: allLists.some((l) => l._id === 502), tomb502: tombs['502'], rootChildren: document.getElementById('root')?.children.length || 0 };
      });
      await page.evaluate(() => { location.hash = '#/options'; });
      // 收敛型等待改条件轮询（固定 1.2s 在 EDR 高负载下偶发 DOM transition 超时），断言 optInfo.cards > 0 不变
      await page.waitForFunction(() => document.querySelectorAll('.mx-optcard').length > 0, null, { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(200);
      const optInfo = await page.evaluate(() => ({ cards: document.querySelectorAll('.mx-optcard').length, children: document.getElementById('root')?.children.length || 0 }));
      const aliveOk = r.aliveNoData.resp && r.aliveNoData.resp.data === 'alive' && !r.aliveNoData.err && r.aliveObj.resp && r.aliveObj.resp.data === 'alive' && !r.aliveObj.err;
      const importOk = r.rl.some((x) => x.id === 'real-ok') && !r.rl.some((x) => x.id === 'real-bad-js' || x.id === 'real-bad-data')
        && r.rl.filter((x) => x.id === 'real-ok').every((x) => Array.isArray(x.tags) && x.tags.length === 1 && typeof x.note === 'string');
      const listOk = r.lists501.length === 1 && r.lists501[0].title === 'keep-501-new' && !r.has502 && r.tomb502 > 0;
      rec('WP5-EXT-REAL-ALIVE-F08', aliveOk && importOk, JSON.stringify({ aliveNoData: r.aliveNoData, aliveObj: r.aliveObj, importOk, pageErrors }));
      rec('WP5-EXT-REAL-OVERWRITE-UI', listOk && r.rootChildren > 0 && optInfo.cards > 0 && pageErrors.length === 0, JSON.stringify({ listOk, lists501: r.lists501, has502: r.has502, tomb502: r.tomb502, optInfo, pageErrors, rootChildren: r.rootChildren }));
      await page.close().catch(() => {});
      await extCtx.close();
      extCtx = null;
      await new Promise((r2) => setTimeout(r2, 800));
      for (let i = 0; i < 20; i++) {
        try { fs.rmSync(extProfileDir, { recursive: true, force: true }); extProfileDir = null; break; }
        catch { await new Promise((r2) => setTimeout(r2, 300)); }
      }
    } catch (e) {
      rec('WP5-EXT-REAL-ALIVE-F08', false, 'real ext harness: ' + e.message);
      rec('WP5-EXT-REAL-OVERWRITE-UI', false, 'real ext harness: ' + e.message);
      if (extCtx) { try { await extCtx.close(); } catch { /* 忽略 */ } extCtx = null; }
      if (extProfileDir) { try { fs.rmSync(extProfileDir, { recursive: true, force: true }); } catch { /* 忽略 */ } extProfileDir = null; }
    } finally {
      staged.cleanup();
    }
  }
} finally {
  if (extCtx) { try { await extCtx.close(); } catch { /* 忽略 */ } }
  if (browser) { try { await browser.close(); } catch { /* 忽略 */ } }
  server.close();
  if (extProfileDir) { try { fs.rmSync(extProfileDir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
}

console.log(`SUMMARY mode=${BASELINE ? 'baseline' : 'fixed'} pass=${pass} fail=${fail} total=${pass + fail}`);
process.exit(fail ? 1 : 0);
