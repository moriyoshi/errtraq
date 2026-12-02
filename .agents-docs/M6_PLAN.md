# M6 plan: Cloudflare Workers

Research date: 2026-11-28. This is a proposal, not an implemented platform or a change to
ARCHITECTURE.md. All Cloudflare numbers below are documented limits as consulted on that date,
not guarantees that an emulator reproduces them. No account was accessed. Links point to primary
Cloudflare or provider documentation; recheck them at implementation and before deployment.

## Owner decisions (2026-11-28)

1. **Archive: keep R2 Data Catalog in M6 through a native Workers committer.** Not deferred and
   not delegated to another runtime. Add archive slices (see "Archive slices" below) before M6i;
   M6 closes only with a working R2 Data Catalog `ArchiveStore` that passes `archiveStoreContract`
   and the M4 crash and erasure matrix locally. Any new library for Parquet or Iceberg needs
   approval with reasons first.
2. **Authorization: whole-resource bindings.** A Worker either has a binding or not; a grant the
   model cannot enforce (read-only, prefix-scoped) is rejected or made visible, never simulated.
   Split Workers or resources where isolation matters. The N15 type changes and the value-secret
   model are approved for M6a; UI hosting stays the platform-owned `ui` setting.
3. **D1: proof first.** M6b proves every atomic store operation in D1 batches on Miniflare before
   M6c; a failed proof stops and returns to the owner with alternatives (for example Durable
   Objects).

### Archive decisions after M6j (2026-11-28)

The refined archive slices are in [M6J_WORKERS_ARCHIVE.md](./M6J_WORKERS_ARCHIVE.md) section 8.

4. **Dependencies:** `hyparquet-writer` 0.18.1 and `hyparquet` 1.33.2 (MIT) are approved as runtime
   dependencies of the Workers archive adapter, pinned exactly. Avro, Puffin and roaring are
   hand-written. `icebird` is not approved. On 2026-11-28 the owner also approved both for `packages/core`, for the
   Parquet-on-BlobStore `SubjectIndex` (M4k2), pinned exactly and checked to bundle for Workers.
5. **Closure:** M6 closes on the local proof (the Workers committer against Lakekeeper and
   winterbaume, read back by host DuckDB, plus the contract and matrices). The real-account probe
   M6k0 is prepared as a script and runbook for the owner and stays an open TODO; agents do not run it.
6. **Erasure order:** the M4 erasure slices (M4j erasure, M4k, M4l `expireSnapshots` and table
   maintenance) are finished on the DuckDB engine first, building the engine-agnostic erasure
   contract and crash and erasure matrix in `packages/testing`; M6l then runs the same matrix
   against the Workers archive.

### Real-account results (2026-12-01)

Item 5 above held until 2026-12-01: at the owner's request, the agent ran the M6k0 probe (run `cf02`) and runbook section 11
of `CLOUDFLARE_DEPLOY_RUNBOOK.md` (run 1, stack `cfv1`) on the owner's account. The full probe answers are in
[M6J_WORKERS_ARCHIVE.md](./M6J_WORKERS_ARCHIVE.md) section 1.5 and the run 1 results in the runbook's section 11. What
changed this plan's assumptions:

* The native committer works against R2 Data Catalog as designed: the `s3://<bucket>/...` location form (no location
  mapper), v3 tables, S3-written Parquet, Avro and Puffin files, enforced commit requirements, the `hardErase` rewrite and
  API snapshot expiry were all accepted.
* R2 refuses every `write.metadata.metrics.*` table property, so the R2 archive creates its table without them (5811d2a).
* A new catalog has compaction enabled by default; it runs once a maintenance credential is stored. errtraq keeps it off
  (owner's decision, 2026-12-01). The catalog's own snapshot expiry was not exercised.
* A commit takes about 4 to 5 s from Japan; 12 sequential appends saw no rate limit.
* Two defects only a real account showed: workerd's `fetch` rejects `redirect: "error"` (76caf41), and erasure by email
  or user id never matched archived rows kept `raw` under the HMAC reducer (1298aed). Both are fixed and the erasure was
  verified down to the bytes on R2.

Still open: catalog maintenance, the orphan grace on Workers and a day's cost (`TODO.md`, "Cloudflare run 1 follow-ups").

### Archive slices (original; superseded by M6J section 8)

| Slice | Scope | Dependencies |
| --- | --- | --- |
| M6j | Research and spike: a Workers-compatible Parquet writer and Iceberg v3 metadata (manifests, snapshots, deletion vectors) committed through the R2 Data Catalog REST API; what local catalog and storage stand in for it (Lakekeeper plus winterbaume as in M4, or an R2 emulation); the read path for federated queries without DuckDB; library candidates with size and Workers fit, not added. | M6a. |
| M6k | The committer and `ArchiveStore` for Workers: archival job steps, idempotent recovery, batch event-id lookup, federated read. | M6j, M6c, M6f. |
| M6l | Erasure on the Workers archive: deletion vectors, hard erase, snapshot expiry, raw byte scan proof; the M4 crash and erasure matrix. | M6k. |

## Decisions and blockers (as proposed by the plan)

The owner must resolve these before M6a implementation:

1. **Archive and milestone scope.** Recommend no archive selection in the initial Workers stack;
   reject it during validation. Amend the M6 milestone to explicitly defer R2 Data Catalog, or
   retain the existing milestone and add a separately scoped, proven archive implementation.
   Until one happens, the existing M6 cannot honestly be declared closed. A read-only catalog
   or a configured bucket is not an ArchiveStore. The recommendation does not override the
   canonical architecture.
2. **Infrastructure authorization.** Accept per-role whole-resource bindings as the enforceable
   Cloudflare boundary, and expose this limitation instead of claiming read-only binding grants.
   Separate resources or Workers where a stronger boundary is required. Approve the N15 type
   changes and value-secret model in M6a. Resolve UI hosting ownership using the existing
   platform-owned UI setting, rather than adding a new port for this milestone.
3. **D1 viability.** Authorize the M6b local transaction proof before committing to D1 as an
   implementation. If it cannot demonstrate every required atomic operation, stop and choose a
   different design; a dialect wrapper, a process-local lock, or a Durable Object lock around D1
   does not make a crash-spanning multi-call operation atomic.

Dependency approvals: no new package is required by this plan yet. Any added runtime or
development package, Miniflare upgrade, Wrangler installation, or archive engine requires owner
approval before adding it. Terraform provider 5.x is a provider dependency, not a pnpm package;
pin it and check the lockfile in the implementation slice under the repository's normal rules.

## Runtime and limits

Recommend separate deployed Workers by exposure and role: public ingest; API plus optional UI;
queue consumer; cron; and, if needed, a separately protected operator bootstrap Worker. This
permits different bindings and CPU budgets. A single routed Worker is cheaper to configure but
gives every handler the union of its bindings. `fetch` routes ingest and API; `queue` consumes the
original MessageBatch; `scheduled` dispatches the static cron table by schedule. Bootstrap runs
migrations and initial setup only through an authenticated operator path, never an open endpoint.
Direct record runs in the consumer. An optional record role must not imply that Cloudflare Queues
provides the ordering required for grouped mode. Use no Durable Objects unless a proven port
semantic requires one; neither background persistence nor D1 atomicity is obtained merely by
serializing requests through one. Owner decision: the topology and bootstrap protection are
implementation settings, subject to the binding boundary above.

The [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) page, updated
2026-11-25, documents paid-plan **128 MB memory**, **10,000 subrequests per invocation** by
default, **30 seconds default CPU**, configurable to **5 minutes**, and **six simultaneous
outgoing connections**. HTTP wall time is distinct from CPU; queue consumers have their own
15-minute wall-time ceiling. Subrequests can be configured higher, but D1 separately limits
queries per invocation to 1,000; do not equate the two budgets. Incoming body limits depend on
the domain plan, not the Workers paid plan: Free/Pro 100 MB, Business 200 MB, Enterprise 500 MB
or more. Check the linked current table and any configured lower limit for the operator's zone.
These are platform ceilings, not safe app limits: use the existing envelope and decompressed-size
limits, bounded streaming and backpressure; reject oversized inputs before memory exhaustion.
Exercise gzip/deflate/br expansion, oversized individual event rows, Sentry envelopes and artifact
uploads. Claim-check keeps queue messages small but does not remove HTTP or memory limits.
Record and cron work must use bounded pages and resumable checkpoints, with retries safe after
interruption; retain, bundle cleanup and any future archive work must not depend on one unbounded
invocation. Measure CPU, memory, subrequests and query counts under realistic workloads on an
actual account; Miniflare is not a limit or performance proof.

## Terraform and infrastructure model

Keep Terraform generated from stack config, with handwritten `infra/modules/cloudflare/*`, as on
AWS and Google. The [Cloudflare Terraform provider](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs)
lists 5.29.0 as latest when consulted; recommend `~> 5.29` plus a lockfile, not an unpinned major.
Provider [workers_script](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_script)
accepts module script content and D1, R2, queue and secret bindings. The CLI builds a single ESM
bundle into an ignored artifact and passes its path to generated Terraform; Terraform uploads it.
The provider's [static assets support](https://developers.cloudflare.com/changelog/post/2025-10-09-assets-terraform/)
uploads an asset directory alongside that script. No Wrangler deploy is required. Prove the exact
provider schema and asset-change detection with a mocked provider test and generated root; do not
claim local validation proves a real upload. Protect sensitive state: secret-text values can enter
Terraform state. Prefer an externally provisioned secret-store reference where supported; never
put secret values in generated committed files or test snapshots. Fail validation if the selected
secret mechanism cannot meet this requirement.

Use provider resources for [D1](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/d1_database),
[queue](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/queue),
[consumer and DLQ](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/queue_consumer),
[R2 bucket](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/r2_bucket),
[cron trigger](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_cron_trigger),
and [Worker custom domain](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_custom_domain).
Use separate D1, queue, R2 and worker-app modules with stable outputs, module contract tests,
output-shape fixtures, generated-root snapshots and `pnpm infra:validate`. Include dependencies
between bindings, script, consumer, cron and domain. A domain and Access application are operator
configuration; avoid making a publicly accessible bootstrap route as a convenience.

M6a addresses N15 and the documented Cloudflare fit gaps in `packages/core` stack types,
`packages/infra-gen` and tests: parameterize `FunctionSettings` and `DeploymentView` by
platform-owned settings; type required topic routes without unsafe casts; let the queue/platform
own validated trigger extras such as max batch wait; permit a validated literal physical queue
name as well as a module output reference; distinguish injected secret values from identifier
lookups and redact them. Model authorization at **binding presence** granularity and make an
unenforceable scoped permission visible/rejected instead of manufacturing a policy. Preserve AWS
and Cloud Run behavior with existing tests and compatibility fixtures. Do not move Terraform
resource construction into TypeScript.

## D1 active store and KV

[D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/) runs prepared statements
sequentially in a transaction and rolls the batch back on failure; it does not provide the existing
`store-sql` callback with an interactive transaction across awaited read/branch/write calls. The
current `store.ts` does exactly that for record operations, project keys and bundles. A Kysely D1
dialect alone is insufficient. M6b must prototype conditional SQL and/or triggers inside one
batch, including result mapping and concurrency, before M6c commits to an adapter. SQL may express
CAS as `UPDATE ... WHERE version = ?` with affected-row checking; ensure the associated side
effects also occur in the same atomic batch. For `recordEvent` and `recordEvents`, prove the
event-id deduplication gates issue counts, first-seen values, hourly buckets, facet counts and
distinct totals, new-issue caps and all other effects once, including duplicate and concurrent
deliveries, rollback and unknown-outcome retry. Although grouped queue delivery is unavailable,
the store must not falsely advertise `recordEvents`; either pass its full contract or explicitly
reject it through capabilities. Migrate atomically/versioned and idempotently via authenticated
bootstrap, not on every request; test an existing schema upgrade and partial failure.

[D1 limits](https://developers.cloudflare.com/d1/platform/limits/), updated 2026-11-20, specify
paid databases of **10 GB**, **2,000,000 bytes per string, BLOB or entire row**, **100,000 bytes
per SQL statement**, **100 bound parameters**, **1,000 query calls per Worker invocation**,
**30 seconds per query**, and **50 MB result size**. Each batch statement still has its own
statement and parameter limits; a batch counts as one query call. Use conservative bounds on
the *whole serialized row*, not just raw event payload, and the core BlobStore overflow mechanism;
if metadata alone is too large, reject it. Chunk parameter lists and bound cleanup pages. Keep
statistics/facet indexes and test query plans, exact ranking and retention; reject an unservable
query through capabilities rather than scanning. Test `activeStoreContract`, stats/facets,
overflow, concurrent deduplication and CAS against Miniflare D1, as well as migration and query
plans. D1 emulator behavior is not proof of production contention or quotas.

The [KV write documentation](https://developers.cloudflare.com/kv/api/write-key-value-pairs/)
states eventual consistency, last-write-wins concurrent puts and **one write per key per second**.
Workers KV cannot implement the port's atomic increment or reliable immediately visible
suppression/DSN values. Recommend a D1-backed KV adapter instead: a single conditional SQL
operation must implement `increment` atomically, return a safe integer, reject invalid/overflowing
counters, and apply TTL only on creation. `get`, `put`, and `delete` must respect logical expiry
even when physical cleanup lags; concurrent operations and expiry boundaries require contract
tests. Rate limiting, DSN key cache and erasure suppression all use the same semantics. A Durable
Object with transactional storage is an alternative if D1 cannot prove them, but adds a managed
per-key serialization system; Workers KV as an approximate rate limiter is not acceptable.
Test the KV contract and expiration/race/error cases against Miniflare D1. Owner decision only if
the D1 proof fails or a different consistency/performance tradeoff is requested.

## Queues and R2

Cloudflare Queues provides [at-least-once delivery](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
and [does not guarantee ordering](https://developers.cloudflare.com/queues/reference/how-queues-works/).
Expose push delivery, delay and DLQ, with `grouping: none`; validate and reject grouped recording
at stack resolution, rather than emulate FIFO with concurrency one. Serialize a bounded envelope
containing topic and message; validate the entire send batch before publishing, account for the
actual encoded bytes and provider metadata, and propagate partial send errors. Use methods on the
original messages/batch for ack and retry, preserving per-delivery delay, handling missing results
and exceptions without acknowledging failures. Never reconstruct an acknowledgement token. A DLQ
must be configured and visible to the operator; retries and idempotence still matter.

The [Queues limits](https://developers.cloudflare.com/queues/platform/limits/), updated
2026-10-30, specify **128 KB per message** (decimal KB, including about 100 bytes of internal
metadata), **100 messages per consumer batch**, **100 messages or 256 KB per sendBatch**,
**100 retries**, **60 seconds maximum batch wait**, **24 hours maximum send/retry delay**, and
**15 minutes consumer wall time**. The [batch documentation](https://developers.cloudflare.com/queues/configuration/batching-retries/)
sets defaults of 10 messages and 5 seconds, with timeout 0..60; start there and expose validated
overrides, concurrency, retry count and DLQ. Verify what happens at the retry limit, including
poison messages, retention and redelivery; do not equate `maxRetries` with total deliveries.
Tests must include partial failure, delay, retry exhaustion, redelivery and original batch methods.

Prefer `blob-r2-binding`: no S3 credentials or network signing; scope each Worker's R2 binding to
the needed bucket and enforce project prefix checks in the adapter. `blob-s3` against the R2 S3
endpoint is an alternative for external interoperability or presigned URLs, but requires S3 API
credentials and must separately pass the blob contract. Preserve the port's 1,024 UTF-8-byte key
limit, invalid segments, ascending UTF-8 listing, pagination, range, metadata and missing-key
semantics, not merely R2's broader rules. The [Workers R2 API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
offers conditional `put`, ranged `get`, multipart and paginated listing; test empty results and
conditional failures. Multipart minimum part sizes and completion rules come from the
[R2 limits](https://developers.cloudflare.com/r2/platform/limits/) and must be checked for the
chosen upload path. Conditional completion is particularly important for create-only multipart:
[R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/).
The present BlobStore `put` is unconditional; do not claim that it supplies a create-only port.
Make presign optional or select the S3 adapter when needed. Configure lifecycle for incomplete
multipart uploads and test cleanup; lifecycle retention must not delete live artifacts or bypass
the archive erasure protocol. Pass the complete blob contract locally, plus streaming, large
objects and multipart edge cases.

## Archive, UI and authentication

[R2 Data Catalog](https://developers.cloudflare.com/r2-data-catalog/) exposes an Iceberg REST
catalog. Its [authentication documentation](https://developers.cloudflare.com/r2-data-catalog/manage-catalogs/)
distinguishes read-only from read-write catalog operations and vends storage credentials. Thus a
Worker can make authenticated catalog HTTP calls, but this is not a complete Iceberg writer or
query engine. The existing DuckDB Node engine is not a Workers in-process engine. The prior
[M4 research](M4_ICEBERG_SPIKE_RESEARCH.md) leaves Workers write support, v3 deletion vectors,
erasure and cross-engine behavior unverified. R2 SQL read queries alone do not provide append,
idempotent recovery, row deletes and physical erasure. Options: defer archive and reject it; use a
separately deployed DuckDB-capable runtime with its security, availability and account dependencies;
or spike a Workers-compatible native Iceberg committer and query/erasure implementation. Recommend
the first for the Workers platform, conditional on the owner changing milestone scope. If the owner
keeps archive in M6, add archive contract, crash matrix, real catalog interoperability and erasure
proof slices before closure; no unverified library is preapproved. This remains a blocker, not a
silent downgrade.

Use [Workers static assets](https://developers.cloudflare.com/workers/static-assets/) on the API
Worker. By default matching assets may bypass Worker code: explicitly configure Worker-first paths
for `/api`, auth and health, and ensure the SPA fallback never shadows those routes or handles
non-GET/HEAD. Test asset caching, precompressed content and same-origin API. Cloudflare Access
protection is an operator-configured proxy preset; verify the signed
`Cf-Access-Jwt-Assertion` against configured issuer, audience, time and rotating JWKS, not a
client-supplied identity header. [Access documentation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
shows RS256 keys and rotation; test forged headers, wrong audience and key rotation. Its
`ctx.access` option has static-asset/service-binding caveats, so keep the portable verifier unless
those are explicitly addressed. [Workers WebCrypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)
supports RS256, ES256, PS256 and Ed25519; the existing verifier supports the first three but not
EdDSA. Recommend deferring EdDSA unless an actual configured issuer requires it; fail closed for
unsupported algorithms. Test existing dev issuer locally with a non-production secret and never
enable it by default in a deployed stack. No new JWT package is presumed necessary.

## Local and operator verification

Root `package.json` pins `miniflare` **4.20260730.0**; the [npm package page](https://www.npmjs.com/package/miniflare)
also displayed that version as latest when consulted, although the version feed contains prereleases.
Start with the pinned package and existing `scripts/workers-smoke.mjs` workerd/bundle pattern;
prove required D1, R2 and Queues simulation APIs before upgrading. Wrangler is not needed for
Terraform uploads or programmatic Miniflare; add it only if a specifically demonstrated test or
build gap requires it, with owner approval. Do not install anything in this planning slice.

Create opt-in `pnpm test:cloudflare-emulated` and a local E2E harness using loopback, fake
credentials and isolated temporary storage. Run the real Sentry Node and Python SDKs through
ingest to D1, query through API, verify grouping, duplicate event IDs, overflow, retries and UI
auth. Test queue delivery by driving actual Miniflare queue facilities where supported; document
emulator gaps and separately exercise original batch methods. Local service absence must produce
an explicit skip, while a present broken service must fail. `pnpm test` remains offline and
daemon-free. Run `pnpm test:workers-smoke` to retain the existing Workers compatibility check.
No local test establishes Cloudflare's real ordering, authorization, quota or distributed consistency.

A later operator, using an explicitly authorized disposable account and budget, must apply the
generated Terraform, migrate/bootstrap securely, run SDK ingest/query/duplicate/retry and DLQ,
exercise R2 range/multipart/lifecycle, D1 concurrency, retention and cron, domain/UI/Access key
rotation and denial, and measure CPU, memory, quotas and limits. Verify no unauthenticated
bootstrap, binding isolation and secrets in state. Capture provider/resource versions, results and
cleanup of disposable resources; verify no data-bearing production resources are destroyed. If
archive remains in M6, additionally prove actual catalog commit/recovery, query, deletes and
physical erasure. This is an operator follow-up, not run by this plan.

## Ordered implementation slices

Every slice runs `pnpm typecheck`, `pnpm lint`, `pnpm test`; infra slices additionally run
`pnpm infra:validate`. Focused contracts below supplement those gates. Commands named as new
scripts are deliverables of their slice, not existing scripts. Each slice must end with a clean
gate, no unsupported advertised capabilities and updated canonical docs when approved.

| Slice | Scope, files and packages | Contracts and extra gates | Dependencies |
| --- | --- | --- | --- |
| M6a | Owner decisions; N15/Cloudflare fit in `packages/core`, `packages/infra-gen`, `packages/testing`, infra model docs; compatibility tests for both existing platforms. | Core and infra-gen focused tests, negative authorization/queue/secret/type fixtures; `pnpm infra:validate`. | Owner decisions 1-3. |
| M6b | Local D1 transaction feasibility spike and tests in `packages/adapters/store-sql`, `packages/testing`, scripts; no advertised D1 store. | Miniflare atomicity, duplicate races, CAS, stats, rollback and unknown outcome tests; `pnpm test:workers-smoke`. | M6a. A failed proof blocks M6c. |
| M6c | D1 store implementation, migrations, overflow and indexed statistics/facets; `store-sql`, stack descriptors, `infra/modules/cloudflare/d1`. | Full active-store contract, query plans, migration, concurrent tests and Workers bundle; `pnpm infra:validate`. | M6b successful. |
| M6d | Atomic D1 KV in `packages/adapters/kv-d1`, stack descriptors and D1 module bindings. | KV contract, invalid/safe integer, TTL, concurrent increment/get/put/delete and cleanup; `pnpm infra:validate`. | M6a, M6b. |
| M6e | `packages/adapters/queue-cf`, queue and consumer modules, capability validation and original-batch bridge. | Queue contract, partial ack/retry, DLQ, delay and grouped-mode rejection; `pnpm infra:validate`. | M6a. |
| M6f | `packages/adapters/blob-r2-binding`, R2 module and prefix authorization. | Blob contract, pagination/order/range/streaming and multipart; `pnpm infra:validate`. | M6a. |
| M6g | `packages/platforms/cloudflare`, CLI bundling, `infra/modules/cloudflare/worker-app`, generated stack, cron and secure operator bootstrap. | Workers role/trigger/auth tests, generated snapshots and mock-provider contracts; `pnpm test:workers-smoke`, `pnpm infra:validate`. | M6c-f. |
| M6h | UI assets, Access preset integration, dev issuer, API routing and Terraform assets in the platform, HTTP and CLI tests. | UI GET/HEAD, auth failures, JWT rotation, local sign-in and asset cache tests; `pnpm infra:validate`. | M6g. |
| M6i | Opt-in Miniflare contract and SDK end-to-end runner; document fidelity gaps and operator runbook. | `pnpm test:cloudflare-emulated`, `pnpm test:workers-smoke`, all adapter contracts, `pnpm infra:validate`. | M6c-h. |

M6b may show M6c needs multiple implementation sessions; subdivide by bounded atomic store
operation while keeping each intermediate stack incapable of selecting an incomplete adapter.
If the archive decision retains the current milestone, add archive research and implementation
slices before M6i and run `archiveStoreContract` plus the M4 crash/erasure matrix; this table is
not sufficient for closure without that work.

## Definition of done and architecture amendments

For the recommended revised scope: all selected adapters pass their port contracts against
Miniflare; SDK E2E passes locally; generated Terraform and every module validate and pass contract
tests; default offline gates pass; unsupported archive and grouped recording are rejected; the
operator follow-up is documented. Actual deployment and real-account verification remain open.
For the **current** M6 wording, add a working R2 Data Catalog ArchiveStore with the archive
contract and recovery/erasure proof before marking M6 complete.

Proposed owner-reviewed ARCHITECTURE.md corrections, to make only in implementation after
approval:

1. State whether R2 Data Catalog is deferred from M6; otherwise retain it as a closure requirement.
2. Distinguish planned from implemented platform/adapter directory listings; document binding
   authorization, literal queue names, value secrets, per-platform extras and Terraform assets.
3. Give the D1 whole-row 2,000,000-byte limit and describe conservative core overflow; do not
   suggest that a dialect automatically supplies interactive transactions.
4. Name `blob-r2-binding` as planned until its contract passes; document optional presigning,
   ordering/pagination and whole-binding access.
5. Explicitly state Cloudflare Queues has no per-key ordering and cannot select grouped mode.
6. Update the archive engine wording only after the archive decision and a verified write/erase
   path; note that a REST catalog and read-only SQL are not an ArchiveStore.
7. Record platform-hosted static assets, Access verification and the current EdDSA limitation;
   keep unsupported JWT algorithms fail-closed.
8. Refresh milestone status where the table still labels already implemented Cloud Run,
   Firestore, Pub/Sub, GCS or UI as future, independently of M6 implementation.
