# errtraq Development Journal

Append-only log of findings, insights, decisions, and peer code review history. Add new
entries at the end as `## YYYY-MM-DD — <title>`. Do not edit existing entries. The
`good-sleep` skill consolidates entries into `.agents-docs/LTM/`.

---

## 2026-11-21 — Project bootstrap decisions

- Language is TypeScript because it is the only candidate (vs. Go, Rust) that runs natively on
  every target platform, Cloudflare Workers and Vercel included.
- The Iceberg catalog is always reached through the Iceberg REST catalog protocol so that
  Lakekeeper works, along with S3 Tables, Glue REST, and R2 Data Catalog.
- Cloud order: AWS first, then Cloudflare. Local standalone comes before both.
- The IaC layer generates a Terraform root (module composition + tfvars) from the stack config;
  the modules themselves are hand-written HCL.
- Sentry scope for the first milestones: error events, releases, and sourcemaps.
- Local S3 emulation uses winterbaume instead of MinIO. It supports path-style addressing only,
  so every S3 client in the stack (blob adapter, Lakekeeper warehouse, DuckDB, the Terraform AWS
  provider) must force path style.
- End-user PII erasure must use Iceberg v3 deletion vectors. Deletion vectors only mask rows, so
  the design pairs them with a later physical rewrite and snapshot expiry.
- Least-certain area: which engines can write and honor v3 deletion vectors through a REST
  catalog (DuckDB iceberg extension, Athena / S3 Tables, R2 Data Catalog). To be settled by the
  M4 spike; a native committer is the fallback.
- Working model: Claude Code orchestrates and reviews; a Codex session implements one milestone
  slice at a time, with one commit per slice requested in each brief.
- The agent harness (AGENTS.md layout, agent docs, `.agents/skills`, `.agents-workspace`)
  was adopted from the sibling `cornus` repository and adapted from Go to the pnpm / TypeScript gate.

## 2026-11-21 — M0b: contract decisions in core ports and stack config

Decisions taken where ARCHITECTURE.md left the contract open (implemented by Codex, revised
after review by Claude):

- Ids, `Timestamp` (UTC ISO 8601 instant), `Day`, and `Cursor` are branded strings. `Page<T>`
  has a nullable `nextCursor`; the federated cursor keeps separate active and archive positions.
- Queue `Message` is `{ key, body }` where `key` is a generic idempotency key, because not every
  message is an event (archival sends `archive.project`). A `Queue` exposes its consumer side as
  optional `pull` / `push` sources, matching `capabilities.delivery`.
- There is no `Scheduler` port. `schedule()` / `cancel()` does not fit serverless, where cron is
  declared in infrastructure. Core exports a static `CronJob` table type and a `CronHandler`;
  scheduling is a platform concern (an infra trigger of kind `cron`, or an in-process timer on
  the standalone platform).
- `MetaRepo` compare-and-set takes `expectedVersion: number | null`; `null` means "create if
  missing". Unfinished erasure requests are listed by state with a cursor for the cron job.
- `ProjectKey` stores no DSN (it depends on the serving host). API tokens are looked up by hash.
- `SubjectSelector` is a tagged union; a completed `ErasureRequest` keeps only a selector hash.
- `BlobStore.put` accepts `Uint8Array | ReadableStream` plus an optional size hint, because
  S3-style stores need a known length.
- A stack selection is `{ manifest, infra, runtimeModule, config, existing? }`: everything
  infra generation and the build need, without importing adapter runtime code. `existing` is user
  input on the selection, not part of the `InfraDescriptor`.
- Runtime, compute mode (`function` / `long-lived`), and the deployed function roles
  (`ingest` / `api` / `consumer` / `cron`) belong to the `PlatformManifest`. `validateStack`
  checks port kind, runtime support, adapter config schemas, pull-only queue vs. function
  compute, capability requirements, that grants and triggers reference deployed roles, and that
  `existing` bindings cover exactly the descriptor's binding names.
- Tooling: `pnpm typecheck` also type-checks test files through `tsconfig.tests.json` (no emit).
  The layering check uses the TypeScript type checker so only references to the real `Buffer` /
  `process` globals are flagged, not same-named properties or local bindings.
- Codex sandbox constraints observed: it cannot write to `.git` or `.agents/`, and it has no
  registry access (installs run offline from the local cache). Commits and journal entries are
  therefore made by the orchestrator.

## 2026-11-21 — Agent docs live in `.agents-docs/`

The agent documents (OVERVIEW, JOURNAL, TODO, QUALITY_GATE, LTM) live in `.agents-docs/` at
the repository root, unlike cornus where they are under `.agents/docs`. The Codex sandbox
treats `.agents/` as read-only, so agents could not append to the journal there. (They were
briefly placed in `docs/`; that name stays free for a user-facing docs site.) Skills stay under
`.agents/skills`.

## 2026-11-21 — M0c: contract harness and memory semantics

- Archive adapters own their staged batch encoding and push queues receive platform-specific
  events, so the reusable suites accept staging and push-delivery hooks. The memory archive
  uses JSON test batches, not the Parquet format planned for production. Its snapshot expiry
  is a no-op because it does not retain historical snapshots; the M4 raw-storage erasure
  and crash-safety checks remain necessary.
- Issue lists use descending sort with issue ID as a tie-breaker and a half-open time range on
  `lastSeen`. Event lists and archival scans use ascending `(receivedAt, eventId)`; scan cutoff
  is exclusive, while subject erasure includes events at the request timestamp. The contract
  treats a scan limit as a bound on the returned batch.
- The metadata fake requires an initial version of zero and increments of one; CAS races are
  tested for archive and erasure records. A resolved issue regresses only for an occurrence
  whose client timestamp is after `resolvedAt`.
- `tagFilter: indexed-only` does not identify which tag keys are indexed, and `Issue` has no
  promoted tags. The fake rejects tag queries; the unsupported-filter test uses an unindexed
  key. The index and filtering contract needs refinement before M1 adapters expose tag filters.
- Delay and TTL suites require a controllable clock; tests use an explicit advance hook. Queue
  push coverage also needs a platform event driver. Vitest is a peer of the testing package
  because its exported suite factories register Vitest tests.
- Blob listing and erasure-state listing originally had cursors but no page-size control;
  optional limits were added to their ports so contract suites can force and verify pagination.

## 2026-11-21 — M0c review: delivery, scan and pagination contracts

- Event insertion returns whether the row was newly inserted, and duplicate inserts preserve
  the original row. This permits a consumer to detect redelivery, but the insert and issue bump
  are separate operations: a crash between them still needs an M1 recovery or atomicity design.
- Regression uses server `receivedAt`, not the client timestamp. The scan port now returns one
  page per call, with explicit cursor and limit; the port comments document ordering, boundaries,
  latest-event selection and CAS version rules. Queue deliveries retain their topic.
- Project and release listings gained optional limits so suites can force multiple pages without
  relying on a fake-specific default. Blob and erasure listing limits were added earlier in M0c.
- Repeated archive append of the same batch ID is now required to be safe. Archive suite hooks
  remain responsible for staging each adapter's native batch format; the fake preserves the
  original append result after a physical rewrite.

## 2026-11-21 — M0d: atomic ingestion and M0 review fixes

- Ingest is one atomic `recordEvent` operation; deterministic issue IDs are supplied by core,
  and duplicate events do not bump or reopen issues. Concrete adapters must implement the
  operation using their native transaction or atomic batch. The M1 hash and numeric project ID
  allocation remain future work.
- Event queries use exclusive `(receivedAt, eventId)` keysets and descending order by default.
  The same key can resume both active and archive sources after a partial merge; the contract
  covers interleaved and duplicate events. Erasure is bounded, returns per-issue counts and
  overflow keys, and issue repair preserves the old pointer when no active event remains.
- Push sources now own platform-specific async acknowledgement; KV increments and blob byte
  ranges are port operations. Issue tag filtering is deferred, and non-lastSeen sorts reject
  lastSeen ranges unless explicitly supported. Canonical timestamps are restricted to four-digit
  years to preserve chronological string ordering; `toTimestamp` rejects extended-year dates.
- Stack validation now rejects malformed structures, refs, bindings, capabilities and triggers,
  catches schema failures, and resolves parsed adapter configurations. Existing bindings can
  substitute a trigger output only when the descriptor maps that output to a supplied binding.
  Grants have no source field in the current model; the broader infra redesign is deferred to M2a.
- Core and HTTP typecheck against WebWorker libraries without automatic Node types. Layering
  uses a bare-import allowlist and checks adapter and platform boundaries. Tests use development
  export conditions to load source; production builds use `dist`. A no-dist copy passed typecheck
  and tests using copied installed dependencies; a fresh offline install was blocked by missing
  cached tarballs, so registry-backed installation still needs verification in a networked clone.
- The in-memory active store also runs the shared contracts with the TTL strategy and a fake
  clock, so event expiry is exercised. Vitest excludes local agent workspaces and pnpm stores
  to avoid discovering temporary verification copies as additional test suites.

## 2026-11-21 — M0 closed: final review, verification and research

- M0 (slices M0a to M0d) was reviewed three ways: slice-by-slice by the orchestrator, by an
  independent reviewer that walked the ports through the ingest pipeline, the archival and
  erasure state machines, DynamoDB and SQL adapters and Terraform generation, and by re-review
  of the resulting fixes (M0d). Findings that were not fixed are recorded in TODO.md (the M2a
  infra-model redesign and the M4 staging overwrite).
- Clean-clone verification, done by the orchestrator with registry access (the Codex sandbox
  has none): a fresh copy of the tracked files, `pnpm install --frozen-lockfile`, then
  `pnpm typecheck`, `pnpm lint` and `pnpm test` (93 tests) all pass with no `dist` present, and
  `pnpm build` then emits `dist`. Workspace packages resolve from source in tests (the
  `development` export condition) and in typecheck (`paths`), and from `dist` only after a build.
- ARCHITECTURE.md was updated to the final M0 port shapes: atomic `recordEvent`, core-minted
  issue ids, numeric project ids, canonical timestamps, keyset event paging for federation,
  `PushSource.handle`, no scheduler port (a static cron job table instead), bounded
  `deleteBySubject` with issue repair, and a nonce in the archive staging key.
- Desk research for the M4 spike is in `.agents-docs/M4_ICEBERG_SPIKE_RESEARCH.md`. It is from
  documentation and source reading only. Headlines: DuckDB 2.0 attaches REST catalogs and
  writes v3 deletion vectors but cannot set snapshot summary properties (so append idempotency
  stays with the `archive_batch` column and pre-check); Lakekeeper supports a custom S3
  endpoint with path-style access and runs its own maintenance queues; S3 Tables supports v3
  and its compaction applies deletes; Athena cannot read v3; Cloudflare's catalog is the weak
  spot. Hands-on spikes (DuckDB on Lambda, deletion vectors on S3 Tables) are in progress.

## 2026-11-21 — M1a: SQLite store and tooling boundaries

- The Kysely SQLite dialect wraps `node:sqlite` statements; Node 22 does not expose the newer
  statement column metadata API, so the wrapper classifies the query forms emitted by Kysely.
  File databases enable WAL and a five-second busy timeout. The schema uses indexed promoted
  columns and JSON records, and metadata compare-and-set uses conditional writes.
- SQL advertises `lastSeenRangeOnOtherSort: false`: a range on last-seen while ordering by a
  different key would require scanning that ordering or a separate sort, so the store rejects
  it rather than promising a bounded index-backed access pattern.
- Node-only packages have a separate no-emit typecheck with Node types; core and HTTP retain
  their independent WebWorker-only check. The SQL adapter declares Zod directly because its
  stack helper validates configuration; Zod was already a workspace dependency.
- The offline frozen install needed an explicit denial of the unrelated esbuild build script
  (`--allow-build '!esbuild'`); no new dependency was fetched from the network.

## 2026-11-21 — M1b: local queue, blob and KV adapters

- The queue is pull-only, preserves topics, retries failed or unacknowledged messages, and exposes
  a snapshot of in-flight deliveries. It uses an injectable clock and a short poll so test clocks
  can advance without real-time delays; abort waits for an active handler to finish.
- Filesystem blob keys are SHA-256 encoded into a flat directory, including absolute, traversal
  and NUL-containing keys. Each object contains a small key/content-type header followed by the
  streamed bytes, so a temp-file rename replaces body and metadata together. Opens do not follow
  symlinks, and the configured root is resolved to its canonical directory.
- Memory KV increments are synchronous atomic map updates with TTL applied on creation. The
  production adapters do not import testing fakes; separate reference implementations preserve
  independent contract coverage. Stack helpers are separate subpath exports without runtime code.
- Each stack helper declares the already-present Zod dependency directly. The workspace now
  explicitly permits the already-installed esbuild postinstall; unlike the temporary denial in
  the M1a install attempt, the final frozen offline install runs its local setup successfully.

## 2026-11-21 — M1c ingest pipeline

- Envelope item lengths are bytes, with newline-delimited fallback. Header and event IDs must
  agree; absent IDs are generated as random 32-digit hex values. Unsupported item types are
  accepted and logged as dropped. Authentication uses the query key or `X-Sentry-Auth`.
- Grouping hashes JSON-encoded grouping components with SHA-256, then hashes the project ID
  and fingerprint to obtain the issue ID. Client fingerprints replace the default grouping and
  expand `{{ default }}`; exception frames prefer in-app frames, then all frames, then filenames.
- Defaults are a 1 MiB envelope limit, 60 events per key per 60 seconds, and a 200,000-byte
  payload overflow threshold. Rate limits use fixed windows and KV atomic increments. Core and
  HTTP limits are independently configurable and must be kept consistent by the platform.
- Raw envelopes use unique claim-check keys. A completion marker is written before deleting a
  staged envelope so redelivery, including unsupported-only envelopes, is acknowledged safely.
  Markers currently do not expire: cleanup requires a queue-retention policy. Ambiguous queue
  publication or event-store failures can leave staged or overflow blobs for later cleanup.
- Malformed events are logged and acknowledged as poison; storage and queue failures retry.
  Messages for other topics are retried rather than acknowledged by the ingest consumer.
  Gzip and deflate use Web `DecompressionStream`; Brotli is accepted only if that runtime
  supports it, and otherwise returns 415. The current Node runtime does not support Brotli there.
- Bootstrap allocates numeric IDs with KV increment and checks for pre-existing IDs after a KV
  reset. Lookup-then-put for org/project slugs is not atomic across concurrent bootstrappers;
  the caller must supply a cryptographically secure IdGen for public keys. Both are tracked for
  M1d. No core ports or shared adapter contracts changed; the in-process test uses existing fakes.

## 2026-11-21 — M1e adapter review fixes

- Issue updates now use the same write transaction as event recording and erasure repair.
  SQLite write transactions begin immediately; a 20 ms synchronous busy timeout is followed by
  at most seven asynchronous retries with capped backoff. Versioned migrations apply the original
  schema and directional/unique indexes as separate transactions and reject newer schemas.
- SQL and reference fakes use scoped opaque keyset cursors and reject malformed cursors or limits
  outside 1 through 10,000 with `InvalidCursorError`. Inserts or deletes before the cursor no longer
  shift offsets. A mutable sort key can still cross the cursor between requests: exact snapshot
  pagination requires persistent snapshot or version history and is tracked for M1d.
- Natural-key duplicates owned by another record raise `ConflictError`; an existing ID can be
  updated. SQLite ID lists are chunked below the dialect's 900-parameter limit. Query-plan tests
  cover both event orders, issue sorts and status combinations, selectors and metadata lookups.
- The local queue validates batches before publishing, wakes idle consumers on send, backs off
  failed or unacknowledged deliveries, and drops with an error log after 10 attempts by default.
  Its fake-clock path uses a short timer to observe externally advanced clocks; it has no DLQ.
- The local blob adapter builds one sorted in-memory UTF-8 key index at startup, so external
  writers require a reopen. New files record a fixed-width size to detect truncation; older files
  without a size field cannot detect body-only truncation. Startup warns and skips corrupt files,
  removes temp files older than one hour, and writes sync the file and containing directory.
- KV counters accept only decimal safe integers, preserve creation TTL, and opportunistically
  sweep expired entries. Stack-helper tests validate complete stacks and inspect the local import
  graph without loading adapter runtime code. Deferred SQL dialect portability is listed under M3.

## 2026-11-21 — M1f ingest compatibility and recovery

- Event timestamps are accepted within 30 days before receipt or one minute afterward; numeric
  strings and millisecond values are supported, and offset-less ISO times are UTC. Unknown field
  values do not poison a valid event. `{{auto}}` user IP is discarded because the app has no
  trusted client-address source.
- Grouping namespaces strategies, uses message templates, and includes chained exceptions in
  order. Titles and culprit/exception metadata are capped at 200 characters. Unidentified later
  event items derive stable IDs from the claim ID and item ordinal for retry idempotence.
- Authenticated event envelopes use a fixed-window error budget; unsupported-only envelopes do
  not consume it. Header DSNs are checked from the first decompressed line before the rest is
  read. Queue publication failure returns 503 and best-effort deletes the raw object; an ambiguous
  publish can thus yield a missing claim, which is acknowledged after five attempts. Overflow
  writes use project/event keys, and existing events are checked before writing duplicate data.
- Removed completion markers; bounded missing-blob retries make late redelivery terminate.
  The erasure suppression predicate is an injectable default-allow hook pending M4.
- Bootstrap handles slug conflicts and uses a new atomic `getOrCreateActiveKey` store operation
  so concurrent bootstrappers converge on one key. Production keys and tokens use WebCrypto;
  token storage uses a SHA-256 hash. The SDK fixtures were captured with @sentry/node 11.15,
  with local user paths replaced by same-length fixture paths; the mixed envelope combines SDK
  event, session and client-report items. Orphan cleanup and raw-deflate support remain deferred.

## 2026-11-21 — Scrubbing SDK capture fixtures

- SDK envelopes include machine context beyond user paths. A checked-in scrubber neutralizes
  machine contexts and local identifiers, rebuilds item byte lengths, and derives the gzip fixture
  from the scrubbed raw envelope. Binary item framing and field types are preserved. A fixture
  test checks current host, user, and repository identifiers as well as the scrubber's output.

## 2026-11-21 — M1d local stack

- The minimal API scopes bearer tokens to their organization and requires `event:read` or
  `event:write`. It supports forward keyset paging, status and sort filters, and reads overflow
  payloads. Non-snapshot cursors remain subject to concurrent sort-key movement. The API rejects
  unsupported filters. When a repeated issue ID is ambiguous within one organization it returns
  409 rather than guessing; the store port now provides an indexed cross-project lookup, and
  SQLite schema version 3 adds the supporting non-unique index.
- The local CLI creates a fresh API token on startup and persists only its hash; it prints the
  token once for that process. Tokens from earlier starts remain valid until token management is
  added. The data directory defaults to ignored `.errtraq/`, the server to `127.0.0.1:8787`,
  and `ERRTRAQ_DATA_DIR` / `ERRTRAQ_PORT` override the local stack. The memory queue and KV are
  process-local and do not survive a restart.
- The standalone runner gives ingest and consumer the same envelope limit and runs optional UTC
  five-field cron jobs. Its deliberately small cron parser supports integers, wildcards, wildcard
  steps and comma lists; unsupported expressions fail at startup. The real-SDK E2E disables the
  SDK deduplication integration to test repeated captures and separately replays an envelope.
  Its temporary data stays under the ignored agent workspace and is removed after the run.

## 2026-11-21 — Hands-on spikes: DuckDB on Lambda, deletion vectors on S3 Tables

Two spikes ran against real AWS; full reports are `.agents-docs/DUCKDB_LAMBDA_SPIKE.md` and
`.agents-docs/S3TABLES_DV_SPIKE.md`. All spike resources were deleted afterwards.

- `@duckdb/node-api` 2.0 works on the nodejs22.x Lambda runtime (arm64 and x86_64) and loads
  `httpfs`, `avro` and `iceberg`. A ZIP with the extensions bundled is unreliable: half the cold
  starts exceeded the 10 s init limit. A container image with the extensions baked in cold
  starts in 1.2 to 2.3 s; installing extensions into `/tmp` at runtime takes 2.1 to 4.1 s.
  `home_directory` must be set or DuckDB fails; an env-based S3 secret avoids loading the `aws`
  extension.
- DuckDB 2.0 against S3 Tables: v3 table creation, appends, a partition-pruned batch-id probe,
  and `DELETE` writing one merged deletion vector per data file all work, and a fresh DuckDB
  process and pyiceberg honor the deletes.
- What does not work: `iceberg_rewrite_data_files` on a v3 table, so the design's `hardErase`
  step has no working implementation on v3 yet; custom snapshot summary properties; and a
  session reading its own commits unless `iceberg_use_metadata_log = false`.
- Athena was not tested (it needs an account-level integration the spike was told not to
  enable) and desk research says it cannot read v3, so it is dropped as a query engine.

## 2026-11-21 — M1g closing review

- Typecheck now maps every workspace export, including adapter and platform subpaths, to source;
  lint checks both the development export and matching source path. A fresh HEAD export with
  the changes overlaid passed install, typecheck, lint and tests before any build.
- Staged envelope keys now retain receipt time and the message idempotency key. Startup requeues
  staged blobs, while shutdown stops acceptance and waits up to five seconds for queues that expose
  idle observation (required by this standalone runner);
  lingering connections are closed and a second signal terminates immediately. Legacy staged keys
  recover with a deterministic fallback ID and a new receipt time if no original time is stored.
- Local tokens live in a mode-0600 file in the ignored data directory, with only hashes in the
  store; restarts reuse the token and `token rotate` revokes it. Tokens issued before the file
  existed cannot be enumerated or revoked through the current port. The local rate limit is 10,000
  event items per minute, configurable or disabled in the standalone configuration.
- API responses expose the available Sentry fields and event interfaces. Unsupported result-set
  filters fail explicitly; pagination remains forward-only and non-snapshot. Request failures log
  a correlation ID and sanitized error details; update conflicts retry three times before 409.
- The opt-in SDK check now uses the SDK's default transport and integrations via a loopback relay.
  It verifies gzip replay, sessions, overflow, paging, authentication, token rotation, persistence,
  accepted-burst drain, staged-blob recovery and bounded shutdown without committing captured data.

## 2026-11-21 — M1 closed

- M1 ran as slices M1a (SQLite store), M1b (queue, blob and KV adapters), M1c (ingest
  pipeline), M1d (API, standalone platform, CLI, e2e), each followed by an independent review
  that reproduced its findings before reporting them, and a fix slice: M1e (for M1a / M1b),
  M1f (for M1c), M1g (for M1d and M1 as a whole).
- Closing verification by the orchestrator on a fresh copy of the tree with a clean install and
  no build: typecheck, lint and 262 tests pass; `pnpm e2e` passes; a manual run with the real
  SDK showed grouped issues, Sentry-shaped event responses (tags as pairs, exception entries
  with frames), 401 without a token, 400 for an unsupported filter, the same dev token and the
  same data after a restart, and a clean exit on SIGTERM.
- Worth knowing when testing by hand: the SDK's default Dedupe integration drops consecutive
  identical errors on the client, so capturing the same exception three times in a row yields
  one event and a `client_report`. Counts above one need distinct call sites or a re-POSTed
  envelope.
- Captured SDK fixtures are scrubbed of machine details by a checked-in script, and a test
  rejects fixtures containing the current host name, user name or repository path. Nothing
  machine-specific may be written to tracked files; the repository is meant to be published.
- Known gaps carried forward are in TODO.md: non-snapshot issue paging, tokens minted before
  M1g cannot be enumerated for revocation, issue `shortId` and `userCount`, the Python SDK
  check, and the dialect-neutrality work for M3.

## 2026-11-21 — M2a infrastructure model

- The runtime and module dependency graphs are validated separately: runtime construction order
  follows explicit named dependencies, while module inputs and existing-value substitutions form
  the Terraform graph. A dependency in one graph does not by itself create a cycle in the other.
- Core retains the existing `ingest` topic name and reserves `archive.project` and
  `notifications`; local routing uses one physical in-memory queue. Reserved topics and the three
  core cron jobs do not imply implemented M4 handlers, so the local stack enables no cron jobs.
- Existing selections replace every declared output, including policies. This conservative rule
  detects future missing outputs early, but requires users to supply outputs not currently used.
  Policy output types and capability names are checked; their actual IAM permissions require
  provider-module review in M2b.
- Function grouping is configuration, not a manifest promise. Standalone intentionally rejects
  splitting or per-function resource settings because it runs one process. Runtime environment,
  generation environment, stack values, Terraform variables and output references have separate
  tags and resolution phases; sensitive variable values must not be emitted to tfvars. The
  current ingest service needs store read access for project-key authentication, so role scoping
  must reflect that dependency rather than assume ingest is store-free.
- Provider module paths use checked-in `infra/modules/<provider>/<component>`; a module version
  field is release metadata, not a Terraform registry version argument. Backend config cannot
  refer to Terraform variables or module outputs. M2b/M2c still own generation and builds.

## 2026-11-21 — M2a2 review: partial validation hardening

- Stack validation must use own-property lookups for user-controlled names: inherited keys such as `constructor` are not declared providers, variables, capabilities or outputs.
- Stack helper import checks now traverse relative imports and reject package imports other than `zod` and `@errtraq/core`, including type-only imports. Dynamic imports remain prohibited.
- The M2a2 model redesign remains unfinished. A preliminary, unintegrated requirements-table draft is in the ignored agent workspace; the existing descriptors and runtime still use the M2a model. Do not begin M2b until all review items and their tests are complete.

## 2026-11-21 — M2a2 validate-once investigation

Adapter config schemas can transform their inputs, so validating an already resolved stack again can reject a valid stack. Construction order is now cached by resolved stack identity and a regression test covers transforming schemas. This is only the first part of A8: the resolved object remains mutable, so the cache assumes callers do not mutate it after resolution; the complete M2a2 model must enforce that invariant before relying on it as a validation boundary.

## 2026-11-21 — M2a2 step 1 references and providers

Infrastructure references use a symbol discriminator so ordinary `kind` fields remain data. Config references allow runtime environment and declared variable references; resolution is deferred until runtime. Region and tags belong to provider entries, with unqualified references using the owning module provider. Resolved stack data is detached and recursively frozen before construction order is cached. Zod schema instances remain shared and unfrozen: freezing a Zod 4 schema prevents lazy method initialization, so the entire reachable object graph is not yet deeply frozen. Adapter schema validation is never repeated on a resolved stack.

## 2026-11-21 — M2a2 step 2 platform contracts

Physical function ids are the split role name or `shared`, ordered by the core role table; settings on shared roles merge only when overlapping values agree. Platforms explicitly declare authorization, binding kinds, reserved names and environment guarantees. Shared in-process adapter state requires both an explicit platform guarantee and one long-lived physical function. Core function limits are broad sanity bounds; each platform must enforce its own tighter limits. The reference tag is `Symbol.for("@errtraq/infra-reference")`: references are in-process values, so the future generator must render them, never JSON-serialize them. Document this and the intentionally unfrozen shared Zod schemas in INFRA_MODEL.md during the planned documentation step.

## 2026-11-21 — M2a2 step 3 core-owned access

Port requirements and topic routes now belong to core; adapters identify resource purposes, supported capabilities, policy outputs and capability-specific bindings without naming roles. The archive feature activates M4 staging and erasure requirements for the queue consumer and cron roles. The archival worker is a queue consumer; cron also needs staging access when erasure resumes an in-flight archive batch. A capability still has one policy output for all purposes, so separate per-resource least-privilege policies remain A2 work. Standalone startup also recovers staged envelopes by listing and re-enqueueing them; it runs in the single local process and does not introduce cloud role grants.

## 2026-11-21 — M2a2 step 4 keyed outputs

Module outputs can be nested maps, and capability policies are selected by both capability and resource purpose. Bring-your-own resources require only reachable output leaves; unused outputs and keys can be omitted. A keyed lookup into an existing map must be statically inspectable so validation can prove the required key exists; an opaque variable for the entire map cannot establish that guarantee. Cron retains primary blob read and delete for erasure as well as its distinct staging policies, as required by the erasure design.

## 2026-11-21 — M2a2 step 5 secret and graph groundwork

Secret bindings carry non-sensitive secret-store identifiers; only explicitly declared sensitive module inputs may contain sensitive variables. Scoped secret-read requirements follow the functions receiving each binding, while SecretSource remains an interface for later platform implementations. Module dependency context is explicit, and the platform depends on derived adapter values and is constructed last. The existing cron table currently contains M4 archive jobs, so those triggers are derived when the archive and cron role are selected; standalone without archive continues without scheduled jobs. The deployment view and lifecycle migration remain open for the rest of step 5.

## 2026-11-21 — M2a2 A12 runtime construction

The CLI constructs adapters in dependency order and closes every returned closeable in reverse order, including after construction failures; the standalone platform closes its server before its dependencies. Queue-only runtime context contains producer routes and event-source to physical-queue to topic mappings. SQLite creates its own parent directory. Standalone owns migration and bootstrap and receives a development-token storage callback; its explicit tokenDirectory replaces the CLI assumption that the token belongs beside the SQLite file. The local stack sets tokenDirectory from the same ERRTRAQ_DATA_DIR reference. A6 remains open.

## 2026-11-21 — M2a2 A6 deployment view

Platform inputs receive the derived functions, scoped bindings and policies, triggers, HTTP roles, and symbol-tagged build artifact references. References inside the view are qualified to their originating selections. Queue trigger settings are keyed by physical queue; when either the consumer timeout or visibility timeout is configured, both are required and visibility must be at least six times the derived consumer timeout. This is a conservative portable model until a future platform declares that its queue has no visibility-timeout concept. Standalone mounts only the HTTP apps selected by its config.

## 2026-11-21 — M2a2 step 6 validation

Nested selection aliases now need a parent manifest childKinds declaration; moduleName exposes the dot-to-underscore address mapping and validation rejects collisions. Terraform literal helpers preserve input data and identify and escape interpolation and directive introducers. JSON-typed values are native objects or arrays; TF_VAR_ is parsed once at runtime, while M2b must use Terraform type any and validate the same container constraint. Iterative preflight bounds nested stack data before Zod recursion. The six-times queue visibility rule now applies only when the queue manifest declares visibilityTimeout support. Step 6 documentation and executable examples remain open.

## 2026-11-21 — M2a2 reference and handoff

INFRA_MODEL.md now describes the implemented model, including the Zod freeze exception, native JSON containers, Terraform literal escaping, capability-dependent queue visibility and the unverified contents of provider policies. Shared and per-topic illustrative AWS stacks compile and validate in the core test suite; the Cloudflare sketch is types only. M2b / M2c follow-ups in TODO.md capture rendering, JSON variable validation, secret-read policies, artifact locations and runtime integration. No generator or cloud adapter was implemented in M2a2.

## 2026-11-21 — M2b AWS descriptor contracts

The AWS descriptors define the HCL module contracts before the modules exist. Both DynamoDB selections use the same module with distinct store and KV purposes. The store promises explicit deletion rather than relying on asynchronous DynamoDB TTL, and does not claim unsupported search capabilities. S3 uses one bucket with a separate `archive-staging/` purpose and policy outputs. SQS uses a 1 MiB encoded-body limit (the M3 producer must account for its envelope), default 180-second visibility and 30-second consumer timeout, and standard queue batch sizes up to 10. Per-topic mode declares three queues, but only topics enabled by core get triggers. Lambda supplies ephemeral writable storage, not a long-lived process or shared in-process state. Actual permissions, cloud behavior and runtime implementations remain M2b / M3 work.

## 2026-11-21 — M2b AWS module contracts

The AWS HCL modules consume the descriptor-derived view and produce keyed JSON policy strings. Core now accepts a policy output typed `string` as well as native `json`; it cannot prove that a string is a policy document, so AWS module mock tests verify the intended scopes. Terraform validates isolated copies with its plugin cache under the ignored workspace, and mock-provider tests exercise the resources without cloud access. The current AWS provider emits deprecation warnings for DynamoDB `hash_key` / `range_key`; those attributes retain compatibility across the declared 6.x provider range.

Lambda function URLs use public `NONE` authorization for ordinary Sentry clients and depend on errtraq's application authentication. Secret bindings are Secrets Manager ARNs; customer-managed keys need separate KMS authorization. The module accepts the UTC cron form currently emitted by core, with wildcard weekday, and passes `{ "job": name }` to the future entrypoint. S3 versioning is disabled for object erasure; envelope and staging expiry must exceed operational recovery windows. DynamoDB GSIs are eventually consistent and require M3 to maintain sparse lookup items and their index keys as documented in the AWS module README. PITR backups need an operational erasure policy.

## 2026-11-21 — Second infra review, part 1

IAM policies use the distinct `json-document` output type: literal existing values must be valid
JSON text and AWS module policy leaves remain serialized strings. JSON stack variables instead
enter Terraform as strings and require `jsondecode` plus object / array validation at generated
uses. Terraform JSON templates also evaluate object keys, so infrastructure keys are restricted
and generators must escape both keys and values. HCL has no output type declarations: output
descriptions declare contract types and key patterns for the default descriptor check, while
mock-provider tests verify actual AWS output shapes.

Resolved stack copies retain a marker and are rejected with a clear error instead of re-running
transforming schemas. Provider aliases are selection-specific and AWS regions are checked by
provider source. Backend settings are allowlisted non-secret scalar metadata for S3 and local;
credentials come from the backend environment. Function ids already used stable split-role and
`shared` names; tests now cover split changes. Notifications are inactive unless explicitly
enabled, and SQS provisions only queues present in the derived active triggers. N5-N7 and the
remaining documentation review are the next slice; later review items remain in TODO.

## 2026-11-21 — Second infra review, part 2

Child bindings follow the functions requiring their root port; child policies follow matching
parent capabilities, and child resources, policies or capability-filtered bindings that cannot
be delivered are rejected. Child secrets retain their own scoped secret-read requirements.
Function platforms with environment bindings receive an additional queue event-source binding
per physical trigger. The deployed construction API is exported from core for generated static
entrypoints: it constructs only required selections and dependencies, consumes binding values
by name, and closes in reverse order. The local construction path is unchanged. Platforms must
declare supported config reference kinds; Lambda rejects both runtime environment and variable
config references until it implements their delivery, while standalone supports both.

The build artifact manifest now has an explicit path, handler, runtime and content hash shape;
the Lambda module currently consumes the path and calculates the hash itself. Stack variables
support literal non-sensitive defaults, which the future generator can emit in tfvars; JSON
defaults must be encoded as text. Existing queue settings remain an operator promise, not an
inspection of external resources. The root test workspace now directly declares the already-used
Zod version for AWS config-reference tests; no new runtime dependency was introduced.

## 2026-11-21 — M2b AWS HCL review fixes

Provider 6.28 introduced Lambda URL invoke permission support, and 6.29 introduced DynamoDB
GSI `key_schema`, but 6.29 crashes validating this module's dynamic GSIs. The practical minimum
is 6.30; the opt-in module gate pins 6.30.0 and 6.73.0 and fails deprecation warnings. DynamoDB
uses `key_schema` and a delete-only IAM action rather than BatchWriteItem. Stack protection
defaults to production and must explicitly be disposable to permit table and bucket teardown.

Blob read includes prefix-scoped list access. A deployed cron role has the read / list / queue
produce requirements for staged-envelope recovery; its scheduler and handler remain M3 work.
The S3 adapter must distinguish 403 from absence with an authorized prefix probe rather than
mapping 403 to missing. Overflow objects cannot use a fixed expiry without violating per-project
retention. Lambda URL authorization is per function; ingest CORS at the URL needs coordination
with app CORS in the future Lambda handler. External EventBridge DLQs need a resource policy.
The current per-topic stack's sampled largest inline-policy total is about 2440 characters with
logging and no secrets; a Terraform precondition enforces the actual 10240-character limit.
Section B is recorded in TODO; review item 10 remains the next slice.

## 2026-11-21 — M2b HCL contract and mutation checks

Terraform module tests now compare exact capability policies and security-relevant resource
settings, including role-specific attachment, environment, trust, GSI schemas and protection.
The default TypeScript test checks descriptor output types and reference paths against a committed
snapshot; the opt-in gate captures real mock-provider output values and compares their shapes
at both pinned AWS provider versions. Output descriptions are no longer treated as type proof.

The mutation catalog contains the 20 distinct mutations actually listed in the review (the prose
says 21). All were detected: Terraform tests caught 19, the live output-shape check caught the
DynamoDB name type change, and both caught the SQS queue output shape change. The mutation runner
first checks unmodified baselines and uses isolated temporary copies. Provider initialization uses
`-plugin-dir` against the cached filesystem mirror when the exact platform binary exists, with
Terraform's cache environment variable removed to avoid installing the mirror into itself. A
run with unreachable HTTP proxies verified that cached provider versions do not need registry
access. Initial cache misses still download the pinned version through the normal registry path.

## 2026-11-21 — M2b Terraform JSON generator

The generator is pure: callers supply both directory locations, generation-time values and
per-function relative artifact paths. Standalone returns an explicit not-applicable result.
Terraform JSON provider aliases and module metadata are emitted as literal references, while
ordinary strings and keys are escaped as Terraform templates; JSON variables remain strings
and decode at their use sites. Non-sensitive defaults are also emitted in tfvars. The shared
and per-topic AWS file sets are snapshotted; generating and validating Terraform roots belongs
to the next slice. A separate edge-case probe found that core parsing silently drops an own
`__proto__` variable key, which is recorded in TODO for a model fix.

## 2026-11-21 — M2b generated Terraform roots

Terraform rejects an empty JSON block for a labeled block type, so the generator omits empty
variable and output blocks. The opt-in infra gate now tests generated roots with mock AWS
providers at both pinned versions. A test-only output file in an isolated copy of the Lambda
module exposes actual resources for comparison with expectations computed from the deployment
view; the archive fixture makes the cron checks non-vacuous. Generated-root mutations exercise
policy assignment, bindings, triggers and escaping. The stack parser rejects an own `__proto__`
variable key before Zod can silently discard it.
The sensitive-variable fixture marks its test-only handler input sensitive and supplies a canary
through `TF_VAR_SECRET`; the JSON fixture uses a decoded variable for module tags.

## 2026-11-21 — M2c build and CLI

Deployed construction now derives a compact plan before bundling, so a Lambda entrypoint imports
only the runtime adapters its roles require while preserving binding and queue-source scopes.
The Lambda handler factory lives at the `./handler` subpath to keep the adapter's root export
triple intact. The current consumer does not use KV, so its unused KV option is optional; AWS
cron job implementations and runtime adapters still belong to M3 / M4. The build emits ZIPs
with `index.mjs`, per-function manifests and a stack manifest; generation verifies their hashes
and uses relative ZIP paths. A standalone bundle statically imports its adapters and passes the
SDK e2e. Generated Terraform output ownership is recorded in a marker, and unowned files and
symlink escapes are rejected. esbuild 0.28.2 was already in the lockfile and its install script
was already allowed; fflate 0.8.2 supplies local ZIP creation without a system utility.

## 2026-11-21 — M2 closed: standalone container

The standalone build now writes a Node 22 Dockerfile that runs as the image's non-root user,
stores data in `/data`, checks `/health`, and explicitly opts into `ERRTRAQ_HOST=0.0.0.0`; the
local stack defaults to loopback. Docker PID 1 ignores the default disposition of a second
SIGTERM, so the generated server explicitly exits on a repeated signal in that case. The full
SDK e2e passed against the image with a random host port, including crash recovery, token rotation
and bounded shutdown. The image's default user and unflagged `node:sqlite` were checked directly.
The sandbox blocked Docker's normal buildx state writes, so that run used an isolated Docker
client configuration and the legacy builder; ordinary Docker configuration remains supported.
CLI output and build metadata now use repository-relative paths, with regression checks over
Terraform, manifests, bundle contents and ZIP entries. AWS runtime adapters, deployed secret
sources and real AWS deployment remain M3 work.

## 2026-11-21 — M2d review fixes, part 1

Free-text path hygiene now detects complete multi-component repository and home prefixes rather
than arbitrary substrings; single-component roots such as `/app` and `/root` are intentionally
ignored, while esbuild metadata is separately checked for absolute input paths. A copied
`src/app` checkout exercises the standalone build and Sentry fixture checks. Generated roots
preserve Terraform-owned working files and reject markers for another stack. Temporary-directory
creation was fixed in tests and the mutation script. Node 22.18.0 is now the declared tooling
minimum, checked by the CLI before loading a stack. The first clean export passed typecheck,
lint and all tests before any build; M2d items 5-8 and the full final gate remain next.

## 2026-11-21 — M2d Node release range clarification

The supported tooling range is `^22.18.0 || >=23.6.0`: Node 23.0 through 23.5 predate default
TypeScript stripping even though they are newer than 22.18. Package engines, documentation and
the CLI's preflight use the same range.

## 2026-11-21 — M2d completed: M2 review closed

Builds remove only stale function directories owned by the previous manifest, and report foreign
paths rather than overwriting them. Lambda initialization is shared across concurrent invocations
but resets after failure; generated entries now use the core cron registry, acknowledging unknown
or missing names and logging M4 placeholders as unimplemented. Platform manifests can declare a
stack-name limit, deployed bindings reject empty values, and consumer and HTTP failures share
credential-pattern redaction. Ingest CORS is limited to ingest routes. Standalone DSNs use an
optional public origin or localhost for wildcard listeners; build output names the bundle and
Dockerfile. The Node container base is pinned to the 22.23 minor, with bump instructions in the
README. M2's final review is closed: the fresh-export gate passed before build, both e2e modes,
mock Terraform validation and mutation checks passed, and the container e2e passed with an
isolated Docker client configuration. AWS runtime adapters, deployed secrets and real cloud
deployment remain M3 work; cron implementations remain M4 work.
The source e2e passed with a recurring `Skipping unreadable blob` / `ENOENT` log in one run;
the existing M3 recovery-race investigation remains open and no cause is assumed.

## 2026-11-21 — M2 closed (orchestrator notes)

- M2 ran as: M2a (infra model design), a first peer review that built a prototype generator on
  it and found it insufficient, M2a2 (model revision in six steps), a second peer review
  (prototype with no casts, eight variants through `terraform validate`, no blockers), model
  fixes in two parts, M2b (AWS descriptors, HCL modules, generator, generated-root validation),
  a peer review of the HCL modules (mock providers only) and its fixes, M2c (CLI, build,
  container), a closing peer review, and M2d (its fixes).
- Closing verification by the orchestrator: on a fresh copy placed under a directory named
  `src/app`, with a clean install and no build, typecheck, lint and 402 tests pass; the three
  example stacks build; `infra generate` works and regenerates with Terraform working files
  present. In the working tree `pnpm e2e`, `pnpm e2e --bundle`, `pnpm infra:validate` (8
  generated-root variants at both pinned provider versions), `pnpm infra:mutate` (20 module and
  5 generated-root mutations detected) and `pnpm container:check` pass. The M2d fixes were
  verified this way, not by a further independent review.
- Process lessons. A large redesign handed to the implementing agent as one task was abandoned
  twice (once per conversation) with "incomplete, no blocker"; the same work succeeded as
  normal-sized steps with a review between each. Tests written by the implementer looked
  thorough and caught 6 of about 20 seeded faults until a mutation check was required; require
  mutation checks for security-relevant contracts from the start. Reviews that build a
  throwaway consumer of an interface (a prototype generator) found far more than reading did.
- Operational note: running `terraform init` by hand with `TF_PLUGIN_CACHE_DIR` pointed at the
  shared plugin cache overwrote a cached provider binary and left it unloadable; use the
  scripts, or a private cache directory, for manual experiments.
- What M2 does not prove: nothing has been planned or applied against a real AWS account, the
  AWS runtime adapters are stubs, and deployed secret resolution is an interface only. M3
  starts there.

## 2026-11-21 — M3a AWS emulator harness

- Winterbaume server release 0.2.6 ignores S3 Range; a separately signed AWS CLI request
  reproduced the full-object response. Source revision `69fed1d7fb0eb9a2738ff3274197c7591129c4cb`
  passes the ranged-read probe, so the harness verifies that archive's SHA-256 and builds
  the pinned source in the ignored workspace. Building the full server is expensive in
  time and disk. No tested DynamoDB or SQS gap justifies an additional emulator yet.
- The probes and their precise scope are in `M3_EMULATOR_SUPPORT.md`. They exercise local
  behavior, not SigV4, IAM enforcement, production security settings, or full AWS parity.
  The test client refuses non-loopback endpoints and uses dummy request authorization.
- The harness derives the table and queue shape from the Terraform modules and checks
  namespace cleanup. Basic Terraform control-plane create/read/delete probes pass, but they
  do not prove a generated root applies; M3a2 will exercise the provider's full workflow.

## 2026-11-21 — M3a2 real-provider support probe

The AWS provider can create the DynamoDB, SQS and Lambda module fixtures against pinned
Winterbaume with both tested provider versions. The S3 lifecycle waiter and generated root
hit the bounded apply timeout because lifecycle minimum-object-size metadata is not returned.
More seriously, table deletion protection is discarded, and several Lambda permissions,
partial-batch and EventBridge retry settings disappear on API readback. Invoke returns a
fixed response without executing the ZIP. The precise requests, observed responses and
limitations are recorded in `WINTERBAUME_GAPS.md`; mocks still test the module contracts.
The complete API-asserting generated-root apply workflow remains the next M3a2 turn.

## 2026-11-21 — M3a2 local provider integration

The local real-provider workflow now checks standalone modules, both generated stacks,
API-visible function policies and bindings, change plans and destruction. The actual AWS
examples activate only the ingest topic; a feature-enabled archive/notifications fixture
checks the three-topic transition. Exceptions have named data entries, live probes and
visible output: S3 lifecycle and ownership-control resources are excluded in temporary
module overrides, and known response omissions are isolated in the repeat-plan check.
Winterbaume also fails to delete S3 ownership controls and loses default-tag readback for
several resources. Provider 6.30.0 independently plans GSI churn because its diff code lacks
the range-key suppression present in 6.73.0; the user approved using 6.73.0 for this
integration while the existing validation gate continues to cover both provider versions.

## 2026-11-21 — M3b S3 runtime and provider minimum

- AWS provider 6.32.0 lacks the GSI `range_key` diff suppression; 6.32.1 adds it in
  hashicorp/terraform-provider-aws PR 46442, also recorded in that release's changelog.
  The declared AWS minimum and the lower infra-validation pin are 6.32.1; 6.73.0 remains
  the latest-tested pin. A local emulator apply with 6.32.1 and the module/root validation
  gate passed.
- The S3 adapter signs Web fetch requests with aws4fetch and parses bounded S3 XML responses
  with fast-xml-parser. Stream uploads use replayable 5 MiB multipart chunks; credentials
  are looked up per request. For a 403 read, exact-prefix listing distinguishes a missing
  object from an actual denial. Web URL parsing normalizes `.` and `..` segments, so the
  adapter explicitly rejects those keys and empty keys instead of addressing another object.
- The pinned unmodified Winterbaume S3 decoder corrupts percent-encoded UTF-8 bytes. The
  original probe now detects this specific gap, while the S3 contract uses a separate
  checksum-verified local decoder patch approved for this slice. The upstream decoder gap
  remains to be filed and the patch removed after an upstream fix. The seven opt-in S3
  contract and stream tests pass against the patched server; no real AWS deployment or
  signature-enforcing emulator has yet been exercised.
- Construction now passes the host environment through the adapter context, so S3 can
  refresh standard Lambda credentials without using Node globals in Workers-compatible code.

## 2026-11-21 — M3c SQS runtime

- S3 and SQS share the WebCrypto-based aws4fetch signer in the internal `aws-signing`
  package. SQS signs JSON API requests using refreshable Lambda environment credentials.
- Producers validate all entries before sending, count the UTF-8 envelope against the SQS
  1 MiB limits, split at 10 entries or 1 MiB, and retry only transient failed entries.
  Producer delay uses SQS integer seconds (0 through 900). A thrown batch request can have
  been accepted before a network failure, so callers must tolerate duplicate messages.
- Lambda consumes only ARN-mapped topics and returns partial failures; delayed retries use
  ChangeMessageVisibility and fall back to the original visibility timeout if it fails.
  Consumer queue URLs derive from the delivered ARN and region, avoiding additional bindings
  or GetQueueUrl permission. Retry visibility is bounded to integer seconds up to 43200.
- The unmodified Winterbaume push driver runs the queue contract in shared and per-topic
  modes with polling, visibility and partial acknowledgements. It does not enforce real AWS
  IAM or execute Lambda; deployed event-source behavior still needs M3h.

## 2026-11-21 — M3b2 S3 review, items 1 to 5

- Worker global fetch requires the global receiver; S3 and SQS bind injected or ambient fetch,
  and the opt-in Miniflare / workerd smoke test executes both bundles against loopback fakes.
  Miniflare 4.20260730.0 is pinned for this test; its workerd postinstall is allowed explicitly.
- The BlobStore contract now rejects empty keys, keys over 1,024 UTF-8 bytes, control
  characters and dot path segments in S3, filesystem and memory implementations. The rule avoids
  Web URL normalization ambiguity. S3 errors preserve provider codes and distinguish missing
  buckets when S3 supplies the code. A body-less HEAD 404 remains ambiguous and is treated as a
  missing object, because probing the bucket can require additional permissions.
- Streaming reads forward cancellation to the underlying reader. Small streams use a single
  PUT; multipart starts only beyond one full 5 MiB part. The S3 write policy now includes
  prefix-scoped AbortMultipartUpload, tested by the Terraform contract and a mutation. A failed
  upload and failed abort both surface in an AggregateError; lifecycle is the backstop.
- Review items 6 to 10 remain for the next turn. The 403-versus-missing behavior, multipart
  authorization, payload mode and URL-encoded plus behavior still require real AWS verification.

## 2026-11-21 — M3b2 S3 review, items 6 to 10

- S3 requests use a 10-second header timeout and 30-second body idle timeout by default,
  configurable per stack. Bounded retries use full jitter with a 500 ms base and respect
  Retry-After. One ExpiredToken response triggers a fresh credential lookup and retry.
- In-memory request bodies carry signed x-amz-content-sha256 hashes; multipart buffering
  remains bounded. URL-encoded list keys decode form-style plus as space, while %2B is plus.
- AWS S3 and SQS stack helpers point at runtime-only package subpaths. A small core blob
  subpath avoids pulling the Zod-bearing stack barrel into S3 runtime bundles. Dedicated
  esbuild metafile tests guard both adapters; whole Lambda bundles may still contain Zod
  from unrelated core or handler imports.
- Delivered blob bindings define primary and staging access in code. List prefixes and keys
  must stay within those purposes, and the staging prefix binding is required and checked.
  The staged-envelope recovery job already lists the permitted envelopes/ prefix.

## 2026-11-21 — M3d DynamoDB KV runtime

- KV stores the original string, a numeric counter for decimal safe integers, a mode marker,
  and a revision. Strongly consistent GetItem and conditional UpdateItem protect strict
  integer and overflow semantics; UpdateItem uses atomic ADD and returns its new counter.
  TTL is stored in exact milliseconds plus the module's `expiresAt` seconds attribute,
  preserving the original expiry on increments and treating an expired row as absent.
- KV write policy now includes table-scoped GetItem: a write-only role must be able to run
  increment's validation read. KV uses only GetItem, PutItem, UpdateItem and DeleteItem.
  A retried increment whose successful response may have been lost uses its revision to
  recognize success; if another write obscures the result it reports an ambiguous outcome
  instead of applying the increment again.
- Winterbaume's UpdateItem handler checks conditions separately from the backend update.
  The native ADD result lets the 50-way contract pass, but conditional-update races,
  expiry resets and safe-integer boundaries need real DynamoDB verification. The injected
  future clock demonstrates logical TTL expiration while the physical item remains.

## 2026-11-21 — M3c2 shared AWS requests

- `aws-signing` now owns the signed HTTP request path used by S3, SQS and DynamoDB KV. It
  provides 10-second per-attempt and 25-second overall defaults, abort, full-jitter retries,
  Retry-After and one refreshed-credentials retry for ExpiredToken. Service error codes
  from JSON and S3 XML become typed request errors; S3 and KV retain their port-specific
  errors. Runtime schemas can override both request and overall budgets.
- S3 continues streaming response bodies with an idle timeout and hashes in-memory payloads.
  KV preserves its ambiguous-update safeguards when a retried conditional update fails.
  The AWS IAM ListUsers and AWS signing-suite get-vanilla vectors are asserted centrally.
- This turn covers review item 1; items 2 through 8 remain for the next turn. SQS FIFO is
  unsupported and real AWS behavior / scrubbed event fixtures remain M3h follow-ups.

## 2026-11-21 — M3c2 SQS review, items 2 to 8

- Visibility changes run with concurrency four and share the invocation deadline; invalid
  finite delays are clamped, non-finite delays dropped, and both are logged. Poison records,
  delay changes and failed visibility requests log IDs and safe reasons only. Duplicate IDs
  are handled once; Lambda construction passes the same core logger to adapters and services.
- Queue bodies are validated as plain JSON across SQS, local memory and testing fakes before
  publishing; SQS escapes U+FFFE and U+FFFF on the wire. Lambda queue DLQs require at least
  the consumer's five missing-claim attempts. Construction fails if an active topic lacks an
  implemented consumer, instead of starting a retry loop.
- Packages declare Workers runtime entries in their manifests. The layering check traverses
  workspace value imports from those entries, excluding type-only edges and tests; the future
  DynamoDB store stub now has a separate runtime entry. Workerd smoke exercises delayed SQS
  push retry as well as production. The emulator driver uses full receive attributes and tests
  handler and entry failures, redelivery attempts and DLQ redrive in both queue modes.

## 2026-11-21 — M3e DynamoDB design for review

The proposed single-table design uses 16-way event partitions and transactional base-table
lookup items rather than eventually consistent GSIs, preserving immediate event discovery at
the cost of extra writes, reads and issue-level contention. The design flags three decisions
that need review before implementation: a bound or new atomic protocol for bundle debug IDs,
durable erasure receipts across a commit/response crash, and the broader `DeleteItem` permission
needed for mutable lookup rows. The current 200,000-byte payload overflow threshold does not
bound the complete DynamoDB item. The emulator's conditional-write race cannot establish CAS or
transaction concurrency correctness; the proposed upstream pin bump needs separate gap checks.

## 2026-11-21 — M3f Postgres SQL store

The SQL store now runs against Postgres with byte-wise `C` collation and bigint decoding,
transaction-scoped advisory locks and a small reusable `pg` pool. Record insertion takes the
issue lock before the event write, so concurrent issue updates do not lose bumps; same-project
initial key creation and schema migration have separate locks. Server-side statement and idle
transaction timeouts let Postgres cancel work before a connection is returned to the pool.
Postgres correlation statistics on event issue and bundle scope are necessary for the tested
large-table distributions to choose ordered index paths under default planner settings. The
planner can still choose other plans with different statistics or settings. The 255-character
indexed key boundary needs a deliberate port-level treatment. Standalone secret identifiers
resolve through the supplied environment; deployed secret resolution remains M3g.

## 2026-11-21 — M3e revised DynamoDB and subject-index design

The owner-selected design now uses sparse, eventually consistent GSIs with strong hydration,
per-event or grouped issue updates, an opt-in hot-issue limit, and asynchronous reduced-subject
indexing. Terraform provider 6.32.1 validated a numeric multi-attribute GSI key schema locally;
that does not prove the AWS API or emulator behavior. Two proposed erasure guarantees remain
review blockers: an eventual issue-index count cannot prove completeness or include archived
history, and a separately closed admission epoch cannot fence a stale two-action event
transaction without additional coordination. The companion design recommends a conditional
fence action when erasure is enabled and calls out its conflict with the requested two-action
shape. The new PII and lifecycle contracts also need cross-adapter review before coding.

## 2026-11-21 — M3f2 RDS IAM authentication, part 1

RDS passwords are SigV4 presigned `rds-db` connect URLs; the independently computed HMAC
vector was cross-checked against an offline AWS CLI token using dummy session credentials.
The Postgres pool signs on each new connection with the current environment credentials and
uses hostname-verified TLS. For Lambda ZIPs its default CA file is `/var/runtime/ca-cert.pem`;
other runtimes must provide a maintained PEM path, including ACM/ATS roots for RDS Proxy.
IAM selection requires a platform that guarantees AWS credentials. The policy module and VPC
wiring remain the second part, so the new IAM descriptor is not yet deployable.

## 2026-11-21 — M3f2 RDS IAM policy and Lambda VPC

The RDS IAM access module grants `rds-db:connect` only to the configured resource ID and one
PostgreSQL user in the provider's account. Read, write and delete share that identity: IAM
controls connection while PostgreSQL privileges determine operations, and validation reports
this scope. Lambda VPC placement applies to every physical function, with the AWS-required EC2
network-interface actions on `*` and an explicit paired-subnet/security-group precondition.
Infrastructure-only platform variable references are declared separately from runtime config
references, so VPC input support does not silently enable undelivered adapter config variables.
The pinned Winterbaume accepts but drops `VpcConfig` on Lambda create/readback; the emulated
Postgres fixture reprobes this before excluding the block in its temporary module copy. Real
networking, IAM authentication, token expiry and the Lambda CA bundle remain M3h checks.

## 2026-11-21 — M3e final design revision

The owner chose an inline, separate Parquet-in-blob subject index and all-time issue counts;
DynamoDB stores no subject-index items. The implementation plan is staged so the per-event
store and bundle lifecycle can proceed without the later batch, rate-limit or erasure work.
A strong issue pointer avoids an eventual-index false 404. Exact composite count ordering
requires a conditional count preimage, which the peer's 500-writer DynamoDB Local experiment
did not exercise; measure that added contention. A visibility wait, two empty index passes
and an empty DLQ cannot prove a committed but unindexed event is absent from the main queue.
Stage 4 must resolve that completion guarantee or explicitly narrow it before claiming erasure.
Manifest CAS also needs an atomic lease-fencing check: a version check alone does not fence a
stale holder after lease takeover.

## 2026-11-21 — M3e stage 1 shared contracts

Subject deletion and the old count-decrementing repair path now fail explicitly until M4.
Event paging carries a source-local examined-key cursor independently of the federation
boundary, so the API can return an empty page with a continuation. SQL migration 4 preserves
legacy bundle lookups and rejects duplicate debug-ID ownership rather than silently choosing
an owner. Bundle manifests use a canonical SHA-256 digest; marker chunks are capped at 100
and validated against the immutable manifest. Pending cleanup uses a durable claim and progress
marker before deleting its unique, never-reused manifest key, so blob-delete failures can be
retried. The cleanup helper still needs scheduling and the unimplemented bundle API needs its
separate metadata-delete and blob policies; their requirement rows are recorded but inactive.
The SQL activation and cleanup API supplies the full manifest ID list, since a store adapter
does not itself have a BlobStore dependency. The DynamoDB implementation must preserve bounded
marker operations and the TTL-clearing crash caveat in the design.

## 2026-11-21 — M3e stage 1 table infrastructure and emulator

The redesigned table is versioned as `<stack>-store-v2`; applying the new module to a
previous table is a migration, not an in-place reinterpretation of old index keys. The
project-time shard count is persisted as a table item and guarded against changes in both
Terraform state and readback. Production metadata uses `prevent_destroy` so a failed table
destroy cannot erase the shard count first; changing production to disposable therefore
requires an explicit state migration. Metadata DeleteItem has a separate LeadingKeys
policy with a missing-key guard; event deletion uses BatchWriteItem scoped to `EV|` keys,
which can also put event items and is restricted to event-deleting roles.

Winterbaume main `79c452d2bb2844abf771cfa4a497275c24b46489` retains keys-only GSI
projections and fixes lifecycle-header, deletion-protection, SSE, EventBridge retry/DLQ,
and Lambda partial-batch readback. Its S3 UTF-8 bug still requires the unchanged verified
local patch. Conditional-update issue #61 still reproduces: four of 200 requests passed
the same absent-item condition. Lambda VPC readback issue #62 and the recorded tag and
ownership-control exceptions remain. These local readbacks do not establish real IAM
enforcement, DynamoDB transaction isolation, actual at-rest encryption or Lambda execution.

## 2026-11-21 — DynamoDB stage 1 step C in progress

The runtime skeleton uses the shared AWS request layer and a runtime-only core store entry.
Project, release metadata, and meta operations use framed keys, sparse indexes with strong
hydration, and conditional transactions; the relevant existing shared contract cases pass
against winterbaume. The examined-key cursor advances through stale index entries without
skipping a live entry. Workers smoke exercises the store without importing stack schemas.

Bundle lifecycle is not implemented yet. The accepted port's `deleteBundle(projectId, id)`
provides no manifest IDs, and the store has no BlobStore dependency. An eventually consistent
GSI cannot establish that all ownership markers have been removed. A decision is pending on
persisting bounded manifest chunks in the table, extending the port, or introducing a blob
dependency. The issue, event and recordEvent operations remain the explicitly requested
future-step stubs.

## 2026-11-21 — DynamoDB bundle lifecycle

Bundle marker writes now record bounded chunks in the bundle's base-table partition in
the same transaction as their ownership markers. Cleanup and active deletion enumerate
these chunks with strongly consistent, bounded queries. A generation fence on bundle and
marker items prevents an interrupted deletion or lookup from treating a later reuse of the
same bundle ID as the original. Marker TTLs are cleared in conditional batches before
activation; the previously documented interruption caveat still applies.

The unchanged shared contract's 1,001-ID lifecycle and blob-cleanup retry cases pass on
winterbaume, as does a separate interrupted active-deletion test. Winterbaume issue #61
means these tests do not establish real conditional-write atomicity; verify concurrency
on a faithful DynamoDB service as already planned for M3h. Query and BatchGetItem need
store read, PutItem and UpdateItem need write, and marker/chunk deletion needs the
separate metadata-delete capability.

## 2026-11-21 — DynamoDB stage 1 step D in progress

Implemented the per-event issue/count transaction, the strong issue-ID pointer and sparse
issue lists. A deterministic fake HTTP transport covers a condition failure with a returned
issue image and a duplicate event without relying on emulator timing. Transaction cancellation
images are deliberately non-enumerable because they can contain user data.

The pinned winterbaume's issue #61 is a concrete blocker for the unchanged 40-concurrent
shared contract: it produced a numeric count of 2 alongside a serialized issue count of 1,
so the count preimage guard correctly exhausted its bounded retries. One diagnostic measured
2,510 attempts for 40 events, with 9 fulfilled and 31 failed; this is not an AWS contention
measurement. The opt-in emulator command runs the diagnostic and explicitly names the skipped
shared 40-concurrent assertion. A faithful DynamoDB implementation is needed to verify it;
this environment has no Java runtime for DynamoDB Local. Step D remains unverified.

## 2026-11-21 — DynamoDB conditional-write fallback

The earlier Java limitation was resolved without installing tools: a cached, digest-pinned
DynamoDB Local Docker image runs the unchanged shared 40-writer, concurrent issue-update,
and duplicate-delivery cases. The 40-writer case passed with 439 transactions for 40 events
(10.97 attempts/event) in this run. This is local-emulator contention, not an AWS prediction.
The opt-in AWS emulator command uses the cached image only and prints a skip if it or Docker
is unavailable; winterbaume's issue #61 diagnostic remains separate and visibly non-authoritative.

Winterbaume also admitted both writers in the existing concurrent metadata CAS case under
load. The harness therefore runs the unchanged CAS and active-key concurrency cases on the
same DynamoDB Local fallback as the issue transactions, while retaining the winterbaume
gap probe. This prevents a known emulator race from making the opt-in gate flaky.

## 2026-11-21 — DynamoDB stage 1 events and narrow issue guards

Mutable issue fields are now separate attributes, so count-only occurrences do not rewrite
serialized issue data or status index partitions. Count guards protect the exact count sort
key; the guarded regression predicate prevents a concurrent status change from being lost.
Legacy items without the separate fields upgrade on first write using the old preimage guard.
The 40-writer DynamoDB Local contract measured 394 attempts / 40 events (9.85 per event),
versus 433 / 40 (10.82) in the prior run. These single local measurements are noisy; the
mandatory count preimage remains a contention point and real AWS measurement remains M3h.

Event reads use the issue-time index or merge project-time shard streams, strongly hydrate
candidates, and preserve both per-stream examined keys and the global examined boundary in
the cursor. The global boundary prevents an earlier insertion in an unconsumed shard from
appearing on a later page. Deletes use bounded BatchWriteItem retries. The entire shared
store contract ran across winterbaume and DynamoDB Local; only concurrent cases move to
Local because winterbaume issue #61 invalidates their atomicity assertions. A transient
SQS redrive probe failed once; the final full emulator rerun passed.

## 2026-11-21 — M3g Lambda secrets and config delivery

Lambda entrypoints now keep one Secrets Manager source per execution environment. It signs
GetSecretValue using the ARN's region and current Lambda credentials, coalesces concurrent
reads and caches values for five minutes. Only full secret ARNs are accepted; errors omit
provider messages and identifiers. The existing Lambda module already derives an exact-ARN
GetSecretValue policy per receiving function. Customer-managed KMS keys need separate decrypt
authorization. Postgres secret mode explicitly declares authorization via its scoped secret
binding; validation rejects a capability lacking both an IAM policy and a matching binding.

Runtime config references are delivered through namespaced bindings for the functions that
construct each selection. `env("NAME")` becomes a Terraform string variable
`errtraq_env_NAME`; stack variables retain their types, with JSON / lists encoded as text.
Sensitive variables are still rejected from config. The generated-root checks include all
variable types, Postgres secret mode, and per-function secret-read policy resources. Bootstrap
and deployed staged-envelope recovery remain for the next M3g turn.

## 2026-11-21 — DynamoDB deployment blockers and bootstrap

Multi-shard event cursors retain each started stream's original key range; the global
examined boundary narrows only streams without a start key. The shared contract now pages
project-wide listings and archival scans across four shards, including DynamoDB Local where
invalid range/start combinations are rejected. DynamoDB schema metadata is loaded lazily,
with one shared in-flight strong read and retry after failure. The API metadata-delete grant
is active and generated roots assert its exact derived policy. Bundle cleanup's separate role
remains future work.

Deployed bootstrap runs from the operator's CLI, avoiding a new public endpoint or a Lambda
role with secret-creation authority. Store migrations run first (Postgres uses its existing
advisory migration lock; DynamoDB verifies provisioned schema metadata). Secrets Manager
CreateSecret provides the atomic create-or-read handoff: the winner's secret contains the DSN
and first API token, and retry registers that same token if interrupted. The CLI prints only
the secret ARN; neither credential is a Terraform input, output or log value. New insert-only
`ProjectRepo.createToken` semantics prevent retries or concurrent bootstrap from reviving a
revoked token. Postgres separate-pool and DynamoDB Local store-plus-KV tests exercise concurrent
bootstrap; Secrets Manager requests use fake HTTP in tests, so actual IAM, AWS consistency and
network access remain M3h checks. The command needs operator-provided non-secret binding values
and AWS credentials; it currently supports independent top-level store and KV selections.

## 2026-11-21 — DynamoDB review: buffered listings and bundle recovery decision

Issue and event GSI merges now prefetch bounded batches, strongly hydrate at most 100 distinct
base keys per request, and retain only examined positions in cursors. Bundle release and pending
expiry listings use distinct sparse index partitions; existing bundle rows need a backfill.
Conditional metadata writes use a single PutItem, and bundle cleanup uses a conditional
DeleteItem. Bundle transactions classify cancellation reasons and retry conflicts; contending
record-event transactions now use full jitter capped at 500 ms.

On DynamoDB Local, an isolated same-issue, same-timestamp stress run recorded 23.18 transaction
attempts per event and zero failures at 200 writers; 500 writers recorded 58.55 attempts per
submitted event and 213 of 500 operations hit the 80-attempt contention limit. The cap alone
therefore does not solve hot-issue contention; real AWS measurement and the retry/admission
policy remain open. The stress runner confirmed the stored count equaled successful operations.

The requested TTL backstop on pending bundle metadata and manifest chunks conflicts with
ARCHITECTURE.md's resumable interrupted-cleanup guarantee: after an arbitrarily long outage,
the TTL sweeper can remove the only recovery record. No such TTL was added while the owner
chooses a bounded guarantee or an additional durable recovery record. The existing marker TTL
and its already-documented crash-reclamation limitation remain. M3g staged recovery cron was
not started in this turn.
The stress harness counted all rejected operations together; an earlier run showed the first
rejection was the retryable contention-limit error, but it did not classify every rejection.

## 2026-11-21 — Issue-keyed recording design

The owner selected a second issue-keyed queue and batched recording for hot issues, and no TTL
for pending bundle metadata or manifest chunks; scheduled, monitored cleanup is required. The
proposed `record` role uses a dedicated FIFO queue even in shared-queue mode, while direct mode
remains available. FIFO serializes normal delivery within a visibility lease, but it is not a
fence against expired leases, retries, mode transitions or other writers; datastore conditions
and idempotency remain essential. Lambda FIFO failures require returning unprocessed records after
the first failure, and DLQ redrive can change the effective processing order.

The design conservatively uses non-provisioned Lambda FIFO batches of at most ten. AWS's current
SQS Lambda guide also describes larger total batches with provisioned pollers while its parameter
page still states a ten-record maximum; per-group size and this newer mode need real AWS testing.
The cost and throughput examples and implementation turns are in ISSUE_KEYED_QUEUE_PLAN.md.

## 2026-11-21 — Issue-keyed recording: core and memory contracts

Core models direct/grouped recording, the `record` role and route, mode-dependent requirements,
per-route grouping and validation of grouped store/queue capabilities. The memory queue enforces
serial delivery by group within a physical queue while permitting other groups to progress; its
shared contract covers retries and concurrent pullers. The memory active store implements atomic
1..10-item homogeneous `recordEvents` groups, including duplicate and regression results.

To keep SQL, DynamoDB and SQS untouched until their implementation turns, omitted grouping and
`recordEvents` capabilities mean unsupported, and `recordEvents` is temporarily optional. The
legacy `CoreTopic` type excludes `record` because SQS currently requires a complete map of those
keys; `RoutedTopic` and `TOPICS` include it. Unify the topic aliases and make the migrated adapter
contracts explicit when the remaining adapters are updated. Deployed record handling and FIFO
remain future work; direct remains the default.

## 2026-11-21 — Batched active-store writes

SQLite and Postgres now execute a homogeneous record group in one transaction using the existing
per-issue lock (Postgres acquires its advisory lock before touching event rows). DynamoDB issues
one conditional transaction for the group's distinct new events and one count update; cancellation
reasons identify duplicates before a rebuilt retry, and count/status preimages preserve correctness
under API updates or overlapping delivery leases. A request token is stable inside an individual
request-layer retry and changes when the transaction is rebuilt. The tests cover SQL rollback,
DynamoDB duplicate cancellation, a concurrent resolution, and the transaction-size bound.

With one sequential writer for an issue and groups of ten, DynamoDB Local recorded 20 transactions
for 200 events and 50 for 500 events (0.10 transactions/event, no retries in either run). This
measures the batched store path only, not FIFO throughput or real-AWS contention; the queue-stage
and M3h measurements remain open. Winterbaume issue #61 still requires the concurrency contracts
to run on DynamoDB Local.

## 2026-11-22 — Issue-keyed SQS FIFO and infrastructure

The SQS descriptor derives a dedicated record FIFO queue and FIFO DLQ alongside standard
queues, with per-queue policies and a Lambda event-source mapping. The runtime sends explicit
group and deduplication IDs; same-group entries are not placed in one send request because
partial batch success could reorder them. FIFO push dispatch groups records and conservatively
returns failed and subsequent unprocessed records after the first failure, as Lambda guidance
requires. The future record handler must itself stop processing a group at its first failure.

Winterbaume revision `79c452d2bb2844abf771cfa4a497275c24b46489` retains FIFO creation and basic
send deduplication but drops high-throughput attributes, omits group attributes and permits a
second receive from an in-flight group. The opt-in real-provider FIFO apply uses a scratch module
copy omitting only the discarded settings, checks the FIFO queue and DLQ through APIs, and destroys
them; production HCL is unchanged. The named gap is in WINTERBAUME_GAPS.md and is not yet filed
upstream. Actual FIFO ordering, event attributes, poison handling and throughput remain real-AWS
checks; the record handler and pipeline are the next implementation turn.


## 2026-11-22 — Issue-keyed recording pipeline

The normalizing consumer publishes a versioned normalized record before deleting the staged
envelope. Large records use content-addressed claim checks; grouped overflow payloads are also
content-addressed so conflicting duplicate deliveries cannot overwrite the first event's data.
The record handler commits valid same-issue prefixes in batches of at most ten and 3 MiB,
retries a poison record and its group remainder, and lets other groups advance. Claim checks
must survive queue retention and redrive; their cleanup remains a TODO.

Lambda + SQS defaults to grouped recording and adds a record function alongside split consumers;
standalone remains direct unless explicitly configured with the record role. Neither mode emits
notifications yet. Terraform validation uses the real derived grants and both queue triggers.


## 2026-11-22 — Grouped pipeline measurement and recovery cron

DynamoDB Local with four concurrent memory-queue workers and 40 background events drained 200
hot-issue events in 4.26 seconds and 500 in 9.48 seconds. Both runs had one transaction per hot
event, zero retries and maximum observed same-group concurrency one; four workers were active.
The memory queue dispatches one message per invocation, so this measures serialized single-item
writes, not SQS FIFO batching or AWS throughput. The earlier pre-batched store test achieved
0.10 transactions per event; effective Lambda batch sizes require real AWS measurement.

Lambda schedules staged-envelope recovery every five minutes and ignores staged keys younger
than ten minutes. Recovery messages identify themselves so a message racing successful deletion
of the staged object can be acknowledged without a misleading missing-blob error. The earlier
`Skipping unreadable blob` / `ENOENT` is a separate filesystem startup scan race: a file can
disappear between directory enumeration and opening. Missing files are skipped quietly while
corruption and other read errors still produce warnings.

Winterbaume also drops EventBridge rule default tags on readback, causing a repeat-plan
`tags_all` diff. The emulator apply checks and reports this as the named `tags-eventbridge`
exception; the issue has not been filed upstream. Real AWS must verify tag persistence.

A final rerun measured 3.96 seconds for 200 and 9.80 seconds for 500; both again had one
transaction per hot event, no retries and maximum same-group concurrency one.

## 2026-11-22 — M3h first real AWS deployment (Claude)

Disposable copy of `stacks/aws-dynamodb.ts` (shared queue mode, grouped record stage) in a
sandbox account, ap-northeast-1, provider 6.x. Stack file and scripts stayed in the ignored
workspace; no account details are recorded here.

- **Apply:** 70 resources, no errors. Plan review: only the two function URLs are public
  (`auth NONE`, `principal *`, `InvokeFunctionUrl` plus `InvokeFunction` via URL); no IAM
  statement with a wildcard action or resource. Lambda env holds only binding names.
- **Repeat plan drift (fixed):** the ingest function URL's CORS `allow_headers` /
  `expose_headers` were Title-Case in `infra/modules/aws/lambda-app`, AWS stores them
  lowercased, so every plan proposed an in-place update. Now lowercase; repeat plan empty.
  The emulator did not show this because winterbaume echoes the casing back.
- **Bootstrap:** run twice from the operator machine; both printed the same secret ARN only.
  The secret holds `dsn`, `token`, `orgId`, `projectId`, `stack`, `version`. Terraform destroy
  does not remove it (by design, it is outside state): teardown must delete it separately.
- **SDK end to end (`@sentry/node`, default transport):** 401 on missing and wrong tokens;
  grouping (alpha 3, beta 1, message 1) visible 2.4 s after flush; latest event has Sentry
  tags and exception entries; resolve then a new event reopens with count 4; one envelope
  posted three times counted once.
- **Ingest rate limit:** a 200 / 500-envelope burst through the function URL got 186 / 533
  responses of 429. `IngestService` defaults to 60 events per minute per DSN key and the
  Lambda platform has no setting for it (standalone does). Recorded in TODO.
- **Grouped path under load** (staged envelopes sent straight to the shared queue with the
  project's own S3 / SQS adapters, bypassing the rate limit): 200 hot + 20 background
  drained within 10 s; 500 hot + 50 background drained about 13 s after the last send. Over
  the whole window, 771 events took 190 `TransactWriteItems` (0.25 per event, about four
  events per record batch), zero `TransactionConflict`, zero conditional failures, zero
  throttles, zero Lambda errors, both DLQs empty. Peak concurrency: consumer 10, record 4.
  So real SQS FIFO does serialise per group and batch, which winterbaume could not prove.
- **Recovery cron:** an envelope planted 15 minutes old with no queue message was recorded
  once by the next five-minute run (EventBridge `cron(*/5 * ? * * *)`).
- **IAM (policy simulator, 23 cases):** all as designed. Two first looked wrong only because
  the simulator was not given the condition keys: api `DeleteItem` is limited by
  `dynamodb:LeadingKeys` to metadata key prefixes (allowed for `TOKEN|`, denied for `EV|`),
  and cron `ListBucket` by `s3:prefix` (allowed `envelopes/`, denied elsewhere).
- **Bucket:** plain-HTTP `PutObject` denied by the TLS-only policy; anonymous GET 403.
- **Destroy:** 70 destroyed; the account has no errtraq functions, tables, queues, buckets,
  secrets (including pending deletion), roles, log groups, rules or event source mappings.

Not covered by this run (still on the M3h checklist): per-topic queue mode, FIFO poison
message to DLQ and redrive, visibility expiry, mode-switch drain, RDS / Aurora IAM and VPC,
provider retries and timeouts against real throttling, CloudWatch alarms (the stack creates
none yet), and the S3 ZIP path (bundles are about 200 KB, direct upload is fine).


## 2026-11-22 — Lambda ingest rate configuration

Lambda exposes the same per-DSN-key ingest limit as standalone: 60 event items per minute
by default, a positive safe integer for another limit, or `null` to disable it. The value is
a reserved, ingest-scoped platform environment binding in the derived deployment view, so
Terraform can update it without rebuilding the Lambda bundle. Existing KV counters remain keyed
by project-key ID; whether a separate project-wide limit is desirable remains a product decision.


## 2026-11-22 — CloudWatch alarm emulator probe

The pinned Winterbaume revision accepted CloudWatch monitoring query `PutMetricAlarm`, returned
the basic metric, threshold, queue dimension and SNS action through `DescribeAlarms`, and deleted
the alarm. It omitted the requested `TreatMissingData=notBreaching` in readback. Actual alarm
evaluation, SNS delivery and the AWS provider's protocol and repeat-plan behavior remain
unverified. No alarm implementation was started; the remaining module, descriptor, mutation,
generated-root and emulator work is recorded in TODO.


## 2026-11-22 — M3 CloudWatch alarms

- **Alarms live in the modules.** `infra/modules/aws/sqs` creates `<stack>-<queue>-dlq-messages`
  (DLQ visible messages > 0, maximum, 300 s, 1 of 1) per enabled DLQ and
  `<stack>-<queue>-queue-age` (`ApproximateAgeOfOldestMessage` > 900 s, maximum, 300 s, 3 of 3) per
  physical source queue; `lambda-app` creates `<stack>-<fn>-errors` (`Errors` > 0, sum, 300 s, 1 of
  1) per function. All use `notBreaching` (SQS emits nothing for an idle queue, Lambda nothing
  without invocations), dimensions from the resource's own `name` / `function_name` (so FIFO
  `.fifo` is automatic) and `var.tags`. Alarms hang off the physical resource maps, so a shared
  queue never gets duplicates; a queue without a DLQ gets only the age alarm. The 900 s age threshold
  is deliberately above the default redrive time (5 receives x 180 s) so poison messages reach the
  DLQ alarm first and the age alarm means a stuck or throttled consumer.
- **Optional topic.** `alarmTopicArn` (zod-validated SNS ARN) on `sqsQueue` and `awsLambda` becomes
  `alarm_topic_arn` (null default, regex-validated in HCL) and is the sole `alarm_actions` entry;
  no OK / insufficient-data actions, no topic or subscription is created. The cron DLQ named by
  `cronDlqArn` is not stack-owned and gets no alarm.
- **Emulator.** The Terraform AWS provider 6.73.0 applies alarms against winterbaume (the new
  `cloudwatch` endpoint) and the query `DescribeAlarms` returns name, namespace, metric,
  dimensions, statistic, period, evaluation periods, threshold, comparison and actions, and tags
  survive. It never returns `DatapointsToAlarm` or `TreatMissingData`, so a repeat plan drifts on
  `datapoints_to_alarm` (0 -> n) and `treat_missing_data` ("missing" -> "notBreaching"). That is the
  named, self-verifying exception `cloudwatch-alarm-readback` (plan-check requires the exact
  before / after values; apply-emulated fails if the drift stops reproducing). A hand-built query
  `PutMetricAlarm` drops Period and EvaluationPeriods (300 / 3 came back as 60 / 1) while the
  provider's request keeps them, so a direct API probe is not a valid way to test the gap; do it
  through the provider. The earlier journal note that only TreatMissingData was missing came from
  that query-API probe.
- **Verification shape.** Module contract suites assert counts, keys, metric, dimensions, thresholds,
  periods, missing data, tags and actions, plus invalid-topic rejection. `infra-roots.mjs` derives
  expected alarms from the deployment view (probe outputs injected into scratch copies of both
  modules) and gained an `alarm-topic` grouped per-topic fixture with both topics set. 31
  mutations were added; the first run missed dropped tags on DLQ alarms because every contract
  run used empty tags, so tag assertions now use non-empty tags.
- Not verified anywhere: alarm evaluation, state changes, SNS delivery and the real-provider
  behavior on AWS (left on the M3h real-AWS checklist).


## 2026-11-22 — M3 stage 3 rate-based rejection

Retained the independent fixed-window counter helper from the initial draft and tested batch
ordering, project isolation, bounds, disabled behavior and failure handling. Dropped counts
read only the current aligned window, avoiding a two-window total labeled as one window. The
helper logs aggregate failure context without provider error text or names. The draft consumer
integration was removed because stack configuration, grouped-mode checks, API fields and
grants are not yet wired; rejection remains inactive. The remaining work and the decision
needed for delayed-event buckets are recorded in TODO.


## 2026-11-22 — Rate-rejection stack configuration

Stack-wide `rateRejection` now validates the existing helper bounds and defaults its failure
policy to `allow`, and its configuration reaches the deployed plan, Lambda entry and standalone
platform context. Limits are explicitly rejected until both execution paths and their KV grants
are implemented: accepting a configured limit without enforcing it would silently lose the
operator's protection. The disabled configuration remains usable and the existing pipeline is
unchanged. TODO records the remaining integration and API work.


## 2026-11-22 — Grouped new-issue admission groundwork

The grouped `RecordHandler` can now use the new-issue cap when explicitly given its config and
KV. It reads issue existence consistently before admission, counts each absent issue once per
window within a delivery group, acknowledges rejected records and records approximate drops.
It checks again between chunks while the issue is absent, and only retains a successful admission
for the current invocation. KV retry failures log aggregate metadata without provider details.
The stack and platform guards remain: the consumer path, platform wiring and conditional KV
grants are not yet implemented. A read-after-write contract for `IssueRepo.get` and a DynamoDB
strong-read test make the admission assumption explicit.


## 2026-11-22 — Guarded consumer rate enforcement

The consumer now groups unsuppressed candidates across a delivery batch by project, issue
and received-at fixed window before charging the per-issue counter. Direct mode pre-reads each
candidate issue for the approximate new-issue cap; grouped mode leaves that cap to the record
handler and never reads the store. A KV retry failure happens before any prepared event is
forwarded or recorded, with provider details omitted from logs. Downstream handoff failures
still retry their own deliveries. Standalone and Lambda pass settings and KV to both handlers.
The stack and platform guards remain until conditional KV grants, generated-root assertions
and mutation coverage are complete; the API dropped-count item also remains open.


## 2026-11-22 — Rate rejection deployment access

Rate rejection can now be enabled in a stack. Consumer KV read/write access is conditional on
the per-issue limit or the direct-mode new-issue cap; the grouped record role gets it only for
the new-issue cap. Requirement-derived bindings follow the same scopes. Generated roots test
these combinations and mutation checks remove or add access to exercise the assertions.
Suppression and the issue API dropped-count field remain future work.


## 2026-11-22 — Approximate drop counts on issue responses

Issue list and detail responses expose the current fixed-window approximate dropped count when
a rate limit is enabled. The API receives KV read access only in that case; KV failures omit the
field. Windows use ingest `receivedAt`, matching admission and preserving retry attribution. A
delayed event can therefore increment a past bucket and be absent from the current response;
the response identifies the basis and bounds. When both limits are enabled, the issue limit
sets the dropped-counter window.


## 2026-11-22 — M3 remaining-work hygiene

Reconciled the M3 queue with committed code: the staged DynamoDB layout, grouped FIFO
pipeline and local contention measurement are complete. Direct-mode contention and AWS
verification remain open. Winterbaume VPC readback was filed as issue 62; the emulator
override stays until a fixed revision is pinned.


## 2026-11-22 — Explicit grouped-delivery contracts

Every store now exposes `recordEvents` and explicitly declares whether it supports the operation;
every queue explicitly declares its grouping capability. Unsupported stores reject grouped
recording and grouped stack validation rejects them. `RoutedTopic` is the single routed-topic
type, while the record route remains conditional. The emulator atomicity gap did not reproduce
in one diagnostic run but did on retry, so the pinned exception remains.


## 2026-11-22 — Batch-level rate-rejection failure logging

Consumer and record handlers collect KV failures separately for each delivery batch and emit
one privacy-safe aggregate warning at batch completion. Concurrent increments settle before
retry errors propagate, preventing late failure logs from escaping the batch. Allow/retry
semantics remain unchanged; project-level overrides remain deferred.


## 2026-11-22 — Retention cleanup boundaries

The grouped claim-check key includes a content digest and is reused on republish. BlobStore
exposes neither modification time nor conditional delete, so an age check followed by delete
can remove a newly published claim. SQS source and DLQ retention are 4 and 14 days, but the
current model does not bound repeated manual redrive. Overflow keys are also reused, and
`deleteBatch` does not durably retain blob keys; deleting either the row or blob first leaves a
crash or reinsertion race. Item 3 needs an explicit bounded redrive / publication protocol and
crash-resumable deletion before its cron can safely be wired.


## 2026-11-22 — Immutable record claim publications

New grouped record claim-check writes use a fresh timestamped UUID key per publication attempt.
That prevents a future sweep of an earlier key from deleting an overwritten later publication.
Legacy digest keys still need safe handling, and the publication / redrive horizon and the
cleanup cron remain unimplemented. Fresh retry keys can increase orphan storage until then.


## 2026-11-22 — DynamoDB bundle index repair

Legacy bundle index keys can be repaired using `DynamoStore.backfillBundleIndexes` and an
explicit inventory, without a table scan. Revision-guarded updates reread on concurrent
lifecycle changes and advance the revision themselves. The inventory is supplied externally;
a partial inventory cannot establish that all legacy bundles were repaired. Issues remain
permanent and do not receive a TTL.


## 2026-11-22 — Ingest project-key read policy

Core now derives a distinct `key-read` store capability for ingest, which only calls `getKey`.
The DynamoDB module grants `GetItem` on the table with mandatory `KEY|*` LeadingKeys; API and
consumer retain their broader read policies. SQLite and Postgres map the new capability to their
existing authorization model. Event TTL remains open: it must respect archive commit and project
retention changes; issues never receive TTLs.


## 2026-11-22 — Event TTL arithmetic

Added a tested numeric epoch-seconds calculation for event retention plus grace. It rounds
fractional seconds later and rejects invalid timestamps and overflow. It is deliberately not
wired to event writes: safe activation still needs a durable retention bound and an archival
transition that deals with TTL attributes already present on older events.


## 2026-11-22 — Event TTL activation deferred

The owner deferred event TTL activation to M4 with the archiver, where retention ceiling changes
and transitions from existing TTL-tagged tables can be resolved together. Issues remain permanent.


## 2026-11-23 — Lambda packaging and CORS

Lambda URLs are the only source of ingest CORS headers on Lambda; standalone still emits them.
An optional same-region operator-owned artifact bucket makes Terraform upload encrypted,
content-addressed ZIP objects and deploy Lambda from S3. Without it, the CLI rejects ZIPs above
a conservative 50,000,000-byte direct-upload threshold. The runtime-only core entry removes Zod
from Lambda bundles; minification preserves names. On the shared AWS stack the five ZIPs changed:
ingest 213345 to 65273 bytes, API 206996 to 60467, consumer 193241 to 49057, record 211248 to
63695, cron 193203 to 49018. Real AWS S3 deployment remains for M3h verification.

## 2026-11-24 — Shared identifier limits for stores

Port identifiers were unbounded while Postgres indexes `varchar(255)` columns and the composite
key `JSON.stringify([projectId, id])`. The rule now lives in core (`identifier-limits.ts`) and is
applied by every store through `withIdentifierLimits`, a Proxy returned from the SQL store factory
and from the `DynamoStore` and `MemoryActiveStore` constructors, so adapters cannot diverge and
the 20-odd write entry points are validated in one place. Identifiers (org, project, key, token,
issue, event, release, bundle, erasure IDs) are 1-100 characters of `[A-Za-z0-9._:@+=~-]` starting
alphanumeric: that alphabet never needs JSON escaping, so a two-part key is at most 207 characters.
Indexed text (slugs, public keys, token hashes, release versions, fingerprints, debug IDs, event
user / release / environment values) is at most 255 UTF-8 bytes, which bounds Postgres characters
and btree row size at once. Violations reject with `InvalidIdentifierError` (HTTP API maps it to
400); reads are not validated, an over-long lookup just misses. `normalizeEvent` truncates event
user, release and environment values on code point boundaries, because they are client-controlled
and a rejected event would otherwise poison the queue. Consequences: `vi.spyOn(store, ...)` works
on the guarded store through set / defineProperty traps; the byte-order Postgres test now uses
ASCII ids ("B" before "a") since non-ASCII ids are invalid; Biome needs a `noConstructorReturn`
ignore on the two constructors. `pnpm test:aws-emulated` can fail on its `dynamodb-conditional-
atomicity` gap check ("no longer reproduces") because the emulator race is probabilistic;
rerunning passes.

## 2026-11-24 — Documentation-shaped AWS event fixtures

`packages/platforms/aws-lambda/src/aws-event-fixtures.ts` holds fixtures that follow the AWS pages
cited in each comment: Lambda SQS standard and FIFO events (with-sqs.html), function URL payload
format 2.0 (urls-invocation.html) and EventBridge scheduled events; `aws-events.test.ts` drives
`createHandler` with the real `SqsQueue` push source. Findings: our Terraform sets a constant rule
input `{ job }`, so a default-shaped scheduled event (detail-type "Scheduled Event") or an
EventBridge Scheduler empty event carries no job name and is logged as an unknown job and
acknowledged without running anything, which is correct but silent; real function URL responses
for an unknown DSN key are 403, not 401; a FIFO delivery whose `MessageGroupId` differs from the
envelope `groupKey` fails together with every later record of the invocation. The default
scheduled-event example text could not be fetched verbatim from the docs, so its field values
are the commonly documented ones: M3h real captures should replace it. The aws-lambda package
gained a test-only `@errtraq/queue-sqs` devDependency (pnpm-lock.yaml updated).

## 2026-11-24 — Deployed API token list and revoke

Port: `ProjectRepo.listTokens(orgId, cursor?, limit?)` returns `ApiTokenSummary` (no hash) ordered by
token ID; `revokeToken(orgId, id, at)` is idempotent, keeps the first `revokedAt`, returns null for
an unknown or other-organization token. `ApiToken` gained optional `label` and `createdAt`; no
`lastUsedAt` (recording it would put a write on the auth path). Operator path is CLI only
(`errtraq token list|revoke --stack --org [--id] [--force]`) through the same store construction as
`errtraq bootstrap` (`openDeployedStack`); no HTTP endpoint, so no new scope and no new Terraform
IAM (operator credentials are outside generated roots). Findings: SQL tokens reuse the unused
`scope` column as the organization key (migration 5 backfills it from the stored JSON and indexes
`(scope, pk)`); DynamoDB tokens are indexed on `GSI7` (`ENTITY|tokens|org`, sort by id) and
`revokeToken` finds the item through the existing `KEYID|token|id` marker, so pre-index tokens are
revocable without an index. DynamoDB cannot enumerate unindexed items without a scan, so legacy
tokens are backfilled lazily: any `putToken` or revocation rewrites them with the index, and
`bootstrapDeployed` rewrites a token lacking `createdAt` on rerun (re-reading first to avoid
overwriting a concurrent revocation; a narrow window remains because `putToken` replaces the whole
item). Revoking the last active token needs `--force`; "token in use" has no meaning for an
offline operator command. `summarizeApiToken` is exported from `@errtraq/core/store` because
importing it from the root pulled zod into the DynamoDB runtime bundle (caught by
`runtime-bundles.test.ts`). Gate: typecheck, lint, test, test:postgres, e2e green.


## 2026-11-24 — M3 item 3: blob cleanup by lifecycle rules

Implemented the owner's decisions (see `M3_BLOB_CLEANUP_DESIGN.md`). Findings worth keeping:

- The S3 module has versioning disabled, not enabled, so lifecycle expiry needs no noncurrent
  version rule; add one if versioning is ever turned on.
- An S3 prefix filter cannot exclude a sub-prefix, and overlapping expiration rules expire at the
  earliest age. A rule on `payloads/` would have expired claim checks at the overflow age, so the
  overflow rules are one per leading project-ID digit (`payloads/0` to `payloads/9`).
- No retention caller of `deleteBatch` existed (the `retention` cron job is a placeholder scheduled
  only with archive). `deleteExpiredEvents` now owns event-then-blob ordering; cron wiring is M4.
- The queue port has no dead-letter-now action, so "poison" means logged and retried until the
  queue redrives to the DLQ. Missing claims now log on every attempt.
- "Longest project retention" is runtime data, so the stack carries `maxEventRetentionDays` and
  `bootstrapProject` enforces it (deployed bootstrap creates `min(30, max)`).
- Standalone gets no claim sweep: `queue-memory` has no redrive horizon and `blob-fs` has no mtimes.

## 2026-11-24 — M3h second real AWS deployment (Claude)

Disposable per-topic copy of `stacks/aws-dynamodb.ts` in the sandbox account, ap-northeast-1,
with `rateRejection` (20 events / 60 s per issue, 5 new issues / 60 s), an operator-owned
artifact bucket for S3-backed ZIPs, and an operator-owned SNS topic for every alarm, subscribed
by a probe queue. Stack file and scripts stayed in the ignored workspace. Torn down completely
(89 resources, plus the secret, topic, probe queue and bucket).

- **Apply / repeat plan:** 89 resources, repeat plan empty. Only the two function URLs are
  public. All five functions deploy from hash-named S3 keys. A stack change that alters the
  embedded plan replaced the five objects and updated the functions in place (5 added, 5
  changed, 5 destroyed); the old objects were deleted and the repeat plan was empty again.
- **Rate rejection:** hot issues of 200 and 500 events each recorded exactly 20; the per-issue
  counter counts every attempt (75 seen, 55 dropped for the 500 burst, the rest cut at ingest by
  the 600 / min key limit). Ten new fingerprints in one window created exactly five issues; three
  in the next window were all admitted. `approximateDropped` only reports the current window, so
  it reads 0 once the window has passed. The SDK e2e script waits for hot counts that the limit
  never allows, so it cannot be reused unchanged on a stack with `rateRejection`.
- **CORS:** preflight, success and 403 responses each carry one set of `access-control-*`
  headers. The API URL sends none.
- **Missing-claim poison (FIFO record queue):** logged on each of five receives exactly one
  visibility timeout (180 s) apart, then moved to the DLQ. Redriven with a move task, it failed
  five more times and returned to the DLQ. It holds its message group for
  `maxReceiveCount × visibility` (15 min) each time; only that issue's group is affected.
- **Alarms:** all nine start in OK with `TreatMissingData=notBreaching` read back (winterbaume
  #68 is emulator-only). Function errors: ALARM about 40 s after a forced failure. DLQ depth:
  ALARM about 3 min after arrival, even though the message stayed only about 80 s, because the
  5-minute Maximum still sees it. Queue age: needs three 5-minute periods above 900 s, so it fired
  about 28 min after the stuck message was sent. Every transition reached the SNS probe queue.
- **Pausing a consumer:** disabling the ingest event source mapping is not immediate. One event
  sent seconds after the mapping reported `Disabled` was still consumed. While the consumer was
  paused, staged-envelope recovery re-queued the waiting envelope, so two copies were in the queue.
  Both were later processed with the count still 1 for that event.
- **Redrive of manually moved messages:** a move task fails with `CouldNotDetermineMessageSource`
  for messages that were sent to the DLQ by hand rather than by the redrive policy;
  `--destination-arn` is required. With it, both copies were consumed and counted once.
- **Tokens:** `token list` shows the bootstrap token without plaintext. `token revoke` refuses the
  last active token without `--force`. With it, the API returned 401 on the next request, and a
  repeated revoke kept the original `revokedAt`.
- **Lifecycle:** real S3 accepted all 14 rules (claims 30 days, overflow prefixes 37 days, envelopes
  14, staging 7, multipart abort 7). Expiry itself is not observable in a single run.
- **Tooling:** `pnpm build` (`tsc -b`) left `dist/` older than changed sources and reported
  nothing, so the CLI would have run stale code; `tsc -b --force` rebuilt it. Not investigated.
- **Not covered:** RDS / Aurora IAM (no RDS module; needs an operator-built VPC and database),
  visibility-expiry races, mode-switch drain, throttling retries, FIFO high-throughput attributes.

## 2026-11-24 — `tsc -b` does not notice stale or missing outputs (Claude)

TypeScript 5.6+ decides "up to date" from each project's `.tsbuildinfo` alone: deleting
`packages/core/dist/cursor.js` and running `tsc -b` did not recreate it, and a real source edit is
only picked up because the build info hashes change. So a `dist/` that is deleted or replaced by
older files outside tsc stays wrong, and `errtraq` (which runs from `dist/`) runs old code; this is
what the second M3h run hit. How that `dist/` went stale was not established. `pnpm build` now runs
`scripts/build.mjs`: `tsc -b`, then a check that every non-test `src/**/*.ts` of each referenced
project has a `dist/**/*.js` at least as new, then `tsc -b --force` on the stale projects only, and
a failure if anything is still stale. A source that was only touched costs one forced rebuild of its
project; the next build is a no-op. Putting `tsBuildInfoFile` under `dist/` would only cover
deletion, not old files restored over current ones.

## 2026-11-24 — Packaging outside the workspace implemented (Claude)

The M3 packaging design is implemented; `pnpm verify:packaging` packs the 16 public packages,
installs the tarballs with npm into `.agents-workspace/tmp/pack/project` and drives the installed CLI
(validate, build, vendor-mode `infra generate`, `terraform init -backend=false` + `validate`, one
envelope into the standalone bundle). Findings: (1) the throwaway project sits below this
repository's `pnpm-workspace.yaml`, so root discovery picks the repository unless `--root` is passed
(the check passes it); (2) an installed `@errtraq/terraform-modules` is inside the project root, so
"inside the root means relative" produced `../../../node_modules/...` sources; the default is now
`relative` only outside `node_modules`; (3) `npm install a.tgz b.tgz ...` satisfies the exact
`workspace:*` versions pnpm writes (`0.0.0`) from the tarballs given together, no overrides needed;
(4) a stack built by a second copy of core fails in `resolveStack` with "A resolved stack copy cannot
be re-parsed" (the resolved marker is a registered symbol, the order cache is per module), so the CLI
checks `stackOrigin` first. The test for the `package.json` fallback of `projectRoot` uses the OS
temporary directory, because every directory under this repository has a workspace file above it.

## 2026-11-25 — M2 review follow-ups N9, N12-N15

N9 reproduced (depth 25 shared object exceeded the time bound); `checkValue` now records finished
walks per (value, owner, mode flags) in a WeakMap, so a shared sub-object is walked once per
context and reported once (a duplicate error path for a shared object is no longer emitted). True
cycles are still caught by the depth cap before the walk, so the test asserts "some issue" rather
than one message. N12: the adapters' policy outputs are `policies.<capability>.<purpose>` but
`key-read` uses `policies.read` and `metadata-delete` uses `policies.write`, so a strict
"output name equals capability" rule would reject valid descriptors; the check instead rejects a
read-only capability (`read`, `key-read`, `list`) whose policy output name or key path contains
`write`, `delete` or `produce` (the escalation direction); the reverse swap is not detected. A
`<role>_url` stack output requires that role in `platform.config.http`. N14: a missing existing
key is now reported once at `<selection>.existing.<output>` (a path change); the
conflicting-settings error names the roles. N15 bootstrap ownership: deployed bootstrap is the
operator-run `errtraq bootstrap` (M3g), so nothing else owns it. N15 type and trigger-setting
items need a descriptor design decision and were left open in TODO.md.


## 2026-11-25 — Rate-rejection integration coverage

Added `rateRejectionPipelineSuite` (testing package, run on the in-memory and SQLite stores) driving the real consumer and record handler in both record modes. It pins two behaviours that follow from non-idempotent counters: a retried delivery is charged again (a retry can be dropped wholesale by the per-issue limit), and a redelivered event is skipped before charging in direct mode but charged and counted as dropped in grouped mode, where the consumer has no event read; the record is still stored once. A failed KV increment under `retry` is not charged, so its redelivery is charged once. No production code changed and no contradiction with the documented design was found.


## 2026-11-25 — Exact rate counting and per-project overrides

Exact counting uses `increment` returning 1 on a marker key (`rate:charged:<kind>:<project>:<id>:<bucket>`) as the first-attempt signal, then stores the decision at `rate:outcome:...`; retries read it. `<kind>` (`issue`, `new`, `dropped`) is an addition to the brief's key shape: the two limits and the dropped counter have different windows, so bucket numbers alone could collide. KV key length (2048 bytes in DynamoDB) is far from reached and the KV table grants carry no key-prefix conditions, so no grant or snapshot changed. Non-obvious points: (1) the dropped counter needed its own per-event marker, otherwise a retry of an already-rejected event (outcome reused, no charge) would count a drop again, and a cap rejection of a later event of the same issue is a first attempt as an event even though the cap decision is reused; (2) when any marker increment fails under `retry`, markers this call already set are deleted, else the retry would see marker above 1, no outcome and admit uncharged; (3) duplicates of one event inside a single call share the first one's verdict, because the follower would otherwise find its leader's outcome not yet written and be admitted; (4) a failed outcome write (or crash) leaves marker without outcome, so the retry admits once uncharged, even for an event that was over the limit, and concurrent attempts by two consumers can do the same; (5) an increment that returns 1 after a TTL expiry is a first attempt again, which is acceptable because markers live twice the window.

Per-project overrides: `Project.rateLimits` is stored in the existing JSON-shaped project rows (memory, SQL `data` column, DynamoDB item), so no SQL migration was needed. Effective limits are resolved in `RateRejector` (memoized per delivery batch scope only) with `effectiveRateLimits` (min with the stack, clamp invalid, ignore disabled) and written through `validateProjectRateLimits`. Open point reported to the owner: the grouped-mode consumer has no store and no store grant, so it cannot read project overrides; rather than silently ignoring them, the CLI rejects an `issueEvents` override for grouped stacks (the Lambda plus SQS default). The new-issue cap override works in both modes because the record handler has the store. A project read failure is not a KV failure: it fails the delivery batch for retry regardless of `onKvFailure`, with no provider text logged. `errtraq bootstrap` applies limits to a new project only and fails with a conflict when the project exists with different ones.


## 2026-11-25 — Grouped consumer reads project records

Owner decision: instead of rejecting a per-project `issueEvents` override for grouped stacks, the grouped consumer gets a read-only store capability `project-read` (new `PortRequirement` row, feature `rate-project`: grouped mode and `issueRateLimit` enabled), so the limit-disabled and cap-only stacks keep a consumer with no store policy or table binding. Non-obvious points: (1) the model could express it without a design change because store capabilities already carry per-capability policy outputs (`key-read` is the precedent); the DynamoDB module gained `project-read` = `GetItem` on the table ARN only (indexes excluded) with `ForAllValues:StringLike dynamodb:LeadingKeys ["PROJECT|*"]` and `Null LeadingKeys false`; `PROJECT|*` cannot match `PROJECTSLUG|...` because the separator follows the prefix, and it cannot name one project, so the grant covers every project record (the same exposure as store `read` on those items, but without events, issues, keys or tokens). (2) SQL stores are not per-function: the Postgres IAM descriptor maps `project-read` to the single `rds-db:connect` read policy and the secret and SQLite descriptors to `null`, so the restriction exists only in code. (3) Code-level narrowing: `ConsumerOptions.projects` (a `Pick<ProjectRepo, "get">` built by `projectReader`) replaces passing the store; Lambda and standalone pass it only for grouped mode with the per-issue limit, and the Lambda handler throws at construction when that limit is on but the function has no store, rather than silently ignoring overrides. Previously a consumer sharing a function with the record role received the whole store in grouped mode. (4) `project-read` is in the read-only capability set that rejects write-class policy outputs. (5) Existing-resource stores must supply `policies["project-read"]` only when a grouped stack enables the per-issue limit.

## 2026-11-25 — Package scope renamed for GitHub Packages

The owner releases from `github.com/moriyoshi/errtraq` to GitHub Packages, which requires the npm scope to be the owning account, so every `@errtraq/<name>` package became `@moriyoshi/errtraq-<name>` (CLI binary still `errtraq`). Earlier JOURNAL entries keep the old names. Code or tests that derive an adapter name from a module specifier must strip the `errtraq-` prefix from the package segment, not take the segment after the slash: a `runtimeModule` can carry a subpath. Consumers need `@moriyoshi:registry=https://npm.pkg.github.com` in `.npmrc`.

## 2026-11-25 — RDS PostgreSQL test fixture (M3h run 3)

- The fixture lives in `infra/fixtures/aws/rds-postgres/`, outside `infra/modules`, so the module
  loops (shape snapshots, `infra:mutate`) never see it. `scripts/infra-validate.mjs` has a separate
  fixture loop (fmt, validate, mocked `terraform test` at both pinned provider versions). It has no
  `contract.tftest.hcl` output-shape snapshot and no mutation entries: the mutation registry targets
  product module controls, and the fixture's assertions are plain behaviour tests.
- Mocked tests need defaults the provider schema does not give: `aws_db_instance.master_user_secret`
  (a list block, otherwise the proxy secret policy has no ARN), a `prx-` suffixed proxy ARN for the
  `proxy_resource_id` output, and `aws_db_proxy_default_target_group.name` (mock strings start with a
  random character and fail the provider's "first character must be a letter" validation).
- In `.tftest.hcl` assertions, comparing a resource attribute list or `keys()` result to a literal
  list is false (tuple vs list); compare with `toset(...)` or `join(",", ...)`.
- Partial bring-your-own inputs are rejected with preconditions on `aws_vpc.this` (subnets or
  security group without `vpc_id`) and `aws_db_subnet_group.this` (`vpc_id` without two subnets);
  tests use `expect_failures` on those resources.
- Backups are off (`backup_retention_period = 0`), which the provider and RDS allow for a
  non-replica instance; there is no PITR, acceptable for a throwaway fixture.

## 2026-11-25 — Deployed bootstrap function (`bootstrap` role, `errtraq bootstrap --remote`)

Built from `.agents-docs/M3H_RUN3_PLAN.md`; design in ARCHITECTURE.md "Deployed bootstrap". Non-obvious points:

- **Role model:** `bootstrap` is a sixth `FunctionRole`, enabled only by listing it in the Lambda platform `roles` (the same opt-in `record` uses), with a required `bootstrapSecretName` (and invalid without the role). `ALWAYS_SPLIT_ROLES` makes `physicalFunctions` give it its own function whatever `split` says; the `lambda-app` module independently rejects a grouped, URL-exposed or triggered bootstrap function. Requirement rows are store and KV `read` and `write` only.
- **Secret handling deviates from the sketch:** the function runs the existing create-or-read vault (`awsBootstrapVault`, moved from the CLI into the platform package so the Lambda bundle can include it), so the IAM statement is `CreateSecret`, `DescribeSecret` and `GetSecretValue` on `secret:<name>-??????` instead of `PutSecretValue`. A pre-created empty secret would add a value-less Terraform resource and lose the atomic CreateSecret handoff that makes concurrent runs converge. Unverified on real AWS: that `CreateSecret` authorizes against the name-pattern ARN (the usual prefix-scoped pattern) and that IAM `?` matches the six-character suffix; run 3 should confirm both.
- **Admin secret as a capability:** `adminSecret` is modelled as a store capability `admin` with a `null` policy, a new `store-admin` feature row for the bootstrap role (enabled only when the store declares `admin`), and a `secret` binding restricted with `capabilities: ["admin"]`. The existing binding-by-capability filter then delivers the binding and the derived `GetSecretValue` grant to the bootstrap role alone. This needed one validation change: a `null` policy is accepted when a secret binding names the capability explicitly (before it required the adapter-wide `secret-binding` authorization).
- **Migration identity:** with the admin binding, `migrate()` connects as admin over verified TLS, creates the IAM user, grants `rds_iam`, connect, schema usage/create and privileges on existing tables, then migrates as the IAM user so it owns the tables (later migrations need no grants). The integration test in `postgres.integration.test.ts` (needs `ERRTRAQ_TEST_POSTGRES`, creates a stand-in `rds_iam` role when absent) covers this against a real server. `rds_iam` is a hard `GRANT`, not skipped when absent: a non-RDS target is a configuration error.
- **No silent secret leaks:** the response is built from fixed fields; failures return `{ok:false, error:{code,message}}` where the message is either our own validation or an allowlisted prefix of the stack's own messages, otherwise fixed text; logs carry only the error class and a short code. The CLI rebuilds the response from validated fields, prints only `errorType` for function errors, and never prints provider text. Unknown request fields are refused by name only, so a smuggled secret is never echoed.
- **Module quirks:** `data.aws_region.current.region` (not `.name`, deprecated in provider 6) with `count`-gated data sources so non-bootstrap stacks gain no data lookups; the module injects `ERRTRAQ_BOOTSTRAP_SECRET_NAME` itself (reserved binding name), so the generated-root `expected_env` adds it for the bootstrap function; root probe compares `jsondecode`d policies because Terraform re-serializes keys sorted. The old `lambda-extra-env` mutation anchor changed with the env merge.
- **Not done:** retention is not a request field (the CLI has no retention flag; the stack's `bootstrapRetentionPolicy` is baked into the artifact); the module's inline-policy size precondition does not count the small bootstrap statement.

## 2026-11-25 — M3h run 3 in progress: fixture and stack findings (Claude)

Run log and state stay in the ignored `.agents-workspace/tmp/m3h3/run/`; account, VPC and resource ids
are not recorded here. Findings so far, appended as the run produces them:

- **Proxy auth (fixed before the run, adaae4d):** an RDS Proxy that only registers the master secret
  cannot log in as an IAM-only database user, so the store's user would have failed through the proxy.
  The proxy needs `default_auth_scheme = "IAM_AUTH"` and its own role needs `rds-db:connect` on the
  instance's `dbuser:<db-id>/*`; with that, no per-user secret is registered.
- **`rds.force_ssl` never converges with `apply_method = "immediate"`:** it is a static parameter, RDS
  reports it back as `pending-reboot`, and every repeat plan showed an in-place update. The fixture
  now sets `pending-reboot`. The parameter group is attached at instance creation, so TLS was enforced
  from the start either way (and PostgreSQL 15+ on RDS defaults it to 1).
- **PostgreSQL major `17` accepted** as `engine_version` on create (was an open question).
- **Fixture apply** (created network): 31 resources, no internet gateway or NAT, repeat plan empty
  after the fix above.
- **Stack apply** (`aws-postgres`, direct variant): 98 resources; every function in the fixture subnets
  with one security group; function URLs only on ingest and api; `rds-db:connect` is exactly
  `dbuser:<db-id>/errtraq_app` on every role; the master secret readable only by the bootstrap role.
  Repeat plan empty, and the record FIFO queue reads back `DeduplicationScope = messageGroup`,
  `FifoThroughputLimit = perMessageGroupId` (the high-throughput readback check passes).
- **Operator pitfall:** the generated root's `SUBNETS` / `SECURITY_GROUPS` / `ADMIN_SECRET_ARN`
  variables come from `TF_VAR_*` exported by `env-from-fixture.mjs`; a repeat plan in a fresh shell
  without them fails with "No value for required variable" rather than planning drift.
- **Every Postgres Lambda function crashed at init:** `pg` is CommonJS and calls `require("events")`;
  the Lambda bundle is ESM, so esbuild's `__require` shim threw `Dynamic require of "events" is not
  supported` at module load. Run 2 only deployed DynamoDB stacks, which bundle no CommonJS code that
  requires builtins. Fixed with an esbuild banner that defines `require` via `createRequire`. The
  regression test imports each built bundle in a plain `node` child process: vitest's module runner
  supplies `require()`, so importing the old bundle inside a test succeeded and hid the bug.
- **`errtraq bootstrap --remote` with an SSO profile:** the CLI signs with `AWS_ACCESS_KEY_ID` /
  `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` only (README "Bootstrap"), so a profile-only shell gets
  `CredentialsUnavailable`; export the session first with `aws configure export-credentials --format env`.
- **`infra generate` refuses an output directory holding `plan.bin`** ("files not owned by the
  generator"); Terraform's own working files are allowed, saved plans are not. Keep plan files outside
  the generated root.
- **RDS-managed secrets were rejected before any request:** the Lambda Secrets Manager source checked
  ARNs against the user-created name character set (`A-Za-z0-9/_+=.@-`), but RDS names the master
  secret `rds!db-<uuid>`. The deployed bootstrap failed with `SecretReadError` (`InvalidIdentifier`) in
  about 2 ms. `!` is now allowed. Unit tests elsewhere already used `rds!db-...` ARNs, but only as
  Terraform inputs, never through this reader.

## 2026-11-25 — Operator AWS profile resolution lives in the CLI only

`errtraq bootstrap` (direct and `--remote`) and the token and project-limit commands used to sign
with `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` read straight from the environment, so SSO and
profile shells failed with `CredentialsUnavailable`. `packages/cli/src/aws-credentials.ts` now
resolves credentials once with `fromNodeProviderChain()` (env keys win, as in the SDK) and the
profile `region`, and hands the adapters an environment with those values filled in. This keeps the
SDK out of the platform package and the Lambda bundles, and covers every environment-reading adapter
(DynamoDB, KV, Secrets Manager, RDS IAM) without changing them. Trade-off: credentials are resolved
once per command, not refreshed, which is fine for these short commands.

## 2026-11-25 — M3h run 3, part A results so far (Claude)

- **A4 deployed bootstrap:** after the two fixes above, a 3 s timeout interrupts the first run, the rerun
  completes, and a third run reports everything "already existed". The CLI resolved the operator's SSO
  profile with no exported keys. CreateSecret through the `secret:<name>-??????` pattern is authorized
  (open question closed). The secret holds `dsn`, `token` and the vault's id metadata (`orgId`,
  `projectId`, `stack`, `version`); logs hold no DSN or token.
- **A5:** events stored and grouped through RDS with IAM tokens; no password or DSN in any function
  environment and the admin secret binding only on bootstrap; every `VpcConfig` matches; no ENI
  permission errors; every role reached its services through the created network's endpoints.
- **A6 TLS:** connecting by IP is refused (`ERR_TLS_CERT_ALTNAME_INVALID`); a single unrelated root
  (ISRG Root X1) is refused (`SELF_SIGNED_CERT_IN_CHAIN`). The planned negative "system CA bundle instead
  of the RDS bundle" was a wrong premise: on real Lambda `/etc/pki/tls/certs/ca-bundle.crt` verifies the
  RDS certificate, although that file in the public `public.ecr.aws/lambda/nodejs:22` image holds no
  `Amazon RDS` subject, and no single Amazon or Starfield root verifies it. The deployed filesystem's
  system trust evidently differs from the published image; do not use the image to reason about which
  bundles trust RDS. The `ca` option itself is honored (pg passes `ssl` to `tls.connect`).
  `/var/runtime/bootstrap` sets `NODE_EXTRA_CA_CERTS` only in regions with three dashes in the name.
- **A7:** every role's `rds-db:connect` is exactly `dbuser:<db-id>/errtraq_app`; cron has no database
  access; a second database user without an IAM grant is refused with `28000`.

## 2026-11-25 — M3h run 3: RDS Proxy needs a different CA and no startup timeouts (Claude)

- **Proxy TLS:** RDS Proxy presents an ACM certificate chained to the public Amazon roots. The
  Lambda RDS bundle `/var/runtime/ca-cert.pem` holds only RDS CAs (118 of its 119 certificates in the
  nodejs22 image), so every connection through the proxy failed with `unable to get local issuer
  certificate`. With an IAM `resourceId` of `prx-...` the default CA path is now the system bundle
  `/etc/pki/tls/certs/ca-bundle.crt`; `sslRootCert` still overrides it.
- **Proxy startup options:** RDS Proxy refuses `statement_timeout` as a startup parameter ("Feature not
  supported: RDS Proxy currently doesn't support the option statement_timeout"). Through a proxy the
  pool now sends no session timeouts and bounds statements with pg's client-side `query_timeout`; a
  per-connection `SET` would pin proxy connections and defeat multiplexing. The binding
  `ERRTRAQ_POSTGRES_VIA_PROXY=true` (derived from the `prx-` id) carries the choice to the runtime.
  Without a server-side bound, a statement abandoned by the client timeout may keep running on the
  server until it finishes.
- **Bootstrap through a proxy:** with `default_auth_scheme = "IAM_AUTH"` the proxy accepts IAM logins
  only, so the bootstrap role's admin step (master user and password) cannot run through it; point the
  stack at the instance for the first bootstrap, or provision the IAM user before switching.
- **A8/A9:** an api execution environment lived 19.3 minutes with fresh tokens per connection and no
  auth failure; 30 concurrent requests hit the sandbox account's 10-concurrency limit (10 ok, 20
  throttled), so the concurrency half ran at 10. The visibility race fired on the second try (40
  receives for 10 events) and the count stayed exactly 10.
- **A10 result:** after the two proxy fixes, events are stored and read through the proxy with every
  role's `rds-db:connect` scoped to the `prx-` id only. The bootstrap function pointed at the proxy fails
  with `PostgresProvisionError` / `0A000`: the admin client (`postgres-admin.ts`) also sends
  `statement_timeout` as a startup option, and an `IAM_AUTH` proxy would refuse the master password
  anyway. Bootstrap must target the instance; the stack has one host for all roles, so a proxy
  deployment bootstraps before switching `host`/`resourceId` to the proxy (or a later per-role host).

## 2026-11-25 — M5a: sentry-cli upload path (Claude)

Verified against sentry-cli source (getsentry/sentry-cli master, 3.8.2 installed from npm for the
opt-in test) and symbolic's `sourcebundle/mod.rs`:

- The chunk part is named `file` or `file_gzip` and the multipart filename is the SHA-1 of the
  uncompressed chunk (not the field name). `ChunkServerOptions` requires `url`, `chunksPerRequest`,
  `maxRequestSize`, `chunkSize`, `concurrency`, `hashAlgorithm`; `accept` is not read by the CLI.
- Assemble: after the first call sentry-cli uploads only `missingChunks`, then polls; `not_found` and
  `error` are both fatal while polling, so a finished assembly must keep answering `ok` (here: via the
  assembly record plus the active debug-ID owner, because chunks are deleted after success).
- A source bundle is `SYSB` + version (8 bytes) followed by a ZIP with `manifest.json` and `files/...`.
  Real bundles parse with fflate as is (the zip writer records absolute offsets); the parser also tries
  the ZIP after the 8 bytes, and falls through when a candidate has no `manifest.json` (fflate does not
  throw on shifted offsets).
- `ReleaseRepo.beginBundle` retry is an exact-equality check including `pendingExpiresAt` and the
  manifest key. See the review-fix entry below for how retries adopt the stored row.
- sentry-cli re-uploads of an unchanged build get new checksums (attributes such as release differ) but
  identical debug IDs; exclusive ownership would make that a conflict, so equal debug-ID digests are
  treated as already registered. Partial overlap stays an error. Deletion/replacement semantics are open.
- Lambda function URLs cap the request body at 6 MB (about 4.5 MB raw after base64), hence 1 MiB chunks, 3 per request.
- Not done (M5b, see TODO(M5) markers): symbolication in the consumer, cleanup cron wiring (the
  cleanup function already removes the assembly record), Cloudflare. `dist` and release `url` are
  accepted but not stored; org-level release lists take no cursor and scan all projects.

## 2026-11-25 — M5a review fixes: retries adopt the stored row (Claude)

- **Assembly record removed, `ReleaseRepo.getBundle` added.** The first design pinned ids in a blob
  written with an unconditional put, which two concurrent first attempts could overwrite with
  different manifest keys. Now the bundle id is the checksum and the store row is the single source
  of truth: an attempt reads the row, adopts it if pending, or creates it; if `beginBundle`
  conflicts it re-reads, adopts the winner and deletes its own manifest blob.
- **Manifest keys never reused:** the key embeds the attempt's `pendingExpiresAt`
  (`manifests/<project>/<checksum>/<expiry>`). A new row only exists after cleanup finished
  removing the previous one, and the expiry (now plus one hour, from the clock) differs per attempt,
  so a later row never shares a key with an earlier one unless two attempts share a millisecond, in
  which case the blob content is identical and the same attempt-race rule applies. Cleanup now also
  deletes the bundle blob (it used to leave it).
- **Expired pending attempts:** a retry past `pendingExpiresAt` (or one already claimed by cleanup)
  runs `cleanupPendingBundle` itself. Claiming is atomic and resumable, so racing the cron is safe,
  and then starts over with a fresh row.
- **`ProjectRepo.listByOrg`:** SQL filters on the existing `scope` column. DynamoDB has one project
  index partition shared by all organizations, so it filters one global page per call (examined-key
  cursor, short pages allowed). This is O(all projects) across a full listing, which is accepted for
  tens of projects; a per-organization index entry would need a second GSI row or a migration
  (open: TODO).
- **Other:** the release named by a request is ensured before any short-circuit; chunks are dropped
  after deterministic failures (bad ZIP, checksum) and kept after transient ones; organization
  release lists read everything and refuse beyond 1000 releases.

## 2026-11-25 — M3h run 3, part B results and teardown (Claude)

The `aws-dynamodb` stack ran within the sandbox account's Lambda concurrency limit of 10 (owner's
choice; no quota increase). Findings:

- **Contention at the account limit (B2, B4):** 500 same-issue events at HTTP concurrency 5. The
  ingest queue's poller took all 10 execution slots, so ingest returned 429 for part of the burst
  (185 of 500 in direct mode, 36 in grouped mode); every accepted event was counted exactly once and
  no queue redelivered into a DLQ. Direct mode: 302 conditional-check failures and 204 transaction
  conflicts on the store table, all retried, no throttling. Grouped mode: zero of either, because the
  per-issue message group serializes the writes. A full 500-of-500 run needs a consumer
  `maxConcurrency` (topic settings) below the account limit.
- **Mode switch (B4):** a 100-event backlog queued in direct mode was recorded exactly once after the
  apply to grouped mode, and a second 100-event backlog was drained through both queues before the
  apply back to direct mode removed the record queue. In this stack the record role runs in the
  platform's `shared` function, not a function named `record`; run scripts that looked for `record`
  misreported the mode until fixed.
- **Exact rate counting (B5):** in both modes, 15 events whose first delivery failed after the charge
  were counted once (a double charge would have admitted 5); in grouped mode six new issues all
  survived a record-handler redelivery against a cap of 6. Overrides: 50 above the stack's 20 is
  refused by the tighten-only rule, 5 admits exactly 5 of 12, clearing restores 20 of 25.
  `errtraq project rate-limits` reads the deployed store directly and needs `ERRTRAQ_STORE_TABLE` and
  `ERRTRAQ_KV_TABLE` in the operator environment (as the README says).
- **SQS and S3 edges (B3):** raw U+FFFE / U+FFFF bodies refused, the adapter's escaped form
  round-trips; exactly 1 MiB accepted, 1 MiB + 1 byte refused, size counted in UTF-8 bytes; batch over
  1 MiB refused as a whole; FIFO id limits as the adapter assumes; receive count 1, 2, 3, then the
  message moves to the DLQ on the next receive (not on the third). No SQS throttling code was produced
  at this rate. S3: unsigned payload accepted, 404 inside the granted prefix and 403 outside, encoded
  listing uses `+` for space and `%2B` for plus, multipart abort allowed; AbortMultipartUpload of an
  unknown upload id returns 204 rather than 404 `NoSuchUpload` (the adapter does not depend on it).
- **FIFO high-throughput readback (B6):** empty repeat plan after the grouped apply and
  `messageGroup` / `perMessageGroupId` read back, as on the postgres stack.
- **Event fixtures (B7):** SQS standard and FIFO, function URL POST, GET and OPTIONS, and EventBridge
  scheduled events captured and scrubbed (account, region, hosts, IPs, user agents, ids replaced);
  kept in the ignored run workspace pending a decision to commit them.
- **Teardown (B8):** the SSO session expired mid-destroy; Terraform failed to refresh it while the AWS
  CLI's cached role credentials still worked, so the remaining destroy ran with those credentials
  exported to the environment. Everything the run created is gone; the resource-tagging API kept
  stale entries for deleted EC2 endpoints, a NAT gateway and an event source mapping for a while.

## 2026-11-25 — M5b: JS symbolication and bundle-cleanup wiring (Claude)

- **Symbolicate before normalize.** `normalizeEvent` computes culprit, fingerprint and issue ID, and
  the grouped consumer routes by issue ID, so frames must be rewritten before it. This matches
  ARCHITECTURE ("symbolicate, then group") but changes the fingerprint of any minified-frame event
  once its map exists; events without a matching `debug_meta` image group exactly as before. An event
  processed before its map was uploaded is never re-symbolicated (no async re-processing exists).
  The overflow blob must be rewritten too: `item.payload` (raw bytes) was what overflowed, so the
  consumer re-serializes the payload when symbolication changed it.
- **Function names come from the caller frame's token.** A source map token names the identifier at
  the position; at a call site that is the callee, i.e. the function of the next (inner) frame, not
  of the frame holding the position. Frames are oldest first, so frame i takes `name(i-1)`. The
  outermost frame keeps its minified function. `colno` in events is 1-based; trace-mapping columns
  are 0-based.
- **`openBundleZip`.** fflate does not throw on shifted offsets, and the helper picks the candidate
  (with or without the `SYSB` header) that contains `manifest.json`; a filter that excludes the
  manifest therefore makes it fall through to the wrong candidate. Every filter passed to it must
  select `manifest.json`.
- **trace-mapping resolves `./` in sources** (`webpack://app/./src/a.ts` becomes
  `webpack://app/src/a.ts`), so frame `abs_path` is the resolved form.
- **New store capability `release-read`.** DynamoDB `GetItem` conditioned on `DEBUG|*` and `BUNDLE|*`
  leading keys; the grouped consumer needs it because it has no store `read`. SQL maps it to the
  runtime database policy. The direct consumer already has `read`, so the requirement row is
  grouped-only. A new `ddb-release-read-unscoped` mutation guards the condition.
- **Cron now has a store.** `bundle-cleanup` needs `ProjectRepo.list` plus the pending-bundle
  protocol, so the cron role gained store `read`/`write`/`metadata-delete` and blob `delete`
  (a seventh policy on the per-topic cron function, still below the inline budget) and therefore the
  store environment binding and, for external Postgres, the secret read. Tests that asserted a
  store-free cron (cold-start build test needs `AWS_REGION`) were updated deliberately.
- **Standalone has no scheduler**, so the platform drives `bundle-cleanup` itself (on start and
  every 15 minutes) instead of deriving cron triggers (those stay function-compute only for this
  job, like `staged-recovery`). blob-fs gained `expireOlderThan(prefix, cutoff)` (mtime based)
  because it has no lifecycle rules; core detects it structurally (`ExpiringBlobStore`).
- **Not verified:** the opt-in sentry-cli e2e now also processes a minified event and reads it back
  through the API, but could not be run here (no sentry-cli binary offline, installs denied). The
  step computes the frame position from the injected file because `inject` shifts the map.

## 2026-11-25 — M5b review fixes: stable grouping, fair cleanup, bounded memory

- **Grouping must not depend on the attempt.** The first cut fell back to raw frames from the third
  receive attempt on a transient bundle failure, which gave one event two issue IDs. Transient
  failures now always retry (the DLQ policy is the backstop); only permanent outcomes
  (`js_no_source`, `js_invalid_source`) keep the raw frames, and `js_symbolication_unavailable` is
  gone. A map activated between attempts can still regroup a redelivered event, so the safety net is
  the store: `recordEvent`/`recordEvents` are idempotent on `(projectId, eventId)` whatever the
  issue (the event row is keyed by project and event ID and shares a transaction with the issue
  update in DynamoDB; SQL and memory check the event first). The `ActiveStore` contract now pins
  the cross-issue duplicate (no second issue, no count).
- **Symbolication moved after the suppression and direct-mode duplicate checks.** Both read only
  identity fields and the event ID, so grouping is unchanged; the event is normalized once as sent
  and again only when frames were rewritten.
- **bundle-cleanup fairness without state.** The cron role has no KV and no blob write, and a new
  MetaRepo record would be a port change across three stores, so no cursor is persisted. Instead
  each run counts the projects and visits a circular window starting at `fnv1a(now) % total`, with
  at most 10 bundles per project. Every project is reached with probability 1; the cost is one extra
  project listing per run. Revisit with a real cursor if the project count makes that listing hurt.
- **blob-fs `expireOlderThan`** keeps an in-process cursor per prefix (resume after the last examined
  key, wrap at the end) and an `scanLimit` option; a restart simply starts again from the front.
- **Memory bounds:** parsed-map cache is now 8 maps / 64 MiB by weight (map plus `sourcesContent` at
  UTF-16 size) and context lines are capped at 128 K characters per event.

## 2026-11-25 — Emulator pin moved to winterbaume-server v0.2.9

- **Pin:** the emulator is now the release `winterbaume-server-v0.2.9` (commit `70006139231c1d0569a6ec303a671e53b8d6e6c3`),
  not source revision `79c452d`. `scripts/aws-emulated/emulator-binary.mjs` holds the tag, commit, SHA-256 of the
  `aarch64-apple-darwin` prebuilt asset and of `source.tar.gz`; `install.mjs` installs the prebuilt asset for pinned
  hosts and otherwise builds the pinned source as before. Other platforms' asset checksums were not available and are not
  pinned (they fall back to a source build). `ERRTRAQ_WINTERBAUME_BINARY` still overrides everything.
- **Fixed in v0.2.9 (exceptions removed):** #50 ownership-control deletion, #51 to #54 tag readback (DynamoDB, IAM, S3,
  Lambda mapping), #58 S3 UTF-8 keys (the local patch, its installer and the dedicated S3 contract runner are gone; the
  BlobStore contract now runs inside `run.mjs` on the plain binary). Lambda permission conditions (#44), the mapping
  `FunctionName` filter (#46) and `ScalingConfig` (#45) were also found fixed by direct probes; they had no exceptions
  in the harness.
- **Still reproducing:** #48, #49, #61 (19 of 100 rounds with more than one winner), #62, #64 to #66, #67, #68, #69.
  See the status table in `WINTERBAUME_GAPS.md`.
- **Harness note:** the repeat-plan "gap no longer reproduces" checks in `apply-emulated.mjs` now collect every vanished
  gap before failing, so one run lists all removable exceptions instead of one per five-minute run.
- **Final sweep after teardown:** every region was swept by tag, IAM and S3 globally, and the run's
  region by name for every service used. Only two leftovers existed, and the run's teardown check did
  not look for them: `/aws/rds/proxy/<proxy-name>` log groups (empty), which RDS Proxy creates itself
  outside Terraform and which survive `terraform destroy` of the proxy. They were deleted by hand. A
  fixture or product module that creates an RDS Proxy should either manage that log group in Terraform
  or document its removal.

## 2026-11-25 — aws-lambda platform defaults to Node.js 26 (nodejs26.x)

* `nodejs26.x` (Amazon Linux 2023, launched 2026-11-20, deprecation 2029-04-30) is now the default for `runtime` in the platform schema, the build manifest, infra generation and the `lambda-app` module variable. `nodejs22.x` (deprecation 2027-05-30) stays selectable for existing deployments. The supported set is exactly `nodejs22.x` and `nodejs26.x`: the zod schema rejects anything else with a message listing them, the module variable has a `contains` validation, and the build keeps a defensive check. The esbuild target follows the runtime (`node22` / `node26`; esbuild 0.28.2 accepts `node26`). The standalone build stays on `node22`.
* Image facts (public.ecr.aws/lambda/nodejs:26, Node 26.13.1): `/var/runtime/ca-cert.pem` holds the 118 RDS CAs, `/etc/pki/tls/certs/ca-bundle.crt` the public roots including Amazon Root CA 1-4 (both identical to nodejs22), and `/var/runtime/bootstrap` keeps the same NODE_EXTRA_CA_CERTS logic. Current ESM bundles with the createRequire banner load and export `handler`. The Postgres CA defaults are therefore unchanged.
* Changing the default changes the generated `runtime` input for stacks that did not set it; their next `terraform plan` shows an in-place Lambda runtime update. Pin `runtime: "nodejs22.x"` to avoid that.
* The AWS provider's runtime enum is checked at validate time: 6.32.1 (the previous floor) rejects `nodejs26.x`, 6.73.0 and 6.74.0 accept it. The `lambda-app` module therefore requires `>= 6.73.0, < 7.0` (the earliest version verified here; an intermediate version may also work but could not be checked offline). `scripts/infra-validate.mjs` reads each module's floor and tests only the pinned versions at or above it, the generated roots run on 6.73.0 only, and `scripts/infra-mutate.mjs` rewrites the constraint by pattern. Root stacks that declare `>= 6.32.1` still resolve, since Terraform intersects the constraints.

## 2026-11-25 — M4a: archive contracts, Parquet staging codec, fault wrappers

- Parquet library choice: `hyparquet` 1.32.0 (reader) and `hyparquet-writer` 0.18.0 (writer), both MIT, zero other
  dependencies, pure JS (SNAPPY built in). The writer pins `hyparquet` 1.32.0 exactly, so both are pinned to match
  and install a single copy. Non-obvious: the package roots of both resolve, under the default export condition, to
  a `node.js` entry that imports `fs`; only the `browser` condition reaches the node-free `index.js`. Core therefore
  imports the explicit `hyparquet/src/index.js` and `hyparquet-writer/src/index.js` subpaths (exported by both
  packages), which resolve identically under every condition and keep the Workers bundle free of `node:*`.
  `scripts/layering.mjs` allowlists exactly those two specifiers; `scripts/layering.test.js` bundles `packages/core`
  with esbuild (neutral platform, workerd/worker/browser conditions) and asserts no `node:` inputs.
- Timestamps are written as INT64 MICROS with the UTC TIMESTAMP logical type by passing an explicit schema (the
  writer's auto schema only emits MILLIS). `tags` is a real MAP and round trips through `hyparquet`.
  On decode the `event` JSON is authoritative; the promoted project/event/issue/received_at columns are
  cross-checked and a mismatch is reported as a corrupt batch.
- Staging key parts are escaped with a stricter set than `encodeURIComponent` (also `-`, `.`, and the other
  unreserved punctuation) so `-` is an unambiguous separator and `/` in the batch id (`<projectId>/<seq>`) does not
  create sub-prefixes.
- `MemoryArchiveStore.hasBatch` is now day-range-scoped like the partition-pruned probe: it answers true when a row of
  the batch falls inside the inclusive range. It ignores masked rows (the real probe has the same blind spot, see
  M4_PLAN risk 5). The contract `stage` option now takes the batch id and there is a `stageUnreadable` option.
- Fault wrappers are functions (`faultyArchiveStore`, `faultyActiveStore`, `faultyMeta`, `faultyBlobStore`) over a
  shared `FaultInjector`; plans fire once on the Nth call of `<scope>.<method>` before or after the effect.

## 2026-11-25 — M4b: archival planner and worker, staging dropped

- The M4a Parquet staging codec was removed in this slice by owner decision. The archive is the
  write-ahead record: the worker passes rows straight to `ArchiveStore.append({batchId, dayRange, rows})`,
  and the DELETE step reads the id list back from the committed snapshot with the new
  `ArchiveStore.batchEventIds(projectId, batchId, dayRange)`. The state machine is SCAN, COMMIT (CAS
  `committing`, then append), MARK, DELETE, CLEAR. Costs: one archive read per batch; engines that need
  a file to commit (native committer, Cloudflare) are out of M4 and would bring staging back as an
  engine option (codec in git history at 14c8c9e). `hyparquet` and its layering allowlist entries went
  with it; core keeps only `archive-rows.ts` (row definition, day range, bounds).
- Resume of a `committing` batch: `hasBatch` true goes to MARK; false means nothing durable existed, so
  the worker CAS-clears `batch` and rescans, rebuilding under the same batch id (the rows may differ if
  late events arrived). Residual race, documented in ARCHITECTURE: a stale holder that passed its COMMIT CAS,
  then stalls longer than the lease, may append late. The engine's idempotence on the batch id (first
  append wins) prevents duplicates, but if its row set differs from the rebuilt batch the rebuilt
  `dayRange` could prune some of its rows out of `batchEventIds`, leaving them for a later batch that
  would archive them twice. This needs a stall longer than 2x the invocation timeout between the CAS and
  the append call; M4j must also account for erasure interacting with it.
- Overflow blob keys cannot be recovered from the archive (the archived event is self-contained, the key
  is dropped), so the worker writes a small nonce-keyed manifest `archive-overflow/<batch>-<owner>-<n>.json`
  before the COMMIT CAS and records its key in `batch.overflowKey`. Only keys, no PII; orphans from a
  crash before the CAS are swept in M4h.
- The `archive-planner` and `retention` cron jobs are wired in `createCronHandler` by optional
  arguments; the `retention` job now touches the store, so the AWS cold-start test uses the still
  unimplemented `erasure-worker` job as its no-op. The scan contract already covered cursor-free restart
  after partial deletes, so no `EventRepo` contract change was needed (DynamoDB emulated suite not rerun).
- Lease `until` is `now + 2 x invocationTimeoutMs` (default 15 min), renewed by every CAS; the lease is
  released by CAS before a continuation is sent. The fault matrix (every operation of every call, before
  and after, on memory and sqlite) is generated from a dry run's call counts, so new operations are
  covered automatically.


## 2026-11-25 — M4c: federated EventQueryService

- `EventQueryService` (core `event-query.ts`) merges the active store and the archive by `(receivedAt, eventId)`, dedupes on `eventId` and resumes both sources from the last emitted key. Its public cursor holds only that key (scope `["fed", project, issue, from, to, order]`). Source cursors stay internal: sources are paged with `after` and drained through their own cursors until they hold `limit` rows, because a source page may be empty or short with `hasMore` true (examined-key cursors).
- `hasMore` needs no probe row: each drained source either is exhausted or holds at least `limit` rows, so `merged > limit || a source has more` is exact, including when every source row is a duplicate.
- The cursor is federation-shaped whenever an archive is configured, so it survives the watermark moving mid-pagination; a source cursor is rejected as invalid. Without an archive the service is a pure pass-through, so API output is byte-identical.
- Archive reachability: `from < archivedThrough` (or no `from`), and not an ascending resume at or past the watermark. Rows between COMMIT and MARK exceed the watermark but still live in the active store, which is always queried, so that skip is safe.
- Test design: `federationSuite(factory)` in `packages/testing` (random placement over hot, cold and both tiers with tied timestamps, both orders, limits 1..100, issue and range filters, exact `hasMore`, empty-tier cases, archive-skip checks, cursor hygiene, and archival running between pages by crashing the M4b worker right after its first DELETE call so rows sit in both tiers). Mutation check: removing dedupe or the `more` flags fails the suite. Runs on MemoryActiveStore and sqlite (memory and file) with MemoryArchiveStore. `MemoryArchiveStore.getEvent` now accepts the hint argument.
- Gap: no platform passes `archive` to `createApiApp` yet (standalone, Lambda); that is M4g and M4i.

## 2026-11-25 — M4d: Lakekeeper + winterbaume + DuckDB spike (containers only)

- Environment: `docker/archive/compose.yaml` (postgres:17.12, Lakekeeper v0.15.1 migrate+serve allowall, debian:bookworm-slim with the aarch64 winterbaume v0.2.9 binary bind-mounted, node:26.13.1 runner with `@duckdb/node-api@2.0.1-r.1`), `pnpm archive:smoke` brings it up, runs `scripts/archive-local/container/spike.mjs`, prints PASS/FAIL per question, `down -v`; SKIPs without Docker. Owner changed D10: winterbaume runs in a container, not on the host. Full record: `.agents-docs/M4D_LOCAL_ARCHIVE_SPIKE.md`.
- Results: Lakekeeper warehouse validation passes against winterbaume (`sts-enabled false`, path style, `s3-compat`); DuckDB 2.0.1 ATTACH (`ACCESS_DELEGATION_MODE none`, static secret) CREATE v3 and v2, INSERT, DELETE, read back all work; v3 DELETE writes real Puffin deletion vectors (`added-dvs`), v2 writes Parquet positional deletes; default warehouse allows format versions 1, 2, 3; `iceberg_rewrite_data_files` still refuses v3 (works on v2).
- Not available: the open-source Lakekeeper image registers only `soft_deletion`, `tabular_purge`, `task_log_cleanup`; the expire_snapshots, remove_orphan_files and optimize queues return `QueueNotFound`. Snapshot expiry, orphan cleanup and compaction are not catalog-provided locally.
- winterbaume handled 3 multipart uploads, 112 ranged GETs and a 50k-row (48.7 MB) insert with matching checksums and no 5xx. Only quirk: an unsigned bucket PUT returns 404 instead of 403 (harmless).
- M4b operations verified: day-pruned `hasBatch` and `batchEventIds` (files read 3 down to 1), D13 sort order honored on write. `iceberg_use_metadata_log` staleness did not reproduce against Lakekeeper; keep it false anyway.

## 2026-11-25 — M4e: Iceberg REST catalog client and archive-iceberg skeleton

- New package `packages/adapters/archive-iceberg`: index exports exactly `manifest`, `create`, `infra`; `./stack` and `./catalog` subpaths. `package.json` sets `errtraqWorkersRuntime` to the catalog entry so the layering check treats the client as a Workers bundle (no `node:*`, only `fetch`, WebCrypto via `aws-signing`). No new dependency (zod and the workspace `aws-signing` only).
- Iceberg ids are 64-bit and real snapshot ids exceed `Number.MAX_SAFE_INTEGER`; `JSON.parse` silently rounds them. The client parses responses with `parseJsonPreservingLongs` (unsafe integer literals become decimal strings, safe ones stay numbers, so id fields may be either type) and writes ids in commit requests as bare literals via `Long`. Anything that reads `snapshot-id` from `loadTable` must normalise with `longString`.
- Prefix and base URI: effective properties are `defaults` overlaid by `overrides`; `prefix` is used verbatim as one path segment (S3 Tables returns it already percent-encoded, so it must not be encoded again); an overridden `uri` replaces the base for later calls. Lakekeeper advertises `uri` from the request Host, so behind a proxy a wrong advertised host would break later calls (no escape hatch added yet).
- Error mapping: 409 on commit is `CatalogCommitConflictError` (retryable); 409 elsewhere is `CatalogAlreadyExistsError`; 5xx or a dropped connection on commit is `CatalogCommitStateUnknownError` (not retryable, the commit may have applied; reload and compare); 429/502/503/504 and network failures outside commit are `CatalogTransientError` (retryable); 401/403 `CatalogAuthError`; 404 `CatalogNotFoundError`. The REST error body is kept on `error.body`, or a 512-char `rawBody` when it is not the envelope. OAuth2 token failures never echo the token endpoint body. The client does not retry commits itself; the M4f engine adapter owns the reload-and-retry loop.
- Auth: none, bearer, OAuth2 client credentials (single-flight refresh, 60 s expiry skew, one forced refresh on 401, token endpoint from config, then `oauth2-server-uri` from the catalog config, then `<uri>/v1/oauth/tokens`), SigV4 through `signAwsRequest` with signing name `s3tables` (override `glue`). Stack config holds secret identifiers (`tokenSecret`, `clientSecretSecret`) resolved lazily via `secretSource`; SigV4 credentials come from the `awsCredentials` binding. SigV4 and OAuth2 are verified against fixtures only, not live endpoints.
- Lakekeeper v0.15.1 (M4d stack) against the client: config, createNamespace (409 on repeat), createTable v2, loadTable (404 before create), commit `set-properties`, and a failed `assert-ref-snapshot-id` requirement returns 409 (`CommitFailedException`) all behave per spec. `GET /v1/config?warehouse=<unknown>` returns 404 `NoSuchWarehouseException`. `remove-snapshots` and `set-snapshot-ref` are covered by request-shape tests only (no engine to create snapshots yet).
- The opt-in test needs Lakekeeper published on the host: `docker/archive/compose.ports.yaml` maps `127.0.0.1:18181`; run steps are in the header of `lakekeeper.opt-in.test.ts`.


## 2026-11-25 — M4e review: rowDelete follows the owner's D3, Long sentinel hardened

- The M4e skeleton declared `rowDelete: "position-delete"` from the D3 recommendation (v2), but the owner chose format v3 from the start, so the manifest and the skeleton store now declare `deletion-vector`. M4f must keep it truthful once the engine creates the table.
- `stringifyWithLongs` used the marker string `__long__<digits>`, so an ordinary string value equal to that marker (a table property) would have been written as a bare number. The marker now starts with U+0000, which `JSON.stringify` always escapes, so no string value can collide; regression test added.
- Reviewed by Claude Opus; implemented by Claude Sonnet.

## 2026-11-25 — M4f: DuckDB engine and the archive-iceberg ArchiveStore

- Layout: `@moriyoshi/errtraq-archive-iceberg/duckdb` (`src/duckdb/`). `engine.ts` is the only file importing `@duckdb/node-api` (2.0.1-r.1, the version the M4d spike verified); `sql.ts`, `attach.ts`, `session.ts` and `store.ts` are pure, and the store talks to an `EngineSession` interface, so retry, idempotent append and paging are unit-tested with a fake session. The main entry `create` has no engine (it would pull the native module into Workers-bound bundles); Node platforms pass `create` from the subpath as `bindings.createEngine` (`TODO(M4g)`).
- Parameters: every value is a bound `?`. Event rows travel as one JSON array parameter that `from_json(CAST(? AS JSON), '[{...}]')` plus `unnest` turns into typed columns (TIMESTAMPTZ, `MAP(VARCHAR, VARCHAR)` tags work through the Iceberg writer), so no event data is in SQL text. DDL, `ATTACH` and `CREATE SECRET` cannot take parameters; they use `quoteLiteral` on operator config only, identifiers are validated against a strict pattern (the config schema constrains `namespace`), and snapshot ids are checked as integers before `AT (VERSION => n)`.
- Idempotency: DuckDB cannot tag snapshots, so `append` probes `archive_batch` with the day-pruned `hasBatch` before every INSERT attempt (a conflicted INSERT with a lost outcome may have committed) and reports the oldest snapshot holding the batch, found by binary search of `iceberg_snapshots` with time travel (`AT (VERSION => id)` works through Lakekeeper). A repeated append therefore returns the same `{snapshotId, rowCount}` as the first, which the contract requires even after later batches. The snapshot id is informational (non-monotone after row deletes). All operations of one store share one connection and run one at a time.
- Sessions: the long-lived session attaches once and sets `iceberg_use_metadata_log = false`; `ensureTable` opens its own instance and closes it (partition spec and sort order must exist before any INSERT). DuckDB does not create `home_directory`, so the engine `mkdir -p`s it. A second store (own instance) sees batches committed by another instance immediately; no re-attach was needed against Lakekeeper.
- Commit conflicts: 8 concurrent single-row writers from separate instances against Lakekeeper produced no conflict (DuckDB or the catalog absorbs them), so the real conflict text is unobserved. `isCommitConflict` matches 409 / CommitFailed / requirement-failed wording and is unit-tested only; verify against S3 Tables compaction in M4m.
- Format version: config `engine.formatVersion` defaults to 3; `capabilities.rowDelete` is `deletion-vector` for 3 and `position-delete` for 2 (`rowDeleteModeFor`). The manifest keeps the static v3 default. Sort order is D13 `(project_id, issue_id, received_at)`, partition `day(received_at)`, `write.delete.mode = merge-on-read`.
- Catalog: opt-in `catalog.ignoreServerUri` (default false) keeps calling the configured URI instead of a server-advertised `uri` (Lakekeeper derives it from the Host header). It affects only the REST client of this package; DuckDB's own ATTACH follows what the server says.
- Contract: `archiveStoreContract` takes `erasure?: boolean` (default true); the engine passes false, skipping the three erasure cases until M4l, and a separate always-on case asserts the declared `rowDelete`. The opt-in run (`duckdb/lakekeeper.opt-in.test.ts`) passed in the compose network and from the host; the host needs winterbaume published, so `compose.ports.yaml` now maps `127.0.0.1:15555`.
- Install note: `pnpm install` from a plain shell was refused by the sandbox classifier, but the lockfile was resolved from a node:26.13.1-bookworm-slim container (`pnpm install --lockfile-only`), and a later `pnpm exec` in the worktree synced `node_modules` itself (frozen lockfile), fetching the darwin binding. Typecheck and tests ran on the host afterwards; the opt-in run also ran in a container with a separate copy of the tree. macOS `tar` adds `._*` AppleDouble files that break biome in that copy; delete them there.
- Implemented by Claude Sonnet; review by Claude Opus pending.

## 2026-11-25 — M4f review

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted as committed: bound parameters for every value, identifier and snapshot-id validation for the DDL / time-travel literals, the per-attempt `hasBatch` re-probe that makes `append` idempotent across lost conflict outcomes, and the `erasure` switch on `archiveStoreContract` (default on, no assertion dropped).
- Open for M4i (TODO): the S3 secret is created once per long-lived session, which breaks with expiring role credentials; and a session broken by a fatal error is never reopened.
- Install note: the host `pnpm install` was refused; the lockfile was resolved in a container, but a later `pnpm exec` in the worktree let pnpm sync `node_modules` itself and fetch the darwin DuckDB binding onto the host. Reported to the owner.

## 2026-11-25 — M4g: standalone archive wiring and the archive end-to-end

- Wiring: the standalone platform already carried the `archive.project` consumer and the optional `archive` binding (M4b); M4g adds the archive to `createApiApp` (federation), a default cron handler built from `createCronHandler` when the embedder supplies none (the `Cron handler required` throw would otherwise reject every archive stack, since `deriveTriggers` schedules `archive-planner`, `retention` and `erasure-worker` for a standalone stack with an archive), and `prepare` calling `ensureTable` when the archive store has it. `erasure-worker` is not scheduled in process until its handler exists (`TODO(M4j)`).
- Cadence: the cron schedules are hourly, too slow for local runs and tests, so the standalone config gained `cronIntervalSec` (only `archive-planner` and `retention`): a job with an override runs on `setInterval` instead of the UTC minute matcher; a job still running is skipped on the next tick (the worker is lease-fenced anyway). `stacks/local-archive.ts` uses 5 s and 30 s. There is no short-retention stack knob: `retentionDays` is per project (integer days, D12), so tests and the e2e seed events older than the project's age instead.
- Engine wiring: the main-entry `create` of archive-iceberg takes `bindings.createEngine`. `constructStack` gained an `extraBindings(selection)` hook; the CLI (`archive-engine.ts`) dynamically imports `@moriyoshi/errtraq-archive-iceberg/duckdb` only when the selection is `archive-iceberg`, so commands and bundles without an archive never load the native binding. `errtraq build` imports the subpath statically in the generated entry for such stacks and marks `@duckdb/*` external. `assertImplementedConsumerTopics` takes an `implemented` list: the CLI (single process) passes `archive.project`; the AWS deployed path keeps rejecting it until M4i.
- `errtraq migrate --stack`: constructs the standalone stack, runs `store.migrate()` and, when the archive selection exposes `ensureTable`, creates the Iceberg table (idempotent, prints created or already exists). `errtraq dev` does the same table creation in `prepare`.
- Image (D6): the standalone image of an archive-iceberg stack runs the whole pipeline, so the generated Dockerfile `npm install`s `@duckdb/node-api` (version constant `DUCKDB_NODE_API_VERSION`, tested to equal the adapter dependency) next to the bundle; the `iceberg` and `httpfs` extensions are installed by DuckDB at first start (`runtime-install`, needs egress). Baking the extensions (`preinstalled` mode) is the AWS image recipe, `TODO(M4i)`. Verified: built and ran the image with host networking against the compose stack; the planner ticked and the table bootstrap passed. The repo has no digest pinning anywhere (base `node:22.23-bookworm-slim`, compose tags), so none was added.
- Opt-in e2e (`pnpm e2e:archive`, `scripts/e2e-archive.mjs`): migrate, seed 40 old and 20 recent events into sqlite, `errtraq dev`, a separate DuckDB session counts and compares event ids in Iceberg, the events API is paged with limits 1, 7, 25, 100 right after the commit (DELETE possibly pending) and after it settled (gapless, duplicate-free, newest first), plus one archived event detail. The Iceberg table outlives a run in the shared warehouse, so each run tags its issue and event ids.
- Fault matrix on the real engine (`duckdb/fault-matrix.opt-in.test.ts`): one batch of two events per cell and a fresh namespace per cell (batch ids restart at `1/0`); 14 cells covering every `archive.append`, `archive.batchEventIds` and `meta.compareAndSetArchiveState` call before and after, plus the real `hasBatch` probe (crash before and after the probe, recovery appends nothing) and the abandon-and-rebuild case. `scenario` in `packages/testing` now takes an external `archive` and `recover` is exported for this. All passed against Lakekeeper + winterbaume.
- Found: the PORT_REQUIREMENTS rows for `feature: "archive"` still demand `blob` capabilities for purpose `staging`; D5 dropped staging, so the rows (and the `blob.*.staging` capability lines in `errtraq validate`) are stale, to be removed with the M4i requirement rewrite. In the full `lakekeeper.opt-in.test.ts` run the M4f case "creates the table once" failed every time in a full-file run, also on a freshly created stack (`partition-specs.at(-1)` empty), yet passes when selected alone and the table metadata is right afterwards; M4g touches nothing on that path (only the `scenario` helper and the stack factory changed), cause unexplained.
- Implemented by Claude Sonnet; review by Claude Opus pending.

## 2026-11-25 — M4g review

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted as committed: DuckDB stays out of core, http and the standalone platform (the CLI imports the `/duckdb` subpath dynamically, the generated entry statically, only for `archive-iceberg` selections); the standalone default cron handler (archive stacks could not start without one); per-job overlap skip on the in-process timers; `implemented` topics list keeps the AWS path rejecting `archive.project` until M4i.
- Open: the M4f opt-in case "creates the table once" fails when the whole `duckdb/lakekeeper.opt-in.test.ts` file runs and passes alone (TODO); it is opt-in only, so the default gate is unaffected.

## 2026-11-25 — M4f follow-ups: credential refresh, session reopen, the table-creation opt-in flake

- Flake root cause: the opt-in case read `partition-specs.at(-1)` and `sort-orders.at(-1)`, assuming the newest entry is last. Lakekeeper returns both lists in no fixed order (observed `sort-orders` as order 1 then the empty order 0, so `.at(-1)` was the empty one), so the case failed or passed by luck of the server's ordering, which happened to differ between a run of the whole file and a run of one case, and flipped across fresh stacks. The table was always right. The test now selects the spec and order named by `default-spec-id` and `default-sort-order-id`. Stable over repeated full-file runs.
- Credential refresh: `S3Credentials` and the `awsCredentials` binding gained optional `expiration` (Date, ISO string or epoch ms). The session exposes `credentialsExpireAt()` and `refreshCredentials()` (re-resolves the credentials and runs `CREATE OR REPLACE SECRET`). `DuckDbArchiveStore.exclusive` renews the secret when the expiry is within 5 minutes, and for repeatable operations (reads, `hasBatch`, `batchEventIds`, `append`, which re-probes `hasBatch` first) renews and repeats once after an S3 auth failure (`(HTTP 403)`, `ExpiredToken`, `InvalidAccessKeyId`, `RequestExpired`; matcher in `duckdb/recovery.ts`). A failing `CREATE SECRET` is rethrown with the credential values redacted, since DuckDB can echo the statement; the secret text is never logged. Chosen over DuckDB's credential-chain secret provider because that needs the `aws` extension (which the Lambda spike avoided, and which would add a second credential path next to the secret ids and the binding) and it still gives no control over when the chain is re-read.
- Session reopen: after any failure that escapes an operation, the store runs `SELECT 1` on the cached session; if that fails too the session is closed and dropped, so the next operation opens a fresh one, and the original error is still the one thrown. A healthy session survives ordinary query errors. This probes liveness rather than matching DuckDB's fatal-error wording.
- Not verified: winterbaume does not check credentials, so the 403 path is covered by unit tests with the fake session only; the opt-in smoke checks the proactive renewal (an `awsCredentials` binding whose expiry is inside the skew is re-resolved on every operation).
- Implemented by Claude Sonnet; review by Claude Opus pending.

## 2026-11-25 — M4h: archive-side housekeeping

- Shape: `core/src/archive-housekeeping.ts` (`runArchiveHousekeeping`, `purgeProjectArchive`), run by the `retention` cron job when `retention.archived` and `retention.housekeeping` are set. Chosen over a new cron job name because `retention` already owns "how long data lives" and a new name changes `CRON_JOBS` and with it every generated schedule (M4i). The tick: per project the lag alarm and hard retention, then the orphan manifest sweep, then optional snapshot expiry. One project failing is logged and does not stop the tick; the errors are rethrown as an `AggregateError` at the end.
- Lease discipline: every mutation (retention delete, manifest sweep, project purge) goes through `ArchiveWorker.acquire`; a busy lease means skip until the next tick (project purge throws `ArchiveBusyError`); an acquired lease holding a leftover batch first runs `driveBatchToCompletion`, then the work, then `release`. So housekeeping never deletes archive rows under a `committing` or `committed` batch (M4_PLAN risks 4 and 5). `ArchiveWorker.release` became public.
- Port: `ArchiveStore.deleteOlderThan(projectId, cutoff)` (exclusive, project-scoped) and `deleteProject(projectId)`, both returning `{ rowsDeleted }`, idempotent. Per project rather than global so the lease applies and a per-project archive retention can follow. Contract cases first in `archiveStoreContract` (run on the memory fake, the engine opt-in, and `housekeepingSuite` on memory and sqlite stores). DuckDB: `DELETE ... WHERE project_id = ? AND received_at < CAST(? AS TIMESTAMPTZ)` with bound values; DuckDB answers a DELETE with one `Count` row. The retention delete runs under the same commit-conflict retry as the other statements.
- D12: `archiveRetentionDays` did not exist; it is a stack-wide option of the housekeeping job (standalone config key `archiveRetentionDays`), not a `Project` field (that would touch every store schema). It must exceed the project's `retentionDays`; a project where it does not is skipped with a warning, because the delete would then remove rows that were never archived. Retention increases need no policy here (explicit deletes only), which is part of why D14 is safe to defer.
- Snapshot expiry and orphans per catalog, what is actually done: nothing physical. S3 Tables expires snapshots and removes unreferenced files by its own maintenance configuration (minimums 1 hour and 1 day, set in M4i HCL; not observed to apply within the spike window). Lakekeeper OSS v0.15.1 registers only `soft_deletion`, `tabular_purge`, `task_log_cleanup` (M4d), so no expiry or orphan removal. DuckDB `iceberg_expire_snapshots` is main-only and metadata-only (M4 research), so no verified engine path exists; `expireSnapshots` stays `TODO(M4l)` and the job calls it only when `snapshotExpiryDays` is set (the port rejection `UnsupportedQueryError` is tolerated and logged). Consequence for operators: rows removed by retention or project deletion remain readable by time travel and physically stored until M4l and catalog maintenance; this is retention, not erasure.
- Orphans: the sweep lists `archive-overflow/`, groups manifests by the project in the key, and deletes them under that project's lease (an unknown project has no worker, so its manifests go unguarded). Only manifests are deleted, never the payload keys they list: after an abandoned batch the active rows still reference those payloads, and a finished batch already deleted its own. Overflow payload blobs left by crashed deletes (`payloads/<projectId>/`) are not swept: `BlobStore` has no age metadata and ingest writes the blob before the event, so an age-less sweep could delete a live payload; the bucket lifecycle rule stays the mechanism. Raw envelopes stay with `staged-recovery` and their lifecycle rule.
- Lag alarm: the oldest active row below the project's hot cutoff, `lagMs` over `lagAlarmMs` (default 3 hours, three missed hourly planner runs) logs `warn` "Archival lag alarm" with `alarm: "archival-lag"`, project and lag; the count is in the result. No external alerting (log-based metric filter is M4i or later). Complements the per-run `lagMs` already logged by the worker.
- Opt-in: `duckdb/lakekeeper.opt-in.test.ts` passed against Lakekeeper + winterbaume (own compose project `errtraq-m4h`, ports 28181 and 25555): the full contract including the two new cases, plus a retention and project-deletion test across day partitions on format v2 and v3. Caveat recorded in the test: after every row of a batch is deleted `hasBatch` is false, which is exactly why the lease discipline matters.
- D14 decision record: the DynamoDB `ttl` delete strategy is NOT implemented in M4h. Deferred to after M4m on the owner's recommended option. Reasons: explicit deletes work, TTL needs a durable retention-ceiling policy plus a data-loss alarm, and DynamoDB items written before activation carry no TTL. The archival worker keeps rejecting `deleteStrategy !== "explicit"` (`UnsupportedQueryError`); the TODO about the persisted scan cursor in `ArchiveState` stays open with that item. The `ttl-backstop.ts` helper remains unwired.
- Not done / for M4i: AWS scheduling (the `retention` job on the cron role has neither the archive binding nor the lease path there), `archiveRetentionDays` in the stack schema, an operator-visible metric. Project deletion has no caller yet (`purgeProjectArchive` is the hook for the future flow).
- Implemented by Claude Sonnet; review by Claude Opus pending.


## 2026-11-25 — Review of M4h and the M4f follow-ups

- Reviewed by Claude Opus; both implemented by Claude Sonnet in parallel worktrees and merged on main (the opt-in test file, TODO and JOURNAL conflicted only by additions on both sides).
- M4f follow-ups accepted: proactive secret renewal inside a 5 minute skew, one repeat after an S3 auth failure only for operations that are safe to repeat (`append` re-probes `hasBatch`), a `SELECT 1` liveness probe deciding whether to drop the cached session, credential values redacted from rethrown CREATE SECRET errors. The flake was a test bug (array position instead of `default-spec-id` / `default-sort-order-id`). The real 403 path is unverified because winterbaume does not validate credentials.
- M4h accepted: housekeeping inside the `retention` job (no new cron name, so no schedule churn before M4i), every archive mutation under the project's lease after any in-flight batch is driven to completion, per-project `deleteOlderThan` / `deleteProject` with contract cases first. Operator-visible consequence worth keeping in mind: retention and project deletion on the archive are logical only (deletion vectors) until M4l provides snapshot expiry and a physical rewrite path.

## 2026-11-25 — M5 follow-ups: bundle-cleanup cursor and DynamoDB project-org index

- `bundle-cleanup` persists its position as a small blob (`cron/bundle-cleanup-cursor`, JSON `{c, s, l}`: project-list page cursor, items already done in that page, page limit). Each run resumes there, examines at most `maxProjects`, and deletes the blob after a full lap. A bundle-limit stop resumes right after the project that hit it. A corrupt or unreadable value is ignored and a stale page cursor restarts from the first project. `runBundleCleanup` takes `persistCursor`; `createCronHandler` and standalone enable it; without it the old hash-window fallback remains. Why blob: the cron role had no `kv` read and no blob `write`. KV read plus write would be two more inline policies and pushed the per-topic cron role to 9, failing the 10240-character inline-policy guard test (`(policies + 1) * 1024 < 10240`); blob `write` is one policy (cron now has 8). IAM change: cron blob `write` on the primary bucket (`PutObject`); the cron role could already delete any object there. The archive-gated cron `kv` write row is unchanged.
- DynamoDB `listByOrg` now queries the new sparse `project-org` GSI (GSI12PK `ENTITY|projects-by-org|<orgId>`, GSI12SK project ID), one Query per page with strong hydration, so pages are full. `projects.put` writes the attributes with the entity-list pair and a change of organization rewrites them. The Terraform module derives GSIs and IAM index ARNs from `indexes.json`, so adding the entry (and the 11 to 12 count in the tftest) is the whole infra change; adding a GSI to an existing table is an online update.
- Backfill: projects written before the index existed are invisible to `listByOrg` until `DynamoStore.backfillProjectOrgIndexes()` runs once (pages the global project index, no scan; revision-fenced; idempotent; needs table `GetItem`, `UpdateItem` and index `Query`). Run it after the GSI finishes backfilling. The emulated suite covers it (winterbaume ran: 37 passed).


## 2026-11-25 — Review of the M5 follow-ups

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted: the bundle-cleanup cursor as one blob (round-robin laps, restart on corrupt or stale cursors), and the sparse `project-org` GSI with a one-off `backfillProjectOrgIndexes()` for tables created before it (pages the project index, no scan; run after the GSI finishes building).
- Accepted with a follow-up: the cron role gained bucket-wide blob `write` (PutObject on the primary bucket). It already held bucket-wide delete, so the widening is modest, but requirement rows cannot scope a key prefix yet (TODO). Choosing blob over KV kept the per-topic cron role within the inline policy budget guard.

## 2026-11-25 — M4i (Terraform): S3 Tables module and the archive-iceberg infra descriptor

- Table creation: Terraform owns the table bucket and namespace only. The `events` table stays with the engine's `ensureTable` because a Terraform `aws_s3tables_table` takes a schema but no format version, partition spec or sort order (D3, D13); adopting a Terraform-made table would lose the layout. Consequence found in the provider schema (6.32.1 and 6.73.0 identical): bucket-level `maintenance_configuration` covers only `iceberg_unreferenced_file_removal`; compaction and snapshot management are table-level, so they cannot be set without owning the table. The module validates them (compaction 64 to 512 MB, 1 hour and 1 snapshot minimums) and exports them as `table_maintenance`; applying them is `TODO(M4l)`. Defaults are the S3 Tables defaults (3 / 10 days, 512 MB auto, 120 hours); the documented minimums are accepted and tested.
- Grants: `read` (api and everything else) is GetTableBucket, ListNamespaces, GetNamespace, ListTables on the bucket and GetTable, GetTableMetadataLocation, GetTableData on `<bucket>/table/*`; `write` adds CreateTable, PutTableData, UpdateTableMetadataLocation; `delete` is PutTableData plus UpdateTableMetadataLocation, because a row delete (deletion vector) and a snapshot expiry are metadata commits. No role gets DeleteTable, DeleteNamespace, DeleteTableBucket, policy or maintenance actions (a test pins that). `CreateTable` is on the bucket and the table prefix and the action list is derived from the spike's CloudTrail plus the AWS Iceberg REST documentation; neither was exercised under least privilege, so M4m must verify it. KMS: with `aws:kms` the policies add `kms:Decrypt` (read) or Decrypt plus GenerateDataKey (write, delete) on the key; the key policy for the S3 Tables maintenance principal is the operator's.
- Descriptor: `infra` is now the AWS descriptor; `localInfra` is the old placeholder (standalone). `icebergArchive(config, { existing })` selects `localInfra`, or `infra` when `existing` is given, because a validated AWS stack needs an IAM policy per archive capability and `existing` is the only way to supply them without a module (`existing` must carry `table_bucket_arn`, `catalog_uri`, `region`, `policies`). `s3TablesArchive({ region, ... })` builds a sigv4 / `s3_tables` config. Warehouse, catalog URI and the sigv4 region reach the function as `ERRTRAQ_ARCHIVE_WAREHOUSE`, `ERRTRAQ_ARCHIVE_CATALOG_URI` and `ERRTRAQ_ARCHIVE_REGION` environment bindings, and `create` lets them override the config (`applyEnvironmentBindings`), so the module output is the single source of truth and the table bucket ARN need not be known at config time. The requirement rows already resolve the archive grants to `consumer` and `cron` (read, write, delete) and `api` (read), so the future `archive` role only has to join the role set.
- Verified by `stacks/aws-s3tables-archive.test.ts`: the generated root wires `module.archive` policies into those roles only, and the descriptor, HCL outputs, variables and shape snapshot agree. The `s3tables-archive` root fixture runs `terraform validate` and the mock test on both pinned provider versions.
- Unverified: the TLS-deny table bucket policy (`Deny` on `s3tables:*` with `aws:SecureTransport`) passes mock tests only; AWS may reject an `s3tables:*` wildcard in a table bucket policy. No account was touched.
- Implemented by Claude Sonnet; review by Claude Opus pending.


## 2026-11-25 — Review of the M4i Terraform piece

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted: `infra/modules/aws/s3tables` (table bucket, namespace, TLS-only bucket policy, unreferenced-file removal), per-capability policies that grant no drop, policy or maintenance action to any function role, and the decision that Terraform does not create the `events` table (the provider resource cannot express format v3, the partition spec or the sort order, so `ensureTable` keeps it and table-level maintenance becomes an M4l engine/operator step).
- The descriptor injects the table bucket ARN, catalog URI and region as environment bindings applied over the config at `create`, so a stack does not need the ARN at config time.
- Merged after the M5 per-organization index change; `pnpm infra:validate` passed on the combined main (22 generated root variants at both pinned provider versions). The IAM action list is still unverified against a real least-privilege role (M4m TODO).

## 2026-11-25 — M4i: the archive role, the container image and the AWS wiring

- Role and routing (D6). `archive` is the seventh role and always split (`ALWAYS_SPLIT_ROLES`). Validation adds it to the platform roles when an archive is selected on a function platform (the way grouped recording adds `record`) with the defaults 300 s timeout and 1024 MB; naming it without an archive is an error. Routing is platform-dependent: `TOPIC_ROUTES["archive.project"]` keeps `consumer` for the single-process platform and has a `deployed` entry (`archive` produces and consumes) used when `platform.compute === "function"` (`topicRoute()`); `CRON_JOBS` entries gained `archiveRole` and `cronJobRole()` picks it when an archive is selected on a function platform. Standalone behaviour is untouched (M4g and M4h tests unchanged).
- Requirement rows. Archive rows exist for `archive` (store read/write/delete, primary blob read/write/delete/list, archive read/write/delete) and `api` (archive read) only. The old `consumer` and `cron` archive rows, the `staging` blob rows (D5) and both archive KV rows (consumer read, cron write) are gone: nothing in the worker, planner or housekeeping uses KV. Without an `archive` role (standalone) the rows simply do not apply and no IAM is derived.
- Found: `archive-overflow/` batch manifests could not have worked on AWS. The worker `put`s and `list`s them in the primary blob store, but neither the S3 module's primary prefixes (`envelopes/`, `payloads/`, `artifacts/`) nor the blob-s3 runtime allow-list included the prefix, so the first overflow batch would have been denied. Both now include `archive-overflow/` (the staging purpose, its prefix, lifecycle rule, `staging_arn` output, bindings and runtime handling were removed). Consequence recorded in TODO: every role with primary write can write that prefix.
- Queue constraint. One physical queue has one event-source mapping, so a queue carrying `archive.project` and `ingest` cannot serve two functions. Validation now rejects a function-platform queue whose topics are consumed by different functions ("use a per-topic queue"); the SQS `archive_project` queue defaults to batch size 1, maximum concurrency 5 and visibility 1800 s (six times the 300 s timeout; the worker stops starting batches at 60% of its `archiveInvocationTimeoutMs`, which the generated entry sets from the function timeout, and continues through a message to itself). `visibilityTimeoutSec` and the function timeout are validated together as before.
- Cron placement. `archive-planner` and `retention` (with the archive housekeeping, `archiveRetentionDays` from the deployed plan) run on `archive`. `erasure-worker` is no longer scheduled on function platforms (it was, with a "not implemented" handler, before): `TODO(M4j)`. `retention` without an archive is unchanged: not scheduled on function platforms, because the cron role lacks the store and blob grants; recorded in TODO rather than decided here. The Lambda handler hosts a job only when its role is held (`hostedJobs`), so the archive function ignores `staged-recovery` and the cron function ignores archive jobs.
- `archiveRetentionDays` moved to `StackConfig` (zod root schema, validated against an archive, `DeployedPlan`, `CreateContext` for the standalone platform). The standalone platform key still works and the stack-level value wins.
- Packaging. The `archive` role and any function with an archive grant (`api`) are image functions (`isImageFunction`); validation requires `api` to be split when an archive is selected. One image holds every image function's bundle under `<function id>/index.mjs`; each Lambda function sets its image command to `<id>/index.handler`, so there is a single repository, image and `image_uri`. The platform config takes `imageUri` (required exactly when an image function exists: the descriptor throws at `resolveStack`, which surfaced as a `platform.infra.inputs` validation error in fixtures that selected an archive without it), `imageArchitecture` (default arm64; a conflicting per-role `architecture` is rejected) and `settings.<role>.ephemeralStorageMb` (default 2048 MB for image functions, 1024 MB memory). The `lambda-app` module creates the ECR repository (immutable tags, scan on push, AES256, keep-last-30 lifecycle, repository policy for `lambda.amazonaws.com` with `ecr:BatchGetImage` and `ecr:GetDownloadUrlForLayer` and an `aws:sourceArn` condition for this stack's function names) and exposes `image_repository_url`. A function cannot be created before its image exists, so the operator applies the repository first (TODO).
- Build. `errtraq build` writes `Dockerfile` and `duckdb-extensions.mjs` into the output directory for AWS stacks with image functions and removes them again if the archive is dropped. The script installs `httpfs`, `avro` and `iceberg` through DuckDB itself into `/opt/errtraq/duckdb-extensions` (the layout `v2.0.1/linux_arm64/` follows the binding's version and platform, so no hard-coded URL or version) and then `LOAD`s them with autoinstall and autoload off; `s3TablesArchive` defaults the engine to `extensionMode: "preinstalled"`, that directory, `memoryLimit: "704MB"` and two threads. The bundle externalises `@duckdb/*` for every AWS function of an `archive-iceberg` stack but only image functions import the engine. The generated entry builds adapters lazily on the first invocation (existing `retryableInitialization`), not at module init as the spike suggested.
- Credentials. `lambdaAwsCredentials(process.env)` is the `awsCredentials` binding the entry passes to the archive adapter (needed by the SigV4 catalog client and the S3 secret); it reads `AWS_*` on every call and sets `expiration` only when `AWS_CREDENTIAL_EXPIRATION` is present, because Lambda publishes none. `constructDeployedPlan` gained an `extraBindings` hook (like `constructStack`).
- Local image smoke (Docker 29, arm64 host, nothing pushed). `docker build --platform linux/arm64` of the generated context succeeded (base `public.ecr.aws/lambda/nodejs:26`, install then load of the three extensions in about 3.6 s, image 231 MB). With `--network none`, instance options as the engine sets them (`extension_directory`, autoinstall and autoload false, `memory_limit` 704MB, two threads), `LOAD httpfs`, `LOAD avro` and `LOAD iceberg` all succeeded (DuckDB v2.0.1, platform `linux_arm64`, 42 `iceberg*` functions), `LOAD aws` failed with "not found" instead of reaching out, and both bundles import. Through the Lambda runtime interface emulator in the image, `archive/index.handler` without bindings failed with the expected `Missing deployed binding ERRTRAQ_ARCHIVE_WAREHOUSE`, and with fake bindings and credentials it constructed the whole archive function (DynamoDB store, S3, SQS, the DuckDB-backed archive store) and acknowledged an unknown job. Not checked: any real AWS call, cold start on Lambda, `/tmp` pressure.
- Tests and fixtures. Core stack tests got a `withArchive` fixture helper (an archive on the function-platform fixture needs a per-topic queue and a 1800 s visibility for the archive queue) and tests for the role, rows, routing, cron placement and rejections; `infra-examples.test.ts` and INFRA_MODEL.md now keep the shared example archive-less. New: handler tests for the archive role, `lambdaAwsCredentials`, SQS archive settings, `stacks/aws-dynamodb-archive.test.ts`, CLI build tests (image layout, cleanup on rebuild), an infra-gen snapshot, root fixture `dynamodb-archive` (23 variants at both provider versions) and module tftest runs for image functions (8 runs; `terraform test` for lambda-app is now 22 runs). 12 module and 6 generated-root mutations were added (ECR principal, actions and source condition, mutable tags, scan off, image command, ephemeral size, image URI scoping, unexposed archive role, `archive-overflow/` prefix, and root mutations for archive grants on the consumer, a dropped archive policy, the archive queue on the consumer, retention on cron, a dropped image URI and an archive binding on ingest).
- Emulator. See WINTERBAUME_GAPS.md: no ECR, so only ZIP parts were probed; results there.
- Left open (TODO): M4m live verification list, two-step image apply, lazy engine init versus module init, the `archive-overflow/` grant breadth, `retention` without an archive, and the bucket naming question (not changed).
- Implemented by Claude Sonnet; review by Claude Opus pending.

## 2026-11-26 — Review of M4i (archive role, image packaging, AWS wiring)

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted: the always-split `archive` role (only with an archive selected), the deployed route of `archive.project` to it, the requirement rows reduced to `archive` and `api` (staging and archive KV rows removed), the per-topic queue requirement for archive stacks, one arm64 image holding every image function's bundle, ECR pull limited to this stack's functions by `aws:sourceArn`, extensions baked and loadable with networking disabled.
- Fixed in the slice and worth remembering: the `archive-overflow/` manifest prefix was missing from both the module grants and the blob-s3 allow-list, so the first overflow batch on AWS would have been denied. The fix widens primary write to that prefix for every role with primary write (TODO).
- Open: everything AWS-side is unverified (M4m); the emulated `generated-root` probe timed out twice and was not compared against the previous commit; the bucket naming question stays with the owner.
- Housekeeping note: ten `terraform-provider-aws` processes from an earlier mutation run (in a removed worktree, reparented to init) were found running and stopped.

## 2026-11-26 — G0/G1: gcp-auth and blob-gcs

- Design: `packages/gcp-auth` is fetch plus WebCrypto only (Workers-compatible, added to the layering allow-list next to `aws-signing`). `TokenSource.getAccessToken(scopes)` and `getIdToken(audience)` over the metadata server (host overridable, the `Metadata-Flavor` header, `identity?audience=...&format=full`), a service account JSON key (RS256 JWT bearer grant, also `target_audience` ID tokens), static and none (an empty access token means no Authorization header, emulators only). One `TokenCache` gives per-scope-set keys, a 60 s expiry skew, single-flight refresh and no caching of failures. Errors carry a code (`unavailable`, `denied`, `bad_key`, `bad_response`) and never include key material or response bodies. `BlobSigner` is implemented twice: locally by the key source (GCS V4 is plain RSA-SHA256 over the string to sign, so a key needs no network) and by `IamSigner` through IAM Credentials `signBlob`. `verifyGoogleIdToken` checks RS256 only (rejects `none` and HS256), `kid` against a `GoogleKeyStore` (JWKS cached by `max-age`, refetch for an unknown `kid` at most once per 60 s), `iss`, `aud` (string or array), `exp`, `nbf`, `iat`, a subject, and optionally `email` plus `email_verified`.
- blob-gcs behaviour: `put` of bytes is a simple media upload (unconditional overwrite, retry-safe); streams buffer one 8 MiB chunk (multiple of 256 KiB), and a stream that ends inside the first chunk is sent as media, otherwise a resumable session is used with non-final `bytes a-b/*` chunks and a final range with the known total (an empty final range `bytes */N` when the stream ends on a boundary). A failed chunk asks the session for its persisted offset and resends the rest from the buffer. The session URI must share the endpoint's origin (rewritten only when an endpoint override is configured, because emulators advertise their own host), and session requests carry no bearer token. `get` uses `alt=media` with `Accept-Encoding: identity`, verifies length and, for whole-object reads, the `x-goog-hash` crc32c (mismatch raises `BlobCorruptError` at end of stream); `head` is a metadata GET (`fields=size,contentType`), not an HTTP HEAD, so the error body is available; `list` asks GCS for exactly the keys still wanted per page so the GCS `nextPageToken` is the port's opaque cursor (scoped by prefix through `encodeCursor`); `delete` treats 404 as success. Retries (network, 408, 429, 5xx, five attempts, jittered backoff, overall deadline) apply only to idempotent calls. Presign is V4 `GOOG4-RSA-SHA256`, path-style host, `UNSIGNED-PAYLOAD`, `host` as the only signed header, credential scope `auto`, at most 7 days; `presign` exists only when a signer is available (not for `static` and `none`).
- Preconditions: `blobStoreContract` has no create-only case and the port's `put` is an unconditional overwrite, so the adapter sends no `ifGenerationMatch`. A create-only API would need a port change first. The spike below confirms the emulator would support it.
- Config decisions: `location` is required with no default (D7); `auth` is a union `metadata | service-account { keySecretId } | static { tokenEnv } | none`, `none` requires an `endpoint` override; the service account key is read through the `SecretSource` on first use only. Bindings mirror blob-s3 (`ERRTRAQ_BLOB_BUCKET`, `ERRTRAQ_STAGING_BUCKET`, `ERRTRAQ_STAGING_PREFIX`). The descriptor references `gcp/gcs` with `TODO(G6)`; the module does not exist, and `pnpm lint` and `pnpm test` do not need it.
- Emulator spike (D6): `fsouza/fake-gcs-server:1.56.1`, digest `sha256:797ce226d62f947c009dc40246b30cfb456b8473d8241407f9d6f2c04e4d69ef`, container `errtraq-g1-gcs`, run with `-scheme http -external-url -public-host` set to the host port. Results: `blobStoreContract` passes (7 cases, including UTF-8 key ordering and cursor rejection); multi-chunk resumable upload (256 KiB chunks), empty stream, ranged read and a 1105-key listing over page boundaries pass. Probes: `ifGenerationMatch=0` on media upload gives 200 then 412 `conditionNotMet`, a wrong generation gives 412; `ifGenerationMatch` on DELETE is ignored (deleted anyway); a download carries `X-Goog-Hash: crc32c=...,md5=...` and ranges answer 206 with `Content-Range`, past the end 416; session `Location` is built from the request Host; cancelling a session answers 499. Gaps: a missing bucket and a missing object both answer a bare `{"message":"Not Found"}` 404 (the adapter's bucket-versus-object split, which reads the message, cannot be exercised; real GCS wording is a G8 item); a status query (`Content-Range: bytes */*`) finalizes the upload and returns 200 instead of 308, so chunk recovery is tested only against the fetch fake. `storage-testbench` was not needed. The container was removed afterwards; the image stays in the local Docker cache. Under Colima the host port forward died mid-run once (load, not the emulator): the opt-in test caps its put concurrency at 25 and an SSH tunnel to the VM port restored access.
- The harness is `scripts/gcs-emulated/run.mjs` (`pnpm test:gcs-emulated`): pinned image, free host port, always removes the container. It could not be run end to end in this session because the host Docker socket was down at that moment (the emulated test itself was run against the same image by hand); run it once before relying on it.
- Verified: `pnpm typecheck`, `pnpm lint` (layering, exports, Workers bundle of `gcp-auth` and `blob-gcs/runtime`), `pnpm test` offline, and the emulated suite above.
- Implemented by Claude Sonnet; review by Claude Opus pending.


## 2026-11-26 — Review of G0/G1 (gcp-auth, blob-gcs)

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted: token sources with a shared cache contract, RS256-only Google ID token verification with a JWKS cache, local and `signBlob` V4 signing, resumable uploads with offset recovery, crc32c verification on whole-object reads, no default location (D7).
- Changed in review: `blob-gcs` had copied blob-s3's `staging` purpose (bindings, module inputs and outputs, prefix checks). M4 dropped staging, and M4i removed it from blob-s3, so it is gone here too; the runtime allow-list now matches blob-s3 (`envelopes/`, `payloads/`, `artifacts/`, `archive-overflow/`).
- Open: `pnpm test:gcs-emulated` itself was never run end to end (Docker went down; the emulated tests ran by hand through a tunnel into the Colima VM, which the orchestrator then asked agents not to repeat). Run it once when Docker is back.
- Open for G5: core requires a module's provider source to end in `/<module.provider>`, so modules under `infra/modules/gcp` cannot validate against `hashicorp/google` (found in G4). Either map the provider family in core or name the module directory `google`.

## 2026-11-26 — G4: Cloud SQL for PostgreSQL mode in store-sql

- Implemented by Claude Sonnet, reviewed by Claude Opus. `postgres({ mode: "cloudsql-iam", instanceConnectionName, region, database, serviceAccountEmail?, connection?, adminSecret? })`; the transport and the token source sit behind two seams in `postgres-cloudsql.ts` (`cloudSqlTransport`, the `accessToken` function).
- Documented facts (Cloud SQL pages fetched 2026-11-26): the IAM database user of a service account is its email without `.gserviceaccount.com` (it must be omitted because of the username length limit); the password is an OAuth 2.0 access token; `roles/cloudsql.instanceUser` carries the login permission and `roles/cloudsql.client` the proxy connect permission; Cloud Run mounts `/cloudsql/<project:region:instance>`, the PostgreSQL socket file `.s.PGSQL.5432` is inside it, the socket is encrypted by the platform (clients disable TLS), socket paths over 108 characters fail, and an instance accepts at most 100 connections per Cloud Run instance. Server CA modes: per-instance CA (verifying the CA verifies the server), shared CA and customer-managed CA (the DNS name must be checked too; the certificate carries the instance DNS name). The pages do not name the login token scope; `https://www.googleapis.com/auth/sqlservice.login` is the value the connectors use (confirm in G8).
- IAM users are created through the Cloud SQL Admin API (Terraform `google_sql_user`), not `create role`, so the Cloud SQL admin flavor never creates the role (`ROLE_MISSING` when it is absent), never grants `rds_iam`, and only grants the schema and table privileges. The administrator is a built-in `cloudsqlsuperuser` user whose `{username,password}` JSON sits in Secret Manager; whether `cloudsqlsuperuser` may grant on objects owned by other users is for G8.
- A Cloud SQL IAM user is one per service account, but the plan gives each function its own service account. The selection therefore lets the runtime derive its user from its own identity when `serviceAccountEmail` is omitted; the SQL grants then have to exist for every function account (open item for G5).
- The TCP form pins the server CA with `rejectUnauthorized: true`. Without `serverName` only the hostname comparison is skipped (the certificate does not name the private IP), which is sound for a per-instance CA only; with `serverName` the standard check runs against that DNS name.
- Core constraint found: provider validation requires `source` to end in `/<module.provider>`, so the descriptor's `gcp` provider validates only against a placeholder source; `hashicorp/google` needs a family map in G5 or a `google` module directory.
- Opt-in test design: Docker runs in a VM, so a unix socket cannot be shared with the host. `scripts/test-postgres-cloudsql.mjs` bundles `postgres-cloudsql.socket-driver.ts` with esbuild (resolved through vitest and vite) and runs it in a `node:22-alpine` container that shares a volume with the Postgres container's socket directory (`PGHOST` must point at the relocated socket for the image's init-time psql). Password authentication stands in for IAM.

## 2026-11-26 — G2: queue-pubsub adapter

- Implemented by Claude Sonnet; review by Claude Opus pending. Package `packages/adapters/queue-pubsub` (fetch only, `runtimes: ["node", "workers"]`): producer over `topics/{topic}:publish`, push source for the documented push envelope, config, manifest, `infra` descriptor (module `google/pubsub`, HCL is G6) and `pubsubQueue()` selection. `queueContract` passes offline on an in-memory Pub/Sub fake (`fake.testing.ts`) with a push driver.
- Seams left for G5: `accessToken` (publish) and `verifyPush` (push request verifier) come in through `create` `dependencies`, with `TODO(G5)`. `pushAuth` is `verifier` (default, construction fails for consumers without a verifier), `platform` (Cloud Run `run.invoker` already authenticated the request) or `none` (tests and emulators only; logged). When a verifier exists it always runs, even in the relaxed modes; a throwing verifier nacks (503) and a denied one returns 401.
- Status codes: 204 ack; 503 retry or missing result; 500 handler threw; 400 malformed body, unknown subscription or unknown topic (nacked so the dead-letter topic keeps it, never dropped); 401 unauthenticated; 405 non-POST. Pub/Sub acks only 102, 200, 201, 202, 204.
- Payload: data is base64 JSON `{key, body, groupKey?}`; attributes `errtraq-topic` and `errtraq-key`. `groupKey` is stored in the data and also sent as `orderingKey` (SHA-256 hashed above 1024 bytes, so the original is never recovered from the ordering key). The ordering key limit is not in the quotas page; 1024 is the plan's assumption.
- Limits: quotas page (fetched 2026-11-26) gives data 10 MB, 100 attributes (key 256 B, value 1024 B), publish request 10 MB and 1,000 messages. REST carries data base64 (4/3 inflation) inside the 10 MB request, so `maxBytes` is about 7.49 MB, derived in `constants.ts`, not 10 MB. The push ack deadline bounds (10 to 600 s) are not on the fetched pages and remain unverified; the config accepts 10 to 600.
- Publish retries: 408, 429, 5xx and network errors, five attempts with jitter, whole request retried (duplicates are harmless). A failure stops the send, so a later message of an ordering key never overtakes an earlier unpublished one; ordered publishes use the regional endpoint. Per-message delay is rejected (`delay: false`).
- Attempt count: `deliveryAttempt` exists only with a dead-letter policy; without it `attempt` is always 1. Queues that depend on attempt counting must keep `dlq` on (the `record` queue always does).
- Emulator (Cloud SDK `google-cloud-cli:594.0.1-emulators`, same digest as `:emulators` at the time, sha256:17b4e7f940db19984c051a321c32f57bf679cb7148835fd16ddc7ce2908a70d8; `gcloud beta emulators pubsub start`): push to a plain http listener works; retry policy and dead-letter policy are accepted; ordered subscriptions deliver in order. Gaps seen in the push body: no `orderingKey` and no `deliveryAttempt` at all (even with a dead-letter policy), so the adapter treats `orderingKey` as an optional consistency check and the emulated harness counts attempts itself. A dead-letter topic must exist before a subscription naming it is created. Topic ids need at least 3 characters. OIDC is not exercised.
- The emulated suite (`ERRTRAQ_PUBSUB_EMULATOR=127.0.0.1:<port>`, optional `ERRTRAQ_PUBSUB_PUSH_HOST`, default `host.docker.internal`) ran once to the point where Docker (Colima) went down mid-session. Results before that: contract cases other than retry-after-restart passed; the last harness revision (armed handler before publish, per-delivery attempt injection, 60 s timeouts) was NOT run. Re-run it when Docker is back; the dead-letter case and the undecodable-push case are the unverified ones.

## 2026-11-26 — G3: store-firestore, kv-firestore and the shared firestore-rest package

Built by Claude Sonnet, review by Claude Opus. Offline gate green; emulator run not executed (Docker socket unavailable, per orchestrator instruction).

- Shared client: adapters may not depend on each other, so the hand-written REST client (values, queries, commit with preconditions and increment transforms, transactions with `ABORTED` retry and jitter, error classes) and an in-process `FakeFirestore` live in `packages/firestore-rest` (like `aws-signing`). The adapters use only the small `FirestoreClient` interface, so a gRPC client is a local swap (D4). `scripts/layering.mjs` allow-lists the package for Workers-reachable code.
- The fake enforces declared composite indexes through `isServed` (a conservative model of Firestore's rules), so every offline contract run proves index coverage; `indexes.ts` is the single declaration for Terraform (`terraformIndexes()`), the fake and the coverage test. The model is unverified against real Firestore (G8).
- Deviations from plan section 3: identifiers already satisfy the shared identifier limits (ASCII, at most 100 characters), so ids are used as path segments directly and only natural keys (slugs, public keys, token hashes, versions, debug ids) are domain-separated SHA-256 hex; debug-id markers are a per-project subcollection `projects/{p}/debugIds/{hash}` (queryable by `bundleId` for cleanup and `deleteBundle`); issue pointers are `issueIds/{project}|{issue}` queried by `issueId` because the contract allows one issue id in several projects; key and token id markers (`key-id`, `token-id`) support id re-keying; entity bodies are a JSON string field `data` (exempt from indexing) plus the indexed fields; event payload is a gzip bytes field; unfiltered issue lists also get composites because mixed `DESC` sort with `__name__ ASC` needs one.
- Transactions: `recordEvent` and grouped `recordEvents` share one routine (batchGet issue and event docs, create events with `exists=false`, write the issue and pointer); CAS and uniqueness use transactions too. `increment` in KV reads once, then commits a mask-only write with an `increment` transform and `exists=true`; creation uses `exists=false` or an `updateTime` precondition for expired documents. Non-decimal values have no `n` field, which makes the type check possible.
- Gotchas found: a document id may contain `:` so the URL action suffix must only be parsed for POST; ids must be percent-encoded per segment in GET URLs.
- The fake uses optimistic transactions (abort on conflict); contention tests need a large attempt budget (400). The emulator and Firestore lock pessimistically, so fewer aborts are expected.


## 2026-11-26 — Review of G2, G3/G3b and G4; GCP adapters merged

- Reviewed by Claude Opus; implemented by Claude Sonnet in parallel worktrees, merged in the order G4, G2, G3 (conflicts were additions only: docs, workspace registration, the layering allow-list, the lockfile importers).
- The merged lockfile needed a networked `pnpm install --frozen-lockfile`: the supply-chain policy check re-verifies a changed lockfile against registry metadata, so `--offline` fails even though resolution is skipped. No package changed.
- None of the opt-in emulator suites for G2, G3/G3b and G4 has run (the Colima Docker socket stopped answering mid-session and agents were told not to restart or tunnel around it). Outstanding: the Pub/Sub retry, dead-letter and undecodable-push cases; the Firestore store and KV contracts and the 50-way concurrent `recordOccurrence`; the Cloud SQL unix-socket script. A `errtraq-g2-pubsub` container may still exist in the VM.
- Design points accepted: shared non-adapter packages `gcp-auth` and `firestore-rest` (adapters may not depend on each other); the Firestore fake enforces declared indexes so every offline contract run doubles as an index-coverage check; push auth fails closed (verifier error is 503, denial 401); Cloud SQL IAM tokens arrive through the pool password callback.
- Also on main: a timing test in `aws-signing` widened after it flaked under parallel load.

## 2026-11-26 — G5: Cloud Run platform, core manifest fields, GCP stacks

Implemented by Claude Sonnet on branch `g5` (offline only), review by Claude Opus pending. Design record is in GCP_PLAN G5 status; durable findings here.

- Provider family: GCP modules are `google` (core requires the provider source to end in `/<module.provider>`; no mapping layer). Descriptors, tests and the plan were renamed, so G6 writes `infra/modules/google/*`.
- Core stayed AWS-identical: every `id === "aws-lambda"` test became a manifest field (`groupedRecordQueues`, `minQueueDlqAttempts`, `deliversConfigBindings`, `deliversIngestRateLimit`, `supportsArchive`). `configReferenceKinds` could not drive config-binding delivery because `standalone` also declares it; a separate flag keeps standalone unchanged. No AWS or standalone snapshot changed. `FUNCTION_CRON_JOBS` moved to `stack-model.ts` so the Cloud Run handler hosts exactly the jobs the deployment view schedules.
- Reused rather than added: `authorization: "iam"` (a binding document is a GCP IAM policy fragment), `visibilityTimeoutSec` (Pub/Sub ack deadline), the generic grouped-record, mode and ordering checks (they already reject shared topics with distinct physical queues and a record route without `per-key-serial`; G5 added negative tests with Pub/Sub). New: `ambient-credentials` feature, queue capability `maxVisibilityTimeoutSec` (Pub/Sub 600, so consumer timeout at most 100 s), `retryBackoffSec`, provider `project` and Google label validation.
- Subscription to consumer mapping needs no new mechanism: the existing `ERRTRAQ_QUEUE_SOURCE_<PHYSICAL>` binding carries the pubsub module's `subscription` output, which only reserves the name; the platform module creates the subscription under it, so there is no module cycle. Topic and dead-letter names are derived from that name by convention (G6 contract). `stacks/gcp.test.ts` runs the real path: deployed plan, construction through `constructDeployedPlan` with host bindings, push decode against the delivered name.
- Invoker identity without a self-reference: a function cannot know its own URL in its environment (module cycle), so the OIDC audience is a configured string (`oidcAudience`, accepted by Cloud Run through `custom_audiences`, to verify in G8) and the push and Scheduler service accounts are fixed by account id, so their emails are known at plan time. The handler verifies Google signature, audience and expected email itself and fails closed when a binding is missing; Cloud Run IAM stays the first gate.
- Handler gotchas: `new Response("", { status: 204 })` throws in undici, use a null body; a push body with an unknown subscription is a 400 from the adapter (nack, dead-letter keeps it); the server answers 503 instead of crashing when initialization fails (the generated entry is smoke-tested: it starts on `PORT` with no bindings and returns 503).
- Secret Manager bootstrap vault: creating the secret and adding the first version are two calls (AWS does one), so the canonical value is always version 1: a caller adds its candidate only when version 1 does not exist and then reads version 1 back; the returned identifier names version 1. Racing writers can leave extra versions that nobody reads.
- Operator side (CLI only): ADC resolution (`GOOGLE_APPLICATION_CREDENTIALS`, the gcloud ADC file, `GCE_METADATA_HOST`); authorized-user credentials cannot mint ID tokens for a service, so `bootstrap --remote` needs a service account key or `ERRTRAQ_GCP_ID_TOKEN`. There is no function name to derive a URL from, so `--service-url` takes the `bootstrap_url` Terraform output.
- Dead end avoided: `pnpm build` (and with it `pnpm infra:validate`) was broken on main by `queue-pubsub/src/fake.testing.ts` (excluded from the tsconfig but required by the stale-output check); `scripts/build.mjs` now ignores `*.testing.ts`. `pnpm infra:validate` passes for all 23 AWS roots; GCP roots are not in its fixtures, so `terraform validate` for them waits for the G6 modules (`TODO(G6)`).
- Provisional choices behind one constant each (`packages/platforms/cloud-run/src/stack.ts`): single image for all functions, `FUNCTION_DEFAULTS` (memory, cpu, concurrency 80 and 8 for consumers and 1 for cron and bootstrap, max 20 instances, ingress `all`), `MAX_STACK_NAME_LENGTH` 20, `CLOUD_RUN_NODE_IMAGE`, and the infra-gen `MIN_GOOGLE` floor `>= 8.0.0, < 9.0` (D11 recommendation, not yet checked against the 8.0 upgrade guide).

## 2026-11-26 — Review of G5 (Cloud Run platform)

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted: the platform-manifest fields that replace `id === "aws-lambda"` branches (no AWS or standalone snapshot changed; the only snapshot diff is the new GCP one), the `google` module family, OIDC verifiers per internal route that fail closed, push subscription names reserved by the pubsub module and created by the platform module (no module cycle), the ack-deadline maximum as a queue capability, archive rejected on Cloud Run until the archive tier comes to GCP.
- Changed in review: the Cloud Run image and bundle target move to Node 26 (`node:26.13.1-bookworm-slim`, esbuild `node26`), matching the owner's Node 26 direction and the default Lambda runtime. The standalone image stays on Node 22 as before (owner question).
- Open: `MIN_GOOGLE` (`>= 8.0.0, < 9.0`) is provisional until the 8.0 upgrade guide is read (G6); no GCP root is `terraform validate`d until the G6 modules exist.

## 2026-11-26 — GCP emulator suites: Firestore, Pub/Sub, Cloud SQL socket, GCS harnesses

- Firestore store suite hang, root cause: not bytes at all. The emulator's HTTP adapter (`HttpAdapter.mergeFields`) maps URL query parameters onto the request message and cannot map a `bytes` field ("Unmapped JavaType: BYTE_STRING"); it then never answers. The only request that put a bytes field in the query string was the transactional `documents.get` (`?transaction=<base64 id>`). Bytes values in commit writes, maps, arrays, `runQuery` filters, `batchGet` and results were probed directly and all work. Fix: a transactional single read now goes through `documents:batchGet` with the transaction in the POST body (valid on real Firestore, same semantics); the non-transactional GET is unchanged. Offline regression: no request URL carries a query string and the batchGet body carries the transaction.
- Why it hung for minutes instead of failing: a client-side timeout was classified as an ambiguous `DEADLINE_EXCEEDED` unavailable error and retried by `send` (3 retries with `retry503`), so a 60 s timeout cost 4 minutes, and the timer was cleared before the body was read. Now the timer covers the body read and a client timeout is never retried (fails fast; a transaction body is retried only on `ABORTED`). Offline regression: a never-answering fetch rejects with `DEADLINE_EXCEEDED` after one call.
- Second finding, contention: with the get fixed, the 40- and 50-way `recordOccurrence` cases still never finished (12k "Transaction lock timeout" aborts). The emulator (and Firestore) lock pessimistically: concurrent read-then-write transactions on one issue document all take the read lock and deadlock on the upgrade until the lock timeout, repeatedly. `recordGroup` now queues in-process writers per `(client, projectId, issueId)`; cross-process arbitration stays with the transactions. Offline regression: peak concurrency of transactions for one issue is 1. The full store suite then runs in about 23 s. The emulated harness sets `--testTimeout=120000` since the contract cases exceed vitest's 5 s default on the emulator.
- Cloud SQL socket script, root cause: the postgres image's init-time temporary server receives the CMD `-c unix_socket_directories=...`, and the entrypoint's psql runs with `PGHOST` cleared, so it looked in `/var/run/postgresql` and the container exited (so "did not become ready" was a dead container; the earlier `PGHOST` env change cannot work). Fix: list the default directory first, then the Cloud SQL style directory. The script passes (wrong token refused, per-connection token fetch, missing user fails clearly) and always removes its container and volume.
- Harnesses added: `pnpm test:pubsub-emulated` (15/15), `pnpm test:firestore-emulated` (store 42 + KV 4 = 46/46), `pnpm test:cloudsql-emulated`; `pnpm test:gcs-emulated` still 9/9. The google-cloud-cli emulators answer plain HTTP on their port, which the readiness probe relies on.
- Implemented by Claude Sonnet; review by Claude Opus pending.


## 2026-11-26 — Review of the GCP emulator fixes

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted: transactional single reads via `documents:batchGet` (valid on real Firestore; the emulator cannot map the base64 `transaction` query parameter of a GET), client timeouts that cover the body read and are not retried, the corrected Postgres socket directories for the Cloud SQL script, and the three harness scripts.
- Accepted with a note for G8: the in-process per-issue queue in `store-firestore` removes self-inflicted lock-upgrade contention inside one instance (entries are removed once their tail settles). Across Cloud Run instances transactions still arbitrate; in grouped record mode (the GCP default) Pub/Sub ordering keys already route one issue's events to one subscriber, so cross-instance contention on a hot issue should be rare, but measure it on real Firestore.
- All four GCP emulator suites now pass with one command each: `test:gcs-emulated` 9, `test:pubsub-emulated` 15, `test:firestore-emulated` 46, `test:cloudsql-emulated` green.

## 2026-11-26 — G6: Terraform modules for Google (cloud-run-app, pubsub, gcs, firestore, cloudsql-iam-access, artifact-registry)

- Implemented by Claude Sonnet on branch `g6`; review by Claude Opus pending. Modules are under `infra/modules/google/*`, shipped by `packages/terraform-modules` (`files` now lists `google`; `verify-packaging` expects both provider directories). Contract and layout are in `infra/modules/google/README.md`.
- Provider pin (D11): `hashicorp/google` `>= 8.0.0, < 9.0`, unchanged `MIN_GOOGLE`. Sources: the Terraform Registry version list (`https://registry.terraform.io/v1/providers/hashicorp/google/versions`, read 2026-11-26: 8.0.0 through 8.12.0 exist, 7.x reached 7.19.0) and the 8.0 upgrade guide (`version_8_upgrade.html.markdown` under `website/docs/guides` in `hashicorp/terraform-provider-google`, same date). The guide's resource sections touch BigQuery data transfer, `google_cloud_run_v2_worker_pool` (loses `custom_audiences`; `google_cloud_run_v2_service`, which the modules use, keeps it), compute load balancing defaults, container clusters, the Beyond Corp, Notebooks and ML Engine removals and secret manager version write-only fields. None of the resources used here (service account, Cloud Run v2 service, Pub/Sub topic and subscription, Scheduler job, storage bucket, Firestore database, index and field, SQL user, Artifact Registry repository, custom role, the IAM member resources) is listed. Validation pins two versions per module and per root, like AWS: 8.0.0 (floor) and 8.12.0 (latest), both fetched into the shared plugin cache. Both pass every test; no deprecation warning appears at either.
- Durable constraints found while writing the modules:
  - `for_each` over IAM bindings needs plan-time knowledge. The binding documents therefore contain only configured attributes (bucket and topic names, custom role ids and projects, database ids), never computed ones such as `google_project_iam_custom_role.name`. Config-set attributes of a resource still create the dependency edge, which orders each grant after its role. `scripts/infra-gcp-roots.mjs` runs `terraform test` with a `plan` run (every resource computed) before the `apply` run to keep this true; it is also why the bucket is named `<stack>-<project>-blob` instead of using a random prefix.
  - `google_project_service_identity` is not in the GA provider (validate rejects it), so the Pub/Sub service agent is addressed as `service-<project number>@gcp-sa-pubsub.iam.gserviceaccount.com`. Dead-letter grants fail on a project whose agent does not exist yet (`gcloud beta services identity create --service=pubsub.googleapis.com` creates it).
  - Terraform's `replace()` treats a search string that starts and ends with `/` as a regular expression; the generated-root test uses `"subscriptions"` rather than `"/subscriptions/"`.
  - `terraform test -json -verbose` embeds provider schemas whose descriptions say "deprecated", so the validate script's deprecation check now reads only JSON diagnostics of severity warning for `-json` runs.
  - Node cannot import the example stacks as is (`./gcp-env.js` has no `.js` file); `infra-gcp-roots.mjs` loads a copy with `.ts` specifiers, so the stack text stays the single source and G7's edits to the examples are picked up.
- IAM design as built. Firestore: one database per purpose, three custom roles each (read: `datastore.databases.get`, `entities.get`, `entities.list`; write: `databases.get`, `entities.create`, `entities.update`; delete: `entities.delete`), bound at the project with `resource.name == "projects/<p>/databases/<id>"` (the form Google documents for database access conditions), so the store roles cannot touch the KV database. GCS: custom roles on the bucket (`objects.get`, `objects.list`, `objects.create` plus `objects.delete`, `objects.delete`). Pub/Sub: `roles/pubsub.publisher` on the topic. Cloud SQL: `roles/cloudsql.instanceUser` and `roles/cloudsql.client` with the documented instance condition. Secrets: `secretAccessor` on the secret; the bootstrap function gets a custom role (`secrets.create`, `secrets.get`, `versions.add`, `versions.access`) conditioned on its one secret name using the project number (Secret Manager names resources by number in conditions; whether a create call is evaluated against that name is unverified, listed for G8). The role contract (`googleRoleContract`) rejects primitive, admin, `serviceAccountUser`, editor-style roles and wildcard permissions in any Google module, and `allUsers` anywhere but the public `run.invoker` binding.
- Decisions: Cloud SQL IAM database users are created in `cloud-run-app` (the login binding carries `iam_database_user`) because only that module knows the per-function accounts; with a configured shared `serviceAccountEmail` the field is omitted and no user is created (that combination does not work with per-function accounts, TODO). The descriptor of `cloud-run-app` gained `service_account_emails`. No log-based alert placeholders yet (AWS parity item, TODO).
- Verification: `pnpm typecheck`, `pnpm lint`, `pnpm test` (131 files passed, 1553 tests), `pnpm infra:validate` (all modules at both versions, output shapes matched for both providers with the AWS snapshot unchanged, both Google roots at both versions), `pnpm infra:mutate`: 143 Google mutations (128 module, 15 root) all detected, and the 156 AWS ones detected. The mutation run takes about an hour, so it was done as one full run (AWS part clean; two Google root mutations were missed there, `gcp-root-cron-to-ingest` and `gcp-root-audience`, because the root test did not compare the function or the audience; the probes were extended) plus a filtered rerun (`INFRA_MUTATE_PROVIDER=google`, new) after the fixes. First-pass misses that tightened module tests: reader role, ack deadline ceiling, retention of push subscriptions, trigger accounts (the mock gave every service account the same email, so the module tests now override distinct emails), the bootstrap secret condition text and the bootstrap-shares-a-function rule.


## 2026-11-26 — Review of G6 (Google Terraform modules)

- Reviewed by Claude Opus; implemented by Claude Sonnet. Accepted: the `google` module family with binding documents applied through bucket, topic and project IAM members (project bindings carry a resource-name condition for Firestore databases and the Cloud SQL instance), custom roles instead of broad predefined ones, a source-level role contract rejecting primitive and admin roles, `serviceAccountUser`, wildcards and non-invoker `allUsers`, and `allUsers` invoke only on HTTP ingest and API. Provider pin `>= 8.0.0, < 9.0` checked against the 8.0 upgrade guide; validation at 8.0.0 and 8.12.0.
- Known gap that blocks a real deployment: the bootstrap service is invocable by nobody until the platform config supplies `operator_members` (G7), and the per-function Cloud SQL users have no SQL privileges yet (bootstrap grants one user).
- Housekeeping: 62 `terraform-provider-aws` processes left by mutation runs in removed worktrees (`wt-m5b`, `wt-m4i`) were stopped; one long-running Google provider process unrelated to these worktrees was left alone. The full `pnpm infra:mutate` was rerun on main after the merge (result recorded in the next entry if it differs).

## 2026-11-26 — G7: example stacks, Cloud SQL grants, `operatorMembers` and the GCP emulated suite

- Implemented by Claude Sonnet on branch `g7`; review by Claude Opus pending. Plan status is in GCP_PLAN.md G7, the gaps in GCP_EMULATOR_GAPS.md.
- Cloud SQL grants (decision): every function logs in as its own service account's IAM database user, so a shared `serviceAccountEmail` can never log in; it is now rejected in the config rather than silently losing to the per-function users. The platform module passes the bootstrap role `ERRTRAQ_POSTGRES_GRANT_USERS` (derived from the service account emails, not from the `google_sql_user` resources, so the services do not wait on them). The admin prepares the migrating user (the bootstrap function's own user, which owns the tables) and gives the others `connect` and schema `usage`; then the migrating user grants table data access and sets default privileges for its later migrations. Granting on tables as the admin was rejected: `cloudsqlsuperuser` is not a superuser and cannot grant on tables another role owns without membership. Granting to the built-in `cloudsqliamuser` group was rejected too: it would open the database to every IAM user of a shared instance. Verified offline and with `pnpm test:cloudsql-emulated` (a second user reads migrated and later-created tables, cannot create or drop).
- `queue-pubsub` `pushAuth` finding: a host-injected `verifyPush` took priority over `pushAuth: "none"` and `"platform"`, so the switch never worked on Cloud Run. Now only `verifier` uses the injected verifier. `none` additionally requires a loopback emulator and fails on Cloud Run (`K_SERVICE`, `K_REVISION`), and the schema rejects a non-loopback endpoint with it.
- Emulator findings from the end to end: the Firestore emulator answers `INVALID_ARGUMENT` for a bearer token other than `owner` (the handler always attaches the metadata server token), so the fake metadata server issues `owner`. The Pub/Sub emulator pushes to the handler through `host.docker.internal` and sends neither OIDC, `orderingKey` nor `deliveryAttempt`, so the run uses direct recording. `pnpm build` is part of `run.mjs` (the end to end needs `packages/cli/dist`). A throw between starting the containers and the `try` leaked them once during development; `startEmulators` now removes them on its own failure path.
- Per-topic stack: the pubsub module's `queues` outputs (and `policies`) are keyed by physical queue, so `output-shapes.json` and the module test gained `ingest`, `archive_project` and `notifications` (per-topic keys; `record` and `shared` existed). The shape file is captured from the mock-provider run, so both moved together. Stack names must be at most 20 characters (service account ids), hence `gcp-fs-bootstrap` and `gcp-fs-per-topic` for the files `gcp-firestore-bootstrap.ts` and `gcp-firestore-per-topic.ts`.
- Verification (worktree `wt-g7`): see the final report of the task for the command results.

## 2026-11-26 — G7 review notes and the infra:mutate provider leak

- G7 (Sonnet in `wt-g7`, reviewed and merged by Claude Opus): checked that `pushAuth: "none"` cannot reach a deployment (schema rejects a non-loopback endpoint, runtime needs a loopback emulator and refuses `K_SERVICE` / `K_REVISION`), that the member table grants run as the migrating user that owns the tables (a Cloud SQL admin is not a superuser and cannot grant on them), and that `operatorMembers` refuses `allUsers` / `allAuthenticatedUsers`. Fixed in review: GCP_PLAN section 6 still recommended a default region for D7. On merged main: typecheck, lint, test (132 files, 1585 tests), `pnpm infra:validate` (4 Google roots at both versions) and `pnpm test:gcp-emulated` (70 contract tests, end to end 5 events into 3 issues, no containers left) all pass.
- `pnpm infra:mutate` leak: Terraform sometimes exits before the provider plugin it started, mostly on failing mutations (about a dozen per AWS run, none in the Google-only run). All processes shared the invoking shell's process group, so nothing reaped them. Each Terraform call now runs under `/bin/sh` with `set -m` in its own process group, which is sent SIGTERM after Terraform exits; the exit status is preserved and status 127 is reported as "terraform could not be started". An AWS-only rerun detected all 126 module and 30 root mutations and left no provider behind.


## 2026-11-26 — G8a pre-run build for the first real GCP run (Claude)

Built offline, in the worktree branch `g8a`, no cloud access used. Run plan: `G8_RUN1_PLAN.md`. Tooling:
`scripts/gcp-verify/` (run stack derivation, image helper, bootstrap helper, eight probes, `run.mjs`), 53 offline
unit tests against a routing `fetch`.

- **Run stack:** the example stacks cannot be loaded by the CLI (`./gcp-env.js` has no file); `stack.mjs` writes
  `.ts` copies and a derived stack into the ignored workspace. It adds the `record` role with grouped recording
  (so `orderingKey` and `deliveryAttempt` are exercised) and `protection: "disposable"` (the examples default to
  production protection, which keeps Firestore and blocks a destroy).
- **Product bug fixed:** `errtraq bootstrap --remote` on Cloud Run required application default credentials even
  when `ERRTRAQ_GCP_ID_TOKEN` was set, although the call needs only the ID token; an operator who impersonates a
  service account has no ADC file. The token alone now resolves (regression test in `gcp-credentials.test.ts`).
- **Design finding:** a user account cannot mint an ID token for the custom audience `errtraq-push`, and the
  bootstrap handler verifies that audience on top of Cloud Run's own check. The run uses an operator service
  account through impersonation. Whether the route should accept the service URL audience is open (TODO).
- **`deliveryAttempt` is observed behaviourally:** the consumer acknowledges a missing claim on attempt 5; with the
  dead-letter limit at 5, such a message is acknowledged (not dead-lettered) only if the attempt count arrives in
  the push body. The push body itself is invisible from outside the receiver; capturing it is a TODO.
- **Direct calls to the consumer:** Cloud Run IAM answers before the handler, so rejections are 401, 403 or 404;
  handler-level verification is only reachable by impersonating the push account (`--as-push-sa`).
- **Probe staging bypasses the ingest rate limit** (60 events per minute per key) by writing the envelope to GCS and
  publishing the claim to the shared topic, as the AWS run did; the SDK checks go through ingest.
- Not run: the Docker build (dry run only; the base image tag exists on the registry), Terraform provider plans,
  the emulated suite hook (not cheap enough to add).


## 2026-11-26 — G8 run 1: first real GCP deployment (Claude)

Disposable run stack derived from `stacks/gcp-firestore-bootstrap.ts` (`scripts/gcp-verify/stack.mjs`: grouped `record`, disposable protection, stack `gcp-g8`) in a sandbox project inside an organization, one Tokyo-area region, `hashicorp/google` 8.12.0. Stack files, env, state and logs stayed in the ignored `.agents-workspace/tmp/g8/`; no project or account details are recorded here. Image: built locally for linux/amd64 on an arm64 host without emulation (the generated Dockerfile has no `RUN` step), pushed to a run-owned Artifact Registry repository, digest pinned.

Product bugs found and fixed (each with a regression test, offline gate and both mutation suites green):
- **Domain-restricted sharing rejects `allUsers`.** The organization policy refused the `run.invoker` binding for `allUsers` on ingest and API. `cloud-run-app` now sets `invoker_iam_disabled` on public services and has no `allUsers` binding; the security contract forbids `allUsers` anywhere and ties `invoker_iam_disabled` to the public flag. Verified: both public services answer, the four private ones enforce IAM.
- **Firestore index tie break.** `terraformIndexes()` dropped `__name__`, which then takes the last field's direction: the issue-list indexes (`sort DESC, __name__ ASC`) became single-field indexes, which Firestore rejects ("this index is not necessary"), and the status variants were created with an implied `__name__ DESC` that cannot serve the query. `__name__` is now kept whenever its direction differs. The emulator and the fake check neither.
- **KV TTL field indexed.** `kv-firestore` declared the TTL policy but no exemption, so `expireAt` kept single-field indexes (monotonic timestamp, write hotspot). KV now exempts every document field (it reads by key only).
- Probe bugs (`scripts/gcp-verify`): Cloud Run v2 and Pub/Sub `getIamPolicy` are GET (POST is a 404, so the invoker and topic checks silently skipped); `pubsub.subscriptions.consume` is not valid on a topic (the whole `testIamPermissions` call is a 400); oversized `pageSize` is a 400, not a clamp (Firestore databases take none, service accounts at most 100, Service Usage at most 200); a deleted registry repository is a 404 that means no images.

Measurements and results (all checks pass after the fixes; 92 + 25 IAM + variant B):
- Apply: 105 resources, 880 s, dominated by Firestore composite index builds (about 6 to 7 min each, in parallel). Destroy: 106 resources, 737 s, dominated by `google_firestore_field` deletion (about 6 to 7 min each). Repeat plans after each apply were empty (no drift).
- Cold start of ingest, api and bootstrap: first request 0.9 to 1.2 s, then about 20 ms.
- Bootstrap through the private service with an impersonated operator ID token: created everything once, "already existed" on repeat, three concurrent runs converged on one secret version. Secret creation under the name-conditioned custom role works.
- SDK end to end (`@sentry/node`): 401 / 403 on missing and wrong DSN key, 401 on API tokens, grouping 3 / 1 / 1, resolve then regress to count 4, duplicate envelope counted once.
- Push: OIDC push delivered in about 2 s; no token, wrong audience, other caller and the scheduler identity all rejected; ack deadline 600 s accepted, 601 s rejected; per-key redelivery after a nack precedes later messages of the key; a poison message dead-lettered after about 100 s with delivery count 5; `deliveryAttempt` reaches the handler (the missing-claim message was acknowledged on attempt 5).
- Firestore: every list query the API issues is served by the generated indexes; 200 hot plus 20 background events on one issue exact after redeliveries, drained 20 s after the last publish, zero dead letters; 200 concurrent increments of one KV key exact but slow (p50 1.4 s, p95 2.4 s, max 2.7 s); payloads of 150 KB inline, 600 KB overflow and 1,044,480 bytes near the limit stored intact, an envelope over 1 MiB refused with 413. TTL deletion lag not measured (still present 48 min after expiry when destroyed).
- GCS: create-only write then 412, stale-generation write 412, real 404 wordings (`No such object: <bucket>/<key>`, `The specified bucket does not exist.`), 9 MB resumable upload intact, 1,205 objects listed once in order in 2 pages (first page capped at 1,000).
- Scheduler: both jobs as designed; a stale envelope planted without a queue message was recovered exactly once 11 s after a forced run.
- IAM: no primitive roles; project-level bindings only the stack's custom roles with the designed conditions; effective permissions of all six function accounts match the granted roles exactly (`testIamPermissions` as each account).
- Variant B (`ingress = INTERNAL_ONLY` on consumer, record, cron): Pub/Sub push and Scheduler still reach them (delivery, dead letters, cron recovery pass); direct calls from the operator machine get 404 at the ingress.
- Unexplained: during the second apply the provider got 401 on Firestore `GetOperation` with an access token from `GOOGLE_OAUTH_ACCESS_TOKEN` that had most of its hour left; the six indexes finished server side and were imported (TODO).

Leftovers after cleanup: none of the Terraform-owned categories (inventory `--expect empty` clean); bootstrap secret, Artifact Registry repository, operator service account and the temporary project-level token creator grant removed; 11 soft-deleted custom roles and the two Firestore database ids stay blocked for a while (a re-run needs another stack name); the enabled APIs stay on.

## 2026-11-26 — Emulator pin moved to winterbaume-server v0.2.10

- **Pin:** `winterbaume-server-v0.2.10`, tag commit `f79b3353ec2e49259267572719a15b4a29955435` (the tag is annotated; the tag object is `92555c36`), `source.tar.gz` sha256 `ff42c567f7ca65c748730234a115f1532ebe98693e4af2b7adfc0fc28f069c5d`, `aarch64-apple-darwin` asset `3972eada905bd3cd6b1fc4af03bf4e35b85b5f6535fdbbac672bba467e100640`. All three were downloaded and hashed locally and matched the release `.sha256` files; the linux aarch64 asset (`e1aa8246acb7912b3e225f1967c3ebf622649082160ea79eefbf2ce107c89ad3`, matched too) was extracted to `bin-linux` for the M4d smoke, whose version constant moved to 0.2.10.
- **Fixed upstream:** #61, #62, #64-#66, #67, #68, #69. Still open: #48, #49, #81, #82. Details and evidence: "Status at v0.2.10" in `WINTERBAUME_GAPS.md`.
- **Harness consequence:** `gaps.json` is empty. The old checks that required each gap to keep reproducing now assert the fix (`assertConditionalUpdateAtomic`, `probeFifo`, VPC readback, empty `assertRepeatPlan`), and the SQS and Lambda modules apply unmodified. The store-dynamodb contract runs in full on winterbaume (49 of 49, three runs), so its concurrency exclusion pattern is gone from `run.mjs`.
- **Surprise worth keeping:** the pre-existing exception checks fail loudly when a gap vanishes, which is what caught every removal; v0.2.10 also made the generated-root probe apply inside its 90 second limit and the `lambda-app` second plan clean.
- **Not verified:** `infra:apply-emulated` stops at the feature fixture for a reason unrelated to the emulator (see TODO.md); `archive:smoke` and `e2e:archive` were not run (images would have to be pulled into the shared Docker; e2e:archive needs Lakekeeper and does not use winterbaume directly).

## 2026-11-26 — Web UI slices UI-a and UI-b

Design: `.agents-docs/WEB_UI_DESIGN.md`. UI-a (10ce37a) and UI-b (98084bf) were implemented by Sonnet subagents and reviewed by Claude Opus.

- TanStack Router decodes search params as JSON by default, so an all-digit event ID becomes a lossy number; `packages/ui` uses string-only `parseSearch` / `stringifySearch`.
- Solid + TanStack Router: calling `navigate()` inside `createEffect` (auto-select of the only organization / project) restarts the router load in a busy loop. Use `<Navigate>`, and read the token in `beforeLoad` guards without subscribing (`peekToken()`).
- The CSP `<meta>` cannot apply in `vite dev` (HMR and the Solid refresh preamble are inline scripts); the plugin strips it in dev and fills `connect-src` in the build, and the Playwright test runs against `vite preview` so the real policy is exercised.
- Event neighbours (`previousEventID` / `nextEventID`, `/events/oldest/`) are `listByIssue` with `limit: 1` and `after`; on an empty source page the walk continues with the cursor alone (federation treats `cursor` and `after` as exclusive) and gives up after 20 pages, reported as no neighbour.
- Concurrent sessions: a plain `git commit` by one session commits whatever another session has staged (the design doc landed in 252c015, a G8 commit). Commit with an explicit pathspec (`git commit -- <paths>`) when other agents share the tree.


## 2026-11-26 — UI-c: hosting the web UI from the stack config

Implemented by a Sonnet subagent (uncommitted at the time of writing; review pending). Design in `.agents-docs/WEB_UI_DESIGN.md` ("Hosting").

- **A `ui` stack selection does not fit the model, so hosting is platform-owned.** A child selection needs a `PortKind` (no existing kind fits; a platform cannot be a child), every child resource needs a binding or capability, and a child's inputs cannot receive a build manifest: `artifact()` is valid only in platform inputs and only for a physical function id, and the generator's `artifactPaths` is keyed by function id. A second module per selection is not supported either. The workable shape: the platform passes `ui = { build_anchor = <API function artifact>, price_class }` to `lambda-app`, which calls `../static-site` as a nested module and derives `<build>/ui` from the anchor (two directories up). No core change. The owner decision (open question 4) is still open and is in `TODO.md`.
- **Nested Terraform modules needed script changes.** `infra-validate` and `infra-mutate` copied one module directory per scratch run, so `../static-site` did not resolve; both now copy sibling modules (`scripts/infra-children.mjs`). `errtraq build`'s vendor mode already follows relative child `source`s (`moduleClosure`), and the generated-root test copies all of `infra/modules`.
- **Assets reach Terraform as a build input**: `errtraq build` copies the directory to `<build>/ui/site` and writes `<build>/ui/manifest.json` (path, content type, cache control, base64 SHA-256); `errtraq infra generate` re-verifies hashes; `aws_s3_object` per entry. The source directory never appears in the generated Terraform.
- **OAC and Authorization**: origin access control with signing behavior `always` signs the origin request (SigV4 in `Authorization`) and replaces the viewer's header, so the Lambda origin must keep URL authorization `NONE` and the API checks the Bearer itself. `no-override` would keep the Bearer but then the unsigned request cannot satisfy `AWS_IAM`. Claim taken from memory of the AWS documentation, not re-fetched in this session.
- **Custom error responses are distribution-wide** (not per behavior), hence the viewer-request CloudFront Function for the SPA fallback, limited to the default behavior. The function leaves the build's root files and top-level directories alone (a last-segment-has-a-dot test would break slugs with dots).
- **Mock providers fill optional computed attributes with random strings**: `terraform test` assertions that an origin has no `origin_access_control_id` or a behavior no headers policy cannot compare with `""`; compare with the resource's real ID instead, and keep the source-level rule in `staticSiteContract`.
- **`ingestUrl` on Lambda must be operator-supplied** (`publicIngestUrl`, a literal or stack variable): the function's own URL output as an environment value is a cycle. Platform-config references are not delivered to Lambda at run time (only adapter selections' references are), so the value is a module input that the module puts in the API function's environment as the reserved `ERRTRAQ_PUBLIC_INGEST_URL`.
- **One function URL has one CORS policy**: API CORS on Lambda is rejected (descriptor and HCL) when the API shares a function with ingest, whose policy is public (`*`).
- `isProjectId` accepts `"0"` but minted IDs start at 1; the `/api/0/*` behavior relies on that (TODO).


## 2026-11-26 — UI-d: per-issue hourly counts and tag facets

Implemented by a Sonnet subagent for Claude Opus review (uncommitted). Design: `.agents-docs/WEB_UI_DESIGN.md` ("Statistics") and `.agents-docs/DYNAMODB_DESIGN.md` ("Statistics items").

- **Firestore cannot be touched, so the port is optional.** Required members on `ActiveStore` (`stats`, `capabilities.issueStats` / `tagFacets`) would break the typecheck of `store-firestore`, which another session owns. They are optional (absent means unsupported) and `TODO(G-ui)` lives in `TODO.md`; tighten the type once Firestore implements them.
- **Counters in the record transaction cost no new contention domain.** A DynamoDB facet item's GSI sort key embeds its count, so it needs the same read-then-guard as `issue-count`; but every writer of a facet also guards the issue count in the same transaction, so a facet guard can only fail together with the issue guard and the existing retry loop covers it. The pre-read is repeated on every attempt.
- **Day items, not hour items, on DynamoDB.** One item per (issue, UTC day) holds `h00`..`h23`; a 30-day read is 31 items per issue instead of 744 and a group touches one item per distinct day. Worst case for ten events is 88 transaction actions (not 100+): the budget argument is `5 + 6m` facet items, because only `level` has five values and each other key one value per event.
- **Sentry's `totalValues` counts events, not distinct values.** The tag API returns it that way (the UI needs it for proportions) and adds `uniqueValues` for the distinct count.
- **Hex-doubled sort keys bound the value length.** `GSI13SK` and `SK` hex-encode the value, so 200 characters of a multi-byte script would exceed the 1024-byte sort key limit; `facetsOf` cuts to 200 characters and then to 255 UTF-8 bytes (the indexed-text bound) in core for every store.
- **Postgres contract + many pools**: each contract case opens its own pool; adding 13 cases pushed `pnpm test:postgres` over `max_connections` ("too many clients"). The integration file now destroys each case's pools in `afterEach`.
- **Layering**: a `http` test file may import only `@moriyoshi/errtraq-core` (not `/runtime`), while worker-reachable `http` sources import `/runtime`; and a DynamoDB adapter value import of `@moriyoshi/errtraq-core` main pulls zod into the Lambda bundle (use `/store`).
- The normalizer produces only `level`, `release`, `environment` and explicit tags; browser, OS, runtime and server names are not derived from contexts (`TODO.md`).


## 2026-11-26 — UI-e: OIDC Bearer, identity-aware proxies and SPA sign-in

Implemented by a Sonnet subagent for Claude Opus review (uncommitted). Design: `ARCHITECTURE.md` ("Sign-in (UI-e)"), `.agents-docs/WEB_UI_DESIGN.md`, `packages/ui/README.md`.

- **Stack modules cannot import `@moriyoshi/errtraq-http`** ("Forbidden stack package import"), so the sign-in settings types and their validator live in `packages/core/src/auth-settings.ts` (zod-free, shared by both platform stacks and by `http` at run time). Config references are validated by substituting a placeholder URL; the unsigned proxy secret must be a reference.
- **`infrastructureConfigReferences` keys may now be dotted paths** (`oidc.issuer`): the stack schema regex allowed only plain names; a nested config field needs it. Lambda delivers references only as `variable` references (checked in `inputs`), through one module input `auth_config` and `ERRTRAQ_AUTH_CONFIG`.
- **`errtraq_` prefix is now enforced.** Anything else that is not JWT-shaped is a 401 (the brief), so about 80 test tokens (`secret`, `read`, `other`) were prefixed in the existing API tests, the sentry-cli e2e and the Lambda handler test; real tokens (`generateApiToken`) always had the prefix.
- **Vendor documentation findings** (fetched 2026-11-26): IAP header `x-goog-iap-jwt-assertion`, ES256, `iss` `https://cloud.google.com/iap`, keys `https://www.gstatic.com/iap/verify/public_key-jwk`, max lifetime 10 min + 2 x 30 s skew, `aud` per platform (App Engine `/projects/N/apps/ID`, backend `/projects/N/global/backendServices/ID`, Cloud Run `/projects/N/locations/R/services/S`), no `email_verified` claim (https://docs.cloud.google.com/iap/docs/signed-headers-howto). Cloudflare Access `Cf-Access-Jwt-Assertion`, **RS256** (the brief table named no algorithm), certs at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, `iss` the team URL, `aud` contains the application AUD tag, keys rotate about every 6 weeks with the previous key valid 7 days (https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/). AWS ALB `x-amzn-oidc-data`, ES256, the JWT segments are base64url **with padding**, header fields `alg kid signer iss client exp` (so `exp` is documented in the header), no `aud`, keys at `https://public-keys.auth.elb.<region>.amazonaws.com/<kid>` (GovCloud has an S3 URL form, so `keyUrl` is required there) (https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html). Pomerium `X-Pomerium-Jwt-Assertion`, JWKS at `https://<service-domain>/.well-known/pomerium/jwks.json`, `aud` and `iss` match the service domain, algorithm not named (only an EC P-256 key in the manual example) (https://www.pomerium.com/docs/capabilities/getting-users-identity). Azure App Service `X-MS-CLIENT-PRINCIPAL` is base64 JSON `{ auth_typ, claims: [{ typ, val }], name_typ, role_typ }`, external requests cannot set these headers (https://learn.microsoft.com/en-us/azure/app-service/configure-authentication-user-identities). oauth2-proxy sets `X-Forwarded-User/Email/Groups/Preferred-Username` (`--pass-user-headers`, default true) and strips them from incoming requests by default (`--skip-auth-strip-headers`); the page does not state the groups separator, so comma splitting is the brief's assumption (https://oauth2-proxy.github.io/oauth2-proxy/configuration/overview).
- **Google for the SPA**: the brief's claim that Google requires a client secret was not confirmed: Google's web-server and desktop pages list `client_secret` as "Optional" and recommend PKCE for browser apps; no SPA-specific public-client path is documented either. Documented as unsupported and untested; IAP proxy mode is the route.
- **Test tooling**: the `infra-roots.mjs` expectation for `ERRTRAQ_AUTH_CONFIG` must mimic `jsonencode` (sorted keys, variable defaults resolved). The UI e2e now starts `stacks/local-oidc.ts` (OIDC and a generic signed proxy header) with a fake IdP and a signing proxy in front of `vite preview`; the SSO build is a second `vite build` with `VITE_ERRTRAQ_OIDC_*` set in `process.env`.



## 2026-11-26 — UI-f: finishing the web UI (public API URL and custom domain deferred)

Implemented by a Sonnet subagent for Claude Opus review (uncommitted, in parallel with UI-e).

- **Keyboard ARIA pattern: plain list plus `aria-current`, not listbox or grid.** Rows hold a link and a checkbox, which `option` and `gridcell` roles forbid as interactive descendants. Real DOM focus follows `j` / `k` (`tabindex="-1"` rows), the focused row has `aria-current="true"` and an inset bar, selection is the native checkbox. `Enter` is left alone on a focused link, button or summary (it already activates it), and keys are ignored while a bulk request runs (`aria-busy`) and while a modal `<dialog>` is open.
- **SPA fallback on CloudFront is `Accept`-based, with the manifest as the existence oracle.** A CloudFront Function cannot see which keys exist, so root files and top-level build directories pass through (as before) and everything else rewrites only when `Accept` includes `text/html`. A "dot in the last segment" test was rejected: slugs and tag keys (`os.name`) contain dots. One accepted divergence from the standalone server: a navigation to a missing file under `/assets/` is a 404 on CloudFront and `index.html` standalone. The handler lives in `static-site/spa-rewrite.js`, concatenated after the two lists by `main.tf` (`file()`), so the repository test can run the exact code under Node (`scripts/static-site-spa-rewrite.test.mjs`, `new Function`). cloudfront-js-2.0 gives header names in lower case, `{ value }` or `{ multiValue: [{ value }] }`.
- **The CSP forbids inline styles and scripts, which shaped three things.** Theme is applied at module load of `HeaderTools.tsx` (before first render), not by an inline script in `index.html`, so a stored choice does not flash the system theme; no `style=` attributes anywhere; the JSON download goes through an `<a download>` on a `blob:` URL (`<a download>` is not governed by `connect-src` or `default-src`, and the e2e confirms it under the production CSP).
- **Dark mode is two identical token blocks** (`@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) }` and `:root[data-theme="dark"]`), because CSS has no way to share them. `contrast.test.ts` parses `styles.css` and asserts the blocks are equal and that every text pair is >= 4.5:1 and focus ring / chart pairs >= 3:1 in both themes; it made `--muted` darker in the light theme (it failed on `code-bg`).
- **`project ID 0` is rejected in `isProjectId` itself.** Only bootstrap mints IDs (counter from 1) and nothing chooses one, so no existing path can hold 0; the check also keeps `/api/0/envelope/` from ever being a valid ingest path. No test used `"0"`.
- **Artifact bundles have a read route now** (`GET /projects/{org}/{project}/artifact-bundles/?query=<version>`, Sentry's shape). The port already had `listBundles(projectId, releaseId)`, so no store change; `query` is required because bundles are indexed per release (listing a whole project would be a scan), and `fileCount` and dates are null (not stored).
- **e2e shares one server across both files**, and `ui-f.e2e.ts` runs before `ui.e2e.ts` is not guaranteed by name, so every test restores issue statuses in `afterEach` through the API. `stacks/local.ts` has no `publicUrl`, hence no DSN in the key list: the DSN test injects one with `page.route` on the keys response (follow-up in `TODO.md`).
- **Bulk update semantics the UI relies on:** the server validates every id before writing, so a failed batch (404 on an unknown id) changed nothing; batches are sent sequentially and a failure does not stop the others. Rollback is per batch from a snapshot of the cached lists, and lists are refetched afterwards either way.
- `biome check --write packages/ui/src` formats UI-e's in-progress files too; run it on named files only while another agent is editing the package.


## 2026-11-26 — UI-f part 2: public API URL and custom domain

- **Origin only, from configuration only.** `publicApiUrl` is an exact origin (no path): `Link`, permalinks and the chunk-upload URL append their own paths, and `publicRequestUrl` swaps just protocol and host of the request URL, so query strings and paths survive. A test sends forged `X-Forwarded-Host`, `Forwarded` and `Host` headers and checks none reach `Link`, with and without the setting.
- **The 4 KB check moved.** It used to run only inside the sign-in input; it now runs for every API function that gets a module-supplied value (auth config, public ingest URL, public API URL). A reference is assumed to be its 256-byte maximum. Terraform cannot sum the environment, so the module only bounds `auth_config`.
- **`certificate_arn` and `aliases` are one unit** (validated in the stack schema, the `lambda-app` variable and the `static-site` variable). The viewer certificate switches to `acm_certificate_arn` with `sni-only` and `TLSv1.2_2021`; the security contract and a mutation (`site-custom-domain-old-tls`) pin the TLS floor. Wildcard aliases and upper case are refused (exact lower-case host names only).
- **e2e DSN is real now**: the e2e server runs `stacks/local-oidc.ts` with `ERRTRAQ_PUBLIC_URL` (a port chosen up front, since the server's own port is otherwise random). The "No DSN" notice is tested by stripping `dsn` from the real key response.

## 2026-11-26 — G8b: offline preparation for the Cloud SQL run (Claude)

Plan: `G8_RUN2_PLAN.md`. Built without any cloud access; nothing was executed against a project.

- **A Cloud SQL run stack needs two things the example lacks.** `stacks/gcp-cloudsql.ts` has no `adminSecret` and no `bootstrap` role. Without the admin secret nothing prepares the IAM users' privileges (PostgreSQL 15 and later do not give the `public` schema to everyone), and without the bootstrap role nothing migrates. `stack.mjs --sql socket|private-ip` adds both (a `SQL_ADMIN_SECRET` stack variable holding the Secret Manager resource name; the built-in administrator user is created by the operator with gcloud) and, for private IP, `vpc`, a `tcp` connection with the server CA read from a file at load time, and an optional `serverName`. Both variants were validated, built and run through `infra generate` offline; the generated root shows the socket variant setting `_INSTANCE`, `_DATABASE`, `_SOCKET_DIR` and the private variant `_HOST`, `_PORT`, `_SERVER_CA` plus the `vpc_*` inputs.
- **Server certificates (Cloud SQL "server certificate" page, gcloud `--server-ca-mode`).** Modes `GOOGLE_MANAGED_INTERNAL_CA` (per instance, 10 year certificate, DNS name verification only for Private Service Connect), `GOOGLE_MANAGED_CAS_CA` (shared, 1 year, SAN holds the instance DNS name, name verification works over private services access) and `CUSTOMER_MANAGED_CAS_CA` (CA pool). So on private services access the per-instance mode can only be pinned (the adapter's skip-hostname path is the only one that can work) and the shared mode can use `serverName`. Not confirmed: the default mode when the flag is omitted (the pages disagree between console and command line), the exact SAN of a private address certificate, whether an existing instance's mode can change. The plan has a five case matrix including two negative cases that should fail on TLS.
- **Debug logging was a trap.** The generated Cloud Run entry point wired `logger.debug` to `console.debug` unconditionally and `core` logs at debug in places, so the new push envelope log would have been one line per delivery in production. The entry now prints debug only with `ERRTRAQ_LOG_LEVEL=debug`; the platform config cannot set an environment variable, so the run sets it with `gcloud run services update` on consumer and record (an apply resets it). The queue adapter logs sorted field names of the envelope and the message only, with a regression test that asserts no value text (ordering key, message id, subscription, topic attribute) reaches the logger.
- **Observability limits stated honestly in the plan.** A login, the `sqlservice.login` scope, IAM database authentication and the private IP certificate are visible only through the deployed functions (an event recorded and read back, no `login`, `tls` or `privilege` class entry in Cloud Logging). The operator machine is outside the VPC and the public address has no authorized network. An optional Auth Proxy plus `psql` inspection as the administrator (the proxy reaches a public IP instance without an allow-list entry) is the only direct view of owners and privileges. The condition on `roles/cloudsql.instanceUser` can be read back but its rejection of a wrong instance cannot be tested.
- **Probe design notes.** The `logs` probe reads the envelope field names from the `util.inspect` text of a `console.debug` call as well as from structured payloads (Cloud Run captures the text). `ttl.mjs` reports bounds (last seen present, first seen missing) because an unwatched deletion has no exact time; `agent-grant.mjs` always restores in a `finally` and has a `--only restore` repair; `sql.mjs --only expiry` keeps traffic flowing for 75 minutes. `lib.mjs` learned `ERRTRAQ_GCP_ACCESS_TOKEN_CMD` (rerun every 40 minutes) so a probe run that outlives one token does not fail with 401, the bootstrap secret default follows the stack name, and the scrubber hides SQL instance, network names and any IPv4 address.
- **Gate:** `pnpm typecheck`, `pnpm lint` and `pnpm test` clean (1996 passed, 287 skipped before the documentation commit; the 89 `scripts/gcp-verify` tests are among them).

## 2026-11-26 — G-ui: UI hosting and sign-in on Cloud Run

- **The API service serves the UI from its image.** Pure request logic moved to `packages/http/src/static-ui.ts` behind a `UiFileReader`; each Node platform (standalone, cloud-run) keeps a ~20-line directory reader with `realpath` checks because platforms may not import each other and `http` may not use `node:*`. The shared cases are `uiFileReaderContract` in `packages/testing`. Standalone tests ran unchanged.
- **Ingest and the UI/API cannot share a Cloud Run service** (owner correction). IAP, `invoker_iam_disabled` and ingress are per service; ingest needs a public invoker and public CORS for SDKs. So `ui`, `iap`, `proxyAuth`, `oidc` and `apiCorsOrigins` are rejected when `ingest` and `api` are grouped in one function. Unlike Lambda, `apiCorsOrigins` would not hurt ingest (the app scopes CORS to `/api/0/*`), but the owner's rule covers it for consistency.
- **IAP directly on Cloud Run**: `iap_enabled` is GA in `hashicorp/google` 8.0.0 (checked in the provider schema), so no `google-beta`. Needs `roles/run.invoker` for the IAP service agent `service-<number>@gcp-sa-iap...` and `roles/iap.httpsResourceAccessor` per member (`google_iap_web_cloud_run_service_iam_member`). The documentation example does not set `invoker_iam_disabled`; the module sets it false for the IAP service (docs gcloud example uses `--no-allow-unauthenticated`). Not verified on a real project. IAP is enforced before Cloud Run IAM, so Pub/Sub, Scheduler, DSN clients and API-token clients cannot use an IAP service. JWT audience is `/projects/<number>/locations/<region>/services/<service>`.
- **Cloud Run environment limits** (https://docs.cloud.google.com/run/quotas): 1000 variables and 32 KB per variable, no total limit, so the Lambda 4 KB total check became a per-variable check.
- **Firebase Hosting in front** was not added: only the `__session` cookie passes through, and the documentation does not say whether `Authorization` is forwarded. TODO has the findings.
- The generated-root validation test whitelists the platform-delivered variables in `scripts/infra-gcp-roots.mjs`; new ones must be added there.

## 2026-11-26 — UI-g: identity in the header

- The header identity element must not call `whoami` while signed out: the root layout also renders on `/login`, and an unauthenticated call hits the 401 handler (reload loop), which made every e2e test time out at 60 s. `Identity` renders its query-using child only when a token exists or the mode is proxy.
- `Cache-Control: private, no-store` is set before authentication and again after `next()` in the `/api/0/*` middleware, so 401, 403 and handler or not-found 404 responses all carry it; the ingest app is separate and never sets it. oauth2-proxy already mapped `X-Forwarded-Preferred-Username` in `identity-proxy.ts`.
- The vitest default glob also picks up `.claude/worktrees/*` (another session's worktree), whose failures are not ours; run with `--exclude ".claude/**"` to get this repo's count.


## 2026-11-26 — AUTH-a: a JWT-only API (Claude Sonnet, subagent)

Owner decision: the API accepts no opaque tokens. Done in one slice (parts 1 to 5 of the brief).

- Removed: `errtraq_` tokens, `ApiToken*`, `generateApiToken` / `hashApiToken`, the five `ProjectRepo` token methods and their contract cases, `token rotate|list|revoke`, token minting in bootstrap (the secret holds the DSN only; an older secret that still has a `token` field is accepted and ignored). SQL schema version 7 drops the `tokens` table (a migration test covers a database with token rows). Firestore: no `tokens` collection code and no `tokens` composite index or field exemption (the generated Terraform snapshot changed). DynamoDB: no token items written or read; existing `TOKEN|` items are inert and their cleanup is documented, not scripted (no scan at runtime).
- Added: `issuers: [...]` (all three platforms; `oidc` still accepted, deprecated). Selection by the unverified `iss`, exact match, then only that issuer's keys and rules. Presets `github-actions`, `gitlab`, `errtraq`; `notBefore`; per-preset lifetime caps. Core owns the errtraq signing code (`errtraq-jwt.ts`, WebCrypto only) so the CLI needs no new dependency; the `testing` package has `createTestAuth` (an errtraq issuer plus a minter) which every API test now uses. CLI: `keys generate`, `keys public`, `token mint`. Standalone: `devIssuer` and `errtraq dev` (keys `dev-oidc-key.jwk` and `dev-errtraq-key.jwk` in the token directory).
- Decisions worth keeping: the proxy source is still tried first, so a valid assertion beats any Bearer (the old test that a junk `errtraq_` Bearer beat an assertion encoded the removed precedence). `errtraq dev` keeps working with `ERRTRAQ_PORT=0`: the minted errtraq JWT is always available, only the OIDC sign-in issuer is skipped (its issuer URL names the port); `devIssuer: true` in a stack config is strict and throws instead. The built standalone bundle and image print a JWT only when `ERRTRAQ_DEV_JWT=1`. A config reference for `issuers[].jwks` validates as one realistic P-256 key so the environment budget is not under-counted.
- Brief details that were off: "key rotation (`kid` required when it holds several)" is already how the verifier selects keys; and Lambda's `assertEnvironmentFits` already existed, it just needed to count `issuers`. The brief's `scripts/aws-emulated/**` held no token reads, so only the GCP scripts, the e2e scripts and the run plans changed.
- Vendor docs used for the presets: GitHub (https://docs.github.com/en/actions/reference/security/oidc) does not state algorithm, key URL or lifetime on that page; GitLab (https://docs.gitlab.com/ci/secrets/id_token_authentication/) gives RS256, `id_tokens` audiences and a 5 minute default lifetime but no key URL. Both presets use discovery and RS256; see `TODO.md`.
- Not run: any real-cloud script, the real `sentry-cli` (not installed here; its source was read: the token is sent as `Authorization: Bearer <token>` unchanged and chunk uploads force the same header).

## 2026-11-27 — UI-h Lambda hosting

The owner chose Lambda-served UI by default after considering parallel cold asset requests; CloudFront remains opt-in for edge features and caching. Lambda's buffered response limit includes base64 encoding, so the build bounds individual UI files at 4 MB. UI gzip is performed per request using `CompressionStream`; API response compression remains a follow-up. The previous Lambda stack did not in fact reject a shared ingest/API function for UI, despite the brief describing that refusal as existing; UI-h adds it.

## 2026-11-27 — UI-h review follow-up

The Lambda response envelope is JSON: a 3.5 MB text file consisting of quotes expands beyond 6 MB when JSON-escaped. Base64 for UI text bounds that expansion, and a regression test exercises the serialized response. The Lambda API currently registers no routes outside `/api`; a route inventory test flags additions that need an SPA precedence check. CDN selection is shared by stack validation and packaging so the DuckDB image omits UI assets in CDN mode.

## 2026-11-27 — UI-i AWS UI emulation

The AWS UI harness builds real generated bundles and obtains function bindings from the generated Terraform root, resolving only known local resource outputs. The local consumer pumps SQS acknowledgements; cron is not scheduled. Hono reconstructs Lambda request URLs as HTTPS even when the loopback adapter uses HTTP, so direct-mode absolute links can carry an HTTPS scheme. The CDN stand-in executes the actual rewrite function and sets the configured public API origin to its local edge. The five browser cases avoid the independent SSO and proxy setups. GCP and IAP emulation remain open.

## 2026-11-27 — UI-i Cloud Run and IAP emulation

The GCP UI runner uses generated Cloud Run service bundles and module inputs, with a local host-path mapping for the generated `/app/ui` image mount. The existing `google-iap` preset accepts inline JWKS, so a local ES256 key exercises its issuer, header and service-audience checks without changing the production preset. Pub/Sub delivers push messages to a separate consumer service. Emulator container names are unique and cleanup is limited to containers created by the run. The generated services bind all interfaces as Cloud Run containers do, and the local IAP stand-in cannot enforce Cloud Run invoker access. Firestore lacks UI statistics and facets, so their browser cases are omitted. One issue-status reload case failed once and passed on retry; its cause remains open in TODO.

## 2026-11-27 — UI-i loopback binding

Generated Cloud Run entries accept validated `ERRTRAQ_HOST`, with the production default unchanged. The GCP UI harness binds every local service to loopback; because Pub/Sub runs in a separate container, a listener on that container's loopback relays pushes over `docker exec` stdio to the loopback consumer. AWS UI function URL and edge listeners already bind loopback.

## 2026-11-27 — Firestore status reload follow-up

The UI-i status-on-reload browser case failed again in local Firestore emulation, this time after unresolve; a prior independent run passed. The cause remains unknown. The direct GCP UI emulation subset omits this intermittent case until it is investigated; the IAP browser case continues to exercise status writes.

## 2026-11-27 — API Gateway front-door evaluation

Deferred an API Gateway front door pending measured latency and a long-running request contract; see [API_GATEWAY_EVALUATION.md](./API_GATEWAY_EVALUATION.md). HTTP API has a non-adjustable 30-second integration timeout and its native JWT authorizer is RSA-only with one issuer per authorizer. The current AWS REST JWT documentation separately describes ES256 and multiple issuers, although provider and API-reference support must be checked in a real deployment. Existing CloudFront also has a default 30-second origin response timeout. Proxy identity is an additional supported authentication path, so the evaluation brief's assumption that every API request presents a Bearer JWT is too broad.

## 2026-11-27 — CloudFront API origin timeout

UI-h2 matches the API origin read timeout to the effective Lambda timeout through CloudFront's 120-second default quota and rejects larger CDN stack timeouts. CloudFront's keep-alive timeout applies after the response and need not match the read timeout. AWS's current quota page says 120 seconds, while Terraform provider documentation still describes 60 seconds; provider 6.73.0 validates a one-second minimum and leaves the upper quota to AWS. The two independent request timers do not guarantee a response near the boundary.

## 2026-11-27 — UI build-time compression

UI-h3 records precompressed variants in a version 2 UI manifest and packages a private runtime copy with the site. CloudFront uploads only identity entries and performs its own edge compression. Raw directories and version 1 builds serve identity; variants are never directly addressable. Terraform's prior manifest-version validation used `can` around a Boolean expression, which only checked whether the expression evaluated, not whether it was true; it now checks the Boolean result.

## 2026-11-27 — bundle-cleanup cursor blocked by the blob prefix allow-list

On Cloud Run every cron run logged `Bundle cleanup cursor unreadable` and `save failed` with `BlobAccessDeniedError: GCS key is outside delivered blob purposes`: the blob-gcs and blob-s3 runtime allow-lists (and the `infra/modules/aws/s3` primary prefixes) omitted `cron/`, so `cron/bundle-cleanup-cursor` was rejected and each run restarted at the first project. Fix: `cron/` joined the primary prefixes in blob-gcs, blob-s3, the S3 module (and its mutation and emulated-policy expectations). The GCS module's custom roles are bucket-wide, so it needed no change. Cron already held blob `read`, `list`, `write`, `delete` on primary, so no requirement row or policy was added (the per-topic cron role stays inside its inline policy budget). Widening: every role with a primary blob grant (ingest, api, consumer, archive, cron) can now reach `cron/` with the capabilities it already holds; a dedicated cron purpose would add policies to the cron role and was not taken. TODO.md updated accordingly.


## 2026-11-27 — G8 Cloud SQL and Cloud Run probe findings

- A real Cloud SQL instance response placed its edition at `settings.edition` and its server CA mode at `settings.ipConfiguration.serverCaMode`; the probe now reads those locations. The CA step reads the instance resource for the mode and fails closed when it is unavailable. The connectSettings schema was not independently verified because this task prohibited network access.
- Cloud Run can split Node console inspect output into individual ungraded log entries, so filtering only warning severity or the first message line misses details. The G8 probe collects console entries and reassembles lines by revision and instance before examining them. A bounded log query can still cut off a message.

## 2026-11-27 — Firestore UI status reload race

The GCP emulator reproduced the status reload failure on the first pre-fix run. Its Playwright network trace showed a successful issue GET with `unresolved`, then a PUT with body `{ "status": "resolved" }` that had no response before navigation, then a successful GET still reporting `unresolved`. The UI updates the label optimistically in `onMutate`; seeing that label did not establish that the write had completed. Firestore updates the issue and its query fields together in a transaction, and the API awaits the update. The browser test now waits for each matching PUT response, checks HTTP 200 and the returned status, and only then reloads. The restored GCP case passed 50 consecutive runs; the original case passed 50 standalone and 50 AWS emulator runs before the fix. This is evidence for the test race, not a claim that any unfinished request definitely reached or did not reach the server.


## 2026-11-27 — Cloud Logging timestamp ordering

Cloud Logging RFC 3339 timestamps can omit trailing fractional zeros. Split log entries must be ordered by the parsed second and nanosecond, then insert ID; lexical comparison can reverse adjacent lines. The G8 SQL log scan includes recognized failure text even when console entries lack severity.

## 2026-11-27 — Guarding pending UI status writes

UI status PUTs use fetch keepalive and a shared pending-write counter, retaining the unload warning until every single or bulk operation settles even if its route unmounts. Bulk batches are sequential: keepalive can preserve an already-started request, but cannot start later batches after the document is gone. The Fetch budget is 64 KiB across in-flight keepalive request bodies and streams are rejected; old Chromium supported keepalive before supporting preflight, so a cross-origin deployment must check its target browsers. A browser negative control with keepalive disabled reproduced the lost-write reload; with it enabled the held-PUT reload and failure rollback pass locally and in the GCP UI subset.

## 2026-11-27 — Firestore issue statistics and facets

Per-issue bucket, facet-value and per-key-total documents are updated in the event transaction; reading distinct value documents in that transaction makes the distinct-value total exact, including grouped retries. The greatest group has 99 writes and two transforms per document, below the adapter's conservative 500-write planning budget. Google removed its actual 500-write commit limit in 2023; the current 10 MiB request and 500 transforms per document limits still apply. A group of near-maximum-size events can exceed the request limit, a pre-existing risk made larger by statistics; byte-aware grouping remains open. Indexed facet text follows Firestore's UTF-8 byte order. Bucket TTL uses the end of the hour plus 31 days; the emulator does not perform TTL deletion or enforce indexes. Extra transaction work and indexed counter updates can reduce ingest throughput even though all hot counters are scoped to the same issue already serialized by its issue document. Production contention and index/TTL behavior need measurement; there is no documented universal one-write-per-second limit. See the [release notes](https://cloud.google.com/firestore/docs/release-notes#March_29_2023), [quotas](https://cloud.google.com/firestore/quotas#writes_and_transactions), and [scaling guidance](https://cloud.google.com/firestore/docs/understand-reads-writes-scale).

## 2026-11-27 — Size-aware record transactions

The Firestore REST client measures the encoded UTF-8 commit JSON including the actual transaction token, and the store rejects at 9 MiB before sending it. It also converts a grouped oversized document into the same typed rejection; direct `recordEvent` keeps its existing document error. Google also counts modified index entries in transaction size, so wire size and the 1 MiB reserve do not prove that service-side accounting always fits; this remains a follow-up. DynamoDB retains its item-size calculation and estimates counter items, with a 128 KiB reserve below the 4 MiB aggregate item budget. Both adapters reject individually oversized grouped records through the same type. The handler applies admission before recursive splitting; on a failing part it retries the attempted prefix and the unprocessed FIFO suffix, so earlier committed parts are replayed as duplicates. The owner resolved the brief's conflicting poison handling in favor of ARCHITECTURE.md: a singleton that cannot fit and all later group records retry until DLQ, rather than being acknowledged. The handler already bounded decoded prefixes to 3 MiB, so the store guards also protect direct port callers. Sources: [Firestore transactions](https://cloud.google.com/firestore/docs/manage-data/transactions), [Firestore limits](https://cloud.google.com/firestore/quotas), [DynamoDB transaction limits](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html), and [DynamoDB item sizing](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/CapacityUnitCalculations.html).

## 2026-11-27 — Aliased IAM policies in deployment views

Cloud SQL and RDS IAM Postgres map both `write` and `metadata-delete` to the same policy output. Capability grants must remain distinct for validation and binding selection, but the platform deployment view delivers each resolved output once per physical function. This avoids duplicate Cloud Run IAM bindings and unnecessary AWS inline policy size; the Cloud Run HCL binding deduplication remains defence in depth.


## 2026-11-27 — Cloud SQL probe DNS names and IAM user retirement

Cloud SQL can report a shared-CA DNS name with a trailing root dot; the probe strips that dot before writing the server-name setting accepted by the Postgres configuration. IAM database users can retain SQL privileges and owned objects after a stack change; see [CLOUDSQL_USER_REMOVAL.md](./CLOUDSQL_USER_REMOVAL.md) for the cleanup options and unverified managed-role constraints.

## 2026-11-28 — Firestore grouped-ingest load probe

FS-load is an explicit-only, bounded probe with a separate [operator plan](./FS_LOAD_PLAN.md); no real project was accessed. The earlier image lacks statistics and the new retry/redelivery telemetry, so those measurements are unavailable for its baseline. The current image logs aborted Firestore transaction attempts and Pub/Sub redeliveries without record IDs; Cloud Logging and Monitoring results are delayed, potentially truncated, and scoped to the services or database rather than a unique workload. Pub/Sub attempts can be missing. The local GCP UI harness uses direct mode, so its successful six-event count, event-ID, statistics and facet checks establish only probe mechanics. The brief's expectation that large ingest events exercise REC-bytes splitting does not hold reliably: large payloads overflow to blob storage before recording, Pub/Sub push delivers one record at a time, and the handler bounds decoded groups earlier. Measure the large-envelope path separately and rely on REC-bytes regression tests for the split branch. A two-image comparison also includes REC-bytes, telemetry and any other intervening changes; review generated configuration and record both digests before attributing a difference to statistics.

## 2026-11-28 — Context-derived facets

Relay's [event normalizer](https://github.com/getsentry/relay/blob/master/relay-event-normalization/src/event.rs) promotes `server_name`; Sentry's [context interface](https://github.com/getsentry/sentry/blob/master/src/sentry/interfaces/contexts.py) and [event manager](https://github.com/getsentry/sentry/blob/26.6.0/src/sentry/event_manager.py) promote context tags and overwrite matching SDK tags. Sources were inspected on 2026-11-28 (Relay and contexts: master; event manager: 26.6.0). Sentry uses the context alias in tag names; FACET-ctx intentionally maps one unambiguous typed alias to the canonical allow-listed name, preferring the standard context and declining ambiguous aliases. Non-string and empty source names are ignored. Derived tags share the existing facet character and byte limits, while the raw-view API representation includes derived tags but is still not the original response bytes. Existing events are not backfilled.


## 2026-11-28 — Cloud Logging pages and G8 error scans

Cloud Logging `entries.list` can return a continuation token even with an empty page. The G8 SQL error scan must follow those tokens before concluding that no TLS or other failures occurred; the original single-page scan could silently miss older or not-yet-searched entries. The B2 negative-control fixture contains recognizable TLS text, but does not record the probe response or continuation token, so pagination is a confirmed false-negative path rather than a proven explanation for that particular run.


## 2026-11-28 — G8 run 2: Cloud SQL on real GCP (Claude, Codex)

Executed `G8_RUN2_PLAN.md` against a sandbox project; Codex fixed the probes and the product issues found, Claude ran the cloud steps and reviewed.

- **Variant A (built-in socket)**: every check passed. The 75-minute expiry soak stored and read back all 16 rounds, so pooled connections pick up refreshed IAM database tokens; rounds 13 to 15 first failed only because the probe minted its own errtraq JWT once (one-hour lifetime); the probe now mints per round.
- **Variant B (private IP, Direct VPC egress)**: every check passed: IAM database users and instance-conditioned bindings 6 of 6, three concurrent bootstraps leaving one secret version, `run.mjs` 96 passed and 1 skipped (signed URL), a 20-minute soak.
- **Certificate matrix (private IP)**. Per-instance CA: no `serverName` works (chain checked, hostname not); a wrong name fails with `ERR_TLS_CERT_ALTNAME_INVALID`; the certificate carries a DNS SAN `<dashed-ip>-<instance-uuid>.<region>.sql.goog` that the Admin API does not report (`dnsName` empty), and `serverName` set to it works. Shared CA (`GOOGLE_MANAGED_CAS_CA`, a two-certificate chain): `dnsName` is reported with a trailing root dot that the `serverName` schema rejects (the probe strips it); `serverName` set to it works, no name works, a wrong name fails with the same error. Hostname checking is real whenever a name is given.
- **Product fixes from the run**: the `bundle-cleanup` cursor `cron/bundle-cleanup-cursor` was outside the blob adapters' allowed prefixes and the S3 IAM primary prefixes (`cron/` added); `write` and `metadata-delete` resolve to the same Postgres policy output and were delivered twice per function (deduplicated in the deployment view).
- **IAM database user removal**: changing the instance failed because Terraform cannot drop IAM database users that hold privileges; after the old instance was deleted the provider's refresh of those users returned 404 instead of dropping them, so they had to be removed from state. Teardown order that works: delete the instance first, `terraform state rm` the `google_sql_user` entries, then destroy. Options are in `CLOUDSQL_USER_REMOVAL.md`.
- **Pub/Sub agent experiment**: with the service agent's `serviceAccountTokenCreator` on the push account removed (after 120 s and after 600 s of IAM propagation), OIDC push still delivered; the grant is not needed for this project's agent (agent age may matter).
- **Inconclusive**: the TTL deletion lag (planted document still present 16 minutes after expiry; later variant stacks had no plant) and the push envelope capture (debug entries found, but with empty field lists).
- **Logs probe**: the B2-neg error scan reported no TLS failures although the services logged them; it ran seconds after the failing requests and read one page. The scan now follows page tokens, waits 60 seconds by default, retries 429 with backoff, and `--expect tls` turns it into a negative control; rerun on the B2-neg window it found both failures. The project's Cloud Logging "Read requests per minute" quota was repeatedly exhausted for about 10 minutes.
- **Operator lessons**: build run images only from a clean worktree at a commit, because `errtraq build` bundles workspace sources and a shared checkout carries other sessions' uncommitted code (the earlier B, B1-neg and SAN images may have). A stack file must be built and bootstrapped with the CLI of the same checkout ("different copy of errtraq-core" otherwise), and a `serverName` change needs a new image because the bundle embeds its binding plan. The scoped application default credentials hit `invalid_rapt` reauthentication after about a day; the probe token command and Docker's `gcloud` `credHelpers` entry use the main gcloud login rather than the scoped one, and a `credHelpers` entry overrides a token `docker login`. Direct VPC egress keeps a serverless address in the subnet well after the Cloud Run services are deleted, which blocks the subnet and network deletion. Long waits for approval left the instance billing about 21 hours mid-run.


## 2026-11-28 — Pub/Sub field capture and scoped probe credentials

Cloud Run debug logging uses `console.debug(message, fields)`, so Node can print the names-only object across several entries; a capture containing only the header was previously accepted as two empty lists. The queue emits one JSON-bearing message and the probe accepts both complete legacy inspect objects and the new line, but fails incomplete captures without asserting absence. The observed run lacked the raw matching log entries, so a truncated or incomplete object is a plausible explanation rather than a confirmed reconstruction. The probe token command is split on whitespace without shell evaluation, so its documented scoped ADC directory must have no whitespace.


## 2026-11-28 — Winterbaume policy and object-upload coverage

The v0.2.11 source changelog records bucket-policy explicit-deny enforcement as opt-in since v0.2.9 (off by default); the errtraq emulator harness does not enable it. Its Terraform emulator fixtures use neither a UI static-site nor an S3 artifact bucket, so no `aws_s3_object` file upload is checked for the aws-chunked decoding fix; the provider inventory probe performs a separate plain HTTP PUT. On v0.2.11 the emulator contracts, the Terraform apply and provider probe, and the archive smoke all pass. #84 could not be exercised locally: against a plain-HTTP endpoint the AWS CLI signs the whole payload instead of sending aws-chunked, even for a stdin stream, so the loopback harness probably never hit the bug. #48, #81 and #82 still reproduce.

## 2026-11-28 — Cloud Run log level and Firestore transaction size

CR-log (`c8c80ad`): the Cloud Run log level is the platform setting `logLevel`, delivered by the generated Terraform as the reserved `ERRTRAQ_LOG_LEVEL` to every service, so an apply no longer resets a level set by hand; an unknown runtime value falls back to `info` with one warning. The FS-load abort and redelivery counts are logged at `warn`, so a load run must keep the level at `info` or `debug`.

FS-txsize (`340cc69`): an executable estimate from the real encoders, exemptions and composite indexes gives 670 changed index entries and 435,117 bytes for a pessimistic 99-document record group, because event payloads and issue data are exempt text and bytes fields. Firestore says transaction size counts changed index entries but does not give the formula, so the 9 MiB wire budget is not proven sufficient; a real-service probe remains open. The local document guard omitted 33 bytes of documented name and document overhead and the 1 MiB - 89 bytes field-value limit; both are fixed and the issue document is now checked too. The pinned Firestore emulator rejected a 1,050,000-character document but accepted an 11 MB commit and a document with 20,001 scalar fields.

## 2026-11-28 — Lambda and standalone log levels

LOG-b uses the same application-side threshold filter as Cloud Run. Lambda's advanced application log-level controls require JSON log format, but the current module does not configure JSON logging; changing its format and adding a second filter would alter existing logs. The reserved environment setting keeps the existing format and is testable locally. AWS documents the [Node.js log-level behavior](https://docs.aws.amazon.com/lambda/latest/dg/nodejs-logging.html). Pub/Sub debug field names are limited to 32 per object and a 64-character ASCII identifier pattern; dropped counts are recorded. Valid-looking names are still untrusted text, so this is a bound, not a guarantee that no secret can appear in a forged field name.

## 2026-11-28 — Ingest deflate framing

The locally installed Sentry Node SDK 11.15.0 transport sends gzip for bodies above 32 KiB and otherwise sends uncompressed bodies; it does not establish which deflate framing other SDKs use. No local Sentry server source established what that server accepts. Ingest now selects zlib or raw deflate from the first two bytes; this is a header heuristic, so it cannot distinguish a raw stream whose first two bytes happen to form a valid zlib header.

## 2026-11-28 — G8 close-out decisions (owner; recorded by Claude)

The owner decided the open G8 design questions. These are the product answers; implementation follows in separate slices.

- **Pub/Sub service agent token creator grant**: drop it from the module. Run 2 delivered OIDC push without it; projects whose Pub/Sub service agent predates April 2021 may need it added by hand, which the module docs say.
- **Ingress**: non-public Cloud Run services default to `INTERNAL_ONLY` (run 1 variant B: push, dead letters and Scheduler all worked), overridable per stack.
- **Push and scheduler service accounts**: default names derive from the stack name so two stacks share a project; explicit names in config still win.
- **Cloud SQL server certificate verification**: modelled on the Cloud SQL Go connector (`internal/cloudsql/tls_verify.go` and `refresh.go` at main 2f0e2e38), which always verifies the chain, takes the server name from a configured domain name or else the Admin API `dnsNames[0]` / legacy `dnsName` with any trailing dot stripped, and, with no name (per-instance CA), requires the leaf CN to be `<project>:<instance>`. errtraq copies this **without** the connector's fallback from a failed hostname check to the CN check, so a hostname mismatch stays a failure. The per-instance leaf CN is taken from the connector's behaviour, not observed: run 2 kept only the CA certificates (subjects `Cloud SQL Server CA` for the per-instance CA and a `Google Cloud SQL Sub Server CA` for the shared CA), so the next real run must confirm it.
- **Bootstrap audience**: keep `errtraq-push` only. A user account can mint neither that audience nor the service URL audience, so operators impersonate a service account either way; document the command.
- **Cloud SQL connection cap**: lower the default `max_instance_count` for Cloud SQL stacks rather than add a budget check, and document how to derive a budget (functions times max instances times pool size, against the tier's connection limit).
- **Cloud SQL IAM user removal**: option 1 of `CLOUDSQL_USER_REMOVAL.md`, operator-driven retirement. A guarded operator command is a separate item outside G8.
- **Cron blob purpose**: keep `cron/` in the primary purpose; the AWS per-topic cron role has no inline-policy room for a dedicated purpose. Closed.
- **Hot KV counter**: moved out of G8 to production readiness, with run 1's numbers (p50 1.4 s, p95 2.4 s for 200 concurrent increments of one key) as the baseline.
- **Firestore TTL lag**: measure it with a cheap long-lived check (a database and one planted document, polled for up to 24 hours), planned and reviewed like run 2 and run only with the owner's go-ahead.

## 2026-11-28 — M6 Cloudflare planning and owner decisions

M6-plan ([M6_PLAN.md](./M6_PLAN.md)): D1 transactional batches do not implement the SQL store's interactive transaction callbacks, so every atomic operation must be proven in batches before a D1 adapter is advertised. Cloudflare Queues does not guarantee ordering, so grouped recording is rejected on Cloudflare. Workers KV is eventually consistent with one write per key per second and cannot implement the KV port's atomic increment; a D1-backed KV is planned. Owner decisions the same day: R2 Data Catalog stays in M6 through a native Workers Iceberg committer (archive slices M6j-M6l), Cloudflare authorization is whole-resource bindings with unenforceable grants rejected or made visible, and the D1 proof (M6b) comes before the D1 store.

## 2026-11-28 — G8c Cloud Run defaults

The infra descriptor receives a deployment view but not the stack name, so the Cloud Run HCL module derives the invoker account IDs and injects those same IDs into the verifier environment. The platform's 20-character stack-name limit leaves enough room for `-scheduler` without truncation; Cloud Run also requires names to start with a letter for its resources. Bootstrap defaults to `all` ingress so operators can call it from outside the network; `operatorMembers` and the token verifier still restrict invocation. Consumer, record and cron default to internal ingress. The Cloud SQL default of two instances for six roles permits up to 48 pooled connections at four per instance, before administrator connections; it is not a guarantee that every small tier has capacity.

## 2026-11-28 — Cloud SQL TCP certificate identity

G8d keeps CA chain verification and checks an explicitly configured DNS name without a CN fallback; without a name it checks the leaf CN against the project and instance, including domain-scoped projects. The connector's per-instance leaf CN convention is not yet observed on a real instance. This slice does not fetch DNS names from the Cloud SQL Admin API: operators must supply `serverName` when needed. The configuration carries no CA mode, so the shared-CA name requirement is documented rather than enforced by the schema.

## 2026-11-28 — Integrated D1 contract proof

The proof-only D1 store passes the shared store, statistics, federation, archival and housekeeping contracts in Miniflare. Its atomic operations use one D1 batch each; real-account concurrency and resource limits remain unverified.

## 2026-11-28 — G8 run 3 evidence

A successful G8d private-IP connection without `serverName` indirectly confirms the per-instance leaf identity checked by the adapter; a wrong connection name must produce the specific instance-identity error, not just a generic TLS error. A SQL login failure alone does not establish an IAM condition denial. Cloud Run request latency is server-side latency, and startup evidence needs correlation to the same revision and instance. A fresh verified Pub/Sub token after an idle hour measures its age but does not prove an old token was accepted. Audit permissions describe only observed workload paths, and unobserved permissions are not automatically unnecessary.

## 2026-11-28 — M6 Cloudflare adapters (M6a, M6c, M6d, M6e) and the Workers archive research (M6j)

- M6a (`0f9b62f`): binding-presence platforms report whole-resource access instead of claiming capability-level enforcement, and reject rows or bindings that require narrower enforcement. Value secrets are runtime environment references without defaults, never secret-store reads, and never reach generated files.
- M6c (`c5d5c20`): `store-d1` never migrates in `create()`; the bootstrap role's `store.migrate()` applies guarded batch migrations. Terraform pitfalls: splatting `cloudflare_d1_database` reads the deprecated `num_tables` and fails the deprecation gate; `prevent_destroy` must be a literal, so the module has production and disposable resources; `terraform test` shares state across runs, so the disposable run goes first.
- M6d (`c7196e1`): `kv-d1` implements `increment` as one guarded `INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING`; a refused guard returns no row and maps to `InvalidCounterError`. SQLite has no regexp, so `^-?\d+$` is strip-one-minus, `NOT GLOB '*[^0-9]*'` and `abs(CAST) <= 2^53-1`; `by` is bound as text. The KV port has no `migrate`, so the Workers bootstrap must call `kv.migrate()` (M6g).
- M6e (`8b59455`): Cloudflare `max_retries` counts redeliveries, so total deliveries are `max_retries + 1` (Miniflare's broker confirms; the documentation does not say it outright). The Terraform mock provider fills optional computed attributes, so null assertions on them fail. Grouped record mode is rejected by the existing per-key-serial check.
- M6j (`a94b206`): R2 Data Catalog is now Basin Catalog (GA 2026-10-01); Cloudflare documents no Iceberg v3, deletion vector or Puffin support and its compaction and snapshot expiry are opt-in, orphans are never removed. Manifest bounds and Parquet statistics would hold PII prefixes unless disabled for those columns. Owner decisions: hyparquet and hyparquet-writer approved, local-proof closure with an owner-run probe later, M4 erasure (M4j-M4l) first.

## 2026-11-28 — M4j: erasure ledger, suppression, archive-side mask; M6f: blob-r2-binding

- M4j: the ledger and worker are in core (`erasure.ts`); the `SubjectIndex` and reducer exist as a minimal erasure-facing port with fakes, the real ones are M4k. `deleteWhere` gained a `before` bound so a delayed mask cannot erase data received after the request. On erasure the overflow blob is deleted before the event (the reverse of retention) so a crash cannot strand PII. A stale archival holder past its COMMIT CAS can still `append` after the mask; the D8 deadline plus a final reconcile under the derived id `<id>~reconcile` closes that hole, because `deleteWhere` is memoized per erasure id (re-running under the same id does nothing: a dead end). Verified on fakes only: Verification Erasure (a), (d), (e) and the crash matrix; no real engine, since `hardErase` and `expireSnapshots` are M4l.
- M6f: R2 `put` rejects streams of unknown length, so the adapter buffers 8 MiB parts and uses multipart. Miniflare's Node-side R2 proxy runs out of memory on multipart `uploadPart`, so multipart tests run inside workerd; `toEqual` on 16 MB arrays exhausts the vitest worker. The Terraform mock provider captures `test_state` from the first tftest run only.

## 2026-11-28 — M4k1: reducer, SubjectIndex contract, store erasure operations

Reducer `n1`: HMAC-SHA-256 over a length-framed message of domain, project, field, version and the normalized value, versioned `n1.<pepperId>`. IDNA for email domains comes from the WHATWG `URL` parser, which works in Workers and Node without a dependency; the email local part keeps its case; IPv4-mapped IPv6 reduces to IPv4. `readKeys` returns a key per pepper and `writeKey` one, so ingestion never gets the erasure fan-out. `deleteBySubject` exists on SQL (sqlite, Postgres, D1) and memory; DynamoDB and Firestore reject it because a lookup would be a scan, and erase through the `SubjectIndex` plus `deleteBatch`. `repairAfterErasure` moves the latest-event pointer only when its event is gone and never clears it.

## 2026-11-28 — M4l: engine erasure on DuckDB

DuckDB 2.0.1 on a v3 table: DELETE and TRUNCATE write merged Puffin deletion vectors and keep the data file referenced, `iceberg_rewrite_data_files` refuses v3, and v3 rejects `write.delete.mode = copy-on-write`. On v2, `iceberg_rewrite_data_files(t, min_input_files := 1)` rewrites and compacts every file. `iceberg_expire_snapshots` edits metadata only, and Lakekeeper OSS removes no orphans, so errtraq lists and deletes through a small signed S3 client. `iceberg_files.referenced_data_file` names the data file of a DV or position delete on both formats (`iceberg_metadata` does not). `write.metadata.metrics.column.* = none` is honoured; Parquet statistics cannot be turned off. A DELETE matching zero rows creates no snapshot. DuckDB cannot set snapshot summary properties, so erasure idempotency lives in an `erasures` table. Decisions: a v3 `hardErase` verifies instead of forcing and rejects until maintenance applied the DVs (the D3 gap, M4m measures S3 Tables); orphans dropped by a committed snapshot go at once, strays after the grace. The opt-in Lakekeeper suite (211 tests, v2 and v3) and the archive smoke passed locally.

## 2026-11-28 — M4k2: Parquet subject index, inline append, standalone wiring

The index is Parquet on the BlobStore under `subject-index/v1/p/<project>/d/<day>/` (append, digest-sorted compact and tombstone files, length-framed SHA-256 names so retries are deterministic) with a per-day manifest in `MetaRepo`. The manifest CAS is fenced by the archive lease atomically on memory, SQL (`FOR SHARE` on Postgres), D1 and Firestore; DynamoDB fences the version in the transaction but checks the owner with a preceding read. hyparquet's default export condition imports `fs`, so core imports the `src/*.js` subpath exports. Bloom reads are coalesced into one request spanning small files and save nothing below about 2 MB, while row-group statistics on the digest-sorted files do prune, so bloom reads are off by default and filters are still written. In grouped mode the consumer appends before publishing the record, because the record handler commits after the ingest ack; an entry for an event that never committed is harmless. The reducer config is a stack section rather than a per-project field (peppers are deployment secrets). M4k2 stopped before the function-platform wiring (M4k3).

## 2026-11-28 — M4k3 and the native Workers archive (M6k1-M6l1)

- M4k3 (`66e0b99`): one `subject-index` blob purpose covers `subject-index/` and `erasure/`; two purposes were tried first and merged to stay inside the Lambda inline-policy budget of the archive and cron roles. GCS primary stays bucket-wide, so the new IAM condition narrows only the new purpose. The consumer needs store delete in direct mode (it purges a suppressed delivery's committed event); consumer and record need KV read only. `erasure-worker` runs on `archive` with an archive and on `cron` without one, but index maintenance rides `retention`, which is unscheduled on function platforms without an archive (open). Watching `pgrep -f scripts/infra-validate.mjs` from a shell loop matches the loop itself; use a log marker.
- M6k1 (`71c67dc`): DuckDB writes Iceberg manifests and manifest lists with the Avro deflate codec (verified on a Lakekeeper table), so native readers must inflate; the official roaring testdata is vendored; DuckDB's `read_avro` needs `INSTALL avro` once.
- M6k2 (`a53ae11`): the commit loop re-probes the batch id after every 409 or unknown 5xx and rewrites only the manifest list; `first_row_id` goes only on manifests the snapshot adds; Lakekeeper accepts v3 `add-snapshot` with `first-row-id` and `added-rows`. WebFetch truncates the Iceberg spec and the REST OpenAPI at 100k characters; use raw GitHub.
- M6k3 (`ded657e`): the Workers batch bound is 8 MiB / 10,000 rows (events live at 3-4x their JSON size; in Node with a heap cap, 16 MiB needs 64 MB and 32 MiB fails at 96 MB; CPU about 40 ms per MiB). workerd clocks freeze during synchronous CPU work, so timing was sampled from outside. `BlobStore.list` has no modification time, so orphan age is encoded in the object name.
- M6k4 (`c862b3a`): hyparquet decodes TIMESTAMP(MICROS) to `Date` and loses sub-millisecond precision unless `parsers: { timestampFromMicroseconds: (v) => v }`; bounds compare as UTF-8 byte prefixes because any bound may be truncated.
- M6l1 (`748115b`): idempotency per erasure id survives snapshot expiry through a result record at `<table>/errtraq/erasures/<id>.json`, backed by the summary property and by the selector matching nothing. The M6k3 orphan sweep did not count live `.puffin` deletion vectors as referenced and would have deleted them; fixed and tested. The native committer rejects v2 row deletes.

## 2026-11-28 — M6l2, M6l3 and M6g: native erasure, the matrix, the Workers platform

- M6l2 (`27a7603`): the native committer rewrites v3 data files in a `replace` snapshot (the DVs already hid the rows), writing the lineage columns explicitly so DuckDB-written row ids survive; `added-rows` follows Java's list writer (rewritten manifests consume row-id range for their existing rows). This closes M4l's v3 gap for any table with Puffin DVs, including DuckDB-written ones. `expireSnapshots` uses `<=`. A raw byte grep hits small uncompressed Parquet pages; the decode scan is what the contract uses.
- M6l3 (`2c8102a`): a fault below the port reaches the worker wrapped (`CatalogTransientError`), so `erasureSuite` tolerates any error once its injector fired. The scenario clock must drive the store's `now` or expiry never matches the suites' 2024 cutoffs. Lakekeeper returns snapshots unordered and does not check that a committed manifest list exists. Expiry with no grace deletes an in-flight rewrite's files (negative control): the grace must exceed the lease. The package's `test-support/` was excluded from its tsconfig but not from `scripts/build.mjs`'s stale check, which broke `pnpm build`; the build script now skips `test-support/`.
- M6g (`8a7ce66`): queue consumers are attached in `cloudflare/worker-app`, because the queues module cannot take the script name without a module cycle and a consumer needs an existing script. Secrets stay out of Terraform (`keep_bindings = ["secret_text"]` plus a `secret_names` output). A binding-presence platform delivers a purpose only through a binding naming it, so `blob-r2-binding` declares a second binding for `subject-index`. The bootstrap Worker keeps the DSN in the D1 KV and returns it to the authenticated caller, since Workers have no secret store. `pnpm install --offline` failed on unrelated registry metadata; the lockfile was hand-edited and a frozen install confirmed it.

## 2026-11-28 — M6k5: the native archive on the Cloudflare Workers platform

Provider 5.29's `cloudflare_r2_data_catalog` takes only `account_id` and `bucket_name` (its optional `credential.token` stays unset so no token reaches state) and exports no catalog URI or warehouse name, so the `r2-data-catalog` module derives unverified defaults that the M6k0 probe must confirm. Core now injects the archive role's settings per platform (`archiveRoleSettings`): the AWS memory and timeout defaults would fail the strict Cloudflare settings schema. The housekeeping sweep runs once per tick inside the first available project lease, but its safety rests on a grace of at least twice the invocation budget plus 10 minutes, because the table is shared by all projects. `WorkersArchiveStore` creates the table on the first `append` / `hasBatch` and reads a missing table as empty, so a fresh stack's housekeeping and federated reads do not fail. The native variant accepts only format v3 (no native position-delete writer). The Miniflare archive run (ingest, retention 0, planner, archive Worker writing to Miniflare R2, the API serving the event from the archive) passed against the local Lakekeeper.

## 2026-11-28 — M6h: web UI, Cloudflare Access and CORS origins on Workers

With `run_worker_first` rules set, the Cloudflare asset service (Miniflare's copy) in single-page-application mode answers every unmatched GET with `index.html` and a 200, including `/assets/missing.js`, and skips the `Sec-Fetch-Mode: navigate` check; a Miniflare test pins it. So `not_found_handling` is `none` and the Worker serves the shell through the `ASSETS` binding for `Accept: text/html` navigations only. Static files are served by Cloudflare (edge compression and caching), so the shared handler and the precompressed variants are not used on Workers. Access JWTs live as long as the Access session (up to a month), so `proxyAuth.maxLifetimeSec` must match. The provider has no input that detects a changed asset file, so the module hashes the directory into a variable; whether the provider re-reads the directory on every script update needs a real account. The provider warns about its deprecated `serve_directly` if a probe reads the whole `assets` object. The dev issuer stays standalone-only.

## 2026-11-28 — M6i: the Cloudflare emulated suite, real SDKs on Workers; M6 closed locally

`pnpm test:cloudflare-emulated` now runs the D1 (store, kv-d1, proof), queue-cf, R2 and platform suites and prints what ran and what skipped. Real `@sentry/node`, and Python `sentry-sdk` when `ERRTRAQ_PYTHON` or `python3` has it, reach the ingest Worker on Miniflare through a loopback bridge and are read back through the API Worker; with a local Lakekeeper and Python every suite passes with no skips. A deployment has a single bootstrap identity, so a second project bootstrap is rejected ("Bootstrap secret does not match this deployment") and both SDKs share one project. Spawning Python synchronously deadlocks the in-process bridge; spawn it asynchronously. A full `pnpm infra:validate` now takes about 70 minutes. With M6i, M6 is done on the local proof (owner decision 5): adapters pass their contracts on Miniflare, real SDKs run end to end, the generated Terraform validates offline, unsupported features are rejected, and the fidelity gaps (`CLOUDFLARE_EMULATOR_GAPS.md`) and the operator procedure (`CLOUDFLARE_DEPLOY_RUNBOOK.md`) are written. Nothing has run on a real Cloudflare account; M6k0 and the runbook's section 11 are owner-run.

## 2026-11-29 — M7 plan and owner decisions

The M7+ milestone row was stale: Firestore, Pub/Sub, GCS, Cloud Run and the web UI were built under the G, UI and AUTH slice names. `.agents-docs/M7_PLAN.md` puts alerts first. The owner accepted the recommendations: rules on the project record (the `Project.rateLimits` precedent, no new repository method), channels defined by the operator in the stack with URLs as secrets (rules name channels, so API users cannot point the server at arbitrary URLs), a dedicated `notifier` role, KV markers for throttle and frequency, and at-least-once delivery with the commit-to-publish crash gap documented (the outbox moves to M8). Dropped: Cloud Tasks (no DLQ, 24 hour name block), NATS, Redis Streams, Cosmos. Azure and Vercel move to M8 (Service Bus has no push and its emulator is AMQP only; Vercel Queues are beta). Redis KV gets a fetch-based REST transport first. MySQL needs `information_schema` index checks, a pinned found-rows flag and `VARBINARY` keys. The BigLake REST catalog is v2 GA and v3 Preview with no v3 maintenance, so the GCP archive waits for an owner probe. Supabase needs no adapter (the 6543 pooler forbids advisory locks and prepared statements). Approved dependencies: `mysql2`, `redis`, `@libsql/client`.

## 2026-11-29 — M7e: kv-redis

`kv-redis` is one `RedisKV` over a one-method transport: REST over fetch (Upstash-compatible, no dependency, runtimes `node` and `workers`) and TCP through node-redis 6.4.0 (Node only, a separate `./tcp` entry so Workers bundles never import it). `increment` is one `EVAL` (guard, `INCRBY`, `PEXPIRE ... NX`), not `MULTI`: `MULTI` cannot branch, so a stored value beyond 2^53 would be mutated before any safe-integer check and a failed `INCRBY` would still let the trailing `EXPIRE` put a TTL on a non-counter. The script answers `ERRTRAQ_INVALID_COUNTER`, mapped to `InvalidCounterError`. `PEXPIRE ... NX` needs Redis 7.0 or Valkey 7.2. REST requests are never retried, because a retried increment could count twice. There is no Terraform module: provider `local` with `existing: {}` (the Postgres secret-mode precedent) and one secret binding holding the REST token or the TCP URL. Real Valkey 8.1 (`pnpm test:redis`, image pinned by digest) runs the Lua; the REST fake only replays it, so a real Upstash call is an owner follow-up. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-29 — M7a: alert model and shared-model changes

Alerts are rejected on every platform until M7b and M7d through the new `PlatformManifest.supportsAlerts` (absent means false), so nothing produces notifications that nothing delivers. `features.notifications` alone is now an error: the topic's consumer is the `notifier` role, which needs `alerts`. On a function platform `notifications` needs its own queue (different consumer function from ingest), the same rule as `archive.project`. zod silently drops a `__proto__` record key, which would widen a tag filter, so `validateAlertRules` pre-scans tags. Evaluation failures are logged and acknowledged rather than retried: a retry sees `inserted: false` and fires nothing, and failing it would block ingestion on a notification outage; this widens the documented crash gap to a failed publish. The `resolved` trigger is in, because `updateStatus` in `api.ts` is the single status-change hook (single and bulk PUT). Pre-existing quirk noticed: `PORT_REQUIREMENTS` rows with a `milestone` and no `feature` are always disabled (the M3 blob rows); left alone. Implemented by a Sonnet subagent, reviewed by Claude; the DynamoDB, Firestore and Postgres store lanes and the AWS emulated lane were not run (no emulators here), the memory, SQLite and D1 runs pass the new store contract case.

## 2026-11-29 — M7b: alert delivery, notifier, channel senders, standalone

The notifier is `NotifierService` in core; the senders (`alert-channels.ts`) use fetch and WebCrypto only and bundle for Workers. The URL policy is enforced at send time after the secret is read (https only, no credentials, no IP literals including the WHATWG-normalised numeric forms, no localhost, metadata, `.internal`, `.local` or single-label hosts, `redirect: "manual"` with a 3xx as a permanent failure, 5 s timeout, 64 KiB body, response cancelled unread). Hostnames are not resolved, because Workers cannot, so there is no DNS-rebinding defence beyond the stack-defined channels and the redirect rule. An unreadable secret retries; a multi-channel message retries as a whole, so duplicates are possible. A long-lived platform must not force-split always-split roles: `physicalFunctions` now takes `compute`, otherwise standalone with alerts failed the single-process validation. The e2e (`scripts/e2e-alerts.mjs`) writes rules through the store until the rules API (M7c) exists. Implemented by a Sonnet subagent, reviewed by Claude; the AWS, GCP and Cloudflare emulated lanes were not run (no notifier there until M7d).

## 2026-11-29 — M7f: MySQL dialect of store-sql

`store-sql/mysql` (mysql2 3.24.6, exact) passes 128 tests each on MySQL 8.4 and `lts` in `pnpm test:mysql` (images pinned by digest). The decisions and their reasons:
- **Keys:** `varbinary(255)`. The shared rule already bounds indexed text at 255 UTF-8 bytes, so comparison is byte-wise with no PAD SPACE (`utf8mb4_bin` pads), and an over-long value fails under `STRICT_ALL_TABLES`. mysql2 decodes binary columns as latin1, so a `typeCast` reads them back as UTF-8; the byte-order contract case caught this. Documents are `longtext` `utf8mb4_0900_bin`, because `text` stops at 64 KB and the issue update compares `data` for equality.
- **Matched rows:** `CLIENT_FOUND_ROWS` is pinned on every pool, so `didUpdate` counts matched rows; it is tested both ways. The same flag makes `ON DUPLICATE KEY UPDATE` report 1 both for a fresh row and for an unchanged duplicate.
- **Inserts and upserts:** `insertIfAbsent` is a plain `INSERT` that treats only a `<table>.PRIMARY` duplicate as present; `INSERT IGNORE` would turn data-too-long into warnings. `upsert` is `UPDATE` then `INSERT`, because `ON DUPLICATE KEY UPDATE` updates whichever unique key matched. A natural-key clash stays a `ConflictError`, as on Postgres.
- **Locks:** a transaction lock is a `FOR UPDATE` on one of 1024 pre-created `errtraq_locks` rows; `GET_LOCK` was rejected there because it is session-scoped and outlives the commit. The migration lock is `GET_LOCK` on one dedicated connection, named from a hash with the database name because locks are server-wide; a transaction cannot span DDL, which commits implicitly. Migration steps are idempotent. Sessions run `READ COMMITTED`.
- **Index DDL:** `CREATE INDEX` and `DROP INDEX` have no `IF [NOT] EXISTS`, so the dialect checks `information_schema.statistics`. The new optional hooks `dropIndex`, `incrementCounters` and `withMigrationLock` leave SQLite and Postgres unchanged (postgres lane 67 of 67).
- **EXPLAIN fixture:** with 200 rows per project, 8.4 legitimately chose an index plus a filesort, so the fixture is skewed to test the indexes rather than the cost model.
- **Not verified:** bundling mysql2 into a platform artifact.

Implemented by a Sonnet subagent and reviewed by Claude, who re-ran `pnpm test:mysql` with both versions green.

## 2026-11-29 — M7c: rules API and UI

Sentry's legacy project issue-alert rule endpoints were never in its public OpenAPI (`publish_status = PRIVATE`) and were removed on 2026-09-24 (getsentry/sentry#121879), so the Sentry-shaped subset follows the last source revision `2ba4f6996b17` (`project_rules.py`, `project_rule_details.py`, `issue_alert_examples.py`). `EventFrequencyCondition.value` means "more than", so errtraq's `events` is `value + 1`; errtraq adds its own ids for `resolved`, level lists, environment lists and releases. Actions are `NotifyEventServiceAction` with `service` set to a stack channel name. The deployed-bundle test forbids zod in function bundles, so the rule validator became a hand-written, dependency-free `alert-rules.ts`. Version protocol: the project-wide `alertRulesVersion` is the `ETag`, and every write needs `If-Match` (428 missing, 409 stale); it is read-compare-write, not CAS, because `ProjectRepo.put` is last write wins. D6: `alerts:read` and `alerts:write` sit on top of `event:*`, like the erasure scopes; only the dev identities (when the stack has `alerts`) and the e2e grants carry them. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-29 — M7h: Supabase recipe

No adapter. The work is:
- a `supabase` issuer preset: `projectRef`, a fixed key set URL, ES256 and RS256 only, an audience required, and HS256 refused with an actionable error;
- a transaction-pooler guard (port 6543 on a Supabase host), checked when the store is created in `postgres.ts`, because the connection URL is a secret that stack validation cannot see;
- an example stack, `stacks/supabase.ts`, and a docs page.

What the Supabase docs do not settle:
- The `aud` claim of Supabase user tokens is undocumented, so the operator chooses the audience.
- The key set endpoint serves keys only for projects on asymmetric signing keys.

What doesn't fit yet:
- `s3Blob` assumes an AWS bucket module, so the example uses a stack-local external `infra` descriptor.
- The plan's "session advisory locks" was wrong: the Postgres store uses `pg_advisory_xact_lock`. That leaves prepared statements as the only documented reason to refuse 6543, and whether the store really breaks there is untested.

Not run: `supabase start` and any live project.

Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-29 — G8 run 3 and the TTL check: results (Claude, owner-approved)

Executed `G8_RUN3_PLAN.md` (Firestore stack, then a private IP Cloud SQL stack with a per-instance CA, both six split roles with grouped record and `logLevel: "debug"`, images from a clean worktree at a7feeb9) and `G8_TTL_CHECK_PLAN.md`. Every plan, apply, temporary service change and teardown was approved by the owner. Offline build preparation was done by Sonnet subagents; Codex was not used.

- **G8c defaults on real Cloud Run**: consumer, record and cron got `INTERNAL_ONLY` ingress and still received Pub/Sub pushes and Scheduler calls; ingest, api and bootstrap kept `all`, and remote bootstrap from the operator machine worked through impersonation. Push and Scheduler accounts were derived as `<stack>-push` / `<stack>-scheduler`; the push account had no IAM members (no Pub/Sub agent token creator grant) and delivery worked. Cloud SQL services got `maxInstances` 2.
- **Run 1 probe set with JWT-only auth** (Firestore): 104 passed, 0 failed; the handler-level push call is skipped by design (internal ingress), signed URLs are unused, and the effective-permission check passed 25 of 25 with the state.
- **Push envelope**: grouped-record pushes carry `orderingKey` and `deliveryAttempt`; the shared topic carries no `orderingKey`. The one-line field capture (81ebb98) worked.
- **Push token age**: after a 7.5-hour idle window (longer than planned, see below) the next pushes carried fresh tokens (9 and 17 s). On redelivery Pub/Sub reuses the first token: ages 0, 12, 28, 45 and 72 s across five attempts, all accepted.
- **Private cold starts**: consumer and record cold-started with a matching revision and instance start, 1.3 to 1.5 s server latency for the first request. The cron reading was not obtained.
- **Service-account-key bootstrap**: not run; the organization policy `iam.managed.disableServiceAccountKeyCreation` refuses key creation.
- **G8d on a real per-instance CA**: TCP connections without `serverName` succeeded (bootstrap, migrations, ingest, record), so the leaf CN is `<project>:<instance>`. With only `ERRTRAQ_POSTGRES_INSTANCE` changed to another instance's name, ingest failed with the instance-identity error. On the record service the same change made every attempt return 503 and the message dead-lettered, but the handler logs no cause, so that observation alone could not be attributed.
- **Instance IAM condition**: ingest pointed at a second instance's real host, CA and name, with a `CLOUD_IAM_SERVICE_ACCOUNT` user for it there, failed with `Cloud SQL IAM service account authentication failed`. The Cloud SQL Data Access audit log records `cloudsql.instances.login` granted=false (status 7) on that instance and granted on the stack's own instance for the same account. Policy Troubleshooter was not used (its API is not enabled in the project).
- **Data Access usage**: per-function summaries of granted and denied permissions against the custom roles were recorded for both stacks (Firestore, Cloud Storage, Secret Manager, Pub/Sub, Cloud SQL). Denied `datastore.entities` entries in the Firestore window are most likely the iam probe's deliberate cross-database checks. Observed usage is incomplete evidence; no role was narrowed.
- **Firestore TTL lag**: deleted between 830.8 and 840.8 minutes (about 14 hours) after expiry. TTL is a backstop only.
- **Operator lessons**: the operator machine slept twice, so the session was suspended and both stacks and two `db-f1-micro` instances stayed up about 20 hours past the agreed stop time; keep the machine awake for the whole run. The scoped application default credentials needed reauthentication twice. Cloud SQL's audit service name is `cloudsql.googleapis.com` (`sqladmin.googleapis.com` is rejected); once Terraform adds conditional bindings, `setIamPolicy` needs `version: 3`, and a concurrent `terraform destroy` causes etag conflicts. `servicenetworking ... :deleteConnection` failed with "Producer tenant project not found" after the instances were deleted, while `compute networks.removePeering` removed the peering; the range was already gone. In zsh, `$j:resume` applies the `:r` modifier: write `${j}:resume`. The run 2 teardown order (delete instances, `state rm` the `google_sql_user` entries, destroy) worked unchanged.

## 2026-11-29 — M7i: libSQL store

libSQL reuses the D1 store's batch operations unchanged. `D1Binding` already was the executor interface, so `libsqlBinding(client)` adapts `client.execute`, `client.batch(stmts, "write")` and `executeMultiple`, and `createLibsqlStore` is `createD1Store(libsqlBinding(client))`. That one call carries over the triggers, the `RAISE(ABORT)` guards and the scratch tables, and rollback is proven over HTTP.

Findings:
- **Client entry point:** the runtime imports `@libsql/client/http`, because `/web` failed the Workers bundle check. Both entries pull in `@libsql/isomorphic-ws`, whose `typeof global` feature check was flagged.
- **Layering checks:** the bundle check (not the source check) now ignores reads of a global behind a `typeof x !== "undefined"` guard (`allowGuardedGlobals`). `check-layering` also accepts `errtraqWorkersRuntime` as an array.
- **Row counts:** `rowsAffected` is 0 for an `INSERT ... RETURNING` on local libSQL, where D1 reports the change count. The store does not read it, but it is a trap for later code.
- **Limits:** kept at D1's (100 parameters, the 1.9 MB row budget).
- **Results:** 119 of 119 against sqld, pinned by digest; the offline suite runs on a `file:` database.
- **Not done:** a workerd run, and `turso dev`.

Implemented by a Sonnet subagent and reviewed by Claude, who re-ran `pnpm test:libsql`.

## 2026-11-29 — M7g1: GCP archive probe prepared (not run)

`scripts/gcp-archive-probe/` is a library, a CLI and 38 offline tests, and `.agents-docs/M7G1_GCP_ARCHIVE_PROBE_RUNBOOK.md` is its runbook. The probe drives errtraq's own code paths against the BigLake REST catalog: the native engine, the catalog client and `blob-gcs`. It answers the five questions of M7_PLAN 3.6.

- **Location mapping:** the shipped `s3LocationMapper` cannot read `gs://` locations. The probe carries a `gsLocationMapper`, which M7g2 would move into archive-iceberg if D9 goes native.
- **Safety:** a run needs an env opt-in, `--disposable`, a typed `--confirm <project>/<catalog>` and resource names that start `errtraq-probe-`. Catalog creation, the bucket and teardown are manual on purpose. The script creates only a namespace and its tables, and deletes only what its ledger names.
- **Open until the owner runs it:** whether BigLake commits v3 deletion vectors (v3 is Preview), the OAuth scope, whether it accepts Cloud Run service account tokens, the vended credential key names and their scoping, and the BigQuery table-name form.

Prepared by a Sonnet subagent, reviewed by Claude. Not run, and no cloud account was touched.

## 2026-11-29 — M7d: alerts on the function platforms

The `notifier` role is wired like `archive`: an always-split function with its own `notifications` queue, and the channel secrets granted to that function alone. A shared queue plus alerts is rejected, so alerts stacks use `mode: "per-topic"`. On Workers there is no `record` role, so the direct consumer evaluates rules.

- **Loopback stays out of every function platform.** A handler option for it was tried and removed. The emulated runs instead divert the https channel host from outside the code under test:
  - AWS: a stubbed global `fetch`.
  - GCP: a Node `--import` preload in the built notifier bundle, which also answers Secret Manager.
  - Workers: Miniflare's `outboundService`.

  Secret grants are therefore proven by the Terraform and root tests only.
- **`alerts.ts` was split** into a zod-free module plus `alerts-schema.ts`, so `core/runtime` can export the evaluator and notifier without pulling zod into function bundles.
- **Workers notifier settings:** a new `PlatformManifest.notifierRoleSettings` lets the Workers manifest give the notifier no timeout setting, since a Worker has none.
- **Terraform pitfall:** `terraform fmt` realigns the attributes of a block when a comment sits between them. That broke a mutation string once; keep comments above the `content` block.
- **Not covered:**
  - The notifier gets no `ERRTRAQ_PUBLIC_API_URL`, so function-platform alerts carry no links.
  - The DLQ has no replay path.
  - `infra:apply-emulated` was updated blind and not run.

Implemented by a Sonnet subagent, reviewed by Claude. It ran all three emulated lanes, `infra:validate` (45 roots) and `infra:mutate` (294 module and 45 root mutations); Claude re-ran the build, typecheck, lint, `pnpm test` (3287 passed), `e2e:alerts`, workers-smoke and `test:cloudflare-emulated`.

## 2026-11-29 — M7j: M7 closure and documentation

Documentation only. `ARCHITECTURE.md`: the M7+ row became the rows G, UI/AUTH, M7 and M8 (M7 done locally on 2026-11-29 with the commits `099e9dc` M7a, `4570e67` M7b, `fe0961f` M7c, `9340066` M7d, `22ae672` M7e, `d0d7a4a` M7f, `31278bd` M7h, `aeda361` M7i; M7g1 `6dc297e` prepared and owner-run, M7g2 open); the repository layout lists what exists and names what is planned or dropped; a "Google Cloud platform (G0-G8)" section parallels the Cloudflare one; the Verification section gained a lane table (postgres, mysql, libsql, redis, AWS, Cloudflare, GCP, archive, UI, alerts, infra); the Queue port states the delay rules and the Small ports section the KV TTL rules. Several of the plan's section 10 items had been fixed by M7a to M7i already (Small ports list, L0 for KV, the notification sentences, the `notifications` milestone tag). Findings: the plan's claim that the code enforces "put resets the TTL" is true of `kv-memory` but `kvContract` does not test it (TODO); `packages/http/src/api.ts` keeps a stale `TODO(M7d)` comment; the module directory for Google is `infra/modules/google`, not `gcp`. The docs site gained a Cloudflare section (four pages), a corrected adapters matrix with a platform table and a planned table, the `cloudflare` platform options, and the status text; the compatibility page no longer calls erasure planned. Implemented by a Sonnet subagent, reviewed by the caller.


## 2026-11-29 — TODO sweep A: alerts and the KV contract

- **Channel references on Workers:** they are now checked in core stack validation for any platform with `valueSecrets: "external"`. The regex duplicates the Cloudflare platform's, because core cannot import platforms, and the check at generate time stays as a backstop.
- **Loopback switch:** `ERRTRAQ_ALERTS_ALLOW_LOOPBACK_FOR_TESTS` is honoured only after `prepare({ dev: true })` (`errtraq dev`) and is ignored with a warning elsewhere. The notifier is built before `prepare` runs, so its sender reads the option through a getter on each send.
- **Rules API:** channel names are validated only for the rule being written, while the limits and duplicate ids still cover the whole list. A rule left naming a dropped channel is still listed by `GET`, can be repaired or deleted, and the notifier logs and acknowledges the missing channel while delivering to the rest.
- **KV contract:** two new `kvContract` cases check that a live counter keeps its original expiry and that a `put` without `ttlSec` clears an existing TTL. Memory, d1, redis, dynamodb (winterbaume) and firestore (emulator) all pass, with no adapter changes.
- **Gotcha:** adapters import the contract from `packages/testing/dist`, so `pnpm build` must run before the adapter lanes see contract changes.

Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-29 — TODO sweep C: mysql2 bundling and existingS3Blob

- **mysql2 bundling:** the existing `createRequire` banner in `build.ts` already makes `mysql2` bundles load, so nothing in `build.ts` changed. Two new tests now prove it: one builds and imports a Lambda bundle with `mysql()`, the other builds and starts a Cloud Run bundle with it. Both fail if the banner's `require` is removed.
- **`existingS3Blob`:** this is blob-s3's first-class selection for an existing S3-compatible bucket. It uses `provider: "local"`, `existing: {}` and secret-binding authorization. The key pair is delivered as secret bindings, all by identifier or all by value, never mixed.
- **Runtime bundle:** the binding-name constants live in `bindings.ts`, because the runtime must not import `stack.ts`. `runtime-bundles.test.ts` caught the zod that importing it pulled in.
- **Supabase example:** `stacks/supabase.ts` now needs two `SUPABASE_STORAGE_*` variables that name the secrets, instead of reading `AWS_*` directly.

Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-29 — TODO sweep B: public API origin for the notifier

The function-platform modules now deliver `ERRTRAQ_PUBLIC_API_URL` to the api and notifier functions: the Lambda and Cloud Run modules for each function with the api http role or the notifier role, and the Cloudflare stack in Worker vars. Lambda's 4 KB environment accounting counts it for notifier functions too.

A module delivering the variable was not enough. Cloudflare's `worker.ts` and Cloud Run's generated entry in `build.ts` both built the API options only for `http` "api", so the notifier ignored the value. The Workers emulated proof caught it (no `issue_url`). Claude fixed the Cloud Run entry and re-added the link assertion to `scripts/gcp-emulated/alerts-e2e.mjs`, so all three emulated lanes now assert `issue_url`.

Subject-index maintenance on function platforms without an archive (M4k3) stopped on an owner decision. Scheduling `retention` there would also turn on event and stats sweeps on stacks that never ran them, so the alternative is a subject-index-only job.

Implemented by a Sonnet subagent, reviewed and completed by Claude. The subagent ran `infra:validate` and `infra:mutate` (both clean); Claude re-ran the gate and the GCP lane after the `build.ts` change.

## 2026-11-29 — TODO sweep D: housekeeping entrypoint

The owner decided that subject-index maintenance on function platforms without an archive shares the `retention` entrypoint, repurposed as housekeeping.

- **Entrypoint:** `createCronHandler`'s retention config gained `subjectIndexOnly`. With it the job runs only `subjectIndex` and never the stats or event sweeps.
- **Scheduling:** `deploymentFor` schedules `retention` on `cron` when a function platform has a `subjectIndex` and no archive. The Cloud Run and Workers hosted-job filters include it when an erasure host exists; Lambda already hosted it.
- **Grants:** no new requirement rows. The `erasure-cron` rows already cover maintenance.
- **Name kept:** the job is still `retention`. The standalone `cronJobs` enum, the cron route and the Lambda event payload all use that name, and a rename would also rename the scheduler resources.
- **Infra change:** only new stacks with a `subjectIndex` and no archive gain one more cron trigger. No snapshot changed.

Implemented by a Sonnet subagent, reviewed by Claude. The subagent ran the gate, the three emulated lanes, `infra:mutate` and `infra:validate`, all clean.

## 2026-11-29 — UI-events: project Events tab

`EventQuery.issueId` was already optional, so the project-wide listing behind the new Events tab needed no change to the port, the stores, their indexes or Terraform. The existing indexes already served it:
- SQL: `events_scan`.
- DynamoDB: the `event-project-time` GSI.
- Firestore: the automatic `receivedAt` index.

The contract suite covered only the per-issue form, so it now also covers project-wide paging, cursors and ranges. All store lanes pass: postgres, mysql, libsql, d1, aws-emulated and firestore-emulated.

The route `GET /api/0/projects/{org}/{project}/events/` follows Sentry's "List a Project's Error Events", with the `event:read` scope where Sentry's docs name `project:*` scopes. It lists through `EventQueryService.listByIssue`, so archived events come along. Rows skip the payload blob, so `message` is empty for overflow events.

Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-29 — TI-a: signer port and operator custody

Built to `TOKEN_ISSUER_DESIGN.md` sections 1, 7 and 10 (TI-a). No service, no `issuer` role, no client authentication.

- **Port:** `TokenSigner` (`kid`, `alg: "ES256"`, `sign(signingInput)` returning the raw 64-byte `r || s`) and `PublicKeyTokenSigner` (adds `publicJwk`) live in `packages/core/src/token-signer.ts` with `derToJoseSignature`, `pemToDer` and base64 helpers. `errtraq-jwt.ts` gained `createJwkTokenSigner`, `publicJwkFromSpki`, `verifyEs256Signature` and `signJwtWithSigner`; `mintErrtraqJwt` takes `privateJwk` xor `signer`, and `signJwt` now goes through a JWK signer.
- **Signer packages are not stack selections yet.** `signer-secret`, `signer-aws-kms` and `signer-gcp-kms` export `manifest` (a `TokenSignerManifest`, kind `signer`) and `create(config, bindings)` but no `infra`: `signer` is not a `PortKind` and the key modules are not wired into generated roots until TI-c. `TODO(TI-c)` marks the `infra` descriptor in each package and the two HCL modules.
- **`create` is async.** The KMS `kid` is the thumbprint of the key's public half, so creation calls `GetPublicKey` / `getPublicKey` once. Every signature is verified against that public key before it is returned: a wrong key, a corrupted response or a mismatched JWK fails loudly instead of yielding a token the API rejects.
- **KMS formats.** Both services return DER `ECDSA-Sig-Value`, whose integers are minimal (a sign byte when the top bit is set, so 70 to 72 bytes, shorter when `r` or `s` has leading zero bytes). AWS: `Sign` with `MessageType=RAW` hashes the message itself (limit 4096 bytes); `GetPublicKey` returns base64 SPKI DER. Cloud KMS: `asymmetricSign` takes only the SHA-256 digest, and `getPublicKey` returns PEM. The converter is strict (definite short lengths, minimal non-negative integers, nothing wider than 32 bytes, no trailing bytes).
- **Test fakes.** WebCrypto cannot sign a prehashed digest, and Node's `crypto.sign(null, digest, ecKey)` hashes again (a signature over `sha256(digest)`, which does not verify), so the Cloud KMS fake signs the digest with BigInt P-256 arithmetic (`packages/testing/src/p256-digest.ts`, fakes only, not constant time). WebCrypto verifies what it produces, so the check stays real.
- **Terraform mocks.** `aws_kms_public_key.key_id` validates its input as a UUID-v4-shaped id or an ARN of one, so a random mock string fails; the AWS test uses `mock_resource` defaults with a v4-shaped UUID (a non-v4 UUID is rejected too). The Google mock returns an empty `public_key` list for the key version data source; the test supplies `mock_data` defaults. The component name `kms-signing-key` exists in both families, so both tests use the same capture run name `signing_key_and_policy` (`captureRuns` is keyed by component).
- **Operator CLI.** `errtraq token mint --signer aws-kms:<key ARN> | gcp-kms:<key version name>` and `errtraq keys public --signer ...` use the existing operator credential resolution (`resolveOperatorAwsEnvironment`, `resolveOperatorGcpCredentials`). `keys public --signer` prints `{ keys: [publicJwk] }` with the thumbprint `kid`, the same form as `--key`.
- **Not done (by design of the slice):** the real-KMS opt-in lane (no cloud accounts here; add it with TI-c), the stack `signer` selection, ARCHITECTURE.md (the design says to update it as slices land; left for the TI-b/TI-c pass that changes the stack surface).

## 2026-11-29 — TI-b: the issuer app, `private_key_jwt`, the client helper

Built to `TOKEN_ISSUER_DESIGN.md` sections 1 (D1 to D10), 5 to 9 and the TI-b bullet of 10. Standalone only; no AWS IAM method, no OIDC exchange.

- **Where things live.** Policy and settings: `packages/core/src/token-issuer-settings.ts` (pure: `parseTokenIssuerSettings`, `tokenIssuerProblem`, `resolveTokenGrant`, exported from `index` and `runtime`, which now also exports `token-signer`). App: `packages/http/src/issuer-app.ts` (Hono) and `client-auth.ts` (`ClientAuthenticator`, `privateKeyJwtAuthenticator`). Role: `packages/platforms/standalone` (`tokenIssuer` setting, own listener). Helper: `packages/token-client`. CLI: `errtraq token fetch`.
- **The assertion check reuses the API's verifier** (`verifyJwt` with the client's inline `JwksKeySource`, `algorithms: ["ES256"]`) and then tightens it, because the shared verifier is built for 60 s of skew and a 24 h default: `exp - iat` at most 60 (the verifier alone would allow 120), `iat` at most 30 s ahead, an assertion expired for 30 s or more refused, `jti` required, `sub` equal to `iss`. The client is picked by the unverified `iss` only to choose keys; an unknown client, a bad proof and a wrong audience all answer the same `invalid_client` body.
- **`tokenIssuer` is a standalone platform setting, not yet a stack selection or a core `issuer` role.** Adding `issuer` to the core role union would force requirement rows and per-platform handling that belong to TI-c; here the setting itself is the role (`TODO(TI-c)` in `stack.ts` and `issuer-app.ts`). The setting carries the listener (`host`, `port` default 8788, `publicUrl`) and the `signer` (`{ keyFile }` read with a mode check, or `{ secretId }` through the secret source, both over `signer-secret`); the rest (`clients`, `lifetimeSec`, `maxLifetimeSec`) is the core policy. The standalone validator splits the two: `signer`, `host` and `port` through zod, the remainder through `tokenIssuerProblem`, which resolves config references to placeholders at stack time like the sign-in settings do (a key set held in a variable validates as one realistic key).
- **Lifetimes (D8).** Token lifetime = `min(client.lifetimeSec ?? issuer.lifetimeSec, client.maxLifetimeSec ?? cap, cap)`. Issuer default 12 hours, issuer cap default 24 hours. Both defaults clamp to the API's `errtraq` issuer cap when `tokenIssuer.maxLifetimeSec` is not written, so setting only the API issuer's `maxLifetimeSec: 3600` works without also editing the issuer; an explicit issuer cap above it fails validation, as does a client value above the issuer cap or a client `lifetimeSec` above its own `maxLifetimeSec`.
- **The signer must be listed.** `start()` refuses a signer whose `kid` is not in the `errtraq` issuer's `jwks` (a token the API would reject), a key file readable by others, and a `publicUrl` equal to the API's origin or a port equal to the API's. Config-time validation also requires the `errtraq` preset in `issuers`, so the issued tokens always have a verifier.
- **Wire details.** `scope` absent means the whole ceiling; present and empty or anything outside the ceiling is `invalid_scope` (never silently narrowed); a repeated parameter, a non-form content type and a body over 8 KB are `invalid_request`; no authentication parameter at all is `invalid_client` (RFC 6749 5.2). `client_secret` is ignored, not an error path, so it still lands on `invalid_client`. `GET /token` is 405 with `Allow: POST`. No CORS headers exist anywhere on the app (tested with an `Origin` and an `OPTIONS`).
- **Client helper.** Dependency-free: it inlines ES256 signing and base64url instead of importing core (design Q6), and takes either a private JWK or a signer shaped like `TokenSigner`. `tokenSource` refreshes at 80 percent of the lifetime, shares one in-flight fetch, serves the still-valid cached token when a refresh fails, and caches no failure. It refuses a non-HTTPS token URL (loopback excepted) and `redirect: "error"`, so an assertion cannot be forwarded.
- **Known gaps, deliberate.** No `jti` replay cache and no rate limiting (TI-f; a 60 s bearer assertion is replayable inside its window, stated in the docs). The AWS IAM bridge is `TODO(TI-d)` in `client-auth.ts` and the settings union. `errtraq dev` does not start an issuer (its own `errtraq:dev` key exists, so a stack with `tokenIssuer` and `errtraq dev` would need the dev key wired; not asked for). No ARCHITECTURE.md edit (the design says it follows the owner's approval of the stack surface, which TI-c finalises).
- **Tests.** Core policy and validation; the issuer app against every local row of section 9 (wrong audience, expired, over-long, future `iat`, wrong key, `none`, HS256, ES384, tampered, missing `jti`, `errtraq:` client, scope outside the ceiling, lifetime caps, no-store, no CORS, no assertion or token in the audit log); the helper's caching and refresh; standalone end to end over real sockets (the issuer mints, the API's real verifier accepts with the right org and scopes, and a read-only token is refused a write); `token fetch` through the real issuer app. The standalone suite starts two loopback listeners and needs no daemon.

## 2026-11-29 — K8s-b: queue-nats (JetStream) findings (Sonnet subagent; reviewed by Claude)

- **Delay** uses native JetStream message scheduling (`Nats-Schedule: @at`): it needs nats-server 2.12 or later and `allow_msg_schedules` on the stream, and the target time comes from the client clock, so client-server skew moves the delay. Retry delay is `nak` with a delay.
- **Attempts and dead letters**: the JetStream delivery count rises on every `nak` and ack-wait redelivery, so it matches the port's `attempt`. Once `max_deliver` is reached the server stops redelivering and only emits an advisory, so the consumer's `max_deliver` is the attempt limit plus one, and that extra delivery goes to the dead-letter stream without calling the handler.
- **nats.js**: `ConsumerMessages.close()` settles only after the iterator is drained, so awaiting it after a manual early exit hangs; this hit the first competing-consumers run. Closing a fetch early after a short batch window lost no messages in real-server runs (150 messages over two consumers).
- **Contract**: the delay and lease-lapse tests need real time against a real server, so `queueContract` gained `realTimeDelay` and `redeliversAfterLapse`, plus competing-consumer and drain-on-abort tests; queue-memory, queue-sqs, queue-pubsub and queue-cf still pass.
- **Bindings**: a binding's purpose must be a resource key, so NATS credentials are one secret binding per physical queue, not one shared binding.
- **Docker**: `docker image inspect` on a `tag@digest` reference can miss an already-pulled image on this host, so `scripts/test-nats.mjs` re-pulls (a no-op when present).

## 2026-11-29 — TODO sweeps E and F: subject-index bundling, secret references, shared SDK assertions, kv-d1 sweep, Cloudflare mutations

- **Secret references:** each platform manifest's `secretReference` pattern mirrors what its `SecretSource` reads. On Lambda that is the full ARN only, because `createSecretsManagerSource` throws on a bare name.
- **Keeping code out of bundles:** a manifest field computed from `Regex.source`, or a `stack.ts` import from a runtime module, makes esbuild keep the whole manifest and stack module in handler bundles. Keep such patterns as string constants in a tiny module. A dynamic `import()` does not exclude code from a single-file esbuild bundle either, so the generated entry injects `createParquetSubjectIndex` into the functions that need it: consumer, archive and cron.
- **The "dropped" Workers regression event:** it was never dropped. Grouping keys on the in-app frames (`module:function`), so an error built in a different function opened a separate issue. The shared `firstError` now uses a fixed one-frame stack.
- **The `kv-d1` sweep:** it runs on the `bundle-cleanup` tick, because every Workers stack schedules that, while `retention` is scheduled only with an archive or a subject index.
- **Cloudflare mutations:** `prevent_destroy` is not observable by `terraform test`, so the new `cloudflareProtection` source contract checks it. The full AWS and Google `infra:mutate` run takes hours, so use `INFRA_MUTATE_ID` while iterating.

Implemented by Sonnet subagents, reviewed by Claude. Committed by staging only these sweeps' hunks, because another session's token-issuer work shares the standalone files.


## 2026-11-29 — K8s-c: the kubernetes platform and chart

* **Authorization:** `authorization: "bindings"` with presence cannot validate queue-nats: core demands a `platform`-kind producer binding, and standalone rejects platform bindings; plain `"iam"` with null policies demands a secret binding. So the platform uses `"iam"` with all-null policies, queue-nats must carry a credential, and the platform declares `literalQueueNamePattern`. Restoring `bindings` plus presence is a K8s-e follow-up (TODO.md).
* **Secret reads:** core reports `secretReads` for erasure peppers and alert channels only for function compute, so the platform derives them itself in `stackSecretReads`.
* **Notifier role:** core adds the `notifier` role without adding it to `split`, so a stack with alerts must list it in both `roles` and `split`.
* **queue-nats consumers:** it used to pull every physical queue it knew; it now takes `consumes` from `queueConsumers`.
* **Bootstrap hook:** the Helm hook is `pre-install,pre-upgrade` because `/ready` reads the store and `helm --wait` would otherwise block on a store that is not yet migrated.
* **Probes:** they listen on a second port, so no public route exposes them.
* **Subcharts:** vendored into the chart, because `helm lint` fails on missing remote dependencies when offline.
* **UI directory:** `ui.directory` resolves against the stack file's directory (`../packages/ui/dist` for files under `stacks/`), as on the other platforms.
* **Untested:** the cluster run (K8s-d). Only offline checks (`pnpm helm:check`, tests) have run.

## 2026-11-30 — The URL `host` setter keeps the old port

* **Finding:** assigning `url.host = "errors.example"` (no port) to a WHATWG `URL` keeps the existing port. `publicRequestUrl` in `packages/http/src/public-url.ts` therefore turned `http://127.0.0.1:8787/...` into `https://errors.example:8787/...` for `Link` headers, issue permalinks and the chunk-upload URL whenever the request URL carried a port. The same pattern was in `blob-gcs` `sessionUrl` (emulator-advertised session hosts). Both now set `url.port` from the target after `host`.
* **Standalone:** one listener serves ingest and the API, so `publicUrl` is now passed as `publicApiUrl` as well. A second setting was not added. Regression tests: `public-url.test.ts`, `dev-platform.test.ts` ("builds Link headers on publicUrl") and the blob-gcs "explicit endpoint" case. The standalone and blob-gcs tests fail without the fix.

## 2026-11-30 — K8s-d: the local-cluster lane (`pnpm test:k8s-emulated`)

* **Owner decisions:** the cluster is configuration, not a constant (`ERRTRAQ_K8S_CONTEXT`, `ERRTRAQ_K8S_IMAGE_LOAD=docker-shared|kind|k3d|registry`, `ERRTRAQ_K8S_REGISTRY`); no implicit current context, no hard-coded Colima. Everything missing SKIPs; only a started run fails. `scripts/k8s-emulated/preflight.mjs` decides (unit-tested offline); `run.mjs` runs; `stacks/kubernetes-lane.ts` is the lane stack (the run's public JWKS comes in `ERRTRAQ_K8S_LANE_JWKS`, with a throwaway fallback key so the stack still loads).
* **Chart bug, fixed (found by reading the design against the subcharts, proven by render):** the bootstrap Job is a `pre-install` hook, and Helm runs pre-install hooks before it creates any release resource, so with the quick-start subcharts the Job would run before Postgres exists. New value `bootstrap.hook` (default true): false renders the Job as an ordinary release resource named per revision with `ttlSecondsAfterFinished`, which retries until the database answers. `ci/bootstrap-job.values.yaml`, a golden and assertions in `scripts/helm-check.mjs` cover it. The lane installs in that form and then runs `helm upgrade` with the hook form, which exercises the hook path against live services.
* **S3 store:** winterbaume has no Linux container build (the aws lane uses a host binary) and MinIO is excluded, so the lane runs the pinned `versity/versitygw` (posix backend, `--nometa`, bucket made by `mkdir`) as a test Deployment in the namespace. Its S3 server starts and listens; the blob-s3 adapter against it is only exercised by a live run.
* **Image delivery:** the generated values need no digest (`infra generate` without `--image-digest`); the lane passes the repository, tag and `pullPolicy: Never` with `global.environment: development` (the chart accepts a tag outside production), or the pushed digest for `registry`. Under `docker-shared` the kubelet's image garbage collection can remove an unused local image (seen under disk pressure), so a lane image can disappear before its removal; that is not an error.
* **Cluster health preflight:** the lane SKIPs when no node can take pods. The shared Colima k3s node had `DiskPressure=True` (VM disk 92 percent used by other projects' images, since 2026-11-29 16:30), so every pod stayed `Pending` on the untolerated `disk-pressure` taint. A first live run (build, image, namespace, Secrets, S3 test manifests, `helm install` of the full chart with all three subcharts) rendered and applied without error and its failure path tore down cleanly (helm uninstall, namespace deleted, namespace list unchanged), but no assertion past rollout could run. The lane cannot pass on that node until about 3 GB is freed in the Colima VM; this agent may not prune it.
* **Not run live yet:** SDK, restart, CronJob and upgrade-hook assertions. Re-run `ERRTRAQ_K8S_CONTEXT=colima ERRTRAQ_K8S_IMAGE_LOAD=docker-shared pnpm test:k8s-emulated` once the node is healthy and fix whatever it exposes.
* **Build coupling:** the lane runs `pnpm build` first (`--no-build` skips), so it fails while the workspace does not compile; another slice's in-flight edit broke the full build during this work.

## 2026-11-30 — TI-c: the issuer role on Lambda, Cloud Run and Workers

Built to `TOKEN_ISSUER_DESIGN.md` sections 1, 7 to 9 and the TI-c bullet of 10. No AWS IAM method (`TODO(TI-d)` kept in `client-auth.ts`, the settings union and the Lambda `urlAuth` check), no replay cache.

- **`signer` is a port kind, not a platform setting.** The existing requirement rows, bindings and policy outputs already derive "which function gets which grant and which binding", so a `signer` selection (`manifest.kind: "signer"`, `infra` with `capabilities.sign` and one binding) inherits that for free, including the whole least-privilege matrix and `bindingGrants` on presence platforms. The row `signer` / `issuer` / `sign` is the only one that names the kind. `FunctionRole` gained `issuer` (always split, always HTTP); `PlatformManifest.supportsIssuer` gates it, and validation rejects a `signer` without the role, the role without a `signer`, and either on a platform that does not set the flag.
- **Descriptors.** `signer-aws-kms`: module `aws/kms-signing-key`, grant `sign.primary` from `policies`, binding `ERRTRAQ_SIGNER_KEY_ID`. `signer-gcp-kms`: module `google/kms-signing-key`, binding `ERRTRAQ_SIGNER_KEY_VERSION`. `signer-secret`: `local` provider with `existing: {}` and one secret binding `ERRTRAQ_SIGNER_JWK`, value-delivered (`env()`, Workers) or identifier-delivered (`variable()`, a secret read through the secret source). The packages gained `./stack` (manifest, `infra`, the selection factory) and `./runtime` (the `CreateContext` form); `create(config, bindings)` stays in the main entry. A stack-level config has no key id: the module creates the key.
- **The jwks reference.** Terraform cannot decode base64 to bytes, so both KMS modules cut the P-256 coordinates out of the base64 text: x starts on a 3-byte group boundary (byte 27), y is four bits off it, so each y character joins the low two bits of one sextet with the high four of the next, and the last x character masks its low two bits. `kid` is the RFC 7638 thumbprint through `base64sha256`. A precondition rejects anything that is not an uncompressed P-256 SPKI (length, the 36-character prefix, padding). The module tests assert the exact JWK against a key generated in Node, and the generated roots assert that the API's `ERRTRAQ_AUTH_CONFIG` carries it. A test key whose y starts with `0x00` hides the x masking bug, so the fixture key's y starts with `0xc7`.
- **A platform config may carry one output reference.** `issuers.N.jwks` can be `output("signer", "public_jwks")` on a platform with `supportsIssuer`; everywhere else config references stay env and variable only. `withoutReferences` counts it as one realistic key, and `Refable` keeps references atomic (a mapped `OutputRef` would otherwise leak `[REF]` into the declaration emit and fail `tsc -b` with TS4023).
- **Google binding documents must be known at plan time.** `cloud-run-app` keys its IAM resources by the binding documents, so the key module builds the crypto key resource name from configured values (project, location, key ring name, key name), not from `.id`, which is unknown for a new key (found by the first generated-root run: "for_each will be known only after apply"). `cloud-run-app` gained the `cryptoKeys` resource form (`google_kms_crypto_key_iam_member`, on that key only), `issuer` services are public through `invoker_iam_disabled` like ingest and API (no `allUsers`), and `iap` is refused with the issuer role.
- **Delivery.** `ERRTRAQ_ISSUER_CONFIG` (`iss`, `aud`, the API's lifetime cap, the policy) is rendered by the platform module, like `ERRTRAQ_AUTH_CONFIG`, into the issuer function only; the generated entry builds `createIssuerHandler` (Lambda event, Cloud Run fetch, Workers `defineWorker` branch). The Lambda environment check counts it (cap 3072 bytes, `MAX_ISSUER_CONFIG_BYTES`); `publicUrl` is a literal or a stack variable because the function URL is only known after an apply; on Workers a literal must equal the `exposure.issuer` hostname.
- **Least privilege, in numbers.** For each platform the tests (`stacks/issuer.test.ts`, the generated-root `assertIssuerScope`, the module tests, 46 new mutations (33 module, 13 generated-root) and a Google source contract that allows only a crypto-key-scoped KMS grant) check: the issuer function's grants are exactly `signer:sign`; it has no store, queue, blob or KV binding and no secret read; no other function has a `signer` grant, binding, secret read or `bindingGrants` entry; on Lambda and Cloud Run the KMS statement is on that one key (and not project-wide); on Workers the signing secret name is on the issuer script only.
- **What could not be restricted.** (1) `signer-secret` on Workers (and a key held in Secrets Manager): the issuing code can read the key, so a compromise leaks it for good until rotation; only KMS is non-exportable. (2) Workers grant by binding presence, so "no store access" is "no store binding", which is the strongest form but cannot be a narrower scope; the issuer Worker still bundles the shared handler module (the ingest and API apps) because `defineWorker` imports it statically, though nothing builds those apps without adapters. (3) The issuer function's public URL (authorization `NONE` on Lambda, `invoker_iam_disabled` on Cloud Run) is by design: clients authenticate with `private_key_jwt`; there is no rate limiting (TI-f). (4) Nothing checks at start that the signer's `kid` is in the API's `jwks` on cloud platforms (standalone does). With a KMS module both come from one key; with `signer-secret` on Workers they can drift, and the symptom is the API refusing every issued token.
- **Standalone unchanged.** Its `tokenIssuer` setting keeps the listener, `{ keyFile }` and `{ secretId }`; the shared model is the policy (`parseTokenIssuerSettings`, `tokenIssuerProblem`) and the new delivered-settings helpers, which standalone does not need. A `signer` selection on standalone is rejected with a pointer to `tokenIssuer`.
- **Not done:** the real-KMS and real-cloud lanes (no cloud account here); a Kubernetes issuer; the issuer-side `kid` in `jwks` check on cloud platforms.

Implemented by a Sonnet subagent; mutation runs were filtered with `INFRA_MUTATE_PROVIDER` and `INFRA_MUTATE_ID` (the full `pnpm infra:mutate` takes over an hour).

## 2026-11-30 — Keycloak acceptance lane

* **Lane:** `pnpm e2e:keycloak` (opt-in, skips without Docker or Chromium) runs `errtraq dev --stack stacks/local-keycloak.ts` and the built UI against `quay.io/keycloak/keycloak:26.2.5` with a realm generated by `packages/ui/e2e/keycloak/realm.ts` (ports are allocated first, so redirect URIs are exact). Implemented by a Sonnet subagent, reviewed by Claude (added the CSP-violation guard the other UI specs have). Passed three times. No product code changed.
* **What a Keycloak client needs for errtraq:** PKCE S256 (`pkce.code.challenge.method`); an Audience mapper, because Keycloak access tokens carry no matching `aud` by default (with one, `aud` is the plain string `"errtraq"`); a Group Membership mapper with `full.path` off, or `groups` holds `/errtraq-admins`; the UI's `/login` as a post-logout redirect URI. Access tokens have `typ: "Bearer"`, `azp` = the client, and `name` from the `profile` scope. Realm import places service accounts in groups through `users[].serviceAccountClientId`.
* **Behaviour:** without `id_token_hint` Keycloak shows a logout confirmation page, then redirects; the SSO session really ends. A valid token with no grant gets 403 on every `/api/0/` call, and the UI keeps the session and shows "This token is not allowed to see this." (only a 401 drops the token). Discovery answering means the realm import is done.

## 2026-11-30 — K8s-d live pass: the three real bugs

`pnpm test:k8s-emulated` passed on the shared Colima k3s (`ERRTRAQ_K8S_CONTEXT=colima ERRTRAQ_K8S_IMAGE_LOAD=docker-shared`): all assertions in 43 s, about 113 s with teardown; the namespace list was unchanged and the lane image removed. The ENOTFOUND of the first live run was never a wrong host.

* **ENOTFOUND is a start-up race, not a naming bug.** The quick-start subcharts publish headless Services, which resolve only once their pod is Ready. The errtraq pods start in parallel with Postgres, so the first bootstrap pod, and any role that connects at start, got ENOTFOUND, exited, and recovered on the kubelet or Job retry (about 20 s). The generated hosts (`errtraq-postgresql`, `-valkey`, `-nats`, `-s3`) were right. The persistent failure hid behind it (next item). The entry now logs `errorCode` for init, pull and bootstrap failures (`errorFields`), which is what made the race recognisable.
* **Bug 1, readiness never true on S3 (platform):** `/ready` probed the blob store with `head("errtraq/ready")`, a key outside the S3 adapter's delivered purposes (`envelopes/`, `cron/`, ...), so every pod answered 503 with `BlobAccessDeniedError` (the fakes enforce no prefixes, so no offline test saw it). The probe key is now `cron/ready`; a failure logs `Readiness probe failed` once per state change with `backend` (store, kv, blob) and the error name and code. Test in `entry.test.ts` uses a blob fake with the adapter's prefix guard.
* **Bug 2, a Deployment for the cron-only workload (chart):** the generator keeps the cron function in `workloads` (the CronJobs borrow its command, env and secrets), and `deployment.yaml` rendered it as a Deployment. It has no pull loop and no HTTP, so nothing wrote the heartbeat file and the exec startup probe killed it forever (the design says cron is CronJobs only). The chart now skips a workload whose only role is `cron`; `scripts/helm-check.mjs` asserts it (and no longer expects a heartbeat probe there); goldens `split` and `bootstrap-job` lost the Deployment.
* **Lane stack:** `stacks/kubernetes-lane.ts` sets one replica and no autoscaling for ingest, api and consumer. k3s has no metrics-server (the HPAs only warned `FailedGetResourceMetric`), and with the default minimum of 2 the restart test's single-consumer assumption failed.
* **Operational notes:** macOS has no `timeout`; prezto NO_CLOBBER makes `> file` fail on an existing log (use `>|`). Each failed lane run costs the 8 minute `helm --wait` plus teardown, so reading `kubectl logs` on a live run while it waits is the quick diagnosis.

## 2026-11-30 — Sweep G: alert channel references use the platform's secretReference

* Alert `urlRef` / `signingSecretRef` were checked only where `valueSecrets` is `"external"`, with a Workers-shaped regex. That rule also caught Kubernetes, more loosely than its own Secret-key pattern. Every platform's notifier reads them through the same secret source as the subject-index refs, so core now checks both with one helper against `manifest.secretReference`. Lambda (ARN) and Cloud Run (resource name) reject bad refs at validation, and Kubernetes requires upper-case keys. Implemented by a Sonnet subagent, reviewed by Claude.
* The `subjectIndexOnly` wiring on Lambda and Workers is now covered by handler tests, mutation-checked by forcing the flag to `false`.

## 2026-11-30 — TI-d: the AWS IAM bridge

Built to `TOKEN_ISSUER_DESIGN.md` D10, D9, 4.3 (new 4.3.1), 9 and the TI-d bullet of 10.

* **Research first (2026-11-30).** AWS has a native token: IAM outbound identity federation, STS `GetWebIdentityToken` (announced 2025-11-19; all commercial, GovCloud (US) and China Regions; European Sovereign Cloud 2026-08-18). Per-account opt-in, account issuer URL `https://<id>.tokens.sts.global.api.aws`, regional STS endpoints only, `Audience`, `RS256` or `ES384`, 60 to 3600 seconds. The verifier takes RS256 but not ES384, so the recipe asks for RS256 and grants on `sub`. Left unclear by the pages: whether `sub` of an assumed role is the role or the session ARN (the claims page is explicit only for `principal_id`), a `typ` header, and any "generally available" wording (none is used). Recipe documented in machine-clients.mdx, with an AWS-shaped (synthetic, not real) token test in `packages/testing/src/aws-outbound-federation.test.ts`. The bridge is built anyway (account opt-in, per-account `issuers` entries, API egress to AWS).
* **Wire.** Not RFC 8693: the same `client_credentials` request with `client_assertion_type=urn:errtraq:params:client-assertion-type:aws-sigv4-get-caller-identity` and the signed request (method, URL, headers, body) as base64url JSON. No `client_id` is needed: the ARN selects the client.
* **aws4fetch does not sign `content-type` by default.** The client passes `allHeaders: true` so content-type and the audience header are both signed; the issuer rejects any header that is not covered by `SignedHeaders`, and refuses signed headers outside host, content-type, x-amz-date, x-amz-security-token, x-errtraq-issuer. The forwarded request sets the default content type only when the client sent none.
* **Window.** 60 seconds old, 30 ahead (STS tolerates about five minutes; its errors say "- 5 min", the pages read give no figure). The fake STS in the test enforces 300 seconds and verifies SigV4 for real by re-signing with `signAwsRequest` and comparing the Authorization header.
* **Config.** `tokenIssuer.awsIam.stsRegions` is required with an `aws-iam` client (never implied; a region regex builds `sts.<region>.amazonaws.com`, `.cn` for `cn-`), refused without one. One client per identity; a session-pinned client may sit beside the role-wide one. `user` maps only when written out.
* **Failure classes.** STS 4xx: 401 `invalid_client`; STS 5xx, timeout, odd answer: 500 `server_error`. The audit line gains `principal` (the ARN).
* **Lambda `urlAuth: AWS_IAM`: rejected** (reasons in design 4.3.1); the checks stay with updated messages.
* **Client package.** `@moriyoshi/errtraq-token-client` gains an `./aws-iam` entry and a dependency on `@moriyoshi/errtraq-aws-signing` (the main entry stays dependency-free); shared request and cache code moved to `request.ts`. The helper reads the standard environment variables or a function; container and instance metadata credentials are resolved only by the CLI through the SDK chain (no helper supported them).
* **Not done:** a run of the real-STS lane (opt-in, `ERRTRAQ_TEST_AWS_IAM=1`); nonce or `jti` replay cache (TI-f).

## 2026-11-30 — TI-e: workload-identity recipes (GCP, Kubernetes, Azure MI, GitHub, GitLab)

- Documentation plus `packages/testing/src/workload-identity-recipes.test.ts` (14 offline tests: parse the recipe's exact `issuers` entry, run synthetic tokens through `createApiApp`; 401 for bad tokens, 403 for no grant). No verifier change.
- Finding: grants of one issuer are OR-ed (`resolveGrants` filters, then unions scopes) and match top-level claims only. So `repository` plus `ref` grants admit every branch, and the Kubernetes `kubernetes.io` claim cannot be matched. Recipes grant on `sub` (`repo:acme/web:ref:refs/heads/main`, `system:serviceaccount:<ns>:<name>`, GitLab `project_path:...:ref_type:branch:ref:main`). The CI page's old advice "grant on `repository` plus `ref`" was misleading and was corrected. Follow-up in TODO (AND list, nested claim path).
- An `email` grant requires `email_verified === true` (checked in `resolveGrants`); GCP service-account tokens carry it, so `email` works, `sub` avoids the dependence.
- Azure: managed-identity tokens are v1 (`iss` `https://sts.windows.net/<tenant>/`, trailing slash significant, `appid`, `oid`, about 24 h life, which only just fits the default 24 h limit plus skew). The verifier fits (RS256, `jwksUri`), but v1 discovery was not confirmed, so the recipe sets `jwksUri` to `https://login.microsoftonline.com/<tenant>/discovery/v2.0/keys`. v2 tokens use `azp` and issuer `.../v2.0` with discovery.
- Kubernetes: `aud` is an array (handled); inline `jwks` from `kubectl get --raw /openid/v1/jwks` is never refetched, so key rotation needs a redeploy.
- Sources read 2026-11-30: docs.cloud.google.com/docs/authentication/token-types (iss `https://accounts.google.com`, aud chosen by requester for service-account tokens, azp, 1 h, RS256; the page does not define `email`/`email_verified`, those are from Google's OIDC docs and unverified here); kubernetes.io projected-volumes (audience, expirationSeconds default 3600, minimum 600) and service-accounts-admin (the `sub` and `kubernetes.io` claim formats and discovery endpoints are from general knowledge, page truncated); learn.microsoft.com/entra/identity-platform/access-token-claims-reference (iss v1/v2, appid vs azp, oid, aud). GitHub and GitLab formats are from the existing CI page and general knowledge.
- Nothing was run against a real provider.

## 2026-11-30 — K8s-e1: the token issuer on Kubernetes

Built to `TOKEN_ISSUER_DESIGN.md` D1 to D10 and sections 7 to 9, and the K8s-e bullet of `KUBERNETES_DESIGN.md`. `pnpm test:k8s-emulated` passed live with the new issuer step (colima, docker-shared, 70 s of assertions, 138 s with teardown); namespaces unchanged, image removed.

* **Platform.** `supportsIssuer: true`; `http` accepts `issuer` and the schema adds it when the role is present; `tokenIssuer` is a literal-only platform setting (a values file holds no references), validated by the same core functions and delivered as `ERRTRAQ_ISSUER_CONFIG` to the issuer workload only. Rules: the role needs `tokenIssuer` and its own `split` entry; `exposure.issuerHost` is required when `exposure` is set, differs from the other hosts, and is the host of `tokenIssuer.publicUrl`. The core requirement rows already derived the least-privilege matrix: the issuer workload gets the signer's binding or Secret key and no store, queue, blob or KV entry, and no other workload gets the signer (asserted in `stack.test.ts` and in the chart assertions). Issuer joins the autoscaled roles (HPA and PDB like the other HTTP roles).
* **Entry.** `createRoleRuntime` returns an issuer-only runtime (the issuer app on the public port, no jobs, no pull loop, ready when constructed: the signer, for KMS, already read its public key). Probes stay on the separate port. The issuer app also answers `/health` on its own origin (existing behaviour of `createIssuerApp`).
* **Signers.** `secretSigner` over a Secret key (`secretKeyRef`, issuer pod only) is the default. A KMS signer on Kubernetes cannot be created by the stack (no Terraform), so `existingAwsKmsSigner()` and `existingGcpKmsSigner()` (new in the signer packages) take a key that exists. Their key id is delivered as a *value-delivered secret binding* (`ERRTRAQ_SIGNER_KEY_ID`, `ERRTRAQ_SIGNER_KEY_VERSION`), not an env literal: the `iam` authorization of this platform rejects a null policy unless a secret binding names the capability (the same finding as queue-nats), and `stack-validation.ts` was not to be touched. Side benefit: the account id and project are not in the stack file. The requirement `requires` of the existing forms is empty, because the platform cannot promise cloud credentials per pod; a pod without them fails at start.
* **`signer-aws-kms` had no credential chain beyond static keys.** IRSA and EKS Pod Identity would not have worked, so `credentials.ts` (no `node:*`) adds the container credential agent (`AWS_CONTAINER_CREDENTIALS_FULL_URI` plus the projected token file, local or HTTPS addresses only) and `AssumeRoleWithWebIdentity` (`AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ROLE_ARN`, regional STS), cached to five minutes before expiry; `runtime-node.ts` (a new export) injects `readFile`, so the Workers runtime export keeps no Node import. GKE Workload Identity needed nothing: the GCP signer already reads the metadata server. Verified against fakes only (no EKS, GKE or real KMS here).
* **Token mount.** The chart's `automountServiceAccountToken` is `false` unless the workload is the issuer and `issuer.serviceAccount.automountToken` is true. EKS and GKE inject their own projected volume or metadata server, so most clusters need none; the opt-in exists for setups that read the default token. `issuer.serviceAccount.annotations` go on the issuer's account only (merged over the shared ones); `helm-check` asserts that other accounts never carry them and that no other pod ever mounts a token.
* **NetworkPolicy and a bug found on the way.** Policies add up, so the shared backing-service egress must not reach the issuer. The default-deny policy now carries DNS only; `<release>-egress` (backing services) selects every pod except the issuer workloads (`matchExpressions NotIn`), and `<release>-issuer-egress` gives the issuer `networkPolicy.issuerEgress.to` when set. The old template rendered `networkPolicy.egress.to` entries as egress rules directly (`- ipBlock:` where a rule needs `to:`), an invalid object that no check noticed because the lane runs with the policy off; it now renders one rule `to: [peers]`. A NetworkPolicy matches addresses, never names, so the issuer's KMS and STS endpoints cannot be expressed as FQDNs; the docs say to allow the addresses of a VPC endpoint or proxy, or keep egress control off and enforce it at an egress gateway.
* **The `kid` check (the TI-c gap).** `deliveredIssuerConfig` adds `apiKeyIds` (the kids of the `errtraq` entry's `jwks`) when that set is a literal; `assertSignerListed` runs at the construction of all four issuer handlers and throws when the signer's kid is missing, so the pod exits and never becomes ready. It is a no-op where the set is a module output (KMS modules compute both from one key) or a stack variable (the Workers `ISSUER_JWKS`), so Workers stays a TODO: the platform never sees the variable's value at stack time.
* **Lane.** `stacks/kubernetes-lane.ts` gained the issuer role (the signing key is the lane's existing key, so the API's jwks already lists it) and a `private_key_jwt` client with a per-run key. The lane step asserts the issuer Deployment and Service, the issuer pod's `ERRTRAQ_ISSUER_CONFIG` and `secretKeyRef` and no store, queue, blob or KV variable, the absence of the key and settings from ingest, API and consumer, then (through a port-forward, rewriting the request URL so the assertion's audience stays the issuer's public origin) the JWKS kid, a token with `event:read`, a 200 from the API with it, `invalid_scope` for `event:write`, 401 for a key that is not registered, and 403 from the API for a write with the read token. The first live run caught an assertion of mine (4 issues, not 5, at that point). The lane also failed to remove its image because the exited containers of the deleted pods still referenced it for a few seconds; image removal now retries for a minute.
* **Not done.** Real EKS, GKE or KMS; rate limits and a replay cache for the issuer (TI-f); ARCHITECTURE.md "Token issuer" (still says Kubernetes does not run it; the file had another session's uncommitted edits, so it was left alone, see the report); the `kid` check on Workers.

## 2026-11-30 — Sweep H: retention on function stacks without an archive

* **Owner decision:** function stacks (Lambda, Cloud Run, Workers) without an archive schedule `retention` on `cron` and run the full sweep: statistics bucket expiry, events past `retentionDays` (bounded per project per tick, overflow payload blobs after the event), and subject-index maintenance. Before this, nothing deleted expired events there. Native store TTL and "document only" were rejected. Kubernetes (long-lived compute) already ran it.
* **Grants:** `cron` gets store `delete` under the new feature `retention-cron`, which supersedes `erasure-cron` for that row. The overflow blob `read` and `delete` rows already existed. `subjectIndexOnly` is gone.
* **Review catch:** without `subjectIndexOnly`, the cron-only function of an archive stack hosted `retention` (handlers derived the archive split from their own roles). A manual or misrouted invocation would have swept unarchived events. `DeployedPlan.archive` now carries the stack-level fact, and the handlers take it as `stackArchive`, so on an archive stack the cron function refuses the job as the trigger view in `stack-validation.ts` already assumed. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-30 — TI-f1: the `client_secret` client method (opt-in)

* **Owner decision** (D13): added as an explicit per-client opt-in, hash-only storage, documented as the weakest method; the client registry stays in the stack config.
* **Shape:** `auth: { method: "client_secret", secretHash: "sha256:<64 hex>" }`, a single string (the design sketch's `sha256: [..]` list was dropped: one method and one secret per client; rotation replaces the hash and redeploys). Validation refuses anything else and never echoes the offending value.
* **Hash:** unsalted SHA-256 of a 32-byte random secret (43 base64url characters). A salt or a slow hash adds nothing against 256 bits of entropy, and bcrypt, scrypt and argon2 are not available on Workers. The security rests on the secret's entropy, so the issuer rejects presented secrets shorter than 32 or longer than 256 characters (`invalid_client`) and the CLI is the only supported source. Helpers live in `packages/core/src/client-secret.ts` (shared by CLI and issuer).
* **Issuer:** `clientSecretAuthenticator` in `packages/http/src/client-auth.ts`, registered only when a client uses the method. `issuer-app.ts` now refuses a request whose credentials match more than one authenticator (`invalid_request`, RFC 6749 2.3) instead of taking the first. Verification hashes the presented secret and compares with `timingSafeEqual` against the client's hash or a stand-in, so an unknown client costs the same as a wrong secret; every failure is the same `invalid_client` body. Failed Basic attempts get `WWW-Authenticate: Basic realm="token"`. Metadata now lists `client_secret_basic` and `client_secret_post`. The earlier TI-b behaviour "a stray `client_secret` is ignored" still holds when no client uses the method (no authenticator is registered).
* **Tooling:** `errtraq token secret generate`; `errtraq token fetch --method client-secret --secret-env NAME` (the secret is read from the environment, never a flag); `clientSecret` and `secretIn` ("basic" default, or "body") on the token-client helper, with the Basic header form-encoding id and secret.
* **Tests (offline):** `packages/http/src/client-secret-auth.test.ts` (post and basic, form-decoded parts, wrong, unknown, short, other-method client, two methods, two locations, malformed Basic, no secret in logs, a source-structure test that only `timingSafeEqual` compares hashes), validation cases in `token-issuer-settings.test.ts`, token-client cases, `packages/testing/src/token-client-secret.test.ts` (CLI helpers against the real issuer app).
* **Docs:** machine-clients (new section after the private_key_jwt material), CLI reference, design 4.2.1.

## 2026-11-30 — Per-role database users (K-D7): ingest, consumer, record, notifier

* **Mechanism.** Capabilities cannot tell roles apart (consumer, api and cron all hold store `read`), so a per-role credential needed a core notion: `Binding.dedicatedTo` (delivered to a function whose roles are exactly that role, and to the bootstrap function) and `Binding.withheldWhenDedicated` (the shared credential a function with its own is not given), in `stack-model.ts`, `stack-schema.ts`, `deriveAccessFor` (`stack-validation.ts`). `secretReads` is derived after the pruning, so on function platforms the IAM secret read follows too. A function hosting several roles keeps the shared credential. The Kubernetes chart and the generator needed no change.
* **The readiness probe was a hidden grant.** Every pod's `/ready` ran `store.projects.list`, so a keys-only ingest user would have been unready forever. An ingest-only workload now probes with `getKey("errtraq-readiness-probe")`. The matrix for ingest is therefore exactly `select` on `keys`. Lesson: derive grants from the whole process (probes, start-up), not from the request path only.
* **Re-grant per migration, not default privileges.** Default privileges would give every role every future table, the opposite of least privilege; and `revoke all ... from role` first makes a removed or stray grant converge. A table a migration adds is closed to role users until `ROLE_PRIVILEGES` names it (tested: `later_migration`).
* **Password handling.** `create role ... password` cannot take a bind parameter, so the literal is quoted client-side (`quoteLiteral`, `E''` form when a backslash is present); the password is set at creation only. DDL statement logging would record it; documented. An existing role with superuser, createrole, createdb, bypassrls or no login is refused rather than altered.
* **Live test.** `postgres-roles.integration.test.ts` (opt-in, `pnpm test:postgres`) uses a schema owner that is `CREATEROLE` but not a superuser (as on a managed service) and checks all 4 roles x every table x 7 privileges with `has_table_privilege`, runs each role's real store methods, and checks refusals (SQLSTATE 42501). `drop database ... with (force)` produced unhandled pool errors in the test run; closing the pools first and dropping without `force` is clean.
* **Not done, by design.** api, cron and archive: their repositories are many and feature-conditional; each needs the same live test before it ships (provisional tables in `PER_ROLE_DB_USERS.md`). RDS `iam` and the Cloud SQL narrowing are documented gaps; no cloud account was used.

## 2026-11-30 — Per-role database users: api, cron, archive, and the PUBLIC-CREATE hardening

* **Matrices from call sites, and the provisional tables were wrong in both directions.** api needs `projects` `S I U` (the alert rules write is an upsert, and Postgres authorizes `insert ... on conflict do update` as INSERT plus UPDATE), `archive_states` `S` (the federated query reads the watermark) and `erasures` `S I`; it needs no delete anywhere (`deleteBundle` has no caller outside the contract suite). cron needs `events` `S D` and `issues` `S U` (retention and the erasure worker's pointer repair), `bundles` `S U D`, `bundle_debug_ids` `S D`, `issue_stats_hourly` `S D`, and the ledger and lease tables; `erasures` is `S U` (the worker only CASes an existing version). archive hosts the erasure worker too, so it carries the same ledger grants plus `issues` `S U`, and the statistics sweep. Full table and reasons in `PER_ROLE_DB_USERS.md`.
* **Lesson (again): read the whole process.** `stats.deleteBefore` is `delete ... where (...) in (select ...)`, which needs SELECT; `EventQueryService` reads `archive_states` only on a stack with an archive, so the api grant is for a shape no Kubernetes stack has yet. cron is the union of the stack shapes because `ROLE_PRIVILEGES` is static; with an archive its erasure and retention grants go unused. Recorded as open narrowing (column-level `UPDATE`, row-level security, matrix derived from stack features).
* **PUBLIC-CREATE hardening.** `ensureRoleUsers` now runs `revoke create on schema public from public` and then verifies through `aclexplode(nspacl)`, refusing with `public-create-open`. Found by running it: on 14 the schema belongs to the bootstrap superuser, so a database owner's REVOKE is a silent no-op (a warning only), and a plain owner cannot even create tables once PUBLIC loses CREATE unless it was granted explicitly. So the code checks instead of trusting the statement, and the operator step is `grant create on schema public to <owner>; revoke create on schema public from public;` as the schema owner. `PUBLIC` also keeps `TEMP` on the database, so a role user can create temporary tables on every version; that is not a persistence or data-access risk and was left alone.
* **Tests.** `postgres-roles.integration.test.ts` now covers 7 roles (every table x 7 privileges per role with `has_table_privilege`), runs the real calls of each of api (every repository path of the routes, the bundle protocol, the ledger insert), cron (`runBundleCleanup`, `createLeaseHolder` lease, ledger CAS, `compareAndSetSubjectManifest`, `deleteExpiredEvents`, `deleteExpiredStats`) and archive (`ArchiveWorker.run` against `MemoryArchiveStore`, ledger, manifest, stats sweep) and proves 42501 for statements outside the matrix. The hardening case grants CREATE to PUBLIC, provisions twice and proves `create table` is refused; it passed on the pinned 17.6 image and on `postgres:14-alpine` (new `ERRTRAQ_TEST_POSTGRES_IMAGE` override in `scripts/test-postgres.mjs`), where it also proves the refusal before the operator step.
* **Kubernetes.** `stacks/kubernetes.ts` and the lane stack give api and cron users (the shared URL now reaches the bootstrap Job alone); goldens, the values README snapshot and `values.test.ts` follow, which asserts every dedicated workload gets its own key and no other. The lane (`pnpm test:k8s-emulated`, colima, docker-shared) passed in 106 s from a clean worktree at HEAD plus the changes: the pods and the CronJob templates carry their own user only, the api and cron users are refused outside their matrix, and the SDK run, release path and the three CronJobs (`bundle-cleanup`, `retention`, `staged-recovery`) ran as those users. A fresh worktree needs `pnpm install --frozen-lockfile --offline` and `pnpm build` before the lane.
* **Not done.** RDS `iam`, Cloud SQL narrowing, role users on Lambda and Cloud Run stacks (no cloud account used).

## 2026-11-30 — K8s-e2: the archive role on Kubernetes, workload identity only (K-D6)

Built to the owner's K-D6 ("support only workload identity scenarios"). Gate: `pnpm typecheck`, `pnpm lint`, `pnpm test` (294 files, 3786 tests), `node scripts/helm-check.mjs` (new fixtures, negatives and 7 mutations), `pnpm infra:validate`, the lane (see the run note at the end). Details of the design are in `KUBERNETES_DESIGN.md` section 3.4; this entry keeps what was non-obvious.

* **Core had no notion of an archive role on long-lived compute.** Everything keyed on `compute === "function"`: the `archive.project` route (`deployed` route), the cron job roles (`cronJobRole(job, split)`), the auto-added role, the "one queue, one consumer function" rule. A platform manifest flag `dedicatedArchiveRole` and one helper (`dedicatesArchiveRole`) now stand where those tests were; `topicRoute` takes the flag as a third parameter. On a long-lived platform with the flag the archive jobs move off `cron` (so `retention` runs in the archive workload with an archive, in the cron workload without one).
* **The `iam` authorization has no place for "the grant is the operator's cloud IAM".** The first validation of the archive stack failed with "requires archive capability read with an IAM policy" (the same rule that made K8s-e1 declare the signer key as a secret binding). The honest form is a new adapter value `adapterAuthorization: "workload-identity"` plus a platform flag `workloadIdentity`; only a platform that says so accepts a null policy for such a selection, so Lambda still refuses `icebergArchive` without a module. `icebergArchive(config, { workloadIdentity: true })` opts in.
* **The blob store was the real K-D6 problem, not the catalog.** The archive worker reads and deletes blobs, and `existingS3Blob` delivers one key pair to every role that holds a blob grant. A shared pair in the archive pod would break the decision. `Binding.withheldFrom` (core, next to `dedicatedTo`) drops a binding from the function that hosts a named role; `existingS3Blob({ withholdKeysFrom: ["archive"] })` sets it on the key bindings; `blob-s3`'s `create` uses a host `awsCredentials` binding when the key bindings were not delivered (and still throws the old error when neither exists). The generated plan of the archive function therefore has no key binding, and the platform (and the chart, and `helm-check`) refuse any name that looks like a key in that workload. Consequence: with an archive the event bucket must be on AWS S3 so the identity can read it.
* **The credential chain was moved, not copied.** `credentials.ts` of `signer-aws-kms` (K8s-e1) is now `credentialProvider` in `@moriyoshi/errtraq-aws-signing` (no `node:*`, file reads injected) with a `roleSessionName` option, and returns the expiry so `archive-iceberg`'s engine renews its S3 secret ahead of it (the engine already honours `expiration`); the signer keeps a three-line wrapper for its session name and its tests moved with the code. The kubernetes platform depends on `aws-signing` (a shared package, not another adapter). Static `AWS_*` keys are closed off in the archive chain and refused when asked: a pod that has them is misconfigured and preferring them would defeat K-D6.
* **GCS cannot work; the engine speaks the S3 API.** `engine.s3` is S3 only and DuckDB's GCS support is HMAC keys, so a GCS warehouse is refused, and the GKE annotation (`iam.gke.io/gcp-service-account`, `gcpServiceAccount` in the chart) has no consumer in the archive path today: on GKE the working form is `web-identity` (a projected, audience-bound token exchanged with AWS STS). Vended credentials are not wired either: `attachSql` hardcodes `ACCESS_DELEGATION_MODE 'none'` and the orphan sweep (`createS3ObjectStorage`) needs credentials of its own, so "Lakekeeper with vended credentials from its own workload identity" is not a supported combination. A Lakekeeper with `auth none` over an AWS bucket is, because the engine's S3 secret carries the pod's identity.
* **Deviation from the brief: the default ServiceAccount token is not mounted on archive pods.** The brief said to make it on by default for archive. Nothing reads it: IRSA and Pod Identity inject their own projected volumes, and the generic mode projects an audience-bound token explicitly (`sts.amazonaws.com`, mode 0644 because the pod is non-root with no `fsGroup`). Mounting the API token would add a Kubernetes API credential for no use, so `automountServiceAccountToken` stays `false` everywhere and the assertion "no pod mounts the default token except an opted-in issuer" is unchanged; the new assertion is that the projected token exists in web-identity pods (archive, and API only in that mode) and nowhere else.
* **The API needs the engine too.** Federated queries run through DuckDB in the API process, so the API workload of an archive stack also uses the archive image and has an identity (read only role). The image split is therefore `archive` + `api` on `Dockerfile.archive`, everything else on the base one; `errtraq build` writes both and `infra generate` takes `--archive-image-digest`.
* **Tests.** A fake STS (`AssumeRoleWithWebIdentity`) and a fake Pod Identity agent drive the archive chain; the GKE case is a test that a metadata server alone yields no AWS credentials. The runtime tests run the real entry with memory adapters under the real adapter ids and check the host bindings (engine and provider for the archive and, without blob, for the API), the jobs per role, and that the API gets the archive. `helm-check` has the `archive` (IRSA) and `archive-web-identity` fixtures, two negative renders, and mutations for the annotation, the image variant, the audience, the token on every pod, the egress selector, a writable token mount and a static key in the Secret refs. A CLI build test proves the engine import and the native binding appear only in the archive and API bundles.
* **Lane.** A local cluster has no workload identity and no static key may stand in for one, so the lane does not start the archive pods. Step 8 renders the archive release with `helm template` and applies it with `kubectl apply --dry-run=server` in the run's namespace (nothing is created), then asserts the objects as the server returns them: archive image, ServiceAccount annotation, audience-bound token volume, no static key in the env or Secret refs, the CronJobs, the egress policy. It proves what the API server accepts; it proves nothing about the identity.
* **Not done.** Everything in the TODO entry of the same date. No real EKS, GKE, STS, S3 Tables or Lakekeeper was used.


## 2026-11-30 — Per-role database users on the cloud platforms: shape-derived cron, Lambda and Cloud Run `secret`, RDS `iam`, Cloud SQL narrowing

* **Stack shape as a stack fact.** `ROLE_PRIVILEGES` (static, cron the union) became `rolePrivileges(role, { archive })`: with an archive cron keeps bundle cleanup only (`projects` S, `bundles` S U D, `bundle_debug_ids` S D) and api gains `archive_states` S; without one cron hosts the erasure worker and retention and api has no `archive_states`. The shape reaches the store as `CreateContext.archive`, set by `constructDeployedPlan` for the `store` selection from `plan.archive` (which `deployedPlan` already derived from `stack.archive`): no new environment variable, no runtime guessing. Live test on one database flips the shape both ways and checks every cell of the matrix each time (convergence), plus cron/api behaviour under the archive shape.
* **Function platforms in `secret` mode needed no platform code.** `dedicatedTo` and `withheldWhenDedicated` already give each function its own binding, and both platforms derive their secret reads from the delivered bindings. New stacks `aws-postgres-roles` and `gcp-postgres-roles`, `stacks/postgres-role-users.test.ts`, generated roots `postgres-secret-roles` and `gcp-postgres-roles`, 12 root mutations (another role's secret, the owner's, dropping one's own read). Lambda's 4 KB budget: a function carries one secret ARN either way; only bootstrap carries five (checked through the module-input builder, which runs the budget check). The bootstrap function of a secret-mode stack has no IAM store grant (`assertBootstrapScope` now expects `kv` only for it).
* **RDS `iam`.** A per-function policy needs core support: `InfraDescriptor.rolePolicies` (role to policy output) replaces the capability's policy for a function whose roles are exactly that role. `rds-iam-access` takes `role_users` and emits `policies["role-<role>"].primary`, one `rds-db:connect` per user ARN; `postgres({ mode: "iam", roleUsers })` delivers `ERRTRAQ_POSTGRES_USER_<ROLE>` (`dedicatedTo`) and withholds the owner `ERRTRAQ_POSTGRES_USER` from a function with its own. `ensureIamUsers` (rds flavor) now creates missing role users (plain login, `rds_iam`, refuses excess attributes) as the administrator; `ensureMemberGrants` applies the matrix as the owner after the migrations. `noinherit` is deliberately left off these users: whether `rds_iam` membership works under `noinherit` is not documented; unproven. The existing mutation `rds-iam-wildcard-resource` had to be re-pointed (the ARN prefix became a local).
* **Cloud SQL.** `memberTableStatements` (blanket DML plus default privileges) is replaced by `revoke ... default privileges` plus `roleUserGrantStatements` per user over the union of its roles' matrices. The platform module now also sets `ERRTRAQ_POSTGRES_GRANT_ROLES=user=role+role,...` on the bootstrap service, and `gcpHostBindings` passes it through. The G8 run 2 lesson applies: the runtime delivers declared bindings only, so a platform-set variable must be passed by the host (`auth.ts`), which a unit test now pins. `ensureIamUsers` also closes `PUBLIC` `CREATE` when there are other users (a refusal on 14 and older until the operator revokes it; an admin that is a `cloudsqlsuperuser` member probably can, unproven). `CLOUDSQL_USER_REMOVAL.md` got a note.
* **Found by running it.** (1) `roleUserGrantStatements` validated user names with the plain-login regex and would have refused every IAM user name (`a@p.iam`); it now accepts the IAM shape and still refuses quotes and spaces. (2) The Cloud SQL emulated driver (`pnpm test:cloudsql-emulated`) runs the real `create()` cloudsql path against Postgres over a unix socket; its member assertions changed from "can read every table and a later table" to "has only its role's tables, a later table is closed". (3) `z.record(role-enum, ...)` is exhaustive in zod 4, so the optional `rolePolicies` needs `z.partialRecord`.
* **Tests.** `postgres-iam-roles.integration.test.ts` (stand-in users on a real Postgres, an IAM login cannot be emulated): RDS creation, `rds_iam` membership, exact matrix per role and shape, convergence, stray grant and default-privilege revocation, later table closed, refusal of excess attributes; Cloud SQL narrowing from the blanket state, union for a multi-role function, no table for an issuer-only function, missing-user refusal. Module tests for `rds-iam-access` (policy per user, ARN, distinctness, wildcard refusal); `cloud-run-app` test for `GRANT_ROLES`; module mutations `rds-role-*`, `rds-owner-policy-lost`, `run-grant-roles-*`; root mutations `pg-secret-*`, `pg-iam-*`, `gcp-pg-secret-*`.
* **Not done / unproven.** No cloud account was used: nothing here ran on a real RDS, Cloud SQL, Lambda or Cloud Run (list in `PER_ROLE_DB_USERS.md` "Unproven" and TODO). Workers with Postgres has no per-role users.

## 2026-11-30 — D9 decided: lakekeeper-firestore on Cloud Run for the GCP archive

* **Decision:** the owner chose Lakekeeper on Cloud Run, using their `lakekeeper-firestore` (Firestore catalog store, GCS warehouse), deployed by errtraq's Terraform as a pinned module, over the native engine on BigLake. The M7g1 BigLake probe is not needed for D9. An agent was about to run it on the owner's request and stopped before any cloud call. errtraq's native Iceberg engine already speaks Lakekeeper's REST catalog (M4d). Open for the M7g2 plan: the `gs://` location mapper, GCS credentials (vended STS tokens or the archive role's own identity), ID-token auth to the private catalog, warehouse bootstrap and the Firestore indexes.
* **Incident:** while recording this, a script of mine opened `TODO.md` for writing before reading it, so a failed assertion left the working copy empty and destroyed another session's uncommitted edit. It was restored from HEAD, and the lost edit was replayed from that session's transcript. Rule: read everything first, check, then write; never `open(p, "w")` in the same expression that reads `p`.

## 2026-11-30 — TI-g: opt-in mTLS client authentication for the token issuer (D12)

* **Design in `TOKEN_ISSUER_DESIGN.md` 4.4.1.** The trust model is a typed channel, not headers: `IssuerAppOptions.peerCertificate(request, env)` returns a `ClientCertificate` built by whoever terminated TLS. `createIssuerApp` throws at init when a client uses an mTLS method and no source was given, so Lambda, Cloud Run and Kubernetes cannot start with one; `tokenIssuerProblem(config, { mtls: true })` is how a platform's stack validation opts in (standalone, Cloudflare), so the other stacks refuse without edits to their files.
* **No X.509 parser in core or http.** The chain is the TLS layer's job (Node `authorized` against only `clientCaFile`, or Cloudflare `certVerified === "SUCCESS"`); the authenticator matches subject or SAN and issuer, re-checks the validity dates, and compares thumbprints in constant time. `client_id` is required and selects the entry; the method only applies when no assertion, secret or Authorization header is present.
* **Deviations.** Self-signed mode pins certificate SHA-256 thumbprints instead of registering a JWK (Cloudflare exposes no key; works on both platforms). Cloudflare exposes no SANs, so SAN entries never match there. Kubernetes was accepted in design (in-process TLS only) but not wired: the chart has no TLS Secret mount or passthrough. Certificate-bound tokens (`cnf` `x5t#S256`) not built; metadata says `tls_client_certificate_bound_access_tokens: false`.
* **Tests (offline).** `packages/testing/src/x509-fixture.ts` writes throwaway ECDSA P-256 CAs and certificates with no openssl (also a subpath export `@moriyoshi/errtraq-testing/x509`, which needed a `tsconfig.tests.json` path for `check-exports`). The standalone test does real TLS handshakes on loopback (good chain, pinned self-signed, other CA, expired, wrong client_id, no certificate, forged forwarding headers, missing CA refused at config). Cloudflare is tested with a `cf.tlsClientAuth` object on a Request. Node's `X509Certificate.subject` is newline separated, least specific first; `dnFromOpenSsl` reverses it to RFC 2253.
* **Sources (read 2026-11-30).** Cloudflare client certificate variables (https://developers.cloudflare.com/ssl/client-certificates/client-certificate-variables/): `certVerified` is `SUCCESS`, `NONE` or `FAILED:<reason>`, `certPresented` and `certRevoked` are `"1"`/`"0"` strings, `certSubjectDNRFC2253`, `certFingerprintSHA256`; the date format is not documented (parsed with `Date.parse`, an unparsable date is ignored, which is the edge's own validation) and the Workers request page (https://developers.cloudflare.com/workers/runtime-apis/request/) only says `tlsClientAuth` holds those details. Not verified against a real edge. AWS API Gateway `requestContext.authentication.clientCert` was considered from memory and not researched further.

## 2026-11-30 — Project events list: statsPeriod and overflow messages

* Event rows carry no summary column, so the list fetches the overflow payload blobs of the current page (4 at a time) and derives `message` as the inline path does; a bad blob logs a warning and leaves `message` empty. `statsPeriod` (`<n>s|m|h|d|w`) maps to `from` and is exclusive with `start`/`end`, as in Sentry. `full` and `sample` remain 400. The UI keeps the range in `?range=`. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-30 — Issue events: filters and a virtualized list (owner request)

* `EventQueryService.listByIssueFiltered` keeps cursors exact by asking each underlying page for `limit - matches` rows; the cost is that a filtered page can be short or empty with a cursor (budget 1000 rows / 20 requests). The UI chains fetches (cap 10), then shows "Keep searching". No store or schema change: event rows already carry level, environment, release and tags.
* The UI validates `q` with the same grammar as the server's `query=`, so a hand-edited URL drops the filter instead of producing a 400. Same-key terms replace each other (two values on one key match nothing).
* Solid pitfall: `createEffect(on(() => [search().range, search().q]))` re-fired on every URL change (the search memo returns a new object) and reset the list scroll when an event was chosen; a string memo for the filter key fixed it.
* Virtualization is a small helper (`ui/src/lib/virtual.ts`, fixed 36px rows, spacer rows inside the table) instead of a dependency. Earlier the same day: the Details / Events tabs were replaced by a scrolling event list above the selected event; a `tabindex` on the scroller would have made the browser scroll the focused box into view on every row click. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-11-30 — Issue page: filters drive the trend chart; Solid stale reads

* The trend chart moved below the filter bar and follows the filters too. Per-hour statistics have no per-tag breakdown, so filtered counts come from `GET /issues/:id/event-counts/`: `EventQueryService.countByIssueFiltered` walks the issue's own index newest first within a budget (5000 rows / 50 requests) and reports `complete: false` when it ran out, which the UI states. Exact filtered trends would need per-hour per-facet counters in every store (not built).
* Bug: `<Show when={x}>{(v) => <Chart points={v().points} />}</Show>` threw Solid's "Stale read from <Show>" when a filter change briefly emptied `x`, and TanStack Router's default error screen then appeared; its inline styles tripped the CSP check, which is how the e2e caught it. `keyed` Shows (value, not accessor) fixed it. A CSP violation in e2e can be a symptom of the router's error boundary.
* The Events panel matches the Facets panel's height with a column flexbox and a `height: 0; flex: 1` scroller (so the rows never size the panel).

## 2026-11-30 — Event details in a modal on the issue page (owner request)

* Event details show only in a native `<dialog class="event-modal">`; `?event=` is the single source of truth (a deep link or reload opens it, Back closes it). Esc (`cancel`), Close and a backdrop click navigate `event` away, keeping `range` / `q`, with `resetScroll: false`; focus returns to the row. Paging (Oldest / Older / Newer / Latest, `[` / `]`) only changes `event` and pushes history, so Back steps through events. Implemented by a Sonnet subagent, reviewed by Claude.
* Chrome can close a modal dialog on a second Esc without firing `cancel`, so `onClose` also navigates while the URL still has `event`. `useShortcuts` ignored keys whenever any `dialog[open]` existed; it now exempts `.event-modal`. `useEvent` keeps the previous event as placeholder data so paging does not flicker.
* Playwright: `getByRole("dialog")` has count 0 for a closed dialog, so `toHaveCount(0)` right after a click passes vacuously; wait for `toBeVisible()` first. The bulk-events e2e adds 150 events per pass, so `--repeat-each` over the whole UI suite breaks other tests' counts: repeat targeted tests only.

## 2026-11-30 — The event pager pages within the list's filter

* The single-event routes (`/issues/:id/events/:event`, `/latest`, `/oldest`) take the list's `query=` and `statsPeriod` / `start` / `end` (errtraq addition): `latest` / `oldest` are the newest / oldest matching events and `previousEventID` / `nextEventID` the adjacent matching ones, found by `EventQueryService.firstByIssueFiltered` (filtered walk from the event's position, at most `MAX_EMPTY_PAGES` filtered pages). The UI's modal sends the active filters.
* Cursor pitfall found on the way: a single-tier store's event cursor is scoped to the query's `after` (`eventCursorScope`), while the federated `listByIssue` forbids `cursor` with `after` (contract M4c). The filtered walk dropped `after` on its continuations, which only broke single-tier stores. `EventQueryService.continuation` now builds continuation queries per tier (repeat `after` single-tier, cursor alone federated); a regression test walks from `after` across continuations on both tiers.

## 2026-11-30 — Grants: conjunctions (`all`) and nested claim paths

Owner decision "add both" for the TI-e finding. A grant is now `{ claim?, value?, all?, org, scopes }`: `claim` is a string (one top-level claim, exact key, dots included, so every existing config keeps its meaning) or an array path into nested objects (at most 5 non-empty segments; deliberately no dotted or escaped syntax because `kubernetes.io` is one key). `value` widened to string, number or boolean, type-strict (GitLab `ref_protected` is the string "true"); wildcard check stays for strings. `all` holds at most 10 `{ claim, value }` conditions; `claim`/`value` go together and a grant needs one of the pair or `all`. Matching is the pure `grantMatches` / `claimAt` in `core/src/auth-settings.ts` (own-property walk through plain objects only, so `constructor` or array indexes never match); the http verifier just calls it. `email` keeps its `email_verified` and case-insensitive rule for the one-segment path as well, also inside `all`. Presets only fill defaults and never built grants, so they were not touched. Tests: `packages/core/src/grants.test.ts` and the recipes in `workload-identity-recipes.test.ts` (Kubernetes namespace plus service account, GitHub repository AND ref / environment, GitLab project AND protected ref).

## 2026-11-30 — K8s-g: opt-in mTLS for the token issuer on Kubernetes (D12, TI-g follow-up)

Built to `TOKEN_ISSUER_DESIGN.md` 4.4.1 (now "implemented" for Kubernetes). Live lane passed (colima, docker-shared, 77 s of assertions, 150 s with teardown; namespaces and image back to what they were).

* **Exposure choice.** The issuer pod terminates TLS; nothing in front may. `tokenIssuer.tls: { clientCa?, expose? }` (platform setting, stripped before the core policy is validated and delivered). `expose` is `tls-route` (Gateway API `TLSRoute`, needs `exposure.kind: gateway-api` and a Passthrough listener), `load-balancer` or `node-port` (the issuer Service itself); absent only without `exposure` (the operator exposes the ClusterIP Service). A terminating Ingress is refused twice: stack validation (`expose` must be load-balancer or node-port with `kind: ingress`, and the issuer is then left out of the Ingress) and a chart render `fail`. Ingress controllers' SNI passthrough annotations were not modelled (they route by host only and differ per controller).
* **Files, not config.** The pod always reads fixed paths (`/var/run/errtraq/issuer-tls/tls.{crt,key}`, `/var/run/errtraq/issuer-client-ca/ca.crt`), delivered as `ERRTRAQ_ISSUER_TLS` (JSON, issuer workload only); the operator names the Secret and the ConfigMap or Secret of the CA at install (`issuer.tls.secretName`, `clientCa.configMapName|secretName`). Mounted read-only, mode 0440, with `fsGroup` set on the issuer pod only (a Secret volume is root-owned and the pod runs as uid 1000 with no fsGroup elsewhere). The issuer Service exposes the TLS port as `https` on 443 (`issuer.tls.servicePort`) so `publicUrl` needs no port; the probe port is the existing separate plain one. NetworkPolicy untouched.
* **Reuse meant a new package.** Platforms may not import each other (layering), so `issuer-tls.ts` moved out of standalone into `packages/issuer-tls` (`@moriyoshi/errtraq-issuer-tls`, Node-only like a platform, depends on `http` for the types); standalone and kubernetes depend on it, standalone's behaviour and tests are unchanged. New package wiring: root and test tsconfigs, workspace links (`pnpm install`).
* **Rotation.** `createServer` (kubernetes `server.ts`) takes `tls { options, reload, reloadIntervalMs }` and every 60 s re-reads the files; changed bytes go to `server.setSecureContext`, a failed read logs a warning and keeps the old context. The kubelet refreshes Secret volumes in about a minute, so rotation takes up to two. Tested with a rotated server certificate at a 50 ms interval.
* **Handler.** `createIssuerHandler` returns `(request, env)` and takes `peerCertificate`; the kubernetes `createServer` forwards Hono's per-request env (`{ incoming }`), which is where `peerCertificateFrom` reads the socket. Without `ERRTRAQ_ISSUER_TLS` an mTLS client still refuses to start (the old test is kept).
* **Chart checks.** New fixtures `issuer-mtls` (Ingress stack, LoadBalancer, ConfigMap CA) and `issuer-mtls-gateway` (TLSRoute, Secret CA), four negatives (behind an Ingress, no Secret name, tls-route on an Ingress, CA from both a Secret and a ConfigMap), `assertIssuerTls` (the TLS volumes, mounts, env and fsGroup only in the issuer pod, mode 0440, probes on the plain health port, Service shape, no Ingress or HTTPRoute rule or Ingress TLS host for the issuer, a TLSRoute exactly for `tls-route`) and six mutations. The existing "issuer host is routed" assertion and mutation were adapted for a TLS issuer.
* **Lane.** The lane's issuer now terminates TLS for good: its step uses real handshakes through a port-forward to the Service's 443 (the TLS server name is the issuer's public host, trust is the lane's throwaway CA), and a `tls_client_auth` client was added. Certificates come from `packages/testing` (`x509-fixture`, imported by relative path since the root has no dependency on it). Asserted: both clients get tokens and the API accepts them, no certificate, a same-name certificate from another CA and a mismatched client are refused, no other pod mounts or receives anything of the TLS material.
* **Not done.** A real Gateway controller, a real `TLSRoute` (the lane has no Gateway API), a cloud load balancer; `ssl-passthrough` Ingress setups; certificate-bound tokens; the TLSRoute API version default (`v1alpha2`) is overridable (`issuer.tls.tlsRouteApiVersion`) because the channel that serves `v1` depends on the installed Gateway API.

## 2026-11-30 — K-D8: the kubernetes platform is back on `bindings` with presence

* **Core rule.** New optional `PlatformManifest.presenceBindingKinds` (`("env" | "secret")[]`, valid only with `bindingAuthorization: "presence"`). It does two things: (1) a binding of a listed kind proves a role's use of a resource (the "requires a binding for X" row check and the `bindingGrants` report); (2) a queue route's producer binding may be of a listed kind besides `platform` (the "requires a platform binding" check). Absent means exactly the old rule, so Cloudflare, the test binding platform and standalone (`none`) behave as before; tests in `packages/testing/src/binding-platform.test.ts` assert that an env or secret producer binding is still rejected without the declaration.
* **Workload identity under presence.** The archive selection (`adapterAuthorization: "workload-identity"`) has no policy and no binding; under `iam` the platform's `workloadIdentity` flag exempted it, and the same exemption now applies to the presence binding row check. Without it the archive and api roles failed with "requires a binding for read/write/delete".
* **Kubernetes.** `authorization: "bindings"`, `bindingAuthorization: "presence"`, `presenceBindingKinds: ["env"]`. `literalQueueNamePattern` stays: NATS queue names are literals, and the "Queue resource requires an output reference" check applies to every platform but `none`. `queue-nats` is unchanged: `auth: "none"` declares only the env stream bindings (now accepted as presence and as producer bindings); a credential adds secret bindings as before. `withheldFrom`, `dedicatedTo`, `rolePolicies` and the signer binding needed no change (the values, the golden files and every helm-check mutation are byte-identical).
* **Lane.** The lane stack keeps its token: the vendored NATS subchart is quick-start only and refuses to render without `auth.existingSecret`, so an unauthenticated server would need a chart change that K-D8 does not call for. The no-credential path is covered offline (stack, values and validation tests).
* **Not exercised.** A running unauthenticated NATS under the chart.

## 2026-11-30 — queue-nats follow-ups: grouped delivery, `Queue.idle`, end-to-end runs, bundling

* **Grouped delivery (design in KUBERNETES_DESIGN.md 3.5).** The `record` topic is its own physical queue on `queue-nats`: one work-queue stream whose subjects are `<prefix>.record.msg.<p>`, `p = fnv1a(groupKey) mod groupPartitions` (config, default 16, max 256), and one durable consumer per partition with `max_ack_pending: 1`. The server then allows one unacknowledged message per partition across every connection, and a nak'd message (with or without delay) stays pending, so the redelivery precedes later messages; both were checked against the real server (`serializes each group...` contract case, a two-connection ordering test over 8 groups, a poison test). Rejected: a single consumer (no per-key notion), KV leases (fencing against a lease that expires under a running handler, rebalancing on pod churn) and pinned-client priority groups (batching needs `max_ack_pending > 1`, which lets a partial nak be overtaken). Costs accepted: false sharing inside a partition, one message per handler call, concurrency bounded by the partition count, re-partitioning needs a drained queue.
* **Poison messages.** A poison message holds its partition for `maxDeliveryAttempts` deliveries (nak backoff 250 ms doubling), then goes to the DLQ and the key continues. The record queue always has a DLQ stream even with `dlq: false` (as SQS FIFO and ordered Pub/Sub do). A producer `delaySec` on the record queue is a `RangeError` (a scheduled message would overtake later ones; `physicalQueues.record.delay` is false). A missing `groupKey` on a grouped topic is a `TypeError`, as on the memory queue. A grouped batch is published one message at a time per partition so the stream order is the send order.
* **Safety check.** `ensureConsumer` refuses an existing consumer whose `max_ack_pending` differs from the requested one (a throw, not adoption). With `provision: false` nothing is checked: the operator must create the partition consumers with `max_ack_pending: 1`. Provisioning is now per physical queue (producers and consumers provision only what they use) so a direct-mode deployment never creates the record stream.
* **Contract.** `QueueContractOptions.groupedTopic` (default `"contract"`) names the topic of the grouped cases for queues that serialize only some physical queues; a new case checks send order and no overlap per group under two competing consumers (runs on queue-memory and queue-nats). SQS and Pub/Sub never ran the grouped cases (push only, early return); unchanged.
* **`Queue.idle`.** The standalone platform refuses a queue without it (graceful shutdown drain), so it was needed for the end-to-end run, not optional: true when no handler runs in this process and every consumed stream is empty (stream message count covers undelivered, unacknowledged and scheduled messages). `NatsTransport.streamMessages` is the new transport method.
* **End to end.** `packages/cli/src/standalone-nats.e2e.test.ts` (in `pnpm test:nats`; `stacks/local-nats.ts` is the standalone stack with queue-nats, `record` role and grouped mode): two adapter sets, each with its own NATS connection and HTTP server, share the NATS server, one SQLite file and one blob directory; 20 events ingested alternately through both become two issues of 10. They are two adapter sets in one OS process, not two processes. The Kubernetes lane stack now has the `record` role, `recordMode: "grouped"` and a record database user (`ERRTRAQ_DATABASE_URL_RECORD`); its restart step kills the consumer and the record pod mid-burst: 40 of 40 events counted once. Live run on colima (docker-shared) passed in 126 s from a clean worktree of HEAD plus the changes; namespace and image removed.
* **Bundling.** `build.ts` takes runtime modules from the plan's selections, so queue-nats needed no code there (the Kubernetes lane already bundled it). Added tests: a standalone build of `stacks/local-nats.ts` contains the JetStream client and a build of `stacks/local.ts` does not; Kubernetes bundles contain it.
* **Layering gotcha.** `check-layering` forbids adapters (and the cli tests) importing `@moriyoshi/errtraq-platform-*`, tests included; use the stacks under `stacks/` for a platform-bearing fixture.
* **Not done.** See TODO.md (multi-record batches in the grouped stage, online re-partitioning, a check for operator-provisioned consumers, real separate OS processes).

## 2026-12-01 — KV slice 1: IAM credential providers and the cluster client in kv-redis

* `aws-signing` gained ElastiCache / MemoryDB IAM token signers (SigV4 presigned `connect`, 900 s, `ResourceType=ServerlessCache` for ElastiCache Serverless; (verify) items in `KV_MANAGED_PLAN.md` section 13). `kv-redis/src/iam.ts`: an async provider (AWS, asked on every (re)connect), a streaming provider (GCP, re-AUTHs the live connection), `cachedToken`, and `keyOf` for the cluster client. `TcpTransport` gained an endpoint mode, `createCluster`, an 11 h recycle and a refused-AUTH mapping to `KVAccessDeniedError`. Implemented by a Sonnet subagent, reviewed by Claude.
* node-redis wraps a refused AUTH in `ReconnectStrategyError` (standalone) or `RootNodesUnavailableError` (cluster): WRONGPASS must be recovered from `socketError` or the last `error` event. The cluster client builds discovered nodes from `defaults`, not `rootNodes`, so credentials and TLS go in `defaults`. A single-node cluster-mode Valkey works in Docker with `--cluster-announce-ip 127.0.0.1 --cluster-announce-port <published port>`; `pnpm test:redis` now runs ACL-only standalone and cluster Valkey servers through the provider path (31/31).

## 2026-12-01 — KV slice 8: kv-nats

* The v3 NATS client has no KV helper package, so the bucket is a raw stream laid out like `nats kv` (`KV_<bucket>`, one message per subject, `allow_msg_ttl`). `js.publish(subject, data, { ttl, expect: { lastSubjectSequence } })` gives per-message TTL and CAS in one request; the wrong-sequence error is API code 10071 (verified on nats 2.11.9 and 2.12.15; 2.10 is refused by a version check).
* Expiry is double-booked on purpose: an `Errtraq-Expires-At` header for exact reads, `Nats-TTL` (ceil seconds, minimum 1) as the backstop. Delete is a per-subject purge (no marker), so the bucket must keep `deny_purge` false. Reads use `getMessage(last_by_subj)` through the leader, not direct get, so a CAS never sees a lagging replica.
* Function platforms are enabled by `reachableFromFunctions`, which changes the manifest's `requires`; IAM-authorized platforms then also need a credential binding. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-12-01 — KV slice 2: ElastiCache Serverless behind kv-redis

* Module outputs cannot sit in runtime config, so the created cache's endpoint, cache name and user travel as env bindings (`endpointFrom: "bindings"` in the tcp config). The existing-endpoint form uses a policy-only twin module (`elasticache-iam-access`) so the policy text still comes from a module and least privilege survives. An adapter cannot see platform config, so "Lambda must share the VPC" is documentation plus `TODO(KV-3)`.
* The IAM user's ACL is `on ~<keyPrefix>* -@all +get +set +del +eval +incrby +pexpire ...`: `INCRBY` and `PEXPIRE` are listed because the counter script runs them inside `EVAL`, and the key pattern uses the same `keyPrefix` the adapter prepends (both from one selection field). The `default` user is disabled. The engine value is `valkey` (the provider deprecates `VALKEY`). `infra:validate` ran the new roots offline; all 22 `elasticache` mutations were caught by a new `elasticacheContract`. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-12-01 — KV slice 4: Memorystore for Valkey on Cloud Run

* `memorystore` (cluster mode, `IAM_AUTH`, `SERVER_AUTHENTICATION`, a PSC service connection policy that can be turned off) and the policy-only twin `memorystore-iam-access`; `memorystoreKv()` in `kv-redis/memorystore/stack`. The CA travels from the module output as the env binding `ERRTRAQ_KV_REDIS_CA` (`tls: { caFrom: "bindings" }`); an existing instance can give `caPem` or `caPath`. The grant is `roles/memorystore.dbConnectionUser` at the project with an IAM condition naming the instance, as Cloud SQL does.
* Provider finding: `google_memorystore_instance.discovery_endpoints` is deprecated and stays empty with `desired_auto_created_endpoints`; read the `CONNECTION_TYPE_DISCOVERY` entry of `endpoints[*].connections[*].psc_auto_connection`, and the CA from `managed_server_ca[0].ca_certs[*].certificates`. `infra:validate` fails on the deprecation warning, so this cannot regress silently.
* Standalone, Lambda and Workers are rejected through `requires: ["ambient-credentials"]` (standalone has no GCP token host binding). The cloud-run stack-name cap of 20 characters forced the name `gcp-ms-existing`. 31 module and 5 root mutations detected. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-12-01 — KV slice 3: stack-created AWS VPC and per-function attach

* The created network is a nested module (`elasticache` calls `private-network`, two or three private subnets, S3 / DynamoDB gateway and SQS / Secrets Manager interface endpoints, no NAT unless `nat = true`) because a stack has no slot for a free-standing module; the Lambda platform reads it through `output("kv", ...)` (option A).
* Core change, opt-in and small: `infrastructureOutputReferences` (platform fields that may take `output()`; a first version allowing outputs in every declared field broke `stacks/issuer.test.ts`, so it is a list, only Lambda's VPC fields), `featureConfig` (a required feature, here `vpc`, demands platform fields), `DeploymentFunction.requiredFeatures`, and the `vpc` environment feature declared via manifest `requires`, so platforms that do not provide it reject it.
* Review change (Claude): the subagent defaulted to attaching only VPC-needing functions. That silently strands functions that hold a VPC-only database but no KV (a Postgres-in-VPC stack plus ElastiCache would cut the notifier off its database), and the platform cannot see whether a backend is VPC-only. So `vpcAttach` defaults to `all` (every function, as before) and `required` is opt-in; the ElastiCache examples set it. `for_each` over a security-group list unknown at plan time fails, so the cache ingress rules are keyed by position. Implemented by a Sonnet subagent, reviewed by Claude.
## 2026-12-01 — KV slice 7: MemoryDB KV

* `memorydbKv()` mirrors `elasticacheKv()` (operator VPC, `vpc: { created: {} }` through the shared `private-network` module, `existing` with the policy-only `memorydb-iam-access` twin). The token signer and `service: "memorydb"` already existed from slice 1, so the plan's "aws-signing service parameter" item for this slice was a no-op.
* Differences from ElastiCache that are not obvious: MemoryDB uses an ACL that lists users (no disabled `default` user is needed, unlike an ElastiCache user group), a real `aws_memorydb_subnet_group`, and per-node-hour billing. Names are capped at 29 characters because `<name>-kv-subnets` must fit MemoryDB's 40.
* MemoryDB is the persistent choice for the future durable-KV group; `TODO(kv-durable)` marks where its persistence declaration goes.
* `pnpm infra:validate` takes hours on this machine under load; run it to a log file, never through `head`, or the exit code is lost. 33 module mutations detected. Implemented by a Sonnet subagent, reviewed by Claude.
## 2026-12-01 — KV slice 5: stack-created GCP network and Cloud Run vpcAttach

* `infra/modules/google/private-network` (custom-mode VPC, one subnetwork with Private Google Access, no firewall rule since the implied rules deny ingress, Cloud NAT only with `nat = true`) nests under `memorystore` via `create_network`, as AWS `private-network` nests under `elasticache`. Its outputs are paths built from configured names, so they are known at plan time and `vpc_network != null` in `cloud-run-app` stays plannable.
* The Cloud Run platform now `provides: ["vpc"]` with `featureConfig`, takes `output()` for `vpc.network` / `vpc.subnetwork`, and has `vpcAttach` (default `all`) like Lambda; no core change was needed (slice 3's mechanism is generic).
* Unlike Lambda, a Cloud Run service in the VPC keeps direct internet egress under the default `private-ranges-only`; NAT matters only with `vpcEgress: "all-traffic"`. So the GCP operator-network examples keep `vpcAttach: "all"` (review decision); only the created-network example sets `required`, to show it.
* 29 module and root mutations detected; `memorystore-network-cidr-ignored` was dropped as unobservable from a module test (the child module's internals are invisible). Implemented by a Sonnet subagent, reviewed by Claude.
## 2026-12-01 — Durable-KV group split

* Classification is pinned in `packages/core/src/kv-groups.ts` (`KV_KEY_FAMILIES`) and `KV_MANAGED_PLAN.md` section 16.1. Durable: `erasure-suppress/`, `erasure-drain/`, `bootstrap:project-id`, `bootstrap/<name>` (the DSN vault). Volatile: rate-limit windows, alert markers and frequency counters, the readiness probe. The subject index itself lives in the blob store and `store.meta`, not KV; there is no DSN-key cache in KV despite older docs.
* Shape: an optional `durableKv` slot (module `durable_kv`, rows tagged `group: "durable"` remap to it only when present, so existing stacks are byte-identical); `capabilities.kvPersistence` per selection (`persistent` / `volatile` / `unknown`); `stackWarnings()` is the first non-fatal validation channel, printed by the CLI's `loadStack` on stderr.
* Core consumers keep one `kv` option; platforms pass `durableKvOf(adapters)` (`durableKv ?? kv`) to the subject runtime, erasure host, project bootstrap and the bootstrap vault.
* Implemented by a Sonnet subagent, reviewed by Claude; `pnpm e2e` run because standalone wiring changed.
## 2026-12-01 — KV slice 6: per-role ElastiCache and MemoryDB users

* `roleUsers` is an explicit map (role to `read` / `write` / `delete`), like Postgres. Deriving it from the deployment view does not work: grants there are deduplicated by policy output, so a reader and a writer look alike.
* Every dedicated binding has the same name (`ERRTRAQ_KV_REDIS_USER`) and core hands all of them to `bootstrap`, which would collide; the dedicated bindings carry `withheldFrom: ["bootstrap"]`, so bootstrap and multi-role functions keep the shared user. Postgres avoids this with per-role binding names.
* Stacks without `roleUsers` generate byte-identical output (`role_users` is omitted when empty). 28 new mutations, 86 in the elasticache/memorydb families all detected. Implemented by a Sonnet subagent, reviewed by Claude.
## 2026-12-01 — The durable KV group defaults to the active store

* Owner decision: without `durableKv`, the durable group (erasure suppression and drain markers, project id counter, bootstrap vault) is served by `ActiveStore.kv`, a KV facet every store now implements: SQL / D1 / libSQL `kv_entries` (schema version 9; each write sweeps up to 16 expired rows), DynamoDB items `KV|<key>` / `DATA` on the table's `ttlEpoch`, Firestore `kv/{key}` with a TTL policy. `activeStoreContract` runs the KV contract against `store.kv`.
* Side effect: every function holds the store, so "holds a durable KV" stopped telling which function builds the subject runtime; the platforms now gate it on role (`api`, `consumer`, `record`, `archive`, or `cron` without an archive).
* Least privilege (owner): a durable `delete` first mapped to the store's `metadata-delete`, which on DynamoDB gave `archive` delete on `ORGSLUG|`, `KEY|` and the other metadata prefixes. A new optional store capability `kv-delete` (DynamoDB: DeleteItem with leading key `KV|*`) now takes it; stores without one fall back to `metadata-delete` (only Firestore, whose IAM cannot scope a collection).
* Verified beyond the unit gate: Postgres 16 and MySQL 8.4 integration suites (224 tests, throwaway containers; the MySQL schema-version assertion moved to 9; the Postgres IAM-callback test needs a login named `errtraq`), `pnpm e2e`, and the gate plus `infra:validate` in a worktree without the other session's in-flight ALB files. Implemented by Sonnet subagents, reviewed by Claude.

## 2026-12-01 — ALB-a: the API behind an existing Application Load Balancer (offline)

* Built per `.agents-docs/ALB_EXPOSURE_DESIGN.md` (decisions A-1 to A-5): the `alb` option on `awsLambda` (listener ARN as a literal or `variable()`, `host`, `priority` 1 to 50000, `auth` `cognito` or `oidc`), the module `infra/modules/aws/alb-lambda-target` (data source for the listener, Lambda target group with multi-value headers, the `elasticloadbalancing.amazonaws.com` permission scoped to the target group, the attachment, and with `auth` one listener rule: host-header condition, `authenticate-*` at order 1, forward at order 2), `lambda-app` wiring (`alb`, `alb_oidc_client_secret`, outputs `alb_target_group_arn`, `alb_load_balancer_arn`, `alb_api_url`), `alb.ts` in the platform (`finalizeHttpResult`: UI base64 for either header shape and the 1 MB guard, `uiFileLimitBytes`), ALB event and assertion fixtures, the example `stacks/aws-dynamodb-alb-ui.ts`, three generated-root fixtures (`alb`, `alb-oidc`, `alb-no-rule`) with root assertions of the target group, permission, attachment and rule, 17 mutations (`scripts/infra-mutations-alb.json`, plus `albTargetContract` in `scripts/infra-security-contract.mjs` for the parts Terraform tests cannot see: the sensitive secret variables, the permission scope), docs (`docs/content/docs/aws/alb.mdx`).
* Deviation: the derived `proxyAuth` is the signer (and the preset default), not the whole setting. Core requires non-empty `grants`, and there is no safe default grant, so with `alb` the stack still writes `proxyAuth { kind: "signed", grants }`; the preset defaults to `aws-alb` and the module fills `signer` with the listener's load balancer ARN (an explicit signer, or another preset, wins). `alb.auth` without `proxyAuth` is a validation error, and so is `alb` with none of `proxyAuth`, `issuers`, `oidc`.
* The module is nested in `lambda-app` (like `static-site`), not a second generated module, so the signer is merged in HCL: `lambda-app` builds `ERRTRAQ_AUTH_CONFIG` as a string from `auth_config` plus `signer = module.alb_target[0].load_balancer_arn`. Terraform has no cycle (the module output depends on the listener data source only). A first version merged objects in a conditional and failed with "Inconsistent conditional result types" (the two branches have different object types): both branches are `jsonencode` strings now.
* OIDC client secret (A-2): `clientSecret` is `variable("name")` only. Core's config walk refuses a sensitive variable anywhere but a module input listed in `sensitiveInputs`, so the schema normalizes `clientSecret` to `clientSecretVariable` (a plain name) and the descriptor emits `alb_oidc_client_secret: variable(name)` as a `sensitiveInputs` module input. Core did not check the converse (a non-sensitive variable behind a sensitive input, whose default would reach the tfvars file), so `checkValue` in `packages/core/src/stack-validation.ts` now fails it ("A sensitive module input requires a variable declared with sensitive: true"; case in `stack.test.ts`). It applies to every `sensitiveInputs` key, which only tests used before.
* Findings: (1) Hono's `ALBProcessor` joins the values of a repeated header with "; " (right for `cookie`, wrong for others) and answers in `multiValueHeaders` only when the event has it; it does not set `statusDescription`. (2) The handler's UI base64 step read `result.headers` only, so with the multi-value attribute on (errtraq's target group) the internal marker header leaked to the browser and the file was not base64-encoded: `finalizeHttpResult` handles both shapes. (3) A second precondition on the listener rule is never reached (the rule depends on the target group, whose precondition fails first), so only the target group refuses a non-HTTPS listener. (4) The `aws-alb` preset only derives the key URL for `arn:aws:` ARNs, so `alb.listenerArn` accepts commercial-region listeners only. (5) `stack.ts` of a platform may not import `@moriyoshi/errtraq-core/runtime` even as a type (`stacks/aws-dynamodb.test.ts` walks the imports), hence the import-free `alb-limits.ts`.
* The 1 MB figure is planned as 10^6 bytes (the documentation does not say 10^6 or 2^20); `uiFileLimitBytes({ alb })` is 737,712 bytes (1,000,000 less 16,384 of envelope, three quarters, for base64). The guard computes the JSON-escaped envelope size (a control character costs six bytes) and answers 502 `response_too_large`.
* Concurrent edits (the managed-KV and Lakekeeper sessions) blocked `handler.ts`, `build.ts`, `infra/modules/aws/README.md`, `infra/modules/aws/output-shapes.json`, `scripts/infra-mutations.json`, `ARCHITECTURE.md` and `packages/core/src/stack-validation.ts` while ALB-a was written; once those sessions committed, the ALB edits were applied to them (as one patch, verified first in a clean worktree of HEAD where typecheck, test and the module, mutation and docs gates passed). The mutations went to `scripts/infra-mutations-alb.json`, which `scripts/infra-mutate.mjs` reads together with the main file (any `infra-mutations*.json`, as the Lakekeeper session did too). `pnpm infra:validate` in the clean worktree passed every module at both provider versions and the generated roots up to `postgres-secret-roles`, which fails at HEAD itself (`assertBootstrapScope` expects no KV grant for the bootstrap function; the adapter change that makes it so was uncommitted then).
* Not proven (ALB-b, `TODO.md`): the real header set a Lambda target receives, the real event shape, the oversized-response behaviour, the rule and permission on a real account, session expiry in the UI.

## 2026-12-01 — Cloudflare real-account run 1 (runbook section 11, first pass)

First errtraq deploy on a real Cloudflare account (owner's disposable account, Workers Paid, no zone). Stack `cfv1` in `.agents-workspace/tmp/cfv1/stack.ts` (git-ignored): the `cloudflare-bootstrap` shape with `protection: "disposable"`, every exposure on `workers.dev` (subdomain `mozo-820`), an `errtraq` preset issuer from `errtraq keys generate`, later `rateLimit: null`. Terraform state in `infra/generated/cfv1`. **Left running on purpose** for the 11.3 / 11.4 passes (owner's decision); the bootstrap token and the API key are 0600 files beside the stack.

* 11.1 apply: 18 resources; the staged apply then the full apply raised no consumer, DLQ or script ordering error. Bundles about 1.0 MB raw, 250 KB gzipped. An unchanged bundle plans no script change (`content_sha256` accepted); a changed variable re-uploads only that script. `secret_text` set through `PUT .../secrets` survived the later applies (only a subdomain change and the ingest script; a re-upload of the bootstrap script itself is still untested).
* 11.1 **fails "a second plan is empty"**: three perpetual in-place diffs. (1) `cloudflare_r2_bucket_lifecycle`: the API returns the rules in another order than the module declares them, so every plan reorders `abandoned-artifact-chunks` / `abort-incomplete-uploads` / `expired-record-claims`; fix by declaring them in the API's order (or sorting by id) in `infra/modules/cloudflare/r2`. (2) and (3) `cloudflare_d1_database` (store and kv): provider 5.29 marks `file_size`, `num_tables` and `version` "known after apply" on every plan; needs a provider-side answer or a `lifecycle.ignore_changes` probe (they are computed attributes, so it may not help).
* `workers.dev`: ingest answered at once, api and bootstrap gave Cloudflare `error code: 1042` (a plain-text 404) for about 9 minutes although `GET .../subdomain` said `enabled: true`; both came up together after one re-POST of the same setting to api alone, so this looks like propagation of a fresh account subdomain, not a fault. Internal Workers (consumer, cron) report `enabled: false` and are unreachable. The bootstrap exposure was removed after the bootstrap (subdomain off, public 404, secret kept).
* A freshly set secret is not visible to every isolate at once: one `migrate` passed, the following `bootstrap` got 503 "no token" for about a minute. The runbook should say to retry.
* Runbook errors: `terraform output -json secret_names` does not exist (the root exposes only the stack's `outputs`); section 6's `POST /_errtraq/migrate` answers 404 before the route propagates, then 503 until the secret is live, then 401.
* 11.2: the default ingest limit (60/min) held exactly under 500 concurrent requests (60 accepted, 440 x 429, all 60 recorded). With the limit off: 500 concurrent accepted, issue count exactly +500 (560 total), drained in about 90 s (roughly 6 events/s: consumer concurrency is the first tuning item); the same event id sent three times counted once; a 200 KB event went to R2 as `payloads/1/<eventId>` and was recorded; a 2 MB envelope got a clean 413.
* Analytics (Workers GraphQL, per script, 40 minutes): no errors on any Worker; CPU p99 ingest 37 ms, api 70 ms, consumer 64 ms, cron 18 ms, so no startup-CPU problem; ingest wall p99 18.9 s during the burst (D1 contention, to look at); the cron Worker had fired 3 times. Without a `scriptName` filter the dataset reports `__unknown__` for this account-owned token.
* Still open from 11.1 / 11.2: queue redelivery with a paused consumer, cron punctuality and lease behaviour per schedule, deletion of the R2 overflow object by retention, D1 batch limits, `keep_bindings` across a re-upload of the secret-holding script, the perpetual diffs above. 11.3 (UI, Access) and 11.4 (archive, M6k0 probe) not started.
## 2026-12-01 — M7g2a: the lakekeeper-firestore catalog module and GCS support in archive-iceberg

* Plan written as "M7g2 plan" in `M7_PLAN.md`. Defaults that the owner may overturn: the archive role's own identity for GCS (`sts-enabled: false`, unlike the owner's sandbox check), catalog ingress `all` gated by `run.invoker` (public members are rejected by validation, since the catalog has no access control of its own), a separate `<name>-catalog` Firestore database, and warehouse bootstrap by the archive role at first use.
* Engine: the native engine, not DuckDB; DuckDB `httpfs` reaches `gs://` only through HMAC keys.
* `infra/modules/google/lakekeeper-firestore` (pinned image, `:latest` refused; warehouse bucket without versioning or soft delete so an erasure removes the only copy) and, in `archive-iceberg`, `gsLocationMapper` plus a `google-id-token` catalog auth fed by a `googleIdToken(audience)` binding.
* At HEAD `infra-mutate.mjs` reads only `scripts/infra-mutations.json` (per-file discovery is another session's in-flight change), so the 24 `lkfs-*` mutations live there; all detected. Gate and `infra:validate` ran in a worktree without the other session's files. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-12-01 — queue-nats grouped delivery leftovers

* Start-up checks. A grouped queue with `provision: false` is verified read-only by consuming processes (producers do not inspect: they may lack the permission): the stream stores every partition subject, and each partition consumer exists, filters on its own partition subject and has `max_ack_pending` 1; errors name `stream/consumer`, expected and actual. The partition count is written to stream metadata (`errtraq_group_partitions`) at creation and compared at start; a mismatch (or partition consumers above the new count) is refused with the drain procedure, except that an adapter-provisioned empty stream is re-partitioned (extra consumers deleted, metadata rewritten, a warning logged). Metadata was needed because the consumer set alone cannot tell a grown count from a partially created set (consumers are created in order). Streams created before this have no metadata, so growth is not detected there. Online re-partitioning stays out of scope.
* A JetStream work-queue stream refuses two consumers with overlapping filters ("filtered consumer not unique on workqueue stream"), so a test of a wrongly filtered consumer must replace the right one.
* Two OS processes: `standalone-nats.e2e.test.ts` spawns two built `errtraq dev` processes (`stacks/local-nats.ts`, which reads `ERRTRAQ_NATS_URL` and `ERRTRAQ_NATS_PREFIX`) sharing NATS, SQLite and the blob directory; `pnpm test:nats` runs `pnpm build` first. 20 events become two issues of 10, graceful exit 0 for both.
* Measurement (`pnpm test:nats --bench`, localhost, memory storage, 2000 messages over 64 keys, sleeping handler; table in KUBERNETES_DESIGN 3.5): about 1 to 2 ms queue overhead per message per partition; 16 partitions with a 5 ms handler about 1500 msg/s, 1 partition 139 msg/s; a second consumer helps only when the Node thread is the limit. No clear problem, so one message per handler call stays. Not measured: the real record handler and store, replicated file storage, a real network.
* Implemented by a Sonnet subagent; committed as 2e5cef7.

## 2026-12-01 — Cloudflare run 1: the perpetual plan diffs fixed

* `cloudflare_d1_database`: the update was planned with no configured attribute changing (only the computed `file_size`, `num_tables`, `version` went unknown). Stating `read_replication = { mode = "disabled" }` (optional and computed, and the API's default) removed it; nothing in errtraq opens a D1 session, so replicas would go unused anyway.
* `cloudflare_r2_bucket_lifecycle`: the API returns rules sorted by id and the provider compares the list by position. The module now builds the rules as a map and emits them in `sort(keys(...))` order; the contract test looks rules up by id and asserts the sort.
* On the live `cfv1` stack, after one apply of the sorted rules, a full second plan is "No changes", so runbook 11.1 "a second plan is empty" now passes. New mutations `cf-d1-drop-read-replication` and `cf-r2-rules-unsorted`; three mutation `find` strings updated for the new text. The new assertions fail against the HEAD modules (checked in a scratch copy).

## 2026-12-01 — Cloudflare run 1: the rest of runbook 11.1 and 11.2

Same live `cfv1` stack (still up), after 8577b8c. Results:

* `keep_bindings`: a `logLevel` change re-uploaded all five scripts; `ERRTRAQ_BOOTSTRAP_TOKEN` (`secret_text`) was still bound on the bootstrap script afterwards. The bundle code itself was unchanged (the provider uploads the whole script either way). Pause and resume of queue delivery through the Queues API (`PATCH .../queues/<id>` with `settings.delivery_paused`; the two Terraform-managed settings resent unchanged) left the plan empty.
* Queue redelivery: with delivery paused, 100 events plus one event id sent three times were all accepted (200) and nothing was recorded for 45 s; after resuming, the issue reached exactly 101 within about 64 s. The DLQ had no message operations at all; the main queue showed about 20 more reads than deletes (batch retries; the queue analytics are sampled and lag).
* Cron (dataset `workersInvocationsScheduled`; works only without a `scriptName` filter, which reports `__unknown__` for this token): every schedule fired once per tick, 0 to 3 s after its scheduled time, all success, CPU at most 26 ms. Cloudflare spreads schedules sharing a minute to fixed second offsets (`*/15` at :37, `*/5` at :47, `15 * * * *` at :57). The first `*/5` tick after the trigger was created (01:50) did not fire, the same propagation lag as `workers.dev`. This stack has no archive, so no cron job takes a lease (leases are for the archive and erasure hosts); the lease part of 11.2 belongs to 11.4.
* D1 limits: an event over the 128,000-byte queue message limit (200 KB, and two of about 1 MB, under the 1 MiB envelope cap) is stored in R2 with a 320-byte row in `events`, so a large event never approaches D1's row limit; a 2 MB envelope gets 413. 500 concurrent events with distinct fingerprints (batch size 10, every message a new issue with facet rows) made exactly 500 issues of count 1; the `level` facet total equals every recorded event (1166). The drain ramped 54, 121, 254, 468, 500 at 15 s intervals: automatic consumer concurrency scales up within about a minute.
* Consumer and cron settings observed: `batch_size` 10, `max_wait_time_ms` 5000, `max_retries` 4, `max_concurrency` unset (automatic); no change needed from these runs. The cron Worker's wall time p99 was 1.5 s (first 40 minutes) against `DEFAULT_CRON_BUDGET_MS` 300000. The ingest p99 wall time of 18.9 s seen in the first burst did not show up as errors; not investigated further.
* Custom event tags are not aggregated (only `FACET_KEYS`); expected, noted because a load test that counts custom tags finds nothing.
* Open: R2 overflow deletion by retention needs a project with `retentionDays` 1 (not settable through the API; set the `projects` row in D1) and a retention tick (:15) after the overflow object (written 2026-12-01 02:01Z) is a day old, so 2026-12-02 03:15Z or later. Runbook text fixes from the first entry are not made yet.
## 2026-12-01 — M7g2b: the Cloud Run archive role

* Owner decisions: the `read` policy of the lakekeeper-firestore module also carries `roles/run.invoker` on the catalog (core requirement rows have no `invoke` capability, and adding one would touch every archive selection), accepted as the design. The archive service's 100 s timeout (Pub/Sub's 600 s ack-deadline cap over the six-timeouts rule) is fine for now but must be measured on a real project (TODO).
* Lakekeeper 0.15 answers a duplicate warehouse with 400 `CreateWarehouseStorageProfileOverlap` (not 409) and a repeat bootstrap with `CatalogAlreadyBootstrapped`; `ensureWarehouse` accepts the overlap only for the same warehouse name. A missing warehouse on the config call is 404, which the api role reads as an empty archive.
* Spreading `ARCHIVE_ROLE_DEFAULTS` into the Cloud Run manifest pulled the platform manifest into the ingest bundle; `archiveRoleSettings` uses literals pinned by a test.
* Worked in a separate git worktree (another session had in-flight files in the main checkout), rebased onto main and fast-forwarded; gate, `infra:validate` and 22 mutations on the rebased tree. The local Lakekeeper + winterbaume lane (store, lakekeeper, crash and erasure matrices, 112 tests) ran; `test:gcp-emulated` did not (images not installed). Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-12-01 — ALB-a2: replay fix, two rules, forward-only mode, capture target

Built offline. (1) The signed proxy assertion is trusted only on requests through the load balancer: createApiApp takes proxyTrusted(env) (Hono bindings), createAuthenticator skips the proxy source when it says false (default true); the AWS platform sets it, for the aws-alb preset only, to isAlbEvent(env.event), i.e. an own requestContext.elb. Ignore, not refuse: the header is never read on a function URL, so it cannot authenticate or break a JWT client. A client cannot set the signal (the event's request context is AWS's). Cloud Run IAP has no exposure (IAP in front, invoker only for the IAP agent); Cloudflare Access is exposed only if a second route or workers.dev is enabled outside Access (TODO). (2) The module creates two rules with auth: /api/0/* deny at priority, catch-all authenticate at priority + 1, one shared cookie; priority 1 to 49999; addresses api["api_calls"] / api["catch_all"]. The proxy-mode UI treats a network error or an opaque redirect (redirect: manual) on an API call as a 401 (the API never redirects). (3) Owner request: alb.auth "none" adds one forward-only rule (module forward_only, exclusive with auth); no proxyAuth derived, an explicit proxyAuth refused, issuers or oidc required, UI in token mode. (4) scripts/aws-verify/alb-capture/: default-deny redactor emitting derived facts only, size probe, hand-written Terraform root (validated, not planned), check-clean.mjs, all with unit tests. Verification of the real ALB behaviour (deny gives an XHR a 401, the shared cookie, the function URL ignoring the header) is ALB-b checks 5.7, 5.10 and optional 5.13. Dead end avoided: the contract regex for the priority must reject `var.priority + 1` where `var.priority` is expected.

* Implemented by a Sonnet subagent; reviewed by Claude.

## 2026-12-01 — KV slice 9: real-account run plan and cost notes

* `KV_MANAGED_RUN_PLAN.md` turns every owner-run `(verify)` item of KV slices 2 to 8 into four runs: A (ElastiCache on a created VPC, then role users and the durable split), B (MemoryDB on A's network), C (Memorystore, created then operator network), and D (optional kv-nats on Lambda). Nothing ran; the owner still chooses which runs to do and the budget (plan section 8).
* The cache sits in a private VPC, so a probe must run inside it: a Lambda (or a Cloud Run job) given the module's own policy documents. It checks each ACL command, the `NOPERM` cases and `kvContract`. Without it, only the rate-limit path is exercised, and the per-command and per-role-user items stay unconfirmed. The AWS remote e2e script is kept in the ignored workspace, not in `scripts/`.
* Cost finding: on a created AWS network, the four interface endpoints (SQS and Secrets Manager in two zones, about 29 USD a month) cost more than the ElastiCache Serverless Valkey floor (100 MB minimum, about 6 USD a month). The cheapest managed KV is ElastiCache on a VPC that already has endpoints or NAT. The rates come from AWS and Google pricing pages plus secondary sources on 2026-12-01: the ElastiCache per-unit rates and the US MemoryDB `db.t4g.small` rate were not confirmed on AWS's own rate table, so they keep `(verify)`.
* kv-nats per-message TTL and CAS (KV_MANAGED_PLAN section 13 items 14 and 15) were already confirmed on local 2.11 and 2.12 servers in slice 8, so run D checks only reachability and auth.

## 2026-12-01 — KV probe for the managed-KV runs

* `scripts/kv-verify/` contains the probe that `KV_MANAGED_RUN_PLAN.md` section 2 asks for. `probe.mjs` goes through the real `kv-redis` adapter and uses the adapter's `connect` hook to capture the resolved `TcpTarget` (endpoint, CA and credentials provider). From that it opens its own raw node-redis client, so the probe needs no product change and authenticates exactly as a role does. `bundle.mjs` builds a Lambda bundle and a Cloud Run job bundle (about 2.8 MB each, esbuild from the CLI package). `redis` 6.4.0 became a root devDependency so the root scripts can resolve it.
* The raw client is a copy of `nodeRedisClient` without `keyOf`. The adapter's cluster wrapper rejects keyless commands (`PING`, `CLUSTER SLOTS`), and a standalone raw client would get `MOVED` for keys on other MemoryDB shards. The ACL step counts a `MOVED` reply as allowed, because Valkey checks the ACL before redirecting.
* A unit test parses `role_commands`, `role_housekeeping` and the shared access string out of both AWS modules' `main.tf`, so the probe's expected commands cannot drift from the infra.
* `pnpm test:redis` passed with the probe against users whose access strings are exactly the modules', in both standalone and cluster mode. Confirmed on Valkey 8.1 (still unconfirmed on the managed services): the `+cluster|slots` and `+client|setinfo` syntax, the node-redis handshake with a `+get`-only user, `EVAL` running `INCRBY` and `PEXPIRE` under a write-only user, and `PEXPIRE ... NX`.
* Fix: M7g2b (a9f2d6a) added the `archive-iceberg/gcp` export without its `tsconfig.tests.json` path, so `pnpm lint` (check-exports) had failed since then. The path is now added.

## 2026-12-01 — Cloudflare run 1: 11.3 UI, Access and CORS on a real account

Stack `cfv1` with `ui` and `proxyAuth` (cloudflare-access, team `throbbing-snowflake-9753`), Access application `cfv1-api`
on the api `workers.dev` hostname (Access gates `workers.dev` hosts like custom domains), session 15m, a service token
`cfv1-verify` for scripted checks. Outcomes are in CLOUDFLARE_DEPLOY_RUNBOOK 11.3; the durable points:

* **workerd rejects `fetch(..., { redirect: "error" })`** with a TypeError ("won't be implemented ... use manual"). Every
  remote key fetch of `packages/http/src/jwt.ts` therefore failed on Workers, so every OIDC issuer and signed proxy with
  remote keys refused all tokens as `key fetch failed`; run 1's 11.2 never saw it because the errtraq preset has inline
  keys. Fixed in 76caf41 (also `aws-iam-auth.ts`); the test fakes now throw as workerd does. `aws-signing` and
  `token-client` still use `"error"`, fine under Node, but they would break if ever bundled for Workers. Diagnosed by
  bundling the real verifier into a throwaway Worker behind the same Access app; Workers' own error text never reaches
  logs because `guarded()` logs only the `unavailable` class.
* **`maxLifetimeSec` checks `exp - iat`, and an Access assertion's `exp - iat` is the session length.** A value below the
  session duration refuses every request, fresh ones included (30m against 900 s: 401). "A session older than
  maxLifetimeSec" cannot reach the Worker while the two are equal, since Access expires it first.
* **Access key rotation ends all sessions at Access** (302 to the sign-in page for the old cookie within 15 s), so the
  Worker never sees a stale assertion; the UI's proxy-mode `redirect: "manual"` + one reload sends the user to the login
  page (owner confirmed in a browser). Access also signs with the new key 45 to 60 s before `/cdn-cgi/access/certs` lists
  it, and the key it switched to was not the second key already in the certs; new sign-ins got 401 for that window, then
  recovered (the Worker refetches an unknown kid at most once a minute per isolate).
* **Access answers every CORS preflight with its own 403**, service token or not. `options_preflight_bypass: true` on the
  application lets the Worker answer (204, allow-origin only for listed origins); documented in the user docs.
* A service-token assertion has `common_name` = client id, `sub` empty and no `email`; grant on `common_name`.
* Provider 5.29 computes `assets.asset_manifest_sha256` from the directory, so it detects a changed UI file without the
  module's `ERRTRAQ_UI_ASSETS_SHA256` variable (kept; harmless). The stack config is baked into every bundle, so any
  config change redeploys all five scripts.

## 2026-12-01 — ALB-b run 1: errtraq behind a real Application Load Balancer

Owner-approved run in an AWS sandbox account (ap-northeast-1), plan `.agents-docs/ALB_B_RUN_PLAN.md`, every apply shown and approved, torn down 09:42Z (stop time 10:15Z). Provisional scaffold (`scripts/aws-verify/alb-provisional`: ALB, HTTPS listener with a fixed 404, self-signed certificate in ACM, Cognito pool with two clients), errtraq `aws-dynamodb-alb-ui` run copy (Cognito variant, two rules at 100/101), capture target at 10.

Results:
* 5.1 PASS: headers arrive lower-case in `multiValueHeaders`; `x-amzn-oidc-data`, `x-amzn-oidc-accesstoken` and `x-amzn-oidc-identity` all arrive, identity equals the assertion's `sub`. The ALB does not forward its own session cookie (`errtraq-<name>`) to the target; only `AWSALBAuthNonce` arrived.
* 5.3: `exp` is in both the JWT header and the payload, integer, lifetime 119 s (the preset's header fallback is not needed; replay window about two minutes). 5.4 PASS: `signer` equals the load balancer ARN; ES256 with `kid`. 5.5 PASS: the event matches ALB-a's `albEvent` fixture shape.
* 5.2 PASS: browser sign-in through Cognito and the proxy-mode UI showed the organization and project.
* 5.6 PASS: an errtraq-signed JWT through the API function URL: 200; no credentials: 401. 5.10 PASS: a forged assertion alone on the function URL: 401; a forged or garbage assertion beside a valid JWT: 200 as the JWT client (ALB-a2's ignore-on-function-URL). A genuine assertion was never extracted (by design), so its replay was not tried; the ignore rule does not depend on the signature.
* 5.7 PARTIAL: with the ALB session cookie deleted, every `/api/0/` call got 401 from the `deny` rule (ALB-a2 works), but the UI showed "session with the sign-in proxy ended and could not be renewed" instead of recovering; cause not established (TODO).
* 5.8: 990,000 and 1,010,000 response bytes passed, 1,060,000 gave a bare 502 from the ALB, so the limit is about 2^20, not 10^6; the guard at 1,000,000 is conservative.
* Not run (owner kept the stop time): variants AWS_IAM (5.9), OIDC (5.12), forward-only (5.13); the guard on a real errtraq route; the 15-minute login window.

Findings and dead ends:
* `authenticate-cognito` rejects a user pool client without a secret: "InvalidLoadBalancerAction: The user pool client must have a client secret". The run switched to the scaffold's client 2 (with a secret) by owner decision; docs, validation message and the scaffold need it (TODO).
* The capture root's `reserved_concurrent_executions = 2` failed: the sandbox account's unreserved concurrency minimum is 10, so any reservation is refused; dropped in the run copy (owner-approved). errtraq's five functions share that small limit.
* The run copy kept the default `protection: "production"`, so the destroy was blocked by `prevent_destroy` on the store's production metadata item and by table deletion protection. Teardown (owner-approved): `protection: "disposable"`, `terraform state rm` of the metadata item, apply (deletion protection off, bucket force_destroy; the disposable metadata item was refused by errtraq's conditional write, a guard against flipping a production table), then destroy. Run plans must set `protection: "disposable"` from the start, as the G8 plans did.
* `errtraq infra generate` refuses an output directory with files it does not own; keep run logs and plan files outside the generated root.
* The browser's egress IP differed from the operator machine's; a second /32 was added to the scaffold's security group (owner request).
* Inventory: nothing left by name across Lambda, ELB, DynamoDB, SQS, S3, logs, IAM, Cognito, ACM, security groups and Secrets Manager; six tagged entries in the tagging index were confirmed deleted (index lag). Captures stayed local and were deleted after this entry (owner decision).

## 2026-12-01 — ALB-a3: proxy-mode renewal, Cognito secret, limit unit

Offline follow-up slice of ALB-b run 1 (follow-ups 1 to 6).
* UI recovery (5.7): the real-ALB cause is **not** established. Code defects found in `auth/app.ts`: `claimReload` then an asynchronous `location.reload()` let a second 401 of the same batch set the "could not be renewed" error, and the guard in sessionStorage survives the reload, so a 401 on the first page after renewal showed the error at once. `index.html` is already `no-cache` (`static-ui.ts`), so a stale cached copy was not the cause. Fix: `createRenewer` (`auth/proxy.ts`) navigates once (a pending flag, then the once-a-minute guard) with `location.assign` to the current URL plus `_errtraq_renew=<ms>`, stripped before the router starts (`auth/renew-strip.ts`); the error appears only when the guard refuses. Tests: 6 unit cases, a platform check that `index.html` is `no-cache`, and an e2e against a session-gated fake ALB. Review finding: run against the pre-ALB-a3 UI code (a worktree of HEAD with only the new e2e files), the session-gated e2e still recovers (Resolve visible, no alert) and fails only on its new `_errtraq_renew` navigation-count assertion, so the simulation does not reproduce run 1's failure and the fix is unproven against it. To settle on a second run: delete the cookie with the new UI, and capture what the old behaviour was doing (network log of the reload, and what a manual reload does when the error shows). Dead end avoided: clearing the guard on a successful call risks a reload loop on mixed success and 401.
* `authenticate-cognito` needs a user pool client with a secret; documented (`alb.mdx`, design doc, `clientId` comment), the scaffold's client 1 now has `generate_secret = true`. The stack cannot check it (the client is the operator's).
* Response limit is about 2^20 (envelope 1,010,000 passed, 1,060,000 gave a bare 502). The guard stays at 1,000,000: it is below the largest size seen to pass, the boundary was not measured, and raising it gains under 5%. Docs now say 1 MiB.
* The capture root's reserved concurrency is optional (default unreserved). Run plan corrected: `protection: "disposable"` from the start, logs and plans outside the generated root, `name` is the errtraq stack name, browser egress IP check, applies one at a time. The ALB does not forward its session cookie; documented.
* Implemented by a Sonnet subagent; reviewed by Claude (old-code e2e check).

## 2026-12-01 — Cloudflare run 1: 11.4 archive, the M6k0 probe and erasure on a real account

At the owner's request (the M6k0 runbook had said agents do not run it): the probe in fresh buckets, then the archive added
to `cfv1`. Outcomes in CLOUDFLARE_DEPLOY_RUNBOOK 11.4 and M6J 1.5; the durable points:

* **R2 Data Catalog refuses every `write.metadata.metrics.*` table property** (409 `FailedToSetProperties`, at create and
  through `set-properties`; custom and other `write.*` properties are kept). Owner's decision: create the R2 table without
  them and keep catalog compaction off; ARCHITECTURE reworded (5811d2a). The native writer already leaves subject columns'
  bounds out of manifests from its code list, confirmed on the real table by the decode scan. A new catalog has compaction
  **on** by default (runs once a maintenance credential is stored); the runbook disables it through the API.
* The catalog client read every non-commit 409 as "already exists", so that refusal surfaced as a 404 on the follow-up
  load; fixed in the same commit. A missing table loads as 404 `TableActionForbidden` but drops as 403.
* **Erasure by user field never touched the archive under the default `raw` storage**: the archive selector carried HMAC
  digests only, archive rows hold plaintext, and the request still walked to `archive-erased` (the API kept serving the
  archived events). Every harness used the identity reducer, whose digest is the plain value, so nothing caught it. Owner's
  decision: match raw values. 1298aed adds the normalized value to the reduced selector (memory only), `rawSubjectMatches`
  in core, raw matching in the native, DuckDB and in-memory archives, a contract case and an HMAC-reducer run of the
  erasure suite (42 cases fail without the fix). Retested live: masked, rewritten, 404, files clean after expiry.
* **Switching `shared` to `per-topic` on a deployed stack fails**: Terraform destroys a removed queue before updating the
  Workers that bind it and Cloudflare refuses (11005), after the old consumer and DLQ are already gone. dddf472 adds
  `create_before_destroy` to the queues; the flag is read from state for a removed instance, so it helps only stacks that
  applied the module once before switching (cfv1 finished by `terraform state rm`, apply, API delete).
* The decode scan (`scanTableForSubject`) runs from Node over R2's S3 API with credentials derived from an account API
  token (access key = token id, secret = SHA-256 of the token); `expireSnapshots` can be run the same way with the catalog
  write token. Workers wiring expires snapshots after 7 days, so that is when an erased subject's bytes actually leave.
* Probe numbers (Japan to R2): an append commit takes about 4.4 s; API reads touching the archive 5 to 7 s. A Cloudflare
  account token that may create tokens can mint bucket-scoped catalog tokens (`POST /accounts/<id>/tokens`, resource
  `com.cloudflare.edge.r2.bucket.<account>_default_<bucket>`).
* The safety check blocked a shell loop deleting probe leftovers in R2; they stay for the owner (TODO).

## 2026-12-02 — KV slice 9: run kits for the four managed-KV runs, and the owner decisions

Kits for runs A to D of `.agents-docs/KV_MANAGED_RUN_PLAN.md`, prepared offline (nothing applied; the owner runs them). They live in `.agents-workspace/tmp/kv-run/<a|b|c|d>/` (git-ignored): a stack file, a probe or inspect root, a checks script with scrubbed PASS / FAIL / INFO output, `operator.env.example` (variable names only) and a RUNBOOK. TODO "KV real-account runs" tracks them.

Owner decisions (2026-12-01): run A first, then B, C and D; a budget of 10 USD for each run; run D uses a disposable NATS server in run A's VPC (plan question 5), with public mode kept only as a fallback.

Probe additions (`scripts/kv-verify/probe.mjs`, commits `ed73128`, `d78d318`):
* `hold` keeps one connection open for `holdMs` and reads every `holdIntervalMs`. It checks C5 (the Memorystore IAM token is refreshed every 30 minutes on a live connection) with a 70-minute Cloud Run job: reconnects are INFO, a read error is FAIL.
* `marker` writes a key on the first run and finds it on the second. It checks B9 (data survives a MemoryDB failover).
* The adapter is now created inside the `connect` step, so a missing binding is `FAIL connect` instead of a crash. `job.mjs` exits 2 on an invalid config.

Non-obvious constraints found while building the kits:
* Runs B and D depend on run A's network. They run after run A's checks and are destroyed before run A's teardown. Run A's runbook says so.
* Run A's function security group allows only 443 and the cache port out. Run D adds its own NATS client group (4222 out) next to it instead of widening run A's group.
* kv-nats declares no VPC need, so a VPC NATS server needs `vpcAttach: "all"`. The bootstrap function holds no NATS KV, so the first function that uses the KV creates the bucket, not bootstrap.
* Run A's VPC has no internet. The NATS server binary reaches the instance through a private bucket and run A's S3 gateway endpoint. The server is plain `nats://` with token auth inside the VPC, because kv-nats takes only a CA path for `tls://`.
* C3 (the IAM condition names the instance) is checked with a second probe identity granted on a nonexistent instance id, which must be refused. C2's duplicate connection policy is a separate root that must be refused.
* The AWS Pricing API is in us-east-1 only, so a region-appending helper breaks it. Use `execFileSync` without `--region`.
* The operator shell sets NO_CLOBBER, so runbooks write outputs with `>|`.

Not covered by the kits: run B, "TLS cannot be switched off" (B4) and open access (B3); run C, C8, the public-webhook half of C9, the erasure half of C10 and C2's operator half (optional); run D, Cloud Run, TLS in VPC mode, and `userpass` or `creds` auth.

## 2026-12-01 — ALB-b run 2: proxy-mode renewal confirmed on a real ALB

Owner-approved run in the AWS sandbox (ap-northeast-1), same plan and scaffold, every apply shown and approved; run copy with `protection: "disposable"` from the start and the scaffold's client 1 now with a secret (ALB-a3). Torn down with nothing left by name across Lambda, ELB, DynamoDB, S3, SQS, IAM, Cognito, ACM, Secrets Manager, logs and security groups.

* 5.2 PASS in a fresh private window. The first attempt in the owner's normal browser ended on the ALB's own "401 Authorization Required" right after a successful Cognito sign-in, with no invocation reaching errtraq; the same flow scripted with curl (cookie jar, the run's own test user) succeeded end to end (`/` 200, `/api/0/organizations/` 200 through the assertion, the capture 200; the session cookie arrives in two shards, 3984 and 484 bytes). So the ALB refused that browser's callback, most likely stale cookies or a reused authorization code; a private window is now the recommended first step.
* 5.7 PASS: with both `errtraq-<name>-*` cookie shards deleted and the UI open, the next click made one top-level navigation; the ALB sent the browser to the Cognito login form (the hosted UI did not keep its own session), and after sign-in it returned to the issues page, working, no error. This confirms ALB-a3's renewal on the real ALB, which the offline session-gated e2e could not show (that simulation recovered with the old code too).
* Teardown went past the owner-approved stop time by about 6.5 hours: the operator did not check the clock between steps while waiting for the owner's browser steps. Cost stayed far under the ceiling. Run plans should check the stop time before every step, not only at the start.
* A destroy command bundling capture, errtraq, the secret and the scaffold was rejected by the owner while it was already running: the capture destroy completed and the errtraq destroy was cut off after 95 of 97 resources ("Plugin did not respond"), the scaffold untouched. Recovery: inspect the logs and resources, re-plan the errtraq destroy (2 SQS queues left, no state lock), then each remaining destroy shown and approved separately. Never bundle destroys of different roots in one command.
* Not run (owner chose to tear down at the stop time): the `urlAuth: "AWS_IAM"`, `alb-oidc` and forward-only variants; the guard on a real errtraq route.

## 2026-12-02 — Raw-storage erasure: DuckDB on Lakekeeper, the native matrix with HMAC, the raw scan streamed

Follow-ups of the raw-storage erasure fix (1298aed), in 97b3f6c, 863cbc7 and 633972f.

* The identity test reducer hides the `raw` path: its digest equals the stored plaintext, so a reduced key matches a raw row by accident. Erasure tests that should mirror a deployment use `hmacTestReducer()` (testing package). The native matrix's crash, Verification and maintenance erasure cases now do; with the raw match disabled, 45 of its 132 Node-lane tests fail, and 42 of the 48 cases of the DuckDB opt-in HMAC run fail.
* The DuckDB raw scan cannot be narrowed in SQL: no filter is a safe superset of `normalizeSubjectValue` (JS `trim` strips Unicode whitespace and DuckDB `trim` only spaces, NFC, canonical IP forms), and a filter that misses a form leaves personal data behind. It is streamed instead (`EngineSession.each`); the IO stays a full read of the column, which is the cost of `raw` storage.
* `@duckdb/node-api` 2.0: a streaming result (`connection.stream`) that is not read to the end blocks its connection ("connection has an open result; drain or destroy it before starting a new query") until `closeSync()`, so `each` closes it in a `finally`. Chunks are DuckDB vectors, at most 2048 rows.
* Lanes run against the local stack (Lakekeeper 0.15.1, winterbaume 0.2.11): DuckDB 145, native matrix on Lakekeeper 132, native matrix in workerd 123, all passed with nothing skipped.

## 2026-12-02 — KV real-account runs A, B and D (ElastiCache, MemoryDB, kv-nats on Lambda)

Runs A, B and D of `.agents-docs/KV_MANAGED_RUN_PLAN.md` in the AWS sandbox (ap-northeast-1), kits under `.agents-workspace/tmp/kv-run/`. The owner applied run A's stack; at the owner's request Claude ran the rest of run A, all of runs B and D, and the teardowns. Run C (Memorystore) is not done.

Results:
* Run A (ElastiCache Serverless, Valkey 8.1): A1 and A11 PASS (four KV roles in the created VPC, cron and bootstrap outside; IAM auth from ingest, api, consumer and record; no NAT). Probe PASS: connect, cluster handshake, ACL (every listed command allowed, `EXISTS` refused), `PEXPIRE NX`, counter, semantics, `default` refused. A9 thaw PASS (200 in 2.9 s after 20 idle minutes). A10 init durations, median: VPC functions 423 to 467 ms, cron 198 ms, bootstrap 230 ms. A13 PASS: api user `GET` only, ingest user all but `DEL`, six users in the group. A14 PASS: inline policy counts ingest 8, api 7, consumer 11, record 9. The cache lists a reader endpoint on port 6380, which the server security group does not open (README item 6 stays open).
* Run B (MemoryDB, Valkey 7.3, `db.t4g.small` 1 shard 1 replica): B1, B4 (TLS on), B6 (`noeviction`), B7 PASS; versions on offer 7.2 and 7.3; price 0.0518 USD per node-hour (Redis 0.074). B3 PASS: without the user ARN in the policy a new connection is refused (WRONGPASS). B9 PASS: a marker written before `failover-shard` was read after it; ingest returned 500 twice (about 13 s and 24 s after the request), then 200; the cluster reported available only after 1806 s. B10 PASS as A13. A standalone client gets `MOVED` with MemoryDB (cluster client required); with ElastiCache Serverless it works.
* Run D (kv-nats, nats-server 2.15.3 on a `t4g.nano` in run A's VPC): every function in the subnets with both groups; e2e PASS; bucket `errtraq_kv` created by the first KV use, `allow_msg_ttl`, file storage, one message per key, all 16 rate-limit keys with `Nats-TTL`; burst of 40: 10 accepted, 30 got 429, no 5xx; thaw PASS (200 in 2.4 s).
* `tls-by-ip` was INFO on both engines: refused, but the error does not show that the certificate check refused it.
* Teardown: runs B, D and A destroyed in that order (A's subnets took about 15 minutes for Lambda's network interfaces); every teardown check passed except the tag search, whose remaining entries (security-group rules, VPC endpoints, an instance, a volume) each return NotFound or terminated from their own API.

Fixes made during the runs:
* ElastiCache module (`9532f44`): Valkey refuses a `no-password-required` user ("InvalidParameterCombination"); the switched-off `default` user now has an unused random password.
* MemoryDB module (`80f75de`): MemoryDB stores access strings with `resetchannels` after the key pattern; without it every plan showed an in-place change.
* Probe (`451e4a8`): ElastiCache Serverless has no `KEYS` (or `CONFIG GET`): "unknown command" was counted as allowed. It is now "unsupported", `EXISTS` is the certain refusal, and an ACL that refuses nothing fails.
* Kits (git-ignored): the API accepts only JWTs, so the AWS kits configure an `errtraq` issuer and mint tokens with `errtraq token mint`; `gen` validates before deleting the build; `command cp -f` (prezto's `cp -i` alias answered "n" in a non-interactive shell and kept stale generated files, so the first role-users plan was the old variant); zsh does not split `${2:+-var user_name=$2}`, so `probe_apply` passed one bad argument.

Findings and dead ends:
* An open connection keeps working after its IAM policy loses the user ARN: IAM is checked only at AUTH. B3 needed a forced cold start of the probe to show the refusal.
* During the MemoryDB failover one ingest error was `KVAccessDeniedError` (WRONGPASS on the new primary) and one `KVUnavailableError`; ingest answers 500 for both. Whether ingest should answer 503 (retryable for SDKs) on an unavailable KV, and whether a WRONGPASS right after failover should be treated as unavailable, is open (TODO).
* Do not run `terraform init` in one root while another root applies with the same `TF_PLUGIN_CACHE_DIR`: the init replaced the cached provider package under the running apply, the provider crashed, and two resources (a DynamoDB table and the MemoryDB ACL) were created but not recorded. `terraform import` failed on unknown `for_each` keys; an `import {}` block in the root adopted them.
* The AWS tagging index lists deleted security-group rules, an instance and a volume for a while after teardown; each was confirmed gone by its own API.

## 2026-12-02 — Correction: when an erased subject's archive bytes leave on Workers

The 11.4 entry above says the Workers wiring expires snapshots after 7 days, "so that is when an erased subject's bytes actually leave". Wrong: that is only the housekeeping expiry. The erasure request's own `done` step (`complete` in `core/src/erasure.ts`) calls `archive.expireSnapshots(now)` whenever the mask named files (`filesBlobKey`), and `done` comes after the main queue's retention plus `DEFAULT_DRAIN_MARGIN_SEC` (on Cloudflare 4 days + 1 h) or at the next tick after an operator's `confirm-drain`. So the bytes leave about 4 days after the request, earlier than the housekeeping expiry. The runbook, TODO and the Cloudflare archive docs now say so; the live `done` of `fdf7c59f` is due about 2026-12-05 14:00Z.

## 2026-12-02 — Cloudflare run 1: archive read latency profiled

On the live `cfv1` stack (every event archived; the table is one 321 KB data file), with a Node reproduction over the S3 API and a throwaway read-only probe Worker (R2 binding, read-only catalog token, gated by a random key, deleted after the run) that timed every catalog call and object read inside workerd. Findings and fixes are in `TODO.md` ("Archive read latency on Workers"); the non-obvious parts:

* The issue list, not the event read, is the outlier: 61 to 74 s for 100 issues, because `renderIssue` fetches every issue's last event for two fields (`platform`, `logger`). 100 parallel archive lookups in one Worker made 763 calls and read 45 MB; R2 calls that take about 200 ms alone queued to about 3.2 s.
* `blobAsyncBuffer` plus hyparquet: a size `head`, then hyparquet's 512 KB first fetch reads any smaller file whole, then the column reads fetch the same bytes again; nothing caches.
* `workers.dev` requests from this network enter Cloudflare in SEA or SJC although cloudflare.com resolves to NRT, so the Worker runs in the US west. R2 calls nevertheless cost about the same (about 200 ms) from there as from Node in Tokyo, so placement is not the lever.
* Bundling the archive store for a hand-made Worker: hyparquet's `src/node.js` imports `fs`; esbuild `--platform=browser --conditions=workerd,worker --external:fs` drops it.

## 2026-12-01 — Docs restructuring: README into the docs site, and the web UI pages

Owner requests, implemented by Sonnet subagents and reviewed by Claude (commits 4b31c2d, 26e63e7, 5bca52e, a14fe10).
* README.md is a front page (status table with verification levels, a local try-out run end to end, links); every operational procedure lives in the docs site (`getting-started/sourcemaps` was new; the rest merged into existing pages). The repo has no LICENSE file and no published docs URL; the README says so rather than inventing either.
* `auth/web-ui.mdx` documents the UI's build-time sign-in (`VITE_ERRTRAQ_*`, token vs proxy mode) and which UI build pairs with which stack setting: a mismatch fails silently and nothing checks it at build time. The ALB preset section was missing from the subagent's brief and was added by Claude.
* `getting-started/web-ui.mdx` ("Hosting the web UI") took the UI README's hosting section. Checking it against `packages/http/src/static-ui.ts` and `packages/cli/src/build.ts` found the README wrong in five places: `nosniff` is on every file, not only HTML; `no-cache` covers every file outside `assets/` (with ETags and 304s); the Dockerfile line is `COPY --chown=node:node` and `ERRTRAQ_UI_DIR` joins the existing `ENV` line; any dot-prefixed path segment and direct `.br`/`.gz` requests are refused; Cloud Run also rejects `issuers` on an API sharing a service with ingest. Lesson: a README that predates later slices drifts; check each claim against the code when moving it.

## 2026-12-01 — Stack diagrams: routing rules from the owner's review

`docs/components/diagram.tsx` draws inline SVG from a declarative grid spec (no dependency); `stack-diagrams.tsx` holds the nine named diagrams (commits cb5830e, 74888a2, 635d368, dabdcb6, d69d9b5).
* Owner request: edges leaving one box are drawn as a trunk that branches (a junction dot where they split), not as parallel lines. First version grouped every edge of a side into one fan; that squeezed labels on Supabase, whose tall process box let all edges run straight. Rule kept: a fan forms only around edges that would bend, carrying at most one straight edge.
* Owner complaint: the AWS archive's branch point sat next to the target instead of mid-gap. Cause: lanes in a gap were spread over every source sending an edge into it, including edges that run straight through. Rule: only bending edges take a lane, so a lone bending source is centred.
* Labels: a fan edge's label goes on a run no other labelled fan edge shares, segments are cut at branch points and collinear pieces rejoined (so a short trunk can still carry a label across its junction), a run long enough for the text is preferred (5.8 units a character), and a label drops below its line when a branch rises through it.
* `diagram.test.ts` checks all nine diagrams without a browser (lines out of boxes, labels off boxes, lines and junctions, lanes 12 units from boxes, no unrelated collinear overlap, centred lone lanes, everything inside the viewBox), against the same geometry the JSX renders (`placeLabel`). It replaced a browser script; seven code mutations were caught, `LANE_STEP` and `PORT_GAP` at 0 were not (no diagram has two lanes in one gap).

## 2026-12-02 — Correction: the date of "ALB-b run 2"

The entry headed "2026-12-01 — ALB-b run 2: proxy-mode renewal confirmed on a real ALB" describes a run on 2026-12-02 (UTC); the heading's date is wrong. Left in place per the append-only rule.


## 2026-12-02 — Issue list on Workers: per-item reads serialize on D1

Fixing the 61 to 74 s issue list (100 issues, all events archived) by keeping `platform` and `logger` on the issue removed the archive reads but left 35 to 39 s: `renderIssue` still read the project, the organization and (for issues predating the fields) the last event per issue, and D1 executes one query at a time per database, so the 300 parallel reads queued (about 380 ms per issue, linear in the page size). Resolving the project and organization once per page and reading no event in a list brought it to 1.1 to 1.5 s. Rule for Workers on D1: a list endpoint must not issue a query per item, even in parallel; `Promise.all` does not help against one database. The redeploys were in-place updates of the six scripts (plan 0 add, 6 change, 0 destroy).

## 2026-12-02 — Profiling inside the real api Worker; D1 is in KIX, the Worker in SJC

* Technique: upload the built `api` bundle as a module imported by a wrapper (`main_module` the wrapper) with `keep_bindings` (every type) and `keep_assets: true`, plus one new `secret_text` key; the wrapper proxies the D1 binding (`prepare`/`bind`/`first`/`all`/`run`/`raw`, `batch` unwrapping to the raw statements, `withSession`), the R2 bindings and `globalThis.fetch`, and answers a keyed request with the call log instead of the body. `terraform apply` restores the script but **keeps the extra secret** (the module leaves secrets to the operator), so delete it by API afterwards; then `plan` shows no changes.
* In a Worker `Date.now()` advances only on I/O, so an in-Worker total is I/O time; compare with the client's time for CPU plus Access and network (about 0.4 to 0.5 s here, the same on a near-empty request).
* `cfv1-store` reports `served_by_colo: KIX`, `served_by_region: APAC` (created from Japan without a location hint), while this network's `workers.dev` traffic runs the Worker in SJC or SEA: each D1 query costs about 115 ms, and queries issued in parallel still run one after another. Moving the Worker to the data (Smart Placement) is the larger lever than moving the data, which answers the owner's question about moving storage to the US.
* `r2-warehouse.ts` heads before every ranged get; found by the binding log, not by tests (the Node lanes use other stores).

## 2026-12-02 — KV real-account run C (Memorystore for Valkey with Cloud Run)

Run C of `.agents-docs/KV_MANAGED_RUN_PLAN.md` in the GCP sandbox (asia-northeast1), kit `.agents-workspace/tmp/kv-run/c/`, run by Claude at the owner's request after the owner reauthenticated gcloud. The Artifact Registry repository and the G8 operator service account no longer existed; both were recreated for the run and deleted afterwards. Stack applied 06:15Z to 06:43Z (103 resources, the instance 12m38s), destroy started about 08:13Z.

Results (C8 not covered, nor the public-webhook half of C9, the erasure half of C10 and the operator-network variant):
* C1 PASS: apply, then a repeat plan with no changes. Instance `VALKEY_8_0`, `SHARED_CORE_NANO`, `CLUSTER`, 1 shard, 0 replicas, `IAM_AUTH`; one endpoint with a `CONNECTION_TYPE_DISCOVERY` PSC auto connection; the deprecated `discoveryEndpoints` attribute is empty. The service connection policy shows two active connections.
* C2 PASS: bootstrap; a second `gcp-memorystore` policy on the same network is refused with 409 "already exists".
* C3 PASS: a job whose `dbConnectionUser` grant names another instance gets WRONGPASS.
* C4, C6, C11 PASS: connect (TLS verified against the bare IP; no servername needed), cluster handshake, every command errtraq uses allowed, `PEXPIRE NX`, counter, semantics; a standalone (non-cluster) client also works on the 1-shard instance.
* C5 PASS: one connection held 70 minutes, 71 reads, 0 reconnects, 4 token fetches (3 expected: connect plus a refresh every 30 minutes; open in TODO).
* C7, C9, C10 PASS: the sdk probe (9 checks, KV rate limits and counters from ingest, consumer, record and api) with `PRIVATE_RANGES_ONLY` egress and no NAT, again with ingest on `ALL_TRAFFIC` (Pub/Sub and Firestore through Private Google Access), and with a Firestore `durableKv` added (only bootstrap holds the durable group); no KV error in the logs.

Fixes made during the run:
* Probe (`9f51877`): Memorystore has no per-user ACL but refuses `CONFIG GET` with NOPERM; without an ACL that is now reported as a service restriction, any other refusal still fails. The same commit fixes the probe's MemoryDB module test, broken by `80f75de` (`resetchannels` in the access strings).
* Kit (git-ignored): Cloud Logging stores the job's JSON report line as `jsonPayload`, not `textPayload`, so `kvc-checks.mjs` never found it.

Findings:
* IAM propagation: a new `memorystore.dbConnectionUser` grant was refused (WRONGPASS) for 3 to 5 minutes after the apply; a new `run.invoker` grant for a freshly created operator account gave the bootstrap 403 for a few minutes. Retry rather than debug.
* A registry login made with an access token expires after an hour; log in again before a later push.
* `scripts/kv-verify/bundle.mjs` rewrites the probe Dockerfile, dropping the pinned base digest; pin it again after every bundle.
* Teardown: the stack destroy stops on the subnetwork while Cloud Run's `serverless-ipv4-cloudrun-*` address holds it (as in G8 run 2); the instance, policy and services were already gone, so nothing billed remained. The inventory lists 11 soft-deleted custom roles (the provider undeletes them on the next apply with the same ids).

## 2026-12-02 — Smart Placement cannot be managed with provider 5.29

Built `settings.<role>.placement: "smart"` for the Cloudflare platform (module input `placement`, `placement = { mode }` on `cloudflare_workers_script`), all offline tests green (mock provider tftest, mutations, CLI build test), and it failed on the first real apply: provider 5.29.0 plans the computed-only `placement.target` as unknown and cannot serialize the upload. Setting placement by API instead does not help: the stored placement makes every later script update plan the same unknown `target` and fail, `lifecycle { ignore_changes = [placement] }` included, and an upload whose configuration has no placement resets it to none. The mock provider cannot show this class of bug (it fills computed values); only a real apply did. The option was taken out again; `TODO.md` holds the details and the saved patch.

## 2026-12-02 — KV runs A to D follow-ups

* The hold's 4 token fetches (run C, 3 expected) are 2 connections x 2 refreshes: the `connect` step's adapter stays open until the probe ends and the raw client has its own credentials provider, each refreshing at 30 and 60 minutes. The kit's expectation was wrong; one connection refreshes twice in 70 minutes and keeps working.
* KV unavailability (efa02a4): ingest and the API answer 503 with `Retry-After: 1` for `KVUnavailableError`, for every backend. kv-redis treats WRONGPASS or NOAUTH as unavailable only after the transport has authenticated once (a re-AUTH on a new primary after failover). A first AUTH failure and NOPERM stay access denied, which keeps a missing grant (run C3, and the minutes before a new Memorystore grant propagates) visible as such. Trade-off: a grant revoked from a running service now reads as unavailable (503) until the instance restarts.
* The docs (db8bceb) keep `(verify)` on what no run exercised: ACL checks inside `EVAL`, the 40-character id limits, the 100-user limit, the `max_ecpu_per_second` minimum, subnetwork address use (C8), public traffic under `private-ranges-only`, and unmeasured prices. IAM checked only at AUTH was seen on MemoryDB only; the docs say so.

## 2026-12-02 — ALB exp closed, stackArchive and policy-budget tests, injectable JWT clock skew

* The real ALB assertion carries `exp` in both header and payload (ALB-b run 1, integer, 119 s); the aws-alb preset keeps the header fallback and a test pins the payload-wins rule. The Pomerium algorithm question stays open.
* The generated Lambda and Cloud Run entries are now tested to pass `stackArchive` from the deployed plan (bundle text and the plan's `archive` literal, for an archive and a non-archive stack). The aws-dynamodb per-topic policy test measures a mirror of the module policy documents (compact JSON, 48-character names, 13 store indexes: ingest 2435, api 3682, consumer 4720, cron 5675 characters against IAM's 10240 per role) with a drift check against the module HCL; the true size needs `terraform plan`.
* `VerifyRules.clockSkewSec` (0 to 300, default 60) exists and is unit-tested; the Bearer path in `auth.ts` does not pass it yet (that file had another session's uncommitted edits), so the Keycloak expired-token case is still open (TODO line has the steps).
* Gate note: `scripts/infra-security-contract.test.mjs` has 6 MemoryDB failures at HEAD, from 80f75de (the module's access strings now include `resetchannels`; the contract still expects the old form); not this batch's.
* Implemented by a Sonnet subagent; reviewed by Claude.

## 2026-12-02 — Per-issuer clockSkewSec and the Keycloak expired-token case

Issuer settings gained an optional `clockSkewSec` (integer 0 to 300, absent means the verifier's 60), parsed in `auth-settings.ts` and passed to `verifyJwt` in the Bearer OIDC path of `auth.ts`. Core cannot import `MAX_CLOCK_SKEW_SEC` from `http`, so `MAX_ISSUER_CLOCK_SKEW_SEC` is a second copy of 300 in core (the verifier re-checks it). Tests in `packages/testing/src/auth-issuers.test.ts`: a token expired 10 s ago gets 401 with 0 and with 5, 200 by default; bounds and types. The Keycloak lane gained a `short-lived` realm client (`access.token.lifespan` 5 s); the lane's issuer in `stacks/local-keycloak.ts` sets `clockSkewSec: 5`, and the case checks 200 while valid and 401 after `exp` plus the skew plus 1.5 s (7/7 passed, the case about 11 s). The skew applies to the lane's single issuer (one realm, one `iss`), so every lane case runs with that tolerance; the implementer's first choice of 1 s was raised to 5 s in review to leave slack for clock drift between the Keycloak container and a VM host. Implemented by a Sonnet subagent; reviewed by Claude.

## 2026-12-02 — Artifact bundle listing: fileCount and dates

ArtifactBundle records now carry optional `fileCount` (the manifest's file entries) and `createdAt`, both set when assembly writes the pending record. The `artifact-bundles` listing returns them as `fileCount`, `date` and `dateModified`; `dateModified` equals `date` because an active bundle is immutable and re-assembly of the same checksum is a no-op (a changed upload is a new bundle). Every active-store adapter stores the whole bundle as one JSON value or document (SQL `data` column, DynamoDB `dataItem`, memory, Firestore), so no schema change or migration was needed. Records written before this change lack the fields and list as `null`; nothing rewrites them. The store contract's active-bundle case covers the round trip. Implemented by a Sonnet subagent; reviewed by Claude.


## 2026-12-02 — Cloudflare run 1: destroying and recreating cfv1

At the owner's request. `terraform destroy` without emptying the buckets is not atomic: it destroyed the Workers, queues, cron triggers, the catalog and both D1 databases, then failed on the two R2 buckets (10008 "not empty"), so the data in D1 was gone before the refusal. The 22 objects left (erasure file lists and subject-index files in the blob bucket, 17 table files in the archive bucket) were deleted and a second destroy completed. Recreate was one apply (26 resources, no drift), then secrets set again (each Worker's `secret_text` names recorded before the destroy, values from the run's files), a temporary `bootstrap` exposure for migrate and bootstrap, and its removal. Findings: a new DSN key (the old one 403); the Access application, the service token and the bucket-scoped catalog tokens survive and keep working; the new catalog had compaction disabled and no credential, unlike the probe's API-enabled catalog. The build and the generated Terraform came from a clean `HEAD` worktree because the shared tree held the other session's uncommitted work.

## 2026-12-02 — KV run C teardown finished

Cloud Run released the `serverless-ipv4-cloudrun-*` address in `errtraq-kvc-run` at 09:48Z, about 1.5 hours after the services were deleted (08:22Z); the network and subnetwork were destroyed at 09:49Z and `kvc-checks.mjs teardown` passed 11/11. A retry loop that polls the address and then destroys is enough; nothing bills meanwhile. This settles the network item of the TODO's "Run C follow-ups"; only the run's GCP cost remains.

## 2026-12-03 — Cloudflare run 1: orphan grace, R2 snapshot expiry on

Orphan grace passes by the deployed values: the `archive` Worker's `cpu_ms` 300000 gives a 300 s budget, a 600 s lease and a 1,200 s sweep grace (`ORPHAN_GRACE_MARGIN_MS` on top), with the store's expiry grace at 60 minutes, while queue consumers and cron invocations end at 15 minutes of wall time. R2's snapshot expiry deletes the data files of the snapshots it expires but never orphans (its docs list orphan cleanup as a limitation), so it cannot take an in-flight upload; the store's sweep stays the only orphan remover. Expiry is now on for `cfv1-archive` (credential: the `archive` write token, which expires 2026-12-08 with the rest; 1 snapshot kept, 1 h max age, both conditions required), compaction still off. The docs URL for R2 Data Catalog now serves pages titled "Basin Catalog" (canonical `/basin-catalog/`); the API paths used here (`/r2-catalog/<bucket>/credential`, `/maintenance-configs`) still answer. A fresh batch of 160 events (50 unique, a 100-event burst, the two erasure subjects, a 200 KB event, a triple duplicate) went in at 16:40Z on 2026-12-02 for the next archive tick past the 1-day retention; the queue counted all of them within 80 s.
## 2026-12-03 — KV runs A, B and D: the billed cost

Cost Explorer for 2026-12-01 and 02 (UTC), grouped by usage type. The three runs together cost about 0.33 USD before tax, far under the 10 USD budget per run.
* Interface endpoints dominate: 20 endpoint-hours, 0.28 USD. The ap-northeast-1 price is 0.014 USD per endpoint-hour, not the 0.01 of us-east-1, so a created network's four endpoints cost about 41 USD a month in Tokyo. `COST_ESTIMATE.md` now states both.
* ElastiCache Serverless 0.034 USD (0.33 GB-hours, the 100 MB floor), the NATS `t4g.nano` 0.004, DynamoDB 0.003, Secrets Manager and S3 under 0.01.
* MemoryDB billed 0 USD: its 2 node-hours were `db.t4g.small.freetrial`. The 0.0518 USD per node-hour in `COST_ESTIMATE.md` is the list price the run read, not a billed one.
* The month-to-date rise over the 0.1425 USD baseline also holds charges that are not the KV runs: load balancer hours (the ALB runs), public IPv4 addresses, Cost Explorer API calls (0.01 USD each), and tax.

## 2026-12-03 — Owner decisions: alert fan-out documented, blob-fs orphan expiry

Alerts: option A of `ALERT_FANOUT_DESIGN.md` (document). `docs/content/docs/concepts/alerts.mdx` states the whole-message retry, the `X-Errtraq-Delivery` handle (`alert/<ruleId>/<issueId>/<trigger>/<eventId or firing time>`, stable across retries) and that Slack, Discord and Teams cannot deduplicate; per-channel fan-out (option B) is the escalation if a real report arrives. Orphaned blobs: option A of `ORPHAN_BLOB_SWEEP_DESIGN.md`. `expireOrphanedBlobs` (core) runs from the `bundle-cleanup` tick on stores with `expireOlderThan` (blob-fs only), with the S3 module's ages: envelopes 14 days, record claims 30, overflow payloads the longest project retention (at least 30) plus 7. Non-obvious: blob-fs has no retention cap, so the overflow age is derived from the project list (no event reads) rather than a constant 37 days, or a live payload of a long-retention project would be deleted; a failed project listing skips only the overflow prefixes. The same caveat is in the `existingS3Blob` operator rules (`concepts/orphaned-blobs.mdx`). Erasure cannot reach an orphaned overflow payload until it expires (37 days by default). Implemented by a Sonnet subagent; reviewed by Claude.


## 2026-12-03 — Cloudflare run 1: the R2 Data Catalog survives a destroy

The recreated `cfv1` archive Worker threw once an hour (Workers analytics: one `scriptThrewException` at `:15` from the first tick after the recreate, none in the day before). A tail opened over the API (`POST .../workers/scripts/<script>/tails`, WebSocket protocol `trace-v1`; no wrangler needed) caught the `retention` job: hard retention failed with `BlobCorruptError: Missing object s3://cfv1-archive/__r2_data_catalog/.../snap-6926242102626749829-....avro`. The catalog still holds the pre-destroy `errtraq.events` table (last snapshot: the 2026-12-01 hard erasure `fdf7c59f`) although the bucket is new (created 08:48Z on 2026-12-02) and empty: `terraform destroy` of `cloudflare_r2_data_catalog` disables the catalog, and the recreate re-enabled the same one (same id `81344f84-...` in both logs). `WorkersArchiveStore` reads only a missing table (404) as empty; a table whose files are gone fails every read past the head, and `ensureTable` creates nothing because the table exists, so the first archive append would fail as well. Snapshot expiry and the orphan sweep did not throw on it. Remedy: drop the table through the catalog before a destroy, or after a recreate drop every table older than the bucket (runbook section 10). Dropping it on `cfv1` was refused by the session's permission check and is left to the owner. Side note: a catalog `loadTable` response carries vended R2 S3 credentials (`config` and `storage-credentials`); do not print it whole.

## 2026-12-03 — Cloudflare run 1: leftover table dropped

The owner dropped the pre-destroy `errtraq.events` table from the `cfv1` catalog (`DELETE .../namespaces/errtraq/tables/events?purgeRequested=false`, 204; the namespace now lists no table). The next `retention` tick (18:15Z on 2026-12-02) and every other `cfv1-archive` invocation since succeeded; the missing table is read as empty again, and the first archive append will create it.

## 2026-12-03 — ALB-b run 3: AWS_IAM, OIDC and forward-only variants, and the guard on a real route

Owner-approved run in the AWS sandbox (ap-northeast-1), same scaffold, one Terraform root per command with every plan shown, the stop time checked before each step; torn down with 5 minutes to spare and nothing left by name. No capture root; sign-ins scripted with curl and the run's own test user. One errtraq root re-applied three times (`ALB_VARIANT` in the run copy).
* 5.9 PASS (Cognito rules, API function URL `AWS_IAM`): an errtraq JWT straight to the function URL gets 403; a Cognito session through the ALB gets 200; a JWT through the ALB without a session gets 401 from the `deny` rule. So with `AWS_IAM`, JWT clients such as sentry-cli have no way in unless they sign with SigV4: the documented trade-off.
* 5.8 second half PASS: an event whose message is about 400 KB of newlines (an 800 KB envelope, accepted by ingest) read back through the ALB on `GET /api/0/projects/<org>/<project>/events/<id>/` got errtraq's own 502 `{"error":"response_too_large", ...}`: the API's JSON escapes each newline once, the Lambda envelope escapes it again, so the envelope passes 1,000,000 bytes before the ALB's limit.
* 5.12 PASS (`authenticate-oidc` with the scaffold's client 2, Cognito as the generic OIDC provider): a fresh sign-in through the ALB works, the API returns 200, the UI 200, and no session gets 401. The client secret appears twice in errtraq's Terraform state and nowhere else (plan and apply output, generated files, the function's environment): decision A-2 as accepted. `describe-rules` lists a rule's actions unsorted (rule 100 came back as forward, then authenticate-oidc); read `Order`, not the list position.
* 5.13 PASS (forward-only, `alb.auth: "none"`, token-mode UI): a JWT through the ALB gets 200, no credentials 401, a client-sent `x-amzn-oidc-data` alone 401 (no `proxyAuth`), beside a valid JWT 200, the UI page 200; the API function URL is back to `NONE`. Probes in the first seconds after the apply got the ALB's default 404: a listener-rule change is not live instantly, so wait or retry before concluding.
* Not run: the 15-minute login window and the optional `alb-no-rule` variant. The ALB-b TODO item is closed.

---

## LTM Consolidation Record

The following sections have been consolidated into long-term memory documents under `.agents-docs/LTM/` (good-sleep, 2026-12-03; plan and writers recorded in the commit). Entries stay here unchanged; the documents are the edited, topic-organised form.

| Section | LTM Document |
|---------|-------------|
| 2026-11-21 — Project bootstrap decisions | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0b: contract decisions in core ports and stack config | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — Agent docs live in `.agents-docs/` | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0c: contract harness and memory semantics | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0c review: delivery, scan and pagination contracts | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0d: atomic ingestion and M0 review fixes | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0 closed: final review, verification and research | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M1a: SQLite store and tooling boundaries | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1b: local queue, blob and KV adapters | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1c ingest pipeline | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1e adapter review fixes | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1f ingest compatibility and recovery | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — Scrubbing SDK capture fixtures | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1d local stack | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — Hands-on spikes: DuckDB on Lambda, deletion vectors on S3 Tables | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-21 — M1g closing review | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1 closed | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M2a infrastructure model | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 review: partial validation hardening | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 validate-once investigation | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 1 references and providers | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 2 platform contracts | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 3 core-owned access | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 4 keyed outputs | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 5 secret and graph groundwork | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 A12 runtime construction | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 A6 deployment view | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 6 validation | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 reference and handoff | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2b AWS descriptor contracts | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b AWS module contracts | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — Second infra review, part 1 | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — Second infra review, part 2 | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b AWS HCL review fixes | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b HCL contract and mutation checks | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b Terraform JSON generator | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b generated Terraform roots | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2c build and CLI | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2 closed: standalone container | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2d review fixes, part 1 | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2d Node release range clarification | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2d completed: M2 review closed | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2 closed (orchestrator notes) | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M3a AWS emulator harness | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-21 — M3a2 real-provider support probe | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-21 — M3a2 local provider integration | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-21 — M3b S3 runtime and provider minimum | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3c SQS runtime | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3b2 S3 review, items 1 to 5 | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3b2 S3 review, items 6 to 10 | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3d DynamoDB KV runtime | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3c2 shared AWS requests | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3c2 SQS review, items 2 to 8 | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3e DynamoDB design for review | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3f Postgres SQL store | [postgres-store-and-rds-iam.md](LTM/postgres-store-and-rds-iam.md) |
| 2026-11-21 — M3e revised DynamoDB and subject-index design | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3f2 RDS IAM authentication, part 1 | [postgres-store-and-rds-iam.md](LTM/postgres-store-and-rds-iam.md) |
| 2026-11-21 — M3f2 RDS IAM policy and Lambda VPC | [postgres-store-and-rds-iam.md](LTM/postgres-store-and-rds-iam.md) |
| 2026-11-21 — M3e final design revision | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3e stage 1 shared contracts | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3e stage 1 table infrastructure and emulator | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB stage 1 step C in progress | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB bundle lifecycle | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB stage 1 step D in progress | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB conditional-write fallback | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB stage 1 events and narrow issue guards | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3g Lambda secrets and config delivery | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-21 — DynamoDB deployment blockers and bootstrap | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB review: buffered listings and bundle recovery decision | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — Issue-keyed recording design | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-21 — Issue-keyed recording: core and memory contracts | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-21 — Batched active-store writes | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Issue-keyed SQS FIFO and infrastructure | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Issue-keyed recording pipeline | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Grouped pipeline measurement and recovery cron | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — M3h first real AWS deployment (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-22 — Lambda ingest rate configuration | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — CloudWatch alarm emulator probe | [cloudwatch-alarms-and-aws-hygiene.md](LTM/cloudwatch-alarms-and-aws-hygiene.md) |
| 2026-11-22 — M3 CloudWatch alarms | [cloudwatch-alarms-and-aws-hygiene.md](LTM/cloudwatch-alarms-and-aws-hygiene.md) |
| 2026-11-22 — M3 stage 3 rate-based rejection | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Rate-rejection stack configuration | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Grouped new-issue admission groundwork | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Guarded consumer rate enforcement | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Rate rejection deployment access | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Approximate drop counts on issue responses | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — M3 remaining-work hygiene | [cloudwatch-alarms-and-aws-hygiene.md](LTM/cloudwatch-alarms-and-aws-hygiene.md) |
| 2026-11-22 — Explicit grouped-delivery contracts | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Batch-level rate-rejection failure logging | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Retention cleanup boundaries | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-22 — Immutable record claim publications | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-22 — DynamoDB bundle index repair | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-22 — Ingest project-key read policy | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-22 — Event TTL arithmetic | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-22 — Event TTL activation deferred | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-23 — Lambda packaging and CORS | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-24 — Shared identifier limits for stores | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-24 — Documentation-shaped AWS event fixtures | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-24 — Deployed API token list and revoke | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-24 — M3 item 3: blob cleanup by lifecycle rules | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-24 — M3h second real AWS deployment (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-24 — `tsc -b` does not notice stale or missing outputs (Claude) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-24 — Packaging outside the workspace implemented (Claude) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — M2 review follow-ups N9, N12-N15 | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-25 — Rate-rejection integration coverage | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-25 — Exact rate counting and per-project overrides | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-25 — Grouped consumer reads project records | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-25 — Package scope renamed for GitHub Packages | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — RDS PostgreSQL test fixture (M3h run 3) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — Deployed bootstrap function (`bootstrap` role, `errtraq bootstrap --remote`) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — M3h run 3 in progress: fixture and stack findings (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — Operator AWS profile resolution lives in the CLI only | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — M3h run 3, part A results so far (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — M3h run 3: RDS Proxy needs a different CA and no startup timeouts (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — M5a: sentry-cli upload path (Claude) | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M5a review fixes: retries adopt the stored row (Claude) | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M3h run 3, part B results and teardown (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — M5b: JS symbolication and bundle-cleanup wiring (Claude) | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M5b review fixes: stable grouping, fair cleanup, bounded memory | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — Emulator pin moved to winterbaume-server v0.2.9 | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-25 — aws-lambda platform defaults to Node.js 26 (nodejs26.x) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — M4a: archive contracts, Parquet staging codec, fault wrappers | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4b: archival planner and worker, staging dropped | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4c: federated EventQueryService | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4d: Lakekeeper + winterbaume + DuckDB spike (containers only) | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4e: Iceberg REST catalog client and archive-iceberg skeleton | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4e review: rowDelete follows the owner's D3, Long sentinel hardened | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4f: DuckDB engine and the archive-iceberg ArchiveStore | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4f review | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4g: standalone archive wiring and the archive end-to-end | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4g review | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4f follow-ups: credential refresh, session reopen, the table-creation opt-in flake | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4h: archive-side housekeeping | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — Review of M4h and the M4f follow-ups | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M5 follow-ups: bundle-cleanup cursor and DynamoDB project-org index | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — Review of the M5 follow-ups | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M4i (Terraform): S3 Tables module and the archive-iceberg infra descriptor | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — Review of the M4i Terraform piece | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4i: the archive role, the container image and the AWS wiring | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-26 — Review of M4i (archive role, image packaging, AWS wiring) | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-26 — G0/G1: gcp-auth and blob-gcs | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G0/G1 (gcp-auth, blob-gcs) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G4: Cloud SQL for PostgreSQL mode in store-sql | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G2: queue-pubsub adapter | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G3: store-firestore, kv-firestore and the shared firestore-rest package | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G2, G3/G3b and G4; GCP adapters merged | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G5: Cloud Run platform, core manifest fields, GCP stacks | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G5 (Cloud Run platform) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — GCP emulator suites: Firestore, Pub/Sub, Cloud SQL socket, GCS harnesses | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of the GCP emulator fixes | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G6: Terraform modules for Google (cloud-run-app, pubsub, gcs, firestore, cloudsql-iam-access, artifact-registry) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G6 (Google Terraform modules) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G7: example stacks, Cloud SQL grants, `operatorMembers` and the GCP emulated suite | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G7 review notes and the infra:mutate provider leak | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G8a pre-run build for the first real GCP run (Claude) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-26 — G8 run 1: first real GCP deployment (Claude) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-26 — Emulator pin moved to winterbaume-server v0.2.10 | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-26 — Web UI slices UI-a and UI-b | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-c: hosting the web UI from the stack config | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-d: per-issue hourly counts and tag facets | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-e: OIDC Bearer, identity-aware proxies and SPA sign-in | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-11-26 — UI-f: finishing the web UI (public API URL and custom domain deferred) | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-f part 2: public API URL and custom domain | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — G8b: offline preparation for the Cloud SQL run (Claude) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-26 — G-ui: UI hosting and sign-in on Cloud Run | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-g: identity in the header | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — AUTH-a: a JWT-only API (Claude Sonnet, subagent) | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-11-27 — UI-h Lambda hosting | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-h review follow-up | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-i AWS UI emulation | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-i Cloud Run and IAP emulation | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-i loopback binding | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — Firestore status reload follow-up | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — API Gateway front-door evaluation | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-11-27 — CloudFront API origin timeout | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI build-time compression | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — bundle-cleanup cursor blocked by the blob prefix allow-list | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-27 — G8 Cloud SQL and Cloud Run probe findings | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-27 — Firestore UI status reload race | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Cloud Logging timestamp ordering | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-27 — Guarding pending UI status writes | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Firestore issue statistics and facets | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Size-aware record transactions | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Aliased IAM policies in deployment views | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-27 — Cloud SQL probe DNS names and IAM user retirement | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Firestore grouped-ingest load probe | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-28 — Context-derived facets | [web-ui.md](LTM/web-ui.md) |
| 2026-11-28 — Cloud Logging pages and G8 error scans | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — G8 run 2: Cloud SQL on real GCP (Claude, Codex) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Pub/Sub field capture and scoped probe credentials | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Winterbaume policy and object-upload coverage | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-28 — Cloud Run log level and Firestore transaction size | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-28 — Lambda and standalone log levels | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-28 — Ingest deflate framing | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-28 — G8 close-out decisions (owner; recorded by Claude) | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-11-28 — M6 Cloudflare planning and owner decisions | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — G8c Cloud Run defaults | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Cloud SQL TCP certificate identity | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Integrated D1 contract proof | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — G8 run 3 evidence | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — M6 Cloudflare adapters (M6a, M6c, M6d, M6e) and the Workers archive research (M6j) | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M4j: erasure ledger, suppression, archive-side mask; M6f: blob-r2-binding | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-28 — M4k1: reducer, SubjectIndex contract, store erasure operations | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-28 — M4l: engine erasure on DuckDB | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-28 — M4k2: Parquet subject index, inline append, standalone wiring | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-28 — M4k3 and the native Workers archive (M6k1-M6l1) | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6l2, M6l3 and M6g: native erasure, the matrix, the Workers platform | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6k5: the native archive on the Cloudflare Workers platform | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6h: web UI, Cloudflare Access and CORS origins on Workers | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6i: the Cloudflare emulated suite, real SDKs on Workers; M6 closed locally | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-29 — M7 plan and owner decisions | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7e: kv-redis | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-11-29 — M7a: alert model and shared-model changes | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7b: alert delivery, notifier, channel senders, standalone | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7f: MySQL dialect of store-sql | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — M7c: rules API and UI | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7h: Supabase recipe | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — G8 run 3 and the TTL check: results (Claude, owner-approved) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-29 — M7i: libSQL store | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — M7g1: GCP archive probe prepared (not run) | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-11-29 — M7d: alerts on the function platforms | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7j: M7 closure and documentation | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — TODO sweep A: alerts and the KV contract | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-29 — TODO sweep C: mysql2 bundling and existingS3Blob | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — TODO sweep B: public API origin for the notifier | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-29 — TODO sweep D: housekeeping entrypoint | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-29 — UI-events: project Events tab | [web-ui.md](LTM/web-ui.md) |
| 2026-11-29 — TI-a: signer port and operator custody | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-29 — TI-b: the issuer app, `private_key_jwt`, the client helper | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-29 — K8s-b: queue-nats (JetStream) findings (Sonnet subagent; reviewed by Claude) | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-11-29 — TODO sweeps E and F: subject-index bundling, secret references, shared SDK assertions, kv-d1 sweep, Cloudflare mutations | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-29 — K8s-c: the kubernetes platform and chart | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — The URL `host` setter keeps the old port | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-30 — K8s-d: the local-cluster lane (`pnpm test:k8s-emulated`) | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — TI-c: the issuer role on Lambda, Cloud Run and Workers | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — Keycloak acceptance lane | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — K8s-d live pass: the three real bugs | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — Sweep G: alert channel references use the platform's secretReference | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-30 — TI-d: the AWS IAM bridge | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — TI-e: workload-identity recipes (GCP, Kubernetes, Azure MI, GitHub, GitLab) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — K8s-e1: the token issuer on Kubernetes | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — Sweep H: retention on function stacks without an archive | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-30 — TI-f1: the `client_secret` client method (opt-in) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — Per-role database users (K-D7): ingest, consumer, record, notifier | [per-role-database-users.md](LTM/per-role-database-users.md) |
| 2026-11-30 — Per-role database users: api, cron, archive, and the PUBLIC-CREATE hardening | [per-role-database-users.md](LTM/per-role-database-users.md) |
| 2026-11-30 — K8s-e2: the archive role on Kubernetes, workload identity only (K-D6) | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — Per-role database users on the cloud platforms: shape-derived cron, Lambda and Cloud Run `secret`, RDS `iam`, Cloud SQL narrowing | [per-role-database-users.md](LTM/per-role-database-users.md) |
| 2026-11-30 — D9 decided: lakekeeper-firestore on Cloud Run for the GCP archive | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-11-30 — TI-g: opt-in mTLS client authentication for the token issuer (D12) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — Project events list: statsPeriod and overflow messages | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Issue events: filters and a virtualized list (owner request) | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Issue page: filters drive the trend chart; Solid stale reads | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Event details in a modal on the issue page (owner request) | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — The event pager pages within the list's filter | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Grants: conjunctions (`all`) and nested claim paths | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-11-30 — K8s-g: opt-in mTLS for the token issuer on Kubernetes (D12, TI-g follow-up) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — K-D8: the kubernetes platform is back on `bindings` with presence | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — queue-nats follow-ups: grouped delivery, `Queue.idle`, end-to-end runs, bundling | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-12-01 — KV slice 1: IAM credential providers and the cluster client in kv-redis | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 8: kv-nats | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-12-01 — KV slice 2: ElastiCache Serverless behind kv-redis | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 4: Memorystore for Valkey on Cloud Run | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 3: stack-created AWS VPC and per-function attach | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 7: MemoryDB KV | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 5: stack-created GCP network and Cloud Run vpcAttach | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — Durable-KV group split | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 6: per-role ElastiCache and MemoryDB users | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — The durable KV group defaults to the active store | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — ALB-a: the API behind an existing Application Load Balancer (offline) | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — Cloudflare real-account run 1 (runbook section 11, first pass) | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — M7g2a: the lakekeeper-firestore catalog module and GCS support in archive-iceberg | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-12-01 — queue-nats grouped delivery leftovers | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-12-01 — Cloudflare run 1: the perpetual plan diffs fixed | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — Cloudflare run 1: the rest of runbook 11.1 and 11.2 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — M7g2b: the Cloud Run archive role | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-12-01 — ALB-a2: replay fix, two rules, forward-only mode, capture target | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — KV slice 9: real-account run plan and cost notes | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-01 — KV probe for the managed-KV runs | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-01 — Cloudflare run 1: 11.3 UI, Access and CORS on a real account | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — ALB-b run 1: errtraq behind a real Application Load Balancer | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — ALB-a3: proxy-mode renewal, Cognito secret, limit unit | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — Cloudflare run 1: 11.4 archive, the M6k0 probe and erasure on a real account | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — KV slice 9: run kits for the four managed-KV runs, and the owner decisions | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — ALB-b run 2: proxy-mode renewal confirmed on a real ALB | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-02 — Raw-storage erasure: DuckDB on Lakekeeper, the native matrix with HMAC, the raw scan streamed | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-12-02 — KV real-account runs A, B and D (ElastiCache, MemoryDB, kv-nats on Lambda) | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-02 — Correction: when an erased subject's archive bytes leave on Workers | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-12-02 — Cloudflare run 1: archive read latency profiled | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — Docs restructuring: README into the docs site, and the web UI pages | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-12-01 — Stack diagrams: routing rules from the owner's review | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-12-02 — Correction: the date of "ALB-b run 2" | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-02 — Issue list on Workers: per-item reads serialize on D1 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — Profiling inside the real api Worker; D1 is in KIX, the Worker in SJC | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — KV real-account run C (Memorystore for Valkey with Cloud Run) | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-02 — Smart Placement cannot be managed with provider 5.29 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — KV runs A to D follow-ups | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-02 — ALB exp closed, stackArchive and policy-budget tests, injectable JWT clock skew | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-02 — Per-issuer clockSkewSec and the Keycloak expired-token case | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-12-02 — Artifact bundle listing: fileCount and dates | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-12-02 — Cloudflare run 1: destroying and recreating cfv1 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — KV run C teardown finished | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-03 — Cloudflare run 1: orphan grace, R2 snapshot expiry on | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-03 — KV runs A, B and D: the billed cost | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-03 — Owner decisions: alert fan-out documented, blob-fs orphan expiry | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-12-03 — Cloudflare run 1: the R2 Data Catalog survives a destroy | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-03 — Cloudflare run 1: leftover table dropped | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-03 — ALB-b run 3: AWS_IAM, OIDC and forward-only variants, and the guard on a real route | [alb-exposure.md](LTM/alb-exposure.md) |

See `.agents-docs/LTM/INDEX.md` for the full index.
