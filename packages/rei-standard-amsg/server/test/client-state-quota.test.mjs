/**
 * clientStateQuota：按命名空间限制 client_state 的存储字节，写完超限就淘汰最久没用的条目。
 *
 * 要钉住的几件事：
 *   - 不配配额，行为和以前一字不差（不多发查询、响应不带 evicted）；
 *   - 超限按根行 updated_at 从旧到新淘汰，presence 续期过的条目算「刚用过」；
 *   - 大值条目根行和切片行一起走，不留半截；查完用量后被改写的条目不删；
 *   - 这批自己写的 key 不淘汰；这批自己就超限的写入以 STATE_QUOTA_EXCEEDED 拒掉、不落库；
 *   - D1 平台限制：每次 PUT 多出的查询次数是常数，用量查询不取 value 本体，绑定参数 ≤ 100，不用 LIKE。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createTestD1 } from './helpers/sqlite-d1.mjs';
import { createD1Adapter } from '../src/server/adapters/d1.js';
import { createSingleUserCloudflareWorker } from '../src/server/cloudflare/single-user-worker.js';
import { deriveUserEncryptionKey, encryptPayload, decryptPayload } from '../src/server/lib/encryption.js';
import { chunkNamespaceFor, chunkKeyPrefixFor } from '../src/server/lib/state-chunks.js';
import { storedStateBytes, writeClientStateEntries } from '../src/server/lib/client-state-store.js';
import { createStateAccessors } from '../src/server/lib/state-accessors.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_KEY = 'a'.repeat(64);
const ENC_HEADERS = { 'X-User-Id': USER, 'X-Payload-Encrypted': 'true', 'X-Encryption-Version': '1' };
const SMALL = 'v'.repeat(100); // 落库 266 字节
const SMALL_STORED = 2 * 100 + 66;
const BIG = (n) => 'x'.repeat(200 * 1024 * n + 1); // n + 1 片

/** 记 SQL 与「算一次 D1 查询」的次数（batch() 一次算一次）。 */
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

async function encryptedBody(payload) {
  const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
  return JSON.stringify(await encryptPayload(payload, userKey));
}

async function setupWorker(clientStateQuota) {
  const d1 = createTestD1();
  const env = { DB: d1 };
  const worker = createSingleUserCloudflareWorker(() => ({
    db: createD1Adapter(d1),
    masterKey: MASTER_KEY,
    vapid: { email: 'mailto:x@example.com', publicKey: 'pub', privateKey: 'priv' },
    webpush: { async sendNotification() {} },
    ...(clientStateQuota ? { clientStateQuota } : {}),
  }));
  await worker.fetch(new Request('https://w.dev/init-tenant', { method: 'POST' }), env);
  const put = async (entries) => {
    const res = await worker.fetch(new Request('https://w.dev/client-state', {
      method: 'PUT', headers: ENC_HEADERS, body: await encryptedBody({ entries }),
    }), env);
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };
  const presence = async (payload) => {
    const res = await worker.fetch(new Request('https://w.dev/client-state/presence', {
      method: 'POST', headers: ENC_HEADERS, body: await encryptedBody(payload),
    }), env);
    return (await res.json()).data;
  };
  const keys = async (namespace) => {
    const res = await worker.fetch(new Request(`https://w.dev/client-state?namespace=${namespace}`, {
      method: 'GET', headers: { 'X-User-Id': USER },
    }), env);
    const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
    return (await decryptPayload((await res.json()).data, userKey)).entries.map((e) => e.key).sort();
  };
  const rawRows = (namespace) => d1._raw
    .prepare('SELECT key, updated_at, octet_length(value) AS bytes FROM client_state WHERE namespace = ? ORDER BY key')
    .all(namespace);
  return { d1, put, presence, keys, rawRows };
}

const small = (key, updatedAt, namespace = 'img') => ({ namespace, key, value: SMALL, updatedAt });

describe('clientStateQuota：没配就不生效', () => {
  test('不配配额：写多少留多少，响应不带 evicted，不发用量查询', async () => {
    const { put, keys, d1 } = await setupWorker();
    for (let i = 0; i < 5; i++) {
      const data = await put([small(`k${i}`, 1000 + i)]);
      assert.deepEqual(data, { upserted: 1, skipped: 0 });
    }
    assert.deepEqual(await keys('img'), ['k0', 'k1', 'k2', 'k3', 'k4']);
    assert.equal(d1._raw.prepare('SELECT COUNT(*) AS n FROM client_state').get().n, 5);
  });

  test('配了别的命名空间，这个命名空间不受影响', async () => {
    const { put, keys } = await setupWorker({ other: { maxStoredBytes: SMALL_STORED } });
    for (let i = 0; i < 4; i++) await put([small(`k${i}`, 1000 + i)]);
    assert.deepEqual(await keys('img'), ['k0', 'k1', 'k2', 'k3']);
  });

  test('配额不是正整数：当作不限量', async () => {
    const { put, keys } = await setupWorker({ img: { maxStoredBytes: 0 } });
    for (let i = 0; i < 3; i++) await put([small(`k${i}`, 1000 + i)]);
    assert.deepEqual(await keys('img'), ['k0', 'k1', 'k2']);
  });
});

describe('clientStateQuota：超限淘汰最久没用的', () => {
  test('按 updated_at 从旧到新淘汰，压到上限以内为止', async () => {
    const { put, keys } = await setupWorker({ img: { maxStoredBytes: 3 * SMALL_STORED } });
    await put([small('b', 2000), small('a', 1000), small('c', 3000)]);
    const data = await put([small('d', 4000)]);
    assert.deepEqual(data, { upserted: 1, skipped: 0, evicted: 1 });
    assert.deepEqual(await keys('img'), ['b', 'c', 'd']);

    // 一次写两条 → 淘汰最旧的两条；同戳按 key 定先后。
    await put([small('e', 5000), small('f', 5000)]);
    assert.deepEqual(await keys('img'), ['d', 'e', 'f']);
  });

  test('刚好等于上限不淘汰', async () => {
    const { put, keys } = await setupWorker({ img: { maxStoredBytes: 2 * SMALL_STORED } });
    await put([small('a', 1000)]);
    const data = await put([small('b', 2000)]);
    assert.equal(data.evicted, undefined);
    assert.deepEqual(await keys('img'), ['a', 'b']);
  });

  test('presence 续期过的条目算刚用过，淘汰轮到下一个', async () => {
    const { put, presence, keys } = await setupWorker({ img: { maxStoredBytes: 3 * SMALL_STORED } });
    await put([small('a', 1000), small('b', 2000), small('c', 3000)]);
    const touched = await presence({ namespace: 'img', keys: ['a'], touchOlderThanMs: 1 });
    assert.deepEqual(touched.missing, []);
    const data = await put([small('d', 4000)]);
    assert.equal(data.evicted, 1);
    assert.deepEqual(await keys('img'), ['a', 'c', 'd']);
  });

  test('这批自己写的 key 不淘汰，哪怕它的 updated_at 最旧', async () => {
    const { put, keys } = await setupWorker({ img: { maxStoredBytes: 2 * SMALL_STORED } });
    await put([small('a', 5000), small('b', 6000)]);
    const data = await put([small('old1', 1), small('old2', 2)]);
    assert.equal(data.evicted, 2);
    assert.deepEqual(await keys('img'), ['old1', 'old2']);
  });

  test('同批删除腾出的地方算数；别的命名空间不受牵连', async () => {
    const { put, keys } = await setupWorker({ img: { maxStoredBytes: 2 * SMALL_STORED } });
    await put([small('a', 1000), small('b', 2000), small('x', 1, 'notes'), small('y', 2, 'notes')]);
    const data = await put([{ namespace: 'img', key: 'a', value: null, updatedAt: 3000 }, small('c', 3000)]);
    assert.equal(data.evicted, undefined);
    assert.deepEqual(await keys('img'), ['b', 'c']);
    assert.deepEqual(await keys('notes'), ['x', 'y']);
  });
});

describe('clientStateQuota：大值条目整条走', () => {
  test('根行和全部切片行一起淘汰（4 片）', async () => {
    const bigValue = BIG(3);
    const quota = storedStateBytes(bigValue) + SMALL_STORED;
    const { put, keys, rawRows } = await setupWorker({ img: { maxStoredBytes: quota } });
    await put([{ namespace: 'img', key: 'big', value: bigValue, updatedAt: 1000 }, small('a', 2000)]);
    assert.equal(rawRows(chunkNamespaceFor('img')).length, 4);

    const data = await put([small('b', 3000)]);
    assert.equal(data.evicted, 1);
    assert.deepEqual(await keys('img'), ['a', 'b']);
    assert.deepEqual(rawRows(chunkNamespaceFor('img')), []);
    assert.deepEqual(rawRows('img').map((r) => r.key), ['a', 'b']);
  });

  test('查完用量后条目被改写过：根行和切片都不删', async () => {
    const d1 = createTestD1();
    const adapter = createD1Adapter(d1);
    await adapter.initSchema();
    const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
    await writeClientStateEntries({
      db: adapter, userId: USER, userKey,
      entries: [{ namespace: 'img', key: 'big', value: BIG(1), updatedAt: 2000 }],
    });
    const victim = {
      namespace: 'img', key: 'big', updatedAt: 1000, // 用量查询时看到的旧戳
      chunkNamespace: chunkNamespaceFor('img'), chunkKeyPrefix: chunkKeyPrefixFor('big'),
    };
    assert.equal(await adapter.evictClientState(USER, [victim]), 0);
    const { readState } = createStateAccessors({ db: adapter, userId: USER, userKey });
    assert.deepEqual((await readState('img', { key: 'big' })).map((e) => e.value), [BIG(1)]);
  });

  test('storedStateBytes 与落库后 octet_length 的合计一致（单行、分块、多字节字符）', async () => {
    const { put, rawRows } = await setupWorker();
    const values = { s: SMALL, empty: '', zh: '中文🙂'.repeat(1000), big: BIG(2), bigzh: '中'.repeat(140000) };
    await put(Object.entries(values).map(([key, value]) => ({ namespace: 'n', key, value, updatedAt: 1000 })));
    const roots = Object.fromEntries(rawRows('n').map((r) => [r.key, r.bytes]));
    const chunks = rawRows(chunkNamespaceFor('n'));
    for (const [key, value] of Object.entries(values)) {
      const chunkBytes = chunks.filter((r) => r.key.startsWith(chunkKeyPrefixFor(key)))
        .reduce((n, r) => n + r.bytes, 0);
      assert.equal(storedStateBytes(value), roots[key] + chunkBytes, key);
    }
  });
});

describe('clientStateQuota：这批自己就超限', () => {
  test('整组拒掉（STATE_QUOTA_EXCEEDED），不落库，也不淘汰别人；别的命名空间照写', async () => {
    const { put, keys } = await setupWorker({ img: { maxStoredBytes: 2 * SMALL_STORED } });
    await put([small('keep', 1000)]);
    const data = await put([
      small('n1', 2000, 'notes'),
      small('x', 2000),
      small('y', 2000),
      small('z', 2000),
    ]);
    assert.equal(data.upserted, 1);
    assert.equal(data.evicted, undefined);
    assert.deepEqual(data.rejected.map((r) => [r.index, r.code, r.key]), [
      [1, 'STATE_QUOTA_EXCEEDED', 'x'], [2, 'STATE_QUOTA_EXCEEDED', 'y'], [3, 'STATE_QUOTA_EXCEEDED', 'z'],
    ]);
    assert.equal(data.rejected[0].storedBytes, 3 * SMALL_STORED);
    assert.equal(data.rejected[0].maxStoredBytes, 2 * SMALL_STORED);
    assert.deepEqual(await keys('img'), ['keep']);
    assert.deepEqual(await keys('notes'), ['n1']);
  });

  test('hook 的 writeState：同一道闸抛错，也同样淘汰', async () => {
    const d1 = createTestD1();
    const adapter = createD1Adapter(d1);
    await adapter.initSchema();
    const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
    const { writeState, readState } = createStateAccessors({
      db: adapter, userId: USER, userKey, clientStateQuota: { img: { maxStoredBytes: 2 * SMALL_STORED } },
    });
    await assert.rejects(
      writeState('img', [{ key: 'a', value: SMALL }, { key: 'b', value: SMALL }, { key: 'c', value: SMALL }]),
      (error) => error.code === 'STATE_QUOTA_EXCEEDED' && error.maxStoredBytes === 2 * SMALL_STORED,
    );
    assert.deepEqual(await readState('img'), []);

    await writeState('img', [{ key: 'a', value: SMALL, updatedAt: 1000 }, { key: 'b', value: SMALL, updatedAt: 2000 }]);
    const result = await writeState('img', [{ key: 'c', value: SMALL, updatedAt: 3000 }]);
    assert.equal(result.evicted, 1);
    assert.deepEqual((await readState('img')).map((e) => e.key).sort(), ['b', 'c']);
  });
});

describe('clientStateQuota：D1 平台限制', () => {
  async function storeSetup(quota) {
    const spy = createCountingD1();
    const adapter = createD1Adapter(spy.db);
    await adapter.initSchema();
    const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
    const write = (entries, limit = quota) => writeClientStateEntries({ db: adapter, userId: USER, userKey, entries, quota: limit });
    const reset = () => { spy.statements.length = 0; spy.counter.queries = 0; };
    return { spy, write, reset };
  }

  const fill = (n, prefix, at) => Array.from({ length: n }, (_, i) => small(`${prefix}${i}`, at + i));

  test('多出的查询次数是常数：淘汰 1 条和淘汰 150 条（含大值）一样多', async () => {
    const quota = { img: { maxStoredBytes: 200 * SMALL_STORED } };

    const baseline = await storeSetup();
    await baseline.write(fill(150, 'old', 1000));
    baseline.reset();
    await baseline.write(fill(150, 'new', 5000));
    const plainQueries = baseline.spy.counter.queries;

    const one = await storeSetup(quota);
    await one.write(fill(150, 'old', 1000));
    await one.write(fill(49, 'mid', 3000));
    one.reset();
    const r1 = await one.write([small('new0', 5000), small('new1', 5001)]);
    assert.equal(r1.evicted, 1);
    const oneQueries = one.spy.counter.queries;

    const many = await storeSetup(quota);
    // 不带配额写进去，等于配额是后来才配的：这时已经超限，下一批要淘汰大值 + 100 条。
    await many.write([{ namespace: 'img', key: 'big', value: BIG(2), updatedAt: 1 }, ...fill(150, 'old', 1000)], null);
    many.reset();
    const r2 = await many.write(fill(150, 'new', 5000));
    assert.equal(r2.evicted, 101);
    assert.equal(many.spy.counter.queries, plainQueries + 2, '用量一次 + 淘汰一次');
    assert.equal(oneQueries, many.spy.counter.queries);
  });

  test('用量查询不取 value 本体，只量长度；语句不用 LIKE，绑定参数不超过 100', async () => {
    const { spy, write, reset } = await storeSetup({ img: { maxStoredBytes: 2 * SMALL_STORED }, doc: { maxStoredBytes: 1 } });
    await write(fill(5, 'k', 1000));
    reset();
    await write([small('z', 9000), { namespace: 'doc', key: 'gone', value: null, updatedAt: 9000 }]);
    const usage = spy.statements.filter(({ sql }) => /octet_length/.test(sql));
    assert.equal(usage.length, 1, '只查有写入的受限命名空间');
    for (const { sql } of usage) {
      assert.doesNotMatch(sql.replace(/octet_length\(\w+\.value\)/g, ''), /\bvalue\b/);
      assert.doesNotMatch(sql, /\blength\(/);
    }
    for (const { sql, args } of spy.statements) {
      assert.doesNotMatch(sql, /\bLIKE\b|\bGLOB\b/i);
      assert.ok(args.length <= 100, `绑定参数 ${args.length} 个`);
    }
  });
});

test('淘汰失败不连累已经落库的写入', async () => {
  const d1 = createTestD1();
  const adapter = createD1Adapter(d1);
  await adapter.initSchema();
  adapter.getClientStateUsage = async () => { throw new Error('boom'); };
  const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
  const result = await writeClientStateEntries({
    db: adapter, userId: USER, userKey, quota: { img: { maxStoredBytes: 1000 } },
    entries: [small('a', 1000)],
  });
  assert.deepEqual(result, { upserted: 1, skipped: 0, deleted: 0, skippedEntries: [] });
});
