/**
 * client_state 的落库实现，所有写入方共用。
 *
 * 写入方有两个：HTTP 的 `PUT /client-state`（客户端批量把本地状态同步上来）
 * 和 fire-time hook 的 `ctx.writeState()`（服务端在组消息时把大内容旁路存下
 * 来，见 lib/agentic-fire.js）。加密、大值分块、旧切片清理都在这里一份，
 * 两条路径写出来的行完全同构，读回时也就不用区分是谁写的。
 *
 * 读回在 lib/state-chunks.js 的 resolveClientStateEntries。
 */

import { encryptForStorage } from './encryption.js';
import { bytesToHex, hexToBytes, hmacSha256 } from './webcrypto-utils.js';
import {
  STATE_CHUNK_SLICE_BYTES,
  chunkNamespaceFor,
  chunkKeyFor,
  chunkKeyPrefixFor,
  buildChunkedRootValue,
  splitStateValue,
  parseChunkedRootCount,
  completeChunkRows,
} from './state-chunks.js';

const utf8 = new TextEncoder();

// 一次写入的条目上限。客户端一次后台窗口传几十条是设计负载，200 留足余量，
// 同时给 D1 的一次 batch 定个上界。
export const MAX_STATE_ENTRIES_PER_BATCH = 200;
// namespace / key 的字符长度上限，HTTP 与 hook 两条写入路径共用一套。
export const MAX_NAMESPACE_CHARS = 128;
export const MAX_KEY_CHARS = 256;

/** value 的 UTF-8 字节数——各处限额判断用的都是这个口径。 */
export function stateValueBytes(value) {
  return utf8.encode(value).length;
}

/** entry 的 `valueSha256`：value 的 UTF-8 字节的 SHA-256，64 位小写十六进制。 */
export const STATE_VALUE_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * 根行 `value_hash` 列里存的内容标签：
 * HMAC-SHA256(该用户的存储密钥, 'amsg-state-hash:v1:' + valueSha256 + ':' + 密文的 iv)。
 *
 * 不存裸哈希，是因为两件事都要它自己失效：
 *   - 换过主密钥：旧密文已经解不开，不能算「内容没变」。密钥变了标签就对不上。
 *     带密钥也让落库的列看不出两条内容是否相同。
 *   - 不认识这一列的旧版本代码改写了 value：它不会更新标签。每次加密 iv 都是新的，
 *     绑上 iv 之后旧标签自动对不上。
 *
 * @param {string} userKey - 该用户的存储密钥（64 位十六进制）
 * @param {string} valueSha256
 * @param {string} ciphertext - 第一段密文（单行值是根行的 value，分块值是第 0 片），
 *   只用到前 32 个字符（iv），所以给前缀也行
 */
async function stateHashTag(userKey, valueSha256, ciphertext) {
  const message = `amsg-state-hash:v1:${valueSha256}:${ciphertext.slice(0, 32)}`;
  return bytesToHex(await hmacSha256(hexToBytes(userKey), utf8.encode(message)));
}

/** 已经就「这个 namespace 的 TTL 配得不对」告过警的键（每个只说一次）。 */
const warnedInvalidTtl = new Set();

/**
 * 把 `clientStateTtl` 配置（`{ 命名空间: 天数 }`）算成清理指令。
 *
 * 一个命名空间出两条：它自己，加上它的切片命名空间（大值分块存在那儿，见
 * lib/state-chunks.js）。两边共用同一个截止时刻——同一次写入的根行和切片行
 * `updated_at` 相同，所以要么一起留、要么一起走，不会留下半截数据。
 *
 * 天数不是正数的条目跳过并告警（每个键只说一次）：配错了就该看得见，但不能
 * 让 cron 每分钟刷一条。
 *
 * @param {Record<string, number>|null|undefined} ttl - `{ 命名空间: 天数 }`；天数可带小数
 * @param {number} now - 当前时刻（epoch 毫秒）
 * @returns {Array<{ namespace: string, updatedBefore: number }>}
 *   `updatedBefore` 是 epoch 毫秒：这个命名空间下 `updated_at` 早于它的条目该清掉。
 */
export function planClientStateCleanup(ttl, now) {
  if (!ttl || typeof ttl !== 'object' || Array.isArray(ttl)) return [];
  const targets = [];
  for (const [namespace, days] of Object.entries(ttl)) {
    if (!namespace) continue;
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
      if (!warnedInvalidTtl.has(namespace)) {
        warnedInvalidTtl.add(namespace);
        console.warn(
          `[amsg-server] clientStateTtl['${namespace}'] 不是正数（收到 ${JSON.stringify(days)}），`
          + '这个命名空间不做清理'
        );
      }
      continue;
    }
    const updatedBefore = now - days * 24 * 60 * 60 * 1000;
    targets.push({ namespace, updatedBefore });
    targets.push({ namespace: chunkNamespaceFor(namespace), updatedBefore });
  }
  return targets;
}

/** 已经就「这个 namespace 的配额配得不对」告过警的键（每个只说一次）。 */
const warnedInvalidQuota = new Set();
/** 配了配额、适配器却不支持按配额淘汰时只告警一次。 */
let warnedQuotaUnsupported = false;

/**
 * 把 `clientStateQuota` 配置（`{ 命名空间: { maxStoredBytes } }`）整理成
 * `Map<命名空间, 字节上限>`。上限不是正整数的条目跳过并告警（每个键只说一次）。
 *
 * @param {Record<string, { maxStoredBytes: number }>|null|undefined} quota
 * @returns {Map<string, number>}
 */
export function planClientStateQuota(quota) {
  const limits = new Map();
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return limits;
  for (const [namespace, rule] of Object.entries(quota)) {
    const max = rule && typeof rule === 'object' ? rule.maxStoredBytes : undefined;
    if (!Number.isSafeInteger(max) || max <= 0) {
      if (!warnedInvalidQuota.has(namespace)) {
        warnedInvalidQuota.add(namespace);
        console.warn(
          `[amsg-server] clientStateQuota['${namespace}'].maxStoredBytes 不是正整数（收到 ${JSON.stringify(max)}），`
          + '这个命名空间不限量'
        );
      }
      continue;
    }
    limits.set(namespace, max);
  }
  return limits;
}

// encryptForStorage 的输出是 `iv(16 字节):authTag(16 字节):密文`，三段都是十六
// 进制：每个明文字节存成 2 个字符，外加 32 + 1 + 32 + 1 = 66 个字符的固定开销。
const ENCRYPTED_ROW_OVERHEAD = 66;

/**
 * 一个 value 落库后 value 列占多少字节（根行 + 全部切片行），和库里
 * `octet_length(value)` 的合计一致（test/client-state-quota.test.mjs 钉着）。
 * 不用真的加密就能算，PUT 和 writeState 写库之前拿它判断「这批自己就超配额」。
 *
 * @param {string} value
 * @returns {number}
 */
export function storedStateBytes(value) {
  const bytes = stateValueBytes(value);
  if (bytes <= STATE_CHUNK_SLICE_BYTES) return 2 * bytes + ENCRYPTED_ROW_OVERHEAD;
  const sliceCount = splitStateValue(value).length;
  return buildChunkedRootValue(sliceCount).length + 2 * bytes + sliceCount * ENCRYPTED_ROW_OVERHEAD;
}

/**
 * 一批条目里哪些配了配额的命名空间「光这一批的写入就超过上限」。这种命名空间
 * 在这一批里的写入整组拒掉、不落库：写进去之后淘汰别人也腾不出地方（这批自己
 * 的条目不会被淘汰）。删除（value 为 null）不占地方，不算也不拒。只带哈希的条目命中
 * 后同样不会被淘汰，按它在库里已占的字节数算；没命中的不写库，不算。
 *
 * @param {Array<{ namespace: string, value?: string|null }>} entries
 * @param {Map<string, number>} limits - planClientStateQuota 的结果
 * @param {Map<Object, number>} [hitBytes] - 哈希命中的条目 → 库里已占的字节数
 * @returns {Map<string, { storedBytes: number, maxStoredBytes: number }>} 超限的命名空间
 */
export function findOversizeQuotaNamespaces(entries, limits, hitBytes = new Map()) {
  const totals = new Map();
  for (const entry of entries) {
    if (!limits.has(entry.namespace)) continue;
    const bytes = typeof entry.value === 'string' ? storedStateBytes(entry.value) : hitBytes.get(entry) || 0;
    totals.set(entry.namespace, (totals.get(entry.namespace) || 0) + bytes);
  }
  const oversize = new Map();
  for (const [namespace, storedBytes] of totals) {
    const maxStoredBytes = limits.get(namespace);
    if (storedBytes > maxStoredBytes) oversize.set(namespace, { storedBytes, maxStoredBytes });
  }
  return oversize;
}

/** 哈希命中、且命名空间配了配额的条目，各自在库里占多少字节。适配器不支持时配额本来就不生效。 */
async function readHitBytes({ db, userId, hits, limits }) {
  const limited = [...hits.keys()].filter((entry) => limits.has(entry.namespace));
  if (limited.length === 0 || typeof db.getClientStateUsage !== 'function') return new Map();
  const namespaces = [...new Set(limited.map((entry) => entry.namespace))];
  const usage = await db.getClientStateUsage(userId, namespaces.map((namespace) => ({
    namespace, chunkNamespace: chunkNamespaceFor(namespace),
  })));
  const stored = new Map(namespaces.map((namespace, i) => [
    namespace, new Map((usage[i] || []).map((root) => [root.key, root.storedBytes])),
  ]));
  return new Map(limited.map((entry) => [entry, stored.get(entry.namespace).get(entry.key) || 0]));
}

/**
 * 写完之后，把配了配额且这次有写入的命名空间压回上限以内：按根行 `updated_at`
 * 从旧到新（同戳按 key）整条淘汰，这一批自己写的 key 不淘汰。
 *
 * 查询次数是常数：所有命名空间的用量一次 batch 查完，淘汰（每个条目的根行与切片
 * 行）再一次 batch 删完，一次事务，不会删出半截条目。
 *
 * @returns {Promise<number>} 淘汰掉的逻辑条目数
 */
async function enforceClientStateQuota({ db, userId, limits, protectedKeys }) {
  if (protectedKeys.size === 0) return 0;
  if (typeof db.getClientStateUsage !== 'function' || typeof db.evictClientState !== 'function') {
    if (!warnedQuotaUnsupported) {
      warnedQuotaUnsupported = true;
      console.warn('[amsg-server] 配了 clientStateQuota，但当前数据库适配器不支持按配额淘汰，配额不生效');
    }
    return 0;
  }
  const namespaces = [...protectedKeys.keys()];
  const usage = await db.getClientStateUsage(userId, namespaces.map((namespace) => ({
    namespace, chunkNamespace: chunkNamespaceFor(namespace),
  })));

  const victims = [];
  namespaces.forEach((namespace, i) => {
    const own = protectedKeys.get(namespace);
    const roots = usage[i] || [];
    let total = roots.reduce((sum, root) => sum + root.storedBytes, 0);
    // roots 已按 updated_at、key 升序排好。
    for (const root of roots) {
      if (total <= limits.get(namespace)) break;
      if (own.has(root.key)) continue;
      victims.push({
        namespace,
        key: root.key,
        updatedAt: root.updatedAt,
        chunkNamespace: chunkNamespaceFor(namespace),
        chunkKeyPrefix: chunkKeyPrefixFor(root.key),
      });
      total -= root.storedBytes;
    }
  });
  if (victims.length === 0) return 0;
  return db.evictClientState(userId, victims);
}

/**
 * 条件写护栏：带 version 的条目按 version 比新旧（见文件头）。
 *
 * 钳到服务端当前时刻：调用方报上来的值只在「不超过现在」的范围内可信。设备时钟
 * 领先时不钳的话，那台设备写下的行会一直压着别人——哪怕它的内容更旧，别人也盖不
 * 过去，而这个偏差是持续的，不像网络抖动会自己过去。钳完按到达顺序排，更接近真相。
 *
 * 这不动正常路径：钳制只在值大于「现在」时才生效，而正常的时间戳都落在过去，
 * `min` 取的就是原值——慢包后到仍然拿着自己构建时刻那个较小的值，照样被拦，
 * 「旧不盖新」一个字没变。version 那种单调递增版本号同理（要大到 1.7e12
 * 才碰得到这条线）。
 */
function guardTimestamp(entry, at) {
  return Math.min(Number.isInteger(entry.version) && entry.version > 0 ? entry.version : entry.updatedAt, at);
}

/**
 * 把逻辑条目写进 client_state。条目要么是覆盖写（`value` 是字符串），要么是
 * 删除（`value` 为 `null`）：
 *
 *   - 覆盖写：≤ 200KB 单行存；超过的切片跨行存（见 lib/state-chunks.js）。
 *     同一批里先清掉这个 key 上次写入留下的切片行，所以覆盖成更小的值、或者
 *     块数变少，都不会留下尾巴。
 *   - 删除：根行按精确 key 删，切片行按 key 前缀删，一个 key 的数据清干净。
 *
 * 两者都受同一套 last-write-wins 约束：`updatedAt` 比库里已有值旧的写入
 * （或删除）不生效，陈旧批次盖不掉新数据。唯一的例外是库里那行「来自未来」
 * （`updated_at` 晚于服务端当前时刻）——那种行只可能出自跑偏的设备时钟，不当
 * 比较基准，写入放行，详见 adapters/d1.js 的 `upsertClientState`。
 *
 * 条件写护栏：条目可带可选的 `version`（毫秒时间戳或单调递增整数）。带了它，
 * 比较用的就是这个值而不是 `updatedAt`——同一个 key 有多个写入方时（例如
 * fire_pack 由常规 flush 和 instant-chat 两条路径写），谁的**内容**新谁赢，
 * 而不是谁的请求后到谁赢：慢网下晚到的旧包带着旧 `version`，盖不掉先到的新
 * 包。护栏值落在行的 updated_at 列上（client_state 的比较列本来就是它），
 * 没带 `version` 的写入照旧按 `updatedAt` 比。
 *
 * 只带哈希：条目不带 `value`、带 `valueSha256` 时，库里内容与哈希一致就只推进时间
 * 戳（归属、配额保护也按一次写入算），不重写 value；对不上的什么都不写，列进
 * `valueRequired`，由调用方补发完整 value。见 matchHashEntries。
 *
 * 条目本身的合法性（namespace / key 字符、value 大小）由调用方先校验好：
 * HTTP handler 逐条拒绝并把原因回给客户端，`writeState()` 直接抛错给 hook。
 *
 * @param {Object} args
 * @param {{ upsertClientState: Function }} args.db
 * @param {string} args.userId
 * @param {string} args.userKey - 该用户的存储密钥（value 用它加密）
 * @param {Array<{ namespace: string, key: string, value?: string|null, valueSha256?: string, updatedAt: number, version?: number }>} args.entries
 *   `version`（可选）：条件写护栏值，见文件头。带了它，这条的 last-write-wins
 *   比较用它（写进行的 updated_at 列）；没带照旧用 `updatedAt`。
 * @param {() => number} [args.now] - 取服务端当前时刻（测试可注入假时钟）。适配器
 *   拿它认出库里「来自未来」的脏行。
 * @param {Record<string, { maxStoredBytes: number }>} [args.quota] - `clientStateQuota`
 *   配置。写完后把这批有写入的、配了配额的命名空间压回上限以内（见
 *   enforceClientStateQuota）。这批自己就超限的命名空间整组不写，列进 `overQuota`。
 * @returns {Promise<{ upserted: number, skipped: number, deleted: number, evicted?: number, unknown?: number, unchanged?: number, skippedEntries: Array<{ namespace: string, key: string }>, valueRequired?: Array<{ namespace: string, key: string }>, overQuota?: Array<{ entry: Object, storedBytes: number, maxStoredBytes: number }> }>}
 *   `evicted`：为守配额淘汰掉的逻辑条目数（不含这批自己的条目），有淘汰时才带。
 *   `upserted` / `skipped` / `deleted` 按逻辑条目计（切片行不计）。旧适配器
 *   回执不完整时，未能确认的逻辑写入计入可选的 `unknown`。四者加上
 *   `valueRequired`、`overQuota` 的条数等于条目数。
 *   `overQuota`：因为这批自己就超过命名空间配额而没写的条目（`entry` 是传进来的那个
 *   对象），有才带。
 *   `unchanged`：`upserted` 里有几条是哈希命中、没有重写 value 的；`valueRequired`：
 *   要带完整 value 重发的条目。两个都只在有内容时才带。
 *   `deleted` 是删除之后 key 已不在库里的条数——删掉了、或本来就没有，
 *   两种都算；被 last-write-wins 拦下的删除（库里那行更新）计入 `skipped`。
 *   `skippedEntries` 逐条列出被拦下的 key，写入与删除都在里面（适配器不回
 *   outcomes / cleanupOutcomes 时，仅整批物理行写入成功可折算成逻辑计数；其余写入计入 unknown，删除一律
 *   按「已删」计）。
 */
export async function writeClientStateEntries({ db, userId, userKey, entries: allEntries, now, quota }) {
  const nowFn = typeof now === 'function' ? now : Date.now;
  // 整批取一次，两处共用：下面钳护栏值的上限是它，传给适配器认「库里那行来自未来」
  // 的判据也是它。分两次取的话，同一批里会出现「按 t1 钳自己、却拿 t2 去判别人是不是
  // 来自未来」的错位，而且同批条目彼此的钳制基准也不一致。
  const at = nowFn();
  const { hits, skippedEntries, valueRequired } = await matchHashEntries({ db, userId, userKey, entries: allEntries, at });
  // 配了 clientStateQuota 的命名空间：这批自己的写入就超过上限时整组不写——写进去也腾
  // 不出地方（这批自己的条目不会被淘汰），只会把别的条目全挤掉。
  const limits = planClientStateQuota(quota);
  const oversize = findOversizeQuotaNamespaces(allEntries, limits, await readHitBytes({ db, userId, hits, limits }));
  const overQuota = [];
  // 没命中的哈希条目到此为止，下面只处理真的要写的。
  const entries = allEntries.filter((entry) => {
    if (isHashOnlyEntry(entry) && !hits.has(entry)) return false;
    const over = entry.value === null ? undefined : oversize.get(entry.namespace);
    if (over) overQuota.push({ entry, ...over });
    return !over;
  });
  const tagValues = db.clientStateValueHash === true;
  const physicalRows = [];
  const cleanups = [];
  const rootRowIndexes = [];
  const rootRowEntries = [];
  /** 删除条目：它的根行删除在 cleanups 里的下标，结局从适配器的 cleanupOutcomes 里取。 */
  const deletions = [];

  for (const entry of entries) {
    // Keep ownership beside encrypted rows only until the adapter stores the
    // encrypted metadata in the same transaction. Chunk rows share root identity.
    const cloudFields = {
      owner: entry.owner, kind: entry.kind, ownerGeneration: entry.ownerGeneration,
      cloudValue: entry.value, cloudNamespace: entry.namespace, cloudKey: entry.key,
    };
    const guardAt = guardTimestamp(entry, at);

    // 哈希命中：一条不带 value 的物理行，和这批别的写入进同一个事务。不发切片清理，
    // 切片还要接着用。
    const keepValue = hits.get(entry);
    if (keepValue) {
      rootRowIndexes.push(physicalRows.length);
      rootRowEntries.push(entry);
      physicalRows.push({ namespace: entry.namespace, key: entry.key, updatedAt: guardAt, keepValue, ...cloudFields });
      continue;
    }

    // 不管写还是删，都先清掉这个 key 上一次写入留下的切片行（同一批里先删后写）。
    cleanups.push({
      namespace: chunkNamespaceFor(entry.namespace),
      keyPrefix: chunkKeyPrefixFor(entry.key),
      updatedAt: guardAt,
      ...cloudFields,
    });

    if (entry.value === null) {
      // 根行按精确 key 删——用前缀会连带删掉同前缀的兄弟 key（'note' 删掉 'notes'）。
      deletions.push({ cleanupIndex: cleanups.length, entry });
      cleanups.push({
        namespace: entry.namespace,
        key: entry.key,
        updatedAt: guardAt,
      ...cloudFields,
      });
      continue;
    }

    rootRowIndexes.push(physicalRows.length);
    rootRowEntries.push(entry);
    // 标签由服务端自己算，不用调用方报的哈希。
    const valueBytes = utf8.encode(entry.value);
    const valueSha256 = tagValues ? await sha256Hex(valueBytes) : null;
    const tagFor = async (ciphertext) => (tagValues
      ? { valueHash: await stateHashTag(userKey, valueSha256, ciphertext) }
      : {});
    if (valueBytes.length <= STATE_CHUNK_SLICE_BYTES) {
      const value = await encryptForStorage(entry.value, userKey);
      physicalRows.push({
        namespace: entry.namespace,
        key: entry.key,
        value,
        ...(await tagFor(value)),
        updatedAt: guardAt,
      ...cloudFields,
      });
    } else {
      const slices = splitStateValue(entry.value);
      const encryptedSlices = await Promise.all(slices.map((slice) => encryptForStorage(slice, userKey)));
      physicalRows.push({
        namespace: entry.namespace,
        key: entry.key,
        value: buildChunkedRootValue(slices.length),
        ...(await tagFor(encryptedSlices[0])),
        updatedAt: guardAt,
      ...cloudFields,
      });
      for (let c = 0; c < encryptedSlices.length; c++) {
        physicalRows.push({
          namespace: chunkNamespaceFor(entry.namespace),
          key: chunkKeyFor(entry.key, c),
          value: encryptedSlices[c],
          updatedAt: guardAt,
      ...cloudFields,
        });
      }
    }
  }

  if (physicalRows.length === 0 && cleanups.length === 0) {
    return {
      upserted: 0, skipped: skippedEntries.length, deleted: 0, skippedEntries,
      ...(valueRequired.length > 0 ? { valueRequired } : {}),
      ...(overQuota.length > 0 ? { overQuota } : {}),
    };
  }

  // 服务端自己的钟一次取定，整批共用：条件写靠它判断库里那行是不是来自未来
  // （设备时钟跑偏留下的脏行），是就放行覆盖。
  const result = await db.upsertClientState(userId, physicalRows, cleanups, at);
  let upserted = 0;
  let skipped = skippedEntries.length;
  let deleted = 0;
  let unknown = 0;
  let unchanged = 0;
  if (Array.isArray(result.outcomes) && result.outcomes.length === physicalRows.length) {
    // 逻辑计数：一条条目的 upserted/skipped 看它的根行，切片行不计数。
    for (let i = 0; i < rootRowIndexes.length; i++) {
      const entry = rootRowEntries[i];
      if (result.outcomes[rootRowIndexes[i]]) {
        upserted++;
        if (hits.has(entry)) unchanged++;
      } else if (hits.has(entry)) {
        // 比对之后、写入之前，那一行被并发改写或删掉了。
        valueRequired.push({ namespace: entry.namespace, key: entry.key });
      } else {
        skipped++;
        // 被拦下的 key 逐条回报：写入方（尤其带 version 护栏的）要靠它知道
        // 「这个 key 库里已有更新的数据」，而不是只拿到一个总数去猜。
        skippedEntries.push({ namespace: entry.namespace, key: entry.key });
      }
    }
  } else if (result.upserted === physicalRows.length && result.skipped === 0) {
    // 老适配器只有物理行总数。全部成功时能确定每个逻辑根及其切片均已落库；
    // 部分成功则不能猜是哪一条，也不能让物理计数碰巧等于逻辑条数时误报成功。
    upserted = rootRowIndexes.length;
  } else {
    unknown = rootRowIndexes.length;
  }

  // 删除条目的结局与写入同一个规矩：库里那行比这次的护栏值新，删除就不生效，
  // 计入 skipped 并进 skippedEntries；删掉了、或本来就没有这个 key，都算 deleted。
  // 适配器不回 cleanupOutcomes（老形状）时分不出被拦下的那条，一律按已删计。
  const cleanupOutcomes = Array.isArray(result.cleanupOutcomes) && result.cleanupOutcomes.length === cleanups.length
    ? result.cleanupOutcomes
    : null;
  for (const { cleanupIndex, entry } of deletions) {
    if (cleanupOutcomes && cleanupOutcomes[cleanupIndex] === false) {
      skipped++;
      skippedEntries.push({ namespace: entry.namespace, key: entry.key });
    } else {
      deleted++;
    }
  }

  // 配额按空间守而不只靠 TTL：D1 库写满后所有写入一起失败，跟条目多新无关。
  // 写入之后才守：先写后删，这批的写入失败时不会白白淘汰别人。
  /** 这批有写入的受限命名空间 → 这批写的 key（哈希命中的也算，不会被淘汰）。 */
  const protectedKeys = new Map();
  for (const entry of entries) {
    if (entry.value === null || !limits.has(entry.namespace)) continue;
    if (!protectedKeys.has(entry.namespace)) protectedKeys.set(entry.namespace, new Set());
    protectedKeys.get(entry.namespace).add(entry.key);
  }
  // 淘汰失败不连累已经落库的写入：响应照实报写入结果，超出的部分下一次写入再淘汰。
  let evicted = 0;
  try {
    evicted = await enforceClientStateQuota({ db, userId, limits, protectedKeys });
  } catch (error) {
    console.warn('[amsg-server] clientStateQuota 淘汰失败（写入已完成）:', error && error.message);
  }

  return {
    upserted, skipped, deleted, skippedEntries,
    ...(unknown > 0 ? { unknown } : {}),
    ...(evicted > 0 ? { evicted } : {}),
    ...(unchanged > 0 ? { unchanged } : {}),
    ...(valueRequired.length > 0 ? { valueRequired } : {}),
    ...(overQuota.length > 0 ? { overQuota } : {}),
  };
}

async function sha256Hex(bytes) {
  return bytesToHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
}

/** 这条是「只带哈希」的形态吗。带了 value（包括 null）就按普通条目走。 */
function isHashOnlyEntry(entry) {
  return entry.value === undefined && typeof entry.valueSha256 === 'string';
}

/**
 * 一批 key 的根行，连同切片齐不齐。查库最多两次：根行一次，有分块值时切片一次。
 *
 * @returns {Promise<Array<{ root: Object, chunkCount: number|null, chunkRows: Object[]|null }>>}
 *   不存在的 key 不出现。`chunkCount` 为 null = 单行值；否则 `chunkRows` 是按序排好的
 *   切片行，不齐或与根行不同戳时为 null（这种 key 读不出完整值）。
 */
async function readStateStamps(db, userId, namespace, keys, options = {}) {
  const roots = (await db.getClientStateStamps(userId, namespace, { keys, ...options }))
    .map((root) => ({ root, chunkCount: parseChunkedRootCount(root.value_prefix) }));
  const chunked = roots.filter(({ chunkCount }) => chunkCount !== null);
  const chunkRows = chunked.length === 0
    ? []
    : await db.getClientStateStamps(userId, chunkNamespaceFor(namespace), {
      keyPrefixes: chunked.map(({ root }) => chunkKeyPrefixFor(root.key)), ...options,
    });
  const chunkMap = new Map(chunkRows.map((row) => [row.key, row]));
  return roots.map(({ root, chunkCount }) => ({
    root,
    chunkCount,
    chunkRows: chunkCount === null ? null : completeChunkRows(root, chunkCount, chunkMap),
  }));
}

/**
 * 给「只带哈希」的条目找库里对应的那一行，分成三类：
 *
 *   - 库里那行比这次的护栏值新 → `skippedEntries`，和普通写入同一条 last-write-wins
 *     （「来自未来」的行照样放行）；
 *   - 存的内容与哈希一致 → `hits`：条目 → 给适配器的 `keepValue`（查到的那一行的
 *     样子，写入时拿它确认这行没被并发改过）；
 *   - 其余（没有这个 key、没记录标签的旧行、对不上、切片不齐、换过主密钥、表没补列、
 *     适配器不支持）→ `valueRequired`。
 *
 * 只看库里实际存的标签，不读 value、不解密。每个命名空间查库最多两次。
 *
 * 同一批里同一个 key 出现不止一次时，哈希条目一律要求补发：同批的另一条会改动那一行
 * 和它的切片，比对结果到写入时已经不算数；归属守卫又是按 key 合并处理的，普通条目不该
 * 因为和它同批就少走一次 resolveOwner。
 */
async function matchHashEntries({ db, userId, userKey, entries, at }) {
  const hits = new Map();
  const skippedEntries = [];
  const valueRequired = [];
  const groups = new Map();
  const seen = new Map();
  for (const entry of entries) {
    const id = JSON.stringify([entry.namespace, entry.key]);
    seen.set(id, (seen.get(id) || 0) + 1);
    if (!isHashOnlyEntry(entry)) continue;
    if (!groups.has(entry.namespace)) groups.set(entry.namespace, []);
    groups.get(entry.namespace).push(entry);
  }

  const supported = db.clientStateValueHash === true && typeof db.getClientStateStamps === 'function';
  for (const [namespace, group] of groups) {
    const stamps = supported
      ? await readStateStamps(db, userId, namespace, [...new Set(group.map((entry) => entry.key))], { withHash: true })
      : [];
    const byKey = new Map(stamps.map((stamp) => [stamp.root.key, stamp]));
    for (const entry of group) {
      const name = { namespace, key: entry.key };
      const stamp = byKey.get(entry.key);
      const storedAt = stamp?.root.updated_at;
      if (stamp && storedAt > guardTimestamp(entry, at) && storedAt <= at) {
        skippedEntries.push(name);
        continue;
      }
      const tag = stamp?.root.value_hash;
      const firstCiphertext = stamp?.chunkCount === null ? stamp.root.value_prefix : stamp?.chunkRows?.[0].value_prefix;
      if (
        seen.get(JSON.stringify([namespace, entry.key])) > 1 || !tag || !firstCiphertext
        || tag !== await stateHashTag(userKey, entry.valueSha256, firstCiphertext)
      ) {
        valueRequired.push(name);
        continue;
      }
      hits.set(entry, {
        updatedAt: storedAt,
        valueHash: tag,
        ...(stamp.chunkCount === null ? {} : {
          chunkNamespace: chunkNamespaceFor(namespace),
          chunkKeyPrefix: chunkKeyPrefixFor(entry.key),
          chunkCount: stamp.chunkCount,
        }),
      });
    }
  }
  return { hits, skippedEntries, valueRequired };
}

/**
 * 一批 key 在不在，可选顺手续期（`POST /client-state/presence`）。
 *
 * 「在」= 之后 GET / readState 这个 key 读得出完整值：根行在；根行是分块
 * marker 的，切片还要齐全且与根行同戳（lib/state-chunks.js 的
 * completeChunkRows，和读取同一把尺子）。不满足的一律算不在。
 *
 * 全程不解密：根行只取 key / updated_at / value 前缀（认 marker 用），切片行只
 * 取 key / updated_at。代价是密文解不开的条目（换过主密钥前写的）照样报「在」。
 *
 * `touchBefore` 给了的话，「在」且 `updated_at < touchBefore` 的 key 续期：根行
 * 和全部切片行的 updated_at 一起改成 `now`（适配器 touchClientState，一次事务、
 * 带「时间戳没变过」条件）。续期时条件没对上的 key（刚被并发改掉或删掉）
 * 不知道现在还在不在，保守地报不在——调用方多传一次，好过引用一个已经没了的 key。
 *
 * @param {Object} args
 * @param {{ getClientStateStamps: Function, touchClientState?: Function }} args.db
 * @param {string} args.userId
 * @param {string} args.namespace
 * @param {string[]} args.keys - 已去重、已校验
 * @param {number} [args.touchBefore] - epoch 毫秒；不给 = 纯只读
 * @param {number} args.now - 服务端当前时刻（epoch 毫秒），续期后的新时间戳
 * @returns {Promise<{ present: Array<{ key: string, updatedAt: number }>, missing: string[] }>}
 */
export async function queryClientStatePresence({ db, userId, namespace, keys, touchBefore, now }) {
  /** key → 当前 updated_at；不在的 key 不进来。 */
  const stamps = new Map();
  const chunkedKeys = new Set();
  for (const { root, chunkCount, chunkRows } of await readStateStamps(db, userId, namespace, keys)) {
    if (chunkCount !== null && chunkRows === null) continue; // 切片不齐，读不出来
    stamps.set(root.key, root.updated_at);
    if (chunkCount !== null) chunkedKeys.add(root.key);
  }

  if (touchBefore !== undefined) {
    const targets = [...stamps]
      .filter(([, updatedAt]) => updatedAt < touchBefore)
      .map(([key, updatedAt]) => (chunkedKeys.has(key)
        ? { namespace, key, updatedAt, chunkNamespace: chunkNamespaceFor(namespace), chunkKeyPrefix: chunkKeyPrefixFor(key) }
        : { namespace, key, updatedAt }));
    const touched = await db.touchClientState(userId, targets, now);
    targets.forEach((target, i) => {
      if (touched[i]) stamps.set(target.key, now);
      else stamps.delete(target.key);
    });
  }

  const present = [];
  const missing = [];
  for (const key of keys) {
    if (stamps.has(key)) present.push({ key, updatedAt: stamps.get(key) });
    else missing.push(key);
  }
  return { present, missing };
}
