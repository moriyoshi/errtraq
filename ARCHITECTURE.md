# Errtraq architecture

## Context

Errtraq is a Sentry-SDK-compatible error tracker (in the spirit of GlitchTip and Bugsink) whose
whole stack runs on serverless platforms (Lambda, Cloud Run, Cloudflare Workers) and also as a
local standalone process (Vercel and Azure are not built). Storage, queue, archive and compute are all pluggable, and the same
stack description that selects the runtime adapters also generates the Terraform that
provisions them.

Founding decisions:

- **Language:** TypeScript (the only candidate that runs natively on every listed target).
- **Iceberg catalog:** talk the **Iceberg REST Catalog** protocol so Lakekeeper works, as do
  S3 Tables / Glue REST / R2 Data Catalog / Polaris.
- **Cloud targets, in the order built:** local standalone, then AWS, Cloudflare and Google Cloud. Azure and
  Vercel are not built (M8, on request only).
- **IaC:** an abstraction layer that *generates* a Terraform root (module composition + tfvars)
  from the stack configuration (or, with `infra generate --as module`, a child module the operator calls from their
  own configuration, with no providers, backend or tfvars of its own); hand-written HCL modules underneath.
- **Sentry scope:** error events + releases/sourcemaps (sentry-cli compatible). Transactions,
  replays, profiles, sessions are accepted and dropped.

The layered service abstractions and the infra abstraction come first: milestones M0 to M2
below are the first implementation round; the Milestones table records what was built after it.

## Layering

```
L4  Entrypoints      lambda handler | worker fetch/queue/scheduled | node server (standalone, kubernetes pods) | cloud run
L3  Apps (Hono)      ingest app | api app | queue-consumer | cron jobs      (Web-standard Request/Response)
L2  Core services    Ingest, Normalize, Grouping, Symbolication, IssueQuery, EventQuery(federated), Archival, Retention
L1  Ports            ActiveStore, Queue, BlobStore, ArchiveStore, KV, Clock/Id/Logger (+ a static cron job table)
L0  Adapters         sqlite/pg/mysql/d1/libsql/dynamodb/firestore · memory/sqs/cf-queues/pubsub/nats · fs/s3/r2/gcs · iceberg-rest (+ KV: memory/dynamodb/firestore/d1/redis/nats)
```

Rules: `core` depends only on ports and Web-standard APIs (fetch, WebCrypto, streams) — no
`node:*` imports — so it bundles for Workers. Adapters depend on core, never on each other.
Entrypoints are generated per stack and statically import only the selected adapters
(bundle size on Workers/Lambda, no dynamic `require`). The layering check (`scripts/check-layering.mjs`) walks every
source file and allows `core` only its declared pure-JS packages (`fflate`, `hyparquet`, `hyparquet-writer`,
`@jridgewell/trace-mapping`) and its own subpath entries (`core` and `http` may import `@moriyoshi/errtraq-core/*`), and Workers-reachable adapter code may import `kysely` and
`@libsql/client/http`; the CLI is the one package that imports platforms (build, `infra generate`, deployed bootstrap), so it is exempt from
the platform-import rule.

## Repository layout (pnpm workspace)

```
packages/
  core/            domain types, ports, services, alerts and notifier, stack-config schema (zod)
  http/            Hono apps: ingest, api (Sentry-compatible subset), consumer + cron handlers
  testing/         port contract test suites + fakes (vitest)
  cli/             `errtraq` CLI: dev, build, infra generate, migrate, bootstrap
  infra-gen/       stack config -> Terraform root (main.tf.json + tfvars.json)
  terraform-modules/  the AWS HCL modules packaged for publishing
  aws-signing/ gcp-auth/ firestore-rest/   fetch-based SigV4 signing, Google OAuth and OIDC, Firestore REST client
  ui/              the web UI (Vite SPA, Playwright e2e)
  adapters/
    store-sql/     Kysely-based shared impl; dialects: sqlite, postgres (+ Cloud SQL IAM, Supabase transaction-pooler pool settings), mysql, d1, libsql
    store-dynamodb/  store-firestore/
    kv-memory/ kv-dynamodb/ kv-firestore/ kv-d1/ kv-redis/ kv-nats/
    queue-memory/ queue-sqs/ queue-cf/ queue-pubsub/ queue-nats/
    blob-fs/ blob-s3/ (S3, R2 over S3, winterbaume) blob-r2-binding/ blob-gcs/
    archive-iceberg/   REST catalog client + writer/query engines (DuckDB, native for Workers)
  platforms/
    standalone/ aws-lambda/ cloudflare/ cloud-run/ kubernetes/     entrypoint templates + compute infra descriptor
infra/modules/<provider>/<component>/     hand-written HCL modules (aws/*, cloudflare/*, google/*)
infra/helm/errtraq/                       hand-written Helm chart of the kubernetes platform (values generated from the stack)
stacks/            example stack configs: local*.ts, aws-dynamodb*.ts, cloudflare*.ts, gcp-firestore*.ts, gcp-cloudsql.ts, supabase.ts
docker/archive/    compose for the archive lane: Postgres, Lakekeeper, winterbaume (AWS emulator: S3, path-style), a DuckDB runner;
                   the other lanes (postgres, mysql, redis, libsql, GCP, Cloudflare) are started by their `scripts/*` runners
```
Planned or dropped, with no package: `queue-redis`, `queue-cloudtasks` (dropped), `queue-servicebus`,
`blob-azure`, and a Vercel platform (M8, on request only; see the Milestones table).

## Ports (L1) — the key design choices

### ActiveStore — repository-level, not SQL-level
SQL and DynamoDB/Firestore cannot share a query abstraction, so the port is a set of
access-pattern-shaped repositories; each adapter implements them natively.

The sketches below are abridged; `packages/core/src/ports.ts` and `domain.ts` are authoritative
and carry the exact ordering, range and atomicity rules as JSDoc.

```ts
interface ActiveStore {
  // The only write path for an event. Atomically inserts the event (keyed by projectId + eventId)
  // and creates or bumps its issue; a duplicate eventId changes nothing. SQL: transaction; D1: batch;
  // DynamoDB: TransactWriteItems with a condition on the event item; Firestore: transaction.
  recordEvent(o: Occurrence, e: StoredEvent): Promise<{ inserted: boolean; issue: Issue; isNew: boolean; isRegression: boolean }>;
  projects: ProjectRepo;      // orgs, projects (listByOrg), DSN keys; lookups by id and by slug; put(project, { expectedVersion }) is a compare-and-set on alertRulesVersion
  issues: IssueRepo;
  events: EventRepo;
  releases: ReleaseRepo;      // releases (by id and version), artifact bundles, debug-id index
  meta: MetaRepo;             // ArchiveState and ErasureRequest records, compare-and-set on version
  kv: KV;                     // durable KV facet: the durable key group (see "Small ports"); same contract as the KV adapters
  capabilities: { textSearch: boolean; lastSeenRangeOnOtherSort: boolean };
  migrate(): Promise<void>;
}
// There is no token storage: the API accepts JWTs only (AUTH-a, see "Sign-in" below), so the port
// holds no API token methods and no store keeps token data.
interface IssueRepo {
  get(projectId, issueId): Promise<Issue | null>;
  list(q: IssueQuery): Promise<Page<Issue>>;   // project, status, [from, to) on lastSeen, sort ∈ {lastSeen, firstSeen, count} descending, cursor
  update(projectId, issueId, patch): Promise<Issue>;
  repairAfterErasure(projectId, issueId): Promise<Issue>;   // best-effort latest-event pointer repair; never changes count or seen times
}
interface EventRepo {
  capabilities: { deleteStrategy: 'explicit' | 'ttl' };   // `deleteBySubject` and its capability were removed (SUBJECT_INDEX_DESIGN stage 4); erasure goes through the SubjectIndex and `deleteBatch`
  get(projectId, eventId): Promise<StoredEvent | null>;
  listByIssue(q: EventQuery): Promise<EventPage>;                          // keyset paging, see Federation; `q.issueId` omitted lists the whole project (served by every store from its project/time index, never a scan)
  scanOlderThan(projectId, cutoff, { cursor?, limit? }): Promise<Page<StoredEvent>>;   // archival source, ascending, cutoff exclusive
  deleteBatch(projectId, ids): Promise<void>;
}
interface ReleaseRepo {
  getBundle(projectId, bundleId): Promise<ArtifactBundle | null>; // any state; lets a retry adopt the stored row
  beginBundle(bundle, manifest): Promise<void>; // pending with an expiry and immutable manifest reference
  putBundleDebugIds(projectId, bundleId, ids, manifestIds): Promise<void>; // <=100 verified IDs, exclusive ownership
  verifyAndActivateBundle(projectId, bundleId, ids): Promise<void>;
  findBundleByDebugId(projectId, debugId): Promise<ArtifactBundle | null>; // active only
  listPendingBundles(...): Promise<Page<ArtifactBundle>>;
  claimPendingBundleCleanup(...): Promise<ArtifactBundle | null>;
  clearPendingBundleDebugIds(...): Promise<void>;
  finishPendingBundleCleanup(...): Promise<void>;
  deleteBundle(projectId, bundleId): Promise<void>;
}
```

- A bundle manifest is a JSON array of distinct debug IDs, with a SHA-256 digest of the UTF-8 JSON
  array sorted in byte order. Manifest blob keys are immutable and must never be reused. Cleanup
  claims an expired pending bundle, clears markers, deletes the manifest and finalizes the claim;
  interrupted cleanup remains resumable. Pending bundle items and manifest chunks have no TTL;
  cleanup cron is required and operators must monitor its age and failures. SQL schema version 4
  marks legacy bundles active.
- An issue count is accepted event insertions ever recorded; deletion, retention and erasure do
  not decrement it. Event cursors advance by the last examined source key, even for an empty
  page, while the federation `after` boundary remains separate.
- **Issue ids are minted by core**, deterministically from `(projectId, fingerprint)`, so the
  id is known before any store call and `recordEvent` can be one conditional write on a
  key-value store. Project ids are decimal-digit strings, because Sentry SDKs reject DSNs whose
  project id is not numeric.
- `Timestamp` is always the canonical UTC millisecond form produced by `Date.toISOString()`;
  stores compare timestamps as strings.
- `IssueQuery` is deliberately the intersection that key-value stores can serve via GSIs /
  composite indexes; richer filters are gated on `capabilities` and rejected with a clear
  error (API returns 400 "not supported by this store") rather than silently table-scanning.
- SQL stores share Kysely query construction and schema definitions. SQLite and Postgres use
  interactive transactions; the D1 store (`store-sql/d1`, adapter id `store-d1`, runtime `workers`)
  compiles the shared SQLite queries but implements atomic operations as single D1 batches with
  conditional statements and versioned triggers. It passes the full active-store contract (statistics,
  facets and grouped `recordEvents` included) plus the federation, archival and housekeeping suites on
  Miniflare D1. It takes the `D1Database` binding `ERRTRAQ_STORE_D1`, a whole-database platform binding
  with no scoped policies, and its `infra` provisions `infra/modules/cloudflare/d1`. D1 migration steps
  are atomic batches guarded against stale schema versions. `create` never migrates: the schema is
  created and upgraded only by `store.migrate()`, which the optional authenticated bootstrap role
  calls (`errtraq migrate` and cold start apply to SQLite only). The Workers platform that delivers
  the binding is M6g.
- DynamoDB: one table with distributed `EV|project|eventId` event keys and
  `IS|project|issueId` issue keys, an issue-ID pointer, and eleven sparse keys-only GSIs.
  A durable table metadata item records the immutable project-time shard count. The
  Terraform module and M3e stage 1 runtime are implemented. See
  [DYNAMODB_DESIGN](.agents-docs/LTM/dynamodb-store-design.md#historical-sources). Firestore: per-project subcollections + composite indexes.
- Firestore stores per-issue hourly statistics, per-value facet counters and per-key totals in
  subcollections of the issue. New events update them atomically with the issue; duplicate IDs
  do not. A transactional read detects the first insertion of each facet value, keeping distinct
  totals exact. Queries are strongly consistent after commit; facet ranking uses a composite
  index on key, descending count and ascending value. Firestore orders strings by UTF-8 bytes.
  Bucket TTL is set to the end of the hour plus 31 days; TTL deletion can lag, so reads always
  filter the requested range. Facets do not expire. There is no backfill for older events.
  These additional reads, writes and indexes increase transaction work and can increase latency
  and contention on hot issues. Firestore does not specify a universal per-document write rate;
  production load testing is needed to establish the effect and whether sharded counters are
  warranted. See [Firestore scaling guidance](https://cloud.google.com/firestore/docs/understand-reads-writes-scale)
  and [data types](https://cloud.google.com/firestore/docs/concepts/data-types).
  At group width 10, the maximum is 99 writes: 10 events, issue and pointer, 10 hourly
  buckets, 70 facet values and seven per-key totals. The adapter's conservative planning
  budget is 500 writes; Firestore [removed the actual 500-write transaction limit in 2023](https://cloud.google.com/firestore/docs/release-notes#March_29_2023).
  The [10 MiB request limit and 500 transformations per document](https://cloud.google.com/firestore/quotas#writes_and_transactions)
  still apply; each statistics document uses at most two transforms. The Firestore adapter
  measures the actual serialized commit body and rejects it at a 9 MiB local budget; it also
  checks Firestore document and field-value sizes before committing record groups. The
  service also accounts for changed index entries when calculating transaction size, so this
  wire-size check and margin do not prove every transaction fits that separate accounting.
- Event payloads above a size threshold (DynamoDB 400 KB, D1 row limits) overflow to BlobStore
  by reference — handled in core, not per adapter.

### Queue — unify push and pull delivery
```ts
interface Message  { key: string; body: unknown; groupKey?: string } // key = eventId for event messages
interface Delivery { id: string; topic: Topic; message: Message; attempt: number }
interface QueueProducer { send(topic: Topic, msgs: Message[], opts?: { delaySec?: number }): Promise<void>; }
type BatchHandler = (batch: Delivery[]) => Promise<BatchResult>;   // per-delivery ack | retry(delaySec)
interface PushSource<E, R> { handle(platformEvent: E, handler: BatchHandler): Promise<R>; }   // SQS event, CF MessageBatch, Pub/Sub push
interface PullSource { run(handler: BatchHandler, signal: AbortSignal): Promise<void>; }      // memory (Redis Streams, NATS JetStream and Service Bus were dropped or deferred to M8)
interface Queue { producer: QueueProducer; pull?: PullSource; push?: PushSource; capabilities: { delivery: 'push' | 'pull' | 'both'; maxBytes: number; delay: boolean; dlq: boolean; grouping: 'per-key-serial' | 'none' } }
```
- A push source owns the whole platform round trip (`handle`), because acknowledging is
  platform-specific and asynchronous: SQS retry delay is a `ChangeMessageVisibility` call,
  Cloudflare Queues ack / retry are methods on the original batch.
- Delivery is at-least-once; queues with grouped delivery preserve order per group during a
  live lease, with the visibility-timeout limits below. Other queues are unordered.
- **Delay is a capability, per physical queue** (`capabilities.delay`, `physicalQueues`). A producer `delaySec` on a queue
  without it is rejected (`RangeError`): Pub/Sub has no per-message delay, and SQS FIFO queues give none. A handler's
  `retry(delaySec)` on such a queue is not rejected; the delay is dropped with a warning and the subscription's retry
  policy or the visibility timeout decides. SQS clamps a retry delay to 0..43200 s (it changes the message's visibility)
  and a producer delay to 0..900 s. Code that needs a delay must test `delay` instead of assuming it.
- `queue-cf` (Cloudflare Queues, runtime `workers`, push only) declares `grouping: "none"`: the
  service gives no ordering guarantee, so grouped record mode is rejected at stack resolution
  ("Grouped recording requires per-key serial delivery") and never emulated. Its bridge acks or
  retries each message through the original batch's `message.ack()` / `message.retry()`; a missing
  result or a throwing handler retries. Producers send text envelopes, so limits are exact: 128 KB
  per message less about 100 bytes of metadata (`maxBytes` 127 900), 100 messages or 256 KB per
  `sendBatch`, delays up to 24 h. `max_retries` counts redeliveries (deliveries in all = retries
  + 1); after that a message goes to the dead-letter queue `<queue>-dlq` or is deleted when none is
  configured. The queue and consumer come from `infra/modules/cloudflare/queues`; the consumer
  script is supplied by the Workers platform (M6g).
- **Dead letters.** Every queue adapter with a `dlq` capability keeps dead-lettered messages replayable and visible. The
  operator command `errtraq queue replay-dlq --stack <file> --queue <name> [--max n] [--execute]` (dry run by default; the
  engine is `packages/cli/src/dlq-replay.ts`) moves them back to their source queue, deleting from the dead-letter queue
  only after the source accepted the re-send (duplicates are fine: consumers are idempotent on `eventId`). SQS receives,
  sends and deletes (not `StartMessageMoveTask`, which cannot honour `--max`); Pub/Sub pulls the `-dlq` subscription and
  publishes to the source topic; Cloudflare pulls the DLQ over the Queues HTTP API through an `http_pull` consumer the
  `queues` module attaches (`dlq_pull`); NATS replays through a durable consumer on the `_dlq` stream
  (`queue-nats/src/replay.ts`). Depth is surfaced natively where a metric alarm exists: a CloudWatch alarm per DLQ (AWS) and
  a Cloud Monitoring alert policy per dead-letter subscription (GCP). On Workers the cron Worker alone holds a producer
  binding `ERRTRAQ_DLQ_<KEY>` to each DLQ and logs an error when `metrics()` shows a backlog, carried by the
  `bundle-cleanup` tick like the KV sweep. NATS has no depth alarm (the consumer logs each dead-lettering).
- `queue-nats` (JetStream, pull, long-lived compute) serializes only its `record` physical queue: the stream's subjects are
  split into `groupPartitions` partitions (`fnv1a(groupKey) mod N`) and each partition has one durable consumer with
  `max_ack_pending: 1`, so the server allows one unacknowledged message per partition across every connection and a redelivery
  precedes later messages. The record queue has no delay, always has a dead-letter stream (what releases a key behind a poison
  message), and runs one message per handler call; every other queue is unordered. It implements `Queue.idle` (nothing running
  here and nothing left in the consumed streams), which the standalone platform needs. At start it reads back an
  operator-provisioned record queue (`provision: false`) and refuses to consume unless every partition consumer exists with
  its own filter subject and `max_ack_pending: 1`, and it refuses a `groupPartitions` that differs from the count recorded
  on the stream while messages are stored (drain, then change; no online re-partitioning). Design and trade-offs:
  `76eab221:.agents-docs/KUBERNETES_DESIGN.md` section 3.5.
- Push sources are driven by the platform entrypoint; pull sources need a long-lived process
  (standalone / container). Stack validation rejects pull-only queue + function-only compute.
- **Claim-check**: ingest writes the raw envelope to BlobStore and enqueues a small reference,
  so every queue's size limit is irrelevant and ingest stays a fast, dumb path.

### BlobStore
`put / get (stream, optional byte range) / head / list(prefix, cursor, limit) / delete / presign?` — used for raw envelopes,
event payload overflow, sourcemap artifact bundles, and Iceberg data files. One `blob-s3`
adapter (aws4fetch-based, Workers-safe) covers S3, R2's S3 endpoint, winterbaume and GCS interop;
`existingS3Blob` selects an existing S3-compatible bucket (Supabase Storage, R2, MinIO) with no Terraform module
and the key pair as secret bindings (all by identifier or all by value). Standalone resolves runtime
environment references as secret values directly; it produces no Terraform infrastructure. The existing
bucket's endpoint and region may also use runtime environment or stack variable references on platforms
that support config references;
Supabase Storage takes only a small ASCII key set (no `%`, `#`, `~` or non-ASCII), so the staged-envelope and manifest keys write their timestamp literally (`timestampKeySegment`, `:` kept) instead of percent-encoded, and the archive's overflow manifest key is `archive-overflow/<projectId>/<seq>-<owner>-<attempt>.json` (owner escaped as `_hh` per byte, no `%`); older keys still decode (`manifestProjectId` reads the legacy `<projectId>%2F<seq>` form too);
`blob-gcs` is the native GCS JSON API adapter (G1); an Azure adapter would be a thin addition (M8).
Besides `primary`, `blob-s3` and `blob-gcs` declare the `subject-index` purpose (`subject-index/`, `erasure/`) and the
`cron` purpose (`cron/`, the cron jobs' own state: the `bundle-cleanup` cursor) and the `archive-overflow` purpose
(`archive-overflow/`, the archive worker's batch manifests), each with prefix-scoped policies. A
purpose is an IAM and descriptor concept only: the blob runtimes apply one prefix list to every purpose, so a purpose
needs no second binding.
- `blob-r2-binding` (runtime `workers`) is the preferred R2 adapter: it uses the Worker's `R2Bucket`
  binding, so there are no S3 credentials and no request signing. The binding is the whole bucket
  (binding presence, no scoped policy), so the adapter enforces the port itself: the key rules, the
  purpose prefixes (`envelopes/ payloads/ artifacts/ archive-overflow/ cron/ subject-index/ erasure/`, as `blob-s3` does),
  ascending UTF-8 listing over R2's cursor (up to 1000 keys per R2 call, any port limit up to
  10 000), ranges (an unsatisfiable range reads empty) and idempotent delete. `put` is
  unconditional (the port has no create-only write); streams are buffered into 8 MiB parts and
  go through R2 multipart (parts of equal size, at least 5 MiB but the last, at most 10 000), which
  is aborted on any failure, because R2 `put` cannot take a stream of unknown length. It has no
  `presign` (a binding cannot sign): users who need presigned URLs select `blob-s3` against the R2
  S3 endpoint. `infra/modules/cloudflare/r2` creates the bucket and lifecycle rules with the
  retention meaning of `infra/modules/aws/s3` (incomplete uploads, abandoned envelopes, record
  claims, unassembled chunks and orphaned overflow payloads expire; live artifacts never do, and
  lifecycle never replaces erasure, which deletes objects directly).

### ArchiveStore — Iceberg over REST catalog
```ts
interface ArchiveStore {
  append(batch: { batchId: string; dayRange: [Day, Day]; rows: StoredEvent[] }): Promise<{ snapshotId: string; rowCount: number }>; // idempotent on batchId
  hasBatch(batchId: string, dayRange: [Day, Day]): Promise<boolean>;   // idempotency probe, partition-pruned
  batchEventIds(projectId, batchId, dayRange): Promise<EventId[]>;      // the DELETE step's id list, read from the archive
  query(q: EventQuery): Promise<EventPage>;                                // same keyset paging as EventRepo.listByIssue
  getEvent(projectId, eventId, hintTs?): Promise<StoredEvent | null>;
  // erasure operations: see "End-user PII erasure"
}
```
- Table `events`, partitioned by `day(received_at)` only; every data file holds a single
  project (see archival job), so manifest column bounds on `project_id` prune per project
  without a projects×days partition explosion. Sorted by `issue_id, received_at`. Full event
  JSON in one column plus promoted columns (issue_id, level, release, environment, tags map,
  the user fields used by erasure, `archive_batch`). Core `archive-rows.ts` defines the row (`archiveRow`),
  `summarizeBatch` (count, UTC day range, max `receivedAt`) and the batch bounds (50k rows, 128 MiB of
  uncompressed event JSON by default) that every engine follows.
- Catalog access is always the **Iceberg REST spec** (`IcebergRestCatalog` client: config,
  load table, commit, vended credentials) → Lakekeeper locally and self-hosted; S3 Tables /
  Glue REST on AWS; R2 Data Catalog on Cloudflare.
- Read/write *engine* is a sub-port because no mature pure-JS Iceberg writer exists:
  - `duckdb` engine (default for local + Lambda/Cloud Run): DuckDB iceberg extension attached to the REST catalog for both append and query.
  - No Athena engine: Athena cannot read format-v3 tables. On Cloudflare the catalog's SQL is read-only, so Workers stacks use the **native** engine instead (`archive-iceberg/src/native`, M6k and M6l: a pure-JS committer and reader over the REST catalog and a `BlobStore`; see "Cloudflare Workers platform (M6g)").
  - **Spike results** (2026-11, see [M4_ICEBERG_SPIKE_RESEARCH](.agents-docs/LTM/iceberg-archive-and-erasure.md#historical-sources), [DUCKDB_LAMBDA_SPIKE](.agents-docs/LTM/lambda-packaging-and-config.md#historical-sources), [S3TABLES_DV_SPIKE](.agents-docs/LTM/iceberg-archive-and-erasure.md#historical-sources)): DuckDB 2.0 on S3 Tables creates v3 tables, appends, prunes the batch-id probe, and writes merged deletion vectors that other readers honor. It runs on Lambda (Node 22) best as a container image with the extensions baked in (cold start 1.2 to 2.3 s at 1024 MB; `home_directory` must point at `/tmp`). It cannot set snapshot summary properties, so append idempotency stays with the `archive_batch` column and pre-check. The adapter must set `iceberg_use_metadata_log = false` (a session otherwise does not see its own commits) and retry commit conflicts. Lakekeeper with winterbaume was tested locally in [M4D_LOCAL_ARCHIVE_SPIKE](.agents-docs/LTM/iceberg-archive-and-erasure.md#historical-sources); the physical-erasure limitation is described below.
- **Federation** (core `EventQueryService`): issues never leave the active store (small, mutable);
  only events are archived. `meta` holds a per-project `archivedThrough` watermark. The active
  store is **always** queried; the archive is queried additionally iff the range starts before
  the watermark. Both sources page by the same exclusive keyset, `EventQuery.after =
  { receivedAt, eventId }` with `order: 'asc' | 'desc'` (default newest first), and return
  `{ items, hasMore }`. The service merge-sorts the two pages, dedupes on eventId, emits `limit`
  rows, and resumes both sources from the last emitted key, so no row is skipped or repeated
  (opaque per-source cursors could not guarantee that). The watermark therefore only ever *skips the archive*, never the active store,
  so late or not-yet-deleted rows can't be missed. Details in "Archival job" below.
  M4c settles these details:
  - The public cursor (`v1.` form, scope `["fed", projectId, issueId, from, to, order]`) encodes
    only the last emitted `[receivedAt, eventId]`. Per-source cursors never leave the service: each
    source is queried with `after` and drained internally (a source page may be short or empty
    while `hasMore` is true) until it holds `limit` rows or is exhausted. The cursor is scoped to
    every filter and rejected on another query, and `cursor` together with `after` is rejected.
    `hasMore` is exact: more than `limit` merged rows, or a source that still has rows.
  - `listByIssueFiltered(query, terms)` keeps the rows matching every `{ key, value }` term
    (`level`, `environment`, `release`, else `tags[key]`; exact, case-sensitive; a bare `*` value means present with any non-empty value). It walks
    `listByIssue`, asking each time for `limit - matches` rows, so its `nextCursor` is an exact
    resume point, and stops at `limit` matches, exhaustion, or a bounded budget (1000 rows, 20
    requests). A filtered page can be short or empty with a cursor, like `ProjectRepo.listByOrg`;
    it is a bounded walk of the issue's own index, never a table scan.
  - The cursor is a federation cursor whenever an archive is configured, even if a given request
    reads the active store only, so it stays valid when the watermark moves between pages. With no
    archive configured the service passes straight through and the source cursor format is used
    unchanged (a cursor does not survive turning an archive on).
  - `ArchiveState` is read once per list call and never cached across calls or requests (the
    worker advances it at every MARK). The archive is skipped when `from >= archivedThrough` or
    an ascending resume key is already at or past it; `getEvent` reads the active store, then
    `archive.getEvent` with a hint such as `issue.lastEventReceivedAt`, without consulting the
    watermark.
  - `createApiApp` takes an optional `archive`; the events list, event detail, project event
    detail and the issue latest-event lookup go through the service.

### Small ports
`KV` (rate limits via atomic `increment`, erasure suppression list and drain markers, the project id counter, alert
markers; `kv-memory`, `kv-dynamodb`, `kv-firestore`, `kv-d1`, `kv-redis`, `kv-nats`), `Clock`, `IdGen`, `Logger`.

KV uses split into two groups (`kv-groups.ts` classifies every key family; see [KV_MANAGED_PLAN](.agents-docs/LTM/managed-kv-and-runs.md#historical-sources)
section 16). The **durable** group holds data that must not reset: the erasure suppression list (`erasure-suppress/`)
and drain markers (`erasure-drain/`), the project id counter and the bootstrap DSN vault. The **volatile** group holds
throttles and caches (`ingest-rate:`, `rate:`, and the alert markers `alert:sent:` and `alert:freq:`), which a restart
merely resets; the one `alert:` family in the durable group is `alert:last:` (the last-fired time of a rule, see Alerts). The durable group is served
by the **active store**: `ActiveStore.kv` is a `KV` held in the store's own persistent medium (a `kv_entries` table on
SQL and D1, items under the `KV|` partition prefix in the DynamoDB store table, documents `kv/{key}` in Firestore, a
`MemoryKV` in the in-memory fake), and the `activeStoreContract` runs the KV contract against it. The stack's optional
`durableKv` slot (a second KV selection, Terraform module `durable_kv`) overrides that default; `kv` serves the volatile
group only. Each KV selection declares `capabilities.kvPersistence` (`persistent`, `volatile` or `unknown`);
`stackWarnings` (not `validateStack`, which only returns errors) warns only when an explicit `durableKv` is not
persistent. The requirement rows carry `group: "durable"`, which `accessRequirements` maps to `durableKv` when the slot
exists and to the `store` selection otherwise (a durable delete is the store's `kv-delete` when it declares one, a policy scoped to the KV items alone, and falls
back to the wider `metadata-delete` when it does not; a durable write is likewise the store's optional `kv-write`, `PutItem`
and `UpdateItem` on the `KV|*` items, which DynamoDB declares and Firestore and SQL do not, and is left out for a role that holds
the store `write` anyway), so a function holding
durable rows gets them from the store module; platforms resolve the durable instance with `durableKvOf(adapters)`
(`durableKv ?? store.kv`) and pass it to the subject runtime, the erasure host and the project id allocation. Keys the
durable group wrote to `kv` before this default are not migrated (nothing was in production). Two selections that
deliver the same binding names (one adapter family) can take both KV slots only when the adapter marks the bindings
`slotScoped` (`kv-redis` does): the `durableKv` ones are then delivered as `ERRTRAQ_DURABLE_<name>` and the adapter
reads them through `Binding.adapterName`, so its `create()` is unchanged; the rename happens only on a collision (a
single-KV stack and its Terraform are unchanged), and any other collision is rejected in validation. Persistence of
each KV backend: `kv-memory` volatile; `kv-dynamodb`, `kv-firestore` and `kv-d1` persistent (D1, not the eventually
consistent Workers KV, which would not suit erasure); `elasticacheKv` volatile; `memorystoreKv` volatile unless
`persistence` (RDB or AOF, the created form only) is set, which makes it persistent; `memorydbKv`
persistent; plain `redisKv` unknown; `kv-nats` persistent with file storage.

KV TTL semantics (as `kv-memory`, the reference, implements them; the contract suite checks expiry, that a counter
with a bad stored value is refused, that a live counter keeps its expiry and that a `put` without `ttlSec` clears it): `increment` applies `ttlSec` only when it creates the counter, so a
live counter keeps its original expiry (a fixed window, not a sliding one); `put` replaces the value and the expiry
together, so a `put` without `ttlSec` makes the key permanent. A value that is not a safe-integer decimal makes
`increment` throw `InvalidCounterError` without writing.

`putIf(key, expected, value, { ttlSec? })` is the compare-and-swap write, required of every KV: it writes only when the
live value equals `expected` (`null` matches an absent or expired key), resolves to whether it wrote, replaces value and
expiry together like `put`, and a refusal is `false`, not an error. There is no optional form: an adapter that cannot do
it atomically does not exist (Workers KV, which cannot, is not a KV adapter; Cloudflare uses `kv-d1`). Mechanisms:
memory kinds are synchronous; `kv-d1` and the D1/libSQL store facet use one guarded `UPDATE ... RETURNING` (or an
`INSERT ... ON CONFLICT DO UPDATE ... WHERE expired`); the transactional SQL facet takes the same per-key lock as
`increment` (and `put` now does too); DynamoDB (adapter and store facet) is a `PutItem` conditioned on the revision read
(or `attribute_not_exists`); Firestore is a precondition on the `updateTime` read (the store facet a transaction);
`kv-nats` publishes with `Nats-Expected-Last-Subject-Sequence`; `kv-redis` runs a Lua script (`EVAL`, one key). No grant
changes: each needs only the actions `put` and `increment` already hold. The Kubernetes and Cloudflare bootstrap vaults
use it for `claim` (`putIf(key, null, candidate)`) and `replace` (`putIf(key, expected, candidate)`).

`store-sql/libsql` (M7i) is a second executor under the D1 store's single-batch operations (`libsqlBinding` implements
`D1Binding` over `@libsql/client/http`), selected with `libsql({ url, authToken? })`, runtimes `node` and `workers`,
an external database with no Terraform module; batch atomicity comes from the server (one write batch is one
transaction), as on D1, and interactive transactions are not used. `store-sql/mysql` (M7f) keeps keys as
`varbinary(255)`, takes transaction-scoped locks on pre-created `errtraq_locks` rows, migrates under a
session-scoped `GET_LOCK` on one connection, and pins `CLIENT_FOUND_ROWS` so `UPDATE` reports matched rows
(`pnpm test:mysql` on 8.4 and `lts`).

`kv-redis` (M7e) speaks the Upstash-compatible REST API (fetch, runtimes `node` and `workers`) or TCP
(node-redis, `node` only, a separate `./tcp` entry). `increment` is one `EVAL` (validate, `INCRBY`,
`PEXPIRE ... NX`), so a counter and its TTL are atomic and a non-counter or unsafe sum is refused without a
write. The server is external: no Terraform module, one secret binding (identifier or value delivery).
The TCP transport can also authenticate with a short-lived IAM token instead of a password (`auth`:
`aws-iam` for ElastiCache and MemoryDB, `gcp-iam` for Memorystore; with `host`, `port`, `tls` and
`cluster`, and exclusive with a URL secret). The token is the password, supplied by a node-redis
credentials provider asked on every (re)connect (AWS, re-signed within its 15 minutes) or pushed on the live
connection (GCP); the connection is recycled before the servers' 12 h cap (default 11 h). `cluster` uses the
node-redis cluster client, which needs the key of each command: every command `kv.ts` sends has exactly one key
(`GET`, `SET`, `DEL`, and `EVAL ... 1 key`), pinned by a unit test so a later multi-key command cannot cause
`CROSSSLOT`. With no `signToken` injected the AWS token is signed by `@moriyoshi/errtraq-aws-signing`
(`signElastiCacheAuthToken`, `signMemoryDbAuthToken`) from the function's environment credentials, as the RDS IAM
runtime does. The created ElastiCache and MemoryDB selections take `roleUsers` (an IAM-authenticated cache user per role with a
command ACL limited to the listed capabilities); validation checks them against the requirement rows of each role that
has a function of its own (`InfraDescriptor.roleCapabilities` against `accessRequirements`, durable rows against the
`durableKv` slot when the stack has one), so a capability the role needs but was not given fails at validation instead
of with `NOPERM` at runtime (`write` implies `read`: the write ACL includes `+get`). The `elasticacheKv` selection (`kv-redis/elasticache/stack`, KV slice 2) exists in two forms: created by
the stack in the operator's VPC (module `infra/modules/aws/elasticache`: an ElastiCache Serverless Valkey cache, a
security group that admits port 6379 from the function security groups only, an IAM-authenticated user with a
`-@all` plus listed commands ACL, the required disabled `default` user, and one `elasticache:Connect` policy on the
cache and user ARNs for read, write and delete; the endpoint, cache name and user reach the functions as env
bindings, read at runtime through `endpointFrom: "bindings"`), or over an existing endpoint
(`infra/modules/aws/elasticache-iam-access`, the policy only). Both are `node` runtime and declare `requires: ["vpc"]`:
validation requires the Lambda platform's `vpcSubnetIds` and `vpcSecurityGroupIds` (variables, literals or, since KV
slice 3, `output()` references to the cache module). Every function joins the VPC by default (`vpcAttach: "all"`);
`vpcAttach: "required"` attaches only the functions that hold the KV (`DeploymentFunction.requiredFeatures`), so the
notifier keeps internet egress (unless a VPC-only durable KV and `alerts.lastTriggered: "always"` give it the last-fired
write, see Alerts). That is opt-in because the platform cannot tell whether another backend (a SQL
database, a Redis or NATS URL) is reachable only inside the VPC, and a function left outside would lose it silently. `vpc: { created: {} }` makes
the cache module call `infra/modules/aws/private-network` (two private subnets, S3 and DynamoDB gateway endpoints, SQS
and Secrets Manager interface endpoints, an ingress-free function security group). No NAT gateway exists unless
`nat: true`: functions in the VPC lose internet egress (OIDC JWKS, external hosts), while the notifier, which holds no
volatile KV and, by default, no VPC-only durable KV (`alerts.lastTriggered: "when-reachable"`), stays outside and keeps it. The `memorydbKv` selection (`kv-redis/memorydb/stack`, KV slice 7) is the durable
sibling: the same shapes (created in the operator's VPC or in a `vpc: { created: {} }` network, or over an existing
cluster), the same `requires: ["vpc"]`, token scope `memorydb` with no `ResourceType`, and the same command-limited
ACL, through `infra/modules/aws/memorydb` (an `aws_memorydb_cluster` with TLS, a subnet group, an ACL listing the one
IAM user, and `memorydb:Connect` on the cluster and user ARNs) and the policy-only `memorydb-iam-access`. MemoryDB
acknowledges writes after a Multi-AZ transaction log, so unlike ElastiCache Serverless it keeps data; it bills per
node-hour (tens of USD a month for one shard with one replica). Its `kvPersistence` is `persistent` (ElastiCache and
Memorystore declare `volatile`), which is what the durable group checks. Their read, write and delete capabilities
reference one shared IAM connect-policy output; capability grants remain distinct for validation and the user's ACL
enforces the commands. The `memorystoreKv` selection (`kv-redis/memorystore/stack`, KV
slice 4) is the GCP counterpart, `gcp-iam` auth on Cloud Run only (it requires `ambient-credentials`, so Lambda,
Workers and standalone are rejected). Created by the stack on the operator's network (module
`infra/modules/google/memorystore`: a Private Service Connect service connection policy, omitted when the operator has
one, and a cluster-mode Memorystore for Valkey instance with `IAM_AUTH`, `SERVER_AUTHENTICATION` and one
automatically created private endpoint), it delivers the discovery endpoint and the instance's server CA (a public PEM,
a module output) to the functions as the env bindings `ERRTRAQ_KV_REDIS_HOST`, `_PORT` and `_CA`, read through
`endpointFrom: "bindings"` and `tls: { caFrom: "bindings" }`; every service holding the KV is bound to one
instance-conditioned `roles/memorystore.dbConnectionUser`, and IAM is the only gate (no per-role ACL). Over an existing
instance (`memorystore-iam-access`, the grant only) the CA is `caPem` or `caPath` in the config. Cloud Run reaches the
private endpoint through Direct VPC egress on the operator's network (`cloudRun({ vpc: { network, subnetwork } })`,
which applies to every service by default, `vpcAttach: "all"`); with the default `private-ranges-only` egress public
traffic leaves directly, and Errtraq creates no Cloud NAT unless asked (needed only with `all-traffic`). Like the AWS
selections it declares `requires: ["vpc"]` (Cloud Run `provides` it, and validation requires the platform's `vpc`, which
may be literals, variables or, since KV slice 5, `output("kv", "network")` and `output("kv", "subnetwork")`).
`vpcAttach: "required"` attaches only the services that hold the KV (`requiredFeatures`), so the notifier keeps internet
egress (except with `alerts.lastTriggered: "always"` and this KV as the durable KV); `cloud-run-app` takes a per-service `vpc` flag. `vpc: { created: {} }` makes the instance module call
`infra/modules/google/private-network` (a custom-mode VPC and one subnetwork with Private Google Access, no firewall
rule); no Cloud NAT exists unless `nat: true`, and a service with `all-traffic` egress then has no internet.

`kv-nats` speaks a NATS JetStream KV-shaped bucket (stream `KV_<bucket>`, subjects `$KV.<bucket>.>`, one message per
subject), runtime `node`, an existing server of NATS 2.11 or later (per-message TTL), no Terraform module. Keys are
encoded to one subject token (`=XX` for every byte outside `[A-Za-z0-9_-]`). `put` publishes with `Nats-TTL` (whole
seconds, minimum 1, a garbage-collection backstop) and the exact expiry in an `Errtraq-Expires-At` header that reads
honour; `increment` is a compare-and-set loop on the key's stream sequence
(`Nats-Expected-Last-Subject-Sequence`, 0 to create) with jittered backoff and a bounded attempt count and time. It
needs a long-lived process unless the operator sets `reachableFromFunctions` (Lambda, Cloud Run; a credential is then
required by the IAM-authorized platforms); Workers is rejected. `pnpm test:nats-kv` runs the contract against a server.

On Cloudflare the KV port is the D1-backed `kv-d1` adapter (runtime `workers`), not Workers KV, whose
eventual consistency and one-write-per-key-per-second limit cannot give an atomic `increment`. It
keeps one `errtraq_kv` table in a database of its own (`ERRTRAQ_KV_D1`, a whole-database binding;
`infra/modules/cloudflare/d1` with `purpose = "kv"`). `increment` is a single guarded UPSERT with
`RETURNING`: a row past its logical expiry restarts at `by` with the new TTL, a live row keeps its
TTL, and a stored value that is not a safe-integer decimal or would overflow skips the update and
raises `InvalidCounterError`. `get`, `put` and `delete` honour logical expiry; each write removes at
most 16 expired rows through a partial index on the expiry, and `sweepExpired(limit)` removes up to
`limit` more (the Workers `bundle-cleanup` cron tick, every 15 minutes, calls it with 500, so expired rows
go even when nothing writes; the hourly `retention` job does not carry the KV sweep). `create` never migrates: `kv.migrate()`
creates the versioned schema and is for the Workers platform's bootstrap role to call (M6g).

There is no scheduler port. On serverless platforms cron is declared in infrastructure and the
platform delivers ticks, so core exports a static job table (`CronJob { name; schedule }`) and a
`CronHandler (name, firedAt)`; the platform adapter turns the table into triggers (EventBridge,
CF Cron Triggers, Cloud Scheduler) or an in-process timer on the standalone platform.

## Core pipeline (L2/L3)

1. **Ingest app** — `POST /api/:projectId/envelope/` and legacy `/store/`; DSN key auth
   (`X-Sentry-Auth` / `sentry_key` query), CORS, rate limit via KV, size limits,
   gzip/deflate/br decoding; write raw envelope to BlobStore; enqueue `{projectId, blobKey, receivedAt}`; return `{id}`.
2. **Consumer** — parse envelope items; drop unsupported item types; normalize event;
   symbolicate JS frames (debug-ID lookup → artifact bundle in BlobStore → `@jridgewell/trace-mapping`);
   compute grouping hash (client `fingerprint` → exception type + in-app frames → message fallback);
   in direct mode call atomic `store.recordEvent(occurrence, event)` (a redelivered event returns `inserted: false` and is dropped). Grouped mode hands normalized records to the issue-keyed stage below. With an `alerts` stack section the role that learns a transition evaluates the project's alert rules inline (see [Alerts](#alerts-m7a)).
3. **API app** — Sentry-compatible subset under `/api/0/`: what sentry-cli needs (auth token
   check, chunk-upload, artifact bundle assemble, releases CRUD/finalize/deploys) plus
   issue/event list/get/update for a later UI. It also answers Grafana's official Sentry data source
   (GF-a to GF-d, [GRAFANA_PLAN](.agents-docs/LTM/grafana.md#historical-sources)): the organization issue list (Sentry's `limit=10000` served as
   100, zone-less times read as UTC), a Discover-style events table (`/organizations/{org}/events/`: one project,
   fixed columns and tags, the events filter grammar) and `events-stats` as `count()` per issue from the per-issue
   hourly counters, or project-wide from a 16-way sharded project counter written in the same atomic operation
   (`IssueStatsRepo.projectSeries`; reads sum the shards, `projectStatsShard(issueId)` picks the shard; it counts from
   the version that introduced it). What it cannot answer exactly (aggregates, other y-axes) is refused with a
   `detail` the panel shows. Errtraq's own Grafana data source (`packages/grafana-datasource`, plugin id
   `moriyoshi-errtraq-datasource`, [GRAFANA_PLUGIN_PLAN](.agents-docs/LTM/grafana.md#historical-sources)) calls those same routes from a Go backend
   (grafana-plugin-sdk-go) and can forward the signed-in Grafana user's token (`oauthPassThru`): a present user's
   token is used alone, the data source's API token only when no user is behind the request. The API needs nothing
   new for it: the user's provider is an ordinary `issuers` entry.
4. **Cron** — archival, retention of raw envelopes, release-artifact GC.

Normalization promotes top-level `server_name` and browser, OS and runtime context names into
the corresponding allow-listed event tags, so the event API and facet counters share their values.
Only newly recorded events gain these derived tags; existing events and counters are not backfilled.

### Release and sourcemap upload (M5a)

The API app serves what `sentry-cli releases new|finalize|list`, `deploys new` and
`sourcemaps upload` (debug-ID artifact bundles only) call, all behind the existing JWT
middleware. These routes, with the artifact bundle listing, bundle deletion and `GET /api/0/`, form the release
surface: a write there needs `release:write` (implied by `event:write`, so existing tokens keep uploading) and a read
`event:read` or `release:write`, so a CI token carrying `release:write` alone reaches nothing else
([RELEASE_UPLOAD_PLAN](.agents-docs/LTM/release-uploads.md#historical-sources)):

- `DELETE /api/0/projects/{org}/{project}/files/artifact-bundles/?bundleId=<checksum>` (Sentry's route): removes an
  active bundle's row and debug-ID markers, then its bundle and manifest files; 204 also when no such bundle exists, 409
  while it is pending. Replacing a bundle whose debug IDs overlap is a delete, then an upload (no atomic swap).
- `GET|POST /api/0/organizations/{org}/chunk-upload/`: the GET returns `url`, `chunkSize`,
  `chunksPerRequest`, `maxRequestSize`, `maxFileSize`, `concurrency`, `hashAlgorithm: sha1`,
  `compression: [gzip]`, `accept: [artifact_bundles]`. The POST takes multipart parts `file` or
  `file_gzip` whose filename is the SHA-1 of the (decompressed) chunk; every chunk is verified,
  gzip inflation is bounded by `chunkSize`, and the body by `maxRequestSize`. Defaults are 1 MiB
  chunks, 3 per request and a 32 MiB bundle: a Lambda function URL accepts about 4.5 MiB of raw
  request body, and one bundle is held in memory once while it is assembled.
- `POST /api/0/organizations/{org}/artifactbundle/assemble/`: `{checksum, chunks, projects,
  version?, dist?}` returns `{state, missingChunks, detail?}`. Assembly is synchronous inside the
  request (it reads at most `maxFileSize` bytes, inflates only `manifest.json`, and issues one
  store call per 100 debug IDs), so only `not_found` (with the missing chunks), `ok` and `error`
  are returned. It is idempotent and resumable: the bundle id is the checksum, a retry adopts the
  stored pending row (`getBundle`), and a finished assembly answers `ok` without its chunks.
  Concurrent first attempts may each pick a manifest key; `beginBundle` lets one win, the loser
  adopts the stored row and deletes its own manifest blob. A pending row past `pendingExpiresAt`
  (or claimed by cleanup) is cleaned up inline with the existing cleanup protocol and the
  assembly starts over. The release named by the request is created even when the bundle was
  already active. A bundle needs at least one debug ID (`sentry-cli sourcemaps
  inject`); re-uploading the same debug-ID set under another checksum is a no-op, while a partial
  overlap with an active bundle is an `error` (ownership is exclusive per project). `dist` is
  accepted and not stored.
- Releases (organization and project routes): create (201, or 208 when it exists), get, list, PUT
  with `dateReleased` to finalize (first finalize wins), deploys create/list. Releases are stored
  per project; organization routes fan out over the named projects (`ProjectRepo.listByOrg`;
  DynamoDB serves it from the sparse `project-org` GSI, one Query per page) and list only after
  reading every release, refusing past 1000 instead of truncating. Commits, refs and archiving
  are refused with 400; legacy release-file, release-bundle assemble and DIF endpoints answer
  400 with a pointer to the debug-ID flow. Deploys are kept as one JSON blob per release
  (`TODO(M5)`: move to `ReleaseRepo` if concurrent deploys matter).
- Blob layout, all under `artifacts/` (already granted to every role that holds blob access):
  `chunks/<orgId>/<sha1>` (organization-scoped, deleted after assembly or a deterministic
  failure, S3 lifecycle rule `abandoned-artifact-chunks` after 7 days),
  `bundles/<projectId>/<checksum>`, `manifests/<projectId>/<checksum>/<pendingExpiresAt>`
  (the expiry moves on with every new attempt, so a key is not reused for a new bundle row),
  `deploys/<projectId>/<releaseId>.json`. Pending-bundle cleanup deletes the bundle and manifest
  blobs. The API role already held store read/write/metadata-delete and blob
  read/write/delete, so no grant changed.

### JavaScript symbolication and bundle cleanup (M5b)

The consumer symbolicates before it normalizes, so grouping sees the original frames:

- **Order.** parse payload, normalize it as sent for the suppression and (direct mode) duplicate
  checks, then symbolicate in place, re-normalize (culprit, fingerprint, issue ID) and record. A
  redelivered or suppressed event therefore never loads a bundle; neither check reads frames, so
  grouping is unaffected. A stack whose map was missing at processing time is grouped by its
  minified frames and is never re-symbolicated (events are immutable once stored). Events with no
  matching `debug_meta` image are untouched, so fingerprints of events that never had a map do not
  change. **Issue IDs change when a project starts uploading maps**: events before and after the
  first upload land in different issues, and old events are not re-symbolicated (upload maps before
  shipping the release).
- **Stable grouping across attempts.** Only permanent outcomes fall back to raw frames (no bundle
  owns the debug ID, unreadable or oversized bundle or map). A transient store or blob failure
  always rejects the delivery so it is retried until the queue's DLQ policy takes over; it is never
  recorded as a fallback, because a fallback on a late attempt would give one event a second issue
  ID. A map activated between attempts can still change the grouping of a redelivered event
  (attempt 1 recorded it raw, attempt 2 sees the map). That is safe because every record path is
  idempotent on `(projectId, eventId)` independent of the issue it arrives under: direct mode
  checks `events.get` before symbolicating and `recordEvent` skips a stored event ID; in grouped
  mode the consumer holds no event read, so the same event may be sent to the record queue under
  two issue groups, and the store's `recordEvent`/`recordEvents` find the stored event (the
  event row is keyed by project and event ID only and is written in the same transaction as the
  issue update), return `inserted: false` with the issue that owns it, and mutate nothing (no
  second issue, no count). The `ActiveStore` contract suite pins this cross-issue duplicate
  behaviour.
- **Lookup.** `debug_meta.images` entries of type `sourcemap` (`debug_id`, `code_file`) are matched to
  frames by `abs_path` (else `filename`) with query and fragment ignored. Each debug ID resolves
  through `ReleaseRepo.findBundleByDebugId(projectId, debugId)` (active owner in that project only,
  so another project's bundle is never used), the bundle blob is read once, and only
  `manifest.json` plus the one source map are inflated: the `source_map` entry whose `debug-id`
  header matches, else the one named by the matching `minified_source` entry's `sourcemap` header.
- **Rewrite** (`@jridgewell/trace-mapping`, `originalPositionFor`; `colno` is 1-based in events and
  0-based in maps): `abs_path`, `filename` (bundler prefixes such as `webpack://app/` removed),
  `lineno`, `colno`, `context_line`/`pre_context`/`post_context` from `sourcesContent` (5 lines
  each side, lines cut at 400 characters; stale minified context is removed when the map has no
  content), `function` from the map name at the caller frame's call site (a token names the
  identifier called, which is the next frame's function), `in_app: false` for `node_modules`
  sources, and the stale `module` is dropped. The minified location is kept as `data.minified`
  next to `data.symbolicated: true` and `data.sourcemap` (the debug ID).
- **Failure never rejects the event.** Missing bundle or map is `js_no_source`, an unreadable or
  oversized map or bundle is `js_invalid_source`, per-event caps are `js_symbolication_limit`
  (all appended to `event.errors`, at most 10), and the raw frames are kept. Infrastructure
  failures (store or blob I/O) retry the delivery (see stable grouping above).
- **Bounds.** Per event: 8 distinct debug IDs and 250 frames. Per bundle: 32 MiB, source map 16 MiB
  and manifest 8 MiB inflated. Context lines added to one event: 128 K characters, after which later frames get none
  (`js_symbolication_limit`). Per invocation (one `handle` call): parsed maps and negative
  results are cached by (project, debug ID), at most 8 maps and 64 MiB by weight (inflated map and
  `sourcesContent` counted at UTF-16 size, evicting oldest first; a heavier map serves its event
  and is dropped), sized for 512 MB functions that also hold one bundle (32 MiB) while parsing.
  Debug IDs in events are public (public DSN), so anyone can make the consumer fetch the bundles of
  a project that has uploaded them; the per-event caps, the per-invocation cache bound and the
  bundle and map size limits are the mitigation, not authentication. A bundle is read by ranges, not
  whole: the object's tail (64 KiB, holding the end record and usually the central directory;
  ZIP64 is followed), a second read when the directory is larger, then one read each for the
  manifest and the source map. A bundle under 64 KiB is one read. The port's byte range is part
  of the contract on every adapter, so there is no whole-object fallback; an adapter that
  ignored the range would answer with more bytes than asked and the read is refused. The
  overflowed payload blob stores the rewritten payload.
- **Grants.** The `release-read` store capability (DynamoDB: `GetItem` on `DEBUG|*` and `BUNDLE|*`
  only) is derived for the grouped consumer; the direct consumer already holds `read`. The
  consumer already holds blob `read`.

`bundle-cleanup` is a cron job (`*/15 * * * *`, role `cron`, scheduled on every function-compute
platform; standalone drives it from an in-process timer and on start). Per run it walks
`ProjectRepo.list`, lists each project's expired pending bundles and runs the existing claim /
clear markers / delete blobs / finish protocol on at most 25 bundles (10 per project), logging
failures per bundle; remaining work waits for a later tick. With more projects than the per-run
limit (1000), the project position persists as one small blob (`cron/bundle-cleanup-cursor`, so the run resumes where
the last one stopped); the per-project cap keeps a busy project from taking the budget.
The cron role's access is derived from what the adapters declare, per task. `bundle-cleanup` needs the project and
pending-bundle listing, the claim and marker transitions, and the bundle row removal: a store that declares the
`bundle-cleanup` capability (DynamoDB: queries on the `entity-list` and `issue-id` index ARNs, reads under `BUNDLE|*`,
`DEBUG|*` and `PROJECT|*`, `PutItem` and `DeleteItem` under `BUNDLE|*` and `DEBUG|*` only) grants exactly that, and
the generic rows then follow the other jobs: store `read` for the retention sweep (without an archive), store `write`
only with the erasure worker, and no `metadata-delete`. Any other store (SQL, Firestore, an existing DynamoDB table
until its policy set names `bundle-cleanup`) keeps the generic `read`, `write` and `metadata-delete`. Blob: primary
`read` and `list` on `envelopes/` (staged-envelope recovery) and `delete` on `artifacts/` and `payloads/`, and the
cursor under a `cron` purpose (`cron/`, `read`, `write`, `delete`) on S3 and GCS, so cron holds no primary blob
`write` there; where the adapter declares no such purpose (R2, Kubernetes, an existing bucket) the cursor shares the
primary purpose and cron keeps the primary `write`. Abandoned `artifacts/chunks/`
expire through the S3 lifecycle rule; blob-fs has none, so it exposes `expireOlderThan(prefix,
cutoff)` (file modification time; at most 2000 keys examined per call, resuming after the
previous call's last key and wrapping at the end, so fresh keys never starve old ones) and the cleanup job removes chunks older
than 7 days on stores that provide it.

Stack-level `rateRejection` describes optional per-issue and new-issue fixed-window limits and
an `onKvFailure` policy. Both limits are disabled by default; an explicit enabled limit is
active when configured. The consumer checks per-issue limits after suppression in both modes,
and checks the new-issue cap in direct mode; the grouped record handler checks the cap. Rejected
events are acknowledged without recording or forwarding. `onKvFailure` defaults to `allow`.
The consumer receives KV read and write access when its checks need it; the grouped record
role receives it for the new-issue cap. In grouped mode the consumer has no store grants except a
read-only `project-read` capability, derived only when `issueRateLimit` is enabled, so it can
resolve per-project overrides: on DynamoDB it is `GetItem` on the table alone, conditioned on
`dynamodb:LeadingKeys` matching `PROJECT|*` (project records only, no indexes, no writes); SQL
stores have one database role for every function, so there it equals the single connect grant and
the restriction is in code, where the platform hands the consumer only a `projects.get` reader. Issue list and detail responses include `approximateDropped` for the current fixed window when
limits are enabled; its bounds and `receivedAt` basis make delayed-event attribution explicit.
A KV read failure omits the field without failing the request.

Per-project overrides: `Project.rateLimits` (`issueEvents`, `newIssues`; counts only, the windows
stay stack-wide) can only tighten the stack. The effective limit is the lower of the stack's and the
project's value for a limit the stack enables; a project value for a disabled limit is rejected on
write and ignored on read, and an invalid or higher stored value is clamped to the stack's. The
operator sets them with `errtraq project rate-limits` and the `errtraq bootstrap` options. The
consumer and record handler read each project at most once per delivery batch, and not at all when
`rateRejection` is disabled. The grouped consumer reads projects through the `project-read` grant above, so the
per-issue override works in both modes; the new-issue cap override is enforced by the record
handler in both modes.

Cost and accuracy: charging is exact under retries and redelivery. The KV has no put-if-absent, so
an `increment` that returns 1 on a marker key (`rate:charged:<kind>:...`, per event for the issue
limit and dropped counter, per issue and window for the new-issue cap) is the atomic first-attempt
signal. Only a first attempt charges the counter; it then stores its decision under
`rate:outcome:<kind>:...`, and retries reuse it. If charging fails the marker is deleted so a retry
charges again. Cost per decision is therefore one marker increment, one counter increment per
(project, issue, window) group and one outcome write per event, plus a dropped marker per rejected
event and one dropped counter per group; the DynamoDB KV adapter also reads on each increment.
A crash between the counter and the outcome admits the retried event once uncharged, concurrent
attempts that find no outcome yet are admitted uncharged, and a crash can still lose a dropped
increment. A delayed event counts in its `receivedAt` window.

### Issue-keyed record stage (M3, partially implemented)

`recordMode` is a stack-level setting: `direct` retains the current consumer write path;
`grouped` adds a `record` topic, produced by the normalizing consumer and consumed by a new
`record` role. The separate role permits independent scaling, grants and timeouts; it can share
a physical function through the normal split configuration. Lambda stacks using SQS default to grouped; standalone stacks default to direct. Validation
rejects grouped mode unless the record queue declares grouped
delivery, the record role is deployed, the active store supports the operation, and all record
bindings, policies, triggers and limits are available. It never silently falls back to direct.

```ts
// Simplified sketch; packages/core/src/ports.ts defines the full contracts.
interface Message { key: string; body: unknown; groupKey?: string }
type QueueGrouping = "none" | "per-key-serial";
interface RecordInput { occurrence: Occurrence; event: StoredEvent }
interface RecordResult { inserted: boolean; issue: Issue; isNew: boolean; isRegression: boolean }
interface ActiveStore {
  capabilities: { /* existing fields */ recordEvents: boolean };
  recordEvent(occurrence: Occurrence, event: StoredEvent): Promise<RecordResult>;
  recordEvents(group: readonly RecordInput[]): Promise<readonly RecordResult[]>;
}
```

In grouped mode each message contains a versioned `RecordInput`, including `payloadBlobKey` when
present; `key` is the event ID and `groupKey` is the deterministic issue ID, already hashed from
project ID and fingerprint. The consumer writes overflow payloads before publishing. It checks
the entire serialized message against the adapter limit, including envelope overhead: the 200,000
byte raw-payload threshold alone does not bound normalized metadata or JSON expansion. If needed,
it writes the complete normalized record to a uniquely keyed durable blob and queues a bounded
claim check. Publish failures retry the original envelope; it is deleted and acknowledged only
after every record has been accepted. Earlier accepted records can be resent, so both publishing
and recording are idempotent. A producer cannot delete data merely because it sent the reference:
claim checks expire through a bucket lifecycle rule (default 30 days, validated above SQS's 14-day
maximum retention), and a message redriven after expiry fails as poison back into the DLQ.
Overflow payloads are deleted after their events by retention (event first, blob second), with a
lifecycle rule sweeping orphans after the longest project retention plus a margin.

`per-key-serial` means an adapter delivers accepted messages in queue acceptance order within a
key and does not intentionally dispatch a second live batch for that key until the first is
settled or its visibility lease expires. Different keys may proceed concurrently, and a batch
may contain several keys. This is **at-least-once**, not a lock: an expired visibility lease,
crash, redelivery, overlapping producers or manual redrive can cause concurrent work and retries.
A producer cannot infer an order across independent senders before the queue accepts their sends;
received timestamps, in particular, need not be in queue order. Database conditional writes,
per-event deduplication and transaction retries remain required. Tests cover lease expiry and
redelivery as well as serial batches while the lease is valid.

SQS uses a distinct FIFO physical queue and FIFO DLQ for `record` even in shared mode. Its
`MessageGroupId` is the issue ID and `MessageDeduplicationId` is the event ID, with per-message-
group deduplication scope; the five-minute filter is an optimization, never the idempotency
boundary. FIFO producer batching must handle partial send success without assuming failed entries
were enqueued before later accepted entries; the guaranteed order is the order SQS accepts.
Lambda uses a separate event source mapping, `ReportBatchItemFailures`, batch size at most 10 in
this design, and serial processing within a group. The memory queue implements the same contract;
queues without grouping may use direct mode, but grouped mode fails validation.

The record handler partitions a received batch by group, validates each ordered group, and invokes
`recordEvents` on a bounded same-issue group. Split an oversized multi-record group into ordered,
contiguous transactions before writing; a single record that cannot fit is a poison record. A successful group transaction atomically commits
all its new events and its one issue update; it returns one result per input in order, including
no-op duplicates. If a poison record can be identified before the transaction, process only the
valid prefix, then return that record **and all later unprocessed FIFO records** as failures.
A transaction failure fails the whole attempted group; no later same-group record is acknowledged.
The poison record retries and eventually moves to its FIFO DLQ after `maxReceiveCount`; only then
can later records progress. Its removal creates an intentional gap in recorded order; redrive may
place it after later records, and operators must inspect and redrive it. If a failure cannot be
attributed to one record, fail the entire affected group rather than guessing. Lambda's FIFO
guidance requires returning all failed and unprocessed records after the first failure in the
invocation; mixed groups must follow that conservative rule too. [AWS partial-batch guidance](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html).

The store rejects an oversized request before any commit with `RecordGroupTooLarge`; the handler
halves that group recursively, in order, after applying the new-issue cap once. If any part fails,
the handler retries the whole attempted prefix and the remaining group. Already committed parts
are safe to repeat because event insertion is idempotent. Firestore measures the UTF-8 JSON commit
body including transaction token, paths, masks and transforms; DynamoDB estimates the aggregate
item sizes with a 128 KiB reserve under its [4 MiB transaction item limit](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).

`recordEvents` accepts 1..10 inputs for the initial portable contract, all with the same project,
issue and fingerprint, matching occurrence/event identity and receivedAt. Reject invalid inputs
and an oversized transaction before any mutation. The whole group of new records commits or none
does; duplicates within the batch and records already committed are no-ops. Per-input results
are in input order: only the first occurrence of a newly committed ID is inserted; `isNew` and
`isRegression` belong to the first newly inserted event causing those transitions in input order.
The returned issue is the committed post-group issue (or the actual stored issue for a duplicate
belonging to another issue); a subsequent concurrent update can make a post-commit read newer.
A duplicate-only group performs no issue mutation. Consumers may retry ambiguous commits and must
not emit duplicate side effects. A reliable notification outbox is future work (M8, D4), so notifications
are at least once from the trigger the evaluating role observed and must not be advertised as exactly-once
(see [Alerts](#alerts-m7a)). Every store declares the `recordEvents` capability and
provides the method; adapters that declare it unsupported reject the method and grouped-stack
validation rejects them. SQLite, Postgres, the memory fake and DynamoDB support the shared
contract; the detailed transaction design is in
[the DynamoDB design](.agents-docs/LTM/dynamodb-store-design.md#historical-sources).

This reduces contention in the ordinary lease-valid path, not as an absolute correctness guarantee.
Switching modes or remapping queues requires pausing producers, draining both old queues and in-flight
work, and resuming only one mode; mixed old and new consumers or an operator writing directly can
otherwise contend. See [the implementation plan](.agents-docs/LTM/issue-keyed-grouped-recording.md#historical-sources) for the
staged rollout, cost assumptions and unconfirmed AWS/emulator behavior.

### Alerts (M7a)

M7a is the shared model of alerts; delivery (the notifier and the channel senders) is M7b, the rules API and
UI M7c, and the function-platform wiring M7d. A stack with an `alerts` section is **rejected** on a platform
that cannot run the notifier (`PlatformManifest.supportsAlerts` absent), so no notification is produced that
nothing delivers. The standalone platform (M7b) and the function platforms, AWS Lambda, Cloud Run and
Cloudflare Workers (M7d), set it.

- **Rules** are `Project.alertRules?: AlertRule[]` (like `rateLimits`, plain project data in every store; no new
  repository method), with `alertRulesVersion?: number` for the optimistic-concurrency check the rules API
  (M7c) checks. `ProjectRepo.put` is last write wins unless given `{ expectedVersion }`, a conditional put that compares
  the stored `alertRulesVersion` (absent reads as 0) and rejects with `VersionConflictError` writing nothing. A rule is
  `{ id, name, enabled, trigger, frequency?, filters, channels, throttleSec }`. Triggers: `new-issue`,
  `regression`, `resolved` (the API's one status-change hook, `updateStatus`) and `frequency` (`events` in
  `windowSec`). Filters, all-of: `levels`, `environments`, `releases`, `tags`, `minIssueAgeSec` (a `resolved`
  rule has no event: only `levels` and `minIssueAgeSec`). Limits (`ALERT_LIMITS`, enforced by
  `validateAlertRules`, which every writer must call): 20 rules, 16 KiB serialized, 8 channels per rule,
  throttle 60 s to 30 days, frequency window 60 s to 24 h. The rules API checks channel names only for the rule
  being written (the limits cover the whole list), so a rule left naming a channel the stack dropped does not block
  writes to the others: `GET` still lists it with that name, it can be edited or deleted, and the notifier logs
  "Alert channel is not defined in the stack" and acknowledges that channel while delivering to the rest.
- **Channels are operator-defined in the stack** (`alerts.channels: { <name>: { type: webhook | slack | discord
  | teams, urlRef, signingSecretRef? } }`). The references are `SecretSource` identifiers, never URLs (a URL is
  rejected) and never Terraform values. Rules name channels; an API or UI user can never make the server fetch
  an arbitrary URL.
- **Evaluation runs inline at record time** (`evaluateAlerts`, `AlertEmitter`): in the direct consumer after
  `recordEvent`, in the record handler after `recordEvents` (the grouped consumer never learns `isNew`), and in
  the API on a change to `resolved`. A redelivered event (`inserted: false`) fires nothing and costs no KV
  operation; a project without enabled rules costs none either. A matching rule takes the throttle marker
  `alert:sent:<ruleId>:<issueId>` (`KV.increment` with `ttlSec = throttleSec`; only the call that returns 1
  passes). A frequency rule first increments `alert:freq:<ruleId>:<issueId>:<windowStart>` (TTL = window) and
  proceeds only on the call that returns exactly `frequency.events`, the one atomic first crossing per window
  under concurrent increments. Each fired rule publishes one message on `notifications` keyed
  `alert/<ruleId>/<issueId>/<trigger>/<eventId or firedAt>` (the receiver's dedupe handle). A failed publish or
  KV failure deletes the markers this call took and rethrows; the emitting roles log and acknowledge (a retry
  would find the event stored and fire nothing, and failing it would block ingestion on a notification outage).
- **Guarantee.** Notifications are **at least once from the trigger the evaluating role observed**. A crash or
  a failed publish after the store commit and before the publish loses that alert; closing that window needs a
  transactional outbox inside `recordEvent` in every store (D4, M8). A duplicate is possible (a crash after the
  publish, redelivery of the notification).
- **Ignored issues.** A `frequency` or `regression` rule neither fires nor counts for an issue whose status is
  `ignored` at evaluation time (Sentry skips archived issues too); `new-issue` and `resolved` are unaffected.
- **Delivery (M7b).** `NotifierService` (`packages/core/src/notifier.ts`) consumes `notifications`: it loads the
  project, rule, issue and (when the message has one) event, and acknowledges silently (debug log) when the
  rule was deleted or disabled or the issue is gone. It renders one body per channel of the rule and sends it
  through `sendAlert` (`packages/core/src/alert-channels.ts`, fetch and WebCrypto only, so it bundles for
  Workers). Payloads: `webhook` is shaped after Sentry's issue-alert webhook (`action: "triggered"`,
  `data.event`, `data.triggered_rule`, `data.issue_alert`, plus an `errtraq` block), signed with
  `Sentry-Hook-Signature` (hex HMAC-SHA256 over the raw body) when `signingSecretRef` is set, and carrying
  `Sentry-Hook-Resource: event_alert` and `X-Errtraq-Delivery: <message key>`; `slack` is `{"text"}` with
  `& < >` escaped; `discord` is `{"content"}` of at most 2000 characters with `allowed_mentions` empty;
  `teams` is a Workflows-webhook `message` with an Adaptive Card, under 28 KB. **URL policy** (checked on every
  send, after the secret is read): https only, no credentials, no IP literal (the WHATWG parser has already
  normalised decimal, octal and hex spellings), no `localhost`, metadata, `.internal`, `.local` or single-label
  host; `redirect: "manual"` and a 3xx is a permanent failure; 5 s timeout; 64 KiB request body; the response
  body is cancelled unread. Plain http and loopback exist only behind a test-only sender option
  (`allowInsecureLoopback`) that no stack schema exposes; standalone sets it from the environment variable
  `ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS=1`, and only when started by `errtraq dev` (`prepare({ dev: true })`); elsewhere
  the variable is ignored with a warning. Only the alerts end-to-end script sets it. **Classification:**
  2xx acknowledges; 429 retries with `Retry-After` (seconds or date, clamped to 1..900 s, ignored when the
  queue cannot delay); 5xx, timeout and network errors retry by the queue policy (the DLQ holds the exhausted);
  a 3xx, any other 4xx and a policy refusal acknowledge and log; an unreadable secret retries. A rule with
  several channels retries the whole message when one channel must be retried, so channels that already
  accepted it see a duplicate with the same delivery key. Logs carry rule, project and channel name and the
  failure class, never a URL, a secret or a response body. Secrets are read per send through `SecretSource`,
  cached for one invocation. After a 2xx the notifier records the rule's last-fired time (`alert:last:<ruleId>` in the
  durable KV group, the notification's `firedAt`, TTL 90 days renewed by every delivery, so a redelivery writes the same
  value); it is best effort: a KV failure is logged and neither fails nor retries the delivery. Without a durable KV
  grant (see Topology) nothing is recorded. Standalone passes one `AlertEmitter` into the consumer (direct mode), the record
  handler (grouped mode) and `createApiApp`, and runs the notifier in its single process (a long-lived
  platform's `physicalFunctions` no longer forces the `notifier` role out into its own function).
- **Rules API and UI (M7c).** `GET|POST /api/0/projects/{org}/{project}/rules/`, `GET|PUT|DELETE .../rules/{id}/` and
  `GET .../rules/configuration/` (`packages/http/src/alert-routes.ts`) are a Sentry-shaped subset of the legacy issue
  alert rule endpoints (Sentry removed those on 2026-09-24 and never put them in its public OpenAPI schema; the shape
  is that of the last source revision and its examples, recorded in the file's header). **Scopes:** `alerts:read` for
  GET, `alerts:write` for the writes, on top of `event:read` / `event:write` and implied by neither (D6; the erasure
  precedent). **Mapping:** one condition (`FirstSeenEventCondition` is `new-issue`, `RegressionEventCondition` is
  `regression`, `EventFrequencyCondition` is `frequency` with `value` meaning "more than", so `events = value + 1`, and
  `interval` of 1m to 1d; Errtraq's own `ResolvedIssueCondition` is `resolved`); filters `LevelFilter` (eq, gte, lte),
  `AgeComparisonFilter` (older), `TaggedEventFilter` (eq), the top-level `environment`, and Errtraq's own
  `LevelsFilter`, `EnvironmentsFilter` and `ReleasesFilter` for what Sentry cannot express; one
  `NotifyEventServiceAction` per channel with `service` as the stack channel name; `frequency` in minutes is
  `throttleSec / 60`; `status` `active` / `disabled` is `enabled`; `actionMatch` and `filterMatch` are `all` (a single
  condition also takes `any`). Any other id answers 400 listing the supported ones; unknown channels answer 400 listing
  the defined ones; `configuration/` lists the supported ids and the channel names and types (never a reference).
  Rule ids are minted by the server. Every write runs `validateAlertRules` with the stack's channel names (limits: 20
  rules, 16 KiB, a 64 KiB request body). Without an `alerts` stack section the routes answer 501. **Version protocol:**
  `alertRulesVersion` is the `ETag` of every rules response (`"3"`) and may go back as `If-Match` on a write: a missing
  header makes the write unconditional (as in Sentry), a stale one is 409, and a write bumps the version and returns the new tag. The standard validator keeps
  Sentry's body unmodified, covers the list and an item alike (a write replaces the whole array, so the version belongs
  to the set), and passes through CloudFront's all-viewer origin policy and CORS (`If-Match` allowed, `ETag` exposed).
  The API re-reads the project, compares the tag for the 409 detail, then writes with
  `put(project, { expectedVersion })`, so two writers from the same base cannot both win: the loser gets the same 409.
  The version is plain project data (SQL stores also keep it in the row's `version` column, backfilled by a migration).
  The rule validator
  (`packages/core/src/alert-rules.ts`) has no zod, so the deployed API bundle stays free of it. The UI shows the rules
  under the project settings (`AlertRules`): list, create, edit, an enable toggle and delete, offering the stack's
  channels; filters the form cannot show are carried through unchanged. Every rule in the API's responses carries
  `lastTriggered` (Sentry's name), the ISO time of the last recorded delivery or `null` when none was recorded or the
  stack leaves the durable KV out of the notifier and API (`alerts.lastTriggered`); the UI does not show it yet.
- **Topology.** `notifications` is produced by `consumer` (direct mode), `record` (grouped mode) and `api`, and
  consumed by the new, always-split `notifier` role (egress and the channel secrets are granted to it alone; on a
  function platform validation adds it like `archive`, with a 30 s default timeout). It therefore needs its own
  physical queue on a function platform (a shared queue is rejected). Requirement rows: the producers hold KV
  `read` and `write` (the volatile `alert:sent:` and `alert:freq:` markers); the notifier holds store `read` (project,
  issue, event) and no volatile KV. Its one KV row is the durable group's `write`, for `alert:last:<ruleId>`, and the
  API holds the matching durable `read` for `lastTriggered`; both rows carry the feature `alerts-last-fired`.
  `alerts.lastTriggered` decides what happens where the durable KV is reachable only from a VPC the platform attaches
  selectively (the selection requires `vpc` and `vpcAttach` is `"required"`): `when-reachable` (the default) leaves
  both rows out, so the notifier stays outside the VPC with its internet egress and `lastTriggered` reads `null`, and
  the runtime plan carries `lastFired: false` so the runtime does not fall back to `store.kv`; `always` keeps them,
  the notifier joins the VPC, and `stackWarnings` says its webhooks then need a NAT. On DynamoDB the notifier's write
  is the store's `kv-write`, not the table-wide `write`. The channel secret
  references are read by the notifier's function only (`secretReads`, selection `alerts`). The feature flag is
  derived from `alerts`; `features.notifications` alone is rejected, as is a `notifier` role without `alerts`.
- **Function platforms (M7d).** Each wires the always-split `notifier` role the way `archive` was wired, and adds
  nothing to the stack schema (the `notifier` role joins each platform's role enum and `supportsAlerts` is set;
  `notifierRoleSettings` lets a platform without timeouts, Workers, give the role no setting). The platform
  handlers take the stack's `alerts` section (a `DeployedPlan` field), build one `AlertEmitter` in the evaluating
  roles that hold what it needs (store read, KV, the producer: the direct consumer, the record handler, the API)
  and pass the API the channel names and types only; the notifier role builds `NotifierService` from the store and
  the queue, with a secret source over the platform's secret store. A notifier function without the `alerts`
  section or a secret source refuses to start, and a platform handler that does not host the role keeps retrying a
  `notifications` delivery until the dead-letter policy takes it.
  - **AWS Lambda:** a `notifier` function (30 s default, no function URL, never grouped), the per-topic
    `notifications` SQS queue with its event source mapping and DLQ, and `secretsmanager:GetSecretValue` on the
    channel secret ARNs for that function alone. The API and the record (or direct consumer) function hold the
    produce grant and KV `read`/`write`. The function URL CORS block of the API gains `DELETE`, `if-match` and
    `etag` (the rules API's version protocol). The notifier calls out to the channel hosts: a function attached to
    a VPC (`vpcSubnetIds`) needs a NAT gateway for that egress, which the module does not create. With an ElastiCache or MemoryDB KV only the KV-holding
    functions are attached, so the notifier is unaffected, unless that KV is the durable KV and
    `alerts.lastTriggered` is `"always"` (the notifier then joins the VPC and needs the NAT).
  - **Cloud Run:** a `notifier` service (not public, no HTTP role), a `notifications` Pub/Sub topic with a push
    subscription whose OIDC identity is the one the other consumers use, and `secretAccessor` bindings on the
    channel secrets for that service's account alone. A service on a VPC with `vpcEgress: "all-traffic"` needs
    Cloud NAT. With a Memorystore KV and `vpcAttach: "required"` only the KV-holding services are attached, so the
    notifier is unaffected, unless that KV is the durable KV and `alerts.lastTriggered` is `"always"`. Firestore
    cannot scope a KV write (its IAM is database-wide), so with a Firestore store (and no `durableKv`) the notifier holds the
    database write.
  - **Cloudflare Workers:** a `notifier` Worker (queue consumer for `notifications`, no routes, no CPU setting),
    the `notifications` queue and consumer, and the channel references as Worker secret names: a `secret_text`
    binding the operator sets outside Terraform on that Worker only (the `secret_names` output lists them). Stack validation requires each reference to be a plain secret name
    (letters, digits and underscores, starting with a letter, at most 64 characters, not a reserved binding), so
    `alerts/ops` is rejected at `alerts.channels.<name>.urlRef` instead of failing at generate time.
    Cloudflare has no `record` role, so the direct consumer evaluates.
  - **Issue links:** the public API origin (`ERRTRAQ_PUBLIC_API_URL`) reaches the API and the notifier in all
    three function-platform modules (a module input on Lambda and Cloud Run, a Worker variable on Cloudflare), so
    alerts carry issue links there; without `publicApiUrl` the notifier renders without them. The notifier's
    environment counts it against Lambda's 4 KB.
  - **Test-only receiver.** No stack field, environment variable or handler option reaches the sender's
    `allowInsecureLoopback`; only the standalone platform's `ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS` exists. The
    function-platform emulated runs keep the https policy and divert the channel host from outside the code
    under test: AWS (`packages/platforms/aws-lambda/src/alerts.emulated.test.ts`, in `pnpm test:aws-emulated`)
    replaces the global `fetch` of the test process; Cloud Run (`scripts/gcp-emulated/alerts-e2e.mjs`, in
    `pnpm test:gcp-emulated`) runs the built `shared` and `notifier` services and gives the notifier process a Node
    preload that answers Secret Manager and routes the host; Workers (`scripts/cloudflare-emulated/alerts.test.mjs`,
    in `pnpm test:cloudflare-emulated`) uses Miniflare's `outboundService`.

## Archival job (moving events from the active store to Iceberg)

Constraints it is designed for: bounded invocation time (Lambda 15 min, Workers far less),
at-least-once triggers, no cross-system transaction between the active store and Iceberg,
and stores as different as Postgres and DynamoDB.

**Invariants**

1. An event is deleted from the active store only after the Iceberg snapshot containing it is committed.
2. Each batch is committed to Iceberg at most once (idempotent retry).
3. Only rows that were actually archived are deleted — never a range delete.
4. Time basis is server-side `receivedAt`, not the client `timestamp` (client clocks are arbitrary).

**Shape: planner → per-project worker, both on existing ports**

- A cron job fires the **planner** (hourly/daily; on a function platform this runs on the `archive`
  role, see "Archive role and container image on AWS"). It pages through projects and sends one
  `archive.project {projectId}` message per project on the `Queue` port. Cross-project
  parallelism = queue consumer concurrency, which is also the throttle on active-store load.
- The **worker** handles one project per message, serially, under a lease. It loops over
  batches until nothing older than `cutoff = now − project.retention` remains or ~60% of the
  invocation time budget is used, then re-enqueues the same message as a continuation.

**Per-project state** (one record in `MetaRepo`, every transition a compare-and-set on `version`;
SQL `UPDATE … WHERE version = ?`, DynamoDB `ConditionExpression`):

```ts
interface ArchiveState {
  projectId: string; version: number;
  archivedThrough: Timestamp;                 // monotonic watermark (max receivedAt committed)
  seq: number;                                // batch counter -> batchId = `${projectId}/${seq}`
  batch?: { id: string; state: 'committing' | 'committed'; rowCount: number;
            dayRange: [Day, Day]; maxReceivedAt: Timestamp; overflowKey?: string };
  lease?: { owner: string; until: Timestamp };  // expiry ≈ 2× invocation timeout; CAS doubles as fencing
}
```

**Batch state machine** (a batch = up to N rows / M bytes, e.g. 50k rows or 128 MB)

| Step | Action | If we crash right after |
|---|---|---|
| 1 SCAN | `events.scanOlderThan(project, cutoff, limit)` ordered by (receivedAt, eventId); because finished batches are deleted, the scan always starts at the oldest remaining row — no cursor to persist. Overflow payloads are re-inlined from BlobStore. | Nothing written; retry rescans. |
| 2 COMMIT | CAS `batch = {state:'committing', id, dayRange, maxReceivedAt, rowCount}` (the fence: a stale holder fails here, before it can append), then `archive.append({batchId, dayRange, rows})` — one Iceberg snapshot, rows tagged `archive_batch = batchId`, split by day partition. Catalog 409s (concurrent commits from other projects) are retried inside the adapter. There is no write-ahead object: the rows are in memory and still in the active store. | State `committing`: retry calls `archive.hasBatch(batchId, dayRange)`; if true go to MARK; if false the batch never committed and nothing durable existed, so the worker clears `batch` (CAS) and rescans, rebuilding the batch under the same `batchId`. This is what makes the commit exactly-once. |
| 3 MARK | CAS `batch.state = 'committed'`, `archivedThrough = max(old, maxReceivedAt)`. | Covered by the `hasBatch` probe above. |
| 4 DELETE | The id list comes from the archive itself: `archive.batchEventIds(projectId, batchId, dayRange)` (partition-pruned, filtered on `archive_batch`), never a rescan of the active store; `events.deleteBatch` in store-sized chunks (DynamoDB 25, D1 ≤100 bound params, pg/mysql ~1000); delete overflow blobs (their keys come from a small nonce-keyed manifest named by `batch.overflowKey`, written before the COMMIT CAS). Idempotent. | State `committed`: retry redoes the reads and deletes. Readers see duplicates meanwhile, removed by eventId dedupe. |
| 5 CLEAR | CAS `batch = undefined`, `seq += 1`; delete the overflow manifest. Next batch. | Manifest leaks (keys only) → swept by archive housekeeping (M4h, under the project lease). |

The committed snapshot, rows tagged with `archive_batch`, is the record the DELETE step reads, so the
archive is the write-ahead record. Cost: one archive read per batch. Staging the batch as an object
(a Parquet file in the blob store, with a nonce-keyed name) may return as an engine option for engines
that need a file to commit, such as a native committer or Cloudflare; the removed M4a codec is in git
history at 14c8c9e.

Details settled in M4b: the lease lasts 2× the invocation timeout and is renewed by every CAS; the
worker stops starting batches at 60% of the invocation timeout, releases the lease by CAS and then sends
the continuation `archive.project {projectId, continuation: true}` keyed
`archive-continue/<projectId>/<seq>`; the planner keys its messages `archive-planner/<tick>/<projectId>`.
The hot-tier cutoff is `now − project.retentionDays` (D12; `archiveRetentionDays` bounding total life is
M4h). A worker whose CAS fails stops without writing. An append racing a lease takeover (the stale
holder passed its COMMIT CAS, stalled for longer than the lease, and appends late) is caught by `hasBatch`
and the engine's idempotence on the same `batchId`: the first append wins. Its interaction with
erasure is M4j's.

On entry the worker resumes from whatever `batch.state` it finds, so a timed-out invocation,
a redelivered message, or a lease takeover all converge on the same path.

**Why this stays correct**

- *Late events* (queue retries, DLQ redrive) land in the active store with an old `receivedAt`;
  the next run's scan picks them up naturally since it is "everything older than cutoff", not
  "between watermark and cutoff". Readers never miss them because the active store is always queried.
- *Rows inserted into an already-scanned range between scan and delete* survive, because step 4
  deletes by id list, not by range.
- *Two workers on one project*: lease prevents it; if a lease expires mid-flight, the stale
  worker's next CAS fails and it stops. A stale append is still caught by `hasBatch`.
- *Issues are untouched*: counters and first/last-seen live on the issue row. The issue keeps
  `lastEventId + lastEventReceivedAt` so "latest event" can be fetched from the archive with a
  day hint instead of a table scan. It also keeps its first event's `platform` and `logger`, so
  rendering an issue (a list of them above all) reads no event: on Workers a list of 100 issues
  whose events were all archived took over a minute when each fetched its last event.

**How the commit is done per engine** (the only engine-specific step)

- DuckDB (local, Lambda, Cloud Run): `INSERT INTO cat.events SELECT ... , '<batchId>'` from the appended rows against the REST catalog (Lakekeeper / S3 Tables).
- Native committer (fallback, and the likely answer for Workers): would write a Parquet file straight
  into the table's data location, so COMMIT is just manifest + REST `commit` adding that file — and
  `hasBatch` can read the snapshot summary property instead of querying. It needs a staged file, which
  is where the staging option above would return.
- Cloudflare Pipelines / Athena variants are evaluated in the M4/M6 spikes; the state machine does not change.

**Store-specific delete strategies** (declared as an `EventRepo` capability)

- `explicit` (default, all stores): step 5 as above.
- `ttl` (opt-in, DynamoDB / Firestore): events get a TTL of `retention + grace` at insert and
  the store expires them for free; step 5 becomes a no-op and the worker keeps a scan cursor in
  `ArchiveState` instead. Cheaper at volume, but archival falling behind by more than `grace`
  loses data — so the planner alarms on lag.
- Later optimization for Postgres/MySQL: day-partitioned event table and `DROP PARTITION`.

**Archive-side housekeeping** (the `retention` cron job when an archive is selected, on the `archive` role on a function platform; catalog-dependent; every mutation runs under the project's archive lease, after any in-flight batch was driven to completion)

- Hard retention: `archive.deleteOlderThan(projectId, now − archiveRetentionDays)` (`received_at < cutoff`; deletion vectors on v3, so the bytes remain until compaction and snapshot expiry). `archiveRetentionDays` is a stack-wide option (`StackConfig.archiveRetentionDays`, valid only with an archive) that must exceed every project's `retentionDays`.
- Project deletion: `archive.deleteProject(projectId)` (`purgeProjectArchive`, called once per deleted project by the `project-delete` job after its settle time; see "Project deletion" below). Like retention it is logical (deletion vectors); the bytes leave with snapshot expiry.
- End-user erasure requests: row-level, via deletion vectors — see next section.
- Small-file compaction (must keep one project per file or sort by `project_id`), snapshot
  expiry and orphan-file cleanup: automatic on S3 Tables and R2 Data Catalog; run via the engine for Lakekeeper.

**Observability**: per run emit rows archived, batches, and *archival lag* = `cutoff − oldest
active receivedAt` per project; lag is the single health signal to alert on.

## End-user PII erasure (deletion vectors)

Requirement: an end user of a monitored app asks for their data to be erased; every event
carrying their identity must disappear from both tiers, without rewriting the archive on the
request path.

**Table format**: the `events` table is created as **Iceberg format v3** with
`write.delete.mode = merge-on-read`, so row deletes are **deletion vectors** (one Puffin
`deletion-vector-v1` blob per affected data file) instead of file rewrites.

**Finding the subject's rows**: the independent `SubjectIndex` is written inline by the consumer,
with Parquet files in blob storage. Archive queries use reduced subject-key columns. See
[SUBJECT_INDEX_DESIGN](.agents-docs/LTM/end-user-erasure.md#historical-sources); completion follows the queue drain rule below. Dropping a
promoted field does not scrub a raw value from the nested payload.
M4k1 ships the `SubjectReducer` (HMAC-SHA-256, normalization `n1`, `readKeys` for every pepper
and `writeKey` for the current one) and the `SubjectIndex` contract with an in-memory implementation;
the Parquet implementation and the consumer's inline append are M4k2.
M4k2 ships them: the default `SubjectIndex` is Parquet on the BlobStore (`subject-index/v1/p/<project>/d/<day>/`
append, compact and tombstone files; a per-day manifest in `MetaRepo` whose CAS is fenced by the
project's archive lease), appended inline by the consumer before ack (in grouped mode before the
record is published, since the record handler commits after the ingest ack). The stack section
`subjectIndex` names the suppression secret, the peppers and the write pepper, and per field the
index (`hmac` / `none`) and storage mode (`raw` default, `reduced` stores the digest, `drop`).
`ErasureSuppression` is keyed by the reducer's keys. Queues declare `retentionSec` for the D8 rule.
The standalone platform wires erasure end to end, and so does every function platform and the Kubernetes
platform (M4k3 for Lambda and Cloud Run; the native-engine erasure of M6l on Workers; the `archive` workload on
Kubernetes).
M4k3: a function platform builds the same runtime (`createSubjectRuntime`) in every function whose roles
use it (`api`, `consumer`, `record`, and the function hosting `erasure-worker`), reading the peppers and
the suppression secret through the platform's secret source (Secrets Manager, Secret Manager); the stack's
`secret_reads` grant exactly those identifiers per function. The blob adapters expose a `subject-index`
purpose (`subject-index/` and `erasure/` prefixes) with prefix-scoped policies (S3 resource and
`s3:prefix` conditions, GCS an IAM condition on the object name), held by the consumer (write), and by the
worker's host (read, write, delete, list). The `erasure-worker` job runs on the `archive` role when an archive
exists, otherwise on the `cron` role with a lease-only holder (`createLeaseHolder`); the compaction and
expiry of the index ride on `retention`, which runs on the same role (`archive` with an archive, `cron` without).
Secret references are checked at stack validation against what the platform's `SecretSource` reads (the
manifest's `secretReference` pattern): a Secrets Manager secret ARN on Lambda, a Secret Manager resource
name (`projects/<p>/secrets/<id>`, optionally `/versions/<n|latest>`) on Cloud Run, a Worker secret name on
Workers, an environment variable name on standalone. The Parquet reader and writer are bundled only into the
functions that build the index (`consumer`, `archive`, `cron`; `SUBJECT_INDEX_ROLES`): the generated entry
passes `createParquetSubjectIndex` to those handlers as `createSubjectIndex`, and `createSubjectRuntime`
never imports the index class, so `ingest`, `api` and `record` bundles carry no `hyparquet`. (A dynamic
`import()` would not help: esbuild inlines it into the single-file bundle.)

**Port additions**

```ts
interface ArchiveStore {
  // ...
  deleteWhere(req: { erasureId: string; projectId: string; selector: SubjectSelector }):
    Promise<{ snapshotId: string | null; rowsDeleted: number; files: string[] }>;      // logical: commits DVs
  hardErase(req: { erasureId: string; files: string[] }): Promise<{ snapshotId: string }>; // physical: rewrite files applying DVs
  expireSnapshots(olderThan: Timestamp): Promise<void>;                                  // + orphan file removal
  capabilities: { rowDelete: 'deletion-vector' | 'position-delete' | 'copy-on-write' };
}
// M4 adds a separate SubjectIndex and count-preserving issue pointer repair.
```

DynamoDB point-in-time recovery can retain erased active-store data for up to 35 days; the M3
erasure design must explicitly account for backup retention and operational deletion.

**Deletion vectors mask, they do not erase.** After the DV commit the rows are invisible to
every reader, but the bytes remain in the Parquet file and in older snapshots. So an erasure
request is a two-phase ledger entry (`ErasureRequest` in `MetaRepo`, CAS transitions, exposed
at `POST/GET /api/0/projects/{org}/{project}/erasure-requests/` — an Errtraq extension, Sentry
has no equivalent). Completion is gated by the drain rule below (D8).

| State | Work | Timing |
|---|---|---|
| `received` | Persist request; publish selector to `KV` suppression list so the consumer drops still-queued events from that subject with `receivedAt ≤ requestedAt`. | Synchronous |
| `active-purged` | Under the project's **archive lease** (serializes with the archival worker): first drive any in-flight archive batch to completion so no committing batch is in flight, then use the SubjectIndex to identify active event IDs, delete them and their overflow blobs, and repair latest-event pointers without decrementing counts. Completion waits for the drain rule below. | Minutes |
| `archive-masked` | `archive.deleteWhere` → one snapshot adding DVs; record `maskSnapshotId` and a blob key holding the touched file list (the list can exceed a key-value store's item size). From here no query returns the data. | Minutes |
| `archive-erased` | `archive.hardErase(files)` removes deleted rows from the touched data files when supported by the engine; snapshot expiry and orphan removal complete physical deletion. The DuckDB v3 limitation is described below. | Engine and maintenance dependent |
| `done` | Stamp completion time; replace the stored selector with a salted hash so the ledger is an audit trail that holds no PII. | — |

**Ledger worker (M4j).** The `erasure-worker` job (`ErasureWorker`, core `erasure.ts`) resumes every
unfinished request from its stored state; each transition is a CAS on the ledger version, and
archive-touching steps run under the project's archive lease with the batch in flight driven to
completion first. `hardErase` receives the touched files in chunks (default 50, `hardEraseChunkSize`)
under derived ids `<id>~h<n>` (the plain id when one chunk suffices), with the lease renewed between
chunks; `rewriteSnapshotId` is the last chunk's. Completion follows D8: `done` only after
`requestedAt` + `max(main-queue retention, dead-letter retention)` + a margin
(`Queue.capabilities.retentionSec`, and `deadLetterRetentionSec` when `dlq` is true; a replay
(`errtraq queue replay-dlq`) moves dead-lettered messages back, so they count), or an operator
confirmation (`POST .../erasure-requests/{id}/confirm-drain/`, scope `erasure:write`). A queue that
declares no main retention, or has a dead-letter queue without a declared dead-letter retention,
waits for the operator. On SQS and Pub/Sub (14-day dead-letter retention in their Terraform modules)
a request therefore completes about 14 days after it was made; Cloudflare uses the stack's
`dlqRetentionSec` (or the 4-day service default the main queues also assume, when the module leaves it unset)
and NATS its `dlqRetentionSec`. The `done` gate is a time bound, not a probe of the queues. The KV suppression record (HMAC-keyed, `receivedAt <= requestedAt`, held until
completion) is checked by the consumer in both modes and again by the record handler, and a lookup
failure retries the delivery rather than admitting the event. At completion a final reconcile purges
late active events and masks the archive once more under the derived id `<id>~reconcile`, catching
rows a stale archival holder appended after the mask. `deleteWhere` takes a reduced selector plus a
`before` bound, so field selectors never erase data received after the request. The ledger API
exposes the selector kind only; `done` keeps a salted selector hash. The scopes `erasure:read` and
`erasure:write` are never in a default minted token. Platform wiring, the real subject index and
issue pointer repair are M4k; the engine's `deleteWhere`, `hardErase` and `expireSnapshots` are M4l.

Taking the archive lease in `active-purged` is what closes the race where an in-flight batch
containing the subject's rows would otherwise be committed *after* the archive was masked.
Every step is idempotent (re-deleting matches nothing; DuckDB cannot set snapshot summary
properties, so idempotency per erasure id is recorded in the engine's append-only `erasures` table,
pending before the DELETE and done after it), so the same resume-from-state worker pattern as archival applies.

**Engine support** (extends the M4 spike; this is the least-certain part of the plan)

- **`hardErase` on v3: verified, not forced (M4l).** DuckDB 2.0.1 refuses
  `iceberg_rewrite_data_files` on format-v3 tables, a v3 DELETE or TRUNCATE only writes merged
  Puffin deletion vectors, v3 rejects `write.delete.mode = copy-on-write`, and Lakekeeper OSS has
  no maintenance that applies them. So a v3 `hardErase` checks that the named data files have left
  the current snapshot, which only catalog maintenance (S3 Tables compaction, to be measured in
  M4m) can do, and rejects with `UnsupportedQueryError` until then: v3 requests wait in
  `archive-masked` and no v3 erasure deadline is promised. v2 tables use
  `iceberg_rewrite_data_files` (whole-table, not scoped to files). Not tried: copy-forward into a
  new table (needs a table-wide quiesce) and a native committer.
- **The native Workers archive closes the v3 gap (M6l2).** Its committer rewrites v3 data files
  itself, keeping the row-lineage columns of kept rows, in a `replace` snapshot that retires the
  applied deletion vectors, so its `hardErase` is `supported` on v3, also for tables DuckDB wrote.
  Physical removal completes at `expireSnapshots` (plus the orphan grace for abandoned attempts),
  not at the `hardErase` commit. Idempotency per erasure id survives snapshot expiry through a
  result record at `<table>/errtraq/erasures/<id>.json`. The decode-based proof helper is
  `archive-iceberg/src/native/verify.ts` (`NativeArchiveStore.scanForSubject`). The native
  committer rejects row deletes on v2 tables.
- **Snapshot expiry and orphans (M4l).** `iceberg_expire_snapshots` only edits metadata. On
  S3-compatible stores Errtraq then deletes the files no remaining snapshot references: files an
  expired snapshot dropped at once, other unreferenced `data/` and `metadata/*.avro` objects only
  after `orphanGraceMinutes` (default 60), never `*.metadata.json`. On S3 Tables the bucket's
  unreferenced-file removal does it.
- **No subject bounds in metadata.** The engine sets `write.metadata.metrics.column.<col> = none`
  for the subject columns and the event payload, so manifests carry no bounds for them. Parquet
  row-group statistics inside the data files cannot be disabled in DuckDB; they leave with the
  data file. R2 Data Catalog refuses every `write.metadata.metrics.*` property (409
  `FailedToSetProperties`, verified 2026-12-01), so the R2 table is created without them: the
  native writer omits those bounds from the column list in code either way, but nothing tells
  another writer to. On R2 the catalog's own compaction therefore stays off (it is on by default
  for a new catalog and runs only once a maintenance credential is stored on it), since it could
  rewrite files and manifests with default metrics (not measured).

- Verify which engines can *write* v3 DVs through a REST catalog and *honor* them on read:
  DuckDB's iceberg extension, Athena / S3 Tables, R2 Data Catalog. Lakekeeper is catalog-only
  and format-agnostic, so it is not the constraint.
- If the chosen engine cannot write DVs, the native committer does it: query matching
  `(file_path, row_position)` pairs via the engine, build a roaring bitmap per file — merging
  with the file's existing DV, since v3 allows at most one per data file — write the Puffin
  file, and commit a delete manifest through the REST catalog.
- `capabilities.rowDelete` lets a stack degrade to v2 position deletes or copy-on-write where
  v3 is unavailable; the ledger and API are identical, only `archive-masked` gets slower.
- Compaction must apply DVs (it then counts as hard erase for those files).

## Project deletion

`DELETE /api/0/projects/{org}/{project}/` (scope `project:admin`, implied by no scope and in no default token; the web UI
shows a typed-slug Delete project button only to a token that carries it) is a mark followed by a background purge. The
design record is [PROJECT_DELETE_PLAN](.agents-docs/LTM/project-deletion.md#historical-sources).

**Request (`requestProjectDeletion`, core `project-deletion.ts`).** It fails with 501 before changing anything when
`!store.capabilities.projectPurge` (no silent mark-and-never-purge). Otherwise it revokes every DSN key, then sets
`Project.deletion` (`{ state: "pending", requestedAt, by, originalSlug }`, plain JSON in the project record, no
migration) with one `put(next, { expectedVersion })`. The same write renames the slug to `<slug>-deleted-<id>` (so the
slug is free at once) and bumps `alertRulesVersion` (a concurrent alert-rule write based on the old record loses with
`VersionConflictError`). Keys go first on purpose: a request that dies in between leaves a project that cannot ingest
but is still visible, and the retry converges. The route answers 204; a project that is already marked is hidden and so
answers 404.

**Hiding.** `withProjectLifecycle` (`project-lifecycle.ts`) is the outermost decorator of every store factory
(`withProjectLifecycle(withIdentifierLimits(store))`). `projects.get`, `getProjectBySlug`, `list` and `listByOrg` drop any
record with a `deletion` mark (a page may be short or empty with a cursor, which the paging contract allows); the
unfiltered `getAny` and `listPendingDeletion` serve the purge job and the project-id allocator. Every product reader of a
project goes through `store.projects`, so the API, release routes, alert evaluation, the notifier, the archive planner
and the sweeps all treat the project as gone without a change of their own.

**Purge port families.** `ActiveStore.purge: ProjectPurgeRepo` has one method,
`deleteFamily(projectId, family, { limit }) -> { deleted, hasMore }`, for the families `issues` (statistics, global
pointer, row, in that order), `releases`, `bundles`, `keys` and `meta` (archive state, the whole erasure ledger, subject
manifests). Events keep going through `EventRepo.scanOlderThan` and `deleteBatch`; blobs through prefix listing. Every
call is idempotent, bounded by `limit`, and reaches only indexed access patterns; a store that cannot do it declares
`capabilities.projectPurge: false` and rejects with `UnsupportedQueryError`, and core never falls back to a scan. All
shipped stores (SQL, D1, libsql, DynamoDB, Firestore, memory) implement it; the contract suites cover hiding, slug
reuse, per-family isolation between projects, paging and resumability.

**The job.** `project-delete` is a cron job in `CRON_JOBS` (`*/5 * * * *`, role `cron`, `archiveRole: "archive"`), hosted
like `erasure-worker` (the `archive` role with an archive on a function platform, `cron` without, the single process on
standalone) but scheduled on every function platform, because the active store and the blob prefixes exist everywhere;
the archive and subject-index steps run only when the stack has them. `ProjectDeletionWorker.run` takes up to three
pending projects per tick (oldest first), within a wall-clock budget and a 500-row budget per step, and keeps its only
progress in `deletion.purge` (`passes`, `archivePurgedAt`, `cleanPassAt`), written with `expectedVersion`. A pass is, in
order: revoke any live key; retract erasure suppression and drain markers of unfinished ledger requests (the only
non-expiring per-project KV state, derivable only from a request that is not `done`); events with their overflow
payloads; issues and statistics; bundles; releases; blobs by prefix (`envelopes/`, `payloads/`, `payloads/records/`,
`artifacts/{bundles,manifests,deploys}/`, `archive-overflow/` in both key forms, `erasure/`); the subject index
(taking the archive lease only if files exist); after `settleSec` (3600, which must exceed the archive lease) and a pass
that found nothing, `purgeProjectArchive` once (taking the lease creates the `archive_states` row, so this precedes the
`meta` family); keys and meta. It stops at the first step that hit its budget. The organization-scoped
`artifacts/chunks/` and the `cron/` cursors are not project-owned and stay. Without an archive the worker does not list
`archive-overflow/` (no archive worker wrote it, and the `cron` role holds no grant on that purpose). The purge host
holds `list` and `delete` on the `subject-index` blob purpose even without a configured subject index, so it can
sweep `erasure/` files left by an earlier configuration. The separate subject-index file step still requires a configured
subject index and lease holder. A failed project throws an
`AggregateError` at the end of the tick; other projects still run.

**Late events: drop at commit.** A project row is the commit-time check of the pipeline. The direct consumer
(`consumer.ts`, per delivery before it reads the staged blob, cached per batch) and `RecordHandler` (after decode and
suppression, deleting the claim blob and the owned overflow payload) read `projects.get`, which is null for deleted and
unknown projects alike, and drop the message. The grouped consumer is not changed (its leftovers are swept by the
settle pass and the lifecycle rules). The erasure worker skips requests of a marked project (`getAny(...).deletion`).

**Tombstone.** After two consecutive clean passes (a pass that deleted, revoked or waited for nothing; the second at a
strictly later tick, because DynamoDB's index reads lag) the record is replaced by `{ id, orgId, slug, name: slug,
retentionDays: 1, deletion: { state: "deleted", completedAt, ... } }`, which stays forever. The id allocator probes
`getAny`, so a lost or reset counter never hands out the id of a deleted project, whose leftovers (a backup, an archive
snapshot, a late replay) would otherwise merge into a new project.

**Residuals.** "Done" does not include physical removal of archive bytes (snapshot expiry; dropping a project's whole
data files is not scheduled), PITR backups or object versions. A stale archive holder that stalls longer than a full
lease can append after `purgeProjectArchive`; the settle time makes it very unlikely and it is accepted. After the
bootstrap project is deleted, `bootstrapDeployed` replaces the vault document with `BootstrapVault.replace` (a
compare-and-swap, described under the AWS bootstrap) when the stored document is this stack's and org's and its project
is marked deleted; any other mismatch fails closed. On DynamoDB, subject manifests and `deleting` bundles written before
the sparse GSI7 partitions for them (`ENTITY|subject-manifests|<p>`, `bundles-deleting|<p>`) are unreachable for
`deleteFamily` until `errtraq dynamodb backfill-purge-index` has run.
Operator notes are in the user runbook ("Deleting a project").

## Stack configuration + infra abstraction

A stack selects a platform and adapters once for runtime wiring and infrastructure
provisioning. Adapter descriptors declare resources, capability policies, purpose-scoped
bindings and typed module outputs, including keyed maps. Core owns the role requirements and
topic routes; validation derives per-function grants and bindings from them. A requirement row can be conditional on
what the adapters declare (`cron-store-scoped` and `cron-store-generic`, `cron-blob-purpose` and `cron-blob-shared`,
`alerts-last-fired`), so a store or blob adapter that can scope a grant gets the narrower rows and one that cannot keeps
the generic ones. Platform manifests
state their authorization style, binding kinds and runtime environment guarantees. Platform
config defines role grouping, HTTP exposure and settings; the derived deployment view supplies
functions, bindings, policies, triggers and build artifact references to descriptor inputs. Child
selections inherit parent-port access, and deployed functions construct only their required
adapters using delivered binding names. Platform manifests declare supported config references.

Function and deployment settings carry a platform-owned type in addition to portable memory,
timeout and architecture settings. Queue trigger extras are validated by the owning platform;
topic-route construction supplies all required topics. A binding-presence platform reports each
capability delivered by a resource or secret binding as whole-resource access in the deployment view. The
binding selects which functions receive a resource, but does not enforce read-only, metadata-only
or prefix restrictions; a requirement row or binding can require scope enforcement for a capability, in which case
such a platform rejects the stack. Queue consumers can instead receive messages via a trigger.
Platforms may explicitly accept literal queue names against their own validated pattern. A value
secret is distinguished from an identifier resolved by SecretSource: it must be an externally
supplied runtime environment reference with no embedded default or suffix, and is rejected unless
the platform declares external delivery. Values do not enter generated Terraform; platforms must
provision them outside generated files. Secret identifier bindings retain their existing semantics.

Symbol-tagged references distinguish module outputs, provider values, Terraform variables,
runtime or generation-time environment values, and build artifacts. Existing resources supply
only reachable outputs. Validation checks supported capabilities, reference types, queue timing,
provider metadata, binding scopes and separate module / runtime dependency graphs. Resolved
stack data is frozen and factories are constructed in dependency order, then closed in reverse
order. The local platform runs in one process. See [INFRA_MODEL.md](.agents-docs/LTM/INFRA_MODEL.md)
for the exact types, resolution phases and validated shared and per-topic examples. The pure
Terraform generator composes hand-written AWS modules and the CLI validates stacks, emits
role-scoped Lambda ZIPs and generates roots using their verified artifact manifests. Lambda
function URLs supply ingest CORS; the app does not duplicate those headers on Lambda. Optional
`awsLambda({ artifactBucket: "existing-bucket" })` uploads content-addressed ZIPs through
Terraform to an operator-owned, same-region S3 bucket before deployment. The operator must grant
the Terraform principal access to manage those objects; the module does not create the bucket.
Without the setting, ZIPs use direct upload and the CLI rejects ZIPs above a conservative 50 MB. Output files
use relative paths and marked directories. The standalone build includes a non-root Node 22
container with a persistent data volume; its explicit container host setting exposes the server
to the container network while ordinary local runs default to loopback. Postgres can use a bring-your-own RDS IAM identity, with an exact database-user connect policy;
the store capabilities reference the same connect policy, and SQL privileges, rather than IAM,
control read, write and delete. MySQL has the same two IAM modes (RDS or Aurora, and Cloud SQL), sharing the
`rds-iam-access` and `cloudsql-iam-access` modules; the IAM token is the password, sent with `mysql_clear_password` over verified TLS,
and the driver is never given a stored password. Lambda can use operator-provided subnet and security-group IDs;
private functions need NAT or suitable service endpoints for their AWS API calls. AWS runtime
adapters and deployed secret sources are implemented; the first real AWS deployment passed.
Further AWS verification and remaining M3 work are tracked in the agent documents.
The generated roots require the `hashicorp/aws` provider `>= 6.32.1, < 7.0` (the first release that no longer
plans spurious GSI churn on dynamic indexes), except `lambda-app`, which needs `>= 6.73.0` for the `nodejs26.x`
runtime; `pnpm infra:validate` runs every root at 6.32.1 and 6.73.0.

### Web UI hosting (UI-c)

The web UI (`packages/ui`, a static Vite build) is hosted from the **platform** settings, not from
a stack selection: HTTP exposure (`http`, function URLs) belongs to the platform, and the model has
no port kind or build-input phase for a static site. Every platform takes the same `ui` block
(`uiBlockFields` in core): `ui: {}` serves the installed prebuilt `@moriyoshi/errtraq-ui` (its `dist/`,
which `errtraq build` copies into `<build>/ui`), `directory` names a UI built elsewhere (a fork),
and `oidc`, `proxyLogoutUrl` and `connectSrc` are the only browser settings the stack cannot say for
itself.

**One prebuilt UI, its shell rendered once (UI-r, `76eab221:.agents-docs/UI_BUILD_ERGONOMICS_PLAN.md` 4b).** The UI compiles
no settings in. Its `index.html` (the shell) carries a JSON data block
(`<script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>`, which the app reads
at start; a JSON data element is not script, so the policy stays `script-src 'self'` with no inline
script) and the CSP `connect-src` placeholder. `uiConfigOf` derives the settings from the platform
config: `proxyAuth` means proxy mode, `tokenIssuer.signin` single sign-on against `<publicUrl>/signin`,
`ui.oidc` another provider (it must also be in `issuers`), none a pasted JWT; `uiConfigProblem` refuses
the combinations that cannot sign in. The shell is rendered **once, by the tool that holds the values,
before anything serves it**; no server parses settings into HTML, and Lambda never renders on demand.
Terraform renders it with `ui-shell.tf` (one file copied into `lambda-app`, `cloud-run-app` and
`worker-app`; `variable()` references work because they are known at plan time) into
`ERRTRAQ_UI_SHELL` of the function, service or Worker that serves the UI, or into the `index.html`
object the static site uploads. `errtraq infra generate` renders it into the Kubernetes API workload's
values (literals only), and the standalone process renders it at start (`errtraq dev` with its
development issuer). Terraform reads the template from `<build>/ui/site/index.html` at plan time, so
`infra generate` pins the hash it verified in the root (`buildValue("ui-shell-template-sha256")`, an
infra reference that `GenerateOptions.buildValues` renders) and `ui-shell.tf` refuses another file, or one
without each placeholder exactly once, in a `terraform_data` precondition: a rebuild after generate would
otherwise ship a shell for assets the deployed image may not hold. `renderUiShell` in core is the TypeScript renderer; a test keeps the HCL copies
identical and their output byte-identical to it (`jsonencode` sorts keys and escapes `<`, `>`, `&`,
U+2028 and U+2029, and so does `canonicalUiJson`). Container images are therefore settings-free: a
sign-in change is an apply, and one digest serves every environment. On Lambda the shell counts against
the 4 KB environment (`uiShellBytes`, a reference counted as a 256-byte URL).

Standalone serves a directory at `/` from the
same HTTP server (`ERRTRAQ_UI_DIR`, which the image or `errtraq dev` sets): files as they are, SPA fallback only for
requests that accept `text/html` outside `/api/` (the CloudFront Function applies the same rule), immutable caching for hashed `assets/*`, no path traversal. On AWS, `ui` serves the UI from the API Lambda function by default; its ZIP or DuckDB image includes the build. The API function URL uses authorization `NONE`, and ingest must use a separate function URL. Builds precompress suitable UI assets with Brotli and gzip; Lambda, Cloud Run and standalone select stored representations with representation-specific ETags, while CloudFront compresses identity assets at the edge. The UI and API share one origin.

CloudFront remains available with `ui.cdn: true`; `aliases`, `certificateArn`, `wafAclArn` or `priceClass` also select it. It provides custom domains and TLS (function URLs cannot use them), WAF, edge caching and HTTP/3. The private S3 bucket uses origin access control, and `/api/0/*` forwards to the API function URL with managed caching disabled and viewer headers excluding Host. The API origin read timeout follows the API function timeout up to the 120-second CloudFront default quota; CDN stacks reject longer API timeouts. A viewer-request function performs SPA fallback. `errtraq build` copies the UI into `<build>/ui` with a manifest; `errtraq infra generate` verifies it before Terraform uploads the files in CDN mode.

Each Lambda asset request occupies its own execution environment. Parallel requests on a cold first visit for HTML, JavaScript and CSS can each start an environment, especially costly with the DuckDB container image. Operators can choose CloudFront to avoid this asset-serving cost.

Browser access from another origin is explicit and exact: standalone `apiCorsOrigins` enables the
API app's CORS; on Lambda `apiCorsOrigins` fills the API function URL's `cors` block (the app adds
no headers, as for ingest) and requires the API in a function of its own, because a function URL has
one policy and ingest's is public. The key list's `dsn` needs the public ingest URL: standalone
reuses `publicUrl`; Lambda takes the operator-supplied `publicIngestUrl` (a literal or a stack
variable, such as a custom domain), delivered to the API function as `ERRTRAQ_PUBLIC_INGEST_URL`.
It cannot be derived from the ingest function's own URL output (a Terraform cycle).

Absolute URLs the API builds (`Link`, issue permalinks, the chunk-upload URL) use the request URL
unless the platform sets the public API origin: Lambda `publicApiUrl` (default `https://<alb.host>` with
`alb`, else `https://<first ui.aliases>`), delivered as `ERRTRAQ_PUBLIC_API_URL`. It is configuration only, never
`X-Forwarded-Host` or any request header, because CloudFront forwards viewer headers. A custom
domain is `ui: { aliases, certificateArn, wafAclArn? }` with an existing us-east-1 ACM certificate
(the stack validates the region); no certificate or DNS record is created.

On Lambda the API (and the UI it serves) can instead sit behind an existing Application Load Balancer:
`alb: { listenerArn, host, priority, auth? }` (ALB-a, [ALB_EXPOSURE_DESIGN](.agents-docs/LTM/alb-exposure.md#historical-sources)). The module
`alb-lambda-target`, nested in `lambda-app`, creates a Lambda target group (multi-value headers on), the
`elasticloadbalancing.amazonaws.com` invoke permission scoped to that group, the function as its target and, with
`auth` (`cognito` or `oidc`), one listener rule that signs the user in (`authenticate-*`, order 1) before it forwards
(order 2). The load balancer, its HTTPS listener (a listener that is not HTTPS is refused), the certificate and the DNS
record stay the operator's; without `auth` no rule exists and the `alb_target_group_arn` output is the operator's to
forward to. `proxyAuth` keeps its grants: with `alb` its preset defaults to `aws-alb` and the module fills its `signer`
with the listener's load balancer ARN (a signer or another preset set by the stack wins). `api` must be in `http` and in
`split`; ingest is never routed through the load balancer and keeps its function URL, and so does the API for JWT clients
(`settings.api.urlAuth: "AWS_IAM"` closes it); `ui.cdn` is refused with `alb`. The OIDC client secret
(`alb.auth.oidc.clientSecret`, a `variable()` of a `sensitive: true` variable) is part of the rule's action and so lands
in Terraform state, an owner-approved exception (A-2) to keeping secrets out of state; `validateStack` refuses a
non-sensitive variable behind any `sensitiveInputs` module input. A Lambda target answers at most 1 MB of response JSON:
the handler turns a larger ALB response into a logged 502 (`finalizeHttpResult`), and `errtraq build` rejects a UI file
above `uiFileLimitBytes({ alb })` (737,712 bytes).

On Cloud Run (G-ui) the **API service serves the UI from its own container image**: the platform
setting `ui` makes `errtraq build` copy the build to `<build>/ui` and the image carry
it at `/app/ui`, and the service that exposes the `api` role reads it through `ERRTRAQ_UI_DIR`. The
file logic is the same as standalone: `packages/http` holds the pure request handling (path
refusal, `Accept`-based SPA fallback, `/api/**` never falling back, cache and security headers)
behind an injected `UiFileReader`, and each Node platform keeps a small directory reader with
`realpath` checks (platforms do not import each other; one shared contract suite in
`packages/testing` runs against each). UI and API are one origin, so there is no CORS, and scale to
zero keeps the idle cost at nothing; a Cloud Run instance serves many concurrent requests, so asset
requests do not each start a container. Cloud Run entries bind `0.0.0.0` by default; the validated
`ERRTRAQ_HOST` override allows loopback binding for local emulation. The `logLevel` platform setting
delivers the reserved `ERRTRAQ_LOG_LEVEL` binding to every service, defaulting to `info`.
Rejected: an external HTTPS load balancer with Cloud CDN
and a serverless NEG (a forwarding
rule is billed all month, breaking "no cost while idle"), and Firebase Hosting with uploaded files
(Terraform cannot upload Hosting files, so the Firebase CLI would be a deploy step outside the
generated root; a rewrite-only Hosting site in front of Cloud Run was not added, see
[WEB_UI_DESIGN](.agents-docs/LTM/web-ui.md#historical-sources)). The Cloud Run platform takes the AWS settings `publicIngestUrl`,
`publicApiUrl`, `apiCorsOrigins` (enforced by the application on `/api/0/*`, since Cloud Run has no
URL-level CORS), `issuers` (and the deprecated `oidc`) and `proxyAuth` (signed assertions only; unsigned headers are refused because
a service with `invoker_iam_disabled` is reachable without the proxy), delivered by the
`cloud-run-app` module as the same environment variables; Cloud Run limits one variable to 32 KB
(not Lambda's 4 KB total). An optional `iap: { members }` turns on Identity-Aware Proxy directly on
the API service (`iap_enabled`, provider google 8.0.0 or later, no load balancer).

On Cloudflare (M6h) the **API Worker serves the UI as Workers static assets**: `ui` makes
`errtraq build` copy the build to `<build>/ui/site` (as for the other platforms) and, additionally, the identity copy
of every file, with no `.br` / `.gz` variants and no runtime manifest, to `<build>/ui/workers`; the `worker-app`
module uploads exactly that directory through `cloudflare_workers_script.assets` (provider 5.29: `assets.directory` and
`assets.config`). Cloudflare answers a file request from the assets **without running the Worker** (assets requests
are not billed as Worker invocations, and the edge compresses and caches them), so the shared handler and the
precompressed variants are not used here; the cache policy is the platform's `_headers` text (`UI_ASSET_HEADERS`,
passed as `assets.config.headers`, never as a file in the upload): `assets/*` immutable, `nosniff`, `Referrer-Policy:
no-referrer` and `frame-ancestors 'none'` on everything, and Cloudflare's own `ETag` with `max-age=0, must-revalidate`
for the rest. `run_worker_first` lists `/`, `/index.html`, `/api`, `/api/*` and `/_errtraq/*`, so the Worker sends the
rendered shell (its `ERRTRAQ_UI_SHELL` variable) instead of the uploaded file with its placeholders, and no file can
shadow the API, the ingest SDK routes or the health route; only GET and HEAD are answered from the assets. **`not_found_handling` is `none`,
not `single-page-application`**: with `run_worker_first` rules Cloudflare's asset service answers every unmatched
request with `index.html` (200), including a missing script (a test pins this against the Miniflare asset service), so
the Worker takes the unmatched requests and sends the shell only for a GET or HEAD whose `Accept` includes `text/html` outside `/api` and `/_errtraq` (the rule of the shared
handler and the CloudFront function). The provider has no input that detects a changed file, so the module computes a
content hash of the directory and delivers it as the variable `ERRTRAQ_UI_ASSETS_SHA256` of that script: a changed UI
changes the script, and the next apply uploads the directory (this relies on the provider re-reading the directory
on every script update; not provable without an account). `ui` needs the API in a Worker of its own (`split`);
the same-origin UI needs no CORS, and `apiCorsOrigins` (a JSON array in `ERRTRAQ_API_CORS_ORIGINS`, applied by the
application to `/api/0/*`) serves a UI hosted elsewhere. Workers cap the file count per version and the size of a file (documented
25 MiB); the builder caps the UI at 2,000 files.

**One rule for browser-facing settings.** Ingest authenticates differently from the UI and API: SDKs
use the DSN public key from any origin, so ingest needs public CORS and a public invoker
(`invoker_iam_disabled`) and cannot take part in IAP or OIDC. IAP, the invoker setting and ingress
are per Cloud Run service, not per path. So the stack rejects `ui`, `iap`, `proxyAuth`, `issuers`, `oidc` and
`apiCorsOrigins` whenever `ingest` and `api` share a physical service (grouped in one function); the
default `split` already separates them. The service holding `api` never holds `ingest`, serves the
UI, and is the only one IAP and the accessor grants apply to; the ingest service keeps its public
invoker.

**IAP also gates non-browser API clients.** Cloud Run enforces IAP before the application sees a
request, so with `iap` on the API service, a Bearer JWT alone no longer reaches it. That
includes `sentry-cli` release, chunk-upload and artifact-bundle calls, which use the same service.

**The web front (`ui.service: "web"`).** The split for that case is a platform setting, not a
core role: a web front is a UI server and a forwarder with no adapter, no grant and no queue.
The module adds `<stack>-web`, which runs `/app/web/index.mjs` from the same image (its service
account has no grants), serves the UI and forwards `/api/0/*` to the API service's run.app URL
(`ERRTRAQ_WEB_API_URL`), passing the caller's headers including `x-goog-iap-jwt-assertion` (it drops
the hop's own headers and IAP's `x-serverless-authorization`). `iap` then guards the web front, and
the API service keeps `invoker_iam_disabled` and stops serving the UI. The `google-iap` proxy's
audience defaults to the web front's (`/projects/<number>/locations/<region>/services/<stack>-web`),
so the API trusts assertions that passed IAP on the front, and Bearer JWT clients call the API
service directly. A Google-signed assertion for that audience is minted only by IAP, so the public
API service accepts no more than before. Origins: `publicApiUrl` stays the API's own (the
chunk-upload URL must be reachable without IAP; the UI reads only the cursor of `Link` headers),
while the notifier links to the web front (`ui.publicUrl`, else its deterministic run.app URL,
`https://<service>-<project number>.<region>.run.app`, computed so the API and notifier services do
not depend on the web front's resource). Issue permalinks in API responses still carry the API's
origin. No function may be called `web`.

### Sign-in (UI-e, AUTH-a)

The API accepts no opaque tokens. The `errtraq_` API tokens, their storage and their management
commands are gone; every `/api/0/*` caller (the UI, `sentry-cli`, CI, scripts) presents a signed
JWT, or, behind a proxy, a signed assertion. No user table: the API turns a credential into a
`Principal` (`{ kind: "oidc" | "errtraq" | "proxy", orgId, scopes, subject?, email?, issuer? }`), and
routes read only `orgId` and `scopes`. The sources are tried in a fixed order: the configured proxy
source, then a Bearer JWT. A proxy assertion that fails verification is a 401 and does not fall
through to a Bearer JWT. A Bearer that is not a JWT (an `errtraq_...` string from an earlier
release included) is a 401.

**Several issuers.** The setting is `issuers: [...]` on every platform (the single `oidc` object of
earlier releases is still accepted as a one-element list and is deprecated). The verifier reads the
token's unverified `iss`, picks the issuer whose `issuer` equals it exactly, and verifies with that
issuer's keys and rules only; an unknown `iss` is a 401, and no token is ever tried against a second
issuer's keys. Issuers must be distinct. Each entry has the fields below plus an optional `preset`:

| Field | Meaning |
|---|---|
| `issuer` | exact `iss` (HTTPS; `errtraq:<stack name>` for the Errtraq preset) |
| `audience`, `audienceClaim` | required audience, and the claim holding it (`aud` by default) |
| `jwksUri` / `jwks` | key source: discovery from `issuer` by default, an explicit URL, or an inline set |
| `algorithms`, `tokenUse`, `typ` | accepted `alg`, a required claim value, accepted `typ` |
| `maxLifetimeSec` | lifetime cap (default 24 h; up to 30 days, 90 days for Errtraq) |
| `clockSkewSec` | tolerated clock difference for `exp`, `nbf`, `iat` (default 60; 0 to 300) |
| `notBefore` | seconds or ISO 8601: tokens whose `iat` is earlier are rejected (needs `iat`) |
| `grants` | claim to organization and scopes (absent for the Errtraq preset) |

Presets fill defaults and refuse risky omissions. `github-actions`: issuer
`https://token.actions.githubusercontent.com`, discovery keys, RS256, **audience required** (no
default the operator did not choose), grants on `repository`, `repository_owner`, `ref`,
`environment`, `workflow_ref`, `job_workflow_ref`. `gitlab`: issuer required (gitlab.com or a
self-managed URL), RS256, the `id_tokens` audience, grants on `project_path`, `namespace_path`, `ref`,
`ref_type`, `ref_protected`, `environment`. `supabase` (M7h): `projectRef` (or `issuer`
`https://<ref>.supabase.co/auth/v1`) fixes the issuer and the key set URL (`.../auth/v1/.well-known/jwks.json`,
no discovery); ES256 and RS256 only; **audience required**. A project on the legacy HS256 shared secret
cannot be verified from a key set, so `algorithms: ["HS256"]` is refused with the migration steps. Postgres on
Supabase is the existing `postgres` store. The store works through Supabase's transaction pooler (Supavisor,
port 6543; measured 2026-12-04 against a local Supavisor 2.9.13): its one lock is the transaction-scoped
`pg_advisory_xact_lock`, it keeps no session state and never names a prepared statement. Supavisor ignores
the startup parameters behind `statement_timeout`, so a secret-mode connection string on a Supabase host at port
6543 gets no startup options and the client-side `query_timeout` instead (as behind RDS Proxy); the check runs when
the store is created, because the URL is a secret that stack validation cannot see. `errtraq`: described next. The delivered settings must fit
the platform's environment budget (Lambda 3072 bytes of the 4 KB total, Cloud Run 30 KB per variable);
a stack whose issuer list is too large fails validation, and `assertEnvironmentFits` re-checks it with
the rest of the environment when the infrastructure is generated.

**errtraq-signed JWTs.** An operator-held ES256 key (`errtraq keys generate --out <dir>` writes the
private JWK to a 0600 file, never printed, and the public JWKS to another file) signs short-lived
tokens (`errtraq token mint`, default one hour). The deployment trusts only the public half through
an `errtraq` issuer with an inline `jwks` (a file or a stack variable), a fixed issuer string
`errtraq:<stack name>` that is never fetched, and the audience `errtraq` unless set. The private key
stays with the operator or the CI secret store: no cloud resource ever holds it. Grants come from the
token: an `org` claim and a space separated `scope` claim limited to the API's scope vocabulary
(`event:read`, `event:write`, `org:read`, `project:read`, `erasure:read`, `erasure:write`, `alerts:read`, `alerts:write`; anything else is a 403); there is no claim-to-grant configuration for this preset, and `iat` is
required. The lifetime is capped by `maxLifetimeSec` (default 24 h, at most 90 days; a long-lived JWT
is a static secret without revocation). Revocation is key rotation (the JWKS may hold several public
keys, `kid` required then: add the new public key, mint with the new key, remove the old one) and the
optional `notBefore` on the issuer. The signing code (`mintErrtraqJwt`, key generation) lives in core
(WebCrypto only).

**Development issuer.** The standalone setting `devIssuer: true` (and `errtraq dev`) serves a built-in
OpenID provider under `/_dev/oidc/` (discovery, JWKS, `authorize`, `token`) so the UI's normal single
sign-on works locally with no identity provider. It is refused unless the server binds to a loopback
host with a fixed port, and every other platform rejects the setting. It auto-approves one fixed local
user (no password), accepts only Authorization Code with PKCE (S256), matches the redirect URI
(`<ui origin>/auth/callback`, the UI origins being the server's own, `apiCorsOrigins` and the Vite dev
server) exactly, issues single-use codes that expire after 60 s, and signs with a key kept in the
`tokenDirectory`. It registers itself as an issuer with a grant for the bootstrap organization.
`errtraq dev` also trusts an Errtraq key from the same directory and prints a minted JWT for CLI use.

Verification is WebCrypto only, in `packages/http` (`jwt.ts`): RS256, ES256 and PS256 (EdDSA is
not implemented); `none`, `HS*`, `crit`, an unmatched `kid` or a key whose `kty` / `alg` / `use`
does not fit the token's `alg` are refused. `iss` is matched exactly; the audience is `aud` or a
named claim; `exp` is required, `nbf` / `iat` are honoured with 60 s skew, and the lifetime is
bounded from `iat` (24 h by default). Keys come from an inline JWKS, a `jwksUri` or discovery (the
document must name the same issuer), cached per instance for the `Cache-Control` max-age clamped
to 5 min to 24 h; an unknown `kid` refetches at most once, and fetches are limited to one per
60 s per instance (failures count), so forged tokens cannot amplify traffic. Fetch failures
fail closed and log a class only. Plain HTTP is accepted for loopback hosts only. (The design
originally cached the JWKS in KV; per-instance memory avoids a new KV grant on the API role.)

Grants (`{ claim, value, all, org, scopes }`) are unioned within one organization. `claim` is a string (one
top-level claim by its exact key; dots are part of the key) or a non-empty array path into nested objects
(`["kubernetes.io", "namespace"]`, at most 5 non-empty segments; no dotted or escaped syntax, so no existing config
changes meaning). `value` is a string, number or boolean, equal to the claim or contained in an array claim,
type-strict, no wildcards or partial matches; a missing claim or a path through a non-object does not match. `all`
is an optional list (at most 10) of further `{ claim, value }` conditions: a grant matches only when its own
`claim`/`value` (if given, both or neither) and every `all` entry match, and a grant may carry `all` alone. `email`
(as a one-segment path too) also needs `email_verified` and compares case-insensitively. Matching is the pure
`grantMatches` in `core` (`auth-settings.ts`), used by the http verifier;
two organizations at once, no match, or an unknown slug is a 403. Scopes are limited to the ones
the API checks (`event:read`, `event:write`, `org:read`, `project:read`, `release:write`, `erasure:read`, `erasure:write`, `alerts:read`, `alerts:write`).
One implication table (`SCOPE_IMPLICATIONS` in core) says `event:read` also satisfies `org:read` and `project:read`, and
`event:write` satisfies `release:write` (the release surface of M5a), so existing grants and tokens are unchanged; the api's authentication middleware maps the organization and project metadata reads
(organization list and detail, project list and detail, `GET /api/0/`) to those two scopes and every other read to `event:read`
(a route not listed fails closed), so a token carrying only `org:read` / `project:read` reaches just those. A token issuer client
may request a scope its ceiling implies, which only narrows the token (a client listing `event:read` can obtain a
`project:read`-only token); it never reaches a scope the ceiling does not cover. The erasure
and alerts scopes are never implied by the event scopes and come on top of them: a rules or erasure route needs
`event:read` / `event:write` (the generic middleware) and its own scope.

Identity-aware proxies: signed assertion headers (presets for Google IAP, Cloudflare Access, AWS
ALB with per-`kid` PEM keys, Pomerium, or generic) use the same verifier with their own issuer,
audience / signer and keys. Unsigned identity headers (oauth2-proxy, Azure App Service, custom
mapping) need `trustUnsignedHeaders: true` and a shared-secret header compared in constant time,
with the secret a config reference; they are refused on AWS Lambda (a function URL with
authorization NONE is reachable without the proxy), and on standalone the operator guarantees the
proxy is the only path. A proxy principal rides a cookie, so its writes need `X-Errtraq-Csrf: 1`
and a JSON content type; credentialed CORS is never enabled. Settings are the platform's `issuers`
and `proxyAuth`; on Lambda they travel as a module input `auth_config` and the
`ERRTRAQ_AUTH_CONFIG` environment value (at most 3072 bytes, the whole environment being limited to
4 KB). The SPA side is in `packages/ui/README.md`.

**Cloudflare Access (M6h).** The `cloudflare-access` preset is verified in the Worker by the same portable verifier,
never by `ctx.access` (which has static-asset and service-binding caveats) and never from a plain identity header:
`Cf-Access-Jwt-Assertion`, RS256, issuer `https://<team>.cloudflareaccess.com`, keys from the team's
`/cdn-cgi/access/certs` (rotation by the verifier's `kid` refetch and cache rules; an unreachable endpoint fails
closed), and the application's audience tag (`aud` is an array in Access tokens; the verifier accepts containment).
On the API hostname a request without the header or with a forged or wrong-audience one is a 401 and never falls back
to a Bearer token; the Worker is also reachable from a client that bypasses the edge, where only a signature from
the team's keys passes. Access issues tokens for the application's session duration, which can reach a month: the
default lifetime cap of 24 h refuses such a token, so set `proxyAuth.maxLifetimeSec` to the session duration. EdDSA
is not implemented and fails closed. Only the API Worker is behind the Access application (ingest and bootstrap
hostnames stay outside it). The development issuer exists on the standalone platform only (`errtraq dev`): Cloudflare
rejects `devIssuer` like the other platforms, because it needs a key directory and its source lives in the standalone
platform; a local Workers run signs in with the Errtraq preset or the Access stand-in of `pnpm emulate:cf-ui`.
The Worker honours the assertion only on the API's own hostname: the platform delivers `exposure.api.hostname` as
`ERRTRAQ_PROXY_HOSTNAMES`, and the API Worker passes `createApiApp` a `proxyTrusted` hook that compares the request URL's
host (the host the edge routed, never a header) with it. On any other host (a hand-enabled `workers.dev` route, a second
hostname) the assertion is ignored, not refused, and only a Bearer JWT authenticates, so a genuine Access token replayed
there gets 401; a Worker given no hostnames trusts none. A `workersDevSubdomain` API with this preset is refused at
validation, since a `workers.dev` host cannot be the Access hostname (Errtraq does not provision the Access application,
so the covered hostname is taken to be `exposure.api.hostname`). A stack deployed before the gate refuses Access sign-in
until it is regenerated and applied.

### Token issuer (TI-a to TI-c)

Machine clients (a backend, a release script, CI) get short-lived Errtraq JWTs from the **issuer**, a companion
endpoint of the stack ([TOKEN_ISSUER_DESIGN](.agents-docs/LTM/token-issuer.md#historical-sources); user docs: "Machine clients"). The API never calls it:
it trusts the issuer only through the `errtraq:<stack>` preset and its inline `jwks`.

* **Signer port.** `TokenSigner` (`kid`, `alg: "ES256"`, `sign(signingInput)` returning the raw 64-byte signature) in
  core, with `signer-secret` (a JWK from a secret or file), `signer-aws-kms` (`ECC_NIST_P256`) and `signer-gcp-kms`
  (`EC_SIGN_P256_SHA256`). `signer` is a port kind: a stack selects it like `store`, with the same `{ manifest, infra,
  runtimeModule }`, so the grant and the key id are derived by the one mechanism that derives every other grant.
* **The `issuer` role** is a function role like `bootstrap`: always its own function, never grouped into `shared`,
  and (unlike `bootstrap`) always HTTP-exposed on its own origin. Its requirement rows are one line: `signer` / `sign`.
  No store, queue, blob, KV or archive row exists for it, so on every platform it holds the signer and nothing else.
  The `signer` selection and the role exist together (validation rejects either alone) and only on platforms whose
  manifest sets `supportsIssuer` (Lambda, Cloud Run, Workers, Kubernetes; standalone serves the issuer from its
  `tokenIssuer` setting and a key file).
* **Settings** (`tokenIssuer`: `publicUrl`, lifetimes, clients) are platform config, validated by the same core
  functions as on standalone, and delivered as one JSON value (`ERRTRAQ_ISSUER_CONFIG`) to the issuer function only.
  `iss` and `aud` come from the stack's `errtraq` issuer entry, so the API and the issuer cannot disagree.
* **mTLS (opt-in, TI-g).** `tls_client_auth` and `self_signed_tls_client_auth`, only where the TLS terminator is trusted: the standalone issuer (`tokenIssuer.tls`), the Kubernetes issuer (the pod terminates TLS with Secret-mounted files; `tokenIssuer.tls { clientCa, expose }`, TLS passthrough exposure, no terminating Ingress) and Cloudflare (`request.cf.tlsClientAuth`). The certificate reaches the app through `IssuerAppOptions.peerCertificate`, never a header; other platforms refuse the methods (design 4.4.1).
* **Client methods.** `private_key_jwt` (default), `aws-iam` and `client_secret`. `client_secret` is an explicit
  per-client opt-in and the weakest method: the stack config holds only `secretHash` (`sha256:` plus 64 hex of a 32-byte
  random secret, from `errtraq token secret generate`), verified in constant time; a request with credentials for two
  methods is refused. The client registry stays in the stack config.
* **KMS custody.** The key is created by `infra/modules/<provider>/kms-signing-key` and never leaves KMS. The sign grant
  (`kms:Sign` and `kms:GetPublicKey` on that key, or `cloudkms.signerVerifier` on that one crypto key) goes to the
  issuer function's role or service account only. The module computes the public JWK set (`public_jwks`) from the key,
  and the API's `errtraq` entry takes it as `jwks: signerPublicJwks()`, the one module output a platform config may
  carry. A key rotation is a second signer and both keys in the list.
* **Cloudflare** has no KMS: the signer is `signer-secret` over a Worker secret declared on the issuer Worker's script
  only. This is weaker custody (the issuing code can read the key) and is documented as such.
* **GitHub or Google sign-in for the web UI (GH, opt-in).** The one human-facing part (decision D14 narrows D3):
  `tokenIssuer.signin` mounts a minimal OpenID provider at `{publicUrl}/signin` (discovery, `authorize`, a GitHub
  `callback`, `token`; CORS for the configured UI origins only), so the UI signs in with its ordinary OIDC client against
  `{publicUrl}/signin` (the stack implies it: `uiConfigOf`). The issuer signs in with a GitHub App (client secret and PKCE),
  reads the user, the primary verified email and only the organization and team memberships its rules name, and
  turns them into one organization and its scopes (`resolveSignin`: union within one organization, no match or two
  organizations refused). It issues an ordinary Errtraq access token (`sub` `github:<id>`, plus `name`, `email`,
  `preferred_username` for display; 8 hours by default) and an ID token carrying the UI's `nonce`, so the API is
  unchanged. Stateless: the UI's request crosses GitHub's round trip AES-GCM sealed (`sealingKey`) in GitHub's
  `state` and bound to the browser by a `__Host-` cookie, and the authorization code is a sealed, PKCE-bound value
  that lives 60 s (not single-use without a store). The GitHub token is dropped in the callback. The machine
  endpoints keep their rules. Google (`signin.google`, alone or beside `signin.github`) works the same way behind the
  `Upstream` seam: endpoints and keys from Google's discovery document, the user from its ID token verified by the
  API's own verifier (RS256, audience, `iss` with or without the scheme, the issuer's own nonce), and rules on
  `domain` (the `hd` claim, Workspace accounts only) or a verified `email`. Plan and remaining slices:
  [GITHUB_SIGNIN_PLAN](.agents-docs/LTM/auth-jwt-and-grants.md#historical-sources). With both providers `/signin/authorize` validates the request as always and
  then serves an issuer-hosted chooser (no script, hashed style, `no-store`, `frame-ancestors 'none'`) whose links
  re-enter `/signin/authorize` with the validated request plus `provider=<configured provider>`, so nothing new is
  trusted; the choice is sealed into the state (`p`) and the callback completes with that upstream. A rule's optional
  `provider` pins it; it is required with `email` when both are configured.

### Release role (R2)

Sourcemap uploads (`sentry-cli`, [RELEASE_UPLOAD_PLAN](.agents-docs/LTM/release-uploads.md#historical-sources)) can be served by an optional **`release` role**: a
function role in `FUNCTION_ROLES` and `ALWAYS_SPLIT_ROLES` (never grouped with `api`, or the point is lost), HTTP-exposed on
its own origin like `issuer`, and enabled by the manifest flag `supportsRelease` (Lambda, Cloud Run, Workers, Kubernetes;
standalone has no role). sentry-cli refuses a base URL with a path, so the origin is a host of its own, never a prefix.

* **App.** `createReleaseApp` in `packages/http` is the API app restricted to the release surface and whoami (every other
  path 404), with the API's auth settings, no UI and no CORS.
* **The API beside it.** With the role in the plan the API keeps release reads and answers release writes with a 403 naming
  `releaseUrl` (`releaseElsewhere`, from `plan.release`, so the refusal holds even when no URL is known). The API's blob rows
  are read only on every platform: bundle write and delete are `release` rows (store `read`, `write`, `metadata-delete`; blob
  `read`, `write`, `delete`). The API's former milestone rows for bundle blob write never granted anything and were removed
  (owner decision), so on Lambda and Cloud Run an upload through the API fails and the role is required there.
* **SQL.** The `release` per-role user holds what the auth path and the release tables need; `StackShape.release` narrows the
  `api` user to SELECT on those tables.
* **Where the API learns the origin.** Lambda and Cloud Run: the operator-supplied `releaseUrl` (a function URL or a service
  in the same resource block would make Terraform reference itself), pasted from the `release_url` output after the first
  apply or a custom domain. Cloudflare: derived in the module from `exposure.release`. Kubernetes: `exposure.releaseHost`
  (or `releaseUrl`), delivered to the API workload only.
* **What the split protects.** Lambda and Cloud Run: the blob write grant is real, and the host sits outside IAP (public, like
  the issuer). Cloudflare: a host outside Access, which never trusts an Access assertion on the release Worker; R2 bindings are
  whole-resource, so the API keeps write. Kubernetes: its own host and SQL user, but one shared S3 key pair, so the grant is not
  a credential boundary and the API's refusal is the only barrier there; the ingress needs `proxy-body-size: 4m` for chunk
  uploads.

### Deployed bootstrap

Bootstrap (migrations, the first organization, project and DSN key, and the bootstrap
secret holding the DSN only) has two paths that share one idempotent implementation in core
(`bootstrapDeployed`). The direct path runs `errtraq bootstrap` from the operator's machine with
the operator's AWS credentials (environment keys first, otherwise the SDK profile chain: `AWS_PROFILE`, SSO, `credential_process`, assume-role; resolved in the CLI only, never in Lambda bundles); it needs network access to the store. When the store is reachable
only inside the VPC, the AWS Lambda platform offers an optional function role, `bootstrap`
(`awsLambda({ roles: [..., "bootstrap"], bootstrapSecretName })`), and `errtraq bootstrap --remote`
invokes it synchronously through the Lambda Invoke API (signed with `aws-signing`, no SDK).

The role is operator-invoked only: no function URL, queue trigger or schedule. It is never grouped
into `shared` (core always gives it its own physical function), shares the platform's VPC
placement, and its requirement rows are store and KV `read` and `write`, which is exactly what the
bootstrap repository calls need (project IDs come from the KV counter). For DynamoDB these are
the ordinary table policies; for Postgres IAM the same connect grant every runtime role has. Its
only other IAM statement, created by the `lambda-app` module, allows `secretsmanager:CreateSecret`,
`PutSecretValue`, `UpdateSecretVersionStage`, `DescribeSecret` and `GetSecretValue` on
`arn:...:secret:<bootstrapSecretName>-??????`, the one secret name fixed in the platform config and
delivered as `ERRTRAQ_BOOTSTRAP_SECRET_NAME`. The function creates the secret with its value
(create-or-read, so concurrent and repeated runs converge) and nothing secret passes through
Terraform. `BootstrapVault.replace` (a compare-and-swap on the expected document) is used only
when the stored document names this deployment's stack and org and a project that the store knows
as deleted (`ProjectStore.getAny` returns a record with `deletion`): the bootstrap run then
publishes the new project's DSN instead of failing. An unknown project, another stack or org, or
an unreadable document still fails closed. On AWS the swap moves `AWSCURRENT` with
`RemoveFromVersionId` set to the version that held the expected document; the `PutSecretValue` and
`UpdateSecretVersionStage` actions exist for it.

The request accepts only non-secret fields (`orgSlug`, `projectSlug`, `ingestUrl`, optional
tighter `rateLimits`; unknown fields are refused) and is validated with the local path's rules,
with retention and rate limits checked against the stack baked into the artifact. The response is
a summary of ids, slugs and created-or-existing flags; failures return a scrubbed error document
(fixed text, or the stack's own messages) and log only the error class and a short code. The
operator needs `lambda:InvokeFunction` on that one function and, to read the DSN,
`secretsmanager:GetSecretValue` on the secret.

For Postgres IAM, the `postgres({ mode: "iam", ..., adminSecret })` selection accepts a stack
variable holding the ARN of a Secrets Manager secret with administrator credentials (`username`
and `password`, the RDS-managed master secret format). Core models this as a store capability
`admin` with no policy output, delivered as a secret binding to the bootstrap role alone; runtime
roles never receive the binding or the read grant. With it, the store's `migrate()` first connects
as the administrator over verified TLS, idempotently creates the IAM user (`CREATE ROLE ... LOGIN`,
`GRANT rds_iam`, connect, schema and existing-table privileges, identifiers quoted), then migrates
as the IAM user. Migrating as the IAM user makes it the owner of the tables, so later migrations
need no further grants and the administrator credentials are used only for role administration.

### Archive role and container image on AWS (M4i, D6)

Selecting an archive on a function platform adds a seventh, always-split function role, `archive`
(validation adds it to the platform's roles the way grouped recording adds `record`; naming it
without an archive is an error). It runs the per-project archival worker, the archive planner and
the archive-side housekeeping and erasure (scheduled as the `erasure-worker` job when the stack has a `subjectIndex`, M4k3), because the DuckDB engine, the
per-project lease and every archive write grant belong in one place. Core routes accordingly, only
on function platforms (the single-process platform keeps hosting everything in one process):

- `archive.project` is produced and consumed by `archive` instead of `consumer`. A physical queue
  has one event-source mapping, so validation rejects a queue that carries `archive.project`
  together with a topic of another function: the SQS queue must be per-topic. The SQS descriptor
  gives the `archive_project` queue batch size 1, maximum concurrency 5 and a 1800 s visibility
  timeout (six times the archive role's 300 s timeout; the worker stops starting batches at 60% of
  its timeout and continues through a message to itself).
- The `archive-planner` and `retention` cron jobs run on `archive` (the `retention` job's
  housekeeping needs the lease and the engine); `retention` is the stack's housekeeping entrypoint and
  runs the tasks the stack has: statistics and event retention (no archive), archive housekeeping
  (with an archive) and subject-index maintenance (with a `subjectIndex`). Without an archive it is
  scheduled on `cron` on every function platform and runs the full sweep there, the same code
  as the single process: statistics bucket expiry (`stats.expiry === "explicit"`), events past each
  project's `retentionDays` bounded per tick (`maxEventsPerProject`, 500 by default; the next tick
  continues) with their overflow payloads (event first, blob second), and the index maintenance when
  there is a subject index. The sweep needs only ports every store already has (`scanOlderThan`,
  `deleteBatch`, `stats.deleteBefore`), so no capability check is involved; a store with native TTL
  (`ttl`) simply has no stats work. `erasure-worker` is scheduled on a function platform only when the stack has a
  `subjectIndex` section: on `archive` with an archive, on `cron` without one (M4k3). `project-delete` (`*/5 * * * *`)
  has the same host rule but no precondition, so it is scheduled on every function platform; its store rows are four
  features (`project-delete-scoped` / `-generic` for the `cron` role without an archive, `project-delete-archive-scoped` /
  `-generic` for the `archive` role): a store that declares `project-purge` (DynamoDB, Firestore) gets that one
  capability, any other keeps `read`, `write`, `delete` and `metadata-delete`, which the `archive` role gains. The job keeps
  the name `retention` so that cron triggers, scheduler resources and the standalone `cronJobs`
  names do not change.
- Requirement rows: `archive` gets store `read`, `write`, `delete`, primary blob `read`, `delete`,
  `list` (overflow payloads and the purge's prefix sweeps), the `archive-overflow` blob purpose `read`, `write`, `delete`,
  `list` (the batch manifests; `archive-overflow-purpose`, and where the blob adapter declares no such purpose the
  `archive-overflow-shared` row gives the primary purpose its `write` instead), and archive
  `read`, `write`, `delete`; `api` gets archive `read` (federated queries); `consumer` and `cron`
  hold no archive grant. The purge host always gets `list` and `delete` on the `subject-index` blob purpose when
  the adapter declares it. With a `subjectIndex` section `archive` also gets KV `read`, `write`, `delete`
  and the `subject-index` blob purpose (`read`, `write`, `delete`, `list`); `api` gets KV `read`, `write`;
  `consumer` and `record` get KV `read`; `consumer` gets the `subject-index` blob `write` (and, in the
  direct mode, store `delete` to purge a suppressed delivery's committed event); without an archive the
  `cron` role holds the worker's rows instead (KV `delete`, the `subject-index` purpose) and, for the
  `retention` sweep, store `delete` (feature `retention-cron`: every function stack without an archive;
  it already holds store `read`, and the overflow blob `delete` and `read`). The staging blob purpose and the archive KV rows are gone (staging was
  dropped, D5; the worker uses no KV).
- `archiveRetentionDays` is a stack-level option reaching the housekeeping job through the deployed
  plan.

The `archive` role, and the `api` role when an archive is selected (it reads through the same
engine), run from a Lambda container image instead of a ZIP; every other role stays a ZIP. With an
archive the `api` role must be split into its own function so the image never carries ingest.
`errtraq build` writes one `Dockerfile` for the stack: the Lambda Node base image for the
configured runtime (`--platform linux/arm64` by default, `imageArchitecture` in the platform
config), the pinned `@duckdb/node-api` binding, the `httpfs`, `avro` and `iceberg` extensions
installed through DuckDB itself into one directory (so they match the binding's DuckDB version and
platform) and then loaded once with autoinstall and autoload off, and each image function's bundle
at `<function id>/index.mjs`. Each function's image command (`<id>/index.handler`) selects its
bundle. The engine runs with `extensionMode: "preinstalled"`, that extension directory, a
`home_directory` under `/tmp`, DuckDB `memory_limit` 704 MB and two threads (`s3TablesArchive`
sets these); image function defaults are 1024 MB memory and 2048 MB `/tmp`
(`ephemeralStorageMb`), plus a 300 s timeout for the archive role. The S3 credentials come from the
Lambda execution role through the platform's credential provider (`awsCredentials` binding, which
carries `expiration` when the environment names one). ZIP packaging with bundled or run-time
installed extensions is rejected by design (init timeouts, egress to the extension host).

The `lambda-app` module creates the ECR repository (immutable tags, scan on push, a repository
policy that lets only this stack's functions pull) when a function is an image function, and takes
the pushed image as `image_uri` (platform config `imageUri`, normally a stack variable). Images
cannot exist before the repository: apply the repository first (`-target`), push, then apply the
rest. Nothing is built or pushed by Terraform. The S3 Tables table bucket and namespace come from
the `s3tables` module (`s3TablesArchive`); the engine creates the `events` table.

### Cloudflare Workers platform (M6g)

`packages/platforms/cloudflare` runs each physical function as one module Worker (`fetch`, `queue` and
`scheduled` handlers) built by `errtraq build` into a single ES module per function (esbuild for workerd:
no Node builtins resolve, so a dependency that needs one fails the build). The platform declares `authorization:
"bindings"` with binding-presence grants: a Worker has a D1, R2 or Queue binding (`ERRTRAQ_STORE_D1`,
`ERRTRAQ_KV_D1`, `ERRTRAQ_BLOB_R2`, `ERRTRAQ_QUEUE_<KEY>`) or does not, and the deployment view reports every
grant as whole-binding access. `fetch` serves the ingest and API apps (the apps add the SDK CORS headers; no
layer in front of a Worker does), `queue` hands the original `MessageBatch` to the `queue-cf` bridge (which
acknowledges or retries each message itself) and `scheduled` runs the cron jobs the Worker hosts whose schedule
equals the fired expression (jobs that share a schedule run together; any failure fails the invocation).
Recording is direct only (Queues give no ordering, so grouped mode and the `record` role are rejected).

An archive on Workers is the native one (M6k5; the DuckDB engine needs Node, so `archive-iceberg`'s DuckDB variant
is rejected by runtime). `r2CatalogArchive({ accountId })` selects the `archive-iceberg-native` variant
(`@moriyoshi/errtraq-archive-iceberg/workers`): Errtraq's own Iceberg committer and reader (`native/`) over a
warehouse R2 bucket reached through a binding (`ERRTRAQ_ARCHIVE_R2`, a bucket of its own, not the blob bucket) and the
account's R2 Data Catalog on it, v3 tables only. As on AWS, selecting an archive adds the always-split `archive` role
(the platform's `archiveRoleSettings` replace the AWS memory and timeout defaults with `cpuMs: 300000`): it consumes
`archive.project` from its own per-topic queue (batch size 1, so one project's budget per message), runs the
`archive-planner` and `retention` cron jobs (`0 * * * *`, `15 * * * *`) and, with a `subjectIndex`, the
`erasure-worker`; the `cron` Worker keeps `staged-recovery` and `bundle-cleanup`. The archive Worker's budget is
`DEFAULT_CRON_BUDGET_MS` (300 s), so its lease lasts 600 s, and its worker selects batches within the store's own
`batchLimits` (8 MiB of estimated event bytes, 10,000 rows; `ArchiveStore.batchLimits` is optional on the port, the
DuckDB-era default does not fit a 128 MB isolate). The table is created by the first write (`ensureTable`), never on a
cold start; before that every read is an empty archive. Housekeeping adds the orphan sweep (`ArchiveStore.sweepOrphans`,
optional on the port): once per tick, inside the lease of the first project that grants one, with a grace of at least
twice the budget plus 10 minutes (`ORPHAN_GRACE_MARGIN_MS`), because the catalog never removes the files of an attempt that
did not commit. The grants are the requirement rows of the AWS design (the `archive` role: archive read, write and
delete, the blob bucket's overflow and manifest rights and its queue; the `api` role: archive read), delivered as bindings:
the warehouse bucket, `ERRTRAQ_ARCHIVE_BUCKET`, `ERRTRAQ_ARCHIVE_CATALOG_URI` and `ERRTRAQ_ARCHIVE_WAREHOUSE`, and the
catalog's Cloudflare API token `ERRTRAQ_ARCHIVE_CATALOG_TOKEN` as a value secret the operator sets on each such Worker (a
token that can write the catalog on `archive`, a read-only one on `api`; it is never a Terraform input and not in
state). A binding cannot be read-only, so the API Worker's R2 binding is whole-bucket (the binding-presence model).
`infra/modules/cloudflare/r2-data-catalog` creates the bucket and enables the catalog
(`cloudflare_r2_data_catalog`, provider 5.29: `account_id` and `bucket_name` only; its `credential.token` is left unset so no
token reaches state). The provider does not export the catalog URI or the warehouse name and Cloudflare documents neither,
so the module derives `https://catalog.cloudflarestorage.com/<account>/<bucket>` and `<account>_<bucket>` and takes
`catalogUri` and `warehouse` as overrides; the owner-run probe (M6k0) must confirm both, the form of the locations the
catalog writes into metadata (the native store expects `s3://<bucket>/<key>`; `locationBucket` or a `LocationMapper` binding
adapts it) and whether the catalog accepts files written outside it. M6 closes on the local proof (Lakekeeper standing in for
R2 Data Catalog, Miniflare R2 for the bucket).

The Terraform module `cloudflare/worker-app` uploads the bundle (`cloudflare_workers_script`, `content_file`
plus a content hash), declares plain-text variables and resource bindings, attaches each queue consumer and
cron trigger beside its script, and turns the workers.dev route off for every script that the stack did not
expose explicitly (`exposure` per HTTP role: a custom domain on a zone or a workers.dev subdomain). Secrets are
never Terraform inputs: the operator sets `secret_text` bindings on each script (the module lists them in its
`secret_names` output and uses `keep_bindings`), and a `SecretSource` over the Worker's own bindings serves the
erasure suppression secret and peppers, whose stack identifiers are those binding names.

The web UI, Cloudflare Access and the browser origins are described under "Web UI hosting" and "Sign-in" (M6h).

The optional `bootstrap` role is a Worker of its own, reachable only on a hostname the operator configures and
only with `Authorization: Bearer <ERRTRAQ_BOOTSTRAP_TOKEN>` (at least 32 characters; absent or short fails
closed with 503, and the token is compared through SHA-256 digests). `POST /_errtraq/migrate` creates or upgrades
the store and KV schemas (`store.migrate()` and `kv.migrate()`, never on a cold start) and
`POST /_errtraq/bootstrap` does that and the idempotent project bootstrap, answering with the summary and the
DSN (the DSN document is kept in the D1 KV). `errtraq bootstrap --remote --service-url ...` and `errtraq migrate
--service-url ...` call these routes.

### Google Cloud platform (G0-G8)

`packages/platforms/cloud-run` runs each physical function as one Cloud Run service; one container image built by `errtraq build`
(Node bundles and a Dockerfile on a pinned Node base image; the operator pushes it) serves every function, and each service's own environment and bindings decide what it runs.
The platform declares `authorization: "iam"`: a binding document is a GCP IAM fragment
`{ role, resource, condition?, iam_database_user? }` and the `cloud-run-app` module binds it to the service account of the
function that holds the grant. Queue delivery is Pub/Sub push (`queue-pubsub`, push only, `delay: false`): the push
subscription carries an OIDC token for a push service account, and the handler checks Google's signature, the audience
(`custom_audiences`, the configured `oidcAudience`) and the expected service account itself, failing closed when a
binding is missing, on top of Cloud Run IAM as the first gate. Cron is Cloud Scheduler calling `/_errtraq/cron/<name>` with
its own service account; push and scheduler accounts have fixed ids so their addresses are known at plan time. The
`consumer`, `record` and `cron` roles default to internal-only ingress; `ingest`, `api` and `bootstrap` stay public
(authorization is the application's, as for HTTP on the other platforms). Cloud SQL services are capped at two instances.

Adapters: `store-firestore` (native Firestore, the DynamoDB design transposed: per-project subcollections, composite
indexes and field exemptions generated from the adapter, optional TTL policies; `recordEvents` supported) and `kv-firestore`
(a database of its own, counters by transaction), both over `firestore-rest` (REST, fetch only); `store-sql` Postgres in Cloud SQL
mode (IAM database authentication with the service account as a `CLOUD_IAM_SERVICE_ACCOUNT` user, TCP with a per-instance CA
or the unix socket; the TLS `serverName` is operator-supplied, the adapter does not read DNS names from the Admin API); `queue-pubsub`; `blob-gcs` (the JSON API over fetch, no HMAC keys). `gcp-auth` supplies access tokens
(metadata server, service account key, impersonation), the IAM signer and ID-token verification. Secrets come from Secret
Manager through the platform's `SecretSource`. Modules are `infra/modules/google/{gcs,pubsub,firestore,cloudsql-iam-access,
cloud-run-app,artifact-registry}`; project and region are always explicit stack inputs, never defaulted, and the provider
floor is `hashicorp/google` 8.0.0.

Alerts (M7d), the web UI (served from the API service's image) and Identity-Aware Proxy are described in their own sections.
**The archive tier on Cloud Run (M7g2, decision D9)**: the `archive` role is a service of its own (`supportsArchive: true`; request timeout
100 s, since the Pub/Sub ack deadline of `archive.project` is six timeouts and at most 600 s; one request per instance). It runs the
native Iceberg engine (`archive-iceberg-gcs`, runtime entry `archive-iceberg/gcp`: Errtraq's committer over a GCS JSON API
`BlobStore`, no DuckDB) against an Iceberg REST catalog that is the owner's lakekeeper-firestore on a private Cloud Run service
(`infra/modules/google/lakekeeper-firestore`: a Firestore database of its own, the warehouse bucket, `roles/run.invoker` only). The
archive and api services call the catalog with a Cloud Run ID token (audience: the catalog URL) and the bucket with their own access
token (`sts-enabled: false`, `gcp-system-identity`), both from the metadata server through the platform's `googleIdToken` and
`googleAccessToken` host bindings. The archive service holds the bucket roles `read`, `write` and `delete` and the invoker; the api
service `read` and the invoker (the invoker is part of `read` because every read goes through the catalog). The warehouse, namespace
and table are created by the archive service at first use (`ensureWarehouse`, idempotent), and `cloud-run-app` binds the module's
`projects/<p>/locations/<l>/services/<svc>` policy documents with `google_cloud_run_v2_service_iam_member`. Both Cloud Run and
Lambda use `composeRoleWorkers` in `packages/http`. A real-project run on 2026-12-06 verified catalog access, archival,
federated reads and subject erasure; its results and remaining limits are in `docs/content/docs/gcp/archive.mdx` and
[GCP_ARCHIVE_RUN_PLAN](.agents-docs/LTM/gcp-archive-lakekeeper-firestore.md#historical-sources). An archive stack in the GCP emulator lane remains open.
The design record is [GCP_PLAN](.agents-docs/LTM/gcp-platform-synthesis.md#historical-sources); the emulator gaps are `.agents-docs/LTM/GCP_EMULATOR_GAPS.md`. G8 (three real runs,
2026-11) deployed Firestore and Cloud SQL stacks with six split roles and grouped recording to a real project: ingest through
record, push token and ingress behaviour, Cloud SQL IAM and the per-instance CA, and the Firestore TTL lag (about 14 hours, so TTL
is a backstop only) were observed; the runs are recorded in `.agents-docs/LTM/gcp-real-runs-g8.md`.

### Kubernetes platform (K8s-a to K8s-g)

`packages/platforms/kubernetes` plus the hand-written Helm chart `infra/helm/errtraq` run the roles as long-lived pods.
`errtraq infra generate` writes the chart's values from the stack; the chart renders
a Deployment per workload, a CronJob per cron job, and a bootstrap Job. A workload whose only role is `cron` gets no
Deployment, since CronJobs borrow its command, environment and secrets. Backing services are the operator's: `queue-nats`
(JetStream), a SQL store (Postgres first), S3-compatible blobs and a KV; the chart also vendors quick-start subcharts for
Postgres, Valkey, NATS and an S3 store, which are not for production.

* **Authorization.** `authorization: "bindings"` with `bindingAuthorization: "presence"` and `presenceBindingKinds: ["env"]`:
  an environment or secret binding proves a role's use of a resource, as on Workers, and a queue producer binding may be of
  that kind. NATS queue names are literals, accepted through the platform's `literalQueueNamePattern`.
* **Bootstrap.** By default a Helm `pre-install,pre-upgrade` hook, so the store is migrated before pods that need it become
  ready. On a fresh install with any quick-start subchart, the chart instead renders an ordinary Job that retries until the
  database answers; upgrades use the `pre-upgrade` hook. `bootstrap.hook: false` uses an ordinary Job on upgrades too.
* **Probes** listen on a second port, so no public route exposes them; `/ready` reads the store, KV and blob store (the
  blob probe key must lie inside a purpose the blob adapter delivers, `cron/ready`). Pods start in parallel, so a first
  `ENOTFOUND` from a not yet ready headless Service is a start-up race that the Job or kubelet retry absorbs.
* **Archive.** The platform sets `dedicatedArchiveRole`, so an `archive` workload exists on a long-lived platform too (the
  archive jobs leave `cron`), and it runs under workload identity only: no static cloud key reaches an archive pod
  (`Binding.withheldFrom` keeps the blob key pair away from it, and `blob-s3` takes credentials from the
  `credentialProvider` of `aws-signing`: IRSA, EKS Pod Identity, or a projected audience-bound token exchanged with AWS STS).
  With an archive the event bucket must be on AWS S3 (a GCS warehouse is refused, and Lakekeeper vended credentials are not
  wired). The `api` workload of an archive stack uses the archive image too, because federated queries run the engine in
  the API process; the default ServiceAccount token is mounted on no pod except an opted-in issuer.
* **Issuer.** The `issuer` role is supported, with its own NetworkPolicy; mTLS client authentication terminates in the pod
  from Secret-mounted files.
* **Per-role database users** (next section) apply here, with the chart giving each dedicated workload its own credential.
* **Verification.** The lane installs the chart with the quick-start subcharts into a run-named namespace of a configured
  local cluster (context and image delivery are configuration, never the current context). Archive pods are not started
  there, because a local cluster has no workload identity: the lane renders the archive release and applies it with a
  server-side dry run. See "Opt-in and emulated lanes".

### Per-role database users (K-D7)

Capabilities cannot tell the roles that share a grant apart (the consumer, API and cron roles all hold store `read`), so
core carries two binding flags: `Binding.dedicatedTo` delivers a credential only to a function whose roles are exactly
that role (and to bootstrap, which provisions it), and `withheldWhenDedicated` removes the shared credential from such a
function. A function hosting several roles keeps the shared one. On Postgres each of the seven roles can then connect as
its own least-privilege user: bootstrap creates the users and re-grants the matrix on every migration from a static
table in `store-sql` (`rolePrivileges(role, { archive })`, revoking first so stray grants converge; the stack shape
matters because, for example, cron keeps only bundle cleanup when an archive exists). The `api` user holds `select`, `insert` and `update` on `keys` (the delete request revokes the DSN keys; no
delete), and the project-delete host (`archive` always, `cron` only when there is no archive) additionally holds the
purge's deletes (`keys` in full, `issues`, the statistics, `releases`, `bundles`, `bundle_debug_ids`, `archive_states`,
`erasures`, `subject_manifests`) and insert/update on `projects` (tombstone). Ingest holds `select` on `keys` and
nothing else, which is why an ingest-only workload probes readiness with a key read rather than a project list. An
existing role with excess attributes is refused, and bootstrap refuses to continue when `PUBLIC` could still create in
schema `public`. The forms are `secret` mode (Kubernetes, Lambda, Cloud Run), RDS `iam` (one `rds-db:connect` per user
through `InfraDescriptor.rolePolicies`, users created through the `rds_iam` role) and Cloud SQL (the shared member's
blanket grants are narrowed per user). MySQL has the same forms with the same matrix (`mysql-roles.ts`): `secret` mode
takes one `mysql://` URI per role (`roleUsers`; bootstrap creates each user with `create user if not exists ...
identified by` and runs the converging grants), RDS IAM and Cloud SQL IAM. The password goes into a string literal,
because client-side escaping is unsafe under `NO_BACKSLASH_ESCAPES`, so a role password must be printable ASCII without a
quote or backslash; error 1227 (the owner cannot `CREATE USER`) is tolerated for users the operator created, and a
`GRANT` to a missing user reports `user-missing`. The notifier holds `FULL` on `kv_entries`, because it writes the
last-fired time of a rule to the durable KV facet and a KV write also sweeps expired rows. Workers has no per-role users. Only the Kubernetes lane has run the forms against
a live database; no cloud account has run the Lambda, Cloud Run, RDS or Cloud SQL forms. The matrix and the open items are in
`.agents-docs/LTM/PER_ROLE_DB_USERS.md`.

## Milestones

| | Scope | Proves |
|---|---|---|
| **M0** | Workspace scaffold, `core` ports + domain types, stack-config schema, `testing` contract suites, memory fakes | The abstractions |
| **M1** | Local standalone: `store-sql` (sqlite), `queue-memory`, `blob-fs`, ingest → consumer → issues, minimal API | End-to-end with real Sentry SDKs |
| **M2** | Completed: infra model, AWS HCL modules and generator; `validate/build/infra generate`, Lambda handler scaffolding and standalone container | The infra abstraction |
| **M3** | AWS runtime adapters, postgres dialect, deployed secrets and real deployment | First cloud target |
| **M4** | Archive: REST catalog client, DuckDB engine, archival job, federated query, erasure requests with v3 deletion vectors; Lakekeeper+winterbaume in compose; engine spike | Hot/cold tiering |
| **M5** | Releases, chunk upload, artifact bundles, JS symbolication. M5a (done): the sentry-cli upload path. M5b (done): JS symbolication, bundle-cleanup cron. Cloudflare moves to M6 | sentry-cli compatibility |
| **M6** | Cloudflare: Workers platform, d1 dialect, `queue-cf`, R2, R2 Data Catalog. Done locally (2026-11-28, M6a-M6l): every adapter passes its contracts on Miniflare, real SDKs end to end, Terraform validated offline (`pnpm test:cloudflare-emulated`, `.agents-docs/LTM/CLOUDFLARE_EMULATOR_GAPS.md`); the owner ran the M6k0 probe and `.agents-docs/LTM/CLOUDFLARE_DEPLOY_RUNBOOK.md` section 11 in Cloudflare run 1 (2026-12-01 to 2026-12-04). Remaining real-account checks are recorded in the runbook and TODO. | Most constrained runtime |
| **G** | Done (2026-11, G0-G8): Google Cloud: Firestore store and KV, Cloud SQL for PostgreSQL, Pub/Sub, GCS, the Cloud Run platform, Terraform modules, three real runs, `pnpm test:gcp-emulated`; the archive tier came later (M7g2) | Second cloud |
| **UI/AUTH** | Done: web UI (UI-a to UI-i), JWT-only API, issuers, proxy auth, development issuer, hosting on AWS, GCP, Cloudflare and standalone | Product surface |
| **M7** | Done locally (2026-11-29): M7a-M7d alerts (rules on the project, stack-defined channels, `notifier` role: webhook, Slack, Discord, Teams; function platforms wired), M7e `kv-redis`, M7f the mysql dialect, M7h the Supabase recipe, M7i the libSQL store, M7j documentation. M7g2: the Cloud Run archive role on lakekeeper-firestore, D9 (native engine, GCS `BlobStore`, catalog module, `composeRoleWorkers`) was exercised on a real project on 2026-12-06; the BigLake probe M7g1 stays prepared and unrun. Open: the emulator archive lane and owner probes (real Slack or webhook delivery from Lambda, Cloud Run and Workers; Upstash `EVAL`; mysql on RDS and Cloud SQL; Supabase pooler and JWKS; Turso) | Breadth where it is used |
| **K8s** | Kubernetes platform (`packages/platforms/kubernetes`, chart `infra/helm/errtraq`, `queue-nats`). Status: implemented, offline-verified (`pnpm helm:check`) and passing the local-cluster lane (K8s-d, `pnpm test:k8s-emulated`, run on a local k3s); K8s-e added per-role database users on every role, the `issuer` role (with opt-in mTLS) and the `archive` role under workload identity, and the platform is on `bindings` authorization with presence (K-D8). No real EKS or GKE cluster has run it, and the archive pods are only dry-run against a local API server. See "Kubernetes platform" and [KUBERNETES_DESIGN](.agents-docs/LTM/kubernetes-platform.md#historical-sources) | Self-hosted clusters |
| **Post-M7** | Done (2026-11 to 12): the token issuer (TI-a to TI-g), managed KV stack forms (ElastiCache Serverless, MemoryDB, Memorystore) with the durable KV group and `kv-nats`, the ALB exposure of the Lambda platform, per-role database users, and the real-account runs KV A to D and ALB-b 1 to 3 | Machine clients, managed KV, existing load balancers, least privilege |
| **M8** | On request only: Azure (blob-azure, Postgres with Entra, queue-servicebus, Container Apps, email channel), Vercel (after Vercel Queues leaves beta), the alert outbox | Remaining clouds |

First implementation round = **M0–M2** (plus `git init`).

## Verification

- **Contract tests** (`packages/testing`): one vitest suite per port (`activeStoreContract`,
  `queueContract`, `blobStoreContract`, `archiveStoreContract`, `kvContract`) run against every adapter;
  cloud adapters run against emulators (winterbaume for AWS S3, SQS and DynamoDB, Lakekeeper, the Firestore, Pub/Sub and GCS
  emulators, Miniflare for Cloudflare, real Postgres, MySQL, Valkey and sqld in containers). An adapter is "done" when its
  contract suite passes.
- **winterbaume as the local S3** (replaces MinIO; `winterbaume-server`, docs at
  winterbaume.pages.dev): it only supports **path-style** addressing on a custom endpoint, so
  `blob-s3` takes a `forcePathStyle` option, and Lakekeeper's warehouse, DuckDB
  (`s3_url_style='path'`) and the Terraform AWS provider (`s3_use_path_style`) are configured
  the same way. It also replaced DynamoDB Local and ElasticMQ (M3), so it is the one AWS emulator.
- **E2E (M1)**: `errtraq dev --stack local`, then a script using real `@sentry/node` and
  `sentry-sdk` (Python) with the local DSN: send exceptions, assert via API that issues group
  correctly, counts bump, and duplicate eventIds are idempotent (`pnpm e2e`; the Python SDK part is not
  automated yet, see `TODO.md`).
- **Infra-gen (M2)**: snapshot tests of generated `main.tf.json` per example stack;
  `terraform validate` on each generated root in CI; `errtraq validate` negative tests
  (e.g. a pull-only queue, the in-memory queue or `queue-nats`, with Lambda-only compute is rejected).
- **AWS (M3)**: `terraform apply` of `stacks/aws-dynamodb.ts` into a sandbox account, run the same E2E script against the function URL, `terraform destroy`.
- **Archival crash-safety (M4)**: a fault-injection test kills the worker after each of the six
  steps in turn, reruns it, and asserts no event is lost, none is duplicated in Iceberg, and
  the active store ends up empty below the cutoff; plus a late-event test (insert below the
  watermark, query before and after the next run).
- **Erasure (M4)**: seed events for two users across both tiers, submit an erasure request for
  one; assert (a) federated queries return nothing for that user right after `archive-masked`,
  (b) the snapshot contains Puffin DVs and no rewritten data files, (c) after `hardErase` +
  snapshot expiry, a decoding scan of every object under the table location (Parquet rows and
  statistics, Avro manifests, Puffin, table metadata) finds no occurrence of the user's email
  (on the native Workers archive at once after `hardErase` and `expireSnapshots`; on a v3
  table erased by the DuckDB engine only after catalog maintenance has rewritten the data files), (d) the other user's events are intact, (e) an erasure racing an in-flight
  archive batch still ends clean.
- **Archive (M4)**: seed events, run archival with a short cutoff, assert rows in Iceberg (query via DuckDB against Lakekeeper), assert a cross-watermark `listByIssue` returns a gapless, duplicate-free, correctly ordered page sequence.
- **Sourcemaps (M5)**: `sentry-cli sourcemaps inject/upload` against the local server, send a minified-stack error, assert symbolicated frames.

### Opt-in and emulated lanes

The default `pnpm test` needs no daemon, network or credentials. Each lane below is a separate command that starts its own
emulator or container and prints `SKIP` when the dependency (usually Docker) is absent.

| Lane | Command | Proves |
|---|---|---|
| Postgres, MySQL, libSQL, Redis | `pnpm test:postgres`, `test:mysql` (8.4 and `lts`), `test:libsql` (sqld), `test:redis` (Valkey 8.1) | the SQL dialects' store contracts (statistics, facets, grouped `recordEvents`, federation, archival, housekeeping) and `kvContract` against a real server |
| Supabase | `pnpm test:supabase` (`supabase start` through a pinned CLI, with the local pooler) | `blobStoreContract` on Supabase Storage's S3 endpoint through `blob-s3`, and the Postgres store (active store contract, concurrent migration and grouped writes) through Supavisor in transaction mode |
| libSQL in workerd | `pnpm test:libsql-workers` (sqld in Docker, Miniflare) | the libSQL store bundled for Workers, reaching sqld over `fetch`: migration, idempotent and racing writes, compare-and-set, batch rollback |
| AWS | `pnpm test:aws-emulated` (winterbaume), `infra:probe-emulated`, `infra:apply-emulated` | the Lambda platform, adapters and alerts against the emulator; the Terraform apply path |
| Cloudflare | `pnpm test:cloudflare-emulated`, `test:d1`, `test:cf-queue`, `test:r2`, `test:workers-smoke` | the Workers platform, D1, Queues, R2 and alerts on Miniflare |
| GCP | `pnpm test:gcp-emulated`, `test:firestore-emulated`, `test:pubsub-emulated`, `test:gcs-emulated`, `test:cloudsql-emulated` | the Cloud Run platform and each adapter against its emulator, including alerts and the UI |
| Archive | `pnpm e2e:archive` | archival, federated query and erasure against Lakekeeper and winterbaume |
| Web UI | `pnpm e2e:ui` | the Playwright cases of the UI against a built standalone stack (the GCP and Cloudflare lanes run their own UI cases) |
| Keycloak | `pnpm e2e:keycloak` | the built UI and API against a real Keycloak in Docker: Authorization Code + PKCE through its login form, sign-out through its end-session endpoint, a user with no grant (403), and client-credentials Bearer checks (accepted, no audience, changed signature) |
| Grafana plugin | `pnpm e2e:grafana-plugin` | Errtraq's own plugin built and loaded unsigned into Grafana 11.6: health, the three queries, a reduce expression (what alert rules evaluate), the editor rendering, and the forwarded identity of a user signed in through a fake OpenID provider Errtraq trusts, with the API-token fallback and a refused foreign token |
| Grafana | `pnpm e2e:grafana` | a pinned Grafana with the official Sentry data source in Docker, provisioned against `errtraq dev`: Save & test, the Issues, Events and Events Stats queries through Grafana's query API, and a refused query's detail reaching the panel |
| Alerts | `pnpm e2e:alerts` | the real SDK end to end: a new-issue and a regression alert reach a local signed receiver |
| Kubernetes | `ERRTRAQ_K8S_CONTEXT=<ctx> ERRTRAQ_K8S_IMAGE_LOAD=<docker-shared\|kind\|k3d\|registry> pnpm test:k8s-emulated` | the Helm chart with the quick-start subcharts and an S3-compatible store in a run-named namespace of a local cluster: rollout, the bootstrap Job and the pre-upgrade hook, the real SDK through port-forwards, a consumer killed mid-run losing no event, and one run of each CronJob. SKIPs unless a context is configured; never uses the current kubectl context |
| Infra | `pnpm infra:validate`, `infra:mutate` | `terraform validate` of every generated root (AWS, Google, Cloudflare, with and without alerts) and the mutation tests of the security contract |

Real-account runs (AWS M3h, G8, the Cloudflare probe M6k0, the GCP archive probe M7g1, real Upstash, Supabase and Turso checks) are
owner-run and tracked in `TODO.md`.
