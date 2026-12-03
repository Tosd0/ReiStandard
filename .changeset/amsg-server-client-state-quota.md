---
"@rei-standard/amsg-server": minor
---

新增 `clientStateQuota`：按命名空间限制 `client_state` 占用的存储字节，超出时淘汰最久没用的条目

配置形如 `{ 命名空间: { maxStoredBytes } }`，单用户 server 与 Cloudflare Worker 都认。量的是落库字节（十六进制密文，约为原文两倍，大值连切片行一起算）。`PUT /client-state` 写完后，受限命名空间超过上限就按条目 `updated_at` 从旧到新整条淘汰（根行与切片行同一事务删除），同一请求写的 key 不淘汰，淘汰条数在 `data.evicted`；写入与 presence 续期都算「用过」。同一请求写进某个命名空间的内容合计就超过上限时，这些写入以 `STATE_QUOTA_EXCEEDED` 进 `data.rejected`、不落库。hook 的 `writeState()` 同样淘汰，自身超限时抛 `RangeError`（`code: 'STATE_QUOTA_EXCEEDED'`）。

不改表结构。每次写入受限命名空间多一次用量查询，有淘汰时再多一次删除。内置适配器只有 D1 实现；自定义适配器要支持需实现可选的 `getClientStateUsage` 与 `evictClientState`（见 `adapters/interface.js`）。`GET /capabilities` 新增 `client-state-quota`。
