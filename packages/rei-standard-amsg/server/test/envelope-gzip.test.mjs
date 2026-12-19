/**
 * 加密信封里的明文可以是 gzip，以及 GET /message 可以不带 metadata。
 *
 * 要钉住的几件事：
 *   - 信封三个字段不变，靠解密后的头两个字节认压缩；没声明的调用方拿到的响应不压缩；
 *   - 解压有上限，超了是 413 REQUEST_BODY_TOO_LARGE，不落成「解密失败」；
 *   - 每个收加密 body / 回加密响应的端点都通。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createTestD1 } from './helpers/sqlite-d1.mjs';
import { createD1Adapter } from '../src/server/adapters/d1.js';
import { createSingleUserCloudflareWorker } from '../src/server/cloudflare/single-user-worker.js';
import { deriveUserEncryptionKey, encryptPayload, decryptPayload, encryptForStorage, DEFAULT_MAX_RESPONSE_GZIP_BYTES } from '../src/server/lib/encryption.js';
import { acceptsGzipEnvelope } from '../src/server/lib/request.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_KEY = 'a'.repeat(64);
const ENC_HEADERS = { 'X-User-Id': USER, 'X-Payload-Encrypted': 'true', 'X-Encryption-Version': '1' };
const userKey = await deriveUserEncryptionKey(USER, MASTER_KEY);

/** 只解密、不解压，看信封里实际装的是什么字节。 */
function openRaw({ iv, authTag, encryptedData }) {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(userKey, 'hex'), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encryptedData, 'base64')), decipher.final()]);
}
const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

/** 不经过被测代码造一个装着任意字节的信封。 */
async function sealBytes(bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', Buffer.from(userKey, 'hex'), 'AES-GCM', false, ['encrypt']);
  const sealed = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  return {
    iv: Buffer.from(iv).toString('base64'),
    authTag: sealed.subarray(-16).toString('base64'),
    encryptedData: sealed.subarray(0, -16).toString('base64'),
  };
}
const sealGzip = (value) => sealBytes(gzipSync(Buffer.from(JSON.stringify(value), 'utf8')));

const BIG = { items: Array.from({ length: 400 }, (_, i) => ({ id: i, note: '同一句话反复出现 🎐 repeated text' })) };

describe('decryptPayload / encryptPayload', () => {
  test('读得了 gzip 信封，也照旧读未压缩信封', async () => {
    assert.deepEqual(await decryptPayload(await sealGzip(BIG), userKey), BIG);
    assert.deepEqual(await decryptPayload(await sealBytes(Buffer.from(JSON.stringify(BIG))), userKey), BIG);
  });

  test('解压后超过 maxBytes：抛带 code 的错；未压缩信封不受这个数约束', async () => {
    const bomb = await sealGzip({ a: 'A'.repeat(4 * 1024 * 1024) });
    await assert.rejects(decryptPayload(bomb, userKey, { maxBytes: 1024 }), { code: 'REQUEST_BODY_TOO_LARGE', maxBytes: 1024 });
    const plain = await sealBytes(Buffer.from(JSON.stringify(BIG)));
    assert.deepEqual(await decryptPayload(plain, userKey, { maxBytes: 1024 }), BIG);
  });

  test('默认上限 32MB 也管用', async () => {
    const bomb = await sealGzip({ a: 'A'.repeat(32 * 1024 * 1024) });
    await assert.rejects(decryptPayload(bomb, userKey), { code: 'REQUEST_BODY_TOO_LARGE' });
  });

  test('不带 options 不压缩；gzip: true 时可压的大内容变小', async () => {
    const plain = openRaw(await encryptPayload(BIG, userKey));
    assert.equal(plain.toString('utf8'), JSON.stringify(BIG));
    const zipped = openRaw(await encryptPayload(BIG, userKey, { gzip: true }));
    assert.ok(isGzip(zipped));
    assert.ok(zipped.length < plain.length / 5);
    assert.equal(gunzipSync(zipped).toString('utf8'), JSON.stringify(BIG));
  });

  test('gzip: true 时，小内容和压不小的内容照样不压', async () => {
    const small = { a: 'x'.repeat(900) };
    assert.equal(openRaw(await encryptPayload(small, userKey, { gzip: true })).toString('utf8'), JSON.stringify(small));
    // 1KB 以上的 JSON 文本几乎总能压小一点，「压不小」用一个只加长的假压缩流来造。
    const original = globalThis.CompressionStream;
    globalThis.CompressionStream = class extends TransformStream {
      constructor() { super({ start: (c) => c.enqueue(new Uint8Array([0x1f, 0x8b, 8])) }); }
    };
    try {
      assert.equal(openRaw(await encryptPayload(BIG, userKey, { gzip: true })).toString('utf8'), JSON.stringify(BIG));
    } finally {
      globalThis.CompressionStream = original;
    }
  });

  test('明文超过 gzipMaxBytes 不压：默认 256KB，可以调大，0 = 不压', async () => {
    const sized = (bytes) => 'A'.repeat(bytes);
    const gzipped = async (bytes, gzipMaxBytes) => isGzip(openRaw(await encryptPayload(sized(bytes), userKey, { gzip: true, gzipMaxBytes })));
    assert.equal(DEFAULT_MAX_RESPONSE_GZIP_BYTES, 256 * 1024);
    assert.equal(await gzipped(256 * 1024), true);
    assert.equal(await gzipped(256 * 1024 + 1), false);
    assert.equal(await gzipped(1024 * 1024, 2 * 1024 * 1024), true);
    assert.equal(await gzipped(1024 * 1024, Infinity), true);
    assert.equal(await gzipped(4096, 0), false);
  });

  test('没有 CompressionStream 的环境：发不压缩的信封', async () => {
    const original = globalThis.CompressionStream;
    globalThis.CompressionStream = undefined;
    try {
      assert.ok(!isGzip(openRaw(await encryptPayload(BIG, userKey, { gzip: true }))));
    } finally {
      globalThis.CompressionStream = original;
    }
  });
});

test('acceptsGzipEnvelope：普通对象和 Headers 都认，按项匹配、不分大小写', () => {
  assert.equal(acceptsGzipEnvelope({ 'X-Response-Encrypted': 'true, gzip' }), true);
  assert.equal(acceptsGzipEnvelope({ 'x-response-encrypted': 'true;GZIP' }), true);
  assert.equal(acceptsGzipEnvelope(new Headers({ 'X-Response-Encrypted': 'true, gzip' })), true);
  for (const headers of [{}, undefined, null, new Headers(), { 'X-Response-Encrypted': 'true' }, { 'X-Response-Encrypted': 'true, gzipped' }]) {
    assert.equal(acceptsGzipEnvelope(headers), false);
  }
});

async function bootstrap(extra = {}) {
  const env = { DB: createTestD1() };
  const worker = createSingleUserCloudflareWorker(() => ({
    db: createD1Adapter(env.DB),
    masterKey: MASTER_KEY,
    vapid: { email: 'mailto:x@example.com', publicKey: 'pub', privateKey: 'priv' },
    webpush: { async sendNotification() {} },
    ...extra,
  }));
  const call = async (method, path, { envelope, headers = {} } = {}) => {
    const res = await worker.fetch(new Request(`https://w.dev${path}`, {
      method,
      headers: { ...ENC_HEADERS, ...headers },
      ...(envelope ? { body: JSON.stringify(envelope) } : {}),
    }), env);
    return { status: res.status, body: await res.json() };
  };
  await call('POST', '/init-tenant');
  return { call, env };
}

/** 登记订阅、排一条带大 metadata 的任务，全程用压缩信封。 */
async function scheduleTask(call) {
  const sub = await call('PUT', '/push-subscription', {
    envelope: await sealGzip({ subscription: { endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } } }),
  });
  assert.equal(sub.status, 200);
  const created = await call('POST', '/schedule-message', {
    envelope: await sealGzip({
      contactName: '小明'.repeat(300), messageType: 'fixed', userMessage: 'hi',
      firstSendTime: new Date(Date.now() + 3600_000).toISOString(), metadata: { charId: 'c1', big: BIG },
    }),
  });
  assert.equal(created.status, 201);
  return created.body.data.uuid;
}

describe('单用户 Worker 上的压缩信封', () => {
  test('收加密 body 的端点都认压缩信封', async () => {
    const { call } = await bootstrap();
    const uuid = await scheduleTask(call);
    const put = await call('PUT', '/client-state', {
      envelope: await sealGzip({ entries: [{ namespace: 'n', key: 'k', value: JSON.stringify(BIG), updatedAt: 1000 }] }),
    });
    assert.deepEqual(put, { status: 200, body: { success: true, data: { upserted: 1, skipped: 0 } } });
    const others = [
      ['POST', '/client-state/presence', { namespace: 'n', keys: ['k'] }],
      ['PUT', `/update-message?id=${uuid}`, { contactName: '小红' }],
      ['PUT', '/llm-credentials', { credentials: [{ credId: 'c', value: { apiUrl: 'https://x.example.com/v1', apiKey: 'k', primaryModel: 'm' } }] }],
      ['DELETE', '/llm-credentials', { credIds: ['c'] }],
      ['POST', '/outbox/ack', { messageIds: ['m'] }],
      ['DELETE', '/outbox', { messageIds: ['m'] }],
    ];
    for (const [method, path, payload] of others) {
      const res = await call(method, path, { envelope: await sealGzip(payload) });
      assert.equal(res.status, 200, `${method} ${path} ${JSON.stringify(res.body)}`);
    }
  });

  test('解压超限：每个端点都回 413 REQUEST_BODY_TOO_LARGE，按 maxRequestBodyBytes 算', async () => {
    const { call } = await bootstrap({ maxRequestBodyBytes: 100_000 });
    const envelope = await sealGzip({ a: 'A'.repeat(200_000) });
    for (const [method, path] of [
      ['PUT', '/client-state'], ['POST', '/client-state/presence'], ['POST', '/schedule-message'],
      ['PUT', `/update-message?id=${USER}`], ['PUT', '/push-subscription'], ['PUT', '/llm-credentials'],
      ['DELETE', '/llm-credentials'], ['POST', '/outbox/ack'], ['DELETE', '/outbox'], ['POST', '/cloud-data/cleanup/preview'],
    ]) {
      const res = await call(method, path, { envelope });
      assert.equal(res.status, 413, `${method} ${path}`);
      assert.equal(res.body.error.code, 'REQUEST_BODY_TOO_LARGE');
      assert.deepEqual(res.body.error.details, { maxBytes: 100_000 });
    }
  });

  test('gzip 数据是坏的：DECRYPTION_FAILED', async () => {
    const { call } = await bootstrap();
    const broken = gzipSync(Buffer.from('{"entries":[]}'));
    broken[broken.length - 6] ^= 0xff;
    const res = await call('PUT', '/client-state', { envelope: await sealBytes(broken) });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'DECRYPTION_FAILED');
  });

  test('声明了 gzip 才压响应；只带 true 或不带时不压，内容都一样', async () => {
    const { call, env } = await bootstrap();
    const uuid = await scheduleTask(call);
    // 命名空间名字够多够长，各端点的响应才都过得了 1KB 门槛。
    await call('PUT', '/client-state', {
      envelope: await encryptPayload({
        entries: Array.from({ length: 30 }, (_, i) => ({ namespace: `${'n'.repeat(60)}${i}`, key: 'k', value: JSON.stringify(BIG), updatedAt: 1000 })),
      }, userKey),
    });
    await createD1Adapter(env.DB).appendOutboxMessages(USER, [{
      message_id: 'm1', payload: await encryptForStorage(JSON.stringify(BIG), userKey), created_at: Date.now(),
    }]);
    for (const path of [
      '/messages', '/outbox', `/client-state?namespace=${'n'.repeat(60)}0`, '/client-state/namespaces', `/message?id=${uuid}`, '/cloud-data/resources',
    ]) {
      const gz = await call('GET', path, { headers: { 'X-Response-Encrypted': 'true, gzip' } });
      assert.equal(gz.status, 200, path);
      assert.ok(isGzip(openRaw(gz.body.data)), path);
      for (const headers of [{}, { 'X-Response-Encrypted': 'true' }]) {
        const plain = await call('GET', path, { headers });
        assert.ok(!isGzip(openRaw(plain.body.data)), path);
        if (!path.startsWith('/cloud-data')) { // 这个端点的响应带随机的快照 id
          assert.deepEqual(await decryptPayload(gz.body.data, userKey), JSON.parse(openRaw(plain.body.data).toString('utf8')), path);
        }
      }
    }
  });
});

test('maxResponseGzipBytes：超过上限的响应不压、以内的压，0 = 每个端点都不压', async () => {
  const gzipped = async (config, path) => {
    const { call, env } = await bootstrap(config);
    const uuid = await scheduleTask(call);
    await call('PUT', '/client-state', { envelope: await sealGzip({ entries: [
      { namespace: 'mid', key: 'k', value: 'A'.repeat(50_000), updatedAt: 1000 },
      { namespace: 'large', key: 'k', value: 'A'.repeat(300_000), updatedAt: 1000 },
      ...Array.from({ length: 30 }, (_, i) => ({ namespace: `${'n'.repeat(60)}${i}`, key: 'k', value: 'v', updatedAt: 1000 })),
    ] }) });
    await createD1Adapter(env.DB).appendOutboxMessages(USER, [{
      message_id: 'm1', payload: await encryptForStorage(JSON.stringify(BIG), userKey), created_at: Date.now(),
    }]);
    const res = await call('GET', path.replace('<uuid>', uuid), { headers: { 'X-Response-Encrypted': 'true, gzip' } });
    assert.equal(res.status, 200, path);
    return isGzip(openRaw(res.body.data));
  };
  assert.equal(await gzipped({}, '/client-state?namespace=mid'), true);
  assert.equal(await gzipped({}, '/client-state?namespace=large'), false);
  assert.equal(await gzipped({ maxResponseGzipBytes: 1_000_000 }, '/client-state?namespace=large'), true);
  assert.equal(await gzipped({ maxResponseGzipBytes: 10_000 }, '/client-state?namespace=mid'), false);
  for (const path of ['/client-state?namespace=mid', '/client-state/namespaces', '/messages', '/message?id=<uuid>', '/outbox', '/cloud-data/resources']) {
    assert.equal(await gzipped({}, path), true, path);
    assert.equal(await gzipped({ maxResponseGzipBytes: 0 }, path), false, path);
  }
});

describe('GET /message 的 includeMetadata', () => {
  test('false / 0 时没有 metadata 键，形状与列表里的一条相同；不带或别的值照旧', async () => {
    const { call } = await bootstrap();
    const uuid = await scheduleTask(call);
    const get = async (query) => {
      const { body } = await call('GET', `/message?id=${uuid}${query}`);
      return (await decryptPayload(body.data, userKey)).task;
    };
    const full = await get('');
    assert.deepEqual(full.metadata, { charId: 'c1', big: BIG });
    for (const query of ['&includeMetadata=true', '&includeMetadata=', '&includeMetadata=no']) {
      assert.deepEqual(await get(query), full, query);
    }
    const listed = (await decryptPayload((await call('GET', '/messages')).body.data, userKey)).tasks[0];
    for (const query of ['&includeMetadata=false', '&includeMetadata=0']) {
      const task = await get(query);
      assert.ok(!('metadata' in task), query);
      assert.deepEqual(task, listed);
    }
  });
});
