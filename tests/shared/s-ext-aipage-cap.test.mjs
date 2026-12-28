// sa-ext N-130 / N-131②：MCP 死分支清理静态核验 + aipage 本地消息软上限纯函数边界测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const aipageSrc = fs.readFileSync(path.join(ROOT, 'js', 'aipage.js'), 'utf8');
const commonSrc = fs.readFileSync(path.join(ROOT, 'js', 'common.js'), 'utf8');

// 从源码提取纯函数箭头定义（不依赖浏览器 DOM）
const capSrc = (() => {
  const i = aipageSrc.indexOf('export const capLocalSessionMessages =');
  assert.ok(i >= 0, 'capLocalSessionMessages 已导出');
  const start = aipageSrc.indexOf('(messages', i);
  const end = aipageSrc.indexOf('};', start);
  return aipageSrc.slice(start, end + 1);
})();
const capLocalSessionMessages = new Function('MAX_LOCAL_AI_MSGS', `return ${capSrc}`)(1000);

test('N-131 aipage 消息软上限：1500 条截断为最近 1000 条且不丢最新一条，正常短会话原样返回', () => {
  const msgs = Array.from({ length: 1500 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm-' + i, at: i }));
  const capped = capLocalSessionMessages(msgs, 1000);
  assert.equal(capped.length, 1000);
  assert.equal(capped[0].content, 'm-500');
  assert.equal(capped[capped.length - 1].content, 'm-1499', '最新一条保留');
  assert.equal(capLocalSessionMessages(msgs, 500).length, 500);
  const shortArr = msgs.slice(0, 50);
  assert.equal(capLocalSessionMessages(shortArr, 1000), shortArr, '未超上限不改数组引用');
  assert.deepEqual(capLocalSessionMessages(null), []);
});

test('N-130 MCP 不可达死代码清理：aipage 无实验旗/缓存/import，common 无 mcpListTools 导出，aiMcpServers 字段保留兼容', () => {
  assert.equal(aipageSrc.includes('MX_MCP_EXPERIMENT'), false);
  assert.equal(aipageSrc.includes('mcpToolCache'), false);
  assert.equal(aipageSrc.includes('mcpListTools'), false);
  assert.equal(/export\s+async\s+function\s+mcpListTools/.test(commonSrc), false, 'common.js 已删 mcpListTools（全仓零测试引用）');
  assert.equal(commonSrc.includes("aiMcpServers: []"), true, 'DEFAULT_SETTINGS 保留 aiMcpServers 兼容旧配置与快照导入');
  assert.equal(commonSrc.includes("field: 'token'"), true, 'SECRET_FIELDS 保留 aiMcpServers token 加密兼容');
});
