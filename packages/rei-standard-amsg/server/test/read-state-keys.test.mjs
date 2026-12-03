/**
 * hook 的 readState(namespace, { keys })：一次读多个 key。
 *
 * 要钉住的是查询次数：Cloudflare 免费套餐每次 Worker 调用最多 50 次 D1 查询，
 * 一次 batch() 只算一次。逐个 { key } 读每个 key 要两次，读二十个大值就撞线；
 * keys 不管多少个都只能是常数次（根行一次、切片一次）。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createTestD1 } from './helpers/sqlite-d1.mjs';
import { createD1Adapter } from '../src/server/adapters/d1.js';
import { createStateAccessors } from '../src/server/lib/state-accessors.js';
import { deriveUserEncryptionKey } from '../src/server/lib/encryption.js';
import { chunkNamespaceFor, chunkKeyFor } from '../src/server/lib/state-chunks.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_KEY = 'a'.repeat(64);
const BIG = (tag) => tag.repeat(200 * 1024 + 1); // 刚过分块阈值 → 2 片

/**
 * 在测试 D1 外面记两样东西：每条语句的 SQL 与绑定参数（statements），以及
 * 「算一次 D1 查询」的调用次数（queries：batch() 一次算一次，batch 之外的
 * all / run / first 每次算一次）。
 */
function createCountingD1() {
  const d1 = createTestD1();
  const statements = [];
  const counter = { queries: 0 };
  let inBatch = false;
  const prepare = (sql) => {
    const inner = d1.prepare(sql);
    const count = (fn) => () => { if (!inBatch) counter.queries++; return fn(); };
    const wrapper = {
      bind(...args) { statements.push({ sql, args }); inner.bind(...args); return wrapper; },
      run: count(() => inner.run()),
      all: count(() => inner.all()),
      first: count(() => inner.first()),
    };
    return wrapper;
  };
  const batch = async (list) => {
    counter.queries++;
    inBatch = true;
    try { return await d1.batch(list); } finally { inBatch = false; }
  };
  return { db: { prepare, batch }, statements, counter, raw: d1._raw };
}

async function setup() {
  const spy = createCountingD1();
  const adapter = createD1Adapter(spy.db);
  await adapter.initSchema();
  const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
  const { readState, writeState } = createStateAccessors({ db: adapter, userId: USER, userKey });
  const reset = () => { spy.statements.length = 0; spy.counter.queries = 0; };
  return { spy, adapter, readState, writeState, reset };
}

const asMap = (entries) => Object.fromEntries(entries.map((e) => [e.key, e.value]));

describe('readState(namespace, { keys })', () => {
  test('单行值 + 分块值 + 不存在的混读：只回存在的，值已拼回；查询两次', async () => {
    const { readState, writeState, reset, spy } = await setup();
    await writeState('img', [
      { key: 'small', value: 'tiny' },
      { key: 'big1', value: BIG('a') },
      { key: 'big2', value: BIG('b') },
      { key: 'other', value: 'not asked' },
    ]);
    reset();
    const entries = await readState('img', { keys: ['big1', 'nope', 'small', 'big2', 'small'] });
    assert.deepEqual(asMap(entries), { big1: BIG('a'), big2: BIG('b'), small: 'tiny' });
    for (const e of entries) assert.equal(e.namespace, 'img');
    assert.equal(spy.counter.queries, 2, '根行一次 + 切片一次');
  });

  test('没有分块值时只查一次', async () => {
    const { readState, writeState, reset, spy } = await setup();
    await writeState('img', [{ key: 'a', value: '1' }, { key: 'b', value: '2' }]);
    reset();
    assert.deepEqual(asMap(await readState('img', { keys: ['a', 'b', 'c'] })), { a: '1', b: '2' });
    assert.equal(spy.counter.queries, 1);
  });

  test('切片不齐（缺一片 / 不同戳）的 key 不出现', async () => {
    const { readState, writeState, spy } = await setup();
    await writeState('img', [
      { key: 'ok', value: BIG('o') },
      { key: 'lost', value: BIG('l') },
      { key: 'skew', value: BIG('s') },
    ]);
    const chunkNs = chunkNamespaceFor('img');
    spy.raw.prepare('DELETE FROM client_state WHERE namespace = ? AND key = ?').run(chunkNs, chunkKeyFor('lost', 1));
    spy.raw.prepare('UPDATE client_state SET updated_at = 1 WHERE namespace = ? AND key = ?').run(chunkNs, chunkKeyFor('skew', 0));
    assert.deepEqual(Object.keys(asMap(await readState('img', { keys: ['ok', 'lost', 'skew'] }))), ['ok']);
  });

  test('查询次数不随 key 数增长；超过 100 个 key 也行；每条语句 ≤ 100 个绑定参数、没有 LIKE', async () => {
    const { readState, writeState, reset, spy } = await setup();
    const keys = Array.from({ length: 200 }, (_, i) => `k${String(i).padStart(3, '0')}`);
    await writeState('img', keys.slice(0, 150).map((key) => ({ key, value: `v-${key}` })));
    await writeState('img', [{ key: 'k000', value: BIG('z') }, { key: 'k120', value: BIG('y') }]);

    reset();
    const few = await readState('img', { keys: ['k000', 'k001'] });
    assert.equal(few.length, 2);
    const fewQueries = spy.counter.queries;

    reset();
    const all = await readState('img', { keys });
    assert.equal(spy.counter.queries, fewQueries, '200 个 key 与 2 个 key 查询次数相同');
    assert.equal(spy.counter.queries, 2);
    assert.equal(all.length, 150);
    const map = asMap(all);
    assert.equal(map.k000, BIG('z'));
    assert.equal(map.k120, BIG('y'));
    assert.equal(map.k149, 'v-k149');
    assert.ok(spy.statements.length >= 3, '200 个 key 切成多条 IN');
    for (const { sql, args } of spy.statements) {
      assert.ok(args.length <= 100, `绑定参数 ${args.length} 个`);
      assert.doesNotMatch(sql, /\bLIKE\b|\bGLOB\b/i);
    }
  });

  test('参数校验：key 与 keys 同传、空数组、超过 200、非法 key 都抛 TypeError', async () => {
    const { readState } = await setup();
    const bad = [
      { key: 'a', keys: ['a'] },
      { keys: [] },
      { keys: 'a' },
      { keys: Array.from({ length: 201 }, (_, i) => `k${i}`) },
      { keys: ['ok', ''] },
      { keys: ['ok', 3] },
      { keys: ['bad\u001fkey'] },
      { keys: ['x'.repeat(257)] },
    ];
    for (const options of bad) await assert.rejects(readState('img', options), TypeError);
  });

  test('老适配器忽略 keys / keyPrefixes、整个命名空间读回来时结果仍正确', async () => {
    const { adapter, writeState } = await setup();
    await writeState('img', [{ key: 'a', value: '1' }, { key: 'b', value: BIG('b') }, { key: 'c', value: '3' }]);
    const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
    const legacy = createStateAccessors({
      db: { getClientState: (userId, namespace) => adapter.getClientState(userId, namespace) },
      userId: USER, userKey,
    });
    assert.deepEqual(asMap(await legacy.readState('img', { keys: ['b', 'c', 'zzz'] })), { b: BIG('b'), c: '3' });
  });
});
