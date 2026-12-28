// 版本一致性门禁（U-109）：以 manifest.json.version 为唯一真源，机械校验文档当前版本标记同步。
// 用法：node tools/check-version.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function checkVersion(root = ROOT) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const v = manifest.version;
  const problems = [];

  const read = (rel) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); }
    catch (e) { problems.push(`${rel}: 读取失败 ${e.message}`); return ''; }
  };

  const relDoc = read('docs/发布检查单.md');
  const relCur = [...relDoc.matchAll(/当前\s*[`']([0-9]+\.[0-9]+\.[0-9]+)[`']/g)].map((m) => m[1]);
  if (!relCur.length || relCur.some((x) => x !== v)) problems.push(`docs/发布检查单.md 当前版本标记=${JSON.stringify(relCur)}，期望 ${v}`);

  const gitDoc = read('docs/GIT-VERSIONING.md');
  const row = gitDoc.match(/\|\s*扩展（主版本轴）\s*\|[^|]+\|\s*([0-9]+\.[0-9]+\.[0-9]+)\s*\|/);
  if (!row || row[1] !== v) problems.push(`docs/GIT-VERSIONING.md 扩展版本表值=${row ? row[1] : '未找到'}，期望 ${v}`);

  const permDoc = read('docs/权限用途说明.md');
  const permCur = [...permDoc.matchAll(/对应\s*manifest\s*v([0-9]+\.[0-9]+\.[0-9]+)/g)].map((m) => m[1]);
  if (!permDoc.includes(v) || (permCur.length && permCur.some((x) => x !== v))) {
    problems.push(`docs/权限用途说明.md 未同步 manifest 版本 ${v}`);
  }

  return { version: v, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version, problems } = checkVersion();
  if (problems.length) {
    console.log(`FAIL version: 版本不一致 (manifest=${version})`);
    for (const p of problems) console.log('  - ' + p);
    process.exit(1);
  }
  console.log(`PASS version: manifest 与发布检查单/GIT-VERSIONING/权限用途说明 均为 ${version}`);
  process.exit(0);
}
