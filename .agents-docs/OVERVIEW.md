# Errtraq Overview

Errtraq is a Sentry-compatible issue tracker in the spirit of GlitchTip and Bugsink, written
in TypeScript and designed to run entirely on serverless platforms (AWS Lambda, Cloudflare
Workers, Cloud Run; Vercel and Azure are not built) while also running locally as one standalone Node process
and on Kubernetes (long-lived pods from a Helm chart).
Existing Sentry SDKs and `sentry-cli` point at an Errtraq DSN unchanged.

The canonical design is the root [ARCHITECTURE.md](../ARCHITECTURE.md). This file is the
short orientation; it is kept current by the `distill-memories` skill.

## What it does

- **Ingest**: accepts Sentry envelopes (and the legacy store endpoint), stages the raw payload
  in a blob store, and enqueues a small reference (claim-check).
- **Process**: a queue consumer normalizes the event, symbolicates JavaScript frames from
  uploaded sourcemaps (M5), computes a grouping fingerprint, and atomically creates or bumps an issue.
- **Serve**: a Sentry-compatible API subset for issue / event access, and (M5) releases / artifact upload.
- **Archive** (M4): events older than a per-project retention move from the active store into an
  Iceberg table (via the Iceberg REST catalog protocol, e.g. Lakekeeper) and stay queryable
  together with active events. End-user PII erasure uses Iceberg v3 deletion vectors followed by
  a physical rewrite, and runs on every platform that has an archive. The archive tier is S3 Tables or Lakekeeper
  (DuckDB engine) on AWS and Kubernetes, R2 Data Catalog on Cloudflare (native engine), and Lakekeeper with a
  Firestore catalog on Cloud Run (native engine, decision D9).
- **Alert** (M7): rules on the project (new issue, regression, resolved, frequency) fire notifications
  through channels the operator defines in the stack (webhook, Slack, Discord, Teams). A `notifier` role
  delivers them, at least once.
- **Sign in**: the API accepts no opaque tokens, only a JWT from a configured issuer (OIDC provider, preset, or
  Errtraq's own ES256 key) or a signed assertion from an identity-aware proxy (Cloudflare Access, IAP, an AWS ALB).
  The web UI (`packages/ui`) signs in by Authorization Code with PKCE, by proxy identity, or locally against the
  built-in development issuer of `errtraq dev`.
- **Machine clients**: an optional token issuer (`issuer` role) trades a client proof (`private_key_jwt`, AWS SigV4
  identity, opt-in `client_secret` or mTLS) for a short-lived Errtraq JWT; its key lives in KMS where the platform has one.

Scope is error events plus releases and sourcemaps. Transactions, replays, profiles, and
sessions are accepted and dropped.

## How it is put together

Five layers, each depending only on the one below:

| Layer | Contents |
|-------|----------|
| L4 Entrypoints | Per-platform handlers (Lambda, Worker, Node server), generated per stack |
| L3 Apps | Hono apps: ingest, api, queue consumer, cron |
| L2 Core services | Ingest, normalize, grouping, symbolication, federated query, archival, erasure |
| L1 Ports | `ActiveStore`, `Queue`, `BlobStore`, `ArchiveStore`, `KV`, clock / id / logger (no scheduler port: cron is declared in infra and the platform delivers ticks) |
| L0 Adapters | SQL family (sqlite, postgres, mysql, D1, libsql), DynamoDB, Firestore; memory / SQS / Cloudflare Queues / Pub/Sub / NATS JetStream queues; memory / DynamoDB / Firestore / D1 / Redis-protocol / NATS KV; fs / S3-compatible / R2 / GCS blobs; Iceberg REST (DuckDB and native engines). Not built: Redis, Cloud Tasks and Service Bus queues, Azure blobs |

Notes that orient most changes:

- **Record queue**: hot issues are recorded through an issue-keyed `record` queue that serializes per issue (SQS FIFO,
  ordered Pub/Sub, NATS partitions with one unacknowledged message each). Cloudflare Queues cannot, so Workers records directly.
- **KV groups**: a durable group (erasure suppression, drain markers, project id counter) is served by the active store by
  default, with an optional `durableKv` override; the volatile group (rate counters, caches) may live in a managed Redis-protocol
  service (ElastiCache Serverless, MemoryDB, Memorystore for Valkey; IAM authentication, per-role users) or in `kv-nats`.
- **Per-role database users**: on Postgres every role can connect as its own least-privilege user (secret mode on Kubernetes,
  Lambda and Cloud Run; RDS IAM; Cloud SQL), with grants re-applied per migration from a static matrix.
- **Exposure**: on AWS an operator's existing Application Load Balancer can front the API and UI (`alb` option, Cognito or OIDC
  authentication, signed-assertion proxy auth); Lambda function URLs and CloudFront remain the other options.

`core` and `http` use only Web-standard APIs so they bundle for Workers.

## One config drives runtime and infrastructure

A typed stack file (`stacks/*.ts`, `defineStack({...})`) selects a platform and one adapter per
port. Each adapter exports `manifest`, `create(config, bindings)`, and a declarative `infra`
descriptor. The `errtraq` CLI validates the combination, builds a bundle containing only the
selected adapters, and generates a Terraform root (`main.tf.json` + tfvars) that composes
hand-written HCL modules under `infra/modules/`. Terraform sets the function environment from
module outputs, so the application and its infrastructure cannot drift.

## Status

M0 to M2 (ports, the local standalone stack, the infra model and AWS modules) are done. `errtraq dev
--stack stacks/local.ts` runs ingest, consumer, the minimal `/api/0` API and a cron timer in one Node
process on SQLite, an in-memory queue, filesystem blobs and an in-memory KV; `pnpm e2e` drives it with the
real `@sentry/node` SDK. M3 (AWS runtime adapters: DynamoDB store and KV, PostgreSQL with RDS IAM, SQS, S3,
deployed secret sources, exact rate counting, the deployed bootstrap function) has passed real AWS
deployments; the remaining M3 verification is tracked in `TODO.md`. Packages publish to GitHub Packages as
`@moriyoshi/errtraq-*`. M4 (Iceberg archive, federated query, erasure), M5 (sentry-cli upload path,
JavaScript symbolication) and the web UI with JWT-only API sign-in are implemented. Cloudflare (M6), Google
Cloud (G0-G8) and the Kubernetes platform (Helm chart, `queue-nats`, per-role database users, issuer and archive roles)
are done. M7 is done (alerts on every platform, `kv-redis` and the managed KV stack forms, the mysql dialect, the Supabase
recipe, the libSQL store, and the Cloud Run archive role on lakekeeper-firestore, D9; the BigLake probe M7g1 was
superseded and stays unrun), and so are the token issuer, the durable KV group and the ALB exposure. M8 (Azure,
Vercel, an alert outbox) is on request only. See "Milestones" in ARCHITECTURE.md and the open items in `TODO.md`.

Real-account verification (owner-run, disposable sandboxes; the runs are in `LTM/real-cloud-verification-synthesis.md`):

| Platform | Verified on a real account | Not yet |
|----------|---------------------------|---------|
| AWS Lambda | M3h runs 1 to 3 (DynamoDB shared and per-topic, RDS PostgreSQL with IAM and RDS Proxy); managed KV runs A (ElastiCache), B (MemoryDB), D (kv-nats); ALB-b runs 1 to 3 | per-role database users on RDS, a real archive (S3 Tables), the token issuer with KMS |
| Cloud Run | G8 runs 1 to 3 (Firestore; Cloud SQL over socket and private IP; Firestore TTL lag about 14 h); KV run C (Memorystore) | the archive tier on lakekeeper-firestore, the 100 s archive timeout, per-role users on Cloud SQL |
| Cloudflare | run 1 (apply, load, Access and CORS, archive and erasure, destroy and recreate) | real alert delivery from Workers |
| Kubernetes | a local k3s cluster lane (`pnpm test:k8s-emulated`) | any real EKS or GKE cluster, archive pods under real workload identity |

Real Slack or webhook delivery, Upstash `EVAL`, mysql on managed services, a real Supabase project (pooler, Storage, JWKS) and Turso are also unverified (Supabase local and sqld in Docker are covered by `pnpm test:supabase`, `test:libsql` and `test:libsql-workers`)
(see `TODO.md`). Every other statement above rests on the default gate and the emulated lanes. Before a real-account run read
`LTM/real-account-run-discipline.md`: one Terraform root per command, `protection: "disposable"`, teardown inventory.
