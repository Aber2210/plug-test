// 独立静态 Web 宿主（P5-3 验证用，也可用于把 Web 部署到独立域）
// 用法：node tools/web-host.mjs --port 3001 --api http://127.0.0.1:8787 --web server/src/web
// 行为：
//   · /app、/account、/login → 对应 index.html，注入 meta[name=moox-api] 为 --api
//   · /web/<ver>/<path> 与 /web/<path> → 直接映射到 <web>/<path>（版本命名空间只是为了缓存失效）
//   · 其余静态文件按扩展名返回 Content-Type
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const port = Number(arg('port', 3001));
const api = String(arg('api', 'http://127.0.0.1:8787')).replace(/\/+$/, '');
const webDir = path.resolve(arg('web', 'server/src/web'));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const sendFile = (res, file) => {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);

  // 页面入口：注入 API base
  const pages = { '/app': 'app/index.html', '/account': 'account/index.html', '/login': 'login/index.html', '/assistant': 'assistant/index.html' };
  if (pages[p]) {
    const file = path.join(webDir, pages[p]);
    if (!fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    let html = fs.readFileSync(file, 'utf8');
    html = html.replace(/<meta name="moox-api" content="[^"]*">/, `<meta name="moox-api" content="${api}">`);
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
    res.end(html);
    return;
  }

  // 资源：/web/<ver>/a/b.js 与 /web/a/b.js 都映射到 webDir/a/b.js
  if (p.startsWith('/web/')) {
    let rest = p.slice('/web/'.length);
    rest = rest.replace(/^v-[\w-]+\//, '');
    return sendFile(res, path.join(webDir, rest));
  }
  if (p === '/manifest.webmanifest') return sendFile(res, path.join(webDir, 'manifest.webmanifest'));
  if (p === '/favicon.ico') return sendFile(res, path.join(webDir, 'icons/moox-64x64.png'));

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => console.log(`web-host http://127.0.0.1:${port}  api=${api}  web=${webDir}`));
