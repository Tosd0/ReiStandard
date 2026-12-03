---
"@rei-standard/amsg-server": minor
---

新增 `POST /client-state/presence`：查一批 key 在云端在不在，可选给还在用的条目续期

请求体（加密信封，与 `PUT /client-state` 同一套头）解密后是 `{ namespace, keys, touchOlderThanMs? }`，响应明文 `{ present: [{ key, updatedAt }], missing: [key] }`。只看 key 和时间戳、不读 value 也不解密：present 表示此刻 `GET` 读得出完整值（大值切片缺了算 missing），密文解不开的条目同样报 present。带 `touchOlderThanMs` 时，present 且比它旧的条目连同切片一起把 `updated_at` 改成服务端当前时刻，`clientStateTtl` 清理不再扫到它们。

内置适配器只有 D1 实现，其他返回 `501 CLIENT_STATE_PRESENCE_NOT_SUPPORTED`；自定义适配器要支持需实现可选的 `getClientStateStamps` 与 `touchClientState`（见 `adapters/interface.js`）。`GET /capabilities` 新增 `client-state-presence`。
