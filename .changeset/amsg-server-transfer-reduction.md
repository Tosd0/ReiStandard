---
"@rei-standard/amsg-server": minor
---

减少客户端与服务端之间的传输量：加密信封可以压缩，`GET /message` 可以不带 metadata，`client_state` 内容没变时可以只传哈希

**加密信封可以压缩。** 收加密 body 的端点自动识别先 gzip 再加密的信封，不用额外的头；解压后的上限沿用 `maxRequestBodyBytes`（默认 32MB），超了回 `413 REQUEST_BODY_TOO_LARGE`。请求头 `X-Response-Encrypted` 的值带 `gzip`（`true, gzip`）时，加密响应也压缩，不带时响应不变。`decryptPayload` 多一个可选的 `{ maxBytes }`，`encryptPayload` 多一个可选的 `{ gzip, gzipMaxBytes }`，新导出 `acceptsGzipEnvelope(headers)` 给自己包路由的宿主用。压缩响应花 CPU，所以明文超过 256KB（`DEFAULT_MAX_RESPONSE_GZIP_BYTES`）的响应不压，工厂配置 `maxResponseGzipBytes` 可调，`0` 表示一律不压。`createReiServer` 的 config 现在也认 `maxRequestBodyBytes`。`GET /capabilities` 新增 `envelope-gzip`。

**`GET /message?id=<uuid>&includeMetadata=false`** 返回的 `task` 不含 `metadata`。新增 `get-message-without-metadata`。

**`PUT /client-state` 的条目可以只带 `valueSha256`。** 库里内容一致时只推进时间戳、不重写 value，计入 `upserted` 和新字段 `data.unchanged`；对不上的不写，列进新字段 `data.valueRequired`，带完整 `value` 重发即可。不用这个功能的请求，响应形状不变。新增 `client-state-value-hash` 和逐条拒绝码 `INVALID_STATE_VALUE_HASH`。内置适配器里只有 D1 支持。

**升级后要补一列**：`client_state` 新增可空列 `value_hash`，`SCHEMA_VERSION` 变为 `4.1.0-client-state-value-hash`。D1 部署重跑一次 `ensureSchema()` / `initSchema()`（或 `POST /init-tenant`）才能用上哈希比对；没跑之前读写照常，只带哈希的条目一律要求补发完整 value。升级前写入的条目要再完整写一次才有可比对的标签。
