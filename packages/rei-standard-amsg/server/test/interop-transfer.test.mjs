/**
 * amsg-client 与 amsg-server 真的接在一起跑，并和 npm 上已发布的旧版本混搭。
 *
 * 两端的单元测试各自对着假的对端，线格式两边理解不一致时它们都是绿的。这里起一个
 * 内存里的单用户 Worker，把 fetch 桥到它的 fetch()，覆盖：
 *   - 新 client ↔ 新 server：压缩、哈希比对真的生效；
 *   - 旧 client（2.11.0）↔ 新 server、新 client ↔ 旧 server（4.0.0）：照常工作；
 *   - 旧版本建的表、以及服务端回退过一次的库。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import * as oldServer from 'amsg-server-released/cloudflare';
import { ReiClient as OldClient } from 'amsg-client-released';
import * as newServer from '../src/server/cloudflare.js';
import { ReiClient as NewClient, classifyClientStateWrite, createLatestStateSync } from '../../client/src/index.js';
import { chunkNamespaceFor } from '../src/server/lib/state-chunks.js';
import { createTestD1 } from './helpers/sqlite-d1.mjs';
import { TEST_PUSH_SUBSCRIPTION } from './helpers/push-subscription.mjs';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_KEY = 'a'.repeat(64);
const BASE = 'https://w.dev';
const NS = 'n';
const TRANSFER_FEATURES = ['envelope-gzip', 'get-message-without-metadata', 'client-state-value-hash'];
const USER_KEY = Buffer.from(await newServer.deriveUserEncryptionKey(USER, MASTER_KEY), 'hex');

/** 压得动、但压完仍有一定体积的文本：每行一半是重复的字，一半是哈希。 */
const bulk = (lines, salt) => Array.from({ length: lines }, (_, i) =>
  `第 ${i} 条记录，今天的天气很好：${createHash('sha256').update(`${salt}${i}`).digest('hex')}`).join('\n');
const MEDIUM = bulk(100, 'medium'); // 约 10KB，单行存储
const BIG = bulk(3000, 'big'); // 约 330KB，分块存储，压完仍超过 HTTP 层的压缩门槛
const SMALL = '小值 🎐'; // 不到 minHashBytes
assert.ok(Buffer.byteLength(MEDIUM) > 4096 && Buffer.byteLength(MEDIUM) < 200 * 1024);
assert.ok(Buffer.byteLength(BIG) > 200 * 1024);

const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

/** 用 Node 自带的 crypto 解信封，不经过被测的两个包。返回加密前的原始字节。 */
function openEnvelope({ iv, authTag, encryptedData }) {
  const decipher = createDecipheriv('aes-256-gcm', USER_KEY, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encryptedData, 'base64')), decipher.final()]);
}

/** 把一次记录下来的请求拆开：两层各压没压、明文是什么。 */
function unpackRequest(call) {
  const httpGzip = call.headers.get('Content-Encoding') === 'gzip';
  const bytes = openEnvelope(JSON.parse(httpGzip ? gunzipSync(call.body) : call.body));
  const envelopeGzip = isGzip(bytes);
  return { httpGzip, envelopeGzip, payload: JSON.parse(envelopeGzip ? gunzipSync(bytes) : bytes) };
}

/** 第一趟只发了哈希、第二趟换成完整内容的那几条。 */
function resentKeys([probe, resend]) {
  const hashed = new Set(unpackRequest(probe).payload.entries.filter((entry) => entry.valueSha256).map((entry) => entry.key));
  return unpackRequest(resend).payload.entries
    .filter((entry) => hashed.has(entry.key) && typeof entry.value === 'string').map((entry) => entry.key);
}

/** 记录下来的加密响应，信封里是不是 gzip。 */
const responseIsGzip = (call) => isGzip(openEnvelope(call.response.data));

/**
 * 起一个内存里的 Worker，并把 globalThis.fetch 桥到它。`calls` 按顺序记每次请求。
 * 传 `d1` 就接着用已有的库（不重新建表）；`config` 是另加的 worker 配置。
 */
async function startServer(t, amsg, { d1, config } = {}) {
  const database = d1 || createTestD1();
  const db = amsg.createD1Adapter(database);
  const worker = amsg.createSingleUserCloudflareWorker(() => ({
    db,
    masterKey: MASTER_KEY,
    vapid: { email: 'mailto:x@example.com', publicKey: 'pub', privateKey: 'priv' },
    webpush: { async sendNotification() {} },
    ...config,
  }));
  if (!d1) {
    const res = await worker.fetch(new Request(`${BASE}/init-tenant`, { method: 'POST' }), {});
    assert.equal(res.status, 200);
  }

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const { pathname, search } = new URL(request.url);
    const call = {
      method: request.method, path: pathname, search, headers: request.headers,
      body: Buffer.from(await request.clone().arrayBuffer()), status: 0, response: null,
    };
    calls.push(call);
    const res = await worker.fetch(request, {});
    call.status = res.status;
    call.response = await res.clone().json();
    return res;
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const to = (method, path) => calls.filter((call) => call.method === method && call.path === path);
  return {
    d1: database,
    calls,
    to,
    /** 跑一段操作，返回期间发出的 PUT /client-state。 */
    async statePuts(action) {
      const before = to('PUT', '/client-state').length;
      const result = await action();
      return { result, puts: to('PUT', '/client-state').slice(before) };
    },
  };
}

async function connect(Client, options = {}) {
  const client = new Client({ baseUrl: BASE, userId: USER, ...options });
  await client.init();
  return client;
}

/** 新 client，等到后台探测有结果。 */
async function connectProbed(options) {
  const client = await connect(NewClient, options);
  for (let i = 0; i < 200 && client.getKnownServerFeatures() === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(client.getKnownServerFeatures(), '后台探测应该有结果');
  return client;
}

const put = (key, value, updatedAt, extra = {}) => ({ namespace: NS, key, value, updatedAt, ...extra });
const statuses = (entries, response) => classifyClientStateWrite(entries, response).map((outcome) => outcome.status);

/** 库里这个命名空间（连同切片）的密文，用来看 value 有没有被重写。 */
const ciphertexts = (d1) => d1._raw.prepare(
  'SELECT namespace, key, value FROM client_state WHERE namespace IN (?, ?) ORDER BY namespace, key'
).all(NS, chunkNamespaceFor(NS));

async function readValues(client) {
  const res = await client.getClientState(NS);
  assert.equal(res.success, true);
  return Object.fromEntries(res.data.entries.map((entry) => [entry.key, entry.value]));
}

/** 两端任意搭配都必须成立的一遍常用操作。 */
async function exerciseBasics(client) {
  assert.equal((await client.putPushSubscription(TEST_PUSH_SUBSCRIPTION)).success, true);

  const metadata = { charId: 'c1', clientTaskId: 't1', snapshot: BIG };
  const scheduled = await client.scheduleMessage({
    contactName: 'Rei', messageType: 'fixed', userMessage: 'hi',
    firstSendTime: '2999-01-01T00:00:00.000Z', recurrenceType: 'none', metadata,
  });
  assert.equal(scheduled.success, true, JSON.stringify(scheduled.error));
  const { uuid } = scheduled.data;

  const listed = await client.listMessages({ status: 'pending' });
  assert.deepEqual(listed.data.tasks.map((task) => task.uuid), [uuid]);
  assert.deepEqual((await client.getMessage(uuid)).data.task.metadata, metadata);

  assert.equal((await client.updateMessage(uuid, { contactName: '小明' })).success, true);
  assert.equal((await client.getMessage(uuid)).data.task.contactName, '小明');

  // 整个比对：不含哈希条目的请求，响应里不能冒出 unchanged / valueRequired。
  const written = await client.putClientState([put('big', BIG, 1000), put('small', SMALL, 1000)]);
  assert.deepEqual(written, { success: true, data: { upserted: 2, skipped: 0 } });
  assert.deepEqual(await readValues(client), { big: BIG, small: SMALL });

  assert.equal((await client.cancelMessage(uuid)).success, true);
  assert.equal((await client.getMessage(uuid)).error.code, 'TASK_NOT_FOUND');
}

describe('新 client ↔ 新 server', () => {
  test('探测到能力之后，常用操作全部走通', async (t) => {
    await startServer(t, newServer);
    const client = await connectProbed();
    for (const feature of [...TRANSFER_FEATURES, 'gzip-request-body']) {
      assert.ok(client.getKnownServerFeatures().includes(feature), feature);
    }
    await exerciseBasics(client);
  });

  test('大的写请求两层都压，读响应的信封也压', async (t) => {
    const server = await startServer(t, newServer);
    const client = await connectProbed();

    const { result, puts } = await server.statePuts(() => client.putClientState([put('big', BIG, 1000)]));
    assert.deepEqual(result, { success: true, data: { upserted: 1, skipped: 0 } });
    assert.equal(puts.length, 1, '一次就成，没有落到兜底重发');
    const sent = unpackRequest(puts[0]);
    assert.equal(sent.envelopeGzip, true);
    assert.equal(sent.httpGzip, true);
    assert.equal(sent.payload.entries[0].value, BIG);
    const plainBytes = Buffer.byteLength(BIG);
    assert.ok(puts[0].body.length < plainBytes / 2, `线上 ${puts[0].body.length} 字节，明文 ${plainBytes} 字节`);

    assert.deepEqual(await readValues(client), { big: BIG });
    const [read] = server.to('GET', '/client-state');
    assert.equal(read.headers.get('X-Response-Encrypted'), 'true, gzip');
    // BIG 超过响应压缩的默认体积上限（256 KiB），这份响应不压；上限以内的才压。
    assert.equal(responseIsGzip(read), false);

    await client.putClientState([put('medium', MEDIUM, 1000)]);
    const medium = await client.getClientState(NS, { key: 'medium' });
    assert.equal(medium.data.entries[0].value, MEDIUM);
    assert.equal(responseIsGzip(server.to('GET', '/client-state').at(-1)), true);
  });

  test('探测回来之前的请求不压缩，也照常成功', async (t) => {
    const server = await startServer(t, newServer);
    const client = new NewClient({ baseUrl: BASE, userId: USER, serverFeatures: [] });
    await client.init();
    client.setServerFeatures(null);

    const { result, puts } = await server.statePuts(() => client.syncClientState([put('big', BIG, 1000)]));
    assert.deepEqual(result.data, { upserted: 1, skipped: 0 });
    assert.equal(puts.length, 1);
    const sent = unpackRequest(puts[0]);
    assert.deepEqual([sent.envelopeGzip, sent.httpGzip], [false, false]);
  });

  test('syncClientState：首次全量、不变不重传、只给改了的重传内容、删除照常', async (t) => {
    const server = await startServer(t, newServer);
    const client = await connectProbed();

    /** 同步一批，核对每条的分类、发了几趟、以及第一趟之后换成完整内容的是哪几条。 */
    async function sync(entries, { resent }) {
      const { result, puts } = await server.statePuts(() => client.syncClientState(entries));
      assert.equal(result.success, true, JSON.stringify(result.error));
      assert.deepEqual(statuses(entries, result), entries.map(() => 'applied'));
      assert.equal('valueRequired' in result.data, false);
      assert.equal(puts.length, resent.length ? 2 : 1);
      const probe = unpackRequest(puts[0]).payload.entries;
      assert.ok(probe.every((entry) => !entry.valueSha256 || entry.value === undefined));
      if (resent.length) assert.deepEqual(resentKeys(puts), resent);
      return result.data;
    }

    const first = [put('big', BIG, 1000), put('medium', MEDIUM, 1000), put('small', SMALL, 1000)];
    assert.deepEqual(await sync(first, { resent: ['big', 'medium'] }), { upserted: 3, skipped: 0 });
    assert.deepEqual(await readValues(client), { big: BIG, medium: MEDIUM, small: SMALL });

    // 内容不变：大值和中值的密文一个字节都不动，时间戳照样推进（切片和根行一起，所以还读得出来）。
    const stored = ciphertexts(server.d1).filter((row) => row.key !== 'small');
    assert.ok(stored.length > 3, '大值是分块存的');
    const same = first.map((entry) => ({ ...entry, updatedAt: 2000 }));
    assert.deepEqual(await sync(same, { resent: [] }), { upserted: 3, skipped: 0, unchanged: 2 });
    assert.deepEqual(ciphertexts(server.d1).filter((row) => row.key !== 'small'), stored);
    const read = await client.getClientState(NS);
    assert.deepEqual(read.data.entries.map((entry) => [entry.key, entry.value, entry.updatedAt]).sort(),
      same.map((entry) => [entry.key, entry.value, 2000]).sort());

    // 只改大值：只补发这一条。
    const edited = [put('big', `${BIG}改`, 3000), put('medium', MEDIUM, 3000)];
    assert.deepEqual(await sync(edited, { resent: ['big'] }), { upserted: 2, skipped: 0, unchanged: 1 });
    assert.deepEqual(await readValues(client), { big: `${BIG}改`, medium: MEDIUM, small: SMALL });

    // 删掉大值（连切片），同一批里别的条目照样命中。
    const removal = [put('big', null, 4000), put('medium', MEDIUM, 4000)];
    assert.deepEqual(await sync(removal, { resent: [] }), { upserted: 1, skipped: 0, deleted: 1, unchanged: 1 });
    assert.deepEqual(await readValues(client), { medium: MEDIUM, small: SMALL });
    assert.deepEqual(ciphertexts(server.d1).map((row) => row.key), ['medium', 'small']);
  });

  test('syncClientState：库里更新的那条报 conflict，坏条目的下标对得回原数组', async (t) => {
    const server = await startServer(t, newServer);
    const client = await connectProbed();
    await client.putClientState([put('newer', MEDIUM, 5000)]);

    const entries = [
      put('newer', BIG, 1000),
      put('fresh', BIG, 1000),
      put('bad-inline', 42, 1000),
      put('bad-time', MEDIUM, -1),
    ];
    const { result, puts } = await server.statePuts(() => client.syncClientState(entries));
    assert.equal(puts.length, 2);
    assert.deepEqual(statuses(entries, result), ['conflict', 'applied', 'rejected', 'rejected']);
    assert.deepEqual(result.data.rejected.map((item) => item.index), [2, 3]);
    assert.deepEqual(await readValues(client), { newer: MEDIUM, fresh: BIG });
  });

  // 服务端守配额时只保护同一次请求里的 key：报了「写入成功」的，同步完必须真的还在库里。
  test('syncClientState：命名空间快满了，内容没变的条目不会被这次同步自己挤掉', async (t) => {
    const stored = 2 * Buffer.byteLength(MEDIUM) + 66;
    await startServer(t, newServer, { config: { clientStateQuota: { [NS]: { maxStoredBytes: 3 * stored } } } });
    const client = await connectProbed();
    await client.putClientState([put('same', MEDIUM, 1000), put('tiny', SMALL, 1000)]);
    await client.putClientState([put('old', MEDIUM, 5000)]);

    // same、tiny 的时间戳比 old 旧，单论新旧会先淘汰它们。
    const entries = [put('same', MEDIUM, 2000), put('tiny', SMALL, 2000), put('changed', `${MEDIUM}改`, 6000)];
    const result = await client.syncClientState(entries);
    assert.deepEqual(statuses(entries, result), ['applied', 'applied', 'applied']);
    assert.equal(result.data.evicted, 1);
    assert.deepEqual(await readValues(client), { same: MEDIUM, tiny: SMALL, changed: `${MEDIUM}改` });
  });

  test('syncClientState 的 shouldHash：每次都变的大条目只上传一遍，别的条目有没有变都一样', async (t) => {
    const server = await startServer(t, newServer);
    const client = await connectProbed();
    const sync = (entries) => server.statePuts(() => client.syncClientState(entries, { shouldHash: (entry) => entry.key !== 'hot' }));
    await sync([put('hot', BIG, 1000), put('cold', MEDIUM, 1000)]);

    for (const [cold, updatedAt, trips] of [[MEDIUM, 2000, 1], [`${MEDIUM}改`, 3000, 2]]) {
      const entries = [put('hot', `${BIG}${updatedAt}`, updatedAt), put('cold', cold, updatedAt)];
      const { result, puts } = await sync(entries);
      assert.equal(puts.length, trips);
      const uploads = puts.flatMap((call) => unpackRequest(call).payload.entries).filter((entry) => entry.key === 'hot' && entry.value !== undefined);
      assert.equal(uploads.length, 1);
      assert.deepEqual(statuses(entries, result), ['applied', 'applied']);
      assert.deepEqual(await readValues(client), { hot: `${BIG}${updatedAt}`, cold });
    }
  });

  test('syncClientState：这批自己就超过配额，和普通写入一样逐条拒，已有内容还在', async (t) => {
    const stored = 2 * Buffer.byteLength(MEDIUM) + 66;
    await startServer(t, newServer, { config: { clientStateQuota: { [NS]: { maxStoredBytes: 1.5 * stored } } } });
    const client = await connectProbed();
    await client.putClientState([put('same', MEDIUM, 1000)]);

    const entries = [put('same', MEDIUM, 2000), put('changed', `${MEDIUM}改`, 2000)];
    const result = await client.syncClientState(entries);
    assert.deepEqual(result.data.rejected.map((item) => [item.index, item.code]), [0, 1].map((i) => [i, 'STATE_QUOTA_EXCEEDED']));
    assert.deepEqual(statuses(entries, result), ['rejected', 'rejected']);
    assert.deepEqual(await readValues(client), { same: MEDIUM });
  });

  test('syncClientState 当 createLatestStateSync 的 send', async (t) => {
    await startServer(t, newServer);
    const client = await connectProbed();
    const queue = createLatestStateSync({ send: (entries) => client.syncClientState(entries) });

    for (const updatedAt of [1000, 2000]) {
      const report = await queue.enqueue([put('big', BIG, updatedAt), put('small', SMALL, updatedAt)]);
      assert.deepEqual(report.outcomes.map((outcome) => outcome.status), ['applied', 'applied']);
      assert.deepEqual(report.pending, []);
    }
    assert.deepEqual(await readValues(client), { big: BIG, small: SMALL });
  });

  test('putClientState 直接发哈希条目：没命中的分类成 value-required', async (t) => {
    await startServer(t, newServer);
    const client = await connectProbed();
    await client.putClientState([put('medium', MEDIUM, 1000)]);

    const valueSha256 = createHash('sha256').update(MEDIUM).digest('hex');
    const entries = ['medium', 'absent'].map((key) => ({ namespace: NS, key, valueSha256, updatedAt: 2000 }));
    const result = await client.putClientState(entries);
    assert.deepEqual(result.data, {
      upserted: 1, skipped: 0, unchanged: 1, valueRequired: [{ namespace: NS, key: 'absent' }],
    });
    assert.deepEqual(statuses(entries, result), ['applied', 'value-required']);
  });

  test('getMessage 可以不带 metadata', async (t) => {
    const server = await startServer(t, newServer);
    const client = await connectProbed();
    await client.putPushSubscription(TEST_PUSH_SUBSCRIPTION);
    const metadata = { charId: 'c1', snapshot: BIG };
    const { data: { uuid } } = await client.scheduleMessage({
      contactName: 'Rei', messageType: 'fixed', userMessage: 'hi',
      firstSendTime: '2999-01-01T00:00:00.000Z', recurrenceType: 'none', metadata,
    });
    // 这个 client 还没有带 Content-Encoding 的请求拿到过响应，POST 先只压信封。
    const sent = unpackRequest(server.to('POST', '/schedule-message')[0]);
    assert.deepEqual([sent.envelopeGzip, sent.httpGzip], [true, false]);

    const { metadata: returned, ...rest } = (await client.getMessage(uuid)).data.task;
    assert.deepEqual(returned, metadata);
    assert.deepEqual((await client.getMessage(uuid, { includeMetadata: false })).data.task, rest);
  });

  test('client.request() 打现有端点，加密请求与加密响应都通', async (t) => {
    await startServer(t, newServer);
    const client = await connectProbed();
    await client.putClientState([put('big', BIG, 1000)]);

    const presence = await client.request('/client-state/presence', { payload: { namespace: NS, keys: ['big', 'absent'] } });
    assert.deepEqual(presence, {
      success: true, data: { present: [{ key: 'big', updatedAt: 1000 }], missing: ['absent'] },
    });

    const read = await client.request('/client-state', { method: 'GET', query: { namespace: NS, key: 'big', skipped: undefined } });
    assert.equal(read.data.entries[0].value, BIG);
  });
});

describe('旧 client（2.11.0）↔ 新 server', () => {
  test('常用操作全部走通，响应信封不压缩', async (t) => {
    const server = await startServer(t, newServer);
    await exerciseBasics(await connect(OldClient));

    const encrypted = server.calls.filter((call) => call.response.encrypted === true);
    assert.ok(encrypted.some((call) => call.path === '/messages'));
    assert.ok(encrypted.some((call) => call.path === '/message'));
    assert.ok(encrypted.some((call) => call.path === '/client-state'));
    for (const call of encrypted) {
      assert.equal(call.headers.get('X-Response-Encrypted'), 'true');
      assert.equal(responseIsGzip(call), false, `${call.path} 的响应不能压`);
    }
  });

  test('旧 client 写入的值，新 client 同步同内容直接命中', async (t) => {
    const server = await startServer(t, newServer);
    await (await connect(OldClient)).putClientState([put('big', BIG, 1000), put('medium', MEDIUM, 1000)]);

    const client = await connectProbed();
    const { result, puts } = await server.statePuts(() =>
      client.syncClientState([put('big', BIG, 2000), put('medium', MEDIUM, 2000)]));
    assert.deepEqual(result.data, { upserted: 2, skipped: 0, unchanged: 2 });
    assert.equal(puts.length, 1);
  });

  test('新 client 压缩写入、又用哈希推进过的值，旧 client 读得到也改得了', async (t) => {
    await startServer(t, newServer);
    const client = await connectProbed();
    await client.syncClientState([put('big', BIG, 1000)]);
    await client.syncClientState([put('big', BIG, 2000)]);

    const old = await connect(OldClient);
    assert.deepEqual(await readValues(old), { big: BIG });
    assert.deepEqual((await old.putClientState([put('big', MEDIUM, 3000)])).data, { upserted: 1, skipped: 0 });
    assert.deepEqual(await readValues(client), { big: MEDIUM });
  });
});

describe('新 client ↔ 旧 server（4.0.0）', () => {
  test('探测不到新能力：信封不压，HTTP 层照旧能压，常用操作全部走通', async (t) => {
    const server = await startServer(t, oldServer);
    const client = await connectProbed();
    for (const feature of TRANSFER_FEATURES) {
      assert.equal(client.getKnownServerFeatures().includes(feature), false, feature);
    }
    await exerciseBasics(client);

    const writes = server.calls.filter((call) => call.body.length > 0);
    for (const call of writes) {
      assert.ok(call.status < 300, `${call.method} ${call.path} → ${call.status}`);
      assert.equal(unpackRequest(call).envelopeGzip, false);
    }
    // 信封不压时 HTTP 层就是唯一的一层，旧 server 本来就认 Content-Encoding: gzip。
    // PUT 直接带；POST 要等这个 origin 上有带 Content-Encoding 的请求拿到过响应之后才带。
    assert.equal(unpackRequest(server.to('PUT', '/client-state')[0]).httpGzip, true);
    assert.equal(unpackRequest(server.to('POST', '/schedule-message')[0]).httpGzip, false);
    assert.equal(server.to('PUT', '/client-state').length, 1, '没有兜底重发');
    const again = await client.scheduleMessage({
      contactName: 'Rei', messageType: 'fixed', userMessage: 'hi',
      firstSendTime: '2999-01-01T00:00:00.000Z', recurrenceType: 'none', metadata: { snapshot: BIG },
    });
    assert.equal(again.success, true, JSON.stringify(again.error));
    assert.equal(unpackRequest(server.to('POST', '/schedule-message').at(-1)).httpGzip, true);

    for (const call of server.calls.filter((item) => item.response.encrypted === true)) {
      assert.equal(call.headers.get('X-Response-Encrypted'), 'true');
    }
  });

  test('syncClientState 就是一次普通 PUT', async (t) => {
    const server = await startServer(t, oldServer);
    const client = await connectProbed();
    const entries = [put('big', BIG, 1000), put('small', SMALL, 1000)];
    for (const updatedAt of [1000, 2000]) {
      const batch = entries.map((entry) => ({ ...entry, updatedAt }));
      const { result, puts } = await server.statePuts(() => client.syncClientState(batch));
      assert.deepEqual(statuses(batch, result), ['applied', 'applied']);
      assert.equal(puts.length, 1);
      assert.deepEqual(unpackRequest(puts[0]).payload.entries, batch);
    }
    assert.deepEqual(await readValues(client), { big: BIG, small: SMALL });
  });

  test('getMessage 带 includeMetadata: false 时照旧拿回全量', async (t) => {
    await startServer(t, oldServer);
    const client = await connectProbed();
    await client.putPushSubscription(TEST_PUSH_SUBSCRIPTION);
    const metadata = { charId: 'c1', snapshot: MEDIUM };
    const { data: { uuid } } = await client.scheduleMessage({
      contactName: 'Rei', messageType: 'fixed', userMessage: 'hi',
      firstSendTime: '2999-01-01T00:00:00.000Z', recurrenceType: 'none', metadata,
    });
    const read = await client.getMessage(uuid, { includeMetadata: false });
    assert.equal(read.success, true);
    assert.deepEqual(read.data.task.metadata, metadata);
  });

  describe('宿主给的 serverFeatures 不准', () => {
    const serverFeatures = ['envelope-gzip', 'client-state-value-hash', 'gzip-request-body'];

    test('putClientState 大请求：不压缩重发一次后成功，并忘掉不准的能力', async (t) => {
      const server = await startServer(t, oldServer);
      const client = await connect(NewClient, { serverFeatures });
      const { result, puts } = await server.statePuts(() => client.putClientState([put('big', BIG, 1000)]));
      assert.deepEqual(result, { success: true, data: { upserted: 1, skipped: 0 } });
      assert.deepEqual(puts.map((call) => call.status), [400, 200]);
      assert.equal(unpackRequest(puts[0]).envelopeGzip, true);
      const retry = unpackRequest(puts[1]);
      assert.deepEqual([retry.envelopeGzip, retry.httpGzip], [false, false]);
      assert.equal(client.getKnownServerFeatures(), null);
      assert.deepEqual(await readValues(client), { big: BIG });
    });

    test('syncClientState：哈希条目被逐条拒，补发完整内容后入库', async (t) => {
      const server = await startServer(t, oldServer);
      const client = await connect(NewClient, { serverFeatures });
      const entries = [put('small', SMALL, 1000), put('big', BIG, 1000), put('medium', MEDIUM, 1000), put('gone', null, 1000)];
      const { result, puts } = await server.statePuts(() => client.syncClientState(entries));
      assert.equal(result.success, true, JSON.stringify(result.error));
      assert.deepEqual(statuses(entries, result), entries.map(() => 'applied'));
      assert.equal(puts.length, 2);
      assert.deepEqual(resentKeys(puts), ['big', 'medium']);
      assert.equal(client.getKnownServerFeatures(), null);
      assert.deepEqual(await readValues(client), { small: SMALL, big: BIG, medium: MEDIUM });
    });

    test('syncClientState：连第一趟的哈希请求都压缩了，两种兜底叠在一起也能入库', async (t) => {
      const server = await startServer(t, oldServer);
      const client = await connect(NewClient, { serverFeatures });
      const entries = Array.from({ length: 20 }, (_, i) => put(`k${i}`, bulk(60, `k${i}`), 1000));
      const { result, puts } = await server.statePuts(() => client.syncClientState(entries));
      assert.deepEqual(puts.map((call) => call.status), [400, 200, 200]);
      assert.equal(unpackRequest(puts[0]).envelopeGzip, true);
      assert.deepEqual(statuses(entries, result), entries.map(() => 'applied'));
      assert.deepEqual(await readValues(client), Object.fromEntries(entries.map((entry) => [entry.key, entry.value])));
    });

    test('读请求声明能收压缩响应，旧 server 回不压缩的，照常解开', async (t) => {
      const server = await startServer(t, oldServer);
      await (await connect(OldClient)).putClientState([put('big', BIG, 1000)]);
      const client = await connect(NewClient, { serverFeatures });
      assert.deepEqual(await readValues(client), { big: BIG });
      const [read] = server.to('GET', '/client-state');
      assert.equal(read.headers.get('X-Response-Encrypted'), 'true, gzip');
      assert.equal(responseIsGzip(read), false);
      assert.equal((await client.listMessages()).success, true);
    });
  });
});

describe('旧版本留下的库', () => {
  test('旧 server 建的表没补列：读写照常；补列之后同内容能命中', async (t) => {
    const legacy = await startServer(t, oldServer);
    await (await connect(OldClient)).putClientState([put('medium', MEDIUM, 500)]);

    const server = await startServer(t, newServer, { d1: legacy.d1 });
    const columns = () => legacy.d1._raw.pragma('table_info(client_state)').map((column) => column.name);
    assert.equal(columns().includes('value_hash'), false, '前提：表还没有这一列');

    const client = await connectProbed();
    assert.deepEqual(await readValues(client), { medium: MEDIUM }, '旧 server 写的行读得出来');
    for (const each of [await connect(OldClient), client]) {
      await each.clearClientState();
      await exerciseBasics(each);
    }
    await client.clearClientState();

    const sync = async (updatedAt) => {
      const entries = [put('big', BIG, updatedAt), put('medium', MEDIUM, updatedAt), put('small', SMALL, updatedAt)];
      const { result, puts } = await server.statePuts(() => client.syncClientState(entries));
      assert.deepEqual(statuses(entries, result), ['applied', 'applied', 'applied']);
      assert.deepEqual(await readValues(client), { big: BIG, medium: MEDIUM, small: SMALL });
      return { data: result.data, trips: puts.length };
    };
    // 没有列就记不下标签：每次都要补发，但内容始终正确。
    const resent = { data: { upserted: 3, skipped: 0 }, trips: 2 };
    assert.deepEqual(await sync(1000), resent);
    assert.deepEqual(await sync(2000), resent);

    // 另起一个适配器补列：正在跑的 worker 手里那个适配器也要能发现列已经有了。
    const { ok, migrated } = await newServer.ensureSchema(newServer.createD1Adapter(legacy.d1));
    assert.deepEqual([ok, migrated, columns().includes('value_hash')], [true, true, true]);
    assert.deepEqual(await sync(3000), resent, '补列之前写的行没有标签，再补发一次');
    assert.deepEqual(await sync(4000), { data: { upserted: 3, skipped: 0, unchanged: 2 }, trips: 1 });
  });

  test('服务端回退到旧版又升回来：旧版改过的值不会被当成没变', async (t) => {
    const { d1 } = await startServer(t, newServer);
    const client = await connectProbed();
    const original = (updatedAt) => [put('big', BIG, updatedAt), put('medium', MEDIUM, updatedAt), put('kept', MEDIUM, updatedAt)];
    await client.syncClientState(original(1000));

    // 旧版不认识 value_hash 列，改写 value 时会把旧标签留在行上。
    const rolledBack = await startServer(t, oldServer, { d1 });
    const written = await (await connect(OldClient)).putClientState([
      put('big', `${BIG}旧版改的`, 2000), put('medium', `${MEDIUM}旧版改的`, 2000),
    ]);
    assert.deepEqual(written.data, { upserted: 2, skipped: 0 });
    assert.equal(rolledBack.d1._raw.prepare(
      'SELECT COUNT(*) AS n FROM client_state WHERE namespace = ? AND value_hash IS NOT NULL').get(NS).n, 3,
    '前提：旧标签还留在被改写的行上');

    const server = await startServer(t, newServer, { d1 });
    const { result, puts } = await server.statePuts(() => client.syncClientState(original(3000)));
    assert.deepEqual(result.data, { upserted: 3, skipped: 0, unchanged: 1 });
    assert.deepEqual(resentKeys(puts), ['big', 'medium']);
    assert.deepEqual(await readValues(client), { big: BIG, medium: MEDIUM, kept: MEDIUM });
  });
});
