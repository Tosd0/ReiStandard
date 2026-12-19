/**
 * gzip 的压与解。HTTP 请求体（lib/request.js）和加密信封里的明文
 * （lib/encryption.js）共用这一份。
 *
 * 只用 Web 标准的 CompressionStream / DecompressionStream：cloudflare 入口要在
 * 没有 Node 内置模块的环境里打包运行。
 */

/**
 * 解压后的字节上限（默认 32MB）。
 *
 * 只管 gzip 那条路：压缩数据能用很小的体积展开成极大的正文（几百 KB 换几个
 * GB），不设上限等于把内存交给调用方决定。不压缩的数据不受这个数约束——它的体
 * 积本来就摆在传输量上，平台自己的请求大小限制盖得住。
 */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

/** 这堆字节看起来是 gzip 吗（RFC 1952 的头两个字节）。 */
export function looksGzipped(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * 解 gzip 并按 UTF-8 解码，边解边数字节——超过上限当场停手，不把整份展开的
 * 数据先读进内存再判断。
 *
 * @param {Uint8Array} bytes
 * @param {number} [maxBytes] - 解压后的字节上限；不是正数时用
 *   {@link DEFAULT_MAX_REQUEST_BODY_BYTES}
 * @returns {Promise<string>} 超限时抛 `code: 'REQUEST_BODY_TOO_LARGE'`（带
 *   `maxBytes`）；数据是坏的由 DecompressionStream 抛
 */
export async function gunzipToText(bytes, maxBytes) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_REQUEST_BODY_BYTES;
  const reader = new Response(bytes).body
    .pipeThrough(new DecompressionStream('gzip'))
    .getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw Object.assign(
        new Error(`解压后的请求体超过 ${limit} 字节上限`),
        { code: 'REQUEST_BODY_TOO_LARGE', maxBytes: limit }
      );
    }
    // stream: true —— 一个多字节字符可能被切在两个分片中间，逐片独立解码会
    // 在切点上解出替换字符。
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array|null>} 运行环境没有 CompressionStream 时返回 null
 */
export async function gzipBytes(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  const stream = new Response(bytes).body.pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
