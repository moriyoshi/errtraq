# Source Maps (M5): sentry-cli Upload, JS Symbolication, Bundle Cleanup

## Summary

errtraq accepts sentry-cli's chunked artifact-bundle upload (`chunk-upload` plus `assemble`), stores each bundle under a pending/active protocol in the `ReleaseRepo`, symbolicates minified JavaScript frames in the consumer before grouping, and cleans up abandoned pending bundles with the `bundle-cleanup` cron job. This document keeps the non-obvious protocol facts, the retry/idempotency rules and the cleanup design decisions. The architecture itself is in [ARCHITECTURE.md](../../ARCHITECTURE.md) ("symbolicate, then group"); the user-facing procedure is in the docs site (`getting-started/sourcemaps`).

## Key Facts

- sentry-cli protocol (verified against sentry-cli 3.8.2 source and symbolic's `sourcebundle/mod.rs`): the chunk multipart part is named `file` or `file_gzip`, and its multipart filename is the SHA-1 of the uncompressed chunk. `ChunkServerOptions` requires `url`, `chunksPerRequest`, `maxRequestSize`, `chunkSize`, `concurrency`, `hashAlgorithm`; `accept` is not read by the CLI.
- After the first assemble call sentry-cli uploads only `missingChunks`, then polls. `not_found` and `error` are both fatal while polling, so a finished assembly must keep answering `ok`.
- A source bundle is `SYSB` + 8 bytes (magic and version) followed by a ZIP with `manifest.json` and `files/...`. Chunk size is 1 MiB, 3 chunks per request, because Lambda function URLs cap the request body at 6 MB (about 4.5 MB raw after base64).
- Symbolication runs before `normalizeEvent` (culprit, fingerprint and issue ID depend on it). Events whose map was not yet uploaded are never re-symbolicated (no async reprocessing exists). Events without a matching `debug_meta` image group exactly as before.
- `bundle-cleanup` persists a cursor as one blob, `cron/bundle-cleanup-cursor` (JSON `{c, s, l}`: project-list page cursor, items already done in that page, page limit). `cron/` is part of the primary blob prefixes in blob-s3, blob-gcs and `infra/modules/aws/s3`.
- DynamoDB `listByOrg` queries a sparse `project-org` GSI (GSI12PK `ENTITY|projects-by-org|<orgId>`, GSI12SK project ID). Tables created before the index need `DynamoStore.backfillProjectOrgIndexes()` once.
- `ArtifactBundle` records carry optional `fileCount` and `createdAt`; the `artifact-bundles` listing returns `fileCount`, `date` and `dateModified` (equal to `date`: an active bundle is immutable).

## Details

### Upload and assemble

- **Bundle id is the checksum; the store row is the single source of truth.** An attempt reads the row (`ReleaseRepo.getBundle`), adopts it if pending, or creates it. If `beginBundle` conflicts it re-reads, adopts the winner and deletes its own manifest blob. `beginBundle` retry is an exact-equality check including `pendingExpiresAt` and the manifest key.
- **Manifest keys are never reused:** the key embeds the attempt's expiry (`manifests/<project>/<checksum>/<expiry>`, expiry = clock now plus one hour). A new row exists only after cleanup removed the previous one, so a later row never shares a key with an earlier one (two attempts in one millisecond write identical content and fall under the same race rule). Cleanup also deletes the bundle blob.
- **Expired pending attempts:** a retry past `pendingExpiresAt`, or one already claimed by cleanup, runs `cleanupPendingBundle` itself. Claiming is atomic and resumable, so racing the cron is safe; it then starts over with a fresh row.
- Equal debug-ID digests are treated as already registered, because sentry-cli re-uploads of an unchanged build get new checksums (attributes such as release differ) with identical debug IDs; exclusive ownership would make that a conflict. Partial overlap stays an error. Deletion/replacement semantics remain open.
- The release named by a request is ensured before any short-circuit. Chunks are dropped after deterministic failures (bad ZIP, checksum) and kept after transient ones. Organization release lists read everything and refuse beyond 1000 releases. `dist` and release `url` are accepted but not stored.
- `ProjectRepo.listByOrg`: SQL filters on the existing `scope` column; DynamoDB originally filtered one global page per call (O(all projects)), and now uses the `project-org` GSI, one Query per page with strong hydration, so pages are full. `projects.put` writes the GSI attributes with the entity-list pair and rewrites them when the organization changes. The Terraform module derives GSIs and IAM index ARNs from `indexes.json`; adding the entry (and the 11 to 12 count in the tftest) is the whole infra change, and adding a GSI to an existing table is an online update. The backfill pages the global project index (no scan), is revision-fenced and idempotent, and needs table `GetItem`/`UpdateItem` and index `Query`; run it after the GSI finishes building (emulated suite: 37 passed).

### Symbolication

- **Function names come from the caller frame's token.** A source-map token names the identifier at a position; at a call site that is the callee, i.e. the function of the next (inner) frame. Frames are oldest first, so frame `i` takes `name(i-1)`; the outermost frame keeps its minified function. `colno` in events is 1-based; trace-mapping columns are 0-based. trace-mapping resolves `./` in sources (`webpack://app/./src/a.ts` becomes `webpack://app/src/a.ts`), so frame `abs_path` is the resolved form.
- The overflow blob must be rewritten too: the consumer re-serializes the payload when symbolication changed it.
- **Grouping must not depend on the attempt.** Transient bundle failures always retry (the DLQ policy is the backstop); only permanent outcomes (`js_no_source`, `js_invalid_source`) keep the raw frames. A map activated between attempts can still regroup a redelivered event, so the safety net is the store: `recordEvent`/`recordEvents` are idempotent on `(projectId, eventId)` whatever the issue, and the `ActiveStore` contract pins the cross-issue duplicate (no second issue, no count).
- Symbolication sits after the suppression and direct-mode duplicate checks (both read only identity fields and the event ID); the event is normalized once as sent and again only when frames were rewritten.
- Memory bounds: parsed-map cache is 8 maps / 64 MiB by weight (map plus `sourcesContent` at UTF-16 size); context lines are capped at 128 K characters per event. Bundles are read whole (no ZIP range reads).
- **Store capability `release-read`:** DynamoDB `GetItem` conditioned on `DEBUG|*` and `BUNDLE|*` leading keys; the grouped consumer needs it because it has no store `read` (the direct consumer already has `read`, so the requirement row is grouped-only). SQL maps it to the runtime database policy. The `ddb-release-read-unscoped` mutation guards the condition.

### bundle-cleanup

- The cron role gained store `read`/`write`/`metadata-delete` and blob `delete` (and therefore the store environment binding and, for external Postgres, the secret read), because it needs `ProjectRepo.list` plus the pending-bundle protocol.
- **Cursor, final design:** a blob, not KV and not a new MetaRepo record. The cron role had no `kv` read and no blob `write`; KV read plus write would be two more inline policies and push the per-topic cron role to 9, failing the inline-policy guard (`(policies + 1) * 1024 < 10240`). Blob `write` is one policy (cron now has 8). Each run resumes at the cursor, examines at most `maxProjects` and at most 10 bundles per project, and deletes the blob after a full lap. A bundle-limit stop resumes right after the project that hit it; a corrupt value is ignored; a stale page cursor restarts from the first project. `runBundleCleanup` takes `persistCursor`; `createCronHandler` and standalone enable it. Without it the older fallback remains: a circular window starting at `fnv1a(now) % total`, which reaches every project with probability 1 at the cost of one extra project listing per run.
- The cron role's blob `write` is bucket-wide on the primary bucket (`PutObject`); it already held bucket-wide delete, so the widening is modest, but requirement rows cannot scope a key prefix yet.
- blob-fs has no lifecycle rules, so it gained `expireOlderThan(prefix, cutoff)` (mtime based, in-process cursor per prefix, `scanLimit` option); core detects it structurally (`ExpiringBlobStore`). Standalone has no scheduler, so the platform drives `bundle-cleanup` itself (on start and every 15 minutes); cron triggers for this job stay function-compute only, like `staged-recovery`.

## Files

- `packages/core/src/` release/bundle assembly, `runBundleCleanup`, symbolication in the consumer; `ReleaseRepo`, `ProjectRepo.listByOrg` ports.
- `packages/http` sentry-cli endpoints (`chunk-upload`, `assemble`, `artifact-bundles`).
- `packages/adapters/store-dynamodb` (`project-org` GSI, `backfillProjectOrgIndexes`), `infra/modules/aws/dynamodb` (`indexes.json`), `infra/modules/aws/s3` (primary prefixes incl. `cron/`).
- `packages/adapters/blob-fs` (`expireOlderThan`), blob-s3 / blob-gcs runtime allow-lists.
- `scripts/` opt-in sentry-cli e2e (needs the sentry-cli binary; not runnable offline).

## Test Coverage

- Store contract (`packages/testing`) covers `release-read`, the active-bundle round trip including `fileCount`/`createdAt`, and the cross-issue duplicate case.
- DynamoDB emulated suite (winterbaume) covers the backfill and GSI listing.
- The opt-in sentry-cli e2e processes a minified event and reads it back through the API; the step computes the frame position from the injected file because `inject` shifts the map. It was not run offline (no binary, installs denied).

## Pitfalls

- `openBundleZip` (fflate) does not throw on shifted offsets: it picks the candidate (with or without the `SYSB` header) containing `manifest.json`, so any filter passed to it must select `manifest.json`, or it falls through to the wrong candidate.
- Pitfall (superseded): an early design pinned ids in an assembly record blob written unconditionally; two concurrent first attempts could overwrite each other with different manifest keys. Do not reintroduce it.
- Pitfall (superseded): falling back to raw frames from the third receive attempt gave one event two issue IDs.
- Symbolicating changes the fingerprint of any minified-frame event once its map exists.
- The blob prefix allow-lists once omitted `cron/`, so on Cloud Run every run logged `Bundle cleanup cursor unreadable` / `save failed` (`BlobAccessDeniedError: GCS key is outside delivered blob purposes`) and restarted at the first project. Any new primary-blob prefix must be added to blob-s3, blob-gcs and the S3 module (and its mutation and emulated-policy expectations). The GCS module's custom roles are bucket-wide. A dedicated cron blob purpose was not taken (it would add cron policies); consequence: every role with a primary grant can reach `cron/`.
- Tests that assumed a store-free cron (the AWS cold-start build test needs `AWS_REGION`) were updated deliberately when cron gained a store.
- Records written before `fileCount`/`createdAt` list those as `null`; nothing rewrites them.

Sources: 2026-11-25 — M5a: sentry-cli upload path (Claude); 2026-11-25 — M5a review fixes: retries adopt the stored row (Claude); 2026-11-25 — M5b: JS symbolication and bundle-cleanup wiring (Claude); 2026-11-25 — M5b review fixes: stable grouping, fair cleanup, bounded memory; 2026-11-25 — M5 follow-ups: bundle-cleanup cursor and DynamoDB project-org index; 2026-11-25 — Review of the M5 follow-ups; 2026-11-27 — bundle-cleanup cursor blocked by the blob prefix allow-list; 2026-12-02 — Artifact bundle listing: fileCount and dates.
