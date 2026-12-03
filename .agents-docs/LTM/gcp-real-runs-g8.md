# GCP real-account runs (G8): findings and operator lessons

## Summary

The G8 series ran errtraq on a real, disposable GCP sandbox project: run 1 (Firestore stack), run 2 (Cloud SQL, built-in socket and private IP variants), run 3 (Firestore, then private IP Cloud SQL with per-instance CA) and a Firestore TTL check. The runs found product bugs, measured timings and settled the Cloud SQL certificate identity and IAM condition questions. Plans are in `../G8_RUN1_PLAN.md`, `../G8_RUN2_PLAN.md`, `../G8_RUN3_PLAN.md`, `../G8_TTL_CHECK_PLAN.md`; removal of IAM database users is in [../CLOUDSQL_USER_REMOVAL.md](../CLOUDSQL_USER_REMOVAL.md). Adapter and module design is in [gcp-adapters-and-terraform.md](gcp-adapters-and-terraform.md). No project, account or resource identifiers are recorded here.

## Key Facts

- Run tooling: `scripts/gcp-verify/` (run stack derivation `stack.mjs`, image helper, bootstrap helper, probes, `run.mjs`, `ttl.mjs`, `agent-grant.mjs`, `sql.mjs`, `lib.mjs`). `stack.mjs` derives a disposable stack from the example stacks (grouped `record`, `protection: "disposable"`, `--sql socket|private-ip` adds `adminSecret`, the `bootstrap` role and for private IP `vpc` plus a `tcp` connection). Stack files, env, state and logs stay in the ignored `.agents-workspace/tmp/g8/`.
- Provider `hashicorp/google` 8.12.0 was used. Run 1 apply: 105 resources, 880 s (Firestore composite index builds, 6 to 7 min each in parallel); destroy: 106 resources, 737 s (`google_firestore_field` deletion, 6 to 7 min each). Repeat plans were empty.
- Cold start of ingest, api and bootstrap: first request 0.9 to 1.2 s, then about 20 ms. Private consumer and record: 1.3 to 1.5 s first request.
- Cloud SQL per-instance CA over private IP: TCP connections work without `serverName` (the adapter checks the chain and the leaf CN `<project>:<instance>`); a wrong instance name yields the specific instance-identity error.
- Firestore TTL lag is about 14 hours (deleted between 830.8 and 840.8 minutes after expiry): TTL is a backstop only.
- Defaults confirmed on real Cloud Run: consumer, record and cron `INTERNAL_ONLY` ingress still receive Pub/Sub pushes and Scheduler calls; ingest, api and bootstrap stay `all`. Push and Scheduler accounts are `<stack>-push` and `<stack>-scheduler`; the push account needs no IAM members (no Pub/Sub service agent token creator grant), and delivery works.

## Details

### Product bugs found by the real runs (each fixed with a regression test)

- Domain-restricted sharing rejects `allUsers`: `cloud-run-app` now sets `invoker_iam_disabled` on public services and has no `allUsers` binding; the security contract forbids `allUsers` anywhere and ties `invoker_iam_disabled` to the public flag.
- Firestore index tie break: `terraformIndexes()` dropped `__name__`, which then takes the last field's direction, so issue-list indexes (`sort DESC, __name__ ASC`) became single-field indexes (rejected: "this index is not necessary") and status variants got an implied `__name__ DESC`. `__name__` is kept whenever its direction differs. The emulator and the fake check neither (see [gcp-firestore-lessons.md](gcp-firestore-lessons.md)).
- KV TTL field indexed: `kv-firestore` declared the TTL policy but no exemption, so `expireAt` kept single-field indexes (monotonic timestamp hotspot). KV now exempts every document field.
- `errtraq bootstrap --remote` on Cloud Run required ADC even with `ERRTRAQ_GCP_ID_TOKEN` set; the token alone now resolves (`gcp-credentials.test.ts`).
- The `bundle-cleanup` cursor `cron/bundle-cleanup-cursor` was outside the blob adapters' allowed prefixes and the S3 IAM primary prefixes; `cron/` was added. `write` and `metadata-delete` resolve to the same Postgres policy output and were delivered twice per function; deduplicated in the deployment view.
- Generated Cloud Run entry wired `logger.debug` to `console.debug` unconditionally; it now prints debug only with `ERRTRAQ_LOG_LEVEL=debug` (and the stack's `logLevel`). The queue adapter logs sorted field names of the push envelope and message only, with a regression test asserting no value text reaches the logger.
- Probe bugs: Cloud Run v2 and Pub/Sub `getIamPolicy` are GET (POST is 404, so checks silently skipped); `pubsub.subscriptions.consume` is invalid on a topic (400 for the whole `testIamPermissions`); oversized `pageSize` is a 400, not a clamp (Firestore databases take none, service accounts at most 100, Service Usage at most 200); a deleted registry repository is a 404 meaning no images.

### Run 1 results (Firestore, 92 + 25 IAM checks plus variant B)

- Bootstrap through the private service with an impersonated operator ID token: created everything once, "already existed" on repeat, three concurrent runs converged on one secret version. Secret creation under the name-conditioned custom role works.
- SDK end to end (`@sentry/node`): 401/403 on missing and wrong DSN key, 401 on API tokens, grouping 3/1/1, resolve then regress to count 4, duplicate envelope counted once.
- Push: OIDC push delivered in about 2 s; no token, wrong audience, other caller and the scheduler identity all rejected; ack deadline 600 s accepted, 601 s rejected; per-key redelivery after a nack precedes later messages of the key; a poison message dead-lettered after about 100 s with delivery count 5; `deliveryAttempt` reaches the handler.
- Firestore: every API list query is served by the generated indexes; 200 hot plus 20 background events on one issue exact after redeliveries, drained 20 s after the last publish, zero dead letters; 200 concurrent KV increments exact but slow (p50 1.4 s, p95 2.4 s, max 2.7 s); payloads of 150 KB inline, 600 KB overflow and 1,044,480 bytes stored intact, an envelope over 1 MiB refused with 413.
- GCS: create-only write then 412, stale-generation write 412, real 404 wordings (`No such object: <bucket>/<key>`, `The specified bucket does not exist.`), 9 MB resumable upload intact, 1,205 objects listed once in order in 2 pages (first page capped at 1,000).
- Scheduler: a stale envelope planted without a queue message was recovered exactly once 11 s after a forced run.
- IAM: no primitive roles; project-level bindings only the stack's custom roles with designed conditions; effective permissions of all six function accounts match the granted roles exactly (`testIamPermissions` as each account).
- Variant B (`ingress = INTERNAL_ONLY` on consumer, record, cron): push and Scheduler still reach them; direct operator calls get 404 at the ingress.
- Direct calls to a consumer from outside are rejected by Cloud Run IAM (401, 403 or 404) before the handler; handler-level verification is reachable only by impersonating the push account (`--as-push-sa`).
- A user account cannot mint an ID token for the custom audience `errtraq-push`, and the bootstrap handler verifies that audience on top of Cloud Run's check; the run uses an operator service account through impersonation. Whether the route should also accept the service URL audience stayed open.
- Probe staging bypasses the ingest rate limit (60 events per minute per key) by writing the envelope to GCS and publishing the claim to the shared topic; SDK checks go through ingest.
- Unexplained: during the second apply the provider got 401 on Firestore `GetOperation` with a `GOOGLE_OAUTH_ACCESS_TOKEN` token that had most of its hour left; the six indexes finished server side and were imported.

### Run 2 results (Cloud SQL)

- Variant A (built-in socket): all checks passed. The 75-minute expiry soak stored and read back all 16 rounds, so pooled connections pick up refreshed IAM database tokens (rounds 13 to 15 first failed only because the probe minted its own errtraq JWT once; it now mints per round).
- Variant B (private IP, Direct VPC egress): all checks passed: IAM users and instance-conditioned bindings 6 of 6, three concurrent bootstraps leave one secret version, `run.mjs` 96 passed and 1 skipped (signed URL), 20-minute soak.
- Certificate matrix over private IP:

| CA mode | No `serverName` | Wrong name | Real name |
|---|---|---|---|
| per-instance (`GOOGLE_MANAGED_INTERNAL_CA`) | works (chain checked, hostname not) | fails `ERR_TLS_CERT_ALTNAME_INVALID` | works with the certificate SAN `<dashed-ip>-<instance-uuid>.<region>.sql.goog` (the Admin API reports `dnsName` empty) |
| shared (`GOOGLE_MANAGED_CAS_CA`, two-certificate chain) | works | fails with the same error | works; `dnsName` is reported with a trailing root dot that the `serverName` schema rejects (the probe strips it) |

  CA modes per the "server certificate" page: `GOOGLE_MANAGED_INTERNAL_CA` (per instance, 10 year certificate, DNS name verification only for Private Service Connect), `GOOGLE_MANAGED_CAS_CA` (shared, 1 year, SAN holds the instance DNS name), `CUSTOMER_MANAGED_CAS_CA` (CA pool). A real instance reports edition at `settings.edition` and CA mode at `settings.ipConfiguration.serverCaMode`.
- The TCP adapter keeps CA chain verification and checks an explicitly configured DNS name with no CN fallback; without a name it checks the leaf CN against project and instance (domain-scoped projects included). The adapter does not fetch DNS names from the Admin API: operators supply `serverName`. The config carries no CA mode, so the shared-CA name requirement is documented, not schema-enforced.
- Pub/Sub agent experiment: with the service agent's `serviceAccountTokenCreator` on the push account removed (after 120 s and 600 s), OIDC push still delivered; the grant is not needed for this project's agent.

### Run 3 and the TTL check (owner-approved at each step)

- Run 3 stacks: Firestore, then private IP Cloud SQL with a per-instance CA, six split roles, grouped record, `logLevel: "debug"`. Run 1 probe set with JWT-only auth passed 104 of 104 (handler-level push call skipped by design under internal ingress; effective-permission check 25 of 25).
- Push envelope: grouped-record pushes carry `orderingKey` and `deliveryAttempt`; the shared topic carries no `orderingKey`. Push token age: after a 7.5-hour idle window the next pushes carried fresh tokens (9 and 17 s); on redelivery Pub/Sub reuses the first token (ages 0, 12, 28, 45, 72 s over five attempts, all accepted).
- Instance IAM condition: ingest pointed at a second instance (real host, CA and name, with a `CLOUD_IAM_SERVICE_ACCOUNT` user there) failed with `Cloud SQL IAM service account authentication failed`; the Cloud SQL Data Access audit log records `cloudsql.instances.login` granted=false (status 7) there and granted on the stack's own instance for the same account. A SQL login failure alone does not establish an IAM condition denial.
- Wrong `ERRTRAQ_POSTGRES_INSTANCE` on ingest gave the instance-identity error; on the record service every attempt returned 503 and the message dead-lettered, but the handler logs no cause, so that was not attributable.
- Service account key bootstrap was not run: organization policy `iam.managed.disableServiceAccountKeyCreation` refuses key creation.
- Data Access usage summaries (granted and denied per function against the custom roles) were recorded; observed usage is incomplete evidence, so no role was narrowed. Denied `datastore.entities` entries in the Firestore window most likely come from the iam probe's deliberate cross-database checks. Audit service name for Cloud SQL is `cloudsql.googleapis.com` (`sqladmin.googleapis.com` is rejected).

### Cloud SQL IAM user removal and teardown order

Terraform cannot drop IAM database users that hold privileges; after the old instance is deleted the provider's refresh of those users returns 404 instead of dropping them. Working order: delete the instance first, `terraform state rm` the `google_sql_user` entries, then destroy (worked unchanged in run 3). `servicenetworking ... :deleteConnection` failed with "Producer tenant project not found" after instance deletion, while `compute networks.removePeering` removed the peering. Direct VPC egress keeps a serverless address in the subnet well after Cloud Run services are deleted, which blocks subnet and network deletion.

### Cloud Run defaults (G8c)

The infra descriptor receives a deployment view but not the stack name, so the Cloud Run HCL module derives invoker account IDs and injects the same IDs into the verifier environment. The 20-character stack-name limit leaves room for `-scheduler`; Cloud Run names must start with a letter. Bootstrap defaults to `all` ingress so operators can call it from outside; `operatorMembers` and the token verifier still restrict invocation. The Cloud SQL default of two instances for six roles permits up to 48 pooled connections at four per instance, before administrator connections (not a capacity guarantee on small tiers).

### Probe and log-reading findings

- A Cloud SQL stack needs `adminSecret` (PostgreSQL 15 and later do not give the `public` schema to everyone) and the `bootstrap` role; the built-in administrator user is created by the operator with gcloud. `stacks/gcp-cloudsql.ts` has neither.
- Cloud Run can split Node console inspect output into several ungraded log entries; the probe collects console entries and reassembles lines by revision and instance. Cloud Logging RFC 3339 timestamps can omit trailing fractional zeros, so order by parsed second and nanosecond then insert ID, never lexically. `entries.list` can return a continuation token even with an empty page: error scans must follow the tokens (the first B2-neg scan reported no TLS failures although the services logged them; it ran seconds after the requests and read one page). The scan now follows page tokens, waits 60 s by default, retries 429 with backoff, and `--expect tls` makes it a negative control. The project's "Read requests per minute" quota was exhausted for about 10 minutes.
- Debug logging is `console.debug(message, fields)`; Node can print the names-only object across entries, so a header-only capture used to be accepted as two empty lists. The queue now emits one JSON-bearing line; the probe fails incomplete captures instead of asserting absence. The probe token command is split on whitespace without shell evaluation, so its scoped ADC directory must have no whitespace.
- Cloud SQL can report a shared-CA DNS name with a trailing root dot; the probe strips it. `ttl.mjs` reports bounds (last seen present, first seen missing). `agent-grant.mjs` always restores in `finally` and has `--only restore`. `sql.mjs --only expiry` keeps traffic flowing for 75 minutes. `lib.mjs` accepts `ERRTRAQ_GCP_ACCESS_TOKEN_CMD` (rerun every 40 minutes); the scrubber hides SQL instance, network names and any IPv4 address.
- Observability limits: a login, the `sqlservice.login` scope, IAM database authentication and the private IP certificate are visible only through the deployed functions; the operator machine is outside the VPC. Cloud Run request latency is server-side latency, and startup evidence must be correlated to the same revision and instance.

## Files

- `scripts/gcp-verify/*` (probes, run stack, helpers; 89 offline unit tests against a routing `fetch`)
- `packages/platforms/cloud-run/src/stack.ts`, `infra/modules/google/cloud-run-app`, `packages/adapters/kv-firestore`, `packages/adapters/store-firestore` (`indexes.ts`), `packages/adapters/store-sql/src/postgres-cloudsql.ts`
- `../G8_RUN1_PLAN.md`, `../G8_RUN2_PLAN.md`, `../G8_RUN3_PLAN.md`, `../G8_TTL_CHECK_PLAN.md`, `../CLOUDSQL_USER_REMOVAL.md`

## Test Coverage

- Offline gate for the run tooling: `pnpm typecheck`, `pnpm lint`, `pnpm test` (the `scripts/gcp-verify` tests are part of it).
- Real-account runs are opt-in, owner-approved per step (plan, apply, temporary service change, teardown); they never run in the default gate.

## Pitfalls

- Build run images only from a clean worktree at a commit: `errtraq build` bundles workspace sources, and a shared checkout carries other sessions' uncommitted code. A stack file must be built and bootstrapped with the CLI of the same checkout ("different copy of errtraq-core" otherwise). A `serverName` change needs a new image because the bundle embeds its binding plan.
- Keep the operator machine awake for the whole run: it slept twice in run 3, leaving both stacks and two `db-f1-micro` instances up about 20 hours past the agreed stop; in run 2 long approval waits left the instance billing about 21 hours.
- Scoped ADC hit `invalid_rapt` reauthentication after about a day; the probe token command and Docker's `gcloud` `credHelpers` entry use the main gcloud login, and a `credHelpers` entry overrides a token `docker login`.
- Once Terraform adds conditional bindings, `setIamPolicy` needs `version: 3`; a concurrent `terraform destroy` causes etag conflicts.
- In zsh `$j:resume` applies the `:r` modifier: write `${j}:resume`.
- After a destroy, 11 soft-deleted custom roles and the two Firestore database ids stay blocked for a while, so a re-run needs another stack name; enabled APIs stay on.
- Do not treat "TTL deletes on expiry" as a guarantee (14 hours observed).
- Earlier beliefs superseded: pre-run entries claimed the per-instance CA could only be pinned over private services access (the real run showed a DNS SAN that works as `serverName`), and the defaults of the CA mode when the flag is omitted stayed unconfirmed.

Sources: G8a pre-run build for the first real GCP run (Claude); G8 run 1: first real GCP deployment (Claude); G8b: offline preparation for the Cloud SQL run (Claude); G8 Cloud SQL and Cloud Run probe findings; Cloud Logging timestamp ordering; Cloud SQL probe DNS names and IAM user retirement; Cloud Logging pages and G8 error scans; G8 run 2: Cloud SQL on real GCP (Claude, Codex); Pub/Sub field capture and scoped probe credentials; G8c Cloud Run defaults; Cloud SQL TCP certificate identity; G8 run 3 evidence; G8 run 3 and the TTL check: results (Claude, owner-approved).
