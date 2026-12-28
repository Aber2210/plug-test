// confirm-21-a independent background harness (A-301, A-313).
// Loads the full product js/background.js source into an extension Window page scope
// (with imports rebound to recording stubs and a chrome API mock), then drives the REAL
// registered chrome.contextMenus.onClicked and chrome.runtime.onMessage handlers plus
// internal summarizeToAiPage / renderedHtmlFromTab references returned by the module scope.
import fs from 'node:fs';
import path from 'node:path';

export class AssertError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'AssertError';
    this.isAssert = true;
    this.extra = extra;
  }
}

export function assertCond(cond, msg, extra = {}) {
  if (!cond) throw new AssertError(msg, extra);
}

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

async function setupBgPage(legalPage, bgSrc) {
  return legalPage.evaluate(async (src) => {
    const importMatches = src.match(/^import\b[\s\S]*?from\s*['"][^'"]+['"];?\s*$/gm) || [];
    const clean = src
      .replace(/^import\b[\s\S]*?from\s*['"][^'"]+['"];?\s*$/gm, '')
      .replace(/^export\s*\{[^}]*\};?\s*$/gm, '')
      .replace(/^export\s+(?=(?:async\s+)?function\b)/gm, '');

    const scenario = {
      tabs: [],
      scriptResults: {},
      execCalls: [],
      queryCalls: [],
      analyzeCalls: [],
      addRlCalls: [],
      createdTabs: [],
      createdSeq: 0,
    };
    const listeners = { contextMenu: null, onMessage: null };
    const memStore = { aiResults: [] };

    const genericFn = function () {};
    const genericProxy = new Proxy(genericFn, {
      get(t, prop) {
        if (prop === Symbol.toPrimitive) return () => '';
        if (typeof prop === 'symbol') return undefined;
        if (prop === 'addListener') return () => {};
        if (prop === 'removeListener') return () => {};
        if (prop === 'hasListener') return () => false;
        return genericProxy;
      },
      apply() { return Promise.resolve(undefined); },
    });

    const mockChrome = {
      runtime: {
        id: 'cf21a-ext',
        getURL: (p) => 'chrome-extension://cf21a-ext/' + String(p || '').replace(/^\//, ''),
        lastError: null,
        onMessage: { addListener: (fn) => { listeners.onMessage = fn; }, removeListener: () => {} },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        sendMessage: (...args) => {
          const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
          if (cb) { cb({ ok: true }); return; }
          return Promise.resolve({ ok: true });
        },
      },
      contextMenus: {
        onClicked: { addListener: (fn) => { listeners.contextMenu = fn; }, removeListener: () => {} },
        create: () => 'menu-id',
        update: async () => {},
        remove: async () => {},
        removeAll: async () => {},
      },
      tabs: {
        get: async (id) => {
          const found = scenario.tabs.find((x) => x.id === id);
          return found ? Object.assign({}, found) : { id, url: '', incognito: false };
        },
        query: async (opts) => {
          const u = opts && opts.url;
          scenario.queryCalls.push(JSON.stringify(u));
          if (typeof u === 'string' && u.includes('moox.html')) return [];
          return scenario.tabs.map((x) => Object.assign({}, x));
        },
        create: async (o) => {
          const nt = { id: 9000 + (++scenario.createdSeq), url: (o && o.url) || '', incognito: false };
          scenario.createdTabs.push(nt);
          return nt;
        },
        update: async (id, info) => ({ id, ...(info || {}) }),
        remove: async () => {},
        move: async () => [],
      },
      scripting: {
        executeScript: async (opts) => {
          const tid = opts && opts.target && opts.target.tabId;
          scenario.execCalls.push({ tabId: tid });
          const v = scenario.scriptResults[tid];
          return [{ result: v !== undefined ? v : '' }];
        },
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        unregisterContentScripts: async () => {},
      },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener: () => {} },
      },
      windows: {
        getLastFocused: async () => ({ id: 1, incognito: false }),
        update: async (id) => ({ id }),
        getAll: async () => [{ id: 1, incognito: false, windowTypes: ['normal'] }],
      },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        getBadgeText: async () => '',
      },
      alarms: {
        get: async () => null,
        create: () => {},
        clear: async () => true,
        onAlarm: { addListener: () => {} },
      },
    };
    const chromeProxy = new Proxy(mockChrome, {
      get(t, prop) { return prop in t ? t[prop] : genericProxy; },
    });

    const sandbox = {
      chrome: chromeProxy,
      auth: { clearLocalSession: async () => {} },
      sync: new Proxy({}, { get: () => async () => ({}) }),
      ai: {
        analyze: async (arg) => { scenario.analyzeCalls.push(Object.assign({}, arg)); return { summary: 'CF21A_MOCK_AI_SUMMARY' }; },
        isPrivateHost: () => false,
        fetchServerArticle: async () => null,
        isLikelySpaShell: () => false,
        fetchPageRaw: async (url) => '<html data-source="raw-fetch">' + String(url) + ' ' + 'R'.repeat(600) + '</html>',
      },
      getReadLater: async () => [],
      setReadLater: async () => {},
      addReadLater: async (item) => { scenario.addRlCalls.push(Object.assign({}, item)); return { duplicated: false, entry: { id: 'rl-cf21a', url: item.url, title: item.title } }; },
      addRlTombstones: async () => {},
      getRlTombstones: async () => ({}),
      getSettings: async () => ({ mxLang: 'zh' }),
      saveSettings: async (p) => p,
      openDb: () => new Promise(() => {}),
      uid: () => 'uid-cf21a',
      getActiveAi: async () => ({}),
      withRlLock: (fn) => fn(),
      dbGetAll: async () => [],
      dbPut: async () => {},
      storageGet: async (q) => {
        if (q == null) return Object.assign({}, memStore);
        if (typeof q === 'string') return { [q]: memStore[q] };
        const out = {};
        for (const [k, def] of Object.entries(q)) out[k] = Object.prototype.hasOwnProperty.call(memStore, k) ? memStore[k] : def;
        return out;
      },
      storageSet: async (obj) => { Object.assign(memStore, obj); },
      now: () => Date.now(),
      nextListId: async () => 1,
      normalizeListId: (x) => x,
      errMsg: (k) => String(k),
      RL_TOMBSTONE_KEY: 'mxRlTombstones',
      normalizeUrl: (u) => String(u || ''),
      bgT: (k) => String(k),
      buildContextMenus: async () => {},
      refreshNoteMenuEnabled: async () => {},
      setPageMenuEnabled: () => {},
      setSwLang: () => {},
      siteSelectorFor: () => 'article',
      CHALLENGE_RE: /请完成安全验证|security verification required/i,
      GENERIC_SELECTORS: 'article,main',
      purgeExpiredTrash: async () => ({ purged: 0 }),
      purgeExpiredTrashThrottled: async () => {},
      updateListTombstones: async () => ({}),
      withListTombstones: async (fn) => fn({}),
      touchList: (x) => x,
      listVer: (x) => 1,
      rlCacheGet: async () => null,
      rlCachePut: async () => {},
      rlCacheDrop: async () => {},
      rlCacheClearAll: async () => {},
      rlCacheStats: async () => ({}),
      extractReadableBlocks: (h) => [String(h || '')],
      dbgInit: async () => {},
      dbgWarn: () => {},
      isValidUrl: (u) => /^https?:\/\//i.test(String(u || '')),
    };

    const sbProxy = new Proxy(sandbox, {
      has: () => true,
      get(t, prop) {
        if (prop === Symbol.unscopables) return undefined;
        if (prop in t) return t[prop];
        return globalThis[prop];
      },
      set(t, prop, val) { t[prop] = val; return true; },
    });

    const factory = new Function('__sb', 'with (__sb) {\n' + clean +
      '\nreturn { summarizeToAiPage, renderedHtmlFromTab };\n}');
    const exp = factory(sbProxy);

    window.__cf21aBg = { exp, scenario, listeners, reset() {
      scenario.execCalls.length = 0;
      scenario.queryCalls.length = 0;
      scenario.analyzeCalls.length = 0;
      scenario.addRlCalls.length = 0;
      scenario.createdTabs.length = 0;
    } };

    return {
      importCount: importMatches.length,
      hasContextMenu: typeof listeners.contextMenu === 'function',
      hasOnMessage: typeof listeners.onMessage === 'function',
      hasSummarize: typeof exp.summarizeToAiPage === 'function',
      hasRenderedHtml: typeof exp.renderedHtmlFromTab === 'function',
    };
  }, bgSrc);
}

export async function probeBgItems(ctx, extId, rootDir) {
  const legalPage = await ctx.newPage();
  await legalPage.goto('chrome-extension://' + extId + '/legal.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
  const bgSrc = fs.readFileSync(path.join(rootDir, 'js', 'background.js'), 'utf8');
  const init = await setupBgPage(legalPage, bgSrc);

  const rec301 = { ledgerId: 'A-301', checks: [] };
  const rec313 = { ledgerId: 'A-313', checks: [] };

  await runCheck(rec301, '基建自检：background.js 完整模块装配并注册右键菜单与消息监听', () => {
    assertCond(init.importCount >= 10 && init.hasContextMenu && init.hasOnMessage && init.hasSummarize && init.hasRenderedHtml,
      'background 模块装配监听不完整: ' + JSON.stringify(init), init);
    return init;
  });

  // ---- A-301 main reproduction: right-click link summarize from a different host tab ----
  await runCheck(rec301, '主复现：宿主页打开链接时右键 mx-ai-add-link 只把目标 linkUrl 交给 AI，不提取宿主 tab DOM', async () => {
    const out = await legalPage.evaluate(async () => {
      const H = window.__cf21aBg;
      H.scenario.tabs = [{ id: 777, url: 'https://host-page.example.test/digest', incognito: false, title: 'Host Digest' }];
      H.scenario.scriptResults = { 777: 'HOST_ARTICLE_SENTINEL_777 '.repeat(40) };
      H.reset();
      await Promise.race([
        H.listeners.contextMenu(
          { menuItemId: 'mx-ai-add-link', linkUrl: 'https://target-link.example.test/post/42', linkText: 'Target 42' },
          { id: 777, url: 'https://host-page.example.test/digest', title: 'Host Digest' }),
        new Promise((r) => setTimeout(() => r('CF21A_TIMEOUT'), 5000)),
      ]);
      await new Promise((r) => setTimeout(r, 100));
      return { analyzeCalls: H.scenario.analyzeCalls, execCalls: H.scenario.execCalls, addRlCalls: H.scenario.addRlCalls };
    });
    const first = out.analyzeCalls[0] || {};
    assertCond(out.analyzeCalls.length === 1 && first.url === 'https://target-link.example.test/post/42',
      'ai.analyze 未按目标 linkUrl 调用一次: ' + JSON.stringify(out.analyzeCalls), { actual: out.analyzeCalls });
    assertCond(first.text === undefined && out.execCalls.length === 0,
      '右键链接总结误提取了宿主 tab DOM：text 预览=' + JSON.stringify(String(first.text || '').slice(0, 60)) +
      '，executeScript 目标=' + JSON.stringify(out.execCalls.map((x) => x.tabId)),
      { textPreview: String(first.text || '').slice(0, 80), execTabIds: out.execCalls.map((x) => x.tabId) });
    return { analyzeUrl: first.url, textPassed: first.text === undefined ? 'undefined' : typeof first.text, execCount: out.execCalls.length, readlaterUrl: out.addRlCalls[0] && out.addRlCalls[0].url };
  });

  // ---- A-301 variant: internal summarizeToAiPage candidate tab base check (mismatch vs match) ----
  await runCheck(rec301, '变体（候选 tab 基地址不匹配）：直接以非目标 tabId 调 summarizeToAiPage 时跳过 DOM 提取并回落 URL 抓取', async () => {
    const out = await legalPage.evaluate(async () => {
      const H = window.__cf21aBg;
      H.scenario.tabs = [{ id: 888, url: 'https://other-host.example.test/landing-page', incognito: false }];
      H.scenario.scriptResults = { 888: 'WRONG_CANDIDATE_888_SENTINEL '.repeat(40) };
      H.reset();
      await H.exp.summarizeToAiPage('https://link.example.test/a/100', 'A100', 888);
      return { analyzeCalls: H.scenario.analyzeCalls, execCalls: H.scenario.execCalls };
    });
    const first = out.analyzeCalls[0] || {};
    assertCond(out.analyzeCalls.length === 1 && first.text === undefined && out.execCalls.length === 0,
      '候选 tab URL 与目标不一致仍提取了 DOM：text=' + JSON.stringify(String(first.text || '').slice(0, 50)) +
      ' execTabIds=' + JSON.stringify(out.execCalls.map((x) => x.tabId)),
      { textPreview: String(first.text || '').slice(0, 60), execTabIds: out.execCalls.map((x) => x.tabId) });
    return { textIsUndefined: true, execCount: 0 };
  });

  await runCheck(rec301, '变体正向对照（候选 tab 同基地址仅 query/hash 不同）：summarizeToAiPage 仍复用该目标页已打开 DOM', async () => {
    const out = await legalPage.evaluate(async () => {
      const H = window.__cf21aBg;
      H.scenario.tabs = [{ id: 889, url: 'https://link.example.test/a/100?from=push#sec2', incognito: false }];
      H.scenario.scriptResults = { 889: 'MATCHING_ARTICLE_BODY_889 '.repeat(30) };
      H.reset();
      await H.exp.summarizeToAiPage('https://link.example.test/a/100', 'A100', 889);
      return { analyzeCalls: H.scenario.analyzeCalls, execCalls: H.scenario.execCalls };
    });
    const first = out.analyzeCalls[0] || {};
    assertCond(out.execCalls.length === 1 && out.execCalls[0].tabId === 889 &&
      typeof first.text === 'string' && first.text.includes('MATCHING_ARTICLE_BODY_889'),
      '同基地址目标 tab DOM 未被正确复用: ' + JSON.stringify({ exec: out.execCalls, textLen: String(first.text || '').length }),
      { execTabIds: out.execCalls.map((x) => x.tabId), textLen: String(first.text || '').length });
    return { execTabId: 889, textLen: String(first.text).length };
  });

  await runCheck(rec301, '变体正向对照（mx-ai-add-page 总结当前页）：仍传当前页 tab.id 并提取当前页正文', async () => {
    const out = await legalPage.evaluate(async () => {
      const H = window.__cf21aBg;
      H.scenario.tabs = [{ id: 777, url: 'https://host-page.example.test/digest', incognito: false, title: 'Host Digest' }];
      H.scenario.scriptResults = { 777: 'PAGE_SUMMARY_DOM_SENTINEL '.repeat(35) };
      H.reset();
      await H.listeners.contextMenu(
        { menuItemId: 'mx-ai-add-page', pageUrl: 'https://host-page.example.test/digest' },
        { id: 777, url: 'https://host-page.example.test/digest', title: 'Host Digest' });
      return { analyzeCalls: H.scenario.analyzeCalls, execCalls: H.scenario.execCalls };
    });
    const first = out.analyzeCalls[0] || {};
    assertCond(out.execCalls.length === 1 && out.execCalls[0].tabId === 777 &&
      typeof first.text === 'string' && first.text.includes('PAGE_SUMMARY_DOM_SENTINEL'),
      'mx-ai-add-page 当前页 DOM 提取行为异常: ' + JSON.stringify({ exec: out.execCalls, text: String(first.text || '').slice(0, 40) }));
    return { execTabId: 777, textLen: String(first.text).length };
  });

  // ---- A-313 via real runtime.onMessage router ('readlater.reader') ----
  const callReader = (targetUrl, tabs, scriptResults) => legalPage.evaluate(async ({ url, tb, sr }) => {
    const H = window.__cf21aBg;
    H.scenario.tabs = tb;
    H.scenario.scriptResults = sr;
    H.reset();
    const resp = await Promise.race([
      new Promise((resolve) => {
        H.listeners.onMessage({ type: 'readlater.reader', data: { url, id: '', refresh: true } }, { id: 'cf21a-ext' }, resolve);
      }),
      new Promise((r) => setTimeout(() => r({ __timeout: true }), 6000)),
    ]);
    return { resp, execTabIds: H.scenario.execCalls.map((x) => x.tabId), queryUrls: H.scenario.queryCalls };
  }, { url: targetUrl, tb: tabs, sr: scriptResults });

  await runCheck(rec313, '主复现（经真实 readlater.reader 消息路由）：目标 /post 同时存在前缀页 /post-list（排第一）与精确 tab 时抓取精确 tab', async () => {
    const tabs = [
      { id: 11, url: 'https://site.test/post-list?page=2', incognito: false },
      { id: 12, url: 'https://site.test/post?from=feed#c1', incognito: false },
    ];
    const sr = {
      11: '<html data-tab-id="11"><body>' + 'A'.repeat(700) + '</body></html>',
      12: '<html data-tab-id="12"><body>' + 'B'.repeat(700) + '</body></html>',
    };
    const out = await callReader('https://site.test/post?from=feed', tabs, sr);
    const raw = (out.resp && out.resp.data && out.resp.data.raw) || '';
    assertCond(!out.resp.__timeout && raw.includes('data-tab-id="12"') && out.execTabIds.length === 1 && out.execTabIds[0] === 12,
      '误抓了前缀标签页：期望 data-tab-id=12，实测抓取的 tab 标记=' + JSON.stringify(raw.match(/data-tab-id="[^"]*"/)) +
      '，executeScript tabIds=' + JSON.stringify(out.execTabIds) + '，超时=' + Boolean(out.resp.__timeout),
      { execTabIds: out.execTabIds, tag: raw.match(/data-tab-id="[^"]*"/) });
    return { chosenTabId: 12, execTabIds: out.execTabIds, rawLen: raw.length };
  });

  await runCheck(rec313, '变体 1（仅打开前缀相似页 /posts、无目标精确页）：不得对前缀页执行脚本，应回落抓取目标 URL', async () => {
    const tabs = [{ id: 21, url: 'https://site.test/posts', incognito: false }];
    const sr = { 21: '<html data-tab-id="21">' + 'C'.repeat(700) + '</html>' };
    const out = await callReader('https://site.test/post', tabs, sr);
    const raw = (out.resp && out.resp.data && out.resp.data.raw) || '';
    assertCond(!out.resp.__timeout && out.execTabIds.length === 0 && raw.includes('data-source="raw-fetch"'),
      '无精确匹配 tab 时仍抓了前缀 tab：executeScript tabIds=' + JSON.stringify(out.execTabIds) +
      '，raw 来源=' + JSON.stringify(raw.slice(0, 60)),
      { execTabIds: out.execTabIds, rawHead: raw.slice(0, 60) });
    return { execTabIds: out.execTabIds, usedFallbackRawFetch: true };
  });

  await runCheck(rec313, '变体 2 正向对照（候选含隐身同基地址 tab + 非隐身带 hash tab）：选中非隐身且基地址一致的 tab', async () => {
    const tabs = [
      { id: 31, url: 'https://site.test/post?inc=1', incognito: true },
      { id: 32, url: 'https://site.test/post#frag', incognito: false },
    ];
    const sr = {
      31: '<html data-tab-id="31">' + 'D'.repeat(700) + '</html>',
      32: '<html data-tab-id="32">' + 'E'.repeat(700) + '</html>',
    };
    const out = await callReader('https://site.test/post', tabs, sr);
    const raw = (out.resp && out.resp.data && out.resp.data.raw) || '';
    assertCond(!out.resp.__timeout && raw.includes('data-tab-id="32"') && out.execTabIds.join(',') === '32',
      '未选中非隐身同基地址 tab 32: execTabIds=' + JSON.stringify(out.execTabIds) + ' tag=' + JSON.stringify(raw.match(/data-tab-id="[^"]*"/)));
    return { chosenTabId: 32, execTabIds: out.execTabIds };
  });

  await legalPage.close().catch(() => {});
  for (const rec of [rec301, rec313]) {
    rec.harnessError = rec.checks.some((c) => c.harnessError);
    rec.pass = rec.checks.every((c) => c.pass);
    rec.detail = rec.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'}:${c.name}`).join(' | ');
  }
  return { A301: rec301, A313: rec313 };
}
