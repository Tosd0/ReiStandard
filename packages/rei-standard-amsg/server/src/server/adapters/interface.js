/**
 * Database Adapter Interface
 *
 * Defines the contract that every database adapter must fulfil.
 * Implementations live in ./neon.js, ./pg.js, etc.
 */

/**
 * @typedef {Object} TaskRow
 * @property {number}  id
 * @property {string}  user_id
 * @property {string}  uuid
 * @property {string}  encrypted_payload
 * @property {string}  message_type
 * @property {string}  next_send_at
 * @property {string}  status
 * @property {number}  retry_count
 * @property {string}  [created_at]
 * @property {string}  [updated_at]
 * @property {string|null} [retry_after]
 *   退避时刻。投递链路读的行（getPendingTasks / getTaskByUuidOnly）必须带上
 *   它，读接口返回的行（getTaskByUuid / listTasks）不带。
 * @property {string|null} [last_error]
 *   上一次投递失败的脱敏摘要（JSON 串）。读接口返回的行才带。
 *
 * 两条链路各要一套列，内置适配器统一从 adapters/schema.js 的
 * `TASK_DELIVERY_COLUMNS` / `TASK_DETAIL_COLUMNS` 取，三种方言共用一份。
 */

/**
 * @typedef {Object} InsertTaskParams
 * @property {string}  user_id
 * @property {string}  uuid
 * @property {string}  encrypted_payload
 * @property {string}  next_send_at
 * @property {string}  message_type
 */

/**
 * @typedef {Object} InitSchemaResult
 * @property {number} columnsCreated
 * @property {number} indexesCreated
 * @property {number} indexesFailed
 * @property {Array}  columns
 * @property {Array}  indexes
 */

/**
 * @typedef {Object} DbAdapter
 * @property {() => Promise<InitSchemaResult>} initSchema
 *   Create the scheduled_messages table and all indexes.
 * @property {() => Promise<{ tables: Record<string, string[]>, indexes: string[], triggers?: string[] }>} [describeSchema]
 *   （可选）活库里现在实际有哪些表 / 列 / 索引 / 触发器，只读不写。`triggers`
 *   可以不回，不回时触发器这一项不查。
 *   `getSchemaVersion` / `ensureSchema`（lib/schema-version.js）拿它跟这一版
 *   需要的清单对照；不实现的适配器调那两个函数会抛错。内置只有 D1 实现。
 * @property {() => Promise<void>} dropSchema
 *   Drop the scheduled_messages table (CASCADE).
 * @property {(params: InsertTaskParams) => Promise<TaskRow>} createTask
 *   Insert a new task row and return the created record.
 * @property {(uuid: string, userId: string) => Promise<TaskRow|null>} getTaskByUuid
 *   Fetch a single pending task by uuid + user_id.
 * @property {(uuid: string) => Promise<TaskRow|null>} getTaskByUuidOnly
 *   Fetch a single pending task by uuid only (used by `runTask`).
 *   返回的行要和 `getPendingTasks` 是同一套列（`TASK_DELIVERY_COLUMNS`）：
 *   `runTask` 拿这一行走同一条投递链，少了 `retry_after`，退避守卫读到的永远
 *   是 undefined，还在等重试的任务会被当场再跑一遍。
 * @property {(uuid: string) => Promise<{ status: string }|null>} [getTaskStatusByUuidOnly]
 *   （可选）这条 uuid 现在是什么状态——不限用户，也不限状态。`runTask` 用它
 *   把「这条已经跑完进终态了」和「压根没这条」分开回报；不实现时两种都归
 *   `not_found`。
 * @property {(taskId: number, updates: Object, cloudGuard?: Object|null, options?: { leaseToken?: string|null }) => Promise<TaskRow|null>} updateTaskById
 *   Partially update a task row by its numeric id.
 *   实现了 `claimTask` 的适配器还要认 `lease_until` 和 `retry_after`（含写
 *   null）：投递收尾时 runScheduledTick 用前者把租约放掉，用后者写/清投递失败
 *   的退避时刻。
 *   `options.leaseToken`（可选）：带上时只改 `lease_token` 仍等于它的行，改不到
 *   回 null——这是投递收尾的写，租约过期后行被别的 tick 接手了就不该再落下去
 *   （见 claimTask 的 leaseToken）。忽略这个参数的适配器退回按 id 直写。
 * @property {(uuid: string, userId: string, encryptedPayload: string, extraFields?: Object) => Promise<TaskRow|null>} updateTaskByUuid
 *   Update a pending task's encrypted_payload (and optional index fields) by uuid + user_id.
 * @property {(taskId: number, options?: { leaseToken?: string|null }) => Promise<boolean>} deleteTaskById
 *   Delete a task by numeric id. Returns true if a row was affected.
 *   `options.leaseToken`（可选）：语义同 updateTaskById——只删 `lease_token` 仍
 *   等于它的行（一次性任务送达后的收尾删行走这里）。
 * @property {(uuid: string, userId: string) => Promise<boolean>} deleteTaskByUuid
 *   Delete a task by uuid + user_id. Returns true if a row was affected.
 * @property {(limit?: number) => Promise<TaskRow[]>} getPendingTasks
 *   Fetch pending tasks whose next_send_at <= NOW(), ordered ASC.
 *   跳过两种还不该动的行：租约没到期的（`lease_until`，有人正在跑）、退避没到
 *   点的（`retry_after`，上次投递失败在等重试）。两列都是空或已过期才算待发。
 * @property {(taskId: number, expectedNextSendAt: string|Date, leaseUntil: string|Date, serializeGroup?: string|null, cloudGuard?: Object|null, options?: { leaseToken?: string|null, userId?: string|null }) => Promise<boolean>} [claimTask]
 *   领取一条到点的任务，返回是否领到。cron 每分钟一跳而一次投递可能跑几分
 *   钟，runScheduledTick 靠它保证同一行同时只被一个 tick 跑。
 *   三个条件同时成立才领得走：行仍是 pending；`lease_until` 为空或已过期
 *   （没别人正在跑）；`next_send_at` 还等于 `expectedNextSendAt`（读这行时
 *   拿到的值，用户中途改了排期就不发了）。领到就把 `lease_until` 写成
 *   `leaseUntil`，`next_send_at` 不动。
 *   传了非空 `serializeGroup` 时还多一个条件：同一分组里没有别的行拿着未到期
 *   的租约（同一分组同时只跑一条，`runScheduledTick` 的 `serializeBy` 用）。
 *   领到时把这个值写进 `serialize_group` 列。判定和占位必须在同一条语句里，
 *   「先查再占」中间的空档会让两个 tick 同时进同一个分组。
 *   自定义适配器可以不实现（runScheduledTick 会退回不占位的行为，代价是慢
 *   任务可能被下一跳重复触发）；实现了但忽略第四个参数的，分组串行退化成只在
 *   同一跳内生效。
 *   `options.leaseToken`（可选）：这份租约的归属标识（调用方每次占位现生成的随
 *   机串），领到时写进 `lease_token` 列。之后的 renewTaskLease / updateTaskById /
 *   deleteTaskById 都带同一个值比对，所以租约过期后行被别的 tick 接手时，原执行
 *   者迟到的心跳和收尾写库会落空，而不是把接手者的租约续上或改掉。
 *   行上的 `lease_token` 已经等于传入的值时，`lease_until` 没过期也领得走：调用
 *   方复用自己上一轮的 token（起跳器在 alarm 重试时这么做，见
 *   cloudflare/instant-tick.js），就能领回自己那份没放掉的租约。不支持这一条的
 *   适配器只认空着 / 已过期的租约，调用方领不到就等租约过期。忽略这个参
 *   数（以及下面三个方法上的同名参数）的适配器退回今天的行为：心跳只看
 *   `lease_until` 非空，写库按 id 直写。
 *   `options.userId`（可选）：这行的 user_id。带 cloudGuard 的写要按它做归属断
 *   言，调用方手里有就直接传，适配器不用再先 SELECT 一次。
 * @property {(userId: string, opts: {status?: string, limit?: number, offset?: number}) => Promise<{tasks: TaskRow[], total: number}>} listTasks
 *   List tasks for a user with optional filters and pagination.
 *   排序要带主键作 tie-breaker（`ORDER BY next_send_at ASC, id ASC`）：同一触
 *   发时刻的几行只按时间排，翻页时它们在两页之间的归属不稳定，会重复或漏行。
 * @property {(days?: number) => Promise<number>} cleanupOldTasks
 *   Delete completed / failed tasks older than `days` (default 7).
 *   runScheduledTick 每跳都调；内置适配器一次最多删 `CLEANUP_BATCH_LIMIT`
 *   （adapters/schema.js，100）条，积压多的话后面几跳接着清。
 * @property {(uuid: string, userId: string) => Promise<string|null>} getTaskStatus
 *   Return the status string of a task (used to distinguish 404 from 409).
 * @property {(userId: string, entries: Array<{namespace: string, key: string, value?: string, updatedAt: number, valueHash?: string|null, keepValue?: {updatedAt: number, valueHash: string, chunkNamespace?: string, chunkKeyPrefix?: string, chunkCount?: number}}>, cleanups?: Array<{namespace: string, key?: string, keyPrefix?: string, updatedAt: number}>, now?: number) => Promise<{upserted: number, skipped: number, outcomes?: boolean[], cleanupOutcomes?: Array<boolean|null>}>} [upsertClientState]
 *   (optional; single-user/D1 only) Batch upsert of client state, last-write-wins on updatedAt.
 *   `cleanups` 先于 upsert 在同一事务里删旧行，两种形态：带 `keyPrefix` 的按 key 前缀删（清理大值
 *   旧写入留下的切片行，见 lib/state-chunks.js），带 `key` 的删这一个 key（删整条状态；前缀会连带
 *   删掉同前缀的兄弟 key）。两种都只删 `updated_at <= updatedAt` 的行。自定义 adapter 忽略前缀形态
 *   只损失存储卫生；忽略精确 key 形态则删不掉状态，`ctx.writeState()` 的删除会失效。
 *   `now` 是服务端当前时刻（epoch 毫秒）：库里 `updated_at` 晚于它的行只可能来自跑偏的设备时钟，
 *   写入与删除都对这种行放行，否则那一行会一直卡到真实时间追上去为止。忽略这个参数的自定义
 *   adapter 功能不变，只是没有这道解锁。
 *   `outcomes` 逐条报告 entries[i] 是否真的写入（缺席时调用方按物理行计数兜底）。
 *   `cleanupOutcomes`（可选）逐条报告 cleanups[i] 的结局：精确 key 形态回 `true`（这个 key 的行已不在——
 *   删掉了或本来就没有）/ `false`（行还在，库里那行更新、删除被条件写拦下）；前缀形态回 `null`。
 *   调用方靠它把被拦下的删除计入 skippedEntries；缺席时删除一律按「已删」计。
 *   `valueHash` 与 `keepValue` 只会传给声明了 `clientStateValueHash` 的 adapter，见下。
 * @property {boolean} [clientStateValueHash]
 *   （可选；单用户/D1）声明支持 `PUT /client-state` 里只带 `valueSha256` 的条目。不声明 →
 *   这种条目一律要求带完整 value 重发，别的行为不变。声明了就要做到三件事：
 *   ① 根行存得下 `valueHash`（不透明字符串），覆盖 value 时一并覆盖，没给就清成空；
 *   ② `getClientStateStamps` 认 `withHash`；
 *   ③ `upsertClientState` 认带 `keepValue` 的 entry：不写 value，根行的时间戳与标签仍等于
 *   `keepValue` 里的、且过得了 last-write-wins 时，把根行和 `chunkKeyPrefix` 名下同戳的切片
 *   行（要够 `chunkCount` 行）一起推进到 `updatedAt`，与同一次调用的其他写入同一个事务；
 *   生没生效如实报在 `outcomes[i]`（这时 `outcomes` 必须返回）。
 * @property {(userId: string, namespace: string, options?: { key?: string, keyPrefix?: string, keys?: string[], keyPrefixes?: string[] }) => Promise<Array<{namespace: string, key: string, value: string, updated_at: number}>>} [getClientState]
 *   (optional; single-user/D1 only) All entries of one namespace; values still encrypted.
 *   选法最多一种：`key` 精确一个、`keyPrefix` 一个前缀名下全部、`keys` 精确多个、`keyPrefixes`
 *   多个前缀名下全部。`keys` / `keyPrefixes` 是 hook 的 `readState(ns, { keys })` 用的，要求一次调用
 *   内查完（D1 用 batch，查询次数不随 key 数增长）。忽略这几个选项、返回整个命名空间的老适配器结果
 *   仍正确（调用方会按 key 过滤），只是多读。
 * @property {(userId: string) => Promise<number>} [clearClientState]
 *   (optional; single-user/D1 only) Delete every entry of this user; returns rows deleted.
 * @property {(userId: string, opts?: { limit?: number, foldPrefix?: string|null }) => Promise<Array<{ namespace: string, entry_count: number, byte_size: number, updated_at: number }>>} [listClientStateNamespaces]
 *   （可选；单用户/D1）这个用户名下有哪些命名空间，各自几条 / 占多少字节 / 最后
 *   更新是什么时候。按 namespace 升序，最多 `limit` 条（调用方自己判断有没有被截断：
 *   多要一条，回来的比 limit 多就说明还有）。
 *   `foldPrefix` 是大值分块那个保留命名空间的前缀（见 lib/state-chunks.js）：以它
 *   开头的行不单独列，字节数与最后更新时刻折算进去掉前缀后的原命名空间，条目数不
 *   折算（切片是一个逻辑条目的几段）。折算必须在取 `limit` 之前做——保留命名空间以
 *   \u001f 开头，排在所有正常命名空间前面，先截断再折算会把额度全吃掉。
 *   不实现 → `GET /client-state/namespaces` 返回 501。
 * @property {(userId: string, namespaces: string[]) => Promise<number>} [deleteClientStateNamespaces]
 *   （可选；单用户/D1）把这几个命名空间下这个用户的行一次删光，要在同一个事务里。
 *   调用方传的是「原命名空间 + 它的切片保留命名空间」两个：只删前者会把大值的切片
 *   行留成孤儿。返回删掉的行数合计。不实现 → `DELETE /client-state?namespace=` 返回
 *   501（不带 namespace 的整表全清仍走 clearClientState，不受影响）。
 * @property {(userId: string, namespace: string, selector: { keys?: string[], keyPrefixes?: string[], withHash?: boolean }) => Promise<Array<{ key: string, updated_at: number, value_prefix?: string, value_hash?: string|null }>>} [getClientStateStamps]
 *   （可选；单用户/D1）只取时间戳、不读 value 本体。`keys` 精确匹配，回 `value_prefix`
 *   （value 前 64 个字符，够认出分块根行的 marker）；`keyPrefixes` 取每个前缀名下的全部
 *   行，只回 key 与 updated_at。`withHash` 只会传给声明了 `clientStateValueHash` 的 adapter：
 *   `keys` 另回 `value_hash`，`keyPrefixes` 另回 `value_prefix`（前 32 个字符就够）。不实现 → `POST /client-state/presence` 返回 501。
 * @property {(userId: string, targets: Array<{ namespace: string, key: string, updatedAt: number, chunkNamespace?: string, chunkKeyPrefix?: string }>, now: number) => Promise<boolean[]>} [touchClientState]
 *   （可选；单用户/D1）续期：把 updated_at 仍等于 `updatedAt` 的根行改成 `now`；带
 *   `chunkNamespace` 的，根行改到了才把 `chunkKeyPrefix` 名下同戳的切片行一起改。全部在
 *   同一个事务里（根行与切片不同戳，读取会判这个 key 不存在）。返回 targets[i] 的根行是否
 *   续上了。不实现 → 带 `touchOlderThanMs` 的 presence 请求返回 501。
 * @property {(userId: string, targets: Array<{ namespace: string, chunkNamespace: string }>) => Promise<Array<Array<{ key: string, updatedAt: number, storedBytes: number }>>>} [getClientStateUsage]
 *   （可选；单用户/D1）每个命名空间的根行各占多少存储字节（根行 value + 它名下切片行 value
 *   的字节数），按 updated_at、key 升序，结果与 targets 一一对应。不读 value 本体；查询次数
 *   不随 targets 和行数增长。和 evictClientState 一起实现才能守 `clientStateQuota`，缺一个
 *   配额就不生效（告警一次）。
 * @property {(userId: string, victims: Array<{ namespace: string, key: string, updatedAt: number, chunkNamespace: string, chunkKeyPrefix: string }>) => Promise<number>} [evictClientState]
 *   （可选；单用户/D1）在同一个事务里整条删掉这些条目：根行 updated_at 仍等于 `updatedAt`
 *   才删，删了根行才删 `chunkKeyPrefix` 名下的切片行。返回删掉的根行数。
 * @property {(targets: Array<{ namespace: string, updatedBefore: number }>) => Promise<number>} [cleanupClientState]
 *   （可选；单用户/D1）按命名空间清掉 `updated_at` 早于 `updatedBefore`（epoch 毫秒）
 *   的行，不限用户。runScheduledTick 每跳按附件默认保留期及宿主 `clientStateTtl` 调用；
 *   指令由 lib/client-state-store.js 的 `planClientStateCleanup` 算好（含大值切片
 *   所在的保留命名空间）。不实现 → 不做物理清理，附件读取仍检查到期时间。
 * @property {(userId: string) => Promise<{ subscription: string, updated_at: number }|null>} [getPushSubscription]
 *   这个用户当前登记的 Web Push 订阅（`subscription` 是密文，解密在上层）。没有登记过 → null。
 *   一个用户一份：任务行不携带订阅，到点投递时读这里。
 * @property {(userId: string, encryptedSubscription: string, updatedAt: number) => Promise<boolean>} [upsertPushSubscription]
 *   覆盖写这个用户的订阅（`updatedAt` 是 epoch 毫秒）。没有 last-write-wins 比较——
 *   客户端拿到的新订阅永远比旧的有效，旧的那份只会 410。
 * @property {(userId: string) => Promise<boolean>} [deletePushSubscription]
 *   删掉这个用户的订阅；返回是否真的删掉了一行。
 *
 *   上面三个方法要么都实现、要么都不实现：缺任何一个，`PUT/GET/DELETE
 *   /push-subscription` 返回 501，`POST /schedule-message` 也会拒绝建任务
 *   （建了也永远发不出去）。内置的 D1 / pg / neon 适配器都实现了。
 * @property {(userId: string, entries: Array<{ credId: string, encryptedValue: string }>) => Promise<number>} [upsertLlmCredentials]
 *   批量覆盖写这个用户的 LLM 凭据（`encryptedValue` 是密文，加密在上层）。
 *   已存在的行覆盖 encrypted_value 并刷 updated_at。返回实际写入/覆盖的行数。
 * @property {(userId: string, credIds: string[]) => Promise<Array<{ cred_id: string, encrypted_value: string, updated_at: string }>>} [getLlmCredentials]
 *   按 cred_id 批量读凭据行（密文原样返回）。排程时的存在性检查和 fire 时的
 *   解析共用这一个口。
 * @property {(userId: string) => Promise<Array<{ cred_id: string, updated_at: string }>>} [listLlmCredentials]
 *   这个用户名下所有凭据的对账清单（只有 cred_id 和 updated_at，密文不出这个
 *   方法）。按 cred_id 排序。
 * @property {(userId: string, credIds: string[]|null) => Promise<number>} [deleteLlmCredentials]
 *   删凭据：数组删指定那几行，null 删全部。返回删掉的行数。
 * @property {(userId: string, credIdPrefix: string) => Promise<number>} [deleteLlmCredentialsByPrefix]
 *   （可选）按 cred_id 前缀删（宿主按角色清理：`char:<charId>/` 一把清掉该角色
 *   名下的几行）。返回删掉的行数。这一个单独可选，不在下面那组「四个要么都实现」
 *   里——不实现时 `DELETE /llm-credentials` 的 `credIdPrefix` 入参返回 501，另外
 *   两种入参（`credIds` / `all`）照常。
 *   实现时别用 LIKE：D1 把 LIKE / GLOB 的 pattern 压到 50 字节，`char:<uuid>/`
 *   就已经 42 字节了，稍长一点整条语句报 `pattern too complex`。走字典序范围
 *   （`cred_id >= 前缀 AND cred_id < 上界`）没有长度上限，见 adapters/d1.js。
 *
 *   llm_credentials 四个方法要么都实现、要么都不实现：缺任何一个，
 *   `PUT/GET/DELETE /llm-credentials` 返回 501，带 `credRefs` 的
 *   `POST /schedule-message` 也会被拒。内置的 D1 / pg / neon 适配器都实现了。
 * @property {(taskId: number, leaseUntil: string|Date, cloudGuard?: Object|null, options?: { leaseToken?: string|null, userId?: string|null }) => Promise<boolean>} [renewTaskLease]
 *   （可选）投递期间的租约续期（runScheduledTick 的心跳）。只在行仍是
 *   pending 且 lease_until 非空时生效——收尾放掉租约之后，迟到的心跳不会把
 *   它复活。带 `options.leaseToken` 时还要求 `lease_token` 等于它（见
 *   claimTask）。不实现 → 心跳自动关闭，退回一次性长租约（claimLeaseMs）。
 *
 *   返回值是「这条任务还归不归我」的信号：明确返回 `false` 会中止这次投递剩
 *   下的推送——行已经不在了（取消 / 顶替），或者租约过期后被别的 tick 接手，
 *   再发都是重复送达。所以匹配不到行时必须返回 `false`，不能返回 undefined
 *   ——什么都不返回等于关掉这条信号。两种情形调用方靠 `getTaskStatus` 再读一
 *   次分开：行没了才撤 outbox，行还在就安静退出。抛错不算行没了，只当作这
 *   次没续上，下个心跳再试。
 * @property {(uuid: string, userId: string) => Promise<{ status: string, last_error: string|null }|null>} [getTaskStatusInfo]
 *   （可选）状态 + last_error 列（脱敏失败摘要的 JSON 串）。GET /message 用
 *   它把「为什么失败」透给已失败的行；不实现时退回 getTaskStatus（409 里就
 *   没有 lastError）。
 * @property {(params: InsertTaskParams, supersedesUuid: string) => Promise<TaskRow & { superseded: boolean }>} [createTaskSuperseding]
 *   （可选）建新任务的同时取消旧的那条，两件事一起成败（POST /schedule-message
 *   的 supersedesUuid）。内置的 D1 / pg / neon 都实现了。不实现时 handler 退回
 *   两步：先建新、后删旧——删旧失败最坏是两条都留着，客户端重试一次就能收拾，
 *   而反过来（先删后建）建新失败就把旧任务白删了，找不回来。
 * @property {(userId: string, rows: Array<Object>) => Promise<number>} [appendOutboxMessages]
 *   （可选；单用户/D1）push 发送前把整批落进 message_outbox（密文 payload），
 *   (user_id, message_id) 冲突时更新未 ack 的行、不动已 ack 的。
 * @property {(userId: string, messageIds: string[], deliveredAt: number) => Promise<number>} [markOutboxDelivered]
 *   （可选；单用户/D1）把发出去的段标 delivered_at。
 * @property {(userId: string, messageIds: string[]) => Promise<number>} [discardOutboxMessages]
 *   （可选；单用户/D1）把还没发出去的行删掉。任务投递到一半被取消 / 顶替时，
 *   剩下那几条 push 已经落了行却不会再发，不撤掉的话客户端会从 `GET /outbox`
 *   把它们补收回去。不实现 → 取消只挡住 Web Push 这一路。
 * @property {(userId: string, taskUuid: string) => Promise<number>} [discardUndeliveredOutboxForTask]
 *   （可选；单用户/D1）按 task_uuid 一次删掉该任务名下还没发出去的行
 *   （delivered_at 与 acked_at 均为 NULL）。取消 / 顶替的 outbox 清理优先走
 *   它：一个来回，且不受未 ack 积压量的影响。不实现 → 退回
 *   listUnackedOutbox + discardOutboxMessages 的翻页扫描，扫描有行数上限
 *   （见 lib/outbox-store.js），积压超过上限时会漏撤并打日志。
 * @property {(userId: string, sinceId: number, limit: number) => Promise<Array<Object>>} [listUnackedOutbox]
 *   （可选；单用户/D1）未 ack 的行，id 升序游标翻页（GET /outbox）。行上要带
 *   `task_uuid` 和 `delivered_at`：适配器没实现 discardUndeliveredOutboxForTask
 *   时，`DELETE /message` 和 supersedesUuid 顶替这两条路靠翻这份名单找出该任务
 *   名下还没发出去的行，缺任一字段就挑不出来，那两条路上的 outbox 清理会静默
 *   跳过。
 * @property {(userId: string, taskUuid: string, options?: { sinceMs?: number, limit?: number }) => Promise<Array<Object>>} [listOutboxForTask]
 *   （可选；单用户/D1）某条任务名下 `created_at >= sinceMs` 的行，**不论投递 /
 *   ack 状态**，行上要带 `message_index`、`total_messages`、`payload`、
 *   `created_at`、`delivered_at`、`acked_at`。生成成功之后推送失败、任务走重试
 *   时，重试那一跳靠它找到这次触发已经落定的那一批，只补推送、不重新生成（见
 *   lib/outbox-store.js 的 findCommittedBatch）。不实现 → 退回
 *   listUnackedOutbox 的翻页扫描，读不到已 ack 的行：客户端恰好在两次重试之间
 *   把整批 ack 了的话，那一跳会重新生成一份。
 * @property {(userId: string, messageIds: string[], ackedAt: number) => Promise<number>} [ackOutboxMessages]
 *   （可选；单用户/D1）客户端确认收到（POST /outbox/ack，幂等）。
 * @property {(userId: string, messageIds: string[]|null) => Promise<number>} [deleteOutboxMessages]
 *   （可选；单用户/D1）主动删行：数组删指定那几条，null 删这个用户的全部
 *   （`DELETE /outbox`）。与 `discardOutboxMessages` 分工不同——那个只撤还没发出
 *   去的行（取消 / 顶替的收尾），这个不看 delivered_at / acked_at，是宿主对完账
 *   之后的清理口。不实现 → `DELETE /outbox` 返回 501。
 *   数组形态要按 D1 的 100 个绑定参数上限切批（`user_id` 占 1 个 → 一批最多 99
 *   个 id），切开的几条仍要在一个事务里。
 * @property {(opts: { ackedBeforeMs?: number, allBeforeMs?: number }) => Promise<number>} [cleanupOutbox]
 *   （可选；单用户/D1）outbox 例行清理（runScheduledTick 每跳顺手调）。
 *
 *   outbox 这几个方法要么都实现、要么都不实现：缺写入侧的（append / mark），
 *   发送链路静默跳过落行；缺读取侧的（list / ack），`GET /outbox` 与
 *   `POST /outbox/ack` 返回 501；缺 discard（或取消那条路上缺 list），取消只挡
 *   住 Web Push。内置只有 D1 实现（与 client_state 同待遇）。
 */

/**
 * Cloud data management (optional capability; currently transactional D1 only).
 *
 * `cloudDataManagement === true` promises all of these methods plus atomic owner
 * guards. A custom adapter that implements only listing must not advertise it.
 * `listCloudResourceRows(userId)` returns physical task/state/credential/outbox/
 * subscription rows, including acknowledged messages and orphan chunks, metadata
 * sidecars, and `gaps` for sources that failed. No namespace or row count cap.
 * Callers must never expose the raw return value; only the sanitized inventory.
 *
 * `putCloudDataRecord(userId,kind,id,data,{idempotencyKey?,createOnly?})` stores
 * already encrypted data; an idempotency key is first-writer-wins. Without one,
 * it updates that exact user/kind/id. Large encrypted records are transparently
 * chunked; root, slices and lease validation share a transaction. Missing slices
 * fail explicitly with CLOUD_RECORD_INCOMPLETE. Deletion and retention reclaim slices. Get/list return `{id,userId,kind,data,updatedAt}`.
 * `getCloudDataRecord`, `listCloudDataRecords`, `listCloudDataRecordsAcrossUsers`
 * are used by request handling and cron; the cross-user method is server-only.
 * Lists isolate corrupt snapshots as `{data:null,error}` rows; exact get still
 * rejects. `getCloudDataRecordByIdempotency` reads one indexed key without scanning
 * unrelated records.
 * `claimCloudDataRecord(userId,kind,id,leaseMs,leaseToken)` atomically obtains a processing
 * lease. Renewal/release require the same token; expired workers cannot save progress
 * (`putCloudDataRecord` option `leaseToken`) or delete resources with a stolen lease. `deleteCloudDataRecord` and
 * `cleanupCloudDataRecords(kind,beforeMs)` implement management-data retention.
 *
 * Work index (optional group; implement all of it or none). With it, cron looks up
 * due and expired records directly. Without it, cron lists every operation on each
 * tick and applies retention through `cleanupCloudDataRecords`.
 * `putCloudDataRecord` accepts option `work: {nextRunAt,expiresAt}` (epoch ms or null)
 * and stores it with the record. `listDueCloudDataOperations(now,limit)` returns
 * unleased operations whose `nextRunAt` has passed, oldest first, each with `writeToken`.
 * `cleanupExpiredCloudDataRecords(now,limit)` deletes unleased records past `expiresAt`.
 * `rescheduleCloudDataRecordWork(userId,kind,id,work,expectedWriteToken)` changes a
 * schedule only while the record still carries that write token.
 * `getCloudMaintenanceBatch(name,table,limit)`, `finishCloudMaintenanceBatch(name,cursor,completed)`,
 * `readCloudMaintenanceRecord(row)`, `indexCloudDataRecordWorkBatch(entries)` and
 * `repairCloudResourceMetadata(limit)` drive the bounded one-time indexing of records
 * that predate the work index.
 *
 * `listCloudOwners(userId)` lists persistent owner fences, even after operations expire.
 * `getCloudOwner(userId,owner)` => `{active,generation,updatedAt}`; absent owners
 * are active generation 0. `setCloudOwnerActive` persists the new active flag and
 * increments generation, including on explicit restoration. Its optional expectedGeneration argument
 * compares the current generation atomically and rejects CLOUD_OWNER_CHANGED. `isCloudOwnerGuardValid`
 * checks a guard immediately before external side effects (already sent push
 * requests cannot be recalled).
 *
 * Guard shape: `{owner:{type,id},generation}`. Optional final guard arguments are
 * accepted by createTask, createTaskSuperseding, updateTaskById, updateTaskByUuid,
 * claimTask, renewTaskLease, upsertClientState, upsertLlmCredentials and appendOutboxMessages.
 * State/credential/outbox entries can also carry `.cloudGuard`; task parameters
 * can carry `.cloudGuard`. Rejected guards abort the entire write transaction and
 * throw an error with code CLOUD_OWNER_RETIRED. Assertions and writes must share
 * a transaction, never a read-then-write sequence.
 *
 * Task parameters and state/credential/outbox entries may carry
 * `encryptedCloudMetadata` (encrypted `{owner,kind}`); it is updated atomically
 * only if the corresponding resource mutation succeeded. The optional expectedCloudMetadata ciphertext (or null) adds an atomic sidecar
 * comparison; a mismatch rejects CLOUD_RESOURCE_CHANGED. Deletion-only state
 * cleanups additionally identify the logical sidecar with cloudMetadataKey.
 * Sidecar keys are
 * JSON.stringify([type,...identity]): task uuid, state namespace/key, credential
 * credId, outbox messageId, subscription userId. `cleanupCloudResourceMetadata`
 * removes orphan indexes with a same-statement backing-row existence check.
 * Omitting userId is a server-internal cron sweep across users; HTTP callers
 * always scope requests to the authenticated user. Owner fences are never removed.
 *
 * `deleteCloudResourceRows(userId,locators,{operationId,leaseToken}?)` consumes trusted inventory locators
 * `{type,rows,metadataKey,encryptedMetadata,logicalState?}` with full physical snapshots. It compares and deletes
 * a logical resource atomically, including chunks; changed snapshots are never
 * deleted. Return `{deleted,changed}` counts logical resources, with already
 * absent rows treated as idempotently deleted. The optional operation lease fence is checked in the same deletion transaction.
 * External resource IDs must be
 * resolved to this server-generated locator before calling the method.
 */

export {};
