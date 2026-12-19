/**
 * Handler: client-state
 *
 * Cloud mirror of client-side state for the single-user deployment. The
 * client batch-syncs entries up (PUT) whenever convenient — e.g. in the
 * few-seconds window before iOS backgrounds the page — and fire-time
 * hooks read them back via ctx.readState(namespace). One live copy per
 * (user, namespace, key).
 *
 * 反方向也通：hook 用 ctx.writeState() 写进来的条目和这里写的完全同构
 * （落库共用 lib/client-state-store.js），客户端 GET 回去读得到，读的时候
 * 不区分是谁写的。
 *
 *   PUT    /client-state                 batch upsert, last-write-wins on updatedAt
 *                                        （entry 可带 version / builtAt 护栏，按内容
 *                                        新旧而非请求先后比较；被拦下的 key 在
 *                                        data.skippedEntries 里逐条回报。entry 的
 *                                        value 传 null = 删掉这个 key，连切片行一起，
 *                                        同一套 last-write-wins；删掉的条数在
 *                                        data.deleted。配了 clientStateQuota 的命名
 *                                        空间写完超限时淘汰最久没用的条目，条数在
 *                                        data.evicted。entry 可以不带 value、只带
 *                                        valueSha256：库里内容一致就只推进时间戳，
 *                                        条数在 data.unchanged；对不上的在
 *                                        data.valueRequired 里点名，要带完整 value
 *                                        重发）
 *   GET    /client-state?namespace=<ns>  one namespace's entries (decrypted, response re-encrypted)
 *                                        （密文解不开的 key 不进 entries，列在
 *                                        undecryptable: [{ key, updatedAt, code }]）
 *   DELETE /client-state                 wipe every entry of this user
 *   DELETE /client-state?namespace=<ns>  只清这一个命名空间（连它的大值切片行一起），
 *                                        返回 data.deleted = 删掉的行数
 *   POST   /client-state/presence        一批 key 在不在（不读 value、不解密），可选给
 *                                        够旧的顺手续期；见 createClientStatePresenceHandler
 *
 * 「云端有哪些命名空间」是另一个端点：`GET /client-state/namespaces`
 * （见 handlers/client-state-namespaces.js）。
 *
 * 单条 value 超过 200KB 时由服务端透明分块（见 lib/state-chunks.js）：写入时
 * 切片跨行存储，GET / readState 返回拼好的原值，客户端与 hook 作者无感。
 * 单条总上限默认 5MB，工厂配置 maxStateValueBytes 可调。批内某条超限/非法
 * 只拒它自己：有拒绝时响应带 data.rejected 逐条给原因，全部成功时响应形状
 * 与单值时代完全一致。
 *
 * Auth & crypto follow the existing endpoints exactly: X-Client-Token is
 * all-or-nothing via resolveTenant, PUT bodies must be encrypted
 * (X-Payload-Encrypted / X-Encryption-Version), values are stored as
 * encryptForStorage ciphertext under the per-user key, and GET responses
 * ride the existing encrypted-response envelope.
 */

import { deriveUserEncryptionKey, decryptPayload, encryptPayload, decryptFromStorage } from '../lib/encryption.js';
import { bodyTooLargeResponse, getHeader, isPlainObject, parseEncryptedBody, requireUserId, responseEncryptOptions } from '../lib/request.js';
import {
  STATE_CHUNK_SLICE_BYTES,
  DEFAULT_MAX_STATE_VALUE_BYTES,
  INTERNAL_STATE_CHAR_RE,
  chunkNamespaceFor,
  chunkKeyPrefixFor,
  resolveClientStateEntries,
} from '../lib/state-chunks.js';
import {
  MAX_STATE_ENTRIES_PER_BATCH,
  MAX_NAMESPACE_CHARS,
  MAX_KEY_CHARS,
  stateValueBytes,
  writeClientStateEntries,
  queryClientStatePresence,
  STATE_VALUE_SHA256_RE,
  planClientStateQuota,
  findOversizeQuotaNamespaces,
} from '../lib/client-state-store.js';
import { validOwner, validOwnerGeneration } from '../lib/cloud-data-guard.js';
import { STORED_DATA_UNDECRYPTABLE_CODE } from '../lib/errors.js';

// 单个存储行的 plaintext 上限 = 分块切片大小：≤ 此值的 value 走历史单行路径
// （存储字节级不变），超过的由服务端透明分块（见 lib/state-chunks.js）。
export const MAX_STATE_VALUE_BYTES = STATE_CHUNK_SLICE_BYTES;
// "a few dozen entries in one background-window request" is the design
// load; 200 bounds a single request with generous headroom.
export const MAX_STATE_ENTRIES_PER_REQUEST = MAX_STATE_ENTRIES_PER_BATCH;

function err(status, code, message, details) {
  const error = details === undefined ? { code, message } : { code, message, details };
  return { status, body: { success: false, error } };
}

function rejectEntry(entry, index, code, message, extra) {
  const rejection = { index, code, message, ...(extra || {}) };
  if (entry && typeof entry === 'object') {
    if (typeof entry.namespace === 'string') rejection.namespace = entry.namespace;
    if (typeof entry.key === 'string') rejection.key = entry.key;
  }
  return rejection;
}

// namespace / key 的形状规则（PUT 与 presence 共用）：null = 合法，否则返回原因。
function stateNameProblem(value, maxChars) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxChars) {
    return `必须是 1-${maxChars} 字符的字符串`;
  }
  if (INTERNAL_STATE_CHAR_RE.test(value)) return '不能包含控制字符（\\u0000-\\u001f 为库内部保留）';
  return null;
}

// 逐条校验：返回 null（合法）或拒绝对象（进 data.rejected，只拒这一条）。
function validateEntry(entry, index, maxValueBytes) {
  if (!isPlainObject(entry)) {
    return rejectEntry(entry, index, 'INVALID_STATE_ENTRY', `entries[${index}] 必须是对象`);
  }
  const namespaceProblem = stateNameProblem(entry.namespace, MAX_NAMESPACE_CHARS);
  if (namespaceProblem) {
    return rejectEntry(entry, index, 'INVALID_STATE_NAMESPACE', `entries[${index}].namespace ${namespaceProblem}`);
  }
  const keyProblem = stateNameProblem(entry.key, MAX_KEY_CHARS);
  if (keyProblem) {
    return rejectEntry(entry, index, 'INVALID_STATE_KEY', `entries[${index}].key ${keyProblem}`);
  }
  // value 两种形态：字符串 = 覆盖写；null = 删掉这个 key（与 hook 侧 ctx.writeState
  // 同一个语义，落库共用 lib/client-state-store.js）。别的类型一律拒。null 没有
  // 内容，大小校验与加密都不适用。
  // 不带 value、带 valueSha256 = 只带哈希，内容没变就不用重传（同一个 store）。
  const hashOnly = entry.value === undefined && typeof entry.valueSha256 === 'string';
  if (hashOnly && !STATE_VALUE_SHA256_RE.test(entry.valueSha256)) {
    return rejectEntry(entry, index, 'INVALID_STATE_VALUE_HASH', `entries[${index}].valueSha256 必须是 value 的 UTF-8 字节的 SHA-256（64 位小写十六进制）`);
  }
  if (!hashOnly && entry.value !== null && typeof entry.value !== 'string') {
    return rejectEntry(entry, index, 'INVALID_STATE_VALUE', `entries[${index}].value 必须是字符串（宿主自行序列化），或 null 表示删除`);
  }
  if (typeof entry.value === 'string') {
    const bytes = stateValueBytes(entry.value);
    if (bytes > maxValueBytes) {
      return rejectEntry(entry, index, 'STATE_VALUE_TOO_LARGE', `entries[${index}].value 超过单条总上限`, { bytes, maxBytes: maxValueBytes });
    }
  }
  if (!Number.isInteger(entry.updatedAt) || entry.updatedAt <= 0) {
    return rejectEntry(entry, index, 'INVALID_STATE_UPDATED_AT', `entries[${index}].updatedAt 必须是正整数（epoch 毫秒）`);
  }
  // 条件写护栏（可选）：`version` 与 `builtAt` 是同一个东西的两个名字——内容
  // 本身的构建时刻（或单调递增版本号）。带了它，last-write-wins 比较用它而
  // 不是 updatedAt：慢网下晚到的旧包（builtAt 更小）盖不掉先到的新包。
  const guard = entry.version ?? entry.builtAt;
  if (guard !== undefined && (!Number.isInteger(guard) || guard <= 0)) {
    return rejectEntry(entry, index, 'INVALID_STATE_VERSION', `entries[${index}].version / builtAt 必须是正整数（毫秒时间戳或单调递增版本号）`);
  }
  // 云端归属（可选）：形状在这里按条拒，规则和 lib/cloud-data-guard.js 同一份；
  // 归属是否已停用要查库，仍由落库时的事务守卫整批判定。
  if (entry.owner !== undefined && entry.owner !== null && !validOwner(entry.owner)) {
    return rejectEntry(entry, index, 'INVALID_CLOUD_OWNER', `entries[${index}].owner 必须是 { type, id, label? }（type ≤ 100、id ≤ 300、label ≤ 300 字符）`);
  }
  // null 与缺省同义（落库时按 0），和 owner 的 null 一个口径。
  if (entry.ownerGeneration != null && !validOwnerGeneration(entry.ownerGeneration)) {
    return rejectEntry(entry, index, 'INVALID_CLOUD_OWNER_GENERATION', `entries[${index}].ownerGeneration 必须是非负整数`);
  }
  return null;
}

/**
 * 带加密请求体的端点共用的前置步骤：鉴权（resolveTenant）、X-User-Id、加密头，
 * 再把信封解开成 JSON 对象。
 *
 * @returns {Promise<{ error: { status: number, body: Object } } | { db: Object, userId: string, userKey: CryptoKey|string, payload: Object }>}
 */
async function openEncryptedRequest(ctx, headers, body) {
  const tenantResult = await ctx.tenantManager.resolveTenant(headers);
  if (!tenantResult.ok) return { error: tenantResult.error };
  const { db, masterKey } = tenantResult.context;

  if (getHeader(headers, 'x-payload-encrypted') !== 'true') {
    return { error: err(400, 'ENCRYPTION_REQUIRED', '请求体必须加密') };
  }
  const gate = requireUserId(headers);
  if (gate.error) return { error: gate.error };
  const { userId } = gate;
  if (getHeader(headers, 'x-encryption-version') !== '1') {
    return { error: err(400, 'UNSUPPORTED_ENCRYPTION_VERSION', '加密版本不支持') };
  }

  const parsedBody = parseEncryptedBody(body);
  if (!parsedBody.ok) return { error: { status: 400, body: { success: false, error: parsedBody.error } } };

  const userKey = await deriveUserEncryptionKey(userId, masterKey);
  let payload;
  try {
    payload = await decryptPayload(parsedBody.data, userKey, { maxBytes: ctx.maxRequestBodyBytes });
  } catch (error) {
    const tooLarge = bodyTooLargeResponse(error);
    if (tooLarge) return { error: tooLarge };
    if (error instanceof SyntaxError) {
      return { error: err(400, 'INVALID_PAYLOAD_FORMAT', '解密后的数据不是有效 JSON') };
    }
    return { error: err(400, 'DECRYPTION_FAILED', '请求体解密失败') };
  }
  if (!isPlainObject(payload)) return { error: err(400, 'INVALID_PAYLOAD_FORMAT', '解密后的数据必须是 JSON 对象') };
  return { db, userId, userKey, payload };
}

export function createClientStateHandler(ctx) {
  async function PUT(headers, body) {
    const opened = await openEncryptedRequest(ctx, headers, body);
    if (opened.error) return opened.error;
    const { db, userId, userKey, payload } = opened;

    const entries = payload.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
      return err(400, 'INVALID_STATE_ENTRIES', 'entries 必须是非空数组');
    }
    if (entries.length > MAX_STATE_ENTRIES_PER_REQUEST) {
      return err(400, 'TOO_MANY_STATE_ENTRIES', `单次最多 ${MAX_STATE_ENTRIES_PER_REQUEST} 条`, { count: entries.length });
    }
    const maxValueBytes = Number.isInteger(ctx.maxStateValueBytes) && ctx.maxStateValueBytes > 0
      ? ctx.maxStateValueBytes
      : DEFAULT_MAX_STATE_VALUE_BYTES;

    // 逐条校验：坏条目只拒它自己（进 rejected），好条目照常入库。
    const valid = [];
    const rejected = [];
    for (let i = 0; i < entries.length; i++) {
      const rejection = validateEntry(entries[i], i, maxValueBytes);
      if (rejection) {
        rejected.push(rejection);
      } else {
        const entry = entries[i];
        // builtAt 归一成 version（两个名字同一个语义，见 validateEntry）。
        const guard = entry.version ?? entry.builtAt;
        valid.push({ index: i, entry: guard !== undefined ? { ...entry, version: guard } : entry });
      }
    }

    // 配了 clientStateQuota 的命名空间：这批自己的写入就超过上限时整组拒掉——写进
    // 去也腾不出地方（这批自己的条目不会被淘汰），只会把别的条目全挤掉。
    const quotaLimits = planClientStateQuota(ctx.clientStateQuota);
    const oversize = findOversizeQuotaNamespaces(valid.map((item) => item.entry), quotaLimits);
    const accepted = [];
    for (const { index, entry } of valid) {
      const over = typeof entry.value === 'string' ? oversize.get(entry.namespace) : undefined;
      if (over) {
        rejected.push(rejectEntry(entry, index, 'STATE_QUOTA_EXCEEDED',
          `entries[${index}]：这批写进命名空间 ${entry.namespace} 的内容合计超过它的存储配额`, over));
      } else {
        accepted.push(entry);
      }
    }
    rejected.sort((a, b) => a.index - b.index);

    if (typeof db.upsertClientState !== 'function') {
      return err(501, 'CLIENT_STATE_NOT_SUPPORTED', '当前数据库适配器不支持 client_state');
    }

    // 落库（加密 + 大值分块 + 旧切片清理 + value:null 的删除）与 hook 的
    // ctx.writeState() 共用 lib/client-state-store.js。
    const { upserted, skipped, deleted, evicted, skippedEntries, unknown, unchanged, valueRequired } = await writeClientStateEntries({
      db, userId, userKey, entries: accepted, quota: ctx.clientStateQuota,
    });

    const data = { upserted, skipped };
    if (unknown > 0) data.unknown = unknown;
    // 有 key 被删掉才带 deleted：不含删除的请求，响应形状与从前一字不差。
    if (deleted > 0) data.deleted = deleted;
    // 为守 clientStateQuota 淘汰掉的旧条目数，同样只在有淘汰时才带。
    if (evicted > 0) data.evicted = evicted;
    // 被 last-write-wins（含 version 护栏）拦下的 key 逐条回报：带护栏的写入
    // 方要靠它区分「写进去了」和「库里已有更新的数据、这次被忽略」。删除被
    // 拦下的也在这里（库里那行比这次的 updatedAt 新，行留着没删）。
    if (skippedEntries.length > 0) data.skippedEntries = skippedEntries;
    // 只带哈希的条目：命中的已算进 upserted，这里另报几条没重写 value；对不上的逐条
    // 点名，等调用方带完整 value 重发（这一次什么都没写）。
    if (unchanged > 0) data.unchanged = unchanged;
    if (valueRequired) data.valueRequired = valueRequired;
    if (rejected.length > 0) data.rejected = rejected;
    return { status: 200, body: { success: true, data } };
  }

  async function GET(url, headers) {
    const tenantResult = await ctx.tenantManager.resolveTenant(headers);
    if (!tenantResult.ok) return tenantResult.error;
    const { db, masterKey } = tenantResult.context;

    const gate = requireUserId(headers);
    if (gate.error) return gate.error;
    const { userId } = gate;

    const query = new URL(url, 'https://dummy').searchParams;
    const namespace = query.get('namespace') || '';
    const key = query.get('key');
    if (key !== null && (!key.trim() || key.length > MAX_KEY_CHARS || INTERNAL_STATE_CHAR_RE.test(key))) {
      return err(400, 'INVALID_STATE_KEY', 'key must be non-empty, at most 256 characters, without control characters');
    }
    if (!namespace.trim()) return err(400, 'NAMESPACE_REQUIRED', '必须提供 namespace 查询参数');
    if (INTERNAL_STATE_CHAR_RE.test(namespace)) {
      return err(400, 'INVALID_STATE_NAMESPACE', 'namespace 不能包含控制字符（\\u0000-\\u001f 为库内部保留）');
    }

    if (typeof db.getClientState !== 'function') {
      return err(501, 'CLIENT_STATE_NOT_SUPPORTED', '当前数据库适配器不支持 client_state');
    }

    const userKey = await deriveUserEncryptionKey(userId, masterKey);
    const rows = await db.getClientState(userId, namespace, key === null ? undefined : { key });
    // 分块存储的值在这里拼回原文；块不齐全的 key 视为不存在（不抛错）。
    // 解不开的 key（换过主密钥前写的）不进 entries，单列在 undecryptable 里，
    // 别的 key 照常返回；客户端可以拿这些 key 去 PUT value:null 删掉。
    const undecryptable = [];
    const decrypted = await resolveClientStateEntries(
      key === null ? rows : rows.filter((row) => row.key === key),
      () => db.getClientState(userId, chunkNamespaceFor(namespace), key === null ? undefined : { keyPrefix: chunkKeyPrefixFor(key) }),
      (value) => decryptFromStorage(value, userKey),
      (row) => undecryptable.push({ key: row.key, updatedAt: row.updated_at, code: STORED_DATA_UNDECRYPTABLE_CODE })
    );

    const encryptedResponse = await encryptPayload({
      namespace,
      entries: decrypted,
      ...(undecryptable.length > 0 ? { undecryptable } : {})
    }, userKey, responseEncryptOptions(ctx, headers));
    return { status: 200, body: { success: true, encrypted: true, version: 1, data: encryptedResponse } };
  }

  async function DELETE(url, headers) {
    const tenantResult = await ctx.tenantManager.resolveTenant(headers);
    if (!tenantResult.ok) return tenantResult.error;
    const { db } = tenantResult.context;

    const gate = requireUserId(headers);
    if (gate.error) return gate.error;
    const { userId } = gate;

    // 带 namespace 查询参数 = 只清这一个命名空间；不带 = 整表全清（一直以来的
    // 行为，老调用方一个字节都不用改）。
    const namespace = new URL(url, 'https://dummy').searchParams.get('namespace');
    if (namespace !== null) {
      if (!namespace.trim()) {
        return err(400, 'INVALID_STATE_NAMESPACE', 'namespace 传了就不能是空的（要整表全清就别带这个参数）');
      }
      if (INTERNAL_STATE_CHAR_RE.test(namespace)) {
        // 控制字符是库内部保留的（切片保留命名空间就以 \u001f 开头）。挡在这里
        // 是为了别让调用方绕过折算规则直接点名去删一个存储实现细节。
        return err(400, 'INVALID_STATE_NAMESPACE', 'namespace 不能包含控制字符（\\u0000-\\u001f 为库内部保留）');
      }
      if (typeof db.deleteClientStateNamespaces !== 'function') {
        return err(501, 'CLIENT_STATE_NAMESPACE_DELETE_NOT_SUPPORTED', '当前数据库适配器不支持按命名空间删除 client_state');
      }
      // 原命名空间和它的切片保留命名空间一起删，同一个事务：只删前者的话，大值
      // 那几行切片留在库里成孤儿——读不出来，也没有别的路径会去清它们。
      const deleted = await db.deleteClientStateNamespaces(userId, [namespace, chunkNamespaceFor(namespace)]);
      return { status: 200, body: { success: true, data: { deleted, namespace } } };
    }

    if (typeof db.clearClientState !== 'function') {
      return err(501, 'CLIENT_STATE_NOT_SUPPORTED', '当前数据库适配器不支持 client_state');
    }

    const deleted = await db.clearClientState(userId);
    return { status: 200, body: { success: true, data: { deleted } } };
  }

  return { PUT, GET, DELETE };
}

/**
 * POST /client-state/presence：一批 key 在不在，可选顺手续期。
 *
 * 给「按内容哈希存、只传云端没有的」这类用法：先问一句哪些 key 已经在了，不用
 * 把几 MB 的 value 读回来解密。鉴权与加密头和 PUT 完全一致，请求体（解密后）：
 *
 *   { namespace: string, keys: string[], touchOlderThanMs?: number }
 *
 * 响应是明文（只有 key 和时间戳）：
 *
 *   { success: true, data: { present: [{ key, updatedAt }], missing: [key, ...] } }
 *
 *   - present = 之后 GET 这个 key 读得出完整值（大值切片齐全且同戳）。不解密，
 *     所以密文解不开的条目也报 present。
 *   - keys 重复的按第一次出现去重，结果按去重后的顺序排。
 *   - touchOlderThanMs（正整数毫秒）：present 且 updatedAt 早于「现在 - 它」的
 *     key 续期，根行和切片行的 updated_at 一起改成服务端当前时刻，响应里回新值；
 *     clientStateTtl 的清理就不会把还在用的条目扫走。续期时撞上并发改写或删除的
 *     key 报 missing。不带这个参数是纯只读。
 */
export function createClientStatePresenceHandler(ctx) {
  async function POST(headers, body) {
    const opened = await openEncryptedRequest(ctx, headers, body);
    if (opened.error) return opened.error;
    const { db, userId, payload } = opened;

    const namespaceProblem = stateNameProblem(payload.namespace, MAX_NAMESPACE_CHARS);
    if (namespaceProblem) return err(400, 'INVALID_STATE_NAMESPACE', `namespace ${namespaceProblem}`);
    const keys = payload.keys;
    if (!Array.isArray(keys) || keys.length === 0) {
      return err(400, 'INVALID_STATE_KEYS', 'keys 必须是非空数组');
    }
    if (keys.length > MAX_STATE_ENTRIES_PER_BATCH) {
      return err(400, 'TOO_MANY_STATE_KEYS', `单次最多 ${MAX_STATE_ENTRIES_PER_BATCH} 个 key`, { count: keys.length });
    }
    for (let i = 0; i < keys.length; i++) {
      const keyProblem = stateNameProblem(keys[i], MAX_KEY_CHARS);
      if (keyProblem) return err(400, 'INVALID_STATE_KEY', `keys[${i}] ${keyProblem}`, { index: i });
    }
    // null 与缺省同义，和 PUT 的 ownerGeneration 一个口径。
    const touchOlderThanMs = payload.touchOlderThanMs ?? undefined;
    if (touchOlderThanMs !== undefined && (!Number.isSafeInteger(touchOlderThanMs) || touchOlderThanMs <= 0)) {
      return err(400, 'INVALID_TOUCH_OLDER_THAN_MS', 'touchOlderThanMs 必须是正整数（毫秒）');
    }

    if (typeof db.getClientStateStamps !== 'function'
      || (touchOlderThanMs !== undefined && typeof db.touchClientState !== 'function')) {
      return err(501, 'CLIENT_STATE_PRESENCE_NOT_SUPPORTED', '当前数据库适配器不支持 client_state 存在性查询');
    }

    const now = Date.now();
    const data = await queryClientStatePresence({
      db,
      userId,
      namespace: payload.namespace,
      keys: [...new Set(keys)],
      touchBefore: touchOlderThanMs === undefined ? undefined : now - touchOlderThanMs,
      now,
    });
    return { status: 200, body: { success: true, data } };
  }

  return { POST };
}
