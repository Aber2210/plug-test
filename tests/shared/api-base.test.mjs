// API base 归一化与优先级（P5-1）：node --experimental-vm-modules tests/shared/api-base.test.mjs
import assert from 'node:assert/strict';
import { normalizeApiBase, resolveApiBase } from '../../server/src/web/common.js';

const tests = [];
const ok = (name, fn) => tests.push([name, fn]);

ok('空值 → 同源', () => {
  assert.equal(normalizeApiBase(''), '');
  assert.equal(normalizeApiBase('   '), '');
  assert.equal(normalizeApiBase(null), '');
});

ok('去尾斜杠', () => {
  assert.equal(normalizeApiBase('https://api.example.com/'), 'https://api.example.com');
  assert.equal(normalizeApiBase('http://127.0.0.1:8787///'), 'http://127.0.0.1:8787');
});

ok('拒绝非 http(s) 与带空白', () => {
  assert.equal(normalizeApiBase('ftp://x'), '');
  assert.equal(normalizeApiBase('api.example.com'), '');
  assert.equal(normalizeApiBase('https://a b'), '');
});

ok('优先级 meta > global > stored', () => {
  assert.equal(resolveApiBase({ meta: 'https://m.example', global: 'https://g.example', stored: 'https://s.example' }), 'https://m.example');
  assert.equal(resolveApiBase({ meta: '', global: 'https://g.example', stored: 'https://s.example' }), 'https://g.example');
  assert.equal(resolveApiBase({ stored: 'https://s.example' }), 'https://s.example');
});

ok('非法高优先级值回落到下一个', () => {
  assert.equal(resolveApiBase({ meta: 'javascript:alert(1)', global: 'https://g.example' }), 'https://g.example');
  assert.equal(resolveApiBase({ meta: 'nonsense', stored: 'http://127.0.0.1:3001' }), 'http://127.0.0.1:3001');
});

let n = 0;
for (const [name, fn] of tests) { await fn(); n++; console.log('  ok', name); }
console.log(`SUMMARY api-base pass=${n}`);
