// N-05/N-06：真实 MV3 扩展页 e2e（有头 + --load-extension + 离屏窗口）
// 覆盖：toast DOM、SSE 连接生命周期、IDB versionchange 不被 SW blob 阻塞
// 用法：node ext-e2e.mjs [repo-root]
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { stageCleanExtension } from './clean-ext-payload.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(process.argv[2] || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..'));
// 干净扩展载荷 + 每次全新唯一 profile（不再复用固定 profile 目录，避免残留锁与 EBUSY，也不让 Chrome 监听主仓根）
const STAGE = stageCleanExtension(ROOT, 'moox-ext-e2e-', { baseDir: process.env.TPIR_TMP && fs.existsSync(process.env.TPIR_TMP) ? process.env.TPIR_TMP : undefined });
const EXT_DIR = STAGE.extDir;
const PROFILE = STAGE.profDir;

const firstExisting = (l) => l.filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch { return false; } });
const PW = firstExisting([process.env.TPIR_PW, path.join(ROOT, '.e2e-tools/node_modules/playwright-core'), path.join(ROOT, 'artifacts/tpir/round-02/re-review/BATCH-01/bundle/vendor/playwright-core')]);
const CHROME = firstExisting([process.env.TPIR_CHROME, path.join(ROOT, '.chromium-e2e/chrome-win/chrome.exe')]);
if (!PW || !CHROME) { console.error('PREREQ FAIL: 需要 playwright-core 与 Chromium'); process.exit(2); }

let pass = 0, fail = 0;
const rec = (id, ok, d) => { console.log(`ASSERT ${id} ${ok ? 'PASS' : 'FAIL'} | ${d}`); ok ? pass++ : fail++; };

// SSE 桩 + 最小 mock 服务端（为 account / minClientVersion 测试预留；当前断言未使用）
const sse = http.createServer((req, res) => {
  const url = req.url || '';
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Lang': 'zh' });
    res.end(JSON.stringify(body));
  };
  if (url.startsWith('/api/v2/auth/get-session')) return json(200, null);   // 未登录
  if (url.startsWith('/api/v2/me/usage')) return json(401, { error: { code: 'UNAUTHORIZED', message: 'not signed in' } });
  if (url.startsWith('/api/v2/plans')) return json(200, { plans: [] });
  if (req.url && req.url.startsWith('/api/v2/events')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('event: hello\ndata: {"version":7}\n\n');
    setTimeout(() => res.write('event: change\ndata: {"domain":"snapshot","version":8}\n\n'), 300);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>' + req.url + '</title><h1>' + req.url + '</h1>');
});
const port = await new Promise((r) => sse.listen(0, '127.0.0.1', () => r(sse.address().port)));

const { chromium } = require(PW);
let ctx = null;
try {
ctx = await chromium.launchPersistentContext(PROFILE, {
  executablePath: CHROME,
  headless: false,
  timeout: 90000,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--window-position=-2400,-2400', '--window-size=1200,900', '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
});

// 发现真实扩展 id：优先读 profile 的 Preferences（与 SW 是否已休眠无关），
// 退而扫 SW target（MV3 SW 会在空闲后终止，单靠它不稳定）。
let extId = null;
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
try {
  const pref = path.join(PROFILE, 'Default', 'Preferences');
  // Preferences 文件创建早于扩展注册：轮询到 extensions.settings 出现本扩展路径，而非仅文件存在即读一次
  for (let i = 0; i < 100 && !extId; i++) {
    try {
      if (fs.existsSync(pref)) {
        const j = JSON.parse(fs.readFileSync(pref, 'utf8'));
        const settings = (j.extensions && j.extensions.settings) || {};
        extId = Object.keys(settings).find((k) => norm(settings[k].path) === norm(EXT_DIR)) || null;
      }
    } catch { /* Preferences 写入中，下一轮重读 */ }
    if (!extId) await new Promise((r) => setTimeout(r, 300));
  }
} catch { /* 落到 target 扫描 */ }
if (!extId) {
  try {
    const probe = await ctx.newPage();
    const cdp = await ctx.newCDPSession(probe);
    for (let i = 0; i < 50 && !extId; i++) {
      const { targetInfos } = await cdp.send('Target.getTargets');
      const t = targetInfos.find((x) => (x.url || '').startsWith('chrome-extension://') && /service_worker|background/.test(x.url));
      if (t) extId = t.url.split('/')[2];
      else await new Promise((r) => setTimeout(r, 250));
    }
    await probe.close();
  } catch { /* ignore */ }
}
if (!extId) { console.error('PREREQ FAIL: 未能确定扩展 id（Preferences 与 SW target 均无）'); throw new Error('no extension id found'); }
console.log('extension id:', extId);

await new Promise((r) => setTimeout(r, 1500));
await new Promise((r) => setTimeout(r, 1500));
const page = await ctx.newPage();
await page.goto(`chrome-extension://${extId}/moox.html`, { waitUntil: 'load', timeout: 20000 });
await page.waitForTimeout(800);

// E-01 toast DOM 在真实扩展页可用
try {
  const r = await page.evaluate(async () => {
    const ui = await import('/js/ui.js');
    ui.toast('E2E-TOAST', 'ok');
    await new Promise((r) => setTimeout(r, 200));
    const el = [...document.querySelectorAll('*')].find((n) => n.textContent === 'E2E-TOAST' && n.children.length === 0);
    return { found: !!el, cls: el ? el.className : '' };
  });
  rec('E-01', r.found, JSON.stringify(r));
} catch (e) { rec('E-01', false, 'harness: ' + e.message); }

// E-08：options 入口直达 SPA（A-05）——manifest 指向 #/options，落地即有骨架
try {
  const meta = await page.evaluate(() => chrome.runtime.getManifest().options_ui);
  const opt = await ctx.newPage();
  await opt.goto('chrome-extension://' + extId + '/' + meta.page, { waitUntil: 'load' });
  await opt.waitForSelector('.mx-skel-card, .mx-optcard', { timeout: 8000, state: 'attached' });
  const r = await opt.evaluate(() => ({
    skel: document.querySelectorAll('.mx-skel-card').length,
    cards: document.querySelectorAll('.mx-optcard').length,
  }));
  const tail = opt.url().split('moox.html')[1] || '';
  // 意图是「直达后不空白」：骨架或真实卡片都算过（SW 正常时通常直接出卡片）
  rec('E-08', meta.page === 'moox.html#/options' && tail === '#/options' && r.skel + r.cards > 0, JSON.stringify({ page: meta.page, tail, ...r }));
  await opt.close();
} catch (e) { rec('E-08', false, 'harness: ' + String(e.message).slice(0, 120)); }

// E-02 SSE：真实 fetch 流 → 状态机 connected、版本帧回调触发
try {
  const r = await page.evaluate(async (base) => {
    const c = await import('/js/common.js');
    const states = [];
    const versions = [];
    let ai = 0;
    let stop = () => {};
    try {
      stop = c.connectSyncEvents({
        serverUrl: base,
        token: 'e2e-token',
        onState: (s) => states.push(s),
        onVersion: (v) => versions.push(v),
        onAiChange: () => { ai += 1; },
      });
    } catch (e) { return { err: 'connect threw: ' + e.message }; }
    await new Promise((r) => setTimeout(r, 1500));
    if (typeof stop === 'function') stop();
    return { states, versions, ai };
  }, `http://127.0.0.1:${port}`);
  const ok = r.states && r.states.includes('connected') && (r.versions || []).length > 0;
  rec('E-02', ok, JSON.stringify(r).slice(0, 220));
} catch (e) { rec('E-02', false, 'harness: ' + e.message); }




// E-04：SW 的 onInstalled 必须真的把 moox 库建出来（lists + urls/tags 索引）
// 用 databases() 探测（不会创建库），避免「页面先建了空壳」掩盖问题
try {
  const r = await page.evaluate(async () => {
    // SW 安装是异步的：最多等 5s 让 onInstalled 建库完成
    let hasMoox = false;
    for (let i = 0; i < 20 && !hasMoox; i++) {
      const list = await indexedDB.databases();
      hasMoox = list.some((d) => d.name === 'moox');
      if (!hasMoox) await new Promise((r) => setTimeout(r, 250));
    }
    if (!hasMoox) return { hasMoox: false };
    const db = await new Promise((res, rej) => { const q = indexedDB.open('moox'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const stores = [...db.objectStoreNames];
    let idx = [];
    if (stores.includes('lists')) idx = [...db.transaction('lists', 'readonly').objectStore('lists').indexNames];
    db.close();
    return { hasMoox, stores, idx };
  });
  rec('E-04', r.hasMoox && (r.stores || []).includes('lists') && (r.idx || []).includes('urls') && (r.idx || []).includes('tags'), JSON.stringify(r));
} catch (e) { rec('E-04', false, 'harness: ' + String(e.message).slice(0, 100)); }



// E-07：主页渲染 + 搜索过滤（A-04 的页面级冒烟基线）
try {
  await page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const q = indexedDB.open('moox'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const lists = [
      { id: 'L1', title: 'Alpha 清单', tabs: [{ id: 't1', url: 'https://alpha.example/1', title: 'Alpha 条目' }] },
      { id: 'L2', title: 'Beta 清单', tabs: [{ id: 't2', url: 'https://beta.example/2', title: 'Beta 条目' }] },
    ];
    await new Promise((res, rej) => {
      const tx = db.transaction('lists', 'readwrite');
      for (const l of lists) tx.objectStore('lists').put(Object.assign({ _id: l.id }, l));
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.mx-card', { timeout: 8000 });
  const total = await page.evaluate(() => document.querySelectorAll('.mx-card').length);
  await page.evaluate(() => {
    const box = document.querySelector('#mx-search');
    box.value = 'Alpha';
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(500);
  const filtered = await page.evaluate(() => document.querySelectorAll('.mx-card').length);
  rec('E-07', total === 2 && filtered === 1, JSON.stringify({ total, filtered }));
} catch (e) { rec('E-07', false, 'harness: ' + String(e.message).slice(0, 120)); }





// E-11：回收站视图（home 的第二条渲染路径）——种一条垃圾 → 切视图 → 出卡片
try {
  await page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const q = indexedDB.open('moox-trash', 1);
      q.onupgradeneeded = () => { if (!q.result.objectStoreNames.contains('items')) q.result.createObjectStore('items', { keyPath: '_id' }); };
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
    await new Promise((res, rej) => {
      const tx = db.transaction('items', 'readwrite');
      tx.objectStore('items').put({ _id: 'tr1', url: 'https://trash.example/1', title: '待删条目', trashedAt: Date.now() - 86400000 });
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
    db.close();
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.mx-sidenav button[data-view="trash"]');
  await page.click('.mx-sidenav button[data-view="trash"]');
  await page.waitForTimeout(700);
  const r = await page.evaluate(() => ({
    cards: document.querySelectorAll('.mx-trashcard').length,
    ops: document.querySelectorAll('.mx-trashcard .ops button').length,
  }));
  await page.click('.mx-sidenav button[data-view="all"]').catch(() => {});
  rec('E-11', r.cards >= 1 && r.ops >= 2, JSON.stringify(r));
} catch (e) { rec('E-11', false, 'harness: ' + String(e.message).slice(0, 120)); }


// E-09：慢视图不再空白（A-10/A-11）——切到 #/options 后 1s 内应看到骨架，且此时不该出现兜底遮罩
try {
  await page.evaluate(() => { location.hash = '#/options'; });
  await page.waitForTimeout(900);
  const r = await page.evaluate(() => ({
    children: document.getElementById('root')?.children.length || 0,
    skel: document.querySelectorAll('.mx-skel-card').length,
    cards: document.querySelectorAll('.mx-optcard').length,
    overlay: !!document.getElementById('mx-route-loading'),
  }));
  await page.evaluate(() => { location.hash = '#/home'; });
  await page.waitForTimeout(300);
  // 有内容（骨架或真实卡片）且没有被兜底遮罩盖住 = 用户不会看到空白
  rec('E-09', r.children > 0 && (r.skel + r.cards) > 0 && !r.overlay, JSON.stringify(r));
} catch (e) { rec('E-09', false, 'harness: ' + String(e.message).slice(0, 120)); }


// E-10：其余视图同样不能空白——ai / readlater 在 1.2s 内应有内容或兜底遮罩
try {
  const out = {};
  for (const h of ['#/ai', '#/readlater']) {
    await page.evaluate((x) => { location.hash = x; }, h);
    await page.waitForTimeout(1200);
    out[h] = await page.evaluate(() => ({
      children: document.getElementById('root')?.children.length || 0,
      overlay: !!document.getElementById('mx-route-loading'),
    }));
  }
  await page.evaluate(() => { location.hash = '#/home'; });
  await page.waitForTimeout(200);
  const ok = Object.values(out).every((v) => v.children > 0 || v.overlay);
  rec('E-10', ok, JSON.stringify(out));
} catch (e) { rec('E-10', false, 'harness: ' + String(e.message).slice(0, 120)); }


// E-12：账号页未配置服务器时的引导（纯 DOM 路径，P0-2 验收项）
try {
  await page.evaluate(() => { location.hash = '#/account'; });
  await page.waitForTimeout(900);
  const r = await page.evaluate(() => ({
    shell: !!document.getElementById('main'),
    root: document.getElementById('root')?.children.length || 0,
    cards: document.querySelectorAll('#main .kt-card').length,
  }));
  await page.evaluate(() => { location.hash = '#/home'; });
  await page.waitForTimeout(200);
  // 内容依赖 auth.session（无服务端时可能挂起），因此这里只断言外壳：账号页不会整屏空白
  rec('E-12', r.shell && r.root > 0, JSON.stringify(r));
} catch (e) { rec('E-12', false, 'harness: ' + String(e.message).slice(0, 120)); }




// A-12-b：超时码必须被 unwrap 当错误抛出（页面侧有完整模块图）
try {
  const r = await page.evaluate(async () => {
    const u = await import('/js/ui.js');
    let thrown = null;
    try { u.unwrap({ errcode: -3, errmsg: 'timeout' }); } catch (e) { thrown = e && (e.errcode || e.message); }
    return { thrown };
  });
  rec('A-12-b', r.thrown === -3 || /timeout/i.test(String(r.thrown)), JSON.stringify(r));
} catch (e) { rec('A-12-b', false, 'harness: ' + String(e.message).slice(0, 100)); }


// E-03：已有 v1 连接（带 versionchange→close）时，升 v2 不得被 BLOCKED
// 这是 blob 解锁路径的真实环境对照；测完把库删掉，避免残留 v2 影响后续使用
try {
  const r = await page.evaluate(async () => {
    const del = () => new Promise((res) => { const d = indexedDB.deleteDatabase('moox'); d.onsuccess = () => res(); d.onerror = () => res(); d.onblocked = () => res(); });
    await del();
    const v1 = await new Promise((res) => {
      const q = indexedDB.open('moox', 1);
      q.onupgradeneeded = () => {};
      q.onsuccess = () => { q.result.onversionchange = () => q.result.close(); res(true); };
      q.onerror = () => res(false);
    });
    const out = await new Promise((res) => {
      let blocked = false;
      const q = indexedDB.open('moox', 2);
      q.onblocked = () => { blocked = true; };
      q.onupgradeneeded = () => {};
      q.onsuccess = () => { q.result.close(); res({ blocked, upgraded: true }); };
      q.onerror = () => res({ blocked, upgraded: false, err: q.error && q.error.name });
      setTimeout(() => res({ blocked, upgraded: false, timeout: true }), 4000);
    });
    await del();
    return { v1, ...out };
  });
  rec('E-03', r.v1 && r.upgraded && !r.blocked && !r.timeout, JSON.stringify(r));
} catch (e) { rec('E-03', false, 'harness: ' + String(e.message).slice(0, 100)); }


// E-05：两语言字典键集必须完全一致（A-04 拆分后的不变量）
try {
  const r = await page.evaluate(async () => {
    const zh = (await import('/js/i18n/zh.js')).ZH;
    const en = (await import('/js/i18n/en.js')).EN;
    const zk = Object.keys(zh), ek = Object.keys(en);
    const missEn = zk.filter((k) => !(k in en));
    const missZh = ek.filter((k) => !(k in zh));
    return { zh: zk.length, en: ek.length, missEn: missEn.slice(0, 5), missZh: missZh.slice(0, 5), miss: missEn.length + missZh.length };
  });
  rec('E-05', r.miss === 0 && r.zh > 800 && r.zh === r.en, JSON.stringify(r));
} catch (e) { rec('E-05', false, 'harness: ' + String(e.message).slice(0, 100)); }


} catch (e) {
  console.error('HARNESS FAIL (exception): ' + (e && e.message || e));
  fail++;
} finally {
  if (ctx) { try { await ctx.close(); } catch (e) { console.warn('WARN ctx.close: ' + (e && e.message || e)); } }
  try { sse.close(); } catch {}
}
console.log(`SUMMARY pass=${pass} fail=${fail} total=${pass + fail}`);
STAGE.cleanup();
process.exit(fail ? 1 : 0);
