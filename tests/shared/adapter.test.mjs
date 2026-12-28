// 适配器契约单测（P2-4）：node --experimental-vm-modules tests/shared/adapter.test.mjs
import assert from 'node:assert/strict';
import { createMemoryAdapter, assertAdapter } from '../../shared/views/readlater/adapter.js';
import { filterItems, computeReorder, orderMap } from '../../shared/views/readlater/logic.js';

const tests = [];
const ok = (name, fn) => tests.push([name, fn]);

const seed = [
  { id: 'a', title: 'A', url: 'https://a', addedAt: 1, order: 10 },
  { id: 'b', title: 'B', url: 'https://b', addedAt: 2, order: 20 },
  { id: 'c', title: 'C', url: 'https://c', addedAt: 3, order: 30 },
];

ok('list 返回副本（改返回数组不污染内部）', async () => {
  const ad = createMemoryAdapter(seed);
  const l1 = await ad.list();
  l1[0].title = 'X';
  const l2 = await ad.list();
  assert.equal(l2[0].title, 'A');
});

ok('update 刷新 updatedAt', async () => {
  const ad = createMemoryAdapter(seed);
  const before = (await ad.list())[0].updatedAt || 0;
  await ad.update('a', { readAt: 123 });
  const after = (await ad.list())[0];
  assert.equal(after.readAt, 123);
  assert.ok((after.updatedAt || 0) >= before);
});

ok('remove 移除', async () => {
  const ad = createMemoryAdapter(seed);
  await ad.remove('b');
  assert.deepEqual((await ad.list()).map((x) => x.id), ['a', 'c']);
});

ok('batch order 连续编号', async () => {
  const ad = createMemoryAdapter(seed);
  const ids = computeReorder(['a', 'b', 'c'], 'a', 'c', true);
  await ad.batch({ ids, action: 'order', orders: orderMap(ids) });
  const byId = Object.fromEntries((await ad.list()).map((x) => [x.id, x.order]));
  assert.deepEqual(byId, { b: 0, c: 1, a: 2 });
});

ok('batch group / read / tags', async () => {
  const ad = createMemoryAdapter(seed);
  await ad.batch({ ids: ['a', 'b'], action: 'group', groupId: 'g1' });
  await ad.batch({ ids: ['a'], action: 'read', read: true });
  await ad.batch({ ids: ['b'], action: 'tags', tags: ['t1'] });
  const l = await ad.list();
  assert.equal(l[0].groupId, 'g1');
  assert.ok(l[0].readAt > 0);
  assert.deepEqual(l[1].tags, ['t1']);
});

ok('视图逻辑可直接跑在适配器之上', async () => {
  const ad = createMemoryAdapter(seed);
  const unread = filterItems(await ad.list(), { filter: 'unread' });
  assert.deepEqual(unread.map((x) => x.id), ['a', 'b', 'c']);
});

ok('assertAdapter 缺方法即抛', async () => {
  assert.throws(() => assertAdapter({ list: async () => [] }), /missing/);
});

let n = 0;
for (const [name, fn] of tests) { await fn(); n++; console.log('  ok', name); }
console.log(`SUMMARY rl-adapter pass=${n}`);
