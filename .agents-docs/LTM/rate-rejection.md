# Rate-Based Rejection

## Summary

Errtraq rejects excess ingest in two places: a per-DSN-key limit at ingest (60 event items per minute by default) and a downstream "rate rejection" stage (per-issue limit and new-issue cap) enforced by the queue consumer and the grouped record handler, using KV counters. This document records how the stage is configured, granted, counted exactly, overridden per project and surfaced as approximate drop counts, plus the behaviours that follow from non-idempotent counters. Architecture lives in [ARCHITECTURE.md](../../ARCHITECTURE.md); the grouped pipeline is in [issue-keyed-grouped-recording.md](issue-keyed-grouped-recording.md).

## Key Facts

- Ingest key limit: Lambda and standalone expose the same setting: 60 event items per minute per DSN key by default, a positive safe integer for another limit, `null` to disable. On Lambda it is a reserved, ingest-scoped platform environment binding in the derived deployment view, so Terraform can change it without rebuilding the bundle. KV counters stay keyed by project-key ID; a separate project-wide limit is an open product decision.
- Stack-wide `rateRejection` validates the helper bounds and defaults the failure policy `onKvFailure` to `allow`. It reaches the deployed plan, the Lambda entry and the standalone platform context.
- Two limits plus a counter: per-issue event limit (`issueEvents`), approximate new-issue cap, and a dropped counter. They use different windows, so counters carry a `<kind>` (`issue`, `new`, `dropped`).
- Windows are fixed, aligned windows on ingest `receivedAt` (not delivery time), so retries are attributed to the original window. When both limits are on, the issue limit sets the dropped-counter window.
- KV access is granted conditionally: the consumer gets KV read/write only for the per-issue limit or the direct-mode new-issue cap; the grouped record role gets it only for the new-issue cap; the API gets KV read only when a limit is enabled (it reads the dropped counts). Requirement-derived bindings follow the same scopes.
- A KV failure under `retry` happens before any prepared event is forwarded or recorded; a project read failure is not a KV failure and always fails the batch for retry regardless of `onKvFailure`.
- Exact counting is built on marker keys (below); per-project overrides can only tighten the stack limits.

## Details

### Rollout shape (what the stage guards)

The helper (independent fixed-window counter) is tested for batch ordering, project isolation, bounds, disabled behaviour and failure handling. Dropped counts read only the current aligned window (no two-window total labelled as one window). Failure logs carry aggregate context without provider error text or names. Stack configuration rejects an explicit limit until both execution paths and their KV grants exist, because accepting a configured limit without enforcing it would silently lose the operator's protection; that guard is now lifted and generated roots test the grant combinations with mutation checks that add or remove access.

### Consumer and record handler enforcement

- The consumer groups unsuppressed candidates across a delivery batch by project, issue and received-at window before charging the per-issue counter.
- Direct mode pre-reads each candidate issue for the approximate new-issue cap. Grouped mode leaves that cap to the grouped `RecordHandler` and the consumer never reads the store.
- The `RecordHandler` reads issue existence consistently before admission, counts each absent issue once per window within a delivery group, acknowledges rejected records and records approximate drops. It re-checks between chunks while the issue is absent and keeps a successful admission only for the current invocation. This relies on a read-after-write contract for `IssueRepo.get` (a DynamoDB strong-read test makes the assumption explicit).
- Downstream handoff failures retry their own deliveries.
- Standalone and Lambda pass settings and KV to both handlers.
- Logging: consumer and record handlers collect KV failures per delivery batch and emit one privacy-safe aggregate warning at batch completion. Concurrent increments settle before retry errors propagate, so late failure logs cannot escape the batch.

### Exact counting

`increment` returning 1 on a marker key `rate:charged:<kind>:<project>:<id>:<bucket>` is the first-attempt signal; the decision is then stored at `rate:outcome:...` and retries read it. KV key length (2048 bytes in DynamoDB) is far from reached and KV table grants carry no key-prefix conditions, so no grant or snapshot changed.

Non-obvious rules:

1. The dropped counter needs its own per-event marker; otherwise a retry of an already-rejected event (outcome reused, no charge) would count a drop again. A cap rejection of a later event of the same issue is a first attempt as an event even though the cap decision is reused.
2. When any marker increment fails under `retry`, markers this call already set are deleted; otherwise the retry sees marker above 1, no outcome, and admits uncharged.
3. Duplicates of one event inside a single call share the first one's verdict; otherwise the follower would find its leader's outcome not yet written and be admitted.
4. A failed outcome write (or crash) leaves marker without outcome, so the retry admits once uncharged, even for an event that was over the limit; two concurrent consumers can do the same.
5. An increment returning 1 after a TTL expiry is a first attempt again; acceptable because markers live twice the window.

### Behaviour pinned by `rateRejectionPipelineSuite`

The suite (testing package, run on the in-memory and SQLite stores) drives the real consumer and record handler in both record modes. Counters are non-idempotent, so: a retried delivery is charged again (a retry can be dropped wholesale by the per-issue limit); a redelivered event is skipped before charging in direct mode but charged and counted as dropped in grouped mode (no event read in the consumer), while the record is still stored once; a failed KV increment under `retry` is not charged, so its redelivery is charged once.

### Per-project overrides

- `Project.rateLimits` is stored in the existing JSON-shaped project rows (memory, SQL `data` column, DynamoDB item); no SQL migration.
- `RateRejector` resolves effective limits (memoized per delivery batch scope only) with `effectiveRateLimits` (minimum with the stack, clamp invalid, ignore disabled); writes go through `validateProjectRateLimits`. Overrides can only tighten.
- Per-project overrides work in both record modes. The grouped-mode consumer reads project records through a narrow `project-read` store capability (feature `rate-project` in `packages/core/src/stack-requirements.ts`) to resolve per-project `issueEvents` limits; the direct-mode consumer already has store read. The new-issue cap override is applied by the record handler, which has the store.
- `errtraq bootstrap` applies limits to a new project only and fails with a conflict when the project exists with different ones. `errtraq project rate-limits` reads the deployed store directly and needs `ERRTRAQ_STORE_TABLE` and `ERRTRAQ_KV_TABLE` in the operator environment.

### Approximate drop counts on issue responses

Issue list and detail responses expose the current fixed-window approximate dropped count when a rate limit is enabled; KV failures omit the field. A delayed event can increment a past bucket and be absent from the current response; the response identifies its basis and bounds.

### Real AWS observations

See [aws-real-run-lessons.md](aws-real-run-lessons.md): hot issues of 200 and 500 events recorded exactly 20 with a 20/min cap; ten new fingerprints in one window created exactly five issues; `approximateDropped` reads 0 once the window has passed; exact counting held in both modes when the first delivery failed after the charge; the SDK e2e script cannot be reused unchanged on a rate-rejection stack because it waits for hot counts the limit never allows.

## Files

- `packages/core/src/` rate helper, `RateRejector`, `effectiveRateLimits`, `validateProjectRateLimits` (consumer and record handler integration).
- `packages/testing/` `rateRejectionPipelineSuite`.
- Stack config and generated-root assertions for KV grants: `infra` descriptors and `scripts/infra-roots.mjs`.
- `packages/cli` project rate-limit and bootstrap commands.

## Test Coverage

`rateRejectionPipelineSuite` (in-memory, SQLite), helper unit tests (ordering, isolation, bounds, disabled, failure), generated-root combination tests with mutation checks, real-AWS run 2 and run 3 (B5). Run with `pnpm --filter @moriyoshi/errtraq-testing test` and `pnpm test`.

## Pitfalls

- Windows use `receivedAt`: delayed events land in past buckets and are absent from the current dropped count by design (see TODO on exact delayed-event attribution).
- A retry can be charged again by design (non-idempotent counters); do not "fix" this without redesigning the marker protocol.
- Do not accept a limit in config on a path that cannot enforce it.
- Superseded belief: grouped stacks once could not honour a per-project `issueEvents` override because the consumer had no store, and the CLI rejected it. The consumer later gained the `project-read` capability ("Grouped consumer reads project records"), so the override now works on grouped stacks too.

Sources: Lambda ingest rate configuration; M3 stage 3 rate-based rejection; Rate-rejection stack configuration; Grouped new-issue admission groundwork; Guarded consumer rate enforcement; Rate rejection deployment access; Approximate drop counts on issue responses; Batch-level rate-rejection failure logging; Rate-rejection integration coverage; Exact rate counting and per-project overrides.
