# amsg-server instant 流式预览 设计稿

日期：2026-11-24
状态：提案，未实现
基线：`feat/server-instant-background`（instant 落库后回 202，生成在 Durable Object 的 alarm 里跑）

## 这是啥

给 `messageType: 'instant'` 加一路流式预览：页面在前台时，客户端能一边等生成、一边看到 token 逐个冒出来；页面不在前台时，行为和现在完全一样，生成跑完、落收件箱、发 Web Push。

这里的「预览」指的是：边生成边推给前台页面的那份文字只用来显示，不算正式结果。正式结果仍然是生成结束后，经过拆句、hook、落收件箱这一整条链得出的那批消息，messageId 也是那一批的。前台页面拿到定稿后，用它替换掉预览。

## 用在什么时候

- 单用户 Cloudflare Worker 线（`createSingleUserCloudflareWorker`，带 `AMSG_INSTANT_TICK` 起跳器）。
- 用户发完消息停在聊天页面等回复，希望像普通聊天应用那样看到字一个个出来。

不覆盖的：

- 其他运行时（`dispatchInstant` 接 Node 进程等）。它们没有 Durable Object，没有一个「这条任务专属」的地方可以让客户端连上去，继续只走推送。
- 定时任务、cron 接手的 instant 任务。它们在 Worker 的 `scheduled()` 里跑，不经过 Durable Object，只走推送。
- `@rei-standard/amsg-instant` 包。

---

## 一、整体流程

1. 客户端 `POST /schedule-message`（`messageType: 'instant'`），服务端落库、叫醒起跳器、回 202。回包里多带一个流式连接用的地址和一次性 token。
2. 页面可见时，客户端用这个 token 连上这条任务的起跳器实例（WebSocket）。不可见就不连。
3. 起跳器在 alarm 里跑 `runTask`。调 LLM 时开 `stream: true`，每收到一段就推给连着的客户端。
4. 生成结束后照旧拆句、走 hook、落收件箱。起跳器向连接发 `done`，带上这批定稿消息的 messageId。
5. 客户端只在页面**当时可见**时回一个确认（ack）。服务端收到确认的那批不发推送；几秒内没收到确认（没连、断了、页面切走了），照常推送。

默认就是推送，只有拿到明确的确认才跳过。哪一步出岔子，最多是多推一次，由 Service Worker 按 messageId 去重，不会漏推。

---

## 二、生成侧：只换调 LLM 那一层

下游（拆句、抽思考过程、`onLLMOutput` 等 hook、工具循环、落收件箱）消费的都是一整份 chat completion 对象。流式版的调用在收流的同时把分片拼回同样形状的对象，返回值和现在的 `callLlm` 一致，下游不用改。多出来的只有一个回调，每收到一段增量就调一次，起跳器在回调里把增量推给客户端。

拼回完整对象时要处理的：

| 情况 | 处理 |
|---|---|
| 工具调用分片 | `delta.tool_calls` 按 `index` 合并，`arguments` 逐段拼接 |
| 思考过程字段 | 各家中转的字段名不同，`delta.reasoning_content` 和 `delta.reasoning` 都要认 |
| 中转无视 `stream: true`、直接回一整块 JSON | 按 `Content-Type` 判断，不是 `text/event-stream` 就走现有的非流式解析，这一轮没有预览 |
| 流中途断开或超时 | 按现有的上游失败处理，整轮重来 |

工具循环里每调一次 LLM 就是一轮预览。`onLLMOutput` 返回 `continue` 时这一轮整个作废，要通知客户端清掉（见第四节的 `reset`）。

## 三、下游为什么不边流边处理

拆句、发推送都要等整轮回答结束：

- **hook 要看完整回复才能做决定。** `onLLMOutput` 返回 `finish` 时，最终发哪几条是 hook 自己拼出来的；`continue` 会把这一轮扔掉重来；`tool-request` 要先去跑工具。要是边流边把句子发出去，hook 就没法再否决或改写已经发出去的内容。
- **`splitPattern` 是调用方传入的任意正则。** 后面来的字符可能改变前面的切法（比如多字符分隔符、带前瞻的写法）。只有完整文本切出来的结果才稳定。
- **重试会从头重新生成。** 出错重试、部署时被中断（见第六节）都会让生成从头再来，内容可能和第一遍不同。已经弹出去的通知收不回来。

至于后台时边生成边推送：用户不在前台，第一条通知早几秒弹出来没什么实际好处，代价却是上面三条都得破例。

### 前台预览怎么切气泡

预览切成几个气泡显示是客户端的事，定稿到了再整体替换。client 包提供两层：

1. **原始流式文本和每一轮的边界**（`snapshot` / `delta` / `reset` / `done`），接入方怎么显示都行。
2. **可选的切分工具**：规则和服务端拆句一致，默认按句末标点切，也能传入和任务相同的 `splitPattern`。客户端创建任务时就知道自己传了什么规则，没配 hook 的任务，预览和定稿切出来基本一致，替换时几乎不跳。这份拆句逻辑在 client 包里单独放一份，和服务端的保持同步，不让 client 依赖 server 包。

配了 `onLLMOutput` hook 的任务，最终发哪几条由 hook 决定，client 包的工具无从得知。这种情况下，接入方把 hook 里的分句逻辑抽成一个纯函数，服务端 hook 和客户端预览共用同一份，预览就能和定稿对上。hook 还会改写、合并或丢掉部分内容的话，替换时仍会有跳动，这部分由接入方按自己的 hook 取舍。

## 四、转发通道：起跳器实例 + WebSocket

起跳器本来就是一条任务一个 Durable Object 实例，生成也在它的 alarm 里跑。让客户端直接连上这个实例，增量就近从这里推出去。

接入用 WebSocket Hibernation API（`state.acceptWebSocket` / `getWebSockets` / `webSocketMessage`）。起跳器现在是不继承 `DurableObject` 基类的普通类，实验确认这种写法照样能用 Hibernation（见第九节），不需要为此引入 `cloudflare:workers`。

选 WebSocket 而不用流式 HTTP 响应（SSE），是因为确认要走上行。SSE 只能下行，确认得另开一个 POST 端点；而且 SSE 断开时，服务端不一定能马上察觉。

### 帧格式

服务端 → 客户端：

| 事件 | 内容 | 什么时候发 |
|---|---|---|
| `snapshot` | 这一轮到目前为止的全部预览文本 | 客户端（重新）连上时先发一次 |
| `delta` | 新增的一段文本（含思考过程分片） | 每收到一段上游增量 |
| `reset` | 无 | 这一轮作废：alarm 重试、hook 返回 `continue` |
| `done` | 这批定稿消息的 messageId 列表 | 定稿已经落收件箱 |

客户端 → 服务端：

| 事件 | 内容 | 什么时候发 |
|---|---|---|
| `ack` | 收到的 messageId 列表 | 收到 `done`，并且页面当时可见 |

### 帧加密

两个方向的每一帧都用 userKey 加密，格式与现有的加密响应体一致：帧内容是 `{ "encrypted": true, "version": 1, "data": { iv, authTag, encryptedData } }`，`data` 由 `encryptPayload` 生成（AES-256-GCM，每帧随机 12 字节 IV），解开后是上面表格里的事件 JSON。客户端复用 client 包现有的解密逻辑。

- 加密在生成链里做。投递链本来就要为落收件箱派生 userKey，增量回调拿到的是同一把钥匙，起跳器只负责转发密文，不用另外拿 masterKey。
- 上行的 `ack` 同样加密。AES-GCM 自带完整性校验，服务端能解开，就说明这条确认出自持有 userKey 的客户端。这一点很重要：「跳过推送」是由确认触发的，确认要是能伪造，知道任务 uuid 的人就能把别人的推送压掉。
- 每帧多出约 40 字节的 IV 和校验值，加上 base64 带来的约三分之一体积膨胀。上游分片很碎时，起跳器把几十毫秒内到达的增量合并成一帧再加密发出，帧数和开销都能压下来。
- 同一把 userKey 下随机 IV 的安全余量是 2^32 次加密量级，逐帧加密离这个量级还很远。

### 鉴权

浏览器的 WebSocket 构造函数不能带自定义请求头，所以现有的 `X-Client-Token` 用不了。做法是：schedule-message 叫醒起跳器时生成一个随机 token，存进这条任务的实例存储，放在 202 回包里返回；客户端把它放在 `Sec-WebSocket-Protocol` 里传，实例比对通过后回传同一个子协议。token 只对这一条任务有效，任务结束时随实例存储一起清掉。放在子协议里而不放在 URL 查询参数里，是为了不让它出现在访问日志里。

token 管的是「谁能连上来」，帧加密管的是「连上来的人能不能看懂、能不能发有效的确认」，两层各管一件事。光有加密、没有 token 的话，谁都能连上来占着连接、收一堆看不懂的密文；光有 token、没有加密的话，token 一旦泄露，内容和确认就都没有保护。

### 预览缓存

预览文本攒在实例内存里，用来给重新连上的客户端发 `snapshot`。实验显示每收到一段就写一次存储也不影响推送延迟，所以可以每隔若干段把进度写一次存储，实例被重建后 `snapshot` 不至于全丢。

## 五、推不推送：服务端看确认，不交给 Service Worker

另一种做法是：服务端照常推送，由 Service Worker 收到后检查页面在不在前台，在就不弹通知。这条路只在 Chrome 上走得通：

| 浏览器 | 收到推送但不弹通知 | 依据 |
|---|---|---|
| Chrome | 同源有可见标签页时豁免；没有时先扣静默配额，用完由浏览器代弹一条默认通知 | Chromium `push_messaging_notification_manager.cc` |
| Firefox | 按配额计；弹了通知的推送不扣，同源标签页开着会重置配额 | MDN Push API；Firefox `PushService` / `PushRecord` 源码 |
| Safari / iOS | 没有前台豁免，静默推送累计 3 次吊销订阅 | WebKit 博客 *Meet Web Push*；`WebPushDaemonConstants.h` 的 `maxSilentPushCount` |

而且 iOS 上，被推送唤起的 Service Worker 调 `clients.matchAll` 会返回空列表（WebKit bug 268797），即使页面正开着也判断不出来。

所以改由服务端决定：页面可见并且确认收到了，才跳过推送；Service Worker 那边收到推送一律弹通知。几点细节：

- **客户端只在页面可见时回确认。** 页面不可见时，就算连接还在也不回。
- **页面切到后台（`visibilitychange` 变成 hidden）时，客户端主动断开连接，回到前台再重连。** Android Chrome 在后台可能一直不断开连接，服务端要是拿「还连着」当「用户在看」，就会漏推。iOS 则相反，进后台几秒就断，常常收不到关闭事件。所以只认确认，不认连接状态。
- **确认最多等 3 秒**，从发出 `done` 时开始算，超时就按没确认处理。发 `done` 的时候一个连接都没有，就不等，直接推送。取 3 秒是两头折中：再短的话，网络一抖确认就赶不上，白推一次；再长的话，用户切到后台时通知会晚到。
- 跳过推送接在 `lib/push-policy.js` 的 `shouldSendPush` 后面，多一个「这条已被前台确认」的条件。被确认的那几条 outbox 行同时标上 `delivered_at`，客户端下次补拉时不会再拿到。

## 六、失败与边界

| 情况 | 会发生什么 | 处理 |
|---|---|---|
| alarm 抛错 | socket 不断开；约 2 秒后 Cloudflare 重试 alarm，生成从头再来 | 重试开始时发 `reset` |
| 重新部署，生成还没跑完 | 部署后前 300 秒照常推；约 300 秒时强制换代码，socket 异常断开（1006），alarm 被中断；约 10 秒后 alarm 用新代码重试 | 客户端断线重连；没确认就照常推送 |
| 部署后被中断的那次重试 | 被中断那一轮的租约还没过期（心跳每 30 秒续到「当前时间 + 10 分钟」），重试领不到任务，起跳器当作正常结束并清空存储，任务等租约过期后由 cron 接手 | 见下方说明 |
| 网络抖动断线 | 线上实验出现过一次原因不明的断线，重连后接着收的仍是同一轮生成 | 重连时先发 `snapshot` |
| 页面一直没连 | 跟现在一样 | 推送 |

**被重置后的租约。** 这一条和流式无关，在现有 instant 路径上单独处理（分支 `claude/instant-lease-reclaim-72ede4`）：

- 示例的 wrangler 配置把 Durable Object 的代码更新延迟设为 900 秒（`code_update_strategy.max_delay`），部署时正在跑的生成能在旧代码上跑完；
- 起跳器把占位用的租约 token 存进实例存储，alarm 重试时用同一个 token 领回自己上一轮的租约，不用等租约过期再交给 cron。

和流式相关的只有一点：重试领回租约后，生成从头再来，客户端会先收到 `reset`。任务真的交给 cron 的话（比如租约被别人占着），cron 不经过起跳器，这条任务就只有推送，没有预览。

## 七、能力声明与兼容

- capabilities 返回的 `features` 里加一项流式预览的能力标记，只有单用户 Cloudflare Worker 并且配了起跳器时才追加（做法同 `cloud-data-management`：不进固定的 `SERVER_FEATURES`，按条件拼进返回值）。客户端据此决定连不连。
- 202 回包新增的字段只在声明了这项能力时出现，不认识它的旧客户端照旧只收推送，不受影响。
- 收件箱、推送、Service Worker 去重的现有行为都不变。

## 八、成本

- Durable Object 按活跃时长计费，alarm 本来就在跑，挂着 socket 不额外增加时长。
- 客户端发上来的 WebSocket 消息按 20:1 折算成请求数，这里每轮只有一条确认，可以忽略。
- 定期写进度会增加存储写入次数，频率可调。

## 九、实验记录

实验用的 Durable Object 照起跳器的写法：普通类、`constructor(state, env)`、不 import `cloudflare:workers`，`compatibility_date = "2024-09-23"`（和 `examples/cloudflare-single-user` 一致）。假 LLM 每 300ms 吐一个 OpenAI 格式的分片，客户端是 Node 的 WebSocket，记录每条消息的收到时间。本地用 `wrangler dev`（wrangler 4.158.0），线上部署在一个临时账号，测完已删除。

| 验证项 | 本地 | 线上 |
|---|---|---|
| 普通类能否使用 Hibernation（`acceptWebSocket` + `webSocketMessage`） | 能，ping/pong 往返 2ms | 能 |
| alarm 跑到一半时能否接入新连接、处理消息 | 能，接入后收到的是后半段 | 能 |
| 在 alarm 里推送增量的延迟与间隔 | 1–7ms，间隔稳定在 300ms | 间隔稳定，跟上游节奏一致 |
| 每段增量写一次存储，推送是否被拖慢 | 否 | 否，和不写存储的那组看不出区别 |
| alarm 抛错后 socket 是否断开 | 不断开，约 2 秒后重试，从头重推 | 不断开，约 2.4 秒后重试，从头重推 |
| 400 秒长生成中途重新部署 | 本地测不了 | 三轮都在部署后约 300 秒断开（1006）；实例存储记录显示 alarm 被中断，约 10 秒后以 `retryCount=1` 重跑 |

线上的延迟绝对值受本机和 Cloudflare 之间的时钟偏差影响（约 −180ms），只用来做组间对比。

没有验证的：

- 浏览器端行为（iOS 后台断线时机、可见时才回确认的实际效果），实验只用了 Node 客户端；
- 第六节里租约冲突导致晚到的那一条，结论来自读 `run-tick.js` 和 `adapters/d1.js`，没有在真实起跳器上端到端跑过；
- 线上那次原因不明的断线，可能和本机代理有关。

## 十、已定事项

- 流式帧用 userKey 加密（见第四节「帧加密」）。
- 确认最多等 3 秒（见第五节）。
- 前台预览：client 包提供原始流式文本和可选的切分工具；配了 hook 的接入方在客户端复用自己的分句函数（见第三节「前台预览怎么切气泡」）。
- 部署导致晚到的问题单独修，不和流式预览一起做（分支 `claude/instant-lease-reclaim-72ede4`）。

## 参考资料

- Cloudflare：[Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)（input / output gate）、[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)、[Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)、[WebSockets best practices](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)、[Deferred code updates](https://developers.cloudflare.com/changelog/post/2026-10-30-durable-objects-deferred-code-updates/)、[Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- Chrome：[Page Lifecycle API](https://developer.chrome.com/docs/web-platform/page-lifecycle-api)、[push_messaging_notification_manager.cc](https://source.chromium.org/chromium/chromium/src/+/main:chrome/browser/push_messaging/push_messaging_notification_manager.cc)
- Firefox：[MDN Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API)
- WebKit：[Meet Web Push](https://webkit.org/blog/12945/meet-web-push/)、[bug 268797](https://bugs.webkit.org/show_bug.cgi?id=268797)
