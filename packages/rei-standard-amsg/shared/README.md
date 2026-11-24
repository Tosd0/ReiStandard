# @rei-standard/amsg-shared

Lowest layer of the ReiStandard Active Messaging stack. Defines
the **push schema** that `amsg-instant`, `amsg-server`,
`amsg-sw`, and `amsg-client` all conform to.

Zero runtime deps. Does **not** depend on any other amsg package —
every other amsg sub-package depends on this one, never the reverse.

---

## Push schema

A single push is described by three independent dimensions:

| Axis           | Field             | Values                                                | Defined by         |
|----------------|-------------------|-------------------------------------------------------|--------------------|
| Dispatch       | `messageType`     | `instant` / `fixed` / `prompted` / `auto`             | Package (fixed)    |
| Business       | `messageSubtype`  | Any string                                            | Caller (free-form) |
| Content        | `messageKind`     | `content` / `reasoning` / `tool_request` / `error` / `result` | Package (fixed) |

`messageType` answers **how this push was produced** (one-shot
`instant` worker, scheduled `fixed` ping, AI-`prompted` reply, fully
`auto`-generated cadence). `messageKind` answers **what it carries**.
The two are intentionally independent: any `messageType` can carry any
`messageKind`.

There is also `source: 'instant' | 'scheduled'` — the **routing
origin**: `messageType: 'instant'` (both `amsg-instant` and
`amsg-server`'s instant tasks) always pairs with
`source: 'instant'`; the other three scheduled `messageType`s always
pair with `source: 'scheduled'`.

---

## Common fields (every push)

| Field            | Type              | Notes                                                                       |
|------------------|-------------------|-----------------------------------------------------------------------------|
| `messageKind`    | `MessageKind`     | Discriminator. Literal type — TS narrows on it.                             |
| `messageType`    | `MessageType`     | Dispatch axis.                                                              |
| `source`         | `'instant' \| 'scheduled'` | Routing origin.                                                    |
| `messageId`      | `string`          | Unique per push. Format owned by the producer.                              |
| `sessionId`      | `string`          | **Shared across all pushes from the same LLM round** (reasoning + content), and across all iterations of a single agentic-loop request. Opaque — do not parse it for task identity, read the scheduling fields below. |
| `timestamp`      | `string` (ISO 8601) | Producer-side wall clock.                                                 |
| `messageSubtype` | `string?`         | Caller's business namespace. Defaults to `'chat'` at producers.             |
| `metadata`       | `object?`         | **Caller passthrough.** Packages MUST NOT write here.                       |
| `notification`   | `NotificationDirective?` | Optional producer-side notification display hint (see below).        |
| `taskId`         | `number \| string \| null?` | Scheduled task row id.                                          |
| `taskUuid`       | `string \| null?` | Scheduled task uuid (the id the scheduling side chose).                    |
| `recurrenceType` | `'none' \| 'daily' \| 'weekly'?` | Whether that task fires again.                            |
| `occurrenceMs`   | `number \| null?` | Nominal fire time of this occurrence (epoch ms).                           |

### Scheduling identity

`taskId` / `taskUuid` / `recurrenceType` / `occurrenceMs` are stamped by
`@rei-standard/amsg-server` on every push that came out of a scheduled task
row. They tell the client which task this is, whether the task will come
back, and which nominal fire time produced this burst — so a task the client
never created (one the character scheduled for itself at fire time) still
arrives fully identified. Pushes with no task behind them (`amsg-instant`)
omit all four.

---

## Notification directive

Every push variant (`AmsgPushCommon`) can carry an optional
`notification` object. It is a producer-side hint consumed by
`@rei-standard/amsg-sw` before rendering a system notification.

| Field                | Type                                      | Notes |
|----------------------|-------------------------------------------|-------|
| `show`               | `'auto' \| 'always' \| 'when-hidden' \| false` | Display policy — see [选哪个 `show`](#选哪个-show). |
| `title`              | `string?`                                | Notification title override. |
| `body`               | `string?`                                | Notification body override. |
| `icon`               | `string?`                                | Notification icon URL. |
| `badge`              | `string?`                                | Notification badge URL. |
| `tag`                | `string?`                                | Notification grouping tag. |
| `renotify`           | `boolean?`                               | Re-alert when a matching `tag` replaces an existing notification. |
| `requireInteraction` | `boolean?`                               | Keep the notification visible until the user dismisses it. |
| `silent`             | `(boolean \| 'when-visible')?`            | Suppress notification sound and vibration — see [选哪个 `silent`](#选哪个-silent). |
| `data`               | `Record<string, unknown>?`               | Custom data passed to the notification. |

Unknown fields are preserved for forward compatibility, but the known
fields above are validated by the builders when present.

### 选哪个 `show`

订阅是按 `userVisibleOnly: true` 建的，收到 push 却不弹通知就是违约：Chrome 替你弹一条通用横幅，Firefox 有配额、超了退订，iOS 给新订阅几天宽限期（跟条数无关）、过期后一条不弹就吊销订阅。所以口径只有一条，跟机型无关——**要推就一定弹，不想弹就别推。**

| 值 | SW 那边 | 什么时候用 |
|---|---|---|
| 不配 / `'auto'` | 按 `messageKind` 走默认（`content` / `result` 弹，其余不弹） | 默认，多数 payload 不用管 |
| `'always'` | 一定弹 | 要推的一律用它。嫌打扰配 `tag` 折叠加 `silent`，而不是不弹 |
| `false` | 一定不弹 | 明说这条不弹。有收件箱的发送端据此**根本不发这条 push**，内容落收件箱等客户端补拉 |
| `'when-hidden'` | 有可见窗口就不弹 | 兼容档，新代码不选——应用在前台时它就是一条不弹的 push，那笔账照记 |

所以 `show: false` 在发送端和接收端不是同一件事：有服务端收件箱的发送端（`@rei-standard/amsg-server` 单用户线）见到它压根不发，SW 那边收不到；没有收件箱的发送端才是「推过去、SW 不弹」。

想要「立刻推到、但页面自己渲染」没有专门的档：用 `'always'` + `tag` + `silent`，页面自绘不受影响（`postMessage` 跟弹不弹通知无关）。

完整取舍见 [`@rei-standard/amsg-sw` README 的「不展示通知的代价」](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/sw/README.md#不展示通知的代价)。

### 选哪个 `silent`

`silent` 管的是「响不响铃、震不震」，跟弹不弹（`show`）是两件独立的事——通知照样进通知中心，只是安静地进。

| 值 | SW 那边 | 什么时候用 |
|---|---|---|
| 不配 / `false` | 正常响铃震动 | 默认 |
| `true` | 一律不响 | 一串连着来的通知配 `tag` 折叠，只想在通知中心留个痕迹 |
| `'when-visible'` | 有可见窗口就静音，没有就照常响 | 页面自己会把内容画出来的那类消息：用户正看着页面就别再响一声，人切后台了照样叫得动 |

`'when-visible'` 只能由 Service Worker 当场算：发送端发推那一刻并不知道用户此刻在不在前台，写死 `silent: true` 的话，用户切到后台收到的那条也不会响。判定用的是跟 `show: 'when-hidden'` 同一套窗口可见性口径，一条 payload 只算一次。

### `notificationIntent(payload)`

把上面这套规则算成一个值，`'always'` / `'when-hidden'` / `'never'`：`notification.show` 说了算，没说才按 `messageKind` 走默认。两端读同一份——SW 拿它决定要不要 `showNotification`，发送端拿它决定这条值不值得占用推送通道（`'never'` 的 payload 推过去不会有任何可见反馈，`@rei-standard/amsg-server` 只把它落进收件箱，等客户端上线 `GET /outbox?since=` 补拉）。

```js
import { notificationIntent } from '@rei-standard/amsg-shared';

notificationIntent({ messageKind: 'content' });                                  // 'always'
notificationIntent({ messageKind: 'reasoning' });                                // 'never'
notificationIntent({ messageKind: 'reasoning', notification: { show: 'always' } }); // 'always'
notificationIntent({ messageKind: 'content', notification: { show: false } });   // 'never'
```

`'when-hidden'` 单独占一档，因为它到底弹不弹要看当下有没有可见窗口，那只有 SW 知道；发送端把它当「可能会弹」照发。

---

## Per-kind fields

### `ContentPush` — final user-facing content

| Field            | Type        | Notes                                                          |
|------------------|-------------|----------------------------------------------------------------|
| `messageKind`    | `'content'` | Discriminator.                                                 |
| `message`        | `string`    | The sentence/segment to display.                               |
| `messageIndex`   | `number?`   | 1-based segment index within an N-split burst. Omit for singletons. |
| `totalMessages`  | `number?`   | Total segments in the burst. Omit for singletons.              |
| `title`          | `string?`   | Notification title.                                            |
| `contactName`    | `string?`   | Sender display name.                                           |
| `avatarUrl`      | `string \| null?` | Sender avatar URL (`https:` only — `data:` is rejected upstream). |

### `ReasoningPush` — LLM meta-thinking

| Field              | Type           | Notes                                                       |
|--------------------|----------------|-------------------------------------------------------------|
| `messageKind`      | `'reasoning'`  | Discriminator.                                              |
| `reasoningContent` | `string`       | Lifted from `choices[0].message.reasoning_content`.         |
| `title`            | `string?`      |                                                             |
| `contactName`      | `string?`      |                                                             |
| `avatarUrl`        | `string \| null?` |                                                          |
| `messageIndex`     | `number?`      | 1-based part index when a producer sentence-splits reasoning into a burst. Omit for singletons. |
| `totalMessages`    | `number?`      | Total parts of that split. Omit for singletons.             |
| `chunkIndex`       | `number?`      | Transport-only slice index when a single segment exceeds the Web Push payload limit (see `chunkReasoningByUtf8Bytes`). |
| `totalChunks`      | `number?`      | Total transport slices. Omit when not sliced.               |

Both multi-part axes are **omitted from the wire when the part count
is 1**, so single-shot reasoning stays byte-for-byte identical to
older payloads. Current producers emit one `ReasoningPush` per LLM
round and set neither — oversized reasoning rides the generic
multipart transport instead. The two axes can coexist when a
sentence-split segment is itself oversized.

Emitted **before** the matching `ContentPush` burst when the LLM
response carried a non-empty `reasoning_content`.

### `ToolRequestPush` — tool invocation request

| Field         | Type             | Notes                                                       |
|---------------|------------------|-------------------------------------------------------------|
| `messageKind` | `'tool_request'` | Discriminator.                                              |
| `toolCalls`   | `Array<object>`  | OpenAI `choices[0].message.tool_calls` shape, passthrough.  |
| `title`       | `string?`        |                                                             |
| `contactName` | `string?`        |                                                             |
| `message`     | `string?`        | Optional human-readable tag for the request.                |

Emitted by an agentic-loop hook returning
`{ decision: 'tool-request', pushPayloads }`. In the default
(amsg-instant) flavor the client executes the tools and resumes via
`/continue`; amsg-server's fire-time loop runs the tools in-process
instead and may carry a `toolCalls` array directly — see
`assertValidDecision` below.

### `ErrorPush` — producer-level error

| Field          | Type      | Notes                                                                  |
|----------------|-----------|------------------------------------------------------------------------|
| `messageKind`  | `'error'` | Discriminator.                                                         |
| `code`         | `string`  | Stable producer-defined code, e.g. `HOOK_THREW`, `LOOP_EXCEEDED`.      |
| `message`      | `string`  | Human-readable description.                                            |
| `iteration`    | `number?` | Agentic-loop iteration when relevant.                                  |
| `llmStatus`    | `number?` | Upstream LLM HTTP status code when the error came from an LLM call.    |
| `providerCode` | `string?` | Upstream provider error code when present in the LLM error body.       |

Replaces the legacy 0.7.0 `{ type: 'error', code: '...' }` envelope.
The legacy `type` field is **gone** — do not look for it on
`ErrorPush`.

### `ResultPush` — 宿主自定义的一条结果

| Field         | Type       | Notes                                                          |
|---------------|------------|----------------------------------------------------------------|
| `messageKind` | `'result'` | Discriminator.                                                 |
| `resultKind`  | `string`   | 宿主给这类结果起的名字（`'fire-pack'`、`'ledger-entry'`……），客户端按它分流。 |
| `title`       | `string?`  | 通知标题的兜底（`notification.title` 优先）。                    |
| `body`        | `string?`  | 通知正文的兜底（`notification.body` 优先）。                     |
| `data`        | `object?`  | 可选结构化数据字段（任意其它顶层自定义字段也会原样保留）。         |

不是聊天内容，而是「这次跑完产出了点什么，客户端拿去自己消化」：整理好的一份数据、一条账目、后台生成的产物。形状由宿主定，`buildResultPush` 是唯一**保留自己不认识的字段**的 builder——白名单式的复制会把内容删掉一半。

两处与别的 kind 不同：

- **投递路径**：产出方（`@rei-standard/amsg-server` 的 `ctx.emitResult()`）除了推送，还把它落进服务端收件箱，客户端下次 `GET /outbox?since=` 一定拿得到。
- **通知**：SW 侧默认弹（与 `content` 同待遇，其余三种是静默送给页面）——结果往往正是「跑完了，回来看看」那句话。不想弹就带 `notification: { show: false }`：这一档 `amsg-server` 不发推送、只落收件箱，客户端补拉时拿到（见[选哪个 `show`](#选哪个-show)）。

---

## Usage

### TypeScript / typed JavaScript

```ts
import {
  type AmsgPush,
  type ContentPush,
  type ReasoningPush,
  isContentPush,
} from '@rei-standard/amsg-shared';

function dispatch(push: AmsgPush) {
  switch (push.messageKind) {
    case 'content':
      // push narrowed to ContentPush — push.message is `string`
      console.log(push.message);
      break;
    case 'reasoning':
      // push narrowed to ReasoningPush — push.reasoningContent is `string`
      console.log(push.reasoningContent);
      break;
    case 'tool_request':
      // push.toolCalls is `Array<object>`
      break;
    case 'error':
      console.error(push.code, push.message);
      break;
    case 'result':
      // push.resultKind is `string` — 宿主自己的结果，按它分流
      break;
  }
}
```

### Builders

```js
import {
  buildContentPush,
  buildReasoningPush,
  buildToolRequestPush,
  buildErrorPush,
  buildResultPush,
} from '@rei-standard/amsg-shared';

// One sentence in an N-split burst
const content = buildContentPush({
  messageType: 'instant',
  source: 'instant',
  messageId: `msg_${crypto.randomUUID()}_0`,
  sessionId: 'sess_abc',
  message: 'Hello!',
  contactName: 'Rei',
  messageIndex: 1,
  totalMessages: 2,
});

// Reasoning emitted before the content burst
const reasoning = buildReasoningPush({
  messageType: 'instant',
  source: 'instant',
  messageId: `msg_${crypto.randomUUID()}_reasoning`,
  sessionId: 'sess_abc', // SAME sessionId as the content above
  reasoningContent: 'User greeted me; I should reply warmly.',
});

// Agentic-loop tool request
const toolReq = buildToolRequestPush({
  messageType: 'instant',
  source: 'instant',
  messageId: `msg_${crypto.randomUUID()}_tool`,
  sessionId: 'sess_abc',
  toolCalls: [{ id: 'call_0', type: 'function', function: { name: 'get_weather', arguments: '{}' } }],
});

// Producer-level error
const error = buildErrorPush({
  messageType: 'instant',
  source: 'instant',
  messageId: `msg_${crypto.randomUUID()}_err`,
  sessionId: 'sess_abc',
  code: 'HOOK_THREW',
  message: 'onLLMOutput threw: ...',
  iteration: 2,
});

// 宿主自定义的一条结果（认识以外的字段原样保留）
const result = buildResultPush({
  messageType: 'auto',
  source: 'scheduled',
  messageId: 'msg_task_7@1700000000000_result_0',
  sessionId: 'sess_abc',
  resultKind: 'fire-pack',
  packId: 'pack_42',
  entries: [{ id: 1 }, { id: 2 }],
  notification: { title: '整理好了', body: '点开看看' },
});
```

All five builders check `messageType` against `MESSAGE_TYPE` and `source`
against `PUSH_SOURCE` and throw a plain `Error` (no `code`) on a value outside
the enum, e.g. `[amsg-shared] ContentPush: 'messageType' must be one of
'instant' | 'fixed' | 'prompted' | 'auto'`. A missing field throws
`[amsg-shared] ContentPush: 'messageType' is required`.

### Type guards

```js
import { isContentPush, isReasoningPush, isToolRequestPush, isErrorPush, isResultPush } from '@rei-standard/amsg-shared';

if (isContentPush(push)) {
  // push.message is `string`
}
```

Each guard checks `messageKind` plus the field that kind cannot do without,
so a narrowed value is safe to read right away:

| Guard | Also requires |
|---|---|
| `isContentPush` | `message` is a string |
| `isReasoningPush` | `reasoningContent` is a string |
| `isToolRequestPush` | `toolCalls` is an array |
| `isErrorPush` | `code` and `message` are strings |
| `isResultPush` | `resultKind` is a string |

Common fields (`messageType`, `source`, `messageId`, …) are not checked by the
guards; the builders are where those are enforced.

---

## Constants

```js
import { MESSAGE_KIND, MESSAGE_TYPE, PUSH_SOURCE } from '@rei-standard/amsg-shared';

MESSAGE_KIND.CONTENT;       // 'content'
MESSAGE_KIND.REASONING;     // 'reasoning'
MESSAGE_KIND.TOOL_REQUEST;  // 'tool_request'
MESSAGE_KIND.ERROR;         // 'error'
MESSAGE_KIND.RESULT;        // 'result'

MESSAGE_TYPE.INSTANT;       // 'instant'
MESSAGE_TYPE.FIXED;         // 'fixed'
MESSAGE_TYPE.PROMPTED;      // 'prompted'
MESSAGE_TYPE.AUTO;          // 'auto'

PUSH_SOURCE.INSTANT;        // 'instant'
PUSH_SOURCE.SCHEDULED;      // 'scheduled'
```

---

## Shared building blocks

Besides the push schema, this package is the single source of truth
for helpers that `amsg-instant`, `amsg-server`, and `amsg-sw` used to
each keep a copy of. All are exported from the package root; the
one-liners below are just a map — see the JSDoc on each export for
the full contract.

### Bytes / encoding / crypto

`toUint8` · `concatBytes` · `utf8` · `utf8Decode` · `bytesToBase64` ·
`bytesToBase64Url` · `base64UrlToBytes` · `jsonToBase64Url` ·
`bytesToHex` · `hexToBytes` · `randomBytes` · `randomUUID` · `hmacSha256` ·
`timingSafeEqualBytes` — WebCrypto-friendly byte/encoding helpers for
base64url, hex, UUID v4 generation, HMAC, and constant-time comparison.

`toUint8` / `concatBytes` accept `ArrayBuffer`, `Uint8Array` and any other
`ArrayBufferView` (a `subarray`, a `DataView`, …). A view is read through its
own `byteOffset` / `byteLength`, so only that window of the underlying buffer
is used. Anything else throws `TypeError`.

### LLM call

| Export | What it is |
|---|---|
| `callLlm(...)` | Call an OpenAI-compatible chat-completions endpoint with timeout / abort handling (default `DEFAULT_LLM_TIMEOUT_MS`, injectable `fetch`). |
| `DEFAULT_LLM_TIMEOUT_MS` | Default per-call timeout for `callLlm`: 600 000 ms. |
| `buildLlmRequestBody(...)` | Build the request body for prompt mode or `messages` mode (with optional `llmExtraBody`). |
| `normalizeAiApiUrl(apiUrl)` | Normalize a base URL to its chat-completions endpoint without doubling `/v1`; unrecognized paths pass through unchanged. |
| `validateLlmMessagesShape(...)` | Validate a `messages` array, including assistant `tool_calls` and `role: 'tool'` entries. Accepted roles: `system` / `developer` / `user` / `assistant` / `tool`. Returns `null` when valid, otherwise `{ code, index?, toolCallIndex? }` (it does not throw). |
| `LLM_MESSAGES_ERROR` | Stable error codes emitted by that validation. |
| `redactCredentials(text)` | Redact `Bearer ...`, `sk-...`, and long opaque credential tokens from error strings while keeping model names intact. |

### Web Push

| Export | What it is |
|---|---|
| `sendWebPush({ subscription, payload, vapid, ttl?, fetch?, signal?, timeoutMs? })` | RFC 8291 payload encryption + RFC 8292 VAPID auth + POST to the push service. Resolves `{ statusCode, body, headers }`. |
| `buildVapidJwt(...)` / `verifyVapidJwt(jwt, publicKey, { expectedAudience? })` | Build / verify the ES256 VAPID JWT. |
| `normalizeVapidSubject(...)` | Normalize the VAPID subject (e.g. add the `mailto:` prefix). |

`sendWebPush` options: `ttl` defaults to 60, `timeoutMs` to 30000; `signal`
is merged with the timeout, so either one stops the request. Every failure
throws an `Error` with `code: 'PUSH_SEND_FAILED'`:

| Failure | On the error |
|---|---|
| Push service answered non-2xx | `statusCode` = the HTTP status; the (truncated) response text is in `message` |
| `fetch` itself failed, timed out or was aborted | `cause` = the underlying error; no `statusCode` |

The response body is read up to 16 KiB; anything past that is dropped, both
on success and in the error message.

`verifyVapidJwt` checks the signature, rejects an `exp` in the past, rejects
an `exp` more than 24 h ahead, and compares `aud` to `expectedAudience` when
that option is given. It returns the decoded payload.

### Wire-protocol constants

| Export | What it is |
|---|---|
| `MULTIPART_MESSAGE_KIND` / `MULTIPART_ENCODING` / `MULTIPART_VERSION` / `MULTIPART_FAILURE_REASON` | The generic multipart chunk envelope (`'_multipart'`) produced by `amsg-instant` / `amsg-server` and reassembled by `amsg-sw`, plus the failure reason enum. |
| `DEFAULT_MULTIPART_CHUNK_BYTES` / `DEFAULT_MULTIPART_TTL_MS` / `DEFAULT_MULTIPART_MAX_CHUNKS` / `DEFAULT_MULTIPART_MAX_TOTAL_BYTES` | Multipart chunking and reassembly budget defaults. |
| `buildMultipartPushPayloads(payload, options?)` | Slice a JSON-safe push payload into `_multipart` chunk envelopes. |
| `REI_AMSG_POSTMESSAGE_TYPE` / `REI_SW_EVENT` / `REI_SW_MESSAGE_TYPE` / `REI_AMSG_DELIVER_MESSAGE_TYPE` | The window ⇄ Service Worker `postMessage` protocol strings — import these instead of hard-coding the literals. |

### Agentic-loop contract

| Export | What it is |
|---|---|
| `assertValidDecision(decision, options?)` | Runtime-validate an `onLLMOutput` hook decision (`finish` / `tool-request` / `continue` / `skip-push`); `{ inlineToolCalls: true }` enables the amsg-server flavor. |
| `extractToolCallsFromDecision(...)` | Pull tool calls out of either decision flavor (inline `toolCalls` or tool-request `pushPayloads`). |
| `buildSessionContext(...)` | Build the frozen, credential-free context object handed to agentic hooks (includes `usage` and optional `scratch`). |
| `extractAssistantMessage(...)` | Safely read `choices[0].message` off an LLM response (never throws). |
| `readReasoningContent(llmResponse)` | Read `reasoning_content` off an LLM response (or fall back to `<think>` / `<thinking>` / `<thought>` tags in `message.content`); returns `string \| null`. |
| `stripReasoningTags(...)` | Strip reasoning that leaked into `message.content` so it doesn't ship inside the `ContentPush` burst. |
| `chunkReasoningByUtf8Bytes(text, maxBytes)` | Split reasoning text on safe UTF-8 edges for payload-limited transports. |

### Validation misc

`isValidUrl` · `validateAvatarUrl` · `AVATAR_URL_MAX_LENGTH` — the
avatar-URL soft-strip rule shared by client / instant / server
(standards §6.2).

---

## Runtime

Node `>=20.3.0` (`engines` in `package.json`); the Web Push and LLM helpers
use `AbortSignal.any`. Browsers, Workers and Deno with Web Crypto are fine.

## Invariants

1. **`messageKind` is a literal-type discriminator.** Producers must
   set it via a builder (or to one of the literal values directly).
   Never `string`-typed.
2. **`sessionId` is stable across a single LLM round.** A
   `ReasoningPush` and the `ContentPush`(es) it precedes share the
   same `sessionId`. Agentic-loop multi-iteration runs reuse the
   same `sessionId` across iterations.
3. **Multi-part fields are omitted for singletons.** On `ContentPush`
   and `ReasoningPush` alike, `messageIndex` / `totalMessages` (and
   reasoning's `chunkIndex` / `totalChunks`) only appear on genuine
   multi-part bursts — never as a redundant `1 / 1`.
4. **`metadata` is caller-owned.** Packages must add protocol-level
   data as top-level fields, never inside `metadata`.
5. **`source` is the routing origin.**
   `messageType: 'instant'` pairs with `source: 'instant'`; scheduled
   `messageType`s (`fixed` / `prompted` / `auto`) pair with `source: 'scheduled'`.

See [§6 of `standards/active-messaging-api.md`](../../../standards/active-messaging-api.md)
for the wire-level contract.

---

## License

MIT
