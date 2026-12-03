# Bootstrap decisions and the M0 port contracts

## Summary

The project's founding choices (language, catalog protocol, cloud order, emulator, erasure approach, working model) and the contract decisions that M0 (slices M0a to M0d) fixed in core ports, stack config, the contract harness and the in-memory fakes. The canonical shapes are in [ARCHITECTURE.md](../../ARCHITECTURE.md); this document keeps the reasons, the semantics the contract suites pin, and the pitfalls found while closing M0.

## Key Facts

- TypeScript was chosen because it is the only candidate (vs. Go, Rust) that runs natively on every target platform, Cloudflare Workers and Vercel included.
- The Iceberg catalog is always reached through the Iceberg REST catalog protocol (Lakekeeper, S3 Tables, Glue REST, R2 Data Catalog all work).
- Cloud order: AWS first, then Cloudflare; local standalone before both. First Sentry scope: error events, releases, sourcemaps.
- Local S3 emulation uses winterbaume, not MinIO; it supports path-style addressing only, so every S3 client (blob adapter, Lakekeeper warehouse, DuckDB, the Terraform AWS provider) must force path style.
- End-user PII erasure uses Iceberg v3 deletion vectors, which only mask rows, so the design pairs them with a later physical rewrite and snapshot expiry. The least-certain area (which engines write and honor v3 deletion vectors through a REST catalog) was left to the M4 spike, with a native committer as fallback.
- The IaC layer generates a Terraform root (module composition plus tfvars) from the stack config; the modules are hand-written HCL.
- Working model: Claude Code orchestrates and reviews; a Codex session implements one milestone slice at a time, one commit per slice. Codex cannot write to `.git` or `.agents/` and has no registry access, so commits and journal entries come from the orchestrator.
- Agent docs live in `.agents-docs/` (not `.agents/docs` as in the sibling `cornus` repo) because the Codex sandbox treats `.agents/` as read-only. Skills stay under `.agents/skills`. The name `docs/` stays free for a user-facing docs site.
- M0 test baseline at close: 93 tests, clean-clone gate passing without `dist`.

## Details

### Contract decisions taken where ARCHITECTURE.md left the contract open

- Ids, `Timestamp` (UTC ISO 8601 instant), `Day` and `Cursor` are branded strings. `Page<T>` has a nullable `nextCursor`; the federated cursor keeps separate active and archive positions.
- Queue `Message` is `{ key, body }` where `key` is a generic idempotency key, since not every message is an event (archival sends `archive.project`). A `Queue` exposes its consumer side as optional `pull` / `push` sources matching `capabilities.delivery`. Push sources own platform-specific async acknowledgement (`PushSource.handle`); queue deliveries retain their topic.
- There is no `Scheduler` port: `schedule()` / `cancel()` does not fit serverless, where cron is declared in infrastructure. Core exports a static `CronJob` table type and a `CronHandler`; scheduling is a platform concern (an infra trigger of kind `cron`, or an in-process timer on standalone).
- `MetaRepo` compare-and-set takes `expectedVersion: number | null`; `null` means "create if missing". Unfinished erasure requests are listed by state with a cursor for the cron job.
- `ProjectKey` stores no DSN (it depends on the serving host); API tokens are looked up by hash.
- `SubjectSelector` is a tagged union; a completed `ErasureRequest` keeps only a selector hash.
- `BlobStore.put` accepts `Uint8Array | ReadableStream` plus an optional size hint, because S3-style stores need a known length. KV increments and blob byte ranges are port operations.
- A stack selection is `{ manifest, infra, runtimeModule, config, existing? }`: everything infra generation and the build need without importing adapter runtime code. `existing` is user input on the selection, not part of the `InfraDescriptor`.
- Runtime, compute mode (`function` / `long-lived`) and the deployed function roles (`ingest` / `api` / `consumer` / `cron`) belong to the `PlatformManifest`. `validateStack` checks port kind, runtime support, adapter config schemas, pull-only queue vs. function compute, capability requirements, that grants and triggers reference deployed roles, and that `existing` bindings cover exactly the descriptor's binding names. After M0d it also rejects malformed structures, refs, bindings, capabilities and triggers, catches schema failures and resolves parsed adapter configs. Existing bindings can substitute a trigger output only when the descriptor maps that output to a supplied binding. (The grant model without a source field was redesigned in M2a; see [infra-model-m2a.md](infra-model-m2a.md).)

### Ingestion and event-query semantics pinned by M0

- Ingest is one atomic `recordEvent` operation. Deterministic issue ids are supplied by core, and duplicate events neither bump nor reopen issues. Concrete adapters must implement it with their native transaction or atomic batch. (Before M0d, event insert and issue bump were separate, and a crash between them needed a recovery design; the insert returned whether the row was new, and duplicate inserts preserved the original row.)
- Regression uses server `receivedAt`, not the client timestamp. A resolved issue regresses only for an occurrence after `resolvedAt`.
- Issue lists sort descending with issue id as tie-breaker and a half-open time range on `lastSeen`. Event lists and archival scans use ascending `(receivedAt, eventId)`; scan cutoff is exclusive, while subject erasure includes events at the request timestamp. A scan limit bounds the returned batch, and the scan port returns one page per call with explicit cursor and limit. Event queries use exclusive `(receivedAt, eventId)` keysets and descending order by default; the same key can resume both active and archive sources after a partial merge, and the contract covers interleaved and duplicate events.
- Non-`lastSeen` sorts reject `lastSeen` ranges unless the store explicitly supports them. Issue tag filtering is deferred: `tagFilter: indexed-only` does not say which keys are indexed and `Issue` has no promoted tags, so the fake rejects tag queries (the unsupported-filter test uses an unindexed key).
- Canonical timestamps are restricted to four-digit years to preserve chronological string ordering; `toTimestamp` rejects extended-year dates.
- Erasure is bounded, returns per-issue counts and overflow keys, and issue repair preserves the old pointer when no active event remains.
- The metadata fake requires an initial version of zero and increments of one; CAS races are tested for archive and erasure records.
- Repeated archive append of the same batch id must be safe; the fake preserves the original append result after a physical rewrite. Archive staging keys carry a nonce.
- Optional page-size limits were added to blob listing, erasure-state listing, project listing and release listing so suites can force multiple pages without relying on a fake-specific default.

### Contract harness design

- Archive adapters own their staged batch encoding and push queues receive platform-specific events, so the reusable suites accept staging and push-delivery hooks. The memory archive uses JSON test batches, not production Parquet. Its snapshot expiry is a no-op (no historical snapshots), so the M4 raw-storage erasure and crash-safety checks remain necessary.
- Delay and TTL suites require a controllable clock (an explicit advance hook); queue push coverage also needs a platform event driver. Vitest is a peer dependency of the testing package because the exported suite factories register Vitest tests.
- The in-memory active store also runs the shared contracts with the TTL strategy and a fake clock so event expiry is exercised.

### Tooling and layering

- `pnpm typecheck` also type-checks test files through `tsconfig.tests.json` (no emit). Core and HTTP typecheck against WebWorker libs without automatic Node types.
- The layering check uses the TypeScript type checker so only references to the real `Buffer` / `process` globals are flagged, not same-named properties or local bindings; it also uses a bare-import allowlist and checks adapter and platform boundaries.
- Tests use the `development` export condition to load source; production builds use `dist`. Vitest excludes local agent workspaces and pnpm stores so temporary verification copies are not discovered as suites.

### M0 closure and research

- M0 was reviewed three ways: slice-by-slice by the orchestrator, by an independent reviewer who walked the ports through ingest, the archival and erasure state machines, DynamoDB and SQL adapters and Terraform generation, and by re-review of the M0d fixes. Unfixed findings went to TODO.md (the M2a infra-model redesign, the M4 staging overwrite).
- Clean-clone verification (orchestrator with registry access): fresh copy of tracked files, `pnpm install --frozen-lockfile`, then `pnpm typecheck`, `pnpm lint`, `pnpm test` (93 tests) pass with no `dist`; `pnpm build` then emits `dist`. Workspace packages resolve from source in tests and typecheck, and from `dist` only after a build.
- ARCHITECTURE.md was updated to the final M0 port shapes (atomic `recordEvent`, core-minted issue ids, numeric project ids, canonical timestamps, keyset event paging, `PushSource.handle`, static cron table, bounded `deleteBySubject` with issue repair, nonce in staging key).
- Desk research for the M4 spike is in [../M4_ICEBERG_SPIKE_RESEARCH.md](../M4_ICEBERG_SPIKE_RESEARCH.md) (documentation and source reading only). Headlines: DuckDB 2.0 attaches REST catalogs and writes v3 deletion vectors but cannot set snapshot summary properties (append idempotency stays with the `archive_batch` column plus pre-check); Lakekeeper supports a custom S3 endpoint with path-style access and runs its own maintenance queues; S3 Tables supports v3 and its compaction applies deletes; Athena cannot read v3; Cloudflare's catalog is the weak spot.

## Files

- `packages/core` ports, stack-config and `validateStack` (see ARCHITECTURE.md "Ports").
- `packages/testing` contract suites and in-memory fakes (suite factories register Vitest tests).
- `tsconfig.tests.json` test typecheck; layering check script under the lint step.
- [../M4_ICEBERG_SPIKE_RESEARCH.md](../M4_ICEBERG_SPIKE_RESEARCH.md), [../QUALITY_GATE.md](../QUALITY_GATE.md).

## Test Coverage

`pnpm typecheck`, `pnpm lint`, `pnpm test` (93 tests at M0 close). Contract suites cover pagination with forced small limits, CAS races, TTL and delay with fake clocks, interleaved/duplicate federation, bounded erasure with issue repair.

## Pitfalls

- A fresh offline install can fail on missing cached tarballs; registry-backed installation must be verified in a networked clone (the orchestrator does this).
- The memory archive's no-op snapshot expiry means passing the shared archive suite says nothing about physical erasure; do not treat it as proof.
- Do not build an adapter on the earlier two-step insert-then-bump model; ingest atomicity is part of the port contract.
- Tag filtering and sort-with-range combinations must reject through `capabilities`, not scan.
- Timestamps outside four-digit years break lexicographic ordering; always go through `toTimestamp`.

Sources: 2026-11-21 — Project bootstrap decisions; 2026-11-21 — M0b: contract decisions in core ports and stack config; 2026-11-21 — Agent docs live in `.agents-docs/`; 2026-11-21 — M0c: contract harness and memory semantics; 2026-11-21 — M0c review: delivery, scan and pagination contracts; 2026-11-21 — M0d: atomic ingestion and M0 review fixes; 2026-11-21 — M0 closed: final review, verification and research.
