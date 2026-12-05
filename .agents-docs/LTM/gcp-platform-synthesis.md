# GCP platform synthesis: adapters, Cloud Run, Firestore, Terraform, archive

## Summary

Errtraq's GCP stack is the shared packages `gcp-auth` and `firestore-rest`, the adapters `blob-gcs`, `queue-pubsub`, `store-firestore`, `kv-firestore` and the Cloud SQL IAM mode of `store-sql`, the `cloud-run` platform, the `infra/modules/google/*` Terraform modules and, since D9, a Lakekeeper-on-Cloud-Run archive with a Firestore catalog. This document merges the design facts, the emulator coverage and its limits, the Firestore transaction and contention lessons, and the pitfalls, so an agent can orient before touching GCP code. Real-account measurements are not restated here; see [gcp-real-runs-g8.md](./gcp-real-runs-g8.md). Architecture is in [../../ARCHITECTURE.md](../../ARCHITECTURE.md); plans are [../GCP_PLAN.md](../GCP_PLAN.md) and [../GCP_EMULATOR_GAPS.md](../GCP_EMULATOR_GAPS.md).

## Included Documents

| Document | Focus |
|----------|-------|
| [gcp-adapters-and-terraform.md](./gcp-adapters-and-terraform.md) | gcp-auth, blob-gcs, queue-pubsub, Cloud SQL IAM, firestore-rest, Cloud Run platform, Google Terraform modules, emulator harness fixes |
| [gcp-firestore-lessons.md](./gcp-firestore-lessons.md) | store-firestore statistics and facets, transaction-size guards, UI status-write race, FS-load probe plan |
| [gcp-archive-lakekeeper-firestore.md](./gcp-archive-lakekeeper-firestore.md) | D9 decision, lakekeeper-firestore module, Cloud Run `archive` role, unrun BigLake probe |

## Stable Knowledge

Layout and conventions
- Provider family and module directory is `google` (not `gcp`): core requires the module's provider source to end in `/<module.provider>`. Provider pin (D11) is `hashicorp/google` `>= 8.0.0, < 9.0` (`MIN_GOOGLE` in infra-gen); modules and roots validate at 8.0.0 and 8.12.0.
- Adapters cannot depend on each other, so shared code is in non-adapter packages: `packages/gcp-auth` (fetch plus WebCrypto, in the `scripts/layering.mjs` allow-list) and `packages/firestore-rest` (REST client plus in-process `FakeFirestore`).
- `location` has no default anywhere (D7); GCP_PLAN section 6 once recommended a default and must not.
- Each function has its own service account and its own Cloud SQL IAM user, so a shared `serviceAccountEmail` is rejected in config. `pushAuth: "none"` cannot reach a deployment (schema rejects non-loopback endpoints; runtime refuses when `K_SERVICE` or `K_REVISION` is set).

gcp-auth
- `TokenSource` gives `getAccessToken(scopes)` and `getIdToken(audience)` over the metadata server, a service account JSON key, `static`, or `none` (emulators only). One `TokenCache` (60 s skew, single-flight, failures not cached). Errors never carry key material.
- `BlobSigner` has a local form (GCS V4 RSA-SHA256, no network) and `IamSigner` (IAM Credentials `signBlob`). `verifyGoogleIdToken` accepts RS256 only and checks `kid`, `iss`, `aud`, `exp`, `nbf`, `iat`, subject and optionally verified email.

Adapters
- blob-gcs: bytes `put` is a simple unconditional upload; streams go through 8 MiB resumable chunks; `get` verifies length and crc32c; `head` is a metadata GET; `delete` treats 404 as success; presign is V4 and only exists when a signer exists. Allowed purposes are `envelopes/`, `payloads/`, `artifacts/`, `archive-overflow/` (no `staging`). No `ifGenerationMatch`: a create-only API needs a port change first.
- queue-pubsub: fetch-only producer plus push source. `pushAuth` is `verifier` (default), `platform` or `none`; only `verifier` uses the injected verifier. Status codes: 204 ack, 503 retry, 500 handler threw, 400 malformed or unknown (nacked so the DLQ keeps it), 401 unauthenticated, 405 non-POST. `groupKey` is sent as `orderingKey`; per-message delay is rejected. `deliveryAttempt` exists only with a dead-letter policy, so queues that count attempts must keep `dlq` on. `maxBytes` is about 7.49 MB after base64 inflation.
- Cloud SQL IAM (`store-sql`, mode `cloudsql-iam`): the IAM user is the service account email without `.gserviceaccount.com`; the password is an OAuth access token via the pool password callback. IAM users are created through `google_sql_user` (in `cloud-run-app`), never `create role`. Grants: the bootstrap function's own user owns tables; the admin gives other users `connect` and schema `usage`; the migrating user grants table access and default privileges (`ERRTRAQ_POSTGRES_GRANT_USERS`). Details in the source.
- firestore-rest, store-firestore, kv-firestore: the hand-written REST client sits behind a small `FirestoreClient` interface (gRPC is a local swap, D4). `indexes.ts` is the single declaration for Terraform (`terraformIndexes()`), the fake and the coverage test; the fake's `isServed` enforces declared composite indexes so offline runs prove index coverage. Natural keys are domain-separated SHA-256 hex; entity bodies are an unindexed JSON string `data` plus indexed fields; event payload is a gzip bytes field. Per-issue bucket, facet-value and per-key-total documents are written inside the event transaction, so distinct totals are exact even for grouped retries.

Cloud Run platform (`packages/platforms/cloud-run`)
- Core stayed AWS-identical: `id === "aws-lambda"` tests became manifest fields (`groupedRecordQueues`, `minQueueDlqAttempts`, `deliversConfigBindings`, `deliversIngestRateLimit`, `supportsArchive`). Queue capability `maxVisibilityTimeoutSec` is 600 for Pub/Sub, so a consumer timeout is at most 100 s.
- The platform module creates the subscription under the name carried by `ERRTRAQ_QUEUE_SOURCE_<PHYSICAL>` (the pubsub module only reserves it), avoiding a module cycle. OIDC audience is a configured string (`oidcAudience`); push and Scheduler service accounts are fixed by account id so emails are known at plan time. The handler verifies signature, audience and email itself and fails closed; Cloud Run IAM stays the first gate.
- Log level is the platform setting `logLevel`, delivered as `ERRTRAQ_LOG_LEVEL`. Image and bundle target Node 26; the standalone image stays on Node 22. Operator side: authorized-user ADC cannot mint ID tokens for a service, so `bootstrap --remote` needs a service account key or `ERRTRAQ_GCP_ID_TOKEN`; `--service-url` takes the `bootstrap_url` output.
- Secret Manager bootstrap vault: the canonical value is always version 1 (add a candidate only when version 1 is missing, then read version 1 back).

Google Terraform modules (`infra/modules/google/*`)
- Modules: `cloud-run-app`, `pubsub`, `gcs`, `firestore`, `cloudsql-iam-access`, `artifact-registry`, and `lakekeeper-firestore`; shipped by `packages/terraform-modules`. Contract in `infra/modules/google/README.md`.
- IAM is custom-role based: Firestore has one database per purpose and three custom roles (read, write, delete) conditioned on the database name, so store roles cannot touch the KV database. `googleRoleContract` rejects primitive, admin, `serviceAccountUser`, editor-style roles, wildcard permissions and `allUsers` except on the public `run.invoker` of HTTP ingest and API. `operatorMembers` refuses `allUsers` and `allAuthenticatedUsers`; the bootstrap service is invocable by nobody until `operator_members` is set.
- `for_each` over IAM bindings needs plan-time knowledge, so binding documents hold only configured attributes, never computed ones. `scripts/infra-gcp-roots.mjs` enforces this by running a `plan` run before the `apply` run in `terraform test`.
- Stack names are at most 20 characters (service account ids): `gcp-fs-bootstrap` and `gcp-fs-per-topic` for `gcp-firestore-bootstrap.ts` and `gcp-firestore-per-topic.ts`.
- No log-based alert placeholders yet (AWS parity gap).

Archive (D9)
- Lakekeeper on Cloud Run with a Firestore catalog (`lakekeeper-firestore`, owner's repo) and a GCS warehouse, using Errtraq's native Iceberg engine. The BigLake probe (`scripts/gcp-archive-probe/`) was prepared but never run and must not be run to answer D9. The module refuses `:latest`, uses a bucket without versioning or soft delete (so an erasure removes the only copy), gates the catalog with `run.invoker` (public members rejected), and uses a separate `<name>-catalog` Firestore database. `archive-iceberg` gained `gsLocationMapper`, `google-id-token` catalog auth and the `archive-iceberg/gcp` export. Design background: [iceberg-archive-and-erasure.md](./iceberg-archive-and-erasure.md), [../M7_PLAN.md](../M7_PLAN.md).
- Lakekeeper 0.15 answers a duplicate warehouse with 400 `CreateWarehouseStorageProfileOverlap` (not 409); `ensureWarehouse` accepts it only for the same warehouse name. A missing warehouse on the config call is 404, read by the api role as an empty archive.

Firestore transactions, limits and contention
- `recordEvent` and grouped `recordEvents` share one routine (batchGet, create events with `exists=false`, write issue and pointer); CAS and uniqueness use transactions. KV `increment` uses a mask-only write with an `increment` transform.
- The REST client measures the encoded commit JSON including the transaction token; the store rejects at 9 MiB before sending, and the issue document is checked too. The 500-write commit limit no longer exists (removed 2023) but the 10 MiB request limit and 500 transforms per document do; the adapter keeps a conservative 500-write planning budget (largest group: 99 writes). A pessimistic 99-document group estimates 670 changed index entries and 435,117 bytes; whether 9 MiB is sufficient is unproven without a real probe.
- A group that cannot fit, and all later records of that group, retry until the DLQ (not ack), per ARCHITECTURE.md. Grouped oversize is the same typed rejection in Firestore and DynamoDB; the handler admits before splitting and bounds decoded prefixes to 3 MiB. Byte-aware grouping stays open. Detail: [../FIRESTORE_TX_SIZE.md](../FIRESTORE_TX_SIZE.md).
- Contention: concurrent read-then-write transactions on one issue document deadlock on lock upgrade (real Firestore and the emulator lock pessimistically). `recordGroup` therefore queues in-process writers per `(client, projectId, issueId)`; across Cloud Run instances transactions arbitrate, and grouped record mode routes one issue to one subscriber through Pub/Sub ordering keys. The fake is optimistic, so its contention tests need an attempt budget of 400.
- Client timeouts are never retried (the timer covers the body read); transaction bodies retry on `ABORTED` only.

Emulator coverage and limits
- Opt-in suites (all need containers, none run in `pnpm test`): `pnpm test:gcs-emulated` (fake-gcs-server 1.56.1), `test:pubsub-emulated` (Cloud SDK emulators image), `test:firestore-emulated` (store plus KV), `test:cloudsql-emulated`, and the aggregate `test:gcp-emulated` (contract tests plus an end to end of 5 events into 3 issues, and a Playwright UI subset).
- Limits to remember: fake-gcs-server returns the same bare 404 for a missing bucket and object, finalizes on a status query (so chunk recovery is tested only against the fetch fake), ignores `ifGenerationMatch` on DELETE. The Pub/Sub emulator sends no OIDC, `orderingKey` or `deliveryAttempt`, so the end to end uses direct recording and the harness counts attempts itself. The Firestore emulator accepts only bearer `owner`, does not enforce indexes or TTL, and accepts an 11 MB commit and 20,001 fields, so it is no oracle for real limits. Cloud SQL runs with password auth over a socket in a container, standing in for IAM.

## Operational Guidance

- Start from [../../ARCHITECTURE.md](../../ARCHITECTURE.md) and `infra/modules/google/README.md`; put shared GCP code in `gcp-auth` or `firestore-rest`, never in an adapter.
- A new Firestore query needs its composite index declared in `indexes.ts`; run the fake-based contract suite first (it fails when an index is missing), then the emulator suite.
- Any new Terraform binding must be keyed on configured attributes only; run `pnpm infra:validate`, and for IAM or condition changes `INFRA_MUTATE_PROVIDER=google pnpm infra:mutate` (about an hour; run it, do not skip it; add mutations where the first run missed one, as it did for cron-to-ingest and audience).
- New package export: add the `tsconfig.tests.json` path or `pnpm lint` check-exports fails while tests pass.
- Do not use emulator acceptance as evidence for real limits (commit size, indexes, OIDC, ordering, delivery attempts). Use [gcp-real-runs-g8.md](./gcp-real-runs-g8.md) and the opt-in real-cloud lane; any real-account run is explicit-only and bounded (FS-load plan: [../FS_LOAD_PLAN.md](../FS_LOAD_PLAN.md)).
- Set Cloud Run log level through `logLevel`, never `gcloud run services update`. Load probes need `info` or `debug`.
- UI status writes: wait for the PUT response before reloading in tests; the optimistic label proves nothing. Keepalive budget is 64 KiB and streams are rejected.
- Worktree or concurrent-session work: never write `TODO.md` with a script that reads and opens it for writing in one expression.

## Files

- Shared and adapters: `packages/gcp-auth`, `packages/firestore-rest`, `packages/adapters/{blob-gcs,queue-pubsub,store-firestore,kv-firestore}`, `packages/adapters/store-sql/src/postgres-cloudsql.ts`, `packages/adapters/archive-iceberg/` (`gsLocationMapper`, `gcp` export).
- Platform: `packages/platforms/cloud-run/src/stack.ts` (`FUNCTION_DEFAULTS`, `MAX_STACK_NAME_LENGTH`, `CLOUD_RUN_NODE_IMAGE`, `archiveRoleSettings`), `stacks/gcp.test.ts`, `packages/core/src/stack-model.ts`.
- Terraform: `infra/modules/google/*` (including `lakekeeper-firestore`), `packages/terraform-modules`, `scripts/infra-gcp-roots.mjs`, `scripts/infra-mutations.json`, example stacks `gcp-firestore-bootstrap.ts` and `gcp-firestore-per-topic.ts`.
- Harnesses: `scripts/gcs-emulated/run.mjs`, `scripts/test-postgres-cloudsql.mjs`, `scripts/gcp-verify/` (FS-load probe), `scripts/gcp-archive-probe/` (never run).
- Related docs: [../FIRESTORE_TX_SIZE.md](../FIRESTORE_TX_SIZE.md), [../FS_LOAD_PLAN.md](../FS_LOAD_PLAN.md), [../M7G1_GCP_ARCHIVE_PROBE_RUNBOOK.md](../M7G1_GCP_ARCHIVE_PROBE_RUNBOOK.md).

## Tests

```
pnpm typecheck && pnpm lint && pnpm test      # default gate, no daemons
pnpm infra:validate                           # all modules at both provider versions, Google roots
INFRA_MUTATE_PROVIDER=google pnpm infra:mutate  # Google mutations (143 at G7, plus lkfs-* 24 module and 22 role), ~1 h
pnpm test:gcs-emulated
pnpm test:pubsub-emulated
pnpm test:firestore-emulated
pnpm test:cloudsql-emulated
pnpm test:gcp-emulated                        # aggregate; builds first (needs packages/cli/dist)
```

- The archive default gate adds 38 offline probe tests and the module and role contract tests. Lakekeeper plus winterbaume matrices (112 tests) ran locally; `test:gcp-emulated` had not run for the archive lane (images not installed), and real-account GCP archive behaviour is unmeasured.
- Regression tests worth knowing: no Firestore request URL carries a query string (transactional reads use `documents:batchGet`); REC-bytes and size-guard tests live with the adapters and handler; the UI status-reload case passed 50 consecutive runs after the fix.

## Pitfalls

- Firestore emulator hang: a `bytes` URL query parameter (transactional `documents.get`) is never answered. Use `documents:batchGet` with the transaction in the POST body.
- Treating a client timeout as `DEADLINE_EXCEEDED` and retrying turned 60 s into 4 minutes; do not retry client timeouts.
- A document id may contain `:`: parse the URL action suffix only for POST and percent-encode each id segment.
- `new Response("", { status: 204 })` throws in undici; use a null body. A Cloud Run handler must answer 503, not crash, on init failure.
- `google_project_service_identity` is not in the GA provider; the Pub/Sub service agent must exist before dead-letter grants (`gcloud beta services identity create --service=pubsub.googleapis.com`). Terraform `replace()` treats a `/.../` search string as a regex. Mock provider gives every service account the same email, so module tests override distinct emails.
- `cloudsqlsuperuser` is not a superuser and cannot grant on tables owned by another role; do not grant to `cloudsqliamuser` (opens the database to every IAM user).
- Node cannot import example stacks as is; `infra-gcp-roots.mjs` loads a copy with `.ts` specifiers. `scripts/build.mjs` must ignore `*.testing.ts`.
- A merged lockfile needs a networked `pnpm install --frozen-lockfile`; `--offline` fails the supply-chain check. Under Colima the host port forward can die under load (put concurrency capped at 25); do not tunnel around a dead Docker socket. `infra:mutate` once leaked provider processes; each Terraform call now runs in its own process group.
- Spreading platform defaults (`ARCHIVE_ROLE_DEFAULTS`) into the Cloud Run manifest pulls the platform manifest into the ingest bundle; `archiveRoleSettings` uses literals pinned by a test.
- The archive service's 100 s timeout is forced by Pub/Sub's 600 s ack cap and still needs a real-project measurement.
- Superseded beliefs to avoid: descriptor provider `gcp` with a family map; a host-injected `verifyPush` overriding `pushAuth: "none"` or `"platform"`; the UI reload failure as an intermittent Firestore bug; waiting on the BigLake probe.
- FS-load results are delayed and truncated in Cloud Logging, record ids are not logged, and large ingest events do not reliably exercise REC-bytes splitting (payloads overflow to blob storage; push delivers one record at a time). Compare two images only after recording both digests and generated config.

Contradictions and stale statements between sources
- Archive on Cloud Run: [gcp-adapters-and-terraform.md](./gcp-adapters-and-terraform.md) says archive "is rejected on Cloud Run until the archive tier comes to GCP"; [gcp-archive-lakekeeper-firestore.md](./gcp-archive-lakekeeper-firestore.md) describes a shipped Cloud Run `archive` role (M7g2b) and `supportsArchive` use. The archive source is later; treat the adapters statement as stale and check `packages/platforms/cloud-run` for the current manifest.
- `FUNCTION_DEFAULTS` ingress `all` and the listed concurrency are labelled provisional in the adapters doc, which defers to G8c in [gcp-real-runs-g8.md](./gcp-real-runs-g8.md) for the later defaults; read the code, not the older numbers.
- Record delivery: the adapters doc says grouped record mode is the GCP default (ordering keys route an issue to one subscriber); the Firestore doc says Pub/Sub push "delivers one record at a time". Both can be true (grouping is per delivery of ordered messages versus a single push body); verify against the handler before relying on either.
- Index enforcement: the fake enforces declared indexes; the Firestore emulator does not (Firestore doc). Offline index coverage proof comes only from the fake.
