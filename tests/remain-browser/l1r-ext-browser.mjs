// L1 外部修复批次 Edge 浏览器探针（A-301 / A-313 / A-312 / A-315 / A-314 / A-302）。
// 组合：真实 Edge DOM/页面环境下执行产品函数源码 + 扩展页真实 common.js 调用 + 精确调用点源码断言。
// exit 0 = 全部通过；exit 1 = 产品断言失败；exit 2 = 环境/启动级异常。
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { emitResult, emitHarnessError, launchExt, startMockServer, ROOT } from '../ci/remain-lib.mjs';

let srv = null;
let ext = null;
let extPage = null;
let page = null;
let fatal = null;
let allPass = false;
const checks = [];

const runCheck = async (name, fn) => {
  try {
    await fn();
    checks.push({ name, pass: true });
  } catch (e) {
    checks.push({ name, pass: false, error: String((e && e.message) || e).slice(0, 600) });
  }
};

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  if (s < 0) throw new Error('start marker missing: ' + startMarker);
  const e = src.indexOf(endMarker, s);
  if (e < 0) throw new Error('end marker missing after: ' + startMarker);
  return src.slice(s, e + endMarker.length);
}

try {
  srv = await startMockServer({
    onRequest(req, res, body, ctx) {
      if (ctx.u.pathname === '/probe') {
        ctx.send(200, '<!doctype html><html><head><meta charset="utf-8"><title>probe</title></head><body><div id="mount"></div></body></html>', {
          'Content-Type': 'text/html; charset=utf-8',
        });
        return true;
      }
      return false;
    },
  });
  ext = await launchExt({ mockBase: srv.base, name: 'l1r-ext' });
  extPage = await ext.ctx.newPage();
  await extPage.goto('chrome-extension://' + ext.extId + '/legal.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
  page = await ext.ctx.newPage();
  await page.goto(srv.base + '/probe', { waitUntil: 'domcontentloaded', timeout: 30000 });

  await runCheck('A-301 右键 mx-ai-add-link 传 null tabId 且 mx-ai-add-page 保持传 tab.id', () => {
    const bgSrc = fs.readFileSync(path.join(ROOT, 'js', 'background.js'), 'utf8').replace(/\r\n/g, '\n');
    const linkCase = sliceBetween(bgSrc, "case 'mx-ai-add-link':", '// 「更多收纳」子项');
    const pageCase = sliceBetween(bgSrc, "case 'mx-ai-add-page':", "case 'mx-ai-add-link':");
    assert.equal(/summarizeToAiPage\(\s*info\.linkUrl\s*,\s*info\.linkText\s*\|\|\s*info\.linkUrl\s*,\s*null\s*\)/.test(linkCase), true,
      'mx-ai-add-link 必须以 null 作为 tabId 调用 summarizeToAiPage');
    assert.equal(linkCase.includes('tab && tab.id'), false, 'mx-ai-add-link 不得再传宿主 tab.id');
    assert.equal(pageCase.includes('tab && tab.id'), true, 'mx-ai-add-page 总结当前页仍应传 tab.id');
  });

  await runCheck('A-301 summarizeToAiPage 对 URL 基地址不一致的 tab 跳过 DOM 提取、一致时提取（真实函数源码执行）', async () => {
    const bgSrc = fs.readFileSync(path.join(ROOT, 'js', 'background.js'), 'utf8').replace(/\r\n/g, '\n');
    const fnSrc = sliceBetween(bgSrc, 'async function summarizeToAiPage(', '\n}\n');
    const r = await page.evaluate(async ({ code }) => {
      const run = async (tabUrl, targetUrl) => {
        const analyzeArgs = [];
        const execTargets = [];
        const chromeMock = {
          tabs: { get: async (id) => ({ id, url: tabUrl }) },
          scripting: { executeScript: async (opts) => { execTargets.push(opts && opts.target && opts.target.tabId); return [{ result: 'HOST_MARKER_SENTINEL_BODY '.repeat(40) }]; } },
        };
        const factory = new Function(
          'addReadLater', 'ai', 'siteSelectorFor', 'CHALLENGE_RE', 'setAiTask',
          'storageGet', 'storageSet', 'focusOrOpenExt', 'showAiResult', 'now',
          'GENERIC_SELECTORS', 'chrome', 'return ' + code
        );
        const fn = factory(
          async () => ({ duplicated: false }),
          { analyze: async (arg) => { analyzeArgs.push(arg); return { summary: 'MOCK_SUMMARY_OK' }; } },
          () => 'article', /a^/, async () => {}, async () => ({ aiResults: [] }), async () => {},
          async () => {}, async () => ({}), () => Date.now(), 'article', chromeMock
        );
        await fn(targetUrl, 'TargetTitle', 101);
        return { analyzeArgs, execTargets };
      };
      const mismatch = await run('https://host.test/pageA?x=1', 'https://link.test/target-article');
      const match = await run('https://link.test/target-article#comments', 'https://link.test/target-article');
      return { mismatch, match };
    }, { code: fnSrc });
    assert.equal(r.mismatch.analyzeArgs.length, 1, 'mismatch 场景 ai.analyze 应被调用一次');
    assert.equal(r.mismatch.analyzeArgs[0].url, 'https://link.test/target-article');
    assert.equal(r.mismatch.analyzeArgs[0].text, undefined, '宿主 tab URL 与目标链接不一致时不得传宿主 DOM text');
    assert.equal(r.mismatch.execTargets.length, 0, 'URL 基地址不一致时不应执行 executeScript');
    assert.equal(r.match.execTargets.length, 1, 'URL 基地址一致（含 hash 差异）时仍应提取已开 tab DOM');
    assert.ok(String(r.match.analyzeArgs[0] && r.match.analyzeArgs[0].text || '').includes('HOST_MARKER_SENTINEL_BODY'));
  });

  await runCheck('A-313 renderedHtmlFromTab 严格匹配 URL 基地址（不把 post-list 当 post，也不漏掉同 base 的 query/hash tab）', async () => {
    const bgSrc = fs.readFileSync(path.join(ROOT, 'js', 'background.js'), 'utf8').replace(/\r\n/g, '\n');
    const fnSrc = sliceBetween(bgSrc, 'async function renderedHtmlFromTab(', '\n}\n');
    const r = await page.evaluate(async (code) => {
      const scenario = async (tabs) => {
        const execIds = [];
        const chromeMock = {
          tabs: { query: async () => tabs },
          scripting: {
            executeScript: async (opts) => {
              const id = opts.target.tabId;
              execIds.push(id);
              const t = tabs.find((x) => x.id === id);
              return [{ result: '<html data-tab="' + id + '">' + (t ? t.url : '') + ' ' + 'D'.repeat(600) + '</html>' }];
            },
          },
        };
        const fn = new Function('chrome', 'return ' + code)(chromeMock);
        const out = await fn('https://site.test/post?x=1');
        return { out, execIds };
      };
      const mixed = await scenario([
        { id: 11, url: 'https://site.test/post-list', incognito: false },
        { id: 12, url: 'https://site.test/post?from=feed#frag', incognito: false },
      ]);
      const onlyPrefix = await scenario([{ id: 11, url: 'https://site.test/post-list', incognito: false }]);
      return { mixed, onlyPrefix };
    }, fnSrc);
    assert.deepEqual(r.mixed.execIds, [12], '存在精确 base tab(id=12) 时必须跳过前缀干扰 tab(id=11)');
    assert.ok(r.mixed.out && r.mixed.out.includes('data-tab="12"'), '返回精确 base tab 的 HTML');
    assert.equal(r.onlyPrefix.out, null, '仅有 /post-list 前缀匹配 tab 时必须返回 null');
    assert.equal(r.onlyPrefix.execIds.length, 0, '仅有前缀干扰 tab 时不得执行 executeScript');
  });

  await runCheck('A-312 权益卡 keydown 不拦截内嵌按钮冒泡事件，卡片自身聚焦仍响应键盘跳转', async () => {
    const acctSrc = fs.readFileSync(path.join(ROOT, 'js', 'account.js'), 'utf8').replace(/\r\n/g, '\n');
    const cardSrc = sliceBetween(acctSrc, 'const entCard = (', '\n};');
    const r = await page.evaluate((code) => {
      const makeEl = (tag, attrs, ...kids) => {
        const node = document.createElement(tag);
        if (attrs && typeof attrs === 'object') {
          for (const [k, v] of Object.entries(attrs)) {
            if (v == null) continue;
            node.setAttribute(k, String(v));
          }
        }
        for (const kid of kids.flat()) {
          if (kid == null) continue;
          node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
        }
        return node;
      };
      let cardGo = 0;
      let btnClicks = 0;
      const innerBtn = document.createElement('button');
      innerBtn.className = 'kt-btn';
      innerBtn.textContent = 'Upgrade';
      innerBtn.addEventListener('click', (e) => { e.stopPropagation(); btnClicks++; });
      const entCard = new Function('el', 'entBar', code + '\nreturn entCard;')(makeEl, () => document.createElement('div'));
      const card = entCard('Sync', 'Off', 'hint', null, () => { cardGo++; }, innerBtn);
      document.getElementById('mount').innerHTML = '';
      document.getElementById('mount').append(card);
      const innerEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      const innerNotCanceled = innerBtn.dispatchEvent(innerEv);
      const cardGoAfterInner = cardGo;
      const selfEv = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
      const selfNotCanceled = card.dispatchEvent(selfEv);
      return {
        innerDefaultPrevented: !innerNotCanceled,
        cardGoAfterInner,
        selfDefaultPrevented: !selfNotCanceled,
        cardGoAfterSelf: cardGo,
        btnClicks,
      };
    }, cardSrc);
    assert.equal(r.innerDefaultPrevented, false, '内嵌按钮上的 keydown 不应被卡片外层 preventDefault');
    assert.equal(r.cardGoAfterInner, 0, '内嵌按钮 keydown 冒泡不得触发卡片 onClick');
    assert.equal(r.selfDefaultPrevented, true, '卡片自身 Space keydown 仍应 preventDefault');
    assert.equal(r.cardGoAfterSelf, 1, '卡片自身 keydown 仍应触发一次卡片跳转');
  });

  await runCheck('A-315 options download 点击后通过 setTimeout 延迟 revokeObjectURL 释放 Blob URL', async () => {
    const optSrc = fs.readFileSync(path.join(ROOT, 'js', 'options.js'), 'utf8').replace(/\r\n/g, '\n');
    const dlSrc = sliceBetween(optSrc, "const download = (name, data, type = 'application/json') => {", '\n  };');
    const r = await page.evaluate((code) => {
      const revoked = [];
      const timers = [];
      const clicks = [];
      const urlShim = {
        createObjectURL: () => 'blob:l1r-test-obj-1',
        revokeObjectURL: (u) => { revoked.push(u); },
      };
      const elShim = (tag, attrs) => {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
          if (k !== 'onclick') n.setAttribute(k, String(v));
        }
        if (tag === 'a') n.click = () => { clicks.push(n.getAttribute('href')); };
        return n;
      };
      const dl = new Function('el', 'URL', 'document', 'setTimeout', code + '\nreturn download;')(
        elShim, urlShim, document, (cb, ms) => { timers.push(ms); cb(); return 1; }
      );
      dl('backup.json', { ok: 1 });
      return { revoked, timers, clicks };
    }, dlSrc);
    assert.deepEqual(r.clicks, ['blob:l1r-test-obj-1'], '下载锚点使用创建的 Blob URL 并触发 click');
    assert.deepEqual(r.revoked, ['blob:l1r-test-obj-1'], '必须调用 URL.revokeObjectURL 回收同一 Blob URL');
    assert.ok(r.timers.some((ms) => ms >= 1000 && ms <= 60000), '回收应在延迟定时器中执行（如 10s）而非同步立即回收');
  });

  await runCheck('A-314 扩展页真实 saveSettings：无关 patch 回填坏信封、显式空值不回填、省略字段仍回填', async () => {
    const r = await extPage.evaluate(async () => {
      const cm = await import('/js/common.js');
      const tamper = (s) => { const i = Math.floor(s.length / 2); return s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1); };
      const badP = tamper(await cm.encryptSecret('browser-provider-key-1'));
      const badM = tamper(await cm.encryptSecret('browser-mcp-token-1'));
      await chrome.storage.local.set({
        settings: {
          mxLang: 'zh',
          aiProviderList: [{ id: 'p1', name: 'P', apiKey: badP }],
          aiMcpServers: [{ id: 'm1', url: 'https://m.test', token: badM }],
        },
      });
      await cm.saveSettings({ mxTheme: 'dark' });
      let raw = (await chrome.storage.local.get({ settings: {} })).settings || {};
      const keptOnUnrelated = raw.aiProviderList[0].apiKey === badP && raw.aiMcpServers[0].token === badM;
      await cm.saveSettings({
        aiProviderList: [{ id: 'p1', name: 'P', apiKey: '' }],
        aiMcpServers: [{ id: 'm1', url: 'https://m.test', token: '' }],
      });
      raw = (await chrome.storage.local.get({ settings: {} })).settings || {};
      const clearedExplicit = raw.aiProviderList[0].apiKey === '' && raw.aiMcpServers[0].token === '';
      const badP2 = tamper(await cm.encryptSecret('browser-provider-key-2'));
      await cm.saveSettings({ aiProviderList: [{ id: 'p1', name: 'P2', apiKey: badP2 }] });
      await cm.saveSettings({ aiProviderList: [{ id: 'p1', name: 'P3' }] });
      raw = (await chrome.storage.local.get({ settings: {} })).settings || {};
      const keptOnOmitted = raw.aiProviderList[0].apiKey === badP2 && raw.aiProviderList[0].name === 'P3';
      return { keptOnUnrelated, clearedExplicit, keptOnOmitted };
    });
    assert.equal(r.keptOnUnrelated, true, '仅 patch 主题时坏信封凭据应回填保留');
    assert.equal(r.clearedExplicit, true, 'patch 显式 apiKey:""/token:"" 后不得被旧坏信封回填');
    assert.equal(r.keptOnOmitted, true, 'patch 省略 apiKey 字段时仍应回填保留');
  });

  await runCheck('A-302 扩展页真实 addReadLater 原样保存 hash 与非追踪参数并按归一键去重', async () => {
    const r = await extPage.evaluate(async () => {
      const cm = await import('/js/common.js');
      await cm.setReadLater([]);
      const rawUrl = 'https://ex.test/app?fromDate=2026&refId=9&utm_source=a#/route/7';
      const r1 = await cm.addReadLater({ url: rawUrl, title: 'T' });
      const r2 = await cm.addReadLater({ url: 'https://ex.test/app?fromDate=2026&refId=9&utm_source=b#/route/8', title: 'T2' });
      const all = await cm.getReadLater();
      return { r1Url: r1.entry && r1.entry.url, dup2: r2.duplicated, count: all.length, savedUrl: all[0] && all[0].url };
    });
    assert.equal(r.r1Url, 'https://ex.test/app?fromDate=2026&refId=9&utm_source=a#/route/7');
    assert.equal(r.savedUrl, r.r1Url);
    assert.equal(r.dup2, true);
    assert.equal(r.count, 1);
  });
} catch (e) {
  fatal = e;
} finally {
  if (ext) { try { await ext.close(); } catch { /* 忽略 */ } }
  if (srv) { try { await srv.close(); } catch { /* 忽略 */ } }
}

if (fatal) emitHarnessError(fatal);
allPass = checks.length === 7 && checks.every((c) => c.pass);
emitResult({ id: 'l1r-ext-browser', ledgerIds: ['A-301', 'A-302', 'A-312', 'A-313', 'A-314', 'A-315'], checks }, allPass, 1);
