---
"@rei-standard/amsg-client": minor
---

`syncClientState()` 新增 `shouldHash` 选项，由调用方决定哪些大条目先只发哈希

每次都变的大条目先发哈希总是白问一趟。传 `shouldHash: entry => boolean` 后，返回 `false` 的条目第一趟就发完整内容；同一批里有别的条目要补发时，它们不会再上传第二遍。`minHashBytes` 的体积门槛照样生效，不传 `shouldHash` 时行为不变。
