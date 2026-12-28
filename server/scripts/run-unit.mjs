// P-113：跨平台运行 tests/shared/ 下全部 *.test.mjs（Windows npm/cmd 下 shell 不展开 glob）。
// 显式枚举文件传给 `node --test`，并拒绝空列表，确保任何测试失败时以非零码退出。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.resolve(SERVER_DIR, '..', 'tests', 'shared');
const files = fs.existsSync(DIR)
  ? fs.readdirSync(DIR).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(DIR, f))
  : [];

if (!files.length) {
  console.error('FAIL unit tests: 未找到任何 tests/shared/*.test.mjs 用例（拒绝 0 测试空过）');
  process.exit(1);
}
console.log(`[test:unit] running ${files.length} files: ${files.map((f) => path.basename(f)).join(', ')}`);
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', cwd: SERVER_DIR });
process.exit(r.status == null ? 1 : r.status);
