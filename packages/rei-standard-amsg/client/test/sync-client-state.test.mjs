/** client_state「内容没变就不重传」：hashStateValue / syncClientState / classifyClientStateWrite。 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { classifyClientStateWrite, createLatestStateSync, hashStateValue } from '../src/index.js';
import { makeClient, readRequest, withFetch } from './helpers/fake-server.mjs';

const FEATURE = ['client-state-value-hash'];
const sha = (value) => createHash('sha256').update(value).digest('hex');
const big = (key, fill = key) => ({ namespace: 'ns', key, value: fill.repeat(5000), updatedAt: 100 });
const small = (key) => ({ namespace: 'ns', key, value: 'small', updatedAt: 100 });
const hashOnly = ({ value, ...rest }) => ({ ...rest, valueSha256: sha(value) });
const name = ({ namespace, key }) => ({ namespace, key });
const statuses = (entries, response) => classifyClientStateWrite(entries, response).map((o) => o.status);

/** 跑一次 syncClientState；`replies` 按趟给响应（函数或 data 对象），返回每趟发出去的 entries。 */
async function sync(entries, replies, { features = FEATURE, options } = {}) {
  const client = await makeClient({ serverFeatures: features });
  const trips = [];
  const run = withFetch(async (url, init) => {
    const reply = replies[trips.length];
    trips.push(readRequest({ init }).payload.entries);
    assert.ok(reply, `第 ${trips.length} 趟不该发生`);
    return typeof reply === 'function' ? reply() : Response.json({ success: true, data: reply });
  }, () => client.syncClientState(entries, options));
  const [outcome] = await Promise.allSettled([run]);
  return { client, trips, response: outcome.value, error: outcome.reason };
}

test('hashStateValue() 对已知向量给出标准 SHA-256', async () => {
  assert.equal(await hashStateValue(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(await hashStateValue('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const mixed = '你好，世界 🌏';
  assert.equal(await hashStateValue(mixed), sha(mixed));
});

test('服务端没有这个能力：只发一次普通 PUT', async () => {
  const entries = [big('a'), small('b')];
  const { trips, response } = await sync(entries, [{ upserted: 2, skipped: 0 }], { features: [] });
  assert.deepEqual(trips, [entries]);
  assert.deepEqual(response, { success: true, data: { upserted: 2, skipped: 0 } });
});

test('大条目只发哈希，小条目和删除原样；全部命中只有一趟', async () => {
  const entries = [{ ...big('a'), owner: { type: 'char', id: '1' } }, small('b'), { ...small('c'), value: null }];
  const data = { upserted: 2, skipped: 0, deleted: 1, unchanged: 1 };
  const { trips, response } = await sync(entries, [data]);
  assert.deepEqual(trips, [[hashOnly(entries[0]), entries[1], entries[2]]]);
  assert.deepEqual(response.data, data);
  assert.deepEqual(statuses(entries, response), ['applied', 'applied', 'applied']);
});

test('minHashBytes 按 UTF-8 字节数算，恰好等于就发哈希；没人达到就是一次普通 PUT', async () => {
  const entry = { ...small('a'), value: '中'.repeat(10) };
  const at = await sync([entry], [{ upserted: 1, skipped: 0, unchanged: 1 }], { options: { minHashBytes: 30 } });
  assert.deepEqual(at.trips, [[hashOnly(entry)]]);
  const below = await sync([entry], [{ upserted: 1, skipped: 0 }], { options: { minHashBytes: 31 } });
  assert.deepEqual(below.trips, [[entry]]);
});

test('valueRequired 的换成完整内容、整批再发一次，结果以最后一趟为准，evicted 相加', async () => {
  const entries = [big('hit'), { ...small('bad'), updatedAt: -1 }, big('old'), big('new'), big('huge'), big('late'), small('tiny')];
  const { trips, response } = await sync(entries, [
    {
      upserted: 2, skipped: 1, unchanged: 1, evicted: 1,
      skippedEntries: [name(entries[2])],
      rejected: [{ index: 1, ...name(entries[1]), code: 'INVALID_STATE_UPDATED_AT' }],
      valueRequired: [entries[3], entries[4], entries[5]].map(name),
    },
    {
      upserted: 3, skipped: 2, unchanged: 1, evicted: 2,
      skippedEntries: [name(entries[2]), name(entries[5])],
      rejected: [
        { index: 1, ...name(entries[1]), code: 'INVALID_STATE_UPDATED_AT' },
        { index: 4, ...name(entries[4]), code: 'STATE_VALUE_TOO_LARGE' },
      ],
    },
  ]);
  // 命中过的（和没被点名的）仍然只带哈希，跟着再发一次。
  assert.deepEqual(trips[1], [hashOnly(entries[0]), entries[1], hashOnly(entries[2]), ...entries.slice(3)]);
  assert.deepEqual(response, {
    success: true,
    data: {
      upserted: 3, skipped: 2, unchanged: 1, evicted: 3,
      skippedEntries: [name(entries[2]), name(entries[5])],
      rejected: [
        { index: 1, ...name(entries[1]), code: 'INVALID_STATE_UPDATED_AT' },
        { index: 4, ...name(entries[4]), code: 'STATE_VALUE_TOO_LARGE' },
      ],
    },
  });
  assert.deepEqual(statuses(entries, response),
    ['applied', 'rejected', 'conflict', 'applied', 'rejected', 'conflict', 'applied']);
});

test('老服务端逐条拒掉哈希条目：自动补发，结果里不留这些拒绝项，并忘掉过期的 features', async () => {
  const entries = [small('s'), big('a'), big('b')];
  const { client, trips, response } = await sync(entries, [
    { upserted: 1, skipped: 0, rejected: [1, 2].map((index) => ({ index, ...name(entries[index]), code: 'INVALID_STATE_VALUE' })) },
    { upserted: 3, skipped: 0 },
  ]);
  assert.deepEqual(trips[1], entries);
  assert.deepEqual(response, { success: true, data: { upserted: 3, skipped: 0 } });
  assert.deepEqual(statuses(entries, response), ['applied', 'applied', 'applied']);
  assert.equal(client.getKnownServerFeatures(), null);
});

test('哈希条目被 INVALID_STATE_VALUE_HASH 拒时同样补发；features 没过期，留着', async () => {
  const entries = [small('s'), big('a')];
  const { client, trips, response } = await sync(entries, [
    { upserted: 1, skipped: 0, rejected: [{ index: 1, ...name(entries[1]), code: 'INVALID_STATE_VALUE_HASH' }] },
    { upserted: 2, skipped: 0 },
  ]);
  assert.deepEqual(trips[1], entries);
  assert.deepEqual(response.data, { upserted: 2, skipped: 0 });
  assert.deepEqual(client.getKnownServerFeatures(), FEATURE);
});

test('只带哈希的条目保留其余字段', async () => {
  const extra = { version: 7, builtAt: 8, kind: 'k', owner: { type: 'char', id: '1' }, ownerGeneration: 2 };
  const { trips } = await sync([{ ...big('a'), ...extra }], [{ upserted: 1, skipped: 0, unchanged: 1 }]);
  assert.deepEqual(trips[0], [{ ...hashOnly(big('a')), ...extra }]);
});

test('命中过的条目在补发那趟又对不上了（被别处改过或删掉）：再补一趟，不报成功了事', async () => {
  const entries = [big('a'), big('b')];
  const { trips, response } = await sync(entries, [
    { upserted: 1, skipped: 0, unchanged: 1, valueRequired: [name(entries[1])] },
    { upserted: 1, skipped: 0, valueRequired: [name(entries[0])] },
    { upserted: 2, skipped: 0 },
  ]);
  assert.deepEqual(trips, [entries.map(hashOnly), [hashOnly(entries[0]), entries[1]], entries]);
  assert.deepEqual(response.data, { upserted: 2, skipped: 0 });
  assert.deepEqual(statuses(entries, response), ['applied', 'applied']);
});

test('调用后立刻清空、改动原数组，不影响已经交出去的内容', async () => {
  for (const make of [() => [big('a'), big('b')], () => [small('a'), small('b')]]) {
    const entries = make();
    const client = await makeClient({ serverFeatures: FEATURE });
    const stored = [];
    await withFetch(async (url, init) => {
      const data = { upserted: 0, skipped: 0, valueRequired: [] };
      for (const entry of readRequest({ init }).payload.entries) {
        if (entry.value === undefined) data.valueRequired.push(name(entry));
        else { stored.push(entry); data.upserted++; }
      }
      return Response.json({ success: true, data });
    }, () => {
      const pending = client.syncClientState(entries);
      entries[0].value = 'changed';
      entries.length = 0;
      return pending;
    });
    assert.deepEqual(stored, make());
  }
});

test('shouldHash：没选中的大条目第一趟就发完整内容；要补发时只带哈希，不传第二遍', async () => {
  const entries = [big('hot'), big('cold'), small('tiny'), { ...big('gone'), value: null }];
  const seen = [];
  const options = { shouldHash: (entry) => { seen.push(entry.key); return entry.key === 'cold'; } };
  const hit = await sync(entries, [{ upserted: 3, skipped: 0, deleted: 1, unchanged: 1 }], { options });
  assert.deepEqual(hit.trips, [[entries[0], hashOnly(entries[1]), entries[2], entries[3]]]);
  assert.deepEqual(seen, ['hot', 'cold'], '只问够大的条目');

  const miss = await sync(entries, [
    { upserted: 2, skipped: 0, deleted: 1, valueRequired: [name(entries[1])] },
    { upserted: 3, skipped: 0, deleted: 1, unchanged: 1 },
  ], { options });
  assert.deepEqual(miss.trips[1], [hashOnly(entries[0]), ...entries.slice(1)]);
  assert.deepEqual(statuses(entries, miss.response), Array(4).fill('applied'));

  const none = await sync(entries, [{ upserted: 3, skipped: 0, deleted: 1 }], { options: { shouldHash: () => false } });
  assert.deepEqual(none.trips, [entries]);
});

test('shouldHash：第一趟被拒的、以及服务端不认哈希时，补发仍然带完整内容', async () => {
  const entries = [big('hot'), big('cold')];
  const options = { shouldHash: (entry) => entry.key === 'cold' };
  const tooLarge = { index: 0, ...name(entries[0]), code: 'STATE_VALUE_TOO_LARGE' };
  const rejected = await sync(entries, [
    { upserted: 0, skipped: 0, valueRequired: [name(entries[1])], rejected: [tooLarge] },
    { upserted: 1, skipped: 0, rejected: [tooLarge] },
  ], { options });
  assert.deepEqual(rejected.trips[1], entries);
  assert.deepEqual(statuses(entries, rejected.response), ['rejected', 'applied']);

  const old = await sync(entries, [
    { upserted: 1, skipped: 0, rejected: [{ index: 1, ...name(entries[1]), code: 'INVALID_STATE_VALUE' }] },
    { upserted: 2, skipped: 0 },
  ], { options });
  assert.deepEqual(old.trips[1], entries);
});

test('同一批里有重名条目：对不回是哪一条，整批按普通 PUT 发', async () => {
  const entries = [big('a'), { ...big('a', 'b'), updatedAt: 101 }];
  const { trips } = await sync(entries, [{ upserted: 2, skipped: 0 }]);
  assert.deepEqual(trips, [entries]);
});

test('第一趟失败原样返回；第二趟失败：信封带上第一趟的 data，抛错原样抛', async () => {
  const entries = [big('a'), small('b')];
  const failure = { success: false, error: { code: 'STATE_WRITE_FAILED', message: 'x' } };
  const fail = () => Response.json(failure, { status: 500 });
  assert.deepEqual((await sync(entries, [fail])).response, failure);

  const firstData = { upserted: 1, skipped: 0, valueRequired: [name(entries[0])] };
  const second = await sync(entries, [firstData, fail]);
  assert.deepEqual(second.response, { ...failure, data: firstData });
  assert.deepEqual(statuses(entries, second.response), ['failed', 'failed']);

  const thrown = await sync(entries, [firstData, () => { throw new TypeError('offline'); }]);
  assert.match(thrown.error.message, /offline/);
});

test('能当 createLatestStateSync 的 send 用', async () => {
  const client = await makeClient({ serverFeatures: FEATURE });
  const stored = new Map();
  const queue = createLatestStateSync({ send: (entries) => client.syncClientState(entries) });
  let trips = 0;
  await withFetch(async (url, init) => {
    trips++;
    const data = { upserted: 0, skipped: 0, unchanged: 0, valueRequired: [] };
    for (const entry of readRequest({ init }).payload.entries) {
      if (entry.value !== undefined) stored.set(entry.key, sha(entry.value));
      else if (stored.get(entry.key) === entry.valueSha256) data.unchanged++;
      else { data.valueRequired.push(name(entry)); continue; }
      data.upserted++;
    }
    return Response.json({ success: true, data });
  }, async () => {
    const first = await queue.enqueue([big('a'), big('b'), small('c')]);
    assert.deepEqual(first.pending, []);
    assert.equal(trips, 2);
    const again = await queue.enqueue([{ ...big('a'), updatedAt: 200 }, { ...big('b'), updatedAt: 200 }]);
    assert.deepEqual(again.outcomes.map((o) => o.status), ['applied', 'applied']);
    assert.equal(trips, 3, '内容没变只要一趟');
  });
});

test('classifyClientStateWrite：点名要 value 的是 value-required，计数对不上时不给 applied', () => {
  const entries = [hashOnly(big('hit')), hashOnly(big('miss')), small('s'), small('old')];
  const data = {
    upserted: 2, skipped: 1, unchanged: 1,
    skippedEntries: [name(entries[3])], valueRequired: [name(entries[1])],
  };
  assert.deepEqual(statuses(entries, { success: true, data }), ['applied', 'value-required', 'applied', 'conflict']);
  assert.deepEqual(statuses(entries, { success: true, data: { ...data, upserted: 1 } }),
    ['unknown', 'value-required', 'unknown', 'conflict']);
  assert.deepEqual(statuses([small('a'), small('b')], { success: true, data: { upserted: 2, skipped: 0 } }), ['applied', 'applied']);
});
