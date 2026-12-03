# Retention, Event TTL and Blob Cleanup

## Summary

Event retention is enforced by an explicit `retention` cron sweep, S3 lifecycle rules clean up transient blobs, and store-native TTL on events is only a deferred backstop. This document records the safety boundaries that rule out naive blob deletion, the TTL arithmetic, the lifecycle-rule layout and the decision to run the full sweep on function stacks without an archive. Designs: [../M3_BLOB_CLEANUP_DESIGN.md](../M3_BLOB_CLEANUP_DESIGN.md), [../ORPHAN_BLOB_SWEEP_DESIGN.md](../ORPHAN_BLOB_SWEEP_DESIGN.md); archival is canonical in [../../ARCHITECTURE.md](../../ARCHITECTURE.md).

## Key Facts

- Issues are permanent; only events expire. Event TTL (`ttlEpoch`) activation was deferred by the owner to the archiver milestone (M4), where retention ceiling changes and transitions from TTL-tagged tables are resolved together. It is a backstop; explicit retention deletes remain primary.
- Function stacks (Lambda, Cloud Run, Workers) without an archive schedule `retention` on `cron` and run the full sweep: statistics bucket expiry, events past `retentionDays` (bounded per project per tick; overflow payload blobs deleted after the event), and subject-index maintenance. Native store TTL and "document only" were rejected. Kubernetes already ran it.
- Grants: `cron` gets store `delete` under the feature `retention-cron`, which supersedes `erasure-cron` for that row. The overflow blob `read` and `delete` rows already existed. `subjectIndexOnly` is gone.
- `DeployedPlan.archive` carries the stack-level archive fact and handlers take it as `stackArchive`: on an archive stack the cron function refuses the `retention` job (the trigger view in `stack-validation.ts` already assumed this).
- `deleteExpiredEvents` owns event-then-blob ordering.

## Details

### Why age-check-then-delete is unsafe

The grouped claim-check key includes a content digest and is reused on republish. `BlobStore` exposes neither modification time nor conditional delete, so an age check followed by delete can remove a newly published claim. SQS source and DLQ retention are 4 and 14 days, but the model does not bound repeated manual redrive. Overflow keys are also reused, and `deleteBatch` does not durably retain blob keys, so deleting either the row or the blob first leaves a crash or reinsertion race. Hence lifecycle-rule cleanup plus crash-resumable ordering rather than a blob cron.

### Event TTL arithmetic

`ttl-backstop.ts` computes epoch seconds for retention plus grace, rounding fractional seconds later and rejecting invalid timestamps and overflow. It is tested but not wired to event writes; safe activation needs a durable retention bound and an archival transition for events already carrying TTL attributes (tracked in TODO under M4).

### Blob cleanup by lifecycle rules

- The S3 module has versioning disabled, so expiry needs no noncurrent-version rule; add one if versioning is ever turned on.
- An S3 prefix filter cannot exclude a sub-prefix and overlapping expiration rules expire at the earliest age. A rule on `payloads/` would have expired claim checks at the overflow age, so overflow rules are one per leading project-ID digit (`payloads/0` to `payloads/9`).
- Real S3 accepted all 14 rules (claims 30 days, overflow prefixes 37 days, envelopes 14, staging 7, multipart abort 7). Actual expiry is not observable in one run and was skipped by owner decision.
- The queue port has no dead-letter-now action, so "poison" means logged and retried until the queue redrives to the DLQ. Missing claims log on every attempt.
- "Longest project retention" is runtime data, so the stack carries `maxEventRetentionDays` and `bootstrapProject` enforces it (deployed bootstrap creates `min(30, max)`).
- Standalone gets no claim sweep: `queue-memory` has no redrive horizon and `blob-fs` has no mtimes.

## Files

- `packages/core/src/ttl-backstop.ts`, `deleteExpiredEvents`.
- `infra/modules/aws/s3` (lifecycle rules), `stack-validation.ts` (trigger view).
- Platform cron handlers (`stackArchive`).

## Test Coverage

TTL arithmetic unit tests; module contract suites assert the lifecycle rules; handler tests for the `retention` job on archive and archive-free stacks (review of sweep H). Run `pnpm test`.

## Pitfalls

- Deleting the row first or the blob first both race with republish or reinsertion; keep the event-then-blob order in `deleteExpiredEvents`.
- Deriving the archive split from a handler's own roles let a cron-only function of an archive stack host `retention`, risking a sweep of unarchived events; always use `stackArchive`.
- A `payloads/` lifecycle prefix would expire claim checks too early.

Sources: Retention cleanup boundaries; Event TTL arithmetic; Event TTL activation deferred; M3 item 3: blob cleanup by lifecycle rules; Sweep H: retention on function stacks without an archive.
