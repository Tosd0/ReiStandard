---
"@rei-standard/amsg-client": minor
---

减少与 amsg-server 之间的传输量：请求和加密响应自动压缩、内容没变的大状态值不重传，并开放带加密和压缩的 `request()`

**传输压缩。** 服务端支持时，请求的加密信封和请求体自动 gzip，加密响应也可以压缩着回来；不支持的服务端照旧收到不压缩的请求。默认开启，`compression: false` 关闭，阈值、备用压缩函数和解压上限都可配。`putClientState()` / `syncClientState()` / `request()` 可以用 `compress: false` 只关某一次请求。每次压完都核对完整性，对不上就发原文；服务端读不懂压缩内容时自动不压缩重发一次。`deliver()` / `sendInstant()` / `consumeInstantStream()` 不变。

没传 `serverFeatures` 时，每个 `ReiClient` 会在后台多发一次 `GET /capabilities`，业务请求不等它。已经有能力清单的宿主用构造参数 `serverFeatures` 或 `setServerFeatures()` 传进来就不会多这一次；`getKnownServerFeatures()` 读当前值。

请求体这一层会带 `Content-Encoding` 请求头。跨域且自定义了 CORS 名单的部署要放行它才用得上；没放行也不影响请求：PUT / DELETE 会自动改发不压缩的，POST 在确认放行之前不压。确认放行了可以传 `compression: { http: true }`，POST 从第一次就压。

**`syncClientState(entries)`。** 用法同 `putClientState()`，4096 字节以上的值先只发哈希，服务端内容一致就不再上传，不一致的自动补发。需要服务端的 `client-state-value-hash`，没有时等同于 `putClientState()`。自己拼条目的可以用新导出的 `hashStateValue()` 给 `putClientState()` 传 `valueSha256`；`classifyClientStateWrite()` 对需要补发的条目返回新状态 `'value-required'`。

**给自定义路由用的方法。** `request(path, options)` 发一个带鉴权、加密和压缩的请求并解开响应；`encryptPayload()` / `decryptPayload()` 单独处理信封。

**`getMessage(uuid, { includeMetadata: false })`** 返回的任务不带 `metadata`。需要服务端的 `get-message-without-metadata`，没有时仍返回完整任务。
