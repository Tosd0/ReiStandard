/**
 * PUT /client-state 的「只带 valueSha256」条目：内容没变就只推进时间戳，不重传 value。
 *
 * 要钉住的几件事：
 *   - 命中只改 updated_at（根行和切片一起），value 密文一个字节都不动；
 *   - 拿不准的一律 valueRequired 且库没被动过，绝不把读不出来 / 不一样的内容报成「没变」；
 *   - last-write-wins、归属守卫、TTL、配额都按一次普通写入算；
 *   - 表没补 value_hash 列、适配器不支持时，别的读写照常。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestD1, createSpyD1 } from './helpers/sqlite-d1.mjs';
import { createD1Adapter } from '../src/server/adapters/d1.js';
import { createSingleUserCloudflareWorker } from '../src/server/cloudflare/single-user-worker.js';
import { deriveUserEncryptionKey, encryptPayload, decryptPayload, encryptForStorage, decryptFromStorage } from '../src/server/lib/encryption.js';
import { storedStateBytes, writeClientStateEntries } from '../src/server/lib/client-state-store.js';
import { createStateAccessors } from '../src/server/lib/state-accessors.js';
import { chunkNamespaceFor } from '../src/server/lib/state-chunks.js';
import { createCloudGuardedAdapter } from '../src/server/lib/cloud-data-guard.js';
import { getSchemaVersion, ensureSchema } from '../src/server/lib/schema-version.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_KEY = 'a'.repeat(64);
const HEADERS = { 'X-User-Id': USER, 'X-Payload-Encrypted': 'true', 'X-Encryption-Version': '1' };
const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const SMALL = '小值 🎐';
const BIG = '大'.repeat(150_000); // 450KB，3 片
const full = (key, value, updatedAt, extra = {}) => ({ namespace: 'n', key, value, updatedAt, ...extra });
const hashed = (key, value, updatedAt, extra = {}) => ({ namespace: 'n', key, valueSha256: sha(value), updatedAt, ...extra });
const named = (...keys) => keys.map((key) => ({ namespace: 'n', key }));

async function setup({ config = {}, init = true, wrapDb = (db) => db, d1 = createTestD1() } = {}) {
  const env = { DB: d1 };
  const worker = createSingleUserCloudflareWorker(() => ({
    db: wrapDb(createD1Adapter(d1)), masterKey: MASTER_KEY,
    vapid: { email: 'mailto:x@example.com', publicKey: 'pub', privateKey: 'priv' },
    webpush: { async sendNotification() {} },
    ...config,
  }));
  const call = async (method, path, payload) => {
    const res = await worker.fetch(new Request(`https://w.dev${path}`, {
      method, headers: HEADERS,
      ...(payload ? { body: JSON.stringify(await encryptPayload(payload, userKey)) } : {}),
    }), env);
    return { status: res.status, body: await res.json() };
  };
  if (init) assert.equal((await call('POST', '/init-tenant')).status, 200);
  const put = async (...entries) => {
    const { status, body } = await call('PUT', '/client-state', { entries });
    assert.equal(status, 200, JSON.stringify(body));
    const d = body.data;
    assert.equal(
      d.upserted + d.skipped + (d.deleted || 0) + (d.unknown || 0) + (d.valueRequired?.length || 0) + (d.rejected?.length || 0),
      entries.length, '计数关系'
    );
    return d;
  };
  const read = async () => Object.fromEntries(
    (await decryptPayload((await call('GET', '/client-state?namespace=n')).body.data, userKey)).entries.map((e) => [e.key, e.value])
  );
  const rows = () => d1._raw.prepare('SELECT * FROM client_state ORDER BY namespace, key').all();
  return { d1, worker, env, call, put, read, rows };
}

/** 发一批哈希条目，断言全部要求补发、库里一个字节没动。 */
async function assertValueRequired(ctx, ...entries) {
  const before = ctx.rows();
  assert.deepEqual(await ctx.put(...entries), {
    upserted: 0, skipped: 0, valueRequired: entries.map(({ namespace, key }) => ({ namespace, key })),
  });
  assert.deepEqual(ctx.rows(), before);
}

describe('命中', () => {
  for (const [name, value, rowCount] of [['单行值', SMALL, 1], ['分块大值', BIG, 4]]) {
    test(`${name}：只推进 updated_at，密文不动，读得出原值`, async () => {
      const ctx = await setup();
      assert.deepEqual(await ctx.put(full('k', value, 1000)), { upserted: 1, skipped: 0 });
      const before = ctx.rows();
      assert.equal(before.length, rowCount);

      assert.deepEqual(await ctx.put(hashed('k', value, 2000)), { upserted: 1, skipped: 0, unchanged: 1 });
      assert.deepEqual(ctx.rows(), before.map((row) => ({ ...row, updated_at: 2000 })));
      assert.deepEqual(await ctx.read(), { k: value });

      // 推进之后标签还在，接着还能命中；时间戳没变的重发也算命中。
      assert.equal((await ctx.put(hashed('k', value, 2000))).unchanged, 1);
      assert.equal((await ctx.put(hashed('k', value, 3000))).unchanged, 1);
      assert.deepEqual(await ctx.read(), { k: value });
    });
  }

  test('库里存的不是裸哈希，切片行没有标签', async () => {
    const ctx = await setup();
    await ctx.put(full('a', SMALL, 1000), full('b', SMALL, 1000), full('big', BIG, 1000));
    const rows = ctx.rows();
    const tags = rows.filter((row) => row.namespace === 'n').map((row) => row.value_hash);
    assert.equal(new Set(tags).size, 3, '同样的内容标签也不同');
    assert.ok(tags.every((tag) => /^[0-9a-f]{64}$/.test(tag) && tag !== sha(SMALL) && tag !== sha(BIG)));
    assert.ok(rows.filter((row) => row.namespace !== 'n').every((row) => row.value_hash === null));
  });

  test('ctx.writeState() 写的内容也带标签', async () => {
    const ctx = await setup();
    const { writeState } = createStateAccessors({ db: createD1Adapter(ctx.d1), userId: USER, userKey });
    await writeState('n', [{ key: 's', value: SMALL, updatedAt: 1000 }, { key: 'b', value: BIG, updatedAt: 1000 }]);
    assert.deepEqual(await ctx.put(hashed('s', SMALL, 2000), hashed('b', BIG, 2000)), { upserted: 2, skipped: 0, unchanged: 2 });
  });
});

describe('对不上：进 valueRequired，库不动', () => {
  test('key 不存在、内容不同（单行和分块）', async () => {
    const ctx = await setup();
    await ctx.put(full('a', SMALL, 1000), full('b', BIG, 1000));
    await assertValueRequired(ctx, hashed('ghost', SMALL, 2000), hashed('a', 'other', 2000), hashed('b', BIG + '!', 2000));
  });

  test('旧行没有标签', async () => {
    const ctx = await setup();
    ctx.d1._raw.prepare('INSERT INTO client_state (user_id, namespace, key, value, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(USER, 'n', 'old', await encryptForStorage(SMALL, userKey), 1000);
    await assertValueRequired(ctx, hashed('old', SMALL, 2000));
  });

  test('切片不齐、或与根行不同戳', async () => {
    const ctx = await setup();
    await ctx.put(full('a', BIG, 1000), full('b', BIG, 1000));
    const chunkNs = chunkNamespaceFor('n');
    ctx.d1._raw.prepare('DELETE FROM client_state WHERE namespace = ? AND key = ?').run(chunkNs, 'a\u001f2');
    ctx.d1._raw.prepare('UPDATE client_state SET updated_at = 999 WHERE namespace = ? AND key = ?').run(chunkNs, 'b\u001f1');
    await assertValueRequired(ctx, hashed('a', BIG, 2000), hashed('b', BIG, 2000));
  });

  test('换过主密钥之前写的行（已经解不开）', async () => {
    const ctx = await setup();
    const oldKey = await deriveUserEncryptionKey(USER, 'b'.repeat(64));
    await writeClientStateEntries({
      db: createD1Adapter(ctx.d1), userId: USER, userKey: oldKey, entries: [full('a', SMALL, 1000), full('b', BIG, 1000)],
    });
    await assertValueRequired(ctx, hashed('a', SMALL, 2000), hashed('b', BIG, 2000));
  });

  test('不认识 value_hash 的旧版本改写过 value，留着旧标签：旧内容、新内容的哈希都不算一致', async () => {
    const ctx = await setup();
    await ctx.put(full('a', SMALL, 1000), full('b', BIG, 1000));
    const oldUpsert = ctx.d1._raw.prepare(`INSERT INTO client_state (user_id, namespace, key, value, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id, namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
    oldUpsert.run(USER, 'n', 'a', await encryptForStorage('new', userKey), 1500);
    // 分块值被改写时根行 marker 一模一样，变的只有切片。
    const root = ctx.rows().find((row) => row.namespace === 'n' && row.key === 'b');
    oldUpsert.run(USER, 'n', 'b', root.value, 1500);
    for (const i of [0, 1, 2]) oldUpsert.run(USER, chunkNamespaceFor('n'), `b\u001f${i}`, await encryptForStorage('新', userKey), 1500);
    assert.ok(ctx.rows().filter((row) => row.namespace === 'n').every((row) => row.value_hash));

    await assertValueRequired(ctx, hashed('a', SMALL, 2000), hashed('b', BIG, 2000));
    await assertValueRequired(ctx, hashed('a', 'new', 2000), hashed('b', '新新新', 2000));
  });

  test('补发完整 value 之后就能命中', async () => {
    const ctx = await setup();
    await assertValueRequired(ctx, hashed('a', SMALL, 1000));
    await ctx.put(full('a', SMALL, 1000));
    assert.equal((await ctx.put(hashed('a', SMALL, 2000))).unchanged, 1);
  });

  test('同一批里同一个 key 出现两次：哈希条目要求补发，不会留下读不出来的值', async () => {
    const ctx = await setup();
    await ctx.put(full('b', BIG, 1000));
    const data = await ctx.put(hashed('b', BIG, 3000), full('b', 'mid', 2000));
    assert.deepEqual(data, { upserted: 1, skipped: 0, valueRequired: named('b') });
    assert.deepEqual(await ctx.read(), { b: 'mid' });
  });
});

describe('last-write-wins', () => {
  test('哈希条目比库里旧：skipped，不进 valueRequired，内容对不对得上都一样', async () => {
    const ctx = await setup();
    await ctx.put(full('a', SMALL, 5000), full('v', SMALL, 5000), full('b', BIG, 5000));
    const before = ctx.rows();
    assert.deepEqual(await ctx.put(hashed('a', SMALL, 4000), hashed('v', SMALL, 9000, { version: 4000 }), hashed('b', 'x', 4000)), {
      upserted: 0, skipped: 3, skippedEntries: named('a', 'v', 'b'),
    });
    assert.deepEqual(ctx.rows(), before);
  });

  test('库里那行「来自未来」：照常放行，时间戳拉回现实', async () => {
    const ctx = await setup();
    await ctx.put(full('a', SMALL, 1000), full('b', BIG, 1000));
    ctx.d1._raw.prepare('UPDATE client_state SET updated_at = ?').run(Date.now() + 86_400_000);
    assert.deepEqual(await ctx.put(hashed('a', SMALL, 2000), hashed('b', BIG, 2000)), { upserted: 2, skipped: 0, unchanged: 2 });
    assert.ok(ctx.rows().every((row) => row.updated_at === 2000));
    assert.deepEqual(await ctx.read(), { a: SMALL, b: BIG });
  });
});

test('混合批次：普通写入、删除、命中、不命中、过旧、被拒各归各的', async () => {
  const ctx = await setup();
  await ctx.put(full('hit', BIG, 1000), full('miss', SMALL, 1000), full('gone', BIG, 1000), full('stale', SMALL, 9000));
  const missBefore = ctx.rows().find((row) => row.key === 'miss');
  const data = await ctx.put(
    full('new', 'fresh', 2000), hashed('hit', BIG, 2000), hashed('miss', 'changed', 2000),
    { ...full('gone', null, 2000) }, hashed('stale', SMALL, 2000), { ...hashed('bad', SMALL, 2000), valueSha256: 'nope' },
  );
  assert.equal(data.rejected.length, 1);
  assert.equal(data.rejected[0].code, 'INVALID_STATE_VALUE_HASH');
  delete data.rejected;
  assert.deepEqual(data, {
    upserted: 2, skipped: 1, deleted: 1, skippedEntries: named('stale'), unchanged: 1, valueRequired: named('miss'),
  });
  assert.deepEqual(await ctx.read(), { hit: BIG, miss: SMALL, new: 'fresh', stale: SMALL });
  assert.deepEqual(ctx.rows().find((row) => row.key === 'miss'), missBefore);
});

describe('比对之后、写入之前那一行变了 → valueRequired', () => {
  /** 在最后一次 getClientStateStamps 返回之后执行一段 SQL。 */
  const racing = (race) => (db) => {
    const stamps = db.getClientStateStamps.bind(db);
    db.getClientStateStamps = async (userId, namespace, selector) => {
      const result = await stamps(userId, namespace, selector);
      await race(namespace);
      return result;
    };
    return db;
  };

  test('被改写、被删除：单行和分块值都不生效，别人的写入原样留着', async () => {
    const d1 = createTestD1();
    const ctx = await setup({ d1 });
    await ctx.put(full('a', SMALL, 1000), full('b', BIG, 1000), full('c', SMALL, 1000), full('ok', SMALL, 1000));
    let fired = false;
    const raced = await setup({
      d1, init: false,
      wrapDb: racing(async (namespace) => {
        if (fired || namespace === 'n') return; // 等切片也查完
        fired = true;
        await writeClientStateEntries({
          db: createD1Adapter(d1), userId: USER, userKey, entries: [full('a', 'theirs', 1000), full('b', BIG + '~', 1000), full('c', null, 1000)],
        });
      }),
    });
    const data = await raced.put(...['a', 'c', 'ok'].map((key) => hashed(key, SMALL, 2000)), hashed('b', BIG, 2000));
    assert.ok(fired);
    assert.deepEqual(data, { upserted: 1, skipped: 0, unchanged: 1, valueRequired: named('a', 'c', 'b') });
    assert.deepEqual(await ctx.read(), { a: 'theirs', b: BIG + '~', ok: SMALL });
  });

  test('切片被清理删掉一部分、根行还在：不报「没变」，剩下的行一个都不动，之后照样写得进去', async () => {
    const d1 = createTestD1();
    const ctx = await setup({ d1 });
    await ctx.put(full('b', BIG, 1000));
    const before = ctx.rows();
    const raced = await setup({
      d1, init: false,
      wrapDb: racing(async (namespace) => {
        if (namespace !== 'n') d1._raw.prepare('DELETE FROM client_state WHERE key = ?').run('b\u001f1');
      }),
    });
    assert.deepEqual((await raced.put(hashed('b', BIG, 2000))).valueRequired, named('b'));
    assert.deepEqual(ctx.rows(), before.filter((row) => row.key !== 'b\u001f1'));

    // 另一个写入方的时间戳比那次哈希条目旧：要是剩下的切片被推到了 2000，它们清不掉
    // 也盖不掉，这次写入会报成功却读不出来。
    assert.equal((await ctx.put(full('b', BIG + '~', 1500))).upserted, 1);
    assert.deepEqual(await ctx.read(), { b: BIG + '~' });
  });
});

describe('归属守卫', () => {
  const owner = { type: 'character', id: 'one' };
  const storedMeta = async (d1, key) => JSON.parse(await decryptFromStorage(
    d1._raw.prepare('SELECT encrypted_value FROM cloud_resource_metadata WHERE resource_key = ?').get(JSON.stringify(['state', 'n', key])).encrypted_value, userKey
  ));

  test('命中不调 resolveOwner，已存的归属和分类都不丢', async () => {
    const seen = [];
    const ctx = await setup({ config: { cloudData: { resolveOwner: (input) => {
      seen.push(input.key);
      return input.key === 'shared' ? { owner: null, kind: 'global' } : { owner, kind: 'pack' };
    } } } });
    await ctx.put(full('a', SMALL, 1000), full('b', BIG, 1000), full('shared', SMALL, 1000));
    seen.length = 0;
    assert.equal((await ctx.put(hashed('a', SMALL, 2000), hashed('b', BIG, 2000), hashed('shared', SMALL, 2000))).unchanged, 3);
    assert.deepEqual(seen, []);
    assert.deepEqual(await storedMeta(ctx.d1, 'a'), { owner, kind: 'pack', generation: 0 });
    assert.deepEqual(await storedMeta(ctx.d1, 'b'), { owner, kind: 'pack', generation: 0 });
    assert.deepEqual(await storedMeta(ctx.d1, 'shared'), { owner: null, kind: 'global', generation: 0 });
  });

  test('归属已停用、或想换归属：与发普通条目得到同样的拒绝，库不动', async () => {
    const ctx = await setup();
    const adapter = createD1Adapter(ctx.d1);
    await ctx.put(full('a', SMALL, 1000, { owner }), full('b', BIG, 1000, { owner }));
    const before = ctx.rows();
    const attempt = (make, value, extra) => ctx.call('PUT', '/client-state', { entries: [make('a', value, 2000, extra)] });

    const other = { owner: { type: 'character', id: 'two' } };
    const moved = await attempt(hashed, SMALL, other);
    assert.equal(moved.body.error.code, 'CLOUD_OWNER_IMMUTABLE');
    assert.deepEqual(moved, await attempt(full, SMALL, other));

    await adapter.setCloudOwnerActive(USER, owner, false);
    for (const extra of [{}, { owner }]) {
      const denied = await attempt(hashed, SMALL, extra);
      assert.equal(denied.status, 409);
      assert.equal(denied.body.error.code, 'CLOUD_OWNER_RETIRED');
      assert.deepEqual(denied, await attempt(full, SMALL, extra));
    }
    assert.deepEqual(ctx.rows(), before);

    // 恢复后代次变了：带对代次的哈希条目才放行。
    const { generation } = await adapter.setCloudOwnerActive(USER, owner, true);
    assert.equal((await ctx.put(hashed('a', SMALL, 2000, { ownerGeneration: generation }))).unchanged, 1);
    assert.deepEqual((await storedMeta(ctx.d1, 'a')).owner, owner);
  });

  test('任务 payload 里有叫 keepValue 的字段，绕不过宿主的归属判定', async () => {
    const ctx = await setup();
    const adapter = createD1Adapter(ctx.d1);
    const guarded = createCloudGuardedAdapter(adapter, { masterKey: MASTER_KEY, resolveOwner: () => ({ owner, kind: 'x' }) });
    await guarded.createTask({
      user_id: USER, uuid: 't', message_type: 'fixed', next_send_at: '2030-01-01',
      encrypted_payload: await encryptForStorage(JSON.stringify({ keepValue: true }), userKey),
    });
    const payload = JSON.parse(await decryptFromStorage((await adapter.getTaskByUuid('t', USER)).encrypted_payload, userKey));
    assert.deepEqual(payload.__cloudOwnerGuard.owner, owner);
  });

  test('同一个 key 又有哈希条目又有普通条目：普通那条照常经过 resolveOwner', async () => {
    const ctx = await setup({ config: { cloudData: { resolveOwner: () => ({ owner, kind: 'pack' }) } } });
    await ctx.put(full('a', SMALL, 1000));
    ctx.d1._raw.exec('DELETE FROM cloud_resource_metadata'); // 云端管理上线之前写的行没有归属记录
    const data = await ctx.put(hashed('a', SMALL, 1500), full('a', 'mid', 2000));
    assert.deepEqual(data, { upserted: 1, skipped: 0, valueRequired: named('a') });
    assert.deepEqual((await storedMeta(ctx.d1, 'a')).owner, owner);
  });
});

test('TTL：命中续过的条目不会被按旧时间戳清走', async () => {
  const ctx = await setup();
  await ctx.put(full('a', SMALL, 1000), full('b', BIG, 1000), full('old', SMALL, 1000));
  await ctx.put(hashed('a', SMALL, 5000), hashed('b', BIG, 5000));
  await createD1Adapter(ctx.d1).cleanupClientState(['n', chunkNamespaceFor('n')].map((namespace) => ({ namespace, updatedBefore: 3000 })));
  assert.deepEqual(await ctx.read(), { a: SMALL, b: BIG });
});

test('配额：命中的 key 不被这次淘汰，占的字节也算进「这批自己就超限」', async () => {
  const value = 'v'.repeat(100); // 落库 266 字节
  const ctx = await setup({ config: { clientStateQuota: { n: { maxStoredBytes: 2 * 266 } } } });
  await ctx.put(full('a', value, 1000), full('b', value, 2000));
  // a 命中但时间戳仍是最旧的，淘汰轮到 b。
  assert.deepEqual(await ctx.put(hashed('a', value, 1000), full('c', value, 3000)), { upserted: 2, skipped: 0, evicted: 1, unchanged: 1 });
  assert.deepEqual(Object.keys(await ctx.read()), ['a', 'c']);
  const data = await ctx.put(hashed('a', value, 4000), hashed('c', value, 4000), full('d', value, 4000));
  // 三条都受保护，写进去就没有东西可淘汰：整组拒掉，库里一行不动。
  assert.deepEqual(data.rejected.map((r) => [r.index, r.code, r.storedBytes]), [0, 1, 2].map((i) => [i, 'STATE_QUOTA_EXCEEDED', 3 * 266]));
  assert.equal(data.upserted, 0);
  assert.deepEqual(Object.keys(await ctx.read()), ['a', 'c']);
  // 没命中的不写库，不占额度；删除照常。
  assert.deepEqual(await ctx.put(hashed('a', value, 5000), hashed('c', '改过的', 5000), full('e', value, 5000), full('gone', null, 5000)), {
    upserted: 2, skipped: 0, deleted: 1, evicted: 1, unchanged: 1, valueRequired: named('c'),
  });
  assert.deepEqual(Object.keys(await ctx.read()), ['a', 'e']);
});

test('配额：分块存的大值命中时，按根行加切片的实际占用算', async () => {
  const stored = storedStateBytes(BIG);
  const ctx = await setup({ config: { clientStateQuota: { n: { maxStoredBytes: stored + 100 } } } });
  await ctx.put(full('big', BIG, 1000));
  const data = await ctx.put(hashed('big', BIG, 2000), full('s', 'v'.repeat(100), 2000));
  assert.deepEqual(data.rejected.map((r) => [r.key, r.storedBytes]), [['big', stored + 266], ['s', stored + 266]]);
  assert.deepEqual(await ctx.read(), { big: BIG });
});

test('校验：格式不对逐条拒；value 与 valueSha256 都给按普通写入；两个都没有照旧', async () => {
  const ctx = await setup();
  const bad = [sha(SMALL).toUpperCase(), sha(SMALL).slice(1), '', 'g'.repeat(64)]
    .map((valueSha256, i) => ({ namespace: 'n', key: `k${i}`, valueSha256, updatedAt: 1000 }));
  assert.deepEqual((await ctx.put(...bad)).rejected.map((r) => [r.index, r.code]), bad.map((_, i) => [i, 'INVALID_STATE_VALUE_HASH']));
  const none = await ctx.put({ namespace: 'n', key: 'x', updatedAt: 1000 }, { namespace: 'n', key: 'y', valueSha256: 1, updatedAt: 1000 }, { ...hashed('z', SMALL, 1000), value: 1 });
  assert.deepEqual(none.rejected.map((r) => r.code), Array(3).fill('INVALID_STATE_VALUE'));
  assert.deepEqual(await ctx.put({ ...full('a', SMALL, 1000), valueSha256: 'garbage' }), { upserted: 1, skipped: 0 });
  assert.deepEqual(await ctx.put({ ...full('a', null, 2000), valueSha256: sha(SMALL) }), { upserted: 0, skipped: 0, deleted: 1 });
});

test('表没补 value_hash 列：别的读写照常，哈希条目要求补发；ensureSchema 之后可用', async () => {
  const d1 = createTestD1();
  const OLD_DDL = `CREATE TABLE client_state (user_id TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL,
    value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, namespace, key))`;
  const ctx = await setup({ d1 });
  d1._raw.exec(`DROP TABLE client_state; ${OLD_DDL}`);

  assert.deepEqual(await ctx.put(full('a', SMALL, 1000), full('b', BIG, 1000)), { upserted: 2, skipped: 0 });
  assert.deepEqual(await ctx.put(full('a', null, 2000), full('c', SMALL, 2000), hashed('b', BIG, 2000)), {
    upserted: 1, skipped: 0, deleted: 1, valueRequired: named('b'),
  });
  const presence = await ctx.call('POST', '/client-state/presence', { namespace: 'n', keys: ['b', 'ghost'], touchOlderThanMs: 1 });
  assert.deepEqual([presence.body.data.present.map((p) => p.key), presence.body.data.missing], [['b'], ['ghost']]);

  const adapter = createD1Adapter(d1);
  const { writeState, readState } = createStateAccessors({ db: adapter, userId: USER, userKey });
  assert.equal((await writeState('n', [{ key: 'w', value: BIG }])).upserted, 1);
  assert.equal((await readState('n', { key: 'w' }))[0].value, BIG);
  assert.deepEqual(await ctx.read(), { b: BIG, c: SMALL, w: BIG });

  const state = await getSchemaVersion(adapter);
  assert.deepEqual([state.ok, state.missing.filter((m) => m.startsWith('column:'))], [false, ['column:client_state.value_hash']]);
  assert.equal((await ensureSchema(adapter)).ok, true);
  // 同一个适配器实例也恢复过来：写入带标签，哈希能命中。
  await writeState('n', [{ key: 'w', value: BIG, updatedAt: Date.now() }]);
  assert.equal((await ctx.put(hashed('w', BIG, Date.now()))).unchanged, 1);
});

test('列是别的进程补上的：已经退回旧语句的适配器在下一次哈希查询时自己恢复', async () => {
  const d1 = createTestD1();
  const adapter = createD1Adapter(d1);
  await adapter.initSchema();
  d1._raw.exec('ALTER TABLE client_state DROP COLUMN value_hash');
  const write = (...entries) => writeClientStateEntries({ db: adapter, userId: USER, userKey, entries });
  await write(full('a', SMALL, 1000));
  d1._raw.exec('ALTER TABLE client_state ADD COLUMN value_hash TEXT');
  assert.deepEqual((await write(hashed('a', SMALL, 2000))).valueRequired, named('a'));
  await write(full('a', SMALL, 2000));
  assert.equal((await write(hashed('a', SMALL, 3000))).unchanged, 1);
});

test('适配器没声明支持：哈希条目要求补发，不抛错，普通条目照写', async () => {
  const ctx = await setup({ wrapDb: (db) => { db.clientStateValueHash = undefined; return db; } });
  assert.deepEqual(await ctx.put(full('a', SMALL, 1000), hashed('b', SMALL, 1000)), { upserted: 1, skipped: 0, valueRequired: named('b') });
  assert.deepEqual(await ctx.put(hashed('a', SMALL, 2000)), { upserted: 0, skipped: 0, valueRequired: named('a') });
});

test('D1 平台限制：一批 200 条哈希，绑定参数 ≤ 100、不用 LIKE，比对时不取 value 本体', async () => {
  const spy = createSpyD1();
  const adapter = createD1Adapter(spy.db);
  await adapter.initSchema();
  const write = (entries) => writeClientStateEntries({ db: adapter, userId: USER, userKey, entries });
  const keys = Array.from({ length: 199 }, (_, i) => `k${i}`);
  await write([...keys.map((key) => full(key, SMALL, 1000)), full('big', BIG, 1000)]);
  spy.calls.length = 0;
  const result = await write([...keys.map((key) => hashed(key, SMALL, 2000)), hashed('big', BIG, 2000)]);
  assert.equal(result.unchanged, 200);
  for (const { sql, args } of spy.calls) {
    assert.ok(args.length <= 100, `绑定参数 ${args.length} 个`);
    assert.doesNotMatch(sql, /\bLIKE\b|\bGLOB\b/i);
    assert.doesNotMatch(sql.replace(/substr\(value, 1, \d+\) AS value_prefix/g, ''), /\bvalue\b/);
  }
});
