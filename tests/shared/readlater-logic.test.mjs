// 共享逻辑单测（P2-1）：node --experimental-vm-modules tests/shared/readlater-logic.test.mjs
import assert from 'node:assert/strict';
import { filterItems, sortForView, computeReorder, orderMap } from '../../shared/views/readlater/logic.js';

const items = [
  { id: 'a', title: 'Alpha', url: 'https://a/1', tags: ['x'], groupId: 'g1', order: 10, addedAt: 3, readAt: 0 },
  { id: 'b', title: 'Beta', url: 'https://b/2', tags: [], groupId: 'g1', order: 20, addedAt: 2, readAt: 1 },
  { id: 'c', title: 'Gamma', url: 'https://c/3', tags: ['y'], groupId: '', addedAt: 1, readAt: 0 },
];

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ok', name); };

ok('keyword 命中标题与 URL', () => {
  assert.deepEqual(filterItems(items, { keyword: 'alph' }).map((x) => x.id), ['a']);
  assert.deepEqual(filterItems(items, { keyword: 'b/2' }).map((x) => x.id), ['b']);
});
ok('read/unread 过滤', () => {
  assert.deepEqual(filterItems(items, { filter: 'read' }).map((x) => x.id), ['b']);
  assert.deepEqual(filterItems(items, { filter: 'unread' }).map((x) => x.id), ['a', 'c']);
});
ok('tag 过滤', () => {
  assert.deepEqual(filterItems(items, { tagFilter: 'y' }).map((x) => x.id), ['c']);
});
ok('分组（含子孙作用域）', () => {
  assert.deepEqual(filterItems(items, { groupFilter: 'g1' }).map((x) => x.id), ['a', 'b']);
  assert.deepEqual(filterItems(items, { groupFilter: 'g0', groupScope: () => ['g0', 'g1'] }).map((x) => x.id), ['a', 'b']);
  assert.deepEqual(filterItems(items, { groupFilter: '__none' }).map((x) => x.id), ['c']);
});
ok('显式 order 优先，缺省排后', () => {
  assert.deepEqual(sortForView(items).map((x) => x.id), ['a', 'b', 'c']);
  const mixed = [{ id: 'p', order: 2, addedAt: 1 }, { id: 'q', addedAt: 9 }, { id: 'r', order: 1, addedAt: 2 }];
  assert.deepEqual(sortForView(mixed).map((x) => x.id), ['r', 'p', 'q']);
});
ok('无 order 时保持原序', () => {
  const noOrder = [{ id: 'x', addedAt: 1 }, { id: 'y', addedAt: 2 }];
  assert.deepEqual(sortForView(noOrder).map((x) => x.id), ['x', 'y']);
});
ok('重排：落在目标之后', () => {
  assert.deepEqual(computeReorder(['a', 'b', 'c'], 'a', 'c', true), ['b', 'c', 'a']);
});
ok('重排：落在目标之前', () => {
  assert.deepEqual(computeReorder(['a', 'b', 'c'], 'c', 'a', false), ['c', 'a', 'b']);
});
ok('重排：非法输入返回 null', () => {
  assert.equal(computeReorder(['a'], 'z', 'a', false), null);
  assert.equal(computeReorder(['a'], 'a', 'z', false), null);
});
ok('orderMap 连续编号', () => {
  assert.deepEqual(orderMap(['b', 'a']), { b: 0, a: 1 });
});

console.log(`SUMMARY readlater-logic pass=${n}`);
