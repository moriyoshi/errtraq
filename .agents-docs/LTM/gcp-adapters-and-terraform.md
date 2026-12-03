# GCP adapters, Cloud Run platform and Google Terraform modules

## Summary

The GCP build-out (plan in [../GCP_PLAN.md](../GCP_PLAN.md), emulator gaps in [../GCP_EMULATOR_GAPS.md](../GCP_EMULATOR_GAPS.md)) added the shared packages `gcp-auth` and `firestore-rest`, the adapters `blob-gcs`, `queue-pubsub`, `store-firestore`, `kv-firestore` and the Cloud SQL IAM mode of `store-sql`, the `cloud-run` platform, the `infra/modules/google/*` Terraform modules and the example stacks. This document keeps the findings, decisions with reasons and pitfalls. The architecture is in [../../ARCHITECTURE.md](../../ARCHITECTURE.md). Real-account results are in [gcp-real-runs-g8.md](gcp-real-runs-g8.md) and Firestore specifics in [gcp-firestore-lessons.md](gcp-firestore-lessons.md).

## Key Facts

- Provider family and module directory is `google` (not `gcp`): core requires a module's provider source to end in `/<module.provider>`, so `infra/modules/google/*` validates against `hashicorp/google`. No mapping layer exists.
- Provider pin (D11): `hashicorp/google` `>= 8.0.0, < 9.0` (`MIN_GOOGLE` in infra-gen), checked against the 8.0 upgrade guide; modules and roots are validated at 8.0.0 (floor) and 8.12.0 (latest).
- Adapters may not depend on each other, so shared code lives in non-adapter packages: `packages/gcp-auth` (fetch plus WebCrypto, Workers-compatible, in the `scripts/layering.mjs` allow-list next to `aws-signing`) and `packages/firestore-rest` (REST client plus in-process `FakeFirestore`).
- `blob-gcs` has no `staging` purpose (M4 dropped staging); runtime allow-list is `envelopes/`, `payloads/`, `artifacts/`, `archive-overflow/`. `location` is required with no default (D7).
- Cloud Run image and bundle target are Node 26 (`node:26.13.1-bookworm-slim`, esbuild `node26`); the standalone image stays on Node 22.
- Every IAM user of Cloud SQL is one per service account, and every function has its own service account, so a shared `serviceAccountEmail` is rejected in config.
- `pushAuth: "none"` cannot reach a deployment: the schema rejects a non-loopback endpoint and the runtime refuses to run it when `K_SERVICE` or `K_REVISION` is set.
- Emulator suites (one command each, all green at merge): `pnpm test:gcs-emulated` 9, `pnpm test:pubsub-emulated` 15, `pnpm test:firestore-emulated` 46 (store 42 plus KV 4), `pnpm test:cloudsql-emulated`, and the aggregate `pnpm test:gcp-emulated` (70 contract tests plus an end to end of 5 events into 3 issues).

## Details

### gcp-auth

- `TokenSource.getAccessToken(scopes)` and `getIdToken(audience)` over: the metadata server (host overridable, `Metadata-Flavor` header, `identity?audience=...&format=full`), a service account JSON key (RS256 JWT bearer grant, also `target_audience` ID tokens), `static`, and `none` (empty access token means no Authorization header, emulators only).
- One `TokenCache`: per-scope-set keys, 60 s expiry skew, single-flight refresh, failures not cached. Error codes `unavailable`, `denied`, `bad_key`, `bad_response`; errors never carry key material or response bodies.
- `BlobSigner` exists twice: locally from the key source (GCS V4 is plain RSA-SHA256 over the string to sign, no network) and `IamSigner` via IAM Credentials `signBlob`.
- `verifyGoogleIdToken`: RS256 only (rejects `none` and HS256), `kid` against a `GoogleKeyStore` (JWKS cached by `max-age`, refetch for an unknown `kid` at most once per 60 s), `iss`, `aud` (string or array), `exp`, `nbf`, `iat`, a subject, optionally `email` plus `email_verified`.

### blob-gcs

- `put` of bytes is a simple media upload (unconditional overwrite). Streams buffer one 8 MiB chunk (multiple of 256 KiB): a stream ending inside the first chunk is sent as media, otherwise a resumable session with non-final `bytes a-b/*` chunks and a final range with the known total (`bytes */N` when the stream ends on a boundary). A failed chunk asks the session for its persisted offset and resends from the buffer. The session URI must share the endpoint origin (rewritten only when an endpoint override is set, since emulators advertise their own host); session requests carry no bearer token.
- `get` uses `alt=media` with `Accept-Encoding: identity`, verifies length and, for whole-object reads, `x-goog-hash` crc32c (mismatch raises `BlobCorruptError` at end of stream). `head` is a metadata GET (`fields=size,contentType`), not an HTTP HEAD, so the error body is available. `list` requests exactly the keys still wanted per page so GCS `nextPageToken` is the port's opaque cursor (scoped by prefix via `encodeCursor`). `delete` treats 404 as success.
- Retries (network, 408, 429, 5xx, five attempts, jitter, overall deadline) only on idempotent calls. Presign is V4 `GOOG4-RSA-SHA256`, path-style host, `UNSIGNED-PAYLOAD`, `host` the only signed header, scope `auto`, at most 7 days; present only when a signer exists (not for `static` and `none`).
- No `ifGenerationMatch`: `blobStoreContract` has no create-only case and the port `put` is unconditional overwrite. A create-only API needs a port change first (the emulator would support it: `ifGenerationMatch=0` gives 200 then 412).
- Config: `auth` is `metadata | service-account { keySecretId } | static { tokenEnv } | none` (`none` requires an `endpoint` override); the key is read through `SecretSource` on first use only. Bindings mirror blob-s3 (`ERRTRAQ_BLOB_BUCKET`, `ERRTRAQ_STAGING_BUCKET`, `ERRTRAQ_STAGING_PREFIX`).

### queue-pubsub

- Package `packages/adapters/queue-pubsub` (fetch only, `runtimes: ["node", "workers"]`): producer over `topics/{topic}:publish`, push source for the documented push envelope, module `google/pubsub`.
- Seams injected through `create` `dependencies`: `accessToken` (publish) and `verifyPush` (push verifier). `pushAuth`: `verifier` (default; construction fails for consumers without one), `platform` (Cloud Run `run.invoker` already authenticated), `none` (loopback emulators only). A verifier that throws nacks (503), a denied one returns 401. Only `verifier` uses the injected verifier.
- Status codes: 204 ack; 503 retry or missing result; 500 handler threw; 400 malformed body, unknown subscription or topic (nacked so the dead-letter topic keeps it); 401 unauthenticated; 405 non-POST. Pub/Sub acks only 102, 200, 201, 202, 204.
- Payload: base64 JSON `{key, body, groupKey?}`; attributes `errtraq-topic`, `errtraq-key`. `groupKey` is also sent as `orderingKey` (SHA-256 hashed above 1024 bytes; the 1024 limit is the plan's assumption, not on the quotas page).
- Limits (quotas page): data 10 MB, 100 attributes (key 256 B, value 1024 B), publish request 10 MB and 1,000 messages. REST base64 inflation (4/3) makes `maxBytes` about 7.49 MB (derived in `constants.ts`). The ack deadline bounds (10 to 600 s) were not on the fetched pages; config accepts 10 to 600.
- Publish retries: 408, 429, 5xx, network; five attempts; whole request retried. A failure stops the send so a later message of an ordering key never overtakes an earlier unpublished one; ordered publishes use the regional endpoint. Per-message delay is rejected (`delay: false`).
- `deliveryAttempt` exists only with a dead-letter policy; otherwise `attempt` is always 1. Queues depending on attempt counting must keep `dlq` on (`record` always does).
- Emulator (Cloud SDK `google-cloud-cli:594.0.1-emulators`, `gcloud beta emulators pubsub start`) gaps: no `orderingKey` and no `deliveryAttempt` in push bodies (even with a dead-letter policy), so the adapter treats `orderingKey` as an optional consistency check and the harness counts attempts itself; a dead-letter topic must exist before the subscription naming it; topic ids need at least 3 characters; OIDC is not exercised; the emulator pushes via `host.docker.internal` (`ERRTRAQ_PUBSUB_EMULATOR=127.0.0.1:<port>`, optional `ERRTRAQ_PUBSUB_PUSH_HOST`).

### Cloud SQL IAM mode of store-sql

- `postgres({ mode: "cloudsql-iam", instanceConnectionName, region, database, serviceAccountEmail?, connection?, adminSecret? })`; seams `cloudSqlTransport` and the `accessToken` function in `postgres-cloudsql.ts`. Tokens arrive through the pool password callback.
- Documented facts (Cloud SQL pages, 2026-11-26): the IAM database user of a service account is its email without `.gserviceaccount.com`; the password is an OAuth 2.0 access token; `roles/cloudsql.instanceUser` carries login and `roles/cloudsql.client` the proxy connect; Cloud Run mounts `/cloudsql/<project:region:instance>` with `.s.PGSQL.5432` inside (platform-encrypted, clients disable TLS, paths over 108 characters fail, at most 100 connections per Cloud Run instance). Login token scope used by connectors: `https://www.googleapis.com/auth/sqlservice.login`.
- IAM users are created via the Cloud SQL Admin API (`google_sql_user`), not `create role`: the admin flavor never creates the role (`ROLE_MISSING` when absent), never grants `rds_iam`, and grants only schema and table privileges. The administrator is a built-in `cloudsqlsuperuser` user whose `{username,password}` JSON sits in Secret Manager.
- TCP form pins the server CA with `rejectUnauthorized: true`. Without `serverName` only the hostname comparison is skipped (sound for a per-instance CA only); with `serverName` the standard check runs against that DNS name. See [gcp-real-runs-g8.md](gcp-real-runs-g8.md) for the real-account identity result.
- Grants design: every function logs in as its own service account's IAM user. The platform module passes the bootstrap role `ERRTRAQ_POSTGRES_GRANT_USERS` (derived from service account emails, not from `google_sql_user` resources, so services do not wait on them). The admin prepares the migrating user (the bootstrap function's own user, owner of the tables) and gives the others `connect` and schema `usage`; then the migrating user grants table data access and default privileges for later migrations.
- IAM database users are created in `cloud-run-app` (the login binding carries `iam_database_user`) because only that module knows per-function accounts.

### firestore-rest, store-firestore, kv-firestore

- The hand-written REST client (values, queries, commit with preconditions and increment transforms, transactions with `ABORTED` retry and jitter, error classes) and `FakeFirestore` live in `packages/firestore-rest`. Adapters use only the small `FirestoreClient` interface, so a gRPC client is a local swap (D4).
- The fake enforces declared composite indexes through `isServed` (conservative model), so each offline contract run proves index coverage. `indexes.ts` is the single declaration for Terraform (`terraformIndexes()`), the fake and the coverage test.
- Ids already satisfy the shared limits (ASCII, at most 100 characters) and are path segments directly; natural keys (slugs, public keys, token hashes, versions, debug ids) are domain-separated SHA-256 hex. Debug-id markers are a per-project subcollection `projects/{p}/debugIds/{hash}`; issue pointers are `issueIds/{project}|{issue}` queried by `issueId` (one issue id may be in several projects); `key-id` and `token-id` markers support re-keying; entity bodies are a JSON string field `data` (not indexed) plus indexed fields; event payload is a gzip bytes field; unfiltered issue lists need composites too (mixed `DESC` sort with `__name__ ASC`).
- Transactions: `recordEvent` and grouped `recordEvents` share one routine (batchGet issue and event docs, create events with `exists=false`, write issue and pointer); CAS and uniqueness use transactions. KV `increment` reads once, then commits a mask-only write with an `increment` transform and `exists=true`; creation uses `exists=false` or an `updateTime` precondition for expired docs; non-decimal values have no `n` field.
- Fake uses optimistic transactions, so contention tests need a large attempt budget (400); real Firestore and the emulator lock pessimistically.

### Cloud Run platform (`packages/platforms/cloud-run`)

- Core stayed AWS-identical: every `id === "aws-lambda"` test became a manifest field (`groupedRecordQueues`, `minQueueDlqAttempts`, `deliversConfigBindings`, `deliversIngestRateLimit`, `supportsArchive`). `configReferenceKinds` could not drive config-binding delivery because `standalone` also declares it. `FUNCTION_CRON_JOBS` moved to `stack-model.ts`.
- Reused: `authorization: "iam"`, `visibilityTimeoutSec` (Pub/Sub ack deadline), the generic grouped-record, mode and ordering checks. New: `ambient-credentials` feature, queue capability `maxVisibilityTimeoutSec` (Pub/Sub 600, so consumer timeout at most 100 s), `retryBackoffSec`, provider `project` and Google label validation. Archive is rejected on Cloud Run until the archive tier comes to GCP.
- Subscription to consumer mapping: `ERRTRAQ_QUEUE_SOURCE_<PHYSICAL>` carries the pubsub module's `subscription` output, which only reserves the name; the platform module creates the subscription under it (no module cycle). Topic and dead-letter names derive from that name by convention. `stacks/gcp.test.ts` runs the real path.
- Invoker identity without self-reference: the OIDC audience is a configured string (`oidcAudience`, accepted via `custom_audiences`), and push and Scheduler service accounts are fixed by account id so emails are known at plan time. The handler verifies Google signature, audience and expected email itself and fails closed when a binding is missing; Cloud Run IAM stays the first gate.
- Secret Manager bootstrap vault: create and first-version add are two calls, so the canonical value is always version 1 (add a candidate only when version 1 does not exist, then read version 1 back). Racing writers can leave unread extra versions.
- Operator side: ADC resolution (`GOOGLE_APPLICATION_CREDENTIALS`, gcloud ADC file, `GCE_METADATA_HOST`). Authorized-user credentials cannot mint ID tokens for a service, so `bootstrap --remote` needs a service account key or `ERRTRAQ_GCP_ID_TOKEN`; `--service-url` takes the `bootstrap_url` Terraform output.
- Provisional constants in `packages/platforms/cloud-run/src/stack.ts`: single image for all functions, `FUNCTION_DEFAULTS` (concurrency 80, 8 for consumers, 1 for cron and bootstrap, max 20 instances, ingress `all`; see G8c in [gcp-real-runs-g8.md](gcp-real-runs-g8.md) for the later defaults), `MAX_STACK_NAME_LENGTH` 20, `CLOUD_RUN_NODE_IMAGE`.

### Google Terraform modules (`infra/modules/google/*`)

Modules: `cloud-run-app`, `pubsub`, `gcs`, `firestore`, `cloudsql-iam-access`, `artifact-registry`; shipped by `packages/terraform-modules` (`files` lists `google`; `verify-packaging` expects both provider directories). Layout and contract: `infra/modules/google/README.md`.

- Provider 8.0 upgrade guide touches none of the resources used (service account, Cloud Run v2 service, Pub/Sub topic and subscription, Scheduler job, bucket, Firestore database, index and field, SQL user, Artifact Registry repository, custom role, IAM member resources). `google_cloud_run_v2_worker_pool` loses `custom_audiences`, but the modules use `google_cloud_run_v2_service`, which keeps it.
- IAM design: Firestore has one database per purpose and three custom roles (read: `datastore.databases.get`, `entities.get`, `entities.list`; write: `databases.get`, `entities.create`, `entities.update`; delete: `entities.delete`), bound at the project with `resource.name == "projects/<p>/databases/<id>"`, so store roles cannot touch the KV database. GCS: custom roles on the bucket. Pub/Sub: `roles/pubsub.publisher` on the topic. Cloud SQL: `roles/cloudsql.instanceUser` and `roles/cloudsql.client` with the documented instance condition. Secrets: `secretAccessor` on the secret; the bootstrap function gets a custom role (`secrets.create`, `secrets.get`, `versions.add`, `versions.access`) conditioned on its one secret name using the project number.
- `googleRoleContract` rejects primitive, admin, `serviceAccountUser`, editor-style roles and wildcard permissions, and `allUsers` anywhere but the public `run.invoker` binding (HTTP ingest and API only). `operatorMembers` refuses `allUsers` and `allAuthenticatedUsers`; the bootstrap service is invocable by nobody until `operator_members` is set.
- `for_each` over IAM bindings needs plan-time knowledge, so binding documents hold only configured attributes (names, role ids, projects, database ids), never computed ones such as `google_project_iam_custom_role.name`. `scripts/infra-gcp-roots.mjs` runs `terraform test` with a `plan` run (every resource computed) before the `apply` run to keep this true; it is also why the bucket is named `<stack>-<project>-blob` rather than using a random prefix.
- Per-topic stack: the pubsub module `queues` and `policies` outputs are keyed by physical queue, so `output-shapes.json` and the module test carry `ingest`, `archive_project`, `notifications` (plus `record`, `shared`); the shape file is captured from the mock-provider run. Stack names are at most 20 characters (service account ids), hence `gcp-fs-bootstrap` and `gcp-fs-per-topic` for `gcp-firestore-bootstrap.ts` and `gcp-firestore-per-topic.ts`.
- No log-based alert placeholders yet (AWS parity gap).

### Emulator suite fixes and design

- Firestore emulator hang: the emulator's `HttpAdapter.mergeFields` cannot map a `bytes` URL query parameter ("Unmapped JavaType: BYTE_STRING") and never answers. Only the transactional `documents.get` (`?transaction=<base64>`) put bytes in a query string. Fix: a transactional single read goes through `documents:batchGet` with the transaction in the POST body (valid on real Firestore). Regression: no request URL carries a query string.
- Minutes-long hang: a client timeout was classified as an ambiguous `DEADLINE_EXCEEDED` and retried (3 retries), so 60 s cost 4 minutes, and the timer was cleared before the body was read. Now the timer covers the body read and a client timeout is never retried (transaction bodies retry on `ABORTED` only).
- Contention: 40- and 50-way `recordOccurrence` cases deadlocked (12k "Transaction lock timeout" aborts) because concurrent read-then-write transactions on one issue document take the read lock and deadlock on the upgrade. `recordGroup` now queues in-process writers per `(client, projectId, issueId)`; cross-process arbitration stays with transactions. The full store suite runs in about 23 s; the harness sets `--testTimeout=120000`. Across Cloud Run instances transactions still arbitrate; in grouped record mode (the GCP default) Pub/Sub ordering keys route one issue to one subscriber.
- Cloud SQL socket script (`scripts/test-postgres-cloudsql.mjs`): Docker runs in a VM so a unix socket cannot be shared with the host; it bundles `postgres-cloudsql.socket-driver.ts` with esbuild and runs it in a `node:22-alpine` container sharing a volume with the Postgres socket directory. Password auth stands in for IAM. The postgres image's init-time server receives the CMD `-c unix_socket_directories=...` while the entrypoint psql runs with `PGHOST` cleared, so the fix lists the default directory first, then the Cloud SQL style directory.
- GCS harness `scripts/gcs-emulated/run.mjs`: pinned `fsouza/fake-gcs-server:1.56.1` (container `errtraq-g1-gcs`, `-scheme http -external-url -public-host`), free host port, always removes the container. Gaps: a missing bucket and a missing object both return a bare `{"message":"Not Found"}` 404 (the adapter's bucket-versus-object split is not exercisable); a status query (`Content-Range: bytes */*`) finalizes and returns 200 instead of 308 (chunk recovery is tested only against the fetch fake); `ifGenerationMatch` on DELETE is ignored.
- The google-cloud-cli emulators answer plain HTTP on their port, which the readiness probe relies on. `pnpm build` is part of `run.mjs` for the end to end (needs `packages/cli/dist`). Emulator findings: the Firestore emulator answers `INVALID_ARGUMENT` for a bearer token other than `owner` (so the fake metadata server issues `owner`); the Pub/Sub emulator sends no OIDC, `orderingKey` or `deliveryAttempt`, so the end to end uses direct recording.

## Files

- `packages/gcp-auth`, `packages/firestore-rest` (shared), `packages/adapters/{blob-gcs,queue-pubsub,store-firestore,kv-firestore}`, `packages/adapters/store-sql/src/postgres-cloudsql.ts`
- `packages/platforms/cloud-run/src/stack.ts`, `stacks/gcp.test.ts`, `packages/core/src/stack-model.ts`
- `infra/modules/google/*` (README.md has the contract), `packages/terraform-modules`, `scripts/infra-gcp-roots.mjs`, `scripts/gcs-emulated/run.mjs`, `scripts/test-postgres-cloudsql.mjs`
- Example stacks `gcp-firestore-bootstrap.ts`, `gcp-firestore-per-topic.ts`

## Test Coverage

- Offline: `pnpm test` (131 files and 1553 tests at G6, 132 files and 1585 tests at G7 merge), `pnpm infra:validate` (all modules at both provider versions, 4 Google roots), `pnpm infra:mutate` (143 Google mutations: 128 module, 15 root, all detected; `INFRA_MUTATE_PROVIDER=google` filters; the full run takes about an hour).
- Opt-in emulated: `pnpm test:gcs-emulated`, `test:pubsub-emulated`, `test:firestore-emulated`, `test:cloudsql-emulated`, `test:gcp-emulated`.

## Pitfalls

- A merged lockfile needs a networked `pnpm install --frozen-lockfile`: the supply-chain policy check re-verifies registry metadata, so `--offline` fails.
- `new Response("", { status: 204 })` throws in undici; use a null body. A Cloud Run handler must answer 503 rather than crash on init failure.
- `pnpm build` was once broken by `queue-pubsub/src/fake.testing.ts` (excluded from tsconfig, required by the stale-output check); `scripts/build.mjs` now ignores `*.testing.ts`.
- A document id may contain `:`, so the URL action suffix must be parsed only for POST; ids must be percent-encoded per segment in GET URLs.
- `google_project_service_identity` is not in the GA provider; the Pub/Sub service agent is `service-<project number>@gcp-sa-pubsub.iam.gserviceaccount.com`, and dead-letter grants fail until it exists (`gcloud beta services identity create --service=pubsub.googleapis.com`).
- Terraform `replace()` treats a search string starting and ending with `/` as a regex; use `"subscriptions"` not `"/subscriptions/"`. `terraform test -json -verbose` embeds schema text saying "deprecated", so the deprecation check reads only diagnostics of severity warning.
- Node cannot import example stacks as is (`./gcp-env.js` has no `.js` file); `infra-gcp-roots.mjs` loads a copy with `.ts` specifiers.
- `cloudsqlsuperuser` is not a superuser and cannot grant on tables owned by another role; granting to the built-in `cloudsqliamuser` group was rejected because it would open the database to every IAM user of a shared instance.
- Earlier belief to avoid: a host-injected `verifyPush` once overrode `pushAuth: "none"` and `"platform"` (the switch never worked on Cloud Run); fixed so only `verifier` uses it.
- Earlier belief to avoid: the GCP descriptor provider `gcp` with a family map; the final form is the `google` module directory.
- `pnpm infra:mutate` leaked provider processes (Terraform sometimes exits before its plugin, about a dozen per AWS run). Each Terraform call now runs under `/bin/sh` with `set -m` in its own process group, SIGTERMed after Terraform exits; status 127 is reported as "terraform could not be started".
- Under Colima the host port forward can die under load; the opt-in tests cap put concurrency at 25. Do not tunnel around a dead Docker socket.
- Whether a Secret Manager create call is evaluated against the number-based resource-name condition was unverified at module time (see G8 results).
- GCP_PLAN section 6 once recommended a default region (D7); it must not.

Sources: G0/G1: gcp-auth and blob-gcs; Review of G0/G1 (gcp-auth, blob-gcs); G4: Cloud SQL for PostgreSQL mode in store-sql; G2: queue-pubsub adapter; G3: store-firestore, kv-firestore and the shared firestore-rest package; Review of G2, G3/G3b and G4; GCP adapters merged; G5: Cloud Run platform, core manifest fields, GCP stacks; Review of G5 (Cloud Run platform); GCP emulator suites: Firestore, Pub/Sub, Cloud SQL socket, GCS harnesses; Review of the GCP emulator fixes; G6: Terraform modules for Google (cloud-run-app, pubsub, gcs, firestore, cloudsql-iam-access, artifact-registry); Review of G6 (Google Terraform modules); G7: example stacks, Cloud SQL grants, `operatorMembers` and the GCP emulated suite; G7 review notes and the infra:mutate provider leak.
