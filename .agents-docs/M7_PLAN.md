# M7 plan: breadth, alerts and the remaining adapters

Written 2026-11-29 from CLAUDE.md, ARCHITECTURE.md, OVERVIEW.md, INFRA_MODEL.md, GCP_PLAN.md, M6_PLAN.md, TODO.md, the code on
`main` (13e3040) and the vendor documentation cited inline (fetched 2026-11-29; most vendor pages show no last-updated date, in
which case the date is the fetch date). This is a plan, not a design change: ARCHITECTURE.md stays canonical, and where this plan
differs from it the difference is called out in section 9. Nothing here was built, applied or run against a real account. Facts
marked UNVERIFIED were not confirmed by a fetched page and must be re-checked by the slice that relies on them.

## 0. Summary

- The "M7+" row is stale. Of its eleven adapters, **firestore, pubsub, gcs** and the **Cloud Run** platform and the **web UI**
  were built under the G, UI and AUTH slice names. **Not started:** mysql, turso, supabase, redis, nats, cloud tasks, service
  bus, azure, the Vercel platform and alerts. Cloud Run is built but has **no archive** (a real gap), and the `notifications`
  topic exists in core as a reserved route with no producer or consumer.
- Recommended M7 (nine slices, M7a to M7i): **alerts** (the one product feature every platform lacks), **kv-redis** (closes the
  documented hot-counter risk and serves every platform), the **mysql** dialect, a **GCP archive** probe and (conditionally) the
  Cloud Run archive role, a **Supabase recipe** (preset, guard, docs, no adapter), an optional **libSQL** store, and a closing
  documentation slice.
- Recommended **M8** (not started now): **Azure** as one cloud (blob-azure, a Postgres store with Entra, queue-servicebus,
  Container Apps) and **Vercel** (blocked on Vercel Queues leaving beta).
- Recommended **drop**: Cloud Tasks (already out in GCP_PLAN, and no native DLQ, no ordering, a 24 hour task-name block), NATS
  JetStream and Redis Streams queues (no platform needs them; standalone's durability is covered by `staged-recovery`), Cosmos DB.
- Owner decisions that **block the first slice (M7a)**: D1 alert scope, D2 rule storage, D3 channel model, D5 notifier role.
  The mysql slice (M7f) is blocked only by D8 and D10 and can start first if the owner wants.

## 1. Inventory

Status values: done, partial, not started. "Lane" is the opt-in emulator route; the default `pnpm test` runs the fakes.

### 1.1 The M7+ row item by item

| Row item | Status | Slice and commit | Proof (contract suites, lanes) |
|---|---|---|---|
| mysql | not started | none | none. `store-sql` has dialects sqlite, postgres (RDS IAM, Cloud SQL IAM) and d1 only |
| turso (libSQL) | not started | none | none |
| supabase | not started | none | the postgres dialect would carry it; no preset, guard or docs |
| firestore (store) | done | G3 156fa81, stats FS-stats f535bb1, size guard FS-txsize 340cc69 | `activeStoreContract` on the Firestore emulator (`pnpm test:firestore-emulated`); real-project runs G8 run 1 and 2 (2026-11) |
| firestore (KV) | done | G3b (`kv-firestore`) | `kvContract`, same lane; hot-key latency measured (TODO "Production readiness") |
| redis (KV) | not started | none | none |
| redis (queue), nats | not started | none | none |
| pubsub | done | G2 784d7b4 | `queueContract` fake and Pub/Sub emulator (`pnpm test:pubsub-emulated`); OIDC push verified in G8 run 1 |
| cloud tasks | not started, dropped by owner for now | GCP_PLAN section 0 | none |
| service bus | not started | none | none |
| gcs | done | G1 aafd5c7 | `blobStoreContract` against a fetch fake and fake-gcs-server (`pnpm test:gcs-emulated`) |
| azure (blob and the rest) | not started | none | none |
| Cloud Run platform | partial | G5 daf18b8 b72e2dc 8942ce0, G6 modules 7bde6e0, G7 d415603 71a0f50, G8 real runs | `pnpm test:gcp-emulated`; **no archive** (`supportsArchive: false`, TODO G-archive) |
| Vercel platform | not started | none | none |
| web UI | done | UI-a 10ce37a, UI-b 98084bf, UI-c d031e3f, UI-d 420aef9, UI-e/f e177416 00158bd, UI-g f9216cd, UI-h 730a3ee, UI-i 2b3fb63 5eb4c47; hosted on Cloudflare in M6h 1c01a39 | `pnpm e2e:ui` and Playwright; emulated stacks on AWS, GCP and Workers |
| alerts | not started, not designed | none | `notifications` is a reserved topic and feature flag in core (`stack-requirements.ts`), unused; `TODO(M5)` in `record-handler.ts` |

### 1.2 Built that the row does not name

| Item | Slice and commit | Proof |
|---|---|---|
| `store-dynamodb`, `kv-dynamodb`, `queue-sqs`, `blob-s3`, AWS Lambda platform | M3 | winterbaume lane (`pnpm test:aws-emulated`), three real-AWS runs |
| Cloud SQL for PostgreSQL mode of `store-sql` | G4 8dad59f, G8 run 2 | `pnpm test:cloudsql-emulated`, real run |
| `gcp-auth`, `firestore-rest` packages | G0 ee16c74, G3 | offline contract |
| D1 store, `kv-d1`, `queue-cf`, `blob-r2-binding`, Cloudflare Workers platform, native archive | M6a-M6l (c5d5c20, c7196e1, 8b59455, 22ceb26, 8a7ce66, 7ab956f, 27a7603, 2c8102a, 13e3040) | `pnpm test:cloudflare-emulated` (Miniflare, Lakekeeper); real account M6k0 and runbook section 11 are owner-run |
| `archive-iceberg` DuckDB and native engines, erasure, subject index | M4a-M4l, M6k, M6l | archive and erasure matrices, Lakekeeper + winterbaume lane |
| Releases, chunk upload, symbolication | M5a, M5b | `sentry-cli` fixtures, symbolication suite |
| JWT-only auth, issuers, proxy auth, Cloudflare Access | AUTH-a 7aee709, UI-e, M6h | auth suites, `pnpm e2e:ui` |
| The `docs/` site (fumadocs) | not a slice | stale: lists Cloudflare as planned and has no Cloudflare section |

## 2. Cross-cutting facts that shape the plan

- **Layering is unchanged.** Every new adapter exports `manifest`, `create`, `infra`; `core` and `http` stay free of `node:*` and
  SDKs. A fetch-only client is preferred wherever the service has an HTTPS API (as `blob-gcs`, `queue-pubsub`, `firestore-rest`
  did) because it bundles for Workers.
- **Port contracts to honour in every adapter:** `recordOccurrence` atomicity (one atomic operation per event), `MetaRepo` CAS on
  `version`, `EventRepo.put` idempotent on `(projectId, eventId)`, queue handlers at-least-once and idempotent on `eventId`, KV
  `increment` atomic with a TTL that applies only on creation and a non-integer value raising `InvalidCounterError`, and
  capability rejection instead of table scans.
- **Standalone durability is already handled.** The queue-memory fake is the only standalone queue (`dlq: false`), but ingest
  writes the envelope to the BlobStore before enqueueing (claim check) and the `staged-recovery` cron job re-enqueues staged
  envelopes. A durable local queue (Redis Streams, NATS) therefore buys little and is not in M7.
- **Hot counters.** `kv-firestore` carries a documented caveat (about one sustained write per second per document, an operating
  assumption) and the real run measured 200 concurrent increments of one key at p50 1.4 s, p95 2.4 s. A Redis KV is the
  structural answer (GCP_PLAN D5, COST_ESTIMATE line 90).

## 3. Service facts and port mapping for each not-started or partial item

### 3.1 MySQL dialect of `store-sql`

For: self-hosters and managed MySQL (RDS, Aurora, Cloud SQL, PlanetScale, TiDB); Kysely `MysqlDialect` plus `mysql2` (MIT).

Facts (MySQL 8.4 manual, fetched 2026-11-29 unless noted):
- Versions: Docker Hub lists 8.4.13.1 (`8.4`) and an `lts` tag of 9.7.4.1 (`9.7`), plus an `innovation` tag at 26.10.0.1
  (https://hub.docker.com/_/mysql). That 9.7 is an LTS comes from the tag name only; Oracle's announcement returned 403, so
  UNVERIFIED. The 9.7 notes list 9.7.4.1 on 2026-11-24 (https://dev.mysql.com/doc/relnotes/mysql/9.7/en/).
- `CREATE INDEX` has no `IF NOT EXISTS` (https://dev.mysql.com/doc/refman/8.4/en/create-index.html). The dialect's
  `createIndex` hook must check `information_schema.statistics` (or the migration ledger) first; the postgres and sqlite
  implementations do not carry over. MariaDB does support `IF NOT EXISTS` (https://mariadb.com/kb/en/create-index/) but MariaDB is
  out of scope.
- `INSERT ... ON DUPLICATE KEY UPDATE` reports 1 affected row for an insert, 2 for an update, 0 for a row set to its current
  values; with the `CLIENT_FOUND_ROWS` connection flag the unchanged case reports 1
  (https://dev.mysql.com/doc/refman/8.4/en/insert-on-duplicate.html). This is the changed-versus-matched issue in TODO: CAS on
  `version` and idempotent puts must not read `affectedRows` without pinning the flag (mysql2 exposes it as a connection flag;
  the exact option name is UNVERIFIED) and `didUpdate` must be tested for both.
- InnoDB default isolation is REPEATABLE READ (https://dev.mysql.com/doc/refman/8.4/en/innodb-transaction-isolation-levels.html);
  `recordOccurrence` must use explicit `SELECT ... FOR UPDATE` or conditional single statements, as the postgres path does.
- Index keys are limited to 3072 bytes for DYNAMIC rows at 16 KB pages, counted in bytes, so a `VARCHAR(768)` of utf8mb4 reaches
  it (https://dev.mysql.com/doc/refman/8.4/en/innodb-limits.html). The core identifier-limit rule (`withIdentifierLimits`)
  must be checked against composite keys.
- Byte-wise ordering: `utf8mb4_bin` is PAD SPACE (`'a '='a'`), `utf8mb4_0900_bin` is NO PAD, `VARBINARY` compares bytes
  (https://dev.mysql.com/doc/refman/8.4/en/charset-binary-collations.html). Timestamps and keys compared as strings need
  `VARBINARY` or `utf8mb4_0900_bin`; the dialect's `keyType` is a `RawBuilder`, so this fits the existing hook.
- `GET_LOCK` is session scoped, released only by `RELEASE_LOCK` or session end, and unsafe through transaction poolers
  (https://dev.mysql.com/doc/refman/8.4/en/locking-functions.html). The migration lock (`dialect.lock`) can use it on a dedicated
  connection, or a lock row; decide in the slice.
- No `RETURNING` (not fetched, UNVERIFIED but well known); statements that use it on postgres and sqlite need a read-back inside the
  transaction. The 65535-parameter prepared-statement limit is UNVERIFIED (the PREPARE page states none); set `maxParameters`
  conservatively (the D1 and postgres hooks already chunk).
- Managed IAM: Aurora MySQL tokens are SigV4, 15 minutes, TLS required
  (https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/UsingWithRDS.IAMDBAuth.html); Cloud SQL for MySQL uses an OAuth
  token as password, 1 hour, flag `cloudsql_iam_authentication`, 12,000 logins per minute per instance
  (https://docs.cloud.google.com/sql/docs/mysql/iam-authentication). Not in M7: password or external-secret connection only,
  like `postgres(variable(...))`.
- Workers: `mysql2` 3.13.0 or later works through Hyperdrive with `nodejs_compat` and `disableEval`
  (https://developers.cloudflare.com/hyperdrive/examples/connect-to-mysql/mysql-drivers-and-libraries/mysql2/, updated
  2026-04-21). Not in M7 (the Workers store is D1); the entry is Node only, runtime `node`.
- PlanetScale: foreign keys only in unsharded setups and `ON DUPLICATE KEY UPDATE` is rejected when cascade rules touch child
  tables (https://planetscale.com/docs/vitess/foreign-key-constraints); the schema must use no foreign keys (it does not today).
  The `@planetscale/database` HTTP driver (Apache-2.0) is a possible later transport; not in M7.

Port mapping: `recordOccurrence` in one InnoDB transaction (insert-if-absent event keyed by `(project, event)`, then insert or
update the issue with `count + 1`); a duplicate is detected by the primary-key insert affecting 0 rows under `INSERT IGNORE` or
`ON DUPLICATE KEY UPDATE pk = pk` with the flag pinned. `MetaRepo`: `UPDATE ... WHERE version = ?` with the matched-row flag.
Capabilities: `recordEvents: true`, `deleteBySubject: true`, `textSearch: false` (no FULLTEXT in M7).

Local route: `docker.io/library/mysql` pinned by digest, `pnpm test:mysql` modelled on `scripts/test-postgres.mjs` (random loopback
port, schema per contract instance, skip when Docker is absent), run against 8.4 and `lts`. Terraform: none in M7 (an external
database, no module, like the postgres standalone selection); managed modules (RDS, Cloud SQL for MySQL) are a follow-up.
New dependencies: `mysql2` (MIT), exact pin, `store-sql` only; Kysely's `MysqlDialect` is already part of the `kysely` dependency.

### 3.2 Supabase

Supabase is Postgres plus services (https://supabase.com/docs/guides/getting-started/architecture). For Errtraq it is **the
existing postgres dialect plus an auth preset and docs, not an adapter**:
- Connections (https://supabase.com/docs/guides/database/connecting-to-postgres): direct `db.<ref>.supabase.co:5432` is IPv6
  only on Free and Pro; the shared pooler session mode on 5432 supports prepared statements; transaction mode on 6543 forbids
  prepared statements, session `SET`, session advisory locks and LISTEN/NOTIFY. `store-sql` uses `dialect.lock` for migrations
  (advisory lock), so the guard is: refuse (or switch to a lock-table) when the URL is the port-6543 pooler, and say so.
- Auth: Supabase JWTs verify against `https://<ref>.supabase.co/auth/v1/.well-known/jwks.json`, `iss` `https://<ref>.supabase.co/auth/v1`,
  but the JWKS endpoint serves keys only for projects on asymmetric signing keys (RS256 or ES256); HS256 projects cannot be
  verified by a JWKS (https://supabase.com/docs/guides/auth/jwts). The `aud` claim is not documented there (UNVERIFIED; commonly
  `authenticated`). A `supabase` issuer preset fits the existing `issuers` model; it must require an explicit audience, as the
  GitHub preset does.
- Storage S3 (https://supabase.com/docs/guides/storage/s3/authentication, `.../compatibility`): endpoint
  `https://<ref>.storage.supabase.co/storage/v1/s3`, path style, SigV4, multipart and ListObjectsV2 implemented, no
  `Content-MD5` on PutObject and no versioning. `blob-s3` with `forcePathStyle` should work; the slice only runs the
  `blobStoreContract` against the local `supabase start` S3 endpoint if it is easy (`http://127.0.0.1:54321/storage/v1/s3`,
  region `local`, https://supabase.com/docs/guides/local-development/cli/getting-started) and documents it otherwise.
- Edge Functions: Deno, 256 MB, 2 s CPU, 20 MB CLI bundle, ports 25 and 587 blocked
  (https://supabase.com/docs/guides/functions/limits). Not a compute platform for Errtraq (the consumer's symbolication alone can
  exceed 2 s CPU). Supabase Queues (pgmq) and Cron are not adopted (a queue port adapter would be a new, unproven dependency).
- Terraform: the `supabase/supabase` provider exists; its resource coverage is UNVERIFIED. Nothing to provision in M7.

### 3.3 Turso and libSQL

- State: libSQL is maintained but new work is in the Rust "Turso Database", which is beta
  (https://github.com/tursodatabase/libsql, https://github.com/tursodatabase/turso). `@libsql/client` (MIT) has a
  `/web` build that works over fetch and lists Workers (https://docs.turso.tech/sdk/ts/reference), but its README steers new
  projects to `@tursodatabase/serverless` (https://github.com/tursodatabase/libsql-client-ts).
- Transactions: `batch` runs as one implicit transaction and rolls back on any failure; interactive transactions hold the write
  lock with a 5 second timeout (SDK reference above). Hrana over HTTP uses batons and idle streams close after an unspecified
  period (https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_3_SPEC.md). Limits of Turso Cloud were not found
  (limits page 404, UNVERIFIED). SQLite itself: RETURNING since 3.35.0, 32766 variables by default
  (https://www.sqlite.org/lang_returning.html, https://www.sqlite.org/limits.html).
- Fit: the D1 store already implements every atomic operation as a **single batch of conditional statements with versioned
  triggers**, which is exactly the shape `batch` offers. A libSQL dialect is therefore a second executor under `store-sql/d1`'s
  operations, not a new store. That is why it is cheap, and also why it should stay optional: the vendor's client direction is
  unsettled and there is no official Terraform provider (a community one, v0.2.3 of Sept 2024:
  https://beta.pkg.go.dev/github.com/celest-dev/terraform-provider-turso; "no official provider" is UNVERIFIED against the
  registry). The `infra` descriptor would have no module (an external database, like postgres standalone).
- Local route: `turso dev` (a local libSQL server on 127.0.0.1:8080, in memory unless `--db-file`,
  https://docs.turso.tech/local-development); a container image name is UNVERIFIED. Lane `pnpm test:libsql`, skip when absent.
- Dependency needing approval: `@libsql/client` (MIT), reason: the only maintained fetch-capable client; alternative, hand-written
  Hrana over HTTP (no dependency, more code).

### 3.4 Redis KV (`kv-redis`)

Facts:
- `INCRBY` raises on a non-integer or out-of-64-bit value and a missing key counts as 0 (https://redis.io/docs/latest/commands/incrby/);
  `INCR` leaves an existing TTL untouched and `EXPIRE ... NX` (7.0.0) sets a TTL only if none exists
  (https://redis.io/docs/latest/commands/expire/). `INCRBY` then `EXPIRE NX` in `MULTI`/`EXEC`, or one `EVAL` Lua script, is
  atomic; two bare commands are not (a crash leaves a key with no TTL). That matches the KV contract (TTL applies on creation, a
  live key keeps its TTL, a non-integer raises).
- Licensing: Redis 7.2.x and earlier BSD-3-Clause, 7.4 to 7.8 RSALv2 or SSPLv1, 8.0 and later RSALv2, SSPLv1 or AGPLv3
  (https://redis.io/legal/licenses/). Valkey latest 9.2.1 (2026-11-26) (https://valkey.io/download/); its license text is not on
  that page (UNVERIFIED). Local tests pin `valkey/valkey` or `redis:7.2-alpine` (https://hub.docker.com/r/valkey/valkey,
  https://hub.docker.com/_/redis), never a default `latest`.
- Transports: **Upstash** exposes a REST API usable from Lambda, Workers and anywhere with fetch; `/multi-exec` is atomic (no
  WATCH), `/pipeline` is not; scripting is marked supported but `EVAL` is not named (https://upstash.com/docs/redis/features/restapi,
  UNVERIFIED for EVAL), pricing $0.20 per 100K commands (https://upstash.com/pricing/redis). **TCP** from Node: node-redis is
  recommended over ioredis, which is best-effort maintained (https://github.com/redis/ioredis); Workers TCP sockets exist
  (`cloudflare:sockets`, https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/, modified 2026-11-19) but client
  libraries on them are UNVERIFIED. Managed: ElastiCache (Valkey, Redis OSS), MemoryDB
  (https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/VersionManagement.html); Memorystore page not reachable (UNVERIFIED).
- Port mapping: `increment` is a `MULTI` of `INCRBY` plus `EXPIRE key ttl NX` (REST: `/multi-exec`); `get`, `put` (`SET ... EX`),
  `delete` (`DEL`); logical expiry needs no extra check because Redis expires keys itself; `put` over a counter resets it.
  `InvalidCounterError` maps from the `ERR value is not an integer` reply. No store or queue semantics change.
- Design: one adapter with two transports, a fetch-based REST transport (no dependency, Workers-safe, runtimes `node` and
  `workers`) shipped first and a TCP transport (node-redis) second and optional. Infra: an `infra` descriptor with **no module**
  (external endpoint and a secret reference for the token or URL, via `SecretSource`), plus an optional ElastiCache serverless
  module as a follow-up. Local route: Valkey container for TCP; for REST a fetch fake (default) and, opt-in, an Upstash-compatible
  proxy if one is easy (UNVERIFIED which); lane `pnpm test:redis`. Contract: `kvContract` plus a concurrent-increment case.
- Dependency needing approval: `redis` (node-redis, MIT) for the TCP transport only. None for the REST transport.

### 3.5 Redis Streams and NATS JetStream queues, and Cloud Tasks (recommend drop)

- **Redis Streams** (https://redis.io/docs/latest/commands/xreadgroup/, `.../xpending/`, `.../xautoclaim/`): consumer groups,
  pending list with a delivery count, `XAUTOCLAIM` (6.2.0) for redelivery. No delay, no DLQ, no per-key ordering natively; XNACK
  (8.8.0) and the CLAIM option of XREADGROUP (8.4) are Redis 8 only (https://redis.io/docs/latest/commands/xnack/), so a portable
  design uses `XPENDING` and `XAUTOCLAIM`. Trimming can drop entries still pending (the payload reads nil). The port needs
  emulation for delay (sorted set), DLQ (count check, then `XADD` to a dead stream and `XACK`) and `per-key-serial` (shard by key
  hash with one consumer per shard). A pull source needs a long-lived process: standalone only.
- **NATS JetStream**: pull consumers, `max_ack_pending` default 1000, `Nats-Msg-Id` deduplication, a max-deliveries advisory
  (`$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.<stream>.<consumer>`) that carries `stream_seq` but not the body, so a DLQ is an
  emulation that listens to a transient advisory (https://docs.nats.io/reference/jetstream/advisory/max-deliver,
  https://docs.nats.io/nats-concepts/jetstream/consumers, https://docs.nats.io/reference/jetstream/api/headers). Message size 1 MB
  by default (https://docs.nats.io/running-a-nats-service/configuration). Clients `@nats-io/*` v3 with WebSocket via `wsconnect`
  (https://github.com/nats-io/nats.js); Workers compatibility UNVERIFIED. A Terraform provider `nats-io/jetstream` exists
  (https://github.com/nats-io/terraform-provider-jetstream). Image: `nats -js` (https://hub.docker.com/_/nats).
- **Cloud Tasks** (https://docs.cloud.google.com/tasks/docs/quotas, `.../dual-overview`, `.../creating-http-target-tasks`): at
  least once, no ordering, **no native DLQ**, 1 MiB tasks, 30 day scheduling, `dispatchDeadline` 15 s to 30 min, retry settings per
  queue and not per task, and a task name stays blocked for up to 24 hours after deletion (which breaks deterministic
  `eventId`-named tasks). Only a community emulator exists (https://github.com/aertje/cloud-tasks-emulator). Cloud Tasks adds
  per-task delay and queue rate limiting that Pub/Sub push cannot; no Errtraq path needs either.
- Recommendation: **drop Cloud Tasks; defer both stream queues** (no platform is blocked by them, and standalone has
  `staged-recovery`). Revisit queue-redis only if a self-hosted multi-process deployment is requested.

### 3.6 GCP archive tier (the Cloud Run gap)

State: Cloud Run rejects an archive (`supportsArchive: false`, TODO G-archive) and GCP_PLAN D14 deferred the tier until the AWS
physical-erase path was proven (it is: M4l, M6l2). The engines that could serve it:
- **BigLake (now "Lakehouse for Apache Iceberg") REST catalog** (https://docs.cloud.google.com/biglake/docs/blms-rest-catalog):
  endpoint `https://biglake.googleapis.com/iceberg/v1/restcatalog` (regional form exists); Iceberg **v2 GA, v3 Preview**; Parquet
  only; `metadata.json` capped at 1 MB; table locations are chosen by the catalog (a random suffix, nested under the namespace
  path, `write.data.path` and `write.metadata.path` changes prohibited), so Errtraq cannot pick locations and registering existing
  tables is not documented; OAuth tokens last one hour; the page names no OAuth scope and does not say whether the REST endpoint
  itself is GA (UNVERIFIED). Credential vending is available in a vended-credentials catalog mode
  (https://docs.cloud.google.com/lakehouse/docs/credential-vending). Automatic compaction and snapshot expiry require **v2,
  copy-on-write and default paths** and are unavailable to Errtraq's v3 deletion-vector tables
  (https://docs.cloud.google.com/lakehouse/docs/table-options, a Preview page), so Errtraq would run expiry itself, which the 1 MB
  metadata cap makes mandatory. Whether v3 deletion vectors commit through the endpoint, and which commit requirements it accepts,
  are UNVERIFIED.
- **DuckDB** documents a BigLake recipe with a one hour bearer token (https://duckdb.org/docs/2.0/core_extensions/iceberg/catalogs.html);
  its GCS access is HMAC-key based, and how it would use vended GCS tokens is undocumented (UNVERIFIED).
- **Lakekeeper** has a GCS profile with service-account-key and "GCP system identity" credentials (the Cloud Run runtime service
  account), `roles/storage.objectUser`, and downscoped token vending (https://docs.lakekeeper.io/docs/0.13.x/storage/). Lakekeeper on
  Cloud Run with Cloud SQL, v3 and deletion-vector support in current releases, and any local GCS emulation for it are UNVERIFIED
  (fake-gcs-server is a JSON-API emulator with no documented Lakekeeper link).
- **Recommendation:** probe first. The native engine (pure JS, fetch, a BlobStore) is the least moving parts on Cloud Run if it
  can commit v3 through the catalog; a self-hosted Lakekeeper on Cloud Run is the best-documented fallback but adds a stateful
  service. The owner-run probe (M7g1) answers, in order: v3 table creation and a deletion-vector commit with
  `assert-ref-snapshot-id` and `assert-table-uuid`; table location control; the OAuth scope and whether a Cloud Run service
  account token is accepted; vended credentials with `blob-gcs`; BigQuery reading v3. M7g2 is conditional on that result.
- Local route for M7g2: the existing Lakekeeper + winterbaume lane stands in for the catalog and object store (the engine code
  depends on the REST protocol and a BlobStore, not on GCS); GCS-specific behaviour stays a real-account follow-up.

### 3.7 Azure (recommend M8, one cloud)

- **Blob Storage** (https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob, updated 2026-03-26): Put Blob overwrites
  unconditionally (matches the port), 5,000 MiB single shot, blocks up to 4,000 MiB and 50,000 blocks, `If-None-Match: *`
  gives create-only (412 otherwise), List Blobs has `prefix`, `marker`, `maxresults` (max 5,000) and an opaque `NextMarker`, in an
  order documented as alphabetical with upper case first (https://learn.microsoft.com/en-us/rest/api/storageservices/list-blobs,
  updated 2026-11-03; UTF-8 byte order not stated, the contract's ordering case will decide). Auth by Entra bearer (managed
  identity, https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-azure-active-directory), Shared Key or SAS,
  all usable from fetch. Azurite emulates Blob, Queue and Table (https://learn.microsoft.com/en-us/azure/storage/common/storage-use-azurite,
  updated 2026-11-26); the image name and supported API versions are UNVERIFIED. Terraform `azurerm` is at v5.15.0
  (2026-11-24, https://api.github.com/repos/hashicorp/terraform-provider-azurerm/releases/latest); storage resources not fetched.
- **Service Bus** (https://learn.microsoft.com/en-us/azure/service-bus-messaging/message-transfers-locks-settlement, updated
  2026-10-13): peek-lock with lock duration up to 5 minutes, `MaxDeliveryCount` default 10 then the built-in DLQ
  (https://learn.microsoft.com/en-us/azure/service-bus-messaging/service-bus-dead-letter-queues, 2026-07-22), duplicate detection on
  `MessageId` (Standard and Premium, 10 minute default window, up to 7 days), sessions for per-key FIFO (a `SessionId` is then
  mandatory on every message of the entity, https://learn.microsoft.com/en-us/azure/service-bus-messaging/message-sessions, updated
  2026-10-30), 256 KB messages on Standard (1 MB over HTTP on Premium), scheduled enqueue. REST send and one-message peek-lock
  receive exist (https://learn.microsoft.com/en-us/rest/api/servicebus/send-message-batch, `.../peek-lock-message-non-destructive-read`),
  but session receive over REST is UNVERIFIED and **there is no push delivery of bodies**: Event Grid only signals "messages
  available" on Premium (https://learn.microsoft.com/en-us/azure/event-grid/event-schema-service-bus). So it is a pull queue and needs
  a long-lived consumer (Container Apps with a KEDA scaler). The emulator is AMQP only, Docker, 256 KB, no persistence
  (https://learn.microsoft.com/en-us/azure/service-bus-messaging/overview-emulator, updated 2026-09-19), so a fetch-REST adapter
  could not be tested against it: the AMQP route needs `@azure/service-bus` (a dependency and a Node runtime).
- **Store:** Azure Database for PostgreSQL flexible server with Entra tokens as the password (user tokens up to 1 h, managed
  identity up to 24 h, https://learn.microsoft.com/en-us/azure/postgresql/security/security-entra-concepts, updated 2026-09-06) is
  the cheapest path: the postgres dialect and contract suite apply. Cosmos DB for NoSQL is a new adapter whose transactional batch
  is limited to one logical partition, 100 operations and 2 MB (https://learn.microsoft.com/en-us/azure/cosmos-db/concepts-limits,
  updated 2026-08-25), the Linux emulator is "vNext" preview with no range or composite indexes yet
  (https://learn.microsoft.com/en-us/azure/cosmos-db/emulator-linux, updated 2026-10-07); drop it. Azure SQL: not researched.
- **Compute:** Container Apps scale to zero, KEDA `azure-servicebus` scaler, cron and event Jobs
  (https://learn.microsoft.com/en-us/azure/container-apps/scale-app, updated 2026-05-20; `.../jobs`, updated 2026-09-16); maps to
  the Cloud Run platform. Functions Flex Consumption supports Node 22 and 24, but the Service Bus extension is unsupported in
  its container-image preview mode (https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-plan, updated
  2026-11-19). `azurerm_container_app_job` exists; `azurerm_container_app` presumably does (UNVERIFIED).
- An Azure cloud is five to seven slices (provider family in core and infra-gen, secret source and token delivery, blob, store
  wiring, queue, platform, modules). It is a milestone of its own: **M8**, only on owner demand.

### 3.8 Vercel (recommend M8, blocked)

- Functions: 4.5 MB request body by default (20 MiB opt-in beta), Fluid compute 2 to 4 GB, durations 300 s (Hobby) and 800 s
  (Pro, 1,800 s beta) (https://vercel.com/docs/functions/limitations, 2026-08-24). Cron Jobs call a function path with a
  `CRON_SECRET` bearer header; delivery is best effort, may be duplicated or missed, no retries, production only, and the feature
  is flagged legacy (https://vercel.com/docs/cron-jobs/usage-and-pricing, 2026-07-15; `.../manage-cron-jobs`, 2026-08-11).
- **Vercel Queues** exist in Beta: at-least-once, idempotency key on send, delays up to 7 days, visibility timeout up to 60 min,
  push to a function route or poll (https://vercel.com/docs/queues, 2026-09-03; `.../pricing`, 2026-08-12). DLQ and per-key
  ordering were not found (UNVERIFIED). Daemons (long-lived workers) are beta (https://vercel.com/docs/background-workers).
- Blob: overwrite is off unless `allowOverwrite: true`, SDK-documented, raw REST contract not on the page
  (https://vercel.com/docs/vercel-blob, 2026-08-26). Storage is by marketplace (Neon, Supabase, Aurora Postgres; Upstash Redis;
  https://vercel.com/docs/marketplace-storage, 2026-09-17). The `vercel/vercel` Terraform provider exists
  (https://raw.githubusercontent.com/vercel/terraform-provider-vercel/main/docs/index.md); resources and the Build Output API
  `.vercel/output` details are UNVERIFIED.
- Verdict: a Vercel stack would be a Postgres or Turso store, Upstash KV, blob via `blob-s3` or Vercel Blob, and either the beta
  Queues or an external push queue. Wait for Queues to leave beta and for the owner to pick the queue. It rides on M7e (Redis
  REST) and M7f or M7i (a store). Not in M7.

## 4. Alerts

### 4.1 What exists

Nothing is designed. The pieces present: `RecordResult { isNew, isRegression }` from `recordEvent`/`recordEvents`; the reserved
`notifications` topic (producers `consumer`, consumer `consumer`, feature flag `features.notifications`, milestone tag "M4") in
`stack-requirements.ts` and `stack-model.ts`; `TODO(M5): emit issue.created / issue.regressed through a durable notification
outbox` in `record-handler.ts`; ARCHITECTURE lines 303 and 557 ("notifications must not be advertised as exactly-once"); and
WEB_UI_DESIGN, which lists alert rules as out of scope "(a separate milestone)". Per-issue and per-window KV counters with an
exact first-attempt marker already exist for rate rejection and are the pattern to reuse.

### 4.2 What Sentry-compatible alerting means (documentation, fetched 2026-11-29)

- Sentry issue alerts have WHEN triggers (a new issue; an issue escalates; a resolved issue regresses; an issue is resolved; an
  event or issue activity), IF filters with an all, any or none qualifier (issue age, assignment, frequency such as number of
  events or users affected, category, priority, event level, tagged event, event attribute, latest release, release age) and THEN
  actions (notify a member or team, Slack, Discord, Teams, PagerDuty, Opsgenie, a custom webhook, ticket creation), with a
  per-issue throttle of 5 minutes up to 30 days (https://docs.sentry.io/product/alerts/create-alerts/issue-alert-config/, no date;
  the "Monitors > Alerts" rework is at https://docs.sentry.io/product/monitors-and-alerts/alerts/create-alerts.md). Frequency and
  event filters work only with the "new issue" and "event or issue activity" triggers.
- The project rules API `/api/0/projects/{org}/{project}/rules/` (create, update, list, delete) takes an integer `frequency` of
  5 to 43200 minutes and requires `actionMatch`; it is marked deprecated in favour of monitor and alert endpoints
  (https://docs.sentry.io/api/alerts/create-an-issue-alert-rule-for-a-project, from search results). The JSON schema of
  `conditions`, `filters` and `actions` is UNVERIFIED: the slice must read the OpenAPI file
  (https://raw.githubusercontent.com/getsentry/sentry-api-schema/main/openapi-derefed.json, over 10 MB, download with curl).
- Sentry's issue-alert webhook payload: `action: "triggered"`, `data.event` (`url`, `web_url`, `issue_url`, `issue_id`, `title`,
  `level`, `platform`), `data.triggered_rule`, `data.issue_alert`, `installation.uuid`; it is signed with HMAC-SHA256 hex over the
  raw body in `Sentry-Hook-Signature` (https://docs.sentry.io/organization/integrations/integration-platform/webhooks/issue-alerts/,
  `.../webhooks/`).
- Peers: Bugsink alerts on **new issue, regression and unmute**, with email per user and Slack, Mattermost, Discord, Teams,
  Telegram, Google Chat or a JSON webhook per project; it records delivery failures on the destination and re-validates webhook
  URLs on save and before each send (https://www.bugsink.com/docs/alerts/). GlitchTip alerts to email and webhooks (Slack-style
  URLs) per project (https://glitchtip.com/blog/2021-07-09-glitchtip-1-7, via search; its documentation page returned 404).
- Metric alerts, uptime and cron monitors, Seer, PagerDuty, Opsgenie and ticket creation are out of scope (transactions and
  sessions are dropped).

### 4.3 Which conditions Errtraq can serve with the data it keeps

Implementable: triggers new issue, regression, resolved; filters on event level, tags, environment, release, issue age (now minus
`firstSeen`), total count; a per-issue throttle; a windowed frequency ("N events in W minutes") through KV fixed-window counters
(one increment per matching event per frequency rule); channels webhook, Slack-compatible webhook, Discord and Teams webhooks.
Not implementable now: users affected (needs a distinct-user sketch; TODO has "actual distinct-user counts"), percent of sessions,
escalating (Sentry's is forecast based; at most a documented count-threshold approximation), assignment and issue owners (there
is no assignee), priority, category, release age (releases are stored, so possible later), de-escalation.

### 4.4 Design

**Rule model.** `AlertRule { id, name, enabled, trigger: "new-issue" | "regression" | "frequency", frequency?: { events, windowSec },
filters: { levels?, environments?, releases?, tags?, minIssueAgeSec? }, channels: string[] (names), throttleSec }`. At most 20 rules per
project, 16 KiB serialised. Rules live on the `Project` record as `alertRules?: AlertRule[]`, the precedent being
`Project.rateLimits`: no new repository method, so no change in the six stores beyond the stored project JSON (SQL project row,
DynamoDB item, Firestore document). Writes are last write wins through `ProjectRepo.put`; a `rulesVersion` check in the API
rejects stale edits (409) at the application level. (Alternative AlertRepo and its cost are in D2.)

**Channels are operator-defined in the stack** (`stack.alerts.channels: { <name>: { type: "webhook" | "slack" | "discord" | "teams",
urlRef: <secret identifier>, signingSecretRef?: <secret identifier> } }`). Rules reference channel **names** only. API and UI users
therefore cannot make the server fetch an arbitrary URL, which removes the SSRF surface that OWASP's cheat sheet says is
otherwise hard to close (allow lists are unfeasible for webhooks, deny lists are bypass prone; resolve and pin the IP, block
private, link-local and metadata ranges, no redirects, re-validate on every send:
https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html). Even so the sender
enforces: https only (loopback and plain http only in tests), no IP literals, no `localhost` or metadata hostnames, no redirects,
5 second timeout, 64 KiB body cap. URLs are secrets (Slack revokes leaked webhook URLs:
https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks) and arrive through `SecretSource`, never Terraform.

**Where evaluation runs: inline at record time, no cron.** The role that learns `isNew` or `isRegression` evaluates the project's
rules in memory: the direct consumer after `recordEvent`, the record handler after `recordEvents` (so the `notifications` route
gains `record` as a producer; today it lists only `consumer`). For each matching rule it takes a KV marker:
`alert:sent:<ruleId>:<issueId>` incremented with `ttlSec = throttleSec`, only the call that returns 1 passes (the existing
first-attempt pattern); the frequency trigger increments `alert:freq:<ruleId>:<issueId>:<windowStart>` and fires when the result
**equals** the threshold (one atomic first crossing). A publish failure deletes the marker so a retry can fire again. It then
sends one small message on the `notifications` topic keyed `alert/<ruleId>/<issueId>/<trigger>/<eventId>`. KV cost is one
increment per matching event per frequency rule and one per transition; without frequency rules the cost is zero on ordinary
events. A hot issue on `kv-firestore` contends on the window key; this is a second reason for M7e. A cron job is not needed in
M7 (an "unresolved for N hours" digest would be a later cron).

**Delivery.** A `notifier` consumes `notifications`: loads project, rule and issue (and the event when needed), renders a payload
(generic JSON shaped after Sentry's issue-alert webhook so existing consumers parse it, signed with `Sentry-Hook-Signature` over
the raw body when a signing secret is configured, plus `X-Errtraq-Delivery: <message key>` for receiver-side dedupe; Slack, Discord
and Teams get their own minimal bodies: Slack `{"text": ...}` (about 1 message per second per channel, 429 with `Retry-After`,
https://docs.slack.dev/apis/web-api/rate-limits), Discord `content` of at most 2000 characters
(https://docs.discord.com/developers/resources/webhook), Teams through a Workflows webhook URL because the Office 365 connector
webhooks were retired in May 2026 and the message limit is 28 KB
(https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook, ms.date 2026-10-26)),
and sends it. A 2xx acknowledges; a 429 retries with the header's delay; a 5xx or timeout retries by the queue policy; other 4xx
acknowledge and log (a dead URL must not cycle). The DLQ holds exhausted deliveries. Failures are logged by class and channel
name, never by URL.

**Guarantee (honest statement).** Notifications are **at least once from the trigger the evaluating role observed**. A crash after
the store commit and before the publish loses that alert, because a redelivery sees `inserted: false` and no transition. Closing
that window needs a transactional outbox in the store's atomic record operation (the pattern:
https://microservices.io/patterns/data/transactional-outbox.html), a change to `recordEvent` in every store; recorded as D4 and
not in M7. No channel documents idempotency keys (Resend has `Idempotency-Key` for email, 24 hours,
https://resend.com/docs/api-reference/emails/send-email), so duplicates are possible and the delivery id is the dedupe hook.

**Email.** Out of M7 scope. Options when wanted: Amazon SES v2 `SendEmail` (SigV4 over HTTPS, usable with `packages/aws-signing`;
the sandbox allows verified recipients only, 200 per day and 1 per second,
https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html, `.../dg/request-production-access.html`), the
Cloudflare Email Service binding `env.EMAIL.send(...)` (Beta, modified 2026-11-24,
https://developers.cloudflare.com/email-service/), or an HTTP provider (Resend, Postmark). SMTP needs raw sockets that Lambda
and Workers do not provide in general. Email needs a recipient model (users do not exist) and a `ses:SendEmail` grant: an `email`
channel type is a second-wave addition in M8, not a new port.

**Shared-model changes (all in M7a):** `notifications` route gets producers `consumer` and `record` and the consumer `notifier`;
a new function role `notifier` (always split on function platforms, like `archive`, so the code that calls out to user-chosen
hosts never shares a function with ingest, and so egress and channel secrets are granted to it alone); requirement rows: the
notifier holds store `read` (project and issue), KV `read` and `write` is **not** needed by it (the markers are taken by the
producer), the `notifications` queue consume, secret reads for the channel refs; the producers hold KV `read`, `write` (when a
frequency or throttle rule exists) and the queue produce; milestone tag on the route changes from "M4" to "M7". The Lambda
function needs outbound internet (NAT) if VPC-attached; the module and the platform doc say so.

**API and UI.** `GET|POST /api/0/projects/{org}/{project}/rules/` and `GET|PUT|DELETE .../rules/{id}/` with a Sentry-shaped subset
(conditions and filters limited to the supported ids, `frequency` in minutes mapped to `throttleSec`, `actions` naming channel
names via the integration slot; unsupported conditions answer 400 with the supported list), and a UI screen under project
settings. Scope: rule writes need more than `event:write`; this is the UI-f scope-vocabulary decision (D6).

### 4.5 Recommended M7 scope

New issue, regression and frequency triggers; filters level, environment, release, tags, issue age; throttle; channels webhook,
Slack, Discord and Teams; stack-defined channels; at-least-once documented; API subset and UI; standalone, AWS Lambda, Cloud Run
and Workers wiring verified in the emulated suites. Not in M7: email, resolved trigger (cheap to add; recommend including if the
status-change path already has one hook), escalating, users affected, outbox, digest cron, a notifier per tenant.

## 5. Owner decisions

Blocking marks: **B** blocks the first slice M7a; **S** blocks the slice named.

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| D1 | Alert scope for M7 (4.5) | new issue, regression, frequency; webhook, Slack, Discord, Teams; email in M8 | **B** (M7a) |
| D2 | Where rules are stored: `Project.alertRules` (recommended), a new `AlertRepo` on `ActiveStore` (versioned CAS rows, a contract and six store implementations, DynamoDB keys and Firestore indexes), or stack-declared only (no API, redeploy to change) | `Project.alertRules`, version check in the API | **B** (M7a) |
| D3 | Channels: operator-defined in the stack with rules naming them (recommended), or per-rule URLs entered by API users (needs the full SSRF defence and an allowlist per deployment) | stack-defined | **B** (M7a) |
| D4 | Delivery guarantee: documented at-least-once with the rare crash loss (recommended), or an outbox written inside `recordEvent` in every store | at-least-once now; the outbox is M8 if asked | S (M7b) |
| D5 | Dedicated `notifier` role (recommended) versus the `consumer` role consuming `notifications` | dedicated role | **B** (M7a) |
| D6 | Scope vocabulary for rule writes (UI-f): new `project:write` or `alerts:write`, and whether `event:write` implies it | add `alerts:read`/`alerts:write`; none implied | S (M7c) |
| D7 | M7 adapter set: mysql, kv-redis, GCP archive probe, Supabase recipe, libSQL optional; drop Cloud Tasks, NATS, Redis Streams, Cosmos; Azure and Vercel to M8 | as stated | none |
| D8 | MySQL supported versions: 8.4 and the 9.7 `lts` tag; MariaDB and PlanetScale out (PlanetScale reversed on 2026-12-04 at the owner's request: the HTTP transport is wanted; not built yet: `@planetscale/database` is not in the local pnpm store, so it needs network, and Cloudflare documents PlanetScale as a Hyperdrive origin for the new `hyperdrive` mode, unverified); keys as `VARBINARY` | as stated | S (M7f) |
| D9 | GCP archive route after the probe: native engine on BigLake, or Lakekeeper on Cloud Run, or defer | decided by the M7g1 probe | S (M7g2) |
| D10 | Dependency approvals (section 7) | approve `mysql2` and `redis` (TCP) now; `@libsql/client` only if M7i is wanted | S (M7e, M7f, M7i) |
| D11 | Redis transport order: REST first (no dependency) then TCP | as stated | S (M7e) |
| D12 | Whether M8 (Azure, Vercel) is wanted at all | defer until a user asks | none |
| D13 | Include the `resolved` trigger | yes if the status-change path has one hook | S (M7a) |

**Owner decisions (2026-11-29).** D1: the recommended scope (new issue, regression, frequency; webhook, Slack, Discord, Teams;
email in M8). D13: the `resolved` trigger is in if the status-change path has one hook, as recommended. D2: `Project.alertRules`
with the API version check. D3: stack-defined channels. D4: at-least-once with the crash gap documented; the outbox is M8. D5: a
dedicated `notifier` role. D10: `mysql2`, `redis` (node-redis) and `@libsql/client` approved. D6, D7, D8, D9, D11 and D12 stay
as recommended until the owner says otherwise; D9 waits for the M7g1 probe.

**Owner decision (2026-11-30), D9.** Lakekeeper on Cloud Run, specifically the owner's `lakekeeper-firestore` (github.com/moriyoshi/lakekeeper-firestore: Lakekeeper with a Firestore catalog store, a GCS warehouse, a private Cloud Run service behind IAM, STS-vended GCS tokens; checked on a real sandbox project 2026-11-25). The catalog is deployed by Errtraq's own Terraform (a `google/lakekeeper-firestore` module, pinned to a released image), the way the S3 Tables catalog is on AWS; the archive role calls it with a Cloud Run ID token (`roles/run.invoker`). The BigLake probe (M7g1) is no longer needed for D9; it stays in the repo, unrun. Next: plan M7g2 against this route.

**First slice:** M7a needs D1, D2, D3, D5 and (for the trigger list) D13. If the owner prefers not to start with alerts, M7f (mysql)
needs only D8 and D10 and has no shared-model change.

## 6. Ordering and value

1. **Alerts (M7a-M7d).** The highest user value: every competitor (GlitchTip, Bugsink, Sentry) has it, nothing replaces it, and it
   works on every platform at once. It is also the only item that changes the shared model, so it goes first and alone.
2. **kv-redis (M7e).** Small, unblocks the documented hot-counter risk (Firestore KV, frequency alert windows), and is the
   storage prerequisite for Vercel. Independent of alerts; can run in parallel with M7b to M7d.
3. **GCP archive (M7g1 probe, M7g2).** Completes the GCP cloud (the only platform without an archive). The probe is owner-run
   (a real account) and gates M7g2; start the probe script early, implement later.
4. **MySQL (M7f).** Broad reach, bounded risk, a local Docker lane. Not urgent for any platform.
5. **Supabase recipe (M7h).** Hours of work, high perceived value, no adapter.
6. **libSQL (M7i, optional).** Cheap because of the D1 batch machinery; wanted for edge and Vercel stacks; held back by the vendor's
   client and infra uncertainty.
7. **M7j docs closure.**
Dropped or deferred: Cloud Tasks (dropped; reasons in 3.5), NATS and Redis Streams (deferred indefinitely), Cosmos (dropped),
Azure and Vercel (M8, section 8). These are "adapters for their own sake": no stack depends on them and the verification lanes
(AMQP-only Service Bus emulator, community Cloud Tasks emulator, preview Cosmos emulator) are weak.

## 7. Dependencies needing approval (none added by this slice)

| Dependency | Where | Reason |
|---|---|---|
| `mysql2` (MIT) | `store-sql` mysql entry, Node only | the only maintained MySQL driver Kysely's `MysqlDialect` takes |
| `redis` node-redis (MIT) | `kv-redis` TCP transport, Node only | RESP over TCP; the REST transport needs none; ioredis is best-effort maintained |
| `@libsql/client` (MIT) | `store-sql` libsql entry (M7i only) | fetch-capable libSQL client; alternative is a hand-written Hrana client |
| Docker images (test only) | `mysql` 8.4 and `lts`, `valkey/valkey` or `redis:7.2-alpine`, sqld or `turso dev` | opt-in lanes, pinned by digest; never default `latest` (Redis 8 is AGPL or source available) |
Alerts need no dependency (fetch, WebCrypto HMAC). Email providers in M8 would reuse `aws-signing` or plain fetch.

## 8. Slices

Rules for every slice (CLAUDE.md): contract first, default `pnpm test` offline, opt-in lanes skip when the service is absent,
`core` and `http` free of `node:*` and SDKs, the standard gate (`pnpm typecheck`, `pnpm lint`, `pnpm test`), one
`TODO(M7x)` comment where a later slice plugs in, no `terraform apply`, nothing outside the slice.

```
M7a -> M7b -> M7c -> M7d
M7e (independent; feeds M7b load notes)        M7f (independent)
M7g1 (owner probe, independent) -> M7g2        M7h (independent)       M7i (optional, independent)
M7a..M7i -> M7j
```

### M7a. Alert model and shared-model changes (needs D1, D2, D3, D5, D13)

- Scope: core types `AlertRule`, `AlertChannelConfig`; `Project.alertRules` with validation and the stored-JSON round trip in all
  stores (contract case: put and get a project with rules, a 20-rule and a 16 KiB bound); the pure evaluator
  `evaluateAlerts(project, transition, event, kv, clock)` with the KV marker and window logic; the stack section `alerts.channels`
  (zod, secret references only, rejected when `notifier` cannot run); the `notifier` role, the `notifications` route (producers
  `consumer` and `record`), requirement rows and validation, the feature flag turned on by a non-empty `alerts` section; platform
  manifests learn the role (standalone runs it in process; function platforms split it). The `TODO(M5)` in `record-handler.ts`
  becomes a call to the evaluator behind the flag; the direct consumer gains the same call.
- Files: `packages/core/src/{domain,alerts,stack-model,stack-requirements,stack-validation,stack-schema,consumer,record-handler}.ts`,
  `packages/testing` (new `alerts` suite and fakes), ARCHITECTURE updates.
- Suites: `activeStoreContract` extended (project with rules) against every store; a new `alertEvaluationContract` (new issue fires
  once; regression fires; a redelivered event fires nothing; throttle window; frequency crosses the threshold exactly once under
  concurrent increments; a failed publish releases the marker; a disabled or filtered rule does nothing); stack negative tests
  (alerts without a channel secret, notifier role missing).
- Gate: the standard gate plus `pnpm infra:validate` (the roots change) and snapshot updates.
- Dependencies: none. Size: one session, large; split the stack-model part off into M7a1 if the diff passes review size.

### M7b. Delivery: notifier, channels, standalone end to end (needs M7a, D4)

- Scope: the `notifier` handler consuming `notifications`; channel senders `webhook` (signed, Sentry-shaped payload), `slack`,
  `discord`, `teams` in a Workers-safe module (fetch and WebCrypto HMAC) with the URL policy of 4.4; retry classification (2xx, 429
  with `Retry-After`, 5xx, other 4xx); secret resolution through `SecretSource`; standalone wiring with an in-process notifier;
  local HTTP receiver test with real `@sentry/node` events producing a new-issue and a regression alert.
- Files: `packages/core/src/notifier.ts` or `packages/http` (decide by imports), `packages/platforms/standalone`,
  `packages/testing` (receiver fake, SSRF cases), `scripts/e2e-alerts.mjs`.
- Suites: `queueContract` unchanged; new `alertChannelContract` (payload shape, signature, timeouts, redirect refusal, private and
  metadata host refusal, 429 handling, body cap); the pipeline suite with the notifier.
- Gate: standard gate plus `pnpm e2e` extended. Dependencies: M7a.

### M7c. API and UI for rules (needs M7a, D6)

- Scope: the `/rules/` endpoints and scopes; Sentry's OpenAPI shape for the supported subset (download and read the schema first);
  the UI settings screen and a "recent notifications" note (no history store in M7, so only the rule list and last-fired time kept in
  KV under `alert:last:<ruleId>`, optional).
- Files: `packages/http` (api routes), `packages/core` (scopes, `auth-settings`), `packages/ui`, docs.
- Suites: `api` and auth suites extended, UI Playwright case. Gate: standard gate plus `pnpm e2e:ui`. Dependencies: M7a, D6.

### M7d. Platform wiring and emulated proof (needs M7b, M7c)

- Scope: AWS Lambda (`notifier` function, SQS per-topic queue for `notifications`, NAT or egress note, secret grants), Cloud Run
  (service, Pub/Sub subscription and push auth), Cloudflare (a notifier Worker, queue `notifications`, `secret_text` bindings),
  generated roots and mutation tests, the emulated suites (`aws-emulated`, `gcp-emulated`, `cloudflare-emulated`) each driving one
  alert to a local receiver.
- Files: `packages/platforms/*`, `infra/modules/**` (queues per topic), `stacks/*` examples, `scripts/*-emulated`.
- Suites: platform handler fixtures, `infra:validate`, `infra:mutate`. Gate: standard gate plus the three emulated suites.
- Dependencies: M7b, M7c. Real-account verification stays an owner follow-up.

### M7e. `kv-redis` (needs D10, D11)

- Scope: `packages/adapters/kv-redis` with the triple, the REST transport (Upstash REST compatible; `MULTI`/`EXEC` or `EVAL`
  decided by a fetch-fake test and, if available, a real call recorded by the owner), then the TCP transport (node-redis);
  `redisKv()` selection with secret references; `infra` descriptor without a module; contract run on a Valkey container
  (`pnpm test:redis`).
- Suites: `kvContract` plus concurrent increment, TTL-on-create, non-integer, overwrite-resets-counter, large key. Gate: standard
  gate plus `pnpm test:redis` when Docker is present. Dependencies: none (D10 for the TCP client).
- Closes: the hot KV counter item for stacks that choose it (the decision on window keys versus sharding stays with the owner).

### M7f. MySQL dialect (needs D8, D10)

- Scope: `store-sql/mysql` (`mysqlStoreDialect`, driver pool, `didUpdate` with the matched-rows flag pinned, index creation
  through `information_schema`, `VARBINARY` keys, a transaction-scoped migration lock), the `mysql()` stack selection (external
  database via a secret reference), a migration of the existing schema, `pnpm test:mysql`.
- Suites: the full `activeStoreContract` (statistics, facets, grouped `recordEvents`), federation, archival and housekeeping
  suites on the dialect, concurrent migration, two-pool writes, byte-order tests with trailing-space and non-ASCII keys, EXPLAIN
  checks like the postgres lane. Gate: standard gate plus `pnpm test:mysql`. Dependencies: none.
- Closes the TODO "Before adding a MySQL SQL dialect" item. Follow-ups: RDS and Cloud SQL IAM, Hyperdrive on Workers, a PlanetScale
  transport.

### M7g1. GCP archive probe (owner-run) and M7g2. Cloud Run archive role (conditional)

- M7g1 scope (an agent prepares, the owner runs): a probe script and runbook in the style of `M6K0_PROBE_RUNBOOK.md` answering the
  five questions of 3.6 against BigLake and, optionally, a Lakekeeper on Cloud Run; the native engine's `LocationMapper` and a
  `gs://` location form check. Output: a JOURNAL entry and D9.
- M7g2 scope (after D9): lift `supportsArchive` for Cloud Run, add the `archive` role (own service, Pub/Sub queue `archive.project`,
  Scheduler jobs, grants), the archive engine selection for GCP, the shared handler composition extracted from `aws-lambda`
  (the TODO says the duplication must go when the archive lands), the Terraform for the catalog route chosen.
- Suites: `archiveStoreContract`, the archival fault matrix and erasure matrix against the chosen engine on the local Lakekeeper
  lane, `pnpm test:gcp-emulated` with an archive stack, `infra:validate`. Gate: standard gate. Dependencies: M7g1 result.
  Real GCS behaviour remains a real-account follow-up.

#### M7g2 plan (2026-12-01, against D9: `lakekeeper-firestore` on Cloud Run)

Sources checked: the owner's catalog repo (README, DESIGN, DEPLOY, `deploy/terraform`, `firestore.indexes.json`: 34 composite
indexes, 16 single-field exemptions, one TTL policy on `idempotency_records.expire_at`), the S3 Tables route
(`archive-iceberg` stack and runtime, `infra/modules/aws/s3tables`), the native engine (`native/`, `workers.ts`: pure JS, a
`BlobStore` plus a `LocationMapper`, no DuckDB), `packages/gcp-auth` (`MetadataTokenSource.getIdToken(audience)`, cached) and the
Kubernetes archive role (K8s-e2). Facts about the catalog that the plan relies on, from its own docs: the allow-all authorizer
(Cloud Run IAM is the only gate, so the service must be private); the server ignores `Authorization`, so the Cloud Run ID token is
the only bearer needed; `LAKEKEEPER__BASE_URI` stays unset; `min-instances 1` and CPU always allocated (background task queues and
the cache change log); storage credentials must name the server's own identity (`gcp-system-identity`; keys are refused); a new
image needs `search indexes` re-run only when the indexes changed.

**Decisions**

1. **Engine: the native engine, not DuckDB.** The Cloud Run archive role uses `NativeArchiveStore` (the Workers committer and
   reader, Web APIs only) over a `BlobStore` on the warehouse bucket. Reason: DuckDB `httpfs` reaches `gs://` only through HMAC
   interoperability keys (a long-lived secret Errtraq would have to mint and store), and how the iceberg extension would use a
   vended GCS OAuth token is undocumented (see 3.6); the native engine needs no extension image, no DuckDB memory tuning, and
   already serves both the archive and the `api` federated read. It needs `runtimes: ["workers", "node"]` on its manifest in
   M7g2b (it already runs on Node; the cap is only declared).
2. **GCS data access: the role's own identity, `sts-enabled: false`.** The archive role's service account gets the bucket's
   `read`, `write` and `delete` custom roles from the catalog module (the `gcs` module's pattern), and the `api` role gets `read`.
   The warehouse is created with `"sts-enabled": false` and `"credential-type": "gcp-system-identity"`, so the catalog is only a
   metadata service and the client reads and writes data with its own access token (metadata server, `devstorage` scope). Reason:
   vended tokens add the STS API, a per-table refresh endpoint and a token the native engine would have to plumb into a
   `BlobStore`, for no gain when the role already holds least-privilege bucket grants; the grants stay in Terraform where the
   security contract checks them. The owner checked STS vending (true) on a real project; `false` (clients use their own
   credentials, DEPLOY.md step 6) is documented but unchecked there: a `(verify)` item for the owner-run check.
3. **Catalog deployment: `infra/modules/google/lakekeeper-firestore`**, one module like `s3tables`. Pinned released image
   (`image`, required: a digest, or a tag that is neither empty nor `latest`; the module builds nothing and the README says to build
   with the owner's `deploy/cloudbuild.yaml` into the stack's Artifact Registry repository). Private: `roles/run.invoker` only,
   granted through the module's `invoke` policy document to the archive and api service accounts (bound by `cloud-run-app` like
   every other grant) and to an operator `invokers` list. `ingress` is a variable, default `INGRESS_TRAFFIC_ALL` (the IAM gate the
   owner verified: 403 without a token), with `INGRESS_TRAFFIC_INTERNAL_ONLY` available once the callers have VPC egress; internal
   ingress is not the default because the Errtraq services have no VPC egress unless the stack configures one. Its own service
   account (`roles/datastore.user` conditioned to the catalog database, `roles/storage.objectUser` on the warehouse bucket).
   `min_instances` default 1, `cpu_idle = false`, 1 CPU, 1 GiB, as DEPLOY.md.
4. **Firestore: a separate named database `<name>-catalog`**, not a collection prefix in the store database. Reason: indexes and
   exemptions are per database and the prefix would multiply them in the store's database; the catalog's TTL and exemptions would
   mix with the store's; deleting or restoring one can not touch the other; the `firestore` module already names databases
   `<name>-<purpose>`. The module creates the indexes with `google_firestore_index` and `google_firestore_field` from a copy of the
   owner's `firestore.indexes.json` shipped inside the module (`indexes.json`, tied to the image version by the README and a test
   that counts 34 indexes and 16 field entries), overridable with `indexes_json` for a different image. Index builds take minutes
   (`timeouts.create = 60m`), as in the `firestore` module.
5. **Warehouse bucket** `<name>-<project>-archive` in the module (not the `gcs` module: a different layout, no purpose prefixes):
   uniform access, public access prevention enforced, no versioning and no soft delete (erasure must remove the only copy, the
   `gcs` module's rule), `force_destroy` only when disposable. Custom roles `read` (`get`, `list`), `write` (`create`, `delete`,
   since an overwrite deletes) and `delete` on the bucket, as binding documents `policies.<capability>.primary`.
6. **Warehouse bootstrap: by the archive role at first use**, as `ensureTable` does on AWS, not by the module. Reason: the
   management calls (`POST /management/v1/bootstrap`, `POST /management/v1/warehouse`) are HTTP against a private service, so
   Terraform would need `local-exec` with the operator's gcloud token (impure, not testable with a mock provider, `terraform
   apply` order problems on a first run); the Cloud Run job variant adds a second image and a second service account. The
   archive role already holds `run.invoker`. M7g2b adds an idempotent `ensureWarehouse` to the catalog client (bootstrap: ignore
   "already bootstrapped"; create the warehouse with the bucket, `key-prefix`, `sts-enabled: false`, `gcp-system-identity`; 409 is
   success), run before `ensureTable`, with the module's `bucket_name`, `warehouse` and `key_prefix` outputs delivered as
   bindings. The module README carries the equivalent `curl` runbook for an operator (the same text as DEPLOY.md step 6).
7. **Auth to the catalog: Google ID token, audience = the catalog service URL**, from the metadata server
   (`.../identity?audience=<url>&format=full`), cached and renewed by `gcp-auth`'s `MetadataTokenSource` (it parses the JWT
   expiry). The platform (`cloud-run`, which already owns `gcp-auth`) builds the token source and passes it as the archive
   binding `googleIdToken(audience)`; `archive-iceberg` takes a function, never a cloud SDK, never `gcp-auth`. Config:
   `catalog.auth = { type: "google-id-token", audience? }`, the audience defaulting to the catalog URI's origin (the Cloud Run
   service URL; a custom domain needs the explicit audience). M7g2a adds the auth variant and the binding; the metadata-server
   wiring is M7g2b.
8. **`gs://` location mapping: `gsLocationMapper({ bucket })`** in `native/blob-io.ts` next to `s3LocationMapper`, same contract:
   `gs://<bucket>/<key>` in and out, a foreign bucket rejected (a catalog handing out another bucket can never make the writer put
   an object outside the warehouse), `s3://` and `gcs://` refused. Lakekeeper's GCS profile produces `gs://<bucket>/<key-prefix>/...`,
   so the keys keep the prefix and the warehouse `BlobStore` is bucket-wide. M7g2a.
9. **A GCS warehouse `BlobStore`** (`native/gcs-warehouse.ts`, M7g2b): the subset the native store uses (whole-object put, range
   get, head, ascending list, delete) over the JSON API with `fetch` and an access-token function, in the same shape as
   `R2WarehouseBlobStore`. `blob-gcs` cannot be imported (adapters never import each other, and its purpose prefixes reject a
   catalog-owned layout). The token function is a second platform binding (`googleAccessToken(scopes)`).
10. **The Cloud Run `archive` role (M7g2b)**: the `archive` role name already exists in the platform's enum; the work is the
    service, the topic, the jobs and the grants (below). `supportsArchive` turns true and the TODO `G-archive` closes.
11. **Shared handler composition (M7g2b)**: `aws-lambda` `createHandler` (`handler.ts`, 615 lines) and `cloud-run` `createHandler`
    (`app.ts`) duplicate the role dispatch (api, consumer, record, cron, archive, notifier). Extract the composition that does not
    touch the transport (the `roles` to workers wiring: archival worker, planner, retention, erasure worker, subject-role checks,
    `stackArchive` default, `archiveInvocationTimeoutMs`) into `packages/http` as `composeRoleWorkers`, and keep the transport
    adaptation (`hono/aws-lambda` `handle`, Cloud Run's push envelope) in each platform. Files: new
    `packages/http/src/role-workers.ts` (+ test, moved from the two handlers' tests), edits to `packages/platforms/aws-lambda/src/
    handler.ts` and `packages/platforms/cloud-run/src/app.ts`, their `index.ts` exports. This touches the AWS handler, so it
    waits until the ALB session has committed.

**Infrastructure of the `archive` role (M7g2b)**

- `cloud-run-app`: the `archive` function (own service; `roles: ["archive"]`), the `archive.project` queue as the Pub/Sub topic
  `<stack>-archive-project` with a push subscription to it (the existing `queue_triggers` shape), the planner and housekeeping as
  Cloud Scheduler jobs (`cron_triggers` hitting the archive service, authenticated by the scheduler service account), the archive
  service's invocation timeout (`archiveInvocationTimeoutMs`) set from the Cloud Run request timeout. New policy `resource` form
  `projects/<p>/locations/<l>/services/<svc>` applied with `google_cloud_run_v2_service_iam_member` (the catalog's `invoke`
  document); the form table in `infra/modules/google/README.md` gains it.
- Bindings (env, purpose `primary`): `ERRTRAQ_ARCHIVE_CATALOG_URI`, `ERRTRAQ_ARCHIVE_WAREHOUSE` (warehouse name),
  `ERRTRAQ_ARCHIVE_BUCKET`, plus the module outputs for `ensureWarehouse` (`key_prefix`, `service_url` as the audience).
- Grants: archive role gets `read`, `write`, `delete` and `invoke`; api role gets `read` and `invoke`. The archive role's other
  grants (store, blob, queue produce for `archive.project`) follow the AWS requirement rows.
- Federated read (`api` role): needs the `read` bucket role (`get`, `list`; trim `list` only after the reader's calls are traced
  against a real bucket), `run.invoker` on the catalog, the same bindings and the `googleIdToken` and `googleAccessToken` host
  bindings. No write grant and no `ensureWarehouse` (the api role never bootstraps: a missing table reads as empty, as
  `WorkersArchiveStore.orEmpty` does).

**Tests**

- M7g2a (offline): `gsLocationMapper` unit tests; the `google-id-token` auth through the catalog client against a fake `fetch`
  (header carries the token, audience defaults to the origin, a rejecting provider surfaces `CatalogAuthError`, no token in
  errors); `createCatalog` with and without the binding; module `terraform test` with a mock provider (database, 34 indexes, 16
  fields, one TTL, service private and pinned, roles, outputs and policy documents, plan-time-known bindings); the shape snapshot;
  a mutation set (`scripts/infra-mutations-lakekeeper-firestore.json`).
- M7g2b: the existing `archiveStoreContract`, the archival fault matrix and the erasure matrix run against the native engine over
  the local Lakekeeper + winterbaume lane with `gsLocationMapper` swapped for `s3LocationMapper` where the lane serves `s3://`
  (the engine code depends on the REST protocol and a `BlobStore`, not on GCS); a `gs://` round trip against a fake GCS JSON API
  for the new `BlobStore`. `pnpm test:gcp-emulated` (Firestore, Pub/Sub, fake-gcs-server, Cloud SQL emulation as the lane has them)
  gets an archive stack for the wiring: the archive role starts, the push envelope reaches `archive.project`, and the archive
  store runs on the in-memory/winterbaume warehouse bound as `blobs`; the catalog itself (a Rust service on Firestore) is not in
  that lane unless the owner's emulator route (`tests/e2e`: Firestore emulator + storage-testbench) is added as an opt-in lane,
  which is out of scope here. `infra:validate` for the module and the example root `stacks/gcp-firestore-archive.ts`.
- Owner-run on a real project, after M7g2b: apply the module and a stack, build and push the image, then `ensureWarehouse`, an
  append, a federated query, a row delete (deletion vector), snapshot expiry, `hardErase`, and the catalog's 403 for an
  uninvited identity. Specific `(verify)` items: Firestore IAM condition on `roles/datastore.user`; `sts-enabled: false`;
  `write` without `delete` being enough; the `get`/`list` split.

**Slicing**

- **M7g2a** (this change, offline): the `google/lakekeeper-firestore` module (README, `tests/contract.tftest.hcl`), the shape
  snapshot, the mutation set; in `archive-iceberg`, `gsLocationMapper` and the `google-id-token` catalog auth with its binding.
  No platform, no `supportsArchive`.
- **M7g2b**: `GcsWarehouseBlobStore`, `ensureWarehouse`, a `gcsCatalogArchive()` descriptor (`archive-iceberg/gcp` entry: module,
  bindings, the `googleIdToken` and `googleAccessToken` wiring from `gcp-auth`), `cloud-run-app` changes, the Cloud Run archive
  role, `supportsArchive: true`, the handler extraction, `stacks/gcp-firestore-archive.ts` and its snapshot test, the emulated
  lane stack, the docs page and the architecture diagram, registering the module in `infra-security-contract` if wanted.
- **Owner-run real-project checks** after M7g2b (list above).

**M7g2b result (2026-12-01).** Done locally. Deviations from the plan above: (a) the catalog's `invoke` document stays, but the
`read` document now also carries `roles/run.invoker`, because the requirement rows have no `invoke` capability and both the archive
and api roles hold `read` (adding a row would have changed every archive selection); (b) the archive selection is
`gcsCatalogArchive()` with its own manifest `archive-iceberg-gcs` and runtime entry `archive-iceberg/gcp` (the native manifest keeps
its Cloudflare config and now says `runtimes: ["workers", "node"]`); (c) `queue-pubsub` gained `archiveAckDeadlineSec` (600, per-topic
mode), because the archive service's 100 s timeout needs a 600 s ack deadline while the other queues keep 180 s; (d) the plan's
`pnpm test:gcp-emulated` archive stack was not added (the generated entry cannot inject the catalog and bucket fakes; the wiring is
covered by the handler tests, the bundle build test and the contract suite over a fake GCS and catalog, and the native engine ran the
crash and erasure matrix on the local Lakekeeper lane); (e) real Lakekeeper 0.15 answers a second warehouse creation with 400
`CreateWarehouseStorageProfileOverlap`, not 409, and `ensureWarehouse` treats it as success only for the same warehouse name.

**Owner decisions needed:** none blocking. Defaults taken that the owner may overturn: `sts-enabled: false` with the role's own
identity (decision 2), `ingress` public-but-IAM-gated by default (decision 3), a separate Firestore database (decision 4), and
bootstrap by the archive role at first use (decision 6).

### M7h. Supabase recipe (small)

- Scope: `supabase` issuer preset (explicit audience, asymmetric-key note), the pooler guard in the postgres selection (port 6543
  refused with an actionable message, or the lock-table path if M7f's lock design is reused), an example stack and a docs page,
  `blob-s3` against Supabase Storage documented (`forcePathStyle`), a contract run against `supabase start` only if cheap.
- Suites: `auth-issuers` cases, postgres stack validation negative tests. Gate: standard gate. Dependencies: none.

### M7i. libSQL store (optional, needs D10)

- Scope: `store-sql/libsql` as a second executor under the D1 batch operations, `libsql()` selection, `pnpm test:libsql` on
  `turso dev` or sqld, runtime `node` and `workers`. Suites: the D1 store's contract set (statistics, facets, grouped
  `recordEvents`, federation, archival, housekeeping). Gate: standard gate. Dependencies: none beyond D10; skip the slice if the
  owner does not want it.

### M7j. Closure and documentation

- Scope: apply the section 9 corrections to ARCHITECTURE.md, OVERVIEW.md, the docs site (add a Cloudflare section, fix the
  adapters matrix and the planned table), the corrected milestone rows, TODO and JOURNAL entries; verify `pnpm typecheck`, `lint`,
  `test` on a clean tree. Dependencies: all earlier slices that were run.

## 9. M7 done criterion and what stays open

M7 is done when, with the default `pnpm test` offline and green and the opt-in lanes green where Docker is present:
- Verification, contract tests: `kvContract` passes against `kv-redis`; `activeStoreContract` and the federation, archival and
  housekeeping suites pass against the mysql dialect (and libSQL if built); the new alert suites pass; `archiveStoreContract` and
  the crash and erasure matrices pass on the Cloud Run archive engine (if M7g2 ran).
- Verification, infra-gen: generated roots for the notifier on AWS, GCP and Cloudflare pass `terraform validate`
  (`pnpm infra:validate`) and the mutation tests.
- Verification, E2E: the real SDK end-to-end shows a new-issue and a regression alert reaching a local receiver, signed.
- ARCHITECTURE.md describes alerts, the `notifier` role and the new adapters.

Stays a real-account follow-up (owner-run, like M6k0 and the M3h runs): alert delivery from a real Lambda, Cloud Run and Worker to a
real Slack or webhook endpoint; Upstash REST `EVAL` or `MULTI` behaviour; BigLake and real GCS archive behaviour (M7g1 itself);
mysql on RDS and Cloud SQL with IAM; Supabase pooler and JWKS on a real project.

### Proposed corrected milestone rows (replace the M7+ row)

| | Scope | Proves |
|---|---|---|
| **G** | Done (2026-11): GCP: Firestore store and KV, Cloud SQL for PostgreSQL, Pub/Sub, GCS, the Cloud Run platform, Terraform modules, three real runs (G0-G8), `pnpm test:gcp-emulated`; no archive tier (M7g) | Second cloud |
| **UI/AUTH** | Done: web UI (UI-a to UI-i), JWT-only API, issuers, proxy auth, development issuer, hosting on AWS, GCP, Cloudflare and standalone | Product surface |
| **M7** | Alerts (rules on the project, stack-defined channels, notifier role: webhook, Slack, Discord, Teams); `kv-redis`; the mysql dialect; the GCP archive tier (after the probe); Supabase recipe; optional libSQL store | Breadth where it is used |
| **M8** | Azure (blob-azure, Postgres with Entra, queue-servicebus, Container Apps, email channel) and Vercel (after Vercel Queues leaves beta), and the alert outbox if asked | Remaining clouds |

## 10. Places where ARCHITECTURE.md (and neighbours) are wrong, outdated or underspecified

1. Milestones: the M7+ row lists built items as future and omits G and UI/AUTH; replace as above.
2. Context (line 4 to 9) and "First cloud targets: AWS first, then Cloudflare": GCP is the second cloud actually built; add it.
3. Repository layout (lines 49 to 59): omits `packages/{aws-signing,gcp-auth,firestore-rest,ui,terraform-modules}`, the
   `kv-*` adapters, `blob-r2-binding`; lists `queue-redis`, `queue-nats`, `queue-cloudtasks`, `queue-servicebus`, `blob-azure`
   and `vercel/` as if they exist; the `store-sql` dialect line lists mysql, libsql and supabase as present. Mark them planned
   (M7 or M8) or dropped.
4. `docker/` line (59): says "postgres, mysql, winterbaume, lakekeeper, dynamodb-local, elasticmq, redis, nats"; the repository
   has `docker/archive` only (DynamoDB Local and ElasticMQ were replaced by winterbaume).
5. "Small ports" (line 277 to 278): "memory / Redis / DynamoDB / CF KV"; the Cloudflare KV was rejected, and `kv-firestore`,
   `kv-d1` exist. Correct to memory, DynamoDB, Firestore, D1, and Redis (M7e).
6. Layering diagram L0 (line 32): same adapter list; same fix.
7. Core pipeline (line 303) and the grouped-mode text (lines 556 to 560): "notifications remain a future feature" and "a reliable
   notification outbox is future work": replace by the alert section of this plan once accepted; state the at-least-once rule.
8. The `notifications` route and feature are reserved with milestone "M4" in `stack-requirements.ts`; update when M7a lands.
9. There is no GCP section: Cloud Run, Pub/Sub, GCS, Firestore KV, Cloud SQL IAM, `gcp-auth` and the push authentication are only
   mentioned inside "Web UI hosting". Add a "Google Cloud (G0-G8)" section parallel to "Cloudflare Workers platform (M6g)".
10. Line 1237: "(e.g. NATS pull queue + Lambda-only compute is rejected)"; there is no NATS adapter, so the negative test uses the
    memory queue; reword.
11. Verification: the Python SDK end-to-end check in "E2E (M1)" is not run anywhere (TODO "CI: run the Python SDK ...").
12. `ARCHITECTURE.md` line 1215 has the M6 row correct; the Verification section lists no Cloudflare, GCP, UI or auth lanes;
    add `pnpm test:cloudflare-emulated`, `test:gcp-emulated`, `test:firestore-emulated`, `test:pubsub-emulated`,
    `test:gcs-emulated`, `test:cloudsql-emulated`, `e2e:ui`.
13. `OVERVIEW.md`: Status says "Cloudflare (M6) is not [implemented]" and lists a `Scheduler` port that ARCHITECTURE says does not
    exist; the adapter row lists mysql, libsql, Redis, NATS, Azure as present.
14. `docs/content/docs/adapters/index.mdx`: lists Cloudflare as planned in M6 and has no Cloudflare section; mysql, libSQL,
    Supabase, Redis, NATS, Cloud Tasks, Service Bus, Azure and Vercel as "M7 and later".
15. Underspecified: the retry delay semantics of `Queue` (`delay: false` on Pub/Sub, FIFO SQS) should be stated in the port
    section; and the KV port should say that TTL is applied on creation only and that a `put` resets it (the code enforces both).

## 11. Open TODO items that belong in M7 (classification of all open items)

**M7 scope**
- "Before adding a MySQL SQL dialect ..." (line 62): M7f.
- "G-archive: Cloud Run rejects an archive ..." (line 243): M7g1, M7g2; and the duplicated handler composition.
- "Production readiness: hot KV counter on real Firestore" (line 254): M7e provides the alternative; the window-key or sharding
  decision stays an owner item.
- `TODO(M5)` notification outbox in `record-handler.ts`: M7a (the evaluator hook) and D4.
- "Web UI ... alert rules" out-of-scope note in WEB_UI_DESIGN: M7c.
- "UI-f: finer scope requirements" (line 306): D6, taken by M7c.
- "M6 follow-ups: the `queue-cf` dead-letter queue has no consumer, decide on alerting or a replay path" (line 95): the DLQ-depth
  alert is a later cron-based digest (not M7); record the replay decision in M7d's notes.
- "M6 follow-ups: `kv-d1` removes expired rows only on writes": M7e's hygiene note; small enough for M7a-adjacent cleanup if the
  owner wants it, otherwise other.
- Docs staleness (OVERVIEW, docs site, ARCHITECTURE corrections): M7j.

**Owner-run (real accounts, not agent work)**
M6i, M6k0, M6g, M6h and M6k5 follow-ups (Cloudflare real apply, probe, runbook section 11); M6 "D1 concurrency and limits" check;
M3h remaining real-AWS checks (lines 35, 41, 136, TTL expiry, Aurora IAM, contention above the account limit); M3h/M4 sortable
encodings and transaction limits on AWS (line 109); M4m (S3 Tables maintenance, least-privilege policies, container image checks,
lines 214 to 217); M4 spike items and hard-erase confirmation on S3 Tables (lines 49, 50, 66, 68); G8 items (lines 240, 241, 246,
255, 265); G-ui real IAP checks (line 324); FS-load on a real deployment (line 299) and Firestore transaction accounting (line
301); AUTH-a real-sentry-cli and CI-token checks (lines 334 to 336); UI-e ALB and Pomerium confirmation (309); DynamoDB `GSI13`
on a real account (302); G1 `pnpm test:gcs-emulated` hand run (225); the upstream winterbaume re-checks (276, 277).

**Owner decision (not M7)**
Publishing to GitHub Packages (line 179); UI hosting as a stack selection (line 292); web UI scheduling and IdP decisions (line
251, partly overtaken); EdDSA in the verifier (308); the legacy bundle inventory source (line 20); event `ttlEpoch` backstop and
retention policy (line 17); the G-ui IAP and sentry-cli split decision (325); a project-delete flow calling `purgeProjectArchive`
(213); retention validation in a project-settings API (128).

**Other follow-up (no milestone)**
Release and bundle items (30 to 32, 192, 317, 318); Sentry derived tags and distinct-user counts, short IDs (69, 304, 305);
tag-filter semantics (52); orphan envelope cleanup (60); snapshot-consistent pagination (61); the `aws4fetch` review (44); Python
SDK e2e (70); RDS Proxy log groups and the admin client's proxy option (184, 185); `blob-gcs` idle timeout and md5 (224); G5 build
script and lockfile (244); the M4k and M4k3 follow-ups (206 to 209, 220, 221); the M6 archive and codec follow-ups (101, 107);
standalone public API origin (320); the Terraform environment budget note (321); the raw JSON view note (319); the CloudFront
Function note (316); AUTH-a leftover DynamoDB and Firestore token items (333); `scripts/e2e.mjs` extraction (94); the Cloudflare
`infra:mutate` family (95, 102); the Cloud SQL IAM user retirement command (267); the DynamoDB and Firestore sweep items
(190, 191); the remaining M3h notes.

## 12. Text for the other documents (to be applied by the orchestrator)

TODO.md (append):
- [ ] M7 plan accepted: owner decisions D1 to D13 in `.agents-docs/M7_PLAN.md` section 5; D1, D2, D3, D5, D13 block M7a; D8 and D10 block M7f.
- [ ] M7a to M7d: alerts (rules on `Project.alertRules`, stack-defined channels, `notifier` role, webhook, Slack, Discord, Teams).
- [ ] M7e: `kv-redis` (REST transport first). M7f: the mysql dialect. M7g1: owner-run GCP archive probe; M7g2: Cloud Run archive role if D9 allows. M7h: Supabase recipe. M7i: libSQL store (optional). M7j: documentation closure.
- [ ] M8 (only on request): Azure cloud, Vercel (blocked on Vercel Queues beta), email alert channel, notification outbox.

JOURNAL.md (append): "2026-11-29 -- M7 plan": the M7+ row was stale (firestore, pubsub, gcs, Cloud Run and the web UI were built under the G, UI and AUTH names); decisions proposed: alerts first with rules on the project record, stack-defined channels (no per-rule URLs, SSRF), a dedicated `notifier` role, KV markers for throttle and frequency, at-least-once with the crash gap documented; drop Cloud Tasks (no DLQ, 24 hour name block), NATS, Redis Streams, Cosmos; Redis KV via a fetch-based REST transport first; MySQL needs `information_schema` index checks, a pinned found-rows flag and `VARBINARY` keys; BigLake REST catalog is v2 GA and v3 Preview with catalog-chosen locations and no maintenance for v3, so the GCP archive needs an owner probe; Service Bus has no push and its emulator is AMQP only; Vercel Queues are beta; Supabase needs no adapter (the 6543 pooler forbids advisory locks and prepared statements).
