/**
 * client_state 大值透明分块（单用户/D1 专用；handlers/client-state.js 与
 * lib/agentic-fire.js 的 readState 共用）。
 *
 * 存储格式（库内部实现细节，不进公开契约）：
 *   - 单条 value ≤ STATE_CHUNK_SLICE_BYTES（200KB）→ 历史单行路径，存储字节级不变。
 *   - 超过 → 服务端切片跨行：原 (namespace, key) 行的 value 写成纯文本 marker
 *     （`\u001famsg-chunked\u001fv1\u001f<块数>`），切片本体逐片
 *     encryptForStorage 后存进保留 namespace（`\u001famsg-chunks\u001f<原ns>`），
 *     key 为 `<原key>\u001f<序号>`。写入方与读取方（客户端 / hook 作者）完全无感。
 *   - marker 以 \u001f (Unit Separator) 开头；encryptForStorage 输出是
 *     `hex:hex:hex`，永远不以控制字符开头，两种行值不会混淆。
 *
 * 读取完整性：块必须齐全，且每块 updated_at 与根行一致（同一次写入的印记）。
 * 不满足（写到一半断了 / 新旧写交错）→ 该 key 视为不存在，读方走自己的兜底，
 * 不抛错、不吐半截数据。
 *
 * 保留字符：namespace / key 里的 C0 控制字符（\u0000-\u001f）为库内部保留，
 * handler 对用户输入逐条拒绝。内部分隔符用 \u001f（Unit Separator）而不是 NUL：
 * SQLite 里带 \u0000 的 TEXT 在不少地方会被当成「字符串到此为止」（length() 就
 * 只数到第一个 NUL），拿它当分隔符容易在某个环节丢掉后半截。
 *
 * 切片行的前缀清理走字典序范围查询（`key >= 前缀 AND key < 上界`），见
 * adapters/d1.js 的 prefixRangeEnd：前缀多长都行，里面的 % _ \ 也只是普通字符。
 */

import { chunkReasoningByUtf8Bytes } from '@rei-standard/amsg-shared';
import { isStoredDataUndecryptableError } from './errors.js';

// 每个切片行的 plaintext 上限 = 历史单条上限，沿用已验证的行大小。
export const STATE_CHUNK_SLICE_BYTES = 200 * 1024;
// 单条 value 总上限的默认值（工厂配置 maxStateValueBytes 可调）。
export const DEFAULT_MAX_STATE_VALUE_BYTES = 5 * 1024 * 1024;
// 用户输入里的保留字符（namespace / key 逐条拒绝）。
export const INTERNAL_STATE_CHAR_RE = /[\u0000-\u001f]/;

const SEP = '\u001f';
const CHUNK_NS_PREFIX = `${SEP}amsg-chunks${SEP}`;
const ROOT_MARKER_PREFIX = `${SEP}amsg-chunked${SEP}v1${SEP}`;

/**
 * 切片行所在保留 namespace 的固定前缀（`\u001famsg-chunks\u001f`）。
 *
 * 露出来是给「按前缀折算统计」那类调用方用的（见 handlers/client-state-namespaces.js）：
 * 保留 namespace 对宿主是不存在的东西，统计要把它折回原 namespace。适配器不
 * import 这一份——分块是 lib 层的事，前缀由调用方传下去。
 */
export const CHUNK_NAMESPACE_PREFIX = CHUNK_NS_PREFIX;

/** 某个用户 namespace 的切片行所在的保留 namespace。 */
export function chunkNamespaceFor(namespace) {
  return CHUNK_NS_PREFIX + namespace;
}

/** 这个 namespace 是不是库内部的切片保留 namespace。 */
export function isChunkNamespace(namespace) {
  return typeof namespace === 'string' && namespace.startsWith(CHUNK_NS_PREFIX);
}

/** 第 index 片的存储 key。 */
export function chunkKeyFor(key, index) {
  return `${key}${SEP}${index}`;
}

/** 清理某 key 全部切片行用的 key 前缀。 */
export function chunkKeyPrefixFor(key) {
  return `${key}${SEP}`;
}

/** 分块根行的 value（纯文本 marker，不加密——不含用户数据）。 */
export function buildChunkedRootValue(chunkCount) {
  return `${ROOT_MARKER_PREFIX}${chunkCount}`;
}

/**
 * 严格解析根行 marker。不是 marker（普通密文 / 任意文本 / 计数非正整数）
 * → null，调用方按普通单行处理。
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseChunkedRootCount(value) {
  if (typeof value !== 'string' || !value.startsWith(ROOT_MARKER_PREFIX)) return null;
  const raw = value.slice(ROOT_MARKER_PREFIX.length);
  if (!/^[1-9][0-9]*$/.test(raw)) return null;
  return Number(raw);
}

/**
 * 把超限 value 切成 ≤ STATE_CHUNK_SLICE_BYTES 的切片。切点在码点边界
 * （chunkReasoningByUtf8Bytes 保证多字节字符 / emoji 代理对不被劈开，
 * join('') === 原文）。
 *
 * @param {string} value
 * @returns {string[]}
 */
export function splitStateValue(value) {
  return chunkReasoningByUtf8Bytes(value, STATE_CHUNK_SLICE_BYTES);
}

/**
 * 分块根行的切片是否齐全：0..count-1 每片都在，且 updated_at 与根行一致
 * （同一次写入的印记）。齐全返回按序号排好的切片行，否则返回 null。
 *
 * 读取（resolveClientStateEntries）与「在不在」查询（client-state-store.js 的
 * queryClientStatePresence）共用这一把尺子：查询报「在」的 key，读一定读得出来。
 *
 * @template {{ updated_at: number }} T
 * @param {{ key: string, updated_at: number }} root
 * @param {number} count - parseChunkedRootCount 解出来的块数
 * @param {Map<string, T>} chunkMap - 切片存储 key → 切片行
 * @returns {T[] | null}
 */
export function completeChunkRows(root, count, chunkMap) {
  const chunkRows = [];
  for (let i = 0; i < count; i++) {
    const chunk = chunkMap.get(chunkKeyFor(root.key, i));
    if (!chunk || chunk.updated_at !== root.updated_at) return null;
    chunkRows.push(chunk);
  }
  return chunkRows;
}

/**
 * 把一个 namespace 的存储行解析成逻辑条目（GET /client-state 与 readState
 * 共用）。普通行解密直读；分块根行按 marker 拼回。切片行查询是惰性的：
 * 整个 namespace 没有分块根行时一次都不发。
 *
 * @param {Array<{ namespace: string, key: string, value: string, updated_at: number }>} rows
 *   用户 namespace 的存储行（getClientState 返回值）。
 * @param {() => Promise<Array<{ key: string, value: string, updated_at: number }>>} fetchChunkRows
 *   取该 namespace 对应保留 namespace 的全部切片行（最多调用一次）。
 * @param {(value: string) => Promise<string>} decryptValue
 * @param {(row: { key: string, updated_at: number }) => void} [onUndecryptable]
 *   传了它，密文解不开（STORED_DATA_UNDECRYPTABLE）的 key 报给它、不进结果，
 *   别的 key 照常返回；不传则原样抛出。
 * @returns {Promise<Array<{ namespace: string, key: string, value: string, updatedAt: number }>>}
 */
export async function resolveClientStateEntries(rows, fetchChunkRows, decryptValue, onUndecryptable) {
  let chunkMap = null;
  const loadChunks = async () => {
    if (chunkMap === null) {
      const chunkRows = await fetchChunkRows();
      chunkMap = new Map(chunkRows.map((row) => [row.key, row]));
    }
    return chunkMap;
  };

  const entries = [];
  for (const row of rows) {
    const count = parseChunkedRootCount(row.value);
    let valueSources = [row.value];
    if (count !== null) {
      const chunkRows = completeChunkRows(row, count, await loadChunks());
      if (chunkRows === null) continue; // 写到一半断了 → 该 key 视为不存在
      valueSources = chunkRows.map((chunk) => chunk.value);
    }

    let value;
    try {
      value = (await Promise.all(valueSources.map(decryptValue))).join('');
    } catch (error) {
      if (!onUndecryptable || !isStoredDataUndecryptableError(error)) throw error;
      onUndecryptable(row);
      continue;
    }
    entries.push({
      namespace: row.namespace,
      key: row.key,
      value,
      updatedAt: row.updated_at,
    });
  }
  return entries;
}
