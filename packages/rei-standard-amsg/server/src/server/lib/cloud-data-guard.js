import {
  deriveUserEncryptionKey,
  decryptFromStorage,
  encryptForStorage
} from './encryption.js';
import { isStoredDataUndecryptableError } from './errors.js';
import {
  CHUNK_NAMESPACE_PREFIX,
  isChunkNamespace,
  parseChunkedRootCount
} from './state-chunks.js';

const RAW_CLOUD_ADAPTER = Symbol('cloud-data-adapter');

function guardError(code, message) {
  return Object.assign(new Error(message), { code, status: 409 });
}

export const MAX_OWNER_LABEL_CHARS = 300;

/** The one definition of a well-formed cloud owner, shared by every input boundary. */
export function validOwner(owner) {
  return (
    owner &&
    typeof owner.type === 'string' &&
    owner.type.trim().length > 0 &&
    owner.type.length <= 100 &&
    typeof owner.id === 'string' &&
    owner.id.trim().length > 0 &&
    owner.id.length <= 300 &&
    (owner.label == null ||
      (typeof owner.label === 'string' &&
        owner.label.length <= MAX_OWNER_LABEL_CHARS))
  );
}

export function validOwnerGeneration(generation) {
  return Number.isSafeInteger(generation) && generation >= 0;
}

function validateGuard(guard) {
  if (!validOwner(guard?.owner))
    throw guardError('INVALID_CLOUD_OWNER', 'Cloud owner is invalid');
  if (!validOwnerGeneration(guard.generation)) {
    throw guardError(
      'INVALID_CLOUD_OWNER_GENERATION',
      'Cloud owner generation must be a non-negative integer'
    );
  }
  return { owner: guard.owner, generation: guard.generation };
}

/** Check at task start and immediately before external delivery. Writes must
 * also use the adapter's transactional guard; this read is not a write lock. */
export async function assertCloudGuard(db, userId, guard) {
  if (!guard) return;
  validateGuard(guard);
  if (typeof db.isCloudOwnerGuardValid !== 'function') {
    throw guardError(
      'CLOUD_GUARD_UNSUPPORTED',
      'Adapter cannot validate cloud owner guards'
    );
  }
  if (!(await db.isCloudOwnerGuardValid(userId, guard))) {
    throw guardError(
      'CLOUD_OWNER_RETIRED',
      'Cloud owner is retired or its generation changed'
    );
  }
}

async function resolveMetadata(resolveOwner, input, explicit) {
  const resolved =
    typeof resolveOwner === 'function' ? await resolveOwner(input) : null;
  const owner =
    explicit?.owner ??
    explicit?.metadata?.cloudOwner ??
    resolved?.owner ??
    (validOwner(resolved) ? resolved : null);
  if (owner !== null && !validOwner(owner))
    throw guardError('INVALID_CLOUD_OWNER', 'Cloud owner is invalid');
  return { owner, kind: explicit?.kind ?? resolved?.kind ?? null };
}

/** Capture persisted task identity once. Missing generations deliberately mean
 * zero, never the current generation: restoring must not revive old requests. */
export async function captureCloudTaskGuard(
  db,
  userId,
  payload,
  resolveOwner,
  task
) {
  if (!db.cloudDataManagement) return null;
  if (payload?.__cloudOwnerGuard) {
    const guard = validateGuard(payload.__cloudOwnerGuard);
    await assertCloudGuard(db, userId, guard);
    return guard;
  }
  const { owner } = await resolveMetadata(
    resolveOwner,
    { type: 'task', payload, task },
    payload
  );
  if (!owner) return null;
  const guard = validateGuard({
    owner,
    generation: payload?.ownerGeneration ?? 0
  });
  await assertCloudGuard(db, userId, guard);
  return guard;
}

/**
 * 读这个资源旧的归属记录。记录是换主密钥之前写的、解不开时按「没有旧记录」
 * 处理，这次写入照常落库并用新密钥重写这条记录。
 *
 * 这等于对这个资源放弃 CLOUD_OWNER_IMMUTABLE 那道检查，放弃得起：同一把密钥加
 * 密的资源本体也已经解不开，按归属清理时同样认不出它属于谁，旧归属在换密钥那
 * 一刻就已经失效了。写入方显式带的 owner 照旧要过停用 / 代次检查（下面的
 * assertCloudGuard）。反过来报错的话，这个 key 在用户清掉云端数据之前永远写不
 * 进去。比较并写入（expectedCloudMetadata）仍然用读到的那份旧密文，并发语义不变。
 */
async function readPreviousMetadata(stored, userKey) {
  try {
    return JSON.parse(await decryptFromStorage(stored, userKey));
  } catch (error) {
    if (!isStoredDataUndecryptableError(error)) throw error;
    console.warn('[amsg-server] 旧归属记录解不开（主密钥换过？），按没有旧记录覆盖写入');
    return null;
  }
}

/** Add ownership and transactional guard arguments at the storage boundary.
 * A task-scoped inherited guard always wins over caller-provided output fields. */
export function createCloudGuardedAdapter(
  db,
  {
    masterKey,
    resolveOwner,
    guard: inheritedGuard = null,
    userId: scopedUserId
  } = {}
) {
  db = db[RAW_CLOUD_ADAPTER] ?? db;
  if (!db.cloudDataManagement) return db;
  const methods = new Map();
  const keyFor = (userId) => deriveUserEncryptionKey(userId, masterKey);
  const metadataFor = async (userId, input, explicit, userKey) => {
    // 「保留 value」的行（adapters/d1.js 的 keepValue）没有明文可以给宿主分类，不调
    // resolveOwner，归属只看条目显式带的和已存的记录。只认 state：别的类型的 explicit
    // 是客户端发来的 payload，里面写什么字段都不该绕过宿主的归属判定。
    const keepsValue = input.type === 'state' && Boolean(explicit?.keepValue);
    const resolved = await resolveMetadata(keepsValue ? null : resolveOwner, input, explicit);
    const resourceKey =
      input.type === 'state'
        ? ['state', input.namespace, input.key]
        : input.type === 'credential'
        ? ['credential', input.credId]
        : null;
    let expectedCloudMetadata;
    if (resourceKey && typeof db.getCloudResourceMetadata === 'function') {
      const stored = await db.getCloudResourceMetadata(
        userId,
        JSON.stringify(resourceKey)
      );
      expectedCloudMetadata = stored;
      if (stored) {
        const previous = await readPreviousMetadata(stored, userKey);
        if (previous?.owner) {
          if (
            resolved.owner &&
            (previous.owner.type !== resolved.owner.type ||
              previous.owner.id !== resolved.owner.id)
          ) {
            throw guardError(
              'CLOUD_OWNER_IMMUTABLE',
              'Existing cloud resource ownership cannot be changed by ordinary writes'
            );
          }
          resolved.owner ??= previous.owner;
          resolved.kind ??= previous.kind;
        }
        // 共享资源存的是 { owner: null, kind }，上面那段不管它。没有宿主重新分类，
        // kind 得从旧记录带过来，不然这次写入会把它抹成 null。
        if (keepsValue) resolved.kind ??= previous?.kind ?? null;
      }
    }
    const inheritsOwner = input.type === 'task' || input.type === 'outbox';
    let guard;
    if (inheritedGuard && inheritsOwner) {
      guard = inheritedGuard;
    } else if (resolved.owner) {
      if (
        inheritedGuard &&
        (resolved.owner.type !== inheritedGuard.owner.type ||
          resolved.owner.id !== inheritedGuard.owner.id)
      ) {
        throw guardError(
          'CLOUD_CROSS_OWNER_WRITE',
          "A task cannot write another cloud owner's resources"
        );
      }
      guard =
        inheritedGuard ||
        validateGuard({
          owner: resolved.owner,
          generation: explicit?.ownerGeneration ?? 0
        });
    } else {
      guard = null;
    }
    await assertCloudGuard(db, userId, inheritedGuard);
    await assertCloudGuard(db, userId, guard);
    // Global/shared state stays global while its mutation is still gated by
    // the originating task. Only task/outbox descendants inherit ownership.
    const metadata = {
      owner: guard?.owner ?? resolved.owner,
      kind: resolved.kind,
      generation: guard?.generation ?? 0
    };
    return {
      cloudGuard: guard,
      encryptedCloudMetadata: await encryptForStorage(
        JSON.stringify(metadata),
        userKey
      ),
      ...(expectedCloudMetadata !== undefined ? { expectedCloudMetadata } : {})
    };
  };
  const stateIdentity = (row) => {
    const chunk = isChunkNamespace(row.namespace);
    const namespace =
      row.cloudNamespace ??
      (chunk
        ? row.namespace.slice(CHUNK_NAMESPACE_PREFIX.length)
        : row.namespace);
    let key = row.cloudKey ?? row.key ?? row.keyPrefix;
    if (chunk && row.cloudKey === undefined && typeof key === 'string')
      key = key.slice(0, key.lastIndexOf('\u001f'));
    return { namespace, key };
  };
  const wrap = (name, fn) => {
    if (typeof db[name] === 'function') methods.set(name, fn);
  };
  // The sidecar compare-and-set works on ciphertext, which changes on every
  // write (fresh IV), so a concurrent writer fails it even when ownership is
  // unchanged. Recomputing from the new sidecar keeps last-write-wins while the
  // ownership rules above still decide what the retry may write.
  const withSidecarRetry = async (attempt) => {
    for (let tries = 0; ; tries++) {
      try {
        return await attempt();
      } catch (error) {
        if (error?.code !== 'CLOUD_RESOURCE_CHANGED') throw error;
        if (tries >= 2) throw Object.assign(error, { status: error.status ?? 409 });
      }
    }
  };

  for (const method of ['createTask', 'createTaskSuperseding']) {
    wrap(method, async (params, supersedesUuid) => {
      const key = await keyFor(params.user_id);
      const payload = JSON.parse(
        await decryptFromStorage(params.encrypted_payload, key)
      );
      // A client must not forge the internal identity of a newly scheduled task.
      delete payload.__cloudOwnerGuard;
      const metadata = await metadataFor(
        params.user_id,
        { type: 'task', payload, task: params },
        payload,
        key
      );
      if (metadata.cloudGuard) payload.__cloudOwnerGuard = metadata.cloudGuard;
      const next = {
        ...params,
        ...metadata,
        encrypted_payload: await encryptForStorage(JSON.stringify(payload), key)
      };
      return method === 'createTaskSuperseding'
        ? db[method](next, supersedesUuid, metadata.cloudGuard)
        : db[method](next, metadata.cloudGuard);
    });
  }

  wrap(
    'upsertClientState',
    (userId, entries, cleanups = [], now = Date.now()) => withSidecarRetry(async () => {
      const key = await keyFor(userId);
      const roots = new Map();
      const rows = [];
      for (const entry of entries) {
        const identity = stateIdentity(entry);
        const token = JSON.stringify([identity.namespace, identity.key]);
        let metadata = roots.get(token);
        if (!metadata) {
          let value = entry.cloudValue;
          if (
            value === undefined &&
            entry.value &&
            !isChunkNamespace(entry.namespace) &&
            !parseChunkedRootCount(entry.value)
          ) {
            value = await decryptFromStorage(entry.value, key);
          }
          metadata = await metadataFor(
            userId,
            { type: 'state', ...identity, value, row: entry },
            entry,
            key
          );
          roots.set(token, metadata);
        }
        rows.push(
          isChunkNamespace(entry.namespace)
            ? { ...entry, cloudGuard: metadata.cloudGuard }
            : { ...entry, ...metadata }
        );
      }
      const guardedCleanups = [];
      for (const cleanup of cleanups) {
        const identity = stateIdentity(cleanup);
        const token = JSON.stringify([identity.namespace, identity.key]);
        const metadata =
          roots.get(token) ??
          (await metadataFor(
            userId,
            {
              type: 'state',
              ...identity,
              value: cleanup.cloudValue,
              row: cleanup
            },
            cleanup,
            key
          ));
        guardedCleanups.push({
          ...cleanup,
          cloudGuard: metadata.cloudGuard,
          cloudMetadataKey: JSON.stringify([
            'state',
            identity.namespace,
            identity.key
          ]),
          ...(metadata.expectedCloudMetadata !== undefined
            ? { expectedCloudMetadata: metadata.expectedCloudMetadata }
            : {})
        });
      }
      return db.upsertClientState(
        userId,
        rows,
        guardedCleanups,
        now,
        inheritedGuard
      );
    })
  );

  wrap('upsertLlmCredentials', (userId, entries) => withSidecarRetry(async () => {
    const key = await keyFor(userId);
    const rows = [];
    for (const entry of entries) {
      const value = JSON.parse(
        await decryptFromStorage(entry.encryptedValue, key)
      );
      const metadata = await metadataFor(
        userId,
        { type: 'credential', credId: entry.credId, value, row: entry },
        entry,
        key
      );
      rows.push({ ...entry, ...metadata });
    }
    return db.upsertLlmCredentials(userId, rows, inheritedGuard);
  }));

  wrap('appendOutboxMessages', async (userId, entries) => {
    const key = await keyFor(userId);
    const rows = [];
    for (const entry of entries) {
      const payload = JSON.parse(await decryptFromStorage(entry.payload, key));
      const metadata = await metadataFor(
        userId,
        { type: 'outbox', payload, row: entry },
        payload,
        key
      );
      rows.push({ ...entry, ...metadata });
    }
    return db.appendOutboxMessages(userId, rows, inheritedGuard);
  });

  if (inheritedGuard) {
    wrap('updateTaskById', async (id, updates) => {
      if (scopedUserId)
        await assertCloudGuard(db, scopedUserId, inheritedGuard);
      return db.updateTaskById(id, updates, inheritedGuard);
    });
  }

  wrap(
    'updateTaskByUuid',
    async (uuid, userId, encryptedPayload, extraFields) => {
      const existing = await db.getTaskByUuid(uuid, userId);
      if (!existing) return null;
      const key = await keyFor(userId);
      const originalPayload = JSON.parse(
        await decryptFromStorage(existing.encrypted_payload, key)
      );
      const originalGuard = await captureCloudTaskGuard(
        db,
        userId,
        originalPayload,
        resolveOwner,
        existing
      );
      if (
        inheritedGuard &&
        originalGuard &&
        (originalGuard.owner.type !== inheritedGuard.owner.type ||
          originalGuard.owner.id !== inheritedGuard.owner.id)
      ) {
        throw guardError(
          'CLOUD_CROSS_OWNER_WRITE',
          'A task cannot update another cloud owner'
        );
      }
      const guard = inheritedGuard || originalGuard;
      await assertCloudGuard(db, userId, guard);
      const payload = JSON.parse(
        await decryptFromStorage(encryptedPayload, key)
      );
      delete payload.__cloudOwnerGuard;
      if (guard) payload.__cloudOwnerGuard = guard;
      // Scheduling identity is fixed for this task. Ordinary updates cannot
      // relabel it or replace the generation captured at creation.
      for (const field of ['owner', 'ownerGeneration']) {
        if (originalPayload[field] !== undefined)
          payload[field] = originalPayload[field];
        else delete payload[field];
      }
      if (payload.metadata && typeof payload.metadata === 'object') {
        if (originalPayload.metadata?.cloudOwner !== undefined)
          payload.metadata.cloudOwner = originalPayload.metadata.cloudOwner;
        else delete payload.metadata.cloudOwner;
      }
      return db.updateTaskByUuid(
        uuid,
        userId,
        await encryptForStorage(JSON.stringify(payload), key),
        extraFields,
        guard
      );
    }
  );

  return new Proxy(db, {
    get(target, property) {
      if (property === RAW_CLOUD_ADAPTER) return target;
      if (methods.has(property)) return methods.get(property);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}
