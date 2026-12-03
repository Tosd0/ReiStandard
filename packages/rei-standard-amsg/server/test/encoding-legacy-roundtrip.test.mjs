/**
 * 字节编码换成查表实现（@rei-standard/amsg-shared 的 bytesToHex / hexToBytes /
 * bytesToBase64）之后，新旧版本必须能互读互写：
 *   - 旧版本写进库里的存储密文，新版本解得开；新版本写的，旧版本解得开；
 *   - 请求 / 响应信封同理。
 *
 * 「旧版本」= 下面这份用逐字节编码写的加解密，照搬自改动前的 lib/encryption.js，
 * 别「顺手」改它。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
  deriveUserEncryptionKey,
  encryptPayload,
  decryptPayload,
  encryptForStorage,
  decryptFromStorage,
} from '../src/server/lib/encryption.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_KEY = 'a'.repeat(64);

// ── 旧版本（参照，勿改）────────────────────────────────────────────────────────
const legacy = {
  bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  },
  hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  },
  bytesToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  },
  base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  },
  async key(hexKey) {
    return crypto.subtle.importKey('raw', legacy.hexToBytes(hexKey), 'AES-GCM', false, ['encrypt', 'decrypt']);
  },
  async seal(hexKey, iv, text) {
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await legacy.key(hexKey), new TextEncoder().encode(text)));
    return { ciphertext: sealed.slice(0, -16), authTag: sealed.slice(-16) };
  },
  async open(hexKey, iv, ciphertext, authTag) {
    const joined = new Uint8Array(ciphertext.length + authTag.length);
    joined.set(ciphertext);
    joined.set(authTag, ciphertext.length);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await legacy.key(hexKey), joined));
  },
  async encryptForStorage(text, hexKey) {
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const { ciphertext, authTag } = await legacy.seal(hexKey, iv, text);
    return `${legacy.bytesToHex(iv)}:${legacy.bytesToHex(authTag)}:${legacy.bytesToHex(ciphertext)}`;
  },
  async decryptFromStorage(stored, hexKey) {
    const [iv, tag, data] = stored.split(':');
    return legacy.open(hexKey, legacy.hexToBytes(iv), legacy.hexToBytes(data), legacy.hexToBytes(tag));
  },
  async encryptPayload(payload, hexKey) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const { ciphertext, authTag } = await legacy.seal(hexKey, iv, JSON.stringify(payload));
    return { iv: legacy.bytesToBase64(iv), authTag: legacy.bytesToBase64(authTag), encryptedData: legacy.bytesToBase64(ciphertext) };
  },
  async decryptPayload({ iv, authTag, encryptedData }, hexKey) {
    return JSON.parse(await legacy.open(hexKey, legacy.base64ToBytes(iv), legacy.base64ToBytes(encryptedData), legacy.base64ToBytes(authTag)));
  },
};

// 空串、单字符、多字节字符、200KB 切片大小附近、1 MiB 的随机文本。
function samples() {
  const random = (n) => randomBytes(n).toString('base64').slice(0, n);
  return ['', 'a', '中文 / emoji 😀 / \u0000', random(200 * 1024 - 1), random(200 * 1024), random(1024 * 1024)];
}

test('存储密文：旧写新读、新写旧读', async () => {
  const key = await deriveUserEncryptionKey(USER, MASTER_KEY);
  for (const text of samples()) {
    assert.equal(await decryptFromStorage(await legacy.encryptForStorage(text, key), key), text);
    const written = await encryptForStorage(text, key);
    assert.match(written, /^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]*$/);
    assert.equal(await legacy.decryptFromStorage(written, key), text);
  }
});

test('请求 / 响应信封：旧写新读、新写旧读', async () => {
  const key = await deriveUserEncryptionKey(USER, MASTER_KEY);
  for (const text of samples()) {
    const payload = { entries: [{ namespace: 'n', key: 'k', value: text, updatedAt: 1 }] };
    assert.deepEqual(await decryptPayload(await legacy.encryptPayload(payload, key), key), payload);
    assert.deepEqual(await legacy.decryptPayload(await encryptPayload(payload, key), key), payload);
  }
});

test('同一份 IV 与密文，新旧编码出来的字符串逐字相同', async () => {
  const { bytesToHex, bytesToBase64 } = await import('@rei-standard/amsg-shared');
  const bytes = new Uint8Array(randomBytes(65536 + 5));
  assert.equal(bytesToHex(bytes), legacy.bytesToHex(bytes));
  assert.equal(bytesToBase64(bytes), legacy.bytesToBase64(bytes));
});
