---
"@rei-standard/amsg-shared": minor
"@rei-standard/amsg-server": minor
"@rei-standard/amsg-instant": patch
---

单次 LLM 请求的默认超时从 300 秒放宽到 600 秒

请求是非流式的，要等完整响应回来。推理模型思考得久、或上游排队时，300 秒会把本来能完成的生成掐断，然后整条重跑。

| | 以前 | 现在 |
|---|---|---|
| `callLlm` 默认超时（shared） | 300 秒 | 600 秒，新导出 `DEFAULT_LLM_TIMEOUT_MS` |
| instant 单次调用 | 300 秒 | 600 秒 |
| server agentic 循环每轮上限 | `min(300 秒, 剩余总预算)` | `min(600 秒, 剩余总预算)`；`totalTimeoutMs` 默认仍是 240 秒，不调大它的话每轮实际上限不变 |
| 一次性长租约（心跳关掉或适配器不支持续租时） | 默认 10 分钟 | 默认 12 分钟（单次调用上限 + 2 分钟），`DEFAULT_CLAIM_LEASE_MS` 随之变化 |

心跳续租可用时（D1 适配器默认如此）租约行为不变。
