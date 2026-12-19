/**
 * gzip 压缩 / 解压，供加密信封和 HTTP 请求体两层共用。只用 Web 标准 API，不带依赖。
 */

const CRC32_TABLE = new Uint32Array(256).map((_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});

/**
 * @param {Uint8Array} bytes
 * @returns {number} 无符号 32 位 CRC。
 */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** JSON 明文不可能以 `1f 8b` 开头，所以这两个字节足够分辨信封里装的是哪种。 */
export function looksGzipped(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * gzip 产出是不是完整、且对得上原文：头魔数、尾部的 CRC32 和 ISIZE 三样都查。
 * @param {unknown} out
 * @param {number} crc  - 原文的 CRC32。
 * @param {number} size - 原文字节数。
 */
function isIntactGzip(out, crc, size) {
  // 18 = 10 字节头 + 8 字节尾，再短就不可能是完整的 gzip。
  if (!(out instanceof Uint8Array) || out.length < 18) return false;
  if (!looksGzipped(out) || out[2] !== 8) return false;
  const tail = new DataView(out.buffer, out.byteOffset + out.length - 8, 8);
  return tail.getUint32(0, true) === crc && tail.getUint32(4, true) === size >>> 0;
}

async function nativeGzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * 压缩一段字节。压不了、压出来不完整、或压完并不更小时返回 `null`，由调用方发原文。
 *
 * 部分移动端浏览器的 `CompressionStream` 会不抛错、直接产出缺尾部的 gzip，服务端
 * 解不开，所以每次压完都要核对；核对不过就换 `backup` 再试一次。
 *
 * @param {Uint8Array} bytes
 * @param {((bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>) | null} [backup]
 * @returns {Promise<Uint8Array | null>}
 */
export async function gzipIfSmaller(bytes, backup) {
  const crc = crc32(bytes);
  for (const compress of [nativeGzip, backup]) {
    if (!compress) continue;
    try {
      const out = await compress(bytes);
      if (isIntactGzip(out, crc, bytes.length)) return out.length < bytes.length ? out : null;
    } catch {
      // 没有 CompressionStream、或压缩函数抛错：换下一个，都不行就发原文。
    }
  }
  return null;
}

/**
 * 解 gzip 并按 UTF-8 解码。边解边数字节，超过上限当场停，不先把整份展开的数据读进内存。
 *
 * @param {Uint8Array} bytes
 * @param {number} maxBytes - 解压后的字节上限。
 * @returns {Promise<string>}
 */
export async function gunzipToText(bytes, maxBytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      throw Object.assign(
        new Error(`[rei-standard-amsg-client] 解压后的响应超过 ${maxBytes} 字节上限`),
        { code: 'DECOMPRESSED_TOO_LARGE', details: { limitBytes: maxBytes } }
      );
    }
    text += decoder.decode(value, { stream: true });
  }
}
