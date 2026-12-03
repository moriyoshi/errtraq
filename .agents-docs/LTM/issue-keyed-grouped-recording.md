# Issue-Keyed Grouped Recording

## Summary

Hot issues are recorded through a dedicated, issue-keyed FIFO `record` queue that batches same-issue events into one store transaction, instead of one conditional transaction per event. Direct mode (record straight into the store) stays available and is the default for standalone; Lambda plus SQS defaults to grouped. This document records the core contracts, the batched store writes, the FIFO infrastructure, the pipeline and recovery cron, the measurements, and the later `project-read` capability. The plan and cost examples are in [../ISSUE_KEYED_QUEUE_PLAN.md](../ISSUE_KEYED_QUEUE_PLAN.md); architecture is canonical in [../../ARCHITECTURE.md](../../ARCHITECTURE.md).

## Key Facts

- Owner decisions: a second issue-keyed queue and batched recording for hot issues; no TTL on pending bundle metadata or manifest chunks (scheduled, monitored cleanup instead); direct mode remains available.
- The `record` role uses a dedicated FIFO queue (plus FIFO DLQ) even in shared-queue mode. FIFO serializes normal delivery within a visibility lease but is not a fence against expired leases, retries, mode transitions or other writers: datastore conditions and idempotency stay essential. DLQ redrive can change effective processing order.
- Conservative non-provisioned Lambda FIFO batch size is at most ten. AWS's SQS Lambda guide also describes larger totals with provisioned pollers while the parameter page still says ten; per-group size and the newer mode need real AWS testing.
- Capabilities are explicit: every store exposes `recordEvents` and declares whether it supports it; every queue declares its grouping capability. Unsupported stores reject grouped recording and grouped stack validation rejects them. `RoutedTopic` is the single routed-topic type; the record route is conditional.
- Memory queue enforces serial delivery by group within a physical queue while other groups progress. Memory store implements atomic 1..10-item homogeneous `recordEvents` groups with duplicate and regression results.
- Grouped consumers get a read-only `project-read` store capability (see below), not the whole store.
- Claim checks (large payloads) are content-addressed for overflow and use fresh timestamped UUID keys per publication; expiry is handled by an S3 lifecycle rule (default 30 days), not a cron; a missing claim is poison and redrives to the DLQ (see [retention-ttl-and-blob-cleanup.md](retention-ttl-and-blob-cleanup.md)).

## Details

### Batched active-store writes

- SQLite and Postgres execute a homogeneous record group in one transaction using the existing per-issue lock (Postgres takes its advisory lock before touching event rows).
- DynamoDB issues one conditional transaction for the group's distinct new events and one count update. Cancellation reasons identify duplicates before a rebuilt retry; count/status preimages preserve correctness under API updates or overlapping delivery leases. A request token is stable inside one request-layer retry and changes when the transaction is rebuilt. See [dynamodb-store-design.md](dynamodb-store-design.md).
- Tests cover SQL rollback, DynamoDB duplicate cancellation, a concurrent resolution and the transaction-size bound.

### SQS FIFO and infrastructure

- The SQS descriptor derives a dedicated record FIFO queue and FIFO DLQ alongside standard queues, with per-queue policies and a Lambda event-source mapping. The runtime sends explicit group and deduplication IDs; same-group entries are never placed in one send request (partial batch success could reorder them).
- FIFO push dispatch groups records and, as Lambda guidance requires, returns the failed record and all subsequent unprocessed records after the first failure; the record handler stops processing a group at its first failure. A delivery whose `MessageGroupId` differs from the envelope `groupKey` fails with every later record of the invocation.
- Winterbaume at the then-pin retained FIFO creation and basic deduplication but dropped high-throughput attributes, omitted group attributes and permitted a second receive from an in-flight group; the opt-in real-provider FIFO apply used a scratch module copy omitting only the discarded settings (production HCL unchanged). Fixed by v0.2.10; see [winterbaume-emulator-harness.md](winterbaume-emulator-harness.md). Actual FIFO ordering, event attributes, poison handling and throughput were real-AWS checks (M3h).

### Pipeline

- The normalizing consumer publishes a versioned normalized record before deleting the staged envelope. Large records use content-addressed claim checks; grouped overflow payloads are content-addressed so conflicting duplicate deliveries cannot overwrite the first event's data.
- The record handler commits valid same-issue prefixes in batches of at most ten records and 3 MiB, retries a poison record and its group remainder, and lets other groups advance. Claim checks must survive queue retention and redrive.
- Lambda plus SQS defaults to grouped recording and adds a record function alongside split consumers; standalone remains direct unless the record role is configured. Neither mode emitted notifications at this point. Terraform validation uses the real derived grants and both queue triggers.
- Core and memory contracts (earlier stage): omitted grouping and `recordEvents` capabilities meant unsupported and `recordEvents` was temporarily optional; the legacy `CoreTopic` excluded `record`. Both temporary shapes were removed by the explicit-capabilities change (all stores and queues declare capabilities; `RoutedTopic` is the only alias).

### Recovery cron

- Lambda schedules staged-envelope recovery every five minutes and ignores staged keys younger than ten minutes. Recovery messages identify themselves, so a message racing successful deletion of the staged object is acknowledged without a misleading missing-blob error.
- The `Skipping unreadable blob` / `ENOENT` warning is a separate filesystem startup-scan race (a file can vanish between directory enumeration and open); missing files are skipped quietly, corruption and other read errors still warn.

### Measurements (DynamoDB Local, not AWS)

| Scenario | Result |
|---|---|
| Batched store path, one sequential writer, groups of ten | 20 transactions for 200 events, 50 for 500 (0.10 transactions per event, no retries) |
| Pipeline: four concurrent memory-queue workers plus 40 background events, 200 hot-issue events | 4.26 s (rerun 3.96 s); 1 transaction per hot event, 0 retries, max same-group concurrency 1 |
| Same, 500 events | 9.48 s (rerun 9.80 s); same properties |

The memory queue dispatches one message per invocation, so the pipeline figures measure serialized single-item writes, not FIFO batching or AWS throughput; effective Lambda batch sizes and real-AWS contention were measured later in M3h (see [aws-real-run-lessons.md](aws-real-run-lessons.md)).

### Grouped consumer reads project records (`project-read`)

Owner decision: rather than rejecting a per-project `issueEvents` override for grouped stacks, the grouped consumer gets a read-only store capability `project-read` (a new `PortRequirement` row, feature `rate-project`: grouped mode and `issueRateLimit` enabled), so limit-disabled and cap-only stacks keep a consumer with no store policy or table binding. See [rate-rejection.md](rate-rejection.md).

1. The model expressed it without a design change because store capabilities already carry per-capability policy outputs (`key-read` is the precedent). The DynamoDB module gained `project-read` = `GetItem` on the table ARN only (indexes excluded) with `ForAllValues:StringLike dynamodb:LeadingKeys ["PROJECT|*"]` and `Null LeadingKeys false`. `PROJECT|*` cannot match `PROJECTSLUG|...` (the separator follows the prefix) but cannot name one project, so the grant covers every project record: the same exposure as store `read` on those items, without events, issues, keys or tokens.
2. SQL stores are not per-function: the Postgres IAM descriptor maps `project-read` to the single `rds-db:connect` read policy and the secret and SQLite descriptors to `null`, so the restriction exists only in code.
3. Code-level narrowing: `ConsumerOptions.projects` (a `Pick<ProjectRepo, "get">` built by `projectReader`) replaces passing the store. Lambda and standalone pass it only for grouped mode with the per-issue limit; the Lambda handler throws at construction when that limit is on but the function has no store, rather than silently ignoring overrides. Previously a consumer sharing a function with the record role received the whole store in grouped mode.
4. `project-read` belongs to the read-only capability set that rejects write-class policy outputs.
5. Existing-resource stores must supply `policies["project-read"]` only when a grouped stack enables the per-issue limit.

## Files

- `packages/core` ... recording modes, `record` role/route, `RoutedTopic`, capability validation, normalizing consumer and record handler.
- `packages/adapters/queue-memory`, `queue-sqs` (FIFO), `store-sql`, `store-dynamodb`, `packages/testing` contract suites (grouping, `recordEvents`, concurrent pullers).
- `infra/modules/aws/sqs`, `infra/modules/aws/dynamodb` (`project-read`), `infra/modules/aws/lambda-app`.
- [../ISSUE_KEYED_QUEUE_PLAN.md](../ISSUE_KEYED_QUEUE_PLAN.md), [../M3_BLOB_CLEANUP_DESIGN.md](../M3_BLOB_CLEANUP_DESIGN.md).

## Test Coverage

- Memory-queue contract (retries, concurrent pullers, serial delivery by group), store `recordEvents` contract across memory, SQL and DynamoDB (rollback, duplicate cancellation, concurrent resolution, transaction-size bound), FIFO dispatch tests, Terraform validation with real derived grants, recovery-cron tests.
- Opt-in emulator FIFO apply and DynamoDB Local pipeline runs; real FIFO behaviour verified in M3h.

## Pitfalls

- Do not assume FIFO order is a fence: leases expire, retries and mode switches happen. Keep conditions and idempotency in the store.
- A fresh claim key per retry can increase orphan claim storage until lifecycle expiry; legacy digest keys still need safe handling.
- Never send same-group entries in a single `SendMessageBatch`.
- `project-read` on SQL stores is enforced in code only; do not rely on the IAM descriptor for restriction there.
- An emulator atomicity diagnostic can pass once and fail on retry; the exception remained pinned until v0.2.10 fixed the emulator.
- Lambda FIFO large-batch (provisioned pollers) behaviour is untested; keep batches at ten.

Sources: 2026-11-21 — Issue-keyed recording design; 2026-11-21 — Issue-keyed recording: core and memory contracts; 2026-11-21 — Batched active-store writes; 2026-11-22 — Issue-keyed SQS FIFO and infrastructure; 2026-11-22 — Issue-keyed recording pipeline; 2026-11-22 — Grouped pipeline measurement and recovery cron; 2026-11-22 — Explicit grouped-delivery contracts; 2026-11-25 — Grouped consumer reads project records.
