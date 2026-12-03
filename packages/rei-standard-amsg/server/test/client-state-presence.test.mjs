/**
 * POST /client-state/presence：一批 key 在不在，可选顺手续期。
 *
 * 要钉住的几件事：
 *   - 「在」和读取同一把尺子：大值切片缺一片、或者跟根行不同戳，都算不在；
 *   - 续期只动够旧的，根行和切片一起改成同一个时刻（不同戳读取会判不存在），
 *     value 不动，之后 TTL 清理计划不再命中它；
 *   - key 多到超过 D1 单条语句 100 个绑定参数时照样查得出来。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createTestD1, createSpyD1 } from './helpers/sqlite-d1.mjs';
import { createD1Adapter } from '../src/server/adapters/d1.js';
import { createSingleUserCloudflareWorker } from '../src/server/cloudflare/single-user-worker.js';
import { deriveUserEncryptionKey, encryptPayload, decryptPayload } from '../src/server/lib/encryption.js';
import { chunkNamespaceFor, chunkKeyFor, chunkKeyPrefixFor } from '../src/server/lib/state-chunks.js';
import { planClientStateCleanup } from '../src/server/lib/client-state-store.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_KEY = 'a'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const ENC_HEADERS = { 'X-User-Id': USER, 'X-Payload-Encrypted': 'true', 'X-Encryption-Version': '1' };
const BIG = 'x'.repeat(200 * 1024 + 1); // 刚过分块阈值 → 2 片

function makeWorker(dbFactory = (env) => createD1Adapter(env.DB)) {
  return createSingleUserCloudflareWorker((env) => ({
    db: dbFactory(env),
    masterKey: MASTER_KEY,
    vapid: { email: 'mailto:x@example.com', publicKey: 'pub', privateKey: 'priv' },
    webpush: { async sendNotification() {} },
  }));
}

async function encryptedBody(payload) {
  const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
  return JSON.stringify(await encryptPayload(payload, userKey));
}

async function setup(dbFactory) {
  const d1 = createTestD1();
  const env = { DB: d1 };
  const worker = makeWorker(dbFactory);
  await worker.fetch(new Request('https://w.dev/init-tenant', { method: 'POST' }), env);
  const put = async (entries) => {
    const res = await worker.fetch(new Request('https://w.dev/client-state', {
      method: 'PUT', headers: ENC_HEADERS, body: await encryptedBody({ entries }),
    }), env);
    assert.equal(res.status, 200);
  };
  const presence = async (payload) => {
    const res = await worker.fetch(new Request('https://w.dev/client-state/presence', {
      method: 'POST', headers: ENC_HEADERS, body: await encryptedBody(payload),
    }), env);
    return { status: res.status, body: await res.json() };
  };
  const read = async (namespace) => {
    const res = await worker.fetch(new Request(`https://w.dev/client-state?namespace=${namespace}`, {
      method: 'GET', headers: { 'X-User-Id': USER },
    }), env);
    const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);
    return (await decryptPayload((await res.json()).data, userKey)).entries;
  };
  return { d1, env, worker, adapter: createD1Adapter(d1), put, presence, read };
}

describe('POST /client-state/presence：在不在', () => {
  test('单行值、分块值报 present，不存在的报 missing；重复 key 去重，按请求顺序回', async () => {
    const { put, presence } = await setup();
    await put([
      { namespace: 'img', key: 'small', value: 'tiny', updatedAt: 1000 },
      { namespace: 'img', key: 'big', value: BIG, updatedAt: 2000 },
    ]);
    const { status, body } = await presence({ namespace: 'img', keys: ['nope', 'big', 'small', 'big'] });
    assert.equal(status, 200);
    assert.deepEqual(body, {
      success: true,
      data: {
        present: [{ key: 'big', updatedAt: 2000 }, { key: 'small', updatedAt: 1000 }],
        missing: ['nope'],
      },
    });
  });

  test('切片缺一片、切片与根行不同戳 → missing（与读取的完整性判据一致）', async () => {
    const { d1, put, presence, read } = await setup();
    await put([
      { namespace: 'img', key: 'lost', value: BIG, updatedAt: 1000 },
      { namespace: 'img', key: 'skew', value: BIG, updatedAt: 1000 },
    ]);
    const chunkNs = chunkNamespaceFor('img');
    d1._raw.prepare('DELETE FROM client_state WHERE namespace = ? AND key = ?').run(chunkNs, chunkKeyFor('lost', 1));
    d1._raw.prepare('UPDATE client_state SET updated_at = 999 WHERE namespace = ? AND key = ?').run(chunkNs, chunkKeyFor('skew', 0));

    const { body } = await presence({ namespace: 'img', keys: ['lost', 'skew'] });
    assert.deepEqual(body.data, { present: [], missing: ['lost', 'skew'] });
    assert.deepEqual(await read('img'), [], 'GET 同样读不出这两个 key');
  });

  test('密文解不开的条目照样 present（不解密）', async () => {
    const { adapter, presence } = await setup();
    await adapter.upsertClientState(USER, [{ namespace: 'img', key: 'k', value: 'deadbeef:cafe:00', updatedAt: 1000 }]);
    const { body } = await presence({ namespace: 'img', keys: ['k'] });
    assert.deepEqual(body.data, { present: [{ key: 'k', updatedAt: 1000 }], missing: [] });
  });

  test('超过 100 个 key：每条语句不超过 100 个绑定参数，结果完整', async () => {
    const spy = createSpyD1();
    const { put, presence } = await setup(() => createD1Adapter(spy.db));
    const keys = Array.from({ length: 200 }, (_, i) => `k${String(i).padStart(3, '0')}`);
    await put(keys.filter((_, i) => i % 2 === 0).map((key) => ({ namespace: 'img', key, value: 'v', updatedAt: 1000 })));

    spy.calls.length = 0;
    const { body } = await presence({ namespace: 'img', keys });
    assert.equal(body.data.present.length, 100);
    assert.deepEqual(body.data.missing, keys.filter((_, i) => i % 2 === 1));
    assert.ok(spy.calls.length >= 3, '200 个 key 至少切成 3 条 IN');
    for (const call of spy.calls) assert.ok(call.args.length <= 100, `绑定参数 ${call.args.length} 个`);
    for (const call of spy.calls) assert.doesNotMatch(call.sql, /\bLIKE\b|\bGLOB\b/i);
  });
});

describe('POST /client-state/presence：touchOlderThanMs 续期', () => {
  test('只续够旧的；根行与切片同戳改成服务端当前时刻；value 不变；TTL 清理不再命中', async () => {
    const { adapter, put, presence, read } = await setup();
    const now = Date.now();
    const old = now - 10 * DAY;
    const fresh = now - 1000;
    await put([
      { namespace: 'img', key: 'old-small', value: 'tiny', updatedAt: old },
      { namespace: 'img', key: 'old-big', value: BIG, updatedAt: old },
      { namespace: 'img', key: 'fresh', value: 'f', updatedAt: fresh },
      { namespace: 'img', key: 'bystander', value: 'b', updatedAt: old }, // 没被问到，不续
    ]);

    const before = Date.now();
    const { status, body } = await presence({ namespace: 'img', keys: ['old-small', 'old-big', 'fresh'], touchOlderThanMs: DAY });
    const after = Date.now();
    assert.equal(status, 200);
    const byKey = Object.fromEntries(body.data.present.map((p) => [p.key, p.updatedAt]));
    assert.equal(byKey.fresh, fresh, '不够旧的不动');
    for (const key of ['old-small', 'old-big']) {
      assert.ok(byKey[key] >= before && byKey[key] <= after, `${key} 回的是续期后的新时间戳`);
    }
    assert.deepEqual(body.data.missing, []);

    // 库里：根行和全部切片行同戳。
    const roots = Object.fromEntries((await adapter.getClientState(USER, 'img')).map((r) => [r.key, r.updated_at]));
    assert.equal(roots['old-small'], byKey['old-small']);
    assert.equal(roots['old-big'], byKey['old-big']);
    assert.equal(roots.bystander, old);
    const chunks = await adapter.getClientState(USER, chunkNamespaceFor('img'), { keyPrefix: chunkKeyPrefixFor('old-big') });
    assert.equal(chunks.length, 2);
    for (const chunk of chunks) assert.equal(chunk.updated_at, byKey['old-big']);

    // 值原样读回。
    const entries = Object.fromEntries((await read('img')).map((e) => [e.key, e.value]));
    assert.equal(entries['old-small'], 'tiny');
    assert.equal(entries['old-big'], BIG);

    // 7 天 TTL：续过期的留下，没续的 bystander 被清。
    await adapter.cleanupClientState(planClientStateCleanup({ img: 7 }, Date.now()));
    assert.deepEqual((await adapter.getClientState(USER, 'img')).map((r) => r.key).sort(), ['fresh', 'old-big', 'old-small']);
    assert.equal((await adapter.getClientState(USER, chunkNamespaceFor('img'))).length, 2);
  });

  test('不带 touchOlderThanMs 是纯只读', async () => {
    const { adapter, put, presence } = await setup();
    const old = Date.now() - 10 * DAY;
    await put([{ namespace: 'img', key: 'k', value: 'v', updatedAt: old }]);
    const { body } = await presence({ namespace: 'img', keys: ['k'] });
    assert.deepEqual(body.data.present, [{ key: 'k', updatedAt: old }]);
    assert.equal((await adapter.getClientState(USER, 'img'))[0].updated_at, old);
  });

  test('适配器：时间戳已变的 target 不续；根行没改到就不碰切片', async () => {
    const adapter = createD1Adapter(createTestD1());
    await adapter.initSchema();
    const chunkNs = chunkNamespaceFor('img');
    await adapter.upsertClientState(USER, [
      { namespace: 'img', key: 'a', value: 'marker', updatedAt: 500 },
      { namespace: chunkNs, key: chunkKeyFor('a', 0), value: 'c0', updatedAt: 100 }, // 孤儿切片：与根行不同戳
    ]);
    const touched = await adapter.touchClientState(USER, [
      { namespace: 'img', key: 'a', updatedAt: 100, chunkNamespace: chunkNs, chunkKeyPrefix: chunkKeyPrefixFor('a') },
    ], 9000);
    assert.deepEqual(touched, [false]);
    assert.equal((await adapter.getClientState(USER, 'img'))[0].updated_at, 500);
    assert.equal((await adapter.getClientState(USER, chunkNs))[0].updated_at, 100, '根行没续上，切片不能被续');
  });
});

describe('POST /client-state/presence：参数与鉴权', () => {
  test('参数校验', async () => {
    const { presence } = await setup();
    const cases = [
      [{ namespace: '', keys: ['k'] }, 'INVALID_STATE_NAMESPACE'],
      [{ namespace: 'a\u001fb', keys: ['k'] }, 'INVALID_STATE_NAMESPACE'],
      [{ namespace: 'n'.repeat(129), keys: ['k'] }, 'INVALID_STATE_NAMESPACE'],
      [{ namespace: 'img' }, 'INVALID_STATE_KEYS'],
      [{ namespace: 'img', keys: [] }, 'INVALID_STATE_KEYS'],
      [{ namespace: 'img', keys: Array.from({ length: 201 }, (_, i) => `k${i}`) }, 'TOO_MANY_STATE_KEYS'],
      [{ namespace: 'img', keys: ['ok', 42] }, 'INVALID_STATE_KEY'],
      [{ namespace: 'img', keys: ['k\u0000'] }, 'INVALID_STATE_KEY'],
      [{ namespace: 'img', keys: ['k'.repeat(257)] }, 'INVALID_STATE_KEY'],
      [{ namespace: 'img', keys: ['k'], touchOlderThanMs: 0 }, 'INVALID_TOUCH_OLDER_THAN_MS'],
      [{ namespace: 'img', keys: ['k'], touchOlderThanMs: 1.5 }, 'INVALID_TOUCH_OLDER_THAN_MS'],
      [{ namespace: 'img', keys: ['k'], touchOlderThanMs: '1000' }, 'INVALID_TOUCH_OLDER_THAN_MS'],
    ];
    for (const [payload, code] of cases) {
      const { status, body } = await presence(payload);
      assert.equal(status, 400, JSON.stringify(payload).slice(0, 80));
      assert.equal(body.error.code, code);
    }
    const { status } = await presence({ namespace: 'img', keys: ['k'], touchOlderThanMs: null });
    assert.equal(status, 200, 'null 与缺省同义');
  });

  test('未加密请求 → 400 ENCRYPTION_REQUIRED', async () => {
    const { worker, env } = await setup();
    const res = await worker.fetch(new Request('https://w.dev/client-state/presence', {
      method: 'POST', headers: { 'X-User-Id': USER }, body: JSON.stringify({ namespace: 'img', keys: ['k'] }),
    }), env);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'ENCRYPTION_REQUIRED');
  });

  test('适配器没有对应方法 → 501 CLIENT_STATE_PRESENCE_NOT_SUPPORTED', async () => {
    const { presence } = await setup((env) => Object.assign(Object.create(createD1Adapter(env.DB)), { touchClientState: undefined }));
    assert.equal((await presence({ namespace: 'img', keys: ['k'] })).status, 200, '只读不需要 touchClientState');
    const { status, body } = await presence({ namespace: 'img', keys: ['k'], touchOlderThanMs: DAY });
    assert.equal(status, 501);
    assert.equal(body.error.code, 'CLIENT_STATE_PRESENCE_NOT_SUPPORTED');

    const noStamps = await setup((env) => Object.assign(Object.create(createD1Adapter(env.DB)), { getClientStateStamps: undefined }));
    assert.equal((await noStamps.presence({ namespace: 'img', keys: ['k'] })).status, 501);
  });
});
