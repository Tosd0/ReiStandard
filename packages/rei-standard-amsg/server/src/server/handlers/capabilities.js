/**
 * Handler: capabilities
 *
 * GET /capabilities → { success, serverVersion, features }。前端用它做特性
 * 探测：worker 部署版本落后时，新链路只是「探测不到」（而不是静默失效），
 * 设置页可以据此提示重新部署 worker。老部署没有这个路由 → 404，客户端 SDK
 * 的 getCapabilities() 把 404 归一成 null。
 *
 * features 表达「这份代码支持什么」，随版本静态演进追加；不反映部署配置——
 * 例如 'agentic-hooks' 表示该版本认识 fire-time hooks，宿主配没配 hooks 不
 * 影响它出现。
 *
 * 鉴权与 /vapid-public-key 同待遇：走 resolveTenant，配置 serverToken 后同样
 * 要求 X-Client-Token。
 */

import { SERVER_VERSION } from '../lib/version.js';

export const SERVER_FEATURES = Object.freeze([
  'client-state',
  'client-state-chunking',
  'client-state-partial-failure',
  'agentic-hooks',
  'agentic-scratch',
  'agentic-write-state',
  'agentic-fire-tools',
  'agentic-schedule-task',
  'vapid-public-key',
  'tick-stale-guard',
  'recurring-skip-occurrence',
  'occurrence-scoped-push-ids',
  'after-send-hook',
  'update-message-credentials',
  // config 级 hook（onAfterSend / onStaleSkip）的载荷带 readState / writeState。
  'hook-state-accessors',
  // onAfterSend 的载荷带本次 fire 的 scratch（与 onBeforeFire / onLLMOutput 同一个引用）。
  'after-send-scratch',
  // onLLMOutput / executeToolCalls 的 ctx 带 taskId / taskUuid / occurrenceMs。
  'fire-task-identity',
  // 每条 push 顶层带 taskId / taskUuid / recurrenceType / occurrenceMs。
  'push-task-identity',
  // 导出 PUSH_ENVELOPE_RESERVED_BYTES：库补完信封字段之后的额度。
  'push-envelope-reserved-bytes',
  // scheduleTask 撞 uuid 时回已存在任务行的投影（{ created:false, …, task }）。
  'schedule-task-duplicate-row',
  // 循环任务过期快进也调 onStaleSkip、也写 lastError。
  'recurring-stale-skip-hook',
  // 任务行支持 tzId：daily / weekly 按该时区的墙钟推进。
  'task-timezone',
  // 推送订阅是用户级的一份（PUT/GET/DELETE /push-subscription），任务不携带。
  'user-push-subscription',
  // GET /message?id=<uuid>：单条任务，带完整 metadata（列表只给两个子字段）。
  'get-message-detail',
  // PUT /update-message 认 contactName（改了角色名之后旧任务的通知标题跟着改）。
  'update-message-contact-name',
  // runScheduledTick 认 serializeBy：同一分组的任务同时只跑一条，跨跳也算。
  'tick-serialize-by',
  // 一次 fire 无论什么结局都调 onFireSettled（发完 / 跳过 / 抛错）。
  'fire-settled-hook',
  // PUT /client-state 的 entry 认 version / builtAt 护栏（按内容新旧比较），
  // 被拦下的 key 在 data.skippedEntries 逐条回报。
  'client-state-version-guard',
  // POST /schedule-message 认 immediate: true（不排未来，下一跳 cron 直接触发）。
  'schedule-immediate',
  // POST /schedule-message 认 supersedesUuid（建新任务的同一事务里取消旧的）。
  'schedule-supersede',
  // 投递期间租约按心跳滚动续租，isolate 死亡后任务 ~90s 内被下一跳接手。
  'tick-lease-heartbeat',
  // 导出 runTask(ctx, uuid)：单任务投递入口（CF Queue 消费者用）。
  'run-task-entrypoint',
  // 任务行有 last_error 列（脱敏失败摘要）；GET /message 对已失败的行也透出
  // （409 的 error.details.lastError）。
  'task-last-error',
  // 导出 NonRetryableError：hook 抛它 → 直接终审处置，不进重试阶梯。
  'non-retryable-error',
  // fire ctx（fireCtx / sessionCtx）带 cancelTask / renewTask。
  'agentic-cancel-renew-task',
  // 服务端消息收件箱：push 发送前落 message_outbox，GET /outbox + POST
  // /outbox/ack 取代「猜哪些没收到」的补收对账。
  'message-outbox',
  // onFireSettled 载荷带解密 metadata 与最后一轮 usage；sessionCtx 带 usage。
  'fire-settled-metadata',
  'hook-usage',
  // schedule-message 认 llmExtraBody（原样展开进 LLM 请求体，核心字段优先）。
  'llm-extra-body',
  // 500 响应体的 error.cause 带真实原因（stage / name / message），调用方不用
  // 再去日志里捞「到底哪儿坏了」。
  'error-cause',
  // 导出 getSchemaVersion / ensureSchema：表结构够不够用查得出来，也补得上。
  'schema-self-check',
  // 单用户 Worker 上有 runTask(uuid, env)：只跑指定那一条任务。
  'worker-run-task',
  // 用户级 LLM 凭据存储：PUT/GET/DELETE /llm-credentials，任务 payload 认
  // credRefs（fire 时按引用现读、自排任务复制引用），hook ctx 带
  // resolveLlmCredential。
  'llm-credentials',
  // 请求体带 Content-Encoding: gzip 时自动解压，所有带 body 的端点都认。
  'gzip-request-body',
  // client_state 按命名空间过期清理（config 的 clientStateTtl，cron 每跳顺手做）。
  'client-state-ttl',
  // hook ctx 带 emitResult(payload)：往客户端补一条自定义结果（落收件箱 + 推送）。
  'emit-result',
  // PUT /client-state 的 entry 认 value: null（删掉这个 key，连切片行一起；同一套
  // last-write-wins，被拦下的进 skippedEntries；删掉的条数在 data.deleted）。
  'client-state-delete',
  // GET /client-state/namespaces：云端有哪些命名空间 + 每个几条 / 占多少字节 /
  // 最后更新是什么时候（大值切片的保留命名空间折算进原命名空间，不单独列）。
  'client-state-namespaces',
  // DELETE /client-state?namespace=<ns>：只清这一个命名空间（连它的切片行一起）。
  // 不带参数仍是整表全清。
  'client-state-delete-namespace',
  // POST /client-state/presence：一批 key 在不在（不读 value、不解密），可选给够旧的续期。
  'client-state-presence',
  // config 的 clientStateQuota：按命名空间限制存储字节，PUT 写完超限就淘汰最久没用
  // 的条目（data.evicted）；这批自己就超限的写入以 STATE_QUOTA_EXCEEDED 拒掉。
  'client-state-quota',
  // hook 的 readState(ns, { keys })：一次读多个 key，库里查询次数是常数（根行一次、切片一次）。
  'read-state-keys',
  // DELETE /llm-credentials 认 credIdPrefix：按 cred_id 前缀删（`char:<charId>/`
  // 一把清掉一个角色名下的几行）。
  'llm-credentials-delete-prefix',
  // DELETE /outbox：主动删收件箱的行（{ messageIds } 或 { all: true }），不再只能
  // 等 cron 的 TTL 老化。
  'outbox-delete',
  // LLM 上游明确拒了请求（400 / 401 / 402 / 403 / 404 / 405 / 413 / 422）一跳终
  // 审，不再重试；fire hook 拿到的 error 上带 permanent: true。
  'llm-permanent-errors',
  // 生成成功、整批落进收件箱之后推送才失败的，重试只补推送、不重新生成；
  // onAfterSend / onFireSettled 的载荷带 outboxed。
  'redeliver-committed-batch',
  // onAfterSend / onFireSettled 的载荷带整次 fire 的 usageTotal 与 llmCalls。
  'hook-usage-total',
  // 工厂配置认 maxDeliveryRetries（投递失败的重试次数上限，默认 3）。
  'max-delivery-retries',
  // Per-task pre-commit retry limit and fire receipt retry decision.
  'max-generation-retries',
  // onBeforeFire 认 { defer: { afterMs } }：这次不生成，过一会儿再来问（不占重试
  // 次数）；onFireSettled 的 status 多一种 'deferred'，带 retryAfter。
  'before-fire-defer',
  // { defer: { afterMs, reschedule: true } }：一次性任务推迟时把名义时刻一起挪到唤醒时刻。
  'before-fire-defer-reschedule',
  'task-input',
  'client-state-key',
  'agentic-list-tasks',
  'agentic-tool-allowlist',
  'attachments',
  // messageType: 'instant' 落库即回 202（带 dispatch），投递在后台跑，客户端不用挂着连接。
  'instant-background',
  // 加密信封里的明文可以是 gzip；X-Response-Encrypted 带 gzip 时，加密响应也压。
  'envelope-gzip',
  // GET /message 认 includeMetadata=false：task 里不带整份 metadata。
  'get-message-without-metadata',
  // PUT /client-state 的 entry 可以只带 valueSha256：内容没变就只推进时间戳，对不上
  // 的在 data.valueRequired 里点名，要带完整 value 重发。
  'client-state-value-hash',
]);

export function createCapabilitiesHandler(ctx) {
  async function GET(url, headers) {
    const effectiveHeaders = headers || url || {};
    const tenantResult = await ctx.tenantManager.resolveTenant(effectiveHeaders);
    if (!tenantResult.ok) {
      return tenantResult.error;
    }
    return {
      status: 200,
      body: { success: true, serverVersion: SERVER_VERSION, features: [...SERVER_FEATURES, ...(tenantResult.context.db.cloudDataManagement ? ['cloud-data-management'] : [])] },
    };
  }
  return { GET };
}
