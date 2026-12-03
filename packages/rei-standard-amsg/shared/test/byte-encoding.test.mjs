/**
 * hex / base64 编码帮手换成查表实现后，输出与报错必须和旧的逐字节写法完全一致：
 * 存储密文（hex）和请求信封（base64）的格式一个字节都不能变，新旧版本要能互读。
 *
 * 旧实现原样留在这个文件里当参照，别「顺手」改它。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bytesToHex, hexToBytes, bytesToBase64, bytesToBase64Url, toUint8 } from '../src/webcrypto-utils.js';

// ── 旧实现（参照，勿改）────────────────────────────────────────────────────────
function legacyBytesToHex(buf) {
  const bytes = toUint8(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}
function legacyHexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function legacyBytesToBase64(buf) {
  const bytes = toUint8(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// 固定种子的伪随机数，失败时能复现。
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
const rand = rng(20261203);
function randomBytes(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.floor(rand() * 256);
  return out;
}
const LENGTHS = [0, 1, 2, 3, 4, 5, 6, 7, 15, 16, 17, 31, 33, 255, 1000, 0x8000 - 1, 0x8000, 0x8000 + 1, 200 * 1024 + 13];

/** 两个实现在同一输入上：要么返回逐字节相同的结果，要么抛同类型、同消息的错。 */
function assertSameBehavior(actualFn, expectedFn, input, label) {
  let expected, expectedError;
  try { expected = expectedFn(input); } catch (error) { expectedError = error; }
  if (expectedError) {
    assert.throws(() => actualFn(input), (error) => {
      assert.equal(error.constructor, expectedError.constructor, label);
      assert.equal(error.message, expectedError.message, label);
      return true;
    }, label);
    return;
  }
  const actual = actualFn(input);
  if (expected instanceof Uint8Array) {
    assert.ok(actual instanceof Uint8Array, label);
    assert.deepEqual(Buffer.from(actual), Buffer.from(expected), label);
  } else {
    assert.equal(actual, expected, label);
  }
}

test('bytesToHex / bytesToBase64：随机字节、各种长度与视图，输出与旧实现逐字相同', () => {
  for (const n of LENGTHS) {
    const bytes = randomBytes(n + 7);
    for (const input of [bytes.subarray(0, n), bytes.subarray(7), bytes.buffer.slice(3, 3 + n), new DataView(bytes.buffer, 2, n)]) {
      assertSameBehavior(bytesToHex, legacyBytesToHex, input, `hex n=${n}`);
      assertSameBehavior(bytesToBase64, legacyBytesToBase64, input, `base64 n=${n}`);
    }
  }
  // 每个字节值都出现过，查表没有漏项。
  const every = Uint8Array.from({ length: 256 * 3 }, (_, i) => i & 0xff);
  assert.equal(bytesToHex(every), legacyBytesToHex(every));
  assert.equal(bytesToBase64(every), legacyBytesToBase64(every));
  assert.equal(bytesToBase64Url(every), legacyBytesToBase64(every).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''));
});

test('bytesToHex / bytesToBase64：非字节输入抛同样的错', () => {
  for (const input of [null, undefined, 'abc', 42, [1, 2], {}]) {
    assertSameBehavior(bytesToHex, legacyBytesToHex, input, `hex ${String(input)}`);
    assertSameBehavior(bytesToBase64, legacyBytesToBase64, input, `base64 ${String(input)}`);
  }
});

test('hexToBytes：合法输入（大小写混合、各种长度）与旧实现逐字节相同', () => {
  for (const n of LENGTHS) {
    const hex = legacyBytesToHex(randomBytes(n));
    assertSameBehavior(hexToBytes, legacyHexToBytes, hex, `n=${n}`);
    const mixed = Array.from(hex, (c) => (rand() < 0.5 ? c.toUpperCase() : c)).join('');
    assertSameBehavior(hexToBytes, legacyHexToBytes, mixed, `mixed n=${n}`);
  }
});

test('hexToBytes：不合法输入的结果与报错和旧实现一致', () => {
  const fixed = [
    '', '0', 'abc', 'zz', '0g', 'g0', ' f', 'f ', '+f', '-f', '-1ff', '0x', 'éé', 'ÿ0', '😀',
    '\ud800ab', 'ab\udc00x', 'GG', '１２', '0.', 'ffff\n', 'abcdef01'.repeat(100) + 'zz',
    null, undefined, 123, ['a', 'b'], ['ab', 'cd'], { length: 4, slice: () => 'ff' },
  ];
  for (const input of fixed) assertSameBehavior(hexToBytes, legacyHexToBytes, input, JSON.stringify(input));

  // 随机串：从 hex 数字、空白、符号、非 ASCII 里抽字符，偶数和奇数长度都有。
  const pool = '0123456789abcdefABCDEF  \t\n+-xg.éÿ中\ud83d';
  for (let round = 0; round < 500; round++) {
    const len = Math.floor(rand() * 40);
    const s = Array.from({ length: len }, () => pool[Math.floor(rand() * pool.length)]).join('');
    assertSameBehavior(hexToBytes, legacyHexToBytes, s, JSON.stringify(s));
  }
});

test('往返：新编码的 hex / base64 旧实现读得回，旧实现编码的新实现读得回', () => {
  for (const n of LENGTHS) {
    const bytes = randomBytes(n);
    assert.deepEqual(Buffer.from(legacyHexToBytes(bytesToHex(bytes))), Buffer.from(bytes));
    assert.deepEqual(Buffer.from(hexToBytes(legacyBytesToHex(bytes))), Buffer.from(bytes));
    assert.deepEqual(Buffer.from(Uint8Array.from(atob(bytesToBase64(bytes)), (c) => c.charCodeAt(0))), Buffer.from(bytes));
  }
});
