---
"@rei-standard/amsg-server": minor
---

hook 的 `readState(namespace, { keys })` 一次读多个 key

只返回存在且分块齐全的条目，库里只查两次（根行一次、分块切片一次），不随 key 数增长，读一批大值不会撞上 Cloudflare 免费套餐每次调用 50 次 D1 查询的上限。D1 适配器的 `getClientState` 新增 `keys` / `keyPrefixes` 选项；`GET /capabilities` 新增 `read-state-keys`。
