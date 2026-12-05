# Real-Cloud Verification Synthesis

## Summary

Errtraq is verified on real accounts through owner-approved, owner-run sessions on disposable sandboxes (AWS M3h runs 1 to 3, GCP G8 runs 1 to 3 plus the Firestore TTL check, Cloudflare run 1, managed-KV runs A to D, ALB-b runs 1 to 3). Each session follows a written plan, applies one Terraform root per command, uses `protection: "disposable"` from the start and ends with a teardown and an inventory. The runs repeatedly showed what emulators, mocked Terraform and offline fakes cannot: provider serialization bugs, runtime incompatibilities, IAM and network behaviour, propagation delays, teardown failures and the true cost drivers. All findings were fixed with regression tests; the lessons below are the part that carries over to the next run.

## Included Documents

| Document | Focus |
|----------|-------|
| [real-account-run-discipline.md](./real-account-run-discipline.md) | Cross-cloud run rules, G8 close-out decisions, KV run plan and cost notes, the in-VPC probe, teardown rules, billed cost of runs A, B, D |
| [aws-real-run-lessons.md](./aws-real-run-lessons.md) | M3h runs 1 to 3 on AWS (DynamoDB shared and per-topic, RDS PostgreSQL with IAM, RDS Proxy), fixture rules, bugs, teardown caveats |
| [gcp-real-runs-g8.md](./gcp-real-runs-g8.md) | G8 runs 1 to 3 and the TTL check on GCP (Firestore, Cloud SQL), product bugs, certificate matrix, probe and log-reading findings |
| [cloudflare-real-account-run1.md](./cloudflare-real-account-run1.md) | Cloudflare run `cfv1` (Workers, D1, R2, Queues, Access), latency profiling, destroy and recreate, Data Catalog persistence |
| [managed-kv-and-runs.md](./managed-kv-and-runs.md) | Only the real-run parts: KV runs A (ElastiCache), B (MemoryDB), C (Memorystore), D (kv-nats), fixes, findings, teardowns; design of the stack forms stays in the source |
| [alb-exposure.md](./alb-exposure.md) | Only the real-run parts: ALB-b runs 1 to 3 behind a real Application Load Balancer; offline build and API Gateway evaluation stay in the source |

Run plans (all under `.agents-docs/`): [../M3H_RUN3_PLAN.md](../M3H_RUN3_PLAN.md), [../G8_RUN1_PLAN.md](../G8_RUN1_PLAN.md), [../G8_RUN2_PLAN.md](../G8_RUN2_PLAN.md), [../G8_RUN3_PLAN.md](../G8_RUN3_PLAN.md), [../G8_TTL_CHECK_PLAN.md](../G8_TTL_CHECK_PLAN.md), [../CLOUDFLARE_DEPLOY_RUNBOOK.md](../CLOUDFLARE_DEPLOY_RUNBOOK.md) (section 11), [../KV_MANAGED_RUN_PLAN.md](../KV_MANAGED_RUN_PLAN.md), [../ALB_B_RUN_PLAN.md](../ALB_B_RUN_PLAN.md).

## Stable Knowledge

### What the runs proved, per platform

- **AWS Lambda, DynamoDB (M3h 1, 2)**: 70 and 89 resources applied, repeat plans empty, destroys complete. `@sentry/node` end to end, rate rejection, recovery cron, IAM policy simulator (23 cases) matching design, only ingest and API function URLs public. Real SQS FIFO serialised per group: 771 events took 190 `TransactWriteItems` with zero conflicts.
- **AWS Lambda, RDS PostgreSQL with IAM (M3h 3)**: events stored and grouped with IAM tokens, no password or DSN in any function environment, every role scoped to `rds-db:connect` on its own user; RDS Proxy works after the CA, startup-timeout and bootstrap-order fixes. At the account's Lambda concurrency limit of 10, every accepted event still counted exactly once and mode switches (direct and grouped) lost nothing.
- **GCP Cloud Run (G8 1 to 3)**: Firestore stack of 105 resources (apply 880 s, destroy 737 s), OIDC push, dead letters, Scheduler recovery, effective permissions of all six function accounts matching the granted custom roles. Cloud SQL runs over built-in socket and private IP (per-instance and shared CA), including a 75-minute IAM token expiry soak. Firestore TTL lag was measured at about 14 hours: a backstop only.
- **Cloudflare Workers (run 1)**: 18-resource apply with empty repeat plan, load (500 concurrent, exact counts, limit held exactly), Access and CORS, archive and erasure, destroy and recreate (26 resources, no drift).
- **Managed KV (A to D)**: ElastiCache Serverless and MemoryDB with per-role IAM users (ACL probes through the real `kv-redis` adapter), Memorystore for Valkey with a 70-minute IAM token hold (one connection refreshes twice and keeps working), kv-nats on a `t4g.nano` in the created VPC. All PASS on main checks.
- **ALB (ALB-b 1 to 3)**: signed assertion headers and `signer` equal to the load balancer ARN, replay guard (assertion ignored on the function URL), proxy-mode renewal (confirmed in run 2), `AWS_IAM`, `authenticate-oidc` and forward-only variants, response-size guard on a real route (runs 1 and 3).

### Recurring classes of finding

Each statement lists the runs that showed it.

**Things emulators, mocks or offline tests could not show**

- Emulators and fakes echo what you sent. Title-Case CORS headers (winterbaume echoes casing, real S3 and Lambda lowercase), `TreatMissingData` and `DatapointsToAlarm`, the published Lambda image's CA trust (AWS M3h 1, 2, 3); Firestore index tie-break `__name__` that neither the emulator nor the fake checks (G8 1); the offline session-gated e2e recovered with the pre-fix code, so only a real ALB confirmed the renewal fix (ALB-b 2).
- Mocked Terraform cannot reproduce computed-attribute and serialization bugs: Smart Placement `placement.target` unknown at plan (Cloudflare 1), D1 computed attributes, ElastiCache `no-password-required` user refused (KV A), MemoryDB access strings stored with `resetchannels` giving a perpetual diff (KV B), R2 lifecycle rule order and D1 `read_replication` perpetual diffs (Cloudflare 1). Budget a real apply for any change touching them.
- Runtime incompatibilities that pass on Node: `fetch(..., { redirect: "error" })` throws on Workers, breaking every remote key fetch in `packages/http/src/jwt.ts` and `aws-iam-auth.ts` (Cloudflare 1; `aws-signing` and `token-client` still use it); `pg` calls `require("events")` and crashed the ESM Lambda bundle (AWS M3h 3; the regression test must import each built bundle in a plain `node` child process because vitest supplies `require()`); `@sentry`-style CORS and CA details above.
- Name and charset limits only the real service applies: RDS-managed secret names with `!` (AWS M3h 3), Cloud Run stack name 20 characters (G8, KV C), MemoryDB names 29 characters (KV B).
- Provider and service rules that reject offline-valid config: domain-restricted sharing rejects `allUsers` (G8 1), R2 Data Catalog refuses every `write.metadata.metrics.*` property (Cloudflare 1), `authenticate-cognito` needs a client secret (ALB-b 1), Firestore index "not necessary" rejections (G8 1), org policy `iam.managed.disableServiceAccountKeyCreation` (G8 3).
- Service-limit and latency facts: D1 executes one query at a time per database, so a list endpoint must not issue a query per item even in parallel (Cloudflare 1: issue list 61 to 74 s down to 1.1 to 1.5 s); real S3 accepted all 14 lifecycle rules (AWS M3h 2); hot KV counter p50 1.4 s, p95 2.4 s for 200 concurrent increments of one key (G8 1).

**IAM and network surprises**

- Authorization conditions and tokens: a user account cannot mint the `errtraq-push` audience, so operators impersonate a service account (G8 1); IAM is checked only at AUTH, so an open connection survives losing its grant and a revoked grant reads as unavailable (503) until restart (KV B); new IAM grants take minutes to propagate (GCP `memorystore.dbConnectionUser` WRONGPASS for 3 to 5 minutes, `run.invoker` 403, KV C); a SQL login failure alone does not prove an IAM condition denial, use the Data Access audit log (G8 3); conditional bindings need `setIamPolicy` `version: 3` (G8).
- Policy simulator conditions: condition keys must be supplied or allowed actions look denied (AWS M3h 1).
- Network and TLS: RDS Proxy presents a public Amazon chain, not the RDS bundle (AWS M3h 3); connecting by IP is refused when a DNS name is required, per-instance Cloud SQL CA works without `serverName` and a shared-CA instance needs the real name with the trailing dot stripped (G8 2); a small sandbox's unreserved Lambda concurrency minimum is 10, so `reserved_concurrent_executions` is refused (AWS M3h, ALB-b 1); the browser's egress IP may differ from the operator machine's (ALB-b 1); an ElastiCache reader endpoint on port 6380 that the security group does not open (KV A, open item); MemoryDB needs the cluster client (`MOVED`) while ElastiCache Serverless does not (KV A, B).
- Propagation is not a fault: Cloudflare `error code: 1042` on a fresh `workers.dev` subdomain for about 9 minutes, 503 "no token" for about a minute after a new secret, a cron trigger skipping its first tick (Cloudflare 1); a fresh ALB listener rule answering the default 404 for the first seconds (ALB-b 3); disabling an SQS event source mapping is not immediate (AWS M3h 2). Retry before debugging.

**Teardown failures**

- `terraform destroy` is not atomic and leaves things: Cloudflare destroyed D1 before failing on non-empty R2 buckets (10008), and the R2 Data Catalog and its tables survive a destroy, so a recreated stack failed hourly on a table whose files were gone (Cloudflare 1); the AWS bootstrap secret is outside Terraform state and RDS Proxy log groups survive (AWS M3h 3); Cloud SQL IAM users need delete-instance, `terraform state rm` of the `google_sql_user` entries, then destroy (G8 2, 3).
- Dependent resources release late: Cloud Run's `serverless-ipv4-cloudrun-*` address blocks subnet and network deletion for about 1.5 hours after the services are deleted (GCP, KV C); Lambda ENIs delayed run A's subnets by about 15 minutes; servicenetworking `deleteConnection` failed with "Producer tenant project not found" while `compute networks.removePeering` worked (G8 2); 11 soft-deleted custom roles and Firestore database ids stay blocked for a while, so a re-run needs a new stack name (G8, KV C).
- Default protection blocks destroy: `protection: "production"` (`prevent_destroy`, deletion protection) forced a `terraform state rm` workaround (ALB-b 1).
- Combined or concurrent operations corrupt: a destroy of two roots in one command was cut off at 95 of 97 resources (ALB-b 2); `terraform init` in one root while another applies with the same `TF_PLUGIN_CACHE_DIR` replaced the provider under the running apply and left two resources unrecorded (KV runs; adopt with an `import {}` block in the root, plain `terraform import` fails on unknown `for_each` keys); a concurrent destroy causes etag conflicts (G8).
- Index lag: the AWS resource-tagging API lists deleted endpoints, a NAT gateway, security-group rules, an instance and a volume for a while (AWS M3h 3, KV runs); judge cleanliness by each service's own API.
- Credentials expire mid-destroy: the SSO session expired during the AWS destroy (the AWS CLI's cached role credentials still worked); registry login with an access token lasts an hour; scoped ADC hit `invalid_rapt` after about a day (AWS M3h 3, KV, G8).

**Cost**

- Interface endpoints on a created network dominate, not the cache: four endpoints (SQS and Secrets Manager in two zones) are about 29 USD a month at the us-east-1 rate (0.01 per endpoint-hour) and about 41 USD a month in Tokyo (0.014); ElastiCache Serverless Valkey floor is about 6 USD a month (100 MB minimum). Runs A, B and D together billed about 0.33 USD (endpoint-hours 0.28, ElastiCache Serverless 0.034, NATS `t4g.nano` 0.004, DynamoDB 0.003, MemoryDB 0 because of the free-trial node type).
- Overrun is the real risk: the operator machine slept twice in G8 run 3, leaving two `db-f1-micro` Cloud SQL instances up about 20 hours past the agreed stop; long approval waits in run 2 left an instance billing about 21 hours; ALB-b run 2 overran its stop time by about 6.5 hours.
- Run C's GCP cost was not billed when the discipline document was written; month-to-date rises also include load balancer hours, public IPv4 addresses, Cost Explorer API calls (0.01 USD each) and tax.

### Decisions the owner settled during these runs

- Pub/Sub service agent token creator grant dropped (G8 2: OIDC push worked without it; pre-April-2021 service agents may need it by hand); non-public Cloud Run services default to `INTERNAL_ONLY` (G8 1 variant B); push and scheduler accounts default to `<stack>-push` and `<stack>-scheduler`.
- Bootstrap audience stays `errtraq-push`; Cloud SQL connections are bounded by a lower default `max_instance_count`, not a budget check; IAM database user removal is operator-driven (`../CLOUDSQL_USER_REMOVAL.md`); `cron/` stays in the primary blob purpose.
- Cloudflare: R2 table created without metrics properties and catalog compaction off; Smart Placement removed from the module (provider 5.29); issues keep their first event's `platform` and `logger` so lists read no event.

### Contradictions and stale statements between the sources

- Cloud SQL certificate identity: the close-out table in the discipline document says the per-instance leaf CN `<project>:<instance>` was "taken from the connector's behaviour, not observed" and a later run must confirm it; the G8 document records that run 3 confirmed per-instance connections work without `serverName` with the CN check and that a wrong instance name yields the identity error. Treat it as confirmed (the discipline entry predates run 3).
- Server name source: the discipline table says the name comes from a configured domain name or else the Admin API `dnsNames[0]` (modelled on the Go connector); the G8 document says the adapter does not fetch DNS names from the Admin API and operators supply `serverName`. The G8 document describes Errtraq's implementation, the discipline table the connector it copies; the implementation wins.
- Firestore TTL lag: the discipline table lists the check as planned; the G8 document has the result (about 14 hours, between 830.8 and 840.8 minutes after expiry).
- Smart Placement (Cloudflare 1): profiling concluded that moving the Worker to the data is the larger latency lever than moving the data, but Smart Placement cannot be managed with provider 5.29 and was removed; both statements stand, the lever is unavailable until the provider is fixed.
- Run dates: the JOURNAL heading of ALB-b run 2 says 2026-12-01 but the run was on 2026-12-02 (a correction entry exists); this synthesis uses 2026-12-02.

## Operational Guidance

How to plan and run the next real-account run:

1. **Write a plan document** under `.agents-docs/` (`<NAME>_RUN_PLAN.md` style, as the plans above) listing every check with an id, expected result, budget (10 USD per KV run), stop time, teardown order and what is deliberately not covered. Turn every `(verify)` item the offline slices left into a check. Have the owner review the plan and choose which runs to do.
2. **Owner approval of every plan and every apply.** Show each Terraform plan before apply; agents never run `terraform apply` unapproved (CLAUDE.md). Temporary service changes and teardown are approved per step (G8).
3. **One Terraform root per command.** Never bundle apply or destroy of different roots (ALB-b 2 incident); never run `terraform init` in one root while another root applies with the same `TF_PLUGIN_CACHE_DIR`; keep plans (`plan.bin`) and logs outside the generated root because `errtraq infra generate` refuses a directory holding files it does not own. Run `pnpm infra:validate` to a log file, not through `head`.
4. **Check the stop time before every step**, not only at the start, and keep the operator machine awake for the whole run (G8 3, ALB-b 2). When waiting for human steps, re-read the clock.
5. **`protection: "disposable"` from the start** in the run stack, so destroy needs no state surgery (ALB-b 1). Derive run stacks from the examples (`scripts/gcp-verify/stack.mjs` for GCP); use a new stack name for each re-run after a destroy (soft-deleted roles, Firestore ids).
6. **Build from a clean worktree at a commit**; stack file, CLI and image must come from the same checkout (G8, Cloudflare 1). A `serverName` change needs a new image.
7. **Scaffolds and probes.** Put long-lived fixtures in a separate scaffold root (`scripts/aws-verify/alb-provisional`: ALB, HTTPS listener, self-signed certificate, Cognito pool with two clients; `scripts/aws-verify/alb-capture`: redactor and capture target; `infra/fixtures/aws/rds-postgres/`: RDS, outside `infra/modules` so module loops never see it). Reach VPC-private services only through an in-VPC probe (`scripts/kv-verify/`: Lambda bundle or Cloud Run job built by `bundle.mjs`, using the module's own policy documents and the real adapter's `connect` hook). Probes must fail on incomplete evidence rather than assert absence (G8: log pages, split console entries). For Workers, profile by uploading the built bundle behind a wrapper with `keep_bindings` and one extra secret, then delete the extra secret afterwards (Cloudflare 1).
8. **Redaction.** Run logs hold no account, project, VPC or resource identifiers, DSNs or tokens: use scrubbers (`scripts/gcp-verify` scrubber, `scripts/aws-verify/alb-capture` default-deny redactor plus `check-clean.mjs`), keep secrets and tokens in 0600 files beside the stack, never print a catalog `loadTable` response (vended credentials), and store fixtures only after scrubbing. Logs live in the ignored `.agents-workspace/tmp/`.
9. **Teardown and inventory.** Destroy in dependency order (KV: B, D, then A; empty R2 buckets first and drop catalog tables before a destroy; delete the instance and `state rm` IAM database users on GCP). Delete what Terraform does not own (AWS bootstrap secret, RDS Proxy log groups, extra Workers secrets, recreated helper repositories). Then take an inventory with each service's own API and confirm nothing bills; do not trust tagging indexes. Re-quote cost only after Cost Explorer catches up.
10. **After the run**: record findings in JOURNAL (append only), keep `(verify)` markers on what no run exercised, update TODO, and add a regression test for every bug (offline fakes should fail like the real runtime, for example test fakes that throw on `redirect: "error"`).

Rules of thumb: retry after propagation delays before debugging; prefer the cheapest topology that still proves the claim (ElastiCache on a VPC that already has endpoints or NAT); build the evidence into the run (negative controls such as `--expect tls`, a second identity granted on a nonexistent instance) rather than inferring.

## Files

- Run plans and runbooks: `.agents-docs/M3H_RUN3_PLAN.md`, `G8_RUN1_PLAN.md`, `G8_RUN2_PLAN.md`, `G8_RUN3_PLAN.md`, `G8_TTL_CHECK_PLAN.md`, `CLOUDFLARE_DEPLOY_RUNBOOK.md`, `M6K0_PROBE_RUNBOOK.md`, `KV_MANAGED_RUN_PLAN.md`, `ALB_B_RUN_PLAN.md`, `CLOUDSQL_USER_REMOVAL.md`; cost and emulator limits in `.agents-docs/COST_ESTIMATE.md` and `.agents-docs/WINTERBAUME_GAPS.md`.
- Scripts: `scripts/kv-verify/` (`probe.mjs`, `job.mjs`, `bundle.mjs`); `scripts/gcp-verify/` (`stack.mjs`, `run.mjs`, `ttl.mjs`, `agent-grant.mjs`, `sql.mjs`, `lib.mjs`); `scripts/aws-verify/` (`alb-provisional`, `alb-capture`, `env-from-fixture.mjs`); `scripts/infra-validate.mjs`, `scripts/infra-roots.mjs`, `scripts/infra-mutations.json`, `scripts/infra-mutations-alb.json`.
- Fixture and workspace: `infra/fixtures/aws/rds-postgres/`; ignored workspaces `.agents-workspace/tmp/m3h3/run/`, `.agents-workspace/tmp/g8/`, `.agents-workspace/tmp/cfv1/`, `.agents-workspace/tmp/kv-run/<a|b|c|d>/`; generated roots in `infra/generated/<stack>` (ignored).
- Fixed code touched by the runs: `packages/http/src/jwt.ts`, `aws-iam-auth.ts`; `infra/modules/aws/{lambda-app,rds-iam-access,elasticache,memorydb,alb-lambda-target}`; `infra/modules/google/cloud-run-app`; `infra/modules/cloudflare/{r2,d1,queues,r2-data-catalog,worker-app}`; `packages/adapters/{store-postgres,store-firestore,kv-firestore,kv-redis,archive-iceberg}`; `packages/platforms/aws-lambda/src/aws-events.test.ts` (scrubbed real-shaped fixtures).

## Tests

- The default gate never touches a real account: `pnpm typecheck`, `pnpm lint`, `pnpm test` (including `scripts/gcp-verify` offline tests against a routing `fetch`, 89 tests, and the `scripts/kv-verify` unit test that parses the modules' `role_commands`, `role_housekeeping` and access string).
- Opt-in lanes: `pnpm test:redis` (real Valkey 8.1 pinned by digest, ACL-only standalone and cluster through the provider path); `pnpm infra:validate` (fmt, validate, mocked `terraform test` at both pinned provider versions, plus the fixture loop); `pnpm infra:mutate` (filter with `INFRA_MUTATE_ID`); `pnpm e2e`.
- Real-account probes (owner-run only): `scripts/kv-verify/probe.mjs` (modes `hold` for token refresh, `marker` for failover durability), the `scripts/gcp-verify` probes (`run.mjs`, `ttl.mjs`, `sql.mjs --only expiry` for the 75-minute soak, `agent-grant.mjs`, error scan with `--expect tls` as a negative control), the AWS SDK e2e script (not reusable unchanged on a `rateRejection` stack, which never allows the hot counts it waits for), the ALB capture target and run-kit `checks` scripts with scrubbed PASS, FAIL and INFO output.
- Regression tests born from the runs: bundle import in a plain `node` child process (Lambda CommonJS), `gcp-credentials.test.ts` (token-only resolution), Firestore `terraformIndexes()` tie-break, R2 rule order asserted by id, queue logger asserting no value text reaches it, `aws-events.test.ts`.

## Pitfalls

- Do not reason about CA trust from a published image: on real Lambda `/etc/pki/tls/certs/ca-bundle.crt` verifies the RDS certificate although the same file in the public image does not hold `Amazon RDS`.
- Do not assume a recreate yields a clean Cloudflare catalog, or that `terraform destroy` with non-empty buckets rolls back (D1 is already gone when it fails).
- Do not assume Workers behaves like Node for `fetch` options or Node-style `require`; offline fakes should fail the same way.
- Do not treat "TTL deletes on expiry" as a guarantee (14 hours observed on Firestore).
- Probe-side mistakes that masked results: Cloud Run v2 and Pub/Sub `getIamPolicy` are GET (POST 404 skipped checks silently); oversized `pageSize` is a 400 not a clamp; `entries.list` can return a continuation token with an empty page (follow tokens, wait 60 s, retry 429); Cloud Logging timestamps must be ordered by parsed second, nanosecond and insert ID; ElastiCache Serverless has no `KEYS` or `CONFIG GET` ("unknown command" is not "allowed"); AWS CLI helpers that append `--region` break the Pricing API (us-east-1 only; call with `execFileSync`).
- Shell traps (prezto): `cp -i` kept stale generated files (use `command cp -f`), NO_CLOBBER needs `>|`, zsh `$j:resume` needs `${j}:resume`, zsh does not split `${2:+-var user_name=$2}`.
- In a fresh shell the generated AWS root needs `TF_VAR_*` from `env-from-fixture.mjs`, otherwise a repeat plan fails with "No value for required variable" instead of showing drift.
- A first browser sign-in can fail on stale cookies or a reused authorization code (ALB-b 2): use a fresh private window first. Dead ends noted: clearing the renewal guard on a successful call risks a reload loop.
- Leftover probe objects in R2 were not deleted by a blocked shell loop; leftovers stay for the owner (TODO).
