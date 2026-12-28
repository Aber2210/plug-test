// AI 助手模块：OpenAI 兼容 /chat/completions
// 功能：链接分析(analyze)、批量整理(organize)（助手自由对话已改走服务端流式接口）
import { getSettings, getReadLater, setReadLater, getActiveAi, getAccountSession, withRlLock, now, httpFetch, httpErr, errMsg } from './common.js';
import { extractReadableBlocks, extractReadableHtml } from './extract-blocks.js';
import { isPrivateHost } from '../client-core/private-host.js';
import { MSG_TIMEOUTS } from '../client-core/timeouts.js';

export { isPrivateHost };

// 单页抓取总超时（覆盖全部重定向跳与响应体读取）：错误文案统一引用 FETCH_TIMEOUT_MS / 1000
const FETCH_TIMEOUT_MS = 30000;

// 系统提示词跟随界面语言（审查汇总 P1-9）：此前硬编码「回答请使用中文」，
// 英文用户拿到的一律是中文总结。语言在 chat() 每次调用时刷新缓存。
const SYSTEM_PROMPTS = {
  zh: '你是 Moox 浏览器插件的内置 AI 助手，擅长对网页链接进行阅读、分析、整理与总结。' +
      '回答请使用中文，条理清晰，先给一句话结论，再分点展开。',
  en: 'You are the built-in AI assistant of the Moox browser extension, skilled at reading, analyzing, organizing and summarizing web pages. ' +
      'Answer in English, well structured: one-sentence conclusion first, then bullet points.',
};
let _uiLang = 'zh';
try { getSettings().then((s) => { _uiLang = s.mxLang === 'en' ? 'en' : 'zh'; }).catch(() => {}); } catch { /* 忽略 */ }
const systemPrompt = () => SYSTEM_PROMPTS[_uiLang] || SYSTEM_PROMPTS.zh;

async function chat(messages, { json = false } = {}) {
  const s = await getSettings();
  _uiLang = s.mxLang === 'en' ? 'en' : 'zh';
  // F2 v4.17：AI 走账号服务器代理（getActiveAi 未登录/未配置时抛 401 引导登录）
  const { baseUrl: rawBase, apiKey, model } = await getActiveAi(s);
  const base = rawBase.replace(/\/$/, '');
  const url = /\/chat\/completions$/.test(base) ? base : base + '/chat/completions';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MSG_TIMEOUTS.aiHttpMs); // SW 内部 65s（服务端 60s+5s），严格小于页面 sendMsg aiTaskMs 75s，防 30s 先杀长总结
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        // Provider 独立模型优先（P1-8），空则回落全局 aiModel
        model: model || s.aiModel || 'gpt-4o-mini',
        messages,
        temperature: 0.3,
        ...(json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (/aborted|abort/i.test(e.message || '')) throw new Error(errMsg('err.ai.reqTimeout', Math.round(MSG_TIMEOUTS.aiHttpMs / 1000)));
    throw new Error(errMsg('err.ai.fail', e.message));
  }
  // 注意：timer 必须覆盖到响应体读取完毕——headers 返回即清定时器会让慢响应/大 body 完全失去超时保护
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    clearTimeout(timer);
    throw new Error(errMsg('err.ai.http', res.status, text.slice(0, 200)));
  }
  let data;
  try { data = await res.json(); }
  catch (e) {
    clearTimeout(timer);
    throw new Error(/aborted|abort/i.test(e.message || '') ? errMsg('err.ai.reqTimeout', Math.round(MSG_TIMEOUTS.aiHttpMs / 1000)) : errMsg('err.ai.parseFail', e.message));
  }
  clearTimeout(timer);
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error(errMsg('err.ai.empty'));
  return content;
}

// 服务端下发模型列表（F2 v4.17；v5 走 /api/v2/ai/models）：GET {accountServer}/api/v2/ai/models，
// Bearer 会话令牌。服务端契约：{models:[{id,label?}...]}，兼容字符串数组；页面经 SW 消息 'ai.models' 调用。
export async function serverAiModels() {
  const s = await getSettings();
  const session = await getAccountSession();
  if (!session || session.mode !== 'remote' || !session.token) throw new Error(errMsg('err.ai.modelsNeedLogin'));
  const base = String(s.accountServer || '').replace(/\/$/, '');
  if (!base) throw new Error(errMsg('err.ai.needServer'));
  const res = await httpFetch(base + '/api/v2/ai/models',
    { headers: { Authorization: 'Bearer ' + session.token }, timeoutMs: 15000 });
  if (!res.ok) {
    const j = res.json || {};
    throw httpErr(res.status, (j.error && j.error.message) || j.errmsg || `HTTP ${res.status}`);
  }
  const arr = (res.json && Array.isArray(res.json.models)) ? res.json.models : [];
  return arr
    .map((m) => (typeof m === 'string' ? { id: m, label: m } : { id: m && m.id, label: (m && (m.label || m.id)) || '' }))
    .filter((m) => m.id);
}

// 服务端全文库（阶段 B）：阅读优先走服务端——解析一次入库，图片重托管，跨设备共享。
// GET /api/v2/rl/article?url= 先读已存（零抓取配额）→ 仅 404 才 POST upsert。
// 未登录/服务端不可达 → 返回 null（调用方回落直抓通道）。
async function remoteAuthBase() {
  const s = await getSettings();
  const session = await getAccountSession();
  if (!session || session.mode !== 'remote' || !session.token) return null;
  const base = String(s.accountServer || '').replace(/\/$/, '');
  return base ? { base, token: session.token } : null;
}

export async function fetchServerArticle(url, limit = 40000) {
  const auth = await remoteAuthBase();
  if (!auth || !url || !/^https?:/i.test(url)) return null;
  const { base, token } = auth;
  try {
    const probe = await httpFetch(base + '/api/v2/rl/article?url=' + encodeURIComponent(url), {
      headers: { Authorization: 'Bearer ' + token },
      timeoutMs: 10000,
    });
    if (probe.ok) {
      const j = probe.json || {};
      if (j.html) return { text: String(j.text || '').slice(0, limit), html: String(j.html), rawLen: String(j.html).length };
      return null;
    }
    if (probe.status !== 404) return null;   // 429/服务异常不盲目重试 POST，直接回落本地直抓
    const res = await httpFetch(base + '/api/v2/rl/article', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      timeoutMs: 25000,   // 与服务端 upsert 总预算（≤20s）对齐，避免客户端先超时悬挂写
    });
    if (!res.ok) return null;
    const j = res.json || {};
    if (!j.html) return null;
    return { text: String(j.text || '').slice(0, limit), html: String(j.html), rawLen: String(j.html).length };
  } catch {
    return null;
  }
}

// 预解析统一队列（P-108）：合并 prefetchServerArticle / prefetchArticleIfMissing 到同一实现——
// 先 GET 预查（已存在零抓取配额），仅 404 才 POST；模块级并发 ≤2、同 URL 在途去重，
// 遇到 429 按 Retry-After / 指数退避重试（有限次数），批量导入与保存预取共用同一队列。
const PREFETCH_CONCURRENCY = 2;
const PREFETCH_MAX_429_RETRIES = 2;
const _prefetchQueue = [];
const _prefetchInflight = new Map();
let _prefetchActive = 0;
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function _retryAfterMs(res, attempt) {
  const ra = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  if (ra) {
    const sec = Number(ra);
    if (Number.isFinite(sec) && sec >= 0) return Math.min(15000, Math.max(500, sec * 1000));
    const when = Date.parse(ra);
    if (Number.isFinite(when)) return Math.min(15000, Math.max(500, when - Date.now()));
  }
  return Math.min(15000, 2000 * Math.pow(2, attempt));   // 指数退避 2s / 4s
}

function _drainPrefetch() {
  while (_prefetchActive < PREFETCH_CONCURRENCY && _prefetchQueue.length) {
    const job = _prefetchQueue.shift();
    _prefetchActive++;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, () => job.resolve('skip'))
      .finally(() => { _prefetchActive--; _drainPrefetch(); });
  }
}

function _enqueuePrefetch(key, fn) {
  if (_prefetchInflight.has(key)) return _prefetchInflight.get(key);
  const p = new Promise((resolve) => {
    _prefetchQueue.push({ fn, resolve });
    _drainPrefetch();
  });
  _prefetchInflight.set(key, p);
  p.then(() => _prefetchInflight.delete(key), () => _prefetchInflight.delete(key));
  return p;
}

async function _prefetchOnce(url) {
  if (!url || !/^https?:/i.test(url)) return 'skip';
  const auth = await remoteAuthBase();
  if (!auth) return 'skip';
  const { base, token } = auth;
  for (let attempt = 0; ; attempt++) {
    let probe;
    try {
      probe = await httpFetch(base + '/api/v2/rl/article?url=' + encodeURIComponent(url), {
        headers: { Authorization: 'Bearer ' + token },
        timeoutMs: 10000,
      });
    } catch {
      return 'skip';
    }
    if (probe.ok || probe.status === 304) return 'exists';   // 已在库：零抓取配额
    if (probe.status === 429) {
      if (attempt >= PREFETCH_MAX_429_RETRIES) return 'skip';
      await _sleep(_retryAfterMs(probe, attempt));
      continue;
    }
    if (probe.status !== 404) return 'skip';                 // 服务异常：本轮放弃
    try {
      const res = await httpFetch(base + '/api/v2/rl/article', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        timeoutMs: 25000,
      });
      if (res.ok) return 'created';
      if (res.status !== 429 || attempt >= PREFETCH_MAX_429_RETRIES) return 'skip';
      await _sleep(_retryAfterMs(res, attempt));            // 退避后回到循环重新 GET 预查
    } catch {
      return 'skip';
    }
  }
}

// 保存时预解析（rightread 模式）：入队后台预解析（GET 预查 → 仅 404 POST，并发 ≤2，429 退避）。
export function prefetchServerArticle(url) {
  if (!url || !/^https?:/i.test(url)) return Promise.resolve('skip');
  return _enqueuePrefetch(url, () => _prefetchOnce(url));
}

// 预读队列专用（阶段 C）：与 prefetchServerArticle 共用同一队列与去重，返回 'exists' | 'created' | 'skip'。
export function prefetchArticleIfMissing(url) {
  if (!url || !/^https?:/i.test(url)) return Promise.resolve('skip');
  return _enqueuePrefetch(url, () => _prefetchOnce(url));
}

// 条目删除时清理服务端全文与资产（阶段 B；fire-and-forget，失败不阻塞删除）
export async function deleteServerArticle(url) {
  const s = await getSettings();
  const session = await getAccountSession();
  if (!session || session.mode !== 'remote' || !session.token) return;
  const base = String(s.accountServer || '').replace(/\/$/, '');
  if (!base) return;
  try {
    await httpFetch(base + '/api/v2/rl/article?url=' + encodeURIComponent(url), {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + session.token },
      timeoutMs: 10000,
    });
  } catch { /* 静默 */ }
}

// 原始 HTML 抓取（v5.2 架构：权威提取上移页面侧 DOM 引擎）——SW 只负责抓取/通道选择，
// 返回 raw 交页面 DOMParser 全解析（SW 无 DOMParser，正则引擎留作页面侧回落）。
export async function fetchPageRaw(url) {
  return doFetchHtml(url);
}

// 内网地址过滤单源在 client-core/private-host.js（服务端 extract.ts 同源消费）。
// 扩展端能力边界（如实声明）：MV3 Service Worker 的 fetch 无法指定底层 socket lookup，
// 因此扩展侧只能做 hostname 字面量过滤 + redirect:'manual' 逐跳（≤5 跳）在发请求前复核协议与
// isPrivateHost；公网域名解析到内网 IP 的 DNS rebinding 残余边界在浏览器侧无法根除，
// 服务端抓取已由连接期 socket lookup 钩子兜底（见 server/src/lib/safe-fetch.ts）。
// 本机自托管 AI（Ollama/LM Studio）走 chat 通道、不经此函数，不受影响。

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

// 抓取页面原始 HTML（逐跳校验 + 总超时预算覆盖全部跳 + 限量读取；fetchPageText/fetchPageRaw 共享通道）
async function doFetchHtml(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(errMsg('err.ai.badUrl')); }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error(errMsg('err.ai.badUrl'));
  if (isPrivateHost(parsed.hostname)) throw new Error(errMsg('err.ai.intranet'));

  // timer 必须覆盖全部重定向跳与响应体读取完毕，中间不因单跳返回 headers 而提前 clearTimeout
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    let current = parsed.href;
    for (let hop = 0; ; hop++) {
      if (ctrl.signal.aborted) throw new Error(errMsg('err.ai.fetchTimeout', FETCH_TIMEOUT_MS / 1000));
      let hopUrl;
      try { hopUrl = new URL(current); } catch { throw new Error(errMsg('err.ai.badUrl')); }
      if (!/^https?:$/.test(hopUrl.protocol)) throw new Error(hop === 0 ? errMsg('err.ai.badUrl') : errMsg('err.ai.intranetRedir'));
      if (isPrivateHost(hopUrl.hostname)) throw new Error(hop === 0 ? errMsg('err.ai.intranet') : errMsg('err.ai.intranetRedir'));

      let res;
      try {
        res = await fetch(hopUrl.href, { credentials: 'omit', cache: 'no-store', signal: ctrl.signal, redirect: 'manual' });
      } catch (e) {
        if (ctrl.signal.aborted || /aborted|abort/i.test(e.message || '')) throw new Error(errMsg('err.ai.fetchTimeout', FETCH_TIMEOUT_MS / 1000));
        throw new Error(errMsg('err.ai.fetchFail', e.message));
      }

      if (REDIRECT_CODES.has(res.status)) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch { /* 忽略取消异常 */ }
        if (loc) {
          if (hop >= 5) throw new Error(errMsg('err.ai.fetchFail', 'too many redirects'));
          let next;
          try { next = new URL(loc, hopUrl.href); } catch { throw new Error(errMsg('err.ai.badUrl')); }
          if (!/^https?:$/.test(next.protocol)) throw new Error(errMsg('err.ai.intranetRedir'));
          // 在发起下一跳网络请求之前拦截内网目标：任何中间内网跳 0 请求到达
          if (isPrivateHost(next.hostname)) throw new Error(errMsg('err.ai.intranetRedir'));
          current = next.href;
          continue;
        }
      }

      if (!res.ok) throw new Error(errMsg('err.ai.fetchHttp', res.status));
      const ct = res.headers.get('content-type') || '';
      if (!/text\/html|text\/plain|application\/xhtml/.test(ct)) throw new Error(errMsg('err.ai.notWeb'));
      try {
        return await readHtmlCapped(res, 2 * 1024 * 1024);
      } catch (e) {
        throw new Error(/aborted|abort/i.test(e.message || '') ? errMsg('err.ai.readTimeout', FETCH_TIMEOUT_MS / 1000) : errMsg('err.ai.readFail', e.message));
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

// HTML 限量读取 + 字符集修正（v5.2 引擎优化）：此前一律 UTF-8 解码——GB2312/GBK/BIG5
// 中文页（Content-Type 或 <meta charset> 声明）出来全是乱码。先按字节收，嗅探头 4KB 的
// meta charset（Content-Type 头缺失时），再用对应 TextDecoder 全量解码；未知/失败回落 UTF-8。
async function readHtmlCapped(res, maxBytes) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    chunks.push(value);
    if (total >= maxBytes) { try { await reader.cancel(); } catch { /* 已取消 */ } break; }
  }
  const bytes = concatBytes(chunks);
  const ct = res.headers.get('content-type') || '';
  let cs = (ct.match(/charset=([\w-]+)/i) || [])[1] || '';
  if (!cs) {
    const head = new TextDecoder('utf-8').decode(bytes.slice(0, 4096));
    cs = (head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1] || (head.match(/<meta\s+charset=["']?([\w-]+)/i) || [])[1] || '';
  }
  cs = String(cs || '').toLowerCase();
  if (cs === 'gb2312' || cs === 'gb18030') cs = 'gbk';   // TextDecoder 无 gb2312 标签，gbk 为其超集
  if (cs && cs !== 'utf-8' && cs !== 'utf8') {
    try { return new TextDecoder(cs).decode(bytes); } catch { /* 未知 charset 回落 UTF-8 */ }
  }
  return new TextDecoder('utf-8').decode(bytes);
}
function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

// 抓取页面并抽取正文文本（服务端直接 fetch，去脚本/样式/标签）
// keepParagraphs=true 时按块级标签切分段落（AI 提示词路径保持单行空格拼接）
export async function fetchPageText(url, limit = 8000, keepParagraphs = false) {
  const html = await doFetchHtml(url);
  if (keepParagraphs) {
    // 迭代四：区域选择 + 导航垃圾剔除（此前裸剥标签会把站点导航抓进正文）
    return extractReadableBlocks(html).join('\n\n').slice(0, limit);
  }
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, limit);
}

// 已有 HTML 的净化产物（阶段 B1 tab 渲染通道用）：SPA 页面静态抓取只能拿到加载壳，
// 而已打开标签的渲染 DOM 是完整真相——SW 经 chrome.scripting.executeScript 取回后走此通道。
export function richFromHtml(html, url, { textLimit = 40000, htmlCap = 150000 } = {}) {
  return {
    text: extractReadableBlocks(html).join('\n\n').slice(0, textLimit),
    html: extractReadableHtml(html, url, htmlCap),
    rawLen: html.length,
  };
}

// SPA 加载壳检测（用户反馈 2026-11-15：developer.amd.com.cn 只抓到 Loading 壳、codemotion 提取不全）：
// 静态抓取对 JS 渲染页天然盲区——文本量极小且命中加载态措辞时标记 degraded，阅读视图出提示条。
export function isLikelySpaShell(text, rawLen) {
  const t = String(text || '');
  if (t.length > 600) return false;
  if (/loading|正在加载|加载中|reload|重新加载|switch to the new design|请启用.?javascript|enable javascript/i.test(t)) return true;
  if (t.length >= 300) return false;
  // <300 字需第二信号才算壳：原始 markup 大（JS 应用壳，如 AMD/codemotion raw 数十 KB）。
  // 纯小页（example.com raw≈0.6KB）不是壳——不值得 10s 隐藏渲染（b36 时序实测）。
  // rawLen 缺省（旧缓存等）按未知处理：只有空文本才判壳。
  if (rawLen == null) return t.length === 0;
  return t.length === 0 || rawLen > 8000;
}

// 分析/总结单个链接
export async function analyze({ url, title, text }) {
  let pageText = text || '';
  if (!pageText && url) {
    try { pageText = await fetchPageText(url); }
    catch (e) { pageText = `（正文抓取失败：${e.message}，请仅根据标题分析）`; }
  }
  const content = await chat([
    { role: 'system', content: systemPrompt() },
    { role: 'user', content:
`请分析并总结以下网页：
标题：${title || '(无)'}
链接：${url || '(无)'}
正文节选：${pageText}

请输出：
1. 一句话总结
2. 核心要点（分点）
3. 适合谁阅读 / 价值评估` },
  ]);
  return { url, title, summary: content };
}

// 整理一批链接/稍后读清单：分类、打标签、排优先级
export async function organize({ items }) {
  const list = (items || []).map((x, i) => `${i + 1}. ${x.title || x.url} — ${x.url}`).join('\n');
  const content = await chat([
    { role: 'system', content: systemPrompt() },
    { role: 'user', content:
`请整理以下链接清单，按主题分类并给出阅读优先级建议，输出 JSON：
{"categories":[{"name":"分类名","items":[{"index":1,"reason":"一句话理由","priority":"高|中|低"}]}]}

链接清单：
${list}` },
  ], { json: true });
  let parsed;
  try {
    const m = content.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(m ? m[0] : content);
  } catch { parsed = { raw: content }; }
  return parsed;
}

// 分析结果写回稍后读条目。AI 请求必须在锁外（最长 30s，持锁会卡住其他稍后读操作）：
// 锁内只做「读条目」与「写回结果」两段短临界区（P1-4）。
export async function summarizeReadLaterItem({ id }) {
  let url = '', title = '';
  await withRlLock(async () => {
    const items = await getReadLater();
    const item = items.find((x) => x.id === id);
    if (!item) throw new Error(errMsg('err.rl.notFound'));
    url = item.url; title = item.title;
  });
  const { summary } = await analyze({ url, title });
  return withRlLock(async () => {
    const items = await getReadLater();
    const item = items.find((x) => x.id === id);
    if (!item) return null;   // 总结期间条目已被删除：结果丢弃
    item.aiSummary = summary;
    item.aiSummarizedAt = Date.now();
    item.updatedAt = now(); // 同步合并按 updatedAt LWW：摘要写回必须刷新
    await setReadLater(items);
    return item;
  });
}
