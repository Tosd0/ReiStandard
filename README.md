# ReiStandard

**主动消息 API 标准**：让纯前端项目（小手机类）也能可靠地推定时 / 即时消息。端到端加密、Serverless 部署、三包接入。一个数据库就能持续跑，全程免费。同一仓库下还收录 **Blob 存储标准**：图片 / 音频等二进制走令牌化存储，业务字段只留一个短令牌。

## 📦 包

| 包 | 用途 |
|---|---|
| [`@rei-standard/amsg-shared`](./packages/rei-standard-amsg/shared/README.md) | 推送 schema（`AmsgPush` 判别联合 + builders + 类型守卫） |
| [`@rei-standard/amsg-server`](./packages/rei-standard-amsg/server/README.md) | 服务端：即时 / 定时 / 周期消息、服务端收件箱、fire-time hooks |
| [`@rei-standard/amsg-instant`](./packages/rei-standard-amsg/instant/README.md) | 无数据库的一次性即时推送（维护态） |
| [`@rei-standard/amsg-client`](./packages/rei-standard-amsg/client/README.md) | 浏览器 SDK：加密、请求封装、Push 订阅、deliver() 送达裁决 / SSE consumer |
| [`@rei-standard/amsg-sw`](./packages/rei-standard-amsg/sw/README.md) | Service Worker：推送展示、离线队列、delivery dedupe |
| [`@rei-standard/blob-store`](./packages/rei-standard-blob-store/README.md) | 令牌式 Blob 存储——二进制进 IndexedDB，业务字段只留 `blobref:` 令牌；含孤儿 GC 与 `/react` hook |

`amsg-shared` 是依赖图最底层：其他四个 amsg 包都依赖它，反过来不行；它本身零运行时依赖。

**服务端用 `amsg-server`**：即时、定时、周期三种消息都在里面，单用户线（一个 Cloudflare Worker + D1）还带服务端收件箱——每条 payload 发出去之前先落一行，客户端上线补拉，一条不少。`amsg-instant` 是无后端场景的产物，现在是维护态：没有数据库也就没有收件箱，push 漏掉的内容补不回来；已经在用的部署照常工作，新接入不从它起步。

### 版本与发布

版本号、CHANGELOG 与发布由 [Changesets](https://github.com/changesets/changesets) 管理。六个包各自独立版本（不绑成同一个号）。发布流程见 [`RELEASING.md`](./RELEASING.md)：写 changeset → 合到 `main` → CI 开「Version Packages」PR，合并该 PR 即发版。

**安装最新版（`latest` dist-tag）**：

```bash
npm install @rei-standard/amsg-shared @rei-standard/amsg-instant @rei-standard/amsg-server @rei-standard/amsg-sw @rei-standard/amsg-client @rei-standard/blob-store
```

预发布版会发到 `next` dist-tag，流程见 [`RELEASING.md`](./RELEASING.md)。从 `@rei-standard/amsg-server` 3.x 升级到 4.0.0 请先阅读 [server README 的「从 3.x 升级到 4.0」](./packages/rei-standard-amsg/server/README.md#从-3x-升级到-40)，从 2.x 升级见同一份 README 的[「从 2.x 升级」](./packages/rei-standard-amsg/server/README.md#从-2x-升级)。

## 推送 schema

每条推送用三个互不影响的维度描述："用什么方式发出去"（dispatch）、"属于哪个业务"（business）、"载荷里装的是什么"（content）。三者拆开，给某一个维度加新值时，另外两个不用动。

| 轴 | 字段 | 取值 | 由谁定 |
|---|---|---|---|
| Dispatch | `messageType` | `instant` / `fixed` / `prompted` / `auto` | 包（固定枚举） |
| Business | `messageSubtype` | 任意字符串 | 调用方（自由命名） |
| Content | `messageKind` | `content` / `reasoning` / `tool_request` / `error` / `result` | 包（固定枚举） |

外加一个 `source: 'instant' | 'scheduled'` —— 路由来源（`messageType: 'instant'` 配 `'instant'`，其余三种定时 `messageType` 配 `'scheduled'`）。

**`messageKind` 五种值**（载荷里到底是什么）：

- `content` —— 最终面向用户的文本片段。携带 `message`、可选 `messageIndex` / `totalMessages`（N 段分句 burst 用）、`title`、`contactName`、`avatarUrl` 等。
- `reasoning` —— LLM 的思考过程（`choices[0].message.reasoning_content`）。携带 `reasoningContent`。**不带** `messageIndex` / `totalMessages`，因为推理是一轮 LLM 一条，不是分句 burst。
- `tool_request` —— Agentic loop 钩子返回的工具调用请求。携带 `toolCalls`（OpenAI `tool_calls` 透传形状），客户端执行后通过 `/continue` 恢复。
- `error` —— 生产端诊断错误（如 `HOOK_THREW` / `LOOP_EXCEEDED`）。携带 `code`、`message`、可选 `iteration`、`llmStatus`、`providerCode`。
- `result` —— 宿主自定义的一条结果（由 `amsg-server` 的 `ctx.emitResult()` 等产出）。携带必填 `resultKind`，可选 `title`、`body` 以及任意宿主自定义字段。

**`messageType` 四种值**（怎么发出来的）：

- `instant` —— 一次性即时推送（`amsg-server` 的即时消息路径或 `amsg-instant`）。总是配 `source: 'instant'`。
- `fixed` —— 固定文本的定时任务（`amsg-server`，无 LLM）。
- `prompted` —— LLM 生成 + 定时调度（`amsg-server` 的 prompted 路径）。
- `auto` —— LLM 生成 + 自动周期（`amsg-server` 的 auto 路径）。

后三种 `messageType` 总是配 `source: 'scheduled'`。

**`messageSubtype`** 是调用方自有命名空间，框架不解读、不强约束格式（producers 默认填 `'chat'`）。业务侧爱怎么切就怎么切。

**`sessionId` 不变性**：同一个 LLM 轮次内自动发出的 `ReasoningPush` 和后续 `ContentPush` burst 共享同一个 `sessionId`；agentic-loop 路径下，同一个 `/instant` 请求的所有 iteration 也共享一个 `sessionId`。客户端可以靠 `sessionId` 把"思考中"UI 和真正回复拼回到同一条消息上。

字段表、builders（`buildContentPush` / `buildReasoningPush` / `buildToolRequestPush` / `buildErrorPush` / `buildResultPush`）、类型守卫（`isContentPush` / `isReasoningPush` / …）与常量（`MESSAGE_KIND` / `MESSAGE_TYPE` / `PUSH_SOURCE`）的完整说明见 [`packages/rei-standard-amsg/shared/README.md`](./packages/rei-standard-amsg/shared/README.md)。

## 🚀 接入

1. 服务端：打开 [`amsg-server` README](./packages/rei-standard-amsg/server/README.md)，里面有两条部署线的差异、环境变量、各平台 (Cloudflare / Netlify / Vercel / Node) 的适配器。新接入走单用户线（Cloudflare Worker + D1）。
2. 浏览器：装 `amsg-client` 和 `amsg-sw`，按 [Service Worker 规范第 0 章](./standards/service-worker-specification.md#0-快速接入路径推荐使用-sdk-包) 的最小示例接——装 Service Worker，订 Web Push 并 `putPushSubscription()` 登记订阅（不登记就一条推送都收不到）。
3. **应用启动时拉一次收件箱**（`getOutbox()` → 处理 → `ackOutbox()`）：到了客户端不会弹通知的内容（思考过程、工具请求、错误）只落收件箱、不发推送，少了这步就等于没有。写法见 [`amsg-client` README 的「上线补一次收件箱」](./packages/rei-standard-amsg/client/README.md#上线补一次收件箱)。

```bash
# 服务端
npm install @rei-standard/amsg-server

# 浏览器
npm install @rei-standard/amsg-client @rei-standard/amsg-sw
```

单用户线用 Cloudflare D1，不用装数据库驱动；多租户线的驱动按 `amsg-server` README 提示二选一（`@neondatabase/serverless` 或 `pg`）。

## 🗂 仓库布局

```text
ReiStandard/
├── standards/                    # 权威规范文本（amsg 端点与字段、Blob 存储契约）
├── packages/                     # 6 个发布到 npm 的 SDK 包
│   ├── rei-standard-amsg/        # 主动消息 API 标准（5 个包）
│   │   ├── shared/               # 推送 schema（最底层，其他包都依赖）
│   │   ├── server/               # 即时 / 定时 / 周期消息 + 服务端收件箱
│   │   ├── instant/              # 无数据库的一次性即时推送（维护态）
│   │   ├── client/               # 浏览器 SDK（加密、请求封装、Push 订阅）
│   │   └── sw/                   # Service Worker（推送展示、离线队列）
│   └── rei-standard-blob-store/  # 令牌式 Blob 存储（IndexedDB + 孤儿 GC）
├── examples/                     # 手动接入示例（不用 SDK 包时的备用路径）
├── tests/                        # 手动 E2E 冒烟脚本（打真实部署验证，不接 CI）
├── scripts/                      # 仓库自检脚本（ESM 语法 / 包管理器检查）
└── docs/                         # 本地测试、生产监控
```

## 📖 文档

- [API 技术规范](./standards/active-messaging-api.md) — 端点、字段、错误码、鉴权
- [Service Worker 规范](./standards/service-worker-specification.md) — SW 行为、消息协议、兼容性
- [Blob 存储规范](./standards/blob-storage.md) — 令牌与 id 格式、适配器契约、GC 安全阀、内容查重、备份互操作
- [手动接入示例](./examples/README.md) — 不用 SDK 包的备用路径（**滞后于最新 SDK 字段**，新接入请用包）
- [本地测试](./docs/TEST_README.md) · [生产监控](./docs/VERCEL_TEST_DEPLOY.md)

## ⚠️ 文档维护原则

本仓库是技术标准仓库。字段名、端点路径、数据结构、错误代码一旦定下来，除非修 bug 或经过评审，不应随意更改。发现问题请提 Issue 或在群里讨论。

## 🤝 参与改进

接入过程中如果发现 SDK 应该暴露的能力没暴露、接口设计不合理、或者处理方式有问题，**可以直接向我们反馈，以免花功夫在应用层绕过或被迫 monkey-patch**。

- 小修改、明显的 Bug → 直接提 PR
- 大改动、需要讨论的设计变更 → 先开 Issue 聊

这个项目就是在更多的 Issue 和 PR 中成长的。目前的设计虽然在项目中跑通了，但可能不足以覆盖所有的项目需要的能力。比起各自 fork 魔改，还希望大家把问题推回上游，以便所有人的开发和项目未来更成熟的发展！🥰

## 📄 许可

双许可，按内容类型区分：

- **代码**（`packages/`、`examples/`、`scripts/`、`tests/` 等全部代码与配套文件）：[MIT](./LICENSE)。与 npm 上各包 `package.json` 声明一致。
- **标准文档**（`standards/` 下的规范文本）：[CC BY-NC-SA 4.0](./standards/LICENSE)（署名 - 非商业 - 相同方式共享）。

## 👥 致谢

本标准基于 Whale 小手机、糯米机 的主动消息实现经验。特别感谢：汤圆、脆脆机、koko、糯米机、33 小手机、Raven、toufu、菲洛图等老师的小手机项目的积极参与和支持。
