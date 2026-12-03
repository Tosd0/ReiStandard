---
"@rei-standard/amsg-server": patch
---

云端数据清点：写入时 `resolveOwner` 返回 `{ owner: null, kind }`（明确没有归属）的资源，清点时直接用已存的分类，不再取切片、整份解密、重新问一遍 `resolveOwner`。`kind` 为空的资源照旧解密重判。
