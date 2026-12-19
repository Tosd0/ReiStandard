/** 测试用的假服务端：换掉 fetch、记下每次请求，并能把两层压缩和信封都还原出来。 */

import { createDecipheriv } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { ReiClient } from '../../src/index.js';

export const USER = '550e8400-e29b-41d4-a716-446655440000';
export const USER_KEY_HEX = 'ab'.repeat(32);
const KEY = Buffer.from(USER_KEY_HEX, 'hex');

export async function withFetch(impl, run) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

/** 已经拿到 userKey 的 client。`serverFeatures` 默认 `[]`：不压缩也不探测。 */
export async function makeClient(config = {}) {
  const client = new ReiClient({ baseUrl: 'https://w.dev', userId: USER, serverFeatures: [], ...config });
  await withFetch(async (url) => (String(url).endsWith('/get-user-key')
    ? Response.json({ success: true, data: { userKey: USER_KEY_HEX } })
    : Response.json({ success: false, error: { message: 'probe refused' } }, { status: 500 })), () => client.init());
  return client;
}

const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

/** 还原一次请求：`http` / `envelope` 说明那一层压没压，`payload` 是最终的 JSON。 */
export function readRequest({ init }) {
  const raw = Buffer.from(init.body);
  const http = init.headers['Content-Encoding'] === 'gzip';
  const body = JSON.parse(http ? gunzipSync(raw) : raw);
  if (init.headers['X-Payload-Encrypted'] !== 'true') return { http, envelope: false, payload: body };
  const plain = openEnvelope(body);
  return { http, envelope: isGzip(plain), payload: JSON.parse(isGzip(plain) ? gunzipSync(plain) : plain) };
}

/** 信封 → 明文字节（不解 gzip）。不用 SDK 自己的解密，免得两边错到一块去。 */
export function openEnvelope({ iv, authTag, encryptedData }) {
  const decipher = createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encryptedData, 'base64')), decipher.final()]);
}
