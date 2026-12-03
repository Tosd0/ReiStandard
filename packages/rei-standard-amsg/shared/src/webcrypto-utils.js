/**
 * Runtime-neutral crypto + encoding helpers.
 *
 * Everything in here is implemented on top of WHATWG-standard primitives
 * (`globalThis.crypto.subtle`, `TextEncoder`, `Uint8Array`) so the code
 * runs on Cloudflare Workers, Vercel Edge, Netlify Edge, Deno, Bun, and
 * Node ≥ 20.3 with zero polyfills. amsg-instant 的 Node adapter 会在这些
 * 帮手被触达之前为 Node 18 部署 polyfill `globalThis.crypto`。
 *
 * 这是全生态唯一一份实现 — instant 的 `src/utils.js` 与 server 的
 * `lib/webcrypto-utils.js` 都薄薄地 re-export 这里，shared 内部的
 * webpush 模块也从这里 import。实现在独立模块 — shared 内部按主题
 * 拆文件，index 只负责聚合导出。
 */

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

/**
 * Coerce ArrayBuffer | Uint8Array | view → Uint8Array (no copy when possible).
 */
export function toUint8(buf) {
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  throw new TypeError('Expected ArrayBuffer / Uint8Array');
}

/**
 * Concatenate Uint8Arrays into a single Uint8Array.
 * @param {...(Uint8Array | ArrayBuffer | ArrayBufferView)} chunks
 * @returns {Uint8Array}
 */
export function concatBytes(...chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(toUint8(c), offset);
    offset += c.byteLength;
  }
  return out;
}

/** UTF-8 encode a string into a Uint8Array. */
export function utf8(str) {
  return TEXT_ENCODER.encode(String(str));
}

/** UTF-8 decode a Uint8Array / ArrayBuffer into a string. */
export function utf8Decode(buf) {
  return TEXT_DECODER.decode(toUint8(buf));
}

// base64 编码查表：每 3 字节查表写出 4 个 ASCII 字符，整段解码成字符串。
// 逐字节 `bin += String.fromCharCode(...)` 再 btoa 的老写法在几 MB 的回包上
// 是 CPU 大头；输出与 btoa 逐字相同（标准字母表、带 = 补齐）。
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_CODES = new Uint8Array(64);
for (let i = 0; i < 64; i++) BASE64_CODES[i] = BASE64_ALPHABET.charCodeAt(i);
const BASE64_PAD = 0x3d; // '='

/** Encode bytes as standard base64 (with padding). */
export function bytesToBase64(buf) {
  const bytes = toUint8(buf);
  const tail = bytes.length % 3;
  const full = bytes.length - tail;
  const out = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  let o = 0;
  for (let i = 0; i < full; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out[o++] = BASE64_CODES[v >> 18];
    out[o++] = BASE64_CODES[(v >> 12) & 63];
    out[o++] = BASE64_CODES[(v >> 6) & 63];
    out[o++] = BASE64_CODES[v & 63];
  }
  if (tail > 0) {
    const v = (bytes[full] << 16) | (tail === 2 ? bytes[full + 1] << 8 : 0);
    out[o++] = BASE64_CODES[v >> 18];
    out[o++] = BASE64_CODES[(v >> 12) & 63];
    out[o++] = tail === 2 ? BASE64_CODES[(v >> 6) & 63] : BASE64_PAD;
    out[o++] = BASE64_PAD;
  }
  return TEXT_DECODER.decode(out);
}

/** Encode bytes as base64url (no padding). */
export function bytesToBase64Url(buf) {
  return bytesToBase64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Decode base64url (with or without padding) → Uint8Array.
 * @param {string} input
 * @returns {Uint8Array}
 */
export function base64UrlToBytes(input) {
  const s = String(input).replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (s.length % 4)) % 4;
  const padded = s + '='.repeat(pad);
  const bin = (typeof atob === 'function')
    ? atob(padded)
    : Buffer.from(padded, 'base64').toString('binary');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Encode a JSON-serializable value as base64url (UTF-8 JSON). */
export function jsonToBase64Url(value) {
  return bytesToBase64Url(utf8(JSON.stringify(value)));
}

// hex 编解码查表。存储密文是 hex，每写 / 读 1 MiB 明文就要编 / 解 1 MiB，
// 逐字节 toString(16) + 字符串拼接、逐对 parseInt 曾是大值读写 CPU 的大头。
//
// 编码：每个字节查表得到两个 ASCII 字符（打包成一个 16 位数），整段写进
// Uint16Array 后按 UTF-8 解码成字符串。打包顺序跟着本机字节序走，所以先探测。
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const HEX_PAIR_CODES = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  const pair = i.toString(16).padStart(2, '0');
  const first = pair.charCodeAt(0);
  const second = pair.charCodeAt(1);
  HEX_PAIR_CODES[i] = IS_LITTLE_ENDIAN ? first | (second << 8) : (first << 8) | second;
}
// 解码：字节值（ASCII 字符码）→ 半字节值；不是 hex 数字的为 -1。
const HEX_NIBBLE_VALUES = new Int8Array(256).fill(-1);
for (let i = 0; i < 16; i++) {
  HEX_NIBBLE_VALUES[i.toString(16).charCodeAt(0)] = i;
  HEX_NIBBLE_VALUES[i.toString(16).toUpperCase().charCodeAt(0)] = i;
}

/** Encode bytes as lowercase hex. */
export function bytesToHex(buf) {
  const bytes = toUint8(buf);
  const pairs = new Uint16Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) pairs[i] = HEX_PAIR_CODES[bytes[i]];
  return TEXT_DECODER.decode(new Uint8Array(pairs.buffer));
}

/**
 * Decode a hex string into a Uint8Array.
 *
 * 行为与最早的逐对 `parseInt(hex.slice(...), 16)` 写法逐字节一致，包括不合法输入：
 * 长度是奇数时抛 RangeError（`new Uint8Array(1.5)`）；某一对不全是 hex 数字时那一对
 * 照旧交给 parseInt（`'0g'` → 0、`'zz'` → NaN → 0、`' f'` → 15）。
 *
 * 快路径：整串都是 ASCII hex 数字时，先 TextEncoder 成字节再查表。遇到任何别的字符
 * 就整串改走逐对的慢路径，保证上面那些边角行为不变。
 */
export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  if (typeof hex === 'string') {
    const codes = TEXT_ENCODER.encode(hex);
    // 字节数与字符数相等 = 全是 ASCII，codes[k] 就是第 k 个字符的字符码。
    if (codes.length === hex.length) {
      let ok = true;
      for (let i = 0; i < out.length; i++) {
        const hi = HEX_NIBBLE_VALUES[codes[i * 2]];
        const lo = HEX_NIBBLE_VALUES[codes[i * 2 + 1]];
        if ((hi | lo) < 0) { ok = false; break; }
        out[i] = (hi << 4) | lo;
      }
      if (ok) return out;
    }
  }
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** HMAC-SHA-256 over `data` with `keyBytes`. Returns 32-byte Uint8Array. */
export async function hmacSha256(keyBytes, data) {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    toUint8(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, toUint8(data));
  return new Uint8Array(sig);
}

/**
 * Constant-time byte comparison. Returns true iff `a` and `b` are equal-length
 * sequences with the same bytes. Length is intentionally NOT secret — early
 * length-check is fine and matches Node `timingSafeEqual`'s contract.
 */
export function timingSafeEqualBytes(a, b) {
  const x = toUint8(a);
  const y = toUint8(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) {
    diff |= x[i] ^ y[i];
  }
  return diff === 0;
}

/** Cryptographically random bytes. */
export function randomBytes(n) {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** `crypto.randomUUID()`. The Node adapter polyfills `globalThis.crypto`. */
export function randomUUID() {
  return globalThis.crypto.randomUUID();
}
