// 流式客户端回归（P5-2e，一次性探针）：用浏览器内 fetch mock 模拟 SSE 上游，验证 Web 助手的增量渲染。
// 用法：MOOX_E2E_EMAIL=you@example.com MOOX_E2E_PASSWORD=*** node tools/oneoff/assistant-stream-probe.mjs --port 23380 --base http://127.0.0.1:8787 --api http://127.0.0.1:8787
// 凭据一律走环境变量 MOOX_E2E_EMAIL / MOOX_E2E_PASSWORD（不写死口令）。
// 默认连接 --port 上已启动的 CDP 浏览器；若传 --browser-exe <浏览器路径> 则脚本自行启动并在结束时按自身 PID 关闭。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const port = Number(arg('port', 23380));
const base = arg('base', 'http://127.0.0.1:8787');
const api = arg('api', 'http://127.0.0.1:8787');
const cookieHost = new URL(base).hostname;
const email = process.env.MOOX_E2E_EMAIL || '';
const password = process.env.MOOX_E2E_PASSWORD || '';
if (!email || !password) {
  console.error('missing MOOX_E2E_EMAIL / MOOX_E2E_PASSWORD');
  process.exit(2);
}

const browserExe = arg('browser-exe', '');
let child = null;
let profileDir = '';
if (browserExe) {
  profileDir = mkdtempSync(path.join(tmpdir(), 'moox-stream-probe-'));
  child = spawn(browserExe, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  for (;;) {
    try { await fetch(`http://127.0.0.1:${port}/json/version`); break; }
    catch {
      if (Date.now() > deadline) { child.kill('SIGKILL'); throw new Error('browser CDP not ready'); }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

const login = await fetch(api + '/api/v2/auth/sign-in/email', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
if (!login.ok) { console.error('login failed', login.status); process.exit(2); }
const cookies = (login.headers.getSetCookie?.() || []).map((c) => {
  const [pair] = c.split(';'); const i = pair.indexOf('=');
  return { name: pair.slice(0, i), value: pair.slice(i + 1) };
});

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
const send = (m, p = {}) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method: m, params: p })); });
ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); const p = pending.get(m.id); if (!p) return; pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); });
await new Promise((r) => ws.addEventListener('open', r));
await send('Page.enable'); await send('Network.enable');
for (const c of cookies) await send('Network.setCookie', { name: c.name, value: c.value, domain: cookieHost, path: '/' }).catch(() => {});
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: base + '/assistant' });
await new Promise((r) => setTimeout(r, 3000));

const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
  return r.result?.value;
};

// 1) 装 mock：拦截 completions，返回分段 SSE
await evalJs(`(() => {
  const orig = window.fetch;
  window.fetch = async (url, opt) => {
    if (String(url).includes('/api/v2/ai/chat/completions')) {
      const parts = ['流式', '输出', '验证', '通过'];
      const body = new ReadableStream({ start(c) {
        const enc = new TextEncoder(); let i = 0;
        const timer = setInterval(() => {
          if (i >= parts.length) { clearInterval(timer); c.close(); return; }
          c.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: parts[i++] } }] }) + '\\n\\n'));
        }, 150);
      }});
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return orig(url, opt);
  };
  return 'mock installed';
})()`);

// 2) 输入并发送
await evalJs(`(() => {
  const inp = document.getElementById('input');
  inp.value = '请流式回答';
  document.getElementById('send').click();
  return 'sent';
})()`);

// 3) 中途采样（约 400ms）
await new Promise((r) => setTimeout(r, 400));
const mid = await evalJs(`(() => {
  const bubbles = [...document.querySelectorAll('#log .msg.assistant .ai-msgtext')];
  return bubbles.length ? bubbles[bubbles.length - 1].textContent.trim() : '';
})()`);

// 4) 等流结束
await new Promise((r) => setTimeout(r, 1500));
const done = await evalJs(`(() => {
  const bubbles = [...document.querySelectorAll('#log .msg.assistant .ai-msgtext')];
  return bubbles.length ? bubbles[bubbles.length - 1].textContent.trim() : '';
})()`);
await send('Page.reload'); await new Promise((r) => setTimeout(r, 3000));
const persisted = await evalJs(`(() => {
  const bubbles = [...document.querySelectorAll('#log .msg.assistant .ai-msgtext')];
  return bubbles.length ? bubbles[bubbles.length - 1].textContent.trim() : '';
})()`);

console.log('mid   ', mid);
console.log('final ', done);
console.log('persisted', persisted);
console.log('RESULT', JSON.stringify({ partial: mid.length > 0 && !mid.includes('通过'), final: done.includes('流式输出验证通过'), persisted: persisted.includes('流式输出验证通过') }));
ws.close();
if (child) {
  child.kill('SIGTERM');
  await new Promise((r) => { const t = setTimeout(r, 3000); child.once('exit', () => { clearTimeout(t); r(); }); });
  if (profileDir) { try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* 句柄延迟释放 */ } }
}
process.exit(0);
