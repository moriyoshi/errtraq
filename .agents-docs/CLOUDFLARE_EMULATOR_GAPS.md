# Cloudflare emulator gaps (what Miniflare does not prove)

Scope: the opt-in Cloudflare suites (`pnpm test:cloudflare-emulated` and its parts `test:d1`, `test:cf-queue`, `test:r2`) run
the real adapters and the real built Worker bundles on Miniflare (workerd) with D1, Queues and R2 bindings, plus, for the
archive run, a local Lakekeeper standing in for R2 Data Catalog. They prove wiring, port semantics and the Sentry protocol
path. They do not prove anything that depends on Cloudflare's production service. Like `GCP_EMULATOR_GAPS.md` and
`WINTERBAUME_GAPS.md`, this file lists the differences so an unexplained real-account failure can be classed quickly. The
owner-run items are collected in `CLOUDFLARE_DEPLOY_RUNBOOK.md` section 11 (and `M6K0_PROBE_RUNBOOK.md` for the catalog).

What the emulated run covers, for orientation: every port contract on D1 (store, KV), Queues and R2; the proof that each atomic
SQL operation is one D1 batch; the five-role Workers stack built from a stack file (`e2e.test.mjs`); real `@sentry/node` and,
when `sentry-sdk` is installed, Python `sentry-sdk` clients sending through the ingest Worker and read back through the API
Worker (`sdk.test.mjs`); the UI routing rules (`ui.test.mjs`); and the native archive end to end (`archive.test.mjs`,
needs `ERRTRAQ_LAKEKEEPER_URL`).

## 1. D1 (M6b, M6c, M6d)

| Gap | Why it matters | Where it is checked |
| --- | --- | --- |
| Miniflare D1 is a local SQLite file served by a Node-side binding; Cloudflare's D1 is a replicated service. | Atomicity of one `batch()` is proven only on the emulator. Production D1 documents batches as transactions, but concurrency, retries on a primary change and read replication are not exercised. Read replication is left at the provider default. | Owner run: concurrent same-issue writes through the deployed stack (runbook 11.2). |
| No resource limits: statement size, rows per query, bound parameters per statement, database size, request duration. | The store's chunking is sized from documentation, not measured on D1. | Runbook 11.2. |
| No D1 pricing or rows-read accounting. | A scan the store believes it avoids would still show up only on the bill. The store rejects unsupported queries through `capabilities` instead of scanning. | Runbook 11.2 (the dashboard row counts). |
| Time travel, jurisdiction and `primary_location_hint` do not exist locally. | Placement is immutable in practice (the `d1` module README). | Choose at creation (runbook 1). |
| Migrations run through the bootstrap Worker (`/_errtraq/migrate`); the schema is created by `store.migrate()` and `kv.migrate()`, never by Terraform. | An interrupted first migration on a real D1 is not rehearsed; the migrations are guarded batches meant to be re-runnable. | Runbook 7 (re-run migrate). |

## 2. Queues (M6e)

| Gap | Why it matters |
| --- | --- |
| Miniflare's queue broker is in-process; delivery order, batching windows, retry timing and dead-lettering are emulated, not Cloudflare's. | `queue-cf` assumes at-least-once and no ordering, and it is idempotent on `eventId`; both hold by construction. Cloudflare's actual redelivery pattern, `retry_delay` handling and `max_retries` semantics (total deliveries `max_retries + 1`) were confirmed against Miniflare only. |
| Consumer concurrency (`max_concurrency`) is not modelled; the platform's defaults are untuned. | Under load Cloudflare scales consumers up; the D1 store sees more concurrent writers than the local runs. |
| Queue consumer and dead-letter queue creation order (consumer needs an existing script; the DLQ must exist first). | The `worker-app` module attaches consumers beside the script; Terraform ordering on a fresh account is unverified. |
| Message size and batch limits are documentation values. | Large envelopes go through R2 overflow, not the queue body; the limit is not hit locally. |
| Queue delivery on `workers.dev` versus custom domains, paused delivery and retention are not exercised. | None expected, but unproven. |

## 3. R2 (M6f)

| Gap | Why it matters |
| --- | --- |
| Multipart `uploadPart` runs out of memory in Miniflare's Node-side proxy; multipart tests run inside workerd, and large `toEqual` comparisons exhaust the vitest worker. | Large-object behavior in the tests is bounded by emulator limits, not R2's. |
| R2 `put` rejects streams of unknown length, so the adapter buffers 8 MiB parts. | Worker memory (128 MB) at the largest overflow payloads is not measured on real workerd isolates under load. |
| Lifecycle rules (`delete_objects_transition`, abort multipart) are Terraform-only; Miniflare does not expire objects. | Retention-by-lifecycle is proven by `terraform test` shape checks, never by an object disappearing. Erasure deletes bytes directly and never relies on lifecycle (R2 has no versioning). |
| Strong read-after-write and list consistency are assumed from documentation. | The blob contract passes locally because the emulator is strongly consistent. |
| No R2 jurisdiction, storage class or operation billing. | Class A and B operation counts of the archive paths are unmeasured. |

## 4. Workers runtime (M6g, M6h)

| Gap | Why it matters |
| --- | --- |
| Miniflare runs workerd locally with the account's limits absent: no CPU time limit (startup or per request), no wall-clock limit, no subrequest cap, no bundle size check beyond the test's own 10 MB gzip assertion. | Startup CPU of the roughly 1 MB bundles, `cpu_ms` and `DEFAULT_CRON_BUDGET_MS` are untuned. A bundle that parses in 50 ms locally may exceed the startup limit on the free plan. |
| workerd clocks freeze during synchronous CPU work, so locally measured timings are sampled from outside. | CPU measurements of the archive batch (about 40 ms per MiB) are Node-derived estimates. |
| Cron triggers are fired by calling `scheduled({ cron })` directly. | The `cloudflare_workers_cron_trigger` schedules and the mapping of expressions to jobs are tested; actual firing, overlap and missed runs are not. |
| Routes and custom domains do not exist: the tests call Workers by name through service bindings and a loopback bridge. | DNS, TLS, zone routing, `workers.dev` subdomain enabling, the rate-limit binding and WAF are real-account only. The ingest rate limit is `null` in the end-to-end run. |
| `ERRTRAQ_*` variables and bindings come from the harness, not from Terraform. | The `worker-app` module's binding list is validated by `terraform validate` and `terraform test` with the mock provider; the real provider's acceptance of `keep_bindings = ["secret_text"]`, `content_sha256` format and binding types is not. |
| The 128-binding and 5 KB-variable limits are checked at generation time from documentation. | Account-specific limits can differ. |
| Secrets: the test supplies secrets as plain bindings (`ERRTRAQ_BOOTSTRAP_TOKEN`, auth config). | The out-of-band `secret_text` flow and its persistence across applies are untested (runbook 11.1). |

## 5. Static assets, Access and CORS (M6h)

| Gap | Why it matters |
| --- | --- |
| Miniflare's asset service differs from production: with `run_worker_first` rules and single-page-application mode it answers every unmatched GET with `index.html` and a 200 (pinned by a test), which is why `not_found_handling` is `none` and the Worker serves the shell for navigations only. | Whether the production service applies the same `assets.config.headers` rules to the shell fetched through the `ASSETS` binding is unverified. |
| The provider has no input that detects a changed asset file; `ERRTRAQ_UI_ASSETS_SHA256` is the trigger. | Whether the provider re-reads the directory on every script update needs a real account. |
| Cloudflare Access is simulated: the tests mint Access-shaped JWTs against a stub certs endpoint. | Real `/cdn-cgi/access/certs` rotation, the `aud` tag, session lifetime (up to a month; `proxyAuth.maxLifetimeSec` must match, limit 30 days) and an Access application in front of the API hostname are real-account only. API-token clients behind an Access application need a bypass or a service token; no split is implemented. |
| CORS is checked as header logic. | Preflight behavior through Access (which can intercept `OPTIONS`) is unverified. |

## 6. The native archive and R2 Data Catalog (M6j, M6k, M6l)

The archive run uses a local Lakekeeper (v0.15.1) as the catalog and a Miniflare R2 bucket for the data files. It proves the
wiring and the contracts, not R2 Data Catalog itself. The authoritative list of unknowns is `M6J_WORKERS_ARCHIVE.md` section
1.5; the probe that answers them is `M6K0_PROBE_RUNBOOK.md` (owner-run, not yet run).

| Gap | Why it matters |
| --- | --- |
| The catalog URI form, warehouse name and location URI form of R2 Data Catalog (Basin Catalog) are derived defaults in the `r2-data-catalog` module (`catalog_uri`, `warehouse`, `locationBucket` and the `locations` mapper are the knobs). Lakekeeper uses `s3://` locations and static credentials. | A wrong guess fails at the first append. A `LocationMapper` may be needed. |
| Commit validation: whether R2's catalog checks `assert-ref-snapshot-id` and stale `requirements` (Lakekeeper does). | The stale-holder fencing of the archive relies on commit conflicts. If R2 does not check them, fencing needs another mechanism. |
| Iceberg v3, deletion vectors and Puffin support: Cloudflare documents none. The native committer writes v3 tables only. | Erasure by deletion vector and the rewrite in `replace` snapshots are proven on Lakekeeper and DuckDB, and on workerd for the native code, not on R2's catalog or its maintenance. |
| Catalog maintenance (compaction, snapshot expiry) is opt-in on R2 and removes no orphans. | Interaction between catalog-side compaction and the Errtraq erasure and sweep is untested; `snapshotExpiryDays`, the orphan grace (at least twice the invocation budget plus 10 minutes) and the lease timeout are tuned against the local clock. |
| Vended credentials and token scoping (write token on `archive`, read-only on `api`) are not exercised; Lakekeeper runs `allowall`. | `ERRTRAQ_ARCHIVE_CATALOG_TOKEN` handling is a runbook item (section 8). |
| Parquet and manifest bounds can hold PII prefixes; mitigated by disabling metrics for those columns. | A catalog-side planner that reads bounds is not modelled. |
| Real data volume: the native delete scan re-reads subject columns of every file up to the bound; `hardErase` has no per-call file cap; the sweep is bounded only by 1000 deletes; the warehouse binding on the API Worker is whole-bucket. | Large archives on Workers are unmeasured; the subject index or a ledger cursor is not wired into the scan. |
| DuckDB-named stray files are never deleted: native `sweepOrphans` and `expireSnapshots` delete only nonce-named files, because `BlobStore.list` carries no modification time and the age comes from the name. This matters only if both engines write one table, which no deployment does. An `expireSnapshots` crash between commit and deletes leaves nonce-named files that the next `expireSnapshots` or `sweepOrphans` removes past the orphan grace (crash cell in the native matrix, `matrix.ts`). | Storage leak risk, not correctness. |
| `test:workers-smoke` does not cover the native archive entry. | The archive bundle is built and run in the Miniflare archive run only. |

## 7. The real-SDK run itself

| Gap | Why it matters |
| --- | --- |
| The SDKs talk to a loopback Node bridge that forwards bytes to the ingest Worker (`fetch` through Miniflare), not to a DNS name over TLS. | Compression negotiation, HTTP/2 and proxies at the edge are not exercised. The bridge keeps `content-encoding` as sent. |
| The standalone-only parts of `scripts/e2e.mjs` are not repeated: restart persistence, dev key rotation, signal handling and bounded shutdown, shutdown burst drain, staged-envelope recovery. | They have no Workers analogue (no process, no local disk); crash recovery on Workers is the queue's redelivery plus the staged R2 envelope. |
| The Python half runs only where `sentry-sdk` is importable (`ERRTRAQ_PYTHON` selects an interpreter); otherwise it is skipped with a message. | Other SDKs (browser, Go, Java) are not run. The wire protocol is the same envelope endpoint. |
| One project per deployment (bootstrap is a single-project operation), so both SDKs share a project and are told apart by their messages. | Multi-project isolation on Workers is covered by the store contracts, not by the SDK run. |
| In one run a regression event built inline in the test body never reached the bridge, while the same event built by the helper that created the first events did (as `scripts/e2e.mjs` does). The cause was not investigated (suspected SDK-side deduplication). | The regression step reuses the helper; treat a missing SDK request as an SDK-side question before suspecting the Workers. |

## 8. What is therefore still owner-run

1. Apply the generated Terraform to a disposable account and run the verification list in `CLOUDFLARE_DEPLOY_RUNBOOK.md`
   section 11 (the M6g, M6h and M6k5 follow-ups).
2. Run the M6k0 probe (`M6K0_PROBE_RUNBOOK.md`) and record its answers in `JOURNAL.md`, `M6J_WORKERS_ARCHIVE.md` section
   1.5 and `M6_PLAN.md`.
