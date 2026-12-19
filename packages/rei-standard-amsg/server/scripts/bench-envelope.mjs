/**
 * 加密信封压缩的本地基准：服务端解一份请求、压一份响应各花多久，线上各多少字节。
 *
 *   node scripts/bench-envelope.mjs
 *
 * 数字是本机 Node 的墙钟中位数，用来比较几种形态的相对快慢，不等于 Worker 上的 CPU 时间。
 */

import { gzipSync } from 'node:zlib';
import { decryptPayload, deriveUserEncryptionKey, encryptPayload } from '../src/server/lib/encryption.js';
import { readRequestBody } from '../src/server/lib/request.js';

const key = await deriveUserEncryptionKey('bench-user', 'a'.repeat(64));

// 不设体积上限：大载荷的压缩耗时正是要量的。
const GZIP = { gzip: true, gzipMaxBytes: Infinity };

/** 聊天记录形状的 JSON：键名重复、正文取自一个小词库，压缩率接近真实对话。 */
function chatJson(targetBytes) {
  const words = '今天 天气 不错 我们 出去 走走 吧 晚上 想吃 火锅 还是 烧烤 你 觉得 呢 刚刚 开会 有点 累 哈哈 meeting later coffee'.split(' ');
  let seed = 42;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const messages = [];
  for (let bytes = 0; bytes < targetBytes;) {
    const message = {
      id: Math.floor(random() * 1e9), role: random() > 0.5 ? 'user' : 'assistant', timestamp: 1700000000000 + messages.length * 60000,
      content: Array.from({ length: 12 + Math.floor(random() * 20) }, () => words[Math.floor(random() * words.length)]).join(''),
    };
    bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
    messages.push(message);
  }
  return { messages };
}

function randomBase64(bytes) {
  const out = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(i + 65536, bytes)));
  return out.toString('base64').slice(0, bytes);
}

const payloads = {
  '16 KB 重复 JSON': chatJson(16 * 1024),
  '1 MiB JSON': chatJson(1024 * 1024),
  '2 MiB base64 value': { entries: [{ namespace: 'images', key: 'k', value: randomBase64(2 * 1024 * 1024), updatedAt: 1700000000000 }] },
};

async function median(fn, rounds) {
  const times = [];
  for (let i = -3; i < rounds; i++) { // 前 3 轮预热不计
    const start = performance.now();
    await fn();
    if (i >= 0) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return Number(times[times.length >> 1].toFixed(2));
}

/** 服务端收一份请求的全过程：读正文 → JSON.parse → 解密（含解压）→ JSON.parse。 */
async function receive(body, headers) {
  const read = await readRequestBody(new Request('https://bench.invalid', { method: 'POST', headers, body }));
  return decryptPayload(JSON.parse(read.body), key);
}

const table = [];
for (const [name, payload] of Object.entries(payloads)) {
  const rounds = JSON.stringify(payload).length > 100_000 ? 40 : 300;
  const plain = JSON.stringify(await encryptPayload(payload, key));
  const zipped = JSON.stringify(await encryptPayload(payload, key, GZIP));
  const shapes = [
    ['不压缩', plain, {}, {}],
    ['信封压缩', zipped, {}, GZIP],
    ['信封压缩 + HTTP gzip', gzipSync(zipped), { 'Content-Encoding': 'gzip' }, null],
    ['只有 HTTP gzip', gzipSync(plain), { 'Content-Encoding': 'gzip' }, null],
  ];
  for (const [shape, body, headers, encryptOptions] of shapes) {
    table.push({
      载荷: name,
      形态: shape,
      明文字节: Buffer.byteLength(JSON.stringify(payload)),
      线上字节: Buffer.byteLength(body),
      '解请求 ms': await median(() => receive(body, headers), rounds),
      'encryptPayload ms': encryptOptions ? await median(() => encryptPayload(payload, key, encryptOptions), rounds) : '-',
    });
  }
}
console.table(table);
