# Archive, Retention and Erasure Synthesis

## Summary

An event is ingested into the active store, aged out by the explicit `retention` cron sweep (or, on archive stacks, moved first to an Iceberg table by the archival worker and then deleted from the active store), and read back through a federated `EventQueryService` that merges both tiers. Transient blobs (claim checks, envelopes, overflow payloads) leave by lifecycle rules (S3, GCS, R2) or by `blob-fs` expiry, not by a blob cron. A subject's data is erased by a ledger-driven worker that masks the active store, the archive (raw and HMAC selectors) and the subject index, then expires snapshots so the bytes physically leave; the one thing erasure cannot reach is an orphaned overflow payload, until its expiry. Canonical design: [ARCHITECTURE.md](../../ARCHITECTURE.md) ("Archival job", "End-user PII erasure").

## Included Documents

| Document | Focus |
|----------|-------|
| [iceberg-archive-and-erasure.md](./iceberg-archive-and-erasure.md) | M4a to M4i: archive port and worker state machine, federated query, REST catalog client, DuckDB engine, archive housekeeping, S3 Tables Terraform and the AWS archive role/image |
| [end-user-erasure.md](./end-user-erasure.md) | M4j to M4l, M6l: erasure ledger, reducer, Parquet `SubjectIndex`, engine and native erasure, raw-storage matching, when erased bytes leave |
| [retention-ttl-and-blob-cleanup.md](./retention-ttl-and-blob-cleanup.md) | Retention sweep on function stacks, deferred event TTL, blob cleanup by lifecycle rules |

Design docs: [../M4_PLAN.md](../M4_PLAN.md), [../SUBJECT_INDEX_DESIGN.md](../SUBJECT_INDEX_DESIGN.md), [../M3_BLOB_CLEANUP_DESIGN.md](../M3_BLOB_CLEANUP_DESIGN.md), [../ORPHAN_BLOB_SWEEP_DESIGN.md](../ORPHAN_BLOB_SWEEP_DESIGN.md), [../M4D_LOCAL_ARCHIVE_SPIKE.md](../M4D_LOCAL_ARCHIVE_SPIKE.md), [../DUCKDB_LAMBDA_SPIKE.md](../DUCKDB_LAMBDA_SPIKE.md), [../S3TABLES_DV_SPIKE.md](../S3TABLES_DV_SPIKE.md), [../M6J_WORKERS_ARCHIVE.md](../M6J_WORKERS_ARCHIVE.md).

## Stable Knowledge

### Lifecycle: active store to archive

- Issues are permanent; only events expire. Explicit `retention` deletes are primary; store-native TTL (`ttlEpoch`, `ttl-backstop.ts`) is a tested but unwired backstop. D14 (DynamoDB `ttl` delete strategy) is not implemented and the worker rejects `deleteStrategy !== "explicit"` with `UnsupportedQueryError`.
- `retention` runs on every platform. Function stacks without an archive schedule it on `cron` (stats bucket expiry, events past `retentionDays` bounded per project per tick, then overflow blobs, subject-index maintenance); `cron` holds store `delete` under feature `retention-cron`. On an archive stack the `retention` and `archive-planner` jobs run on the `archive` role, and the cron function refuses `retention` (handlers use `stackArchive` from `DeployedPlan.archive`, never their own roles).
- `deleteExpiredEvents` owns ordering for retention: event first, then the overflow blob. Erasure is the reverse (blob first, then event) so a crash cannot strand PII.
- Archive worker state machine: SCAN, COMMIT (CAS `committing`, then `ArchiveStore.append({batchId, dayRange, rows})`), MARK, DELETE, CLEAR. There is no staging (D5); the archive is the write-ahead record and DELETE reads ids back with `batchEventIds`. Resume of a `committing` batch uses the day-pruned `hasBatch`: true goes to MARK, false CAS-clears and rescans under the same batch id. Lease `until` = `now + 2 x invocationTimeoutMs` (15 min default), renewed by every CAS.
- Overflow blob keys cannot be recovered from the archive, so the worker writes a nonce-keyed manifest `archive-overflow/<batch>-<owner>-<n>.json` (keys only) before the COMMIT CAS; housekeeping sweeps manifests orphaned by a crash (manifests only, never the payloads they list).
- Format v3 from the start (D3): `rowDelete` is `deletion-vector` on v3, `position-delete` on v2; partition `day(received_at)`, sort `(project_id, issue_id, received_at)`, `write.delete.mode = merge-on-read`. Append is idempotent on the batch id (probe before every INSERT).
- Archive-side retention (`archiveRetentionDays`, stack-wide in `StackConfig`, D12) must exceed the project's `retentionDays` or the project is skipped with a warning. Housekeeping (`runArchiveHousekeeping`, inside the `retention` job, not a new cron name) runs per project: lag alarm (default 3 h, `alarm: "archival-lag"`), hard retention, manifest sweep, optional snapshot expiry. Every mutation goes through `ArchiveWorker.acquire` (busy lease = skip).
- Archive retention and project deletion are logical only (deletion vectors); rows remain readable by time travel until snapshot expiry and file removal. That is retention, not erasure.

### Federated reads

- `EventQueryService` (`packages/core/src/event-query.ts`) merges active store and archive by `(receivedAt, eventId)`, dedupes on `eventId`, and the public cursor holds only the last emitted key (scope `["fed", project, issue, from, to, order]`). The archive is queried when `from < archivedThrough` (or no `from`); rows between COMMIT and MARK are still in the active store, which is always queried. With no archive it is a pass-through.

### Blob cleanup

- Lifecycle rules, not a blob cron: age-check-then-delete races republish because claim keys carry a digest and are reused, and `BlobStore` has no mtime or conditional delete. S3 rules (verified accepted on real S3, expiry itself not observed): claims 30 days, overflow 37 days, envelopes 14, staging 7, multipart abort 7. Overflow rules are one per leading project-ID digit (`payloads/0` to `payloads/9`) because a `payloads/` prefix would expire claim checks early.
- 37 days = maximum project retention (at least 30) plus a 7-day margin; the stack carries `maxEventRetentionDays` and `bootstrapProject` enforces it.
- `blob-fs` (owner decision 2026-12-03, [../ORPHAN_BLOB_SWEEP_DESIGN.md](../ORPHAN_BLOB_SWEEP_DESIGN.md)): `expireOrphanedBlobs` in `packages/core/src/blob-orphan-expiry.ts` runs from the `bundle-cleanup` tick when the store has `expireOlderThan` (only `blob-fs`). Ages mirror the S3 module (envelopes 14, `payloads/records/` 30) but the overflow age is the longest project `retentionDays` plus the 7-day margin, not a constant; if the project list fails, overflow prefixes are skipped that run. S3, GCS and R2 are unaffected. Docs: `docs/content/docs/concepts/orphaned-blobs.mdx`.

### Erasure

- Ledger and worker are in `packages/core/src/erasure.ts`. `deleteWhere` takes a `before` bound so a delayed mask cannot erase later data. Idempotency per erasure id: an `erasures` table on DuckDB, a result record at `<table>/errtraq/erasures/<id>.json` on the native committer (survives snapshot expiry). A stale archival holder past COMMIT may append after the mask; the D8 deadline plus a final reconcile under `<id>~reconcile` closes it (re-running under the same id does nothing).
- Reach: active store (`deleteBySubject` on SQL and memory; DynamoDB and Firestore reject it and erase via `SubjectIndex` plus `deleteBatch`), archive, subject index, and the overflow blob of each erased event.
- Reducer `n1`: HMAC-SHA-256 over a length-framed message, versioned `n1.<pepperId>`; `readKeys` fan out per pepper, `writeKey` one. Under default `raw` archive storage the archive holds plaintext, so the selector also carries the normalized raw value (memory only, never persisted) and `rawSubjectMatches` matches it; DuckDB streams the column (`EngineSession.each`) because no SQL filter is a safe superset of `normalizeSubjectValue`.
- `SubjectIndex` is Parquet on the `BlobStore` under `subject-index/v1/p/<project>/d/<day>/` with a per-day manifest in `MetaRepo` (CAS fenced by the archive lease). One `subject-index` blob purpose covers `subject-index/` and `erasure/`. `erasure-worker` runs on `archive` with an archive, on `cron` without; index maintenance rides `retention`.
- Engine erasure: DuckDB v3 DELETE writes Puffin DVs and cannot rewrite (a v3 `hardErase` verifies and rejects until maintenance applied the DVs); the native Workers committer rewrites v3 data files in a `replace` snapshot and rejects v2 row deletes.
- When erased bytes leave (corrected 2026-12-02): the request's own `done` step (`complete`) calls `archive.expireSnapshots(now)` when the mask named files. `done` follows the main queue's retention plus `DEFAULT_DRAIN_MARGIN_SEC` (Cloudflare: 4 days + 1 h) or the next tick after `confirm-drain`. So on Workers bytes leave about 4 days after the request. The 7-day `DEFAULT_SNAPSHOT_EXPIRY_DAYS` housekeeping expiry is only the fallback.
- What erasure cannot reach: an orphaned overflow payload (left by a crashed delete in `payloads/<projectId>/`) until its lifecycle or `blob-fs` expiry, 37 days by default on S3. There is no job that sweeps these beyond lifecycle rules.

## Operational Guidance

- Checking a retention or archive change: confirm which role hosts `retention` (`archive` on an archive stack, `cron` otherwise), that `archiveRetentionDays > retentionDays`, and that any new mutation takes the archive lease via `ArchiveWorker.acquire`.
- Adding an archive operation: extend `archiveStoreContract` first; fault matrices are generated from dry-run call counts so new operations are covered automatically. Use `hmacTestReducer()`, not the identity reducer, for erasure tests that should mirror a deployment.
- Adding a blob prefix: update both the S3 module's primary prefixes and the blob-s3 runtime allow-list (and the lifecycle rules, one rule per overflow digit rather than `payloads/`), plus the `blob-fs` `orphanExpiryRules`.
- Reading Iceberg ids: normalise `snapshot-id` with `longString`; ids exceed `Number.MAX_SAFE_INTEGER`.
- Answering "when is a subject's data gone": active store and archive masks complete at `archive-erased`; physical bytes at `done` (about 4 days on Workers, queue retention plus drain margin elsewhere); orphaned overflow payloads up to their expiry (37 days default on S3, longest `retentionDays` plus 7 on `blob-fs`). Unmanaged S3 stays an operator task.
- No portable physical cleanup exists: S3 Tables does its own maintenance (minimums 1 hour and 1 day), Lakekeeper OSS removes nothing, DuckDB `iceberg_expire_snapshots` is metadata-only. errtraq lists and deletes orphans through a small signed S3 client.

## Files

- `packages/core/src/`: `erasure.ts`, `event-query.ts`, `archive-housekeeping.ts`, `archive-rows.ts`, `blob-orphan-expiry.ts`, `ttl-backstop.ts`, archive worker/planner, `subject-reducer`, `stack-validation.ts` (trigger view).
- `packages/adapters/archive-iceberg/` (`src/catalog/`, `src/duckdb/{engine,sql,attach,session,store,recovery}.ts`, native Workers archive `WorkersArchiveStore`).
- `packages/testing`: `archiveStoreContract`, `federationSuite`, `housekeepingSuite`, `erasureSuite`, `hmacTestReducer()`, fault wrappers.
- `infra/modules/aws/s3tables` (table bucket and namespace only), `infra/modules/aws/s3` (lifecycle rules), `infra/modules/aws/lambda-app` (ECR for image functions).
- `packages/cli` (`archive-engine.ts`, `build.ts` Dockerfile and DuckDB extension generation), `docker/archive/compose.yaml`, `compose.ports.yaml`, `scripts/e2e-archive.mjs`, `stacks/local-archive.ts`.

## Tests

- Default gate: `pnpm typecheck && pnpm lint && pnpm test` (memory and sqlite runs of the contract, federation, housekeeping and erasure suites; worker fault matrix; native Workers matrix on the Node lane; TTL arithmetic; lifecycle-rule module suites; retention handler tests on archive and archive-free stacks). `pnpm infra:validate` covers the `s3tables-archive` and `dynamodb-archive` fixtures.
- Opt-in (Docker, Lakekeeper plus winterbaume, skip when absent): `pnpm archive:smoke`, `pnpm e2e:archive`, `duckdb/lakekeeper.opt-in.test.ts`, `duckdb/fault-matrix.opt-in.test.ts`, native matrix in workerd via `pnpm test:cloudflare-emulated`.

## Pitfalls

- Contradiction, `blob-fs` sweep: [retention-ttl-and-blob-cleanup.md](./retention-ttl-and-blob-cleanup.md) says "Standalone gets no claim sweep: `blob-fs` has no mtimes", and [iceberg-archive-and-erasure.md](./iceberg-archive-and-erasure.md) says overflow payloads are "not swept by this job". The 2026-12-03 decision supersedes both for `blob-fs` (it now has `expireOlderThan` and a `bundle-cleanup` expiry); the claim in the retention doc about standalone is out of date.
- Contradiction, overflow age: the retention doc gives a fixed 37 days; the 2026-12-03 decision makes it the longest project `retentionDays` plus 7 on `blob-fs` (37 is the default for S3 only because `max_event_retention_days` defaults so).
- Contradiction, snapshot expiry: the archive doc says `expireSnapshots` is called only when `snapshotExpiryDays` is set; the erasure doc says there is a 7-day default (`DEFAULT_SNAPSHOT_EXPIRY_DAYS`) fallback and that erasure's `done` step expires snapshots regardless. Check `archive-housekeeping.ts` before relying on either; for erasure, the `done` step governs.
- Contradiction, TTL timing: the retention doc says TTL activation is deferred to M4; the archive doc says D14 is deferred to after M4m. Either way it is unwired today.
- Superseded: the archive doc notes `retention` without an archive was not scheduled on `cron`; the retention doc (sweep H) runs it there now. Also, `hardErase` having no v3 implementation was closed by the native committer, but not on DuckDB.
- Corrected: the old claim that erased bytes leave 7 days after `archive-erased` is wrong (see Stable Knowledge).
- The identity test reducer hides the `raw` archive path; the bug shipped because every harness used it.
- Overlapping S3 prefix rules expire at the earliest age; never use `payloads/` for overflow.
- Both delete orders race with republish or reinsertion if changed; keep event-then-blob for retention and blob-then-event for erasure.
- Deriving the archive split from a handler's own roles lets a cron-only function host `retention` and sweep unarchived events; use `stackArchive`.
- Expiry with no grace can delete an in-flight rewrite's files; the grace must exceed the lease. The orphan sweep once deleted live `.puffin` DVs (fixed).
- A stale archival holder stalled past 2x the timeout can append late; a differing row set could be archived twice (documented residual race).
- `@duckdb/node-api` streaming results not read to the end block the connection; `each` closes in `finally`. Lakekeeper returns `partition-specs` and `sort-orders` unordered; use `default-spec-id` and `default-sort-order-id`, never `.at(-1)`.
- Unverified on a real account: S3 Tables TLS-deny policy, IAM actions per REST call, real commit-conflict text (M4m).
