# Cloudflare Workers Platform (M6): Adapters, Native Archive, UI/Access/CORS, Emulated Suite

## Summary

M6 added a Cloudflare platform: D1 store and D1-backed KV, Queues, R2 blobs, a native (non-DuckDB) Iceberg archive against R2 Data Catalog, the Workers platform and its Terraform, UI hosting with Cloudflare Access, and a Miniflare-based emulated suite. M6 was closed on the local proof (owner decision 5); real-account behaviour is in [cloudflare-real-account-run1.md](cloudflare-real-account-run1.md). Plans and runbooks: [M6_PLAN.md](../M6_PLAN.md), [M6B_D1_PROOF.md](../M6B_D1_PROOF.md), [M6J_WORKERS_ARCHIVE.md](../M6J_WORKERS_ARCHIVE.md), [M6K0_PROBE_RUNBOOK.md](../M6K0_PROBE_RUNBOOK.md), [CLOUDFLARE_DEPLOY_RUNBOOK.md](../CLOUDFLARE_DEPLOY_RUNBOOK.md), [CLOUDFLARE_EMULATOR_GAPS.md](../CLOUDFLARE_EMULATOR_GAPS.md). Erasure on the native archive is in [end-user-erasure.md](end-user-erasure.md).

## Key Facts

- Owner decisions (M6 planning): R2 Data Catalog stays in M6 through a native Workers Iceberg committer (archive slices M6j to M6l); Cloudflare authorization is whole-resource bindings, with unenforceable grants rejected or made visible; the D1 proof (M6b) came before the D1 store; hyparquet and hyparquet-writer approved; M4 erasure (M4j to M4l) first; M6 closes on the local proof with an owner-run probe later.
- D1 transactional batches do not implement the SQL store's interactive transaction callbacks, so every atomic operation is proven in batches (one D1 batch per atomic operation) before a D1 adapter is advertised. The proof-only D1 store passes the shared store, statistics, federation, archival and housekeeping contracts in Miniflare; real-account concurrency and limits were unverified until run 1.
- Cloudflare Queues does not guarantee ordering, so grouped recording is rejected on Cloudflare (existing per-key-serial check). Workers KV is eventually consistent and cannot implement atomic increment; `kv-d1` is used instead.
- Binding-presence platforms report whole-resource access and reject rows or bindings that require narrower enforcement. Value secrets are runtime environment references without defaults, never secret-store reads, and never reach generated files (`keep_bindings = ["secret_text"]` plus a `secret_names` output).
- The native archive variant is `archive-iceberg-native` (`r2CatalogArchive`), accepts only format v3, and runs as an `archive` Worker with `WorkersArchiveStore`. Workers batch bound: 8 MiB / 10,000 rows.
- The Cloudflare emulated suite is `pnpm test:cloudflare-emulated`; M6 is done on the local proof, and the runbook's section 11 is owner-run.

## Details

### Adapters (M6a, M6c to M6f)

- `store-d1` never migrates in `create()`; the bootstrap role's `store.migrate()` applies guarded batch migrations. The KV port has no `migrate`, so the Workers bootstrap calls `kv.migrate()`.
- `kv-d1` `increment` is one guarded `INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING`; a refused guard returns no row and maps to `InvalidCounterError`. SQLite has no regexp, so `^-?\d+$` is strip-one-minus, `NOT GLOB '*[^0-9]*'` and `abs(CAST) <= 2^53-1`; `by` is bound as text.
- `queue-cf`: Cloudflare `max_retries` counts redeliveries, so total deliveries are `max_retries + 1` (Miniflare's broker confirms; the documentation does not say it outright). The `queue-cf` dead-letter queue has no consumer.
- `blob-r2-binding`: R2 `put` rejects streams of unknown length, so the adapter buffers 8 MiB parts and uses multipart. A binding-presence platform delivers a purpose only through a binding naming it, so `blob-r2-binding` declares a second binding for the `subject-index` purpose.
- Terraform: splatting `cloudflare_d1_database` reads the deprecated `num_tables` and fails the deprecation gate; `prevent_destroy` must be a literal, so the module has production and disposable resources; `terraform test` shares state across runs, so the disposable run goes first. The mock provider fills optional computed attributes (null assertions on them fail) and captures `test_state` from the first tftest run only.
- Queue consumers are attached in `cloudflare/worker-app` (the queues module cannot take the script name without a module cycle, and a consumer needs an existing script). The bootstrap Worker keeps the DSN in the D1 KV and returns it to the authenticated caller, since Workers have no secret store.

### Native archive (M6j to M6l1, M6k5)

- R2 Data Catalog is now Basin Catalog (GA 2026-10-01). Cloudflare documents no Iceberg v3, deletion vector or Puffin support; its compaction and snapshot expiry are opt-in, and orphans are never removed. Manifest bounds and Parquet statistics would hold PII prefixes unless disabled for those columns.
- Native committer facts: DuckDB writes Iceberg manifests and manifest lists with the Avro deflate codec (native readers must inflate; verified on a Lakekeeper table; DuckDB's `read_avro` needs `INSTALL avro` once; the official roaring test data is vendored for the deletion-vector reader); the commit loop re-probes the batch id after every 409 or unknown 5xx and rewrites only the manifest list; `first_row_id` goes only on manifests the snapshot adds; Lakekeeper accepts v3 `add-snapshot` with `first-row-id` and `added-rows`. hyparquet decodes TIMESTAMP(MICROS) to `Date` and loses sub-millisecond precision unless `parsers: { timestampFromMicroseconds: (v) => v }`; bounds compare as UTF-8 byte prefixes because any bound may be truncated.
- Batch bound reasoning: events live at 3 to 4x their JSON size in memory; in Node with a heap cap, 16 MiB needs 64 MB and 32 MiB fails at 96 MB; CPU about 40 ms per MiB. workerd clocks freeze during synchronous CPU work, so timing is sampled from outside. `BlobStore.list` has no modification time, so orphan age is encoded in the object name.
- M6k5 specifics: provider 5.29's `cloudflare_r2_data_catalog` takes only `account_id` and `bucket_name` (its optional `credential.token` stays unset so no token reaches state) and exports no catalog URI or warehouse name, so the `r2-data-catalog` module derives defaults that real runs had to confirm (`catalogUri`, `warehouse`, `locationBucket` and the `locations` mapper are the knobs). Core injects per-platform archive role settings (`archiveRoleSettings`; AWS defaults would fail the strict Cloudflare settings schema). Housekeeping runs once per tick inside the first available project lease, and its safety rests on a grace of at least twice the invocation budget plus 10 minutes, since the table is shared by all projects. `WorkersArchiveStore` creates the table on the first `append` / `hasBatch` and reads a missing table (404) as empty.
- M4k3/M6k idempotency and erasure facts (committer rewrite, results record, orphan sweep fix) are in [end-user-erasure.md](end-user-erasure.md).

### Platform, UI and Access (M6g, M6h)

- With `run_worker_first` rules set, the Cloudflare asset service (Miniflare's copy) in single-page-application mode answers every unmatched GET with `index.html` and a 200, including `/assets/missing.js`, and skips the `Sec-Fetch-Mode: navigate` check (a Miniflare test pins it). So `not_found_handling` is `none` and the Worker serves the shell through the `ASSETS` binding for `Accept: text/html` navigations only. Static files are served by Cloudflare (edge compression and caching); the shared static handler and precompressed variants are not used on Workers.
- Access JWTs live as long as the Access session (up to a month), so `proxyAuth.maxLifetimeSec` must match. The provider has no input detecting a changed asset file, so the module hashes the directory into `ERRTRAQ_UI_ASSETS_SHA256` (later runs showed provider 5.29 computes `asset_manifest_sha256` itself; the variable is kept, harmless). The provider warns about deprecated `serve_directly` if a probe reads the whole `assets` object. The dev issuer stays standalone-only.

### Emulated suite (M6i)

- `pnpm test:cloudflare-emulated` runs the D1 (store, kv-d1, proof), queue-cf, R2 and platform suites and prints what ran and what skipped. Real `@sentry/node`, and Python `sentry-sdk` when `ERRTRAQ_PYTHON` or `python3` has it, reach the ingest Worker on Miniflare through a loopback bridge and are read back through the API Worker; with a local Lakekeeper and Python every suite passes with no skips. A deployment has a single bootstrap identity, so a second project bootstrap is rejected ("Bootstrap secret does not match this deployment") and both SDKs share one project. Spawning Python synchronously deadlocks the in-process bridge; spawn asynchronously. A full `pnpm infra:validate` takes about 70 minutes.
- Miniflare archive run (ingest, retention 0, planner, archive Worker writing to Miniflare R2, API serving the event from the archive) passed against the local Lakekeeper.

## Files

- `packages/adapters/{store-d1,kv-d1,queue-cf,blob-r2-binding}`, `packages/platforms/cloudflare*`, the native archive under `packages/adapters/archive-iceberg` (`WorkersArchiveStore`, `r2-warehouse.ts`).
- `infra/modules/cloudflare/{r2,d1,queues,r2-data-catalog,worker-app}`.
- `scripts/r2-catalog-probe`, `scripts/layering.mjs`.

## Test Coverage

- `pnpm test:cloudflare-emulated` (Miniflare/workerd; multipart R2 tests run inside workerd because Miniflare's Node-side R2 proxy runs out of memory on multipart `uploadPart`, and `toEqual` on 16 MB arrays exhausts the vitest worker). Mutation and tftest coverage for the modules; the D1 proof and shared contracts.

## Pitfalls

- Pitfall: `pnpm install --offline` failed on unrelated registry metadata during M6g; the lockfile was hand-edited and a frozen install confirmed it.
- WebFetch truncates the Iceberg spec and the REST OpenAPI at 100k characters; read raw GitHub instead.
- `pgrep -f scripts/infra-validate.mjs` from a shell loop matches the loop itself; use a log marker.
- The package's `test-support/` was excluded from its tsconfig but not from `scripts/build.mjs`'s stale check, which broke `pnpm build`; the build script now skips `test-support/`.
- The mock Terraform provider cannot show bugs in computed-value handling; only a real apply does (see Smart Placement in [cloudflare-real-account-run1.md](cloudflare-real-account-run1.md)).
- Earlier belief (corrected): "the Workers wiring's 7-day snapshot expiry is when an erased subject's bytes leave" is wrong; the erasure `done` step expires snapshots (see [end-user-erasure.md](end-user-erasure.md)). The housekeeping expiry applies to ordinary retention only.

Sources: 2026-11-28 — M6 Cloudflare planning and owner decisions; 2026-11-28 — Integrated D1 contract proof; 2026-11-28 — M6 Cloudflare adapters (M6a, M6c, M6d, M6e) and the Workers archive research (M6j); 2026-11-28 — M4k3 and the native Workers archive (M6k1-M6l1); 2026-11-28 — M6l2, M6l3 and M6g: native erasure, the matrix, the Workers platform; 2026-11-28 — M6k5: the native archive on the Cloudflare Workers platform; 2026-11-28 — M6h: web UI, Cloudflare Access and CORS origins on Workers; 2026-11-28 — M6i: the Cloudflare emulated suite, real SDKs on Workers; M6 closed locally.
