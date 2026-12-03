# Firestore adapter lessons: statistics, transaction size, UI write races, load probe

## Summary

Lessons from running `store-firestore` under the UI emulation suites, the issue statistics and facets work, transaction-size guards and the grouped-ingest load probe plan. Design lives in [gcp-adapters-and-terraform.md](gcp-adapters-and-terraform.md); real-account measurements in [gcp-real-runs-g8.md](gcp-real-runs-g8.md). Related detail documents: [../FIRESTORE_TX_SIZE.md](../FIRESTORE_TX_SIZE.md), [../FS_LOAD_PLAN.md](../FS_LOAD_PLAN.md).

## Key Facts

- The UI "status on reload" browser failure under Firestore emulation was a test race, not a store bug: the UI label updates optimistically, so seeing it proved nothing about the write. The test now waits for each matching PUT response (HTTP 200 and the returned status) before reloading; the restored GCP case passed 50 consecutive runs.
- UI status PUTs use `fetch` keepalive and a shared pending-write counter; bulk batches are sequential.
- Per-issue bucket, facet-value and per-key-total documents are updated inside the event transaction, which makes distinct-value totals exact, including grouped retries.
- The Firestore REST client measures the encoded commit JSON including the transaction token and the store rejects at 9 MiB before sending; the issue document is also checked.
- A group that cannot fit, and all later group records, retry until the DLQ (owner decision, matching ARCHITECTURE.md), not acknowledged.
- The Cloud Run log level is the platform setting `logLevel`, delivered as the reserved `ERRTRAQ_LOG_LEVEL` to every service (an unknown runtime value falls back to `info` with one warning); the FS-load abort and redelivery counts are logged at `warn`, so load runs must keep `info` or `debug`.

## Details

### Status reload race

- Symptom: after resolve or unresolve, reload still showed the old status. The Playwright network trace showed a successful GET with `unresolved`, a PUT `{ "status": "resolved" }` with no response before navigation, then a GET still `unresolved`. Firestore updates the issue and its query fields together in a transaction and the API awaits it, so the unfinished request is the explanation, not a lost commit (evidence for a test race, not proof either way about an unfinished request).
- A browser negative control with keepalive disabled reproduces the lost-write reload; with keepalive on, the held-PUT reload and failure rollback pass locally and in the GCP UI subset. The unload warning stays until every single or bulk operation settles even if its route unmounts.
- Fetch keepalive budget is 64 KiB across in-flight keepalive bodies and streams are rejected; old Chromium supported keepalive before preflight, so a cross-origin deployment must check its target browsers. Keepalive cannot start later bulk batches after the document is gone.

### Issue statistics and facets

- Documents per issue: buckets, facet values and per-key totals, written in the event transaction. The greatest group has 99 writes and two transforms per document, below the adapter's conservative 500-write planning budget (Google removed the real 500-write commit limit in 2023; the 10 MiB request limit and 500 transforms per document still apply).
- Indexed facet text follows Firestore's UTF-8 byte order. Bucket TTL is the end of the hour plus 31 days; the emulator neither deletes by TTL nor enforces indexes.
- Extra transaction work and indexed counter updates can reduce ingest throughput even though hot counters are scoped to the one issue already serialized by its document. No documented universal one-write-per-second limit exists; measure production contention.

### Transaction size

- An executable estimate from the real encoders, exemptions and composite indexes gives 670 changed index entries and 435,117 bytes for a pessimistic 99-document record group (event payload and issue data are exempt text and bytes fields). Firestore counts changed index entries in transaction size without giving the formula, so 9 MiB wire budget is not proven sufficient; a real-service probe remains open.
- The local guard omitted 33 bytes of documented name and document overhead and the 1 MiB - 89 bytes field-value limit; both are fixed. The pinned emulator rejects a 1,050,000-character document but accepts an 11 MB commit and 20,001 scalar fields (so it is no oracle for these limits).
- Grouped oversize becomes the same typed rejection in Firestore and DynamoDB (DynamoDB keeps its item-size calculation and estimates counter items, with a 128 KiB reserve below the 4 MiB aggregate budget). Direct `recordEvent` keeps its existing document error. The handler applies admission before recursive splitting; on a failing part it retries the attempted prefix and the unprocessed FIFO suffix, so already committed parts replay as duplicates (idempotent). The handler bounds decoded prefixes to 3 MiB, so store guards protect direct port callers.
- A group of near-maximum-size events can still exceed the request limit; byte-aware grouping stays open.

### Grouped-ingest load probe (FS-load)

- Explicit-only, bounded; operator plan in [../FS_LOAD_PLAN.md](../FS_LOAD_PLAN.md). No real project was accessed in the preparation slice.
- The current image logs aborted Firestore transaction attempts and Pub/Sub redeliveries without record IDs; Cloud Logging and Monitoring results are delayed, possibly truncated and scoped to services or the database rather than a unique workload; Pub/Sub attempts can be missing.
- The local GCP UI harness uses direct mode, so its six-event checks establish only probe mechanics.
- Large ingest events do not reliably exercise REC-bytes splitting: large payloads overflow to blob storage before recording, Pub/Sub push delivers one record at a time, and the handler bounds decoded groups earlier. Measure the large-envelope path separately; rely on REC-bytes regression tests for the split branch.
- A two-image comparison also includes REC-bytes, telemetry and other intervening changes: review generated configuration and record both digests before attributing a difference to statistics. The earlier image lacks statistics and retry telemetry, so no baseline exists for those.

## Files

- `packages/adapters/store-firestore`, `packages/firestore-rest` (size measuring), `packages/ui` (status writes, keepalive counter)
- `scripts/gcp-verify/` (FS-load probe), `../FIRESTORE_TX_SIZE.md`, `../FS_LOAD_PLAN.md`

## Test Coverage

- Browser case: `pnpm test:gcp-emulated` UI subset (Playwright); the original case passed 50 standalone and 50 AWS emulator runs before the fix; the intermittent case was temporarily left out of the direct GCP subset until the race was identified, and the IAP browser case also exercises status writes.
- REC-bytes and size-guard regression tests live with the adapters and handler.

## Pitfalls

- Earlier belief to avoid: the reload failure "has unknown cause and is intermittent in Firestore"; it was the optimistic UI label being mistaken for a completed write.
- The brief's conflicting poison handling for a singleton that cannot fit resolved in favor of ARCHITECTURE.md (retry until DLQ, not ack).
- Do not read the emulator's acceptance of large commits as evidence about real limits.
- Do not set the Cloud Run log level by hand with `gcloud run services update` any more (an apply used to reset it); set `logLevel` in the platform config.

Sources: Firestore status reload follow-up; Firestore UI status reload race; Guarding pending UI status writes; Firestore issue statistics and facets; Size-aware record transactions; Firestore grouped-ingest load probe; Cloud Run log level and Firestore transaction size.
