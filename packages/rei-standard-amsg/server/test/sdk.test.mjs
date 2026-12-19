import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createReiServer,
  deriveUserEncryptionKey,
  decryptFromStorage,
  encryptForStorage,
  decryptPayload,
  validateScheduleMessagePayload,
  isValidISO8601,
  isValidUrl,
  isValidUUID,
  isValidUUIDv4
} from '../src/server/index.js';
import { encryptPayload } from '../src/server/lib/encryption.js';

const TEST_USER_ID = '550e8400-e29b-41d4-a716-446655440000';

function createInMemoryBlobStore() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async set(key, value, options = {}) {
      if (options.onlyIfNew && map.has(key)) return { modified: false };
      map.set(key, value);
      return { modified: true };
    },
    async delete(key) {
      map.delete(key);
    }
  };
}

function createFakeAdapter() {
  let idCounter = 1;
  const tasks = [];
  const pushSubscriptions = new Map();

  return {
    async initSchema() {
      return {
        columnsCreated: 9,
        indexesCreated: 5,
        indexesFailed: 0,
        columns: [
          { name: 'id' },
          { name: 'user_id' },
          { name: 'uuid' },
          { name: 'encrypted_payload' },
          { name: 'message_type' },
          { name: 'next_send_at' },
          { name: 'status' },
          { name: 'retry_count' },
          { name: 'updated_at' }
        ],
        indexes: []
      };
    },

    async createTask(params) {
      const now = new Date().toISOString();
      const row = {
        id: idCounter++,
        user_id: params.user_id,
        uuid: params.uuid,
        encrypted_payload: params.encrypted_payload,
        message_type: params.message_type,
        next_send_at: params.next_send_at,
        status: 'pending',
        retry_count: 0,
        created_at: now,
        updated_at: now
      };
      tasks.push(row);

      return {
        id: row.id,
        uuid: row.uuid,
        next_send_at: row.next_send_at,
        status: row.status,
        created_at: row.created_at
      };
    },

    async getTaskByUuid(uuid, userId) {
      return tasks.find(task => task.uuid === uuid && task.user_id === userId && task.status === 'pending') || null;
    },

    async getTaskByUuidOnly(uuid) {
      return tasks.find(task => task.uuid === uuid && task.status === 'pending') || null;
    },

    async updateTaskById(taskId, updates) {
      const target = tasks.find(task => task.id === taskId);
      if (!target) return null;
      Object.assign(target, updates, { updated_at: new Date().toISOString() });
      return target;
    },

    async updateTaskByUuid(uuid, userId, encryptedPayload, extraFields) {
      const target = tasks.find(task => task.uuid === uuid && task.user_id === userId && task.status === 'pending');
      if (!target) return null;
      target.encrypted_payload = encryptedPayload;
      if (extraFields) Object.assign(target, extraFields);
      target.updated_at = new Date().toISOString();
      return { uuid: target.uuid, updated_at: target.updated_at };
    },

    async deleteTaskById(taskId) {
      const index = tasks.findIndex(task => task.id === taskId);
      if (index === -1) return false;
      tasks.splice(index, 1);
      return true;
    },

    async deleteTaskByUuid(uuid, userId) {
      const index = tasks.findIndex(task => task.uuid === uuid && task.user_id === userId);
      if (index === -1) return false;
      tasks.splice(index, 1);
      return true;
    },

    async getPendingTasks(limit = 50) {
      const now = Date.now();
      return tasks
        .filter(task => task.status === 'pending' && new Date(task.next_send_at).getTime() <= now)
        .slice(0, limit);
    },

    async listTasks(userId, opts = {}) {
      const status = opts.status || 'all';
      const limit = opts.limit || 20;
      const offset = opts.offset || 0;

      const filtered = tasks.filter(task => {
        if (task.user_id !== userId) return false;
        if (status !== 'all' && task.status !== status) return false;
        return true;
      });

      const paged = filtered.slice(offset, offset + limit);
      return { tasks: paged, total: filtered.length };
    },

    async cleanupOldTasks() {
      return 0;
    },

    async getTaskStatus(uuid, userId) {
      const target = tasks.find(task => task.uuid === uuid && task.user_id === userId);
      return target ? target.status : null;
    },

    // 用户级推送订阅：任务行不携带订阅，到点投递时读这里。
    async getPushSubscription(userId) {
      return pushSubscriptions.get(userId) || null;
    },

    async upsertPushSubscription(userId, subscription, updatedAt) {
      pushSubscriptions.set(userId, { subscription, updated_at: updatedAt });
      return true;
    },

    async deletePushSubscription(userId) {
      return pushSubscriptions.delete(userId);
    }
  };
}

function buildServer(extraConfig = {}, fakeAdapter = createFakeAdapter()) {
  return createReiServer({
    ...extraConfig,
    vapid: {
      email: 'vapid@example.com',
      publicKey: 'BDhAMffLOGHAGMeiU10WAui8vJ75OLtytejvWSTY26CtUd0L4QBlg7zC_EBD-w-xEPSdWxf2WCdBVGySkINp-7c',
      privateKey: '3Es187YegZBYEbLax2xJsIL_mhIRutxMeRab3OMOHII'
    },
    tenant: {
      blobNamespace: 'test-namespace',
      kek: 'kek-secret',
      tokenSigningKey: 'tenant-signing-secret',
      initSecret: 'init-secret',
      publicBaseUrl: 'https://example.com',
      adapterFactory: async () => fakeAdapter
    }
  });
}

/**
 * 登记这个用户的 Web Push 订阅。订阅是用户级的一份，任务行不携带它——排程
 * 之前必须先有这一份，否则 `POST /schedule-message` 会 409。
 */
async function registerPushSubscription(server, tenantToken, userKey) {
  const body = await encryptPayload(
    { subscription: { endpoint: 'https://push.example.com' } },
    userKey
  );
  return server.handlers.pushSubscription.PUT(
    {
      authorization: `Bearer ${tenantToken}`,
      'x-user-id': TEST_USER_ID,
      'x-payload-encrypted': 'true',
      'x-encryption-version': '1'
    },
    body
  );
}

// ─── Encryption tests ──────────────────────────────────────────

describe('encryption utilities', () => {
  const masterKey = 'a'.repeat(64);
  const userId = 'test-user';

  it('deriveUserEncryptionKey returns a 64-char hex string', async () => {
    const key = await deriveUserEncryptionKey(userId, masterKey);
    assert.equal(key.length, 64);
    assert.match(key, /^[0-9a-f]{64}$/);
  });

  it('encryptForStorage / decryptFromStorage round-trips', async () => {
    const key = await deriveUserEncryptionKey(userId, masterKey);
    const original = JSON.stringify({ hello: 'world', num: 42 });
    const encrypted = await encryptForStorage(original, key);
    const decrypted = await decryptFromStorage(encrypted, key);
    assert.equal(decrypted, original);
  });

  it('decryptFromStorage fails with wrong key', async () => {
    const key = await deriveUserEncryptionKey(userId, masterKey);
    const wrongKey = await deriveUserEncryptionKey('other-user', masterKey);
    const encrypted = await encryptForStorage('secret', key);
    await assert.rejects(() => decryptFromStorage(encrypted, wrongKey));
  });
});

// ─── Validation tests ──────────────────────────────────────────

describe('validation utilities', () => {
  it('isValidISO8601 accepts valid dates', () => {
    assert.equal(isValidISO8601('2030-01-01T00:00:00Z'), true);
    assert.equal(isValidISO8601('not a date'), false);
  });

  it('isValidUrl', () => {
    assert.equal(isValidUrl('https://example.com'), true);
    assert.equal(isValidUrl('ftp://x.com'), true);
    assert.equal(isValidUrl('not-a-url'), false);
  });

  it('isValidUUID', () => {
    assert.equal(isValidUUID('550e8400-e29b-41d4-a716-446655440000'), true);
    assert.equal(isValidUUID('not-a-uuid'), false);
  });

  it('isValidUUIDv4', () => {
    assert.equal(isValidUUIDv4(TEST_USER_ID), true);
    assert.equal(isValidUUIDv4('550e8400-e29b-11d4-a716-446655440000'), false);
  });

  it('validateScheduleMessagePayload accepts a valid fixed payload', () => {
    const result = validateScheduleMessagePayload({
      contactName: 'Alice',
      messageType: 'fixed',
      firstSendTime: new Date(Date.now() + 60000).toISOString(),
      userMessage: 'Hello!'
    });
    assert.equal(result.valid, true);
  });

  it('validateScheduleMessagePayload accepts optional maxTokens', () => {
    const result = validateScheduleMessagePayload({
      contactName: 'Alice',
      messageType: 'prompted',
      firstSendTime: new Date(Date.now() + 60000).toISOString(),
      completePrompt: 'Say hello',
      apiUrl: 'https://api.example.com/v1/chat/completions',
      apiKey: 'secret',
      primaryModel: 'model-x',
      maxTokens: 128
    });
    assert.equal(result.valid, true);
  });

  it('validateScheduleMessagePayload rejects invalid maxTokens', () => {
    const result = validateScheduleMessagePayload({
      contactName: 'Alice',
      messageType: 'prompted',
      firstSendTime: new Date(Date.now() + 60000).toISOString(),
      completePrompt: 'Say hello',
      apiUrl: 'https://api.example.com/v1/chat/completions',
      apiKey: 'secret',
      primaryModel: 'model-x',
      maxTokens: 0
    });
    assert.equal(result.valid, false);
    assert.equal(result.errorCode, 'INVALID_PARAMETERS');
    assert.deepEqual(result.details?.invalidFields, ['maxTokens']);
  });
});

describe('validateScheduleMessagePayload supersedesUuid', () => {
  it('rejects supersedesUuid equal to the task uuid', () => {
    const uuid = '750e8400-e29b-41d4-a716-446655440000';
    const result = validateScheduleMessagePayload({
      contactName: 'Rei',
      messageType: 'fixed',
      userMessage: 'hi',
      firstSendTime: '2999-01-01T00:00:00.000Z',
      uuid,
      supersedesUuid: uuid
    });
    assert.equal(result.valid, false);
    assert.equal(result.errorCode, 'INVALID_PARAMETERS');
    assert.deepEqual(result.details?.invalidFields, ['supersedesUuid']);
  });
});

// ─── Server tests ──────────────────────────────────────────────

describe('createReiServer v2.0.1 flow', () => {
  let server;

  beforeEach(async () => {
    globalThis.__REI_BLOB_STORE__ = createInMemoryBlobStore();
    server = await buildServer();
  });

  it('returns v2.0.1 handlers', async () => {
    assert.equal(typeof server.handlers.initTenant.POST, 'function');
    assert.equal(typeof server.handlers.getUserKey.GET, 'function');
    assert.equal(typeof server.handlers.scheduleMessage.POST, 'function');
    assert.equal(typeof server.handlers.sendNotifications.POST, 'function');
    assert.equal(typeof server.handlers.updateMessage.PUT, 'function');
    assert.equal(typeof server.handlers.cancelMessage.DELETE, 'function');
    assert.equal(typeof server.handlers.messages.GET, 'function');
  });

  it('initTenant allows requests without init secret when initSecret is not configured', async () => {
    const noSecretServer = await createReiServer({
      vapid: {
        email: 'vapid@example.com',
        publicKey: 'BDhAMffLOGHAGMeiU10WAui8vJ75OLtytejvWSTY26CtUd0L4QBlg7zC_EBD-w-xEPSdWxf2WCdBVGySkINp-7c',
        privateKey: '3Es187YegZBYEbLax2xJsIL_mhIRutxMeRab3OMOHII'
      },
      tenant: {
        blobNamespace: 'test-namespace-optional-init-secret',
        kek: 'kek-secret',
        tokenSigningKey: 'tenant-signing-secret',
        adapterFactory: async () => createFakeAdapter()
      }
    });

    const result = await noSecretServer.handlers.initTenant.POST(
      {},
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    assert.equal(result.status, 201);
    assert.equal(result.body.success, true);
  });

  it('initTenant rejects invalid init auth when initSecret is configured', async () => {
    const result = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'wrong' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    assert.equal(result.status, 401);
    assert.equal(result.body.error.code, 'INVALID_INIT_AUTH');
  });

  it('initTenant creates tenant and issues tokens', async () => {
    const result = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    assert.equal(result.status, 201);
    assert.equal(result.body.success, true);
    assert.equal(typeof result.body.data.tenantToken, 'string');
    assert.equal(typeof result.body.data.cronToken, 'string');
    assert.equal(typeof result.body.data.masterKeyFingerprint, 'string');
    assert.ok(result.body.data.cronWebhookUrl.includes('/api/v1/send-notifications?token='));
  });

  it('initTenant returns conflict for duplicated tenantId', async () => {
    const tenantId = '7f1d9cc2-cd93-4466-9533-3fcf42374af4';

    const first = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { tenantId, driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );
    assert.equal(first.status, 201);

    const duplicated = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { tenantId, driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );
    assert.equal(duplicated.status, 409);
    assert.equal(duplicated.body.error.code, 'TENANT_ALREADY_INITIALIZED');
  });

  it('initTenant rejects missing X-Init-Secret when initSecret is configured', async () => {
    const result = await server.handlers.initTenant.POST(
      {},
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );
    assert.equal(result.status, 401);
    assert.equal(result.body.error.code, 'INVALID_INIT_AUTH');
  });

  it('messages.GET 打回不在枚举里的 status', async () => {
    const initResult = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );
    const headers = {
      authorization: `Bearer ${initResult.body.data.tenantToken}`,
      'x-user-id': TEST_USER_ID
    };
    const bad = await server.handlers.messages.GET('/api/v1/messages?status=pendng', headers);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'INVALID_PARAMETERS');
    const ok = await server.handlers.messages.GET('/api/v1/messages?status=pending', headers);
    assert.equal(ok.status, 200);
  });

  it('createReiServer 认 maxRequestBodyBytes 与 maxResponseGzipBytes', async () => {
    const run = async (config) => {
      const limited = await buildServer(config);
      const init = await limited.handlers.initTenant.POST(
        { 'x-init-secret': 'init-secret' },
        { tenantId: crypto.randomUUID(), driver: 'neon', databaseUrl: 'postgres://tenant-db' }
      );
      const headers = {
        authorization: `Bearer ${init.body.data.tenantToken}`, 'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true', 'x-encryption-version': '1', 'x-response-encrypted': 'true, gzip'
      };
      const { userKey } = (await limited.handlers.getUserKey.GET('/api/v1/get-user-key', headers)).body.data;
      await registerPushSubscription(limited, init.body.data.tenantToken, userKey);
      const scheduled = await limited.handlers.scheduleMessage.POST(headers, await encryptPayload({
        contactName: 'Rei', messageType: 'fixed', userMessage: 'hi', metadata: { note: 'A'.repeat(20_000) },
        firstSendTime: new Date(Date.now() + 60_000).toISOString()
      }, userKey, { gzip: true }));
      if (scheduled.status !== 201) return { scheduled };
      const read = await limited.handlers.getMessage.GET(`/api/v1/message?id=${scheduled.body.data.uuid}`, headers);
      return { scheduled, responseChars: read.body.data.encryptedData.length };
    };
    assert.ok((await run({})).responseChars < 5000);
    assert.ok((await run({ maxResponseGzipBytes: 0 })).responseChars > 20_000);
    const { scheduled } = await run({ maxRequestBodyBytes: 10_000 });
    assert.equal(scheduled.status, 413);
    assert.deepEqual(scheduled.body.error.details, { maxBytes: 10_000 });
  });

  it('protected endpoint rejects missing tenant token', async () => {
    const result = await server.handlers.getUserKey.GET('/api/v1/get-user-key', {
      'x-user-id': TEST_USER_ID
    });

    assert.equal(result.status, 401);
    assert.equal(result.body.error.code, 'INVALID_TENANT_AUTH');
  });

  it('getUserKey returns key with valid tenant token', async () => {
    const initResult = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    const tenantToken = initResult.body.data.tenantToken;

    const result = await server.handlers.getUserKey.GET('/api/v1/get-user-key', {
      authorization: `Bearer ${tenantToken}`,
      'x-user-id': TEST_USER_ID
    });

    assert.equal(result.status, 200);
    assert.equal(typeof result.body.data.userKey, 'string');
    assert.match(result.body.data.userKey, /^[0-9a-f]{64}$/);
  });

  it('scheduleMessage creates task with tenant token', async () => {
    const initResult = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    const tenantToken = initResult.body.data.tenantToken;

    const keyResult = await server.handlers.getUserKey.GET('/api/v1/get-user-key', {
      authorization: `Bearer ${tenantToken}`,
      'x-user-id': TEST_USER_ID
    });

    // 排程之前要有一份用户级订阅（任务行不携带订阅了）。
    await registerPushSubscription(server, tenantToken, keyResult.body.data.userKey);

    const encryptedBody = await encryptPayload(
      {
        contactName: 'Alice',
        messageType: 'fixed',
        firstSendTime: new Date(Date.now() + 60000).toISOString(),
        userMessage: 'hello'
      },
      keyResult.body.data.userKey
    );

    const result = await server.handlers.scheduleMessage.POST(
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      encryptedBody
    );

    assert.equal(result.status, 201);
    assert.equal(result.body.success, true);
    assert.equal(typeof result.body.data.uuid, 'string');
  });

  it('instant: dispatchInstant 拿到的 run() 绑着这个租户的库', async () => {
    const fakeAdapter = createFakeAdapter();
    const calls = [];
    const instantServer = await buildServer({ dispatchInstant: (task) => { calls.push(task); } }, fakeAdapter);
    const initResult = await instantServer.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );
    const tenantToken = initResult.body.data.tenantToken;
    const headers = {
      authorization: `Bearer ${tenantToken}`,
      'x-user-id': TEST_USER_ID,
      'x-payload-encrypted': 'true',
      'x-encryption-version': '1'
    };
    const keyResult = await instantServer.handlers.getUserKey.GET('/api/v1/get-user-key', headers);
    await registerPushSubscription(instantServer, tenantToken, keyResult.body.data.userKey);

    const result = await instantServer.handlers.scheduleMessage.POST(
      headers,
      await encryptPayload(
        { contactName: 'Alice', messageType: 'instant', userMessage: 'hello' },
        keyResult.body.data.userKey
      )
    );

    assert.equal(result.status, 202);
    assert.equal(result.body.data.dispatch, 'kicked');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].uuid, result.body.data.uuid);
    assert.equal(typeof calls[0].tenantId, 'string');

    // 把这条挪到未来再跑：run() 认得出这一行并说它没到点，说明它读的是这个
    // 租户的库（而且不会真的去发推送）。
    const future = new Date(Date.now() + 60_000).toISOString();
    await fakeAdapter.updateTaskById(result.body.data.id, { next_send_at: future });
    assert.deepEqual(await calls[0].run(), { ran: false, reason: 'not_due', nextSendAt: future });
  });

  it('sendNotifications accepts cron token from query', async () => {
    const initResult = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    const cronToken = initResult.body.data.cronToken;
    const result = await server.handlers.sendNotifications.POST(
      `https://example.com/api/v1/send-notifications?token=${cronToken}`,
      {}
    );

    assert.equal(result.status, 200);
    assert.equal(result.body.success, true);
  });

  it('tenant token cannot call sendNotifications', async () => {
    const initResult = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    const tenantToken = initResult.body.data.tenantToken;
    const result = await server.handlers.sendNotifications.POST('https://example.com/api/v1/send-notifications', {
      authorization: `Bearer ${tenantToken}`
    });

    assert.equal(result.status, 401);
    assert.equal(result.body.error.code, 'INVALID_TENANT_AUTH');
  });

  it('cron token cannot call tenant-only endpoint', async () => {
    const initResult = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );

    const cronToken = initResult.body.data.cronToken;
    const result = await server.handlers.getUserKey.GET('/api/v1/get-user-key', {
      authorization: `Bearer ${cronToken}`,
      'x-user-id': TEST_USER_ID
    });

    assert.equal(result.status, 401);
    assert.equal(result.body.error.code, 'INVALID_TENANT_AUTH');
  });
});

// ─── update-message splitPattern round-trip (v2.3.0) ──────────────────
//
// The update-message handler uses a hasOwnProperty merge so that explicit
// `splitPattern: null` resets to default instead of being swallowed by a
// truthy-spread. The mechanism is mechanical but easy to break in a refactor
// — verify the set / reset / preserve triad end-to-end against an encrypted
// stored payload.
describe('update-message splitPattern round-trip', () => {
  async function buildServerAndAdapter() {
    const adapter = createFakeAdapter();
    const server = await createReiServer({
      vapid: {
        email: 'vapid@example.com',
        publicKey: 'BDhAMffLOGHAGMeiU10WAui8vJ75OLtytejvWSTY26CtUd0L4QBlg7zC_EBD-w-xEPSdWxf2WCdBVGySkINp-7c',
        privateKey: '3Es187YegZBYEbLax2xJsIL_mhIRutxMeRab3OMOHII'
      },
      tenant: {
        blobNamespace: 'test-namespace-splitpattern',
        kek: 'kek-secret',
        tokenSigningKey: 'tenant-signing-secret',
        initSecret: 'init-secret',
        publicBaseUrl: 'https://example.com',
        adapterFactory: async () => adapter
      }
    });
    return { server, adapter };
  }

  async function bootstrapTenant(server) {
    const initResult = await server.handlers.initTenant.POST(
      { 'x-init-secret': 'init-secret' },
      { driver: 'neon', databaseUrl: 'postgres://tenant-db' }
    );
    const tenantToken = initResult.body.data.tenantToken;
    const keyResult = await server.handlers.getUserKey.GET('/api/v1/get-user-key', {
      authorization: `Bearer ${tenantToken}`,
      'x-user-id': TEST_USER_ID
    });
    const userKey = keyResult.body.data.userKey;
    // 排程之前要有一份用户级订阅，否则 POST /schedule-message 会 409。
    await registerPushSubscription(server, tenantToken, userKey);
    return { tenantToken, userKey };
  }

  it('PUT splitPattern persists; PUT null resets; omitting preserves', async () => {
    globalThis.__REI_BLOB_STORE__ = createInMemoryBlobStore();
    const { server, adapter } = await buildServerAndAdapter();

    const { tenantToken, userKey } = await bootstrapTenant(server);

    // Step 1: schedule a fixed message WITH a splitPattern set up front.
    const taskUuid = '11111111-2222-4333-8444-555555555555';
    const firstSendTime = new Date(Date.now() + 60_000).toISOString();
    const scheduleBody = await encryptPayload(
      {
        uuid: taskUuid,
        contactName: 'Alice',
        messageType: 'fixed',
        firstSendTime,
        userMessage: 'hello',
        splitPattern: '([\\n]+)'
      },
      userKey
    );

    const scheduleResult = await server.handlers.scheduleMessage.POST(
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      scheduleBody
    );
    assert.equal(scheduleResult.status, 201);

    // Read the encrypted row back via the adapter (decrypt with userKey).
    const taskRow = await adapter.getTaskByUuid(taskUuid, TEST_USER_ID);
    assert.ok(taskRow, 'task row should exist after schedule');
    const initial = JSON.parse(await decryptFromStorage(taskRow.encrypted_payload, userKey));
    assert.equal(initial.splitPattern, '([\\n]+)', 'schedule persists splitPattern');

    // Step 2: PUT splitPattern to a NEW value.
    const updateBody1 = await encryptPayload({ splitPattern: ['(\\n\\n+)', '([。！？!?]+)'] }, userKey);
    const updateResult1 = await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`,
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      updateBody1
    );
    assert.equal(updateResult1.status, 200);
    assert.deepEqual(updateResult1.body.data.updatedFields, ['splitPattern']);

    const afterSet = await adapter.getTaskByUuid(taskUuid, TEST_USER_ID);
    const afterSetData = JSON.parse(await decryptFromStorage(afterSet.encrypted_payload, userKey));
    assert.deepEqual(afterSetData.splitPattern, ['(\\n\\n+)', '([。！？!?]+)']);

    // Step 3: PUT splitPattern: null → MUST reset to default (the
    // hasOwnProperty merge is the whole point — a truthy-spread would
    // silently drop null).
    const updateBody2 = await encryptPayload({ splitPattern: null }, userKey);
    const updateResult2 = await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`,
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      updateBody2
    );
    assert.equal(updateResult2.status, 200);

    const afterReset = await adapter.getTaskByUuid(taskUuid, TEST_USER_ID);
    const afterResetData = JSON.parse(await decryptFromStorage(afterReset.encrypted_payload, userKey));
    assert.equal(afterResetData.splitPattern, null, 'explicit null resets the field');

    // Step 4: PUT with splitPattern omitted entirely → existing value
    // preserved. First put it back to a concrete value, then patch some
    // other field and verify splitPattern survives.
    const updateBody3 = await encryptPayload({ splitPattern: '(##+)' }, userKey);
    await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`,
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      updateBody3
    );

    const unrelatedPatch = await encryptPayload({ avatarUrl: 'https://example.com/a.png' }, userKey);
    await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`,
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      unrelatedPatch
    );

    const preserved = await adapter.getTaskByUuid(taskUuid, TEST_USER_ID);
    const preservedData = JSON.parse(await decryptFromStorage(preserved.encrypted_payload, userKey));
    assert.equal(preservedData.splitPattern, '(##+)', 'omitted splitPattern preserves prior value');
    assert.equal(preservedData.avatarUrl, 'https://example.com/a.png');
  });

  it('PUT rejects malformed splitPattern with INVALID_UPDATE_DATA', async () => {
    globalThis.__REI_BLOB_STORE__ = createInMemoryBlobStore();
    const { server } = await buildServerAndAdapter();
    const { tenantToken, userKey } = await bootstrapTenant(server);

    // Need an existing task to update.
    const taskUuid = '22222222-2222-4333-8444-666666666666';
    const scheduleBody = await encryptPayload(
      {
        uuid: taskUuid,
        contactName: 'Bob',
        messageType: 'fixed',
        firstSendTime: new Date(Date.now() + 60_000).toISOString(),
        userMessage: 'hi'
      },
      userKey
    );
    await server.handlers.scheduleMessage.POST(
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      scheduleBody
    );

    const badBody = await encryptPayload({ splitPattern: '[' }, userKey);
    const result = await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`,
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      badBody
    );

    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'INVALID_UPDATE_DATA');
    assert.deepEqual(result.body.error.details.invalidFields, ['splitPattern']);
  });

  it('PUT soft-strips data: avatarUrl, preserves stored avatar (v2.3.3+)', async () => {
    globalThis.__REI_BLOB_STORE__ = createInMemoryBlobStore();
    const { server, adapter } = await buildServerAndAdapter();
    const { tenantToken, userKey } = await bootstrapTenant(server);

    const taskUuid = '33333333-2222-4333-8444-777777777777';
    const scheduleBody = await encryptPayload(
      {
        uuid: taskUuid,
        contactName: 'Carol',
        messageType: 'fixed',
        firstSendTime: new Date(Date.now() + 60_000).toISOString(),
        userMessage: 'hi',
        avatarUrl: 'https://example.com/original.png'
      },
      userKey
    );
    await server.handlers.scheduleMessage.POST(
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      scheduleBody
    );

    // Update with a bad avatarUrl AND a valid userMessage change. The bad
    // avatar is silently dropped; the other field still gets written.
    const patchBody = await encryptPayload(
      { avatarUrl: 'data:image/png;base64,xxx', userMessage: 'updated' },
      userKey
    );
    const result = await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`,
      {
        authorization: `Bearer ${tenantToken}`,
        'x-user-id': TEST_USER_ID,
        'x-payload-encrypted': 'true',
        'x-encryption-version': '1'
      },
      patchBody
    );

    assert.equal(result.status, 200);
    const after = await adapter.getTaskByUuid(taskUuid, TEST_USER_ID);
    const afterData = JSON.parse(await decryptFromStorage(after.encrypted_payload, userKey));
    assert.equal(afterData.avatarUrl, 'https://example.com/original.png', 'bad avatar stripped → original preserved');
    assert.equal(afterData.userMessage, 'updated', 'sibling field still applied');
  });

  // ─── 凭据刷新 ──────────────────────────────────────────────────────
  //
  // 白名单不认这三个字段时它们会被静默丢弃：消费方换了聊天 API 配置，已挂
  // 任务里冻结的旧值刷不掉。
  it('PUT 可刷新 apiUrl / apiKey / primaryModel；null 不清空', async () => {
    globalThis.__REI_BLOB_STORE__ = createInMemoryBlobStore();
    const { server, adapter } = await buildServerAndAdapter();
    const { tenantToken, userKey } = await bootstrapTenant(server);

    const taskUuid = '44444444-2222-4333-8444-888888888888';
    const scheduleBody = await encryptPayload(
      {
        uuid: taskUuid,
        contactName: 'Dana',
        messageType: 'prompted',
        firstSendTime: new Date(Date.now() + 60_000).toISOString(),
        completePrompt: 'say hi',
        apiUrl: 'https://old.example.com/v1/chat/completions',
        apiKey: 'sk-old',
        primaryModel: 'model-old'
      },
      userKey
    );
    const headers = {
      authorization: `Bearer ${tenantToken}`,
      'x-user-id': TEST_USER_ID,
      'x-payload-encrypted': 'true',
      'x-encryption-version': '1'
    };
    const scheduled = await server.handlers.scheduleMessage.POST(headers, scheduleBody);
    assert.equal(scheduled.status, 201);

    // 一次性刷新三个字段。
    const patchBody = await encryptPayload(
      {
        apiUrl: 'https://new.example.com/v1/chat/completions',
        apiKey: 'sk-new',
        primaryModel: 'model-new'
      },
      userKey
    );
    const patched = await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`, headers, patchBody
    );
    assert.equal(patched.status, 200);

    const row = await adapter.getTaskByUuid(taskUuid, TEST_USER_ID);
    const data = JSON.parse(await decryptFromStorage(row.encrypted_payload, userKey));
    assert.equal(data.apiUrl, 'https://new.example.com/v1/chat/completions');
    assert.equal(data.apiKey, 'sk-new');
    assert.equal(data.primaryModel, 'model-new');
    assert.equal(data.completePrompt, 'say hi', '未提及的字段保持不变');

    // truthy spread 语义钉住：显式 null 不清空、只是忽略——这些字段清掉
    // 任务就发不出去，「清空」没有合法用途。
    const nullBody = await encryptPayload(
      { apiUrl: null, apiKey: null, primaryModel: null },
      userKey
    );
    const nulled = await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`, headers, nullBody
    );
    assert.equal(nulled.status, 200);
    const rowAfterNull = await adapter.getTaskByUuid(taskUuid, TEST_USER_ID);
    const dataAfterNull = JSON.parse(await decryptFromStorage(rowAfterNull.encrypted_payload, userKey));
    assert.equal(dataAfterNull.apiKey, 'sk-new', 'null 不清空凭据');
  });

  // 订阅是用户级的一份（PUT /push-subscription）。任务更新里还带着它多半是
  // 照着老写法搬的，明确拒掉比静默丢弃好。
  it('PUT 带 pushSubscription → 400 PUSH_SUBSCRIPTION_NOT_ACCEPTED', async () => {
    globalThis.__REI_BLOB_STORE__ = createInMemoryBlobStore();
    const { server } = await buildServerAndAdapter();
    const { tenantToken, userKey } = await bootstrapTenant(server);

    const taskUuid = '55555555-2222-4333-8444-999999999999';
    const headers = {
      authorization: `Bearer ${tenantToken}`,
      'x-user-id': TEST_USER_ID,
      'x-payload-encrypted': 'true',
      'x-encryption-version': '1'
    };
    const scheduleBody = await encryptPayload(
      {
        uuid: taskUuid,
        contactName: 'Eve',
        messageType: 'fixed',
        firstSendTime: new Date(Date.now() + 60_000).toISOString(),
        userMessage: 'hi'
      },
      userKey
    );
    await server.handlers.scheduleMessage.POST(headers, scheduleBody);

    const badBody = await encryptPayload(
      { pushSubscription: { endpoint: 'https://push.example.com/new' } }, userKey
    );
    const result = await server.handlers.updateMessage.PUT(
      `/api/v1/update-message?id=${taskUuid}`, headers, badBody
    );
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'PUSH_SUBSCRIPTION_NOT_ACCEPTED');
    assert.deepEqual(result.body.error.details.invalidFields, ['pushSubscription']);
  });
});
