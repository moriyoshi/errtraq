# DynamoDB Store: Final Design, Lifecycle and Findings

## Summary

The DynamoDB `ActiveStore` is a single table (`<stack>-store-v2`) that uses sparse, eventually consistent GSIs with strongly consistent hydration of base items, conditional transactions for atomicity, and a bundle lifecycle built on bounded, generation-fenced marker chunks. This document records the final design decisions with their reasons, the measurements taken on emulators, and the deployment pieces (bootstrap, repair). The authoritative design is [../DYNAMODB_DESIGN.md](../DYNAMODB_DESIGN.md) (with [../SUBJECT_INDEX_DESIGN.md](../SUBJECT_INDEX_DESIGN.md)); this file keeps only decisions, findings and pitfalls. Real-AWS verification was done in later M3h runs ([aws-real-run-lessons.md](aws-real-run-lessons.md)).

## Key Facts

- Final design (owner-selected after three revisions): sparse eventually consistent GSIs plus strong base-table hydration; per-event or grouped issue updates; an opt-in hot-issue limit; an inline, separate Parquet-in-blob subject index; all-time issue counts. DynamoDB stores no subject-index items.
- Table: `<stack>-store-v2`. Applying the new module to a previous table is a migration, not an in-place reinterpretation of old index keys. Production metadata uses `prevent_destroy`; switching production to disposable needs an explicit state migration.
- The project-time shard count is persisted as a table item and guarded against change in both Terraform state and readback.
- The issue-ID pointer is strongly consistent (avoids an eventual-index false 404). Issue count sort keys are guarded by a conditional count preimage, which is a contention point.
- Bundle cleanup is scheduled and monitored; there is no TTL on pending bundle metadata or manifest chunks (owner decision, see Pitfalls). Issues are permanent and get no TTL.
- Concurrency tests on winterbaume were unreliable until v0.2.10 (issue #61); since v0.2.10 the store contract runs in full on winterbaume (49 of 49). DynamoDB Local (cached, digest-pinned Docker image) was the interim faithful fallback.
- Related: [issue-keyed-grouped-recording.md](issue-keyed-grouped-recording.md) (batched writes, grouped delivery), [winterbaume-emulator-harness.md](winterbaume-emulator-harness.md), [../ISSUE_KEYED_QUEUE_PLAN.md](../ISSUE_KEYED_QUEUE_PLAN.md), [../../ARCHITECTURE.md](../../ARCHITECTURE.md).

## Details

### Design revisions (only the final one is current)

1. First proposal: single table, 16-way event partitions, transactional base-table lookup items instead of eventually consistent GSIs (immediate event discovery at the cost of extra writes, reads and issue-level contention). Flagged for review: a protocol for bundle debug IDs, durable erasure receipts across a commit/response crash, and the broader `DeleteItem` permission for mutable lookup rows. The 200,000-byte payload overflow threshold does not bound the complete DynamoDB item.
2. Revision: sparse GSIs with strong hydration, per-event or grouped issue updates, an opt-in hot-issue limit, asynchronous reduced-subject indexing. Terraform provider 6.32.1 validated a numeric multi-attribute GSI key schema locally, which does not prove AWS API or emulator behaviour. Review blockers: an eventual issue-index count cannot prove erasure completeness or include archived history, and a separately closed admission epoch cannot fence a stale two-action event transaction (the companion design recommends a conditional fence action when erasure is enabled).
3. Final: inline separate Parquet-in-blob subject index, all-time issue counts, staged implementation so the per-event store and bundle lifecycle proceed without the later batch, rate-limit or erasure work. Open items carried to erasure (M4): exact composite count ordering needs a conditional count preimage (measure its contention); a visibility wait, two empty index passes and an empty DLQ cannot prove a committed-but-unindexed event is absent from the main queue; manifest CAS needs an atomic lease-fencing check (a version check alone does not fence a stale holder after lease takeover).

### Stage 1 contracts

- Subject deletion and the old count-decrementing repair path fail explicitly until M4.
- Event paging carries a source-local examined-key cursor independent of the federation boundary, so the API can return an empty page with a continuation. The cursor advances through stale index entries without skipping a live entry.
- SQL migration 4 preserves legacy bundle lookups and rejects duplicate debug-ID ownership rather than silently choosing an owner.
- Bundle manifests use a canonical SHA-256 digest; marker chunks are capped at 100 and validated against the immutable manifest. Pending cleanup uses a durable claim and progress marker before deleting its unique, never-reused manifest key, so blob-delete failures can be retried. The SQL activation and cleanup API receives the full manifest ID list, because a store adapter has no BlobStore dependency.
- Project, release metadata and meta operations use framed keys, sparse indexes with strong hydration and conditional transactions; the runtime skeleton uses the shared AWS request layer and a runtime-only core store entry (Workers smoke exercises the store without importing stack schemas). Schema metadata loads lazily with one shared in-flight strong read and retry after failure.

### Bundle lifecycle

- Marker writes record bounded chunks in the bundle's base-table partition in the same transaction as the ownership markers. Cleanup and active deletion enumerate chunks with strongly consistent, bounded queries. A generation fence on bundle and marker items stops an interrupted deletion or lookup from treating a later reuse of the same bundle ID as the original. Marker TTLs are cleared in conditional batches before activation (the TTL-clearing crash caveat from the design still applies).
- Decision taken on persisting manifest IDs: bounded manifest chunks live in the table (rather than extending the port or adding a BlobStore dependency).
- Release and pending-expiry listings use distinct sparse index partitions; existing bundle rows need a backfill. Conditional metadata writes use a single `PutItem`; cleanup uses a conditional `DeleteItem`. Bundle transactions classify cancellation reasons and retry conflicts; contending record-event transactions use full jitter capped at 500 ms.
- Index repair: legacy bundle index keys are repaired with `DynamoStore.backfillBundleIndexes` and an explicit inventory, without a table scan. Revision-guarded updates reread on concurrent lifecycle changes and advance the revision themselves. The inventory is supplied externally, so a partial inventory cannot establish that all legacy bundles were repaired.

### Events and issue guards

- Mutable issue fields are separate attributes, so count-only occurrences do not rewrite serialized issue data or status index partitions. Count guards protect the exact count sort key; a guarded regression predicate prevents a concurrent status change from being lost. Legacy items without the separate fields upgrade on first write using the old preimage guard.
- Event reads use the issue-time index or merge project-time shard streams, strongly hydrate candidates (at most 100 distinct base keys per request, bounded prefetch), and keep per-stream examined keys plus a global examined boundary in the cursor, so an earlier insertion in an unconsumed shard cannot appear on a later page. Multi-shard cursors retain each started stream's original key range; the global boundary narrows only streams without a start key. Deletes use bounded `BatchWriteItem` retries.
- Transaction cancellation images are deliberately non-enumerable because they can contain user data.

### Immutable record claim publications

New grouped-record claim-check writes use a fresh timestamped UUID key per publication attempt, so a future sweep of an earlier key can never delete an overwritten later publication. Legacy digest keys still need safe handling. Fresh retry keys can increase orphan storage until the claim-check cleanup runs (later settled by an S3 lifecycle rule; see [retention-ttl-and-blob-cleanup.md](retention-ttl-and-blob-cleanup.md) and [issue-keyed-grouped-recording.md](issue-keyed-grouped-recording.md)).

### IAM shape (policy outputs)

- `Query` and `BatchGetItem` need store read; `PutItem` and `UpdateItem` need write; marker/chunk deletion needs the separate metadata-delete capability, with its own LeadingKeys policy and a missing-key guard. Event deletion uses `BatchWriteItem` scoped to `EV|` keys (which can also put event items) and is restricted to event-deleting roles. The API metadata-delete grant is active and generated roots assert its exact derived policy; the bundle cleanup role was left for later (see TODO.md item on scoping the cron role's `write`).
- Stack validation and the adapter descriptor are in `infra`; HCL in `infra/modules/aws/dynamodb`.

### Deployed bootstrap

- Runs from the operator's CLI (no new public endpoint, no Lambda role with secret-creation authority). Order: store migrations first (Postgres via its advisory migration lock; DynamoDB verifies provisioned schema metadata), then Secrets Manager `CreateSecret` as the atomic create-or-read handoff: the winner's secret holds the DSN and the first API token, and a retry registers that same token if interrupted. The CLI prints only the secret ARN; no credential is a Terraform input, output or log value.
- New insert-only `ProjectRepo.createToken` semantics stop retries or concurrent bootstrap from reviving a revoked token. The command needs operator-provided non-secret binding values and AWS credentials and supports independent top-level store and KV selections. Real IAM, AWS consistency and network access were M3h checks (later verified).

### Measurements (local emulators, not AWS predictions)

| Measurement | Result |
|---|---|
| winterbaume #61, 40 concurrent writers | numeric count 2 beside serialized count 1; 2,510 attempts for 40 events (9 fulfilled, 31 failed) |
| DynamoDB Local, 40 writers (unchanged shared contract) | 439 transactions / 40 events (10.97 per event); later 394 (9.85), prior 433 (10.82) |
| DynamoDB Local, same-issue same-timestamp stress, 200 writers | 23.18 transaction attempts per event, zero failures |
| Same, 500 writers | 58.55 attempts per submitted event; 213 of 500 operations hit the 80-attempt contention cap |
| Batched grouped path | see [issue-keyed-grouped-recording.md](issue-keyed-grouped-recording.md) |

The retry cap alone does not solve hot-issue contention; the stress harness verified the stored count equalled successful operations but counted all rejections together (only the first was classified as the retryable contention-limit error). Real-AWS numbers were taken in M3h (see TODO.md).

## Files

- `packages/adapters/store-dynamodb/` ... adapter (`DynamoStore`, runtime entry, `contract.emulated.test.ts`).
- `infra/modules/aws/dynamodb` ... table module (GSIs, shard-count item, policies).
- `packages/core` store port and `packages/testing` store contract suite (1,001-ID bundle lifecycle, blob-cleanup retry, 40-concurrent, concurrent CAS and active-key cases).
- [../DYNAMODB_DESIGN.md](../DYNAMODB_DESIGN.md), [../SUBJECT_INDEX_DESIGN.md](../SUBJECT_INDEX_DESIGN.md), [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md).

## Test Coverage

- Opt-in emulator command runs the whole shared store contract; until v0.2.10 only concurrent cases moved to the DynamoDB Local fallback (digest-pinned image, prints a skip if the image or Docker is absent) and the winterbaume #61 diagnostic ran separately and was visibly non-authoritative. At v0.2.10 the fallback exclusions were removed.
- A deterministic fake HTTP transport covers condition failure with a returned issue image and duplicate event without emulator timing; separate interrupted active-deletion test; Postgres separate-pool and DynamoDB Local store-plus-KV tests for concurrent bootstrap (Secrets Manager via fake HTTP).
- The CAS and active-key concurrency cases also ran on DynamoDB Local because winterbaume admitted both writers under load.

## Pitfalls

- Superseded (do not re-adopt): transactional lookup items with 16-way event partitions, eventual issue-index counts as erasure proof, an admission epoch as a stale-transaction fence, and DynamoDB-resident subject-index items.
- Do not add a TTL backstop on pending bundle metadata or manifest chunks: after an arbitrarily long outage the TTL sweeper could remove the only recovery record, conflicting with ARCHITECTURE.md's resumable interrupted-cleanup guarantee (owner decision: no TTL, scheduled and monitored cleanup instead). The marker TTL and its crash-reclamation limitation remain.
- An eventually consistent GSI cannot establish that all ownership markers have been removed; use the strongly consistent chunk enumeration.
- Existing bundle rows need the release/pending index backfill before listings are complete; backfill requires a complete external inventory.
- The 255-character indexed key boundary (Postgres) and the 200,000-byte payload threshold vs the full DynamoDB item size need explicit handling at port level.
- Diagnostic emulator numbers are noisy single runs; do not quote them as AWS contention.
- Deployed bootstrap: `ProjectRepo.createToken` is insert-only; do not replace with an upsert.

Sources: 2026-11-21 — M3e DynamoDB design for review; 2026-11-21 — M3e revised DynamoDB and subject-index design; 2026-11-21 — M3e final design revision; 2026-11-21 — M3e stage 1 shared contracts; 2026-11-21 — M3e stage 1 table infrastructure and emulator; 2026-11-21 — DynamoDB stage 1 step C in progress; 2026-11-21 — DynamoDB bundle lifecycle; 2026-11-21 — DynamoDB stage 1 step D in progress; 2026-11-21 — DynamoDB conditional-write fallback; 2026-11-21 — DynamoDB stage 1 events and narrow issue guards; 2026-11-21 — DynamoDB deployment blockers and bootstrap; 2026-11-21 — DynamoDB review: buffered listings and bundle recovery decision; 2026-11-22 — Immutable record claim publications; 2026-11-22 — DynamoDB bundle index repair.
