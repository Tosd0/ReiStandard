---
"@rei-standard/amsg-server": patch
---

判断一次 `PUT /client-state` 是否超过 `clientStateQuota` 时，把只带哈希的条目也算进去

内容没变、只带 `valueSha256` 的条目按已占的存储字节数计入这次请求的合计。合计超过上限时，这个命名空间的写入逐条以 `STATE_QUOTA_EXCEEDED` 拒掉，与带完整 `value` 时一致；以前会照常写入，让命名空间停在上限以上。

请求里有这类条目、且命名空间配了配额时，写入前多一次用量查询。不用改表结构。
