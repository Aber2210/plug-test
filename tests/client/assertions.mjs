// BATCH-01 修复断言：对给定仓库根跑同一组断言，用于 base（红）/ fixed（绿）对照。
// 用法：node assertions.mjs <repo-root> <label>
// 输出：每行 `ASSERT <id> PASS|FAIL | <detail>`；末尾 `SUMMARY pass=n fail=n`
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(SELF_DIR, '..', '..'));
const LABEL = process.argv[3] || 'unknown';
if (!ROOT) { console.error('usage: node assertions.mjs <repo-root|bundle/trees/fixed> <label>'); process.exit(2); }

const HERE = path.dirname(fileURLToPath(import.meta.url));
const firstExisting = (list) => list.filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch { return false; } });
const CHROME = firstExisting([
  process.env.TPIR_CHROME,
  path.join(HERE, '..', '..', '..', '..', '..', '..', '.chromium-e2e', 'chrome-win', 'chrome.exe'),
  'D:/Agent/.zcode/MMM/moox/.chromium-e2e/chrome-win/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]);
const PW = firstExisting([
  process.env.TPIR_PW,
  path.join(HERE, '..', 'vendor', 'playwright-core'),
  'D:/Agent/.zcode/MMM/moox/.e2e-tools/node_modules/playwright-core',
]);
const TMP_ROOT = process.env.TPIR_TMP || (fs.existsSync('D:/Agent') ? 'D:/Agent/.tmp/tpir02' : path.join(os.tmpdir(), 'tpir02'));
fs.mkdirSync(TMP_ROOT, { recursive: true });

// 前置检查：缺什么就明确说，不抛栈
const missing = [];
if (!CHROME) missing.push('Chromium/Edge（设 TPIR_CHROME 指向可执行文件）');
if (!PW) missing.push('playwright-core（bundle/vendor/playwright-core 缺失，或设 TPIR_PW）');
if (!fs.existsSync(path.join(ROOT, 'js', 'common.js'))) missing.push(`运行树不完整：${ROOT}/js/common.js 不存在（应指向 bundle/trees/base 或 trees/fixed）`);
if (!fs.existsSync(path.join(ROOT, 'client-core'))) missing.push(`运行树不完整：${ROOT}/client-core 不存在`);
if (missing.length) {
  console.error('PREREQ FAIL\n - ' + missing.join('\n - '));
  process.exit(2);
}
const WORK = path.join(TMP_ROOT, 'batch01-site-' + LABEL);
const SITE = path.join(WORK, 'site');

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(path.join(SITE, 'js'), { recursive: true });
fs.mkdirSync(path.join(SITE, 'client-core'), { recursive: true });
// N-121：sync.js 静态单源 import ../shared/sync-list-merge.js，临时站点同步复制共享纯模块（不保留回退副本）。
// P-111 assertions-guard-probe 的 badRoot 只复制 js/ 等子集目录（不含 shared/）：缺省时回退用本探针所在仓库的 shared 源。
fs.mkdirSync(path.join(SITE, 'shared'), { recursive: true });
const _sharedListMergeSrc = fs.existsSync(path.join(ROOT, 'shared', 'sync-list-merge.js'))
  ? path.join(ROOT, 'shared', 'sync-list-merge.js')
  : path.join(HERE, '..', '..', 'shared', 'sync-list-merge.js');
fs.copyFileSync(_sharedListMergeSrc, path.join(SITE, 'shared', 'sync-list-merge.js'));
for (const f of ['common.js', 'sync.js', 'legacy-migrate.js', 'background.js', 'reader-blocks.js']) {
  fs.copyFileSync(path.join(ROOT, 'js', f), path.join(SITE, 'js', f));
}
// B-01：common.js / legacy-migrate.js 依赖 js/sw/idb-lib.js（版本唯一真源）
fs.mkdirSync(path.join(SITE, 'js', 'sw'), { recursive: true });
for (const f of ['idb-lib.js', 'blob-glue.js', 'trash.js']) {
  const src = path.join(ROOT, 'js', 'sw', f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(SITE, 'js', 'sw', f));
}
for (const f of fs.readdirSync(path.join(ROOT, 'client-core'))) {
  if (f.endsWith('.js')) fs.copyFileSync(path.join(ROOT, 'client-core', f), path.join(SITE, 'client-core', f));
}
fs.writeFileSync(path.join(SITE, 'js', 'auth.js'),
  "export async function getSession(){return {token:'t'}};\nexport async function requireSession(){return {token:'t'}};\nexport async function getUsage(){return {}};\n");
fs.writeFileSync(path.join(SITE, 'index.html'), '<!doctype html><meta charset="utf-8"><title>a</title><body>a</body>');

const TYPES = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  // F-14：SSE 与账号同步的最小服务端桩（用于验证 connectSyncEvents 与 accountPull 的承诺）
  if (url === '/api/v2/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('event: hello\ndata: {"version":3}\n\n');
    const t = setTimeout(() => { try { res.write('event: change\ndata: {"version":4,"domain":"snapshot"}\n\n'); } catch { /* 已断开 */ } }, 60);
    req.on('close', () => clearTimeout(t));
    return;
  }
  if (url === '/api/v2/sync') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Moox-Version': '7' });
    res.end(JSON.stringify({
      format: 'moox-sync/1', exportedAt: 1,
      lists: [{ _id: 9, time: 1, title: 'remote' }], readlater: [],
      settings: { updatedAt: 1, settingsKeyAt: {} },
    }));
    return;
  }
  const file = path.join(SITE, url === '/' ? '/index.html' : url);
  if (!file.startsWith(SITE)) return res.writeHead(403).end('no');
  fs.readFile(file, (err, buf) => {
    if (err) return res.writeHead(404).end('nf');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
});
const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

const STUB = `
globalThis.chrome = {
  storage: { local: {
    _d: {},
    async get(keys) {
      // 真实 chrome.storage 返回结构化克隆：桩返回内部引用会让"对返回值原地改写"的实现细节
      // 直接污染 storage，既可能掩盖缺陷也可能造假红（CT-IND-3 R2-CT-IND-3-04）。
      const cp = (v) => (typeof v === 'undefined' ? v : structuredClone(v));
      if (keys == null) return cp(this._d);
      if (typeof keys === 'string') return { [keys]: cp(this._d[keys]) };
      const out = {};
      for (const [k, v] of Object.entries(keys)) out[k] = cp(Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : v);
      return out;
    },
    async set(obj) { Object.assign(this._d, structuredClone(obj)); },
    async remove(k) { for (const x of [].concat(k)) delete this._d[x]; }
  } },
  runtime: { getURL: (p) => '/' + p, lastError: null, sendMessage: () => {}, onMessage: { addListener() {} } },
  alarms: { create() {}, get() {}, onAlarm: { addListener() {} } },
  action: { setBadgeText: async () => {}, getBadgeText: async () => '' },
  tabs: { query: async () => [] }
};
`;

const { chromium } = require(PW);
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
const results = [];

async function page_(fn) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.addInitScript(STUB);
  await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'load' });
  try { return await fn(page); } finally { await ctx.close(); }
}

function record(id, ok, detail) {
  results.push({ id, ok });
  console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}`);
}

const HELPERS = `
globalThis.mkdb = (name, stores, rows) => new Promise((res, rej) => {
  const r = indexedDB.open(name, 1);
  r.onupgradeneeded = () => { for (const s of stores) r.result.createObjectStore(s, { keyPath: '_id' }); };
  r.onsuccess = () => { const db = r.result; if (!rows) { db.close(); return res(); }
    const tx = db.transaction(stores, 'readwrite');
    for (const s of stores) for (const it of (rows[s] || [])) tx.objectStore(s).put(it);
    tx.oncomplete = () => { db.close(); res(); }; };
  r.onerror = () => rej(r.error);
});
globalThis.storesOf = (name) => new Promise((res) => { const r = indexedDB.open(name);
  r.onsuccess = () => { const s = [...r.result.objectStoreNames]; r.result.close(); res(s); };
  r.onerror = () => res([]); });
`;

// F-01-a 标准升级：keptab 三库 → moox 应有 lists 且 3 条可读
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('keptab', ['lists'], { lists: [{ _id: 1, time: 1 }, { _id: 2, time: 2 }, { _id: 3, time: 3 }] });
    await mkdb('keptab-secrets', ['keys'], { keys: [{ _id: 'main', key: 'x' }] });
    await mkdb('keptab-rl', ['rlContent'], { rlContent: [{ _id: 'a' }] });
    const c = await import('/js/common.js');
    let rows = null, err = null;
    try { rows = (await c.dbGetAll()).length; } catch (e) { err = e.name + ':' + e.message; }
    const stores = await storesOf('moox');
    const rlStores = await storesOf('moox-rl');
    return { rows, err, stores, rlStores, hasLists: stores.includes('lists'), rlOk: rlStores.includes('rlContent') };
  }, HELPERS));
  record('F-01-a', r.rows === 3 && r.hasLists && r.rlOk, JSON.stringify(r));
} catch (e) { record('F-01-a', false, 'harness: ' + e.message); }

// F-01-b 已损坏安装自愈：moox 0 表空壳 + keptabMigrated=true + keptab 有 3 条
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', [], null);                       // 0 表 v1 空壳
    await mkdb('keptab', ['lists'], { lists: [{ _id: 1, time: 1 }, { _id: 2, time: 2 }, { _id: 3, time: 3 }] });
    chrome.storage.local._d.keptabMigrated = true;      // batch-06 失败路径可能已写标记
    const c = await import('/js/common.js');
    let rows = null, err = null;
    try { rows = (await c.dbGetAll()).length; } catch (e) { err = e.name + ':' + e.message; }
    const stores = await storesOf('moox');
    return { rows, err, stores };
  }, HELPERS));
  record('F-01-b', r.rows === 3 && r.stores.includes('lists'), JSON.stringify(r));
} catch (e) { record('F-01-b', false, 'harness: ' + e.message); }

// F-02-a 未来墓碑必须被拒：3 条清单应保留、墓碑不入库、导出不含
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    await c.dbPutMany([{ _id: 1, time: 100 }, { _id: 2, time: 101 }, { _id: 3, time: 102 }]);
    const s = await import('/js/sync.js');
    const merged = await s.mergeSnapshot({ format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: { mxListTombstones: { 1: 9e15, 2: 9e15, 3: 9e15 }, updatedAt: Date.now() + 1000 } });
    const after = (await c.dbGetAll()).length;
    const tombs = (await c.storageGet({ mxListTombstones: {} })).mxListTombstones || {};
    const snap = await s.exportSnapshot();
    return { changedLists: merged.changedLists, after, tombKeys: Object.keys(tombs).length, exported: Object.keys(snap.settings.mxListTombstones || {}).length };
  }, HELPERS));
  record('F-02-a', r.after === 3 && r.tombKeys === 0 && r.exported === 0, JSON.stringify(r));
} catch (e) { record('F-02-a', false, 'harness: ' + e.message); }

// F-02-b 合法墓碑仍然生效（不能因为钳制而阻断删除传播）
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    await c.dbPutMany([{ _id: 1, time: 100 }, { _id: 2, time: 101 }]);
    const s = await import('/js/sync.js');
    const t = Date.now() - 1000;
    const merged = await s.mergeSnapshot({ format: 'moox-sync/1', exportedAt: Date.now(), lists: [], readlater: [], settings: { mxListTombstones: { 1: t }, updatedAt: Date.now() + 1000 } });
    const after = await c.dbGetAll();
    return { changedLists: merged.changedLists, after: after.map((x) => x._id) };
  }, HELPERS));
  record('F-02-b', r.after.length === 1 && r.after[0] === 2, JSON.stringify(r));
} catch (e) { record('F-02-b', false, 'harness: ' + e.message); }

// F-03-a 逐键合并：本地较新的 rlShowUrl 保留，远端较新的 mxLang 采纳
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    chrome.storage.local._d.settings = { mxLang: 'zh', rlShowUrl: true, webdavPassword: '', updatedAt: 3000, settingsKeyAt: { mxLang: 3000, rlShowUrl: 3000 } };
    const s = await import('/js/sync.js');
    const merged = await s.mergeSnapshot({ format: 'moox-sync/1', exportedAt: 4001, lists: [], readlater: [], settings: { mxLang: 'en', rlShowUrl: false, updatedAt: 4000, settingsKeyAt: { mxLang: 4000, rlShowUrl: 2000 } } });
    const after = await c.getSettings();
    return { mxLang: after.mxLang, rlShowUrl: after.rlShowUrl, fromRemote: merged.settingsFromRemote };
  }, HELPERS));
  record('F-03-a', r.mxLang === 'en' && r.rlShowUrl === true, JSON.stringify(r));
} catch (e) { record('F-03-a', false, 'harness: ' + e.message); }

// F-03-b 本机从未改过的键：不能拿整包 updatedAt 当它的时间戳，否则远端改动永不采纳
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    const now = Date.now();
    // 本机只改过 mxTheme；mxLang 从未打戳（但整包 updatedAt 是"刚刚"）
    chrome.storage.local._d.settings = { mxTheme: 'dark', updatedAt: now, settingsKeyAt: { mxTheme: now } };
    const s = await import('/js/sync.js');
    const merged = await s.mergeSnapshot({
      format: 'moox-sync/1', exportedAt: now + 1000, lists: [], readlater: [],
      settings: { mxLang: 'en', updatedAt: now - 5000, settingsKeyAt: { mxLang: now - 5000 } },
    });
    const after = await c.getSettings();
    return { mxLang: after.mxLang, mxTheme: after.mxTheme, fromRemote: merged.settingsFromRemote };
  }, HELPERS));
  record('F-03-b', r.mxLang === 'en' && r.mxTheme === 'dark', JSON.stringify(r));
} catch (e) { record('F-03-b', false, 'harness: ' + e.message); }

// F-03-c 对端从未改过的键：它的整包 updatedAt 不得压过本机已打戳的改动
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    const now = Date.now();
    chrome.storage.local._d.settings = { mxTheme: 'dark', updatedAt: now - 1000, settingsKeyAt: { mxTheme: now - 1000 } };
    const s = await import('/js/sync.js');
    await s.mergeSnapshot({
      format: 'moox-sync/1', exportedAt: now + 60000, lists: [], readlater: [],
      // 远端有键表（新客户端），但从未改过 mxTheme；其整包 updatedAt 很新
      settings: { mxTheme: 'light', updatedAt: now + 60000, settingsKeyAt: { mxLang: now + 50000 } },
    });
    const after = await c.getSettings();
    return { mxTheme: after.mxTheme };
  }, HELPERS));
  record('F-03-c', r.mxTheme === 'dark', JSON.stringify(r));
} catch (e) { record('F-03-c', false, 'harness: ' + e.message); }

// N-08：密钥不可用时新填的密码不能"保存成功但消失"——saveSettings 后必须能取到告警
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c1 = await import('/js/common.js');
    await c1.saveSettings({ lastSyncTime: 1 });   // 先建立干净的 settings，不含信封
    // 与 F-08 同法：导入前把密钥库版本顶到 2，代码按 1 打开 → VersionError → 密钥不可用
    await new Promise((res) => {
      const r = indexedDB.open('moox-secrets', 2);
      r.onupgradeneeded = () => { r.result.createObjectStore('keys', { keyPath: 'id' }); };
      r.onsuccess = () => { r.result.close(); res(); };
      r.onerror = () => res();
    });
    const c2 = await import('/js/common.js?lost=n08');
    let thrown = null;
    try { await c2.saveSettings({ webdavPassword: 'PLAINTEXT-N08' }); } catch (e) { thrown = e.name; }
    const w = c2.takeSaveWarnings();
    const stored = (await c2.storageGet({ settings: {} })).settings.webdavPassword;
    return { warned: w.length, path: w[0] || '', thrown, stored, prefix: String(stored || '').slice(0, 7), leak: JSON.stringify(stored).includes('PLAINTEXT-N08') };
  }, HELPERS));
  record('N-08-a', r.warned >= 1 && r.path === "webdavPassword" && r.stored === "" && !r.leak, JSON.stringify(r));
} catch (e) { record('N-08-a', false, 'harness: ' + e.message); }

// F-04-a 解密失败不得毁掉信封：saveSettings 后 storage 仍是 enc:v1
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c1 = await import('/js/common.js');
    await c1.saveSettings({ webdavPassword: 'CANARY-PW' });
    const before = (await c1.storageGet({ settings: {} })).settings.webdavPassword;
    await new Promise((res) => { const r = indexedDB.deleteDatabase('moox-secrets'); r.onsuccess = () => res(); r.onerror = () => res(); r.onblocked = () => res(); });
    const c2 = await import('/js/common.js?lost=1');
    const got = (await c2.getSettings()).webdavPassword;
    await c2.saveSettings({ lastSyncTime: 12345 });
    const after = (await c2.storageGet({ settings: {} })).settings.webdavPassword;
    const compat = await c2.decryptSecret(before);
    return { wasEnvelope: String(before).startsWith('enc:v1:'), shown: got, afterPrefix: String(after).slice(0, 7), preserved: String(after) === String(before), compat };
  }, HELPERS));
  record('F-04-a', r.wasEnvelope && r.preserved && r.compat === '', JSON.stringify(r));
} catch (e) { record('F-04-a', false, 'harness: ' + e.message); }

// F-06-a 多 store 旧库：两个 store 都必须复制成功且不抛错
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    const mk = (name, stores, seed) => new Promise((res, rej) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => { for (const s of stores) r.result.createObjectStore(s, { keyPath: '_id' }); };
      r.onsuccess = () => { const db = r.result; if (!seed) { db.close(); return res(); }
        const tx = db.transaction(stores, 'readwrite');
        for (const s of stores) tx.objectStore(s).put({ _id: s, v: 1 });
        tx.oncomplete = () => { db.close(); res(); }; };
      r.onerror = () => rej(r.error);
    });
    await mk('keptab', ['lists', 'legacyExtra'], true);
    await mk('moox', ['lists', 'legacyExtra'], false);
    const m = await import('/js/legacy-migrate.js');
    let thrown = null;
    try { await m.migrateFromKeptab(); } catch (e) { thrown = e.name; }
    const dump = (stores) => new Promise((res) => { const r = indexedDB.open('moox');
      r.onsuccess = () => { const db = r.result; const out = {}; const tx = db.transaction(stores, 'readonly');
        for (const s of stores) { const q = tx.objectStore(s).getAll(); q.onsuccess = () => { out[s] = q.result.length; if (Object.keys(out).length === stores.length) { db.close(); res(out); } }; } };
      r.onerror = () => res({}); });
    return { thrown, counts: await dump(['lists', 'legacyExtra']) };
  }, HELPERS));
  record('F-06-a', r.thrown === null && r.counts.lists === 1 && r.counts.legacyExtra === 1, JSON.stringify(r));
} catch (e) { record('F-06-a', false, 'harness: ' + e.message); }

// F-08-a 密钥不可用时不得落明文：encryptSecret 必须抛错
// 用"密钥库版本高于代码打开版本"制造不可用（VersionError），避免与 F-01 的自动修复路径混淆。
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await new Promise((res, rej) => {
      const r = indexedDB.open('moox-secrets', 2);
      r.onupgradeneeded = () => { r.result.createObjectStore('keys', { keyPath: 'id' }); };
      r.onsuccess = () => { r.result.close(); res(); };
      r.onerror = () => rej(r.error);
    });
    const c = await import('/js/common.js');
    let val = null, err = null;
    try { val = await c.encryptSecret('plain-pw'); } catch (e) { err = e.code || e.message; }
    return { val, err };
  }, HELPERS));
  record('F-08-a', r.val === null && r.err === 'secret_key_unavailable', JSON.stringify(r));
} catch (e) { record('F-08-a', false, 'harness: ' + e.message); }

// F-12-a 凭据列表合并保留本地独有条目（远端较新且只含 p1 时，p2 不得消失）
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    chrome.storage.local._d.settings = {
      aiProviderList: [{ id: 'p1', name: 'A', apiKey: 'k1' }, { id: 'p2', name: 'B', apiKey: 'k2' }],
      updatedAt: 1000, settingsKeyAt: { aiProviderList: 1000 },
    };
    const s = await import('/js/sync.js');
    await s.mergeSnapshot({
      format: 'moox-sync/1', exportedAt: 5000, lists: [], readlater: [],
      settings: { aiProviderList: [{ id: 'p1', name: 'A2', apiKey: '***' }], updatedAt: 4000, settingsKeyAt: { aiProviderList: 4000 } },
    });
    const after = (await c.getSettings()).aiProviderList || [];
    return {
      ids: after.map((x) => x.id),
      p1: after.find((x) => x.id === 'p1'),
      p2: after.find((x) => x.id === 'p2'),
    };
  }, HELPERS));
  record('F-12-a', r.ids.join(',') === 'p1,p2' && r.p1 && r.p1.name === 'A2' && r.p1.apiKey === 'k1' && r.p2 && r.p2.apiKey === 'k2', JSON.stringify(r));
} catch (e) { record('F-12-a', false, 'harness: ' + e.message); }

// N-04-a 本机删除的凭据条目：记墓碑，且远端较新列表不得把它复活
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    const now = Date.now();
    await c.saveSettings({ aiProviderList: [{ id: 'p1', name: 'A', apiKey: 'k1' }, { id: 'p2', name: 'B', apiKey: 'k2' }] });
    await c.saveSettings({ aiProviderList: [{ id: 'p1', name: 'A', apiKey: 'k1' }] });   // 删除 p2
    const tomb = (await c.getSettings()).credTombstones?.aiProviderList || {};
    const s = await import('/js/sync.js');
    await s.mergeSnapshot({
      format: 'moox-sync/1', exportedAt: now + 1000, lists: [], readlater: [],
      settings: {
        aiProviderList: [{ id: 'p1', name: 'A', apiKey: 'k1' }, { id: 'p2', name: 'B', apiKey: 'k2' }],
        updatedAt: now + 1000, settingsKeyAt: { aiProviderList: now + 1000 },
      },
    });
    const after = await c.getSettings();
    return { tombP2: tomb.p2 > 0, ids: (after.aiProviderList || []).map((x) => x.id), tombKept: (after.credTombstones?.aiProviderList || {}).p2 > 0 };
  }, HELPERS));
  record('N-04-a', r.tombP2 && r.ids.join(',') === 'p1' && r.tombKept, JSON.stringify(r));
} catch (e) { record('N-04-a', false, 'harness: ' + e.message); }

// N-04-b 远端删除的凭据条目：本地必须真的删掉（不再「本地独有就保留」）
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const c = await import('/js/common.js');
    const now = Date.now();
    chrome.storage.local._d.settings = {
      aiMcpServers: [{ id: 'm1', url: 'https://a', token: 't1' }, { id: 'm2', url: 'https://b', token: 't2' }],
      updatedAt: now - 5000, settingsKeyAt: { aiMcpServers: now - 5000 },
    };
    const s = await import('/js/sync.js');
    await s.mergeSnapshot({
      format: 'moox-sync/1', exportedAt: now, lists: [], readlater: [],
      settings: {
        aiMcpServers: [{ id: 'm1', url: 'https://a', token: 't1' }, { id: 'm2', url: 'https://b', token: 't2' }],
        updatedAt: now, settingsKeyAt: { aiMcpServers: now },
        credTombstones: { aiMcpServers: { m1: now - 1000 } },
      },
    });
    const after = await c.getSettings();
    return { ids: (after.aiMcpServers || []).map((x) => x.id), tomb: (after.credTombstones?.aiMcpServers || {}).m1 || 0 };
  }, HELPERS));
  record('N-04-b', r.ids.join(',') === 'm2' && r.tomb > 0, JSON.stringify(r));
} catch (e) { record('N-04-b', false, 'harness: ' + e.message); }

// F-14-a SSE 连接状态与版本事件（CL-16 的可判定化）
try {
  const r = await page_((page) => page.evaluate(async () => {
    const c = await import('/js/common.js');
    const states = [], versions = [];
    const h = c.connectSyncEvents({ serverUrl: location.origin, token: 't', onVersion: (v) => versions.push(v), onState: (s) => states.push(s) });
    await new Promise((res) => setTimeout(res, 700));
    h.close();
    await new Promise((res) => setTimeout(res, 100));
    return { states, versions };
  }));
  const ok = r.states.includes('connecting') && r.states.includes('connected') && r.versions.includes(4);
  record('F-14-a', ok, JSON.stringify(r));
} catch (e) { record('F-14-a', false, 'harness: ' + e.message); }


// A-04-a 回收站清理拆出后行为不变：关闭（days=0）时直接跳过
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const t = await import('/js/sw/trash.js');
    const c = await import('/js/common.js');
    await c.saveSettings({ trashAutoPurgeDays: 0 });
    return await t.purgeExpiredTrash();
  }, HELPERS));
  record('A-04-a', r && r.purged === 0 && r.skipped === '已关闭', JSON.stringify(r));
} catch (e) { record('A-04-a', false, 'harness: ' + e.message); }


// A-12-a sendMsg 超时兜底：显式传短超时 { timeout: 1500 } 验证超时机制本身（不依赖默认分级 35s 阈值）
try {
  const r = await page_((page) => page.evaluate(async () => {
    const c = await import('/js/common.js');
    const orig = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = () => { /* 故意永不回调 */ };
    const t0 = performance.now();
    const res = await c.sendMsg('never.responds', undefined, { timeout: 1500 });
    chrome.runtime.sendMessage = orig;
    return { code: res && res.errcode, timeoutMs: res && res.timeoutMs, ms: Math.round(performance.now() - t0) };
  }));
  record('A-12-a', r.code === -3 && r.timeoutMs === 1500 && r.ms >= 1200 && r.ms < 5000, JSON.stringify(r));
} catch (e) { record('A-12-a', false, 'harness: ' + e.message); }




// B-READER-01 阅读版式分块：按 h2/h3 切成卡片块（方向 B），且单节内容不强行套卡片
try {
  const r = await page_((page) => page.evaluate(async () => {
    const m = await import('/js/reader-blocks.js');
    const mk = (html) => { const d = document.createElement('div'); d.innerHTML = html; m.groupReaderBlocks(d); return d; };
    const a = mk('<h2>一</h2><p>a</p><h2>二</h2><p>b</p><h3>三</h3><p>c</p>');
    const b = mk('<p>只有一段</p><p>还有一段</p>');
    const c = mk('<div class="mx-reader-meta">作者</div><h2>一</h2><p>x</p><h2>二</h2><p>y</p>');
    const d = mk('<p><strong>加粗小标题一</strong></p><p>正文1</p><p><strong>加粗小标题二</strong></p><p>正文2</p>');
    const e = mk('<div><p></p><p><strong>甲</strong></p><p></p><p>正文A</p><p><strong>乙</strong></p><p>正文B</p><p><strong>丙</strong></p><p>正文C</p></div>');
    return {
      blocks: a.querySelectorAll('.mx-reader-block').length,
      firstIsHeading: a.querySelector('.mx-reader-block')?.firstElementChild?.tagName,
      noBlocksWhenFlat: b.querySelectorAll('.mx-reader-block').length,
      metaKeptOutside: c.firstElementChild?.className || '',
      boldBlocks: d.querySelectorAll('.mx-reader-block').length,
      boldHeadingClass: d.querySelector('.mx-reader-block')?.firstElementChild?.className || '',
      wrappedBlocks: e.querySelectorAll('.mx-reader-block').length,
      wrappedEmpty: Array.from(e.querySelectorAll('.mx-reader-block')).filter(x=>!(x.textContent||'').trim()).length,
    };
  }));
  record('B-READER-01', r.blocks === 2 && r.firstIsHeading === 'H2' && r.noBlocksWhenFlat === 0 && /mx-reader-meta/.test(r.metaKeptOutside) && r.boldBlocks === 2 && /mx-reader-h/.test(r.boldHeadingClass) && r.wrappedBlocks === 3 && r.wrappedEmpty === 0, JSON.stringify(r));
} catch (e) { record('B-READER-01', false, 'harness: ' + e.message); }

// A-12-c 自定义超时：传入 { timeout } 时按该值返回 -3（A-11 的 10s 依赖此能力）
try {
  const r = await page_((page) => page.evaluate(async () => {
    const c = await import('/js/common.js');
    const orig = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = () => { /* 永不回调 */ };
    const t0 = performance.now();
    const res = await c.sendMsg('never.responds', undefined, { timeout: 1500 });
    chrome.runtime.sendMessage = orig;
    return { code: res && res.errcode, ms: Math.round(performance.now() - t0) };
  }));
  record('A-12-c', r.code === -3 && r.ms >= 1200 && r.ms < 3500, JSON.stringify(r));
} catch (e) { record('A-12-c', false, 'harness: ' + e.message); }

// B-01-a 版本机：注入 v2 schema，0→2 逐级建表（lists+urls/tags 来自 v1，meta+updatedAt 来自 v2）
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const lib = await import('/js/sw/idb-lib.js');
    const S2 = {
      1: lib.SCHEMA[1],
      2: { meta: { key: { keyPath: 'k' } }, lists: { indexes: { updatedAt: {} } } },
    };
    const del = (n) => new Promise((res) => { const d = indexedDB.deleteDatabase(n); d.onsuccess = () => res(); d.onerror = () => res(); d.onblocked = () => res(); });
    const up = (ver) => new Promise((res, rej) => {
      const q = indexedDB.open('migtest', ver);
      q.onupgradeneeded = (e) => lib.migrateWith(S2, q.result, q.transaction, e.oldVersion, e.newVersion);
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    await del('migtest');
    const db = await up(2);
    const stores = [...db.objectStoreNames].sort();
    const idx = [...db.transaction('lists').objectStore('lists').indexNames].sort();
    db.close();
    const db2 = await up(2);                       // 幂等：第二次打开不应重复建表
    const stores2 = [...db2.objectStoreNames].sort();
    db2.close();

    // B-01-b 降级保护：v2 库按 v1 打开必须 VersionError（旧版扩展打开新库的预期行为）
    const downgrade = await new Promise((res) => {
      const q = indexedDB.open('migtest', 1);
      q.onsuccess = () => { q.result.close(); res('unexpected-ok'); };
      q.onerror = () => res(q.error && q.error.name);
    });
    await del('migtest');
    return { stores, idx, stores2, downgrade };
  }, HELPERS));
  record('B-01-a',
    r.stores.join(',') === 'lists,meta' && r.idx.join(',') === 'tags,updatedAt,urls' && r.stores2.join(',') === 'lists,meta',
    JSON.stringify(r));
  record('B-01-b', r.downgrade === 'VersionError', '降级打开 → ' + r.downgrade);
} catch (e) { record('B-01-a', false, 'harness: ' + e.message); record('B-01-b', false, 'harness: ' + e.message); }

// B-01-c 升级前快照 + 升级后数据完整（阶段 2 的机制断言）
try {
  const r = await page_((page) => page.evaluate(async (H) => {
    eval(H);
    await mkdb('moox', ['lists'], null);
    const lib = await import('/js/sw/idb-lib.js');
    const del = (n) => new Promise((res) => { const d = indexedDB.deleteDatabase(n); d.onsuccess = () => res(); d.onerror = () => res(); d.onblocked = () => res(); });
    const openAt = (ver, schema) => new Promise((res, rej) => {
      const q = indexedDB.open('bktest', ver);
      q.onupgradeneeded = (e) => lib.migrateWith(schema, q.result, q.transaction, e.oldVersion, e.newVersion);
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    await del('bktest');
    const v1 = await openAt(1, lib.SCHEMA);
    await new Promise((res, rej) => {
      const t = v1.transaction('lists', 'readwrite');
      t.objectStore('lists').put({ _id: 'a' });
      t.objectStore('lists').put({ _id: 'b' });
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
    v1.close();
    let captured = null;
    const snap = await lib.snapshotBeforeUpgrade('bktest', 2, async (p) => { captured = p; });
    const S2 = { 1: lib.SCHEMA[1], 2: { meta: { key: { keyPath: 'k' } } } };
    const v2 = await openAt(2, S2);
    const stores = [...v2.objectStoreNames].sort();
    const rows = await new Promise((res, rej) => {
      const r = v2.transaction('lists').objectStore('lists').getAll();
      r.onsuccess = () => res(r.result.map((x) => x._id).sort());
      r.onerror = () => rej(r.error);
    });
    v2.close();
    await del('bktest');
    return { snap, dumped: captured && captured.dump ? captured.dump.lists.length : -1, rows, stores };
  }, HELPERS));
  record('B-01-c',
    r.snap && r.snap.backedUp === true && r.snap.from === 1 && r.dumped === 2 && r.rows.join(',') === 'a,b' && r.stores.join(',') === 'lists,meta',
    JSON.stringify(r));
} catch (e) { record('B-01-c', false, 'harness: ' + e.message); }

// F-14-b accountPull 返回 toast/状态行依赖的字段（CL-17 的数据契约）
try {
  const r = await page_((page) => page.evaluate(async () => {
    const c = await import('/js/common.js');
    const s = await import('/js/sync.js');
    await c.saveSettings({ accountServer: location.origin });
    const out = await s.accountPull();
    return { keys: Object.keys(out).sort(), cloudVersion: out.cloudVersion, changedLists: out.changedLists };
  }));
  const ok = r.cloudVersion === 7 && r.changedLists === 1
    && r.keys.includes('changedRL') && r.keys.includes('cloudVersion');
  record('F-14-b', ok, JSON.stringify(r));
} catch (e) { record('F-14-b', false, 'harness: ' + e.message); }

await browser.close();
server.close();

// A2D 型断言：改动的接线/文档（不依赖浏览器）
const bg = fs.readFileSync(path.join(ROOT, 'js', 'background.js'), 'utf8');
record('F-07-a', /r\.account\s*&&\s*r\.account\.pulled\s*&&\s*r\.account\.pulled\.changedLists/.test(bg)
  && !/r\.account\s*&&\s*r\.account\.changedLists/.test(bg), 'background.js account 分支取 pulled.changedLists');
record('F-10-a', /(?:60000|AUTO_SYNC_WINDOW_MS)\s*-\s*since/.test(bg)
  && !/if \(Date\.now\(\) - lastAutoSyncAt < 60000\) return;/.test(bg), 'scheduleAutoSync 窗口内重排而非早退');
// N-09：alarm 边界的护栏留 5s 容差（严格 60s 会让提前几毫秒触发的推送被丢弃且不重排）
record('N-09-a', /AUTO_SYNC_GUARD_MS\s*=\s*55000/.test(bg)
  && /Date\.now\(\) - lastAutoSyncAt < AUTO_SYNC_GUARD_MS/.test(bg)
  && /AUTO_SYNC_WINDOW_MS/.test(bg), '同步窗口 60s / 护栏 55s');
record('F-14-c', /periodInMinutes:\s*5/.test(bg), '周期自动同步 5 分钟（CL-18）');

const routesSrc = fs.readFileSync(path.join(ROOT, 'server', 'src', 'routes', 'sync.ts'), 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'server', 'src', 'index.ts'), 'utf8');
record('F-13-a', !/gcSyncSnapshots|maybeGcSyncSnapshots/.test(routesSrc) && /startSyncGcTimer\(db,/.test(indexSrc),
  'routes 不再触发 GC，index 启动进程级定时器');

const doc = fs.readFileSync(path.join(ROOT, 'docs', '使用说明.md'), 'utf8');
record('F-09-a', /`moox` 库/.test(doc) && !/`keptab` 库/.test(doc), '手册库名 moox（旧名 keptab 以说明形式保留）');

// F-11-a claims 可裁决：CL-15..CL-20 齐全，且每条都指向一个真实存在的断言
try {
  const claimsPath = process.env.TPIR_CLAIMS || path.join(SELF_DIR, 'claims.md');
  if (!claimsPath || !fs.existsSync(claimsPath)) {
    record('F-11-a', false, '缺少 claims.md（按失败处理）：' + claimsPath);
  } else {
    const claims = fs.readFileSync(claimsPath, 'utf8');
    const ids = ['CL-15', 'CL-16', 'CL-17', 'CL-18', 'CL-19', 'CL-20'];
    const missing = ids.filter((id) => !new RegExp(`\\|\\s*${id}\\s*\\|`).test(claims));
    const mapped = (claims.match(/## CL → 可执行断言[\s\S]*$/) || [''])[0];
    const self = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const refs = ['F-14-a', 'F-14-b', 'F-14-c', 'F-09-a', 'F-04-a'];
    const dangling = refs.filter((r) => !(mapped.includes(r) && new RegExp(`record\\('${r}'`).test(self)));
    record('F-11-a', missing.length === 0 && mapped.includes('CL-15') && dangling.length === 0,
      JSON.stringify({ missing, dangling, mappedRows: (mapped.match(/^\| CL-/gm) || []).length }));
  }
} catch (e) { record('F-11-a', false, 'claims.md: ' + e.message); }

const pass = results.filter((x) => x.ok).length;
console.log(`SUMMARY label=${LABEL} pass=${pass} fail=${results.length - pass} total=${results.length}`);
process.exit(results.length - pass ? 1 : 0);
