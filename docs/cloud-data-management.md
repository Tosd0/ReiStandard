# Cloud data management

`cloud-data-management` is an authenticated, per-user management protocol. The
D1 adapter advertises it only when transactional `batch` is available. Other
adapters return 501 and do not advertise it. Upgrading the client alone does
not upgrade a deployed Worker: check `/capabilities` first and run the normal
schema upgrade (`ensureSchema` or `/init-tenant`) after deploying the server.

## Inventory and ownership

The inventory reads actual task, client state, credential, outbox (including
acknowledged), and push subscription rows. It does not use an owner directory
as the source of truth. State chunks are grouped with their logical root;
orphan chunks and unreadable ciphertext remain visible. Responses never
include chat bodies, keys, or subscription endpoints.

Configure the single-user server/Cloudflare Worker with:

```js
cloudData: {
  async resolveOwner({ type, namespace, key, value, credId, payload, task, tasks }) {
    // Host-specific legacy ownership rules; use only reliable identifiers.
    // `value` is decrypted state text, `payload` is decrypted task/outbox data,
    // `tasks` is the current user's cloud tasks during inventory scans.
    if (type === 'state' && namespace?.startsWith('character:')) {
      return { owner: { type: 'character', id: namespace.slice(10) }, kind: 'context' };
    }
    return { owner: null, kind: null };
  }
}
```

New task, state, and credential writes accept `owner: {type,id,label?}`, `kind`,
and `ownerGeneration`. Labels and resource metadata are encrypted with the
existing per-user key. Legacy ownership is resolved from cloud records on
read and guard checks, without a browser-side migration dependency. Unknown
ownership remains unknown. Shared/global data should return `owner: null`.

The resolver's answer at write time is stored as encrypted metadata, and the
inventory reuses it instead of decrypting the resource again whenever it is
complete: `kind` is a non-empty string and `owner` is either a valid owner or
`null`. Returning `{ owner: null, kind }` therefore means "explicitly has no
owner"; later inventories no longer decrypt or re-resolve that resource, which
keeps scans of many large shared values (for example content-addressed images)
cheap. Returning `kind: null` keeps the resource unclassified, so every
inventory decrypts it and asks the resolver again. `tasks` (and an outbox row's
`task`) are only passed during inventory scans; if a resolver needs them to find
an owner, it should return `kind: null` when they are absent, not
`{ owner: null, kind }`.

`owner.type` and `owner.id` are non-blank strings (`type` at most 100
characters, `id` at most 300). `owner.label` is optional; when present it is a
string of at most 300 characters. `ownerGeneration` is a non-negative integer.
The explicit `owner` of a cleanup plan and of a task follows the same rule; a
cleanup plan with a malformed owner is rejected with 400 `INVALID_CLOUD_OWNER`,
a task write with 409. On `PUT /client-state`, an entry whose `owner` or
`ownerGeneration` has the wrong shape is listed in `data.rejected`
(`INVALID_CLOUD_OWNER` / `INVALID_CLOUD_OWNER_GENERATION`) and the other
entries are written as usual; a guard failure rejects the whole batch with 409
(`CLOUD_OWNER_RETIRED`, `CLOUD_OWNER_IMMUTABLE`, `CLOUD_CROSS_OWNER_WRITE`,
`CLOUD_GUARD_UNSUPPORTED`, or `INVALID_CLOUD_OWNER` when the host's owner
resolver returns a malformed owner). The single-user Worker returns any guard
error that carries a 4xx `status` and a `code` with that status.

Concurrent client-state and credential writes to the same key are
last-write-wins: the later write lands and the existing ownership is kept. A
write that collides three times in a row fails with 409
`CLOUD_RESOURCE_CHANGED`.

The resources endpoint creates a 15-minute encrypted snapshot. Its opaque
cursor is bound to the user and filters; page through `nextCursor` until null.
`complete` reports source readability, independently of pagination. Failed
sources populate `gaps`, and incomplete inventories cannot create cleanup
plans. Refresh to see writes that happened after the snapshot was created.

## Routes

All routes use the existing user authentication/encryption protocol. Errors
raised by the management code carry their own `code` and HTTP status. Any
other failure under `/cloud-data/*` returns 500 with top-level
`code: 'CLOUD_DATA_FAILED'`; driver error codes are not exposed.

| Method | Route | Meaning |
| --- | --- | --- |
| GET | `/cloud-data/summary` | Actual resource counts/bytes and completeness |
| GET | `/cloud-data/resources` | `cursor`, `limit` (1–200), `type`, `ownerType`, `ownerId` |
| POST | `/cloud-data/cleanup-plans` | `{mode, resourceIds?, owner?, types?}` |
| POST | `/cloud-data/cleanup-operations` | `{planId,idempotencyKey}` |
| GET | `/cloud-data/cleanup-operations` | Durable operation history |
| GET | `/cloud-data/cleanup-operations/:id` | Read-only operation status |
| GET | `/cloud-data/owners` | All persisted owner retirement/generation records |
| GET | `/cloud-data/owner` | `ownerType`, `ownerId` retirement/generation |
| POST | `/cloud-data/owner` | `{action:'restore',owner}` |

`purge` requires selected resource IDs or an owner; types only narrow that
selection. Empty or ambiguous selections are rejected. Plans expire after
15 minutes and preserve resource summaries and cryptographic versions, never copies
of original payloads. Execution reloads the matching rows and conditionally deletes
the exact current physical snapshot. Changed resources are
not deleted under old previews. Missing resources already count as removed.

`retire-owner` requires exactly one owner and no resource/type restriction.
The preview explains that execution covers **all resources owned at execution
time**, including additions since preview. Execution first retires the owner,
then discovers and removes its resources. Subscriptions and shared data are
not implicitly owned by a character.

Operations are encrypted and persisted. The first request handles up to 25
resources, with cron continuing later even when the browser closes. Continuation
requires the Worker scheduled/cron trigger to remain enabled. If the host pauses
background tasks by removing that trigger, cleanup remains pending until the
trigger is restored; this release does not install a separate cleanup alarm. A renewable database
lease with a fencing token prevents expired workers from deleting resources or
overwriting another worker’s progress. Failures remain pending with exponential
backoff; stale previews or eight failed attempts stop with an explicit failure.
Completion requires a new successful inventory showing no selected remainder.
GET polling reads the operation record only. Consumed plans are removed; expired
plans and inventory snapshots are reclaimed by cron after one hour, completed or
failed operation summaries after 30 days. Indexed expiry reclaim runs in batches
of at most 100 records; active processing leases are preserved. Retired owner markers remain discoverable
through `/cloud-data/owners`. Idempotency keys are user-scoped
and cannot be reused for a different plan.

## Retirement, recovery, and in-flight work

An owner starts active at generation 0. Retirement and explicit restoration
each increment its generation; restoring an already-active owner is idempotent. **Omitting `ownerGeneration` means zero**, never
"use whatever the current generation is." After restoration, the application
must retain the returned generation and send it on future task, credential and
state writes. Old devices and late requests therefore remain invalid.

Accepted tasks persist their owner generation. Derived tasks and outbox writes
inherit it; task-scoped state writes check both the running task and the target
resource. Database writes check retirement/generation in the same transaction
as the mutation, not just in a preflight read. Fire checks its captured generation
before starting and immediately before sending a push. Once handed to an
external push service, a notification cannot be recalled.

The restore endpoint rejects an owner whose cleanup is pending/running. A
failed cleanup can be inspected and retried by creating a fresh plan; unknown
or unreadable resources remain available for explicit selection.

## Demand-driven D1 maintenance

The schema (`SCHEMA_VERSION` is `3.2.0-lease-token`) includes
`cloud_data_work`, `cloud_data_maintenance`, two partial scheduling/expiry
indexes and deletion triggers. `ensureSchema` checks
these indexes and triggers, so existing deployments install them once after an
upgrade. The work index stores opaque identities and absolute execution/expiry
times; resource contents, labels and operation details stay encrypted.

Resource deletion removes its exact metadata sidecar in the same transaction,
including ordinary cancellation, credentials, subscription changes and TTL
retention. Logical state metadata remains while either the root or any of its
chunks exists. Roots and chunks use separate full-key index probes. Sidecars
are removed only together with their resource, or by the one-time repair below.

Existing sidecars and management records receive a one-time bounded repair:
100 root rows per source per tick, with persistent rowid cursors and an initial
upper bound. Each batch of management records is written to the work index with
one statement; an operation stored in chunks costs one extra read.
A finished repair stays finished across Worker eviction and redeployment.
A legacy operation record that cannot be read is indexed as due with no expiry,
so it stays available for inspection and is retried. The repair leaves an
operation's schedule alone when the operation changed after the batch was read.

Each tick reads up to 25 due unfinished operations, oldest first, through the
work index, and spends about 20 seconds on them, running each operation as
far as that budget allows (the budget is checked between resources; the
index repair and expiry sweep before it are not counted). The HTTP request
that starts an operation still handles at most 25 resources. Operations waiting for a later retry, operations under
an active lease and completed history are outside that lookup. An operation
that cannot be read is retried 15 minutes later, behind the operations still
waiting. A failed attempt on a readable operation records its own retry time,
backing off up to one hour. Inventory/plan TTL is one hour; terminal operation
TTL is 30 days from completion/failure. Pending/running operations have no
expiry. Task, state and outbox retention deletes at most 100 rows per retention
predicate per tick, with unchanged cutoffs.

A cron tick delivers due messages first, then runs cloud maintenance. When
maintenance throws, for example because the schema has yet to be upgraded, the
tick reports it through `onError` with stage `cloud-cleanup`; delivery is not
affected. `ok` in the `scheduled()` return value reflects delivery only; the
maintenance failure is in `cloudCleanupCause`.

`GET /cloud-data/resources` includes an optional `summary` from the same inventory
snapshot as its pages. Clients should reuse it instead of immediately calling
`GET /cloud-data/summary`. The standalone summary route remains available for
older clients; cursor pages retain the original snapshot and summary. Explicit
refresh and deletion preview still build a fresh inventory to validate actual
resources and their versions.

## Client state storage quota

`clientStateQuota` caps how many bytes one `client_state` namespace may occupy
in the database. It sits next to `clientStateTtl` on the single-user server and
Cloudflare Worker config:

```js
clientStateQuota: {
  chat_images: { maxStoredBytes: 200 * 1024 * 1024 },
}
```

Use it for namespaces that work as a cache of large values, such as content
addressed by hash. TTL answers "how long may an unused entry stay"; a cache
like that is limited by space instead. A D1 free-plan database holds 500 MB and
every write fails once it is full, however recent the data is. Evicted entries
are simply uploaded again by the client.

How it behaves:

- **Measured in stored bytes.** The quota counts the `value` column as stored:
  the root row plus all chunk rows of values over 200 KB. Values are stored as
  hex ciphertext, so the stored size is roughly twice the plaintext (plus 66
  bytes per row). Keys and row overhead are not counted. Stored bytes are what
  actually fills the database, and they can be measured without decrypting.
- **Enforced at write time.** After `PUT /client-state` writes its entries, each
  quota'd namespace that received a write is checked. If it is over the limit,
  whole entries are evicted, oldest root `updated_at` first (ties by key), until
  it is at or under the limit. A root row and its chunk rows are deleted in the
  same transaction. Keys written by the same request are never evicted. The
  response carries `data.evicted` when anything was evicted.
- **"Used" means `updated_at`.** Writes and presence touches
  (`POST /client-state/presence` with `touchOlderThanMs`) both refresh it, so a
  client that touches an entry before referencing it keeps that entry from
  being evicted first. There is no separate last-access column, so existing
  databases need no schema change.
- **A request that alone exceeds the quota** has its writes for that namespace
  rejected and not stored: each appears in `data.rejected` with code
  `STATE_QUOTA_EXCEEDED`, `storedBytes` (the request's total for the namespace)
  and `maxStoredBytes`. Hash-only entries whose content is unchanged count with
  the bytes they already occupy, since they are not evicted either. Writing them would only push every other entry out and
  still leave the namespace over the limit.
- **Hooks.** `ctx.writeState()` uses the same enforcement; its result includes
  `evicted`, and a call that alone exceeds the quota throws a `RangeError` with
  `code: 'STATE_QUOTA_EXCEEDED'` before writing anything.
- **Eviction errors are logged, not returned.** The entries were already
  written, so the response still reports them; the next write evicts again.

Cost per `PUT` into a quota'd namespace, on D1:

| Step | D1 queries | Rows read | Rows written |
|---|---|---|---|
| Usage (one statement per quota'd namespace written, one batch) | 1 | roots + chunk rows of the namespace | 0 |
| Usage before writing, only when the request has unchanged hash-only entries in a quota'd namespace | 0 or 1 | roots + chunk rows of the namespace | 0 |
| Eviction (two statements per evicted entry, one batch) | 0 or 1 | one per deleted row plus index probes | one per deleted row, plus metadata trigger writes |

The usage query sums `octet_length(value)`. SQLite reads that from the record
header without loading the value itself, so its cost follows the number of
rows, not their size. Namespaces without a quota add no queries. Only the D1
adapter implements the two adapter methods (`getClientStateUsage`,
`evictClientState`); with other adapters the option has no effect and logs one
warning. `GET /capabilities` lists `client-state-quota`.
