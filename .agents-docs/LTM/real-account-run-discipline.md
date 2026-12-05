# Real-Account Run Discipline and G8 Close-Out Decisions

## Summary

Cross-cutting rules distilled from Errtraq's owner-approved real-cloud runs (G8 on GCP, the KV runs A to D, ALB-b): how runs are planned, how probes reach private resources, how teardowns go wrong, and what the runs really cost. Also records the owner's G8 close-out decisions, which are product answers that later slices implemented. Specific run results live in [managed-kv-and-runs.md](managed-kv-and-runs.md) and [alb-exposure.md](alb-exposure.md). Project rules (no `terraform apply` by agents without approval, stay inside the repo) are in `CLAUDE.md`.

## Key Facts

- Runs are owner-approved: every apply is shown and approved, one Terraform root per command, destroys never bundled across roots, and the stop time is checked before every step (not only at the start).
- Run plans set `protection: "disposable"` from the start, keep logs and plan files outside the generated root, and use a budget (10 USD per KV run; the three AWS KV runs billed about 0.33 USD).
- A VPC-private service needs an in-VPC probe (a Lambda or Cloud Run job given the module's own policy documents); the probe is `scripts/kv-verify/`.
- Cost surprises come from created networks (interface endpoints), not the cache itself.

## Details

### G8 close-out decisions (owner, 2026-11-28)

| Topic | Decision |
|---|---|
| Pub/Sub service agent token creator grant | Dropped from the module. Run 2 delivered OIDC push without it; projects whose service agent predates April 2021 may need it added by hand (module docs say so). |
| Ingress | Non-public Cloud Run services default to `INTERNAL_ONLY` (run 1 variant B: push, dead letters and Scheduler all worked); overridable per stack. |
| Push and scheduler service accounts | Default names derive from the stack name so two stacks share a project; explicit names in config still win. |
| Cloud SQL server certificate verification | Modelled on the Cloud SQL Go connector (`internal/cloudsql/tls_verify.go`, `refresh.go` at main 2f0e2e38): always verify the chain; server name from a configured domain name or else the Admin API `dnsNames[0]` / legacy `dnsName` with any trailing dot stripped; with no name (per-instance CA) the leaf CN must be `<project>:<instance>`. Errtraq copies this without the connector's fallback from a failed hostname check to the CN check, so a hostname mismatch stays a failure. The per-instance leaf CN is taken from the connector's behaviour, not observed (run 2 kept only CA certificates, subjects `Cloud SQL Server CA` and `Google Cloud SQL Sub Server CA`), so a later real run must confirm it. |
| Bootstrap audience | Keep `errtraq-push` only. A user account can mint neither that audience nor the service URL audience, so operators impersonate a service account either way; document the command. |
| Cloud SQL connection cap | Lower the default `max_instance_count` for Cloud SQL stacks rather than add a budget check; document the budget derivation (functions times max instances times pool size, against the tier's connection limit). |
| Cloud SQL IAM user removal | Option 1 of `CLOUDSQL_USER_REMOVAL.md`: operator-driven retirement; a guarded operator command is a separate item outside G8. |
| Cron blob purpose | Keep `cron/` in the primary purpose (the AWS per-topic cron role has no inline-policy room for a dedicated purpose). Closed. |
| Hot KV counter | Moved out of G8 to production readiness, baseline from run 1: p50 1.4 s, p95 2.4 s for 200 concurrent increments of one key. |
| Firestore TTL lag | Measure with a cheap long-lived check (a database and one planted document, polled up to 24 hours), planned and reviewed like run 2, run only with the owner's go-ahead. |

### Run plan and cost notes (KV slice 9)

- `KV_MANAGED_RUN_PLAN.md` turns every owner-run `(verify)` item of KV slices 2 to 8 into four runs: A (ElastiCache on a created VPC, then role users and the durable split), B (MemoryDB on A's network), C (Memorystore, created then operator network), D (optional kv-nats on Lambda). The owner chooses which runs to do and the budget (plan section 8).
- The AWS remote e2e script is kept in the ignored workspace, not in `scripts/`.
- Cost finding: on a created AWS network the four interface endpoints (SQS and Secrets Manager in two zones; about 29 USD a month at the us-east-1 rate, about 41 USD in Tokyo) cost more than the ElastiCache Serverless Valkey floor (100 MB minimum, about 6 USD a month). The cheapest managed KV is ElastiCache on a VPC that already has endpoints or NAT. Rates came from AWS and Google pricing pages plus secondary sources on 2026-12-01; ElastiCache per-unit rates and the US MemoryDB `db.t4g.small` rate were not confirmed on AWS's own rate table and keep `(verify)`.
- kv-nats per-message TTL and CAS (KV_MANAGED_PLAN section 13 items 14 and 15) were already confirmed on local 2.11 and 2.12 servers, so run D checks only reachability and auth.

### The probe (`scripts/kv-verify/`)

- `probe.mjs` goes through the real `kv-redis` adapter and uses the adapter's `connect` hook to capture the resolved `TcpTarget` (endpoint, CA, credentials provider), then opens its own raw node-redis client, so it needs no product change and authenticates exactly as a role does. `bundle.mjs` builds a Lambda bundle and a Cloud Run job bundle (about 2.8 MB each, esbuild from the CLI package). `redis` 6.4.0 is a root devDependency so root scripts resolve it.
- The raw client is a copy of `nodeRedisClient` without `keyOf`: the adapter's cluster wrapper rejects keyless commands (`PING`, `CLUSTER SLOTS`), and a standalone raw client gets `MOVED` for keys on other MemoryDB shards. The ACL step counts `MOVED` as allowed (the ACL is checked before redirecting).
- A unit test parses `role_commands`, `role_housekeeping` and the shared access string out of both AWS modules' `main.tf`.
- Confirmed on Valkey 8.1 (still unconfirmed on managed services): the `+cluster|slots` and `+client|setinfo` syntax, node-redis handshake with a `+get`-only user, `EVAL` running `INCRBY` and `PEXPIRE` under a write-only user, `PEXPIRE ... NX`.
- Found on the way: M7g2b (`a9f2d6a`) added the `archive-iceberg/gcp` export without its `tsconfig.tests.json` path, so `pnpm lint` (check-exports) had failed since; the path was added.

### Teardown rules

- Cloud Run releases its `serverless-ipv4-cloudrun-*` address in the VPC subnetwork about 1.5 hours after the services are deleted (run C: services deleted 08:22Z, address released 09:48Z, network and subnetwork destroyed 09:49Z, `kvc-checks.mjs teardown` 11/11). A retry loop that polls the address and then destroys is enough; nothing bills meanwhile.
- Never bundle destroys of different roots in one command (see the ALB run 2 incident in [alb-exposure.md](alb-exposure.md)).
- Do not run `terraform init` in one root while another root applies with the same `TF_PLUGIN_CACHE_DIR` (see [managed-kv-and-runs.md](managed-kv-and-runs.md)).
- Index-lag: tagging indexes list deleted resources for a while; confirm each with its own API.

### Billed cost of runs A, B and D (Cost Explorer for 2026-12-01 and 02, UTC)

- The three runs together cost about 0.33 USD before tax, far under the 10 USD budget per run.
- Interface endpoints dominate: 20 endpoint-hours, 0.28 USD. The ap-northeast-1 price is 0.014 USD per endpoint-hour (not 0.01 of us-east-1), so a created network's four endpoints cost about 41 USD a month in Tokyo. `COST_ESTIMATE.md` states both.
- ElastiCache Serverless 0.034 USD (0.33 GB-hours, the 100 MB floor), the NATS `t4g.nano` 0.004, DynamoDB 0.003, Secrets Manager and S3 under 0.01.
- MemoryDB billed 0 USD: its 2 node-hours were `db.t4g.small.freetrial`; the 0.0518 USD per node-hour in `COST_ESTIMATE.md` is the list price the run read, not a billed one.
- Month-to-date rises above the 0.1425 USD baseline also include non-KV charges: load balancer hours (the ALB runs), public IPv4 addresses, Cost Explorer API calls (0.01 USD each), tax. Run C's GCP cost was not billed yet when this was written.

## Files

- `scripts/kv-verify/` (probe, bundle, job); `.agents-workspace/tmp/kv-run/` and `scripts/aws-verify/` (kits and scaffolds; kits are git-ignored); `COST_ESTIMATE.md`; `KV_MANAGED_RUN_PLAN.md`; `CLOUDSQL_USER_REMOVAL.md`.

## Test Coverage

- The probe has unit tests (module access-string parsing); real-account runs themselves are owner-run, opt-in and outside the default gate.

## Pitfalls

- Do not check the stop time only at the start: ALB run 2 overran its approved stop time by about 6.5 hours while waiting for browser steps.
- AWS CLI helpers that append `--region` break the Pricing API (us-east-1 only).
- Cost-Explorer figures lag; check again before quoting a run's cost.

Sources: 2026-11-28 G8 close-out decisions (owner; recorded by Claude); 2026-12-01 KV slice 9: real-account run plan and cost notes; 2026-12-01 KV probe for the managed-KV runs; 2026-12-02 KV run C teardown finished; 2026-12-03 KV runs A, B and D: the billed cost.
