# End-User PII Erasure (M4j-M4l, M6l): Ledger, SubjectIndex, Engine Erasure, Raw Storage

## Summary

End-user erasure removes a subject's personal data from the active store, the archive (Iceberg) and the subject index, through a ledger-driven worker. This document keeps the implementation findings: the ledger and suppression, the `SubjectReducer` and Parquet `SubjectIndex`, engine erasure on DuckDB and on the native Workers committer, raw-storage matching, and when erased bytes physically leave. The design is canonical in [ARCHITECTURE.md](../../ARCHITECTURE.md) ("End-user PII erasure") and [SUBJECT_INDEX_DESIGN.md](../SUBJECT_INDEX_DESIGN.md). Archive background is in [iceberg-archive-and-erasure.md](iceberg-archive-and-erasure.md); the native Workers committer is in [cloudflare-workers-platform.md](cloudflare-workers-platform.md); the real-account confirmation is in [cloudflare-real-account-run1.md](cloudflare-real-account-run1.md).

## Key Facts

- Ledger and worker live in core (`erasure.ts`). `deleteWhere` takes a `before` bound so a delayed mask cannot erase data received after the request. On erasure the overflow blob is deleted before the event (the reverse of retention) so a crash cannot strand PII.
- Reducer `n1`: HMAC-SHA-256 over a length-framed message of domain, project, field, version and the normalized value, versioned `n1.<pepperId>`. `readKeys` returns a key per pepper, `writeKey` one, so ingestion never gets the erasure fan-out.
- **Under the default `raw` archive storage the archive holds plaintext, so the archive selector must match raw normalized values, not only HMAC digests** (`rawSubjectMatches` in core; raw matching in the native, DuckDB and in-memory archives).
- **When erased bytes leave (corrected):** the erasure request's own `done` step (`complete` in `core/src/erasure.ts`) calls `archive.expireSnapshots(now)` whenever the mask named files (`filesBlobKey`). `done` comes after the main queue's retention plus `DEFAULT_DRAIN_MARGIN_SEC` (on Cloudflare: 4 days + 1 h) or at the next tick after an operator's `confirm-drain`. So the bytes leave about 4 days after the request on Workers. The 7-day housekeeping snapshot expiry (`DEFAULT_SNAPSHOT_EXPIRY_DAYS`) is only the fallback and is not what governs erasure.
- Idempotency per erasure id lives in an `erasures` table on DuckDB (it cannot set snapshot summary properties) and in a result record at `<table>/errtraq/erasures/<id>.json` on the native committer.
- `deleteBySubject` exists on SQL (sqlite, Postgres, D1) and memory; DynamoDB and Firestore reject it (a lookup would be a scan): they erase through the `SubjectIndex` plus `deleteBatch`.

## Details

### Ledger, suppression, archive-side mask (M4j)

- The `SubjectIndex` and reducer were first a minimal erasure-facing port with fakes; the real ones are M4k. Verified on fakes: Verification Erasure (a), (d), (e) and the crash matrix.
- A stale archival holder past its COMMIT CAS can still `append` after the mask. The D8 deadline plus a final reconcile under the derived id `<id>~reconcile` closes the hole, because `deleteWhere` is memoized per erasure id (re-running under the same id does nothing: a dead end).

### Reducer and store operations (M4k1)

- IDNA for email domains comes from the WHATWG `URL` parser (works on Workers and Node, no dependency); the email local part keeps its case; IPv4-mapped IPv6 reduces to IPv4.
- `repairAfterErasure` moves the latest-event pointer only when its event is gone and never clears it.

### Parquet subject index (M4k2, M4k3)

- The index is Parquet on the `BlobStore` under `subject-index/v1/p/<project>/d/<day>/` (append, digest-sorted compact and tombstone files, length-framed SHA-256 names so retries are deterministic) with a per-day manifest in `MetaRepo`. The manifest CAS is fenced by the archive lease atomically on memory, SQL (`FOR SHARE` on Postgres), D1 and Firestore; DynamoDB fences the version in the transaction but checks the owner with a preceding read.
- Bloom reads are coalesced into one request spanning small files and save nothing below about 2 MB, while row-group statistics on the digest-sorted files do prune; bloom reads are off by default and filters are still written.
- In grouped mode the consumer appends before publishing the record (the record handler commits after the ingest ack); an index entry for an event that never committed is harmless. The reducer config is a stack section, not a per-project field (peppers are deployment secrets).
- M4k3 wiring: one `subject-index` blob purpose covers `subject-index/` and `erasure/` (two purposes were tried and merged to stay inside the Lambda inline-policy budget of the archive and cron roles). GCS primary stays bucket-wide, so the new IAM condition narrows only the new purpose. The consumer needs store delete in direct mode (it purges a suppressed delivery's committed event); consumer and record need KV read only. `erasure-worker` runs on `archive` with an archive and on `cron` without one; index maintenance rides `retention`.

### Engine erasure on DuckDB (M4l)

- DuckDB 2.0.1 on a v3 table: DELETE and TRUNCATE write merged Puffin DVs and keep the data file referenced; `iceberg_rewrite_data_files` refuses v3; v3 rejects `write.delete.mode = copy-on-write`. On v2, `iceberg_rewrite_data_files(t, min_input_files := 1)` rewrites and compacts every file. `iceberg_expire_snapshots` edits metadata only, and Lakekeeper OSS removes no orphans, so Errtraq lists and deletes through a small signed S3 client. `iceberg_files.referenced_data_file` names the data file of a DV or position delete on both formats (`iceberg_metadata` does not). `write.metadata.metrics.column.* = none` is honoured; Parquet statistics cannot be turned off. A DELETE matching zero rows creates no snapshot.
- Decisions: a v3 `hardErase` verifies instead of forcing and rejects until maintenance applied the DVs (the D3 gap); orphans dropped by a committed snapshot go at once, strays after the grace. The native committer later closed the v3 rewrite gap (below).

### Native erasure on Workers (M6l1 to M6l3)

- The native committer rewrites v3 data files in a `replace` snapshot (the DVs already hid the rows), writing lineage columns explicitly so DuckDB-written row ids survive; `added-rows` follows Java's list writer. This closes the v3 gap for any table with Puffin DVs, including DuckDB-written ones. `expireSnapshots` uses `<=`. The native committer rejects v2 row deletes.
- Idempotency survives snapshot expiry through the result record, backed by the summary property and by the selector matching nothing.
- The orphan sweep once did not count live `.puffin` DVs as referenced and would have deleted them; fixed and tested.
- Faults below the port reach the worker wrapped (`CatalogTransientError`), so `erasureSuite` tolerates any error once its injector fired. The scenario clock must drive the store's `now`, or expiry never matches the suites' 2024 cutoffs. Expiry with no grace deletes an in-flight rewrite's files (negative control): the grace must exceed the lease. Lakekeeper returns snapshots unordered and does not check that a committed manifest list exists. A raw byte grep hits small uncompressed Parquet pages; the decode scan is what the contract uses.

### Raw-storage erasure (found on a real account, fixed 2026-12)

- **The bug:** erasure by user field never touched the archive under the default `raw` storage. The archive selector carried HMAC digests only, archive rows hold plaintext, and the request still walked to `archive-erased` while the API kept serving the archived events. Every harness used the identity reducer, whose digest is the plain value, so nothing caught it.
- **The fix (owner's decision: match raw values):** the normalized value is added to the reduced selector (memory only, never persisted), `rawSubjectMatches` in core, raw matching in the native, DuckDB and in-memory archives, a contract case, and an HMAC-reducer run of the erasure suite. Tests that should mirror a deployment use `hmacTestReducer()` (testing package). With the raw match disabled, 45 of the native matrix's 132 Node-lane tests fail and 42 of the 48 cases of the DuckDB opt-in HMAC run fail.
- **DuckDB raw scan is streamed, not filtered in SQL:** no SQL filter is a safe superset of `normalizeSubjectValue` (JS `trim` strips Unicode whitespace while DuckDB `trim` only spaces; NFC; canonical IP forms), and a filter that misses a form leaves personal data behind. `EngineSession.each` streams chunks (DuckDB vectors, at most 2048 rows); the IO stays a full read of the column, which is the cost of `raw` storage.
- Lanes run against the local stack (Lakekeeper 0.15.1, winterbaume 0.2.11): DuckDB 145, native matrix on Lakekeeper 132, native matrix in workerd 123, all passed with nothing skipped.

## Files

- `packages/core/src/erasure.ts` (ledger, worker, `complete`, `DEFAULT_DRAIN_MARGIN_SEC`), `subject-reducer`, `rawSubjectMatches`, `archive-housekeeping.ts`.
- `packages/adapters/archive-iceberg/src/duckdb/` (engine erasure, `EngineSession.each`), the native Workers archive (`WorkersArchiveStore`, committer).
- `packages/testing` (`erasureSuite`, `archiveStoreContract` erasure cases, `hmacTestReducer()`).
- `.agents-docs/SUBJECT_INDEX_DESIGN.md`, `.agents-docs/M6J_WORKERS_ARCHIVE.md`.

## Test Coverage

- Default gate: erasure suites on memory and sqlite fakes with the HMAC reducer; native matrix (Node lane, 132 tests; 58 archival and 126 erasure fault cells across three lanes).
- Opt-in: `duckdb/lakekeeper.opt-in.test.ts` (Lakekeeper + winterbaume, v2 and v3), native matrix in workerd (`pnpm test:cloudflare-emulated`).

## Pitfalls

- Pitfall (corrected): an earlier note, and an earlier TODO item, said an erased subject's bytes on Workers leave 7 days after `archive-erased` (housekeeping expiry). Wrong; see Key Facts. The runbook, TODO and Cloudflare archive docs now say the `done` step governs.
- The identity test reducer hides the `raw` path (its digest equals the stored plaintext, so a reduced key matches a raw row by accident). Do not use it for erasure tests that should mirror a deployment.
- A `@duckdb/node-api` streaming result (`connection.stream`) not read to the end blocks its connection ("connection has an open result; drain or destroy it...") until `closeSync()`; `each` closes it in a `finally`.
- Re-running `deleteWhere` under the same erasure id does nothing; reconcile uses `<id>~reconcile`.
- An orphaned overflow payload cannot be reached by erasure until it expires (37 days by default; see [retention-ttl-and-blob-cleanup.md](retention-ttl-and-blob-cleanup.md)).
- Expiry with no grace can delete an in-flight rewrite's files; the grace must exceed the lease.

Sources: 2026-11-28 — M4j: erasure ledger, suppression, archive-side mask; M6f: blob-r2-binding; 2026-11-28 — M4k1: reducer, SubjectIndex contract, store erasure operations; 2026-11-28 — M4l: engine erasure on DuckDB; 2026-11-28 — M4k2: Parquet subject index, inline append, standalone wiring; 2026-12-02 — Raw-storage erasure: DuckDB on Lakekeeper, the native matrix with HMAC, the raw scan streamed; 2026-12-02 — Correction: when an erased subject's archive bytes leave on Workers. Also draws on 2026-11-28 — M4k3 and the native Workers archive (M6k1-M6l1), 2026-11-28 — M6l2, M6l3 and M6g and 2026-12-01 — Cloudflare run 1: 11.4 archive, the M6k0 probe and erasure on a real account (consolidated in cloudflare-workers-platform.md and cloudflare-real-account-run1.md).
