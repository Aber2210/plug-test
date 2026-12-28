// Web 端登录截图（P2-8c 前置，一次性探针）：Node 侧登录拿 Cookie → 注入 CDP → 打开页面截图。
// 用法：MOOX_E2E_EMAIL=you@example.com MOOX_E2E_PASSWORD=*** node tools/oneoff/webapp-shot.mjs --port 23380 --out ./webapp.png --path /app
// 凭据走环境变量 MOOX_E2E_EMAIL / MOOX_E2E_PASSWORD，不写进仓库。
import fs from 'node:fs';

const arg = (k, d) => {
  const i = process.argv.indexOf('--' + k);
  return i > 0 ? process.argv[i + 1] : d;
};
const port = Number(arg('port', 23380));
const out = arg('out', 'webapp.png');
const pagePath = arg('path', '/app');
const vw = Number(arg('w', 1280));
const vh = Number(arg('h', 900));
const base = arg('base', 'http://127.0.0.1:8787');
const apiBase = arg('api', base);
const cookieHost = new URL(base).hostname;
const email = process.env.MOOX_E2E_EMAIL || '';
const password = process.env.MOOX_E2E_PASSWORD || '';
if (!email || !password) {
  console.error('missing MOOX_E2E_EMAIL / MOOX_E2E_PASSWORD');
  process.exit(2);
}

// 1) 登录（Node fetch，不经浏览器；better-auth 返回 Set-Cookie）
const res = await fetch(apiBase + '/api/v2/auth/sign-in/email', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
if (!res.ok) {
  console.error('login failed', res.status, (await res.text()).slice(0, 200));
  process.exit(3);
}
const cookies = (res.headers.getSetCookie?.() || [res.headers.get('set-cookie')]).filter(Boolean)
  .map((c) => {
    const [pair] = c.split(';');
    const idx = pair.indexOf('=');
    return { name: pair.slice(0, idx), value: pair.slice(idx + 1) };
  });
console.log('cookies', cookies.map((c) => c.name).join(','));

// 2) CDP：注入 Cookie → 导航 → 截图
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
if (!page) { console.error('no page target'); process.exit(4); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
const send = (m, p = {}) => new Promise((resolve, reject) => {
  const mid = ++id; pending.set(mid, { resolve, reject });
  ws.send(JSON.stringify({ id: mid, method: m, params: p }));
});
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(m.error.message)) : resolve(m.result);
  }
});
await new Promise((r) => ws.addEventListener('open', r));
await send('Page.enable');
await send('Network.enable');
for (const c of cookies) {
  await send('Network.setCookie', { name: c.name, value: c.value, domain: cookieHost, path: '/' }).catch(() => {});
}
await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: vw < 600 });
await send('Page.navigate', { url: base + pagePath });
await new Promise((r) => setTimeout(r, 2500));
const probe = await send('Runtime.evaluate', {
  expression: `(async()=>{for(let i=0;i<20;i++){if(document.querySelector('#ap-rl .kt-item'))break;await new Promise(r=>setTimeout(r,200));}const r=document.getElementById('ap-rl');const st=async(u)=>{try{return (await fetch(u)).status}catch(e){return -1}};return JSON.stringify({url:location.href,rows:r?r.querySelectorAll('.kt-item').length:-1,hasRl:!!r,row:(()=>{const it=document.querySelector('#ap-rl .kt-item');if(!it)return null;const cs=getComputedStyle(it);const meta=it.querySelector('.meta');const ops=it.querySelector('.ops');return {w:Math.round(it.getBoundingClientRect().width),display:cs.display,metaFlex:meta?getComputedStyle(meta).flex:'-',opsX:ops?Math.round(ops.getBoundingClientRect().left):-1,opsKids:ops?ops.children.length:0,icon:(()=>{const b=ops&&ops.querySelector('.rl-ib');if(!b)return null;const r=b.getBoundingClientRect();return {x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),color:getComputedStyle(b).color,op:getComputedStyle(b).opacity};})()};})(),layout:(()=>{const q=s=>document.querySelector(s);const w=e=>e?Math.round(e.getBoundingClientRect().width):-1;const x=e=>e?Math.round(e.getBoundingClientRect().left):-1;return {app:w(q('.app')),side:w(q('.side')),main:w(q('.main')),mainX:x(q('.main')),log:w(q('#log')),scroll:document.documentElement.scrollWidth,vw:innerWidth};})(),msgOps:document.querySelectorAll('.ai-msgops').length,opsIcons:document.querySelectorAll('.ai-msgops .mx-ib').length,apiBase:(document.querySelector('meta[name="moox-api"]')||{}).content||'',apiHealth:await st(((document.querySelector('meta[name="moox-api"]')||{}).content||'')+'/api/v2/health'),css:await st('/web/app/app.css'),tok:await st('/web/tokens.css'),rl:await st('/web/shared/readlater.css'),sheets:[...document.styleSheets].map(s=>s.href).slice(0,3),bodyLen:document.body.innerHTML.length})})()`,
  returnByValue: true,
  awaitPromise: true,
});
console.log('probe', probe.result?.value);
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('SHOT', out);
ws.close();
process.exit(0);
