// confirm-21-a independent extension items: A-312 (account entCard keydown), A-315 (options Blob URL revoke),
// A-302 (addReadLater URL preservation / tracking param boundaries), A-314 (saveSettings explicit clear of broken list secret).
// Runs in real Edge MV3 extension pages with real chrome.storage.local, real IndexedDB and real DOM keyboard events.
import { assertCond, AssertError } from './bg-harness.mjs';
import { sleep } from './browser-lib.mjs';

async function runCheck(rec, name, fn) {
  try {
    const detail = await fn();
    rec.checks.push({ name, pass: true, harnessError: false, detail: detail || 'ok' });
  } catch (e) {
    rec.checks.push({
      name,
      pass: false,
      harnessError: !(e && e.isAssert),
      detail: String((e && e.message) || e).slice(0, 500),
      extra: (e && e.extra) || undefined,
    });
  }
}

function wrapUiError(promise, label) {
  return promise.catch((e) => { throw new AssertError(label + ' 未完成: ' + String((e && e.message) || e).slice(0, 240)); });
}

// ---------------- A-312: real account dashboard keyboard events ----------------
export async function probeA312(ctx, appUrl) {
  const rec = { ledgerId: 'A-312', checks: [] };
  const page = await ctx.newPage();
  try {
    await page.goto(appUrl('#/account'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await wrapUiError(page.waitForSelector('.uc-ent button', { timeout: 25000 }), '等待免费档云同步权益卡内嵌升级按钮渲染');
    await page.evaluate(() => {
      window.__kdLog = [];
      document.addEventListener('keydown', (e) => {
        window.__kdLog.push({
          key: e.key,
          tag: e.target && e.target.tagName,
          isCard: Boolean(e.target && e.target.classList && e.target.classList.contains('uc-ent')),
          defaultPrevented: e.defaultPrevented,
        });
      });
    });

    const goOverview = async () => {
      await wrapUiError(page.locator('.uc-navbtn[data-sec="overview"]').click({ timeout: 8000 }), '点击总览导航');
      await sleep(120);
    };
    const focusInnerAndResetLog = async () => page.evaluate(() => {
      const card = Array.from(document.querySelectorAll('.uc-ent')).find((c) => c.querySelector('button'));
      if (!card) return { found: false };
      const btn = card.querySelector('button');
      btn.focus();
      window.__kdLog.length = 0;
      return {
        found: true,
        focusedIsInner: document.activeElement === btn,
        secBefore: (document.querySelector('.uc-sec.on') || {}).id,
      };
    });
    const readState = () => page.evaluate(() => {
      const last = window.__kdLog[window.__kdLog.length - 1] || null;
      const onNav = Array.from(document.querySelectorAll('.uc-navbtn.on')).map((b) => b.dataset.sec);
      return {
        activeSec: (document.querySelector('.uc-sec.on') || {}).id || null,
        onNav,
        mxUcSec: sessionStorage.getItem('mxUcSec'),
        kd: last,
      };
    });

    await runCheck(rec, '主复现：聚焦「去升级」内嵌按钮按 Enter，不冒泡触发外层卡片 preventDefault/跳 data，而是执行 billing 动作', async () => {
      await goOverview();
      const f = await focusInnerAndResetLog();
      assertCond(f.found && f.focusedIsInner, '内嵌按钮未成功聚焦: ' + JSON.stringify(f));
      await page.keyboard.press('Enter');
      await sleep(400);
      const s = await readState();
      assertCond(s.kd && s.kd.defaultPrevented === false && s.activeSec === 'uc-billing' && s.onNav.includes('billing'),
        '内嵌按钮 Enter 被外层拦截：defaultPrevented=' + (s.kd && s.kd.defaultPrevented) + '，实际分区=' + s.activeSec,
        s);
      return { key: 'Enter', defaultPrevented: false, activeSec: s.activeSec, onNav: s.onNav };
    });

    await runCheck(rec, '变体按键 Space：聚焦内嵌按钮按 Space，不被外层取消默认 click，跳转订阅管理 billing 分区', async () => {
      await goOverview();
      const f = await focusInnerAndResetLog();
      assertCond(f.found && f.focusedIsInner, 'Space 测试前内嵌按钮未聚焦');
      await page.keyboard.press('Space');
      await sleep(400);
      const s = await readState();
      assertCond(s.kd && s.kd.defaultPrevented === false && s.activeSec === 'uc-billing',
        '内嵌按钮 Space 被外层拦截：defaultPrevented=' + (s.kd && s.kd.defaultPrevented) + '，实际分区=' + s.activeSec,
        s);
      return { key: 'Space', defaultPrevented: false, activeSec: s.activeSec };
    });

    await runCheck(rec, '正向对照 1：外层权益卡自身获得焦点按 Enter/Space，外层卡片键盘跳转 data 分区仍生效且 preventDefault', async () => {
      const results = [];
      for (const key of ['Enter', 'Space']) {
        await goOverview();
        await page.evaluate(() => {
          const card = Array.from(document.querySelectorAll('.uc-ent')).find((c) => c.querySelector('button'));
          card.focus();
          window.__kdLog.length = 0;
        });
        await page.keyboard.press(key);
        await sleep(300);
        const s = await readState();
        assertCond(s.kd && s.kd.defaultPrevented === true && s.kd.isCard === true && s.activeSec === 'uc-data',
          '外层卡片自身 ' + key + ' 键盘导航失效: ' + JSON.stringify(s), s);
        results.push({ key, activeSec: s.activeSec, defaultPrevented: s.kd.defaultPrevented });
      }
      return results;
    });

    await runCheck(rec, '正向对照 2：鼠标点击内嵌「去升级」按钮仍进入 billing 分区', async () => {
      await goOverview();
      await wrapUiError(page.locator('.uc-ent button').first().click({ timeout: 8000 }), '鼠标点击内嵌升级按钮');
      await sleep(300);
      const s = await readState();
      assertCond(s.activeSec === 'uc-billing', '鼠标点击内嵌按钮未进入 billing: ' + JSON.stringify(s));
      return { activeSec: s.activeSec };
    });
  } finally {
    await page.close().catch(() => {});
  }
  rec.harnessError = rec.checks.some((c) => c.harnessError);
  rec.pass = rec.checks.every((c) => c.pass);
  rec.detail = rec.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'}:${c.name}`).join(' | ');
  return rec;
}

// ---------------- A-315: real options page export and delayed revokeObjectURL ----------------
export async function probeA315(ctx, appUrl) {
  const rec = { ledgerId: 'A-315', checks: [] };
  const page = await ctx.newPage();
  const dlNames = [];
  page.on('download', (d) => { dlNames.push(d.suggestedFilename()); });
  try {
    await page.goto(appUrl('#/options?tab=data'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await wrapUiError(page.locator('.kt-tab[data-tab="data"]').click({ timeout: 15000 }), '切换设置页数据管理 tab');
    await wrapUiError(page.waitForSelector('[data-panel="data"]:not(.hidden) .mx-optgroup', { timeout: 20000 }), '等待数据管理面板渲染');

    const marked = await page.evaluate(() => {
      const panel = document.querySelector('[data-panel="data"]');
      const groups = Array.from(panel.querySelectorAll('.mx-optgroup'));
      const g = groups.find((x) => x.querySelectorAll('.mx-seg button').length === 3 && x.querySelector('.kt-btn.primary'));
      if (!g) return false;
      g.setAttribute('data-cf21a', 'export-group');
      const jsonBtn = g.querySelector('.kt-btn.primary');
      jsonBtn.setAttribute('data-cf21a', 'export-json');
      const htmlBtn = Array.from(g.querySelectorAll('.kt-row button')).find((b) => b !== jsonBtn);
      if (htmlBtn) htmlBtn.setAttribute('data-cf21a', 'export-html');
      window.__cf21aBlob = { created: [], revoked: [] };
      const oc = URL.createObjectURL.bind(URL);
      const or = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (b) => { const u = oc(b); window.__cf21aBlob.created.push(u); return u; };
      URL.revokeObjectURL = (u) => { window.__cf21aBlob.revoked.push(u); return or(u); };
      return Boolean(htmlBtn);
    });
    assertCond(marked, '未能在 options 数据面板定位导出分组/HTML 导出按钮');

    const pollCreated = async (n) => {
      const t0 = Date.now();
      while (Date.now() - t0 < 8000) {
        const c = await page.evaluate(() => window.__cf21aBlob.created.length);
        if (c >= n) return;
        await sleep(100);
      }
      throw new AssertError('导出后 Blob URL 创建数量未达 ' + n + '，实测 ' + await page.evaluate(() => window.__cf21aBlob.created.length));
    };
    const doJsonExport = async () => {
      await wrapUiError(page.locator('[data-cf21a="export-json"]').click({ timeout: 8000 }), '点击导出 JSON 按钮');
      await wrapUiError(page.waitForSelector('.mx-dialog .kt-btn.primary', { timeout: 8000 }), '等待导出密码对话框');
      await wrapUiError(page.locator('.mx-dialog .kt-btn.primary').click({ timeout: 8000 }), '确认无密码导出');
    };

    // Export 1: default scope (all) JSON
    await doJsonExport();
    await pollCreated(1);
    // Variant scope: switch to tabs scope then export JSON
    await wrapUiError(page.locator('[data-cf21a="export-group"] .mx-seg button').nth(1).click({ timeout: 8000 }), '选择仅标签数据范围');
    await doJsonExport();
    await pollCreated(2);
    // Export 3: HTML bookmarks export
    await wrapUiError(page.locator('[data-cf21a="export-html"]').click({ timeout: 8000 }), '点击导出 HTML 书签');
    await pollCreated(3);

    // Immediate state: created URLs must not be revoked synchronously (they were just used for a.click)
    const early = await page.evaluate(() => ({ created: window.__cf21aBlob.created.slice(), revoked: window.__cf21aBlob.revoked.slice() }));

    await runCheck(rec, '正向/变体导出范围验证：3 次导出（全部 JSON / 仅标签 tabs JSON / HTML 书签）均真实产生对应文件名与 Blob URL 且未过早回收', async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 4000 && dlNames.length < 3) await sleep(100);
      assertCond(early.created.length === 3 && early.revoked.length === 0,
        'Blob URL 创建/即时回收数量异常: ' + JSON.stringify(early), early);
      const hasBackup = dlNames.some((n) => /^moox_backup_\d{4}-\d{2}-\d{2}\.json$/.test(n));
      const hasTabs = dlNames.some((n) => /^moox_tabs_\d{4}-\d{2}-\d{2}\.json$/.test(n));
      const hasHtml = dlNames.some((n) => /^moox_bookmarks_\d{4}-\d{2}-\d{2}\.html$/.test(n));
      assertCond(hasBackup && hasTabs && hasHtml, '导出文件名与所选范围不符: ' + JSON.stringify(dlNames), { dlNames });
      return { createdCount: early.created.length, earlyRevokedCount: early.revoked.length, downloadNames: dlNames.slice() };
    });

    // Wait past the 10s revoke timer
    await sleep(11200);
    const late = await page.evaluate(() => ({ created: window.__cf21aBlob.created.slice(), revoked: window.__cf21aBlob.revoked.slice() }));

    await runCheck(rec, '主复现：导出完成延时窗口后每个 createObjectURL 生成的 Blob URL 均被 revokeObjectURL 精确回收一次（含 tabs 范围变体）', async () => {
      const missing = late.created.filter((u) => !late.revoked.includes(u));
      const dupes = late.revoked.length - new Set(late.revoked).size;
      assertCond(late.created.length === 3 && missing.length === 0 && late.revoked.length === 3 && dupes === 0,
        `Blob URL 泄漏未回收：创建 ${late.created.length} 个，已回收 ${late.revoked.length} 个，未回收 ${missing.length} 个` +
        (missing.length ? '，未回收示例=' + missing[0].slice(0, 40) : ''),
        { createdCount: late.created.length, revokedCount: late.revoked.length, missingCount: missing.length });
      return { createdCount: late.created.length, revokedCount: late.revoked.length, allRevokedExactlyOnce: true };
    });
  } finally {
    await page.close().catch(() => {});
  }
  rec.harnessError = rec.checks.some((c) => c.harnessError);
  rec.pass = rec.checks.every((c) => c.pass);
  rec.detail = rec.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'}:${c.name}`).join(' | ');
  return rec;
}

// ---------------- A-302: real addReadLater + normalizeUrl in extension page ----------------
export async function probeA302(ctx, extId) {
  const rec = { ledgerId: 'A-302', checks: [] };
  const page = await ctx.newPage();
  try {
    await page.goto('chrome-extension://' + extId + '/legal.html', { waitUntil: 'domcontentloaded', timeout: 30000 });

    await runCheck(rec, '主复现 1：addReadLater 入库保留原始 URL（hash、fromDate/refId 原样保留）与原始默认标题，不被归一结果替换', async () => {
      return page.evaluate(async () => {
        const C = await import('/js/common.js');
        await C.setReadLater([]);
        const raw = 'https://blog.example.test/2026/guide?fromDate=2026-12-01&refId=99&utm_source=news&from=keepRawInStore#part-3';
        const r = await C.addReadLater({ url: raw });
        const stored = await C.getReadLater();
        return {
          duplicated: r.duplicated,
          entryUrl: r.entry && r.entry.url,
          entryTitle: r.entry && r.entry.title,
          firstStoredUrl: stored[0] && stored[0].url,
          expectedRaw: raw,
        };
      }).then((out) => {
        assertCond(!out.duplicated && out.entryUrl === out.expectedRaw && out.firstStoredUrl === out.expectedRaw && out.entryTitle === out.expectedRaw,
          'addReadLater 入库 URL 被归一化篡改：期望 ' + out.expectedRaw + '，实际 entry.url=' + out.entryUrl + '，默认 title=' + out.entryTitle,
          out);
        return out;
      });
    });

    await runCheck(rec, '主复现 2：TRACKING_PARAMS 词尾锚定——fromDate 不同不误判重复，normalizeUrl 保留 fromDate/refId 但剥除 from/ref/spm/utm', async () => {
      return page.evaluate(async () => {
        const C = await import('/js/common.js');
        await C.setReadLater([]);
        const u1 = 'https://blog.example.test/2026/guide?fromDate=2026-12-01&refId=42&utm_source=a#x';
        const u2 = 'https://blog.example.test/2026/guide?fromDate=2026-12-02&refId=42&from=timeline';
        const a = await C.addReadLater({ url: u1 });
        const b = await C.addReadLater({ url: u2 });
        const nu = new URL(C.normalizeUrl('https://x.test/p?fromDate=2026&refId=7&from=abc&ref=xyz&spm=yy&utm_campaign=z#h'));
        return {
          firstDup: a.duplicated,
          secondDup: b.duplicated,
          itemCount: (await C.getReadLater()).length,
          normParams: Object.fromEntries(nu.searchParams.entries()),
        };
      }).then((out) => {
        assertCond(out.secondDup === false && out.itemCount === 2,
          'fromDate 业务参数不同被误判重复：duplicated=' + out.secondDup + '，列表条数=' + out.itemCount, out);
        const p = out.normParams;
        assertCond(p.fromDate === '2026' && p.refId === '7' && !('from' in p) && !('ref' in p) && !('spm' in p) && !('utm_campaign' in p),
          'normalizeUrl 追踪参数边界错误: ' + JSON.stringify(p), p);
        return out;
      });
    });

    await runCheck(rec, '变体（hash 路由 SPA / 纯参数 URL / 去重正向对照 / 非法协议拒绝）：不同 URL 形态组合实测', async () => {
      return page.evaluate(async () => {
        const C = await import('/js/common.js');
        await C.setReadLater([]);
        const spa = 'https://spa.example.test/app?tenant=cn&refId=r8#/article/12345?tab=full';
        const asciiParams = 'https://shop.example.test/item/42?refId=A1&ref=B2&fromDate=D1';
        const rSpa = await C.addReadLater({ url: spa });
        const rAscii = await C.addReadLater({ url: asciiParams });
        // Same business params but different hash & tracking utm_campaign → must still dedupe by normalized key
        const dupTry = await C.addReadLater({ url: 'https://spa.example.test/app?tenant=cn&refId=r8&utm_campaign=push#/article/99999' });
        const badProto = await C.addReadLater({ url: 'javascript:alert(1)' });
        return {
          spaUrl: rSpa.entry && rSpa.entry.url, spaExpected: spa,
          asciiUrl: rAscii.entry && rAscii.entry.url, asciiExpected: asciiParams,
          dedupSameBizDiffHashUtm: dupTry.duplicated,
          invalidJs: badProto.invalid,
          total: (await C.getReadLater()).length,
        };
      }).then((out) => {
        assertCond(out.spaUrl === out.spaExpected && out.asciiUrl === out.asciiExpected,
          'SPA hash 或纯参数 URL 未原样入库: ' + JSON.stringify(out), out);
        assertCond(out.dedupSameBizDiffHashUtm === true && out.invalidJs === true && out.total === 2,
          '去重或协议白名单正向对照异常: ' + JSON.stringify(out), out);
        return out;
      });
    });
  } finally {
    await page.close().catch(() => {});
  }
  rec.harnessError = rec.checks.some((c) => c.harnessError);
  rec.pass = rec.checks.every((c) => c.pass);
  rec.detail = rec.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'}:${c.name}`).join(' | ');
  return rec;
}

// ---------------- A-314: real saveSettings list secret backfill rules ----------------
export async function probeA314(ctx, extId) {
  const rec = { ledgerId: 'A-314', checks: [] };
  const page = await ctx.newPage();
  try {
    await page.goto('chrome-extension://' + extId + '/legal.html', { waitUntil: 'domcontentloaded', timeout: 30000 });

    await runCheck(rec, '前置夹具自检：构造两条列表凭据坏信封（aiProviderList.apiKey 与 aiMcpServers.token），getSettings 记入 _undecrypted 且明文为 ""', async () => {
      const pre = await page.evaluate(async () => {
        const C = await import('/js/common.js');
        const seed = {
          aiProviderList: [
            { id: 'prov-1', name: 'P1', apiKey: 'enc:v1:AAAA.AAAA' },
            { id: 'prov-2', name: 'P2', apiKey: 'enc:v1:BBBB.BBBB' },
          ],
          aiMcpServers: [
            { id: 'mcp-1', url: 'https://mcp.example.test', token: 'enc:v1:CCCC.CCCC' },
            { id: 'mcp-2', url: 'https://mcp2.example.test', token: 'enc:v1:DDDD.DDDD' },
          ],
        };
        await chrome.storage.local.set({ settings: seed });
        const cur = await C.getSettings();
        return {
          p1Key: cur.aiProviderList.find((x) => x.id === 'prov-1').apiKey,
          m1Tok: cur.aiMcpServers.find((x) => x.id === 'mcp-1').token,
          undKeys: Object.keys(cur._undecrypted || {}),
          undP1: cur._undecrypted && cur._undecrypted['aiProviderList/prov-1/apiKey'],
          undM1: cur._undecrypted && cur._undecrypted['aiMcpServers/mcp-1/token'],
        };
      });
      assertCond(pre.p1Key === '' && pre.m1Tok === '' && pre.undP1 === 'enc:v1:AAAA.AAAA' && pre.undM1 === 'enc:v1:CCCC.CCCC',
        '坏信封前置构造未进入 _undecrypted: ' + JSON.stringify(pre), pre);
      return pre;
    });

    await runCheck(rec, '主复现 1：patch 列表项显式 apiKey:"" 时真正清空不回填坏信封；同次 patch 省略 apiKey 的另一项仍回填保护', async () => {
      const out = await page.evaluate(async () => {
        const C = await import('/js/common.js');
        await C.saveSettings({ aiProviderList: [
          { id: 'prov-1', name: 'P1-renamed', apiKey: '' },
          { id: 'prov-2', name: 'P2' },   // apiKey omitted on purpose
        ] });
        const raw = (await chrome.storage.local.get({ settings: {} })).settings || {};
        const stored = raw.aiProviderList || [];
        return {
          p1Stored: (stored.find((x) => x.id === 'prov-1') || {}).apiKey,
          p2Stored: (stored.find((x) => x.id === 'prov-2') || {}).apiKey,
          decryptedP1: (await C.getSettings()).aiProviderList.find((x) => x.id === 'prov-1')?.apiKey,
        };
      });
      assertCond(out.p1Stored === '' && out.decryptedP1 === '',
        '显式清空 apiKey 后被旧坏信封回填覆盖：storage 实测 apiKey=' + JSON.stringify(out.p1Stored), out);
      assertCond(out.p2Stored === 'enc:v1:BBBB.BBBB',
        '省略字段的列表项未按契约回填坏信封: p2Stored=' + JSON.stringify(out.p2Stored), out);
      return out;
    });

    await runCheck(rec, '主复现 2：aiMcpServers 列表显式 token:"" 清空不回填坏 token 信封（第二列表字段独立验证）', async () => {
      const out = await page.evaluate(async () => {
        const C = await import('/js/common.js');
        await C.saveSettings({ aiMcpServers: [
          { id: 'mcp-1', url: 'https://mcp.example.test', token: '' },
          { id: 'mcp-2', url: 'https://mcp2.example.test' },
        ] });
        const raw = (await chrome.storage.local.get({ settings: {} })).settings || {};
        const stored = raw.aiMcpServers || [];
        return {
          m1Stored: (stored.find((x) => x.id === 'mcp-1') || {}).token,
          m2Stored: (stored.find((x) => x.id === 'mcp-2') || {}).token,
        };
      });
      assertCond(out.m1Stored === '', 'MCP token 显式清空后仍被回填旧坏信封: ' + JSON.stringify(out), out);
      assertCond(out.m2Stored === 'enc:v1:DDDD.DDDD', '省略 token 的 MCP 项未回填坏信封: ' + JSON.stringify(out), out);
      return out;
    });

    await runCheck(rec, '变体（省略字段 patch 仍保留已清空项为空 + 无关设置 patch 不回填已清空项 + 显式新明文正常加密且可解密回读）', async () => {
      const out = await page.evaluate(async () => {
        const C = await import('/js/common.js');
        // Unrelated setting patch after prov-1 was cleared: cleared item must stay empty
        await C.saveSettings({ mxTheme: 'dark' });
        const mid = (await chrome.storage.local.get({ settings: {} })).settings || {};
        const prov1AfterTheme = (mid.aiProviderList.find((x) => x.id === 'prov-1') || {}).apiKey;
        // Explicit new plaintext credential on list item
        await C.saveSettings({ aiProviderList: [
          { id: 'prov-1', name: 'P1', apiKey: 'sk-cf21a-new-1234567890' },
          { id: 'prov-2', name: 'P2' },
        ] });
        const after = (await chrome.storage.local.get({ settings: {} })).settings || {};
        const encP1 = (after.aiProviderList.find((x) => x.id === 'prov-1') || {}).apiKey;
        const decP1 = await C.decryptSecret(encP1);
        return { prov1AfterTheme, encPrefix: String(encP1 || '').slice(0, 7), decP1, theme: after.mxTheme };
      });
      assertCond(out.prov1AfterTheme === '', '已清空坏凭据在无关 patch 后又复活: ' + JSON.stringify(out), out);
      assertCond(out.encPrefix === 'enc:v1:' && out.decP1 === 'sk-cf21a-new-1234567890' && out.theme === 'dark',
        '显式新凭据加密/解密回读异常: ' + JSON.stringify(out), out);
      return out;
    });
  } finally {
    await page.close().catch(() => {});
  }
  rec.harnessError = rec.checks.some((c) => c.harnessError);
  rec.pass = rec.checks.every((c) => c.pass);
  rec.detail = rec.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'}:${c.name}`).join(' | ');
  return rec;
}
