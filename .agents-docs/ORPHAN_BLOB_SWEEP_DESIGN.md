# Orphaned raw envelope and overflow blobs (design note, owner decision needed)

Status: proposal, 2026-12-02. No code written. Source: TODO.md, "M4 or retention slice: remove orphaned raw envelope and overflow blobs after crashes between pipeline steps" (M1f review section B).

## 1. The problem

The claim-check pipeline writes blobs before the step that references them, so a crash between two steps leaves an object nothing points at. Three blob families are involved. Existing mitigations are listed per window.

| Window | Where | Result | Bound today |
| --- | --- | --- | --- |
| Envelope written, enqueue fails or the process dies | `ingest.ts:156-176` (best-effort delete on a failed send, none on a crash) | `envelopes/<project>/<receivedAt>/<id>/<uuid>` with no message | Not an orphan for long: `staged-recovery` (every 5 min, `cron.ts:75-82`, `recover-ingest.ts:24`) re-enqueues envelopes older than 10 min, the consumer processes and deletes them. Lifecycle `abandoned-envelopes` expires the rest after `raw_retention_days` (14) |
| Envelope processed, delete fails or message dead-lettered | `consumer.ts:563-581` | Envelope stays | Same recovery loop and lifecycle. A permanently failing envelope is re-enqueued every tick until it expires |
| Overflow payload put, then the record never commits | `consumer.ts:373-385` (payload over 200,000 bytes), then `recordEvent` or the `record` publish | `payloads/<project>/<eventId>` (grouped mode adds `/<sha256>`) with no event row | Lifecycle `orphaned-overflow-payloads-<digit>`: `max_event_retention_days + overflow_orphan_margin_days` (30 + 7). A retry of the same event reuses the key, so only an event that is dead-lettered or whose retry normalises to different bytes leaves one |
| Event deleted by retention, blob delete fails or crashes | `retention.ts:7-20` (documented, counted as `blobFailures`) | Same prefix | Same lifecycle rule |
| Grouped claim check put, publish fails | `consumer.ts:425-440`, a fresh key per attempt (JOURNAL note on fresh retry keys) | `payloads/records/<project>/<eventId>/<ms>-<uuid>` | Lifecycle `expired-record-claims`, 30 days, must exceed queue retention |
| Archive batch crash before CAS | `archive-overflow/` manifests | Manifest only | Already swept by `runArchiveHousekeeping` (JOURNAL: M4h). Out of scope |

Likelihood and cost: all windows need a crash or a failing blob delete between two adjacent steps, or a dead-lettered message; overflow payloads exist only above 200,000 bytes, so the bytes are small (tens of KB to a few MB each, typically a handful per incident). Storage cost is negligible at S3 prices. Two things matter more than money:

1. **Where no lifecycle rule exists, nothing bounds it.** The Terraform modules `aws/s3`, `google/gcs` and `cloudflare/r2` create the rules (`infra/modules/aws/s3/main.tf:40-88`), but `blob-fs` (standalone, dev) and `existingS3Blob` (Supabase, MinIO, any S3-compatible store with no module) have none; `KUBERNETES_DESIGN.md` section on lifecycle says the operator must apply them and silent absence means accumulation. Only abandoned `artifacts/chunks/` get a fs equivalent (`ExpiringBlobStore.expireOlderThan`, `bundle-cleanup.ts:129-136`).
2. **An orphaned overflow payload holds raw event content with no event row.** Subject erasure finds payloads through event rows, so an orphan survives erasure until the lifecycle rule (up to 37 days by default). It is retention-bounded, not erasure-bounded; ARCHITECTURE.md already states lifecycle never replaces erasure.

How an orphan is recognised, and why this is hard: `BlobStore.list` returns keys only and `head` returns size and content type only (`ports.ts:491-512`), no modification time. A blob with no event row may be legitimately in flight (written before the event, `consumer.ts:373` precedes `recordEvent`), parked in the DLQ awaiting redrive, or waiting for a queue retry. Deleting on "no event row" alone would destroy a live payload. Every safe test therefore needs an age.

## 2. Options

### A. Lifecycle only, plus a fs equivalent and a documented checklist (no port change)

- Change: for stores without lifecycle (`blob-fs` only; S3-compatible stores stay a documented operator task), extend the existing `bundle-cleanup` cron tick (or a sibling call in the same job) to call `expireOlderThan` for `envelopes/` (raw retention), `payloads/records/` (record claim retention) and `payloads/<digit>` (max retention plus margin; `payloads/records/` must get its own age, since a per-digit prefix never overlaps it). Print the three computed day counts in the `existingS3Blob` provisioning output (the chart already does).
- Cost: one `stat` per examined key, at most 2000 keys per call (`blob-fs` existing cap); no extra listing on managed buckets; no extra storage logic. Cron role already holds blob `delete`.
- Compatibility: none; keys and messages unchanged. An age-only rule is the same safety argument as the lifecycle rule (the age exceeds every retention).
- Tests: `blob-fs` expiry tests per prefix (the helper exists), a cron test that wires the three calls, a regression that `payloads/records/` and per-project prefixes use different ages.
- Cannot: shorten the 37-day bound; cover an S3-compatible store whose operator skipped the rules; recognise an orphan earlier than the age.

### B. Reference-checking sweep with lastModified (port change)

- Change: add optional `lastModified` to `BlobMetadata` (S3 HEAD `Last-Modified`, GCS `updated`, R2 `uploaded`, fs `mtime`), extending the `packages/testing` BlobStore contract suite first. A sweep inside the existing `retention` cron job (as archive housekeeping did, avoiding a new job name and regenerated schedules): list `payloads/<projectId>/` page by page, parse project and event id from the key (both layouts), `head` for age, and only when older than the threshold do one point lookup `store.events.get(projectId, eventId)`; absent means delete. Claim checks and envelopes stay age-only (no row to look up).
- The age threshold must exceed the longest time a legitimate blob can exist without a row: queue retention (`capabilities.retentionSec`: 4 days SQS and Cloudflare, 7 days Pub/Sub) plus the DLQ retention plus a margin, because a dead-lettered message can be redriven and needs its blob. Realistic floor is 14 to 15 days, against 37 for the lifecycle rule, so it only shortens the PII exposure by about three weeks. For an archived event the active row is gone but the archive holds the payload inline (`archival.ts`), so "absent" is still safe.
- Cost per tick, bounded by a per-run budget: one list call per 1000 keys, then per candidate one `head` plus, past the threshold, one store read and possibly one delete. The `cron` role holds no blob write for a persisted cursor (`ARCHITECTURE.md`, bundle cleanup), so it would use the circular-window technique or gain `cron/` write.
- Compatibility: keys unchanged; works for events written before the upgrade. An optional field keeps old adapters valid, but the sweep must skip (not delete) when `lastModified` is missing, never treating "unknown age" as old.
- Tests: contract-suite cases for `lastModified` first, then adapters (blob-s3, blob-gcs, blob-r2-binding, blob-fs), sweep unit tests (live row kept, young orphan kept, old orphan deleted, missing age kept, project removed), a retention-lane test, and the opt-in winterbaume lane.
- Cannot: cover stores that cannot report age; remove a payload whose DLQ redrive may still come (by design); replace the lifecycle rule, which stays as the backstop.

### C. Stay as is and document

- Change: add a README and ARCHITECTURE paragraph listing the windows above, the lifecycle rules as the bound, the three day counts operators on S3-compatible stores must apply, and that orphans are not covered by erasure until expiry. Close the TODO as "bounded by lifecycle".
- Cost: none. Cannot: bound `blob-fs` or unmanaged S3 stores.

## 3. Recommendation

A, with C's documentation. The managed stacks (AWS, Google, Cloudflare) are already bounded by Terraform lifecycle rules at no code cost, and the exposed cases are the stores without rules; A closes `blob-fs` with an existing, tested primitive and no port change, and the unmanaged S3 case is a documented operator step that the Kubernetes design already accepted. B is the only option that makes orphans disappear sooner and recognises them by reference, but its safe age threshold (14 to 15 days because of DLQ redrive) is not far below the 37 days it replaces, and it costs a port change across four adapters and a new per-tick read load. Revisit B only if the PII-exposure window of orphaned payloads must be shorter than the lifecycle rule, which is a policy question.

## 4. Questions for the owner

1. Is a 37-day (default) bound on an orphaned overflow payload acceptable given that erasure cannot reach it, or must it be shorter (which forces B, or a shorter lifecycle plus a shorter `max_event_retention_days` margin)?
2. Are `blob-fs` (standalone) and unmanaged S3-compatible stores in scope for automatic cleanup, or is the operator-applies-the-rules stance in `KUBERNETES_DESIGN.md` final?
3. Should the cleanup ever delete a payload that a dead-lettered message could still need on redrive? If not, what is the DLQ retention floor to assume (the age threshold depends on it)?
4. Is extending `BlobMetadata` with an optional `lastModified` (port and four adapters) acceptable, or must the sweep keep to age-in-the-key (which would require a new overflow key layout with the day encoded, readable alongside the old layout)?
5. Should the sweep, if built, live in the `retention` cron job (no new job name, but it then runs only where `retention` runs) or as a new cron job (regenerated schedules on every platform)?

## Decision (owner, 2026-12-03)

Option A, "blob-fs expiry + docs", implemented. No port change.

- `packages/core/src/blob-orphan-expiry.ts` (`expireOrphanedBlobs`, `orphanExpiryRules`) is called from the `bundle-cleanup` tick (`runBundleCleanup`) when the blob store has `expireOlderThan`, which only `blob-fs` has. So every platform that wires `fsBlob` gets it through its existing `bundle-cleanup` driver (standalone: its own 15-minute timer; the core cron registry elsewhere). S3, GCS and R2 stores are unaffected (no `expireOlderThan`; their lifecycle rules do the job).
- Prefixes and ages mirror `infra/modules/aws/s3` defaults: `envelopes/` 14 days, `payloads/records/` 30 days, `payloads/0` to `payloads/9` 37 days (maximum project retention, at least 30, plus a 7-day margin).
- Deviation from the note's wording: the overflow age is not a constant. `blob-fs` has no stack-wide retention cap (the S3 module's cap is `max_event_retention_days`), so a fixed 37 days would delete the payload of a live event of a project with longer retention. The job reads the project list (no event reads) and uses the longest `retentionDays` plus the margin; if the listing fails the overflow prefixes are skipped for that run.
- Docs: `docs/content/docs/concepts/orphaned-blobs.mdx` (the 37-day bound and that erasure cannot reach the payload until then; the `fsBlob` behaviour; the exact lifecycle rules for `existingS3Blob`), linked from the Kubernetes operations and Supabase pages.
- Still true: the 37-day bound stands (B is the answer only if policy requires shorter); unmanaged S3 stays an operator task.
