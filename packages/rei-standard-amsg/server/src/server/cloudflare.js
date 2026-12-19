/**
 * Cloudflare / D1 single-user entry point.
 *
 * Import this instead of the package root from a Worker bundle:
 *
 *   import { createSingleUserCloudflareWorker } from '@rei-standard/amsg-server/cloudflare';
 *
 * It reaches only the single-user + D1 + Web Crypto Web Push path — with no
 * reference to the multi-tenant server, the pluggable pg/neon adapter factory,
 * or the Node-oriented `web-push` module. That keeps a D1-only install (without
 * the optional `pg` / `@neondatabase/serverless` peers) bundling cleanly: the
 * root entry pulls those in through `createReiServer`, this one does not.
 *
 * This subgraph uses no Node builtins — encryption and Web Push signing both
 * run on `globalThis.crypto` (Web Crypto) — so the bundle needs no
 * `nodejs_compat` compatibility flag.
 */

export { createSingleUserCloudflareWorker } from './cloudflare/single-user-worker.js';
// instant 起跳器（Durable Object）的默认 binding 名，以及自己包路由的宿主用的叫醒函数。
export { INSTANT_TICK_BINDING, kickInstantTick } from './cloudflare/instant-tick.js';
export { createSingleUserServer } from './single-user.js';
export { createD1Adapter } from './adapters/d1.js';
export {
  createWebCryptoWebPush,
  measurePushPayload,
  MAX_PUSH_PAYLOAD_BYTES,
  PUSH_ENVELOPE_RESERVED_BYTES,
  WEB_PUSH_MAX_BODY_BYTES,
  WEB_PUSH_ENCRYPTION_OVERHEAD_BYTES,
} from './lib/webpush-webcrypto.js';
export {
  runScheduledTick,
  // 单任务入口：宿主想让某一条任务立刻跑起来（而不是触发一次全量扫描）时用
  // 它。见 lib/run-tick.js。
  runTask,
  // 投递失败重试次数的默认值（config 的 maxDeliveryRetries 不配时用它）。
  DEFAULT_MAX_DELIVERY_RETRIES,
} from './lib/run-tick.js';
// onBeforeFire 的 { defer: { afterMs } } 里 afterMs 的上限。
export { MAX_DEFER_AFTER_MS } from './lib/agentic-fire.js';
// Schema 自查 / 补齐：升级后老部署的表没跟上时，cron 会每分钟静默挂在缺的那
// 一列上。见 lib/schema-version.js。
export { getSchemaVersion, ensureSchema, SCHEMA_VERSION } from './lib/schema-version.js';
// 500 响应体里 error.cause 的组装（宿主自己包一层路由、也想回同样形状时用）。
export {
  summarizeErrorCause,
  NonRetryableError,
  isNonRetryableError,
  StoredDataUndecryptableError,
  isStoredDataUndecryptableError,
  STORED_DATA_UNDECRYPTABLE_CODE
} from './lib/errors.js';
export { isValidTimeZoneId, advanceOccurrence, nextFutureOccurrence, planNextOccurrence } from './lib/recurrence.js';
// 请求正文的读取口（`Content-Encoding: gzip` 在这一步还原）。自己包路由的宿主
// 用它代替 `await request.text()`，压缩请求体就跟这个 Worker 一样自动认。
// 加密响应要不要压，用 acceptsGzipEnvelope(headers) 问一声：
// encryptPayload(data, key, { gzip: acceptsGzipEnvelope(headers) })。明文超过
// DEFAULT_MAX_RESPONSE_GZIP_BYTES 的不压，传 gzipMaxBytes 调。
export { readRequestBody, acceptsGzipEnvelope, DEFAULT_MAX_REQUEST_BODY_BYTES } from './lib/request.js';
export {
  DEFAULT_MAX_RESPONSE_GZIP_BYTES,
  deriveUserEncryptionKey,
  decryptPayload,
  encryptPayload,
  encryptForStorage,
  decryptFromStorage
} from './lib/encryption.js';
