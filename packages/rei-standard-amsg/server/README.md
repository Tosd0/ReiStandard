# @rei-standard/amsg-server

`@rei-standard/amsg-server` 是 ReiStandard 主动消息标准的服务端 SDK：Blob 租户配置、`tenantToken` / `cronToken` 鉴权、标准路由处理器。API 规范见 [API 技术规范](https://github.com/Tosd0/ReiStandard/blob/main/standards/active-messaging-api.md)。

历史变更见各版本 [CHANGELOG](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/server/CHANGELOG.md)。2.2+ 的字段增量（`messages` 数组、`splitPattern`、`avatarUrl` 软清空策略）在规范的 [§6.1](https://github.com/Tosd0/ReiStandard/blob/main/standards/active-messaging-api.md#61-ai-消息字段约束) / [§6.2](https://github.com/Tosd0/ReiStandard/blob/main/standards/active-messaging-api.md#62-avatarurl-软清空策略)。其中 `splitPattern` 是 server 调度任务的持久化配置；`amsg-instant` 0.8.0 起改为 hook 内自定义 split 函数 + `pushPayloads`。

## 安装

```bash
npm install @rei-standard/amsg-server web-push @netlify/blobs

# 数据库驱动二选一
npm install @neondatabase/serverless
# 或
npm install pg
```

## 两条部署线

| | 单用户线（推荐） | 多租户线 |
|---|---|---|
| 入口 | `createSingleUserCloudflareWorker` / `createSingleUserServer` | `createReiServer` |
| 数据库 | D1 | pg / neon |
| 一个部署 | 服务一个用户 | 服务多个租户（Blob 存租户配置 + token 鉴权） |
| 服务端收件箱（`GET /outbox` 补拉） | ✅ | ❌ |
| `client_state` 云端镜像 | ✅ | ❌ |
| 推送订阅、LLM 凭据、定时 / 周期任务 | ✅ | ✅ |

**新接入走单用户线。** 收件箱是这套 SDK 的到达保证：每条 payload 发出去之前先落一行 `message_outbox`，客户端上线 `GET /outbox?since=` 一条不少地补得回来。有了它，到了客户端不会弹通知的 payload（思考过程、工具请求、错误）就不必占用推送通道——这是[哪些 payload 会发推送](#哪些-payload-会发推送)那一节的前提，也是不去赌 iOS 订阅宽限期的唯一办法。

多租户线继续维护，任务、推送、凭据这些照常能用——但它的 pg / neon 适配器还没有 `message_outbox` 和 `client_state`，收件箱相关的端点返回 501，不会弹通知的 payload 也只能照旧推送。

> **TODO**：给 pg / neon 适配器补 `message_outbox` 那组方法（D1 的实现见 `src/server/adapters/d1.js`，建表 SQL 见 `adapters/schema.sqlite.js`）。补上之前，多租户线省不掉那些不会弹通知的推送。

## 快速使用（单用户线）

一个 Cloudflare Worker 装完两个入口：`fetch` 收客户端请求，`scheduled` 跑 cron 投递。

```js
import { createSingleUserCloudflareWorker, createD1Adapter } from '@rei-standard/amsg-server';

export default createSingleUserCloudflareWorker((env) => ({
  db: createD1Adapter(env.DB),
  masterKey: env.MASTER_KEY,
  vapid: {
    email: env.VAPID_EMAIL,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  },
}));
```

建表、绑定、cron 配置和 fire-time hook 的完整走法见 [`examples/cloudflare-single-user`](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/server/examples/cloudflare-single-user/README.md)。

客户端那侧还差一步：**应用启动时拉一次收件箱**。不会弹通知的内容（思考过程、工具请求、错误）只落收件箱、不发推送，不补拉就等于没有——做法见 [`@rei-standard/amsg-client` README 的「上线补一次收件箱」](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/client/README.md#上线补一次收件箱)。

## 快速使用（多租户线）

```js
import { createReiServer } from '@rei-standard/amsg-server';

const rei = await createReiServer({
  vapid: {
    email: process.env.VAPID_EMAIL,
    publicKey: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY,
    privateKey: process.env.VAPID_PRIVATE_KEY
  },
  tenant: {
    blobNamespace: 'rei-tenants',
    kek: process.env.TENANT_CONFIG_KEK,
    tokenSigningKey: process.env.TENANT_TOKEN_SIGNING_KEY,
    initSecret: process.env.INIT_SECRET,
    publicBaseUrl: process.env.PUBLIC_BASE_URL
  }
});

// 映射路由
// POST /api/v1/init-tenant          -> rei.handlers.initTenant.POST
// GET  /api/v1/get-user-key         -> rei.handlers.getUserKey.GET
// POST /api/v1/schedule-message     -> rei.handlers.scheduleMessage.POST
// POST /api/v1/send-notifications   -> rei.handlers.sendNotifications.POST
// PUT  /api/v1/update-message       -> rei.handlers.updateMessage.PUT
// DELETE /api/v1/cancel-message     -> rei.handlers.cancelMessage.DELETE
// GET  /api/v1/messages             -> rei.handlers.messages.GET
// GET  /api/v1/message?id={uuid}    -> rei.handlers.getMessage.GET
// PUT  /api/v1/push-subscription    -> rei.handlers.pushSubscription.PUT
// GET  /api/v1/push-subscription    -> rei.handlers.pushSubscription.GET
// DELETE /api/v1/push-subscription  -> rei.handlers.pushSubscription.DELETE
// PUT  /api/v1/llm-credentials      -> rei.handlers.llmCredentials.PUT
// GET  /api/v1/llm-credentials      -> rei.handlers.llmCredentials.GET
// DELETE /api/v1/llm-credentials    -> rei.handlers.llmCredentials.DELETE
```

## 从 3.x 升级到 4.0

从 3.1.0 升到 4.0.0 有两件事必须处理：给 `scheduled_messages` 补 `lease_token` 列，以及适配 instant 的新响应。其余变化见 [CHANGELOG.md](./CHANGELOG.md) 的 `4.0.0` 条目。

### 先补 `lease_token` 列

`scheduled_messages` 多了一列 `lease_token`，占位 SQL 一律写这列。老库没补列的话每条到期任务都会占位失败、一条不发：tick 汇总里每条都进 `details.failedTasks`、`status: 'claim_failed'`，而前端界面一切正常。

| 部署 | 列怎么补 |
|---|---|
| 多租户（`createReiServer`） | 进程首次拿到租户适配器时自动跑 `initSchema`，不用动手 |
| 单用户 D1 | 升级后重跑一次 `POST /init-tenant`，或宿主调 `worker.ensureSchema(env)` |
| 手工维护表结构 | 照 `examples/cloudflare-single-user/schema.sql` 加列 |

`getSchemaVersion` 在缺列时返回 `ok: false`、`missing` 里有 `column:scheduled_messages.lease_token`，可以用来自检。

### instant 落库即回 `202`

`messageType: 'instant'` 的 `POST /schedule-message` 落库后立刻回 `202`，生成和推送在后台跑，响应里没有 `messagesSent`、`sentAt`、`reasoningError` 这些字段，投递失败也不会回 `500 MESSAGE_SEND_FAILED`。依赖这些的调用方改成看 `202` 和 `dispatch`，结果从推送和 `GET /outbox?since=` 拿，失败用 `GET /message?id=` 查，详见[关于 `messageType: 'instant'`](#关于-messagetype-instant)。

单用户 Worker 想让 instant 落库后马上开跑，要加 Durable Object 起跳器（见[起跳器](#起跳器单用户-cloudflare-worker)）；不加也能用，只是要等下一跳 cron。其他运行时用 `dispatchInstant` 接自己的后台执行者。

### 其他要留意的

- **Node 版本要求 ≥ 20.3.0**：`engines.node` 定为 `>=20.3.0`。
- **推送订阅的 `endpoint` 收紧**：新登记时 `http`、`localhost` / `*.localhost`、IP 字面量一律 `400 INVALID_PUSH_SUBSCRIPTION`。已登记的用户级订阅不重新校验、照常投递。升级前排的任务 payload 里冻结的老订阅走兜底读取时按同一规则判，不合格视为没有，这时用户级存储里也没有的话任务以 `PUSH_SUBSCRIPTION_MISSING` 失败。本地开发用 `http` 推送 mock 的环境要换成 `https` 域名。`fcm:<token>`、`bark:https://…` 这类不带主机名的自定义前缀地址不受这条限制，由宿主注入的推送通道（`webPush`）自己认格式（`file:`、`data:` 等本地取数前缀除外）。
- **`firstSendTime` / `nextSendAt` 只收 ISO 8601 字符串**：`YYYY-MM-DD[THH:mm[:ss[.fff]][Z|±hh:mm]]`（时区可省，`±hhmm` 也认，小数秒最多 9 位；以 `isValidISO8601` 为准）。空格分隔的日期时间、RFC 2822、数字时间戳都不收。
- **过期收场也撤收件箱**：错过触发时刻太久按过期收场（`expired` / `fast_forwarded`）的任务，名下所有还没投递、没 ack 的收件箱行都撤掉，包括之前几次 occurrence 留下的。
- **租户 token 默认不过期**：`/init-tenant` 新签的 `tenantToken` / `cronToken` 不带 `exp`。升级前签发的、带过期时间的 token 不会自动延长，到期前要重签（删租户配置后重新 init，或用 `createTenantToken` 自己签）。

## 从 2.x 升级

从 2.5.3 升级到 3.0.0 的多租户部署（`createReiServer`）和排程客户端需按以下顺序迁移：

1. 先升级部署 `@rei-standard/amsg-server@3.0.0`，在多租户路由里挂载 `rei.handlers.pushSubscription`（必挂），并按需挂载 `rei.handlers.getMessage` 与 `rei.handlers.llmCredentials`。升级前已入库的老任务在投递时若查不到用户级订阅，会自动回退读取老任务 payload 内嵌的订阅。
2. 客户端升级到 `@rei-standard/amsg-client@2.9.0`（建议同步将 `@rei-standard/amsg-sw` 升到 `2.4.0`）。
3. 客户端在 `subscribePush()` 拿到订阅后、以及每次应用启动确认订阅仍有效时，调用 `await client.putPushSubscription(subscription)` 登记用户级订阅。
4. 客户端调用 `client.scheduleMessage()` 和 `client.updateMessage()` 时去掉 `pushSubscription` 字段。

主要破坏性变更与行为变化：

- **推送订阅改为用户级登记**：`POST /schedule-message` 和 `PUT /update-message` 带 `pushSubscription` 字段返回 `400 PUSH_SUBSCRIPTION_NOT_ACCEPTED`；用户未通过 `PUT /push-subscription` 登记过订阅时，`POST /schedule-message` 返回 `409 PUSH_SUBSCRIPTION_MISSING`。
- **包根加密工具函数改为 async**：`deriveUserEncryptionKey`、`decryptPayload`、`encryptForStorage`、`decryptFromStorage` 底层改为 Web Crypto API，全部返回 `Promise`，直接调用处需补 `await`；密文格式不变。
- **自定义数据库适配器接口补充**：通过 `tenant.adapterFactory` 自定义适配器时，需实现 `getPushSubscription` / `upsertPushSubscription` / `deletePushSubscription`（否则返 `501`），以及按需补齐 `claimTask`、`renewTaskLease`、`createTaskSuperseding`、`getTaskStatusInfo`、`getTaskStatusByUuidOnly`、`llm_credentials` 四方法等。内置 `pg` / `neon` 适配器已全部实现。
- **表结构自动补齐与投递语义更新**：每个进程首次拿到租户适配器时会幂等执行建表（`push_subscriptions`、`llm_credentials`）、`scheduled_messages` 补列（`lease_until`、`lease_token`、`retry_after`、`serialize_group`、`last_error`）与建索引（`idx_serialize_group_lease`），数据库账号需有 DDL 权限；错过触发时刻超过 60 分钟的任务不再补发；LLM 上游 `400/401/402/403/404/405/413/422` 与推送服务 `404/410/413` 直接终审不再重试；默认 `messageId` 和 `sessionId` 带 `@<occurrenceMs>` 后缀。

完整的改前/改后代码示例、自定义适配器方法清单及新老版本混用兼容表见 [CHANGELOG.md](./CHANGELOG.md) 的 `3.0.0` 条目。

## 关于 `messageType: 'instant'`

instant 是「建行就触发」的任务：客户端把拼好的提示词交给 `POST /schedule-message`，服务端落库后立刻回 `202`，生成和推送在后台跑，客户端交完就可以断开，进程被杀也不影响这条消息。除了触发时机，它和定时任务走同一条投递链：占位、租约心跳、失败退避、fire-time hook、收件箱都一样，结果同样从推送和 `GET /outbox?since=` 拿。

请求上和定时任务的区别：

- `firstSendTime` 可省略，服务端取当前时刻；传了只校验格式，不要求在未来。
- `recurrenceType` 只能是 `none`，也不能再带 `immediate`。

响应是 `202`，`data` 和定时任务的 `201` 同形状，多一个 `dispatch`：

```json
{ "success": true, "data": { "id": 12, "uuid": "…", "contactName": "Rei", "nextSendAt": "…", "status": "pending", "createdAt": "…", "dispatch": "kicked" } }
```

| `dispatch` | 意思 |
|---|---|
| `kicked` | 起跳器已叫醒，马上开始生成 |
| `not_configured` | 没配起跳器，等下一跳 cron（单用户 Worker 最多一分钟） |
| `kick_failed` | 叫醒失败（服务端日志里有原因），同样等下一跳 cron |

后两种都不算失败：任务已经在库里，cron 会捡走。

`202` 只表示任务已受理，投递成没成不在这个响应里。投递失败时没有推送，也不进收件箱，要知道结果有两个办法：

- 查 `GET /message?id=<uuid>`：

  | 响应 | 意思 |
  |---|---|
  | `200`，`task.lastError` 为空 | 还没跑，或正在跑 |
  | `200`，`task.lastError` 有值 | 上一次没发成，在等重试 |
  | `409 TASK_ALREADY_COMPLETED`，`error.details.status` 是 `failed` | 不会再试了，原因在 `error.details.lastError` |
  | `404 TASK_NOT_FOUND` | 已经发完（一次性任务发完即删） |

- 配 `onFireSettled`，在 `status: 'failed'` 时用 `emitResult` 给客户端送一条结果（见下文 fire-time hook；只有走 LLM 的任务会调这个 hook）。

建任务时 VAPID 或 `webpush` 没配齐会直接回 `500 VAPID_CONFIG_ERROR`，不建行。

### 起跳器：单用户 Cloudflare Worker

`createSingleUserCloudflareWorker` 自带一个起跳器，是一个 Durable Object。在 wrangler 里加 binding 和 migration，入口导出它的类即可：

```toml
[[durable_objects.bindings]]
name = "AMSG_INSTANT_TICK"
class_name = "AmsgInstantTick"

[[migrations]]
tag = "amsg-instant-tick-v1"
new_sqlite_classes = ["AmsgInstantTick"]
```

```js
const worker = createSingleUserCloudflareWorker(buildConfig);
export default worker;
export const AmsgInstantTick = worker.InstantTick; // 名字与 class_name 一致
```

- binding 名默认 `AMSG_INSTANT_TICK`，要换就传工厂的第二个参数 `{ instantTickBinding: '…' }`。env 里没有这个 binding 时 instant 退回 cron。
- 一条任务一个实例（实例名是任务 uuid），叫醒后它设一个立刻到期的 alarm，在 alarm 里调 `worker.runTask(uuid, env)`。alarm 是一次独立的执行，有 15 分钟墙钟预算，几条 instant 同时来各跑各的。
- 和 cron 同时扫到同一条时，两边都要先抢租约，只有一方会发。
- alarm 里出错（配置读不出来、读库失败）会调工厂第二个参数里的 `onError`，然后由 Cloudflare 重试 alarm；重试用完任务仍在库里，cron 接手。
- Durable Object 的 namespace 随 Worker 上传一起创建，不用预先建资源。用 API token 部署时不需要在 Workers Scripts / D1 之外多勾权限。
- 自己包路由的宿主可以用导出的 `kickInstantTick(namespace, uuid)` 叫醒它。
- 建议同时配上代码更新策略（示例 `examples/cloudflare-single-user/wrangler.toml` 里有）：

  ```toml
  [durable_objects.code_update_strategy]
  mode = "deferred"
  max_delay = 900
  ```

  部署新版本后，正在跑的实例默认 300 秒后就被换成新代码，正在跑的 alarm 会被打断再重试。设成 900 秒（alarm 的墙钟上限）能让一次生成在旧代码上跑完。这是尽力而为，Cloudflare 自己的运行时更新仍可能随时重置实例。
- 实例被重置后，alarm 重试会带着上一轮的租约 token 再去占位，所以能直接领回自己那份还没过期的租约接着投递，不用等租约过期后交给 cron。上一轮如果已经把结果写进收件箱，重试只补推送，不重新生成。领不到租约（被 cron 或别的执行者拿着）时会打一行 warn。

### 其他运行时

`createSingleUserServer` / `createReiServer` 的 config 认 `dispatchInstant({ uuid, userId, tenantId, run })`：instant 落库后调一次。`run()` 跑这一条任务，库和密钥已经绑好（多租户线上就是这个租户的），返回值和 `runTask` 一样。宿主在回调里把 `run` 交给一个不挂在请求上的执行者。常驻的 Node 进程可以直接在进程里调：

```js
createSingleUserServer({
  // …
  dispatchInstant: ({ uuid, run }) => {
    // 不要 return / await run()：服务端会等这个回调返回才回 202
    run().catch((error) => console.error(`instant ${uuid} 出错`, error));
  },
});
```

回调抛错只记日志，响应里报 `kick_failed`；不配就等下一次 cron（多租户线是下一次 `/send-notifications`）。单用户 Worker 的 config 里配了 `dispatchInstant` 的，以它为准，不再用内置起跳器。

### 为什么用 Durable Object 的 alarm

| 做法 | 在 instant 场景下的问题 |
|---|---|
| 在请求里同步跑完再响应 | 客户端得挂着连接等生成；Cloudflare 上客户端一断开，请求里没做完的活会被取消 |
| `ctx.waitUntil` | 响应结束后最多再撑 30 秒，带推理、带工具循环的生成跑不完 |
| Cloudflare Queues | 消费者要等一整批处理完才会扩容，一条在生成时后来的那条得排队；部署还要多勾 Queues 权限并预先建好队列 |
| Durable Object alarm（采用） | 每条任务一个实例，各自 15 分钟墙钟，互不排队；不用额外权限 |

代价是计费方式：Durable Object 按活跃时长计费，等 LLM 回话的时间也算。免费档每天 13,000 GB-s，按每个实例 128MB 折算约 104,000 秒，平均每条生成 1 分钟的话一天约 1,700 条、2 分钟约 860 条。用超之后叫醒会失败，任务退回 cron，最多晚一分钟，不会丢。付费档每月含 400,000 GB-s。只有 instant 走起跳器，定时任务走 cron，不占这份额度。实际用量可以在 Cloudflare 面板 Durable Objects 的 Metrics 里看。

### 和 `@rei-standard/amsg-instant` 的区别

[@rei-standard/amsg-instant](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/instant/README.md) 是无数据库的另一条路：纯 SSE 流 + Web Push backup，处理挂在响应连接上，客户端一断开就只剩平台给的那点宽限期把活干完（Deno Deploy 实测 ≈20-30s）；它也没有服务端收件箱，push 漏了的内容补不回来。这个包现在是维护态，新接入不从它起步。

## AI 接口 `apiUrl` 约束

当 `messageType` 为 `prompted` / `auto`，或 `instant` 使用 AI 配置时：

- `apiUrl` 是聊天端点 URL（例如：`https://api.openai.com/v1/chat/completions`），必须能 `new URL(...)` 解析。
- SDK 对 OpenAI 风格路径做**幂等**补全（去首尾空白、去尾部多余 `/` 后）：

  | 输入 | 输出 |
  |---|---|
  | `https://api.openai.com`（裸域名） | `https://api.openai.com/v1/chat/completions` |
  | `https://api.openai.com/v1`（版本段结尾） | `https://api.openai.com/v1/chat/completions`（不重复加 `/v1`） |
  | `https://api.openai.com/v1/chat/completions` | 原样返回 |
  | `https://api.anthropic.com/v1/messages`（其他自定义路径） | 原样返回，不猜 |

- 规则幂等，传完整 URL 不会被改坏；代理路径很特殊时直接传完整 `…/chat/completions` 绕开补全。
- `maxTokens` 为可选字段：传了就映射为 `max_tokens`；不传则不指定（由上游模型默认策略决定）。

如果上游返回 `405 Method Not Allowed`，通常表示 `apiUrl` 指向了基础域名而非聊天端点，请优先检查配置值。

## 提示词字段（`completePrompt` vs `messages`，2.2.0+）

AI 配置消息的提示词可以用两种形态之一，**互斥二选一**：

- `completePrompt: string` —— 简单场景：内部包成单条 `{role:'user', content}` 后发给 LLM。
- `messages: Array<{ role: 'system'|'user'|'assistant'|'tool', content: string | unknown[] }>` —— 多轮 / 带 system role：**原样**转发给 LLM，不做任何 role 注入或重排。和上游主聊天路径调用 LLM 的 body 字节级一致。

两个字段同时给 → `400 INVALID_PARAMETERS`；都不给且没 `userMessage`（仅 instant 类型允许 fallback）也是 400。`messages` 数组必须非空，role 必须是上面四种之一。

可选 `temperature?: number` 透传给 LLM：`completePrompt` 路径未传时默认 0.8（保持旧行为）；`messages` 路径未传时**不发**，让上游主路径自己决定。

## 自定义分句正则 `splitPattern`（server 2.3.0+）

`processSingleMessage` 默认按 `/([。！？!?]+)/` 把 LLM 返回的整段文本切成多条推送（每条间隔 1.5s）。`splitPattern` 让调用方覆盖这个正则：

- `splitPattern: string` —— 单个正则 source（不带 flags）。例：`"([\\n]+)"` 按换行切。
- `splitPattern: string[]` —— **级联**应用：第一个正则切完，每段再用第二个切。例：`["(\\n\\n+)", "([。！？!?]+)"]` 先按段落、再按句号。
- 不传 / `null` / `[]` → 走默认正则，行为字节级与 2.2.x 一致；老库存任务（无此字段）零迁移。

**约定**：

- 传**正则 source**，不要带两边的 `/.../` 也不要带尾部 flag（`/foo/i` 会被当字面量斜杠 + 字面量 `i` 匹配）。需要大小写不敏感请用 `[Aa]` 这种字符类替代。
- 想让分隔符回贴到前一段（与默认行为一致），把分隔符包进 `(...)` 捕获组。库不会自动包——传 `"\\n+"` 而不是 `"(\\n+)"` 会得到首尾相连、分隔符丢失的奇怪结果。
- 数组语义是级联，不是"任一匹配就切"。后者请自己用 `|` 合一条正则。
- 限制：每项 ≤ 200 字符，数组 ≤ 10 项；非法或无法 `new RegExp(...)` 通过 → `400 INVALID_PARAMETERS`（schedule）/ `400 INVALID_UPDATE_DATA`（update）。
- `update-message` 显式传 `splitPattern: null` 可重置回默认；不传则保留原值。

## 一条 Web Push 能塞多少

推送服务（FCM / APNs / Mozilla autopush）限的是**加密后** body 的 4096 字节，超了当场 413 拒收，用户什么也收不到。明文额度要把 aes128gcm 的固定开销减掉——header 86（salt 16 + record size 4 + keyid 长度 1 + 应用服务器公钥 65）+ 填充分隔符 1 + GCM auth tag 16 = 103 字节——所以**一条 push 的 payload 上限是 3993 字节**，按 UTF-8 字节算，不是字符数。

`sendWebPush` 会在发出去之前挡下超限的 payload，抛出 `err.code === 'PUSH_PAYLOAD_TOO_LARGE'` 的错误，消息里带实际字节数和上限。

组 payload 之前想自己做预算，用导出的常量和工具函数，别写死魔法数字：

```js
import { MAX_PUSH_PAYLOAD_BYTES, measurePushPayload } from '@rei-standard/amsg-server';

const { bytes, remainingBytes, withinLimit } = measurePushPayload(JSON.stringify(push));
// remainingBytes = 还能再塞多少字节（已超限时为负）
```

### 信封预留：fire-time hook 组 payload 时要多留一截

hook 把 `pushPayloads` 交还给库之后，库还会往每条 push 上补一批「这是谁、第几条、什么时候」的字段：

```
messageId / sessionId / timestamp / messageIndex / totalMessages
taskId / taskUuid / recurrenceType / occurrenceMs
```

也就是说 hook 手里量到的不是最终 payload。这批字段占的字节由导出的 `PUSH_ENVELOPE_RESERVED_BYTES`（384 字节，含 JSON 的引号逗号，按 uuid ≤ 64 字符算）兜住；`measurePushPayload` 传 `{ reserveEnvelope: true }` 就是「库补完字段之后还装得下」的口径：

```js
import { measurePushPayload, PUSH_ENVELOPE_RESERVED_BYTES } from '@rei-standard/amsg-server';

const { remainingBytes } = measurePushPayload(
  JSON.stringify({ ...basePush, message: '' }),
  { reserveEnvelope: true }
);
const message = body.length <= remainingBytes ? body : body.slice(0, remainingBytes);
```

用比 64 字符更长的 uuid（`scheduleTask` 允许传任意字符串）就自己再多留一点。

### 哪些 payload 会发推送

一条 payload 出门有两条腿：**落进 `message_outbox`**（到达的保证，客户端上线 `GET /outbox?since=` 补拉）和**发一条 Web Push**（及时性，当场叫人回来看）。收件箱那条腿每条 payload 都走，推送这条腿只留给「到了客户端会弹通知」的那些。

| payload | 落收件箱 | 发推送 |
| --- | --- | --- |
| `content` / `result` | ✅ | ✅ |
| `reasoning` / `tool_request` / `error` | ✅ | ❌ |
| 任意 kind + `notification: { show: false }` | ✅ | ❌ |
| 任意 kind + `notification: { show: 'always' \| 'when-hidden' }` | ✅ | ✅ |

为什么这么分：订阅是按 `userVisibleOnly: true` 建的，每条 push 都欠用户一次可见反馈。`reasoning` / `tool_request` / `error` 在 Service Worker 那边是静默送给页面的，推过去不会有任何可见反馈，却要跟浏览器赊一次账——Firefox 对这类 push 有配额、超了退掉订阅，iOS 给新订阅几天宽限期、过后一条就吊销订阅，而且掉订阅是静默发生的，服务端只看得到后续推送返回 410。而这些内容在收件箱里一个字不少，客户端上线补拉就行（完整取舍见 `@rei-standard/amsg-sw` README 的「不展示通知的代价」一节）。

**想让某一条照样弹**，给它带上 `notification: { show: 'always' }`——判定读的是与 Service Worker 同一份规则（`@rei-standard/amsg-shared` 的 `notificationIntent`），宿主说了要弹，发送端就当它值得占用推送通道。逐条控制，不需要在服务端配开关。嫌打扰就配 `tag` 折叠加 `silent`，而不是不弹——只在用户看着页面时想安静的写 `silent: 'when-visible'`，静不静音由 Service Worker 收到时现算（发送端定不了这件事，它不知道用户此刻在不在前台）。`show: 'when-hidden'` 也照推（它到底弹不弹只有 Service Worker 当场知道），但那是给老部署留的兼容档，新代码在「一定弹」和「压根不推」里挑一个。

跳过推送的那条不标 `delivered_at`，行留在收件箱里等客户端补收；这正是能跳过的前提。

**前提是这个部署有收件箱。** 内置适配器里只有 D1 实现了 `message_outbox`（见[两条部署线](#两条部署线)）。落不进收件箱时——适配器没实现，或者这一批落行失败——推送是这条内容唯一的腿，所有 payload 照旧全推，包括不会弹通知的那些。宁可跟浏览器违约一次，也不能让内容凭空消失。

agentic 链路的 `onAfterSend` / `onFireSettled` 回执里，`sentCount` 是这批走完了几段，`pushedCount` 是其中真的占用了推送通道的有几条。`sentCount === total` 照旧表示整批都到位了。

### 装不下就切片：`multipart`

思考过程（reasoning）常常一条 push 装不下。真要把它推出去时（宿主给它配了 `notification.show`，或者这个部署没有收件箱），服务端会把它切成分片逐条发，Service Worker 收齐后还原成原样再走正常派发。切多大一片、最多切几片、收齐前能等多久，都是接收端说了算——所以给 `installReiSW` 传了什么，就把同一份原样传给服务端：

```js
const multipart = { maxChunkBytes: 1800, maxChunks: 128, maxTotalBytes: 256_000, ttlMs: 60_000 };

installReiSW({ multipart });                                    // 页面
createReiServer({ tenant: { … }, multipart });                  // 多租户
createSingleUserServer({ db, masterKey, multipart });           // 单用户
createSingleUserCloudflareWorker((env) => ({ …, multipart }));  // CF Worker（cron 与 runTask 都认）
```

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `maxChunkBytes` | `1800` | 每片装多少字节原文 |
| `maxChunks` | `128` | 一条消息最多切几片，超了就不发 |
| `maxTotalBytes` | `256000` | 整条消息的原文上限，超了就不发 |
| `ttlMs` | `60000` | 接收端收到第一片之后，等齐剩下分片能等多久 |

不配 = 两边都用默认值。发送节奏也按 `ttlMs` 排：片数多时自动收紧每片之间的间隔，保证整批分片在这个窗口内发完；收紧到下限还装不下就一片都不发。

`maxChunkBytes` 只用来**收窄**，有上限：每片原文经 base64url 膨胀 4/3、再套上分片信封后，必须仍装得进单条 push 的明文上限（约 3993 字节），换算下来原文一片最多约 2800 字节。配超了服务端在投递时抛 `MULTIPART_CHUNK_BYTES_TOO_LARGE` 的配置错误（错误信息带当前配置下允许的最大值），不会切出一批推送服务收不了的分片。

两边对不上的下场值得记一下：页面把 `maxChunks` 收窄到 32、服务端还按 128 切的话，分片到了接收端会被逐片拒收；节奏排得比窗口长的话，迟到的分片会被当过期丢掉。两种都是「页面上这条思考过程直接没有」，而服务端那边每一片都发成功、看不出任何异常。

### 思考过程没送到时的可见性

> 这一节说的是**推送真的发出去过、但发挂了**的情况。有收件箱的部署上思考过程只落行、不推送（见[哪些 payload 会发推送](#哪些-payload-会发推送)），那条路上内容没丢，也就不会有下面这些信号。

思考过程是正文之外的附赠内容：它没发出去不影响正文，任务照样算成功。这件事有两处看得见——

- tick 汇总（`runTask` 的 `summary` 也是）多一个 `details.reasoningSkippedTasks`：`[{ taskId, reason }]`。这些任务同时计在 `successCount` 里。
- 服务端日志各打一行：一行说原因，一行说是哪条任务。

刻意不写进 `last_error`：那一列说的是「上一次没发出去的原因」，一条正文已经送达的消息挂着它，客户端会当成这次投递失败了。

## 推送订阅（用户级）

推送订阅一个用户存一份，任务行不携带它，到点投递时现读。用户清了站点数据、重装了 PWA、或者推送服务轮换了 endpoint 之后，覆盖这一份就够了——所有已排的任务，包括角色在 fire 里给自己排的、客户端根本不知道存在的那些，下次触发读到的都是新订阅。

| 端点 | 语义 |
|---|---|
| `PUT /push-subscription` | 登记 / 覆盖。body =（加密后的）`{ subscription, updatedAt? }`，`subscription.endpoint` 必须是不带用户名密码的 `https` URL，`http`、`localhost` / `*.localhost`、IP 字面量都不收（内网域名不另外拦），否则 `400 INVALID_PUSH_SUBSCRIPTION`。`fcm:<token>`、`bark:https://…` 这类不带主机名的自定义前缀地址不受这条限制，由宿主注入的推送通道（`webPush`）自己认格式（`file:`、`data:` 等本地取数前缀除外） |
| `GET /push-subscription` | `{ exists, updatedAt, endpoint }`。不含订阅的密钥部分——判断「登记过没有、是不是我手里这一个」用 `endpoint` 就够 |
| `DELETE /push-subscription` | 删掉（设置页的「停止接收推送」） |

客户端侧对应 `client.putPushSubscription(subscription)` / `getPushSubscription()` / `deletePushSubscription()`。什么时候调 PUT：`subscribePush()` 拿到订阅之后一次，之后每次应用启动确认订阅仍然有效时再一次（幂等覆盖）。

配套的约束：

- `POST /schedule-message` 在这个用户还没登记订阅时返回 `409 PUSH_SUBSCRIPTION_MISSING`——建了也永远发不出去，早点说清楚比让它烂在库里强。
- `POST /schedule-message` 和 `PUT /update-message` 都不收 `pushSubscription` 字段（带了返回 `400 PUSH_SUBSCRIPTION_NOT_ACCEPTED`）：静默丢弃会让人以为「这条任务用的是我传的这个订阅」。
- 投递时读不到订阅（没登记 / 被删了）→ 任务按投递失败处理，原因记进 payload 的 `lastError`，`GET /messages` 上看得见。
- 数据库侧是 `push_subscriptions` 表（`user_id` 主键，`subscription` 密文，`updated_at` epoch 毫秒）。内置的 D1 / pg / neon 适配器都实现了，`initSchema()` 会建表。自定义适配器要补 `getPushSubscription` / `upsertPushSubscription` / `deletePushSubscription` 三个方法，缺任何一个这几个端点返回 501。

装不下的内容（长文、附件详情）建议走旁路：正文存进 `client_state`，push 里只带一个引用键，客户端上线后用 `GET /client-state` 取回。单用户 Worker 的 fire-time hook 用 `ctx.writeState()` 写，见 [`examples/cloudflare-single-user/README.md`](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/server/examples/cloudflare-single-user/README.md)。

## LLM 凭据（用户级）与 credRefs

LLM API 凭据（`apiUrl` / `apiKey` / `primaryModel`）有两种给法：

- **内联**：随排程请求带三件套，冻结进任务行（一直以来的方式，继续支持）。
- **引用**：凭据先用 `PUT /llm-credentials` 集中登记，排程 payload 里只带
  `credRefs: { chat: '<credId>' }`。到点投递时按 credId 现读——换 Key 覆盖对应
  行就够了，所有引用它的任务（包括角色在 fire 里给自己排的、客户端根本不知道
  存在的那些）下次触发用的都是新凭据。

| 端点 | 语义 |
|---|---|
| `PUT /llm-credentials` | 批量登记 / 覆盖。body =（加密后的）`{ credentials: [{ credId, value: { apiUrl, apiKey, primaryModel } }] }`，一批 ≤100 条，单用户 ≤500 行 |
| `GET /llm-credentials` | 对账清单 `{ credentials: [{ credId, updatedAt }] }`。**凭据本体永远不回传** |
| `DELETE /llm-credentials` | 删除。body =（加密后的）`{ credIds: [...] }` / `{ all: true }` / `{ credIdPrefix: 'char:<charId>/' }`，**三选一**，混着传返回 400（其中 `credIdPrefix` 仅 D1 适配器支持，pg / neon 返回 501） |

客户端侧对应 `client.putLlmCredentials(credentials)` / `listLlmCredentials()` / `deleteLlmCredentials(opts)`。

`credId` 是客户端起名的**不透明字符串**（1–128 字符、不含控制字符），服务端不
解释语义。约定：`char:<charId>/<purpose>`（角色级）、`global/<purpose>`（全
局）。`credRefs` 的 purpose 键里只有 `chat` 由服务端消费（fire 时的主 LLM 调
用）；其余 purpose（如情绪评估的副 API）归宿主 hook 侧，fire hook 的 ctx 上有
`resolveLlmCredential(credId)` 可按需取用（每次返回新对象；拿到就用，别挂到
ctx / metadata / push 上）。

配套的规则：

- 排程 / 更新时对 `credRefs` 里的**全部** credId 做存在性检查，缺的返回
  `409 CREDENTIAL_NOT_FOUND` 并点名（先登记再排程）。
- `credRefs.chat` 与内联三件套在同一个请求里不能都传（`400`）：chat 凭据只能
  有一个来源。
- fire 时的解析顺序：`credRefs.chat` → 查表；行没了 → 退回任务里的内联三件套
  （如有）；都没有 → 本轮失败，`lastError` 记 `CREDENTIAL_MISSING`，走常规重
  试——补传凭据后下一轮自愈。
- hook 的 `ctx.scheduleTask()` 自排任务时按 **`credRefs.chat`** 分支：父任务带
  chat 引用 → 复制整份引用、不复制凭据本体，换 Key 自动作用于整条自排链；父任
  务只带非 chat 引用（如仅 emotion）→ 引用与内联三件套**都**复制（引用归 hook
  用途，聊天凭据在内联那份里）；存量内联任务照旧复制三件套。
- `prompted` / `auto` 任务 fire 时既无 `credRefs.chat` 也无内联三件套 → 按
  `CREDENTIAL_MISSING` 失败进常规重试（不会被静默判成「不需要 LLM」）。
  `instant` 保持「无凭据 = 纯推送 `userMessage`」的路由语义。
- 任务投影（`GET /messages` / hook 的 `ctx.task`）带 `credRefs`（只是名字，不
  是机密），客户端对账用；凭据本体照旧被白名单挡在外面。
- 数据库侧是 `llm_credentials` 表（`(user_id, cred_id)` 主键，`encrypted_value`
  密文，时间戳 ISO8601 文本）。内置的 D1 / pg / neon 适配器都实现了，
  `initSchema()` 会建表。自定义适配器要补 `upsertLlmCredentials` /
  `getLlmCredentials` / `listLlmCredentials` / `deleteLlmCredentials` 四个方法，
  缺任何一个这几个端点返回 501、带 `credRefs` 的排程也会被拒。
- 特性探测：`GET /capabilities` 的 `features` 含 `'llm-credentials'`。

## 读一条任务：列表 vs 单条

| 端点 | 给什么 |
|---|---|
| `GET /messages` | 任务列表。每条只带 `charId` / `clientTaskId` 两个 `metadata` 子字段 |
| `GET /message?id=<uuid>` | 单条任务。同样的形状，外加**完整的 `metadata`** |

什么时候需要单条：`PUT /update-message` 对 `metadata` 是**整体替换**（不深合并），所以「只改 metadata 里的一个键」必须先把完整的那份读回来，改完再整份传上去；只传一部分会把宿主存在里面的其余键（任务指令、锚点时间戳、过期策略之类）一起冲掉。列表不带整份 metadata，是因为一页最多 100 条，每条都驮着它会把响应撑得很大，而列表要的只是「有哪些任务」。

`GET /message` 只读得到还没发出去的任务；已完成 / 已失败的返回 `409 TASK_ALREADY_COMPLETED`，不存在返回 `404 TASK_NOT_FOUND`（与 `PUT /update-message` 同一口径）。响应和列表一样是加密的，客户端侧对应 `client.getMessage(uuid)`。

只想看任务的状态、时间，不打算改 `metadata` 时，加 `includeMetadata=false`（或 `0`）：`task` 里没有 `metadata` 这个键，形状与列表里的一条相同。不带这个参数、或者值是别的，都照常返回整份 `metadata`。`GET /capabilities` 的 features 里有 `get-message-without-metadata`。

`GET /messages` 的 `status` 参数只认 `all` / `pending` / `sent` / `failed`（不传按 `all`），别的值返回 `400 INVALID_PARAMETERS`；`limit` 默认 20、最多 100（超过按 100 截），`offset` 默认 0，小于 1 的 `limit`、负的 `offset` 或非数字同样 `400 INVALID_PARAMETERS`。列表按 `next_send_at` 升序、同一时刻再按 `id` 升序排，翻页时同一触发时刻的几条不会在两页之间重复或漏掉。

## 更新任务时能改哪些字段

`PUT /update-message` 的可写字段：`contactName` / `avatarUrl` / `userMessage` / `completePrompt` / `messages` / `nextSendAt` / `recurrenceType` / `tzId` / `metadata` / `messageSubtype` / `maxTokens` / `temperature` / `splitPattern` / `llmExtraBody`、凭据三件套 `apiUrl` / `apiKey` / `primaryModel`，以及凭据引用 `credRefs`。

- `contactName` 必须是非空字符串（口径与排程时一致），空串 / `null` / 非字符串一律 `400`。用户给角色改了名之后，之前排的任务推送出来的通知标题（「来自 <contactName>」）靠它跟着改。
- `nextSendAt` 必须是 ISO 8601 字符串，而且在未来；不满足返回 `400 INVALID_UPDATE_DATA`（`details.invalidFields` 为 `['nextSendAt']`）。改了排期后，任务 payload 里的 `firstSendTime` 跟着写成同一个值。排程时 `POST /schedule-message` 的 `firstSendTime` 是同一条规则，不满足返回 `400 INVALID_TIMESTAMP`（`immediate: true` 时 `firstSendTime` 可省，传了只查格式、不要求在未来）。「ISO 8601」按 `YYYY-MM-DD[THH:mm[:ss[.fff]][Z|±hh:mm]]` 这个形状判，时区可省。
- `metadata` 是整体替换，不深合并——只改一个子字段的读-改-写流程见上一节。它只认普通对象：`null` 按「不改」，数组、字符串等返回 `400 INVALID_UPDATE_DATA`（`POST /schedule-message` 同一规则，返回 `400 INVALID_PARAMETERS`）。
- `taskInput` 只在创建或替换任务时设置。更新请求带这个字段（包括 `null`）返回 `400 INVALID_UPDATE_DATA`，`details.invalidFields` 为 `['taskInput']`；整份请求被拒，同传的其他字段也不会修改。
- `avatarUrl` 显式传 `null` 是「不改」而不是「清空」（§6.2 的软清空策略要求非法头像被摘掉时保留旧头像，「摘掉」和「传了个 null」在这一层是同一件事）。
- 凭据三件套传 `null` 同样只是忽略：清掉任何一个，任务到点就发不出去。
- 凭据三件套只对**没存 `credRefs.chat`** 的任务是「凭据刷新」入口。任务已经通过 `credRefs.chat` 引用凭据的话，触发时以凭据表那行为准、内联只是表行缺失的兜底，改内联不会生效——这种组合返回 `409 TASK_USES_CRED_REFS`，换 Key 走 `PUT /llm-credentials` 覆盖对应凭据，或在请求里改用 `credRefs` 指向新凭据。
- `credRefs` 是整体替换（语义同 `metadata`），同样做存在性检查；与内联三件套在同一个请求里混着传返回 `400`。给存量内联任务补 `credRefs` 时不动已存的三件套——那份留作 fire 时表行缺失的兜底。
- `pushSubscription` 不收（`400 PUSH_SUBSCRIPTION_NOT_ACCEPTED`），它是用户级的一份，走 `PUT /push-subscription`。
- `userMessage` 给了就必须是字符串（口径与排程时一致）：它到点要过正则切分，别的类型收进来只会在投递时炸。
- `messageSubtype` / `llmExtraBody` 显式传 `null` 是「改回默认」（分别是投递时的 `'chat'` 和「不透传额外参数」），不会被当成「不改」吞掉。
- 响应里的 `updatedFields` 只列真正落进这次更新的字段。请求里带了但没被应用的键——这个接口不接受的、拼错的、传了 `null` 走「不改」语义的——不会出现在里面。

## 取消 / 顶替时，没发出去的那几段也会撤掉

适配器实现了 outbox 那组方法（内置 D1 有）时，每条 push 在发出去之前会先落一行 `message_outbox`，客户端离线或推送服务抽风时靠 `GET /outbox` 补收。这就带来一个收尾问题：一条任务投递到一半失败过的话，没发出去的那几段还留在 outbox 里等补收，光删任务行它们不会跟着走。

所以 `DELETE /cancel-message` 和 `POST /schedule-message` 的 `supersedesUuid` 顶替，都会顺手把该任务名下还没发出去的行撤掉。已经推到设备上的分段不动——取消的意思是「别再发后面的」，不是「把用户已经收到的从收件箱里抹掉」，那几条留着让客户端照常 ack。

错过触发时刻超过 `staleAfterMs` 而按过期收场的任务（见下面的 `onStaleSkip`）同样撤掉名下还没投递、没 ack 的行，之前几次 occurrence 留下的也算：这次本来就不发了，留着只会被客户端补收回去。

投递中途发现租约不在自己手里时，撤不撤由 `runScheduledTick` 收尾时决定：先读一次任务行，行已经不在（取消 / 顶替）才按任务撤掉未投递的行；行还在说明租约过期后被别的 tick 接手了，那些行归接手者管，这边一行不动。直接调 `processSingleMessage`、不经 `runScheduledTick` 的宿主要自己做这一步。

清理是 best-effort：适配器没实现 outbox、或者清理本身出错，都不影响取消 / 顶替的成功返回（任务行已经删掉了）。

## 推送自带任务身份

每条从任务行发出去的 push（冻结 prompt 路径和 fire-time hook 路径都算）顶层带这四个字段：

| 字段 | 是什么 |
|---|---|
| `taskId` | 任务行 id |
| `taskUuid` | 任务 uuid（排程方选的那个） |
| `recurrenceType` | `none` / `daily` / `weekly` —— 这条任务还会不会再来 |
| `occurrenceMs` | 本次触发的名义时刻，epoch 毫秒 |

客户端据此认领任务：角色在 fire 里给自己排的任务，客户端从没见过它，靠这四个字段就能把它记进面板、让用户取消得掉。放在顶层而不是 `metadata` 里——`metadata` 是调用方自己的地盘，库不往里写。

hook 在 `pushPayloads` 里自己写了这几个字段的话会被库覆盖：它们描述的是任务行的事实，不是内容。

## Fire 时刻 hooks

配上 `hooks: { onBeforeFire, onLLMOutput, executeToolCalls }` 之后，AI 类任务的 prompt 不再是排程那一刻冻结的文本，而是 cron 触发时现场组装，工具也在服务端就地跑完，全程不需要客户端在线。完整用法见 [`examples/cloudflare-single-user/README.md`](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/server/examples/cloudflare-single-user/README.md) 的「Fire 时刻 hooks」。

`onBeforeFire` 的返回值决定这次触发怎么走：

| 返回值 | 这次触发怎么走 |
|---|---|
| 消息数组，或 `{ messages, maxToolIterations?, totalTimeoutMs?, tools?, toolChoice?, allowedToolNames? }` | 用这份 prompt 生成 |
| `{ skip: true }` | 这次不发，按零推送的成功收场：一次性任务删掉、循环任务推进到下一次 |
| `{ defer: { afterMs } }` | 现在不合适，`afterMs` 毫秒后再来问。见下面[推迟这次触发](#推迟这次触发defer) |
| `null` | 交还给排程时冻结的 prompt |
| 抛错 | 按投递失败处理：占一次重试、写 `last_error`、2 / 4 / 6 分钟退避 |

三个 hook 拿到的 ctx 上都有这几个口子：

| ctx 上的口子 | 干什么 |
|---|---|
| `readState(ns, { key }?)` / `readState(ns, { keys })` / `writeState(ns, entries)` | 读写 `client_state`，按 key 读取时只返回零至一条完整值；`keys` 一次读多个 key（≤ 200 个），只返回存在的那些 |
| `storeAttachment(value, options?)` | 保存本次触发的附件，返回可放进结果里的完整引用 |
| `listTasks(options?)` | 分页读取当前用户名下的实际任务，默认带 metadata |
| `emitResult(payload)` | 给客户端送一条**不是聊天内容**的结果（落收件箱 + 推送） |
| `scheduleTask(options)` | 给同一个用户再建一条定时任务 |
| `cancelTask(uuid)` | 取消同一个用户名下另一条待发任务（不能取消当前正在 fire 的任务），并撤掉它尚未投递的收件箱分段，返回 `{ cancelled }` |
| `renewTask(uuid, nextSendAt)` | 把同一个用户名下另一条待发任务改到新的触发时刻（至少比现在晚 60 秒），返回 `{ renewed: true, uuid, nextSendAt, task }` 或 `{ renewed: false, reason: 'not_found' \| 'in_flight' }` |
| `resolveLlmCredential(credId)` | 按 `credId` 现读一份已登记的 LLM 凭据（供非 chat 用途的副 API 使用），不存在或不支持时返回 `null` |
| `signal` / `isCancelled()` / `throwIfCancelled()` | 任务在执行期被取消或顶替时的协作取消信号，详见[取消正在执行的生成与工具](#取消正在执行的生成与工具) |
| `scratch` | 本次 fire 的便签对象，三个 hook 加上发送后的 `onAfterSend` / `onFireSettled` 共享同一个引用，fire 结束即丢弃 |

`onLLMOutput` / `executeToolCalls` 的 ctx 上另外带着任务身份：

| 字段 | 是什么 |
|---|---|
| `taskId` | 任务行 id |
| `taskUuid` | 任务 uuid（排程方选的那个） |
| `occurrenceMs` | 本次触发的名义时刻，epoch 毫秒 |

`sessionId` 是给日志和去重用的不透明字符串，格式随版本变，别拆它拿上面这些值。

### 任务输入与按 key 读取状态

排程时要固定下来的一份输入放在 `taskInput`：`POST /schedule-message` 接受对象或 `null`，与任务一起加密保存；`onBeforeFire` 通过 `ctx.task.taskInput` 读取。内置适配器在创建、原子替换任务时一起保存输入，替换请求被拒不会改掉旧任务的输入。任务列表和单条查询都不返回 `taskInput`，也不返回凭据本体。

`taskInput` 不能经 `PUT /update-message` 修改；输入有变化时创建替换任务。整份序列化任务（包括输入）共用 `MAX_TASK_PAYLOAD_BYTES` 上限，目前为 995,871 字节，HTTP 超限返回 `400 TASK_PAYLOAD_TOO_LARGE`。凭据用 `credRefs` 引用，别复制进输入里；这样换 Key 后已排任务仍能读到最新凭据。需要在触发时读取的动态配置继续用 `readState`。

输入太大时，可以先写到宿主自己的 `client_state` 命名空间，每份输入使用独立且不再改写的 key，在 `taskInput` 中只保存引用：

```js
async onBeforeFire(ctx) {
  const { namespace, key } = ctx.task.taskInput;
  const [entry] = await ctx.readState(namespace, { key });
  if (!entry) throw new Error('任务输入不存在');
  return buildMessages(JSON.parse(entry.value));
}
```

宿主负责校验引用、控制输入是否可修改，以及设置所有者和保留时间。`readState(ns, { key })` 返回零至一条已解密、已拼好分块的记录；`readState(ns)` 读取整个命名空间。D1 按索引选根行，只读取它的分块范围。旧自定义适配器忽略选择参数时仍会过滤返回结果，但底层可能读取整个命名空间；实现 `getClientState(userId, namespace, { key?, keyPrefix?, keys?, keyPrefixes? })` 才能获得同样的读取范围。

要读十几二十个 key 时用 `readState(ns, { keys })`，别逐个 `{ key }` 地读：逐个读每个 key 要查两次库，Cloudflare 免费套餐每次 Worker 调用最多 50 次 D1 查询，很快就撞上限。`keys` 不管多少个都只查两次（根行一次、分块切片一次，没有分块值时只查一次）；不存在或分块不齐的 key 不出现在结果里。`key` 和 `keys` 不能同时传。`GET /capabilities` 的 features 里有 `read-state-keys`。

自定义加密受理路由可从包根或 `@rei-standard/amsg-server/cloudflare` 导入 `deriveUserEncryptionKey`、`decryptPayload`、`encryptPayload`。Cloudflare 子路径使用 Web Crypto，不需要导入私有文件或 Node 依赖。

### 工具执行名单

`onBeforeFire` 返回对象中的 `allowedToolNames` 控制本次 fire 允许执行哪些工具，与发给模型的 `tools` / `toolChoice` 分开设置：

| 值 | 执行规则 |
|---|---|
| 不传 | 有效调用按宿主 hook 的原有约定执行 |
| `[]` | 不执行任何工具 |
| 非空字符串数组 | 只执行名单里的名称 |

`onLLMOutput` 返回的原生调用和文本协议调用都要经过这道检查，再交给 `executeToolCalls`。被挡住的调用收到 `error.code: 'TOOL_NOT_ALLOWED'` 的工具结果，模型可以据此继续下一轮。混入 `null`、缺少有效函数名的条目收到 `INVALID_TOOL_CALL`，不会交给执行器；缺少 id 的调用会补一个避开现有 id 的标识，assistant 声明和工具结果共用这个标识。

宿主仍需安全解析文本协议，并在直接调用的业务操作里做自己的权限判断。分类器应覆盖模型声明的全部原生调用；想拒绝其中一项时要返回对应调用让库处理，不能只把它从列表删掉而留下无人应答的 assistant 声明。

### `ctx.listTasks(options)`

`onBeforeFire`、`onLLMOutput` 和 `executeToolCalls` 都能分页读取当前用户的任务：

```js
const page = await ctx.listTasks({
  status: 'pending',       // pending / sent / failed / all
  limit: 100,              // 1–100
  offset: 0,
  includeMetadata: true,
});
// { tasks, pagination: { total, limit, offset, hasMore } }
```

示例中的值都是默认值。结果沿用 HTTP 任务接口的安全字段，默认额外带完整 `metadata`，不包含凭据本体或 `taskInput`。用户边界由库限制，角色等应用归属由宿主按 metadata 筛选。

`pending` 包括到期未结算、已占位和正在执行的任务，也可能包含当前 fire 的这一条。一次性任务成功完成后会从列表消失。计算名额或判断某条任务不存在前，应翻完所有页；每页读取的是当时的数据库状态，翻页期间有并发修改时需要再次对账。

`scheduleTask` 和 `renewTask` 的成功回执带 `task`，描述已接受的变更。重复 UUID 的创建回执也带可读到的原任务。这些回执不作为持久日志保存；宿主可用 `emitResult` 送回客户端，漏收时用任务列表对账，不能把读取了一份新上下文当成客户端已认领任务的确认。

### 本次触发的附件

长文或结果详情可以保存成附件。推送和 outbox 照样带通知要显示的文字（或摘要），附件只放打开应用后才需要的完整内容：

```js
const ref = await ctx.storeAttachment(JSON.stringify(result), {
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  owner: { type: 'character', id: characterId },
  kind: 'attachment',
  ownerGeneration,
});
// { version: 1, namespace, key, taskUuid, occurrenceMs, expiresAt }
```

`storeAttachment` 接受已序列化的字符串，每次在 `amsg:attachments` 下生成新 key，保存的内容绑定任务和触发时刻。重试可能留下另一份附件，但不会覆盖先前结果引用的内容。把完整 `ref` 和要显示的文字一起放进推送或结果载荷，客户端用 `client.getAttachment(ref)` 取回原文。应用被关掉时，SW 只显示推送里带着的文字，不会去读附件，所以只带引用的推送弹不出有内容的通知。附件读取不删除也不确认消费，其他设备、补收和推送重试可以继续使用同一引用。

附件归属于角色等应用实体时应显式传 `owner`、`ownerGeneration` 和 `kind`（默认 `'attachment'`）。这些字段进入加密的云端资源元数据和附件内容，普通的所有者清理可以找到它们。原任务的所有者及代次护栏仍生效，不能跨所有者写入，也不能恢复已停用的所有者。

内置适配器中只有 D1 支持附件；pg / neon 调用时抛 `DeploymentConfigError`，code 为 `ATTACHMENT_STORAGE_UNSUPPORTED`。自定义适配器需实现 `client_state` 读写，回执支持情况见客户端 README 的同步队列说明。包支持附件不等于当前部署的适配器支持。

引用的 `ttlMs` 默认且最长为 30 天，可以设得更短；过期、缺失或内容与引用不匹配时，客户端返回 `null`，读库或网络错误仍抛出。物理清理由运行中的 scheduled tick 和适配器的 `cleanupClientState` 执行，默认清掉 30 天前的附件根行及分块。宿主的 `clientStateTtl['amsg:attachments']` 优先：配 7 天会提前移除尚未逻辑过期的附件，配 60 天只延后物理删除，不延长引用的有效期。保留时间应覆盖宿主需要的补收窗口。

附件仍受状态单值及分块限制，默认 5 MiB 的单值上限计算的是包含引用、所有者等字段的整份序列化附件。`onFireSettled` 也提供 `storeAttachment`；与该钩子的 `writeState` 一样，任务取消后仍可保存收尾记录，所有者停用和代次护栏不会因此绕过。

### 特性探测

`GET /capabilities` 的 `features` 包含以下标记：

| 标记 | 可识别的接口能力 |
|---|---|
| `task-input` | 任务输入与创建／替换绑定 |
| `client-state-key` | 按 key 读取状态 |
| `agentic-list-tasks` | fire hook 分页列任务 |
| `agentic-tool-allowlist` | 工具执行名单 |
| `attachments` | 附件写入及引用读取协议 |

这些标记描述代码能力，不反映部署配置；尤其 `attachments` 不保证当前数据库适配器支持存储。客户端启用功能前先探测标记，别按包版本猜测；更新浏览器 SDK 不会自动更新已部署的 Worker。

### 推迟这次触发（defer）

任务到点了，但宿主这会儿不方便生成——比如同一段对话里正有另一轮回复在生成，想等它结束再说。`onBeforeFire` 返回 `{ defer: { afterMs } }`：

```js
async onBeforeFire(ctx) {
  if (await isConversationBusy(ctx)) return { defer: { afterMs: 30_000 } };
  return buildMessages(ctx);
}
```

这一次不调 LLM、不推送，也不调 `onLLMOutput` / `onAfterSend`。任务行上只有两处变化：`retry_after` 写成现在 + `afterMs`，租约放掉。到点之后 cron 把它重新捞起来，从 `onBeforeFire` 再走一遍，那时可以继续推迟。

跟抛错重试的区别：

| | 抛错 | `{ defer }` |
|---|---|---|
| `retry_count` | 加一，用完就终审 | 不变 |
| `last_error` | 写上这次的原因 | 不写，也不清已有的 |
| 多久之后再来 | 固定 2 / 4 / 6 分钟 | 宿主给的 `afterMs` |
| `onFireSettled` 的 `status` | `failed` | `deferred`，带 `retryAfter` |

两边相同的是 `next_send_at` 都不动（带 `reschedule` 的一次性任务除外，见下）：它一直是这次触发的名义时刻，`ctx.task.nextSendAt`、`occurrenceMs`、推送的 `messageId` 在推迟前后都是同一套。循环任务被推迟时不会推进到下一次。

几条规矩：

- `afterMs` 必须是有限正数，最大 24 小时（导出为 `MAX_DEFER_AFTER_MS`）。不合法的值按 hook 契约违约处理（`AGENTIC_BAD_BEFORE_FIRE`，一跳终审）。没有下限，但 cron 一分钟一跳，实际是「到点之后的第一跳」才会再问；用 `runTask` 自己触发的话，到点之前调它会得到 `retry_pending`。
- 推迟不会让任务永远挂着。名义时刻过去超过 `staleAfterMs`（默认 60 分钟）的任务照常按过期处理：一次性任务标 `failed`、循环任务快进到下一次，并调 `onStaleSkip`。某次推迟的唤醒时刻已经越过这条线时，库不再等那一轮，当场按过期收场——这时宿主会先收到 `status: 'deferred'` 的 `onFireSettled`，紧接着收到 `onStaleSkip`。
- 发送时刻事先定不下来的一次性任务（比如「用户走开 5 分钟后提醒」，走开的时刻要到点才知道），返回 `{ defer: { afterMs, reschedule: true } }`。这时不写 `retry_after`，而是把 `next_send_at` 改成唤醒时刻，相当于把这次触发重新排到那个时刻：过期线从新时刻算起，推多少次都不会因为离最初的时刻太远而作废；`ctx.task.nextSendAt`、`occurrenceMs` 和推送的 `messageId` 也跟着换成新时刻。循环任务不认 `reschedule`（名义时刻是整串排期的基准），照普通推迟处理。`GET /capabilities` 的 features 里有 `before-fire-defer-reschedule`。
- 每次被重新问到都是一次新的 fire：`scratch` 是新的，`onFireSettled` 各调各的。
- 只有定时投递（`runScheduledTick`、单用户 Worker 的 `scheduled()`、`runTask`）支持推迟，并且适配器要实现 `claimTask`（任务表有 `retry_after` 列，内置适配器都有）。没实现 `claimTask` 的自定义适配器返回 `{ defer }` 会得到 `AGENTIC_DEFER_UNSUPPORTED`，按[部署配错了算可重试](#部署配错了算可重试)处理。
- 内容已经落进收件箱、只是推送没发完的重试不调 `onBeforeFire`（见[生成成功之后推送失败：只补推送](#生成成功之后推送失败只补推送)），那一跳也就不会被推迟。
- 配了 `serializeBy` 时，被推迟的任务不占着分组：同组里排在它后面的任务可以先跑。

tick 汇总的 `details.deferredTasks`（`{ taskId, retryAfter }`）列出这一跳被推迟的任务，它们不计入 `successCount` / `failedCount`。`GET /capabilities` 的 features 里有 `before-fire-defer`。

### config 级 hook

这三个挂在 worker 工厂 config 的顶层（不在 `hooks` 里）：

| hook | 什么时候调 | 调用签名 / 载荷 |
|---|---|---|
| `onAfterSend(info)` | fire 的 pushPayloads 逐段发完，或中途发挂 | `{ task, sentCount, pushedCount, total, error, usage, usageTotal, llmCalls, outboxed, scratch, readState, writeState, emitResult }` |
| `onFireSettled(info)` | 一次 fire 收尾——只要 `onBeforeFire` 被调用过，什么结局都调一次 | `{ task, status, skipReason, retryAfter, willRetry, failureStage, sentCount, pushedCount, total, iterations, error, metadata, usage, usageTotal, llmCalls, outboxed, scratch, readState, writeState, emitResult, storeAttachment, signal, isCancelled, throwIfCancelled }` |
| `onStaleSkip(task, info)` | 任务错过触发时刻超过 60 分钟、这一次（或这几次）不再补发 | 第一个参数为任务行 `task`，第二个参数 `info` 为 `{ reason, action, metadata, recurrenceType, occurrenceMs, skippedCount, skippedOccurrences, skippedTruncated, nextSendAt, readState, writeState, emitResult }` |

三个 hook 都自带 `readState` / `writeState` / `emitResult`，作用于当前用户，语义与 fire 级那套一致。`onStaleSkip` 尤其需要：服务停摆恢复后的第一跳里可能一次 fire 都没跑过，而那正是它要留痕迹的时候。

`onAfterSend` 的 `scratch` 与本次 fire 的 `onBeforeFire` / `onLLMOutput` 是同一个引用——「这次生成了哪几段正文」之类的上下文直接从这里读，不用自建按任务分格的登记表。全部成功时 `error` 为 `null`；第 k 段失败时 `sentCount = k`、`error` 带原始错误，且在错误往上抛之前调用完。

`sentCount` 与 `pushedCount` 数的是两件事：`sentCount` 是这批走完了几段（只落收件箱、没占推送通道的那些也算走完），`pushedCount` 是其中真的发了 Web Push 的有几条。判整批跑完没有看 `sentCount === total`。

`onFireSettled` 是「这次 fire 结束了」这一个信号，`status` 说明结局：

| status | 什么时候 |
|---|---|
| `sent` | pushPayloads 全部发完（`sentCount === total`） |
| `skipped` | 这次不发。`skipReason` 区分是 `onBeforeFire` 直接 `{ skip: true }`（`'before-fire'`）还是模型跑完后判定不发（`'skip-push'`） |
| `deferred` | `onBeforeFire` 返回了 `{ defer: { afterMs } }`：这次没生成也没发，任务还在。`retryAfter`（ISO 时刻）之后会从 `onBeforeFire` 重新走一遍；这个字段在其余结局都是 `null` |
| `failed` | 链路抛错，`error` 带原始错误。发到第 k 段挂了也是这个：`sentCount = k`、`total` 是原本要发的段数 |
| `cancelled` | 任务在投递期间被取消或顶替，见[取消正在执行的任务](#取消正在执行的生成与工具) |
| `not-handled` | `onBeforeFire` 返回 `null`，这条任务交还给排程时冻结的 prompt 老链路。那条链路不归 fire hook 管，它后面发没发出去不体现在这里 |

**用量记账**看这三个字段，两个 hook 都带，`onFireSettled` 的每种结局（发完、跳过、失败）都带——失败也花了钱：

| 字段 | 是什么 |
|---|---|
| `usage` | 最后一轮 LLM 响应的 `usage` 原样（没跑到 LLM → `null`） |
| `usageTotal` | 本次 fire 所有 LLM 轮次加起来，形状固定 `{ prompt_tokens, completion_tokens, total_tokens }`。各家 usage 形状不齐时尽量相加：没有 `prompt_tokens` / `completion_tokens` 就认 `input_tokens` / `output_tokens`，某一轮没报 `total_tokens` 就拿那一轮的 prompt + completion 补上；一项所有轮次都没报过就是 `null`，所有轮次都没报 usage（或没跑到 LLM）时整个是 `null` |
| `llmCalls` | 本次 fire 实际发出的 LLM 请求数，失败的那一次也算；没跑到 LLM → `0` |

`status: 'not-handled'`（交还给冻结 prompt 老链路）时 `llmCalls` 是 `0`：老链路那一次生成发生在收尾之后，不归 fire hook 管。

`outboxed` 说的是 finish 的这一批有没有整批落进收件箱（没走到 finish → `false`）。`true` 时客户端补收一定拿得到全部 `total` 段；推送没发完的那部分，库在任务重试时**只补推送、不重新生成**，补推那一跳也不再调任何 hook（包括这两个）。所以 `status: 'failed'` 而 `outboxed: true` 的意思是「内容已经生成并落定，只是推送没发完」，而不是「这条消息没了」。详见[投递失败怎么重试](#投递失败怎么重试)。

`error.permanent === true` 表示这次失败一跳终审、不会再重试（hook 抛的 `NonRetryableError`、LLM 上游明确拒了这次请求、没落进收件箱的批次推到一半失败）。反过来不成立：推送服务回 404 / 410 / 413、订阅没登记这几种也是一跳终审，但判定在投递侧，错误对象上不带 `permanent`。

跟 `onAfterSend` 的分工：`onAfterSend` 只走「有 push 要发」这条路，所以 hook 判断这次不用说话、或者链路中途抛错时它不会被调到——「开始时占点什么、结束时放掉」的写法要挂 `onFireSettled`（fire 里已经用 `ctx.scheduleTask` 建出来的任务，不记账就成了只活在数据库里的幽灵任务；fire 开头拿的锁，没有可靠释放点就只能等 TTL）。正常发完时两个都会调，`onAfterSend` 在前。`scratch` 是同一个引用。没配 hooks 的部署、以及不需要 LLM 的固定文本任务不走 fire 这条路径，两个都不会调。

`onStaleSkip` 的 `action` 分两种：

- `expired` —— 一次性任务，这一次永远不会补发了，行已标 `failed`。
- `fast_forwarded` —— 循环任务，攒下的这几次都跳过，排期已快进到 `nextSendAt`，行仍是 `pending`，下一次照常触发。

`skippedCount` 是一共跳过几次（含名义那一次），`skippedOccurrences` 是被跳过的名义时刻列表（epoch 毫秒）；超过 32 次时只给首末两个并把 `skippedTruncated` 置 `true`。两种 action 都会把原因写进 payload 的 `lastError`，`GET /messages` 上看得见。

两个 hook 都是 best-effort：自身抛错只记日志，不影响主流程。

### `ctx.scheduleTask(options)`

角色在这次 fire 里给自己排一条后续任务：「这条发完，一个半小时后我再接着说一句」。建出来的是一条正常的任务行，到点由 cron 触发，用户全程离线也不影响。

```js
const result = await ctx.scheduleTask({
  firstSendTime: new Date(Date.now() + 90 * 60_000).toISOString(), // 必填，ISO 字符串
  messageType: 'auto',            // 可选，默认继承当前任务
  recurrenceType: 'none',         // 可选，默认 none
  tzId: 'Asia/Tokyo',             // 可选，默认继承当前任务；循环推进按这个时区的墙钟走
  metadata: { beat: 'followup' }, // 可选，整体替换当前任务的 metadata（不深合并）
  taskInput: { followup: 'one' }, // 可选，子任务自己的输入；不传就是 null
  uuid: `fire-${ctx.taskId}-${ctx.occurrenceMs}`, // 可选，默认随机
});
// → { created: true, id, uuid, nextSendAt, task }
//   或 { created: false, reason: 'duplicate', uuid, task }
```

新建成功与重复 UUID 两种回执都带 `task`，字段形状一致，包含完整 `metadata` 和凭据引用 `credRefs`，不含凭据本体或 `taskInput`。重复时返回数据库里当前的任务；行读不回来（例如已不再 pending）时为 `null`。`created` 与 `reason` 仍用于判断本次是否新建，不能只看 `task` 是否有值。

凭据和投递配置（`apiUrl` / `apiKey` / `primaryModel` / `maxTokens` / `temperature` / `splitPattern`）以及 `contactName` / `avatarUrl` / `messageSubtype` / `userMessage` / `tzId` 从当前任务继承，宿主只说「什么时候、说什么方向」——hook 全程看不到凭据。推送订阅是用户级的一份，任务不携带、也不用继承。`completePrompt` / `messages` 不继承（都置 `null`）：hook 每次现场重组 prompt，把排程时冻结的旧 prompt 带过去，新任务万一走回冻结 prompt 老链路就会静默发出一条谁也没打算发的文案。

护栏：

| 护栏 | 阈值 / 规则 | 不满足时 | 为什么 |
|---|---|---|---|
| `firstSendTime` | 必填、能解析成合法时间、至少比现在晚 **60 秒** | `RangeError` | cron 一分钟一跳，排在 60 秒内等于让下一跳立刻捡走，容易变成自己触发自己的紧密循环 |
| `messageType` | 只收 `auto` / `prompted` / `fixed` | `TypeError` | `instant` 的语义是「建行的那一刻就投递」，那条路径归 `POST /schedule-message` 管；从 fire 里造这么一行，投递时机反而说不清 |
| `messageType: 'fixed'` | 必须有 `userMessage`（自己传或继承到） | `TypeError` | 固定文本任务没有正文，就是一条永远发空的任务 |
| 单次 fire 的建任务条数 | 默认 **2 条**，factory 配置 `maxScheduledTasksPerFire` 可调（`0` = 不许自排） | `RangeError` | 模型自排后续本质上是条能无限延伸的链，没有上限就没人按停止键 |
| `uuid` 撞车 | 不当错误处理 | 返回 `{ created: false, reason: 'duplicate', uuid, task }` | fire 失败会整条重跑，宿主传一个由「任务 id + 触发时刻」推出来的确定性 uuid 就天然幂等 |
| `tzId` | 可用的 IANA 时区 id，或 `null` | `TypeError` | 认不出来的时区会让循环推进悄悄退回 UTC，用户设的钟点从此对不上 |
| 任务内容大小 | 与 `POST /schedule-message` 同一道闸门 | 抛 `RangeError`（`code: 'TASK_PAYLOAD_TOO_LARGE'`） | 往 `metadata` 里塞一坨大对象会顶穿存储的单行上限，不拦的话到落库那步才炸，报错看不出所以然 |
| 数据库适配器没有 `createTask` | — | 抛 `DeploymentConfigError`（`code: 'AGENTIC_SCHEDULE_UNSUPPORTED'`） | 静默成功会让宿主以为后续那条排上了，其实谁也不会触发它 |

`taskInput` 只使用子任务显式传入的对象，不传或传 `null` 时为 `null`，不会继承父任务的输入。

`recurrenceType` 沿用排程接口那套 `none` / `daily` / `weekly`，别的值抛 `TypeError`。参数不合法的调用不占建任务额度；uuid 撞车占（那条任务其实已经建出来了）。

### `ctx.emitResult(payload)`

聊天正文之外的产出——整理好的一份数据、一条账目、后台生成的产物——用它送给客户端。

```js
const { messageId, pushed } = await ctx.emitResult({
  resultKind: 'fire-pack',              // 必填：这类结果的名字，客户端按它分流
  packId: 'pack_42',                    // 以下随便加，形状由你定
  entries: [{ id: 1 }, { id: 2 }],
  notification: { title: '整理好了', body: '点开看看' },  // 可选，见下
});
```

一条结果走两条路，缺一不可：

| 路 | 负责什么 |
|---|---|
| 落进 `message_outbox` | **到达**。客户端下次 `GET /outbox?since=` 一定拿得到——推送没送到、内容超过一条推送 4KB 的上限，都不会让它丢 |
| 发一条 Web Push | **及时**。跑完当场弹一下叫人回来看，而不是等客户端下次上线 |

客户端因此不必为每种结果各写一套轮询：补收机制已经在那儿了，结果跟聊天消息从同一个口子回来，靠 `messageKind === 'result'` 分开，再按 `resultKind` 分流。

**通知**默认弹（结果与聊天正文同待遇，其余 push 类型是静默送给页面）。标题正文在 `notification` 里自定义，字段与 SW 那套一致（`title` / `body` / `icon` / `tag` / …）；不想弹就 `notification: { show: false }`。

> 带 `show: false` 的结果不发推送、只落收件箱（见[哪些 payload 会发推送](#哪些-payload-会发推送)）：订阅按 `userVisibleOnly: true` 建，收到 push 却不弹通知，Firefox 按配额退订，iOS 在订阅的宽限期过后直接吊销（完整取舍见 `@rei-standard/amsg-sw` README 的「不展示通知的代价」一节）。结果这条本来就有收件箱兜底，客户端上线补拉拿得到。

**返回值**里 `pushed` 是「这次推送有没有真的发出去」。两种情况会是 `false`：带 `notification: { show: false }` 的结果按策略压根不推（见[哪些 payload 会发推送](#哪些-payload-会发推送)），以及推了但没送出去（订阅失效、推送服务抽风、payload 超过 4KB）。两种都不算失败，行还在收件箱里等补收，`emitResult` 也不会因此抛错。

**落行失败会抛**：收件箱是到达的保证，静默丢掉正是这个能力要修的病。适配器没有 `message_outbox`（自定义适配器）时同样抛，`code` 是 `OUTBOX_UNSUPPORTED`。

**取消**与聊天分段同待遇：结果行上带 `task_uuid`，`DELETE /message` 取消、`supersedesUuid` 顶替时，这条任务名下**还没送到**的结果一起撤掉；已经推到设备上的留着让客户端照常 ack（推出去的撤不回来）。

**重试**：`messageId` 缺省值掺了任务 id 与本次名义触发时刻，同一次触发重跑时第 n 条结果拿到的还是同一个 id，收件箱靠 `(user_id, message_id)` 唯一约束天然去重，不会补出第二条。想自己控制就在 payload 里传 `messageId`。

`GET /capabilities` 的 features 里有 `emit-result`。

### hook 契约违约算确定性失败

宿主 hook 返回了库不认的东西（`onBeforeFire` 的返回形状、`{ defer }` 里不合法的 `afterMs`、`onLLMOutput` 的决策标签），或者建后续任务时 `createTask` 没把行交回来——这些错误带 `permanent: true` 和一个稳定的 `code`（`AGENTIC_BAD_BEFORE_FIRE` / `AGENTIC_BAD_DECISION` / `AGENTIC_SCHEDULE_FAILED` / `TASK_PAYLOAD_TOO_LARGE`），投递侧据此跳过退避阶梯：一次性任务直接标 `failed`，循环任务作废本次 occurrence。重试也是同一个结果，而每重试一轮都要把 `onBeforeFire` 和一整轮 LLM 重跑一遍。

分界线是「谁写错了」：契约由宿主代码定死，重掷一次还是同一个形状；而模型这一轮掷出了什么则是每轮都可能不同的。所以「tool-request 决策里没有能解析的 `toolCalls`」（`AGENTIC_EMPTY_TOOL_REQUEST`）和「轮数用尽也没等到 `finish` / `skip-push`」（`AGENTIC_LOOP_EXCEEDED`）带 `code` 但不带 `permanent`，留在退避阶梯上——隔两分钟重掷一次多半就正常收尾了，判终态的话一次性任务第一次掷歪就永久 `failed`，行离开 `pending` 之后连 `PUT /update-message` 都救不回来（回 409）。

### 部署配错了算可重试

部署缺了必要的能力——没配 `onLLMOutput` / `executeToolCalls`，或者自定义适配器没有 `createTask` / `deleteTaskByUuid` / `getTaskByUuid` / `upsertClientState`——抛的是 `DeploymentConfigError`：带同样的 `code`（`AGENTIC_CONFIG_ERROR` / `AGENTIC_SCHEDULE_UNSUPPORTED` / `AGENTIC_CANCEL_UNSUPPORTED` / `AGENTIC_RENEW_UNSUPPORTED` / `AGENTIC_STATE_WRITE_UNSUPPORTED`），但**不带** `permanent`，走的是普通的退避阶梯。

因为坏的不是这条任务，是这个部署：同一个坏部署下每条到点的任务都会撞同一个错，判终态等于把那段时间里每一条一次性任务都永久标 `failed`，配置改好重新部署也捞不回来（行已不在 `pending`，`PUT /update-message` 回 409）。留在阶梯上的话，配置一修好，下一跳就正常发出去。VAPID 配错回的 400 / 401 / 403 是同一个道理，见下面的推送失败分级。

`AGENTIC_TOTAL_TIMEOUT`（整条 fire 链超出 `totalTimeoutMs`）也走退避重试：这一轮慢不代表下一轮也慢。`totalTimeoutMs` 默认 240000（`DEFAULT_TOTAL_TIMEOUT_MS`），在 `createSingleUserServer` / 单用户 Worker 的 config 里设，`onBeforeFire` 的返回值可以按次覆盖；`onBeforeFire`、`onLLMOutput`、`executeToolCalls` 三个 hook 都受它约束。预算用完时宿主拿到的 `ctx.signal` 会中止，任务按可重试失败收场，`last_error.errorCode` 是 `AGENTIC_TOTAL_TIMEOUT`。工具内部的 `fetch` 要带上 `ctx.signal`，不然超时之后工具还会自己跑完。

`GET /capabilities` 的 features 里有 `agentic-schedule-task`，前端可以据此判断部署的 worker 认不认这条链路。

## 导出（新增）

- `validateLlmMessagesArray(messages)` — 同步预校验 messages 数组，返回 `string | null`（错误信息 / 通过）。形状规则统一在 `@rei-standard/amsg-shared` 的 `validateLlmMessagesShape`，和 `@rei-standard/amsg-instant` 共用同一实现（含 agentic 会话：assistant 带 `tool_calls` 时 content 可空、`role:'tool'` 要求 `tool_call_id`）。
- `validateSplitPattern(value)` — 同步预校验 splitPattern（string / string[] / null），返回 `string | null`。
- `MAX_PUSH_PAYLOAD_BYTES` — 一条 push 的明文上限，3993 字节。
- `PUSH_ENVELOPE_RESERVED_BYTES` — 库在 hook 交还 payload 之后还要补的那批字段占的字节上界，384。
- `WEB_PUSH_MAX_BODY_BYTES` / `WEB_PUSH_ENCRYPTION_OVERHEAD_BYTES` — 推送服务的密文 body 上限（4096）与 aes128gcm 固定开销（103），上面那个数就是两者相减。
- `measurePushPayload(payload, options?)` — 量一段 payload 的字节数与剩余额度，返回 `{ bytes, maxBytes, remainingBytes, withinLimit, envelopeReservedBytes }`。

其中 push 容量相关的常量和 `measurePushPayload` 在包根和 `@rei-standard/amsg-server/cloudflare` 两个入口都有；`validateLlmMessagesArray` 和 `validateSplitPattern` 在包根导出。

## 一体化初始化流程

1. 管理员配置环境变量（VAPID + tenant secrets）
2. 租户调用 `POST /api/v1/init-tenant` 提交自己的 `databaseUrl`
3. 服务端自动完成：建表 + 生成 masterKey + 写入 Blob + 返回 `tenantToken`/`cronToken`
4. 前端使用 `tenantToken`，cron 使用 `cronToken`

`/init-tenant` 返回的两个 token 不带过期时间，长期有效；要吊销就删掉该租户的 Blob 配置，token 随之失效。自己用 `createTenantToken(payload, secret, { expiresInSeconds })` 签的 token 才有过期时间，`verifyTenantToken` 两种都认。同一个 `tenantId` 并发初始化时先写进 Blob 的一方成功，后到的返回 `409 TENANT_ALREADY_INITIALIZED`，已生成的 masterKey 不会被覆盖（这一步靠 `@netlify/blobs` 的条件写，需要 `^10.7.13`；自定义 Blob store 的 `set` 不支持 `onlyIfNew` 的话只剩「先查后写」这一道）。

## 端点鉴权

- `get-user-key`、`schedule-message`、`update-message`、`cancel-message`、`messages`、`message`、`push-subscription`、`llm-credentials`
  - `Authorization: Bearer <tenantToken>`
- `send-notifications`
  - `Authorization: Bearer <cronToken>` 或 `?token=<cronToken>`

## 请求体可以压缩（`Content-Encoding: gzip`）

带 `Content-Encoding: gzip` 的请求体在读出来的那一步自动解压，单用户 Worker 上每个带 body 的端点都认（`POST /schedule-message`、`PUT /client-state`、`PUT /llm-credentials`……）。客户端把大 body 压了再传能省下几倍传输量，两边都不用改端点。

```js
await fetch(`${baseUrl}/client-state`, {
  method: 'PUT',
  headers: { ...encryptionHeaders, 'Content-Encoding': 'gzip' },
  body: await gzip(JSON.stringify(encryptedEnvelope)),
});
```

几条边界：

| 情况 | 结果 |
|---|---|
| 没有这个头 | 原样读，行为与以前一字不差 |
| 说是 gzip、字节却是明文 | 按明文处理。有些边缘网关会替你解开请求体却留着这个头，照着头再解一次只会解出乱码 |
| `br` / `deflate` 之类 | `415 UNSUPPORTED_CONTENT_ENCODING`，不猜着解 |
| 解压后超过上限 | `413 REQUEST_BODY_TOO_LARGE`。默认 32MB，config 的 `maxRequestBodyBytes` 可调 |
| 声明了 gzip 但数据是坏的 | `400 INVALID_CONTENT_ENCODING` |

上限只管压缩这条路：几百 KB 的压缩数据能展开成几个 GB，不设上限等于把内存交给调用方决定。不压缩的请求体不受它约束。

自己包路由的宿主用 `readRequestBody(request, { maxBytes })` 代替 `await request.text()` 就能得到同样的行为，`GET /capabilities` 的 features 里有 `gzip-request-body`。

## 加密信封里的明文可以压缩

加密后的数据几乎压不动，在 HTTP 层压缩信封只能抵掉 base64 多出来的那部分。想真正省流量，要先压缩明文再加密。信封的三个字段（`iv` / `authTag` / `encryptedData`）不变：解密之后看头两个字节，是 `1f 8b` 就按 gzip 解压，不是就当 JSON 文本读。

- **请求方向**：每个收加密 body 的端点都认压缩信封，不用任何额外的头。解压后的上限同样是 32MB（单用户 Worker / server 和 `createReiServer` 的 config 都认 `maxRequestBodyBytes`），超了回 `413 REQUEST_BODY_TOO_LARGE`；gzip 数据是坏的回 `400 DECRYPTION_FAILED`。
- **响应方向**：请求头 `X-Response-Encrypted` 的值里带上 `gzip`（`true, gzip`），加密响应才会压缩；不带就和以前一样。明文不到 1KB、或者压完没变小的，照样不压。明文超过 `maxResponseGzipBytes` 的也不压，见下。

压缩响应要花 CPU，体积越大花得越多（1 MiB 的 JSON 要几十毫秒），而 Cloudflare 免费套餐这类平台对每次请求的 CPU 时间有限额。所以内置端点只压明文在 `maxResponseGzipBytes` 以内的响应，默认 256KB，更大的照旧不压：

```js
createSingleUserCloudflareWorker((env) => ({
  // …
  maxResponseGzipBytes: 1024 * 1024, // CPU 宽裕时调大；0 = 内置端点一律不压响应
}));
```

`createSingleUserServer`、`createReiServer` 的 config 也认这个字段。解压请求便宜得多，不受它影响。仓库里的 `packages/rei-standard-amsg/server/scripts/bench-envelope.mjs` 可以在自己的机器上量各种体积的耗时。

两层压缩可以叠着用：信封里压明文，外面再用 `Content-Encoding: gzip` 抵掉 base64 的膨胀。

自己包路由的宿主用包里的 `decryptPayload` / `encryptPayload` 就行：

```js
import { decryptPayload, encryptPayload, acceptsGzipEnvelope } from '@rei-standard/amsg-server/cloudflare';

const payload = await decryptPayload(envelope, userKey, { maxBytes: 8 * 1024 * 1024 }); // 自动解压，超限抛 code: 'REQUEST_BODY_TOO_LARGE'
const reply = await encryptPayload(data, userKey, { gzip: acceptsGzipEnvelope(request.headers) });
```

`encryptPayload` 默认同样只压 256KB 以内的明文（导出常量 `DEFAULT_MAX_RESPONSE_GZIP_BYTES`），要压更大的传 `gzipMaxBytes`。

`GET /capabilities` 的 features 里有 `envelope-gzip`。没有这一项的服务端读不了压缩信封（回 `400`），发之前先探测。

## `client_state` 的过期清理（`clientStateTtl`）

普通 `client_state` 命名空间默认不过期；附件命名空间 `amsg:attachments` 默认按 30 天清理，宿主可用同名配置覆盖。

但「大内容旁路」那类用法写的是一次性内容——一条 push 塞不下的正文先写进状态、push 里只带一个引用键，客户端取走之后没人再回来删它。给这类命名空间配上天数，cron 每跳顺手清一次：

```js
clientStateTtl: {
  fire_pack: 7,        // fire_pack 下超过 7 天没更新的条目自动清掉
  scratch_pad: 1,
}
```

- 普通命名空间逐个配置，未配置的不清理；附件命名空间使用默认 30 天，宿主同名配置优先。
- 判据是行本来就有的 `updated_at` 列，不加列——升级后老库不用改表结构，也就没有「表没跟上、cron 静默挂在缺的那一列上」这一说。
- 大值分块存储的切片行跟着根行一起走，不留读不出来的垃圾行。
- 天数不是正数的条目会被跳过并告警一次；清理本身失败只记日志，不影响这一跳的投递。

一个坑说在前头：`PUT /client-state` 和 `writeState()` 的条件写护栏（entry 上的 `version`）落的就是 `updated_at` 这一列。护栏值传的是自增计数器之类的小整数时，这行的 `updated_at` 看起来就像 1970 年，第一次清理就会被扫走。要给某个命名空间配 TTL，就让它的写入方把 `version` 传成毫秒时间戳。

反过来，`updated_at` 大幅领先真实时间的行（设备时钟跑偏时同步上来的）要等真实时间追过去才轮得到清理。这种行不会卡住写入——条件写认得出它来自未来，照样覆盖。

`GET /capabilities` 的 features 里有 `client-state-ttl`。

## `client_state` 的存储配额（`clientStateQuota`）

TTL 管的是「多久没用就删」。按内容哈希存大值的缓存（比如聊天图片）真正要守的是总量：D1 免费库一个库 500MB，写满之后所有写入一起失败，什么时候写满跟条目新不新没关系。给这类命名空间配一个字节上限，写入时超出就淘汰最久没用的条目：

```js
clientStateQuota: {
  chat_images: { maxStoredBytes: 200 * 1024 * 1024 },  // 这个命名空间最多占 200MB
}
```

- **量的是落库字节，不是原文字节。** value 加密后以十六进制密文存储，落库大小约为原文的两倍（每行另加 66 字节），超过 200KB 的值连同切片行一起算。100MB 的图片原文大约要配 200MB。数的是 value 列，key 和行开销不计。
- **什么时候淘汰**：`PUT /client-state` 写完之后，这个命名空间要是超了，就按条目的 `updated_at` 从旧到新整条删除（大值的根行和切片行在同一个事务里一起删），直到回到上限以内。同一次请求写的 key 不会被淘汰。被淘汰的条数在响应的 `data.evicted` 里，没有淘汰时不带这个字段。
- **「最久没用」看 `updated_at`**：写入和 `POST /client-state/presence` 的 `touchOlderThanMs` 续期都会刷新它。客户端引用一个已有条目之前顺手续期，它就不会先被淘汰。
- **一次请求自己就超限**：同一次请求写进这个命名空间的内容合计超过上限时（只带哈希、内容没变的条目按已占的字节数算在内），这些写入全部拒掉、一行不写，`data.rejected` 里逐条给 `STATE_QUOTA_EXCEEDED`，带 `storedBytes`（这批合计）和 `maxStoredBytes`。同一请求里别的命名空间照常写。
- **被淘汰的条目由客户端重新上传**：用 presence 问一下哪些已经不在了，再补传。
- hook 的 `writeState()` 走同一套：写完超限同样淘汰，返回值带 `evicted`；一次写入自己就超限时抛 `RangeError`（`code: 'STATE_QUOTA_EXCEEDED'`），一行不写。
- 没配的命名空间不限量；`maxStoredBytes` 不是正整数的条目会被跳过并告警一次。不需要改表结构。
- 淘汰本身出错只记日志，已经写进去的条目照常算成功，超出的部分等下一次写入再淘汰。
- 代价：每次往配了配额的命名空间写入，多一次用量查询（读这个命名空间的全部根行和切片行，但不读 value 内容），有淘汰时再多一次删除；这批里有只带哈希且命中的条目时，写入前多查一次用量。内置适配器里只有 D1 实现，其他适配器配了也不生效（告警一次）。

`GET /capabilities` 的 features 里有 `client-state-quota`。

## 内容没变就不重传（`valueSha256`）

客户端定期把整份状态同步上来时，多数条目其实没改过。`PUT /client-state` 的条目可以不带 `value`，只带 `valueSha256`（value 的 UTF-8 字节的 SHA-256，64 位小写十六进制）：

```js
{
  entries: [
    { namespace: 'ns', key: 'a', valueSha256: '<64 hex>', updatedAt: 1700000000000 }, // 只带哈希
    { namespace: 'ns', key: 'b', value: '…', updatedAt: 1700000000000 },              // 普通条目，可以混在同一批
  ],
}
```

只带哈希的条目有三种结果：

| 库里的情况 | 结果 |
|---|---|
| 那行比这次的 `updatedAt`（或 `version`）新 | 和普通写入一样跳过，计入 `skipped`、列进 `skippedEntries` |
| 内容与哈希一致 | 算写入成功，计入 `upserted`，另计入 `unchanged`。`updated_at` 照常推进（大值的切片行一起），归属、过期清理、配额保护都按一次普通写入算，只是不重写 value |
| 其他 | 什么都不写，列进 `valueRequired: [{ namespace, key }]`，带完整 `value` 重发这一条就好 |

「其他」包括：没有这个 key、内容不同、升级前写的（没有记录标签）、大值切片不齐、换过 `AMSG_MASTER_KEY` 之前写的、表还没补 `value_hash` 列、适配器不支持，以及同一次请求里同一个 key 出现了不止一次。

- `unchanged` 和 `valueRequired` 只在有内容时才出现，不用这个功能的请求响应形状不变。各项相加等于条目数：`upserted + skipped + deleted + unknown + valueRequired.length + rejected.length`。
- 同一次请求里，命中的和带完整 value 的在同一个事务里落库；`valueRequired` 里的要等你补发，两次请求之间不是一个事务。
- `value` 和 `valueSha256` 都带了就按普通写入处理，哈希被忽略。`valueSha256` 格式不对，这一条以 `INVALID_STATE_VALUE_HASH` 进 `rejected`。
- 代价：带哈希条目的请求，每个涉及的命名空间多查一到两次库（不读 value、不解密）。
- **要先补列**：已部署的库重跑一次 `ensureSchema()` / `POST /init-tenant`，加上 `client_state.value_hash`。没补之前读写照常，哈希条目一律回 `valueRequired`。每个适配器实例第一次写入时会先试一次带新列的语句，失败后改用旧语句并记住，之后不再试；每个请求都新建适配器的部署，就是每个请求多试一次。补列之后，老条目要再完整写一次才有标签。
- **归属不重新判定**：命中时没有明文可以交给宿主，所以不调用 `cloudData.resolveOwner`，归属沿用库里已有的记录，加上条目显式带的 `owner` / `kind` / `ownerGeneration`。改过 `resolveOwner` 的判定规则、或者原先没配后来才配上，想让内容没变的旧条目重新判定归属，要带完整 value 写一次。
- **配额只在当次请求里保护命中的 key**：分两次请求（先发哈希、再补发 value）时，第二次请求里没带的 key 和别的旧条目一样，按 `updated_at` 参与淘汰。想让第一次命中的继续受保护，补发时把它们（仍然只带哈希）一起带上，`syncClientState()` 就是这么做的。
- 库里存的是带密钥的标签，不是裸哈希。hook 的 `writeState()` 写入的内容同样带标签。
- 内置适配器里只有 D1 支持。自定义适配器要支持的话，看 `adapters/interface.js` 的 `clientStateValueHash`。

`GET /capabilities` 的 features 里有 `client-state-value-hash`。没有这一项的服务端会把只带哈希的条目以 `INVALID_STATE_VALUE` 逐条拒掉。

## 查询 key 在不在（`POST /client-state/presence`）

按内容哈希当 key 存东西（比如聊天里的图片）时，每次上传前先问一句云端已经有哪些，只传没有的。这个端点只看 key 和时间戳，不把 value 读回来、也不解密，几 MB 的条目问一次也很便宜。

鉴权和加密头与 `PUT /client-state` 一样（`X-User-Id`、`X-Payload-Encrypted: true`、`X-Encryption-Version: 1`，请求体是加密信封）。解密后的请求体：

```js
{
  namespace: 'chat_images',
  keys: ['<sha256>', '<sha256>'],   // 1-200 个，重复的自动去重
  touchOlderThanMs: 7 * 86400000,   // 可选：顺手给够旧的条目续期
}
```

响应是明文：

```js
{ success: true, data: { present: [{ key, updatedAt }], missing: [key, ...] } }
```

- **present 的意思是「现在去 `GET /client-state` 读得出完整值」**。大值分块存储的条目，切片要齐全且和根行是同一次写入；切片缺了（比如 TTL 清理清到一半）就算 missing，跟读取的判据一致。
- **不解密**，所以密文解不开的条目（换过 `AMSG_MASTER_KEY` 之前写的）也报 present。要分辨这种情况，还得 `GET` 一次看 `undecryptable`。
- **`touchOlderThanMs` 是续期**：present 且 `updatedAt` 早于「现在 − touchOlderThanMs」的 key，根行和切片行的 `updated_at` 一起改成服务端当前时刻，value 不动，响应里回新的 `updatedAt`。配了 `clientStateTtl` 的命名空间靠它让还在用的条目不被清掉。续期那一刻正好撞上别的写入或删除的 key 报 missing，再传一次就好。不带这个参数是纯只读。
- 续期改的 `updated_at` 也是 last-write-wins 比较的那一列：续期之后，带着更早 `updatedAt`（或小整数 `version`）的写入会被当成旧数据跳过。内容按哈希寻址、写进去就不再改的 key 不受影响；会改写的 key 别用它续期。
- 校验规则与 `PUT /client-state` 一致：namespace ≤ 128 字符、key ≤ 256 字符、都不能带控制字符；任何一处不合格整个请求 400（`INVALID_STATE_NAMESPACE` / `INVALID_STATE_KEYS` / `TOO_MANY_STATE_KEYS` / `INVALID_STATE_KEY` / `INVALID_TOUCH_OLDER_THAN_MS`）。
- 内置适配器里只有 D1 实现，其他适配器返回 `501 CLIENT_STATE_PRESENCE_NOT_SUPPORTED`。`GET /capabilities` 的 features 里有 `client-state-presence`。

## 清理云端数据：先对账，再按角色删

整表全清（`DELETE /client-state` 不带参数、`DELETE /llm-credentials { all: true }`）之外，还有一组按名字来的口子，给「这个角色本地已经删了，云端那份也该走」这类收尾用。

| 端点 | 语义 |
|---|---|
| `GET /client-state/namespaces[?limit=<n>]` | 云端有哪些命名空间：`{ namespaces: [{ namespace, entryCount, byteSize, updatedAt }], truncated, limit }`（加密信封）。默认最多 200 条，被截断时 `truncated: true` |
| `DELETE /client-state?namespace=<ns>` | 只清这一个命名空间，连它的大值切片行一起。返回 `{ deleted, namespace }`；不带 `namespace` 参数仍是整表全清 |
| `DELETE /llm-credentials { credIdPrefix }` | 按 `cred_id` 前缀删。一个角色名下通常有 `char:<charId>/chat`、`/instant`、`/emotion` 几行，前缀一把清掉 |
| `DELETE /outbox` | 主动删收件箱的行：body =（加密后的）`{ messageIds: [...] }`（一次 ≤200 条）或 `{ all: true }`。在此之前只能等 cron 的 TTL 老化 |

用法就是三步：拉一份 `GET /client-state/namespaces`，跟本地清单对一遍，本地已经没有的逐个 `DELETE /client-state?namespace=`。

几件容易踩的事：

- **命名空间清单里没有保留命名空间。** 单条 value 超过 200KB 时库会把它切片存进一个内部命名空间，那是存储实现细节。统计把它折算进原命名空间：`byteSize` 和 `updatedAt` 算进去，`entryCount` 不算（切片是一个逻辑条目的几段）。按命名空间删也是连切片行一起删，不会留下读不出来的孤儿。
- **`byteSize` 是存储字节，不是原文字节。** 值落库前都加密过，这个数比明文大一截——它回答的是「这个命名空间在云端占多大地方」。
- **清单有上限。** `truncated: true` 时手上这份不是全集，别拿它反推「本地有、云端没有 = 可以删」。
- **`DELETE /outbox` 和 ack 是两回事。** ack 之后行还在（等 TTL 老化），只是不再被 `GET /outbox` 返回；删是把行拿掉，补收不回来——只在确认对完账之后用。
- **`credIdPrefix` 按字典序前缀匹配，不是通配符。** 前缀里的 `%` `_` `\` 都只是普通字符。
- 三条新端点各有自己的 feature 名：`client-state-namespaces`、`client-state-delete-namespace`、`llm-credentials-delete-prefix`、`outbox-delete`。老 worker 上探不到就走降级路径（例如退回整表全清，或者先提示用户更新后端）。内置适配器里只有 D1 实现，pg / neon 上这几条返回 501。

## 循环任务的时区（`tzId`）

`daily` / `weekly` 任务可以带一个 IANA 时区 id：

```js
await client.scheduleMessage({
  contactName: 'Rei',
  messageType: 'auto',
  firstSendTime: '2026-03-07T13:00:00.000Z', // 纽约当地 08:00
  recurrenceType: 'daily',
  tzId: 'America/New_York',
  // …
});
```

带了 `tzId` 的任务按**那个时区的墙钟**推进：日期 +1 天 / +7 天，钟点原样保留。用户设的「每天早八点」在夏令时切换前后都还是早八点。不带 `tzId` 的任务按 UTC 推进（等价于固定 +24h / +7×24h）。

`PUT /update-message` 也认这个字段：传时区 id 换一个，传 `null` 改回按 UTC 推进（`hasOwnProperty` 判断，不会被吞掉）。`GET /messages` 每条任务多返回一个 `tzId`（没设 → `null`）。

两个边界情况的收敛规则：春令时被跳过的墙钟（例如纽约 2:30 不存在）落到切换之后的等价时刻（当地 3:30），第二天回到原来的 2:30，不会从此停在 3:30；秋令时重复出现的墙钟（当地 1:30 出现两次）取其中一个，不触发两次。时区换算全部走 `Intl`，不手搓偏移加减。

「回到原钟点」靠任务原始的首发时刻：`advanceOccurrence` / `planNextOccurrence` / `nextFutureOccurrence` 都有可选的第五个参数 `anchorMs`，库推进时传的是 payload 里 `firstSendTime` 的毫秒值（`PUT /update-message` 改了 `nextSendAt` 会一并改它）。宿主自己调这三个函数、又希望春令时顺延后能回到原钟点的，把首发时刻传进去；不传就按当前落点的墙钟推进。

## 触发任务时的占位

`send-notifications`（以及单用户 Worker 的 `scheduled()`）每条任务开跑前会先占位：在这一行的 `lease_until` 上写下「归我管到现在 + 租期为止」，本次投递期间别的 tick 领不走它；占位改到 0 行说明别人先领走了，本次直接跳过。cron 一分钟一跳而带工具的 AI 任务常常跑过一分钟，没有这层占位同一条任务会被相邻几跳重复触发。

租约写在自己的列上，`next_send_at` 全程不动——任务列表读到的一直是用户设的那个时刻，循环任务也按它推进到下一次。投递收尾时租约就放掉，失败重试的退避（2 分钟起）不会被租期压住。

领了任务的那一跳中途没了（Worker 被回收之类）就没人来放租约，这条任务要等租约到期才会被后面的 tick 接手。

租约有两种走法，看适配器有没有 `renewTaskLease`：

- **心跳续租**（内置 D1 / pg / neon 都是这条）：占位时只写一段短租约，投递期间每 `leaseHeartbeatMs`（默认 30000）续一次，每次续到「现在 + max(90 秒, 3 × heartbeatMs)」。跳崩了之后最多等这么久就会被接手，不用按最慢的一次投递估租期。`leaseHeartbeatMs` 设 0 关掉心跳，退回下面那条。
- **一次性长租约**（适配器没实现 `renewTaskLease`，或心跳关了）：租期默认 12 分钟（单次 LLM 调用上限 10 分钟 + 2 分钟余量）；配了 `totalTimeoutMs` 的话按它 + 2 分钟往上抬。想自己定就在 `runScheduledTick` 的 ctx（或单用户 Worker 的 config）里传 `claimLeaseMs`。`onBeforeFire` 里按次放宽的预算占位时看不到，那种情况也要显式设 `claimLeaseMs`。

`createReiServer` 内置的 `/send-notifications` 处理器不透传这几个值，要调就自己调 `runScheduledTick`。

占位时还会往 `lease_token` 列写一个随机 token，续租和收尾写库（改排期、删行、写失败）都带着它比对：租约过期后被别的 tick 接手的任务，原来那一跳的收尾写库会扑空，不会把接手者的进度盖掉。扑空的任务记在 tick 汇总的 `details.leaseLostTasks` 里（见下面[一跳跑完的汇总](#一跳跑完的汇总)）。

### 自定义适配器的租约契约

以 `src/server/adapters/interface.js` 为准，这里列对外有影响的几条。下面的 `options` 参数全部可选，老适配器忽略它们照样能跑，只是退回「没有 token 比对」的行为。

| 方法 | `options` 里认什么 | 返回 |
|---|---|---|
| `claimTask(taskId, expectedNextSendAt, leaseUntil, serializeGroup?, cloudGuard?, options?)` | `leaseToken`：领到时写进 `lease_token`，另外 `lease_token` 已经等于它时，即使租约没过期也领得到（起跳器在 alarm 重试时用同一个 token 领回自己上一轮的租约）；`userId`：给 cloudGuard 做归属断言，适配器不用再查一次 | 占到位 `true`，否则 `false` |
| `renewTaskLease(taskId, leaseUntil, cloudGuard?, options?)` | `leaseToken`：只给 `lease_token` 仍等于它、且行仍是 pending 的续租 | 续到了 `true`；行没了或租约已归别人 `false`（必须是 `false`，不能是 `undefined`） |
| `updateTaskById(taskId, updates, cloudGuard?, options?)` | `leaseToken`：只改 `lease_token` 仍等于它的行 | 改到的行；改不到 `null` |
| `deleteTaskById(taskId, options?)` | `leaseToken`：只删 `lease_token` 仍等于它的行 | 删到 `true`，否则 `false` |

`renewTaskLease` 回 `false` 之后库会再读一次任务行，区分「被取消 / 顶替」和「被别的 tick 接手」。`listTasks` 的排序要是 `next_send_at ASC, id ASC`，不然同一触发时刻的几条翻页时会重复或漏掉。`cleanupOldTasks` 一跳最多删 `CLEANUP_BATCH_LIMIT`（100）条。

`messageType: 'instant'` 的任务同样经过占位：起跳器里跑的 `runTask` 和 cron 抢的是同一份租约。

内置适配器都实现了占位。自定义适配器可以不实现 `claimTask`，跑得动，只是回到不占位的行为。

投递失败的退避记在 `retry_after` 上，租约同时放掉。两件事分两列记：`lease_until` 只表示「这条正在跑」，`retry_after` 表示「这条没在跑，在等重试」。挤在一列的话，下面的分组串行会把一条正在退避、其实闲着的任务当成「这一组忙着」，同组别的任务白等一轮退避（最长 6 分钟）。

## 一跳跑完的汇总

`runScheduledTick`（以及 `send-notifications` 响应的 `data`、单用户 Worker `scheduled()` 的返回值）长这样：

```js
{
  totalTasks, successCount, failedCount, processedAt, executionTime,
  details: {
    failedTasks,            // [{ taskId, reason, status?, retryCount?, nextRetryAt?, nextSendAt?, permanent? }]
    cancelledTasks,         // [{ taskId, reason, status }]
    leaseLostTasks,         // [{ taskId, status }]
    staleTasks,             // [{ taskId, reason: 'stale', action, nextSendAt?, skippedCount }]
    deferredTasks, claimSkippedTasks, serializeSkippedTasks,
    deletedOnceOffTasks, updatedRecurringTasks,
    reasoningSkippedTasks,  // [{ taskId, reason }]
    redeliveredTasks,       // [{ taskId, pushedCount }]
  },
}
```

`cancelledTasks` 和 `leaseLostTasks` 既不计成功也不计失败。前者是投递期间任务行被取消 / 顶替（或归属已停用，`status: 'owner_retired'`），后者是租约过期后被别的 tick 接手、这一跳不再写这条任务。两组的 `status` 说明是在哪一步发现的：

| `status` | 发现时机 |
|---|---|
| `cancelled_before_delivery` | 过期收场写库时 |
| `cancelled_mid_delivery` | 推送发出前，或推送发到一半 |
| `cancelled_after_delivery` | 推送发完、收尾写库时 |

老部署升级后没补 `lease_token` 列的，`claimTask` 写不进去，每条任务都进 `failedTasks`、`status: 'claim_failed'`，一条都不发；补列方式见[任务表用到的四列](#任务表用到的四列)。

## 投递失败怎么重试

定时任务投递失败后按 2 / 4 / 6 分钟退避，默认再试 **3 次**。用完之后一次性任务标 `failed`，循环任务只作废本次（排期推进到下一次、重试计数归零）。次数可以调低：

```js
createSingleUserCloudflareWorker((env) => ({ …, maxDeliveryRetries: 1 }));  // 0 = 第一次失败就终审
```

`createSingleUserServer` / `createReiServer` 的 config、直接调 `runScheduledTick` 的 ctx 也认同名字段，默认值导出为 `DEFAULT_MAX_DELIVERY_RETRIES`。`messageType: 'instant'` 的任务走同一条退避阶梯。宿主要是自己按「重试次数到 3」判断终态的，调低之后记得跟着改。

### 一跳终审、不再重试的失败

每重试一次都可能把整条生成（`onBeforeFire` 里宿主的计费调用、每一轮 LLM）重跑一遍，所以重试也好不了的失败不进退避阶梯：

| 失败 | 怎么认出来 |
|---|---|
| hook 契约违约、hook 抛 `NonRetryableError` | 错误带 `permanent: true`，见[hook 契约违约算确定性失败](#hook-契约违约算确定性失败) |
| LLM 上游明确拒了这次请求：400 / 401 / 402 / 403 / 404 / 405 / 413 / 422 | 错误带 `code: 'LLM_CALL_FAILED'`、`llmStatus`，并且 `permanent: true` |
| 推送订阅没登记、推送服务回 404 / 410（订阅没了）/ 413（内容太大） | 失败记录里的 `errorCode` / `pushStatus` |
| 没落进收件箱的一批推到一半失败 | 见下面「没有收件箱时」 |

LLM 这一条只认上游**答复了、并且拒了**的那几种状态码：Key 错了、余额不足、模型名写错、请求体不合法，隔两分钟再发一遍还是同一个结果。下面这些照旧重试：408 / 409 / 425 / 429、所有 5xx、网络直接炸了或超时（没有 `llmStatus`）、中转站回 200 却在响应体里装着报错（真实原因说不准），以及上面没列出来的其余 4xx。

`permanent: true` 是在 LLM 调用抛错的那一刻就标好的，所以 `onFireSettled` / `onAfterSend` 拿到的 `error.permanent` 与投递侧的处置一致，宿主可以据此判断「这是终态，该告诉用户了」。

### 生成成功之后推送失败：只补推送

一次触发的整批 push 在发出去之前会先落进收件箱。落进去了，这次触发的内容就定了——之后推送再失败（推送服务 5xx 之类），任务照常进退避阶梯，但重试那一跳**不再调 LLM，也不调任何 fire-time hook**，只把这一批里还没送到的几条原样再推一遍：

- 已经推出去的、客户端已经 ack 的不再推；到了客户端不弹通知的那些照旧不推。
- 推的就是收件箱里那一份：`messageId`、时间戳、正文都跟第一次一模一样。客户端补收拿到的、重推收到的、第一次推到一半已经收到的，是同一份内容。
- 客户端在两次重试之间已经把整批补收并 ack 了的话，这一跳什么都不用推，直接算成功。
- 补推再失败就继续退避，下一跳还是只补推；重试用完照常终审，内容仍在收件箱里等客户端补收。
- 落收件箱排在查 VAPID / 推送订阅之前：生成之后读订阅那一下超时、VAPID 暂时没配齐，同样只补推送。订阅压根没登记的照旧一跳终审，但这次的内容已经在收件箱里，客户端上线补收得到。

冻结 prompt 老链路和 fire-time hook 链路都是这样。tick 汇总的 `details.redeliveredTasks`（`{ taskId, pushedCount }`）列出这一跳里只补推、没有重新生成的任务。

重试那一跳靠适配器的 `listOutboxForTask` 找这次触发落定的那一批（内置 D1 有；没实现的自定义适配器退回翻页扫描未 ack 的行，读不到已 ack 的行，客户端恰好在两次重试之间 ack 了整批的话会重新生成一份）。

### 没有收件箱时

这一批没落进收件箱（多租户线的 pg / neon 适配器没有收件箱，或者这一次落行失败）时，推送是它唯一的腿，重试只能把整条内容重新生成一遍。库按设备上已经有没有东西来分：

- **一条都没推出去**：照旧重试，重试时重新生成。会多花一次生成，但客户端只见过重新生成的那一份——没有收件箱兜着，这是唯一能把消息送到的办法。
- **已经推出去了几条**：一跳终审（错误标 `permanent: true`），没推出去的那几段就此放弃。重新生成的话，设备上会是前半截来自第一次、后半截来自第二次的两份内容。

`GET /capabilities` 的 features 里对应 `llm-permanent-errors`、`redeliver-committed-batch`、`hook-usage-total`、`max-delivery-retries`。

## 按任务限制生成重试（`maxGenerationRetries`）

用户主动触发的回复可以第一次生成失败就结束，定时任务则保留默认退避。工厂配置和 `runScheduledTick` / `runTask` 支持 `maxGenerationRetries`，值可以是非负整数，也可以是同步函数：

```js
createSingleUserCloudflareWorker((env) => ({
  // 这里的 interactive 是宿主自己约定的 metadata，库不认识业务类型。
  maxGenerationRetries: (task) => task.metadata?.interactive ? 0 : undefined,
  // ...其余配置
}));
```

回调收到与 `serializeBy` 相同的安全任务视图（含 metadata，不含 API Key 等凭据），每次尝试解析一次。返回 `undefined` 继承 `maxDeliveryRetries`（默认 3），返回 0 禁止本轮失败后重新生成；显式数值单独控制生成重试上限。不配置时行为不变，不需要修改任务 payload 或迁移数据库，已有任务也生效。所有服务端工厂和旧的 UUID 即时入口都透传这个配置。

这里的“生成阶段”以**最终回复整批进入 outbox**为边界：前置 hook、模型、工具循环、组装和落库失败都使用生成上限；没有 outbox 的适配器发生推送失败时仍可能需要重新生成，因此也使用生成上限。完整批次已入 outbox 后的推送失败改用 `maxDeliveryRetries`，补投不会再次调用模型。hook 的独立 `emitResult` 不等于最终回复提交。

`onFireSettled` 新增 `willRetry` 与 `failureStage`：失败时前者为本次的重试决策，后者为 `'generation'` 或 `'delivery'`；成功、跳过、未接管时两者均为 `null`。宿主可以用 `info.status === 'failed' && info.willRetry === false && !info.outboxed` 即时显示生成失败，无需修改错误对象或猜测重试次数。此回执发生在调度器写任务状态之前，`willRetry` 描述同源策略决策，不保证后续数据库写入成功；取消导致的失败不会重试。已有永久性错误判定仍然生效。

策略回调抛错或返回非法值时，不调用生成 hook / 模型，以 `GENERATION_RETRY_POLICY_INVALID` 记录配置错误并沿默认投递上限退避，避免一次坏部署立即作废所有任务；此时尚未进入 fire，因此不触发 `onFireSettled`。

## 同一分组的任务不并发（`serializeBy`）

同一个角色可能有好几条定时任务。撞在一起并发跑的话，用户一口气收到两条互不知情的消息；宿主在 hook 里维护的「我刚才说过什么」台账通常是读进内存 → 改 → 整份写回，两条各改各的再写回，后写的必然盖掉前面那条。

`runScheduledTick`（以及单用户 Worker 的 config）收一个可选的 `serializeBy`：

```js
await runScheduledTick({
  // ...其余 ctx
  serializeBy: (task) => task.metadata?.charId ?? null,
});
```

- 参数是与 `onBeforeFire` 的 `ctx.task` 同一份的只读任务视图（凭据已剔除）。
- 返回 `null` / 空串、或者不配这个函数 → 这条任务不参与串行，行为与以前完全一致。
- 同一分组同时只放行一条，**跨跳也算**：上一跳的 fire 还拿着租约时，下一跳捞到同组的另一条也不放行。一次 fire 常常跑十几秒到几分钟，只挡同一跳是不够的。
- 同一跳内同组放行的是**到点更早**的那条；跑完之后不补跑同组剩下的，留给下一跳。
- 被拦下的任务是**推迟不是丢弃**：`next_send_at` / `status` / `retry_count` 一个字段都不会被动，下一跳原样再捞一次。条数记在 `details.serializeSkippedTasks`（同一跳内拦下的）和 `details.claimSkippedTasks`（跨跳拦下的）里。
- `serializeBy` 自身抛错时这条任务这一跳不跑：分不清它属于哪一组，就不该冒着破坏台账的风险跑下去。
- 正在等重试的任务不算「这一组忙着」（退避记在 `retry_after` 上，租约已经放掉）。

判定和占位是同一条 `UPDATE`：先查「这一组忙不忙」再占位的话，两个 tick 的查询会双双在对方占位之前返回「不忙」。分组 key 不明文落库——库拿它和该用户的存储密钥做一次 HMAC，`serialize_group` 列存的是那个派生值。

自定义适配器实现了 `claimTask` 但忽略第四个参数的，分组串行退化成只在同一跳内生效；完全没实现 `claimTask` 的同理。

`createReiServer` 内置的 `/send-notifications` 处理器不透传 `serializeBy`（和 `claimLeaseMs` 一样），多租户部署要用就自己调 `runScheduledTick`。单用户 Worker 直接在 config 里写。

## 任务表用到的四列

`lease_until` / `lease_token` / `retry_after` / `serialize_group`（都可空）。走 `POST /init-tenant`（或任何一次 `initSchema`）会自动给已有的表补上，跑几次都没事；手工维护表结构的看 `examples/cloudflare-single-user/schema.sql`，Postgres 侧对应四句 `ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS …`。

多租户部署每个进程首次拿到租户适配器时会跑一次 `initSchema`，列自动补齐。D1 单用户部署不会在请求里偷偷迁移：升级后要么 `POST /init-tenant` 一次，要么调 `worker.ensureSchema(env)`，不然 `claimTask` 往 `lease_token` 写不进去，任务一条都不发（见上面的汇总一节）。分组串行还多一个索引 `idx_serialize_group_lease`，`initSchema` 一并建。

## 表结构自查（`getSchemaVersion` / `ensureSchema`）

建表语句是 `CREATE TABLE IF NOT EXISTS`，已经存在的表不会被改动，后加的列靠 `initSchema()` 里的 ALTER 补。升级到新版之后没人再跑一次建表的话，这个部署的表就停在旧形状上——cron 每分钟挂在缺的那一列上，任务一条都不发，而前端界面一切正常。

这两个函数把「我需要什么 / 现在是什么 / 帮我补齐」露出来：

```js
import { getSchemaVersion, ensureSchema } from '@rei-standard/amsg-server/cloudflare';

const state = await getSchemaVersion(db);
// → { current: '4.1.0-client-state-value-hash' | null, required: '4.1.0-client-state-value-hash', ok: true | false, missing: [] }

if (!state.ok) {
  const fixed = await ensureSchema(db); // 建表 + 补列 + 建索引，重复调没事
  // → { current, required, ok, missing, migrated: true, schema }
}
```

| 字段 | 是什么 |
|---|---|
| `required` | 这一版代码需要的表结构版本（导出常量 `SCHEMA_VERSION`）。表结构自己的版本号，只在表 / 列 / 关键索引变化时抬，与包版本各走各的 |
| `current` | 活库当前满足的版本：够用就是 `required` 那个值，缺东西就是 `null`（只知道不够用，不知道它停在哪一版） |
| `ok` | 需要的表 / 列 / 关键索引 / 触发器是不是都在 |
| `missing` | 缺什么，形如 `table:message_outbox` / `column:scheduled_messages.last_error` / `index:uidx_uuid` / `trigger:trg_cloud_metadata_task_delete`。整张表缺席时只报这一张表，不逐列展开 |
| `migrated`（只有 `ensureSchema` 有） | 这次有没有真的跑 `initSchema()`。本来就够用 → `false`，`schema` 也是 `null` |

「需要什么」是从建表语句里解析出来的，不是另抄一份清单：抄的那份漏掉新列的话，自查会对着一个缺列的库回「一切正常」。

什么时候调、缺了怎么提示用户，由宿主决定——库不会在每次请求里偷偷迁移。`POST /init-tenant` 的行为一点没变（它内部做的就是 `initSchema()`）。

单用户 Worker 上有走 `env` 的同名方法：`worker.getSchemaVersion(env)` / `worker.ensureSchema(env)`，省得自己再造一次适配器。

自查要求适配器实现 `describeSchema()`（活库里现在有哪些表 / 列 / 索引，只读）。内置适配器里目前只有 D1 实现了；别的适配器调这两个函数会抛错，而不是假装一切正常。

## 只跑指定那一条任务（`runTask`）

`scheduled()` 的语义是「扫一遍所有到期任务」。刚落库的任务想立刻跑起来时，触发一次全量扫描是能达到目的，但那样多个执行者会去扫同一批任务，宿主只能退回单实例串行才不重复发。

`runTask` 只跑指定那一条，走的是 cron 完全同一条投递链（占位、租约心跳、过期守卫、失败重试 / 终态、hook 全套）：

```js
// 单用户 Worker：从 env 拿库和配置
const result = await worker.runTask(uuid, env);

// 自己攒 ctx 的宿主（和 runScheduledTick 同一份 ctx）
import { runTask } from '@rei-standard/amsg-server/cloudflare';
const result = await runTask(ctx, uuid);
```

跑起来了是 `{ ran: true, summary }`（`summary` 与 `runScheduledTick` 的返回同构，`totalTasks` 恒为 1）。不跑的几种情形分开回报，宿主不用猜：

| `reason` | 什么意思 | 附带 |
|---|---|---|
| `not_found` | 没有这条 uuid。一次性任务发完即删，所以「已经发完了」的那条也落在这里 | — |
| `already_settled` | 行还在，但已经是终态 | `status`（`sent` / `failed`） |
| `not_due` | 还没到触发时刻 | `nextSendAt` |
| `retry_pending` | 上次投递失败，还在退避窗口里 | `retryAfter` |
| `not_configured` | VAPID / webpush 没配齐，跑了也只是白扣这条任务一次重试（只有 `worker.runTask` 有这一种） | — |

这个入口只是换了个触发器，不是绕过排期的后门：没到点、在退避窗口里的都不跑。`already_settled` 要求适配器实现 `getTaskStatusByUuidOnly(uuid)`（D1 / pg / neon 都实现了）；不实现的自定义适配器把这种情况并进 `not_found`。

## 出错时的真实原因

`fetch()` 兜底的 500 一直是 `{ success: false, error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } }`。这两个字段一个没动，真因加在 `error.cause` 上：

```json
{
  "success": false,
  "error": {
    "code": "INTERNAL_ERROR",
    "message": "服务器内部错误",
    "cause": {
      "stage": "request",
      "name": "Error",
      "message": "D1_ERROR: no such table: message_outbox"
    }
  }
}
```

| 字段 | 是什么 |
|---|---|
| `stage` | 在哪一段炸的：`config` = 构建配置时（少了 binding、环境变量丢了），`request` = 路由或处理器抛错 |
| `name` | 错误类型（`error.name`，认不出来时是 `Error`） |
| `message` | 错误消息，长得像凭据的串已遮掉、超长截断到 500 字符。`stage: 'config'` 的响应回给跨域调用方时没有这个字段，见下 |
| `code` | 错误自带的 `code` 字符串；没有时，D1 限额报错带 `D1_STORAGE_FULL`（库已满）、`D1_DAILY_READ_LIMIT`、`D1_DAILY_WRITE_LIMIT`（免费版当日读 / 写额度用完），其余情况不带 |

只带错误类型和消息文本：密钥、用户数据、任务正文都不在 `error.message` 上，也不往这里放。

`stage: 'config'` 那条路多一层收敛：配置都没建起来时这个部署允许哪些 origin 无从得知，响应头只能回显来访 Origin，于是任意第三方页面一个 `fetch` 就能读到这条响应。而构建期异常的原文往往就是部署信息本身（`env.DB is undefined` 报的是 binding 名）。所以跨域读到的那份 `cause` 只有 `stage` / `name` / `code`，`message` 不出去；同源请求和不带 `Origin` 的调用（`curl`、服务端之间调用）照旧拿全文，`wrangler tail` 里也一直有。配置一修好，响应立刻回到部署自己那套 CORS，`stage: 'request'` 的 500 不受这层影响。

cron 那条路上没有调用方能读到响应，所以另开两个出口：

```js
export default createSingleUserCloudflareWorker(buildConfig, {
  onError({ stage, error, cause, path }) {
    // fetch / cron 任何一段出错都会调一次（best-effort，自身抛错只记日志）
  },
});
```

- `onError` 放在工厂的第二个参数上，而不是 `buildConfig` 的返回值里：`buildConfig` 自己抛错时配置里的东西一个都读不到，而那恰恰是最需要被看见的一种故障。`stage` 在 cron 路径上是 `config`（配置构建失败 / VAPID 没配齐）、`tick`（那一跳抛错）或 `cloud-cleanup`（云端数据清理那一步抛错，这一跳的消息照常投递）。VAPID 没配齐这一支没有异常对象，`error` 为 `null`、`cause.name` 是 `VapidNotConfigured`。
- `scheduled()` 现在有返回值：`{ ok: true, summary }` 或 `{ ok: false, cause }`，`ok` 只看消息投递这一段。云端数据清理那一步出错时，两种返回值上都会多一个 `cloudCleanupCause`。Cloudflare 不看它，是给「自己包一层再转调 `scheduled`」的宿主和测试用的。

### 库里的数据解不开（换过主密钥）

存储密钥由主密钥和 userId 派生，`AMSG_MASTER_KEY` 一换，换之前写进去的数据就全部解不开了。读到这样的数据时，单条读写返回 409：

```json
{
  "success": false,
  "error": {
    "code": "STORED_DATA_UNDECRYPTABLE",
    "message": "库里的数据是用另一把主密钥加密的，当前的 AMSG_MASTER_KEY 解不开。……"
  }
}
```

出路有两条：换回原来的 `AMSG_MASTER_KEY`，旧数据就能读了；或者清掉云端旧数据（`DELETE /client-state`、`DELETE /cancel-message` 这些删除接口不解密，换密钥后照常能用）。

列表接口不会因为一条坏数据整页报错：`GET /messages` 里解不开的任务照样列出，只有行上的明文字段（`uuid`、`status`、`nextSendAt`、`lastError` 等），外加 `error: { code, message }`；`GET /client-state` 把解不开的 key 放进 `undecryptable: [{ key, updatedAt, code }]`，不进 `entries`。写入一个旧密钥写过的 key 时，旧的归属记录读不出来，按没有旧记录处理，这次写入照常成功。到点投递解不开的任务时，`lastError.errorCode` 是 `STORED_DATA_UNDECRYPTABLE`。

## 导出 API（Exports）

包根（`@rei-standard/amsg-server`）：

- `createReiServer` — 多租户装配线（标准路由处理器全家）
- `createSingleUserServer` — 单用户装配线：没有租户概念，不需要 Blob 租户配置和 tenantToken 体系
- `createSingleUserCloudflareWorker` — 单用户 Cloudflare Worker 一键装配（`fetch` + `scheduled` 两个入口）
- `CORS_ALLOW_HEADERS` / `CORS_ALLOW_METHODS` — 单用户 Worker 的默认 CORS 允许头与方法列表
- `createAdapter` / `createD1Adapter` — pg·neon / Cloudflare D1 数据库适配器
- `runScheduledTick` — 手动触发一轮到期任务投递（自定义 cron 宿主、要调 `claimLeaseMs` 时用）
- `runTask` — 只跑指定那一条任务（与 cron 同一条投递链）
- `DEFAULT_MAX_DELIVERY_RETRIES` / `DEFAULT_CLAIM_LEASE_MS` / `DEFAULT_LEASE_HEARTBEAT_MS` / `DEFAULT_HEARTBEAT_LEASE_TTL_MS` — 投递失败默认重试次数（3）与任务占位/心跳租期默认常量
- `sanitizeErrorSummary` — 将异常对象脱敏压缩为 `last_error` 存储摘要
- `DEFAULT_MAX_TOOL_ITERATIONS` / `DEFAULT_TOTAL_TIMEOUT_MS` / `DEFAULT_MAX_SCHEDULED_TASKS_PER_FIRE` / `MIN_SCHEDULE_LEAD_MS` / `MAX_DEFER_AFTER_MS` — Fire 时刻 agentic 循环与 `scheduleTask` / `defer` 默认预算常量
- `getSchemaVersion` / `ensureSchema` / `SCHEMA_VERSION` — 表结构自查与补齐
- `summarizeErrorCause` — 把异常压成响应体里 `error.cause` 那个形状（自己包一层路由、想回同样形状时用同一份）
- `NonRetryableError` / `DeploymentConfigError` / `isNonRetryableError` — hook 侧标注确定性失败（`permanent: true`）与部署配置缺失错误（走退避阶梯）
- `readRequestBody` / `DEFAULT_MAX_REQUEST_BODY_BYTES` — 请求正文的读取口（`Content-Encoding: gzip` 在这一步还原），自己包路由时代替 `await request.text()`
- `acceptsGzipEnvelope(headers)` — 调用方收不收压缩信封（`X-Response-Encrypted` 里有没有 `gzip`），普通对象和 Fetch 的 `Headers` 都认
- `createWebCryptoWebPush` — 纯 Web Crypto 的 Web Push 发送器（不依赖 `web-push` 包）。返回的对象带 `acceptsSendOptions: true`，`sendNotification(subscription, payload, { signal, timeoutMs })` 第三个参数可选：`signal` 中止就停发，`timeoutMs` 默认 30000。库在任务被取消或租约丢失时靠它停掉还没发出去的推送；`createReiServer` 默认用的 npm `web-push` 没有这个口，那条路上推送收不到取消信号，只在每条推送发出前检查一次租约。VAPID 三项没配齐时任务失败的 `last_error.errorCode` 是 `VAPID_CONFIG_MISSING`
- `createTenantToken` / `verifyTenantToken` — 不传 `expiresInSeconds` 签出的 token 不过期，`verifyTenantToken` 有没有 `exp` 都认
- `deriveUserEncryptionKey` / `decryptPayload` / `encryptPayload` / `encryptForStorage` / `decryptFromStorage` — 全部为 `async` 函数，返回 `Promise`。`decryptPayload` 自动解压，第三个参数 `{ maxBytes }` 是解压后的上限；`encryptPayload` 第三个参数 `{ gzip: true, gzipMaxBytes }` 先压缩再加密
- `DEFAULT_MAX_RESPONSE_GZIP_BYTES` — `gzipMaxBytes` / `maxResponseGzipBytes` 的默认值（256KB）
- `validateScheduleMessagePayload` / `validateLlmMessagesArray` / `validateSplitPattern` / `validateAvatarUrl` / `MAX_TASK_PAYLOAD_BYTES`
- `supportsLlmCredentialsStore` / `isValidCredId` / `validateCredRefs` / `validateCredValue` / `hasChatCredRef` / `resolveLlmCredential` / `CRED_ID_MAX_LENGTH` / `CRED_PUT_BATCH_MAX` / `CRED_ROWS_PER_USER_MAX` / `CRED_REFS_MAX_ENTRIES` — 用户级 LLM 凭据存储与 `credRefs` 校验/解析工具
- `measurePushPayload` / `MAX_PUSH_PAYLOAD_BYTES` / `PUSH_ENVELOPE_RESERVED_BYTES` / `WEB_PUSH_MAX_BODY_BYTES` / `WEB_PUSH_ENCRYPTION_OVERHEAD_BYTES`
- `isValidISO8601` / `isValidUrl` / `isValidUUID` / `isValidUUIDv4` / `isValidTimeZoneId`
- `advanceOccurrence` / `nextFutureOccurrence` / `planNextOccurrence` — 循环任务的时区感知推进（宿主想自己算「下次什么时候」时用同一份实现）；第五个参数 `anchorMs` 可选，传任务首发时刻，春令时顺延后能回到原钟点

`@rei-standard/amsg-server/cloudflare` 子路径 —— 只含「单用户 + D1 + Web Crypto 推送」这条子图，不引用多租户装配线和 pg / neon / `web-push`，所以 D1-only 安装（不装可选数据库 peer）也能干净打包，Worker 不需要 `nodejs_compat` 兼容 flag：

- `createSingleUserCloudflareWorker` / `createSingleUserServer` / `createD1Adapter` / `runScheduledTick` / `runTask` / `DEFAULT_MAX_DELIVERY_RETRIES`
- `MAX_DEFER_AFTER_MS`
- `getSchemaVersion` / `ensureSchema` / `SCHEMA_VERSION`
- `summarizeErrorCause` / `NonRetryableError` / `isNonRetryableError`
- `createWebCryptoWebPush` / `measurePushPayload` / `MAX_PUSH_PAYLOAD_BYTES` / `PUSH_ENVELOPE_RESERVED_BYTES` / `WEB_PUSH_MAX_BODY_BYTES` / `WEB_PUSH_ENCRYPTION_OVERHEAD_BYTES`
- `isValidTimeZoneId` / `advanceOccurrence` / `nextFutureOccurrence` / `planNextOccurrence`
- `readRequestBody` / `acceptsGzipEnvelope` / `DEFAULT_MAX_REQUEST_BODY_BYTES` / `DEFAULT_MAX_RESPONSE_GZIP_BYTES`
- `deriveUserEncryptionKey` / `decryptPayload` / `encryptPayload` / `encryptForStorage` / `decryptFromStorage`

## 运行环境与要求

- Node.js `>=20.3.0`（`package.json` 的 `engines`）
- 必须装：`web-push`、`@netlify/blobs`（`^10.7.13`）、以及至少一个数据库驱动（`@neondatabase/serverless` 或 `pg`）

### 环境变量

必填：

- `VAPID_EMAIL` — VAPID 联系邮箱
- `NEXT_PUBLIC_VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` — VAPID 公私钥对，[vapidkeys.com](https://vapidkeys.com) 生成
- `TENANT_CONFIG_KEK` — 加密 Blob 里租户配置（含 db connection、masterKey）的 KEK
- `TENANT_TOKEN_SIGNING_KEY` — `tenantToken` / `cronToken` 的 HMAC 签名密钥

可选：

- `INIT_SECRET` — 配了之后 `POST /api/v1/init-tenant` 必须带 `X-Init-Secret` 头才能初始化租户
- `PUBLIC_BASE_URL` — 生产域名（如 `https://your-domain.com`），用来让 `init-tenant` 返回完整 `cronWebhookUrl`
- `VERCEL_PROTECTION_BYPASS` — Vercel 部署 + Preview Protection 时给 cron 走的 bypass key

`TENANT_CONFIG_KEK` / `TENANT_TOKEN_SIGNING_KEY` / `INIT_SECRET` 推荐：

```bash
openssl rand -base64 32
```

### `.env` 模板

```dotenv
VAPID_EMAIL=youremail@example.com
NEXT_PUBLIC_VAPID_PUBLIC_KEY=YOUR-PUBLIC-KEY
VAPID_PRIVATE_KEY=YOUR-PRIVATE-KEY
TENANT_CONFIG_KEK=YOUR-KEK-SECRET
TENANT_TOKEN_SIGNING_KEY=YOUR-TOKEN-SIGNING-KEY

# 可选
INIT_SECRET=YOUR-INIT-SECRET
PUBLIC_BASE_URL=https://your-domain.com
VERCEL_PROTECTION_BYPASS=YOUR_BYPASS_KEY
```

函数超时、响应头这类 Vercel 配置的写法可参考 [`tests/vercel.json.example`](https://github.com/Tosd0/ReiStandard/blob/main/tests/vercel.json.example)（它是 `tests/` 健康检查端点的部署配置，不是本包的部署模板）；环境变量用 `vercel env add` 或控制台配置，不写进 `vercel.json`。

## 相关链接（绝对 URL）

- [SDK Workspace 总览](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/README.md)
- [Client 包 README](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/client/README.md)
- [SW 包 README](https://github.com/Tosd0/ReiStandard/blob/main/packages/rei-standard-amsg/sw/README.md)
- [API 技术规范](https://github.com/Tosd0/ReiStandard/blob/main/standards/active-messaging-api.md)
- [Service Worker 规范](https://github.com/Tosd0/ReiStandard/blob/main/standards/service-worker-specification.md)


## 取消正在执行的生成与工具

任务被 `DELETE /cancel-message` 取消或被新任务顶替后，租约心跳发现任务已经失效，会中断正在等待的模型请求，阻止新的模型轮次、工具阶段和推送。`leaseHeartbeatMs` 默认仍为 30000；需要及时停止的交互应用可配置为 1000（每个正在执行的任务每秒续租一次）。这是跨请求的数据库检测，延迟取决于心跳和数据库响应，不承诺瞬时中断。自定义适配器需要支持 `claimTask` / `renewTaskLease`；关掉心跳时也关掉了这条主动检测路径。

`onBeforeFire`、`onLLMOutput`、`executeToolCalls` 的 context 以及 `onFireSettled` 回执新增：

- `signal: AbortSignal`：传给工具内部的 `fetch`，与工具自己的超时信号合并。任务被取消、或整条 fire 链用完 `totalTimeoutMs` 时它都会中止；后者任务按可重试失败收场，不算取消。
- `isCancelled(): boolean`：当前是否已收到取消信号。
- `throwIfCancelled(): void`：已取消时抛出 `code: 'TASK_CANCELLED'` 的错误。每个副作用开始前检查，工具 catch 中也要先调用它，以免取消被转成普通工具失败后继续执行。

```js
async function executeToolCalls(calls, ctx) {
  const results = [];
  for (const call of calls) {
    ctx.throwIfCancelled();
    const response = await fetch(toolUrl(call), { signal: ctx.signal });
    results.push({ tool_call_id: call.id, role: 'tool', content: await response.text() });
  }
  return results;
}
```

取消收尾使用 `onFireSettled({ status: 'cancelled', willRetry: false, error, ... })`，不是生成失败。应用应在这里释放资源、结算已发生的用量，避免发出失败提示或把未送达内容记为已回复。取消时已经开始写入的 outbox 批次会在写完后检查信号并撤掉未投递部分；已经发到客户端的消息仍由客户端处理。应用需要记录停止的任务身份，拦住迟到推送、补收以及尚未显示的本地内容。已完成的外部副作用无法撤销；不支持 AbortSignal 的工具也需要自己在执行步骤之间检查取消。

执行阶段的 `ctx.writeState`、`storeAttachment`、`scheduleTask`、`cancelTask`、`renewTask` 和 `emitResult` 会拒绝取消后新发起的操作。`onFireSettled` 的 `info.writeState` 和 `info.storeAttachment` 仍可用，供宿主释放锁、保存账单和取消记录等收尾，所有者及代次护栏仍生效；这两个方法不能用于继续生成阶段的业务动作。`emitResult` 仍受取消信号限制。已经开始的数据库写入不支持回滚，宿主仍需处理并发状态版本。

### Cloud data inventory and cleanup (D1)

Single-user D1 deployments expose `cloud-data-management` in `/capabilities`.
The management API lists actual cloud resources, including acknowledged outbox
rows, orphan state chunks and resources missing a local character. Cleanup uses
server previews, persistent operations and cron continuation. Owner retirement
fences future writes and in-flight task outputs; restoration is explicit and
returns the generation required on subsequent writes.

See the repository [cloud data management contract](../../../docs/cloud-data-management.md)
for routes, encrypted metadata, host `cloudData.resolveOwner` configuration,
retention, and upgrade requirements. Other adapters do not advertise this
capability. Use the matching client SDK management methods rather than composing
bulk deletes from the browser's local resource list.
