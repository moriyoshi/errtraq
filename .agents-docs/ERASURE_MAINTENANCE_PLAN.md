# Erasure and maintenance follow-ups: plan (2026-12-09)

Scope: the open erasure / archive-maintenance items of `TODO.md` (M4 drain proof, M6 archive follow-ups after
M6l2/M6l3, the two M4k follow-ups, M4m table maintenance). Out of scope: the `ttlEpoch` backstop, the v3 physical
erasure path (needs a real-cloud measurement), a project-delete flow, and the native delete-scan cursor (deferred until
an archive is large enough to measure).

## Owner decisions (2026-12-09)

1. **Dead-letter retention gates completion.** An erasure request completes no earlier than
   `requestedAt + max(main retention, dead-letter retention) + margin`. A queue that has a dead-letter queue but declares
   no dead-letter retention makes the request wait for the operator's drain confirmation. In-flight requests get the
   later deadline.
2. **Subject storage stays `raw` by default, in code and in the examples.** Document the `reduced` / `drop` options
   only.
3. **Table maintenance:** the operator command applies the snapshot settings by default; compaction only on an explicit
   opt-in flag (it can merge projects into one file, which `hardErase` does not expect, and whether S3 Tables
   compaction applies deletion vectors is open).
4. **Native archive store: v3 only.** A request for format v2 is refused (it can erase only with deletion vectors).
5. (Claude's recommendation, owner did not object) Remove `EventRepo.deleteBySubject`: no production caller, two
   adapters declare it while throwing, and SUBJECT_INDEX_DESIGN stage 4 removes it.
6. (Claude's recommendation) Duplicate repair of a `reduced` field indexes it under every readable key-version label
   instead of the current write version: extra entries only widen the match, and erasure re-checks each event.

## Findings the units act on

- Drain proof: D8 option (b) is implemented (`ErasureWorker.complete` waits for `requestedAt + retentionSec + margin`,
  `packages/core/src/erasure.ts` `drainDeadline`, or the operator's `confirmDrain`). The gap is the DLQ: SQS keeps DLQ
  messages 14 days (`infra/modules/aws/sqs/main.tf`), Pub/Sub 14 days (`infra/modules/google/pubsub/main.tf`),
  Cloudflare and NATS by `dlqRetentionSec`; a replay (`errtraq queue replay-dlq`) after `done` resurrects erased events.
  `ARCHITECTURE.md` still calls the drain proof a blocker.
- `hardErase` gets the whole file list in one call (`ErasureWorker.erase`). Chunk it in the worker (derived ids per
  chunk, lease renewed between chunks; `hardErase` is idempotent per id), and give the native store a
  `maxFilesPerCall` guard.
- DuckDB-named strays: only matters when one table is written by both engines (no deployment does); close as a
  documented limitation.
- `expireSnapshots` crash between commit and deletes: the next call re-finds most; add a crash cell to the fault matrix
  asserting `sweepOrphans` removes the rest.
- Subject index expiry is by project retention (`subject-runtime.ts`, cutoff `retentionDays + expiryMarginDays`), not
  by archive progress: if archiving lags, unarchived active events lose their index days and erasure misses them.
  Gate expiry on the oldest unarchived day.
- `/events/latest` returns 404 when `Issue.lastEventId` points at an erased event; fall back to the newest event
  through the federated reader instead of changing the required type.
- DynamoDB manifest CAS conditions only on `version`; every takeover and renewal bumps it, so it is sufficient.
  Document in the code and close.
- `standalone`-style hosts borrow `ArchiveWorker` with a stub archive to hold a lease (`createLeaseHolder`); extract an
  `ArchiveLeaseHolder`.
- M4m: the `table_maintenance` module output exists but nothing applies it. New `errtraq archive
  apply-table-maintenance` command, dry run by default, signed S3 Tables calls (no SDK).

## Units

| Unit | Scope | Main files |
| --- | --- | --- |
| E1 | DLQ-aware drain; `hardErase` chunking in the worker; ARCHITECTURE drain-proof text | `core/src/erasure.ts`, `core/src/ports.ts` (QueueCapabilities), queue adapters, `testing/src/erasure.ts`, runbook |
| E2 | Native store: refuse v2, `maxFilesPerCall`, expire crash cell, stray-file limitation doc | `adapters/archive-iceberg/src/native/*`, `testing` fault matrix |
| E3 | Remove `deleteBySubject`; `/events/latest` fallback | `core/src/ports.ts` (EventRepo), store adapters, `testing/src/contracts.ts`, `http/src/api.ts` |
| E4 | Index expiry gated on archive progress; duplicate-repair labels; DynamoDB CAS note; storage-mode docs; lease-holder type | `core/src/subject-runtime.ts`, `subject-storage.ts`, `archival.ts`, platforms' lease call sites |
| E5 | `errtraq archive apply-table-maintenance` | `cli/src/archive-command.ts`, `cli/src/bin.ts`, `archive-iceberg/src/stack.ts`, docs |

Real-cloud only: DLQ retention clocks and values; S3 Tables API shapes, permissions and effects; DynamoDB transaction
behaviour; large-archive `hardErase` timings.
