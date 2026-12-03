# Ingest Pipeline Synthesis

## Summary

An event enters through the Sentry-compatible HTTP ingest (auth, decompression, a per-DSN-key rate limit, identifier and size limits), is staged as a raw envelope in the blob store (claim check), and is published to the queue. The normalizing consumer reads the claim, normalizes and groups the event, applies rate rejection (per-issue limit, new-issue cap) and admission, then records it either directly in the active store or, in grouped mode, via a dedicated issue-keyed FIFO `record` queue whose handler batches same-issue events into one store transaction. Every hop is at-least-once, so idempotency on `eventId`, atomic `recordOccurrence` and conditional store writes carry correctness; ordering and counters are best-effort. Architecture is canonical in [../../ARCHITECTURE.md](../../ARCHITECTURE.md); the grouped design is in [../ISSUE_KEYED_QUEUE_PLAN.md](../ISSUE_KEYED_QUEUE_PLAN.md) and blob cleanup in [../M3_BLOB_CLEANUP_DESIGN.md](../M3_BLOB_CLEANUP_DESIGN.md).

## Included Documents

| Document | Focus |
|----------|-------|
| [m1-local-adapters-and-ingest.md](./m1-local-adapters-and-ingest.md) | Local stack (SQLite, local queue/blob/KV), the original ingest pipeline, claim-check recovery, fixtures, standalone runner |
| [issue-keyed-grouped-recording.md](./issue-keyed-grouped-recording.md) | Grouped recording: FIFO `record` queue, batched `recordEvents`, recovery cron, `project-read` capability |
| [rate-rejection.md](./rate-rejection.md) | Per-key ingest limit, per-issue limit, new-issue cap, exact counting markers, per-project overrides, drop counts |
| [http-api-surface-and-limits.md](./http-api-surface-and-limits.md) | `key-read` capability, identifier limits, token list/revoke, deflate framing, public URL `host` pitfall |

## Stable Knowledge

### Path of an event

- Ingest: auth via query key or `X-Sentry-Auth` (header DSN checked from the first decompressed line); envelope item lengths in bytes with newline fallback; header and event ids must agree, absent ids become random 32-digit hex; unsupported item types are accepted and logged as dropped. Gzip and deflate use Web `DecompressionStream`; Brotli only if the runtime supports it, else 415.
- Claim check: the raw envelope is staged in the blob store under a unique key (retaining receipt time and the message idempotency key), then published. Publish failure returns 503 and best-effort deletes the raw object. Large payloads overflow (threshold 200,000 bytes) to `project/event` keys, content-addressed; existing events are checked before writing duplicate data. Later unidentified event items derive stable ids from claim id plus item ordinal.
- Consumer: malformed events are logged and acknowledged as poison; storage and queue failures retry; messages for other topics are retried, not acknowledged. A missing claim is bounded-retried (five attempts) then acknowledged locally, and is poison (DLQ) on cloud queues. Completion markers were removed in favour of bounded missing-blob retries.
- Grouping: SHA-256 of JSON-encoded components, then project id plus fingerprint gives the issue id; client fingerprints replace default grouping and expand `{{ default }}`. Titles and culprit/exception metadata are capped at 200 characters.
- Recording: direct mode records straight into the store (default for standalone); grouped mode (default for Lambda plus SQS) publishes a versioned normalized record to the `record` FIFO queue before deleting the staged envelope. The handler commits valid same-issue prefixes (at most ten records and 3 MiB) in one transaction and retries a poison record and its group remainder while other groups advance.

### Contracts and capabilities

- Port semantics are the contract: queue handlers at-least-once and idempotent on `eventId`; `EventRepo.put` idempotent on `(projectId, eventId)`; `IssueRepo.recordOccurrence` one atomic operation; `MetaRepo` CAS on `version`.
- FIFO order is not a fence (expired leases, retries, mode transitions, other writers, DLQ redrive). Datastore conditions stay essential.
- Capabilities are explicit: every store declares `recordEvents` support and every queue its grouping capability; unsupported stores reject grouped recording and grouped stack validation rejects them. `RoutedTopic` is the single routed-topic type. Stores reject unsupported queries (for example SQLite `lastSeenRangeOnOtherSort: false`) rather than scan.
- Batched writes: SQLite and Postgres run one transaction under the per-issue lock; DynamoDB runs one conditional transaction for distinct new events plus one count update (cancellation reasons identify duplicates before a rebuilt retry; request tokens are stable within a request-layer retry only).
- Read-only narrow capabilities: `key-read` (ingest, `GetItem` on `KEY|*`) and `project-read` (grouped consumer, `GetItem` on `PROJECT|*`). On SQL stores both restrictions exist only in code.

### Limits at the HTTP and store boundary

- Envelope limit 1 MiB (shared by ingest and consumer in standalone); per-DSN-key limit 60 event items per minute by default (positive safe integer, or `null` to disable; a reserved ingest-scoped environment binding on Lambda); KV counters are keyed by project-key id.
- Timestamps accepted within 30 days before receipt or one minute after; `{{auto}}` user IP is discarded.
- Identifier limits (`packages/core/src/identifier-limits.ts`, applied by every store through `withIdentifierLimits`): ids 1-100 characters of `[A-Za-z0-9._:@+=~-]` starting alphanumeric; indexed text at most 255 UTF-8 bytes. Violations raise `InvalidIdentifierError` (HTTP 400); reads are not validated. `normalizeEvent` truncates client-controlled user, release and environment values on code point boundaries so the queue is not poisoned.
- Deflate: ingest picks zlib or raw deflate from the first two bytes.

### Rate rejection

- Two downstream limits plus a counter: per-issue event limit (`issueEvents`), approximate new-issue cap, dropped counter, all on KV with fixed aligned windows on ingest `receivedAt` (retries stay in the original window).
- Stack-wide `rateRejection` defaults `onKvFailure` to `allow`; KV grants are conditional (consumer: per-issue limit or direct-mode new-issue cap; record role: new-issue cap only; API: read only when a limit is enabled).
- Exact counting uses marker keys `rate:charged:<kind>:<project>:<id>:<bucket>` (first attempt when `increment` returns 1) and stored decisions `rate:outcome:...`; the dropped counter needs its own per-event marker; markers set by a failed call are deleted under `retry`; duplicates within one call share the first verdict.
- Per-project overrides (`Project.rateLimits`) can only tighten the stack limits; resolved by `RateRejector` via `effectiveRateLimits`, written via `validateProjectRateLimits`.
- Issue responses expose an approximate dropped count for the current window; KV failure omits the field.

### Local stack facts (M1)

- Local queue is pull-only, drops after 10 attempts (no DLQ); filesystem blob keys are SHA-256 encoded; memory KV is process-local. Standalone defaults: data dir `.errtraq/`, `127.0.0.1:8787` (`ERRTRAQ_DATA_DIR`, `ERRTRAQ_PORT`). Startup requeues staged blobs; shutdown waits up to five seconds.
- The SDK Dedupe integration drops consecutive identical errors client-side, so counts above one need distinct call sites or a replayed envelope.
- Token administration is CLI-only: `errtraq token list|revoke --stack --org [--id] [--force]`; `ProjectRepo.listTokens` and idempotent `revokeToken`; revoking the last active token needs `--force`.

### Contradictions between sources

- Deflate: m1-local-adapters-and-ingest.md says raw-deflate "remains deferred"; http-api-surface-and-limits.md says ingest accepts both zlib and raw deflate by a two-byte heuristic. The later document (HTTP) reflects the current behaviour; treat the M1 statement as superseded.
- Grouped per-issue override: rate-rejection.md says the grouped consumer has no store, cannot read overrides, and the CLI therefore rejects an `issueEvents` override for grouped stacks. issue-keyed-grouped-recording.md (2026-11-25) says the grouped consumer now gets read-only `project-read` via `ConsumerOptions.projects` instead of rejecting the override. The later document wins; the rate-rejection statements (and its last pitfall) are likely stale. Verify the CLI behaviour in `packages/cli` before relying on either.
- Token enumeration: m1 says tokens minted before M1g cannot be enumerated or revoked; http-api-surface-and-limits.md added list/revoke (revocable via the `KEYID|token|id` marker; legacy tokens backfilled lazily on DynamoDB). Read the M1 pitfall as historical.
- Rate numbers: m1 lists both "60 events per key per 60 seconds" and a "local rate limit of 10,000 event items per minute" without explaining how they relate (likely the core-level versus HTTP-level limits, which must be configured consistently). rate-rejection.md only names the 60 per minute per-key default.
- M1 states a 262-test closing gate; this is a historical count, not a current one.

## Operational Guidance

- Idempotency on `eventId`: any change on the consumer, record handler or store must tolerate redelivery. Never rely on queue order, FIFO included; keep the condition in the store. Test duplicate and redelivered cases in the contract suite first.
- At-least-once queues: failures that are transient (storage, queue publish, KV under `retry`, project read) must retry; only malformed events and unrecoverable claims are acknowledged. Preserve the order "publish normalized record, then delete the staged envelope".
- Atomic `recordOccurrence`: keep it one operation; grouped recording must go through `recordEvents` (homogeneous group of 1 to 10) and a store without the capability must reject, not fall back or scan.
- FIFO sends: explicit group and deduplication ids; never put same-group entries in one `SendMessageBatch`; push dispatch returns the failed record and all later records; keep Lambda batches at ten.
- Limits belong at the HTTP boundary: reject oversized or invalid input before it reaches the queue; truncate (not reject) client-controlled fields downstream. Keep ingest limit and core limits consistent; do not accept a configured limit on a path that cannot enforce it.
- Rate rejection: counters are deliberately non-idempotent (a retry may be charged again); do not "fix" without redesigning the marker protocol. Use `receivedAt` windows. A project read failure always fails the batch for retry.
- New store or queue adapter: declare `recordEvents` and grouping capabilities, add `project-read` / `key-read` policy outputs where required, pass the `rateRejectionPipelineSuite` and the `recordEvents` contract, and apply `withIdentifierLimits`.
- After setting `url.host`, set `url.port` too.
- Keep `core` and `http` free of `node:*` and zod-heavy root imports in runtime bundles (`@moriyoshi/errtraq-core/store` for `summarizeApiToken`).

## Files

- `packages/core` ... recording modes, `record` role and route, `RoutedTopic`, normalizing consumer, record handler, rate helper, `RateRejector`, `effectiveRateLimits`, `validateProjectRateLimits`, `src/identifier-limits.ts`.
- `packages/http` ... ingest and API; `packages/http/src/public-url.ts`.
- `packages/adapters/*` ... `store-sql`, `store-dynamodb`, `queue-memory`, `queue-sqs` (FIFO), local queue, blob-fs, `blob-gcs` (`sessionUrl`), memory KV.
- `packages/platforms/standalone`, the Lambda platform, and `packages/cli` (token, bootstrap, `project rate-limits`).
- `packages/testing` ... contract suites, `rateRejectionPipelineSuite`.
- `infra/modules/aws/sqs`, `infra/modules/aws/dynamodb` (`key-read`, `project-read`), `infra/modules/aws/lambda-app`; `scripts/infra-roots.mjs`.
- SDK fixtures plus scrubber script; opt-in e2e.

## Tests

- Gate: `pnpm typecheck`, `pnpm lint`, `pnpm test` (focused: `pnpm --filter @moriyoshi/errtraq-testing test`).
- `pnpm e2e` (opt-in real Sentry SDK check); `pnpm test:postgres`; `pnpm test:aws-emulated` (emulator, opt-in).
- Named coverage: `rateRejectionPipelineSuite` (memory and SQLite), store `recordEvents` contract (memory, SQL, DynamoDB), memory-queue group serial delivery, FIFO dispatch tests, recovery-cron tests, generated-root grant tests with mutation checks, `public-url.test.ts`, `dev-platform.test.ts`, `runtime-bundles.test.ts`, fixture scrub test, SQLite query-plan tests.
- Real-AWS checks (M3h) covered FIFO ordering, poison handling and rate rejection; see [aws-real-run-lessons.md](./aws-real-run-lessons.md).

## Pitfalls

- FIFO order is not a fence; fresh claim keys per retry can leave orphan claims until lifecycle expiry (30 days default); staged and overflow blobs orphaned by ambiguous failures need a cleanup policy ([retention-ttl-and-blob-cleanup.md](./retention-ttl-and-blob-cleanup.md)).
- Ambiguous publish can leave a missing claim; do not treat that as a bug in the retry logic.
- Redelivery differs by mode in rate counting: direct mode skips an existing event before charging; grouped mode charges and counts it dropped while the record is stored once.
- A failed outcome write admits the retry once uncharged; delayed events land in past buckets and are absent from the current drop count.
- `pnpm test:aws-emulated` can fail on `dynamodb-conditional-atomicity` ("no longer reproduces") because the race is probabilistic; rerun.
- `project-read` and `key-read` restrictions are code-only on SQL stores.
- A raw deflate stream whose first two bytes form a valid zlib header cannot be distinguished.
- Non-snapshot forward paging can skip or repeat when a sort key moves between requests.
- Event TTL must respect archive commit and retention changes; issues never receive TTLs.
- The real-SDK e2e script cannot be reused unchanged on a rate-rejection stack (it waits for hot counts the limit never allows).
