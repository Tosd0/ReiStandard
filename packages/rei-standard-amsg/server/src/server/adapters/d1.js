/**
 * Cloudflare D1 (SQLite) Database Adapter.
 *
 * @implements {import('./interface.js').DbAdapter}
 *
 * Timestamps are stored as ISO8601 UTC TEXT. Every timestamp is normalized
 * with new Date(v).toISOString() before store/compare so lexical ordering
 * equals chronological ordering (mixed offsets like +08:00 vs Z are unified).
 */

import {
  SQLITE_TABLE_SQL,
  SQLITE_ALL_INDEXES,
  SQLITE_MIGRATIONS,
  CLIENT_STATE_TABLE_SQL,
  PUSH_SUBSCRIPTION_TABLE_SQL,
  LLM_CREDENTIALS_TABLE_SQL,
  MESSAGE_OUTBOX_TABLE_SQL,
  CLOUD_DATA_TABLES_SQL,
  CLOUD_DATA_DELETE_TRIGGERS,
  SQLITE_REQUIRED_SCHEMA
} from './schema.sqlite.js';
// 列名不分方言：可写列的白名单、任务行的两套 SELECT 列集，三个适配器共用
// schema.js 里的这一份，加列只改一处。
import { UPDATABLE_COLUMNS, TASK_DELIVERY_COLUMNS, TASK_DETAIL_COLUMNS, CLEANUP_BATCH_LIMIT } from './schema.js';

/**
 * 「key 以 prefix 开头」的字典序上界：`key >= prefix AND key < prefixRangeEnd(prefix)`。
 *
 * 上界的算法是把 prefix 的最后一个码位换成它的下一个码位。SQLite 的默认排序
 * （BINARY）按 UTF-8 字节比大小，而 UTF-8 的字节序与码位序一致，所以这样得到
 * 的正是「所有以 prefix 开头的字符串」之后紧邻的那个位置，不多不少。
 * client_state 的 key 列是普通 TEXT、没有 COLLATE NOCASE（见
 * adapters/schema.sqlite.js 的 CLIENT_STATE_TABLE_SQL），这个前提成立。
 *
 * 两种码位没有「下一个」，退一步改前一个码位：
 *   - U+D7FF：+1 会落进代理区（U+D800-U+DFFF），那不是合法字符，直接跨到 U+E000；
 *   - U+10FFFF：已经是最大码位，没有下一个，改前一个码位（不会多删——以
 *     U+10FFFF 开头的那批本来就排在同前缀那一族的最后面）。
 * 一路退到空串表示这个 prefix 没有上界，范围条件因此一行都匹配不上；宁可少删
 * 留下几行孤儿切片，也不能多删把别的 key 的切片带走。实际用到的 prefix 结尾固
 * 定是 \u001f（见 lib/state-chunks.js 的 SEP），这两条走不到，写全只是为了以后
 * 换分隔符时不出意外。
 *
 * @param {string} prefix
 * @returns {string} 上界；空串表示没有上界
 */
function prefixRangeEnd(prefix) {
  const points = Array.from(prefix); // 按码位切，别把代理对劈成两半
  while (points.length > 0) {
    const cp = points[points.length - 1].codePointAt(0);
    if (cp === 0xd7ff) {
      points[points.length - 1] = String.fromCodePoint(0xe000);
      return points.join('');
    }
    if (cp < 0x10ffff) {
      points[points.length - 1] = String.fromCodePoint(cp + 1);
      return points.join('');
    }
    points.pop();
  }
  return '';
}

// D1 单条语句最多 100 个绑定参数，第 101 个直接报 `too many SQL variables`
// （D1_ERROR 7500），语句根本执行不了。这个数算的是**整条语句**的参数总数，
// 不只是 IN (...) 里那部分。
const D1_MAX_BOUND_PARAMS = 100;

/**
 * 把要塞进 IN (...) 的一串值按 D1 的绑定参数上限切批。
 *
 * 额度按语句实际算、不是写死一批 100 个：每条语句除了 IN 列表还有自己的固定
 * 参数（`user_id = ?`、`SET acked_at = ?` 这些），可用额度是
 * `D1_MAX_BOUND_PARAMS - 固定参数个数`。所以同样 200 个 id，只有 `user_id`
 * 一个固定参数的 DELETE 切成 99+99+2，多一个 SET 的 UPDATE 切成 98+98+4。
 *
 * @param {unknown[]} values - IN 列表里的值
 * @param {number} fixedParams - 同一条语句里除 IN 列表之外的绑定参数个数
 * @returns {unknown[][]} 每批一个数组；values 为空时返回空数组
 */
function chunkForBoundParams(values, fixedParams) {
  const perStatement = D1_MAX_BOUND_PARAMS - fixedParams;
  if (perStatement < 1) {
    throw new Error(
      `[amsg-server D1] 固定参数已占满 ${D1_MAX_BOUND_PARAMS} 个绑定位，IN 列表放不下`
    );
  }
  const batches = [];
  for (let i = 0; i < values.length; i += perStatement) {
    batches.push(values.slice(i, i + perStatement));
  }
  return batches;
}

// 库里除了本库建的表，还有两类内部表：SQLite 自己的（`sqlite_` 开头）和
// Cloudflare 塞进 D1 的（`_cf_` 开头，新建的库自带一张 `_cf_KV`）。它们都不属于
// 本库的 schema，describeSchema() 要跳过。
//
// `_cf_` 这一类还有更硬的理由：对它跑 `PRAGMA table_info` 会被 D1 的 authorizer
// 直接拒掉（`D1_ERROR: not authorized: SQLITE_AUTH`），异常会把整个
// describeSchema() 带崩，schema 自查跟着一起废。新建的库自带 `_cf_KV`、早先建的
// 老库没有，症状因此是「新部署的后端必挂、老部署反而一切正常」。
//
// 判断放在 JS 侧、不写进 SQL 的 WHERE：LIKE 里的 `_` 是「任意单个字符」通配符，
// `NOT LIKE '_cf_%'` 会顺手吃掉 `acfg_notes` 这类正常表名，要写对还得额外挂
// ESCAPE 子句。用 startsWith 就没有这层坑。
const INTERNAL_TABLE_PREFIXES = ['sqlite_', '_cf_'];

/**
 * 「client_state 还没有 value_hash 这一列」的报错。列是后加的，已部署的表在跑过
 * initSchema() 之前没有它；SELECT / UPDATE 与 INSERT 的措辞不同，两种都认。
 */
function isMissingValueHashColumn(error) {
  return /(no such column|has no column named)\b.*\bvalue_hash\b/i.test(error?.message || '');
}

function isInternalTableName(name) {
  return INTERNAL_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export class D1Adapter {
  /** @param {{ prepare: (sql: string) => any }} db - Cloudflare D1 binding */
  constructor(db) {
    /** @private */
    this._db = db;
    /**
     * 支持「保留 value」的写入（entries[i].keepValue）和带标签的时间戳查询，
     * `PUT /client-state` 才会走只带哈希的条目那条路。见 adapters/interface.js。
     */
    this.clientStateValueHash = true;
    /** @private 表还没补 value_hash 列：写入直接用不带这一列的语句，不必每次先失败一回。 */
    this._valueHashColumnMissing = false;
  }

  /** @private */
  _now() {
    return new Date().toISOString();
  }

  /** @private */
  _iso(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      throw new Error(`[amsg-server D1] invalid timestamp: ${value}`);
    }
    return d.toISOString();
  }

  /**
   * 组一组带 `IN (...)` 的语句：值多到一条塞不下时，按 D1 的绑定参数上限切成
   * 几条（见 chunkForBoundParams）。
   *
   * 只有拿得到事务的绑定才切。没有 batch() 的绑定（测试 shim、自定义适配器，
   * 都不是真实 D1）原样发一条不切的语句：切批是为 D1 那条上限服务的，这类绑
   * 定不受它约束，切了反倒会因为没有事务而多出一个「写一半」的中间态。
   *
   * @private
   * @param {(placeholders: string) => string} buildSql - 拿占位符串（`?, ?, ?`）组 SQL
   * @param {unknown[]} leadingParams - IN 列表之前的固定参数，按出现顺序
   * @param {unknown[]} values - IN 列表里的全部值
   * @returns {any[]} 已经 bind 好的语句
   */
  _prepareInClauseStatements(buildSql, leadingParams, values) {
    const batches = typeof this._db.batch === 'function'
      ? chunkForBoundParams(values, leadingParams.length)
      : [values];
    return batches.map((batch) => this._db
      .prepare(buildSql(batch.map(() => '?').join(', ')))
      .bind(...leadingParams, ...batch));
  }

  /**
   * 带 `IN (...)` 的批量写，切成几条也仍然是一次原子操作。
   *
   * 一条语句本来天然原子，拆开之后这份保证得自己补回来，否则就会多出「只删掉
   * 前 99 个」「只 ack 了前 98 条」这类比原问题更难查的中间态。D1 的 batch()
   * 是隐式事务——其中一条失败，整批回滚——正好接住这件事。
   *
   * 一条就够时照旧单发，跟切批以前走的是同一条路，常见调用（一次三五个 id）
   * 的行为一个字节都没变。
   *
   * @private
   * @param {(placeholders: string) => string} buildSql
   * @param {unknown[]} leadingParams
   * @param {unknown[]} values
   * @returns {Promise<number>} 各批影响行数之和
   */
  async _runInClauseWrite(buildSql, leadingParams, values) {
    const statements = this._prepareInClauseStatements(buildSql, leadingParams, values);
    if (statements.length === 0) return 0;
    if (statements.length === 1) {
      const res = await statements[0].run();
      return res.meta.changes || 0;
    }
    const results = await this._db.batch(statements);
    return results.reduce((n, res) => n + (res.meta.changes || 0), 0);
  }

  /** A complete management implementation needs real transactional batches. */
  get cloudDataManagement() { return typeof this._db.batch === 'function'; }

  _cloudGuardPredicate(userId, guard) {
    if (!guard?.owner || !Number.isSafeInteger(guard.generation) || guard.generation < 0) {
      throw new Error('Invalid cloud owner guard');
    }
    return {
      sql: `COALESCE((SELECT active = 1 AND generation = ? FROM cloud_data_owners
        WHERE user_id = ? AND owner_type = ? AND owner_id = ?), ? = 0)`,
      args: [guard.generation, userId, guard.owner.type, guard.owner.id, guard.generation]
    };
  }

  async _cloudBatch(statements, userId, guards = [], metadata = new Map()) {
    const assertions = guards.filter(Boolean).map((guard) => {
      const condition = this._cloudGuardPredicate(userId, guard);
      return this._db.prepare(`INSERT INTO cloud_guard_assertions (allowed)
        SELECT 0 WHERE NOT (${condition.sql})`).bind(...condition.args);
    });
    for (const item of metadata.values()) {
      if (Object.hasOwn(item,'expected')) assertions.push(this._db.prepare(
        `INSERT INTO cloud_guard_assertions (metadata_allowed) SELECT 0 WHERE NOT (
          (SELECT encrypted_value FROM cloud_resource_metadata WHERE user_id=? AND resource_key=?) IS ?)`
      ).bind(userId,item.key,item.expected));
    }
    const expanded = [...assertions];
    const indexes = [];
    for (let i = 0; i < statements.length; i++) {
      indexes.push(expanded.length);
      expanded.push(statements[i]);
      const item = metadata.get(i);
      if (item?.value) {
        expanded.push(this._db.prepare(`INSERT INTO cloud_resource_metadata
          (user_id, resource_key, encrypted_value) SELECT ?, ?, ? WHERE changes() > 0
          ON CONFLICT (user_id, resource_key) DO UPDATE SET encrypted_value = excluded.encrypted_value`
        ).bind(userId, item.key, item.value));
      }
    }
    if (expanded.length === 0) return [];
    if (expanded.length === 1 && assertions.length === 0) return [await expanded[0].run()];
    if ((assertions.length || expanded.length !== statements.length) && !this.cloudDataManagement) {
      throw new Error('Cloud management requires transactional batches');
    }
    try {
      let results;
      if (this.cloudDataManagement) results = await this._db.batch(expanded);
      else { results=[]; for (const stmt of expanded) results.push(await stmt.run()); }
      return indexes.map((index) => results[index]);
    } catch (error) {
      if (/cloud_metadata_guard/.test(error.message || '')) {
        // 409：这是请求撞上并发 / 守卫，不是服务端故障，worker 按 status 回而不是 500。
        throw Object.assign(new Error('Cloud resource ownership changed'), {code:'CLOUD_RESOURCE_CHANGED', status: 409});
      }
      if (/cloud_owner_guard/.test(error.message || '')) {
        const denied = new Error('Cloud owner is retired or generation changed');
        denied.code = 'CLOUD_OWNER_RETIRED';
        denied.status = 409;
        throw denied;
      }
      throw error;
    }
  }

  async getCloudResourceMetadata(userId,resourceKey) {
    const row=await this._db.prepare('SELECT encrypted_value FROM cloud_resource_metadata WHERE user_id=? AND resource_key=?').bind(userId,resourceKey).first();
    return row?.encrypted_value ?? null;
  }

  async getOutboxPayload(userId, messageId) {
    const row = await this._db.prepare(
      'SELECT payload FROM message_outbox WHERE user_id = ? AND message_id = ? LIMIT 1'
    ).bind(userId, messageId).first();
    return row?.payload ?? null;
  }

  async listCloudResourceRows(userId) {
    const queries = {
      task: 'SELECT * FROM scheduled_messages WHERE user_id = ?',
      state: `SELECT user_id, namespace, key,
        CASE WHEN LENGTH(value) <= 1024 THEN value ELSE NULL END AS value,
        LENGTH(CAST(value AS BLOB)) AS byte_size,
        substr(value, 1, 128) AS value_prefix,
        CASE WHEN LENGTH(value) > 128 THEN substr(value, -64) ELSE '' END AS value_suffix,
        updated_at
        FROM client_state WHERE user_id = ?`,
      credential: 'SELECT * FROM llm_credentials WHERE user_id = ?',
      outbox: `SELECT id, user_id, message_id, task_uuid, session_id, message_index, total_messages,
        CASE WHEN LENGTH(payload) <= 1024 THEN payload ELSE NULL END AS payload,
        LENGTH(CAST(payload AS BLOB)) AS byte_size,
        substr(payload, 1, 128) AS payload_prefix,
        CASE WHEN LENGTH(payload) > 128 THEN substr(payload, -64) ELSE '' END AS payload_suffix,
        created_at, delivered_at, acked_at
        FROM message_outbox WHERE user_id = ?`,
      subscription: 'SELECT * FROM push_subscriptions WHERE user_id = ?',
      metadata: 'SELECT * FROM cloud_resource_metadata WHERE user_id = ?'
    };
    const result = {gaps:[]};
    await Promise.all(Object.entries(queries).map(async ([type, sql]) => {
      try {
        const response = await this._db.prepare(sql).bind(userId).all();
        result[type] = response.results || [];
      } catch {
        result[type] = [];
        result.gaps.push({source:type,code:'READ_FAILED',message:'Cloud storage source could not be read'});
      }
    }));
    return result;
  }

  async _cloudRecord(row) {
    if (!row) return null;
    let data=row.data;
    const marker=/^\u001famsg-record\u001f([1-9][0-9]*)$/.exec(data);
    if (marker) {
      const result=await this._db.prepare(`SELECT chunk_index,value FROM cloud_data_record_chunks
        WHERE user_id=? AND kind=? AND id=? AND write_token=? ORDER BY chunk_index`
      ).bind(row.user_id,row.kind,row.id,row.write_token).all();
      const chunks=result.results || [];
      if (chunks.length !== Number(marker[1]) || chunks.some((chunk,index)=>chunk.chunk_index!==index)) {
        throw Object.assign(new Error('Cloud management record chunks are incomplete'),{code:'CLOUD_RECORD_INCOMPLETE'});
      }
      data=chunks.map((chunk)=>chunk.value).join('');
    }
    return {id:row.id,userId:row.user_id,kind:row.kind,data,updatedAt:row.updated_at};
  }

  async putCloudDataRecord(userId, kind, id, data, {idempotencyKey = null, createOnly = false, leaseToken, work} = {}) {
    // Storage ciphertext is ASCII; bounded slices avoid D1's per-row size limit.
    const slices=[];
    if (data.length > 200*1024) for (let offset=0;offset<data.length;offset+=200*1024) slices.push(data.slice(offset,offset+200*1024));
    const rootValue=slices.length ? '\u001famsg-record\u001f'+slices.length : data;
    const writeToken=globalThis.crypto.randomUUID();
    const now=Date.now();
    const statements=[];
    if (leaseToken !== undefined) {
      statements.push(this._db.prepare(`UPDATE cloud_data_records SET data=?,updated_at=?,write_token=?
        WHERE user_id=? AND kind=? AND id=? AND lease_token=? AND lease_until>?`
      ).bind(rootValue,now,writeToken,userId,kind,id,leaseToken,now));
    } else {
      const conflict=idempotencyKey || createOnly ? 'DO NOTHING' : 'DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at,write_token=excluded.write_token';
      statements.push(this._db.prepare(`INSERT INTO cloud_data_records (user_id,kind,id,data,idempotency_key,updated_at,write_token)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT ${conflict}`).bind(userId,kind,id,rootValue,idempotencyKey,now,writeToken));
    }
    const rootGate='EXISTS (SELECT 1 FROM cloud_data_records WHERE user_id=? AND kind=? AND id=? AND write_token=?)';
    statements.push(this._db.prepare(`DELETE FROM cloud_data_record_chunks WHERE user_id=? AND kind=? AND id=? AND ${rootGate}`
    ).bind(userId,kind,id,userId,kind,id,writeToken));
    for (let index=0;index<slices.length;index++) {
      statements.push(this._db.prepare(`INSERT INTO cloud_data_record_chunks (user_id,kind,id,chunk_index,value,write_token)
        SELECT ?,?,?,?,?,? WHERE ${rootGate}`
      ).bind(userId,kind,id,index,slices[index],writeToken,userId,kind,id,writeToken));
    }
    const schedule = work ?? (['inventory','plan'].includes(kind)
      ? { nextRunAt: null, expiresAt: now + 3600000 } : null);
    if (schedule) statements.push(this._db.prepare(`INSERT INTO cloud_data_work (user_id,kind,id,next_run_at,expires_at)
      SELECT ?,?,?,?,? WHERE ${rootGate}
      ON CONFLICT (user_id,kind,id) DO UPDATE SET next_run_at=excluded.next_run_at,expires_at=excluded.expires_at`
    ).bind(userId,kind,id,schedule.nextRunAt ?? null,schedule.expiresAt ?? null,userId,kind,id,writeToken));
    if (!this.cloudDataManagement) throw new Error('Cloud management requires transactional batches');
    const results=await this._db.batch(statements);
    if (leaseToken !== undefined && !results[0].meta.changes) throw Object.assign(new Error('Cloud operation processing lease was lost'),{code:'CLOUD_LEASE_LOST'});
    if (idempotencyKey) {
      return this._cloudRecord(await this._db.prepare(`SELECT * FROM cloud_data_records WHERE user_id=? AND kind=? AND idempotency_key=?`).bind(userId,kind,idempotencyKey).first());
    }
    if (createOnly) {
      return this.getCloudDataRecord(userId,kind,id);
    }
    return {id,userId,kind,data,updatedAt:now};
  }

  async getCloudDataRecord(userId, kind, id) {
    return this._cloudRecord(await this._db.prepare('SELECT * FROM cloud_data_records WHERE user_id=? AND kind=? AND id=?').bind(userId,kind,id).first());
  }

  async getCloudDataRecordByIdempotency(userId,kind,idempotencyKey) {
    return this._cloudRecord(await this._db.prepare('SELECT * FROM cloud_data_records WHERE user_id=? AND kind=? AND idempotency_key=?').bind(userId,kind,idempotencyKey).first());
  }

  async _cloudRecordForList(row) {
    try { return await this._cloudRecord(row); }
    catch (error) {
      return {id:row.id,userId:row.user_id,kind:row.kind,data:null,
        error:error.code==='CLOUD_RECORD_INCOMPLETE' ? error.code : 'CLOUD_RECORD_READ_FAILED',updatedAt:row.updated_at};
    }
  }

  async listCloudDataRecords(userId, kind) {
    const rows = await this._db.prepare('SELECT * FROM cloud_data_records WHERE user_id=? AND kind=? ORDER BY updated_at DESC, id').bind(userId,kind).all();
    return Promise.all((rows.results || []).map((row) => this._cloudRecordForList(row)));
  }

  async listCloudDataRecordsAcrossUsers(kind) {
    const rows = await this._db.prepare('SELECT * FROM cloud_data_records WHERE kind=? ORDER BY updated_at, id').bind(kind).all();
    return Promise.all((rows.results || []).map((row) => this._cloudRecordForList(row)));
  }

  async claimCloudDataRecord(userId,kind,id,leaseMs,leaseToken = null) {
    const now = Date.now();
    const result = await this._db.prepare(`UPDATE cloud_data_records SET lease_until=?,lease_token=?
      WHERE user_id=? AND kind=? AND id=? AND (lease_until IS NULL OR lease_until <= ?)`
    ).bind(now + leaseMs,leaseToken,userId,kind,id,now).run();
    return result.meta.changes > 0;
  }

  async releaseCloudDataRecord(userId,kind,id,leaseToken) {
    const tokenGate=leaseToken === undefined ? '' : ' AND lease_token=?';
    const params=[userId,kind,id,...(leaseToken === undefined ? [] : [leaseToken])];
    await this._db.prepare(`UPDATE cloud_data_records SET lease_until=NULL,lease_token=NULL WHERE user_id=? AND kind=? AND id=?${tokenGate}`).bind(...params).run();
  }

  async renewCloudDataRecordLease(userId,kind,id,leaseMs,leaseToken) {
    const now=Date.now();
    const result=await this._db.prepare(`UPDATE cloud_data_records SET lease_until=?
      WHERE user_id=? AND kind=? AND id=? AND lease_token=? AND lease_until>?`
    ).bind(now+leaseMs,userId,kind,id,leaseToken,now).run();
    return result.meta.changes > 0;
  }

  async deleteCloudDataRecord(userId,kind,id) {
    if (!this.cloudDataManagement) throw new Error('Cloud management requires transactional batches');
    const results=await this._db.batch([
      this._db.prepare('DELETE FROM cloud_data_record_chunks WHERE user_id=? AND kind=? AND id=?').bind(userId,kind,id),
      this._db.prepare('DELETE FROM cloud_data_records WHERE user_id=? AND kind=? AND id=?').bind(userId,kind,id)
    ]);
    return results[1].meta.changes > 0;
  }

  async cleanupCloudDataRecords(kind,beforeMs) {
    if (!this.cloudDataManagement) throw new Error('Cloud management requires transactional batches');
    const now=Date.now();
    const results=await this._db.batch([
      this._db.prepare(`DELETE FROM cloud_data_record_chunks AS c WHERE c.kind=? AND EXISTS
        (SELECT 1 FROM cloud_data_records r WHERE r.user_id=c.user_id AND r.kind=c.kind AND r.id=c.id
          AND r.updated_at < ? AND (r.lease_until IS NULL OR r.lease_until <= ?))`).bind(kind,beforeMs,now),
      this._db.prepare(`DELETE FROM cloud_data_records WHERE kind=? AND updated_at < ?
        AND (lease_until IS NULL OR lease_until <= ?)`).bind(kind,beforeMs,now)
    ]);
    return results[1].meta.changes || 0;
  }

  async listDueCloudDataOperations(now = Date.now(), limit = 25) {
    const result = await this._db.prepare(`SELECT r.* FROM cloud_data_work w JOIN cloud_data_records r
      ON r.user_id=w.user_id AND r.kind=w.kind AND r.id=w.id
      WHERE w.kind='operation' AND w.next_run_at IS NOT NULL AND w.next_run_at<=?
        AND (r.lease_until IS NULL OR r.lease_until<=?)
      ORDER BY w.next_run_at LIMIT ?`).bind(now,now,limit).all();
    // writeToken lets the caller reschedule only the exact version it was handed.
    return Promise.all((result.results || []).map(async row => ({ ...await this._cloudRecordForList(row), writeToken: row.write_token })));
  }

  async cleanupExpiredCloudDataRecords(now = Date.now(), limit = 100) {
    // Recheck expiry and lease in the deleting statement, inside the same batch.
    const result = await this._db.prepare(`DELETE FROM cloud_data_records WHERE rowid IN (
      SELECT r.rowid FROM cloud_data_work w JOIN cloud_data_records r
      ON r.user_id=w.user_id AND r.kind=w.kind AND r.id=w.id
      WHERE w.expires_at IS NOT NULL AND w.expires_at<=?
        AND (r.lease_until IS NULL OR r.lease_until<=?) ORDER BY w.expires_at LIMIT ?
    )`).bind(now,now,limit).run();
    return result.meta.changes || 0;
  }

  async getCloudMaintenanceBatch(name, table, limit = 100) {
    if (!['cloud_resource_metadata','cloud_data_records'].includes(table)) throw new Error('Invalid maintenance source');
    let marker = await this._db.prepare('SELECT * FROM cloud_data_maintenance WHERE name=?').bind(name).first();
    if (!marker) {
      await this._db.prepare(`INSERT INTO cloud_data_maintenance (name,cursor,upper_bound,completed)
        SELECT ?,0,COALESCE(MAX(rowid),0),0 FROM ${table} WHERE 1 ON CONFLICT (name) DO NOTHING`).bind(name).run();
      marker = await this._db.prepare('SELECT * FROM cloud_data_maintenance WHERE name=?').bind(name).first();
    }
    if (marker.completed) return { rows: [], completed: true };
    // Only operations need their content to derive a schedule; snapshots and sidecars are indexed by identity.
    const columns = table === 'cloud_data_records'
      ? "rowid AS maintenance_rowid,user_id,kind,id,updated_at,write_token,CASE WHEN kind='operation' THEN data END AS data"
      : 'rowid AS maintenance_rowid';
    const result = await this._db.prepare(`SELECT ${columns} FROM ${table}
      WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`).bind(marker.cursor,marker.upper_bound,limit).all();
    return { rows: result.results || [], upperBound: marker.upper_bound, cursor: marker.cursor, completed: false };
  }

  async finishCloudMaintenanceBatch(name, cursor, completed) {
    await this._db.prepare(`UPDATE cloud_data_maintenance SET cursor=MAX(cursor,?),completed=MAX(completed,?) WHERE name=?`)
      .bind(cursor,completed ? 1 : 0,name).run();
  }

  /**
   * Index a whole repair batch in one statement. Never overwrites an existing schedule, and
   * skips a record that was rewritten after the batch was read.
   */
  async indexCloudDataRecordWorkBatch(entries) {
    if (!entries.length) return;
    const rows = entries.map(({ userId,kind,id,work,writeToken }) =>
      [userId,kind,id,work.nextRunAt ?? null,work.expiresAt ?? null,writeToken ?? null]);
    await this._db.prepare(`INSERT INTO cloud_data_work (user_id,kind,id,next_run_at,expires_at)
      SELECT r.user_id,r.kind,r.id,json_extract(j.value,'$[3]'),json_extract(j.value,'$[4]')
      FROM json_each(?) j JOIN cloud_data_records r ON r.user_id=json_extract(j.value,'$[0]')
        AND r.kind=json_extract(j.value,'$[1]') AND r.id=json_extract(j.value,'$[2]')
        AND r.write_token IS json_extract(j.value,'$[5]')
      WHERE 1 ON CONFLICT (user_id,kind,id) DO NOTHING`).bind(JSON.stringify(rows)).run();
  }

  /** Move an indexed record's schedule, unless the record was rewritten since the caller read it. */
  async rescheduleCloudDataRecordWork(userId,kind,id,work,expectedWriteToken = null) {
    const result = await this._db.prepare(`UPDATE cloud_data_work SET next_run_at=?,expires_at=?
      WHERE user_id=? AND kind=? AND id=? AND EXISTS (SELECT 1 FROM cloud_data_records r
        WHERE r.user_id=cloud_data_work.user_id AND r.kind=cloud_data_work.kind AND r.id=cloud_data_work.id AND r.write_token IS ?)`)
      .bind(work.nextRunAt ?? null,work.expiresAt ?? null,userId,kind,id,expectedWriteToken).run();
    return result.meta.changes > 0;
  }

  async readCloudMaintenanceRecord(row) { return this._cloudRecordForList(row); }

  async repairCloudResourceMetadata(limit = 100) {
    const name = 'metadata-sidecars-v1';
    const batch = await this.getCloudMaintenanceBatch(name,'cloud_resource_metadata',limit);
    if (batch.completed) return;
    const cursor = batch.rows.at(-1)?.maintenance_rowid ?? batch.upperBound;
    if (batch.rows.length) await this.cleanupCloudResourceMetadata(null,{ after: batch.cursor, through: cursor });
    await this.finishCloudMaintenanceBatch(name,cursor,batch.rows.length < limit || cursor >= batch.upperBound);
  }

  /** One explicit repair, or a bounded upgrade batch; never called as a recurring sweep. */
  async cleanupCloudResourceMetadata(userId = null, range = null) {
    const targets = {
      task: [`SELECT 1 FROM scheduled_messages r WHERE r.user_id=m.user_id AND r.uuid=json_extract(m.resource_key,'$[1]')`],
      state: [
        `SELECT 1 FROM client_state r WHERE r.user_id=m.user_id
          AND r.namespace=json_extract(m.resource_key,'$[1]') AND r.key=json_extract(m.resource_key,'$[2]')`,
        `SELECT 1 FROM client_state r WHERE r.user_id=m.user_id
          AND r.namespace=char(31)||'amsg-chunks'||char(31)||json_extract(m.resource_key,'$[1]')
          AND r.key >= json_extract(m.resource_key,'$[2]')||char(31)
          AND r.key < json_extract(m.resource_key,'$[2]')||char(32)`
      ],
      credential: [`SELECT 1 FROM llm_credentials r WHERE r.user_id=m.user_id AND r.cred_id=json_extract(m.resource_key,'$[1]')`],
      outbox: [`SELECT 1 FROM message_outbox r WHERE r.user_id=m.user_id AND r.message_id=json_extract(m.resource_key,'$[1]')`],
      subscription: [`SELECT 1 FROM push_subscriptions r WHERE r.user_id=m.user_id`]
    };
    const statements = Object.entries(targets).map(([type,exists]) => {
      const conditions = ["json_valid(resource_key)", "json_extract(resource_key,'$[0]')=?"];
      const args = [type];
      if (userId !== null) { conditions.unshift('user_id=?'); args.unshift(userId); }
      if (range) { conditions.unshift('m.rowid>? AND m.rowid<=?'); args.unshift(range.after,range.through); }
      return this._db.prepare(`DELETE FROM cloud_resource_metadata AS m WHERE ${conditions.join(' AND ')}
        AND ${exists.map(sql => `NOT EXISTS (${sql})`).join(' AND ')}`).bind(...args);
    });
    const results = await this._cloudBatch(statements,userId);
    return results.reduce((sum,result) => sum + (result.meta.changes || 0),0);
  }

  async listCloudOwners(userId) {
    const response=await this._db.prepare('SELECT owner_type,owner_id,active,generation,updated_at FROM cloud_data_owners WHERE user_id=? ORDER BY owner_type,owner_id').bind(userId).all();
    return (response.results || []).map((row)=>({owner:{type:row.owner_type,id:row.owner_id},active:!!row.active,generation:row.generation,updatedAt:row.updated_at}));
  }

  async getCloudOwner(userId, owner) {
    const row = await this._db.prepare('SELECT active,generation,updated_at FROM cloud_data_owners WHERE user_id=? AND owner_type=? AND owner_id=?').bind(userId,owner.type,owner.id).first();
    return row ? {active:!!row.active,generation:row.generation,updatedAt:row.updated_at} : {active:true,generation:0,updatedAt:null};
  }

  async setCloudOwnerActive(userId, owner, active, expectedGeneration) {
    const statements=[];
    if (expectedGeneration !== undefined) {
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw new Error('Invalid expected owner generation');
      statements.push(this._db.prepare(`INSERT INTO cloud_guard_assertions (allowed) SELECT 0 WHERE
        COALESCE((SELECT generation FROM cloud_data_owners WHERE user_id=? AND owner_type=? AND owner_id=?),0) <> ?`
      ).bind(userId,owner.type,owner.id,expectedGeneration));
    }
    statements.push(this._db.prepare(`INSERT INTO cloud_data_owners (user_id,owner_type,owner_id,active,generation,updated_at)
      VALUES (?,?,?,?,1,?) ON CONFLICT (user_id,owner_type,owner_id) DO UPDATE SET
      active=excluded.active,generation=cloud_data_owners.generation+1,updated_at=excluded.updated_at`
    ).bind(userId,owner.type,owner.id,active ? 1 : 0,Date.now()));
    statements.push(this._db.prepare('SELECT active,generation,updated_at FROM cloud_data_owners WHERE user_id=? AND owner_type=? AND owner_id=?').bind(userId,owner.type,owner.id));
    try {
      if (!this.cloudDataManagement) throw new Error('Cloud management requires transactional batches');
      const results=await this._db.batch(statements);
      const row=results[results.length-1].results[0];
      return {active:!!row.active,generation:row.generation,updatedAt:row.updated_at};
    } catch (error) {
      if (/cloud_owner_guard/.test(error.message || '')) throw Object.assign(new Error('Cloud owner changed; refresh before restoring'),{code:'CLOUD_OWNER_CHANGED'});
      throw error;
    }
  }

  async isCloudOwnerGuardValid(userId,guard) {
    if (!guard) return true;
    const condition = this._cloudGuardPredicate(userId,guard);
    const row = await this._db.prepare(`SELECT ${condition.sql} AS valid`).bind(...condition.args).first();
    return !!row?.valid;
  }

  _rowSnapshotMatch(spec, row) {
    const clauses = [];
    const args = [];
    for (const column of spec.columns) {
      if (!Object.hasOwn(row, column)) continue;
      if (
        (column === 'value' || column === 'payload') &&
        row[column] === null &&
        typeof row.byte_size === 'number'
      ) {
        clauses.push(
          `LENGTH(CAST(${column} AS BLOB)) IS ?`,
          `substr(${column}, 1, 128) IS ?`,
          `(CASE WHEN LENGTH(${column}) > 128 THEN substr(${column}, -64) ELSE '' END) IS ?`
        );
        args.push(
          row.byte_size,
          row[`${column}_prefix`] ?? null,
          row[`${column}_suffix`] ?? ''
        );
      } else {
        clauses.push(`${column} IS ?`);
        args.push(row[column]);
      }
    }
    return { predicate: clauses.join(' AND '), values: args };
  }

  /** Delete only the exact physical snapshot; no untrusted SQL identifiers. */
  async deleteCloudResourceRows(userId,locators,{operationId,leaseToken} = {}) {
    const specs = {
      task:{table:'scheduled_messages',keys:['user_id','id'],columns:['id','user_id','uuid','encrypted_payload','message_type','next_send_at','lease_until','retry_after','serialize_group','status','retry_count','last_error','created_at','updated_at']},
      state:{table:'client_state',keys:['user_id','namespace','key'],columns:['user_id','namespace','key','value','updated_at']},
      credential:{table:'llm_credentials',keys:['user_id','cred_id'],columns:['user_id','cred_id','encrypted_value','created_at','updated_at']},
      outbox:{table:'message_outbox',keys:['user_id','message_id'],columns:['id','user_id','message_id','task_uuid','session_id','message_index','total_messages','payload','created_at','delivered_at','acked_at']},
      subscription:{table:'push_subscriptions',keys:['user_id'],columns:['user_id','subscription','updated_at']}
    };
    let deleted=0, changed=0;
    for (const locator of locators) {
      const spec=specs[locator.type];
      if (!spec || !Array.isArray(locator.rows) || !locator.rows.length || locator.rows.some((row)=>row.user_id !== userId)) { changed++; continue; }
      const statements=[];
      if (operationId !== undefined) {
        statements.push(this._db.prepare(`INSERT INTO cloud_guard_assertions (lease_allowed)
          SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM cloud_data_records WHERE user_id=? AND kind='operation'
            AND id=? AND lease_token=? AND lease_until >
            CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))`
        ).bind(userId,operationId,leaseToken ?? null));
      }
      if (locator.metadataKey && Object.hasOwn(locator,'encryptedMetadata')) {
        // Ownership is part of the preview. Ignore absent metadata only when all
        // backing rows have already disappeared (idempotent operation retry).
        const identityChecks=locator.rows.map((row)=>({
          sql:`EXISTS (SELECT 1 FROM ${spec.table} WHERE ${spec.keys.map((column)=>`${column} IS ?`).join(' AND ')})`,
          args:spec.keys.map((column)=>row[column])
        }));
        // Split by row to keep each D1 statement below its binding limit.
        for (const check of identityChecks) statements.push(this._db.prepare(
          `INSERT INTO cloud_guard_assertions (allowed) SELECT 0 WHERE ${check.sql}
           AND NOT ((SELECT encrypted_value FROM cloud_resource_metadata WHERE user_id=? AND resource_key=?) IS ?)`
        ).bind(...check.args,userId,locator.metadataKey,locator.encryptedMetadata));
      }
      if (locator.type==='state' && locator.logicalState) {
        const {namespace,key}=locator.logicalState;
        const identities=JSON.stringify(locator.rows.map((row)=>({namespace:row.namespace,key:row.key})));
        statements.push(this._db.prepare(`INSERT INTO cloud_guard_assertions (allowed)
          SELECT 0 WHERE EXISTS (SELECT 1 FROM client_state r WHERE r.user_id=? AND
            ((r.namespace=? AND r.key=?) OR (r.namespace=? AND r.key>=? AND r.key<?))
            AND NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE
              r.namespace=json_extract(e.value,'$.namespace') AND r.key=json_extract(e.value,'$.key')))`
        ).bind(userId,namespace,key,'\u001famsg-chunks\u001f'+namespace,key+'\u001f',key+' ',identities));
      }
      for (const row of locator.rows) {
        const { predicate, values } = this._rowSnapshotMatch(spec, row);
        const identity=spec.keys.map((column)=>`${column} IS ?`).join(' AND ');
        // Missing rows are already deleted; a row at the same key with changed bytes is a stale plan.
        statements.push(this._db.prepare(`INSERT INTO cloud_guard_assertions (allowed)
          SELECT 0 WHERE EXISTS (SELECT 1 FROM ${spec.table} WHERE ${identity})
          AND NOT EXISTS (SELECT 1 FROM ${spec.table} WHERE ${predicate})`
        ).bind(...spec.keys.map((column)=>row[column]),...values));
      }
      for (const row of locator.rows) {
        const { predicate, values } = this._rowSnapshotMatch(spec, row);
        statements.push(this._db.prepare(`DELETE FROM ${spec.table} WHERE ${predicate}`).bind(...values));
      }
      if (locator.metadataKey) statements.push(this._db.prepare('DELETE FROM cloud_resource_metadata WHERE user_id=? AND resource_key=?').bind(userId,locator.metadataKey));
      try {
        if (!this.cloudDataManagement) throw new Error('Cloud management requires transactional batches');
        await this._db.batch(statements);
        deleted++;
      } catch (error) {
        if (/cloud_lease_guard/.test(error.message || '')) throw Object.assign(new Error('Cloud operation processing lease was lost'),{code:'CLOUD_LEASE_LOST'});
        if (/cloud_owner_guard/.test(error.message || '')) changed++;
        else throw error;
      }
    }
    return {deleted,changed};
  }

  async initSchema() {
    this._valueHashColumnMissing = false;
    await this._db.prepare(SQLITE_TABLE_SQL).run();
    await this._db.prepare(CLIENT_STATE_TABLE_SQL).run();
    await this._db.prepare(PUSH_SUBSCRIPTION_TABLE_SQL).run();
    await this._db.prepare(LLM_CREDENTIALS_TABLE_SQL).run();
    await this._db.prepare(MESSAGE_OUTBOX_TABLE_SQL).run();
    for (const sql of CLOUD_DATA_TABLES_SQL) await this._db.prepare(sql).run();

    // SQLite 的 ALTER TABLE 没有 ADD COLUMN IF NOT EXISTS，列已经在了就会
    // 报 duplicate column name。那正是「这一步不用做」的意思，跳过即可；
    // 其他错误照常抛出去。
    for (const migration of SQLITE_MIGRATIONS) {
      try {
        await this._db.prepare(migration.sql).run();
      } catch (error) {
        if (!/duplicate column name/i.test(error.message || '')) throw error;
      }
    }

    // 三张表的索引一起建（scheduled_messages / client_state / message_outbox）。
    // 全是 IF NOT EXISTS，老部署重跑一次 initSchema 就把后加的索引补上了。
    const indexResults = [];
    for (const index of SQLITE_ALL_INDEXES) {
      try {
        await this._db.prepare(index.sql).run();
        indexResults.push({ name: index.name, status: 'success', description: index.description, critical: !!index.critical });
      } catch (error) {
        indexResults.push({ name: index.name, status: 'failed', description: index.description, critical: !!index.critical, error: error.message });
      }
    }

    for (const trigger of CLOUD_DATA_DELETE_TRIGGERS) await this._db.prepare(trigger.sql).run();
    const criticalFailures = indexResults.filter((i) => i.critical && i.status === 'failed');
    if (criticalFailures.length > 0) {
      const names = criticalFailures.map((i) => i.name).join(', ');
      throw new Error(
        `Critical index creation failed (${names}). ` +
        'Please remove duplicate UUID rows and run initSchema again.'
      );
    }

    return {
      columnsCreated: SQLITE_REQUIRED_SCHEMA.tables.scheduled_messages.length,
      indexesCreated: indexResults.filter((r) => r.status === 'success').length,
      indexesFailed: indexResults.filter((r) => r.status === 'failed').length,
      columns: [],
      indexes: indexResults
    };
  }

  /**
   * 活库里现在实际有哪些表 / 列 / 索引。
   *
   * 只读不写，纯粹如实回报：拿它跟这一版需要的清单对照的活儿在
   * lib/schema-version.js（`getSchemaVersion` / `ensureSchema`）。库升级后表结
   * 构变了而老部署没跑过 initSchema 时，cron 会每分钟静默挂在缺的那一列上，
   * 界面上一切正常——这个方法就是让宿主查得出来。
   *
   * @returns {Promise<{ tables: Record<string, string[]>, indexes: string[], triggers: string[] }>}
   */
  async describeSchema() {
    const tableRes = await this._db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'`
    ).all();

    /** @type {Record<string, string[]>} */
    const tables = {};
    for (const row of tableRes.results || []) {
      const name = String(row.name ?? '');
      // SQLite / Cloudflare 的内部表跳过，理由见 INTERNAL_TABLE_PREFIXES。
      if (isInternalTableName(name)) continue;
      // PRAGMA 不接受绑定参数，表名只能拼进去。名字来自 sqlite_master（我们自己
      // 建的表），仍按标识符白名单过一道，拼接里不留任何余地。
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      const columnRes = await this._db.prepare(`PRAGMA table_info(${name})`).all();
      tables[name] = (columnRes.results || []).map((column) => column.name);
    }

    const indexRes = await this._db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name IS NOT NULL`
    ).all();

    const triggerRes = await this._db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all();
    return { tables, indexes: (indexRes.results || []).map((row) => row.name), triggers: (triggerRes.results || []).map((row) => row.name) };
  }

  async dropSchema() {
    await this._db.prepare('DROP TABLE IF EXISTS scheduled_messages').run();
    await this._db.prepare('DROP TABLE IF EXISTS client_state').run();
    await this._db.prepare('DROP TABLE IF EXISTS push_subscriptions').run();
    await this._db.prepare('DROP TABLE IF EXISTS llm_credentials').run();
    await this._db.prepare('DROP TABLE IF EXISTS message_outbox').run();
    for (const table of ['cloud_data_work','cloud_data_maintenance','cloud_data_record_chunks','cloud_data_records','cloud_data_owners','cloud_resource_metadata','cloud_guard_assertions']) {
      await this._db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    }
  }

  async createTask(params, cloudGuard = params.cloudGuard) {
    const now = this._now();
    const nextSendAt = this._iso(params.next_send_at);
    const stmt = this._db.prepare(
      `INSERT INTO scheduled_messages
        (user_id, uuid, encrypted_payload, next_send_at, message_type, status, retry_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`
    ).bind(params.user_id, params.uuid, params.encrypted_payload, nextSendAt, params.message_type, now, now);
    const [res] = await this._cloudBatch([stmt], params.user_id, [cloudGuard], new Map([
      [0, { key: JSON.stringify(['task', params.uuid]), value: params.encryptedCloudMetadata, ...(Object.hasOwn(params,'expectedCloudMetadata') ? {expected:params.expectedCloudMetadata} : {}) }]
    ]));

    const id = res.meta.last_row_id;
    return this._db.prepare(
      `SELECT id, uuid, next_send_at, status, created_at FROM scheduled_messages WHERE id = ?`
    ).bind(id).first();
  }

  /**
   * 建新任务的同时取消旧的那条（`POST /schedule-message` 的 supersedesUuid）。
   *
   * 两条语句走一次 batch（D1 的隐式事务 + 单次网络往返）：不会出现「旧的删了、
   * 新的没建成」的中间态——INSERT 撞 uuid 唯一索引时整个 batch 回滚，旧行原样
   * 留着，调用方按既有的 409 冲突路径处理。
   *
   * @param {import('./interface.js').InsertTaskParams} params
   * @param {string} supersedesUuid - 要取消的旧任务 uuid（同一 user_id 下）
   * @returns {Promise<Object>} createTask 的返回行 + `superseded`（旧行是否
   *   真的被删掉；false = 旧行本就不存在）
   */
  async createTaskSuperseding(params, supersedesUuid, cloudGuard = params.cloudGuard) {
    const now = this._now();
    const nextSendAt = this._iso(params.next_send_at);
    const statements = [
      this._db.prepare(
        'DELETE FROM scheduled_messages WHERE uuid = ? AND user_id = ?'
      ).bind(supersedesUuid, params.user_id),
      this._db.prepare(
        `INSERT INTO scheduled_messages
          (user_id, uuid, encrypted_payload, next_send_at, message_type, status, retry_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`
      ).bind(params.user_id, params.uuid, params.encrypted_payload, nextSendAt, params.message_type, now, now),
    ];

    const results = await this._cloudBatch(statements, params.user_id, [cloudGuard], new Map([
      [1, { key: JSON.stringify(['task', params.uuid]), value: params.encryptedCloudMetadata, ...(Object.hasOwn(params,'expectedCloudMetadata') ? {expected:params.expectedCloudMetadata} : {}) }]
    ]));

    const superseded = (results[0].meta.changes || 0) > 0;
    const id = results[1].meta.last_row_id;
    const row = await this._db.prepare(
      'SELECT id, uuid, next_send_at, status, created_at FROM scheduled_messages WHERE id = ?'
    ).bind(id).first();
    return { ...row, superseded };
  }

  async getTaskByUuid(uuid, userId) {
    return this._db.prepare(
      `SELECT ${TASK_DETAIL_COLUMNS}
       FROM scheduled_messages
       WHERE uuid = ? AND user_id = ? AND status = 'pending'
       LIMIT 1`
    ).bind(uuid, userId).first();
  }

  async getTaskByUuidOnly(uuid) {
    return this._db.prepare(
      `SELECT ${TASK_DELIVERY_COLUMNS}
       FROM scheduled_messages
       WHERE uuid = ? AND status = 'pending'
       LIMIT 1`
    ).bind(uuid).first();
  }

  /**
   * 这条 uuid 现在是什么状态——不限用户，也不限状态（getTaskByUuidOnly 只看
   * pending 行）。`runTask` 用它把「这条已经跑完了」和「压根没这条」分开回报。
   *
   * @param {string} uuid
   * @returns {Promise<{ status: string }|null>}
   */
  async getTaskStatusByUuidOnly(uuid) {
    const row = await this._db.prepare(
      'SELECT status FROM scheduled_messages WHERE uuid = ? LIMIT 1'
    ).bind(uuid).first();
    return row ? { status: row.status } : null;
  }

  // options.leaseToken 见 interface.js：带上时只改仍持有这份租约的行，改不到
  // 回 null（行没了，或租约已经是别人的）。
  async updateTaskById(taskId, updates, cloudGuard = null, options = {}) {
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(updates)) {
      if (!UPDATABLE_COLUMNS.has(key)) {
        throw new Error(`[amsg-server D1] rejected unknown update column: ${key}`);
      }
      sets.push(`${key} = ?`);
      values.push(key === 'next_send_at' ? this._iso(value) : value);
    }
    // Callers may pass updated_at explicitly (tests); otherwise stamp now.
    if (!Object.prototype.hasOwnProperty.call(updates, 'updated_at')) {
      sets.push('updated_at = ?');
      values.push(this._now());
    }
    values.push(taskId);
    let tokenGate = '';
    if (options?.leaseToken) {
      tokenGate = ' AND lease_token = ?';
      values.push(options.leaseToken);
    }

    const statement = this._db.prepare(
      `UPDATE scheduled_messages SET ${sets.join(', ')} WHERE id = ?${tokenGate}`
    ).bind(...values);
    const ownerUser = cloudGuard ? await this._db.prepare('SELECT user_id FROM scheduled_messages WHERE id=?').bind(taskId).first() : null;
    if (cloudGuard && !ownerUser) return null;
    const [res] = await this._cloudBatch([statement], ownerUser?.user_id, [cloudGuard]);
    if (tokenGate && !(res.meta.changes > 0)) return null;

    return this._db.prepare('SELECT * FROM scheduled_messages WHERE id = ?').bind(taskId).first();
  }

  /**
   * 按 uuid 改一条 pending 任务（PUT /update-message、fire hook 的 renewTask）。
   *
   * 改排期（extraFields 里带 next_send_at）时多一道租约门：这条任务正被一次投递
   * 占着的话不改，返回 null。投递收尾会按自己领取时看到的排期推进下一次（一次性
   * 任务干脆标成已发送），这期间写进去的新时刻随后就被盖掉，接口却已经回了成功
   * ——用户以为改期生效了，实际什么都没留下。正文这类字段不受这道门约束：它们
   * 只影响以后的触发，收尾那边本来就不会覆盖（见 run-tick 的收尾守卫）。
   */
  async updateTaskByUuid(uuid, userId, encryptedPayload, extraFields, cloudGuard = null) {
    const now = this._now();
    const sets = ['encrypted_payload = ?', 'updated_at = ?'];
    const values = [encryptedPayload, now];
    if (extraFields) {
      for (const [key, value] of Object.entries(extraFields)) {
        if (!UPDATABLE_COLUMNS.has(key)) {
          throw new Error(`[amsg-server D1] rejected unknown update column: ${key}`);
        }
        sets.push(`${key} = ?`);
        values.push(key === 'next_send_at' ? this._iso(value) : value);
      }
    }
    values.push(uuid, userId);

    let leaseGate = '';
    if (extraFields && Object.prototype.hasOwnProperty.call(extraFields, 'next_send_at')) {
      leaseGate = ' AND (lease_until IS NULL OR lease_until <= ?)';
      values.push(now);
    }

    const statement = this._db.prepare(
      `UPDATE scheduled_messages SET ${sets.join(', ')}
       WHERE uuid = ? AND user_id = ? AND status = 'pending'${leaseGate}`
    ).bind(...values);
    const [res] = await this._cloudBatch([statement], userId, [cloudGuard]);

    if (!res.meta.changes) return null;
    return { uuid, updated_at: now };
  }

  async deleteTaskById(taskId, options = {}) {
    const values = [taskId];
    let tokenGate = '';
    if (options?.leaseToken) {
      tokenGate = ' AND lease_token = ?';
      values.push(options.leaseToken);
    }
    const res = await this._db.prepare(`DELETE FROM scheduled_messages WHERE id = ?${tokenGate}`).bind(...values).run();
    return res.meta.changes > 0;
  }

  async deleteTaskByUuid(uuid, userId) {
    const res = await this._db.prepare(
      'DELETE FROM scheduled_messages WHERE uuid = ? AND user_id = ?'
    ).bind(uuid, userId).run();
    return res.meta.changes > 0;
  }

  async getPendingTasks(limit = 50) {
    const now = this._now();
    const res = await this._db.prepare(
      `SELECT ${TASK_DELIVERY_COLUMNS}
       FROM scheduled_messages
       WHERE status = 'pending' AND next_send_at <= ?
         AND (lease_until IS NULL OR lease_until <= ?)
         AND (retry_after IS NULL OR retry_after <= ?)
       ORDER BY next_send_at ASC
       LIMIT ?`
    ).bind(now, now, now, limit).all();
    return res.results || [];
  }

  /**
   * 领取一条到点的任务：在 lease_until 上写下「这条归我管到什么时候」，
   * 本次投递期间别的 tick 领不走它。
   *
   * 租约写在自己的列上，next_send_at 全程不动——那一列是用户设的触发时刻，
   * 任务列表要读它、循环任务推进下一次也要拿它当基准。
   *
   * 两个 tick 抢同一行时只有一个能改到行，另一个拿到 changes = 0，据此跳过。
   * WHERE 里的两个条件各管一件事：
   *   - lease_until 为空或已过期：没人正在跑这条。领了任务的 tick 中途没了
   *     也不会把行焊死，租约到期后自然可以被接手。
   *   - next_send_at 等于读这行时看到的值：读出来之后用户又改了排期的话，
   *     这一跳就不该再按旧时刻发。
   *
   * 不加一个 'sending' 状态来表达「正在跑」：建表语句里 status 有
   * CHECK (status IN ('pending','sent','failed'))，加值要重建表。
   *
   * expectedNextSendAt 按读到的原样比对，不做时区归一化——老部署里可能还留
   * 着非归一化写法的行（如 +08:00 结尾），归一化后反而对不上，那条任务会永
   * 远领不到。
   *
   * 带 serializeGroup 时多一道分组门：同一分组里已经有别的行拿着未到期的租
   * 约，这条就领不走（同一分组同时只跑一条）。判定和写租约在同一条 UPDATE
   * 里完成，「先查再占」的空档天然不存在——两个 tick 同时来，只有一个改得动
   * 行。分组门只看租约，不看 `retry_after`：等着重试的任务其实闲着，不该把
   * 同分组的其他任务一起堵住。
   *
   * @param {number} taskId
   * @param {string} expectedNextSendAt - 读这行时拿到的 next_send_at 原值
   * @param {string|Date} leaseUntil - 租期末尾
   * @param {string|null} [serializeGroup] - 串行分组标识；空表示不参与分组串行
   * @param {Object|null} [cloudGuard]
   * @param {{ leaseToken?: string|null, userId?: string|null }} [options] -
   *   `leaseToken` 随租约写进 lease_token，之后续租 / 收尾写库带同一个值比对；
   *   `userId` 是这行的 user_id（调用方手里有就传，带 cloudGuard 时省掉一次查）
   * @returns {Promise<boolean>} true = 领到了；false = 别人正拿着租约、同分组
   *   有任务正在跑、排期被改过、或行已不是 pending
   */
  async claimTask(taskId, expectedNextSendAt, leaseUntil, serializeGroup = null, cloudGuard = null, options = {}) {
    const expected = typeof expectedNextSendAt === 'string'
      ? expectedNextSendAt
      : this._iso(expectedNextSendAt);
    const grouped = typeof serializeGroup === 'string' && serializeGroup.length > 0;
    const now = this._now();

    const sets = ['lease_until = ?'];
    const values = [this._iso(leaseUntil)];
    if (grouped) {
      sets.push('serialize_group = ?');
      values.push(serializeGroup);
    }
    if (options?.leaseToken) {
      sets.push('lease_token = ?');
      values.push(options.leaseToken);
    }
    sets.push('updated_at = ?');
    values.push(now);

    // 租约仍是自己这份 token 时也领得走：起跳器 alarm 重试时用上一轮的 token
    // 领回自己的租约（见 cloudflare/instant-tick.js）。每次现生成的随机 token
    // 不会撞上别人的，所以这一条只对刻意复用 token 的调用方生效。
    const ownLease = options?.leaseToken ? ' OR lease_token = ?' : '';
    let where =
      `id = ? AND status = 'pending' AND next_send_at = ?
          AND (lease_until IS NULL OR lease_until <= ?${ownLease})`;
    values.push(taskId, expected, now);
    if (ownLease) values.push(options.leaseToken);
    if (grouped) {
      where +=
        `
          AND NOT EXISTS (
            SELECT 1 FROM scheduled_messages busy
             WHERE busy.serialize_group = ? AND busy.id <> ?
               AND busy.status = 'pending' AND busy.lease_until > ?
          )`;
      values.push(serializeGroup, taskId, now);
    }

    const statement = this._db.prepare(
      `UPDATE scheduled_messages SET ${sets.join(', ')} WHERE ${where}`
    ).bind(...values);
    const ownerUserId = await this._taskOwnerForGuard(taskId, cloudGuard, options?.userId);
    if (cloudGuard && !ownerUserId) return false;
    const [res] = await this._cloudBatch([statement], ownerUserId, [cloudGuard]);
    return (res.meta.changes || 0) > 0;
  }

  /**
   * 带 cloudGuard 的写要知道这行归哪个用户（守卫断言按 user_id 查）。调用方手里
   * 有就直接用，没有才去查一次。没有守卫时不查。
   *
   * @private
   * @returns {Promise<string|null|undefined>} 守卫要用的 user_id；带守卫但行不存在 → null
   */
  async _taskOwnerForGuard(taskId, cloudGuard, userId) {
    if (!cloudGuard) return undefined;
    if (userId) return userId;
    const row = await this._db.prepare('SELECT user_id FROM scheduled_messages WHERE id=?').bind(taskId).first();
    return row ? row.user_id : null;
  }

  /**
   * 投递期间的租约续期（run-tick 的心跳用）。只在行仍是 pending 且确实持有
   * 租约（lease_until 非空）时生效——收尾把租约放掉之后，迟到的心跳不会把
   * 租约复活。带 leaseToken 时还要求租约仍是自己那份：租约过期后被别的 tick
   * 接手，原执行者的心跳就续不上了，不会把接手者的租约当成自己的续下去。
   *
   * @param {number} taskId
   * @param {string|Date} leaseUntil - 新的租期末尾
   * @param {Object|null} [cloudGuard]
   * @param {{ leaseToken?: string|null, userId?: string|null }} [options] - 同 claimTask
   * @returns {Promise<boolean>} true = 续上了
   */
  async renewTaskLease(taskId, leaseUntil, cloudGuard = null, options = {}) {
    const values = [this._iso(leaseUntil), taskId];
    let tokenGate = '';
    if (options?.leaseToken) {
      tokenGate = ' AND lease_token = ?';
      values.push(options.leaseToken);
    }
    const statement = this._db.prepare(
      `UPDATE scheduled_messages SET lease_until = ?
       WHERE id = ? AND status = 'pending' AND lease_until IS NOT NULL${tokenGate}`
    ).bind(...values);
    const ownerUserId = await this._taskOwnerForGuard(taskId, cloudGuard, options?.userId);
    if (cloudGuard && !ownerUserId) return false;
    const [res] = await this._cloudBatch([statement], ownerUserId, [cloudGuard]);
    return (res.meta.changes || 0) > 0;
  }

  async listTasks(userId, opts = {}) {
    const { status = 'all', limit = 20, offset = 0 } = opts;
    const conditions = ['user_id = ?'];
    const params = [userId];
    if (status !== 'all') {
      conditions.push('status = ?');
      params.push(status);
    }
    const where = conditions.join(' AND ');

    const countRow = await this._db.prepare(
      `SELECT COUNT(*) as count FROM scheduled_messages WHERE ${where}`
    ).bind(...params).first();
    const total = Number(countRow.count) || 0;

    const res = await this._db.prepare(
      `SELECT ${TASK_DETAIL_COLUMNS}
       FROM scheduled_messages
       WHERE ${where}
       ORDER BY next_send_at ASC, id ASC
       LIMIT ? OFFSET ?`
    ).bind(...params, limit, offset).all();

    return { tasks: res.results || [], total };
  }

  async cleanupOldTasks(days = 7) {
    const safeDays = Math.max(1, Math.floor(Number(days)));
    const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString();
    const res = await this._db.prepare(
      `DELETE FROM scheduled_messages
       WHERE rowid IN (SELECT rowid FROM scheduled_messages
         WHERE status IN ('sent', 'failed') AND updated_at < ? LIMIT ${CLEANUP_BATCH_LIMIT})`
    ).bind(cutoff).run();
    return res.meta.changes || 0;
  }

  async getTaskStatus(uuid, userId) {
    const row = await this._db.prepare(
      'SELECT status FROM scheduled_messages WHERE uuid = ? AND user_id = ? LIMIT 1'
    ).bind(uuid, userId).first();
    return row ? row.status : null;
  }

  /**
   * 状态 + 失败摘要（GET /message 用它把「为什么失败」透给已失败的行——那些
   * 行 getTaskByUuid 读不到，payload 里的 lastError 也就够不着了）。
   *
   * @param {string} uuid
   * @param {string} userId
   * @returns {Promise<{ status: string, last_error: string|null }|null>}
   */
  async getTaskStatusInfo(uuid, userId) {
    const row = await this._db.prepare(
      'SELECT status, last_error FROM scheduled_messages WHERE uuid = ? AND user_id = ? LIMIT 1'
    ).bind(uuid, userId).first();
    return row ? { status: row.status, last_error: row.last_error ?? null } : null;
  }

  // ── client_state (single-user cloud state mirror) ──────────────────────

  /**
   * Batch upsert. Last-write-wins per (namespace, key): an entry older
   * than the stored row (updatedAt strictly lower) is skipped; equal or
   * newer overwrites. Values arrive pre-encrypted (the handler encrypts).
   *
   * 例外是「来自未来」的行：`updated_at` 晚于服务端当前时间的行一律放行覆盖。
   * 比较值是客户端自己报的时间戳，设备时钟只要领先过真实时间（用户改过系统
   * 时间、时区或日期误操作），那一刻同步上来的行就带着一个还没到的时刻；之后
   * 这台设备发什么都比它「旧」，条件写全被无声跳过，云端那行要等真实时间追上
   * 去才解得开——客户端删本地数据、重装都碰不到它。合法写入不可能来自未来，
   * 所以这种行按脏数据处理：服务端的钟是可信的那一个，拿它当判据放行。一次
   * 正常写入就把 `updated_at` 拉回现实，之后旧不盖新照常生效。
   *
   * `cleanups` 是删除项：在同一 batch 里先于 upsert 执行，`updated_at <= ?`
   * 条件保证陈旧批次删不动更新写入的行（同样对未来时间戳的行放行，否则删一条
   * 状态时切片行留在库里成孤儿）。两种形态——
   *   - `{ namespace, keyPrefix, updatedAt }` 删 key 前缀下的所有行，用来清掉
   *     大值旧写入留下的切片行（见 lib/state-chunks.js）；
   *   - `{ namespace, key, updatedAt }` 删这一个 key，用来删整条状态（前缀会
   *     连带删掉同前缀的兄弟 key，删单条必须走精确匹配）。
   *
   * 删掉一整条状态就是这两种各来一条（切片行走前缀、根行走精确 key），
   * `entries` 传空数组即可——见 lib/client-state-store.js。
   *
   * Uses D1's batch() — one network round trip for the whole set (implicit
   * transaction). The client calls this endpoint inside its few-seconds
   * background window, so N sequential round trips could eat the whole
   * window. Bindings without batch() (e.g. the sqlite test shim, custom
   * adapters) fall back to a sequential loop.
   *
   * `value_hash` 跟着 value 一起写：没给 `valueHash` 就写 NULL，等于清掉旧标签，
   * 标签永远不会指着别的内容。表还没补这一列时退回不带它的语句重跑一次（batch 是
   * 事务，失败的那次整体回滚，重跑是干净的），写入照常，只是没有标签。
   *
   * 带 `keepValue` 的 entry 不写 value，只推进时间戳（只带哈希的条目命中时用，见
   * lib/client-state-store.js）。`keepValue` 是调用方查到的那一行的样子：
   * `updatedAt`、`valueHash`，分块值再加 `chunkNamespace` / `chunkKeyPrefix` /
   * `chunkCount`。查完到写之间那一行被改写、删除，或者切片少了，都不生效，对应的
   * outcomes 是 false。
   *
   * @param {string} userId
   * @param {Array<{ namespace: string, key: string, value?: string, updatedAt: number, valueHash?: string|null, keepValue?: { updatedAt: number, valueHash: string, chunkNamespace?: string, chunkKeyPrefix?: string, chunkCount?: number } }>} entries
   * @param {Array<{ namespace: string, key?: string, keyPrefix?: string, updatedAt: number }>} [cleanups]
   * @param {number} [now] - 服务端当前时刻（epoch 毫秒），判定「这行来自未来」用的
   *   就是它。调用方（lib/client-state-store.js）传下来，测试可以钉住一个假时钟；
   *   自定义调用方不传时退回本机时钟。
   * @returns {Promise<{ upserted: number, skipped: number, outcomes: boolean[], cleanupOutcomes?: Array<boolean|null> }>}
   *   `outcomes[i]` 对应 entries[i] 是否真的写入（changes > 0）。
   *   `cleanupOutcomes[i]` 对应 cleanups[i]（传了 cleanups 才有）：精确 key 形态
   *   回 `true` = 这个 key 的行已经不在（删掉了，或本来就没有）、`false` = 行还在
   *   （库里那行更新，删除被条件写拦下）；前缀形态不探测，回 `null`。
   */
  async upsertClientState(userId, entries, cleanups = [], now = Date.now(), cloudGuard = null) {
    if (!this._valueHashColumnMissing) {
      try {
        return await this._writeClientState(userId, entries, cleanups, now, cloudGuard, true);
      } catch (error) {
        if (!isMissingValueHashColumn(error)) throw error;
        this._valueHashColumnMissing = true;
      }
    }
    return this._writeClientState(userId, entries, cleanups, now, cloudGuard, false);
  }

  /** @private upsertClientState 的本体；`withHash: false` = 表没有 value_hash 列。 */
  async _writeClientState(userId, entries, cleanups, now, cloudGuard, withHash) {
    // 条件写的第二个分支 `client_state.updated_at > ?`（? = 服务端当前时刻）是
    // 时钟跑偏的解锁口：库里那行标着一个还没到的时刻，它就不是可信的比较基准，
    // 这次写入直接放行。注意这里不去钳制调用方给的时间戳（改写成
    // `min(客户端值, 服务端 now)`）——entry 的 `version` 护栏允许是「毫秒时间戳
    // 或单调递增版本号」两种语义，钳制会把后者压坏；改写调用方给的值也更侵入。
    // 放行脏行已经够解开死锁：一次正常写入就把 updated_at 拉回现实，之后自愈。
    const UPSERT_SQL =
      `INSERT INTO client_state (user_id, namespace, key, value, updated_at${withHash ? ', value_hash' : ''})
       VALUES (?, ?, ?, ?, ?${withHash ? ', ?' : ''})
       ON CONFLICT (user_id, namespace, key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at${withHash ? ',\n         value_hash = excluded.value_hash' : ''}
       WHERE excluded.updated_at >= client_state.updated_at
          OR client_state.updated_at > ?`;
    // 前缀匹配走字典序范围（`key >= prefix AND key < 上界`），不用 LIKE：
    //   - D1 把 LIKE pattern 的长度上限压到了 50 字节（SQLite 默认 50000，官方
    //     文档没写这一条）。pattern 是「key + 分隔符 + %」再加上转义字符，key
    //     一到 49 字符就超限，整条语句报 `LIKE or GLOB pattern too complex`。
    //     batch() 是原子的，这一炸同批的 upsert 全部回滚——库自己声明 key 可以
    //     写到 256 字符（lib/client-state-store.js 的 MAX_KEY_CHARS），实际却
    //     只有 48 能落库。范围比较没有任何长度上限。
    //   - 范围条件能直接吃 (user_id, namespace, key) 主键索引，LIKE 和
    //     substr(key, 1, ?) = ? 都得逐行算。
    //   - 前缀里的 % _ \ 不再是通配符，转义那一层跟着一起去掉了。
    // 两条清理同样要给未来时间戳的行开口子，否则跑偏那阵写下的切片行谁也删不
    // 掉，根行覆盖成小值之后留一堆读不出来的孤儿。
    const CLEANUP_PREFIX_SQL =
      `DELETE FROM client_state
       WHERE user_id = ? AND namespace = ? AND key >= ? AND key < ?
         AND (updated_at <= ? OR updated_at > ?)`;
    const CLEANUP_KEY_SQL =
      `DELETE FROM client_state
       WHERE user_id = ? AND namespace = ? AND key = ?
         AND (updated_at <= ? OR updated_at > ?)`;

    // 精确 key 的删除后面紧跟一条探针：这个 key 的行还在不在。DELETE 的 changes
    // 为 0 分不清「本来就没有」和「被条件写拦下」，探针分得清——删完行还在，
    // 就是库里那行更新、这次删除没生效。主键点查，最多读一行。前缀形态（切片
    // 行清理）不探：没人消费它的结果，每条多一条语句白花。
    const PROBE_KEY_SQL =
      `SELECT COUNT(*) AS n FROM client_state
       WHERE user_id = ? AND namespace = ? AND key = ?`;

    // 「保留 value」的推进。根行必须还是调用方查到的那一行（时间戳和标签都没变），
    // 并且过得了和 upsert 同一条 last-write-wins。分块值的切片排在根行前面改，用
    // EXISTS 带上根行的那组条件：不能靠 changes() 看相邻语句的结果，_cloudBatch
    // 会往语句之间插归属元数据的写入。
    const KEEP_ROOT_WHERE =
      `r.user_id = ? AND r.namespace = ? AND r.key = ?
         AND r.updated_at = ? AND r.value_hash = ?
         AND (? >= r.updated_at OR r.updated_at > ?)`;
    // 切片可能在查完之后被 TTL 清理删掉一部分（它按行数分批删，根行还在）。两条语句
    // 都数一遍切片够不够：切片那条数旧时间戳下的，不够就一片都不动——推到新时间戳的
    // 残片，别的写入方拿较旧的时间戳既清不掉也盖不掉；根行那条数刚推到新时间戳的，
    // 免得把读不出来的值报成「没变」。
    const ENOUGH_CHUNKS =
      `(SELECT COUNT(*) FROM client_state c
        WHERE c.user_id = ? AND c.namespace = ? AND c.key >= ? AND c.key < ? AND c.updated_at = ?) >= ?`;
    const KEEP_CHUNKS_SQL =
      `UPDATE client_state SET updated_at = ?
       WHERE user_id = ? AND namespace = ? AND key >= ? AND key < ? AND updated_at = ?
         AND EXISTS (SELECT 1 FROM client_state r WHERE ${KEEP_ROOT_WHERE})
         AND ${ENOUGH_CHUNKS}`;
    const KEEP_ROOT_SQL = `UPDATE client_state AS r SET updated_at = ? WHERE ${KEEP_ROOT_WHERE}`;
    const KEEP_CHUNKED_ROOT_SQL = `${KEEP_ROOT_SQL} AND ${ENOUGH_CHUNKS}`;

    // 每行都是一条独立的 prepare（不是把多行拼进一条语句），单条最多二十来个绑定
    // 参数，离 D1 单条语句 100 个参数的上限很远。
    // 顺序：cleanups（精确 key 的每条后面跟一条探针）→ entries 的写入。
    const statements = [];
    const metadata = new Map();
    /** cleanups[i] 的探针在 results 里的下标；前缀形态没有探针，记 null。 */
    const probeIndexes = [];
    for (const c of cleanups) {
      if (typeof c.cloudMetadataKey === 'string' && Object.hasOwn(c,'expectedCloudMetadata')) {
        metadata.set(statements.length,{key:c.cloudMetadataKey,expected:c.expectedCloudMetadata});
      }
      if (typeof c.key === 'string') {
        statements.push(this._db.prepare(CLEANUP_KEY_SQL).bind(userId, c.namespace, c.key, c.updatedAt, now));
        probeIndexes.push(statements.length);
        statements.push(this._db.prepare(PROBE_KEY_SQL).bind(userId, c.namespace, c.key));
      } else {
        statements.push(
          this._db.prepare(CLEANUP_PREFIX_SQL)
            .bind(userId, c.namespace, c.keyPrefix, prefixRangeEnd(c.keyPrefix), c.updatedAt, now)
        );
        probeIndexes.push(null);
      }
    }
    /** entries[i] 的结局看哪条语句；null = 没发语句（没有标签列，保留不了）。 */
    const entryIndexes = [];
    for (const entry of entries) {
      const keep = entry.keepValue;
      if (keep && !withHash) {
        entryIndexes.push(null);
        continue;
      }
      if (keep) {
        const root = [userId, entry.namespace, entry.key, keep.updatedAt, keep.valueHash, entry.updatedAt, now];
        if (keep.chunkNamespace === undefined) {
          statements.push(this._db.prepare(KEEP_ROOT_SQL).bind(entry.updatedAt, ...root));
        } else {
          const chunks = [userId, keep.chunkNamespace, keep.chunkKeyPrefix, prefixRangeEnd(keep.chunkKeyPrefix)];
          statements.push(this._db.prepare(KEEP_CHUNKS_SQL)
            .bind(entry.updatedAt, ...chunks, keep.updatedAt, ...root, ...chunks, keep.updatedAt, keep.chunkCount));
          statements.push(this._db.prepare(KEEP_CHUNKED_ROOT_SQL)
            .bind(entry.updatedAt, ...root, ...chunks, entry.updatedAt, keep.chunkCount));
        }
      } else {
        const params = [userId, entry.namespace, entry.key, entry.value, entry.updatedAt];
        if (withHash) params.push(entry.valueHash ?? null);
        statements.push(this._db.prepare(UPSERT_SQL).bind(...params, now));
      }
      entryIndexes.push(statements.length - 1);
      metadata.set(statements.length - 1, {
        key: JSON.stringify(['state', entry.namespace, entry.key]), value: entry.encryptedCloudMetadata,
        ...(Object.hasOwn(entry,'expectedCloudMetadata') ? {expected:entry.expectedCloudMetadata} : {})
      });
    }
    const results = await this._cloudBatch(statements, userId,
      [cloudGuard, ...entries.map((entry) => entry.cloudGuard), ...cleanups.map((entry) => entry.cloudGuard)], metadata);

    // cleanup 与探针不计入 upserted/skipped/outcomes，只看 entries 对应的语句。
    const outcomes = entryIndexes.map((index) => index !== null && results[index].meta.changes > 0);
    let upserted = 0;
    let skipped = 0;
    for (const wrote of outcomes) {
      if (wrote) upserted++; else skipped++;
    }
    const result = { upserted, skipped, outcomes };
    if (cleanups.length > 0) {
      // 探针查出来还有行 → 删除被拦下（false）；没行了 → 这个 key 已不在（true）。
      result.cleanupOutcomes = probeIndexes.map((probeAt) => {
        if (probeAt === null) return null;
        const row = results[probeAt] && Array.isArray(results[probeAt].results) ? results[probeAt].results[0] : null;
        return Number(row?.n ?? 0) === 0;
      });
    }
    return result;
  }

  /**
   * Entries of one namespace (values still encrypted); optional selection.
   *
   * 选法（最多一种）：
   *   - `key`：精确匹配这一个 key；
   *   - `keyPrefix`：这个前缀名下的全部行；
   *   - `keys`：精确匹配这几个 key。多时按 D1 单条语句 100 个绑定参数的上限切成
   *     几条 IN（见 chunkForBoundParams）；
   *   - `keyPrefixes`：每个前缀名下的全部行，每个前缀一条语句（取大值切片用）。
   * 前缀一律走字典序范围，不用 LIKE，理由同 upsertClientState。多条语句放进一次
   * batch()：Cloudflare 按调用次数算 D1 查询（免费套餐每次 Worker 调用 50 次），
   * 一次 batch 只算一次，查询次数不随 key 数增长。
   *
   * 单条语句内按 key 升序；`keys` / `keyPrefixes` 切成多条时只是逐条拼接，不保证
   * 整体有序。
   *
   * @param {string} userId
   * @param {string} namespace
   * @param {{ key?: string, keyPrefix?: string, keys?: string[], keyPrefixes?: string[] }} [options]
   * @returns {Promise<Array<{ namespace: string, key: string, value: string, updated_at: number }>>}
   */
  async getClientState(userId, namespace, options = {}) {
    const SELECT = 'SELECT namespace, key, value, updated_at FROM client_state WHERE user_id = ? AND namespace = ?';
    if (options.keys !== undefined) {
      return this._allStatements(this._prepareInClauseStatements(
        (placeholders) => `${SELECT} AND key IN (${placeholders}) ORDER BY key ASC`,
        [userId, namespace],
        options.keys
      ));
    }
    if (options.keyPrefixes !== undefined) {
      return this._allStatements(options.keyPrefixes.map((prefix) => this._db
        .prepare(`${SELECT} AND key >= ? AND key < ? ORDER BY key ASC`)
        .bind(userId, namespace, prefix, prefixRangeEnd(prefix))));
    }
    const params = [userId, namespace];
    let selector = '';
    if (options.key !== undefined) {
      selector = ' AND key = ?';
      params.push(options.key);
    } else if (options.keyPrefix !== undefined) {
      selector = ' AND key >= ? AND key < ?';
      params.push(options.keyPrefix, prefixRangeEnd(options.keyPrefix));
    }
    const res = await this._db.prepare(`${SELECT}${selector} ORDER BY key ASC`).bind(...params).all();
    return res.results || [];
  }

  /**
   * 跑一组只读语句，结果逐条拼接。一条就单发；多条进一次 batch()（D1 按一次
   * 查询计）；没有 batch() 的绑定退回顺序执行。
   *
   * @private
   * @param {any[]} statements - 已经 bind 好的 SELECT
   * @returns {Promise<any[]>}
   */
  async _allStatements(statements) {
    if (statements.length === 0) return [];
    if (statements.length === 1) return (await statements[0].all()).results || [];
    let results;
    if (typeof this._db.batch === 'function') {
      results = await this._db.batch(statements);
    } else {
      results = [];
      for (const stmt of statements) results.push(await stmt.all());
    }
    return results.flatMap((res) => res.results || []);
  }

  /**
   * 只取时间戳、不读 value 本体的查询（`POST /client-state/presence` 用，判断
   * 一批 key 在不在）。两种选法二选一：
   *   - `keys`：精确匹配这几个 key，额外回 `value_prefix`（value 的前 64 个字符）。
   *     分块根行的 marker 远短于 64 个字符，调用方够用它认出 marker；普通行的
   *     前缀只是密文开头，不解密。
   *   - `keyPrefixes`：每个前缀名下的全部行，只回 key 和 updated_at（取大值的
   *     切片行用）。前缀走字典序范围，不用 LIKE，理由同 upsertClientState。
   *
   * `withHash: true`（比对内容标签用）时，`keys` 多回 `value_hash`，`keyPrefixes`
   * 多回 `value_prefix`（前 32 个字符，即密文的 iv）。表还没补 value_hash 列时照
   * 不带它的样子返回，调用方按「没有标签」处理。
   *
   * keys 多时按 D1 单条语句 100 个绑定参数的上限切成几条 IN（见
   * chunkForBoundParams）；前缀每个一条语句。多条语句放进一次 batch()，一个来回。
   *
   * @param {string} userId
   * @param {string} namespace
   * @param {{ keys?: string[], keyPrefixes?: string[], withHash?: boolean }} selector
   * @returns {Promise<Array<{ key: string, updated_at: number, value_prefix?: string, value_hash?: string|null }>>}
   */
  async getClientStateStamps(userId, namespace, { keys, keyPrefixes, withHash = false } = {}) {
    if (keys && withHash) {
      try {
        const rows = await this._clientStateStamps(userId, namespace, { keys, withHash });
        this._valueHashColumnMissing = false;
        return rows;
      } catch (error) {
        if (!isMissingValueHashColumn(error)) throw error;
        this._valueHashColumnMissing = true;
        return this._clientStateStamps(userId, namespace, { keys });
      }
    }
    return this._clientStateStamps(userId, namespace, { keys, keyPrefixes, withHash });
  }

  /** @private getClientStateStamps 的本体 */
  _clientStateStamps(userId, namespace, { keys, keyPrefixes, withHash }) {
    return this._allStatements(keys
      ? this._prepareInClauseStatements(
        (placeholders) => `SELECT key, updated_at, substr(value, 1, 64) AS value_prefix${withHash ? ', value_hash' : ''}
          FROM client_state
          WHERE user_id = ? AND namespace = ? AND key IN (${placeholders})`,
        [userId, namespace],
        keys
      )
      : (keyPrefixes || []).map((prefix) => this._db.prepare(
        `SELECT key, updated_at${withHash ? ', substr(value, 1, 32) AS value_prefix' : ''} FROM client_state
         WHERE user_id = ? AND namespace = ? AND key >= ? AND key < ?`
      ).bind(userId, namespace, prefix, prefixRangeEnd(prefix))));
  }

  /**
   * 给还在用的条目续期：`updated_at` 改成 `now`，value 不动，TTL 清理
   * （cleanupClientState）就不会按旧时间戳把它扫走。
   *
   * 每个 target 一条根行 UPDATE；带 `chunkNamespace` 的再跟一条，把
   * `chunkKeyPrefix` 名下的切片行一起改。两条都带「updated_at 仍等于
   * target.updatedAt」：查完到续期之间有并发写入的话，这个 target 不动，
   * 新写入自己带着新时间戳。切片那条另加 `changes() > 0`（紧挨着的根行 UPDATE
   * 改到了才动切片）：根行刚被删掉或改掉时，不给留下的孤儿切片续命。
   *
   * 根行和切片必须同戳，否则读取的完整性判据（lib/state-chunks.js 的
   * completeChunkRows）会把这个 key 判成不存在，所以全部语句进同一次 batch()
   * （D1 的 batch 是事务）。没有 batch() 的绑定退回顺序执行。
   *
   * @param {string} userId
   * @param {Array<{ namespace: string, key: string, updatedAt: number, chunkNamespace?: string, chunkKeyPrefix?: string }>} targets
   * @param {number} now - 服务端当前时刻（epoch 毫秒），续期后的新 updated_at
   * @returns {Promise<boolean[]>} targets[i] 的根行是否续上了
   */
  async touchClientState(userId, targets, now) {
    if (!Array.isArray(targets) || targets.length === 0) return [];
    const ROOT_SQL =
      `UPDATE client_state SET updated_at = ?
       WHERE user_id = ? AND namespace = ? AND key = ? AND updated_at = ?`;
    const CHUNKS_SQL =
      `UPDATE client_state SET updated_at = ?
       WHERE user_id = ? AND namespace = ? AND key >= ? AND key < ? AND updated_at = ?
         AND changes() > 0`;
    const statements = [];
    const rootIndexes = [];
    for (const t of targets) {
      rootIndexes.push(statements.length);
      statements.push(this._db.prepare(ROOT_SQL).bind(now, userId, t.namespace, t.key, t.updatedAt));
      if (t.chunkNamespace !== undefined) {
        statements.push(this._db.prepare(CHUNKS_SQL).bind(
          now, userId, t.chunkNamespace, t.chunkKeyPrefix, prefixRangeEnd(t.chunkKeyPrefix), t.updatedAt
        ));
      }
    }
    let results;
    if (typeof this._db.batch === 'function') {
      results = await this._db.batch(statements);
    } else {
      results = [];
      for (const stmt of statements) results.push(await stmt.run());
    }
    return rootIndexes.map((i) => (results[i].meta.changes || 0) > 0);
  }

  /**
   * 几个命名空间各自的逻辑条目占了多少存储字节（`clientStateQuota` 守配额用）。
   *
   * 每个根行回 key、updated_at 和 stored_bytes = 根行 value 的字节数 + 它名下切片行
   * value 的字节数合计，按 updated_at、key 升序（淘汰顺序）。不取 value 本体。
   *
   * 口径用 `octet_length(value)`：SQLite 文档写明参数是表的列时它不读内容，只看记录
   * 头里登记的长度（3.43 起有；workerd 的函数白名单里有它）。`length()` 对 TEXT 要把
   * 整段内容读出来数字符，`length(CAST(value AS BLOB))` 也要读内容；几百 MB 的命名空
   * 间每次 PUT 读一遍等于把 value 全扫一次。本地实测 600 条 × 400KB：octet_length
   * 不到 1ms，length 约 80ms。
   *
   * 读到的行数 = 根行数 + 切片行数（根行走 (namespace, updated_at) 索引，切片走主键
   * 范围），和存储字节数无关。没有根行的孤儿切片不计——它们挂不到任何条目上，淘汰
   * 也删不到。全部语句一次 batch()，算一次 D1 查询。
   *
   * @param {string} userId
   * @param {Array<{ namespace: string, chunkNamespace: string }>} targets
   * @returns {Promise<Array<Array<{ key: string, updatedAt: number, storedBytes: number }>>>} 与 targets 一一对应
   */
  async getClientStateUsage(userId, targets) {
    if (!Array.isArray(targets) || targets.length === 0) return [];
    const SQL =
      `SELECT r.key AS key, r.updated_at AS updated_at,
         octet_length(r.value) + COALESCE((
           SELECT SUM(octet_length(c.value)) FROM client_state c
           WHERE c.user_id = r.user_id AND c.namespace = ?
             AND c.key >= r.key || char(31) AND c.key < r.key || char(32)
         ), 0) AS stored_bytes
       FROM client_state r
       WHERE r.user_id = ? AND r.namespace = ?
       ORDER BY r.updated_at ASC, r.key ASC`;
    const statements = targets.map((t) => this._db.prepare(SQL).bind(t.chunkNamespace, userId, t.namespace));
    let results;
    if (statements.length === 1) {
      results = [await statements[0].all()];
    } else if (typeof this._db.batch === 'function') {
      results = await this._db.batch(statements);
    } else {
      results = [];
      for (const stmt of statements) results.push(await stmt.all());
    }
    return results.map((res) => (res.results || []).map((row) => ({
      key: row.key,
      updatedAt: Number(row.updated_at),
      storedBytes: Number(row.stored_bytes || 0),
    })));
  }

  /**
   * 为守配额整条淘汰几个逻辑条目，一次 batch()（D1 的 batch 是事务），不会删出半截。
   *
   * 每个 victim 两条语句：根行按 key 删，带「updated_at 仍等于 victim.updatedAt」——
   * 查完用量到这里之间被重写或续期过的条目不删；切片行按 key 前缀删，带
   * `changes() > 0`，紧挨着的根行删掉了才删（那时这个前缀下的切片不是它的就是孤儿）。
   * 删除触发器同步清掉云端归属元数据，和其他删除路径一样。
   *
   * @param {string} userId
   * @param {Array<{ namespace: string, key: string, updatedAt: number, chunkNamespace: string, chunkKeyPrefix: string }>} victims
   * @returns {Promise<number>} 删掉的根行数（= 淘汰的逻辑条目数）
   */
  async evictClientState(userId, victims) {
    if (!Array.isArray(victims) || victims.length === 0) return 0;
    const ROOT_SQL =
      `DELETE FROM client_state
       WHERE user_id = ? AND namespace = ? AND key = ? AND updated_at = ?`;
    const CHUNKS_SQL =
      `DELETE FROM client_state
       WHERE user_id = ? AND namespace = ? AND key >= ? AND key < ?
         AND changes() > 0`;
    const statements = [];
    for (const v of victims) {
      statements.push(this._db.prepare(ROOT_SQL).bind(userId, v.namespace, v.key, v.updatedAt));
      statements.push(this._db.prepare(CHUNKS_SQL).bind(
        userId, v.chunkNamespace, v.chunkKeyPrefix, prefixRangeEnd(v.chunkKeyPrefix)
      ));
    }
    let results;
    if (typeof this._db.batch === 'function') {
      results = await this._db.batch(statements);
    } else {
      results = [];
      for (const stmt of statements) results.push(await stmt.run());
    }
    return results.filter((_, i) => i % 2 === 0).reduce((n, res) => n + ((res.meta.changes || 0) > 0 ? 1 : 0), 0);
  }

  /**
   * 例行清理：把指定命名空间下太久没更新的条目删掉（run-tick 每跳顺手调，
   * 附件默认保留 30 天，宿主 `clientStateTtl` 可覆盖或配置其他命名空间）。
   *
   * 不限用户——「这个命名空间只留最近 N 天」是命名空间级的约定，单用户部署
   * 下也就是这一个用户的行。指令由 lib/client-state-store.js 的
   * `planClientStateCleanup` 算好（含大值切片所在的保留命名空间），这里只负
   * 责照着删。
   *
   * @param {Array<{ namespace: string, updatedBefore: number }>} targets
   *   `updatedBefore` 是 epoch 毫秒，与 `updated_at` 列同一把尺子。
   * @returns {Promise<number>} 删掉的行数
   */
  async cleanupClientState(targets = []) {
    if (!Array.isArray(targets) || targets.length === 0) return 0;
    const SQL = 'DELETE FROM client_state WHERE rowid IN (SELECT rowid FROM client_state WHERE namespace = ? AND updated_at < ? LIMIT 100)';
    const statements = targets.map((target) =>
      this._db.prepare(SQL).bind(target.namespace, target.updatedBefore)
    );
    let results;
    if (typeof this._db.batch === 'function') {
      results = await this._db.batch(statements);
    } else {
      results = [];
      for (const statement of statements) results.push(await statement.run());
    }
    return results.reduce((sum, res) => sum + (res.meta.changes || 0), 0);
  }

  /**
   * Wipe every entry of this user.
   *
   * @param {string} userId
   * @returns {Promise<number>} rows deleted
   */
  async clearClientState(userId) {
    const res = await this._db.prepare('DELETE FROM client_state WHERE user_id = ?').bind(userId).run();
    return res.meta.changes || 0;
  }

  /**
   * 这个用户名下有哪些命名空间，各自几条、占多少字节、最后更新是什么时候
   * （宿主对账「云端到底存了什么」用）。
   *
   * `foldPrefix` 传进来的是大值分块那个保留命名空间的前缀（见
   * lib/state-chunks.js）：以它开头的行不单独成一个命名空间，而是折算进
   * 去掉前缀之后的那个原命名空间——保留命名空间是库的存储实现细节，宿主眼里
   * 那些切片行就是原命名空间占掉的地方。折算口径：
   *   - `byte_size` / `updated_at` 算进去（存储确实占着、写入确实发生过）；
   *   - `entry_count` 不算（切片是一个逻辑条目的几段，不是几个条目）。
   * 不传 `foldPrefix` = 不折算，保留命名空间按普通命名空间原样列出来。
   *
   * 前缀由调用方传、不由适配器自己知道：分块是 lib 层的约定，适配器只照着折。
   *
   * 折算写在 SQL 里而不是取回来在 JS 里合，是因为有 `limit`：保留命名空间以
   * \u001f 开头，BINARY 排序下排在所有正常命名空间前面，先取 limit 条再折算
   * 的话额度会被切片命名空间吃光，正常命名空间一条都露不出来。
   *
   * `LENGTH(CAST(value AS BLOB))` 数的是字节不是字符——TEXT 上的 `LENGTH()`
   * 按字符算，密文虽然是 ASCII 十六进制、两者相同，但换个存法就悄悄差一截。
   *
   * 这条语句要把该用户的 client_state 全扫一遍（GROUP BY 本来就得看每一行），
   * 所以没为它单独加索引：它是宿主按需点开的对账口，不在 cron 路径上。别把它
   * 塞进每分钟跑的东西里（理由见 adapters/schema.sqlite.js 的 CLIENT_STATE_INDEXES）。
   *
   * @param {string} userId
   * @param {{ limit?: number, foldPrefix?: string|null }} [opts]
   * @returns {Promise<Array<{ namespace: string, entry_count: number, byte_size: number, updated_at: number }>>}
   *   按 namespace 升序，最多 `limit` 条。
   */
  async listClientStateNamespaces(userId, { limit = 200, foldPrefix = null } = {}) {
    const stmt = foldPrefix
      ? this._db.prepare(
        `SELECT
           CASE WHEN substr(namespace, 1, ?) = ? THEN substr(namespace, ?) ELSE namespace END AS ns,
           SUM(CASE WHEN substr(namespace, 1, ?) = ? THEN 0 ELSE 1 END) AS entry_count,
           SUM(LENGTH(CAST(value AS BLOB))) AS byte_size,
           MAX(updated_at) AS updated_at
         FROM client_state
         WHERE user_id = ?
         GROUP BY ns
         ORDER BY ns ASC
         LIMIT ?`
      ).bind(
        foldPrefix.length, foldPrefix, foldPrefix.length + 1,
        foldPrefix.length, foldPrefix,
        userId, limit
      )
      : this._db.prepare(
        `SELECT
           namespace AS ns,
           COUNT(*) AS entry_count,
           SUM(LENGTH(CAST(value AS BLOB))) AS byte_size,
           MAX(updated_at) AS updated_at
         FROM client_state
         WHERE user_id = ?
         GROUP BY namespace
         ORDER BY namespace ASC
         LIMIT ?`
      ).bind(userId, limit);

    const res = await stmt.all();
    return (res.results || []).map((row) => ({
      namespace: row.ns,
      entry_count: Number(row.entry_count || 0),
      byte_size: Number(row.byte_size || 0),
      updated_at: Number(row.updated_at || 0),
    }));
  }

  /**
   * 把这几个命名空间下这个用户的行一次删光（一次 batch = 一次事务）。
   *
   * 调用方传的是「原命名空间 + 它的切片保留命名空间」两个（见
   * lib/state-chunks.js 的 chunkNamespaceFor）：只删前者的话，大值那几行切片
   * 留在库里成孤儿——读不出来、也不会被别的路径清掉。哪些命名空间算一组由调
   * 用方决定，适配器只负责它们在同一个事务里删完。
   *
   * 条件是 `user_id = ? AND namespace = ?`，吃的是主键
   * (user_id, namespace, key) 的前两列，不扫表。
   *
   * @param {string} userId
   * @param {string[]} namespaces
   * @returns {Promise<number>} 删掉的行数合计（含切片行）
   */
  async deleteClientStateNamespaces(userId, namespaces) {
    if (!namespaces || namespaces.length === 0) return 0;
    const SQL = 'DELETE FROM client_state WHERE user_id = ? AND namespace = ?';
    const statements = namespaces.map((namespace) => this._db.prepare(SQL).bind(userId, namespace));
    if (statements.length === 1) {
      const res = await statements[0].run();
      return res.meta.changes || 0;
    }
    let results;
    if (typeof this._db.batch === 'function') {
      results = await this._db.batch(statements);
    } else {
      results = [];
      for (const stmt of statements) results.push(await stmt.run());
    }
    return results.reduce((n, res) => n + (res.meta.changes || 0), 0);
  }

  // ── push_subscriptions (user-level Web Push subscription) ──────────────

  /**
   * 这个用户当前登记的推送订阅（密文原样返回，解密在上层）。
   *
   * @param {string} userId
   * @returns {Promise<{ subscription: string, updated_at: number }|null>}
   */
  async getPushSubscription(userId) {
    return this._db.prepare(
      'SELECT subscription, updated_at FROM push_subscriptions WHERE user_id = ? LIMIT 1'
    ).bind(userId).first();
  }

  /**
   * 覆盖写这个用户的订阅。一个用户一行，没有 last-write-wins 之类的比较——
   * 客户端拿到的新订阅永远比旧的有效，旧的那份只会 410。
   *
   * @param {string} userId
   * @param {string} encryptedSubscription
   * @param {number} updatedAt - epoch 毫秒
   * @returns {Promise<boolean>}
   */
  async upsertPushSubscription(userId, encryptedSubscription, updatedAt) {
    const res = await this._db.prepare(
      `INSERT INTO push_subscriptions (user_id, subscription, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         subscription = excluded.subscription,
         updated_at = excluded.updated_at`
    ).bind(userId, encryptedSubscription, updatedAt).run();
    return (res.meta.changes || 0) > 0;
  }

  /**
   * 删掉这个用户的订阅（设置页「停止接收推送」）。
   *
   * @param {string} userId
   * @returns {Promise<boolean>} true = 确实删掉了一行
   */
  async deletePushSubscription(userId) {
    const res = await this._db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').bind(userId).run();
    return (res.meta.changes || 0) > 0;
  }

  // ── llm_credentials (user-level LLM API credentials) ───────────────────

  /**
   * 批量 upsert 这个用户的凭据（value 已是密文，加密在上层）。已存在的行
   * 覆盖 encrypted_value 并刷 updated_at，created_at 保留首次写入的时刻。
   *
   * @param {string} userId
   * @param {Array<{ credId: string, encryptedValue: string }>} entries
   * @returns {Promise<number>} 实际写入/覆盖的行数
   */
  async upsertLlmCredentials(userId, entries, cloudGuard = null) {
    if (!entries || entries.length === 0) return 0;
    const now = this._now();
    const SQL =
      `INSERT INTO llm_credentials (user_id, cred_id, encrypted_value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, cred_id) DO UPDATE SET
         encrypted_value = excluded.encrypted_value,
         updated_at = excluded.updated_at`;
    const statements = entries.map((entry) =>
      this._db.prepare(SQL).bind(userId, entry.credId, entry.encryptedValue, now, now)
    );
    const metadata = new Map(entries.map((entry, index) => [index, {
      key: JSON.stringify(['credential', entry.credId]), value: entry.encryptedCloudMetadata, ...(Object.hasOwn(entry,'expectedCloudMetadata') ? {expected:entry.expectedCloudMetadata} : {})
    }]));
    const results = await this._cloudBatch(statements, userId, [cloudGuard, ...entries.map((entry) => entry.cloudGuard)], metadata);
    return results.reduce((n, res) => n + ((res.meta.changes || 0) > 0 ? 1 : 0), 0);
  }

  /**
   * 按 cred_id 批量读这个用户的凭据行（`encrypted_value` 是密文，解密在上
   * 层）。排程时的存在性检查和 fire 时的解析共用这一个口。
   *
   * @param {string} userId
   * @param {string[]} credIds
   * @returns {Promise<Array<{ cred_id: string, encrypted_value: string, updated_at: string }>>}
   */
  async getLlmCredentials(userId, credIds) {
    if (!credIds || credIds.length === 0) return [];
    // 读不走 _runInClauseWrite：分批读没有「写一半」那种中间态，用不上事务。
    const statements = this._prepareInClauseStatements(
      (placeholders) =>
        `SELECT cred_id, encrypted_value, updated_at
         FROM llm_credentials
         WHERE user_id = ? AND cred_id IN (${placeholders})`,
      [userId],
      credIds
    );
    const rows = [];
    for (const stmt of statements) {
      const res = await stmt.all();
      rows.push(...(res.results || []));
    }
    return rows;
  }

  /**
   * 这个用户名下所有凭据的对账清单（只有 cred_id 和 updated_at，密文不出
   * 这个方法）。按 cred_id 排序，输出稳定。
   *
   * @param {string} userId
   * @returns {Promise<Array<{ cred_id: string, updated_at: string }>>}
   */
  async listLlmCredentials(userId) {
    const res = await this._db.prepare(
      `SELECT cred_id, updated_at FROM llm_credentials
       WHERE user_id = ? ORDER BY cred_id ASC`
    ).bind(userId).all();
    return res.results || [];
  }

  /**
   * 删凭据。`credIds` 传数组删指定那几行；传 null 删这个用户的全部
   * （「清空云端数据」用）。
   *
   * @param {string} userId
   * @param {string[]|null} credIds
   * @returns {Promise<number>} 删掉的行数
   */
  async deleteLlmCredentials(userId, credIds = null) {
    if (credIds !== null && credIds.length === 0) return 0;
    if (credIds === null) {
      const res = await this._db.prepare(
        'DELETE FROM llm_credentials WHERE user_id = ?'
      ).bind(userId).run();
      return res.meta.changes || 0;
    }
    return this._runInClauseWrite(
      (placeholders) => `DELETE FROM llm_credentials WHERE user_id = ? AND cred_id IN (${placeholders})`,
      [userId],
      credIds
    );
  }

  /**
   * 按 cred_id 前缀删这个用户的凭据（宿主按角色清理：`char:<charId>/` 一把清
   * 掉该角色名下的 chat / instant / emotion 几行）。
   *
   * **不用 LIKE。** 两条 D1 的限制在这儿各埋一个雷：
   *   - LIKE / GLOB 的 pattern 在 D1 上最长 50 字节（SQLite 默认 50000，官方文
   *     档没写这一条）。`char:<uuid>/` 就是 42 字节，前缀里再多点东西、或者
   *     cred_id 用上契约允许的 128 字符，pattern 当场超限，整条语句报
   *     `LIKE or GLOB pattern too complex`——本地 better-sqlite3 上永远复现不
   *     了，只有真实 D1 才炸。
   *   - 退一步「先 SELECT 出匹配的 cred_id 再按 id 批量删」也不是好路：单条语
   *     句最多 100 个绑定参数，得自己切批，还平白多一个来回和一个「查完到删完
   *     之间又写进来一行」的窗口。
   * 走字典序范围（`cred_id >= 前缀 AND cred_id < 上界`）两条都绕开了：没有长度
   * 上限，前缀里的 `%` `_` `\` 只是普通字符，一条语句三个绑定参数，而且直接吃
   * (user_id, cred_id) 主键索引。上界算法见本文件顶部的 prefixRangeEnd。
   *
   * 前缀没有字典序上界时（prefixRangeEnd 返回空串，实际用不到——见那个函数的
   * 说明）范围条件一行都匹配不上，删 0 行。宁可少删，也不能把别人的行带走。
   *
   * @param {string} userId
   * @param {string} credIdPrefix - 非空前缀，空串由上层拒掉（空前缀 = 删全部，
   *   那是 `deleteLlmCredentials(userId, null)` 的活儿，不能从这个口误伤进来）
   * @returns {Promise<number>} 删掉的行数
   */
  async deleteLlmCredentialsByPrefix(userId, credIdPrefix) {
    if (typeof credIdPrefix !== 'string' || credIdPrefix.length === 0) return 0;
    const res = await this._db.prepare(
      `DELETE FROM llm_credentials
       WHERE user_id = ? AND cred_id >= ? AND cred_id < ?`
    ).bind(userId, credIdPrefix, prefixRangeEnd(credIdPrefix)).run();
    return res.meta.changes || 0;
  }

  // ── message_outbox（服务端消息收件箱，客户端 ack）────────────────────────

  /**
   * 发送前把这一批 push 落进 outbox（一次 batch）。(user_id, message_id)
   * 唯一：重试同一 occurrence 带着同一批 messageId 再来时更新 payload、不加
   * 第二行；客户端已经 ack 过的行不动（ack 是终态，重试不该把它拉回未读）。
   *
   * @param {string} userId
   * @param {Array<{ message_id: string, task_uuid?: string|null, session_id?: string|null,
   *   message_index?: number|null, total_messages?: number|null, payload: string, created_at: number }>} rows
   *   `payload` 是整条 push JSON 的 encryptForStorage 密文。
   * @returns {Promise<number>} 实际写入/更新的行数
   */
  async appendOutboxMessages(userId, rows, cloudGuard = null) {
    if (!rows || rows.length === 0) return 0;
    const SQL =
      `INSERT INTO message_outbox
         (user_id, message_id, task_uuid, session_id, message_index, total_messages, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, message_id) DO UPDATE SET
         payload = excluded.payload,
         created_at = excluded.created_at,
         delivered_at = NULL
       WHERE message_outbox.acked_at IS NULL`;
    const statements = rows.map((r) =>
      this._db.prepare(SQL).bind(
        userId, r.message_id, r.task_uuid ?? null, r.session_id ?? null,
        r.message_index ?? null, r.total_messages ?? null, r.payload, r.created_at
      )
    );
    const metadata = new Map(rows.map((row, index) => [index, {
      key: JSON.stringify(['outbox', row.message_id]), value: row.encryptedCloudMetadata, ...(Object.hasOwn(row,'expectedCloudMetadata') ? {expected:row.expectedCloudMetadata} : {})
    }]));
    const results = await this._cloudBatch(statements, userId, [cloudGuard, ...rows.map((row) => row.cloudGuard)], metadata);
    return results.reduce((n, res) => n + ((res.meta.changes || 0) > 0 ? 1 : 0), 0);
  }

  /**
   * 把这一批标记为「Web Push 已发出」。发送失败的段不标——delivered_at 为
   * null 的行正是客户端最需要拉的那部分。
   *
   * @param {string} userId
   * @param {string[]} messageIds
   * @param {number} deliveredAt - epoch 毫秒
   * @returns {Promise<number>}
   */
  async markOutboxDelivered(userId, messageIds, deliveredAt) {
    if (!messageIds || messageIds.length === 0) return 0;
    return this._runInClauseWrite(
      (placeholders) =>
        `UPDATE message_outbox SET delivered_at = ?
         WHERE user_id = ? AND message_id IN (${placeholders})`,
      [deliveredAt, userId],
      messageIds
    );
  }

  /**
   * 把这一批还没发出去的行删掉（任务投递到一半被取消 / 顶替时用）。
   *
   * 只删 delivered_at 仍为 NULL 的行：已经推给设备的那几条撤不回来，行留着让
   * 客户端照常 ack。已 ack 的行更不动。
   *
   * @param {string} userId
   * @param {string[]} messageIds
   * @returns {Promise<number>} 删掉的行数
   */
  async discardOutboxMessages(userId, messageIds) {
    if (!messageIds || messageIds.length === 0) return 0;
    return this._runInClauseWrite(
      (placeholders) =>
        `DELETE FROM message_outbox
         WHERE user_id = ? AND delivered_at IS NULL AND acked_at IS NULL
           AND message_id IN (${placeholders})`,
      [userId],
      messageIds
    );
  }

  /**
   * 把某条任务名下还没发出去的行一次删掉（取消 / 顶替时的 outbox 清理）。
   *
   * 判据与 discardOutboxMessages 相同：只删 delivered_at 与 acked_at 均为
   * NULL 的行——已经推给设备 / 已 ack 的照旧留着。按 task_uuid 直删是为了不
   * 受未 ack 积压量的影响：靠翻页扫描挑行的话，积压一大这条任务的行就落在
   * 扫描上限之外（见 lib/outbox-store.js 的 discardUndeliveredPushesForTask）。
   *
   * @param {string} userId
   * @param {string} taskUuid
   * @returns {Promise<number>} 删掉的行数
   */
  async discardUndeliveredOutboxForTask(userId, taskUuid) {
    const res = await this._db.prepare(
      `DELETE FROM message_outbox
       WHERE user_id = ? AND task_uuid = ? AND delivered_at IS NULL AND acked_at IS NULL`
    ).bind(userId, taskUuid).run();
    return res.meta.changes || 0;
  }

  /**
   * 某条任务名下、某个时刻之后落的行，**不论投递 / ack 状态**（payload 仍是密文）。
   *
   * 给「生成成功之后推送失败、重试只补推送」那条路用（见 lib/outbox-store.js 的
   * findCommittedBatch）：重试那一跳先来这里看这次触发的整批是不是已经落定了。
   * 已 ack 的行也要读——客户端在两次重试之间把整批补收并 ack 了，同样说明这次
   * 触发的内容已经生成过，不该再生成一份。
   *
   * `+user_id` 的一元加号是故意的：它让这一项不参与选索引，查询改走
   * idx_outbox_created 按 created_at 收窄。否则 SQLite 会挑 (user_id, message_id)
   * 的唯一约束索引，单用户部署下 user_id 对每一行都成立，等于把整个收件箱扫一遍
   * （D1 按扫过的行数计费）。idx_outbox_created 不在时照样查得出来，只是退回扫表。
   *
   * @param {string} userId
   * @param {string} taskUuid
   * @param {{ sinceMs?: number, limit?: number }} [options] - sinceMs：只要
   *   created_at ≥ 它的行（epoch 毫秒）；limit：最多读几行（默认 500）
   * @returns {Promise<Array<{ id: number, message_id: string, task_uuid: string|null,
   *   session_id: string|null, message_index: number|null, total_messages: number|null,
   *   payload: string, created_at: number, delivered_at: number|null, acked_at: number|null }>>}
   */
  async listOutboxForTask(userId, taskUuid, { sinceMs = 0, limit = 500 } = {}) {
    const res = await this._db.prepare(
      `SELECT id, message_id, task_uuid, session_id, message_index, total_messages, payload,
              created_at, delivered_at, acked_at
       FROM message_outbox
       WHERE +user_id = ? AND task_uuid = ? AND created_at >= ?
       ORDER BY created_at, id
       LIMIT ?`
    ).bind(userId, taskUuid, sinceMs, limit).all();
    return res.results || [];
  }

  /**
   * 未 ack 的行（id 升序，游标翻页）。payload 仍是密文，解密在 handler。
   *
   * @param {string} userId
   * @param {number} sinceId - 上一页游标（0 = 从头）
   * @param {number} limit
   * @returns {Promise<Array<{ id: number, message_id: string, task_uuid: string|null,
   *   session_id: string|null, message_index: number|null, total_messages: number|null,
   *   payload: string, created_at: number, delivered_at: number|null }>>}
   */
  async listUnackedOutbox(userId, sinceId = 0, limit = 50) {
    const res = await this._db.prepare(
      `SELECT id, message_id, task_uuid, session_id, message_index, total_messages, payload, created_at, delivered_at
       FROM message_outbox
       WHERE user_id = ? AND acked_at IS NULL AND id > ?
       ORDER BY id ASC
       LIMIT ?`
    ).bind(userId, sinceId, limit).all();
    return res.results || [];
  }

  /**
   * 客户端确认收到这一批（幂等：已 ack 的行再 ack 不动）。
   *
   * @param {string} userId
   * @param {string[]} messageIds
   * @param {number} ackedAt - epoch 毫秒
   * @returns {Promise<number>} 本次真正被 ack 的行数
   */
  async ackOutboxMessages(userId, messageIds, ackedAt) {
    if (!messageIds || messageIds.length === 0) return 0;
    return this._runInClauseWrite(
      (placeholders) =>
        `UPDATE message_outbox SET acked_at = ?
         WHERE user_id = ? AND acked_at IS NULL AND message_id IN (${placeholders})`,
      [ackedAt, userId],
      messageIds
    );
  }

  /**
   * 主动删 outbox 的行：数组删指定那几条，传 null 删这个用户的全部。
   *
   * 跟 `discardOutboxMessages` 是两件事：那个只撤「还没发出去的」，是取消 / 顶
   * 替时的收尾；这个不看 delivered_at / acked_at，是宿主的清理口（对完账之后
   * 把某几条、或者整个收件箱清掉）。在此之前 message_outbox 只能等 cron 的
   * TTL（已签收 7 天 / 任何行 28 天）自己老化。
   *
   * 数组形态走 `_runInClauseWrite`：D1 单条语句最多 100 个绑定参数，`user_id`
   * 占掉 1 个，所以一批最多 99 个 id，多了自动切批、整组仍在一个事务里（切开
   * 之后「只删掉前 99 个」那种中间态比原问题更难查）。
   *
   * @param {string} userId
   * @param {string[]|null} messageIds - null = 这个用户的全部
   * @returns {Promise<number>} 删掉的行数
   */
  async deleteOutboxMessages(userId, messageIds = null) {
    if (messageIds !== null && (!messageIds || messageIds.length === 0)) return 0;
    if (messageIds === null) {
      const res = await this._db.prepare(
        'DELETE FROM message_outbox WHERE user_id = ?'
      ).bind(userId).run();
      return res.meta.changes || 0;
    }
    return this._runInClauseWrite(
      (placeholders) => `DELETE FROM message_outbox WHERE user_id = ? AND message_id IN (${placeholders})`,
      [userId],
      messageIds
    );
  }

  /**
   * outbox 的例行清理（run-tick 每跳顺手调）：已 ack 的行留短一些，未 ack 的
   * 也不无限留（Web Push TTL 上限四周，比它更老的推送谁也收不到了）。
   *
   * @param {{ ackedBeforeMs?: number, allBeforeMs?: number }} opts - epoch 毫秒阈值
   * @returns {Promise<number>} 删掉的行数
   */
  async cleanupOutbox({ ackedBeforeMs, allBeforeMs } = {}) {
    let deleted = 0;
    if (Number.isFinite(ackedBeforeMs)) {
      const res = await this._db.prepare(
        'DELETE FROM message_outbox WHERE rowid IN (SELECT rowid FROM message_outbox WHERE acked_at IS NOT NULL AND acked_at < ? LIMIT 100)'
      ).bind(ackedBeforeMs).run();
      deleted += res.meta.changes || 0;
    }
    if (Number.isFinite(allBeforeMs)) {
      const res = await this._db.prepare(
        'DELETE FROM message_outbox WHERE rowid IN (SELECT rowid FROM message_outbox WHERE created_at < ? LIMIT 100)'
      ).bind(allBeforeMs).run();
      deleted += res.meta.changes || 0;
    }
    return deleted;
  }
}

/**
 * Create a D1 adapter from a Cloudflare D1 binding (env.DB).
 * @param {{ prepare: (sql: string) => any }} db
 * @returns {import('./interface.js').DbAdapter}
 */
export function createD1Adapter(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('[amsg-server] createD1Adapter requires a D1 database binding (env.DB)');
  }
  return new D1Adapter(db);
}
