/**
 * ReiStandard Client SDK
 *
 * Lightweight browser client that handles:
 *  - AES-256-GCM encryption using the Web Crypto API (for amsg-server's
 *    schedule path and amsg-instant 0.1.x)
 *  - Optional plaintext mode for amsg-instant 0.2.x (instantEncryption: false)
 *  - Push subscription management via the Push API
 *  - The platform-agnostic `deliver()` delivery primitive (2.5.0+) which
 *    coordinates the foreground transport (SSE / JSON) with an out-of-band
 *    observation channel (SW broadcast / IPC / native push / polling …)
 *    so callers get a single correct outcome instead of having to second-
 *    guess "did the message actually land?". See the README's `deliver()`
 *    section for usage and the five-outcome contract.
 *
 * Usage:
 *   import { ReiClient } from '@rei-standard/amsg-client';
 *
 *   const client = new ReiClient({
 *     baseUrl: 'https://example.com/api/v1',
 *     userId: '550e8400-e29b-41d4-a716-446655440000',
 *   });
 *
 *   // Fetch user key and initialise encryption
 *   await client.init();
 *
 *   // Schedule a message (payload is auto-encrypted)
 *   await client.scheduleMessage({ ... });
 */

import { base64UrlToBytes, bytesToBase64, validateAvatarUrl } from '@rei-standard/amsg-shared';
import { gunzipToText, gzipIfSmaller, looksGzipped } from './compression.js';
import { hashStateValue } from './latest-state-sync.js';

// `TextEncoder` is stateless — hoist once instead of allocating a fresh
// instance for every encrypt + payload-size check.
const TEXT_ENCODER = new TextEncoder();

/** @typedef {import('./latest-state-sync.js').StateSyncEntry} StateSyncEntry */
/** @typedef {import('./latest-state-sync.js').StateHashEntry} StateHashEntry */
/** @typedef {import('@rei-standard/amsg-shared').MessageKind} MessageKind */
/** @typedef {import('@rei-standard/amsg-shared').MessageType} MessageType */
/** @typedef {import('@rei-standard/amsg-shared').PushSource} PushSource */
/** @typedef {import('@rei-standard/amsg-shared').AmsgPush} AmsgPush */
/** @typedef {import('@rei-standard/amsg-shared').ContentPush} ContentPush */
/** @typedef {import('@rei-standard/amsg-shared').ReasoningPush} ReasoningPush */
/** @typedef {import('@rei-standard/amsg-shared').ToolRequestPush} ToolRequestPush */
/** @typedef {import('@rei-standard/amsg-shared').ErrorPush} ErrorPush */
/** @typedef {import('@rei-standard/amsg-shared').ResultPush} ResultPush */

/** @typedef {{ type: string, id: string, label?: string }} CloudOwner */
/** @typedef {'task'|'state'|'credential'|'outbox'|'subscription'} CloudResourceType */
/** @typedef {{ source: string, code: string, message: string }} CloudDataGap */
/** @typedef {{ id: string, type: CloudResourceType, owner: CloudOwner|null, kind: string|null, label: string, byteSize: number|null, updatedAt: number|null, status: string|null }} CloudResource */
/** @typedef {{ resources: CloudResource[], nextCursor: string|null, complete: boolean, gaps: CloudDataGap[], summary?: CloudDataSummary }} CloudDataPage */
/** @typedef {{ counts: Array<{type: CloudResourceType, count: number, byteSize: number|null}>, total: number, complete: boolean, gaps: CloudDataGap[] }} CloudDataSummary */
/** @typedef {{ mode: 'purge'|'retire-owner', resourceIds?: string[], owner?: CloudOwner, types?: CloudResourceType[] }} CloudCleanupSelection */
/** @typedef {{ id: string, mode: 'purge'|'retire-owner', owner: CloudOwner|null, resources: CloudResource[], count: number, expiresAt: number, counts: Array<{type: CloudResourceType, count: number}>, impacts: string[], complete: boolean, gaps: CloudDataGap[] }} CloudCleanupPlan */
/** @typedef {{ id: string, planId: string, mode: 'purge'|'retire-owner', owner: CloudOwner|null, status: 'pending'|'running'|'completed'|'failed', counts: Array<{type: CloudResourceType, deleted: number, remaining: number, failed: number}>, errors: Array<{resourceId?: string, code: string, message: string}>, createdAt: number, updatedAt: number }} CloudCleanupOperation */
/** @typedef {{ operations: CloudCleanupOperation[], complete: boolean, gaps: CloudDataGap[] }} CloudCleanupOperations */
/** @typedef {{ owner: CloudOwner, retired: boolean, generation: number, updatedAt: number|null, complete: boolean, gaps: CloudDataGap[] }} CloudOwnerState */
/**
 * @template T
 * @typedef {{ success: boolean, data?: T, error?: {code: string, message: string, details?: unknown}, encrypted?: boolean, version?: number }} CloudDataResponse
 */

const CLOUD_RESOURCE_TYPES = new Set(['task', 'state', 'credential', 'outbox', 'subscription']);

function requireCloudString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`[rei-standard-amsg-client] ${name} must be a non-empty string`);
  }
}

function validateCloudOwner(owner) {
  requireCloudString(owner?.type, 'owner.type');
  requireCloudString(owner?.id, 'owner.id');
}

/**
 * @typedef {Object} ReiClientConfig
 * @property {string} baseUrl                            - Default base URL of the API (e.g. https://host/api/v1).
 *                                                         In plaintext-instant mode (`instantEncryption: false`)
 *                                                         this can be the amsg-instant Worker URL directly.
 * @property {Record<string, string>} [customBaseUrls]   - Optional per-endpoint base URL overrides.
 *                                                         Key is the endpoint name (e.g. `instant`); value is
 *                                                         the base URL to use for that endpoint instead of
 *                                                         `baseUrl`. Useful when different endpoints live on
 *                                                         different deployments (e.g. `instant` on Cloudflare
 *                                                         Workers while the rest run on Netlify). Future
 *                                                         endpoints (e.g. `schedule`, `messages`) can be
 *                                                         overridden the same way without an API change.
 * @property {string} [userId]                           - Current user identifier (UUID v4). Required for the
 *                                                         encrypted path (default `instantEncryption: true`,
 *                                                         and for `scheduleMessage` / `listMessages` /
 *                                                         `updateMessage` always). Can be omitted only when
 *                                                         `instantEncryption: false` AND you do not call any
 *                                                         encrypted method.
 * @property {boolean} [instantEncryption=true]          - When `false`, `sendInstant()` / `deliver()` post
 *                                                         plaintext JSON to amsg-instant 0.2.x+. `init()`
 *                                                         becomes a no-op. All other methods
 *                                                         (`scheduleMessage` etc.) keep using AES-256-GCM
 *                                                         regardless of this flag.
 * @property {string} [instantClientToken]               - When set, sent as the `X-Client-Token` header by
 *                                                         `sendInstant()` / `deliver()` in plaintext mode.
 *                                                         Note: this is a *weak* shared secret — it ships
 *                                                         inside any frontend bundle that uses it, so
 *                                                         devtools can read it. Use for casual URL-direct
 *                                                         abuse only.
 * @property {string} [serverToken]                       - Optional shared secret for a single-user amsg-server.
 *                                                         When set, sent as the `X-Client-Token` header on
 *                                                         amsg-server endpoints (schedule / messages / update /
 *                                                         cancel / user-key / init). Not applied to the instant
 *                                                         path (that uses `instantClientToken`).
 * @property {number|null} [maxPayloadBytes=null]        - Optional local UTF-8 byte cap for outgoing request
 *                                                         payloads before encryption. `null` / omitted means
 *                                                         no SDK-level request-size limit.
 * @property {string[]} [serverFeatures]                 - 已经知道的服务端 features（`GET /capabilities` 的
 *                                                         `features`）。给了 SDK 就不再自己探测；传 `[]` 等于
 *                                                         「什么都不支持」，不探测也不压缩。不给时 SDK 在第一次
 *                                                         请求时后台探测一次，探测回来之前按不支持处理。
 * @property {false | CompressionConfig} [compression]   - 传输压缩。默认开，但只在确认服务端支持之后才真正压；
 *                                                         `false` 把信封和 HTTP 两层都关掉。
 */

/**
 * @typedef {Object} CompressionConfig
 * @property {boolean} [envelope=true]               - 信封压缩：明文先 gzip 再加密，并声明能收压缩过的加密响应。
 *                                                     服务端要有 `envelope-gzip`。
 * @property {boolean} [http]                        - 请求体带 `Content-Encoding: gzip`。服务端要有
 *                                                     `gzip-request-body`，跨域时 CORS 还要放行这个头。
 *                                                     不写 = 自动：PUT / DELETE 先试，预检过不去就改发不压的；
 *                                                     POST 等同一个 origin 上有请求证实放行了才压。`true` = 宿主
 *                                                     担保已放行，所有方法从第一次就压。`false` = 关。
 * @property {number} [envelopeThresholdBytes=1024]  - 明文不到这么多字节就不做信封压缩。
 * @property {number} [httpThresholdBytes=16384]     - 最终请求体不到这么多字节就不做 HTTP 层压缩。
 * @property {(bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>} [gzip] - 备用压缩函数，
 *                                                     `CompressionStream` 不存在、抛错或产出不完整时用。产出同样要过
 *                                                     完整性校验；不要改动传进来的字节。
 * @property {number} [maxDecompressedBytes=134217728] - 响应信封解压后的字节上限（默认 128 MiB）。
 */

/** @typedef {{ iv: string, authTag: string, encryptedData: string }} EncryptedEnvelope */

/**
 * @typedef {Object} ReiRequestOptions
 * @property {string} [method='POST']
 * @property {unknown} [payload]               - 可 JSON 序列化的值；不给就不带 body。
 * @property {boolean} [encrypt=true]          - `true`：payload 装进加密信封（要先 `init()`）；`false`：明文 JSON。
 * @property {Record<string, string | number | boolean | undefined | null>} [query] - 值为 undefined / null 的键跳过。
 * @property {Record<string, string> | Headers} [headers] - 追加的请求头，盖不掉 SDK 自己设的那些（不分大小写）。
 * @property {AbortSignal} [signal]
 * @property {string} [baseUrl]                - 覆盖基址，默认用构造参数的 `baseUrl`。
 * @property {boolean} [decryptResponse=true]  - 响应是 `{ encrypted: true, data: 信封 }` 时把 `data` 解开。
 * @property {boolean} [rawResponse=false]     - `true`：直接返回 fetch 的 `Response`，不解析也不解密。
 * @property {boolean} [compress=true]         - `false`：这一次请求不压缩，也不声明能收压缩的响应。
 */

/**
 * @typedef {Object} ObservedDeliveryReceipt
 * Receipt produced by the caller's out-of-band observation channel and
 * fed back to `deliver()` via `opts.delivery.observed`. Identifies the
 * delivered message so a concurrent send's signal cannot accidentally
 * satisfy this call's await.
 *
 * Identity requirement: **at least one** of `messageId` or `sessionId`
 * MUST be a non-empty string. A receipt with neither is invalid — the
 * library treats it as if the observed Promise never resolved (the race
 * keeps waiting). This is enforced at runtime; an empty receipt is a
 * caller-side bug, not a successful delivery.
 *
 * @property {string} [messageId]   - Stable per-message identifier.
 * @property {string} [sessionId]   - Session-scoped delivery identifier.
 * @property {string} [channel]     - Free-form origin label for diagnostics
 *                                    (e.g. 'sw', 'ipc', 'native', 'poll').
 *                                    Not validated by the library.
 */

/**
 * @typedef {'delivered'
 *   | 'completed-unconfirmed'
 *   | 'timeout'
 *   | 'cancelled'
 *   | 'send-failed'} DeliveryOutcome
 *
 * Terminal outcome of a `deliver()` call.
 *
 * - **delivered** — observed-mode only: the caller's observation channel
 *   produced a valid receipt within budget. Truth-grade success.
 * - **completed-unconfirmed** — transport-only mode only: transport
 *   reached natural EOF cleanly but there is no truth signal to confirm
 *   downstream consumption. Best-effort optimistic; the caller decides
 *   how to interpret it.
 * - **timeout** — total budget exhausted with no terminal signal; or,
 *   in observed mode, transport ended cleanly but the observation
 *   channel failed to deliver within grace (the observation pipeline
 *   may itself be broken — this is NOT classified as send-failed).
 *   `detail.observationChannelStalled` is set in the latter case.
 * - **cancelled** — caller `signal.abort()` fired and no delivery was
 *   observed within the cancellation grace.
 * - **send-failed** — transport rejected (with a captured error) AND no
 *   observed delivery landed within grace. Only fires when transport
 *   has a real error — a clean transport is never `send-failed`.
 */

/**
 * @typedef {Object} DeliveryResultDetail
 * @property {number}  waitedMs                       - Wall-clock ms spent in `deliver()`.
 * @property {boolean} [transportEnded]               - True if transport reached natural EOF (vs aborted / errored).
 * @property {unknown} [transportError]               - Non-null if transport rejected.
 * @property {unknown} [transportResponse]            - For JSON transport, the parsed response body.
 * @property {unknown} [chunkHandlerError]            - Non-null if `onChunk` threw at any point. Never promotes the outcome.
 * @property {boolean} [cancelledByCaller]            - True if caller's signal aborted before terminal outcome.
 * @property {boolean} [observationChannelStalled]    - True when observed-mode transport ended clean but observation never produced a valid receipt within grace.
 * @property {ObservedDeliveryReceipt} [receipt]      - Receipt as observed (for the `delivered` case).
 */

/**
 * @typedef {Object} DeliveryResult
 * @property {boolean}              ok        - True iff outcome === 'delivered'.
 * @property {DeliveryOutcome}      outcome
 * @property {DeliveryResultDetail} detail    - Always populated; gives diagnostic context regardless of outcome.
 */

/**
 * @typedef {Object} ObservedDeliverySpec
 * @property {'observed'}                           mode      - Standard path with truth signal.
 * @property {Promise<ObservedDeliveryReceipt>}     observed  - Resolves with a receipt when the message is
 *                                                              observed landed via the canonical out-of-band
 *                                                              channel for this platform (SW broadcast / IPC /
 *                                                              native push / polling …). The library does not
 *                                                              care what produces this promise — it just races
 *                                                              its settlement against transport / timeout /
 *                                                              abort.
 */

/**
 * @typedef {Object} TransportOnlyDeliverySpec
 * @property {'transport-only'} mode - Non-standard / advanced. No out-of-band signal is supplied.
 *                                     In this mode `outcome:'delivered'` will NEVER be returned (no truth
 *                                     signal); a clean transport yields `completed-unconfirmed`.
 */

/**
 * @typedef {Object} DeliverOptions
 * @property {ObservedDeliverySpec | TransportOnlyDeliverySpec} delivery - Discriminated union — caller must
 *   explicitly pick a mode. There is no implicit default to discourage "I forgot to wire up observation".
 * @property {number}   timeoutMs                  - Total budget in ms (transport + post-transport grace).
 * @property {(payload: unknown) => Promise<void> | void} [onChunk] - Optional inline chunk handler for the
 *   foreground SSE transport. If omitted, transport still runs (for delivery effects) but no per-chunk UI
 *   hook fires. Throws are captured into `detail.chunkHandlerError` and do NOT promote the outcome to
 *   `'send-failed'` — UI hook failures are caller-bug-shaped, not transport failures. Not invoked for the
 *   JSON transport.
 * @property {number}   [postTransportGraceMs]     - After transport settles (clean OR error), max wait for
 *   the observation channel before declaring failure. Default = `min(remainingBudget, max(5000, timeoutMs * 0.1))`.
 *   The 5s floor protects the grace from being slashed to ~0 by very short timeouts; the 10% scale gives
 *   sensible grace across 30s / 300s / multi-minute budgets. **Cancel-path note**: when the caller's
 *   `signal` fires before any other terminal event, the late-receipt window after the abort is
 *   `grace / 2` (the other half is reserved for cleanup). Tune this knob with that halving in mind if
 *   you care about late-arriving receipts after user cancellation.
 * @property {AbortSignal} [signal]                - Cooperative cancellation. Pre-flight: if already aborted
 *   at entry, returns `cancelled` synchronously without dispatching transport. Listeners added to this
 *   signal are removed on every terminal outcome, so a long-lived signal reused across many calls does
 *   not accumulate stale handlers.
 * @property {Record<string, string>} [headers]    - Extra request headers forwarded into the underlying fetch.
 *   Caller-supplied keys are merged AFTER `Content-Type`/encryption headers, so they can override
 *   `Content-Type` but NOT `X-User-Id` / `X-Payload-Encrypted` / `X-Encryption-Version` / `X-Client-Token`
 *   / `Authorization` (use the `authorization` option for the last one).
 * @property {string}   [authorization]            - Optional `Authorization` header forwarded as-is. Mirrors
 *   `sendInstant`'s `opts.authorization` so migrations from `sendInstant({authorization: ...})` to
 *   `deliver()` don't silently drop the header.
 * @property {string}   [endpointPath='/instant']  - Path under the resolved instant base URL. Pass
 *   `'/continue'` for tool-result resume on amsg-instant 0.9.0+.
 * @property {(meta: RawReadMeta) => void} [onRawRead] - Optional raw-read telemetry hook for the
 *   foreground SSE transport. Fires once per `reader.read()` BEFORE any SSE parsing/filtering, so it
 *   sees every byte that reached the client — including `: keepalive` comment frames that the parser
 *   silently drops. Use it to tell "connection alive but no business data" apart from "no bytes flowing
 *   at all" when diagnosing stalled streams. Purely observational: throws are swallowed and never affect
 *   transport. Not invoked for the JSON transport.
 * @property {boolean | { thresholdBytes?: number }} [compressRequest] - Opt-in gzip of the request
 *   BODY before it is sent (applies to both the SSE and JSON transports — it compresses the request,
 *   not the response). Omit / falsy = OFF and behavior is fully unchanged (backward compatible).
 *   `true` or `{}` enables it at the default 16384-byte (16 KB) threshold; `{ thresholdBytes: N }`
 *   sets a custom threshold. When enabled, the body is gzip-compressed only if its UTF-8 byte length
 *   exceeds the threshold AND the runtime provides `CompressionStream`; otherwise it is sent as
 *   plaintext (graceful degradation, never throws). On compression the request gains the custom
 *   header `X-Amsg-Request-Encoding: gzip` (NOT standard `Content-Encoding`, which CDNs / proxies
 *   would auto-decompress and double-decode) and the body is the raw gzip bytes — the receiving
 *   worker is responsible for gunzipping. Use it when delivering large bodies over slow / flaky
 *   uplinks where a big upload can outrun the connection's send timeout.
 */

/**
 * Metadata for a single raw `reader.read()` on the SSE body, passed to
 * `DeliverOptions.onRawRead`. The response-meta fields
 * (`status` / `contentEncoding` / `contentType`) are only populated on the
 * first invocation; later calls omit them.
 *
 * @typedef {Object} RawReadMeta
 * @property {number}  ts                       - `Date.now()` at the moment the read resolved.
 * @property {number}  byteLength               - Bytes in this chunk (`value?.byteLength ?? 0`).
 * @property {boolean} done                     - The `done` flag from `reader.read()`.
 * @property {string}  textPreview              - First ~120 chars of this chunk decoded as UTF-8,
 *   WITHOUT any keepalive/comment filtering (so `:`-prefixed lines stay visible).
 * @property {string|null} [contentEncoding]    - `res.headers.get('content-encoding')`. First call only.
 * @property {string|null} [contentType]        - `res.headers.get('content-type')`. First call only.
 * @property {number}  [status]                 - `res.status`. First call only.
 */

function makeLocalError(code, message, details) {
  const err = new Error(`[rei-standard-amsg-client] ${message}`);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function isThenable(value) {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

/**
 * Per SSE spec, a single line terminator is `\r\n`, `\n`, or `\r`;
 * an event ends with TWO consecutive terminators. We normalize the
 * buffer to LF-only before framing so the split logic stays a simple
 * `'\n\n'` (a `{2}` quantifier on alternations backtracks and would
 * mis-treat a lone `\r\n` as two terminators).
 */
const SSE_LINE_NORMALIZE = /\r\n?/g;

/**
 * Classify a Content-Type value as 'sse' (text/event-stream), 'json'
 * (application/json + structured-suffix variants like application/problem+json,
 * application/vnd.api+json), or 'unknown'.
 *
 * Properly parses the media-type: splits on `;` to drop parameters, trims,
 * lowercases, then exact-matches. A naïve substring search over the whole
 * header would mis-classify e.g. `application/json; note=text/event-stream`
 * as SSE, or `text/plain; x=application/json` as JSON.
 */
function classifyContentType(contentType) {
  const main = (contentType || '').split(';')[0].trim().toLowerCase();
  if (main === 'text/event-stream') return 'sse';
  if (main === 'application/json') return 'json';
  if (/^application\/[\w.+-]+\+json$/.test(main)) return 'json';
  return 'unknown';
}

/**
 * Default size floor for request-body gzip: bodies at or below this are not
 * worth compressing (the gzip header/overhead can outweigh the gain on tiny
 * payloads). 16 KB matches the contract documented on `DeliverOptions.compressRequest`.
 */
const COMPRESS_REQUEST_DEFAULT_THRESHOLD = 16384;

/**
 * Custom request header used to mark a gzip-compressed body. Deliberately NOT
 * the standard `Content-Encoding` — CDNs / reverse proxies (Cloudflare, etc.)
 * auto-decompress `Content-Encoding: gzip` on the way in, which would double-
 * decompress and corrupt the body. The receiving worker keys off this custom
 * header to know it must gunzip the body itself.
 */
const COMPRESS_REQUEST_HEADER = 'X-Amsg-Request-Encoding';

/**
 * Optionally gzip a request body string before it hits `fetch`.
 *
 * Pure optimization with graceful degradation: returns the original plaintext
 * body (and no extra header) whenever compression is disabled, the body is at
 * or below the threshold, the runtime lacks `CompressionStream`, or anything
 * throws. The wire bytes shrink (Chinese / repetitive JSON compresses ~5-8x)
 * so large uploads finish before flaky links time out — without dropping any
 * context. Decompression is the receiving worker's job (keyed off
 * `X-Amsg-Request-Encoding: gzip`).
 *
 * @param {string} body - The already-serialized request body (plaintext JSON).
 * @param {boolean | { thresholdBytes?: number } | undefined} compressRequest
 *   `undefined`/falsy ⇒ disabled (no-op, backward compatible). `true` / `{}` ⇒
 *   enabled at the 16 KB default. `{ thresholdBytes: N }` ⇒ enabled at N bytes.
 * @returns {Promise<{ body: string | Uint8Array, header: string | null }>}
 *   `header` is the gzip marker header name to set when compression happened,
 *   or `null` to send plaintext with no extra header.
 */
async function maybeCompressRequestBody(body, compressRequest) {
  // Disabled / no opt-in ⇒ behavior unchanged.
  if (!compressRequest) return { body, header: null };

  const threshold =
    typeof compressRequest === 'object' && typeof compressRequest.thresholdBytes === 'number'
      ? compressRequest.thresholdBytes
      : COMPRESS_REQUEST_DEFAULT_THRESHOLD;

  try {
    if (typeof CompressionStream === 'undefined') return { body, header: null };

    const bytes = new TextEncoder().encode(body);
    if (bytes.length <= threshold) return { body, header: null };

    const gz = new Uint8Array(
      await new Response(
        new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))
      ).arrayBuffer()
    );
    return { body: gz, header: COMPRESS_REQUEST_HEADER };
  } catch {
    // Compression is an optimization, never a failure mode: fall back to plaintext.
    return { body, header: null };
  }
}

/**
 * Host of the placeholder endpoint Chromium hands back when it subscribes
 * while a previous subscription is still flagged for removal. `.invalid` is
 * an RFC 2606 reserved TLD — it never resolves, so such a subscription can
 * never receive a push even though it looks structurally complete
 * (endpoint + keys, and `getSubscription()` returns it).
 */
const ZOMBIE_PUSH_ENDPOINT_HOST = 'permanently-removed.invalid';

/**
 * Base wait before re-subscribing after a zombie endpoint, in ms. Grows
 * linearly per attempt (800ms, then 1600ms). Desktop Chrome usually clears
 * the pending-removal flag within ~300ms; mobile and iOS PWAs need more.
 */
const PUSH_SUBSCRIBE_SETTLE_MS = 800;

/** Total `pushManager.subscribe()` attempts, first try included. */
const PUSH_SUBSCRIBE_ATTEMPTS_MAX = 3;

/**
 * 服务端 `GET /outbox` 单页条数上限（amsg-server `MAX_OUTBOX_PAGE_SIZE`）。
 * 本地先拦一道，省得为一个必然被 400 的 limit 跑一趟网络。
 */
const MAX_OUTBOX_PAGE_SIZE = 100;

/** 服务端 `POST /outbox/ack` 单次 ack 条数上限（amsg-server `MAX_OUTBOX_ACK_IDS`）。 */
const MAX_OUTBOX_ACK_IDS = 200;

/** 后台探测没得出结论（断网、5xx）之后，至少隔这么久才再探一次。 */
const FEATURE_PROBE_RETRY_MS = 60_000;

/** 服务端「没读懂请求体」时回的 error.code，都发生在它做任何事之前，重发是安全的。 */
const UNREADABLE_BODY_CODES = new Set([
  'UNSUPPORTED_CONTENT_ENCODING',
  'INVALID_CONTENT_ENCODING',
  'INVALID_JSON',
  'INVALID_REQUEST_BODY',
  'INVALID_ENCRYPTED_PAYLOAD',
  'INVALID_PAYLOAD_FORMAT',
  'DECRYPTION_FAILED',
]);

/**
 * 压缩过的请求是不是因为压缩才被拒的：`unreadable` = 服务端没读懂请求体；
 * `too-large` = 解压后超过服务端上限（这个上限不管没压缩的请求）。
 * @param {Response} res - 只读它的副本，调用方还能照常读 body。
 * @returns {Promise<'unreadable' | 'too-large' | null>}
 */
async function bodyRefusal(res) {
  if (res.status === 415) return 'unreadable';
  if (res.status !== 400 && res.status !== 413) return null;
  const json = await res.clone().json().catch(() => null);
  const code = json?.error?.code;
  if (res.status === 413) return code === 'REQUEST_BODY_TOO_LARGE' ? 'too-large' : null;
  return UNREADABLE_BODY_CODES.has(code) ? 'unreadable' : null;
}

/** 重复执行和执行一次效果相同的方法：报网络错误时分不清到没到服务端，也可以放心补发。 */
const REPLAYABLE_METHODS = new Set(['PUT', 'DELETE']);

/** `baseUrl` 可以是相对路径，按页面地址解析；解析不出来的归到同一个空键。 */
function originOf(url) {
  try {
    return new URL(url, globalThis.location?.href).origin;
  } catch {
    return '';
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ReiClient {
  /**
   * @param {ReiClientConfig} config
   */
  constructor(config) {
    if (!config || !config.baseUrl) throw new Error('[rei-standard-amsg-client] baseUrl is required');

    const instantEncryption = config.instantEncryption !== false;
    if (!config.userId && instantEncryption) {
      throw new Error(
        '[rei-standard-amsg-client] userId is required (omit only when instantEncryption: false)'
      );
    }

    /** @private */
    this._baseUrl = config.baseUrl.replace(/\/+$/, '');
    /** @private */
    this._customBaseUrls = {};
    if (config.customBaseUrls && typeof config.customBaseUrls === 'object') {
      for (const [name, url] of Object.entries(config.customBaseUrls)) {
        if (typeof url === 'string' && url) {
          this._customBaseUrls[name] = url.replace(/\/+$/, '');
        }
      }
    }
    /** @private */
    this._userId = config.userId || '';
    /** @private */
    this._userKey = null;
    this._aesKeyCache = null;
    /** @private */
    this._instantEncryption = instantEncryption;
    /** @private */
    this._instantClientToken = typeof config.instantClientToken === 'string' && config.instantClientToken
      ? config.instantClientToken
      : '';
    /** @private */
    this._serverToken = typeof config.serverToken === 'string' && config.serverToken
      ? config.serverToken
      : '';
    /** @private */
    this._maxPayloadBytes = normalizeMaxPayloadBytes(config.maxPayloadBytes);
    /** @private */
    this._compression = normalizeCompression(config.compression);
    /** @private 服务端 features；`null` = 还不知道，一律按不支持处理。 @type {Set<string> | null} */
    this._serverFeatures = null;
    /**
     * 每个 origin 放不放行 `Content-Encoding` 请求头；没有记录 = 还不知道。服务端自报的
     * features 只说明它读得懂，说明不了 CORS 预检过不过得去，只能靠实际请求证实。
     * @private @type {Map<string, boolean>}
     */
    this._contentEncodingAllowed = new Map();
    /** @private */
    this._probing = false;
    /** @private */
    this._nextProbeAt = 0;
    if (config.serverFeatures !== undefined) this.setServerFeatures(config.serverFeatures);
    /**
     * Per-instance latch (set of method names already warned). The
     * low-level dev warning fires at most once per ReiClient per method.
     * @private @type {Set<string>}
     */
    this._lowLevelWarned = new Set();
  }

  /**
   * Resolve the base URL for a given endpoint, falling back to `baseUrl`.
   *
   * @private
   * @param {string} endpointName
   * @returns {string}
   */
  _resolveBaseUrl(endpointName) {
    return this._customBaseUrls[endpointName] || this._baseUrl;
  }

  /**
   * Attach the single-user shared secret to amsg-server endpoint requests.
   * Never applied to the instant path (that uses instantClientToken).
   * @private
   * @param {Record<string, string>} headers
   * @returns {Record<string, string>}
   */
  _withServerToken(headers) {
    if (this._serverToken) headers['X-Client-Token'] = this._serverToken;
    return headers;
  }

  // ─── Initialisation ─────────────────────────────────────────────

  /**
   * Fetch the user-specific encryption key.
   * Must be called before any encrypted request.
   *
   * In plaintext-instant mode (`instantEncryption: false`) this is a no-op:
   * `sendInstant()` / `deliver()` do not need a userKey. Note that if you
   * also intend to call `scheduleMessage` / `listMessages` / `updateMessage`
   * (which always use AES-256-GCM), you must construct with
   * `instantEncryption: true` (the default) — those methods will throw
   * "Not initialised" otherwise.
   */
  async init() {
    if (this._instantEncryption === false) {
      return;
    }

    const pending = this._send(`${this._baseUrl}/get-user-key`, {
      method: 'GET',
      headers: this._withServerToken({ 'X-User-Id': this._userId })
    });
    this._probeServerFeatures();
    const res = await pending;

    const json = await this._readJson(res);
    if (!json.success) {
      throw Object.assign(new Error(json.error?.message || 'Failed to fetch user key'), { status: res.status, code: json.error?.code });
    }

    const userKey = json?.data?.userKey;
    if (typeof userKey !== 'string' || !/^[0-9a-f]{64}$/i.test(userKey)) {
      throw new Error('[rei-standard-amsg-client] Invalid user key format');
    }

    this._userKey = this._hexToUint8Array(userKey);
  }

  /**
   * Fetch the amsg-server worker's own VAPID public key.
   *
   * A browser needs this as `applicationServerKey` when creating a Web Push
   * subscription. Each self-hosted worker owns its VAPID keypair, so pull the
   * key at runtime rather than baking it into the frontend. Sends
   * `X-Client-Token` when a `serverToken` is configured.
   *
   * @returns {Promise<string>} The base64url VAPID public key.
   * @throws {Error} When the worker has no VAPID public key configured (503).
   */
  async getVapidPublicKey() {
    const res = await this._send(`${this._baseUrl}/vapid-public-key`, {
      method: 'GET',
      headers: this._withServerToken({})
    });

    const json = await this._readJson(res);
    if (!json.success) {
      throw Object.assign(new Error(json.error?.message || 'Failed to fetch VAPID public key'), { status: res.status, code: json.error?.code });
    }
    return json.publicKey;
  }

  /**
   * Fetch the worker's capability manifest (single-user amsg-server 3.0.0+,
   * `GET /capabilities`).
   *
   * Feature detection for deploy drift: an outdated worker lacks newer
   * endpoints/behaviors silently, so the frontend can call this once and
   * show a "worker needs a redeploy" hint instead of leaving new features
   * dead. Feature names are library-defined strings (e.g. `client-state`,
   * `client-state-chunking`, `agentic-hooks`) that grow over time.
   *
   * Sends `X-Client-Token` when a `serverToken` is configured.
   *
   * 结果顺手记进 SDK 自己用的「已知 features」，之后的请求据此决定压不压缩
   * （见 {@link ReiClient#getKnownServerFeatures}）。
   *
   * @returns {Promise<{ serverVersion: string, features: string[] } | null>}
   *   `null` when the worker predates the endpoint (HTTP 404) or the
   *   response is not JSON (e.g. a proxy error page). Other failures
   *   (wrong token, 5xx with a JSON envelope) throw.
   */
  async getCapabilities() {
    const before = this._serverFeatures;
    // 等响应期间别人（宿主、兜底重发）改过 features 就以那次为准，不拿旧结果盖回去。
    const remember = (features) => {
      if (this._serverFeatures === before) this._serverFeatures = new Set(features);
    };
    this._probing = true;
    try {
      // 不走 _send：那里会触发后台探测，而这个请求本身就是探测。
      const res = await fetch(`${this._baseUrl}/capabilities`, {
        method: 'GET',
        headers: this._withServerToken({})
      });
      if (res.status === 404) {
        remember([]);
        return null;
      }

      let json;
      try {
        json = await this._readJson(res);
      } catch (err) {
        // 限流、鉴权、网关的错误页，以及读到一半断线，都说明不了服务端的版本，保持「未知」。
        if (err?.code === 'NON_JSON_RESPONSE' && res.ok) remember([]);
        return null;
      }
      if (!json?.success) throw new Error(json?.error?.message || 'Failed to fetch capabilities');
      const features = Array.isArray(json.features) ? json.features : [];
      remember(features);
      return {
        serverVersion: typeof json.serverVersion === 'string' ? json.serverVersion : '',
        features
      };
    } finally {
      this._probing = false;
      if (!this._serverFeatures) this._nextProbeAt = Date.now() + FEATURE_PROBE_RETRY_MS;
    }
  }

  /**
   * 告诉 SDK 服务端支持哪些 features（宿主自己缓存了 `/capabilities` 时用）。
   * 传 `null` 回到「未知」，下一次请求时 SDK 会重新在后台探测。
   *
   * @param {string[] | null} features
   * @returns {void}
   */
  setServerFeatures(features) {
    if (features !== null && !Array.isArray(features)) {
      throw new TypeError('[rei-standard-amsg-client] serverFeatures must be an array of strings or null');
    }
    this._serverFeatures = features && new Set(features);
    this._nextProbeAt = 0;
  }

  /**
   * SDK 目前认为服务端支持的 features；`null` 表示还不知道。
   * @returns {string[] | null}
   */
  getKnownServerFeatures() {
    return this._serverFeatures && [...this._serverFeatures];
  }

  // ─── Reusable encrypted transport ───────────────────────────────

  /**
   * 把一个值加密成请求信封。宿主自己拼请求时用；能用 {@link ReiClient#request} 就用它，
   * 服务端读不懂压缩内容时的重发由它负责，这里不管。
   *
   * 已知服务端有 `envelope-gzip`、明文够大、而且压完更小时自动先压缩。
   *
   * @param {unknown} payload - 可 JSON 序列化的值；字符串视为已经序列化好的 JSON，不再序列化。
   * @param {{ gzip?: boolean }} [opts] - `false` 一定不压；`true` 不看服务端能力、配置和体积
   *   门槛直接压（压完不更小时仍然用原文）。
   * @returns {Promise<EncryptedEnvelope>}
   */
  async encryptPayload(payload, { gzip } = {}) {
    const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (json === undefined) {
      throw new TypeError('[rei-standard-amsg-client] payload must be JSON-serializable');
    }
    const bytes = TEXT_ENCODER.encode(json);
    const packed = gzip === undefined
      ? await this._gzipForEnvelope(bytes)
      : gzip ? await gzipIfSmaller(bytes, this._compression.gzip) : null;
    return this._sealBytes(packed || bytes);
  }

  /**
   * 解开一个信封，里面是 gzip 时自动解压。
   *
   * @param {EncryptedEnvelope} envelope
   * @returns {Promise<any>} `JSON.parse` 之后的值。
   * @throws {Error} 解压后超过 `compression.maxDecompressedBytes` 时 `code: 'DECOMPRESSED_TOO_LARGE'`。
   */
  async decryptPayload(envelope) {
    if (!this._userKey) throw new Error('[rei-standard-amsg-client] Not initialised. Call init() first.');

    const { iv, authTag, encryptedData } = envelope || {};
    if (typeof iv !== 'string' || typeof authTag !== 'string' || typeof encryptedData !== 'string') {
      throw new Error('[rei-standard-amsg-client] Invalid encrypted payload');
    }

    const ivBytes = this._fromBase64(iv);
    const authTagBytes = this._fromBase64(authTag);
    const encryptedBytes = this._fromBase64(encryptedData);
    const cipherBytes = new Uint8Array(encryptedBytes.length + authTagBytes.length);
    cipherBytes.set(encryptedBytes);
    cipherBytes.set(authTagBytes, encryptedBytes.length);

    const key = await this._aesKey();
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBytes }, key, cipherBytes));
    return JSON.parse(looksGzipped(plain)
      ? await gunzipToText(plain, this._compression.maxDecompressedBytes)
      : new TextDecoder().decode(plain));
  }

  /**
   * 发一个带鉴权、加密和压缩的请求。给宿主自己挂在 worker 上的路由用，不用再拼一遍
   * 请求头和信封。
   *
   * 自动带 `X-User-Id`、`X-Client-Token`（配了 `serverToken` 时）、`X-Response-Encrypted`、
   * `X-Encryption-Version`。`maxPayloadBytes` 同样生效。
   *
   * 压缩过的请求被回 415、或 400 加「读不懂请求体」那几个 code、或 413 加
   * `REQUEST_BODY_TOO_LARGE` 时，SDK 会不压缩重发一次。自己的路由只能在还没做任何事
   * 的时候回这些，否则同一个请求会执行两遍。
   *
   * @param {string} path - 接在基址后面的路径，如 `/my-route`。
   * @param {ReiRequestOptions} [options]
   * @returns {Promise<any>} 响应 JSON（非 2xx 的信封也原样返回）；`rawResponse: true` 时是 `Response`。
   * @throws {Error} 响应不是 JSON 时带 `status` 和 `code: 'NON_JSON_RESPONSE'`。
   */
  async request(path, options = {}) {
    const {
      method = 'POST', payload, encrypt = true, query, headers, signal,
      baseUrl = this._baseUrl, decryptResponse = true, rawResponse = false, compress = true,
    } = options;

    const json = payload === undefined ? undefined : JSON.stringify(payload);
    if (json !== undefined) this._assertPayloadSize(json, 'request');

    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null) params.set(name, String(value));
    }
    const qs = params.toString();
    const url = `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? '' : '/'}${path}`
      + (qs ? `${path.includes('?') ? '&' : '?'}${qs}` : '');

    const res = await this._send(url, {
      method,
      json,
      encrypt,
      signal,
      compress,
      extraHeaders: headers,
      headers: this._withServerToken({
        'X-User-Id': this._userId,
        'X-Response-Encrypted': 'true',
        'X-Encryption-Version': '1'
      })
    });
    if (rawResponse) return res;

    const body = await this._readJson(res);
    if (!decryptResponse || body?.encrypted !== true || !body.data) return body;
    return { ...body, data: await this._decrypt(body.data) };
  }

  // ─── Public API ─────────────────────────────────────────────────

  /**
   * Schedule a message.
   *
   * `messageType: 'instant'` goes through this method too: `amsg-server`
   * writes the task and answers `202` right away (`data.dispatch` says
   * whether delivery was kicked off immediately or left to the next cron
   * tick). Generation and push run in the background, and every payload
   * lands in the server outbox before pushing, so the client can refill it
   * with `getOutbox()` after coming online. That's the path new
   * integrations use.
   *
   * `deliver()` / `sendInstant()` target `@rei-standard/amsg-instant`
   * instead — stateless, no DB, and no outbox to refill from. That package
   * is in maintenance mode; reach for it only when the deployment genuinely
   * cannot have a database.
   *
   * The payload is automatically encrypted before transmission.
   *
   * If `avatarUrl` is unusable (`data:` URI, > 2 KB, or non-string), the
   * client soft-strips it on the payload and emits a `console.warn` — the
   * schedule still ships, just without an avatar. If `maxPayloadBytes` is
   * configured, oversized JSON payloads throw `PAYLOAD_TOO_LARGE_LOCAL`.
   *
   * 凭据两种给法（后者要 worker 支持——用 `getCapabilities()` 探测 features
   * 含 `llm-credentials`，别判版本号）：内联 `apiUrl` / `apiKey` /
   * `primaryModel`（冻结在任务行里），或 `credRefs: { chat: '<credId>' }` 引用
   * `putLlmCredentials()` 登记过的凭据（到点现读，换 Key 只要覆盖那一行）。
   * 两种同时给会被服务端 400。
   *
   * Owner-aware workers accept `owner`, `kind`, and `ownerGeneration` in the
   * schedule payload. Missing generation means 0; after explicit owner restore,
   * new requests must include the returned generation.
   *
   * @param {Object} payload - Schedule message payload.
   * @returns {Promise<Object>} API response body.
   */
  async scheduleMessage(payload) {
    this._sanitizeAvatarUrl(payload);
    const json = JSON.stringify(payload);
    this._assertPayloadSize(json, 'scheduleMessage');
    return this._sendEncrypted('POST', '/schedule-message', json);
  }

  /**
   * **Low-level JSON dispatcher.** Use `deliver()` for new code — it
   * gives you a correct `send-failed` vs `delivered` verdict by
   * coordinating transport with an out-of-band observation channel.
   *
   * Posts an instant message via `@rei-standard/amsg-instant` and
   * returns whatever the worker returns. **HTTP 200 ≠ delivery
   * confirmation** when amsg-instant is configured with backup Web
   * Push (default in 0.9.0+): the dispatch succeeded but the message
   * may still land via the backup channel even if this call rejected,
   * and a 200 here does not guarantee the consumer ever saw it. If
   * you only care about the transport response (no delivery
   * coordination needed), this stays useful — otherwise prefer
   * `deliver()`.
   *
   * Two transport modes (chosen by constructor `instantEncryption`):
   *
   * - **Encrypted (default)** — payload is AES-256-GCM encrypted with the
   *   `userKey` fetched by `init()`. Compatible with amsg-instant 0.1.x and
   *   with amsg-server's `schedule-message` instant path. Sends
   *   `X-User-Id` + `X-Payload-Encrypted: true` + `X-Encryption-Version: 1`.
   *
   * - **Plaintext** (`instantEncryption: false`) — payload is sent as raw
   *   JSON. Targets amsg-instant 0.2.x+. Sends `X-Client-Token` if
   *   `instantClientToken` was configured.
   *
   * Routes to `customBaseUrls.instant` if configured, otherwise `baseUrl`.
   *
   * @param {Object} payload - Instant message payload.
   * @param {string} [endpointPath] - Path under the resolved base URL. Default '/instant'.
   * @param {{ authorization?: string, expectsBackupPush?: boolean }} [opts]
   *   - `authorization`: optional auth header to forward.
   *   - `expectsBackupPush`: opt-in dev reminder. Set to `true` to log a
   *     one-shot console.warn that this is a low-level transport and
   *     "HTTP 200 ≠ delivery confirmation" once the worker has backup
   *     push enabled (amsg-instant 0.9.0+ default). Default (omitted) is
   *     silent.
   * @returns {Promise<Object>} `{ success, data?: { messagesSent, sentAt }, error? }`
   */
  async sendInstant(payload, endpointPath = '/instant', opts = {}) {
    this._maybeWarnLowLevel('sendInstant', opts);

    const { url, headers, body } = await this._buildInstantRequest(
      payload,
      endpointPath,
      { authorization: opts.authorization, methodName: 'sendInstant' }
    );
    // Pin the response shape: amsg-instant routes the JSON `{ success, data }`
    // envelope only when the caller asked exclusively for it. Omitting Accept
    // gets the SSE branch and `res.json()` then throws on the SSE bytes.
    headers['Accept'] = 'application/json';

    const res = await fetch(url, { method: 'POST', headers, body });
    return this._readJson(res);
  }

  /**
   * **Low-level SSE consumer.** Use `deliver()` for new code — it gives
   * you a correct `send-failed` vs `delivered` verdict by coordinating
   * transport with an out-of-band observation channel.
   *
   * **Rejection ≠ delivery failure** when amsg-instant is configured
   * with backup Web Push (default in 0.9.0+): SSE may reject for many
   * unrelated reasons (iOS background tab killed fetch, network blip,
   * worker 5xx) while the backup push still lands the message. Treating
   * the rejection as the canonical error path is wrong for that worker
   * configuration. If you need the foreground SSE chunk hook without
   * delivery coordination (you have your own observed channel), this
   * stays useful — otherwise prefer `deliver()`.
   *
   * Error semantics: any failure (network, protocol, abort, `onPayload`
   * callback throwing) rejects the returned Promise. `options.onError`
   * fires before the rejection as a side-channel notification — it does
   * NOT suppress the throw. Always wrap calls in `try / await`.
   *
   * @param {Object} payload - Instant message payload.
   * @param {string} [endpointPath] - Path under the resolved base URL. Default '/instant'.
   * @param {Object} options
   * @param {Record<string, string>} [options.headers]
   * @param {(payload: unknown) => Promise<void> | void} options.onPayload
   * @param {(error: unknown) => void} [options.onError]
   * @param {() => void} [options.onDone]
   * @param {AbortSignal} [options.signal]
   * @param {boolean} [options.expectsBackupPush] - Opt-in dev reminder. Set
   *   to `true` to log a one-shot console.warn that "rejection ≠ delivery
   *   failure" once the worker has backup push enabled (amsg-instant 0.9.0+
   *   default). Default (omitted) is silent.
   * @returns {Promise<void>}
   */
  async consumeInstantStream(payload, endpointPath = '/instant', options = {}) {
    this._maybeWarnLowLevel('consumeInstantStream', options);

    const { url, headers, body } = await this._buildInstantRequest(
      payload,
      endpointPath,
      { headers: options.headers, methodName: 'consumeInstantStream' }
    );

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: options.signal
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Instant request failed: ${res.status} ${text}`);
    }

    const contentType = res.headers.get('content-type') || '';
    if (classifyContentType(contentType) !== 'sse') {
      const text = await res.text().catch(() => '');
      throw new Error(`Expected text/event-stream, got ${contentType}: ${text}`);
    }

    if (!res.body) {
      throw new Error('Response body is null');
    }

    try {
      await this._consumeSseStream(res, { onPayload: options.onPayload });
      if (options.onDone) options.onDone();
    } catch (err) {
      if (options.onError) {
        try { options.onError(err); } catch { /* observer can't break the throw */ }
      }
      throw err;
    }
  }

  /**
   * Deliver a message with an explicit delivery contract.
   *
   * `deliver()` is the recommended primitive for new code. It coordinates
   * the foreground transport (SSE / JSON, picked automatically by
   * response Content-Type) with an optional out-of-band observation
   * channel that the caller supplies as a Promise — the library doesn't
   * care what produces that Promise (Service Worker broadcast, IPC,
   * native push handler, polling, anything). It returns a single
   * `DeliveryResult` with a five-value `outcome` so you can distinguish
   * `delivered` (truth-grade) from `cancelled` / `timeout` / `send-failed`
   * without inferring delivery from transport rejections.
   *
   * Why this exists: when the server uses always-on backup Web Push
   * (amsg-instant 0.9.0+ default), `sendInstant`'s HTTP 200 and
   * `consumeInstantStream`'s rejection are both ambiguous w.r.t. actual
   * delivery — the backup channel can still deliver after a transport
   * reject, and a clean transport doesn't prove the consumer ever
   * observed the message. `deliver()` resolves that ambiguity by
   * making the observation channel a first-class input.
   *
   * @param {Object}         payload  - Instant message payload (same shape as `sendInstant`).
   * @param {DeliverOptions} opts     - Delivery contract; see typedef.
   * @returns {Promise<DeliveryResult>}
   */
  async deliver(payload, opts) {
    if (!opts || typeof opts !== 'object') {
      throw new TypeError('[rei-standard-amsg-client] deliver() requires an options object');
    }
    const {
      delivery, timeoutMs, onChunk, postTransportGraceMs,
      signal, headers, authorization, endpointPath, onRawRead,
      compressRequest,
    } = opts;

    if (!delivery || typeof delivery !== 'object') {
      throw new TypeError('[rei-standard-amsg-client] deliver() requires opts.delivery (discriminated union)');
    }
    if (delivery.mode !== 'observed' && delivery.mode !== 'transport-only') {
      throw new TypeError(
        '[rei-standard-amsg-client] opts.delivery.mode must be "observed" or "transport-only"'
      );
    }
    if (delivery.mode === 'observed' && !isThenable(delivery.observed)) {
      throw new TypeError(
        '[rei-standard-amsg-client] opts.delivery.observed must be a Promise<ObservedDeliveryReceipt>'
      );
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('[rei-standard-amsg-client] opts.timeoutMs must be a positive finite number');
    }
    if (
      postTransportGraceMs !== undefined &&
      (typeof postTransportGraceMs !== 'number' || !Number.isFinite(postTransportGraceMs) || postTransportGraceMs < 0)
    ) {
      throw new TypeError(
        '[rei-standard-amsg-client] opts.postTransportGraceMs, if set, must be a non-negative finite number'
      );
    }

    const start = Date.now();
    const detail = { waitedMs: 0 };

    // Pre-flight: don't dispatch transport if signal is already aborted.
    if (signal && signal.aborted) {
      detail.cancelledByCaller = true;
      return { ok: false, outcome: 'cancelled', detail };
    }

    // Build the request synchronously so local-validation errors
    // (PAYLOAD_TOO_LARGE_LOCAL, encryption "Not initialised") surface
    // as thrown Errors from deliver() itself — not buried inside a
    // post-grace `send-failed` detail.transportError.
    const built = await this._buildInstantRequest(
      payload,
      endpointPath || '/instant',
      { headers, authorization, methodName: 'deliver' }
    );

    // Second abort check: `_buildInstantRequest` is `await`ed
    // (encrypted path does Web Crypto), so the caller's signal may
    // have aborted while we were building. Catching it here keeps
    // the "aborted before dispatch ⇒ no fetch" contract honest.
    if (signal && signal.aborted) {
      detail.cancelledByCaller = true;
      detail.waitedMs = Date.now() - start;
      return { ok: false, outcome: 'cancelled', detail };
    }

    // ---- Once `finalized` flips, no late closure may mutate caller-visible
    // `detail` — caller holds it by reference and we don't want a post-return
    // write to flip transportResponse / chunkHandlerError underneath them.
    let finalized = false;

    // ---- Observation promise (observed mode only — no NEVER_SETTLES
    // retention in transport-only). ----
    let validatedObserved = null;
    let observedP = null;
    if (delivery.mode === 'observed') {
      validatedObserved = this._waitForValidReceipt(delivery.observed);
      observedP = validatedObserved.then((receipt) => ({ tag: 'delivered', receipt }));
    }

    // ---- onChunk wrapping (errors captured, never propagated; gated on
    // `finalized` so a late throw can't mutate caller-held detail). ----
    const wrappedOnChunk = onChunk
      ? async (chunk) => {
        try { await onChunk(chunk); }
        catch (err) {
          if (finalized) return;
          if (detail.chunkHandlerError === undefined) detail.chunkHandlerError = err;
        }
      }
      : undefined;

    // ---- Transport plumbing ----
    const internalAbort = new AbortController();
    let transportEnded = false;
    let transportError;

    const transportPromise = (async () => {
      try {
        const result = await this._runInstantTransport(built, {
          signal: internalAbort.signal,
          onChunk: wrappedOnChunk,
          onRawRead,
          compressRequest,
        });
        if (finalized) return;
        transportEnded = true;
        if (result && result.kind === 'json') detail.transportResponse = result.body;
      } catch (err) {
        if (finalized) return;
        transportError = err;
      }
    })();

    // ---- Race plumbing ----
    let timeoutId;
    const timeoutP = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve({ tag: 'timeout' }), timeoutMs);
    });

    // Track signal listeners so we can remove them on every terminal
    // outcome — otherwise a long-lived signal reused across many calls
    // accumulates {once:true} handlers that retain our closures.
    const signalListeners = [];
    let cancelledP = null;
    if (signal) {
      cancelledP = new Promise((resolve) => {
        const cancelListener = () => resolve({ tag: 'cancelled' });
        const abortForwarder = () => internalAbort.abort();
        signal.addEventListener('abort', cancelListener, { once: true });
        signal.addEventListener('abort', abortForwarder, { once: true });
        signalListeners.push(cancelListener, abortForwarder);
        // DOM spec: addEventListener('abort', ...) on an already-aborted
        // signal does NOT fire. Pre-flight covered "aborted before entry",
        // but the microtask window between that check and these adds is
        // observable — fire the listeners synchronously if we missed it.
        if (signal.aborted) {
          cancelListener();
          abortForwarder();
        }
      });
    }

    const transportP = transportPromise.then(() => ({ tag: 'transport-ended' }));

    // Build the race conditionally — only include racers that can actually
    // settle, so we don't attach handlers to a forever-pending Promise and
    // leak reactions across many calls.
    const racers = [transportP, timeoutP];
    if (observedP) racers.push(observedP);
    if (cancelledP) racers.push(cancelledP);

    const winner = await Promise.race(racers);

    // ---- Terminal-state finalization ----
    // `finalize` is the single exit gate. Sets `finalized=true` before
    // any return so the still-running transport IIFE / onChunk callback
    // can't mutate the caller-held detail; clears the main-timeout timer;
    // aborts the transport for cleanup; removes the caller-signal
    // listeners we attached; stamps waitedMs + transport status onto
    // detail; returns.
    const finalize = (outcome, ok, extras) => {
      finalized = true;
      clearTimeout(timeoutId);
      internalAbort.abort();
      if (signal) {
        for (const l of signalListeners) signal.removeEventListener('abort', l);
      }
      detail.waitedMs = Date.now() - start;
      if (transportEnded) detail.transportEnded = true;
      if (transportError !== undefined) detail.transportError = transportError;
      if (extras) Object.assign(detail, extras);
      return { ok, outcome, detail };
    };

    const remainingBudget = () => Math.max(0, timeoutMs - (Date.now() - start));

    // ── Winner: delivered ────────────────────────────────────────
    if (winner.tag === 'delivered') {
      return finalize('delivered', true, { receipt: winner.receipt });
    }

    // ── Winner: cancelled ────────────────────────────────────────
    if (winner.tag === 'cancelled') {
      // Cancel-grace window: late receipt may still arrive in the
      // microtask after abort. Only meaningful in observed mode — no
      // observation channel exists in transport-only, so the wait is
      // pure dead time and we short-circuit.
      detail.cancelledByCaller = true;
      if (validatedObserved) {
        internalAbort.abort();
        const cancelGrace = this._computeGrace(postTransportGraceMs, timeoutMs, remainingBudget()) / 2;
        const lateReceipt = await this._raceObservedWithTimeout(validatedObserved, cancelGrace);
        if (lateReceipt) {
          return finalize('delivered', true, { receipt: lateReceipt });
        }
      }
      return finalize('cancelled', false);
    }

    // ── Winner: timeout ──────────────────────────────────────────
    if (winner.tag === 'timeout') {
      return finalize('timeout', false);
    }

    // ── Winner: transport-ended ──────────────────────────────────
    clearTimeout(timeoutId);

    // Transport-only: no observation channel can ever settle, so the
    // grace wait is pure dead time. Decide the outcome from the
    // transport result immediately.
    if (!validatedObserved) {
      if (transportError !== undefined) return finalize('send-failed', false);
      return finalize('completed-unconfirmed', false, { transportEnded: true });
    }

    // Observed mode: wait up to `grace` for a late receipt, but keep the
    // caller's cancel signal in the race — otherwise an abort during
    // grace is silently downgraded to timeout / send-failed.
    const grace = this._computeGrace(postTransportGraceMs, timeoutMs, remainingBudget());
    const observedLateP = this._raceObservedWithTimeout(validatedObserved, grace)
      .then((receipt) => ({ tag: 'late', receipt }));
    const lateRacers = [observedLateP];
    if (cancelledP) lateRacers.push(cancelledP);
    const lateWinner = await Promise.race(lateRacers);

    if (lateWinner.tag === 'cancelled') {
      detail.cancelledByCaller = true;
      return finalize('cancelled', false);
    }
    if (lateWinner.receipt) {
      return finalize('delivered', true, { receipt: lateWinner.receipt });
    }
    if (transportError !== undefined) {
      // Case A: transport had captured error → real send failure
      return finalize('send-failed', false);
    }
    // Case C: observed mode + clean transport + missing observation = stalled
    return finalize('timeout', false, { transportEnded: true, observationChannelStalled: true });
  }

  /**
   * Update an existing scheduled message.
   *
   * If `updates.avatarUrl` is unusable (`data:` URI, > 2 KB, or non-string),
   * the client soft-strips it from the patch and emits a `console.warn` —
   * the rest of the update still applies, and the stored avatar is left
   * untouched. If `maxPayloadBytes` is configured, oversized JSON patches
   * throw `PAYLOAD_TOO_LARGE_LOCAL`.
   *
   * @param {string} uuid    - Task UUID.
   * @param {Object} updates - Fields to update.
   * @returns {Promise<Object>}
   */
  async updateMessage(uuid, updates) {
    // Match server-side semantics: a stripped patch shouldn't overwrite the
    // stored avatar with `null`. When sanitize fires, remove the field
    // entirely so the existing image is preserved.
    if (this._sanitizeAvatarUrl(updates)) {
      delete updates.avatarUrl;
    }
    const json = JSON.stringify(updates);
    this._assertPayloadSize(json, 'updateMessage');
    return this._sendEncrypted('PUT', `/update-message?id=${encodeURIComponent(uuid)}`, json);
  }

  /**
   * Cancel / delete a scheduled message.
   *
   * @param {string} uuid - Task UUID.
   * @returns {Promise<Object>}
   */
  async cancelMessage(uuid) {
    const res = await this._send(`${this._baseUrl}/cancel-message?id=${encodeURIComponent(uuid)}`, {
      method: 'DELETE',
      headers: this._withServerToken({ 'X-User-Id': this._userId })
    });

    return this._readJson(res);
  }

  /**
   * List the current user's messages with optional filters.
   *
   * @param {Object} [opts]
   * @param {string} [opts.status]
   * @param {number} [opts.limit]
   * @param {number} [opts.offset]
   * @returns {Promise<Object>}
   */
  async listMessages(opts = {}) {
    const params = new URLSearchParams();
    if (opts.status) params.set('status', opts.status);
    if (opts.limit != null) params.set('limit', String(opts.limit));
    if (opts.offset != null) params.set('offset', String(opts.offset));

    const qs = params.toString();
    return this._readEncrypted(`/messages${qs ? '?' + qs : ''}`);
  }

  /**
   * Read one task, with its **full** `metadata` (amsg-server 3.0.0+
   * `GET /message`).
   *
   * `listMessages` 的每条任务只带 `charId` / `clientTaskId` 两个 metadata 子
   * 字段——一页最多 100 条，整份 metadata 驮上去会把响应撑得很大。要改
   * metadata 时得用这个：`updateMessage` 对 `metadata` 是**整体替换**，只改其
   * 中一个键就必须先读回完整的那份改完再传，只传一部分会把宿主存在里面的其余
   * 键一起冲掉。
   *
   * 只读得到还没发出去的任务；已完成 / 已失败的返回 409
   * `TASK_ALREADY_COMPLETED`，不存在返回 404 `TASK_NOT_FOUND`（与
   * `updateMessage` 同一口径）。老 worker 没有这个路由 → 404 `NOT_FOUND`，用
   * `getCapabilities()` 的 `get-message-detail` 探测。
   *
   * 只想看任务状态、用不上 metadata 时传 `includeMetadata: false`，返回的 `task`
   * 不含 `metadata` 键，省下整份 metadata 的传输量。worker 要有
   * `get-message-without-metadata`；没有的会忽略这个参数、照旧返回全量。
   *
   * @param {string} uuid - Task UUID.
   * @param {{ includeMetadata?: boolean }} [options]
   * @returns {Promise<Object>} `{ success, encrypted, version, data: { task } }`
   */
  async getMessage(uuid, { includeMetadata } = {}) {
    return this._readEncrypted(
      `/message?id=${encodeURIComponent(uuid)}${includeMetadata === false ? '&includeMetadata=false' : ''}`
    );
  }

  // Cloud management always reads server records, never a browser-side owner list.

  /**
   * Read the entire server inventory summary on user demand. Probe the
   * `cloud-data-management` capability before using these methods on old workers.
   * `complete` describes source availability, independently of pagination.
   * @returns {Promise<CloudDataResponse<CloudDataSummary>>}
   */
  async getCloudDataSummary() {
    return this._cloudDataRequest('/cloud-data/summary');
  }

  /**
   * List actual cloud resources. Follow nextCursor until null; a page with
   * complete=false is not proof that missing resources do not exist.
   * @param {{cursor?: string, limit?: number, owner?: CloudOwner, type?: CloudResourceType}} [opts]
   * @returns {Promise<CloudDataResponse<CloudDataPage>>}
   */
  async listCloudDataResources(opts = {}) {
    const params = new URLSearchParams();
    if (opts.cursor !== undefined) {
      requireCloudString(opts.cursor, 'cursor');
      params.set('cursor', opts.cursor);
    }
    if (opts.limit !== undefined) {
      if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new TypeError('[rei-standard-amsg-client] limit must be a positive integer');
      params.set('limit', String(opts.limit));
    }
    if (opts.type !== undefined) {
      if (!CLOUD_RESOURCE_TYPES.has(opts.type)) throw new TypeError('[rei-standard-amsg-client] invalid resource type');
      params.set('type', opts.type);
    }
    if (opts.owner !== undefined) {
      validateCloudOwner(opts.owner);
      params.set('ownerType', opts.owner.type);
      params.set('ownerId', opts.owner.id);
    }
    const query = params.toString();
    return this._cloudDataRequest(`/cloud-data/resources${query ? `?${query}` : ''}`);
  }

  /**
   * Preview an explicit selection. Purge allows later normal writes; retire-owner
   * disables the owner and includes all its resources at execution time.
   * Never translate an empty selection into "delete everything".
   * @param {CloudCleanupSelection} selection
   * @returns {Promise<CloudDataResponse<CloudCleanupPlan>>}
   */
  async createCloudDataCleanupPlan(selection) {
    if (!selection || !['purge', 'retire-owner'].includes(selection.mode)) {
      throw new TypeError('[rei-standard-amsg-client] cleanup mode must be purge or retire-owner');
    }
    if (selection.owner !== undefined) validateCloudOwner(selection.owner);
    if (selection.resourceIds !== undefined) {
      if (!Array.isArray(selection.resourceIds) || !selection.resourceIds.length) throw new TypeError('[rei-standard-amsg-client] resourceIds must be a non-empty array');
      for (const id of selection.resourceIds) requireCloudString(id, 'resourceId');
    }
    if (selection.types !== undefined) {
      if (!Array.isArray(selection.types) || !selection.types.length || selection.types.some(type => !CLOUD_RESOURCE_TYPES.has(type))) {
        throw new TypeError('[rei-standard-amsg-client] types must be a non-empty array of resource types');
      }
    }
    if (selection.mode === 'retire-owner') {
      if (!selection.owner || selection.resourceIds !== undefined || selection.types !== undefined) {
        throw new TypeError('[rei-standard-amsg-client] retire-owner requires only an owner scope');
      }
    } else if (!selection.owner && !selection.resourceIds) {
      throw new TypeError('[rei-standard-amsg-client] cleanup requires an explicit non-empty scope');
    }
    return this._cloudDataRequest('/cloud-data/cleanup-plans', selection);
  }

  /**
   * Start durable server-side cleanup. Reuse the idempotency key when retrying.
   * The returned operation may still be pending/running; only completed means done.
   * @param {{planId: string, idempotencyKey: string}} options
   * @returns {Promise<CloudDataResponse<CloudCleanupOperation>>}
   */
  async startCloudDataCleanup(options) {
    requireCloudString(options?.planId, 'planId');
    requireCloudString(options?.idempotencyKey, 'idempotencyKey');
    return this._cloudDataRequest('/cloud-data/cleanup-operations', options);
  }

  /** @returns {Promise<CloudDataResponse<CloudCleanupOperations>>} */
  async listCloudDataCleanupOperations() {
    return this._cloudDataRequest('/cloud-data/cleanup-operations');
  }

  /**
   * Poll saved progress without re-scanning cloud resources.
   * @param {string} id
   * @returns {Promise<CloudDataResponse<CloudCleanupOperation>>}
   */
  async getCloudDataCleanupOperation(id) {
    requireCloudString(id, 'operation id');
    return this._cloudDataRequest(`/cloud-data/cleanup-operations/${encodeURIComponent(id)}`);
  }

  /**
   * Discover registered owners even after their resources and cleanup history
   * are gone. This registry supplements inventory, never replaces it.
   * @returns {Promise<CloudDataResponse<{owners: CloudOwnerState[], complete: boolean, gaps: CloudDataGap[]}>>}
   */
  async listCloudDataOwners() {
    return this._cloudDataRequest('/cloud-data/owners');
  }

  /**
   * @param {CloudOwner} owner
   * @returns {Promise<CloudDataResponse<CloudOwnerState>>}
   */
  async getCloudDataOwner(owner) {
    validateCloudOwner(owner);
    const params = new URLSearchParams({ ownerType: owner.type, ownerId: owner.id });
    return this._cloudDataRequest(`/cloud-data/owner?${params}`);
  }

  /**
   * Explicitly re-enable a retired owner after user confirmation. Normal syncing
   * must never call this automatically; previous-generation tasks remain invalid.
   * @param {CloudOwner} owner
   * @returns {Promise<CloudDataResponse<CloudOwnerState>>}
   */
  async restoreCloudDataOwner(owner) {
    validateCloudOwner(owner);
    return this._cloudDataRequest('/cloud-data/owner', { action: 'restore', owner });
  }

  /**
   * @private
   * @template T
   * @param {string} path
   * @param {Object} [payload]
   * @returns {Promise<CloudDataResponse<T>>}
   */
  async _cloudDataRequest(path, payload) {
    const json = payload === undefined ? undefined : JSON.stringify(payload);
    if (json !== undefined) this._assertPayloadSize(json, 'cloudData');
    const response = await this._send(`${this._baseUrl}${path}`, {
      method: json === undefined ? 'GET' : 'POST',
      json,
      headers: this._withServerToken({
        'X-User-Id': this._userId,
        'X-Response-Encrypted': 'true',
        'X-Encryption-Version': '1'
      })
    });
    const result = await this._readJson(response);
    if (!result?.success || result.encrypted !== true) return result;
    return { ...result, data: await this._decrypt(result.data) };
  }

  // ─── Client state (single-user cloud mirror) ────────────────────

  /**
   * Batch-upsert client-state entries (single-user worker,
   * amsg-server 3.0.0+ `/client-state`).
   *
   * The worker keeps one live copy per (namespace, key); this client is
   * the only writer. Send everything that changed in ONE call — e.g.
   * inside the few-seconds window before iOS backgrounds the page — the
   * server upserts the whole batch in a single DB round trip. Upserts
   * are last-write-wins on `updatedAt`: entries older than the stored
   * row are skipped, so re-sending a stale batch is harmless.
   *
   * The payload is encrypted like every other amsg-server call
   * (requires `init()`); the worker re-encrypts each value at rest
   * under the per-user key.
   *
   * Large values: on amsg-server 3.0.0+ a value over 200KB is stored
   * chunked across rows by the worker itself — no client-side splitting
   * needed, and reads return the original value reassembled. The default
   * per-value ceiling is 5MB (worker factory config `maxStateValueBytes`).
   * Older workers reject the whole batch for oversized values; probe with
   * `getCapabilities()` (feature `client-state-chunking`) when you need
   * to know which behavior you'll get.
   *
   * Partial failure: an invalid/oversized entry only rejects itself.
   * When at least one entry is rejected the response carries
   * `data.rejected: [{ index, namespace, key, code, message }]`; when all
   * entries are accepted the response shape is unchanged (no `rejected`).
   *
   * 只带哈希：条目可以不给 `value`、改给 `valueSha256`（{@link hashStateValue} 算出来的），
   * 意思是「内容要是没变就只更新时间戳」。worker 要有 `client-state-value-hash`，没有的
   * 会按 `INVALID_STATE_VALUE` 逐条拒。命中的计入 `upserted`，同时计入
   * `data.unchanged`；没命中的什么都没写，列在 `data.valueRequired: [{ namespace, key }]`
   * 里，要带完整 `value` 再发一次。不想自己处理补发就用 {@link ReiClient#syncClientState}。
   *
   * @param {Array<StateSyncEntry | StateHashEntry>} entries
   *   - `value`: pre-serialized string (the SDK does not stringify it for you).
   *     `null` 表示删掉这个 key（连大值的切片行一起），同样按 `updatedAt`
   *     last-write-wins，被拦下的进 `data.skippedEntries`。server 特性位
   *     `client-state-delete` 起认（`getCapabilities()` 探测）；老 server 会按
   *     `INVALID_STATE_VALUE` 逐条拒掉 null 条目，其余条目照常入库。
   *   - `updatedAt`: epoch milliseconds.
   * @param {{ compress?: boolean }} [options] - `compress: false`：这一次请求不压缩（例如内容本身
   *   压不动、不值得让服务端花 CPU 解压的大值）。
   * @returns {Promise<Object>} `{ success, data?: { upserted, skipped, deleted?, skippedEntries?, rejected?, unchanged?, valueRequired? }, error? }`
   */
  async putClientState(entries, { compress } = {}) {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new TypeError('[rei-standard-amsg-client] entries must be a non-empty array');
    }
    const json = JSON.stringify({ entries });
    this._assertPayloadSize(json, 'putClientState');
    return this._sendEncrypted('PUT', '/client-state', json, { compress });
  }

  /**
   * 和 {@link ReiClient#putClientState} 一样写入一批条目，但内容没变的大值不重传。
   *
   * 大条目先只发哈希问一遍，服务端说内容不一致（或还没有）的换成完整内容，整批再发一次，
   * 所以一般最多两趟请求（两趟之间云端又被别处改过时会多一趟）。worker 没有
   * `client-state-value-hash`、或者没有条目达到 `minHashBytes` 时就是一次普通的 `putClientState`。
   *
   * 两趟之间不是一个事务：第二趟失败时（网络错误、`maxPayloadBytes` 超限会抛错，服务端
   * 拒绝会回失败信封），第一趟写进去的已经落库。整批重试是安全的（last-write-wins）。
   *
   * 返回值可以直接交给 `classifyClientStateWrite(entries, response)`，这个方法也可以
   * 当 `createLatestStateSync` 的 `send`。
   *
   * @param {StateSyncEntry[]} entries - 带完整 `value` 的条目。
   * @param {{ minHashBytes?: number, shouldHash?: (entry: StateSyncEntry) => boolean, compress?: boolean }} [options]
   *   - `minHashBytes`：`value` 的 UTF-8 字节数达到这个值才先发哈希，默认 4096。
   *   - `shouldHash`：达到 `minHashBytes` 的条目里哪些先发哈希，返回 `false` 的第一趟就发完整内容。
   *     每次都变的大条目先问一遍总是白问，用它排除。不传就是全部先发哈希。
   *   - `compress: false`：这几趟请求都不压缩。
   * @returns {Promise<Object>} 形状同 `putClientState`，是最后一趟的结果，不含 `valueRequired`；
   *   `evicted` 是几趟的合计。
   *   第二趟回了失败信封时为 `{ success: false, error, data: <第一趟的 data> }`。
   */
  async syncClientState(entries, { minHashBytes = 4096, shouldHash, compress } = {}) {
    if (!Array.isArray(entries) || !this._serverFeatures?.has('client-state-value-hash')) {
      return this.putClientState(entries, { compress });
    }
    // 下面要等好几次异步，调用方这期间可能清空或改动原数组。
    entries = entries.map((entry) => (entry && typeof entry === 'object' ? { ...entry } : entry));
    const idOf = (entry) => JSON.stringify([entry?.namespace, entry?.key]);
    const toHashEntry = async ({ value, ...rest }) => ({ ...rest, valueSha256: await hashStateValue(value) });
    /** 这一趟只带哈希的条目下标。 */
    const hashed = new Set();
    /** 够大、但 shouldHash 要求第一趟就发完整内容的条目下标。 */
    const sentInFull = new Set();
    const probe = await Promise.all(entries.map((entry, index) => {
      const value = entry?.value;
      if (typeof value !== 'string') return entry;
      // 字符数不会多于字节数，先比字符数，大值就不用多编码一遍。
      if (value.length < minHashBytes && TEXT_ENCODER.encode(value).length < minHashBytes) return entry;
      if (shouldHash && !shouldHash(entry)) {
        sentInFull.add(index);
        return entry;
      }
      hashed.add(index);
      return toHashEntry(entry);
    }));
    // valueRequired 只按 namespace/key 点名，同一批里有重名条目就对不回是哪一条。
    if (hashed.size === 0 || new Set(entries.map(idOf)).size !== entries.length) {
      return this.putClientState(entries, { compress });
    }

    // 补发时整批都带上，命中过的仍然只带哈希：服务端守存储配额时只保护同一次请求里的
    // key，只发缺的那几条，前面命中的可能被这次写入挤掉，结果却报成功。整批都在，
    // 最后一趟的回执就是完整结果。
    let batch = probe;
    let evicted = 0;
    let previous;
    for (;;) {
      const response = await this.putClientState(batch, { compress });
      if (response?.success !== true) {
        return previous ? { success: false, error: response?.error, data: previous.data } : response;
      }
      const data = response.data || {};
      const required = new Set((data.valueRequired || []).map(idOf));
      const resend = new Set([...hashed].filter((index) => required.has(idOf(entries[index]))));
      for (const { index, code } of data.rejected || []) {
        // 被拒的没有落库，下一趟改发哈希也对不上。
        sentInFull.delete(index);
        if (!hashed.has(index)) continue;
        if (code === 'INVALID_STATE_VALUE') {
          // 服务端不认识这种条目，说明手上的 features 过期了；不重置的话以后每次都要白跑一趟。
          this._forgetServerFeatures();
          sentInFull.clear();
          resend.add(index);
        } else if (code === 'INVALID_STATE_VALUE_HASH') {
          resend.add(index);
        }
      }
      evicted += data.evicted || 0;
      if (resend.size === 0) return evicted > 0 ? { ...response, data: { ...data, evicted } } : response;
      // 换成完整内容的不会再被点名，所以一定会结束。
      for (const index of resend) hashed.delete(index);
      // 前一趟刚写进去的大条目这次只带哈希，不再传一遍。
      batch = await Promise.all(batch.map((entry, index) => {
        if (resend.has(index)) return entries[index];
        if (!sentInFull.has(index)) return entry;
        hashed.add(index);
        return toHashEntry(entry);
      }));
      sentInFull.clear();
      previous = response;
    }
  }

  /**
   * Read one client-state namespace, or one key without downloading its peers.
   *
   * The response rides the encrypted-response envelope (same as
   * `listMessages`); this method decrypts it and returns plaintext
   * values.
   *
   * @param {string} namespace
   * @param {{ key?: string }} [options]
   * @returns {Promise<Object>} `{ success, data?: { namespace, entries }, error? }`
   *   where `entries` is `Array<{ namespace, key, value, updatedAt }>`.
   */
  async getClientState(namespace, { key } = {}) {
    if (typeof namespace !== 'string' || !namespace.trim()) {
      throw new TypeError('[rei-standard-amsg-client] namespace must be a non-empty string');
    }
    if (key !== undefined && (typeof key !== 'string' || !key.trim() || key.length > 256 || /[\u0000-\u001f]/.test(key))) {
      throw new TypeError('getClientState key must be a non-empty string without control characters');
    }
    return this._readEncrypted(
      `/client-state?namespace=${encodeURIComponent(namespace)}${key === undefined ? '' : `&key=${encodeURIComponent(key)}`}`
    );
  }

  /**
   * Resolve an occurrence-bound attachment through the authenticated encrypted
   * state route. Missing, expired, or mismatched references return null. Reading
   * never consumes the value, so outbox retries and other devices remain safe.
   * @param {{ version: 1, namespace: string, key: string, taskUuid: string, occurrenceMs: number, expiresAt: number }} ref
   * @returns {Promise<string|null>}
   */
  async getAttachment(ref) {
    if (ref?.version !== 1 || ref.namespace !== 'amsg:attachments'
      || typeof ref.key !== 'string' || !ref.key || typeof ref.taskUuid !== 'string' || !ref.taskUuid
      || !Number.isFinite(ref.occurrenceMs) || !Number.isFinite(ref.expiresAt)) {
      throw new TypeError('getAttachment requires a valid occurrence-bound reference');
    }
    if (ref.expiresAt <= Date.now()) return null;
    const result = await this.getClientState(ref.namespace, { key: ref.key });
    if (!result?.success) {
      throw Object.assign(new Error(result?.error?.message || 'Attachment read failed'), { code: result?.error?.code || 'ATTACHMENT_READ_FAILED' });
    }
    const entry = result.data?.entries?.find((candidate) => candidate.key === ref.key);
    if (!entry) return null;
    let stored;
    try { stored = JSON.parse(entry.value); } catch { return null; }
    for (const field of ['version', 'namespace', 'key', 'taskUuid', 'occurrenceMs', 'expiresAt']) {
      if (stored?.[field] !== ref[field]) return null;
    }
    return stored.expiresAt > Date.now() && typeof stored.value === 'string' ? stored.value : null;
  }

  /**
   * Wipe every client-state entry of this user, across all namespaces —
   * e.g. behind a "clear cloud state" settings action.
   *
   * @returns {Promise<Object>} `{ success, data?: { deleted }, error? }`
   */
  async clearClientState() {
    const res = await this._send(`${this._baseUrl}/client-state`, {
      method: 'DELETE',
      headers: this._withServerToken({ 'X-User-Id': this._userId })
    });

    return this._readJson(res);
  }

  // ─── Push Subscription ──────────────────────────────────────────

  /**
   * Subscribe to Web Push notifications.
   *
   * 返回的订阅保证 endpoint 是活的。Chromium 在 `unsubscribe()` 之后要过一小
   * 会儿才把旧订阅的待删除标记清干净，这段窗口期里 `subscribe()` 不会去推送
   * 服务要新地址，而是给一个 `https://permanently-removed.invalid/...` 的占位
   * 订阅——它有 endpoint、有密钥、`getSubscription()` 也认，唯独推什么都到不
   * 了。这个方法认出这种订阅后会退掉它、等一会儿重新订，最多试
   * 三次（间隔 800ms、1600ms）。
   *
   * 拿到订阅之后要用 {@link ReiClient#putPushSubscription} 把它登记到服务端，
   * 定时任务到点才知道往哪推。
   *
   * @param {string} vapidPublicKey - The server's VAPID public key.
   * @param {ServiceWorkerRegistration} registration - An active SW registration.
   * @returns {Promise<PushSubscription>} A subscription with a reachable endpoint.
   * @throws {Error} `pushManager.subscribe()` 自己抛的错原样往外抛（用户拒了通知
   *   权限、运行环境没有 Push API、VAPID 公钥不合法……重试也不会变好）。三次都
   *   拿到占位订阅时抛一条 `err.code === 'PUSH_ENDPOINT_ZOMBIE'` 的错误，
   *   `err.details` 为 `{ attempts, endpoint }`——面向用户的提示文案由调用方自己
   *   决定，这里只给可判定的标识。
   */
  async subscribePush(vapidPublicKey, registration) {
    // Injectable seam for tests only (no real 800/1600ms pacing in the suite).
    const sleep = typeof this._pushSubscribeSleep === 'function'
      ? this._pushSubscribeSleep
      : defaultSleep;
    const applicationServerKey = base64UrlToBytes(vapidPublicKey);
    let lastEndpoint = '';

    for (let attempt = 1; attempt <= PUSH_SUBSCRIBE_ATTEMPTS_MAX; attempt++) {
      // 刻意不 try/catch：subscribe() 自己抛错说明权限 / 能力有问题，
      // 重试只是把同一个错误多抛两遍，直接让它冒出去。
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey
      });

      const endpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint : '';
      if (!endpoint.includes(ZOMBIE_PUSH_ENDPOINT_HOST)) return subscription;

      lastEndpoint = endpoint;
      // 占位订阅要先退掉，浏览器下一次 subscribe() 才会真的去要新地址。
      try {
        await subscription.unsubscribe();
      } catch {
        // 退不掉也继续重试：下一次 subscribe() 该给什么还是给什么。
      }

      if (attempt < PUSH_SUBSCRIBE_ATTEMPTS_MAX) {
        await sleep(PUSH_SUBSCRIBE_SETTLE_MS * attempt);
      }
    }

    throw makeLocalError(
      'PUSH_ENDPOINT_ZOMBIE',
      `pushManager.subscribe() returned an unreachable endpoint ${PUSH_SUBSCRIBE_ATTEMPTS_MAX} times in a row`,
      { attempts: PUSH_SUBSCRIBE_ATTEMPTS_MAX, endpoint: lastEndpoint }
    );
  }

  /**
   * 登记（或覆盖）这个用户的 Web Push 订阅。
   *
   * 服务端一个用户存一份订阅，所有定时任务到点投递时都读它——包括角色在
   * fire 里给自己排的、客户端根本不知道存在的那些任务。用户清了站点数据、
   * 重装了 PWA、或者推送服务轮换了 endpoint 之后，调一次这个就全好了。
   *
   * 什么时候调：`subscribePush()` 拿到订阅之后调一次；之后每次应用启动确认
   * 订阅仍然有效时再调一次（幂等覆盖，重复调没有副作用）。
   *
   * 载荷像其它接口一样加密（需要先 `init()`），服务端落库时再用 per-user
   * key 加密一次。
   *
   * @param {PushSubscription|Object} subscription - `pushManager.subscribe()` 的结果
   *   （或它的 `toJSON()`）。至少要有非空的 `endpoint`。
   * @param {{ updatedAt?: number }} [opts] - `updatedAt` 为 epoch 毫秒，默认由服务端取当前时刻。
   * @returns {Promise<Object>} `{ success, data?: { updatedAt }, error? }`
   */
  async putPushSubscription(subscription, opts = {}) {
    const plain = subscription && typeof subscription.toJSON === 'function'
      ? subscription.toJSON()
      : subscription;
    if (!plain || typeof plain !== 'object' || typeof plain.endpoint !== 'string' || !plain.endpoint) {
      throw new TypeError('[rei-standard-amsg-client] subscription must be an object with a non-empty endpoint');
    }
    const body = { subscription: plain };
    if (opts.updatedAt !== undefined) body.updatedAt = opts.updatedAt;

    const json = JSON.stringify(body);
    this._assertPayloadSize(json, 'putPushSubscription');
    return this._sendEncrypted('PUT', '/push-subscription', json);
  }

  /**
   * 服务端登记的订阅现状。
   *
   * 返回的是「有没有、什么时候登记的、endpoint 是哪个」，不含订阅的密钥部分
   * ——设置页显示状态、或者拿 `endpoint` 跟本地订阅对一下是不是同一个，这些
   * 就够了。
   *
   * @returns {Promise<Object>} `{ success, data?: { exists, updatedAt, endpoint }, error? }`
   */
  async getPushSubscription() {
    const res = await this._send(`${this._baseUrl}/push-subscription`, {
      method: 'GET',
      headers: this._withServerToken({ 'X-User-Id': this._userId })
    });

    return this._readJson(res);
  }

  /**
   * 删掉服务端登记的订阅（设置页的「停止接收推送」）。
   *
   * 删掉之后已有的定时任务到点会投递失败并记下原因，不会静默消失。
   *
   * @returns {Promise<Object>} `{ success, data?: { deleted }, error? }`
   */
  async deletePushSubscription() {
    const res = await this._send(`${this._baseUrl}/push-subscription`, {
      method: 'DELETE',
      headers: this._withServerToken({ 'X-User-Id': this._userId })
    });

    return this._readJson(res);
  }

  // ─── LLM Credentials ─────────────────────────────────────────────

  /**
   * 批量登记（或覆盖）用户级 LLM 凭据（`PUT /llm-credentials`；worker 支不
   * 支持用 `getCapabilities()` 探测 features 含 `llm-credentials`，别判版本号）。
   *
   * 任务不再冻结 apiUrl / apiKey / primaryModel，改在排程 payload 里带
   * `credRefs: { chat: '<credId>' }` 引用这里登记的行，到点现读。换 Key 时
   * 覆盖对应 credId 那一行就够了——已排的任务、包括角色在 fire 里给自己排的
   * 那些，下次触发用的都是新凭据。
   *
   * `credId` 由客户端起名（服务端只当不透明字符串，1–128 字符、不含控制
   * 字符）。约定：`char:<charId>/<purpose>`、`global/<purpose>`。
   *
   * 载荷像其它接口一样加密（需要先 `init()`），服务端落库时再用 per-user
   * key 加密一次。幂等覆盖，重复调没有副作用。
   *
   * @param {Array<{ credId: string, value: { apiUrl: string, apiKey: string, primaryModel: string }, owner?: CloudOwner, kind?: string, ownerGeneration?: number }>} credentials
   * @returns {Promise<Object>} `{ success, data?: { upserted }, error? }`
   */
  async putLlmCredentials(credentials) {
    if (!Array.isArray(credentials) || credentials.length === 0) {
      throw new TypeError('[rei-standard-amsg-client] credentials must be a non-empty array');
    }
    const json = JSON.stringify({ credentials });
    this._assertPayloadSize(json, 'putLlmCredentials');
    return this._sendEncrypted('PUT', '/llm-credentials', json);
  }

  /**
   * 服务端登记的凭据对账清单。只有 `credId` 和 `updatedAt`——凭据本体永远
   * 不回传（判断「云端有哪些、新旧如何」这些就够了；本体留在服务端，不必
   * 再在网络上跑一遍）。
   *
   * @returns {Promise<Object>} `{ success, data?: { credentials: [{ credId, updatedAt }] }, error? }`
   */
  async listLlmCredentials() {
    const res = await this._send(`${this._baseUrl}/llm-credentials`, {
      method: 'GET',
      headers: this._withServerToken({ 'X-User-Id': this._userId })
    });

    return this._readJson(res);
  }

  /**
   * 删掉服务端登记的凭据。`{ credIds: [...] }` 删指定那几行（角色删除时清
   * 它名下的），`{ all: true }` 全删（「清空云端数据」）。
   *
   * 两种删法互斥：`all: true` 和 `credIds` 同时传直接抛 TypeError、不发请求
   * （跟服务端对这种 body 的 400 同一口径）。SDK 不替调用方猜是哪种意图——
   * 猜错的代价是把用户所有凭据行全删掉。
   *
   * 删掉之后还引用着它的任务到点会失败并记 `CREDENTIAL_MISSING`，不会静默
   * 消失；重新登记同名 credId 即恢复。
   *
   * @param {{ credIds?: string[], all?: boolean }} opts
   * @returns {Promise<Object>} `{ success, data?: { deleted }, error? }`
   */
  async deleteLlmCredentials(opts) {
    const wantsAll = opts && opts.all === true;
    const credIds = opts && opts.credIds;
    if (!wantsAll && (!Array.isArray(credIds) || credIds.length === 0)) {
      throw new TypeError('[rei-standard-amsg-client] pass { credIds: [...] } or { all: true }');
    }
    // 与服务端的 400 守卫同一条件（credIds 只要出现就算，空数组也是）：
    // 歧义输入在本地就拦下，不擅自选一种解释发出去。
    if (wantsAll && credIds !== undefined) {
      throw new TypeError('[rei-standard-amsg-client] all 与 credIds 不能同时出现');
    }
    const body = wantsAll ? { all: true } : { credIds };
    return this._sendEncrypted('DELETE', '/llm-credentials', JSON.stringify(body));
  }

  // ─── Message outbox（服务端投递账本） ─────────────────────────────

  /**
   * 拉这个用户还没确认收到的服务端消息（`GET /outbox`，amsg-server 3.0.0+
   * 单用户线）。
   *
   * 服务端在每条 Web Push 发出去之前先把它记进账本，所以「哪些消息客户端还
   * 没收下」是查得出来的事实，不用再拿本地最近几条记录去比对着猜。应用启动、
   * 或者从后台回到前台时拉一次，把 `entries` 补进界面，落库成功之后再用
   * {@link ReiClient#ackOutbox} 销账。
   *
   * 每条 entry 的 `push` 就是**推送信封本身**，与 Service Worker 收到的那一份
   * 逐字一致——可以原样交给已有的推送处理逻辑，不必另写一套映射。
   *
   * 翻页：首次不传 `since`；响应里的 `cursor` 就是下一页的 `since`，
   * `hasMore` 为 `true` 时接着拉，直到它变成 `false`。销账与翻页各走各的
   * ——ack 过的条目下次不再出现，`cursor` 只负责往前走。
   *
   * 响应走加密信封（同 {@link ReiClient#getClientState}），方法内解密后返回
   * 明文；需要先 `init()`。
   *
   * @param {Object} [opts]
   * @param {number} [opts.since] - 上一页响应里的 `cursor`，非负整数。缺省从头拉。
   * @param {number} [opts.limit] - 单页条数，1–100 的整数。缺省由服务端定（50）。
   * @returns {Promise<Object>} `{ success, data?: { entries, cursor, hasMore }, error? }`，
   *   其中 `entries` 为 `Array<{ id, messageId, taskUuid, sessionId, messageIndex,
   *   totalMessages, createdAt, deliveredAt, push }>`。
   * @throws {TypeError} `since` 不是非负整数，或 `limit` 不是 1–100 的整数。
   */
  async getOutbox(opts = {}) {
    const { since, limit } = opts || {};
    const params = new URLSearchParams();
    if (since != null) {
      if (!Number.isInteger(since) || since < 0) {
        throw new TypeError('[rei-standard-amsg-client] since must be a non-negative integer');
      }
      params.set('since', String(since));
    }
    if (limit != null) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OUTBOX_PAGE_SIZE) {
        throw new TypeError(
          `[rei-standard-amsg-client] limit must be an integer between 1 and ${MAX_OUTBOX_PAGE_SIZE}`
        );
      }
      params.set('limit', String(limit));
    }

    const qs = params.toString();
    return this._readEncrypted(`/outbox${qs ? '?' + qs : ''}`);
  }

  /**
   * 告诉服务端这些消息已经收下了（`POST /outbox/ack`）。
   *
   * 销过账的 `messageId` 之后不会再出现在 {@link ReiClient#getOutbox} 的结果
   * 里。顺序要紧：先把消息真正写进本地存储，写成功之后再 ack——反过来的话，
   * 账已经销了而落库半途失败，这条消息就再也补不回来。
   *
   * 幂等：同一批重复 ack 不会出错，服务端只在第一次真正销账。
   *
   * 请求体加密（同 {@link ReiClient#putClientState}），需要先 `init()`。
   *
   * @param {string[]} messageIds - 非空字符串数组，单次最多 200 个（服务端上限，
   *   超过的自己分批）。
   * @returns {Promise<Object>} `{ success, data?: { acked }, error? }`
   * @throws {TypeError} 不是非空数组、含有非字符串 / 空串、或超过 200 条。
   */
  async ackOutbox(messageIds) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      throw new TypeError('[rei-standard-amsg-client] messageIds must be a non-empty array');
    }
    if (messageIds.length > MAX_OUTBOX_ACK_IDS) {
      throw new TypeError(
        `[rei-standard-amsg-client] messageIds must hold at most ${MAX_OUTBOX_ACK_IDS} ids per call`
      );
    }
    if (!messageIds.every((id) => typeof id === 'string' && id.trim())) {
      throw new TypeError('[rei-standard-amsg-client] every messageId must be a non-empty string');
    }

    const json = JSON.stringify({ messageIds });
    this._assertPayloadSize(json, 'ackOutbox');
    return this._sendEncrypted('POST', '/outbox/ack', json);
  }

  // ─── Local preflight (no network) ────────────────────────────────

  /**
   * Sanitize `avatarUrl` on an outgoing payload. If the value is unusable
   * (`data:` URI / oversized / non-string), set the field to `null` on the
   * payload, log a `console.warn`, and let the rest of the request go
   * through. Avatar is cosmetic — failing the entire schedule / instant
   * call over a bad image URL is too punishing. Mirrors the server-side
   * soft-strip in `@rei-standard/amsg-server` 2.3.3+ and `@rei-standard/amsg-instant`
   * 0.7.1+. See standards §6.2.
   *
   * @private
   * @param {object|null|undefined} target - Payload-like object holding `avatarUrl`.
   * @returns {boolean} `true` if the field was stripped, `false` otherwise.
   */
  _sanitizeAvatarUrl(target) {
    if (!target || typeof target !== 'object') return false;
    const reason = validateAvatarUrl(target.avatarUrl);
    if (reason) {
      console.warn('[rei-standard-amsg-client] avatarUrl 不合法，已置空：', reason);
      target.avatarUrl = null;
      return true;
    }
    return false;
  }

  /**
   * Enforce the optional local request payload cap before encryption.
   * By default there is no SDK-level request-size limit; runtime, proxy,
   * database, and LLM-provider limits remain the deployer's boundary.
   *
   * @private
   * @param {string} bodyJson  - `JSON.stringify(payload)`.
   * @param {string} methodName
   */
  _assertPayloadSize(bodyJson, methodName) {
    if (this._maxPayloadBytes == null) return;
    const bytes = TEXT_ENCODER.encode(bodyJson).length;
    if (bytes > this._maxPayloadBytes) {
      throw makeLocalError(
        'PAYLOAD_TOO_LARGE_LOCAL',
        `${methodName} payload 体积 ${bytes} 字节超过本地上限 ${this._maxPayloadBytes} 字节`,
        { method: methodName, actualBytes: bytes, limitBytes: this._maxPayloadBytes }
      );
    }
  }

  // ─── amsg-server transport ───────────────────────────────────────

  /**
   * 所有发往 amsg-server 的请求的出口：加密、压缩、服务端读不懂压缩内容时的重发都在
   * 这里。instant 那条线不走这里——它可能指向 `@rei-standard/amsg-instant`，压缩
   * 约定是另一套。
   *
   * @private
   * @param {string} url
   * @param {{ method: string, headers: Record<string, string>, extraHeaders?: Record<string, string> | Headers, json?: string, encrypt?: boolean, signal?: AbortSignal, compress?: boolean }} request
   *   `json` 是序列化好的明文；不给就不带 body。`compress: false` 这一次不压缩。
   * @returns {Promise<Response>}
   */
  async _send(url, request) {
    const { res, compressed } = await this._sendOnce(url, request, request.compress !== false);
    const refusal = compressed ? await bodyRefusal(res) : null;
    if (!refusal) return res;

    const { res: plainRes } = await this._sendOnce(url, request, false);
    // 读不懂、不压缩就行：手上的 features 不准（服务端回退了版本、宿主给错了）。不压缩还是
    // 读不懂，说明问题不在压缩；超过解压上限也不代表服务端不支持压缩。这两种 features 都留着。
    if (refusal === 'unreadable' && (await bodyRefusal(plainRes)) !== 'unreadable') {
      this._forgetServerFeatures();
    }
    return plainRes;
  }

  /**
   * @private
   * @param {string} url
   * @param {{ method: string, headers: Record<string, string>, extraHeaders?: Record<string, string> | Headers, json?: string, encrypt?: boolean, signal?: AbortSignal }} request
   * @param {boolean} allowGzip
   * @returns {Promise<{ res: Response, compressed: boolean }>}
   */
  async _sendOnce(url, { method, headers, extraHeaders, json, encrypt = true, signal }, allowGzip) {
    const init = { method, headers: { ...headers } };
    if (signal) init.signal = signal;
    const origin = originOf(url);
    const replayable = REPLAYABLE_METHODS.has(method.toUpperCase());
    let body;
    let packed = null;
    let packedBody = null;

    if (json !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      body = json;
      if (encrypt) {
        init.headers['X-Payload-Encrypted'] = 'true';
        const bytes = TEXT_ENCODER.encode(json);
        if (allowGzip) packed = await this._gzipForEnvelope(bytes);
        body = JSON.stringify(await this._sealBytes(packed || bytes));
      }
      if (allowGzip && this._mayUseContentEncoding(origin, replayable)) packedBody = await this._gzipForHttp(body);
      if (packedBody) init.headers['Content-Encoding'] = 'gzip';
      init.body = packedBody || body;
    }

    // 借已有的头声明能收压缩响应：新头名会让只放行固定名单的 CORS 预检失败。
    if (
      allowGzip && init.headers['X-Response-Encrypted'] === 'true'
      && this._compression.envelope && this._serverFeatures?.has('envelope-gzip')
      && typeof DecompressionStream !== 'undefined'
    ) {
      init.headers['X-Response-Encrypted'] = 'true, gzip';
    }

    if (extraHeaders) {
      // 只是大小写不同的同名头，fetch 会拼成逗号分隔的一个值，所以先剔掉 SDK 已经设了的。
      const own = new Set(Object.keys(init.headers).map((name) => name.toLowerCase()));
      const extra = [...new Headers(extraHeaders)].filter(([name]) => !own.has(name));
      init.headers = { ...Object.fromEntries(extra), ...init.headers };
    }

    const pending = fetch(url, init);
    // 业务请求先出门，探测跟在后面，不占它的往返。取公钥、取消任务这类既没有 body 也没有
    // 加密响应的请求用不上压缩，不为它们多发一次。
    if (json !== undefined || headers['X-Response-Encrypted']) this._probeServerFeatures();
    try {
      const res = await pending;
      // 能拿到响应就说明预检放行了这个头，跟状态码无关。
      if (packedBody) this._contentEncodingAllowed.set(origin, true);
      return { res, compressed: !!(packed || packedBody) };
    } catch (err) {
      // 预检没放行 Content-Encoding 在这里只表现成网络错误，和断网分不开：去掉这个头
      // 补发一次，发得通才算是它的问题。
      const suspectHeader = packedBody && this._compression.http === 'auto' && replayable
        && !this._contentEncodingAllowed.get(origin) && !signal?.aborted;
      if (!suspectHeader) throw err;
    }

    const { 'Content-Encoding': _dropped, ...plainHeaders } = init.headers;
    const res = await fetch(url, { ...init, headers: plainHeaders, body });
    // 并发的另一个请求可能已经证实放行了，那就以它为准。
    if (!this._contentEncodingAllowed.has(origin)) this._contentEncodingAllowed.set(origin, false);
    return { res, compressed: !!packed };
  }

  /**
   * 这个请求能不能带 `Content-Encoding`。POST 失败了不能补发，所以要等别的请求先证实。
   * @private
   * @param {string} origin
   * @param {boolean} replayable
   * @returns {boolean}
   */
  _mayUseContentEncoding(origin, replayable) {
    if (this._compression.http !== 'auto') return this._compression.http;
    return this._contentEncodingAllowed.get(origin) ?? replayable;
  }

  /**
   * 还不知道服务端 features 时在后台问一次。不返回 Promise，失败也不往外抛。
   * @private
   */
  _probeServerFeatures() {
    if (this._serverFeatures || this._probing || Date.now() < this._nextProbeAt) return;
    this.getCapabilities().catch(() => {});
  }

  /**
   * 手上的 features 被证明不准：回到「未知」，过一会儿再探。隔这一段是怕服务端自报支持、
   * 中间的代理却不让过，那样每个请求都会先失败一次。
   * @private
   */
  _forgetServerFeatures() {
    this._serverFeatures = null;
    this._nextProbeAt = Date.now() + FEATURE_PROBE_RETRY_MS;
  }

  /** @private @param {Uint8Array} bytes @returns {Promise<Uint8Array | null>} */
  async _gzipForEnvelope(bytes) {
    const { envelope, envelopeThresholdBytes, gzip } = this._compression;
    if (!envelope || bytes.length < envelopeThresholdBytes || !this._serverFeatures?.has('envelope-gzip')) return null;
    return gzipIfSmaller(bytes, gzip);
  }

  /** @private @param {string} body @returns {Promise<Uint8Array | null>} */
  async _gzipForHttp(body) {
    const { httpThresholdBytes, gzip } = this._compression;
    if (!this._serverFeatures?.has('gzip-request-body')) return null;
    const bytes = TEXT_ENCODER.encode(body);
    return bytes.length < httpThresholdBytes ? null : gzipIfSmaller(bytes, gzip);
  }

  /**
   * 加密请求体的写接口共用：发出去，返回响应 JSON。
   * @private
   * @param {string} method
   * @param {string} path
   * @param {string} json
   * @param {{ compress?: boolean }} [options]
   * @returns {Promise<any>}
   */
  async _sendEncrypted(method, path, json, { compress } = {}) {
    return this._readJson(await this._send(`${this._baseUrl}${path}`, {
      method,
      json,
      compress,
      headers: this._withServerToken({
        'X-User-Id': this._userId,
        'X-Encryption-Version': '1'
      })
    }));
  }

  /**
   * 加密响应的读接口共用：取回来并把 `data` 解开。
   * @private
   * @param {string} path
   * @returns {Promise<any>}
   */
  async _readEncrypted(path) {
    const json = await this._readJson(await this._send(`${this._baseUrl}${path}`, {
      method: 'GET',
      headers: this._withServerToken({
        'X-User-Id': this._userId,
        'X-Response-Encrypted': 'true',
        'X-Encryption-Version': '1'
      })
    }));
    if (!json?.success || json?.encrypted !== true) return json;

    return {
      success: true,
      encrypted: true,
      version: json.version || 1,
      data: await this._decrypt(json.data)
    };
  }

  // ─── Transport helpers (shared by sendInstant / consumeInstantStream / deliver) ─

  /**
   * Build the URL, headers, and body for an instant-endpoint POST.
   * Used by `sendInstant`, `consumeInstantStream`, and `deliver`.
   *
   * @private
   * @param {Object} payload
   * @param {string} endpointPath
   * @param {{ headers?: Record<string, string>, authorization?: string, methodName: string }} opts
   * @returns {Promise<{ url: string, headers: Record<string, string>, body: string }>}
   */
  async _buildInstantRequest(payload, endpointPath, opts) {
    const { headers: extraHeaders, authorization, methodName } = opts;
    this._sanitizeAvatarUrl(payload);
    const json = JSON.stringify(payload);
    this._assertPayloadSize(json, methodName);

    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    let body;

    if (this._instantEncryption === false) {
      body = json;
      if (this._instantClientToken) headers['X-Client-Token'] = this._instantClientToken;
    } else {
      const encrypted = await this._encrypt(json);
      headers['X-User-Id'] = this._userId;
      headers['X-Payload-Encrypted'] = 'true';
      headers['X-Encryption-Version'] = '1';
      body = JSON.stringify(encrypted);
    }

    if (authorization) headers['Authorization'] = authorization;

    const path = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = `${this._resolveBaseUrl('instant')}${path}`;
    return { url, headers, body };
  }

  /**
   * Run the foreground transport for `deliver()`. Takes a request pre-built
   * by `_buildInstantRequest` so the caller can surface local-validation
   * errors (encryption, payload-size) synchronously, instead of having
   * them buried inside the post-transport grace race.
   * Picks SSE or JSON based on the response Content-Type. Resolves on
   * natural stream EOF / parsed JSON; throws on network / protocol / SSE
   * error frame / AbortError.
   *
   * @private
   * @param {{ url: string, headers: Record<string, string>, body: string }} built
   * @param {{ signal: AbortSignal, onChunk?: (p: unknown) => Promise<void> | void, onRawRead?: (meta: RawReadMeta) => void, compressRequest?: boolean | { thresholdBytes?: number } }} opts
   *   `onRawRead` is forwarded to the SSE consumer for raw read-loop telemetry (see `DeliverOptions.onRawRead`).
   *   `compressRequest` opts the request body into gzip before `fetch` (see `DeliverOptions.compressRequest`).
   * @returns {Promise<{ kind: 'sse' } | { kind: 'json', body: unknown }>}
   */
  async _runInstantTransport(built, opts) {
    const { signal, onChunk, onRawRead, compressRequest } = opts;
    const { url, headers, body } = built;

    // Optionally gzip the request body (opt-in, graceful fallback to plaintext).
    const { body: wireBody, header: compressionHeader } =
      await maybeCompressRequestBody(body, compressRequest);
    const wireHeaders = compressionHeader
      ? { ...headers, [compressionHeader]: 'gzip' }
      : headers;

    const res = await fetch(url, { method: 'POST', headers: wireHeaders, body: wireBody, signal });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Instant request failed: ${res.status} ${text}`);
      err.status = res.status;
      throw err;
    }

    const rawContentType = res.headers.get('content-type');
    const contentType = rawContentType || '';
    const kind = classifyContentType(contentType);
    if (kind === 'sse') {
      if (!res.body) throw new Error('Response body is null');
      await this._consumeSseStream(res, {
        onPayload: onChunk,
        onRawRead,
        responseMeta: {
          status: res.status,
          contentEncoding: res.headers.get('content-encoding'),
          contentType: rawContentType,
        },
      });
      return { kind: 'sse' };
    }
    if (kind === 'json') {
      const json = await this._readJson(res);
      return { kind: 'json', body: json };
    }
    const text = await res.text().catch(() => '');
    throw new Error(`Expected text/event-stream or application/json, got ${contentType}: ${text}`);
  }

  /**
   * Consume an SSE response body, dispatching `event: payload` frames to
   * `onPayload`. Resolves on `event: done` or natural EOF. Throws on
   * `event: error` frames, `onPayload` throws, or stream read errors.
   *
   * @private
   * @param {Response} res
   * @param {{
   *   onPayload?: (p: unknown) => Promise<void> | void,
   *   onRawRead?: (meta: RawReadMeta) => void,
   *   responseMeta?: { status?: number, contentEncoding?: string | null, contentType?: string | null }
   * }} opts
   *   `onRawRead` (if supplied) fires once per `reader.read()` before any SSE parsing/filtering — it sees
   *   raw bytes including `: keepalive` comment frames. Throws from it are swallowed. `responseMeta` is
   *   attached to the FIRST `onRawRead` call only. See `DeliverOptions.onRawRead`.
   * @returns {Promise<void>}
   */
  async _consumeSseStream(res, opts) {
    const { onPayload, onRawRead, responseMeta } = opts;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let thrown;

    // Raw read-loop telemetry (opt-in via onRawRead). Kept completely
    // separate from the parsing path: a one-shot decoder for the preview so
    // it never perturbs the streaming `decoder` above, and the first call
    // carries response meta (status / encoding / content-type).
    const previewDecoder = onRawRead ? new TextDecoder() : null;
    let rawReadFired = false;
    const emitRawRead = (done, value) => {
      if (!onRawRead) return;
      try {
        let textPreview = '';
        if (value && value.byteLength) {
          // One-shot decode (no { stream: true }) so we don't carry state
          // between calls and disturb the main buffer's decoder.
          textPreview = previewDecoder.decode(value).slice(0, 120);
        }
        const meta = {
          ts: Date.now(),
          byteLength: value && value.byteLength ? value.byteLength : 0,
          done: !!done,
          textPreview,
        };
        if (!rawReadFired) {
          meta.status = responseMeta ? responseMeta.status : undefined;
          meta.contentEncoding = responseMeta ? responseMeta.contentEncoding : undefined;
          meta.contentType = responseMeta ? responseMeta.contentType : undefined;
        }
        rawReadFired = true;
        onRawRead(meta);
      } catch { /* telemetry must never break the transport */ }
    };

    // Parse one SSE frame body (lines between two terminators). Returns
    // `'done'` if the frame signals end-of-stream so the caller can
    // unwind without consuming further frames. Throws on `event: error`.
    // Assumes the input has already been line-normalized to LF.
    const processFrame = async (part) => {
      if (!part.trim()) return null;
      let eventName = 'message';
      // Per SSE spec multiple `data:` lines in one event concatenate
      // with `\n`. Our own server always emits a single data line,
      // but `_consumeSseStream` is a general-purpose consumer.
      let data = '';
      const lines = part.split('\n');
      for (const line of lines) {
        if (line.startsWith(':')) continue; // keepalive comment
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const piece = line.slice(5).trim();
          data = data ? `${data}\n${piece}` : piece;
        }
      }
      if (eventName === 'done') return 'done';
      if (eventName === 'error') {
        let parsedErr;
        try { parsedErr = JSON.parse(data); }
        catch { parsedErr = { code: 'PARSE_ERROR', message: data }; }
        const err = new Error(parsedErr.message || 'Stream error');
        err.code = parsedErr.code;
        throw err;
      }
      if (eventName === 'payload') {
        let parsedPayload;
        try { parsedPayload = JSON.parse(data); }
        catch { return null; }
        if (onPayload) await onPayload(parsedPayload);
      }
      return null;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        emitRawRead(done, value);
        if (done) {
          // Flush any tail bytes the decoder held back (partial UTF-8
          // sequences split across the final chunk boundary).
          buffer += decoder.decode();
          // Some servers close without a final blank-line terminator;
          // the trailing buffer may still contain a complete frame body.
          const finalNormalized = buffer.replace(SSE_LINE_NORMALIZE, '\n');
          if (finalNormalized.trim()) {
            await processFrame(finalNormalized);
          }
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        // A `\r` at the very end of the buffer is ambiguous — it might be
        // a standalone CR line terminator, OR the first byte of a CRLF
        // whose `\n` is in the next chunk. Defer normalization of that one
        // trailing byte until either more data arrives or the stream ends.
        const trailingCr = buffer.endsWith('\r');
        const head = trailingCr ? buffer.slice(0, -1) : buffer;
        const normalized = head.replace(SSE_LINE_NORMALIZE, '\n');
        const parts = normalized.split('\n\n');
        // Re-attach the deferred `\r` to whatever remains incomplete.
        buffer = (parts.pop() || '') + (trailingCr ? '\r' : '');
        for (const part of parts) {
          const result = await processFrame(part);
          if (result === 'done') return;
        }
      }
    } catch (err) {
      thrown = err;
    } finally {
      if (thrown) {
        try { await reader.cancel(thrown); } catch { /* already cancelled */ }
        try { reader.releaseLock(); } catch { /* already released */ }
        throw thrown;
      }
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }

  // ─── deliver() helpers ──────────────────────────────────────────

  /**
   * Wraps the caller's observed Promise so it only settles on a valid
   * `ObservedDeliveryReceipt` (per RFC: at least one of messageId /
   * sessionId must be a non-empty string). Invalid receipts and
   * rejections leave the returned Promise pending — the race's timeout
   * or abort branches take over.
   *
   * @private
   * @param {Promise<ObservedDeliveryReceipt>} source
   * @returns {Promise<ObservedDeliveryReceipt>}
   */
  _waitForValidReceipt(source) {
    return new Promise((resolve) => {
      Promise.resolve(source).then(
        (receipt) => {
          if (this._validateReceipt(receipt)) {
            resolve(receipt);
          }
          // invalid receipt: never resolve — treat as if observed never fired
        },
        () => {
          // observed rejected: never resolve — race's timeout/abort take over
        }
      );
    });
  }

  /**
   * Identity check: a receipt must be an object with at least one of
   * `messageId` or `sessionId` as a non-empty string. Caller-supplied
   * observation channels can produce arbitrary shapes; this gate
   * prevents an empty-resolve from being interpreted as a successful
   * delivery (a common shape of caller bug).
   *
   * @private
   * @param {unknown} receipt
   * @returns {boolean}
   */
  _validateReceipt(receipt) {
    if (!receipt || typeof receipt !== 'object') return false;
    const hasMsgId = typeof receipt.messageId === 'string' && receipt.messageId.length > 0;
    const hasSessionId = typeof receipt.sessionId === 'string' && receipt.sessionId.length > 0;
    return hasMsgId || hasSessionId;
  }

  /**
   * Race a Promise against a timeout. Returns the resolved value if the
   * Promise wins, or `null` if the timeout fires first. Promise rejection
   * is treated as "did not arrive" (same as timeout, returns `null`).
   *
   * @private
   * @template T
   * @param {Promise<T>} promise
   * @param {number} ms
   * @returns {Promise<T | null>}
   */
  _raceObservedWithTimeout(promise, ms) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(null);
      }, Math.max(0, ms));
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      );
    });
  }

  /**
   * Post-transport grace formula. Defaults to
   * `min(remainingBudget, max(5000ms, timeoutMs * 0.1))`. Caller override
   * is capped by remaining budget so it can never exceed the total timeout.
   *
   * @private
   * @param {number | undefined} override
   * @param {number} totalTimeoutMs
   * @param {number} remainingMs
   * @returns {number}
   */
  _computeGrace(override, totalTimeoutMs, remainingMs) {
    if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
      return Math.min(override, remainingMs);
    }
    const defaultGrace = Math.max(5000, Math.floor(totalTimeoutMs * 0.1));
    return Math.min(defaultGrace, remainingMs);
  }

  /**
   * One-shot dev reminder for low-level instant APIs. The warning is opt-in
   * per call via `opts.expectsBackupPush === true` and fires at most once
   * per ReiClient instance per method name. Default (omitted or `false`)
   * is silent.
   *
   * @private
   * @param {string} methodName
   * @param {{ expectsBackupPush?: boolean }} opts
   */
  _maybeWarnLowLevel(methodName, opts) {
    if (!opts || opts.expectsBackupPush !== true) return;
    if (this._lowLevelWarned.has(methodName)) return;
    this._lowLevelWarned.add(methodName);
    const verdict = methodName === 'sendInstant'
      ? 'HTTP 200 ≠ delivery confirmation'
      : 'rejection ≠ delivery failure';
    console.warn(
      `[rei-standard-amsg-client] ${methodName} is a low-level transport — ${verdict} when the worker is configured with always-on backup Web Push (amsg-instant 0.9.0+ default). Prefer client.deliver() for a correct delivered / cancelled / timeout / send-failed verdict.`
    );
  }

  /**
   * Parse a JSON response body. A non-JSON body (proxy / Cloudflare error
   * page) throws an Error carrying `status` and `code: 'NON_JSON_RESPONSE'`
   * instead of a bare SyntaxError. Non-2xx JSON envelopes are returned as-is
   * so callers can read `error.code`.
   * @private
   * @param {Response} res
   * @returns {Promise<any>}
   */
  async _readJson(res) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      const err = new Error(`[rei-standard-amsg-client] Non-JSON response: ${res.status} ${text.slice(0, 200)}`);
      err.status = res.status;
      err.code = 'NON_JSON_RESPONSE';
      throw err;
    }
  }

  // ─── Crypto helpers (Web Crypto API) ────────────────────────────

  /**
   * Encrypt plaintext with AES-256-GCM. 产出固定不压缩（instant 线的接收端不一定会解压）。
   * @private
   * @param {string} plaintext
   * @returns {Promise<EncryptedEnvelope>}
   */
  async _encrypt(plaintext) {
    return this._sealBytes(TEXT_ENCODER.encode(plaintext));
  }

  /**
   * @private
   * @param {Uint8Array} bytes - 明文字节，或它的 gzip。
   * @returns {Promise<EncryptedEnvelope>}
   */
  async _sealBytes(bytes) {
    if (!this._userKey) throw new Error('[rei-standard-amsg-client] Not initialised. Call init() first.');

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await this._aesKey();
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);

    // Web Crypto appends the 16-byte auth tag at the end of the ciphertext
    const cipherArr = new Uint8Array(cipherBuf);
    return {
      iv: this._toBase64(iv),
      authTag: this._toBase64(cipherArr.subarray(cipherArr.length - 16)),
      encryptedData: this._toBase64(cipherArr.subarray(0, cipherArr.length - 16))
    };
  }

  /**
   * Decrypt an encrypted API payload.
   * @private
   * @param {EncryptedEnvelope} encryptedPayload
   * @returns {Promise<any>}
   */
  async _decrypt(encryptedPayload) {
    return this.decryptPayload(encryptedPayload);
  }

  /**
   * Import the AES key once per key material; `init()` replacing `_userKey`
   * invalidates the cache.
   * @private
   * @returns {Promise<CryptoKey>}
   */
  _aesKey() {
    if (!this._aesKeyCache || this._aesKeyCache.raw !== this._userKey) {
      const raw = this._userKey;
      const key = crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
        .catch((err) => { if (this._aesKeyCache?.raw === raw) this._aesKeyCache = null; throw err; });
      this._aesKeyCache = { raw, key };
    }
    return this._aesKeyCache.key;
  }

  /** @private */
  _toBase64(uint8) {
    // shared 的查表实现：几 MB 的请求体比拼二进制串再 btoa 快几倍，输出逐字相同。
    return bytesToBase64(uint8);
  }

  /** @private */
  _fromBase64(base64) {
    const raw = atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  /** @private */
  _hexToUint8Array(hex) {
    const arr = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      arr[i / 2] = parseInt(hex.slice(i, i + 2), 16);
    }
    return arr;
  }

}

function normalizeMaxPayloadBytes(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError('[rei-standard-amsg-client] maxPayloadBytes must be a positive integer when set');
  }
  return value;
}

/** @param {false | CompressionConfig | undefined} value */
function normalizeCompression(value) {
  const given = value === false ? { envelope: false, http: false } : value || {};
  const bytes = (name, fallback) => {
    const limit = given[name] ?? fallback;
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new TypeError(`[rei-standard-amsg-client] compression.${name} must be a non-negative integer`);
    }
    return limit;
  };
  if (given.http != null && typeof given.http !== 'boolean') {
    throw new TypeError('[rei-standard-amsg-client] compression.http must be a boolean when set');
  }
  if (given.gzip != null && typeof given.gzip !== 'function') {
    throw new TypeError('[rei-standard-amsg-client] compression.gzip must be a function');
  }
  return {
    envelope: given.envelope !== false,
    /** @type {boolean | 'auto'} */
    http: given.http ?? 'auto',
    envelopeThresholdBytes: bytes('envelopeThresholdBytes', 1024),
    httpThresholdBytes: bytes('httpThresholdBytes', 16384),
    maxDecompressedBytes: bytes('maxDecompressedBytes', 128 * 1024 * 1024),
    gzip: given.gzip ?? null,
  };
}

export {
  MESSAGE_KIND,
  MESSAGE_TYPE,
  PUSH_SOURCE,
  buildContentPush,
  buildReasoningPush,
  buildToolRequestPush,
  buildErrorPush,
  buildResultPush,
  isContentPush,
  isReasoningPush,
  isToolRequestPush,
  isErrorPush,
  isResultPush,
} from '@rei-standard/amsg-shared';

export { createLatestStateSync, classifyClientStateWrite, hashStateValue } from './latest-state-sync.js';
