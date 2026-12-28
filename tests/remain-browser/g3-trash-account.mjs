// G3 remain browser probe (A-202, A-214, A-210): MV3 real extension environment.
// 1) A-202: concurrent restore between purgeExpiredTrash outside-lock snapshot and tombstone lock
//    must NOT be written a newer deletion tombstone; un-restored expired rows still purge normally.
// 2) A-210 / A-214: #/account OTP login with wrong code / network reject clicked for real produces
//    0 window unhandledrejection events and visible UI error message.
import { emitResult, emitHarnessError, launchExt, startMockServer, sleep } from '../ci/remain-lib.mjs';

let server = null;
let ext = null;
let page = null;
let harnessErr = null;
const metrics = {};
let allPass = false;

try {
  let otpMode = 'invalid';
  server = await startMockServer({
    onRequest(req, res, body, ctx) {
      if (ctx.u.pathname.includes('/auth/sign-in/email-otp')) {
        if (otpMode === 'network') { req.socket.destroy(); return true; }
        ctx.send(400, {
          code: 'INVALID_OTP', message: 'unit-test invalid otp',
          error: { code: 'INVALID_OTP', message: 'unit-test invalid otp' },
        });
        return true;
      }
      return false;
    },
  });

  ext = await launchExt({ mockBase: server.base, name: 'g3-trash-account' });
  page = await ext.ctx.newPage();
  await page.addInitScript(() => {
    window.__unhandled = [];
    window.addEventListener('unhandledrejection', (e) => {
      window.__unhandled.push(String((e.reason && (e.reason.message || e.reason)) || 'rej'));
    });
  });
  await page.goto(ext.appUrl('#/account'), { waitUntil: 'domcontentloaded', timeout: 30000 });

  // ---------------- Part 1: trash purge concurrency & positive path ----------------
  const trashOut = await page.evaluate(async () => {
    const c = await import('/js/common.js');
    const trash = await import('/js/sw/trash.js');
    await c.saveSettings({ trashAutoPurgeDays: 30 });

    const openTrash = () => new Promise((res, rej) => {
      const r = indexedDB.open('moox-trash', 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('items')) r.result.createObjectStore('items', { keyPath: '_id' }); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const clearTrash = () => openTrash().then((db) => new Promise((res, rej) => {
      const tx = db.transaction('items', 'readwrite');
      tx.objectStore('items').clear();
      tx.oncomplete = () => { db.close(); res(); };
      tx.onerror = () => { db.close(); rej(tx.error); };
    }));
    const putTrash = (rows) => openTrash().then((db) => new Promise((res, rej) => {
      const tx = db.transaction('items', 'readwrite');
      for (const r of rows) tx.objectStore('items').put(r);
      tx.oncomplete = () => { db.close(); res(); };
      tx.onerror = () => { db.close(); rej(tx.error); };
    }));
    const deleteTrash = (id) => openTrash().then((db) => new Promise((res, rej) => {
      const tx = db.transaction('items', 'readwrite');
      tx.objectStore('items').delete(String(id));
      tx.oncomplete = () => { db.close(); res(); };
      tx.onerror = () => { db.close(); rej(tx.error); };
    }));
    const trashIds = () => openTrash().then((db) => new Promise((res, rej) => {
      const tx = db.transaction('items', 'readonly');
      const rq = tx.objectStore('items').getAll();
      rq.onsuccess = () => { db.close(); res(rq.result.map((x) => String(x._id)).sort()); };
      rq.onerror = () => { db.close(); rej(rq.error); };
    }));
    const getTombs = () => chrome.storage.local.get({ mxListTombstones: {} }).then((x) => x.mxListTombstones || {});

    await clearTrash();
    // Suppress SW 12h throttled startup purge from racing this probe.
    await chrome.storage.local.set({ mxTrashPurgeAt: Date.now() });
    const old = Date.now() - 40 * 86400000;
    const oldTomb = Date.now() - 5000;
    const ids = { race: '970201', inflight: '970202', keep: '970203', fresh: '970204' };
    await putTrash([
      { _id: ids.race, data: { _id: Number(ids.race), title: 'unit-test-race' }, trashedAt: old },
      { _id: ids.inflight, data: { _id: Number(ids.inflight), title: 'unit-test-inflight' }, trashedAt: old },
      { _id: ids.keep, data: { _id: Number(ids.keep), title: 'unit-test-keep' }, trashedAt: old },
      { _id: ids.fresh, data: { _id: Number(ids.fresh), title: 'unit-test-fresh' }, trashedAt: Date.now() },
    ]);
    await chrome.storage.local.set({
      mxListTombstones: { [ids.race]: oldTomb, [ids.inflight]: oldTomb, [ids.keep]: oldTomb, keepT: 555 },
    });

    // Hook ONLY the outside-lock getAll snapshot: after purge has read the expired rows but before
    // its withListTombstones callback runs, execute a real concurrent cross-context restore
    // (touch main DB + remove trash row + clear tombstone for race; clear tombstone for inflight).
    const origGetAll = IDBObjectStore.prototype.getAll;
    let armed = true;
    let restoreDone = false;
    let restoreError = '';
    const runConcurrentRestore = async () => {
      const nowT = Date.now();
      await c.dbPut({ _id: Number(ids.race), title: 'unit-test-restored', tabs: [], urls: [], createdAt: oldTomb, time: nowT, updatedAt: nowT });
      await deleteTrash(ids.race);
      // inflight row is concurrently re-touched/re-trashed with fresh trashedAt AND its old tomb cleared:
      // lock-internal recheck sees fresh trashedAt (>= cutoff) and must neither purge it nor write a newer tomb.
      await putTrash([{ _id: ids.inflight, data: { _id: Number(ids.inflight), title: 'unit-test-inflight-retouched' }, trashedAt: Date.now() }]);
      await chrome.storage.local.set({
        mxListTombstones: { [ids.keep]: oldTomb, keepT: 555 },
      });
      restoreDone = true;
    };
    IDBObjectStore.prototype.getAll = function (...args) {
      const realReq = origGetAll.apply(this, args);
      if (armed && this.name === 'items') {
        armed = false;
        const fake = {};
        Object.defineProperty(fake, 'result', { get: () => realReq.result });
        Object.defineProperty(fake, 'error', { get: () => realReq.error });
        Object.defineProperty(fake, 'onsuccess', {
          configurable: true,
          set(fn) {
            realReq.onsuccess = async () => {
              try { await runConcurrentRestore(); } catch (err) { restoreError = String((err && err.stack) || err); }
              fn({ target: realReq });
            };
          },
          get() { return realReq.onsuccess; },
        });
        Object.defineProperty(fake, 'onerror', {
          configurable: true,
          set(fn) { realReq.onerror = fn; },
          get() { return realReq.onerror; },
        });
        return fake;
      }
      return realReq;
    };

    const startAt = Date.now();
    let purgeRes;
    try {
      purgeRes = await trash.purgeExpiredTrash();
    } finally {
      IDBObjectStore.prototype.getAll = origGetAll;
    }
    const tombs = await getTombs();
    const leftIds = await trashIds();
    const mainRows = await c.dbGetAll();
    const restoredMain = mainRows.find((x) => String(x._id) === ids.race) || null;

    // Also verify serialized tombstone updates still compose with purge without lost writes.
    await Promise.all([
      trash.updateListTombstones((d) => { d['g3-conc-a'] = 111; }),
      trash.updateListTombstones((d) => { d['g3-conc-b'] = 222; }),
    ]);
    const tombsAfterConc = await getTombs();

    const lwwWouldDeleteRestored = Boolean(
      restoredMain && tombs[ids.race] && Number(tombs[ids.race]) > Number(restoredMain.updatedAt || restoredMain.time || 0),
    );
    return {
      restoreDone, restoreError,
      purgeRes, tombs, leftIds,
      checks: {
        restoreHookRan: restoreDone && !restoreError,
        purgeNoError: Boolean(purgeRes && !purgeRes.error),
        purgedCountOnlyExpiredUnrestored: Boolean(purgeRes && purgeRes.purged === 1),
        restoredItemNoNewerTomb: !(ids.race in tombs) && !lwwWouldDeleteRestored,
        inFlightClearedTombItemNotReTombstoned: !(ids.inflight in tombs) && leftIds.includes(ids.inflight),
        positiveExpiredPurged: Boolean(Number(tombs[ids.keep]) >= startAt) && !leftIds.includes(ids.keep),
        freshItemUntouched: leftIds.includes(ids.fresh),
        unrelatedTombsPreserved: tombs.keepT === 555 && tombsAfterConc['g3-conc-a'] === 111 && tombsAfterConc['g3-conc-b'] === 222,
        restoredListStillInMainDb: Boolean(restoredMain),
      },
    };
  });
  metrics.trash = trashOut;

  // ---------------- Part 2: OTP login unhandledrejection & visible error UI ----------------
  const otpPanel = page.locator('section.kt-panel:not(.hidden)').first();
  await otpPanel.locator('input[type="email"]').waitFor({ state: 'visible', timeout: 20000 });
  const agreeChk = otpPanel.locator('.mx-agree input[type="checkbox"]').first();
  if (!(await agreeChk.isChecked())) await agreeChk.check();
  const emailInput = otpPanel.locator('input[type="email"]');
  const codeInput = otpPanel.locator('.kt-row input').first();
  const loginBtn = otpPanel.locator('button.kt-btn.primary.mx-btn-block');
  await emailInput.fill('unit-test-otp@example.com');

  // (a) Wrong OTP -> server 400 INVALID_OTP (also renders go-register inline guide)
  otpMode = 'invalid';
  await codeInput.fill('000000');
  await loginBtn.click();
  const errBox = page.locator('#main .kt-msg.error').last();
  await errBox.waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForFunction(() => {
    const btns = [...document.querySelectorAll('section.kt-panel:not(.hidden) button.kt-btn.primary.mx-btn-block')];
    return btns.length > 0 && btns[0] && !btns[0].disabled;
  }, null, { timeout: 15000 });
  await sleep(400);
  const invalidState = await page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll('#main .kt-msg.error'));
    return {
      unhandled: window.__unhandled.slice(),
      errText: boxes.length ? boxes[boxes.length - 1].textContent || '' : '',
      hasGoRegister: Boolean(document.querySelector('#main button[data-action="go-register"]')),
    };
  });

  // (b) Network reject (socket destroyed on server side)
  otpMode = 'network';
  await loginBtn.click();
  await page.waitForFunction(() => {
    const box = document.querySelector('#main .kt-msg.error');
    const btns = [...document.querySelectorAll('section.kt-panel:not(.hidden) button.kt-btn.primary.mx-btn-block')];
    return box && box.textContent && box.textContent.trim().length > 0 && btns[0] && !btns[0].disabled;
  }, null, { timeout: 20000 });
  await sleep(400);
  const networkState = await page.evaluate(() => ({
    unhandled: window.__unhandled.slice(),
    errText: (document.querySelector('#main .kt-msg.error') || {}).textContent || '',
  }));

  // (c) Client-side validation failure (empty code)
  await codeInput.fill('');
  await loginBtn.click();
  await page.waitForFunction(() => {
    const box = document.querySelector('#main .kt-msg.error');
    const btns = [...document.querySelectorAll('section.kt-panel:not(.hidden) button.kt-btn.primary.mx-btn-block')];
    return box && box.textContent && box.textContent.trim().length > 0 && btns[0] && !btns[0].disabled;
  }, null, { timeout: 10000 });
  await sleep(300);
  const emptyState = await page.evaluate(() => ({
    unhandled: window.__unhandled.slice(),
    errText: (document.querySelector('#main .kt-msg.error') || {}).textContent || '',
  }));

  const otpHits = server.hits.filter((h) => h.path.includes('/auth/sign-in/email-otp')).length;
  const otpChecks = {
    otpInvalidShowsErrorAndGuide: invalidState.errText.length > 0 && invalidState.hasGoRegister,
    otpNetworkShowsError: networkState.errText.length > 0,
    otpEmptyValidationShowsError: emptyState.errText.length > 0,
    unhandledRejectionCountZero: invalidState.unhandled.length === 0 && networkState.unhandled.length === 0 && emptyState.unhandled.length === 0,
    otpNetworkPathHitMockServer: otpHits >= 2,
  };
  metrics.otp = {
    checks: otpChecks, otpHits,
    invalidErr: invalidState.errText.slice(0, 200), networkErr: networkState.errText.slice(0, 200),
    unhandled: emptyState.unhandled,
  };

  const allChecks = { ...trashOut.checks, ...otpChecks };
  metrics.checks = allChecks;
  allPass = Object.values(allChecks).every(Boolean);
} catch (e) {
  harnessErr = e;
} finally {
  try { if (page) await page.close(); } catch { /* ignore */ }
  try { if (ext) await ext.close(); } catch { /* ignore */ }
  try { if (server) await server.close(); } catch { /* ignore */ }
}

if (harnessErr) emitHarnessError(harnessErr);
else emitResult({ id: 'g3-trash-account', checks: metrics.checks, trash: metrics.trash, otp: metrics.otp }, allPass, 1);
