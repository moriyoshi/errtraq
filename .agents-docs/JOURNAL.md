# errtraq Development Journal

Append-only log of findings, insights, decisions, and peer code review history. Add new
entries at the end as `## YYYY-MM-DD — <title>`. Do not edit existing entries. The
`good-sleep` skill consolidates entries into `.agents-docs/LTM/`.

---

---

## LTM Consolidation Record

This journal was audited against `.agents-docs/LTM/` on 2026-12-03 (`reconcile-journal-ltm`): every
entry below was read in full and its durable knowledge confirmed present in the listed LTM
document (gaps were filled in the documents first) or, for open follow-ups, in
`.agents-docs/TODO.md`. The consolidated entries were then removed from this file; their full text
remains in git history (for example `git show 874f4bb:.agents-docs/JOURNAL.md`). New entries go
below this record and are consolidated by the next `good-sleep` pass.

| Section | LTM Document |
|---------|-------------|
| 2026-11-27 — API Gateway front-door evaluation | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — ALB-a2: replay fix, two rules, forward-only mode, capture target | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — ALB-a3: proxy-mode renewal, Cognito secret, limit unit | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — ALB-a: the API behind an existing Application Load Balancer (offline) | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — ALB-b run 1: errtraq behind a real Application Load Balancer | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-01 — ALB-b run 2: proxy-mode renewal confirmed on a real ALB | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-02 — ALB exp closed, stackArchive and policy-budget tests, injectable JWT clock skew | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-02 — Correction: the date of "ALB-b run 2" | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-12-03 — ALB-b run 3: AWS_IAM, OIDC and forward-only variants, and the guard on a real route | [alb-exposure.md](LTM/alb-exposure.md) |
| 2026-11-29 — M7 plan and owner decisions | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7a: alert model and shared-model changes | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7b: alert delivery, notifier, channel senders, standalone | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7c: rules API and UI | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7d: alerts on the function platforms | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-29 — M7j: M7 closure and documentation | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-30 — Sweep G: alert channel references use the platform's secretReference | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-12-03 — Owner decisions: alert fan-out documented, blob-fs orphan expiry | [alerts-m7.md](LTM/alerts-m7.md) |
| 2026-11-26 — AUTH-a: a JWT-only API (Claude Sonnet, subagent) | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-11-26 — UI-e: OIDC Bearer, identity-aware proxies and SPA sign-in | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-11-30 — Grants: conjunctions (`all`) and nested claim paths | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-12-02 — Per-issuer clockSkewSec and the Keycloak expired-token case | [auth-jwt-and-grants.md](LTM/auth-jwt-and-grants.md) |
| 2026-11-22 — M3h first real AWS deployment (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-24 — M3h second real AWS deployment (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — M3h run 3 in progress: fixture and stack findings (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — M3h run 3, part A results so far (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — M3h run 3, part B results and teardown (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — M3h run 3: RDS Proxy needs a different CA and no startup timeouts (Claude) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-25 — RDS PostgreSQL test fixture (M3h run 3) | [aws-real-run-lessons.md](LTM/aws-real-run-lessons.md) |
| 2026-11-21 — M3b S3 runtime and provider minimum | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3b2 S3 review, items 1 to 5 | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3b2 S3 review, items 6 to 10 | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3c SQS runtime | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3c2 SQS review, items 2 to 8 | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3c2 shared AWS requests | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M3d DynamoDB KV runtime | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-24 — Documentation-shaped AWS event fixtures | [aws-s3-sqs-kv-runtime.md](LTM/aws-s3-sqs-kv-runtime.md) |
| 2026-11-21 — M2b AWS HCL review fixes | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b AWS descriptor contracts | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b AWS module contracts | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b HCL contract and mutation checks | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b Terraform JSON generator | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — M2b generated Terraform roots | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — Second infra review, part 1 | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — Second infra review, part 2 | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-25 — M2 review follow-ups N9, N12-N15 | [aws-terraform-modules-and-generator.md](LTM/aws-terraform-modules-and-generator.md) |
| 2026-11-21 — Agent docs live in `.agents-docs/` | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0 closed: final review, verification and research | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0b: contract decisions in core ports and stack config | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0c review: delivery, scan and pagination contracts | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0c: contract harness and memory semantics | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — M0d: atomic ingestion and M0 review fixes | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-11-21 — Project bootstrap decisions | [bootstrap-and-m0-contracts.md](LTM/bootstrap-and-m0-contracts.md) |
| 2026-12-01 — Cloudflare real-account run 1 (runbook section 11, first pass) | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — Cloudflare run 1: 11.3 UI, Access and CORS on a real account | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — Cloudflare run 1: 11.4 archive, the M6k0 probe and erasure on a real account | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — Cloudflare run 1: the perpetual plan diffs fixed | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-01 — Cloudflare run 1: the rest of runbook 11.1 and 11.2 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — Cloudflare run 1: archive read latency profiled | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — Cloudflare run 1: destroying and recreating cfv1 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — Issue list on Workers: per-item reads serialize on D1 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — Profiling inside the real api Worker; D1 is in KIX, the Worker in SJC | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-02 — Smart Placement cannot be managed with provider 5.29 | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-03 — Cloudflare run 1: leftover table dropped | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-03 — Cloudflare run 1: orphan grace, R2 snapshot expiry on | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-12-03 — Cloudflare run 1: the R2 Data Catalog survives a destroy | [cloudflare-real-account-run1.md](LTM/cloudflare-real-account-run1.md) |
| 2026-11-28 — Integrated D1 contract proof | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M4k3 and the native Workers archive (M6k1-M6l1) | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6 Cloudflare adapters (M6a, M6c, M6d, M6e) and the Workers archive research (M6j) | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6 Cloudflare planning and owner decisions | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6h: web UI, Cloudflare Access and CORS origins on Workers | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6i: the Cloudflare emulated suite, real SDKs on Workers; M6 closed locally | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6k5: the native archive on the Cloudflare Workers platform | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-28 — M6l2, M6l3 and M6g: native erasure, the matrix, the Workers platform | [cloudflare-workers-platform.md](LTM/cloudflare-workers-platform.md) |
| 2026-11-22 — CloudWatch alarm emulator probe | [cloudwatch-alarms-and-aws-hygiene.md](LTM/cloudwatch-alarms-and-aws-hygiene.md) |
| 2026-11-22 — M3 CloudWatch alarms | [cloudwatch-alarms-and-aws-hygiene.md](LTM/cloudwatch-alarms-and-aws-hygiene.md) |
| 2026-11-22 — M3 remaining-work hygiene | [cloudwatch-alarms-and-aws-hygiene.md](LTM/cloudwatch-alarms-and-aws-hygiene.md) |
| 2026-11-29 — TODO sweep A: alerts and the KV contract | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-29 — TODO sweep B: public API origin for the notifier | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-29 — TODO sweep D: housekeeping entrypoint | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-29 — TODO sweeps E and F: subject-index bundling, secret references, shared SDK assertions, kv-d1 sweep, Cloudflare mutations | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-12-01 — Docs restructuring: README into the docs site, and the web UI pages | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-12-01 — Stack diagrams: routing rules from the owner's review | [docs-diagrams-and-todo-sweeps.md](LTM/docs-diagrams-and-todo-sweeps.md) |
| 2026-11-21 — DynamoDB bundle lifecycle | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB conditional-write fallback | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB deployment blockers and bootstrap | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB review: buffered listings and bundle recovery decision | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB stage 1 events and narrow issue guards | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB stage 1 step C in progress | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — DynamoDB stage 1 step D in progress | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3e DynamoDB design for review | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3e final design revision | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3e revised DynamoDB and subject-index design | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3e stage 1 shared contracts | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-21 — M3e stage 1 table infrastructure and emulator | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-22 — DynamoDB bundle index repair | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-22 — Immutable record claim publications | [dynamodb-store-design.md](LTM/dynamodb-store-design.md) |
| 2026-11-28 — M4j: erasure ledger, suppression, archive-side mask; M6f: blob-r2-binding | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-28 — M4k1: reducer, SubjectIndex contract, store erasure operations | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-28 — M4k2: Parquet subject index, inline append, standalone wiring | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-28 — M4l: engine erasure on DuckDB | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-12-02 — Correction: when an erased subject's archive bytes leave on Workers | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-12-02 — Raw-storage erasure: DuckDB on Lakekeeper, the native matrix with HMAC, the raw scan streamed | [end-user-erasure.md](LTM/end-user-erasure.md) |
| 2026-11-26 — G0/G1: gcp-auth and blob-gcs | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G2: queue-pubsub adapter | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G3: store-firestore, kv-firestore and the shared firestore-rest package | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G4: Cloud SQL for PostgreSQL mode in store-sql | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G5: Cloud Run platform, core manifest fields, GCP stacks | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G6: Terraform modules for Google (cloud-run-app, pubsub, gcs, firestore, cloudsql-iam-access, artifact-registry) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G7 review notes and the infra:mutate provider leak | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — G7: example stacks, Cloud SQL grants, `operatorMembers` and the GCP emulated suite | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — GCP emulator suites: Firestore, Pub/Sub, Cloud SQL socket, GCS harnesses | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G0/G1 (gcp-auth, blob-gcs) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G2, G3/G3b and G4; GCP adapters merged | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G5 (Cloud Run platform) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of G6 (Google Terraform modules) | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-26 — Review of the GCP emulator fixes | [gcp-adapters-and-terraform.md](LTM/gcp-adapters-and-terraform.md) |
| 2026-11-29 — M7g1: GCP archive probe prepared (not run) | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-11-30 — D9 decided: lakekeeper-firestore on Cloud Run for the GCP archive | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-12-01 — M7g2a: the lakekeeper-firestore catalog module and GCS support in archive-iceberg | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-12-01 — M7g2b: the Cloud Run archive role | [gcp-archive-lakekeeper-firestore.md](LTM/gcp-archive-lakekeeper-firestore.md) |
| 2026-11-27 — Firestore UI status reload race | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Firestore issue statistics and facets | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Firestore status reload follow-up | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Guarding pending UI status writes | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-27 — Size-aware record transactions | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-28 — Cloud Run log level and Firestore transaction size | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-28 — Firestore grouped-ingest load probe | [gcp-firestore-lessons.md](LTM/gcp-firestore-lessons.md) |
| 2026-11-26 — G8 run 1: first real GCP deployment (Claude) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-26 — G8a pre-run build for the first real GCP run (Claude) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-26 — G8b: offline preparation for the Cloud SQL run (Claude) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-27 — Cloud Logging timestamp ordering | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-27 — Cloud SQL probe DNS names and IAM user retirement | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-27 — G8 Cloud SQL and Cloud Run probe findings | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Cloud Logging pages and G8 error scans | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Cloud SQL TCP certificate identity | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — G8 run 2: Cloud SQL on real GCP (Claude, Codex) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — G8 run 3 evidence | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — G8c Cloud Run defaults | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-28 — Pub/Sub field capture and scoped probe credentials | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-29 — G8 run 3 and the TTL check: results (Claude, owner-approved) | [gcp-real-runs-g8.md](LTM/gcp-real-runs-g8.md) |
| 2026-11-22 — Ingest project-key read policy | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-24 — Deployed API token list and revoke | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-24 — Shared identifier limits for stores | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-28 — Ingest deflate framing | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-30 — The URL `host` setter keeps the old port | [http-api-surface-and-limits.md](LTM/http-api-surface-and-limits.md) |
| 2026-11-21 — Hands-on spikes: DuckDB on Lambda, deletion vectors on S3 Tables | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4a: archive contracts, Parquet staging codec, fault wrappers | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4b: archival planner and worker, staging dropped | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4c: federated EventQueryService | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4d: Lakekeeper + winterbaume + DuckDB spike (containers only) | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4e review: rowDelete follows the owner's D3, Long sentinel hardened | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4e: Iceberg REST catalog client and archive-iceberg skeleton | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4f follow-ups: credential refresh, session reopen, the table-creation opt-in flake | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4f review | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4f: DuckDB engine and the archive-iceberg ArchiveStore | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4g review | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4g: standalone archive wiring and the archive end-to-end | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4h: archive-side housekeeping | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4i (Terraform): S3 Tables module and the archive-iceberg infra descriptor | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — M4i: the archive role, the container image and the AWS wiring | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — Review of M4h and the M4f follow-ups | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-25 — Review of the M4i Terraform piece | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-26 — Review of M4i (archive role, image packaging, AWS wiring) | [iceberg-archive-and-erasure.md](LTM/iceberg-archive-and-erasure.md) |
| 2026-11-21 — M2a infrastructure model | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 A12 runtime construction | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 A6 deployment view | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 reference and handoff | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 review: partial validation hardening | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 1 references and providers | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 2 platform contracts | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 3 core-owned access | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 4 keyed outputs | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 5 secret and graph groundwork | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 step 6 validation | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — M2a2 validate-once investigation | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-27 — Aliased IAM policies in deployment views | [infra-model-m2a.md](LTM/infra-model-m2a.md) |
| 2026-11-21 — Batched active-store writes | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-21 — Issue-keyed recording design | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-21 — Issue-keyed recording: core and memory contracts | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Explicit grouped-delivery contracts | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Grouped pipeline measurement and recovery cron | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Issue-keyed SQS FIFO and infrastructure | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-22 — Issue-keyed recording pipeline | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-25 — Grouped consumer reads project records | [issue-keyed-grouped-recording.md](LTM/issue-keyed-grouped-recording.md) |
| 2026-11-29 — K8s-c: the kubernetes platform and chart | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — K-D8: the kubernetes platform is back on `bindings` with presence | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — K8s-d live pass: the three real bugs | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — K8s-d: the local-cluster lane (`pnpm test:k8s-emulated`) | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-30 — K8s-e2: the archive role on Kubernetes, workload identity only (K-D6) | [kubernetes-platform.md](LTM/kubernetes-platform.md) |
| 2026-11-21 — M3g Lambda secrets and config delivery | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-23 — Lambda packaging and CORS | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-24 — Packaging outside the workspace implemented (Claude) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-24 — `tsc -b` does not notice stale or missing outputs (Claude) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — Deployed bootstrap function (`bootstrap` role, `errtraq bootstrap --remote`) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — Operator AWS profile resolution lives in the CLI only | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — Package scope renamed for GitHub Packages | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-25 — aws-lambda platform defaults to Node.js 26 (nodejs26.x) | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-28 — Lambda and standalone log levels | [lambda-packaging-and-config.md](LTM/lambda-packaging-and-config.md) |
| 2026-11-21 — M1 closed | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1a: SQLite store and tooling boundaries | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1b: local queue, blob and KV adapters | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1c ingest pipeline | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1d local stack | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1e adapter review fixes | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1f ingest compatibility and recovery | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M1g closing review | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — Scrubbing SDK capture fixtures | [m1-local-adapters-and-ingest.md](LTM/m1-local-adapters-and-ingest.md) |
| 2026-11-21 — M2 closed (orchestrator notes) | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2 closed: standalone container | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2c build and CLI | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2d Node release range clarification | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2d completed: M2 review closed | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-21 — M2d review fixes, part 1 | [m2-build-cli-and-closure.md](LTM/m2-build-cli-and-closure.md) |
| 2026-11-29 — M7e: kv-redis | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — Durable-KV group split | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 1: IAM credential providers and the cluster client in kv-redis | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 2: ElastiCache Serverless behind kv-redis | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 3: stack-created AWS VPC and per-function attach | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 4: Memorystore for Valkey on Cloud Run | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 5: stack-created GCP network and Cloud Run vpcAttach | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 6: per-role ElastiCache and MemoryDB users | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — KV slice 7: MemoryDB KV | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-01 — The durable KV group defaults to the active store | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-02 — KV real-account run C (Memorystore for Valkey with Cloud Run) | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-02 — KV real-account runs A, B and D (ElastiCache, MemoryDB, kv-nats on Lambda) | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-02 — KV runs A to D follow-ups | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-12-02 — KV slice 9: run kits for the four managed-KV runs, and the owner decisions | [managed-kv-and-runs.md](LTM/managed-kv-and-runs.md) |
| 2026-11-30 — Per-role database users (K-D7): ingest, consumer, record, notifier | [per-role-database-users.md](LTM/per-role-database-users.md) |
| 2026-11-30 — Per-role database users on the cloud platforms: shape-derived cron, Lambda and Cloud Run `secret`, RDS `iam`, Cloud SQL narrowing | [per-role-database-users.md](LTM/per-role-database-users.md) |
| 2026-11-30 — Per-role database users: api, cron, archive, and the PUBLIC-CREATE hardening | [per-role-database-users.md](LTM/per-role-database-users.md) |
| 2026-11-21 — M3f Postgres SQL store | [postgres-store-and-rds-iam.md](LTM/postgres-store-and-rds-iam.md) |
| 2026-11-21 — M3f2 RDS IAM authentication, part 1 | [postgres-store-and-rds-iam.md](LTM/postgres-store-and-rds-iam.md) |
| 2026-11-21 — M3f2 RDS IAM policy and Lambda VPC | [postgres-store-and-rds-iam.md](LTM/postgres-store-and-rds-iam.md) |
| 2026-11-29 — K8s-b: queue-nats (JetStream) findings (Sonnet subagent; reviewed by Claude) | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-11-30 — queue-nats follow-ups: grouped delivery, `Queue.idle`, end-to-end runs, bundling | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-12-01 — KV slice 8: kv-nats | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-12-01 — queue-nats grouped delivery leftovers | [queue-nats-and-kv-nats.md](LTM/queue-nats-and-kv-nats.md) |
| 2026-11-22 — Approximate drop counts on issue responses | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Batch-level rate-rejection failure logging | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Grouped new-issue admission groundwork | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Guarded consumer rate enforcement | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Lambda ingest rate configuration | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — M3 stage 3 rate-based rejection | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Rate rejection deployment access | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-22 — Rate-rejection stack configuration | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-25 — Exact rate counting and per-project overrides | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-25 — Rate-rejection integration coverage | [rate-rejection.md](LTM/rate-rejection.md) |
| 2026-11-28 — G8 close-out decisions (owner; recorded by Claude) | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-01 — KV probe for the managed-KV runs | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-01 — KV slice 9: real-account run plan and cost notes | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-02 — KV run C teardown finished | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-12-03 — KV runs A, B and D: the billed cost | [real-account-run-discipline.md](LTM/real-account-run-discipline.md) |
| 2026-11-22 — Event TTL activation deferred | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-22 — Event TTL arithmetic | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-22 — Retention cleanup boundaries | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-24 — M3 item 3: blob cleanup by lifecycle rules | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-30 — Sweep H: retention on function stacks without an archive | [retention-ttl-and-blob-cleanup.md](LTM/retention-ttl-and-blob-cleanup.md) |
| 2026-11-25 — M5 follow-ups: bundle-cleanup cursor and DynamoDB project-org index | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M5a review fixes: retries adopt the stored row (Claude) | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M5a: sentry-cli upload path (Claude) | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M5b review fixes: stable grouping, fair cleanup, bounded memory | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — M5b: JS symbolication and bundle-cleanup wiring (Claude) | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-25 — Review of the M5 follow-ups | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-27 — bundle-cleanup cursor blocked by the blob prefix allow-list | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-12-02 — Artifact bundle listing: fileCount and dates | [sourcemaps-m5.md](LTM/sourcemaps-m5.md) |
| 2026-11-29 — M7f: MySQL dialect of store-sql | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — M7h: Supabase recipe | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — M7i: libSQL store | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — TODO sweep C: mysql2 bundling and existingS3Blob | [sql-dialects-mysql-libsql-supabase.md](LTM/sql-dialects-mysql-libsql-supabase.md) |
| 2026-11-29 — TI-a: signer port and operator custody | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-29 — TI-b: the issuer app, `private_key_jwt`, the client helper | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — K8s-e1: the token issuer on Kubernetes | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — K8s-g: opt-in mTLS for the token issuer on Kubernetes (D12, TI-g follow-up) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — Keycloak acceptance lane | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — TI-c: the issuer role on Lambda, Cloud Run and Workers | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — TI-d: the AWS IAM bridge | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — TI-e: workload-identity recipes (GCP, Kubernetes, Azure MI, GitHub, GitLab) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — TI-f1: the `client_secret` client method (opt-in) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-30 — TI-g: opt-in mTLS client authentication for the token issuer (D12) | [token-issuer.md](LTM/token-issuer.md) |
| 2026-11-26 — G-ui: UI hosting and sign-in on Cloud Run | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-c: hosting the web UI from the stack config | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-d: per-issue hourly counts and tag facets | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-f part 2: public API URL and custom domain | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-f: finishing the web UI (public API URL and custom domain deferred) | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — UI-g: identity in the header | [web-ui.md](LTM/web-ui.md) |
| 2026-11-26 — Web UI slices UI-a and UI-b | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — CloudFront API origin timeout | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI build-time compression | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-h Lambda hosting | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-h review follow-up | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-i AWS UI emulation | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-i Cloud Run and IAP emulation | [web-ui.md](LTM/web-ui.md) |
| 2026-11-27 — UI-i loopback binding | [web-ui.md](LTM/web-ui.md) |
| 2026-11-28 — Context-derived facets | [web-ui.md](LTM/web-ui.md) |
| 2026-11-29 — UI-events: project Events tab | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Event details in a modal on the issue page (owner request) | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Issue events: filters and a virtualized list (owner request) | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Issue page: filters drive the trend chart; Solid stale reads | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — Project events list: statsPeriod and overflow messages | [web-ui.md](LTM/web-ui.md) |
| 2026-11-30 — The event pager pages within the list's filter | [web-ui.md](LTM/web-ui.md) |
| 2026-11-21 — M3a AWS emulator harness | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-21 — M3a2 local provider integration | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-21 — M3a2 real-provider support probe | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-25 — Emulator pin moved to winterbaume-server v0.2.9 | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-26 — Emulator pin moved to winterbaume-server v0.2.10 | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |
| 2026-11-28 — Winterbaume policy and object-upload coverage | [winterbaume-emulator-harness.md](LTM/winterbaume-emulator-harness.md) |

See `.agents-docs/LTM/INDEX.md` for the full index.

## 2026-12-03 — Deep sleep: five LTM synthesis documents

`deep-sleep`, owner-approved clusters. New synthesis documents under `.agents-docs/LTM/` (sources kept intact):
* `aws-platform-synthesis.md`: aws-s3-sqs-kv-runtime, dynamodb-store-design, postgres-store-and-rds-iam, lambda-packaging-and-config, cloudwatch-alarms-and-aws-hygiene, aws-terraform-modules-and-generator, winterbaume-emulator-harness.
* `gcp-platform-synthesis.md`: gcp-adapters-and-terraform, gcp-firestore-lessons, gcp-archive-lakekeeper-firestore.
* `archive-and-erasure-synthesis.md`: iceberg-archive-and-erasure, end-user-erasure, retention-ttl-and-blob-cleanup.
* `ingest-pipeline-synthesis.md`: m1-local-adapters-and-ingest, issue-keyed-grouped-recording, rate-rejection, http-api-surface-and-limits.
* `real-cloud-verification-synthesis.md`: real-account-run-discipline, aws-real-run-lessons, gcp-real-runs-g8, cloudflare-real-account-run1, and the run parts of managed-kv-and-runs and alb-exposure.

Left standalone (cohesive): bootstrap-and-m0-contracts, infra-model-m2a, m2-build-cli-and-closure, web-ui, auth-jwt-and-grants, token-issuer, alb-exposure, alerts-m7, sourcemaps-m5, cloudflare-workers-platform, kubernetes-platform, queue-nats-and-kv-nats, sql-dialects-mysql-libsql-supabase, per-role-database-users, managed-kv-and-runs, docs-diagrams-and-todo-sweeps.

Each synthesis keeps the disagreements between its sources visible. Two were checked against the code and fixed in the sources: per-project `issueEvents` overrides do work on grouped stacks (the consumer has the `project-read` capability, `packages/core/src/stack-requirements.ts`), so `rate-rejection.md` was corrected and the TODO item added in 874f4bb on the stale claim was removed; Postgres lives in `packages/adapters/store-sql` (there is no `store-postgres` package), corrected in three documents. The others (the AWS provider floor, emulator-gap state, Lambda config references, Cloud Run grouped record delivery, Cloud SQL server-name source) are flagged in the synthesis documents for a later check.


## 2026-12-04 — Cloudflare run 1: the recreated stack archives, erases and costs little

On the recreated `cfv1` (retention 1 day): the leftover recreate event created the new table at the 09:00Z tick on 2026-12-03, and the 160-event batch moved at 17:00Z as one append; D1 held no events afterwards, and the API served every read from the archive (issue list about 2 s, per-issue event lists 2.3 to 3.8 s, the 200 KB event 5.4 to 6.3 s; even a 404 took 0.6 to 1.4 s through Access at that hour, so the run-to-run comparison with 2026-12-02 is loose). Two `email` erasures reached `archive-erased` in 9 minutes with the `delete` + `replace` pair each; the normalized-email case matched; subjects 404, bystanders 200; before snapshot expiry the subjects remained only in the two dropped data files, never in a manifest.

Found: **a table that R2 Data Catalog creates gets its own maintenance config with compaction enabled**, whatever the catalog-level setting (`GET .../r2-catalog/<bucket>/namespaces/<ns>/tables/<table>/maintenance-configs`). Turned off on `events` at 17:25Z, 30 minutes before its first eligible compaction (the only earlier run skipped compaction with one small file). The runbook's step 2a now covers the table. R2's maintenance runs lag the configured `1h` interval: one run in the table's first nine hours (10:39Z, expiry with nothing to expire), and none for at least 15 minutes past the next `next_eligible_at`.

Cost of the day (160 events plus the idle schedule) fits the free allowances; the fixed part is the cron schedule (424 `ListObjects` a day on the blob bucket, about 13,000 Class A a month). Catalog operations are not visible in the GraphQL datasets used.

## 2026-12-04 — Cloudflare run 1: R2 snapshot expiry verified

R2's maintenance ran at 18:39Z on 2026-12-03, 33 minutes past its `next_eligible_at`, and expired 5 of the 6 snapshots (`min_snapshots_to_keep` 1, `max_snapshot_age` 1h), keeping the current `replace`. It deleted the two data files the erasures had dropped, so the decode scan found neither subject in the 17 objects left; until then the subject values sat in those files for about 80 minutes after `archive-erased`, as with the store's own expiry. Reads through the API and the erasures' 404s held, and the store's 19:15Z housekeeping (hard retention, its own expiry, the orphan sweep) succeeded on the table R2 had expired, so the two expirers coexist. Section 11.4 has no open row left; R2's compaction stays unverified because it stays off (subject bounds in manifests).

## 2026-12-04 — Cloudflare run 1: account cleaned up

Owner-approved teardown of `cfv1` and the run's leftovers. The steps are in the runbook's section 10. Dropping the
`errtraq.events` table and the namespace came first, so no dangling catalog table survives. The buckets were emptied
(17 + 5 objects) and the saved destroy plan applied: 26 destroyed, empty state. Also deleted: the probe buckets
`errtraq-probe-1201` and `-1201b`. Their catalogs were inactive afterwards; the second still had `probe_cf02` with two
tables, dropped first with the account token. Then the two catalog tokens, the Access application `cfv1-api` and the
service token `cfv1-verify`. The account now holds no bucket, Worker, D1 database, queue, Access application or service
token. The only token left is the owner's Terraform token, `smoketesting`, which expires 2026-12-08.

Found: **the catalog vends the calling token's own R2 credentials**. The vended `s3.access-key-id` equals the catalog
token's id, and no session token comes with it. So the key exposed on 2026-12-03 was the read token's, and deleting that
token revoked it. There was no separate R2 API token to find. Not verified: the two erasure requests reaching `done`
(due about 2026-12-07); the stack went first.

## 2026-12-04 — `errtraq dev --write-env`: the local dev env file

`pnpm dev:local` runs `errtraq dev --stack stacks/local.ts --write-env .env.local`, which writes the DSN, JWT, API
target and development issuer to the repository-root `.env.local` (mode 0600, git-ignored). `pnpm seed:ui` reads it
with `node --env-file-if-exists`, and `packages/ui/vite.config.ts` loads it with `process.loadEnvFile` for `vite
dev`/`preview` only (shell variables win; its `VITE_*` values beat `.env.development`).

- **The flag cannot be called `--env-file`.** Node 26 took `node bin.js dev ... --env-file .env.local`, after the script
  name, as its own option and exited with `node: .env.local: not found` (exit 9). Avoid any CLI flag starting with
  `--env-file`.
- **Not Vite's own `.env.local`.** Vite loads `.env.local` in every mode, so `vite build` would bake the loopback
  issuer into a production bundle. Loading the root file from the config, gated on `command === "serve"`, keeps it out:
  checked with a build that has no trace of the dev port.
- Verified end to end with `ERRTRAQ_PORT=8797`: a bare `pnpm seed:ui` seeded 37 issues, the Vite proxy reached 8797, and
  `import.meta.env` carried the 8797 issuer and neither the DSN nor the JWT.

## 2026-12-04 — TODO sweep: stale items, archive grace floor, Redis timeout

`tackle-todos` over 136 open items and 15 code comments; the list is in
`.agents-workspace/tmp/consolidated-todos.md`. About 95 items are owner-run real-account checks or owner decisions and
were left alone. A read-only check found 7 stale: 4 code comments (the M2b "local module generation" lines, the M0b
CLI line, an M3 guard comment with no guard left, the M6g queue consumer note) and 3 `TODO.md` items (KV-2/KV-4 done,
no tracked DynamoDB stress runner, the ElastiCache 6380 port documented as unneeded). Fixed, with four Sonnet agents
reviewed and committed here:

- Workers archive: the native store's own snapshot expiry used `orphanGraceMinutes` raw, while only the cron sweep was
  clamped to the lease floor. The platform now computes the floor once and passes it as the `orphanGraceFloorMs`
  binding. The workers smoke now appends and reads through the native R2 archive in workerd.
- kv-redis TCP `requestTimeoutMs`. node-redis 6.4.0 has a native `timeout` plus `rejectInFlight`, which rejects a
  command already sent and discards the late reply, so no race is needed. A stall during the `HELLO` handshake is
  not covered (tracked).
- The Lambda cron handler throws on a missing or unknown job, so the Errors alarm fires; EventBridge's two retries
  of the no-op are accepted.
- The `rds-postgres` fixture owns the RDS Proxy log group.

Found on the way: `pnpm test:d1` had failed since df3b1a5 (schema version 9 updated one assertion of four); the
default `pnpm test` does not run it, so nothing caught it (fixed in dc30fc9). Flagged for the owner as design work:
DuckDB bearer and OAuth2 attach, project-settings retention validation, admin through RDS Proxy, a `hardErase` file
cap, the orphan sweep's per-tick bound, subject-index removal on archive, `roleUsers` checked against requirements,
alert last-fired time, and distinct-user counts.

## 2026-12-04 — kv-redis TCP: the open is bounded

node-redis 6.4.0's `connectTimeout` only covers the socket: once it connects, the timeout listener is removed and
the initiator (AUTH, `HELLO`, `CLIENT SETINFO`, and slot discovery on a cluster) has no limit, so a server that
accepts the socket and never answers left `connect()` and every command waiting on it hanging. `TcpTransport.open()`
now races `connect()` against `openTimeoutMs` (default `DEFAULT_OPEN_TIMEOUT_MS`, 10 s: the socket's 5 s plus one
command's 5 s), then destroys the client and reports `RedisTransportError("unavailable", "Redis connect timed out")`.
The next command opens a new connection. A refused AUTH still maps to access denied. `client.destroy()` during a
pending handshake does close the socket. A loopback test proves it, but the test server must `resume()` its sockets:
a paused socket never reads the FIN, so `server.close()` hangs. `openTimeoutMs` is a transport option only, not in the
stack config schema.

## 2026-12-04 — UI: stack-trace syntax highlighting, and a resource that unseated the event modal

Context lines are highlighted with highlight.js 11.12.0 (core plus eleven grammars, each a dynamic-import chunk;
nothing in the main bundle). Shiki was ruled out by the CSP: `style-src 'self'` blocks inline `style` attributes,
and even Shiki's CSS-variables theme emits them. highlight.js emits classes, coloured by `--syn-*` tokens.

Found: **never read a `createResource` below the issue route's modal.** `FrameRow` first loaded its grammar with
`createResource`. Clicking "Show all frames" rebuilt the rows, each new resource started pending (even with the
grammar cached), and the router's Suspense boundary re-rendered `main.page`; Solid's `reconcileArrays` then moved the
`<dialog>` (remove + insertBefore) to the same place. A moved modal dialog keeps `open` but leaves the top layer, so
it became `position: absolute` below the page. A plain signal set from the promise fixed it; the stack-trace e2e test
now clicks the label and asserts `:modal` (fails on the resource version, passes on the signal one).

Also: the long-running `vite dev` on 5173 stopped noticing file edits partway through, so a browser A/B against it
served stale modules. A fresh build plus the e2e runner was the reliable check.

## 2026-12-04 — Sweep of the code-only TODOs (13 work units)

The owner asked for every TODO that needs no cloud account. Decisions taken with the owner first: dead letters get
both a replay command and a depth check; `event:read` implies the new `org:read` and `project:read`; MySQL gets all
four parts; alert-rule edits become a conditional `ProjectRepo.put`. Sonnet subagents implemented, in two waves so no
two touched the same files; Claude reviewed and committed each.

- Committed: derived tags (ebda643), unauthenticated vendored NATS (b6c98d1), Lambda API compression (8013f44),
  byte-aware Firestore groups via `RecordGroupTooLarge.fitCount` (d8d595f), archive suites (4e58418; the manifest
  LRU already existed, its accounting now counts parsed heap bytes), the events filter syntax (e1380df), `errtraq
  cloudsql retire-user` (0506a0f), ranged ZIP reads (478211e), scopes (5518640), MySQL IAM (4c56c53), the conditional
  put with migration 10 (19b12cd), dead letters (e82eba5), MySQL Hyperdrive and FULLTEXT with migration 11 (622ce0f).
  kv-redis pool tuning was closed as unneeded (one pipelined connection, no blocking commands).
- Scopes: the agent kept issuer client ceilings strict; Claude changed `resolveTokenGrant` so a client may request a
  scope its ceiling implies, since that only narrows the token and follows the owner's "old implies new".
- Hyperdrive pools MySQL connections without session state (Cloudflare documents transaction mode for Postgres; MySQL
  is undocumented). The Hyperdrive mode sets no session variables, reads matched rows from the OK packet's info text
  instead of trusting `CLIENT_FOUND_ROWS`, keeps the query cache off (writes do not invalidate it), and refuses to
  migrate through the pooler. Direct MySQL modes are unchanged.
- PlanetScale was not built: `@planetscale/database` is not in the offline pnpm store. M7 decision D8 (PlanetScale
  out) is marked reversed at the owner's request.
- `textSearch` had no meaning before: every store reported false and no port method used it. It is now
  `IssueQuery.text` (whole words or prefixes of title and culprit), contract-tested for declaring stores; MySQL is the
  only one.
- The Cloudflare DLQ dry run pulls and releases, which costs each message one of its 100 attempts (no depth API).
- Gate on the combined tree: typecheck and lint clean (3 old CSS warnings), `pnpm test` 5264 passed, `pnpm test:d1`
  138, workers smoke both PASS. `pnpm e2e:ui` 28 of 30 at first: the filter test's `a*`-is-refused step was stale
  (fixed); the keyboard neighbour test is a pre-existing flake (it also fails on cd7bb3f, checked in a throwaway
  worktree).
- Found: `scripts/check-layering.mjs` checks only TypeScript's root files, so imports reached through another file are
  never checked (tracked).

## 2026-12-04 — UI: phone layout, and a breakpoint the cascade overrode

- At 390px every page scrolled sideways: the header did not wrap (the identity row ran ~120px past the edge), and the
  issue list put titles one letter to a line. The old `@media (max-width: 640px)` block for `.issue-row.has-select`
  came *before* the desktop `.issue-row.has-select` rule of equal specificity, so the desktop six-column grid won on
  phones whenever the user could write. Phone rules now live in one `@media (max-width: 640px)` block at the very end
  of `styles.css`; keep new narrow-screen overrides there rather than next to the rule they override.
- Phone issue rows use named grid areas (title and count, then times, sparkline and level). The project events table
  got the same `min-width: 42rem` as the issue's events table, so it scrolls inside `.scroll-x` instead of squeezing
  the Issue column. The event modal spans the screen below 640px.
- How it was checked: a throwaway Playwright spec under `.agents-workspace/tmp` that reuses `e2e/global-setup.ts`,
  screenshots each route, and reports `scrollWidth` against the viewport; 390 and 720 wide both report no page
  overflow. The keyboard-neighbour e2e flake showed up once more in a full run and passed on the rerun.

## 2026-12-04 — Supabase and libSQL local lanes

- Supabase transaction pooler (Supavisor 2.9.13, `supabase start` with `[db.pooler] enabled = true`, mode transaction):
  the Postgres store does NOT break. The whole active store contract (70 cases), concurrent migration through two
  pools and grouped writes through two pools pass. Reasons it works: the only lock is `pg_advisory_xact_lock`
  (released with its transaction; a Kysely transaction holds one server connection throughout), the store keeps no
  session state, and `pg` sends parametrized statements unnamed (a named statement also worked on 2.9.13, so even
  Supabase's "no prepared statements" sentence is not true of that version). The premise was checked: a `set_config`
  made by one client was visible to a second client, and the second could `pg_advisory_unlock` the first's
  session-level lock, so the lane really is transaction pooling. The one real difference: Supavisor accepts and
  ignores startup parameters (`show statement_timeout` answers 0 with `statement_timeout=30000` in the startup
  message), so the server-side bound silently vanishes. Hence the guard became `isSupabaseTransactionPooler` and
  `create` passes `viaProxy: true` (no startup options, client-side `query_timeout`) for a Supabase host on 6543. A
  local pooler (127.0.0.1:54329) is not detected by host; the integration test passes `viaProxy` itself. Not checked:
  a hosted project (Supavisor version unknown), TLS, per-role users and IAM modes through the pooler.
- Because Supavisor ignores the `options=-csearch_path` startup option, the pooler test cannot give each case a
  schema; it recreates schema `public` over the direct connection before each case (loopback only, enforced).
- Supabase Storage (storage-api v1.84.19) through `blob-s3` passes `blobStoreContract` except two cases. (1) It
  appends `; charset=UTF-8` to a stored `text/plain`: the contract now compares the media type without parameters
  (`BlobContractOptions`, shared by every adapter). (2) It accepts only a small ASCII key set: `%`, `#`, `~` and
  non-ASCII fail with `InvalidKey`, and `! * ' ( )` fail SigV4 verification (403). The non-ASCII ordering case is
  skipped with `asciiKeysOnly`. The real incompatibility was in core, not `blob-s3`: ingest staged envelopes under
  `envelopes/<project>/<encodeURIComponent(receivedAt)>/...`, so every key held `%3A` and Supabase refused every
  ingest write. `timestampKeySegment` (core `blob-key.ts`) now keeps an ISO timestamp literal for the envelope and
  the manifest keys; `decodeURIComponent` in `recoverStagedEnvelopes` reads both forms, and a test keeps a `%3A` key
  readable. Still open: the archive overflow manifest key carries `%2F` (see TODO.md). Bucket creation and deletion
  work over the S3 API on Supabase.
- `pnpm test:supabase` starts the stack through `npx supabase@2.122.1` from `.agents-workspace/tmp/supabase-lane`
  (project id `errtraq-test`, services gotrue, realtime, imgproxy, mailpit, postgres-meta, studio, edge-runtime,
  logflare and vector excluded) and stops it with `--no-backup` unless it was already running. A cold start pulls about
  a dozen images and takes several minutes under Colima; the local S3 key pair is the fixed one `supabase status`
  prints. The per-case timeout of the pooler file is 30 s (5 s timed out once while the machine was busy).
- libSQL: `pnpm test:libsql` on sqld (image `ghcr.io/tursodatabase/libsql-server`, pinned by digest, the same
  server `turso dev` wraps) passes 135 of 135. `pnpm test:libsql-workers` (new; `scripts/libsql-workers/`) bundles
  `store-sql/libsql` for Workers with the CLI's esbuild and runs it in workerd on Miniflare against that sqld: the
  adapter's `create` (value-delivered token optional), two migrations, an idempotent `recordEvent`, four racing copies
  of a ten-event group, two competing compare-and-set writers (one `VersionConflictError`) and a batch rollback
  through a failing trigger all behave as under Node. No `nodejs_compat` is needed, and workerd reaches the loopback
  sqld over plain `fetch`. The entry imports `@libsql/client/http`, a store-sql dependency, so the esbuild call sets
  `NODE_PATH` (the scripts tree has no such dependency, and the root should not gain one). Both libSQL lanes refuse a
  non-loopback server unless `ERRTRAQ_TEST_LIBSQL_WIPE=1` (every case drops all tables) and read a token from
  `ERRTRAQ_TEST_LIBSQL_TOKEN`; the sqld startup moved to `scripts/libsql-sqld.mjs`, shared by both lanes.
- Not done: the real Supabase project and Turso database runs (owner-run, TODO.md). `pnpm test` showed one failure
  unrelated to this work, `scripts/helm-check.test.mjs` (golden "split" differs because another session has `infra/`
  and chart edits in the tree).

## 2026-12-04 — Second sweep: layering, CI, MySQL secret roles, KV slots, cron and notifier least privilege, Access hostname gate

- Layering: TypeScript names a source file by the path it was first reached through, so a root that another root
  imports comes back as an absolute path. Comparing it with the collected relative paths skipped 388 of 843 files
  under `packages/`. `rootSources` (`scripts/layering.mjs`) compares resolved paths; checking everything surfaced 41
  intended imports that are now allow-listed (core's declared pure-JS packages, core subpath entries for core and
  http, `kysely` and `@libsql/client/http` in Workers-reachable adapter code). The CLI is exempt from the
  platform-import rule because it is the one package that builds and bootstraps platforms; CLAUDE.md still says
  nothing imports from a platform (TODO.md).
- MySQL `secret`-mode role users (44ec7d0): the password goes into a string literal in `create user ... identified
  by`, because client-side escaping is not safe under `NO_BACKSLASH_ESCAPES`, so a role password must be printable
  ASCII without `'` or `\` (checked after percent-decoding the URI). Error 1227 (no `CREATE USER`) is tolerated, as
  the operator may have created the users; a `GRANT` to a missing user is 1410 and reports `user-missing`. `SHOW
  GRANTS FOR` another user needs `SELECT` on the `mysql` schema, so existing users are not inspected. `keys` is a
  reserved word in MySQL: the IAM integration test had it unquoted since 4c56c53. `mysql.integration.test.ts` takes
  minutes against mysql:8.4; that is not a hang.
- kv-redis binding names are chosen by the adapter and read by its `create()`, so scoping the durable slot's
  bindings keeps the adapter-facing name in `Binding.adapterName` and changes only the delivered name. A binding is
  renamed (`ERRTRAQ_DURABLE_<name>`) only on a collision and only if it is `slotScoped`; any other collision is still
  a validation error. `roleUsers` validation is generic (`InfraDescriptor.roleCapabilities` against
  `accessRequirements`) and applies only to roles that have a function of their own. Memorystore
  `persistence_config.mode` is one of RDB or AOF; the block must precede `desired_auto_created_endpoints` because
  `scripts/infra-security-contract.test.mjs` pins the text `}\n  depends_on`.
- Cron least privilege (6add673): a blob purpose is an IAM and descriptor concept only (the blob runtimes apply one
  prefix list to every purpose), so the earlier note that a separate purpose needs a second binding in the blob-s3
  runtime was wrong. Requirement rows can be conditional on what the adapters declare (`cron-store-scoped`,
  `cron-blob-purpose` and their complements). What cron needs per task: staged-recovery read and list on
  `envelopes/`; `bundle-cleanup` deletes under `artifacts/` and keeps its cursor under `cron/`; retention needs store
  read and delete only; only the erasure worker needs the generic store write. `LeadingKeys` conditions exist on
  table statements only; an index `Query` is confined by the index ARNs, because `LeadingKeys` on an index query is
  unverified.
- Alert last-fired time: owner decision 2026-12-04: the key `alert:last:<ruleId>` is durable, and
  `alerts.lastTriggered` supports both ways. `when-reachable` (default) leaves the notifier outside the VPC when the
  durable KV requires it, `always` joins it and warns about a NAT. The runtime plan's derived `lastFired: false` stops
  the runtime falling back to `store.kv`. DynamoDB `kv-write` is PutItem and UpdateItem on `KV|*`: a KV `put` is one
  PutItem, and `increment` is GetItem then UpdateItem (the GetItem falls under the durable read). A role that holds
  the store `write` does not also get `kv-write`.
- Cloudflare Access gate (f20ed3c): the Cloudflare app hands the routed host to Hono as the bindings
  (`app.fetch(request, { hostname })`), which `proxyTrusted(c.env)` receives; `proxyTrusted` returning false ignores
  the proxy source (the request falls through to the Bearer JWT), it does not refuse. errtraq does not provision the
  Access application, so the covered hostname is taken to be `exposure.api.hostname`.
- Pitfall: `pnpm exec vitest run -u <file>` treats the file as the value of `-u` and rewrites every snapshot in the
  repo; put `-u` after the file list. Two agents hit this; the snapshots were checked before commit.

## 2026-12-05 — Archive overflow manifest key without `%`

- The key was `archive-overflow/<enc(projectId/seq)>-<enc(owner)>-<n>.json`; `encodeURIComponent` put `%2F` in it (and
  would put `%` in any owner with a special character), which Supabase Storage refuses. It is now
  `archive-overflow/<projectId>/<seq>-<owner>-<n>.json` (`overflowManifestKey`, exported from core). A project id is
  `/^\d+$/` and not `0`, so the id and `seq` go in literally and the id becomes its own path segment; the owner is
  free-form (`newOwner`), so it is escaped with `_` plus two hex digits per UTF-8 byte for anything outside
  `[A-Za-z0-9.-]` (`_` included, so it is injective: two owners never collide on a nonce key). `%` and `~` could not be
  the escape character (both refused by Supabase), and `timestampKeySegment`'s fall-back to `encodeURIComponent` does not
  fit an arbitrary owner. Nothing orders manifest keys, so the layout needs no ordering.
- `manifestProjectId` reads both forms (`^(\d+)/[^/]+$`, else the legacy `%2F` split), so manifests already written are
  still listed, attributed and swept by housekeeping. `archive-overflow/` is outside the orphan-expiry prefixes, so that
  job never touched either form (the existing test keeps `archive-overflow/m` alive).
- The contract-level assertion lives in the archival suite (every manifest key put during a run matches
  `[A-Za-z0-9._/-]` and attributes to its project), which runs on every active store, rather than behind
  `asciiKeysOnly` (a blob-store contract option that only skips the non-ASCII ordering case).

## 2026-12-05 — MySQL secret-role roots and helm-check coverage

- helm-check's chart mutation `shared-database-secret-for-every-workload` is also caught by the older "secretKeyRef set differs from
  values" assertion, so a green mutation run does not prove `assertRoleUsers` works. Importing `helm-check.mjs` runs the whole check,
  so the function moved to `scripts/helm-role-users.mjs` and `scripts/helm-check.test.mjs` drives it with hand-made pods (both
  engines, each failure message). A fixture's `roleUsers` engine also asserts the other engine's names are absent, since the role
  checks pass vacuously on a release without role credentials.
- The AWS root for the Postgres secret roles had no independent secret-read assertion (only the view-derived `expected_secret_reads`);
  `aws-mysql-roles` and `postgres-secret-roles` now share one in `infra-roots.mjs` (`SECRET_ROLE_ROOTS`), compared as sets because
  the module's order follows the binding order. Mutation operations are shared between engines (`roleSecret` in `infra-mutate.mjs`,
  prefix `pg-` or `mysql-`); `INFRA_MUTATE_ID='mysql-secret|pg-secret' pnpm infra:mutate` runs just these 24 (24 of 24 detected).
- Shell pitfall: `pnpm --filter <pkg> test` printed nothing here (and wrote no snapshot); `npx vitest run <file>` from the root worked.

## 2026-12-05 — CI's first green attempt: NATS pull requests, Terraform provider cache, Helm goldens

- **queue-nats lost messages for `ack_wait`.** `JetStreamTransport.fetch` returned a batch 15 ms after its first message by closing
  the pull request client-side (unsubscribing its inbox). The request stayed open on the server until it expired (5 s), and a
  message the server sent on it before the unsubscribe landed went nowhere until `ack_wait` (60 s by default) redelivered it.
  Nothing was logged. It hit batched consumers (`ingest`, batch 10) under a steady trickle; grouped partitions fetch one message,
  so their request is already filled when it closes. The standalone-nats e2e test (two processes, 20 envelopes) failed about one
  run in three, always `[10, 9]` after its 60 s wait. Fix: one open pull request per consumer, read to its end in the
  background; a fetch takes what it delivered and opens a new request only once the old one has ended (filled or expired), so
  nothing is ever sent into a closed inbox. Messages delivered but not handed out are nak'ed on abort and on `close()`.
  A first attempt (keep reading the old request, hand late messages to the next fetch) let a fresh request and the old one wait
  side by side, so late messages waited for the fresh one's 5 s expiry and the redelivery contract tests timed out.
- The NATS contract suite runs with `ackWaitSec: 5`, which hid the loss inside its 20 s polls. The regression test uses
  `ackWaitSec: 60` and a 200-message trickle around the batch window; it failed 3 of 3 on the old transport. A trickle of a few
  messages 100 ms apart does not reproduce it: the server stops using a request once the unsubscribe arrives, so it takes a race.
- **`infra-validate` with `-plugin-dir`.** When a module's family provider was in the plugin cache, `terraform init` ran with
  `-plugin-dir` (the cache as the only source), so a second provider absent from the cache (`hashicorp/random` for
  `aws/elasticache`) failed init. It passed locally only because the local cache already held `random`. Now a generated CLI
  config (`TF_CLI_CONFIG_FILE`) takes the family provider from the cache as a `filesystem_mirror` and everything else `direct`.
  Dead end: falling back to a plain online init with `TF_PLUGIN_CACHE_DIR` re-downloaded the 760 MB AWS provider into the cache
  (Terraform does not trust cache entries without a lock file), and on macOS the first start of the freshly written binary
  missed the plugin handshake ("Failed to read any lines from plugin's stdout"); the same binary started fine a minute later.
- **Helm goldens are Helm 4 output.** The main CI job ran `pnpm test` (which includes the chart checks) without `setup-helm`, so
  the runner's own Helm rendered them and every golden differed. That job now pins v4.2.2, and `helm-check.mjs` prints the Helm
  version and skips (neither compares nor rewrites) the goldens under another major. Not confirmed which Helm the runner has;
  downloading a Helm 3 to reproduce was refused by the sandbox.
- The libsql-workers lane runs alone on a fresh checkout, where nothing had created `.agents-workspace/tmp`; its test now creates
  it before `mkdtemp`. About 30 other tests `mkdtemp` there too and rely on something earlier creating it.

## 2026-12-06 — infra-validate: the generated roots need the registry too

The first CI run after 7093371 still failed in "Terraform modules and Helm chart": the module pass was fixed, but the
generated roots (AWS, Google, Cloudflare) kept `-plugin-dir`, so their `hashicorp/random` had to be in the cache.
Locally it always was, from earlier runs; on CI the module pass installs `random` from the registry without caching it
(the mirror config drops `TF_PLUGIN_CACHE_DIR`). The generated roots now use the same mirror CLI config
(`initFromCache`). Reproduced locally by moving `random` out of the plugin cache: the full `pnpm infra:validate` then
passes (exit 0). Lesson: to test a cache fix, run with the cache in CI's state, not the developer's.

## 2026-12-06 — Grafana through the official Sentry data source (GF-a to GF-d)

Owner decisions (GRAFANA_PLAN.md): answer `grafana-sentry-datasource` rather than write a plugin; event counts per issue
only; one project per query. Non-obvious facts from the plugin's source (main, 2.2.12), all confirmed by `pnpm
e2e:grafana` against Grafana 11.6:

- The Issues query always sends `limit=10000` and never pages; Errtraq's strict 1..100 page size made every issue panel
  a 400. The organization routes now accept up to 10000 and serve 100, as Sentry does.
- It sends `start`/`end` as `2006-01-02T15:04:05` with no zone (UTC); `Date.parse` reads that in the server's local
  zone, so every route now appends `Z` to a zone-less time. Caught by the replay test only on a machine not in UTC.
- events-stats is parsed by a generic walker: every object with a `data` array is a series named by its key path,
  `order` and `start`/`end` are ignored, timestamps are Unix seconds, each cell must be `[{"count": n}]` (an empty
  inner array panics the plugin), and every series reuses the first series' timestamps, so all series must be aligned.
- Errors reach the panel as `<status> <detail>` from a `{"detail": ...}` body, so refusals are readable in Grafana.
- `GF_INSTALL_PLUGINS="grafana-sentry-datasource 2.2.12"` installs the pinned plugin on Grafana 11.6; the container
  reaches `errtraq dev` (bound to 0.0.0.0 for the run) through `--add-host host.docker.internal:host-gateway` on Colima.

## 2026-12-06 — Errtraq's own Grafana plugin (GP-a to GP-e)

The official Sentry plugin cannot forward the Grafana user's token (2.2.12: `pkg/sentry/client.go` always adds the
stored `authToken`, and it never enables the SDK's header forwarding), so the owner chose our own plugin. Findings:

- Grafana hands a backend plugin the user's tokens as `Authorization` and `X-ID-Token` (`backend.OAuthIdentity*`
  constants, `req.GetHTTPHeader`) when the data source's `jsonData.oauthPassThru` is true; the plugin sets the Bearer
  itself. A Grafana-local user (`admin`) has no OAuth token, so it is treated like an alert rule: the API token.
- Vite 8 (Rolldown) writes no AMD. A UMD `module.js` with Grafana's packages external loads fine: its wrapper takes
  the `define.amd` branch under Grafana's SystemJS (proven by the editor rendering in the lane).
- `@grafana/ui` declares no `@types/react`, so its types resolved to the workspace's hoisted React 19 types (from the
  docs site) and clashed with React 18's; a `paths` entry for `react` in the plugin's tsconfig fixes it (no override).
- In `/api/ds/query`, one server-side expression in a request sends every query of that request through the
  expression engine, which refuses table frames ("input data must be a wide series"): test tables and expressions in
  separate requests.
- Grafana answers a page load without a session with a redirect to `/login`, not a basic-auth challenge, so Playwright's
  `httpCredentials` do not sign in; the lane uses the login form.
- Grafana's generic OAuth in a container needs two views of the provider: `auth_url` on the host's loopback (the
  browser) and `token_url` / `api_url` through `host.docker.internal` (Grafana's server); the issuer stays the loopback
  URL, which Errtraq on the host verifies.

## 2026-12-06 — GA-a: the GCP archive run tooling

Built offline (implemented by a Sonnet subagent, reviewed and gated by Claude): `scripts/gcp-verify/archive.mjs`
(`seed`, `state`, `read`, `catalog`, `files`), `stack.mjs --archive [--erasure]`, the archive categories in
`inventory.mjs` and `logs.mjs --only archive`. Nothing ran against Google Cloud. Findings:

- The archive worker logs no wall time or memory, only `Archival run finished {projectId, batches, rows, lagMs,
  continued}`; A7 takes wall time from Cloud Run's request log and memory from Monitoring. If the matching proves
  unreliable in the run, add a duration field to that log line rather than refining the matching.
- The probes impersonate the api and archive service accounts, a grant `GCP_ARCHIVE_RUN_PLAN.md` did not list; the
  plan's "Tooling as built" section now names it.
- `GcsWarehouseBlobStore` is not exported from `archive-iceberg`; the tooling reads the warehouse through
  `GcsBlobStore` with `gsLocationMapper` instead of widening the package's exports.

## 2026-12-06 — GCP archive run 1 (lakekeeper-firestore, Cloud Run archive role)

First real run of the Google Cloud archive (`GCP_ARCHIVE_RUN_PLAN.md`), project errtraq-sandbox, asia-northeast1, owner
approving each step; stop time moved to 21:00, no spend limit set (owner's choice). Catalog image from
lakekeeper-firestore e567dd6 (Cloud Build, 14.5 min); Errtraq images from clean worktrees at b19948c, then 43e1c92 (the
fix below), then 43e1c92 with `--erasure`. Results, all PASS in the end:

- A1: 34 catalog indexes READY before the first call; the first apply took 54 min, nearly all Firestore index builds.
  The datastore.user condition holds (archive and api accounts 403 on the catalog database; catalog account 200 there,
  403 on the store database).
- A2: catalog 403 for no token, the operator and the consumer account; 200 for archive and api once the warehouse exists
  (before that 400/404, which the probe first misread as a failure).
- A3/A4/A5: warehouse and table (v3) created on first use; push to the internal-ingress archive service and Scheduler
  both work; 1,000 rows archived in one append, hot rows and the overflow blob gone; archived reads ~1 s through the API,
  the 210 KB overflow payload whole.
- A7: 20,000 rows in 3 batches in 48 s; runs stop near 60 s and continue (62 % of the 100 s timeout at most); memory
  10 to 18 % of 1 GiB.
- A6: erasure by email went received -> active-purged -> archive-erased (the engine rewrote at once, no wait in
  archive-masked) -> done after confirm-drain; one snapshot left; `files` found the subject in 0 of 297 objects and the
  kept user in 96.
- A8: destroy 208 resources in 26 min; secrets, image repository, build and operator accounts, the Cloud Build staging
  bucket removed; inventory empty. Left on purpose: enabled APIs, the owner's pre-existing project-level token creator.

Findings:

- Product bug, fixed in 43e1c92: the archive worker took its own 50,000-row batch bound unless the platform passed the
  store's; only Cloudflare did, so on Cloud Run a backlog above the native store's 10,000 rows failed every run
  (BatchTooLargeError) and wedged the project's archival. The worker now takes the smaller of its limits and
  `ArchiveStore.batchLimits`; regression test in the archival suite.
- Archival is not watermark-gated: rows seeded behind `archivedThrough` were still archived (by the scheduled tick that
  ran while the seed was writing, in 92 small appends); the watermark only moves forward.
- Secrets read by Cloud Run must be UTF-8 text; 32 raw random bytes failed every read with a bare `SecretReadError` and
  dead-lettered one ingest envelope before a base64 version fixed it. Docs now say so; the error should carry the cause
  (TODO).
- Tooling fixes found by the run: image.mjs needs a CLOUD_LOGGING_ONLY config under a custom build account (a6b1150);
  archive.mjs must deliver allowedPrefixes to the real GCS stores (c73889b) and read as the api account, not
  ERRTRAQ_GCP_IMPERSONATE_SA (f4752bd); check details now match PASS/FAIL. The run CLI must load the stack from the same
  worktree it was built in (two core copies otherwise). `errtraq infra generate` only writes inside its repository, so
  moving to a new worktree meant carrying the Terraform state over (backup kept, old copy retired).
- Process: the owner had to ask for a reschedule decision; see memory "flag a shrinking run window".

## 2026-12-07 — Docs review: flattened sidebar, per-adapter and per-command pages

- Fumadocs `"...folder"` in the root `meta.json` lists a folder's pages under the section separator instead of a nested
  folder of the same name; the folder's `index` page then shows as its own entry, so those index titles read "... overview".
- A `|` inside inline code in a GFM table cell still splits the cell; in MDX the remainder (`<read|...`) then fails as a
  JSX tag ("Unexpected end of file in name"). Spell out alternatives instead of `<a|b>` in table cells.
- Kubernetes mTLS: only the token issuer accepts client certificates today. No adapter takes a private CA or client
  certificate for PostgreSQL, MySQL, Redis/Valkey, NATS or S3, and the chart has no extra volumes/env to mount one
  (`docs/content/docs/kubernetes/mtls.mdx`). The plain-header oauth2-proxy preset is refused on Kubernetes (`TODO(K8s-e)`).
- `/docs/grafana-plugin` no longer exists (folded into `/docs/grafana#errtraq-data-source-plugin`); the static export
  cannot redirect, so links in already published plugin release notes break.

## 2026-12-07 — In-browser demo (B1 to B5)

Built per `.agents-docs/BROWSER_DEMO_PLAN.md` (backend and front end by two Sonnet subagents in parallel against a fixed
`DemoBackend` interface; reviewed, gated and committed by Claude): store-memory and blob-memory adapters,
`platform-browser`'s `createBrowserBackend`, and `packages/demo` (UI iframe, Sentry-instrumented shop, xterm + just-bash
terminal), published at `/demo/` by the docs workflow. Findings worth keeping:

- The Sentry browser SDK looks for a pristine `fetch` and bypasses a patched global one; the shop passes the shimmed fetch
  to `makeFetchTransport` and drops the Dedupe integration so a burst of identical errors is not collapsed.
- Requests and responses crossing a same-origin iframe boundary misbehave with Hono (`instanceof` across realms): the shim
  rebuilds the Request in the parent and the Response in the iframe.
- just-bash resets env and cwd on every `exec()` (only the filesystem persists) and has no `curl` without network
  configuration; the terminal carries env/cwd from each result and registers its own `curl` that only reaches the backend.
- Behind a base path the outer Hono app needs `strict: false`; `publicApiUrl` must be a bare origin while `ingestUrl` may
  carry the path; posting alert rules needs the `If-Match` ETag even from a seed.
- GitHub Pages takes one artifact per site and honours only a root `404.html`, so the demo is copied into the docs export
  and a deep-link reload inside the UI iframe is not served there (the shell shows a notice instead of nesting).
- just-bash 3.6.1's two native compression builds (`@mongodb-js/zstd`, `node-liblzma`) are denied in
  `pnpm-workspace.yaml`; the browser never loads them.

## 2026-12-07 — Cloud Run web front: IAP for people, Bearer JWTs for machines

Owner request: separate Cloud Run services for the web UI and the API, so the API works with API keys while people
sign in through IAP. Implemented by Claude (this session), owner-directed; closes the G-ui TODO on IAP blocking JWT clients.

- Cloud Run's only built-in browser sign-in is IAP itself (directly on the service, no load balancer), and it replaces
  the caller's identity before Cloud Run IAM or the app; the docs describe no bypass for an application Bearer token.
  So the split is two services, not a header trick. The owner chose forwarding with IAP on the UI service over a static
  UI service with in-app sign-in (which would drop IAP).
- Platform setting, not a core role: `ui: { directory, service: "web" }`. A web front holds no adapter, grant or queue,
  so a new `FunctionRole` would have rippled through every platform for nothing. The module adds `<stack>-web`
  (`/app/web/index.mjs`, a service account without grants); `errtraq build` bundles it and records it as artifact `web`,
  so a later build without the front removes it like any other function. Function id `web` is refused.
- `publicApiUrl` keeps the API's own origin: the chunk-upload URL it builds must be reachable without IAP, and the UI reads
  only the cursor of `Link` headers. The notifier links to the web front instead; its URL is the deterministic run.app
  form, computed in the module so the API and notifier do not depend on the web front's resource (a cycle otherwise:
  the front's environment needs the API's URL). Not yet checked against a real project.
- The front asks for `identity` encoding: Node's fetch decodes a compressed body but keeps `Content-Encoding`.
- Found on the way: every CI lane failed since the demo push (7d24c08) because `packages/testing` extends
  `MemoryBlobStore` from the new `blob-memory` package without a tsconfig reference; `tsc -b` built it before the
  dependency's `dist` types existed. Local runs passed on stale `dist`; a clean build reproduces it (fixed in d6f1564).

## 2026-12-07 — statsPeriod lists and scoped cursors

- Event cursors are scoped to every query filter, `from` included (`eventCursorScope`, `federationScope`). A
  `statsPeriod` list resolves `from` as now minus the period on each request, so its second page always failed with
  "Invalid cursor"; it went unnoticed because the tests' lists fit one page and the demo's last 24 h does too. Fixed
  in the HTTP layer only (f959c48): a `statsPeriod` list's cursor wraps the store cursor with the start its first page
  resolved, scoped to the period string, so the store contract is unchanged and Sentry clients that follow `Link` work.
- The issue list has the same shape on the client side: a last-seen preset is now `range=` in the URL, resolved to a
  `start` when the first page loads and carried in the page param, so later pages ask for the same range.

## 2026-12-07 — Release setup: packages, the UI build and the chart

- Owner decisions: MIT (copyright 2026 Moriyoshi Koizumi); GitHub Packages for npm; the UI built in the user's project
  by an `errtraq` subcommand rather than published prebuilt, since its `VITE_ERRTRAQ_*` settings (and the CSP built from
  them) are compiled in.
- The version comes from the tag in the release workflow; the repository's packages stay at `0.0.0`. The Helm chart is
  packaged at the same version (chart and app version) and pushed to `oci://ghcr.io/moriyoshi/charts`.
- `@moriyoshi/errtraq-ui` ships its source with Vite as dependencies and a plain-JS `./build` export (a string export
  with `build.d.mts`, which `check-exports` accepts). It is an optional peer of the CLI, resolved from the project first:
  with pnpm the CLI's own `node_modules` holds only declared packages.
- `vite.config.ts` fills the CSP's `connect-src` from `process.env`, but Vite gives `.env` files only to the app, so a
  `.env` API base used to reach the bundle and not the CSP. `buildUi` loads the files into the environment first.
- `pnpm` copies the root `LICENSE` into each packed tarball; `verify:packaging` now requires it.

## 2026-12-07 — One prebuilt UI, its shell rendered once (reverses the UI decision above)

- Owner decisions (after `UI_BUILD_ERGONOMICS_PLAN.md`): publish `@moriyoshi/errtraq-ui` prebuilt before the first tag;
  no compatibility to keep (`uiDirectory`, `errtraq ui build` and the user-facing `VITE_ERRTRAQ_*` are gone); settings
  in `index.html`, no separate file; Lambda never interpolates on demand. Implemented as section 4b: the shell is rendered
  once by whatever holds the values (Terraform's `ui-shell.tf`, `infra generate` for Kubernetes, the standalone process at
  start), and servers send it as given.
- Biome parses a `<script type="application/json">` body as JSON, so a bare `__ERRTRAQ_CONFIG__` placeholder failed
  lint; the placeholder is the JSON string `"__ERRTRAQ_CONFIG__"`, which the renderers replace quotes included.
- Terraform's `jsonencode` sorts keys and escapes `<`, `>`, `&`, U+2028 and U+2029 (checked with `terraform console`);
  `canonicalUiJson` does the same, and `ui-shell-parity.test.ts` compares the bytes of both renderers on five documents
  (skips without terraform). HCL conditionals refuse branches of different object types, so `ui-shell.tf` builds the
  document with filtered `for` expressions and `merge` (`merge` ignores a null `ui_config`).
- Cloud Run modules had no build path; the UI anchors on the API service's artifact path (`ui_build_anchor`), which
  `infra generate` already resolves for Cloud Run bundles, and `infra generate` now verifies the UI copy there too.
- Cloudflare no longer needs the `ASSETS` binding: `/` and `/index.html` run the Worker first and it sends its
  `ERRTRAQ_UI_SHELL`; navigations without a file get the same. The Miniflare routing suite passes with the new rules.
- Kubernetes values carry the shell as an env value (the YAML writer quotes every string as JSON); `infra generate`
  reads it from the build's `ui/site/index.html`, so the template's asset names match the image.
- The docs subagent flagged a design gap: oauth2-proxy option B (`issuers` with the proxy's ID token, no `proxyAuth`) now
  gets a token-mode UI with a login page; the docs recommend option A (`proxyAuth`) for people.
- A global `errtraq` cannot run a project's stack by itself: the stack imports the project's
  `@moriyoshi/errtraq-core`, and the CLI refuses a stack that loads another copy. The `errtraq` bin is now a launcher
  (`src/errtraq.ts`) that hands the command to the nearest project's `node_modules/@moriyoshi/errtraq-cli` (found by
  walking up; the package does not export `./package.json`, so no `require.resolve`), which then finds itself and runs
  `bin.js`. The docs install the CLI globally and drop `pnpm exec`; `verify:packaging` runs the repository's launcher in
  the throwaway project to prove the hand-off.

## 2026-12-07 — The UI shell template is pinned by hash in the generated root

- Gap found on review: Terraform reads `<build>/ui/site/index.html` with `file()` at plan time, after `infra generate`
  verified the build. A rebuild in between is unchecked; on Cloud Run (image pinned by digest, built earlier) that would
  ship a shell naming scripts the image does not have. Lambda, CloudFront and Cloudflare read assets and template from
  the same build directory at plan time, so only the template needed pinning.
- New infra reference kind `buildValue("ui-shell-template-sha256")` (core `BuildValueRef`, platform inputs only),
  rendered by infra-gen from `GenerateOptions.buildValues`; the CLI fills it from the verified UI manifest
  (`--allow-missing-artifacts` writes an all-`A` placeholder digest that fails the plan).
- The check lives in `ui-shell.tf` as `terraform_data.ui_shell` preconditions (hash, each placeholder exactly once).
  A module `output` with a precondition also fires at plan (checked: unused child-module outputs are evaluated), but
  adding an output breaks the "declares exactly its HCL outputs" platform contract, so a resource carries it.
- `base64sha256(local.ui_shell_template)` equals the manifest's `contentHash` because `file()` requires UTF-8 and
  hashes the same bytes. `errtraq build` now also requires each placeholder exactly once.

## 2026-12-09 — Fixes for the real-AWS release findings

- DynamoDB protection switch: two `moved` blocks may not share a target ("Ambiguous move statements"), but a chain may
  (`production[0]` → `disposable[0]`, then `disposable` → `store_metadata`): checked on Terraform 1.15 for both old
  states. `prevent_destroy` must be a literal and is a plan-time refusal, so production protection is now a separate
  `terraform_data.production_guard` with no real object; it `depends_on` the item so a `-target` destroy of the item
  or table pulls it in and is refused. Leaving production is still an explicit `state rm`, now of a no-op object. A
  conditional `removed` block cannot express "forget only in disposable mode" (the resource must be absent from config),
  and the generator stays declarative, so it does not emit one either.
- Kubernetes quick start: a `pre-install` hook runs before any release resource, so with the subcharts it can never
  succeed. Forcing a non-hook Job whenever a subchart is on would break the lane's upgrade-through-hook step (the
  services exist by then), so the rule is `.Release.IsInstall` only. `helm template` renders an install, so helm-check
  sees the install form.
- Direct operator commands on Lambda read bindings the operator did not export from `GetFunctionConfiguration` on
  `<stack>-<function id>` (the ingest function for the store; the durable KV's holder). A Terraform output would have
  needed a root output in every user stack (`stack.outputs` is user-declared) and new platform-module outputs.
- The k3s lane could not run: the Colima Docker disk is full of other projects' images and build cache
  (node condition `disk-pressure`). Not pruned: not this session's data.

## 2026-12-09 — Terraform module form (`infra generate --as module`)

The owner asked for a way to wire the stack into an existing Terraform configuration. `--as module` makes the generator
(`layout: "module"`) write a child module instead of a root. Findings:

- What blocked reuse of the root: provider blocks (a module with them cannot be called with `count`/`for_each` and is a
  legacy module), `backend.tf.json` and `terraform.tfvars.json` (root-only), and the function bundle paths, which
  `lambda-app` passes to `filename`/`filebase64sha256` and the UI build anchor (`dirname(dirname(...))`): Terraform
  resolves those from the working directory, so in a child module they are now `${path.module}/...`.
- `configuration_aliases` in JSON syntax takes bare traversal strings (`"aws.aws_eu"`); the `"${aws.aws_eu}"` form fails
  with "indexing with constant keys" at init.
- The stack still owns region and project (names and delivered values derive from them), so the module checks the
  providers it is passed: `data "aws_region"` / `data "google_client_config"` with postconditions, which stop the plan.
  `expect_failures` cannot name an object inside a called module, so the mismatch test runs `terraform test` in the
  generated module itself (mock providers for the default and the alias); the parent root test only plans the match.
- Provider default tags and the backend are dropped in module form; the CLI prints a note when the stack had them.
- Moving an existing root into the caller: `terraform state mv -state=old.tfstate -state-out=new.tfstate module.X
  module.errtraq.module.X` on pulled states, then `state push`; checked on a toy configuration (no changes after).
  Operator commands are unaffected: they find the deployment by function names, not Terraform state.

## 2026-12-09 — TODO sweep: seven local units

Triage of 145 open items (`.agents-workspace/tmp/consolidated-todos.md`): about 60 need a real cloud or the owner,
about 75 need a design or product decision, a handful were locally actionable. Seven Sonnet subagents, in parallel,
reviewed and committed by Claude. Findings worth keeping:

- `infra:mutate` drift: 24 entries no longer matched once, mostly because the Cloud Run web front duplicated lines of
  the function services (`invoker_iam_disabled`, `account_id`, `image`, `iap_enabled`), so anchors now include a
  neighbouring line. `scripts/infra-mutations.test.mjs` checks every `find` in `pnpm test` (Helm mutations: at least
  once, since `helm-check.mjs` only requires `includes`).
- Module form under Terraform on Google needs `region` in the `google_client_config` mock (added to the shared
  `googleMock`); a wrong project is tested with an aliased mock passed as the module's default provider.
- `SecretReadError` now carries a `reason` built from fixed phrases; the AWS error code is included only when it
  matches `^[A-Za-z0-9_.-]{1,64}$`. The bootstrap secret reads throw their own generic errors and do not carry it.
- The organization events refusal test lives in `packages/testing`: `packages/http` cannot depend on the in-memory
  stores (testing depends on http).
- Helm extras: per-pod lists are global then workload, appended; a CronJob takes its hosting workload's lists. A private
  CA reaches Node drivers through `NODE_EXTRA_CA_CERTS` (read once at start: restart after rotation); the PostgreSQL URL's
  `sslcert`/`sslkey`/`sslrootcert` are read from files by `pg`. No adapter has a client-certificate option (TODO 137).
- Vendor facts checked (U7): CloudFront OAC `always` vs `no-override`; Pub/Sub ordering key 1 KB and ack deadline
  10-600 s; Azure's v2 tenant keys URL serves the v1 signing keys; GitHub Actions and GitLab RS256 and key URLs.

## 2026-12-09 — Erasure and archive maintenance follow-ups

Plan and owner decisions in `.agents-docs/ERASURE_MAINTENANCE_PLAN.md`; five Sonnet units, reviewed by Claude.

- The D8 drain gate covered only the main queue. Dead-letter queues keep messages longer (14 days on SQS and Pub/Sub)
  and a replay after `done` (suppression retracted) would resurrect erased events, so completion now waits for the
  longer retention (owner decision). A Cloudflare DLQ with no `dlqRetentionSec` declares the same 4-day service default
  as the main queues; leaving it undeclared would have stopped every existing Cloudflare erasure from completing on its
  own.
- Subject index expiry was by project retention only. When archiving lags, events stay in the active store past
  retention while their index days expire, and erasure (which finds active rows through the index) misses them. The
  cutoff is now also bounded by the oldest event still in the active store (`scanOlderThan` is ascending, limit 1),
  which covers a lagging archive and the no-archive case alike; the archive watermark was rejected as a gate because it
  is a high-water mark, not a guarantee that nothing older remains.
- After a pepper rotation, duplicate repair of a `reduced` field could not know which key version made the stored
  digest; indexing it under every readable label only widens the match, and erasure re-checks each event.
- `EventRepo.deleteBySubject` had no production caller and two adapters declared it while throwing; removed. Its SQL
  columns stay written (TODO).
- S3 Tables maintenance: the AWS reference pages render client-side (WebFetch gets only the title); the shapes came
  from the botocore service model. The PUT answers 204 with no body, which `awsRequest`'s `json` protocol rejects, so
  the PUT uses the `s3` protocol. S3 Tables' `maxSnapshotAgeHours` (default 120) and the worker's 7-day
  `expireSnapshots` are independent clocks; the shorter decides erasure latency.
- A vitest run can leave `packages/adapters/node_modules/.vite`, which makes `scripts/check-layering.mjs` fail with
  ENOENT; delete the cache directory.

## 2026-12-09 — SQL schema 12: the event user columns go

- Owner decision: drop `events.user_id`, `user_email`, `user_name`, `user_ip` and their `events_user_*` indexes, which
  only `deleteBySubject` read. The raw user fields still live in the `data` JSON of each event, so this removes
  redundant copies and four write-path indexes; it does not remove personal data from the active store (erasure does).
  The archive's `ArchiveRow` keeps its user columns.
- `dropEventUserColumns` drops indexes before columns (SQLite and MySQL refuse to drop an indexed column) and one column
  per `ALTER TABLE` (SQLite). It skips columns already gone so an interrupted MySQL step resumes (MySQL DDL commits per
  statement). Postgres uses `drop column if exists`, because Kysely's Postgres introspection lists `events` tables of
  every schema (the integration tests run one schema per case, as some deployments may).
- D1: SQLite refuses `DROP COLUMN` on a column a trigger names, and `d1_record_apply` wrote these columns. Step 12
  drops the trigger, drops the indexes and columns, and creates the new trigger in the same batch (with
  `CREATE TABLE IF NOT EXISTS d1_record` first, since a fresh database runs the shared steps before the record schema),
  so no moment exists in which a recorded event is not applied. The record schema version stays 1: its table is
  unchanged, and old code stops at the shared version 12 anyway.
- Verified: store-sql unit tests, `ERRTRAQ_D1=1` (122), `test:d1-proof` (15), `test:postgres` (94), `test:mysql` on
  8.4 and LTS (157 each), each with an upgrade-from-11 case. Not measured: the table rewrite on a large D1 (TODO).

## 2026-12-09 — Release scope and bundle delete (release uploads step 1)

- Owner direction: a separate endpoint for bundle management with the source map upload, and `event:write` keeps
  covering uploads. Step 1 (this entry) adds the scope and the delete on the existing API; step 2, an optional
  `release` role on its own host, is in TODO. Plan: `.agents-docs/RELEASE_UPLOAD_PLAN.md`.
- `release:write` joins `API_SCOPES`; `SCOPE_IMPLICATIONS["event:write"] = ["release:write"]`. The api middleware
  classifies the release surface by path (`RELEASE_SURFACE` in `http/src/api.ts`): writes there need `release:write`,
  reads `event:read` or `release:write`, and whoami accepts `release:write`. Side effect, intended: an
  `event:write`-only token can now read the release surface and whoami (it could upload chunks but not GET the
  chunk-upload options before, so sentry-cli needed `event:read` too).
- Sentry's route (read from getsentry/sentry `ArtifactBundlesEndpoint`; the URL pattern itself came from a truncated
  read of `urls.py`): `DELETE /api/0/projects/{org}/{project}/files/artifact-bundles/?bundleId=`, 204 also when no bundle
  matches, 404 for a missing `bundleId`; Sentry wants `project:admin` or `project:releases` for it. Errtraq's
  `bundleId` is the checksum; a malformed one is a 404, a pending bundle a 409.
- `ReleaseRepo.deleteBundle` already existed in every store with contract tests but had no caller. The API role's grants
  already covered it on DynamoDB (`metadata-delete` on `BUNDLE|*`, `DEBUG|*`), Firestore and blob `delete`; only the SQL
  per-role matrix lacked DELETE on `bundles` and `bundle_debug_ids` (added; the Postgres role lane now deletes a bundle
  as the API user).
- Overlap on assembly now names the owning bundle and the delete route (checked up front on the first debug ID, and by
  looking up owners when `putBundleDebugIds` conflicts). The up-front check also avoids leaving a pending row for the
  cleanup job.
- Verified: gate (typecheck, lint 5 warnings, `pnpm test` 5901, layering, exports, docs build), `test:postgres` 94,
  `test:mysql` 157 on both versions.

## 2026-12-09 — R2a: release role core

- The API's blob `write` and `delete` rows tagged `milestone: "M3"` have never been live: `featureEnabled` returns false
  for a row that has a milestone and no feature, and `stacks/aws-dynamodb.test.ts` pins the API without blob write. Giving
  them the `release-inline` feature (true without the `release` role) would have granted the API blob write on every
  stack and changed 14 snapshots, so `API_BUNDLE_BLOB_ROWS_LIVE = false` in `stack-validation.ts` keeps the output
  identical. Flip it (and update the snapshots) when the owner decides the API should upload bundles on function
  platforms; with the `release` role the condition already drops the rows. Open question for the owner: today a
  function-platform API without the role has no blob write at all, so bundle upload there depends on that decision.
- The `release` SQL user has no `keys` and no `deploys` (this schema has no deploys table) and the `api` narrowing keeps
  `projects` writable (alert rules). `CreateContext.release` reaches the store from `DeployedPlan.release`.
- A platform's own `manifest.configSchema` (a `z.enum` of roles) rejects `release` until R2b; tests of core's rules
  replace it with `z.unknown()` (`stacks/release-role.test.ts`).

## 2026-12-09 — The API holds no blob write on function platforms (owner decision)

- The API's blob `write`/`delete` rows were tagged `milestone: "M3"` with no feature and so never granted anything
  (`featureEnabled` is false for such a row). On Lambda and Cloud Run the API therefore cannot write bundle blobs, and
  sentry-cli uploads through it fail there; Cloudflare's R2 binding is whole-resource, so they work there.
- Owner decision: keep it that way. The rows and the interim `release-inline` condition were removed; bundle uploads on a
  function platform go to the `release` role (R2b). The docs must say so per platform (R2c).

## 2026-12-09 — R2b: release role on Lambda

- The API cannot learn the release function URL from Terraform. `aws_lambda_function_url.http` depends on
  `aws_lambda_function.function`, so the API function's environment referencing the release URL (`local.role_urls`
  indexes every URL instance) is a resource-level cycle. Hence the optional platform config `releaseUrl` (literal or
  stack variable, an origin like `publicApiUrl`; a custom domain, or the `release_url` output pasted in after the first
  apply), delivered as `ERRTRAQ_RELEASE_URL` through the module input `release_public_url`. Same reason
  `publicIngestUrl` is operator-supplied. Without it the API still refuses release writes (`releaseElsewhere`, from
  `plan.release`), naming "the stack's release endpoint" instead of a URL: serving them would fail midway through an
  upload for lack of the blob grant.
- Release defaults on Lambda: `timeoutSec` 120, `memoryMb` 1024 (the API's are 30 s and 512 MB). `urlAuth` AWS_IAM is
  refused at config validation and again in `infra.inputs`, as for the issuer. The release function also gets
  `ERRTRAQ_AUTH_CONFIG` (module: `http` contains `api` or `release`); the 4 KB environment check counts it there.
- The release function's grants are exactly store read/write/metadata-delete and blob read/write/delete (module policy
  references, the blob module's `primary` prefixes include `artifacts/`); the API's carry blob read only. The per-role
  SQL credential binding (`ERRTRAQ_POSTGRES_SECRET_RELEASE`) needed no change: `ROLE_USER_ROLES` already has `release`
  (`stacks/aws-postgres-roles-release.test.ts`).
- `packages/terraform-modules/` is gitignored and generated by `prepack.mjs` from `infra/modules`; only the latter is
  edited. `infra/modules/aws/output-shapes.json` and `scripts/infra-mutations.json` (two `finds` that spelled the role
  list) needed the new role.

## 2026-12-09 — R2b: release role on Kubernetes

- The release workload is a plain chart workload: only the Ingress, HTTPRoute and values schema needed changes
  (`exposure.hosts.release`, routed at `/` of its own host; required and distinct from the other hosts, like the
  issuer's). Deployment, Service, ServiceAccount, HPA, PDB, NetworkPolicy and readiness probe are generic per workload.
- The API learns the origin from the stack, not from an apply output: `ERRTRAQ_RELEASE_URL` is `releaseUrl`, else derived
  from `exposure.releaseHost` with the same scheme rule as the other hosts (https iff `tlsSecretName`). It goes to the API
  workload only. `releaseElsewhere` comes from `plan.release` in `entry.ts`, so the API refuses release writes even when
  no URL is known (no exposure).
- **Blob grants are not enforced per workload on Kubernetes.** `existingS3Blob` delivers one static key pair to every
  workload that needs blob (the API included, since the API's blob read row is a binding); the bucket policy, not errtraq,
  decides what it may do. So the API can physically write bundle blobs there with or without the role; the
  `releaseElsewhere` refusal in the API is the only barrier, and the generated README says so. Per-role SQL credentials
  are enforced (`ERRTRAQ_POSTGRES_SECRET_RELEASE`).
- Defaults: 1024Mi memory limit, `timeoutSec` 120, so the HTTP grace period becomes 150 s (a worker-style `timeoutSec + 30`)
  to let an in-flight assemble drain. The chunk-upload bodies are up to ~3.1 MiB: nginx's 1m default body limit would
  reject them, which the README and `values.yaml` now say (`proxy-body-size: 4m`).
- helm-check: `assertRelease` (own host routed to the release service only, API told the origin, nobody else is) with the
  fixtures `release` and `release-gateway`, two negatives and one mutation.

## 2026-12-09 — R2b: release role on Cloudflare

- The API learns the release origin in Terraform, not from a platform setting: worker-app derives each Worker's URL from
  its script name and its `exposure` (a hostname or `<name>-<id>.<subdomain>.workers.dev`), never from a resource
  attribute, so injecting `ERRTRAQ_RELEASE_URL` into the API Worker's variables creates no cycle (the Lambda slice needed
  a `releaseUrl` setting because a function URL is a resource that depends on the API function). Hence no `releaseUrl`
  platform config on Cloudflare; the module sets the variable on every Worker serving `api` whenever a release Worker has
  a route. `releaseElsewhere` comes from `plan.release`, so the API refuses writes even before the variable is known.
- Access: `exposure.release` is required with the role and validation rejects a release hostname equal to the API's
  Access hostname. Access covers an application by hostname, so a separate custom domain (or workers.dev) stays outside
  it; the release Worker never sets `proxyTrusted`, so an Access assertion is not honoured there and sentry-cli's Bearer
  token is the only credential.
- The sign-in settings (`ERRTRAQ_AUTH_CONFIG`) go to the release Worker too (module `auth_vars`), the CORS origins do not.
- R2 bindings are whole-resource on Workers (binding-presence): the API Worker's `ERRTRAQ_BLOB_R2` still allows writes, so
  the split there is about the host and the store grants, not the blob grant. The CPU limit is the existing per-role
  `settings.release.cpuMs` (no default; Workers have no memory or timeout setting).
- `cf-worker-auth-vars-to-all` in infra-mutations.json had to follow the new `merge(...)` text in main.tf.
- The root probe lists `ERRTRAQ_RELEASE_URL` among the generated variables (compared by name); the root asserts
  `module.platform.release_url` rather than the stack output, which only the release example declares.

## 2026-12-09 — R2b: release role on Cloud Run

- The API cannot learn the release URL from Terraform: all services are one `google_cloud_run_v2_service.function`
  resource block (`for_each`), so putting the release service's `uri` into the API's environment makes the block
  reference itself (the same reason `publicIngestUrl` is operator-supplied). Hence a `releaseUrl` platform setting (a
  literal or a stack variable, an origin) delivered by the module as `ERRTRAQ_RELEASE_URL` to the API service, like
  Lambda; `releaseElsewhere` comes from `plan.release`, so the API refuses writes before the URL is known.
- IAP needs no exclusion code: `iap_services` selects `contains(fn.http, "api")` services (or the web front), so the
  release service stays public through `invoker_iam_disabled` (like the issuer). Unlike the issuer, the stack does not
  reject `iap` with the role: IAP on the API beside a public release service is the point of the role. The release
  service gets the same `ERRTRAQ_AUTH_CONFIG` as the API (the google-iap proxy audience in it is the API's, harmless
  there: no IAP assertion reaches the release service). Validation refuses release `ingress: "internal"` (CI could not
  reach it).
- Cloud Run entries: `cloudRunApiOptions` also reads the release origin and is called for `release` functions too (it
  yields only `auth` there: no UI dir, CORS or ingest URL is delivered). The example stack `gcp-firestore-release.ts`
  (IAP UI plus the release role) is the root fixture `gcp-fs-release`; the CLI build test derives a no-UI variant of
  `gcp-firestore.ts` because `ui: {}` needs the built UI.
- Existing mutation `run-issuer-url-missing` had to follow the new role list in outputs.tf; five module mutations and
  three root mutations (`gcp-release-*`) pin the release rules.

## 2026-12-09 — Orphan bundle blob sweep

- `sweepOrphanBundleBlobs` (`packages/core/src/bundle-orphan-sweep.ts`) runs at the end of every `runBundleCleanup`
  (same 15-minute job), bounded by `BundleCleanupLimits.orphanSweep` (500 keys examined, 100 deletes, pages of 100) and
  resuming from the blob `cron/bundle-orphan-sweep-cursor` (`{p: "manifests"|"bundles", c?: list cursor}`; removed when
  the lap ends; a stale cursor restarts the phase). Counts (examined, deletedManifests, deletedBundles, skipped,
  stopped) are logged as "Bundle orphan sweep finished"; `runBundleCleanup` still returns the pending-bundle count.
- Rules: a manifest is orphaned when its embedded expiry plus 1 hour (`ORPHAN_MANIFEST_MARGIN_MS`; the register window
  between writing a manifest and `beginBundle` is seconds, a live attempt ends one TTL after the expiry) is past and
  the row for (project, checksum) is absent or names another manifest key. A bundle file goes only when the row is
  absent and no manifest key exists under its checksum, checked twice (row first, then manifest listing, because
  uploads write manifest, then row, then bundle file). Keys that do not parse (non-SHA-1 checksum, bad timestamp
  segment, wrong depth) are counted as skipped and never deleted. Manifests are swept before bundle files in a run, so
  a deleted bundle's two files can go in the same run once the manifest is past the margin.
- Residual race: an upload of the same checksum writing manifest, row and bundle file entirely between the sweep's
  second check and its delete. Narrowed, not closed: `ArtifactBundleService.register` now heads the bundle file after
  `verifyAndActivateBundle` and puts it again from the in-memory data when missing, so only a delete landing after
  that head check loses the file (a symbolication 404 until the bundle is uploaded again).
- Grants: no change. The cron role already holds primary blob `read`, `list` and `delete` (the `artifacts/` prefix is
  in every module's primary purpose), and the DynamoDB `bundle-cleanup` policy already allows `GetItem` on `BUNDLE|*`,
  which is all `getBundle` issues. `deleteBundle`'s doc now says orphans are swept.

## 2026-12-09 — Subject index expiry counter and the MySQL PAD SPACE check

- `SubjectIndex.expire` now resolves to the number of days it expired in that call (the in-memory index too), and
  `maintainSubjectIndex` adds that to `expired` instead of diffing `days()`. A day already expired, left with only its
  empty manifest, counts nothing on later runs. The pipeline test now expects `expired` 1 on the run that expires the
  day and 0 on the next.
- MySQL PAD SPACE: no query was left that needed a new test. Keys are `varbinary(255)` (byte-wise, no PAD SPACE), event
  ids cannot hold a space (`identifier-limits.ts`), and the one remaining free-form key query is the facet
  (`tagValues`) group-by, which the existing "stores keys as byte strings" test already covers with `"a"` vs `"a "`.
  Only a comment was added there; an event-id lookup test is impossible (the identifier rule rejects the trailing space).

## 2026-12-10 — Real sentry-cli e2e with a JWT and the release app

- sentry-cli 3.8.2 (published 2026-10-22), obtained with `mkdir -p .agents-workspace/tmp/sentry-cli && cd .agents-workspace/tmp/sentry-cli && npm install --prefix . --no-save @sentry/cli@3.8.2`; the arm64 binary is
  `.agents-workspace/tmp/sentry-cli/node_modules/@sentry/cli-darwin/bin/sentry-cli` (the optional per-platform package;
  `node_modules/.bin/sentry-cli` is the npm wrapper). Not added to the repo's package.json.
- The existing API e2e (`sentry-cli.e2e.test.ts`, `ERRTRAQ_SENTRY_CLI` set) passed unchanged with the Errtraq JWT on
  the first run: releases new, sourcemaps inject/upload (twice), finalize, deploys new, releases list, symbolication.
  No product bug found, so nothing in packages/http or packages/core changed.
- New describe "against the release app": `createReleaseApp` on its own loopback port with a `release:write`-only token
  runs releases new, inject, upload, finalize and deploys new (bundle stored `active`, release finalized); a path outside
  the release surface on that origin is 404; `createApiApp({ releaseElsewhere: true, releaseUrl })` makes
  `sourcemaps upload` exit non-zero while `releases list` still works. The existing test has no bundle delete, so none
  was added.
- Finding: sentry-cli 3.8.2 does not surface the refusal's `detail` (even at `SENTRY_LOG_LEVEL=debug` the 404 body is
  not logged); it prints "Release not found. Ensure that you configured the correct release...". The release URL named
  in the 404 is therefore asserted with a direct `fetch` of the same token (POST releases), not from the CLI output. A
  sentry-cli user pointed at the API origin sees a misleading message; the release URL only reaches them through docs or
  the UI.

## 2026-12-10 — The API refuses release writes with 403, not 404

- sentry-cli (`src/api/mod.rs`) routes most responses through `convert_rnf`, which turns a 404 into its own
  "Release not found" / "Project not found" and never reads the body; any other 4xx goes through `into_result`, which
  prints the server's `detail`. API requests do not follow redirects (`follow_location` is on only for downloads), so a
  307/308 to the release origin would just fail.
- So the API's refusal of release-surface writes (`releaseUrl` / `releaseElsewhere`) is a 403 with the release URL in
  `detail`; the real sentry-cli 3.8.2 e2e asserts the CLI's output names it. The release app's own "not on this
  surface" answer stays 404 (a path that does not exist there).

## 2026-12-10 — Python SDK end-to-end check

- Real `sentry-sdk` **2.35.0** (CPython 3.14.6) against `createIngestApp` + `IngestService` on a loopback port, the
  in-memory queue drained by `ConsumerService`, and `createApiApp` answering the assertions
  (`packages/platforms/standalone/src/python-sdk.e2e.test.ts`, driver `python-sdk.fixture.py` beside it). Opt-in via
  `ERRTRAQ_PYTHON`; skipped otherwise.
- Repeat it (nothing global, nothing in lockfiles):
  `python3 -m venv .agents-workspace/tmp/py-sentry && .agents-workspace/tmp/py-sentry/bin/pip install 'sentry-sdk==2.35.0'`
  then `ERRTRAQ_PYTHON=$PWD/.agents-workspace/tmp/py-sentry/bin/python pnpm exec vitest run packages/platforms/standalone/src/python-sdk.e2e.test.ts`.
- Asserted: all 3 envelopes sent with `Content-Encoding: gzip` and answered 200; stderr (SDK `debug=True`) has only
  `[sentry] DEBUG:` lines, so no transport error; the message is its own issue (level warning, empty culprit); the same
  exception captured twice is one issue with count 2; the `raise ... from` chain is recorded cause first
  (KeyError then ValueError) with the fixture's filename/function/lineno/in_app and context_line; tag, user, custom
  context, release and environment are present on both events.
- Findings: no ingest/consumer/API bug surfaced. Not fixed, out of scope: the issue JSON's `userCount` is hardcoded to
  0 (`api-mappers.ts`) even though events carry a user. The fixture's line numbers are asserted, so edit it with care.
  The SDK sends the chain oldest-cause-first, as Sentry's schema expects.

## 2026-12-10 — Project deletion slices 1-2 (core)

- Scope done: `Project.deletion` (`ProjectDeletion`), `withProjectLifecycle` / `lifecycleProjects` (`packages/core/src/project-lifecycle.ts`),
  `ProjectRepo.getAny` / `listPendingDeletion`, the allocator probe on `getAny`, the `sweepManifests` change, and the purge port
  (`ActiveStore.purge: ProjectPurgeRepo`, `capabilities.projectPurge`) with the contract suite
  (`packages/testing/src/contracts-project-lifecycle.ts`, plus one clause in `contracts-stats.ts`) and the memory implementation.
  `requestProjectDeletion` (plan slice 1 item) is NOT written: it was outside this brief and belongs with the worker slice.
- Typing decision: adapters implement `StoredProjectRepo` (the old `ProjectRepo`); `ProjectRepo` adds `getAny` and
  `listPendingDeletion`, which only the decorator provides (the plan's "no new store method"). Adapter factories build a
  `StoredActiveStore` and return `withProjectLifecycle(withIdentifierLimits(store))`. The class-based stores (memory, DynamoDB,
  Firestore) keep `implements ActiveStore`, so their `projects` field is cast to `ProjectRepo` until the constructor's
  `return` swaps in the decorated proxy.
- `lifecycleProjects` returns a plain object of own members (not a Proxy) and is idempotent (`getAny` present means already
  wrapped). Reason: D1 builds its store by spreading the already decorated shared SQL store; a second wrap over the spread
  `get` would make `getAny` hide too. `withProjectLifecycle` must stay OUTSIDE `withIdentifierLimits` and must not re-bind
  members: re-binding a `vi.spyOn(store, "recordEvents")` spy broke `pipeline.test.ts` (the identifier proxy hands overrides
  out unbound on purpose).
- `sweepManifests` deviates from plan section 11 ("harmless, unleased delete"): a PENDING project is skipped (the purge owns its
  `archive-overflow/` prefix, and a worker may still hold the lease; taking the lease would also recreate `archive_states`),
  while an absent id or a tombstone is swept unleased as before.
- Memory store: issue rows are keyed by (project, fingerprint) but statistics by (project, issue id), and the two differ for real
  issues (hash ids); the first purge cut keyed both by issue id and the stats-clause test caught it. SQL/Dynamo/Firestore
  implementers should key per-issue statistics by the ISSUE ID, not the fingerprint.
- Not-yet implemented stores declare `projectPurge: false` and `purge: UNSUPPORTED_PURGE` (rejects with
  `UnsupportedQueryError`) with `TODO(project-delete slice 2)` markers (SQL `createSqlStore`, D1, DynamoDB, Firestore). The contract
  suite skips the purge cases for them and only asserts the rejection.

## 2026-12-10 — Project purge: Firestore

- `packages/adapters/store-firestore/src/purge.ts` implements `purge.deleteFamily`; `projectPurge: true`. Every query is
  parent-scoped (`projects/{p}/...`) or an equality on `projectId` in a top-level collection (`keys`, `erasures`,
  `subject-manifests`) ordered by `__name__`: served by automatic single-field indexes, so no composite index, exemption or
  Terraform change. IAM is database-wide permission sets (`read`/`write`/`delete`); the purge needs nothing beyond what the
  host role already binds, so no grant change.
- Firestore does not cascade: an issue's `statsHours`, `statsFacets` and `statsFacetTotals` subcollections are drained
  explicitly (page of 500 writes per commit) before the `issueIds/{p}|{i}` pointer and the issue row are removed. Releases and
  keys are removed with their markers in one atomic commit (so the "marker last" order cannot split). A bundle's `debugIds`
  markers are found by the `bundleId` equality query and removed before the bundle row. Debug-ID markers whose bundle row is
  already gone (not produced by any current code path) would not be found without a project-wide `debugIds` sweep; not added.
- The emulated lane needs the pinned image, which is not cached locally; pulling it through the default docker credential helper
  fails (gcloud reauth). Workaround without touching any account: an empty `DOCKER_CONFIG` dir plus
  `DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`. In that lane the KV contract case "atomically increments in parallel"
  times out at 120 s (twice); it is KV, unrelated to purge, and every other store-firestore contract case, including the purge
  ones, passed (85/86).

## 2026-12-10 — Project purge: DynamoDB

- `store-dynamodb/src/purge.ts` implements `purge.deleteFamily`; `projectPurge: true`. Only Query (base partition or GSI),
  GetItem, BatchGetItem and BatchWriteItem are issued; `purge.test.ts` asserts no Scan and that the deleted key prefixes equal
  the prefixes of the `project-purge` policy's BatchWriteItem statement in `infra/modules/aws/dynamodb/main.tf`. Each family
  walks its index lazily, strongly hydrates candidates (a lagging or stale GSI entry is skipped, so `deleted` counts live rows
  only), takes `limit` and peeks one more row for `hasMore`.
- Access per family: issues = GSI4 `issue-last` over the three `ISSUE|p|<status>` partitions, then per issue Query of
  `HB|p|i`, `FV|p|i|<key>` (7 allow-listed keys) and the `FT|p|i` item, the `ISSUEID|i` pointer (SK = project), then the row;
  releases = GSI7 `ENTITY|releases|p` (marker `RELEASE|p|version` deleted BEFORE the `REL|` row, deviating from the port
  comment "marker last": the row stays the index of a crashed purge, and an orphan marker would be unreachable and block the
  version); bundles = GSI3 `pending-bundles|p`, GSI7 `bundles-deleting|p` (new) and GSI7 `bundles|p|<release>` per release of
  `releases|p` (release id decoded from the GSI7 sort key, one Query per release, so a call is O(releases)), per bundle the
  `CHUNK|` items name the `DEBUG|` markers; keys = GSI7 `keys|p` plus `KEYID|project-key|<id>` and the project's
  `KEYID|active|p` guard; meta = GSI9 `erasure-project`, GSI7 `subject-manifests|p` (new), then `ARCHIVE|p` last in its own
  batch.
- Two index additions, both sparse attributes on the existing GSI7 (`entity-list`), no new GSI: (1) `SUBJECTMANIFEST|` items had
  no index at all, so `compareAndSetSubjectManifest` now writes `ENTITY|subject-manifests|p` / `sortKey(day)`; (2) a bundle in
  the `deleting` state left every index (so `listBundles` hides it), which made a crashed `deleteBundle` unreachable, so it now
  keeps `ENTITY|bundles-deleting|p`. GAP: manifests last written, and bundles already `deleting`, before this change carry
  no such entry and stay unreachable (a manifest is indexed by its next CAS); a backfill is needed if such rows exist
  (the manifests could be probed by day between the project's creation and now).
- IAM: `project-purge` policy output (reads + four index Queries + BatchWriteItem on the owned prefixes + PutItem on
  `PROJECT|`, `PROJECTSLUG|`, `KEY|`, `KEYID|` for the mark, tombstone and key revocation). The generic `write` policy
  (PutItem/UpdateItem/GetItem, table-wide) already covers the api role's key revocation (`putKey` is a TransactWriteItems of Puts
  on `KEY|` and `KEYID|`), so Q3 needs no DynamoDB grant. The policy is about 1.6 KB with a realistic table ARN, inside the 2048-byte test (little headroom).
- `scripts/aws-emulated/expected.mjs` (the apply-time policy oracle) knows `project-purge`; it throws on unknown capabilities.
- The emulated lane is `pnpm test:aws-emulated` (winterbaume v0.2.11); the whole DynamoDB repository contract passed (86/86)
  including the purge cases.

## 2026-12-10 — Project deletion slices 3 and 5

- Worker: `packages/core/src/project-deletion.ts` (`ProjectDeletionWorker`, `requestProjectDeletion`), prefixes in
  `project-blob-prefixes.ts`. Progress lives only in `deletion.purge` (`passes`, `archivePurgedAt`, `cleanPassAt`); every write is
  `put(..., { expectedVersion })` with `alertRulesVersion` bumped, merged once on a conflict, then the project's tick ends.
  A pass stops at the first step that hit its row budget, so events always go before issues, issues before releases, and so on.
- "Clean" is defined as: nothing deleted or revoked in steps 0 to 8, no step incomplete, not waiting, settled, archive purged.
  A clean pass ends the project's tick; the tombstone needs a clean pass whose `cleanPassAt` is from an EARLIER tick (strictly
  earlier timestamp), so DynamoDB's lagging GSIs get at least one tick between the two looks.
- Step 6 (subject index) lists first and takes the archive lease only when files exist: acquiring the lease creates the
  `archive_states` row, and the metadata step deletes it again in the same pass, so the row is never left behind.
- Q8 deviation of form: `WorkersArchiveStore.deleteProject` now `ensure()`s the table and then deletes, instead of dropping `orEmpty`
  outright. A bare rethrow of `CatalogNotFoundError` would have stalled every project deletion on a Workers stack that never
  archived (no table yet = a true zero, not an unavailable engine); an unavailable catalog, warehouse or credentials still
  fails. Side effect: a project deletion on a never-written archive creates the empty table.
- Adding the `CRON_JOBS` row leaks into code that derives from the list without filtering by name: `deploymentFor` triggers
  (`stack-validation.ts`), Kubernetes `hostedCronJobs` and Cloudflare `hosted`. Slice 3 skips `project-delete` in those three
  places with `TODO(project-delete slice 4)` so the product (schedules, generated Terraform, Helm values) is unchanged until the
  wiring lands. `role-workers.ts` and Lambda/standalone filter by a name list or by `hostedJobs`, so they needed nothing.
- Slice 5 guards: the direct consumer checks the project per delivery (cached per batch) BEFORE reading the staged blob, so a
  late event costs no symbolication or index write; `RecordHandler` checks after decode and suppression and deletes the claim
  blob and the owned overflow payload. Both read `projects.get`, which hides deleted and unknown projects alike. The erasure
  worker uses `getAny(...).deletion` (not `get`), so a request of a project with NO row still proceeds as before; only a
  marked project is skipped. `ErasureRunResult` gained `skipped`.
- Fixtures that needed a project row: pipeline "different project across chunks" (project 999), Cloud Run push test (project 1),
  and the call counts of the alert and rate-rejection suites (the guard adds one `projects.get` per distinct project per batch).
  NOT fixed by this slice (store-sql is the adapter agents' territory): `store-sql/src/libsql/suite.ts` "uses the core consumer
  overflow path before recording" and the opt-in `store-sql/src/d1/contract.test.mjs` equivalent record an event for project 1
  with no project row and must create it (`await store.projects.put({ id: "1", orgId: "org", slug: "p", name: "p", retentionDays: 30 })`).
- The blob-key drift test (`packages/testing/src/project-delete.test.ts`) scans `packages/core/src` for key literals under the
  known roots and fails on a shape missing from `BLOB_KEY_SHAPES`. Keys built from a constant (`ARCHIVE_OVERFLOW_PREFIX`) are
  invisible to it; that family is covered by the prefix list test instead.

## 2026-12-10 — Project purge: SQL

- `store-sql/src/purge.ts` (`sqlPurge`) serves `purge.deleteFamily` for SQLite, Postgres, MySQL, libsql and D1; `projectPurge: true`.
  One transaction per chunk of at most `min(maxParameters - 2, 500)` primary rows (D1: 98), dependents first, primary row last;
  D1 has no interactive transaction, so the same ordered statements run without one (idempotent, dependents-first keeps the
  primary row as the index of leftovers). `hasMore` is `deleted > 0` and an indexed existence probe after the deletes.
- The only missing index was `subject_manifests (project_id, pk)`: migration step 13 (`LATEST_VERSION` 13; `d1/migrate.ts` has the
  same step). Every other family is served by an existing index (`issues_lookup`, `keys_project`, `release_list`, `bundle_list`,
  `bundle_debug_bundle`, `erasures_project_only`, the statistics primary keys, `archive_states` by pk). Tests that delete version
  rows to replay a step must now delete 13 as well (store.test.ts, d1/dialect.test.mjs, the Postgres and MySQL integration files).
- SQL has no manifest chunk items and the release version marker and key lookups are columns of the primary row, so those
  "dependents" of the port doc cost no statements; only `bundle_debug_ids` (bundles) and the three statistics tables (issues) do.
- Role matrix: a `PROJECT_DELETE_HOST` constant merged into the erasure host (`archive` always; `cron` only without an archive), and
  `api` `keys` is S I U. `postgres-roles.integration.test.ts`: a purge in the cron and archive tests is destructive for the shared
  project, so the cron test purges only issues, bundles and releases; keys and meta are purged last, in the archive test (the
  ledger rows of the archive test would otherwise be gone, a `VersionConflictError`).
- Do not use `>` to a log that exists (zsh NO_CLOBBER): the redirect fails and a stale log gets grepped; use `>|`.

## 2026-12-10 — Project deletion slice 6: the route, the scope and the UI button

- `isProjectAdminRoute(method, path)` in `api.ts` makes `project:admin` the only requirement of `DELETE /api/0/projects/:org/:project`
  (trailing slash optional, as the UI sends it). The release app 404s the path already (outside its surface). `project-deletion.ts`
  is now also exported from `core/runtime` (http imports from there, not the root).
- The UI shows the danger zone only when whoami's `auth.scopes` includes `project:admin`; unlike `canWrite`, an unreported scope list
  hides it (destructive, and Sentry's own servers give the scope another meaning). The UI package has node-only tests (no DOM
  testing), so the logic is in `api/project.ts` (`deletionConfirmed`, `deleteProject`) and `canAdminProject`, tested there; the
  component itself has no automated test (a Playwright e2e would need a seeded `project:admin` sign-in).
- zsh NO_CLOBBER also makes `cat >> new-file` fail when the file does not exist; use the Write tool for new files.

## 2026-12-10 — Project deletion slice 4: platform wiring, grants and the emulated lanes

- One factory, `createProjectDeletionHost` (`core/src/subject-runtime.ts`, exported through `core/runtime`), builds the worker for every
  platform: the archival worker's lease discipline on the archive role, `createLeaseHolder` on the cron role or the single process, the
  archive when there is one, `{ suppression, durable kv }` when the stack has a subject index. `role-workers.ts` (so Cloud Run and the
  browser platform), Lambda, Cloudflare, Kubernetes and standalone pass it as the last `createCronHandler` argument. Hosting follows
  the erasure host: archive role with an archive, cron role without, standalone always. The job needs neither a subject index nor an
  archive, so (unlike `erasure-worker`) it is scheduled on every function platform.
- Requirement rows need four features, not the plan's two: a feature has no role, so the cron-role pair (`project-delete-scoped` /
  `-generic`, only without an archive on a function platform) and the archive-role pair (`project-delete-archive-scoped` / `-generic`,
  only with an archive) are distinct. Scoped means the store declares `project-purge` (and an existing store's policy set names it,
  `storeCapabilityScoped`, generalised from `cronStoreScoped`); the cron role then holds `project-purge` next to `bundle-cleanup`,
  otherwise read, write, delete and `metadata-delete`; the archive role gains `metadata-delete` (generic) or `project-purge`.
- Firestore declares `project-purge`: the module output is the concatenation of the read, write and delete binding documents (no
  key-prefix narrowing exists), so it only spares three separate bindings. SQL stores keep the generic rows (their per-role users were
  done in the purge slice).
- The DynamoDB cron role is now the widest role at about 7.9 KB of inline policy (project-purge is four statements); the 10 KB IAM
  limit is fine, but the test's "keep a quarter free" headroom became "a fifth" (`stacks/aws-dynamodb.test.ts`). Shrinking project-purge
  further (for instance `index/*` instead of four named indexes, no wider in effect since the hosts hold `read`) is an option if the
  role ever needs more room.
- The helm check asserts which CronJobs run in the archive workload by name (`scripts/helm-check.mjs`); `project-delete` joined the
  list. Goldens and `ci/generated-*.values.yaml` are regenerated (`node scripts/helm-check.mjs --update`; `vitest -u` on the
  kubernetes values test updates the values files but not the goldens). `scripts/infra-gcp-roots.mjs` pins the archive service's
  jobs and gained `project-delete`.
- Emulated lanes: Cloudflare (`scripts/cloudflare-emulated/e2e.test.mjs`, runs here: marks the stored project through the D1
  record, ticks `*/5` on the cron Worker, asserts events, issues and keys empty and the tombstone), AWS (a second case in
  `aws-lambda/src/alerts.emulated.test.ts`, winterbaume: `requestProjectDeletion` against DynamoDB, then the Lambda cron
  handler with `{ job: "project-delete" }`), GCP (step 7 of `scripts/gcp-emulated/e2e.mjs`: the Cloud Run handler in process with
  `verifyCron` open, over the Firestore and GCS emulators). The emulated store tests that record through `RecordHandler` for a
  project row that was never put (DynamoDB large transaction and grouped contention, Firestore large transaction) failed since
  the slice 5 guard dropped those deliveries; they now put the project first (slice 5 fixed only the in-memory fixtures because
  the emulated lanes were not run). Both lanes were then run through `pnpm test:aws-emulated` and `pnpm test:gcp-emulated`.
- Q9 (bootstrap vault after deleting the bootstrap project): it does not serve a stale DSN silently and does not refresh it either.
  `bootstrapDeployed` finds no live project under the slug (the mark renamed it), creates a new one (new id, new key), and
  `vault.claim` is create-or-read on all four vaults (AWS Secrets Manager, GCP Secret Manager, the Kubernetes and Cloudflare KV
  `bootstrap/<name>` documents), so it returns the old document; the identity check then throws "Bootstrap secret does not match
  this deployment". The run fails closed and the new DSN is never published until the operator deletes the old secret or KV key.
  A refresh needs a replace operation on `BootstrapVault` in every vault (plus a rule for when the old document may be replaced:
  its project is hidden or tombstoned), which is a design change; not done. Pinned by a test in `cli/src/deployed-bootstrap.test.ts`.
- `biome check --write` on a whole `packages/http/src` reformats files another agent is editing; pass explicit paths.

## 2026-12-10 — DynamoDB purge backfill is not reachable without a scan

Asked to backfill the GSI7 attributes (`ENTITY|subject-manifests|<p>`, `bundles-deleting|<p>`) of items written before c9bd2c0
with one project-scoped Query per project; stopped for both families, nothing built.

- Subject manifests: base key `SUBJECTMANIFEST|<project>|<day>` (a UTC day), no index of any kind before c9bd2c0. A base-table
  Query needs the exact PK, so the days must be known; nothing in DynamoDB lists them (`ARCHIVE|<p>` holds only the cursor and
  the last batch's `dayRange`). Two non-scan sources exist: probing every calendar day from the project's `createdAt` with
  GetItem (reads, not a Query; completeness rests on events never predating project creation), or listing the blob store under
  `subject-index/v1/p/<project>/d/` (the manifest blobs name the days; the CLI would pass them to the store as an operator
  inventory, like `backfillBundleIndexes`, since adapters cannot import the blob adapter).
- `deleting` bundles: base key `BUNDLE|<project>|<bundleId>`. `bundlePut(..., deleting = true)` before c9bd2c0 wrote no GSI7
  and no GSI3 entry, and the row left `bundles|<p>|<release>`, so no index names it; the ID is not derivable (its `DEBUG|`
  markers are keyed by debug ID, and the chunks share the bundle's PK). Only an operator inventory of bundle IDs works
  (the existing `backfillBundleIndexes` takes one, but skips `deleting` rows by design).
- The runbook (`deleting-projects.mdx`, "An existing DynamoDB table") already documents the leftovers and the manual removal.

## 2026-12-10 — DynamoDB purge index backfill built on operator inventories

The owner chose the blob listing for manifests and an operator inventory for `deleting` bundles. `errtraq dynamodb backfill-purge-index`
(`cli/src/dynamodb-command.ts`; a provider-named group like `cloudsql retire-user`, since the existing `backfillBundleIndexes` was
never exposed in the CLI) enumerates projects through `projects.list` plus `listPendingDeletion`, lists days per project under
`subject-index/v1/p/<p>/d/` and calls `DynamoStore.backfillSubjectManifestIndexes` / `backfillDeletingBundleIndexes`
(`store-dynamodb/src/purge-backfill.ts`): GetItem, then one UpdateItem conditioned on `attribute_exists(PK)`,
`attribute_not_exists(GSI7PK)` and, for bundles, `attribute_exists(deleting)`; a lost race rereads. The update bumps `revision`
so a writer that read the legacy item retries. `openDeployedStack` gained `{ blob: true }`, which constructs the `blob` selection
from whichever function holds it. The emulated case in `contract.emulated.test.ts` was not run (no DynamoDB Local here).

## 2026-12-10 — Bootstrap vault replace after project deletion (Q9)

Owner-approved fix for the Q9 finding of "Project deletion slice 4". `BootstrapVault` gained an optional
`replace(name, expected, candidate)` returning `{ identifier, value, replaced }` (the authoritative document afterwards; a lost
swap returns the winner's document with `replaced: false`). `bootstrapDeployed` calls it only when the claimed document does not
match, parses, has this deployment's `stack` and `orgId`, names a different `projectId`, and `store.projects.getAny(projectId)` returns a
record with `deletion` set (pending or done). Unknown project (`null`), another stack or org, and an unparseable document keep the old
fail-closed error; a vault without `replace` (test fakes) also fails closed. After a replace the identity check runs again on the
returned document. The replacement is logged at info (`Bootstrap secret replaced: project deleted`: `oldProjectId`, `newProjectId`,
`location`); `BootstrapOptions` and `RemoteBootstrapOptions` take the logger. The operator CLI paths pass none, so a local run does not log it.

CAS per backend:
- AWS Secrets Manager: true CAS on the version id. GetSecretValue (version id and value, must equal `expected`), PutSecretValue of
  the candidate under a private `errtraq-pending-<uuid>` stage (AWSCURRENT untouched), then UpdateSecretVersionStage moving `AWSCURRENT` to
  the new version with `RemoveFromVersionId` = the old version, which Secrets Manager refuses once another writer moved the label. On a
  refusal the staging label is dropped and the current document is reread; a changed version id means the race was lost. No residual race.
  The refusal code (InvalidParameterException / InvalidRequestException) is not verified against the real API (no cloud here); any other
  failure surfaces as "Unable to replace bootstrap secret". New IAM: `PutSecretValue`, `UpdateSecretVersionStage` (lambda-app module,
  tftest, `scripts/infra-roots.mjs`). Pitfall: `awsRequest` drops an error code that contains a credential value, so a test using access
  key id `id` hides `InvalidParameterException`; use realistic fake credentials.
- GCP Secret Manager: versions are immutable and the old canonical was "version 1", so the canonical version is now named by the secret
  annotation `errtraq-bootstrap-version` (absent = version 1, backward compatible). `claim` therefore does one extra GET of the secret.
  `replace` reads the secret (etag, annotations), reads the canonical version (must equal `expected`), adds the candidate as a new
  version, then PATCHes `?updateMask=annotations` with the `etag` in the body; a concurrent pointer move changes the etag and the API
  answers 409 (412 also treated as lost), then the winner's document is returned. True CAS on the pointer. Residual: a losing writer leaves
  its added version unreferenced; superseded versions (including version 1 with the old DSN) stay enabled. New IAM:
  `secretmanager.secrets.update` (cloud-run-app module, tftest, `scripts/gcp-verify/iam.mjs`). The etag-on-PATCH behaviour is unverified
  against the real API and was only exercised against a fake.
- Kubernetes and Cloudflare KV: the `KV` port has no conditional write, so no CAS. `replace` does get, compare with `expected` (mismatch =
  return current), put, get back, `replaced = (value === candidate)`. Residual race: a writer between the compare and the put can be
  overwritten (last writer wins), and two racing runs can both see `replaced: true` when they put different documents. In practice both
  runs derive the same candidate (same org, one live project per slug), so they converge. A KV conditional write would close it (port change).

Verification and the emulated lanes are in the report of this task. The Cloudflare bootstrap Worker wrapper forwards `replace` and keeps
the document it returns for the response DSN.

## 2026-12-10 — Helm chart: one Ingress per exposure host

`templates/ingress.yaml` now renders one Ingress per host through the `errtraq.ingress` helper in `_helpers.tpl`. Names: the ingest Ingress (or the shared ingest and API one) keeps `<fullname>`; a split API host is `<fullname>-api` (still `<fullname>` when there is no ingest workload), then `-issuer` and `-release`. Upgrading a split stack therefore adds the `-api` Ingress and trims the first one's `tls` hosts; a shared-host stack renders as before. Annotations: `exposure.annotations` on every Ingress, `exposure.hostAnnotations.<ingest|api|issuer|release>` merged on top (host-specific wins; a shared ingest and API host takes both). Old values files render the same annotations on each Ingress. TLS lists that Ingress's host only. `scripts/helm-check.mjs` asserts one host per Ingress and the per-host annotations (fixture `ingress-host-annotations`, plus a mutation); the ingress mutations in `helm-mutations.json` were re-anchored on the new template text. HTTPRoutes are unchanged.

## 2026-12-10 — KV.putIf (compare-and-swap) and atomic Kubernetes/Cloudflare bootstrap vault replace

Closes the residual race of the Q9 entry. `KV` gained a required `putIf(key, expected: string | null, value, { ttlSec? }): Promise<boolean>`: writes only when the live value equals `expected` (`null` = absent or TTL-expired), replaces value and expiry together like `put`, a refusal is `false`. Required, not a capability: every KV can do it (Workers KV, which cannot, is not an adapter; Cloudflare uses `kv-d1`). Contract cases added first to `kvContract` (match, mismatch, null vs absent/present/empty string, counter text, N concurrent writers from one expectation -> exactly one wins, expired = absent, written TTL honoured, no ttl = permanent). The TTL case skips with `skip.ttl` (Redis and NATS lanes use real clocks), so expired-as-absent there is covered by the fake-clock unit suites only.

Per adapter:
- memory kinds (`kv-memory`, `store-memory`, testing `MemoryKV`): synchronous compare and write (no await between; an earlier draft with `await this.get` would have interleaved).
- `kv-d1`, D1/libSQL store facet: one statement. Value expected: `UPDATE ... WHERE key=? AND value=? AND live RETURNING`. Null: `INSERT ... ON CONFLICT DO UPDATE ... WHERE expired RETURNING`. A returned row = wrote.
- SQL store facet (Postgres, MySQL, Node SQLite): in a transaction under `dialect.lock('kv:<key>')`, the same lock as `increment`. `put` now takes that lock too, so a blind put cannot land between a putIf read and write.
- `kv-dynamodb` and `store-dynamodb`: consistent GetItem, then PutItem with `ConditionExpression` `#r = :previous` (the revision read) or `attribute_not_exists(PK)`; on `ConditionalCheckFailedException` re-read and re-decide (up to 128 rounds; ambiguous outcome checked by revision like `increment`).
- `kv-firestore`: get, then commit of a full set with precondition `updateTime` (or `exists: false`); precondition/already-exists/not-found re-reads. `store-firestore`: inside `runTransaction`.
- `kv-nats`: publish with `Nats-Expected-Last-Subject-Sequence` = revision read (0 absent), the `increment` mechanism; `ttl 0` writes an already-expired entry.
- `kv-redis`: Lua script `PUT_IF_SCRIPT` via `EVAL` (one key, cluster-safe, same REST and TCP path as `increment`); fake matches it byte for byte.

Grants: none changed. Every write role already holds the action `put`/`increment` use (PutItem, Firestore commit, Redis `+eval` and `+set`, NATS publish, SQL write privileges).

Both `kvBootstrapVault`s: `claim` is now `putIf(key, null, candidate)` then `get` (`created` = the putIf result), `replace` is get, compare, `putIf(key, expected, candidate)`, re-get; `replaced` is the putIf result and a lost swap returns the winner's document. Tests include a rival writer landing between the compare and the swap. Runbook, ARCHITECTURE.md (KV section) and the `BootstrapVault.replace` doc comment no longer carry the caveat.

## 2026-12-10 — Authenticated local archive lane (Keycloak + stock Lakekeeper) and DuckDB iceberg secrets

* `pnpm archive:smoke:auth` (`docker/archive/compose.auth.yaml` over `compose.yaml`, realm in `docker/archive/keycloak/realm.json`, `quay.io/keycloak/keycloak:26.0.7`) passes: bootstrap with a token, the whole spike through DuckDB oauth2, and Q7 negative checks (no token, garbage token, token without the `lakekeeper` audience: all 401; management API without a token: 401). The default lane is unchanged.
* DuckDB 2.0.1 (`@duckdb/node-api` 2.0.1-r.1, iceberg extension `f979b5b28a`) `iceberg` secret fields verified: `TOKEN` (static bearer), and `CLIENT_ID`, `CLIENT_SECRET`, `OAUTH2_SERVER_URI`, `OAUTH2_SCOPE` (oauth2; the extension fetches the token while the secret is created, so a wrong secret or unreachable endpoint fails at `CREATE SECRET`, not at ATTACH). `ATTACH ... (TYPE iceberg, ENDPOINT, SECRET errtraq_iceberg, ACCESS_DELEGATION_MODE 'none')`. The adapter's `icebergSecretSql` mirrors the TS client: scope defaults to `catalog` (Keycloak rejects unknown scopes, so a real config sets `scope`; the smoke uses `openid`); `tokenEndpoint` is effectively required for Lakekeeper, which does not serve `/v1/oauth/tokens`.
* Issuer pitfall: Keycloak puts `KC_HOSTNAME` into `iss`, Lakekeeper compares it with the discovery document at `OPENID_PROVIDER_URI`; both must be `http://keycloak:8080/realms/errtraq`, and the realm needs `sslRequired: none` because `keycloak` is not localhost. Keycloak 26 health lives on the management port 9000 (`KC_HEALTH_ENABLED`); the image has no curl, so the healthcheck is a bash `/dev/tcp` probe.
* `google-id-token` and `sigv4` stay refused for a Lakekeeper attach in the DuckDB engine (message now lists none, bearer and oauth2 as supported). The spike does not exercise the TS REST client, so it was not run with oauth2 here.

## 2026-12-10 — DuckDB iceberg ATTACH follows the server-advertised URI

The iceberg extension (DuckDB 2.0.1, ext `f979b5b28a`) switches to the `overrides.uri` of Lakekeeper's `/v1/config` after ATTACH. `duckdb_databases()` still shows the configured ENDPOINT, but every request goes to the advertised URI, and no ATTACH option ignores it (`IGNORE_SERVER_URI` and `OVERRIDE_URI` are "Unhandled options"; the binary's option strings are `endpoint`, `endpoint_type`, `authorization_type`, `access_delegation_mode`, `default_region`, `oauth2_*`, `support_nested_namespaces`, `max_table_staleness`). We documented `LAKEKEEPER__BASE_URI` (Lakekeeper advertises `<base>/catalog` verbatim) instead of refusing `ignoreServerUri` in the engine: a refusal would break setups whose advertised URI is fine, and a wrong one already fails loudly on the first statement.

## 2026-12-10 — MySQL lock-bucket contention

Scratch benchmark (deleted) on MySQL 8.4 in Docker (tmpfs, `--innodb-flush-log-at-trx-commit=2`): `recordEvent` from N concurrent writers spread over pools of 4 connections (one `mysqlDialect` pool per simulated process, as deployed), random issues, 5 s per cell, one run each, so roughly 10 % noise. The `lock` was wrapped to take bucket `fnv1a(key) % B` for B 1024 (shipped) or 65536 (extra rows seeded).

| issues | writers | B | ops/s | p50 ms | p95 ms | p99 ms | row-lock waits/op | wait ms/op |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 200 | 32 | 1024 | 1086 | 23.9 | 64.9 | 109.3 | 0.140 | 2.27 |
| 200 | 32 | 65536 | 1023 | 26.7 | 65.1 | 96.1 | 0.113 | 2.03 |
| 2000 | 32 | 1024 | 1244 | 22.9 | 46.6 | 68.4 | 0.035 | 0.44 |
| 2000 | 32 | 65536 | 933 | 30.6 | 68.8 | 94.2 | 0.012 | 0.20 |
| 200 | 128 | 1024 | 979 | 102.2 | 318.6 | 517.6 | 0.419 | 45.38 |
| 200 | 128 | 65536 | 1137 | 91.8 | 253.5 | 371.0 | 0.385 | 29.08 |
| 2000 | 128 | 1024 | 958 | 106.5 | 319.9 | 518.3 | 0.152 | 13.51 |
| 2000 | 128 | 65536 | 1145 | 99.2 | 222.9 | 297.7 | 0.057 | 3.50 |
| 2000 | 64 (+3 ms hold) | 1024 | 945 | 51.2 | 161.9 | 253.7 | 0.085 | 3.37 |
| 2000 | 64 (+3 ms hold) | 65536 | 956 | 55.3 | 144.1 | 235.2 | 0.027 | 1.24 |
| 1 (hot) | 32 | 1024 | 219 | 144.8 | 164.2 | 173.7 | 0.999 | 138.43 |

* Bucket collisions show up as lock waits at every size, but only matter at about 128 writers per database: 1024 buckets then cost about 16 % throughput and nearly double p99 on 2000 issues. At 32 writers the differences are within noise. Matches the birthday estimate (about 6 % of writers collide at 64, 12 % at 128).
* Changing `LOCK_BUCKETS` changes every key's bucket; old and new code running side by side would lock different rows for the same issue and lose mutual exclusion in `recordOccurrence`. A widening therefore needs the count persisted by a migration step and used by all code before a later switch. Not done.
* Harness pitfall: a hand-built `mysql2` pool without `mysqlPoolConfig`'s wire options and the session statement hung `migrate()` with the server idle; build pools with `mysqlDialect(url)`.

## 2026-12-11 — `archive-overflow` blob purpose

* The M4i follow-up note was stale: a blob purpose is an IAM scope over a prefix of the same bucket and the same runtime store (`allowedPrefixes` is one list for every purpose), exactly like `cron` and `subject-index`, so no second runtime binding exists or is needed. `archive-overflow` is the fourth purpose on S3 and GCS (`prefixes` / `scoped_prefixes`, descriptor `resources` and `capabilities`); R2 and existing buckets declare none and keep the manifests in primary through the `archive-overflow-shared` row.
* With the purpose, the archive role's primary blob rows are `read`, `delete`, `list` (overflow payloads, the purge's prefix sweeps) and it holds no primary `write`; the purpose carries `read`, `write`, `delete`, `list` (manifest put, get, housekeeping list and delete, project purge). Features `archive-overflow-purpose` / `-shared` mirror `cron-blob-purpose` / `-shared` but also require an archive.
* The `cron` role without an archive gets no grant on the purpose: giving it `list` and `delete` there pushed the per-topic cron inline policy to 8654 of 10240 characters (the test keeps 20 % free). Instead `projectBlobPrefixes(projectId, { archive })` drops the `archive-overflow/` prefixes when the stack has no archive (no archive worker ever wrote them). The `erasure/<project>/` prefix is still listed unconditionally, so a stack with no `subjectIndex` on the cron host lists a prefix its role cannot list on S3 (existing behaviour, not changed here; see TODO).
* Rollout order: code first, then infrastructure, or both in one apply. New code on old IAM works (the old primary grant still covers the prefix). New IAM under old code breaks only the old `project-delete` on the cron role of a stack without an archive (it lists `archive-overflow/`, now denied) until the new code lands; archive stacks are unaffected because the archive role holds the new purpose in the same apply. GCS is not narrowed for ingest and the consumer: primary stays bucket-wide there.

## 2026-12-12 — TODO sweep review

* The M5b project cursor follow-up was stale: the cron job enables `persistCursor`, and `runBundleCleanup` stores its position at `cron/bundle-cleanup-cursor`. The non-persistent rotating window remains available to other callers.
* Release deploy creation still reads and rewrites one blob. Concurrent writers can lose deploys or bypass the cap; a cross-process atomic contract and migration are needed, so the source TODO remains open.
* The UI bulk-seed test still writes 150 events to the shared server. Resolving its issue would not remove the events or statistics; isolation needs a separate project or server fixture, so the follow-up remains open.
* Project deletion always sweeps `erasure/`, including files left after a subject index is disabled. Its host now gets scoped list and delete on the `subject-index` blob purpose regardless of current index configuration; the separate subject-index file purge still requires the subject runtime and lease. The AWS policy change has not been verified on a real account.

## 2026-12-12 — Archive TODO reconciliation

* The Lakekeeper and S3 Tables append spikes and the deletion-vector reader investigation were already completed; the native Workers archive was subsequently exercised on Cloudflare. Closed the corresponding stale TODOs, while retaining the separate DuckDB v3 physical-erasure and real-cloud checks. Corrected stale planning language in ARCHITECTURE.md that still said Lakekeeper testing and subject erasure were unavailable.
* Removing `subjectIndex` before project deletion still skips the separate subject-index file and marker cleanup; the new unconditional permission only covers the `erasure/` file-list sweep. An existing bucket's operator-provided credentials must allow that sweep.
* The UI virtualization test now starts an isolated local server for its 150-event seed, restores the worker environment and tears the server down; a following test checks that the shared project has no bulk issue. Direct emulator configurations keep their existing server behavior, while the standard emulator runners do not select this test. The shared setup can leave an early-started fake provider running if initialization fails before its teardown is established; this pre-existing startup limitation also applies to the fixture.
* The full infrastructure mutation inventory passed in four disjoint `INFRA_MUTATE_ID` groups: 676 module and 140 generated-root mutations detected (816 total). Each run used its own temporary directory.

## 2026-12-12 — UI setup early failure cleanup

The UI e2e setup registers teardown before starting its fake identity providers and records each resource as it starts. If later startup fails, it now closes the providers already started and removes the run's temporary directory. A regression test injects a GitHub-provider startup failure after the identity provider starts.

## 2026-12-12 — Scoped blob contract for existing S3

`blobStoreContract` accepts an optional key prefix for valid keys, while keeping invalid-key tests unchanged. The default in-memory suite exercises both unscoped and prefixed forms; the winterbaume lane runs the full contract on `existingS3Blob` through `create()` with secret-source credentials under `payloads/`. The broader existing-S3 follow-up remains open for standalone configuration and real services.

## 2026-12-12 — Standalone secret values for existing S3

Standalone declares external value-secret delivery: `constructStack` already resolves runtime environment references into adapter bindings, and standalone has no Terraform output. `existingS3Blob` can therefore take `env(...)` for the key pair without an extra layer of environment variable names. A test validates the stack, checks missing-value failure and signs an S3 request with the delivered credentials; it also verifies that Terraform generation is not applicable. The endpoint and region remain literals and real-service tests remain open.

## 2026-12-12 — Existing S3 endpoint and region references

`existingS3Blob` accepts runtime environment and stack variable references for its endpoint and region, while `s3Blob` keeps its existing configuration contract. The S3 runtime checks resolved values before constructing the client, including rejecting non-strings and invalid endpoints. Tests cover standalone resolution and a deployed AWS plan through its generated config bindings and a signed request. Real-service verification remains open.

## 2026-12-12 — Dead-letter recovery after a secret failure

The dead-letter runbook now describes the Cloud Run archive run's invalid UTF-8 secret failure and recovery. Replaying an ingest claim requires its staged envelope; the recovery job may already have processed it, or the default 14-day lifecycle may have removed it. A missing envelope cannot be reconstructed by replay. The original real-run message was not replayed; this closes the documentation alternative only.

## 2026-12-12 — Cloud Run archive status reconciliation

The old G-archive TODO and ARCHITECTURE.md still said the Cloud Run archive was unavailable and Lambda had a separate worker composition. M7g2 shipped the archive, the 2026-12-06 real-project run exercised it, and Lambda adopted `composeRoleWorkers` in 9f84742. Updated those entries; an archive stack in the GCP emulator lane remains open.

## 2026-12-12 — Cloudflare and Kubernetes status reconciliation

The same architecture review corrected two other stale status descriptions: Cloudflare run 1 completed the M6k0 probe and runbook section 11, and the Helm chart automatically makes the bootstrap Job an ordinary Job on fresh installs with quick-start subcharts (upgrades use the hook). Their remaining limitations stay in TODO and the runbooks.

## 2026-12-12 — Deduplicate IAM connect policies

ElastiCache, MemoryDB and the RDS IAM SQL selections exposed separate read, write and delete policy references even though the corresponding Terraform module outputs contain the same connect-only document. The selections now use one reference for those capabilities; `deriveAccess` still records each capability and deployment deduplicates the common reference. Per-role policy outputs remain unchanged. Existing Lambda roots may renumber indexed `capability-*` resources when regenerated, so operators should review the Terraform plan.

## 2026-12-13 — MemoryDB source contract

The subnet group must use `local.subnet_ids` because `var.subnet_ids` bypasses the created network. The source check scopes this assignment to the subnet group and the Valkey engine to the cluster. Both targeted mutations now fail both checks (Terraform and source).

## 2026-12-14 — Managed KV verification scope

The December 2 runs are recorded in [managed KV results](./LTM/managed-kv-and-runs.md#run-results). A14 policy counts predate the December 12 IAM deduplication. Run C held a connection with token refresh for 70 minutes and did not measure subnet address usage (C8). The plan and TODO now distinguish those results from remaining checks.

## 2026-12-15 — Review of the Codex TODO sweep (364bd26)

Claude reviewed 364bd26 and found no defects. Full `pnpm typecheck`, `pnpm lint` and `pnpm test` passed (6323 tests passed, 1684 skipped); the new `packages/ui/e2e/global-setup.test.ts` also runs in the default vitest path. The Playwright UI lane was not run.

* The IAM connect deduplication is sound: the `read`, `write` and `delete` outputs of `rds-iam-access`, `elasticache`(`-iam-access`) and `memorydb`(`-iam-access`) all evaluate to `local.connect_policy`, so collapsing them to `read/primary` changes only Terraform addresses (indexed `capability-*` resources may renumber), not access.
* `project-delete-subject-{cron,archive}` gate the same way as `project-delete-{generic,archive-*}` (cron only on a function platform without an archive) and skip `secret-binding` adapters.
* Minor, not fixed: `scripts/infra-roots.mjs` hard-codes the three root names whose bootstrap grant collapses to `store:read`, so a new IAM SQL root needs adding there. Cloudflare cron and archive now receive an `ERRTRAQ_BLOB_R2_SUBJECT_INDEX` binding to the same bucket, which is unused without a subject index (harmless). The isolated bulk fixture runs the whole global setup (four UI builds, fake providers, proxies) for one test, which is slow; a separate project on the shared server would be cheaper.

## 2026-12-15 — Follow-up on the 364bd26 review points

* `scripts/infra-roots.mjs` now derives the expected bootstrap store grants from the store descriptor: capabilities whose `primary` rows name the same policy output collapse to the first. All 49 root fixtures pass `prepareRoot`.
* Correction: the Cloudflare `ERRTRAQ_BLOB_R2_SUBJECT_INDEX` binding is not noise. On a binding-presence platform a binding is how a purpose is granted, exactly as `erasure-cron` delivers it with a subject index; the R2 runtime itself serves every prefix through the primary binding. Left as is.
* Correction: the UI variants are copies of `dist/`, not builds. The bulk fixture's cost is the second server, the seed, the preview servers, the proxies and a Vite dev server. No API creates a project, so a separate project on the shared server is not available; the fixture now calls `startUiHarness("plain")`, which stops after the server, the seed and the plain UI.
* Real-AWS verification of the purge host's `subject-index` list and delete is now its own owner-run TODO.

## 2026-12-15 — TODO sweep: mTLS adapters, Kubernetes unsigned headers, Cloudflare protection

Of 117 open TODO items and 4 source `TODO` comments, only five were code-only; the rest need a real account, a measurement or an owner decision (list in `.agents-workspace/tmp/consolidated-todos.md`). Six Sonnet subagents ran in parallel; Claude reviewed and committed.

* **mTLS to backing services (2f1d01f).** `tls: { caPath, certPath, keyPath }` on the SQL stores (secret mode), kv-redis and both NATS adapters. Review findings fixed before the commit:
  * The store-sql schema and its `node:fs` reader were in one file, which the D1 and libSQL selections imported, so `errtraq build` for Cloudflare failed to bundle (`Could not resolve "node:fs"`). The schema now lives in the Workers-safe `tls-config.ts`.
  * Two new tests built their temp path from `process.cwd()`, so they passed only when run from the package directory. They now resolve from `import.meta.dirname`.
* **TLS caveats.**
  * Rotation differs by driver. The SQL drivers read the `ssl` getters for every new connection, and NATS reads the files on each (re)connect. node-redis reconnects with what it read when the client was created, like the older `caPath`, so a rotated file reaches Redis only when the client is recreated.
  * With `tls`, Postgres refuses other `ssl*` URL parameters and `sslmode=disable`, and MySQL refuses an `ssl` parameter, because the drivers let the URL override the `ssl` object.
  * The SQL IAM modes refuse `tls`.
* **Kubernetes unsigned headers (b1675bf).** The design (KUBERNETES_DESIGN section 5) left open how to identify the proxy pods. The fail-closed choice: the chart schema requires `networkPolicy.enabled` and every `ingressFrom` peer to carry a non-empty `podSelector`, so namespace-only peers, `ipBlock` and empty selectors are refused. The secret reaches the pod only as a `secretKeyRef`, and the pod refuses to start without it. An agent's claim that `ARCHITECTURE.md` line 1421 said Kubernetes refuses unsigned headers was wrong: that line is about Cloud Run.
* **Cloudflare protection (df569b2).** The check is a descriptor assertion, because `infra:mutate` only mutates HCL inside a module and cannot reach the adapter `inputs()` that forgot the variable.
* **Not committed:** the GCP emulator archive lane, written but never run, because Docker (Colima) was stopped. It uses no production seam: the fake catalog is served over loopback, and a preload routes the catalog and GCS hosts.
* **Design only:** the native archive sweep bound, in `ARCHIVE_SWEEP_BOUND_DESIGN.md`. The recommendation is intent records with the manifest list as the commit witness, since a listing cursor alone cannot bound the manifest reads.

## 2026-12-15 — Intent records for the native archive sweep (option B)

The owner chose option B. The implementation is 9b25dfe, by a Sonnet subagent, reviewed by Claude.

* A 409 retry writes a new manifest and manifest list on every attempt. An append is therefore data files plus N (manifest, list) pairs, and a committed operation can still own orphans: the losing attempts. The sweep keeps only what the committed list names.
* Intent deletes go with the record that names the committed list last. A leftover record holding only data reads as "never committed", and the crash matrix caught it deleting live data that way.
* **The missing-witness trap.** A committed operation's snapshot can disappear within the grace, because the erasure worker calls `expireSnapshots(now)`. A missing witness then reads as "never committed", which would delete data files that later manifests still carry forward.
  * The first version recorded the largest cutoff in one object with a read-then-put. Expiries of different projects run under different leases on the shared table, so a housekeeping expiry (now minus 7 days) could overwrite an erasure's cutoff (now) and reopen the trap.
  * The fix is one immutable marker per expiry, with the cutoff in the name, and the sweep takes the largest. Markers older than the decision horizon are pruned, at most 10 per call.
  * A deterministic test cannot reproduce the old interleaving. The guarantee comes from never reading before writing.
* Corrupt intents are moved to `errtraq/intents-corrupt/`; left in place, 50 of them would have exhausted the per-tick bound forever.
* The daily full sweep also clears the intents of operations it has resolved, including over-age and undecided ones, because it decides by manifest reachability. The marker of its last run is in `errtraq/intent-state/full-sweep.json`.
* Not run yet: real R2 and the opt-in Lakekeeper and workerd matrix lanes. `pnpm test:workers-smoke` passes. The first call after deploy runs a full sweep, because no marker exists yet.

## 2026-12-15 — GCP emulator archive lane: first run, and why the lane can skip silently

* `pnpm test:gcp-emulated` with the new archive stage passed on its first run with no code change: 124 tests, the base end to end, project deletion, alerts, then the archive stage (12 events moved from Firestore to Iceberg in one catalog commit, 16 events paged gapless across the watermark).
* The first attempt printed `SKIP GCP emulator tests` and exited 0. Two host problems stacked:
  * The host Docker config routes `gcr.io` through the `gcloud` credential helper. With an expired `gcloud` login, the pull fails even though the image is public. Pulling with a temporary `DOCKER_CONFIG` holding `{}`, plus an explicit `DOCKER_HOST` for the Colima socket (a fresh config has no `colima` context), avoids the helper.
  * The Colima VM resolved `gcr.io` to an address it could not reach (connect timeout), while the host's answer worked from inside the VM. A temporary `/etc/hosts` line in the VM for the pull got the image; the line was removed afterwards. Docker Hub was reachable throughout, so `fake-gcs-server` pulled normally.
* Because a missing image is a skip, not a failure, a lane run that exits 0 must be checked for the `PASS archive` lines before it counts as run.

## 2026-12-15 — Real AWS archive run r1215 (Lambda, DynamoDB, S3 Tables)

Part of the owner's "full real cloud stack tests" (AWS, then GCP and Cloudflare). Account errtraq-sandbox, us-east-1,
a copy of `stacks/aws-dynamodb-archive.ts` named `errtraq-r1215`, `protection: "disposable"`, an `errtraq` JWT issuer.
All checks passed after one product fix:

- Apply 121 resources; the repeat plan was empty. The @sentry/node end to end grouped 3/1/1 within 4 s; 401 without a
  token.
- Inline policy sizes (limit 10240): archive 7567, api 3121, cron 2932, record 2779, consumer 2022, ingest 1685.
- Project deletion with the archive role: `erasure/2/` removed on the first tick, no `AccessDenied`. The cron role's half
  (a stack without an archive) was not run.
- Archive: 20 events seeded 40 days back moved in one batch; the archived event read took 14.1 s cold, the issue list
  0.6 s; the hot rows were gone (count the `EV|` key prefix: ids are hex-encoded in DynamoDB keys, so a lookup by the
  raw id proves nothing).
- Teardown: state empty, both bootstrap secrets deleted, inventory clean.

Findings:

- Product bug, fixed: on Lambda nothing created the DuckDB archive table. The engine creates it only in `ensureTable`,
  which the Kubernetes archive workload calls and the Lambda entry did not, so every archival run failed with "Table with
  name events does not exist" and housekeeping logged snapshot-expiry 404s. The Lambda entry of the archive role now runs
  `ensureTable()` once per instance at init (the api role only reads and does not); regression assertions in
  `packages/cli/src/build.test.ts`. The Cloud Run entry was not changed: GCP run 1 created its table, so check how before
  assuming the same gap there.
- Docker 29 pushes an image index with a provenance attestation and Lambda refuses it ("image manifest ... not
  supported"). `docker build --provenance=false` (docs updated); the arm64 manifest digest works as a stopgap.
- A disposable destroy still fails on the S3 Tables namespace (the engine-created tables) and on a non-empty ECR
  repository; deleted by hand, documented, TODO added.
- Local probes using the repo's AWS adapters do not read SSO profiles: export the credentials first
  (`aws configure export-credentials --format env`).
- Process: every Terraform plan waited for its own approval. The waits ran the AWS leg past the 21:00 stop time before
  GCP started; the owner asked for one approval per phase (setup, deploy and tests, teardown) from now on.

## 2026-12-15 — Real GCP archive run r1215g (Cloud Run, Firestore, lakekeeper-firestore)

Second leg of the owner's full real-cloud run, with one approval per phase. Project errtraq-sandbox, asia-northeast1,
stack `errtraq-r1215g` from `stack.mjs --archive` at ebc6aa3; catalog image lakekeeper-firestore e567dd6. All PASS,
no product change:

- Apply 200 resources in 53 min (Firestore index builds, as in run 1); the repeat plan was empty.
- Bootstrap created, then "already existed" for everything. SDK end to end 3/1/1 in 13 s; 401 without a token.
- Catalog: 403 with no identity, as the operator and as consumer; 200 for archive and api (with `?warehouse=`) once the
  warehouse exists. Before the first archival both answer 400/404, as in run 1.
- 1000 events seeded 32 days back (one 210 KB overflow) moved in one batch on a forced planner run (one append
  snapshot, 1000 records); hot rows and the overflow blob gone; archived and overflow events read in about 0.8 s, the
  issue list 0.24 s, the overflow payload whole.
- Destroy 200 in 25 min; inventory empty (14 categories). Left: enabled APIs.

Findings (operator procedure, not product):

- Cloud Build now runs as the compute default account, which has no roles here, and refuses the legacy
  `@cloudbuild.gserviceaccount.com` account by name. A run-scoped build account (`cloudbuild.builds.builder`,
  `logging.logWriter`) worked; the catalog build took 23 min. Upload a `git archive` of the catalog commit: its
  `target/` is 54 GB and it has no `.gcloudignore`.
- The bootstrap service answered 403 ("lacks run.routes.invoke") for about 4 minutes after the apply although the
  binding was in place: IAM propagation. Retry before suspecting the binding.
- The owner's project-level `serviceAccountTokenCreator` predates the runs, so "grant temporarily, remove at teardown"
  removed the owner's own binding; it was restored at once. Check for an existing binding before adding a temporary one.

## 2026-12-16 — Fixes for the r1215 real-run findings

Owner request after the AWS and GCP legs: address what the runs found. Implemented by Claude (this session).

- Disposable AWS archive teardown. The table bucket already had `force_destroy`, but Terraform destroys the namespace
  before the bucket and S3 Tables refuses a namespace that holds tables, and the AWS provider (6.75) has no force option on
  `aws_s3tables_namespace`. Moving the namespace out of Terraform (engine-created, so the bucket's `force_destroy` takes
  everything) was rejected: it widens the archive role with `CreateNamespace` and would plan a namespace destroy on every
  existing production stack. Chosen instead: `errtraq archive drop-tables` (ListTables, DeleteTable with the operator's
  credentials, refused unless `protection: "disposable"`, dry run unless `--execute`), run before the destroy. The ECR
  repository now gets `force_delete` from a new `protection` input of `lambda-app`, wired from the stack; two mutations
  cover it. Neither is run against real AWS yet (TODO).
- The Cloud Run entry has no DuckDB engine (GCP uses the native engine, which creates its table on first use), so the
  Lambda `ensureTable` gap fixed in ebc6aa3 has no Cloud Run twin.
- Cloud Run bootstrap: a 403 now says a binding from the last few minutes may not be in effect yet (r1215g waited about
  4 minutes). GCP archive docs: build the catalog from a `git archive` with a named build account. G8 run 1 plan: read the
  project policy before a "temporary" token-creator grant.
- Gotcha: a `terraform init` inside `infra/modules/<provider>/<module>` leaves a lock file that `infra-mutate.mjs` copies,
  and the mutation init then fails on the version pin. Remove `.terraform/` and `.terraform.lock.hcl` after running module
  tests by hand.

## 2026-12-16 — Real AWS teardown run r1216 (drop-tables and ECR force_delete)

Checks the b6554715 teardown path on real AWS. Account errtraq-sandbox, us-east-1, a copy of
`stacks/aws-dynamodb-archive.ts` named `errtraq-r1216` with `protection: "disposable"`, at b6554715. PASS, no product
change:

- Apply 121 + 11 resources in 71 s; the repository plan showed `force_delete = true`.
- One `{"job":"archive-planner"}` invoke of the archive function created the `events` and `erasures` tables at init (the
  ebc6aa3 fix), with no archival needed.
- `errtraq archive drop-tables --table-bucket-arn <arn>`: the dry run listed both and changed nothing; `--execute`
  dropped both (exit 0); a rerun found 0 tables (exit 0).
- One destroy removed all 132 resources in 109 s, with an image still in the repository and the namespace in place.
  Inventory empty (Lambda, DynamoDB, SQS, S3, S3 Tables, ECR, IAM, logs, EventBridge, secrets).

Note: drop-tables does not derive the bucket ARN from the stack name; pass `--table-bucket-arn` (the docs show it) or
set `ERRTRAQ_ARCHIVE_WAREHOUSE`.

## 2026-12-16 — Real Cloudflare archive run r1216c (Workers, D1, R2 Data Catalog)

Third leg of the full real-cloud run, one approval for all phases, stop 19:00. Owner's disposable account, `workers.dev`
only, `stacks/cloudflare-archive.ts` as `errtraq-r1216c` with `protection: "disposable"`, the bootstrap role and an
`errtraq` issuer, at b6554715. PASS after two operator-procedure fixes, no product change:

- Apply 28 resources in 8 s; the repeat plan was empty. Migrate and bootstrap on the first try. SDK end to end 3/1/1
  in 1 s; 401 without a token.
- Archive: 60 events (their `received_at` moved 40 days back in D1) moved at the 18:00 tick in one batch (`rows` 60);
  D1 `events` empty afterwards; the API read the issue list in 0.8 s, an issue's 25 archived events in 1.9 s and one
  archived event in 2.1 s. The archive kept each event's original `dateReceived` (partition `2026-12-16`): moving the
  column changes only what the planner selects.
- Intent records (9b25dfe) on real R2: the append left nothing under `errtraq/intents/` and wrote
  `intent-state/full-sweep.json`. A planted crashed operation (an intent and a junk `data/` object, both named 2 h in the
  past) was deleted at the 18:15 housekeeping tick ("Archive orphan sweep" deleted 1, `orphansDeleted` 1); the daily
  full sweep had already run at 18:00, so the intent sweep did it. Committed files untouched.
- Teardown: dropped `events` and the `errtraq` namespace through the catalog (204), emptied both buckets, destroy 28 in
  7 s, empty state. Account inventory: no Workers, D1, queues or buckets; the catalog reads `inactive` (as do older runs').

Findings:

- Catalog tokens scoped to the bucket only pass `GET .../v1/config` but get 403 "Insufficient permission for R2 Data
  Catalog Warehouse" on every namespace and table call, and the 17:00 archival failed (`CatalogAuthError ... loadTable
  failed (403)`). The account-level catalog grant is required; the user docs said "scope them to the bucket" only.
  Fixed in ae6fe1ba (docs and runbook).
- A Worker missing a declared secret answers 503 to every request, health included, and logs only "Initialization
  failed" with the error class: the deployed plan checks every `secret_names` entry at start. The docs said it fails at
  the first request that needs it; fixed in ae6fe1ba. To see the message, run the built bundle under Node with the
  catch's `reason` patched to the stack and fake D1/R2 bindings (a two-minute check).
- The owner's Terraform token stopped working mid-run (invalid everywhere) while the catalog tokens were being made;
  a new one was minted. Keep the tokens in files beside the stack rather than in the shell environment.
- `tail.mjs` (Workers tail over the API, `trace-v1`) needs an explicit `process.exit` after closing the socket.

## 2026-12-17 — Real AWS run r1217 (cron role: project-delete and bundle-cleanup) and intent cells in the matrix lanes

Real run r1217: account errtraq-sandbox, us-east-1, a copy of `stacks/aws-dynamodb.ts` named `errtraq-r1217` with no
archive, per-topic queues, `protection: "disposable"` and an `errtraq` JWT issuer. Zip Lambdas, so no ECR. PASS, no
product change:

- Apply 99 resources in 138 s. Bootstrap (direct) created org `r1217`, project `p1` (id 1).
- Planted locally through the adapters: one pending bundle whose `pendingExpiresAt` was 2 h past, with its manifest and
  bundle files and two debug-ID claims (as a `register` that crashed before activation), and three files under
  `erasure/1/`.
- `{"job":"bundle-cleanup"}` on the cron function: `cleaned: 1, failed: 0`. The row, both debug-ID markers and both
  files were gone. The DynamoDB GSI `Query` that has no `LeadingKeys` condition works with the generated grant.
- `DELETE /api/0/projects/r1217/p1/`: 401 without a token, 204 with `project:admin`, then 404. The first
  `{"job":"project-delete"}` tick removed the three `erasure/1/` files (`blobs: 3`) with no `AccessDenied`. The cron role
  hosts `project-delete` when there is no archive. The tombstone (after the one-hour settle) was not waited for.
- Cron role inline policies: 6660 characters in 14 policies (limit 10240). r1215's 2932 was an archive stack, where the
  archive role hosts `project-delete` and more grants sit there.
- No error or `AccessDenied` in any function log. Destroy 99 in 121 s; bootstrap secret deleted; inventory clean.

Matrix lanes: the intent-record crash cells (append, deletion-vector commit, physical erasure, each left or retried,
then swept) and the committed-intent case moved from `intents.test.ts` into `test-support/matrix.ts` as layer 2d, with
a `minCells.intent` guard. Lakekeeper with winterbaume: 148 tests passed in 263 s, 2d ran 62 cells. workerd: 133 passed,
2d not registered, because its cleanliness check lists the warehouse and reads manifests, which Node cannot do against
Miniflare R2. Implemented by a Sonnet subagent, reviewed by Claude.

## 2026-12-18 — AWS real-run probe set (`scripts/aws-verify/run.mjs`)

The AWS counterpart of `scripts/gcp-verify`, for AUTH-a. Not run against AWS yet. `--phase probes` runs auth, sdk, iam and
logs; `--phase inventory` runs after the destroy. Decisions and limits:

- No `@aws-sdk` clients exist at the repo root, so `aws.mjs` signs SigV4 over `fetch` (checked against AWS's get-vanilla
  test vector). Credentials come from the environment, or from `aws configure export-credentials` when `--profile` is
  given, so SSO profiles work.
- Negative tokens (expired, another issuer, another key) are signed by hand in `lib.mjs`: `errtraq token mint` refuses
  to mint them. Valid tokens come from the CLI.
- The API has no project-create route, so the `project:admin` 204 delete is skipped. Scope checks use ids and slugs that
  don't exist, so the probe set changes nothing.
- The IAM matrix (`iam-matrix.mjs`) cites the HCL for each row. Whether `SimulatePrincipalPolicy` evaluates the
  `dynamodb:LeadingKeys` `ForAllValues:StringLike` and `Null` conditions as the rows assume is unconfirmed. The
  simulator does not see bucket policies or SCPs. The issuer rows and the cron subject-index and archive-overflow rows
  are marked `inferred`.
- `handler.ts` logs through `console.error`, so every `logger.error` is an `ERROR` line to the logs probe;
  `--logs-ignore` allows known-benign ones.
- It reuses `parseFlags`, the reporter, `poll`, `createHttp` and the Sentry helpers from `scripts/gcp-verify`.

Implemented by a Sonnet subagent, reviewed by Claude. 96 offline tests pass (with the ALB tools' tests).

## 2026-12-18 — Real AWS run r1218 (probe set live, symbolication)

Account errtraq-sandbox, us-east-1. The r1217 stack again (`errtraq-r1218`: no archive, per-topic queues, disposable,
`errtraq` issuer), then the `release` role added in a second apply. The run first stalled overnight: the 03:00 window
passed with nothing applied (the SSO session had expired), and it ran 08:58–09:10 under a new approval.

- Apply 99 in about 2 min, direct bootstrap. The probe set's first live run: auth 28 passed, 1 skipped (no
  project-create route); sdk 8 (3/1/1 grouping, reopen at count 4, duplicate envelope counted once); logs 5. IAM aborted
  on `SimulatePrincipalPolicy` throttling. Fixed in `aws.mjs` with an exponential backoff that only live runs enable
  (`createAws({ retries })`, unit test added). The rerun passed 20 of 20, so the LeadingKeys rows hold under the
  simulator.
- Symbolication, first attempt with no `release` role: sentry-cli 2.41.1 fell back to a legacy release-file upload
  (400). sentry-cli 3.8.4 then reached assemble and got a 500. The API function logged `S3 put failed (403,
  AccessDenied)`, because the API holds blob read only on Lambda (owner decision 2026-12-09; the docs say Lambda needs
  the role). The API should refuse with a 403 up front instead (TODO).
- With `roles`, `split` and `http` including `release` (14 added, 5 updated in place, 60 s): the API answered uploads
  403 "served by the stack's release endpoint". The upload through `release_url` with a `release:write` token
  succeeded. A minified event with a `debug_meta` sourcemap image, sent through ingest with the DSN, read back
  `symbolicated: true` with `src/app.ts` and the source line after 4 s. The consumer's `release-read` and bundle reads
  work.
- Destroy 113 in 115 s, bootstrap secret deleted, the inventory probe passed 9 of 9.

## 2026-12-18 — sentry-cli 2.x uploads artifact bundles

Real run r1218 showed sentry-cli 2.41.1 falling back to a legacy release-file upload. Errtraq rejects that upload, so 2.x
could not upload at all. The 2.41.1 source (`FileUpload::upload` in `src/utils/file_upload.rs`) explains why:

- 2.x takes the chunked path only when the chunk options' `accept` lists `release_files`. Otherwise it POSTs each file
  to `releases/<v>/files/`. With `artifact_bundles` (or `artifact_bundles_v2`) and a project, the chunked path then
  assembles an artifact bundle at `organizations/<org>/artifactbundle/assemble/`, so listing `release_files` does not
  bring back legacy release files.
- 2.x also GETs `projects/<org>/<project>/releases/<v>/files/` (with and without `checksum`) before uploading, even with
  `--no-dedupe`, and aborts on an error.

Fix: `accept` is now `["artifact_bundles", "release_files"]`. GET on the release-files list, at org and project level,
answers `[]` behind the usual org/project guard. Legacy writes and single-file reads stay 400. Checked locally:
`getsentry/sentry-cli:2` (2.41.1) and `:3` (3.8.4) in Docker, against an in-memory API on 0.0.0.0. Both report
"Upload type: artifact bundle", and both repeat uploads succeed. The LTM note that "`accept` is not read by the CLI"
holds for 3.x only.

## 2026-12-18 — No `release` role on Lambda or Cloud Run: 503 and a stack warning

Owner decision on the r1218 finding: a 503 is the right answer when the role is missing, and validate should warn (or
reject; we warn, so stacks that never upload stay valid).

- `createApiApp({ releaseUnavailable: true })` answers every release-surface write (not GET, HEAD or OPTIONS) with a
  503 saying the stack needs the `release` role. The generated Lambda and Cloud Run entries set it when
  `plan.release !== true`. `releaseUrl` and `releaseElsewhere` still win with their 403. Release creation is refused
  too, the same as on the 403 path.
- The platform manifest gains `releaseNeedsRole` (true for aws-lambda and cloud-run). `stackWarnings` warns at
  `platform.config.roles` when such a stack lacks `release`, so `validate` and `build` print it. Every example
  Lambda/Cloud Run stack without the role now warns. The durable-KV and alerts stack tests filter that warning out
  (`otherWarnings`), since they assert their own warnings exactly.
- Pre-existing flake fixed on the way: `build.test.ts` "passes stackArchive ..." matched the minified plan variable with
  `\w+`, and esbuild named it `$t`. Its regex and the plan lookup now allow `$`.

Implemented by a Sonnet subagent; review, the build-test regex and the stack-test filtering by Claude. Full `pnpm test`:
6468 passed.

## 2026-12-19 — aws-verify: IAM rows for the archive role

- The archive role's `write` and `read` store policies carry no `LeadingKeys` condition, so it may `PutItem`, `UpdateItem` and `GetItem` on every namespace. `rowsFor` cancels a deny only on an exact `(action, resource, key, prefix)` match, so a host merging `archive` with `cron`, `consumer` or `api` would have reported their key-specific denies (`PutItem` on `EV|`, `TOKEN|`, `KEY|`, `IS|`; `GetItem` on `EV|`, `KEY|`, `ORGSLUG|`; `UpdateItem` on `PROJECT|`) as violated. The archive rows therefore allow those exact keys, citing the missing condition. Real stacks host `archive` alone, so this only guards merged variants.
- The archive role holds no `metadata-delete` and no `kv` policy: `DeleteItem` is denied everywhere; events and project data go through `BatchWriteItem` (`delete` under `EV|*`, `project-purge` under its own prefixes).
- `facts.queues` now carries `archive_project` (the physical queue key from the deployment, `<stack>-archive_project`); the rows are `inferred` and are skipped when the stack has no such queue.
- Not covered: the `s3tables` grants of the archive role (table bucket and `table/*` ARNs); that needs a resource kind built from `ERRTRAQ_ARCHIVE_WAREHOUSE` (the function environment already holds the table bucket ARN).

## 2026-12-19 — Real AWS run r1219 (guard migration of a 0.0.0 state, the 503 without the release role, archive IAM rows)

Account errtraq-sandbox, us-east-1, profile `errtraq-sandbox`, 14:10–14:23 under a 17:00 stop. PASS after one probe
fix (no product change).

- Guard migration: a separate root applied the `v0.0.0` DynamoDB module (identical to `1d7886bf^`) as a `production`
  store, 4 resources. Switched to the current module, the plan was one move (`store_production_metadata[0]` to
  `store_metadata[0]`) and one add (`production_guard`), nothing changed or replaced; the repeat plan was empty. The
  teardown page's retirement path then held on real AWS: a destroy plan fails with `Instance cannot be destroyed`,
  `state rm` of the guard, `disposable` planned one in-place change (`deletion_protection_enabled` off), destroy 4.
- Archive stack (`stacks/aws-dynamodb-archive.ts` plus the `errtraq` issuer, no `release` role): ECR target apply 11,
  image push, full apply 121, bootstrap. `validate`, `build` and `bootstrap` printed the release-role warning.
- Probes: auth, sdk and logs all passed (1 skip as in r1218). IAM: archive 43 allowed / 29 denied and the api's S3
  Tables read rows passed. One failure was the matrix's, not the product's: the cron rows assumed a stack without an
  archive, where cron hosts retention and project-delete. On an archive stack those jobs are on the archive role and
  cron holds only bundle-cleanup, blob and its own prefixes. Matrix rows now take `stack: "archive" | "no-archive"`,
  `rowsFor(roles, { archive })` filters them (the probe sets `archive` when a deployed function hosts the archive role),
  and on an archive stack the six purge requests are expected-denied for cron. Rerun: 24 of 24.
- 503: POST to releases, chunk-upload and artifactbundle/assemble answered 503 with the role message, with and without
  a token (the check runs before authentication, so an unauthenticated write also gets 503, not 401); GETs with a token
  200. `sentry-cli` 2.41.1 `sourcemaps upload` exits 1 and prints the message with "(http status: 503)".
- Teardown: `archive drop-tables` (2 tables), destroy 132, bootstrap secret deleted, inventory 9 of 9.

Notes: the table bucket is named `<stack>-archive`, not `<stack>`. In zsh, `"$REPO:run"` applies the `:r` modifier;
write `"${REPO}:run"`.

## 2026-12-20 — TODO sweep: almost nothing open is fixable offline

A triage of the 111 open TODO.md items (table in `.agents-workspace/tmp/consolidated-todos.md`): 58 need a real cloud
run, 23 are design, 21 wait on an owner decision, 7 need an emulator, one was offline-fixable and one was already done.
The three `TODO(M5/M8)` code markers are later-slice design.

- Fixed: the CloudFront SPA rewrite now gets every file of the build (`var FILES`), so a navigation to a missing
  `/assets/x.js` gets `index.html` as on the standalone server. When the JSON list passes 6144 characters, `main.tf`
  falls back to the root files plus top-level directories (`PREFIXES`), and a precondition keeps the function under
  CloudFront's 10 KB. `scripts/aws-emulated/ui/edge.mjs` builds the same lists, so the emulated UI lane runs what the
  module deploys.
- Closed: the 4 KB Lambda environment note (enforced by `assertEnvironmentFits`).
