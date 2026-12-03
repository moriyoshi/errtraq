# M1: local adapters, ingest pipeline and standalone stack

## Summary

M1 delivered the local standalone stack: SQLite store, local queue/blob/KV adapters, the Sentry-compatible ingest pipeline, a minimal API, the standalone platform and CLI, and an opt-in real-SDK end-to-end check. This document records the behaviours, limits and review-driven fixes worth knowing when touching those pieces. Architecture is canonical in [ARCHITECTURE.md](../../ARCHITECTURE.md); the M0 contracts they implement are in [bootstrap-and-m0-contracts.md](bootstrap-and-m0-contracts.md).

## Key Facts

- Slices: M1a (SQLite store), M1b (queue, blob, KV), M1c (ingest), M1d (API, standalone, CLI, e2e); review fixes M1e (a/b), M1f (c), M1g (d and M1 overall).
- Closing gate on a fresh tree, clean install, no build: typecheck, lint and 262 tests pass; `pnpm e2e` passes.
- Ingest limits: 1 MiB envelope, 60 events per key per 60 seconds, 200,000-byte payload overflow threshold; local rate limit 10,000 event items per minute (configurable or disabled).
- Standalone defaults: data dir `.errtraq/` (ignored), server `127.0.0.1:8787`; env `ERRTRAQ_DATA_DIR`, `ERRTRAQ_PORT` override.
- The SDK's default Dedupe integration drops consecutive identical errors client-side: three identical captures yield one event plus a `client_report`. Counts above one need distinct call sites or a re-POSTed envelope.
- Nothing machine-specific may reach tracked files (the repo is meant to be published); fixtures are scrubbed and a test enforces it.

## Details

### SQLite store (M1a, M1e)

- Kysely SQLite dialect wraps `node:sqlite` statements. Node 22 lacks the newer statement column-metadata API, so the wrapper classifies the query forms Kysely emits. File databases enable WAL and a five-second busy timeout. Schema: indexed promoted columns plus JSON records; metadata CAS uses conditional writes.
- Capability `lastSeenRangeOnOtherSort: false`: a `lastSeen` range under a different sort would need a scan or separate sort, so the store rejects it instead of promising an index-backed bound.
- Issue updates share the write transaction with event recording and erasure repair. Write transactions begin immediately; a 20 ms synchronous busy timeout is followed by at most seven asynchronous retries with capped backoff. Versioned migrations apply the original schema and the directional/unique indexes as separate transactions and reject newer schemas. Schema version 3 added a non-unique index for the cross-project issue-id lookup.
- SQL and reference fakes use scoped opaque keyset cursors; malformed cursors or limits outside 1 through 10,000 raise `InvalidCursorError`. Inserts or deletes before a cursor do not shift offsets, but a mutable sort key can still cross the cursor between requests (exact snapshot paging needs persistent snapshot or version history).
- Natural-key duplicates owned by another record raise `ConflictError`; an existing id can be updated. ID lists are chunked below the dialect's 900-parameter limit. Query-plan tests cover both event orders, issue sorts and status combinations, selectors and metadata lookups.
- Node-only packages have a separate no-emit typecheck with Node types; core and HTTP keep their WebWorker-only check. The SQL adapter declares Zod directly (its stack helper validates configuration).

### Local queue, blob, KV (M1b, M1e)

- Queue is pull-only, preserves topics, retries failed or unacknowledged messages, exposes a snapshot of in-flight deliveries, uses an injectable clock and a short poll so fake clocks can advance; abort waits for an active handler. It validates batches before publishing, wakes idle consumers on send, backs off failures, and drops with an error log after 10 attempts (no DLQ).
- Filesystem blob keys are SHA-256 encoded into a flat directory (including absolute, traversal and NUL-containing keys). Each object holds a small key/content-type header then streamed bytes, so a temp-file rename replaces body and metadata together. Opens do not follow symlinks; the root is resolved to its canonical directory. New files record a fixed-width size to detect truncation (older files cannot detect body-only truncation). Startup builds one sorted in-memory UTF-8 key index (external writers need a reopen), warns and skips corrupt files, removes temp files older than one hour; writes sync the file and its directory.
- Memory KV increments are synchronous atomic map updates with TTL applied on creation; counters accept only decimal safe integers, preserve creation TTL, and opportunistically sweep expired entries. Production adapters do not import testing fakes; separate reference implementations preserve independent contract coverage. Stack helpers are separate subpath exports without runtime code, and their tests inspect the local import graph.
- Offline frozen install notes: M1a needed `--allow-build '!esbuild'`; from M1b the workspace explicitly permits the already-installed esbuild postinstall.

### Ingest pipeline (M1c, M1f)

- Envelope item lengths are bytes with newline-delimited fallback. Header and event ids must agree; absent ids are random 32-digit hex. Unsupported item types are accepted and logged as dropped. Auth via query key or `X-Sentry-Auth`; header DSNs are checked from the first decompressed line before the rest is read.
- Grouping hashes JSON-encoded components with SHA-256, then hashes project id plus fingerprint to get the issue id. Client fingerprints replace default grouping and expand `{{ default }}`; frame preference is in-app, then all frames, then filenames. Strategies are namespaced, message templates are used, chained exceptions are included in order. Titles and culprit/exception metadata are capped at 200 characters.
- Timestamps accepted within 30 days before receipt or one minute after; numeric strings and millisecond values supported; offset-less ISO is UTC. Unknown field values do not poison a valid event. `{{auto}}` user IP is discarded (no trusted client-address source).
- Rate limits use fixed windows and KV atomic increments; core and HTTP limits are independently configurable and the platform must keep them consistent. Authenticated event envelopes use a fixed-window error budget; unsupported-only envelopes do not consume it.
- Raw envelopes use unique claim-check keys. Final recovery design: completion markers were removed; bounded missing-blob retries make late redelivery terminate. Queue publication failure returns 503 and best-effort deletes the raw object; an ambiguous publish can leave a missing claim, acknowledged after five attempts. Overflow writes use `project/event` keys and existing events are checked before writing duplicate data. Unidentified later event items derive stable ids from the claim id and item ordinal (retry idempotence).
- Malformed events are logged and acknowledged as poison; storage and queue failures retry; messages for other topics are retried, not acknowledged, by the ingest consumer.
- Gzip and deflate use Web `DecompressionStream`; Brotli only if the runtime supports it, otherwise 415 (Node does not there). Raw-deflate remains deferred.
- Bootstrap allocates numeric ids with KV increment and checks for pre-existing ids after a KV reset. Slug conflicts are handled and a new atomic `getOrCreateActiveKey` store operation makes concurrent bootstrappers converge on one key. Production keys and tokens use WebCrypto; token storage is a SHA-256 hash. The erasure suppression predicate is an injectable default-allow hook (pending M4).

### SDK fixtures and scrubbing

- Fixtures were captured with `@sentry/node` 11.15. SDK envelopes carry machine context beyond user paths; a checked-in scrubber neutralizes machine contexts and local identifiers, rebuilds item byte lengths and derives the gzip fixture from the scrubbed raw envelope, preserving binary item framing and field types. Local user paths were replaced by same-length fixture paths. A fixture test rejects the current host name, user name and repository path as well as checking scrubber output. The mixed envelope combines SDK event, session and client-report items.

### Local stack, API, CLI, shutdown (M1d, M1g)

- API: bearer tokens scoped to their organization, requiring `event:read` or `event:write`; forward keyset paging, status and sort filters, overflow payload reads; unsupported filters fail explicitly (400). A repeated issue id ambiguous within one org returns 409 (the store port provides an indexed cross-project lookup). Update conflicts retry three times before 409. Responses expose the available Sentry fields and event interfaces. Request failures log a correlation id and sanitized error details. Paging is forward-only and non-snapshot.
- CLI: tokens live in a mode-0600 file in the data directory with only hashes in the store; restarts reuse the token and `token rotate` revokes it. Tokens issued before the file existed cannot be enumerated or revoked through the current port.
- Standalone runner: ingest and consumer share the envelope limit; optional UTC five-field cron with a deliberately small parser (integers, wildcards, wildcard steps, comma lists; anything else fails at startup). Memory queue and KV are process-local and do not survive restart.
- Staged envelope keys retain receipt time and the message idempotency key. Startup requeues staged blobs; shutdown stops acceptance and waits up to five seconds for queues that expose idle observation (required by this runner), closes lingering connections, and a second signal terminates immediately. Legacy staged keys recover with a deterministic fallback id and a new receipt time.
- Typecheck maps every workspace export, including adapter and platform subpaths, to source; lint checks both the development export and matching source path.

### Verification

- Opt-in SDK check uses the SDK's default transport and integrations via a loopback relay (the real-SDK e2e disables the Dedupe integration to test repeated captures and separately replays an envelope). It verifies gzip replay, sessions, overflow, paging, auth, token rotation, persistence, accepted-burst drain, staged-blob recovery and bounded shutdown without committing captured data; temp data lives under the ignored agent workspace and is removed.
- Manual real-SDK run showed grouped issues, Sentry-shaped event responses (tags as pairs, exception entries with frames), 401 without a token, 400 for unsupported filter, the same dev token and data after restart, clean SIGTERM exit.

## Files

- `packages/adapters/*` (sqlite store, local queue, blob-fs, memory KV), `packages/http`, `packages/platforms/standalone`, the CLI.
- Scrubber script and fixtures for SDK captures; opt-in e2e (`pnpm e2e`).

## Test Coverage

`pnpm typecheck`, `pnpm lint`, `pnpm test` (262 at M1 close); `pnpm e2e` for the real-SDK check. Query-plan tests in the SQLite adapter; fixture scrub test.

## Pitfalls

- Orphaned staged or overflow blobs after ambiguous queue or store failures need a cleanup policy (later work; see the M3 blob cleanup design).
- Local rate limit and ingest limit must be set consistently across core and HTTP.
- Non-snapshot paging can skip or repeat when a sort key moves between requests.
- Tokens minted before M1g cannot be enumerated for revocation.
- Earlier belief, superseded: a completion marker before deleting a staged envelope (M1c) was removed in M1f in favour of bounded missing-blob retries.

Sources: 2026-11-21 — M1a: SQLite store and tooling boundaries; 2026-11-21 — M1b: local queue, blob and KV adapters; 2026-11-21 — M1c ingest pipeline; 2026-11-21 — M1e adapter review fixes; 2026-11-21 — M1f ingest compatibility and recovery; 2026-11-21 — Scrubbing SDK capture fixtures; 2026-11-21 — M1d local stack; 2026-11-21 — M1g closing review; 2026-11-21 — M1 closed.
