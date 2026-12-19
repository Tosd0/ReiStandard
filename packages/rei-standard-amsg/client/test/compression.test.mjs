/**
 * 传输压缩：对端能力从哪来、两层压缩各在什么时候生效、压坏了怎么办、服务端读不懂时的
 * 重发，以及给宿主复用的 encryptPayload / decryptPayload / request。
 */

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ReiClient } from '../src/index.js';
import { USER, USER_KEY_HEX, makeClient, openEnvelope, readRequest, withFetch } from './helpers/fake-server.mjs';

const ok = () => Response.json({ success: true, data: {} });
const BIG = { text: '今天天气不错，适合出门。'.repeat(400) };
const ENVELOPE = ['envelope-gzip'];
const HTTP = ['gzip-request-body'];
const BOTH = [...ENVELOPE, ...HTTP];
const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** 发一次 scheduleMessage，返回记下的请求。 */
async function capture(client, run = () => client.scheduleMessage({ ...BIG }), respond = ok) {
  const calls = [];
  const result = await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return respond(calls.length, url);
  }, run);
  return { calls, result };
}

async function withCompressionStream(replacement, run) {
  const original = globalThis.CompressionStream;
  globalThis.CompressionStream = replacement;
  try {
    return await run();
  } finally {
    globalThis.CompressionStream = original;
  }
}

/** 正常压完再用 `damage` 改坏产出的 CompressionStream。 */
const damagedStream = (damage) => class {
  constructor() {
    const chunks = [];
    return new TransformStream({
      transform(chunk) { chunks.push(chunk); },
      flush(controller) { controller.enqueue(new Uint8Array(damage(gzipSync(Buffer.concat(chunks))))); },
    });
  }
};
const DAMAGE = {
  缺尾部: (gz) => gz.subarray(0, gz.length - 8),
  'CRC 错': (gz) => { gz[gz.length - 8] ^= 1; return gz; },
  'ISIZE 错': (gz) => { gz[gz.length - 4] ^= 1; return gz; },
  '头魔数错': (gz) => { gz[2] = 0; return gz; },
};

// ─── 对端能力 ───────────────────────────────────────────────────

test('features 未知：后台只探测一次、不等它，业务请求照常不压缩发出', async () => {
  const client = new ReiClient({ baseUrl: 'https://w.dev', userId: USER });
  const urls = [];
  await withFetch(async (url, init) => {
    urls.push(String(url));
    if (String(url).endsWith('/capabilities')) return new Promise(() => {});
    if (String(url).endsWith('/get-user-key')) return Response.json({ success: true, data: { userKey: USER_KEY_HEX } });
    const seen = readRequest({ init });
    assert.deepEqual([seen.http, seen.envelope], [false, false]);
    return ok();
  }, async () => {
    await client.init();
    assert.deepEqual(await client.scheduleMessage({ ...BIG }), { success: true, data: {} });
    await client.syncClientState([{ namespace: 'n', key: 'k', value: BIG.text, updatedAt: 1 }]);
  });
  assert.equal(client.getKnownServerFeatures(), null);
  assert.deepEqual(urls, ['get-user-key', 'capabilities', 'schedule-message', 'client-state'].map((p) => `https://w.dev/${p}`));
});

test('没有 init() 也会在第一次发请求时探测，探到之后开始压缩', async () => {
  const client = new ReiClient({ baseUrl: 'https://w.dev', userId: USER });
  const { calls } = await capture(client, async () => {
    const send = () => client.request('/x', { payload: BIG, encrypt: false });
    await send();
    await settle();
    await send();
  }, (_, url) => (String(url).endsWith('/capabilities')
    ? Response.json({ success: true, serverVersion: '1', features: BOTH })
    : ok()));
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/x', '/capabilities', '/x']);
  assert.equal(calls[0].init.headers['Content-Encoding'], undefined);
  assert.equal(calls[2].init.headers['X-Response-Encrypted'], 'true, gzip');
});

test('探测失败不影响业务请求、没有 unhandledRejection，60 秒内不重探', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  try {
    for (const failure of [
      () => { throw new TypeError('offline'); },
      () => Response.json({ success: false, error: { message: 'boom' } }, { status: 500 }),
      () => new Response('<html>Bad Gateway</html>', { status: 502 }),
    ]) {
      const client = new ReiClient({ baseUrl: 'https://w.dev', userId: USER });
      let probes = 0;
      await withFetch(async (url) => {
        if (!String(url).endsWith('/capabilities')) return ok();
        probes++;
        return failure();
      }, async () => {
        const send = async () => {
          assert.deepEqual(await client.request('/x', { payload: {}, encrypt: false }), { success: true, data: {} });
          await settle();
        };
        await send();
        mock.timers.tick(59_000);
        await send();
        assert.equal(probes, 1);
        assert.equal(client.getKnownServerFeatures(), null);
        mock.timers.tick(1_000);
        await send();
        assert.equal(probes, 2);
      });
    }
  } finally {
    mock.timers.reset();
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test('serverFeatures / setServerFeatures() 给过就不探测，且立刻生效', async () => {
  const client = await makeClient({ serverFeatures: ENVELOPE });
  assert.deepEqual(client.getKnownServerFeatures(), ENVELOPE);
  const first = await capture(client);
  assert.equal(first.calls.length, 1);
  assert.equal(readRequest(first.calls[0]).envelope, true);

  client.setServerFeatures([]);
  const second = await capture(client);
  assert.equal(second.calls.length, 1);
  assert.equal(readRequest(second.calls[0]).envelope, false);

  client.setServerFeatures(null);
  assert.equal(client.getKnownServerFeatures(), null);
  assert.equal((await capture(client)).calls.length, 2, '回到未知之后重新探测');
  assert.throws(() => client.setServerFeatures('envelope-gzip'), TypeError);
});

test('getCapabilities() 的结果会记下来；null 记成空集合，不再探测', async () => {
  const client = await makeClient();
  client.setServerFeatures(null);
  await withFetch(async () => Response.json({ success: true, features: ENVELOPE }), () => client.getCapabilities());
  assert.deepEqual(client.getKnownServerFeatures(), ENVELOPE);

  for (const page of [new Response('nope', { status: 404 }), new Response('<html>', { status: 200 })]) {
    client.setServerFeatures(null);
    await withFetch(async () => page, async () => assert.equal(await client.getCapabilities(), null));
    assert.deepEqual(client.getKnownServerFeatures(), []);
    assert.equal((await capture(client)).calls.length, 1);
  }
});

test('限流、鉴权、网关这类非 JSON 错误页说明不了版本：保持未知，之后仍会再探测', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  try {
    for (const status of [403, 429, 502]) {
      const client = await makeClient();
      client.setServerFeatures(null);
      await withFetch(async () => new Response('slow down', { status }),
        async () => assert.equal(await client.getCapabilities(), null));
      assert.equal(client.getKnownServerFeatures(), null);
      mock.timers.tick(60_000);
      assert.equal((await capture(client)).calls.length, 2);
    }
  } finally {
    mock.timers.reset();
  }
});

test('探测回来得晚，不会盖掉宿主中途设的 features', async () => {
  const client = new ReiClient({ baseUrl: 'https://w.dev', userId: USER });
  let answer;
  await withFetch(() => new Promise((resolve) => { answer = resolve; }), async () => {
    const probing = client.getCapabilities();
    client.setServerFeatures([]);
    answer(Response.json({ success: true, features: ENVELOPE }));
    await probing;
  });
  assert.deepEqual(client.getKnownServerFeatures(), []);
});

// ─── 两层压缩 ───────────────────────────────────────────────────

test('信封压缩：大明文压，小明文不压', async () => {
  const client = await makeClient({ serverFeatures: ENVELOPE });
  for (const [payload, compressed] of [[{ ...BIG }, true], [{ text: 'hi' }, false]]) {
    const { calls } = await capture(client, () => client.scheduleMessage(payload));
    const seen = readRequest(calls[0]);
    assert.deepEqual([seen.envelope, seen.http], [compressed, false]);
    assert.deepEqual(seen.payload, payload);
  }
});

test('压完并不更小就发原文，也不再试备用函数', async () => {
  const gzip = mock.fn((bytes) => new Uint8Array(gzipSync(bytes)));
  const client = await makeClient({ serverFeatures: BOTH, compression: { gzip } });
  // level 0 只包一层壳：产出完整、但比原文大，等价于压不动的高熵内容。
  const stored = damagedStream((gz) => gzipSync(gunzipSync(gz), { level: 0 }));
  const payload = { text: randomBytes(20_000).toString('base64') };
  const { calls } = await withCompressionStream(stored, () => capture(client, () => client.scheduleMessage(payload)));
  const seen = readRequest(calls[0]);
  assert.deepEqual([seen.envelope, seen.http], [false, false]);
  assert.deepEqual(seen.payload, payload);
  assert.equal(gzip.mock.callCount(), 0);
});

test('HTTP 层压缩：达到阈值才带 Content-Encoding；两层叠加也能还原', async () => {
  const client = await makeClient({ serverFeatures: HTTP, compression: { http: true } });
  const large = readRequest((await capture(client)).calls[0]);
  assert.deepEqual([large.http, large.envelope, large.payload.text], [true, false, BIG.text]);
  const small = readRequest((await capture(client, () => client.scheduleMessage({ text: 'hi' }))).calls[0]);
  assert.equal(small.http, false);

  client.setServerFeatures(BOTH);
  const payload = { text: randomBytes(20_000).toString('base64') };
  const { calls } = await capture(client, () => client.scheduleMessage(payload));
  assert.deepEqual(readRequest(calls[0]), { http: true, envelope: true, payload });
});

test('compress: false：只有这一次请求不压缩、不声明能收 gzip，别的请求照常', async () => {
  const client = await makeClient({ serverFeatures: BOTH, compression: { http: true } });
  const big = [{ namespace: 'n', key: 'k', value: BIG.text, updatedAt: 1 }];
  const plain = [
    () => client.putClientState(big, { compress: false }),
    () => client.syncClientState(big, { compress: false }),
    () => client.request('/x', { payload: BIG, compress: false }),
  ];
  for (const run of plain) {
    const { calls } = await capture(client, run);
    const sent = readRequest(calls[0]);
    assert.deepEqual([sent.http, sent.envelope], [false, false]);
    assert.notEqual(calls[0].init.headers['X-Response-Encrypted'], 'true, gzip');
  }
  // 重复文本压完的信封远小于 HTTP 层的阈值，所以这里只看信封这一层。
  assert.equal(readRequest((await capture(client, () => client.putClientState(big))).calls[0]).envelope, true);
});

test('阈值可配，恰好等于阈值就压', async () => {
  const payload = { text: 'a'.repeat(100) };
  const size = JSON.stringify(payload).length;
  for (const [threshold, compressed] of [[size, true], [size + 1, false]]) {
    const client = await makeClient({ serverFeatures: ENVELOPE, compression: { envelopeThresholdBytes: threshold } });
    const { calls } = await capture(client, () => client.scheduleMessage(payload));
    assert.equal(readRequest(calls[0]).envelope, compressed);
  }
});

for (const [name, damage] of Object.entries(DAMAGE)) {
  test(`CompressionStream 产出${name}：有好的备用函数就用它，没有或也是坏的就发原文`, async () => {
    const good = (bytes) => new Uint8Array(gzipSync(bytes));
    const bad = async (bytes) => new Uint8Array(damage(gzipSync(bytes)));
    for (const [gzip, compressed] of [[undefined, false], [bad, false], [good, true]]) {
      const client = await makeClient({ serverFeatures: BOTH, compression: { gzip } });
      const { calls } = await withCompressionStream(damagedStream(damage), () => capture(client));
      const seen = readRequest(calls[0]);
      assert.equal(seen.envelope, compressed);
      assert.deepEqual(seen.payload, BIG);
      if (!compressed) assert.equal(seen.http, false);
    }
  });
}

test('没有 CompressionStream：用注入函数；没注入就发原文', async () => {
  await withCompressionStream(undefined, async () => {
    const plain = await makeClient({ serverFeatures: ENVELOPE });
    assert.equal(readRequest((await capture(plain)).calls[0]).envelope, false);
    const injected = await makeClient({
      serverFeatures: ENVELOPE, compression: { gzip: async (bytes) => new Uint8Array(gzipSync(bytes)) },
    });
    const seen = readRequest((await capture(injected)).calls[0]);
    assert.equal(seen.envelope, true);
    assert.deepEqual(seen.payload, BIG);
  });
});

test('compression: false：两层都不压，响应头仍是 true', async () => {
  const client = await makeClient({ serverFeatures: BOTH, compression: false });
  const write = readRequest((await capture(client)).calls[0]);
  assert.deepEqual([write.envelope, write.http], [false, false]);
  const { calls } = await capture(client, () => client.listMessages());
  assert.equal(calls[0].init.headers['X-Response-Encrypted'], 'true');
});

test('compression 配置不合法时构造就抛错', () => {
  for (const compression of [{ envelopeThresholdBytes: -1 }, { httpThresholdBytes: 'x' }, { maxDecompressedBytes: NaN }, { gzip: 'x' }, { http: 'yes' }]) {
    assert.throws(() => new ReiClient({ baseUrl: 'https://w.dev', userId: USER, compression }), TypeError);
  }
});

test('instant 线不受影响：信封不压缩、不带 Content-Encoding、不触发探测', async () => {
  const client = await makeClient({ serverFeatures: BOTH });
  const { calls } = await capture(client, () => client.sendInstant({ ...BIG }));
  assert.equal(calls[0].init.headers['Content-Encoding'], undefined);
  assert.equal(readRequest(calls[0]).envelope, false);
  client.setServerFeatures(null);
  assert.equal((await capture(client, () => client.sendInstant({ ...BIG }))).calls.length, 1);
});

// ─── 响应方向 ───────────────────────────────────────────────────

const gzippedResponse = async (client, data) => Response.json({
  success: true, encrypted: true, version: 1, data: await client.encryptPayload(data, { gzip: true }),
});

test('X-Response-Encrypted：确认对端支持才声明 gzip；压缩的响应能解开', async () => {
  const client = await makeClient({ serverFeatures: ENVELOPE });
  const reads = [
    () => client.listMessages(),
    () => client.getMessage('u'),
    () => client.getClientState('n'),
    () => client.getOutbox(),
    () => client.getCloudDataSummary(),
    () => client.request('/x', { method: 'GET' }),
  ];
  for (const read of reads) {
    const { calls, result } = await capture(client, read, () => gzippedResponse(client, BIG));
    assert.equal(calls[0].init.headers['X-Response-Encrypted'], 'true, gzip');
    assert.deepEqual(result.data, BIG);
  }
  client.setServerFeatures([]);
  for (const read of reads) {
    assert.equal((await capture(client, read)).calls[0].init.headers['X-Response-Encrypted'], 'true');
  }
});

test('没有 DecompressionStream 时不声明能收 gzip', async () => {
  const client = await makeClient({ serverFeatures: ENVELOPE });
  const original = globalThis.DecompressionStream;
  globalThis.DecompressionStream = undefined;
  try {
    const { calls } = await capture(client, () => client.listMessages());
    assert.equal(calls[0].init.headers['X-Response-Encrypted'], 'true');
  } finally {
    globalThis.DecompressionStream = original;
  }
});

test('解压后超过 maxDecompressedBytes 抛错，恰好等于上限放行', async () => {
  const size = Buffer.byteLength(JSON.stringify(BIG));
  const roomy = await makeClient({ compression: { maxDecompressedBytes: size } });
  const envelope = await roomy.encryptPayload(BIG, { gzip: true });
  assert.deepEqual(await roomy.decryptPayload(envelope), BIG);
  const tight = await makeClient({ compression: { maxDecompressedBytes: size - 1 } });
  const cancel = mock.method(ReadableStreamDefaultReader.prototype, 'cancel');
  try {
    await assert.rejects(() => tight.decryptPayload(envelope), { code: 'DECOMPRESSED_TOO_LARGE' });
    assert.equal(cancel.mock.callCount(), 1, '超限后停掉解压流');
  } finally {
    cancel.mock.restore();
  }
});

// ─── 兜底重发 ───────────────────────────────────────────────────

const refusal = (status, code) => Response.json({ success: false, error: { code, message: 'x' } }, { status });

test('压缩过的请求被回「读不懂」：不压缩重发一次，features 回到未知', async () => {
  for (const [features, status, code] of [
    [ENVELOPE, 400, 'INVALID_PAYLOAD_FORMAT'],
    [ENVELOPE, 400, 'DECRYPTION_FAILED'],
    [HTTP, 400, 'INVALID_JSON'],
    [BOTH, 415, 'WHATEVER'],
  ]) {
    const client = await makeClient({ serverFeatures: features, compression: { http: true } });
    const { calls, result } = await capture(client, undefined, (n) => (n === 1 ? refusal(status, code) : ok()));
    assert.deepEqual(result, { success: true, data: {} });
    assert.equal(calls.length, 2);
    const retried = readRequest(calls[1]);
    assert.deepEqual([retried.http, retried.envelope], [false, false]);
    assert.deepEqual(retried.payload, readRequest(calls[0]).payload);
    assert.equal(client.getKnownServerFeatures(), null);
    assert.equal((await capture(client)).calls.length, 1, '不会马上又探测、又压缩、又失败一轮');
  }
});

test('重发仍是同类错误：只重发一次，原样返回，features 留着', async () => {
  const client = await makeClient({ serverFeatures: BOTH });
  const { calls, result } = await capture(client, undefined, () => refusal(400, 'INVALID_PAYLOAD_FORMAT'));
  assert.equal(calls.length, 2);
  assert.equal(result.error.code, 'INVALID_PAYLOAD_FORMAT');
  assert.deepEqual(client.getKnownServerFeatures(), BOTH);
});

test('没压缩的请求、以及别的业务错误，都不重发', async () => {
  const client = await makeClient({ serverFeatures: BOTH });
  const small = await capture(client, () => client.scheduleMessage({ text: 'hi' }), () => refusal(400, 'INVALID_PAYLOAD_FORMAT'));
  assert.equal(small.calls.length, 1);
  for (const [status, code] of [[400, 'INVALID_PARAMETERS'], [500, 'INVALID_JSON'], [409, 'DECRYPTION_FAILED']]) {
    assert.equal((await capture(client, undefined, () => refusal(status, code))).calls.length, 1);
  }
});

test('压缩后超过服务端解压上限（413 REQUEST_BODY_TOO_LARGE）：不压缩重发，features 留着', async () => {
  const client = await makeClient({ serverFeatures: BOTH });
  const tooLarge = () => refusal(413, 'REQUEST_BODY_TOO_LARGE');
  const { calls, result } = await capture(client, undefined, (n) => (n === 1 ? tooLarge() : ok()));
  assert.equal(result.success, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(readRequest(calls[1]), { http: false, envelope: false, payload: BIG });
  assert.deepEqual(client.getKnownServerFeatures(), BOTH);

  const other = await capture(client, undefined, () => refusal(413, 'PROXY_LIMIT'));
  assert.equal(other.calls.length, 1, '别的 413 不重发');
});

test('兜底重发仍然透传 signal，且不再声明能收 gzip', async () => {
  const client = await makeClient({ serverFeatures: BOTH });
  const { signal } = new AbortController();
  const { calls } = await capture(client, () => client.request('/x', { payload: BIG, signal }),
    (n) => (n === 1 ? refusal(400, 'INVALID_JSON') : ok()));
  assert.deepEqual(calls.map((c) => c.init.headers['X-Response-Encrypted']), ['true, gzip', 'true']);
  assert.deepEqual(calls.map((c) => c.init.signal === signal), [true, true]);
});

// ─── HTTP 层与 CORS ──────────────────────────────────────────────

const ORIGIN_A = 'https://a.dev';
const ORIGIN_B = 'https://b.dev/api';
const post = (client, baseUrl = ORIGIN_A) => client.request('/x', { payload: BIG, baseUrl });
const put = (client, options) => client.request('/x', { method: 'PUT', payload: BIG, baseUrl: ORIGIN_A, ...options });
const hasEncoding = ({ init }) => 'Content-Encoding' in init.headers;
const offline = () => { throw new TypeError('Failed to fetch'); };
/** 预检不放行 Content-Encoding 的部署：带这个头就是网络错误。 */
const corsBlocked = (calls) => (hasEncoding(calls.at(-1)) ? offline() : ok());

/** 跑 `run`，返回每次 fetch 带没带 Content-Encoding；抛错记在 `error`。 */
async function encodings(run, respond = ok) {
  const calls = [];
  const [outcome] = await Promise.allSettled([withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return respond(calls);
  }, run)]);
  return { calls, sent: calls.map(hasEncoding), error: outcome.reason, result: outcome.value };
}

test('自动：未知时 POST 不压；PUT 拿到响应（哪怕是 500）就算证实，之后 POST 开始压', async () => {
  const client = await makeClient({ serverFeatures: HTTP });
  assert.deepEqual((await encodings(() => post(client))).sent, [false]);
  assert.deepEqual((await encodings(() => put(client), () => refusal(500, 'X'))).sent, [true]);
  assert.deepEqual((await encodings(() => post(client))).sent, [true]);
  assert.deepEqual((await encodings(() => put(client, { method: 'PATCH' }))).sent, [true]);
});

test('自动：PUT / DELETE 预检过不去时去掉这个头补发，信封不变；补发成功后都不再压', async () => {
  for (const method of ['PUT', 'DELETE', 'put']) {
    const client = await makeClient({ serverFeatures: BOTH });
    const payload = { text: randomBytes(20_000).toString('base64') };
    const first = await encodings(() => put(client, { method, payload }), corsBlocked);
    assert.deepEqual(first.sent, [true, false]);
    assert.equal(first.result.success, true);
    assert.equal(gunzipSync(first.calls[0].init.body).toString(), first.calls[1].init.body, '同一个信封');
    assert.equal(readRequest(first.calls[1]).envelope, true);
    assert.deepEqual((await encodings(() => put(client, { payload }))).sent, [false]);
    assert.deepEqual((await encodings(() => client.request('/x', { payload, baseUrl: ORIGIN_A }))).sent, [false]);
  }
});

test('自动：补发也是网络错误就当断网，照抛、不记状态', async () => {
  const client = await makeClient({ serverFeatures: HTTP });
  const down = await encodings(() => put(client), offline);
  assert.deepEqual(down.sent, [true, false]);
  assert.match(down.error.message, /Failed to fetch/);
  assert.deepEqual((await encodings(() => put(client))).sent, [true]);
});

test('自动：证实可用后网络错误照抛，不补发也不停用', async () => {
  const client = await makeClient({ serverFeatures: HTTP });
  await encodings(() => put(client));
  for (const send of [put, post]) {
    const down = await encodings(() => send(client), offline);
    assert.deepEqual(down.sent, [true]);
    assert.match(down.error.message, /Failed to fetch/);
  }
  assert.deepEqual((await encodings(() => put(client))).sent, [true]);
});

test('自动：并发请求先证实了可用，补发成功也不会把它改成不可用', async () => {
  const client = await makeClient({ serverFeatures: HTTP });
  await encodings(() => put(client), async (calls) => {
    if (calls.length === 1) offline();
    if (calls.length === 2) await put(client); // 补发还没回来，另一个压缩请求拿到了响应
    return ok();
  });
  assert.deepEqual((await encodings(() => post(client))).sent, [true]);
});

test('自动：调用方自己取消的不补发、不记状态', async () => {
  const client = await makeClient({ serverFeatures: HTTP });
  const aborted = await encodings(() => put(client, { signal: AbortSignal.abort() }),
    (calls) => { throw calls[0].init.signal.reason; });
  assert.deepEqual(aborted.sent, [true]);
  assert.equal(aborted.error.name, 'AbortError');
  assert.deepEqual((await encodings(() => put(client))).sent, [true]);
});

test('自动：不同 origin 各记各的，同 origin 的不同路径共用', async () => {
  const client = await makeClient({ serverFeatures: HTTP });
  await encodings(() => put(client), corsBlocked);
  assert.deepEqual((await encodings(() => post(client, ORIGIN_B))).sent, [false], 'B 还未知');
  assert.deepEqual((await encodings(() => put(client, { baseUrl: ORIGIN_B }))).sent, [true]);
  assert.deepEqual((await encodings(() => post(client, 'https://b.dev/other'))).sent, [true]);
  assert.deepEqual((await encodings(() => put(client))).sent, [false], 'A 仍不可用');
});

test('自动：相对路径的 baseUrl 也能记状态；内置方法遵守同一套规则', async () => {
  const client = await makeClient({ serverFeatures: HTTP, baseUrl: '/api/v1' });
  const schedule = () => client.scheduleMessage({ ...BIG });
  assert.deepEqual((await encodings(schedule)).sent, [false]);
  await encodings(() => client.putClientState([{ namespace: 'n', key: 'k', value: BIG.text, updatedAt: 1 }]));
  assert.deepEqual((await encodings(schedule)).sent, [true]);
});

test('http: true：POST 第一次就压，网络错误照抛不补发；http: false：一直不压', async () => {
  for (const send of [post, put]) {
    const on = await makeClient({ serverFeatures: HTTP, compression: { http: true } });
    assert.deepEqual((await encodings(() => send(on), offline)).sent, [true]);
    assert.deepEqual((await encodings(() => send(on))).sent, [true]);
  }
  const off = await makeClient({ serverFeatures: HTTP, compression: { http: false } });
  assert.deepEqual((await encodings(() => put(off))).sent, [false]);
});

// ─── encryptPayload / decryptPayload / request ───────────────────

test('encryptPayload / decryptPayload 往返；gzip 选项能强制开关；_encrypt 不压缩', async () => {
  const client = await makeClient({ serverFeatures: ENVELOPE });
  const json = JSON.stringify(BIG);
  for (const input of [BIG, json]) {
    const envelope = await client.encryptPayload(input);
    assert.deepEqual(Object.keys(envelope).sort(), ['authTag', 'encryptedData', 'iv']);
    assert.equal(isGzip(openEnvelope(envelope)), true);
    assert.deepEqual(await client.decryptPayload(envelope), BIG);
  }
  assert.equal(openEnvelope(await client.encryptPayload(BIG, { gzip: false })).toString(), json);
  assert.equal(openEnvelope(await client._encrypt(json)).toString(), json);

  client.setServerFeatures([]);
  assert.equal(openEnvelope(await client.encryptPayload(BIG)).toString(), json);
  assert.equal(isGzip(openEnvelope(await client.encryptPayload(BIG, { gzip: true }))), true);
  await assert.rejects(() => client.encryptPayload(undefined), TypeError);
  const fresh = new ReiClient({ baseUrl: 'https://w.dev', userId: USER });
  await assert.rejects(() => fresh.encryptPayload({}), /Not initialised/);
  await assert.rejects(() => fresh.decryptPayload({}), /Not initialised/);
});

test('request()：默认 POST 加密，带鉴权头，自动解开加密响应', async () => {
  const client = await makeClient({ serverToken: 's3cret' });
  const { calls, result } = await capture(client, () => client.request('/my-route', {
    payload: { a: 1 }, headers: { Authorization: 'Bearer x', 'X-User-Id': 'spoofed' },
  }), () => gzippedResponse(client, BIG));
  assert.equal(calls[0].url, 'https://w.dev/my-route');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].init.headers, {
    authorization: 'Bearer x',
    'X-User-Id': USER,
    'X-Client-Token': 's3cret',
    'X-Response-Encrypted': 'true',
    'X-Encryption-Version': '1',
    'X-Payload-Encrypted': 'true',
    'Content-Type': 'application/json',
  });
  assert.deepEqual(readRequest(calls[0]).payload, { a: 1 });
  assert.deepEqual(result, { success: true, encrypted: true, version: 1, data: BIG });
});

test('request()：宿主的头不分大小写地让位给 SDK 的，收普通对象也收 Headers', async () => {
  const client = await makeClient({ serverToken: 's3cret' });
  const given = {
    'content-type': 'text/plain', 'x-user-id': 'spoofed', 'x-client-token': 'spoofed', 'x-payload-encrypted': 'no', 'X-Trace': 't1',
  };
  for (const headers of [given, new Headers(given)]) {
    const { calls } = await capture(client, () => client.request('/x', { payload: {}, headers }));
    const sent = new Headers(calls[0].init.headers);
    assert.deepEqual(['content-type', 'x-user-id', 'x-client-token', 'x-payload-encrypted', 'x-trace'].map((n) => sent.get(n)),
      ['application/json', USER, 's3cret', 'true', 't1']);
    assert.equal(calls[0].init.headers['X-User-Id'], USER);
  }
});

test('request()：query、baseUrl、GET 无 body、signal', async () => {
  const client = await makeClient();
  const { signal } = new AbortController();
  const { calls } = await capture(client, async () => {
    await client.request('list', {
      method: 'GET', baseUrl: 'https://other.dev/api/', signal,
      query: { q: 'a b', n: 0, flag: false, skip: undefined, none: null },
    });
    await client.request('/list?x=1', { method: 'GET', query: { y: 2 } });
  });
  assert.equal(calls[0].url, 'https://other.dev/api/list?q=a+b&n=0&flag=false');
  assert.equal(calls[0].init.signal, signal);
  assert.equal('body' in calls[0].init, false);
  assert.equal('Content-Type' in calls[0].init.headers, false);
  assert.equal(calls[1].url, 'https://w.dev/list?x=1&y=2');
});

test('request()：encrypt: false 发明文 JSON，不需要 init()', async () => {
  const client = new ReiClient({ baseUrl: 'https://w.dev', userId: USER, serverFeatures: [] });
  const { calls } = await capture(client, () => client.request('/x', { payload: { a: 1 }, encrypt: false }));
  assert.equal(calls[0].init.body, '{"a":1}');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal('X-Payload-Encrypted' in calls[0].init.headers, false);
});

test('request()：decryptResponse: false 留着信封；rawResponse 返回没读过的 Response', async () => {
  const client = await makeClient({ serverFeatures: ENVELOPE });
  const respond = () => gzippedResponse(client, BIG);
  const kept = await capture(client, () => client.request('/x', { decryptResponse: false }), respond);
  assert.deepEqual(await client.decryptPayload(kept.result.data), BIG);
  const raw = await capture(client, () => client.request('/x', { rawResponse: true }), respond);
  assert.ok(raw.result instanceof Response);
  assert.deepEqual(await client.decryptPayload((await raw.result.json()).data), BIG);

  // 兜底判断读过一遍 400 的 body，交给调用方的那份仍要能读。
  const failed = await capture(client, () => client.request('/x', { payload: BIG, rawResponse: true }),
    () => refusal(400, 'BUSINESS_ERROR'));
  assert.equal((await failed.result.json()).error.code, 'BUSINESS_ERROR');
});

test('request()：非 JSON 响应带 status 抛 NON_JSON_RESPONSE；maxPayloadBytes 生效', async () => {
  const client = await makeClient({ maxPayloadBytes: 10 });
  await withFetch(async () => new Response('<html>', { status: 502 }), () => assert.rejects(
    () => client.request('/x', { payload: {} }), { code: 'NON_JSON_RESPONSE', status: 502 }));
  await withFetch(async () => { throw new Error('must not reach the network'); }, () => assert.rejects(
    () => client.request('/x', { payload: { text: 'too long' } }),
    (err) => err.code === 'PAYLOAD_TOO_LARGE_LOCAL' && err.details.method === 'request'));
});

// ─── getMessage ─────────────────────────────────────────────────

test('getMessage()：只有显式 includeMetadata: false 才加参数；老服务端照旧带 metadata 就原样返回', async () => {
  const client = await makeClient();
  const task = { uuid: 'u/1', metadata: { keep: true } };
  const { calls, result } = await capture(client, async () => {
    await client.getMessage('u/1');
    await client.getMessage('u/1', { includeMetadata: true });
    return client.getMessage('u/1', { includeMetadata: false });
  }, async () => Response.json({ success: true, encrypted: true, data: await client.encryptPayload({ task }) }));
  assert.deepEqual(calls.map((c) => c.url), [
    'https://w.dev/message?id=u%2F1',
    'https://w.dev/message?id=u%2F1',
    'https://w.dev/message?id=u%2F1&includeMetadata=false',
  ]);
  assert.deepEqual(result.data, { task });
});
