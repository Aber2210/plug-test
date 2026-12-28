#!/usr/bin/env node
/**
 * Moox 干净扩展打包工具（PM-09 / 发布检查单 config.json 硬检查项）。
 *
 * 用法：
 *   node tools/pack-extension.mjs --out <目标目录> [--server <服务端URL>] [--beta true|false] [--force] [--require-server]
 *
 * 行为说明：
 *   - 只复制最小完整 MV3 扩展载荷：manifest.json、service_worker.js、根 *.html、js/、css/、images/、_locales/、client-core/、shared/
 *     （存在才拷；绝不跟随符号链接 / Windows junction / reparse point）。
 *   - --server <http(s)://...> 生成包内 config.json（字段对齐 js/common.js 的 loadConfig：account / ai / home / beta），
 *     保证不含 moox.local / your-domain.com 占位域；生产建议 https（http 仅告警不强制，内网/本机内测可用）。
 *   - 未传 --server 时：源根有不含占位域的 config.json 则复制；否则打印醒目占位域回落 WARN（仍允许纯本地无账号测试包成功，
 *     除非显式传 --require-server）。若 --server 已传则忽略源 config.json 重新生成。
 *   - --out 安全防呆：拒绝仓库根目录、磁盘根目录、.git 目录；--out 已存在且非空时，仅当同时满足 --force 且目录内存在
 *     本工具写入的标记文件 .moox-pack-manifest.json 才允许清空重建，绝不误删用户任意目录。
 *   - 成功时写标记文件 .moox-pack-manifest.json（{ version, builtAt, server, files }），最后一行输出：
 *       PACK_OK dir=<绝对路径> version=<版本> files=<数量> server=<url|none>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MARKER = '.moox-pack-manifest.json';
const PAYLOAD_DIRS = ['js', 'css', 'images', '_locales', 'client-core', 'shared'];
const PLACEHOLDER_RE = /moox\.local|your-domain\.com/i;

function parseArgs(argv) {
  const out = { force: false, requireServer: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = (key) => (a.startsWith(key + '=') ? a.slice(key.length + 1) : argv[++i]);
    if (a === '--out' || a.startsWith('--out=')) out.out = take('--out');
    else if (a === '--server' || a.startsWith('--server=')) out.server = take('--server');
    else if (a === '--beta' || a.startsWith('--beta=')) out.beta = take('--beta');
    else if (a === '--force') out.force = true;
    else if (a === '--require-server') out.requireServer = true;
  }
  return out;
}

const normKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

function copyDirNoLinks(src, dst, written) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue; // 跳过符号链接 / junction（Dirent.isSymbolicLink 对 NTFS reparse point 返回 true）
    const s = path.join(src, ent.name), d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirNoLinks(s, d, written);
    else if (ent.isFile()) { fs.copyFileSync(s, d); written.push(d); }
  }
}

function listFilesRel(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) listFilesRel(full, base, out);
    else if (ent.isFile() && ent.name !== MARKER) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function fail(msg) {
  console.error('PACK_FAIL ' + msg);
  process.exit(1);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.out || !String(opts.out).trim()) fail('必须指定 --out <目标目录>');
  const outAbs = path.resolve(opts.out);
  const outKey = normKey(outAbs);
  const rootKey = normKey(ROOT);
  const diskRoot = path.parse(outAbs).root;
  const gitRoot = path.join(ROOT, '.git');

  if (outKey === rootKey) fail('拒绝将 --out 设为仓库根目录');
  if (path.resolve(diskRoot) === outAbs) fail('拒绝将 --out 设为磁盘根目录: ' + outAbs);
  if (path.basename(outAbs).toLowerCase() === '.git') fail('拒绝将 --out 设为 .git 目录');
  if (outKey === normKey(gitRoot) || outKey.startsWith(normKey(gitRoot) + path.sep.toLowerCase())) fail('拒绝将 --out 设在仓库 .git 内');

  const manifestSrc = path.join(ROOT, 'manifest.json');
  if (!fs.existsSync(manifestSrc)) fail('源仓库根缺少 manifest.json: ' + manifestSrc);
  let version = '';
  try { version = JSON.parse(fs.readFileSync(manifestSrc, 'utf8')).version || ''; } catch (e) { fail('manifest.json 解析失败: ' + e.message); }
  if (!version) fail('manifest.json 缺少 version');
  console.log(`pack-extension: 源仓库 ${ROOT} manifest version=${version}`);

  // 目标目录防呆清理
  if (fs.existsSync(outAbs)) {
    const st = fs.statSync(outAbs);
    if (!st.isDirectory()) fail('--out 已存在且不是目录: ' + outAbs);
    const entries = fs.readdirSync(outAbs);
    if (entries.length > 0) {
      const hasMarker = fs.existsSync(path.join(outAbs, MARKER));
      if (!(opts.force && hasMarker)) {
        fail(`--out 已存在且非空（未同时满足 --force 与 .moox-pack-manifest.json 标记，拒绝清空）：请换一个空目录或确认为本工具产物后加 --force: ${outAbs}`);
      }
    }
  }

  let serverUrl = null;
  if (opts.server !== undefined && opts.server !== '') {
    let u;
    try { u = new URL(String(opts.server).trim()); } catch { fail('--server 不是合法 URL: ' + opts.server); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('--server 仅支持 http:// 或 https://: ' + opts.server);
    if (u.protocol !== 'https:') console.warn('WARN: --server 使用非 https 协议（仅建议本机/内网内测使用，生产环境请用 https）: ' + u.origin);
    serverUrl = u.href.replace(/\/+$/, '');
  }

  let betaVal = false;
  if (opts.beta !== undefined) {
    const b = String(opts.beta).toLowerCase();
    if (b !== 'true' && b !== 'false') fail('--beta 仅支持 true 或 false: ' + opts.beta);
    betaVal = b === 'true';
  }

  fs.mkdirSync(outAbs, { recursive: true });
  const written = [];
  for (const f of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!f.isFile() || f.isSymbolicLink()) continue;
    if (f.name === 'manifest.json' || f.name === 'service_worker.js' || f.name.endsWith('.html')) {
      const dst = path.join(outAbs, f.name);
      fs.copyFileSync(path.join(ROOT, f.name), dst);
      written.push(dst);
    }
  }
  for (const d of PAYLOAD_DIRS) {
    const src = path.join(ROOT, d);
    if (fs.existsSync(src) && fs.lstatSync(src).isDirectory()) copyDirNoLinks(src, path.join(outAbs, d), written);
  }

  const cfgPath = path.join(outAbs, 'config.json');
  if (serverUrl) {
    const cfg = { account: serverUrl, ai: serverUrl + '/v1', home: serverUrl, beta: betaVal };
    const text = JSON.stringify(cfg, null, 2) + '\n';
    if (PLACEHOLDER_RE.test(text)) fail('生成的 config.json 含占位域（内部错误）');
    fs.writeFileSync(cfgPath, text, 'utf8');
  } else {
    const srcCfg = path.join(ROOT, 'config.json');
    if (fs.existsSync(srcCfg)) {
      const text = fs.readFileSync(srcCfg, 'utf8');
      if (PLACEHOLDER_RE.test(text)) {
        console.warn('WARN: 源根 config.json 含 moox.local / your-domain.com 占位域！仅限纯本地无账号测试使用。');
        if (opts.requireServer) fail('--require-server 指定但未提供 --server 且源 config.json 含占位域');
      }
      fs.copyFileSync(srcCfg, cfgPath);
    } else {
      console.warn('================================================================');
      console.warn('WARN: 未指定 --server，包内 config.json 将回落占位域，仅限纯本地无账号测试使用');
      console.warn('      发布/内测分发请务必传入 --server https://<你的服务端域名>');
      console.warn('================================================================');
      if (opts.requireServer) fail('--require-server 已指定但未传 --server');
    }
  }

  const files = listFilesRel(outAbs);
  const marker = { version, builtAt: new Date().toISOString(), server: serverUrl, files };
  fs.writeFileSync(path.join(outAbs, MARKER), JSON.stringify(marker, null, 2) + '\n', 'utf8');
  console.log(`PACK_OK dir=${outAbs} version=${version} files=${files.length} server=${serverUrl || 'none'}`);
  process.exit(0);
}

main();
