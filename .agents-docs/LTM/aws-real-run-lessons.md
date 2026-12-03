# AWS Real-Deployment Lessons (M3h Runs 1 to 3)

## Summary

M3h exercised the generated AWS stacks three times against a disposable sandbox account (region ap-northeast-1, AWS provider 6.x): run 1 shared-queue DynamoDB, run 2 per-topic DynamoDB with rate rejection and alarms, run 3 RDS PostgreSQL with IAM auth plus the DynamoDB contention and mode-switch checks. This document keeps what the real service showed that emulators could not, the bugs found, the RDS fixture rules and the teardown caveats. No account, VPC or resource identifiers are recorded; run logs lived in the ignored workspace (`.agents-workspace/tmp/m3h3/run/`). Plan: [../M3H_RUN3_PLAN.md](../M3H_RUN3_PLAN.md); emulator limits: [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md); costs: [../COST_ESTIMATE.md](../COST_ESTIMATE.md).

## Key Facts

- Run 1: 70 resources, no errors, repeat plan empty after fixing Title-Case CORS headers (AWS stores them lowercased; winterbaume echoes the casing, so emulators hid it). Run 2: 89 resources, torn down completely. Run 3: fixture 31 resources, `aws-postgres` stack 98 resources.
- Only the ingest and API function URLs are public (`auth NONE`); no IAM statement with a wildcard action or resource; Lambda env holds only binding names; plain-HTTP S3 `PutObject` is denied by the TLS-only policy.
- Real SQS FIFO serialises per message group and batches: 771 events took 190 `TransactWriteItems` (0.25 per event, about four per record batch) with zero `TransactionConflict`, conditional failures, throttles or Lambda errors, and empty DLQs.
- The sandbox account's Lambda concurrency limit was 10 (owner's choice; no quota increase), which shaped run 3's contention results.
- Deleted stacks leave behind: the bootstrap secret (outside Terraform state; delete separately) and `/aws/rds/proxy/<name>` log groups.
- RDS Proxy needs the system CA bundle, no startup timeouts and an instance-targeted bootstrap.

## Details

### Run 1 (shared queue, DynamoDB)

- Bootstrap run twice from the operator machine printed the same secret ARN only; the secret holds `dsn`, `token`, `orgId`, `projectId`, `stack`, `version`.
- `@sentry/node` end to end: 401 on missing and wrong tokens; grouping visible 2.4 s after flush; resolve then a new event reopens with count 4; one envelope posted three times counted once.
- Ingest rate limit: a 200 / 500-envelope burst got 186 / 533 responses of 429 (the Lambda platform had no setting; now configurable, see [rate-rejection.md](rate-rejection.md)).
- Grouped path under load, bypassing the rate limit: 200 hot + 20 background drained within 10 s; 500 hot + 50 background about 13 s after the last send. Peak concurrency: consumer 10, record 4.
- Recovery cron: an envelope planted 15 minutes old with no queue message was recorded once by the next five-minute run (EventBridge `cron(*/5 * ? * * *)`).
- IAM policy simulator (23 cases) matched design. Two first looked wrong only because condition keys were not supplied: api `DeleteItem` limited by `dynamodb:LeadingKeys` to metadata prefixes (allowed `TOKEN|`, denied `EV|`), cron `ListBucket` by `s3:prefix` (allowed `envelopes/`).
- Destroy removed all 70 resources.

### Run 2 (per-topic, rateRejection, S3 ZIPs, alarms)

- All five functions deploy from hash-named S3 keys; a plan-changing stack edit replaced five objects and updated functions in place.
- Rate rejection (20 / 60 s per issue, 5 new issues / 60 s): see [rate-rejection.md](rate-rejection.md). Alarm timings: [cloudwatch-alarms-and-aws-hygiene.md](cloudwatch-alarms-and-aws-hygiene.md).
- CORS: preflight, success and 403 each carry one set of `access-control-*` headers; the API URL sends none.
- Missing-claim poison on the FIFO record queue is logged on each of five receives one visibility timeout (180 s) apart, then moves to the DLQ; after a redrive move task it fails five more times and returns. It holds its message group for `maxReceiveCount x visibility` (15 min) each time; only that issue's group is affected.
- Disabling the ingest event source mapping is not immediate: an event sent seconds after `Disabled` was still consumed. While paused, staged-envelope recovery re-queued the waiting envelope, giving two queue copies; both were processed with the count still 1.
- A move task fails with `CouldNotDetermineMessageSource` for messages sent to the DLQ by hand; `--destination-arn` is required.
- Tokens: list shows no plaintext, last-token revoke needs `--force`, revoke yields 401 on the next request, repeated revoke keeps the original `revokedAt` (see [http-api-surface-and-limits.md](http-api-surface-and-limits.md)).
- Lifecycle: real S3 accepted all 14 rules (see [retention-ttl-and-blob-cleanup.md](retention-ttl-and-blob-cleanup.md)).
- `tsc -b` left a stale `dist/` (see [lambda-packaging-and-config.md](lambda-packaging-and-config.md)).

### Run 3 fixture (RDS PostgreSQL)

Lives in `infra/fixtures/aws/rds-postgres/`, outside `infra/modules`, so module loops (shape snapshots, `infra:mutate`) never see it. `scripts/infra-validate.mjs` has a separate fixture loop (fmt, validate, mocked `terraform test` at both pinned provider versions); no `contract.tftest.hcl` snapshot, no mutation entries.

- Mocked tests need defaults the provider schema does not give: `aws_db_instance.master_user_secret` (list block, else the proxy secret policy has no ARN), a `prx-` suffixed proxy ARN for `proxy_resource_id`, and `aws_db_proxy_default_target_group.name` (mock strings start with a random character and fail the "first character must be a letter" validation).
- In `.tftest.hcl` assertions, comparing a resource attribute list or `keys()` result to a literal list is false (tuple vs list); use `toset(...)` or `join(",", ...)`.
- Partial bring-your-own inputs are rejected by preconditions on `aws_vpc.this` (subnets or security group without `vpc_id`) and `aws_db_subnet_group.this` (`vpc_id` without two subnets); tests use `expect_failures`.
- `backup_retention_period = 0` (no PITR) is acceptable for a throwaway fixture. PostgreSQL major `17` is accepted as `engine_version`.
- `rds.force_ssl` is a static parameter, reported back as `pending-reboot`; with `apply_method = "immediate"` every repeat plan shows an update. The fixture sets `pending-reboot`; TLS is enforced from creation anyway.
- Fixture apply (created network): 31 resources, no internet gateway or NAT, repeat plan empty.

### Run 3 stack findings (PostgreSQL via IAM)

- Proxy auth (fixed pre-run): an RDS Proxy that only registers the master secret cannot log in as an IAM-only database user. It needs `default_auth_scheme = "IAM_AUTH"` and its role `rds-db:connect` on the instance's `dbuser:<db-id>/*`; no per-user secret is registered.
- Stack apply (`aws-postgres`, direct variant): every function in the fixture subnets with one security group; function URLs only on ingest and api; `rds-db:connect` exactly `dbuser:<db-id>/errtraq_app` on every role; master secret readable only by the bootstrap role; the record FIFO queue reads back `DeduplicationScope = messageGroup` and `FifoThroughputLimit = perMessageGroupId`.
- Every Postgres Lambda function crashed at init: `pg` is CommonJS and calls `require("events")`; the ESM bundle's esbuild `__require` shim threw `Dynamic require of "events" is not supported`. Run 2 had only DynamoDB stacks (no CommonJS builtin requirers). Fixed with an esbuild banner defining `require` via `createRequire`. The regression test imports each built bundle in a plain `node` child process, because vitest's module runner supplies `require()` and hid the bug.
- RDS-managed secrets (`rds!db-<uuid>`) were rejected by the Lambda secret reader's name character set before any request (`SecretReadError` / `InvalidIdentifier` in about 2 ms); `!` is now allowed. Unit tests had used such ARNs only as Terraform inputs, never through the reader.
- Deployed bootstrap: after those fixes a 3 s timeout interrupted the first run, the rerun completed and a third reported "already existed"; logs hold no DSN or token. The operator's SSO profile resolved with no exported keys (see lambda-packaging-and-config.md).
- Part A results: events stored and grouped through RDS with IAM tokens; no password or DSN in any function environment, the admin secret binding only on bootstrap; every `VpcConfig` matches; no ENI permission errors.
- TLS: connecting by IP is refused (`ERR_TLS_CERT_ALTNAME_INVALID`); an unrelated single root (ISRG Root X1) is refused (`SELF_SIGNED_CERT_IN_CHAIN`); a second database user without IAM grant is refused with `28000`; cron has no database access. `/var/runtime/bootstrap` sets `NODE_EXTRA_CA_CERTS` only in regions with three dashes in the name.
- An api execution environment lived 19.3 minutes with fresh tokens per connection and no auth failure. The visibility race fired on the second try (40 receives for 10 events) and the count stayed exactly 10.

### RDS Proxy

- The proxy presents an ACM certificate chained to public Amazon roots. The Lambda RDS bundle `/var/runtime/ca-cert.pem` holds only RDS CAs, so connections failed with `unable to get local issuer certificate`. With an IAM `resourceId` of `prx-...` the default CA path is now the system bundle `/etc/pki/tls/certs/ca-bundle.crt`; `sslRootCert` still overrides.
- RDS Proxy refuses `statement_timeout` as a startup parameter. Through a proxy the pool sends no session timeouts and bounds statements with pg's client-side `query_timeout`; a per-connection `SET` would pin proxy connections and defeat multiplexing. The binding `ERRTRAQ_POSTGRES_VIA_PROXY=true` (derived from the `prx-` id) carries the choice to the runtime. A statement abandoned by the client timeout may keep running server-side.
- With `IAM_AUTH` the proxy accepts IAM logins only, so the bootstrap admin step (master user and password; `postgres-admin.ts` also sends `statement_timeout`) cannot run through it, failing with `PostgresProvisionError` / `0A000`. Bootstrap against the instance first, then switch `host` / `resourceId` to the proxy (the stack has one host for all roles).
- After these fixes events are stored and read through the proxy with every role's `rds-db:connect` scoped to the `prx-` id only.

### Run 3 part B (DynamoDB stack at the account limit)

- Contention (500 same-issue events at HTTP concurrency 5): the ingest poller took all 10 execution slots, so ingest returned 429 for part (185 of 500 direct, 36 grouped); every accepted event counted exactly once and no DLQ redelivery. Direct mode: 302 conditional-check failures and 204 transaction conflicts, all retried, no throttling. Grouped: zero of either because the per-issue message group serializes writes. A full 500-of-500 needs consumer `maxConcurrency` below the account limit.
- Mode switch: a 100-event backlog queued in direct mode was recorded exactly once after switching to grouped; a second backlog drained through both queues before switching back removed the record queue. In this stack the record role runs in the `shared` function, not one named `record`; scripts that looked for `record` misreported the mode until fixed.
- Exact rate counting and overrides: see [rate-rejection.md](rate-rejection.md); 15 events whose first delivery failed after the charge counted once; override 50 above stack 20 refused (tighten-only), 5 admits 5 of 12, clearing restores 20 of 25.
- SQS and S3 edges: raw U+FFFE / U+FFFF refused and the escaped form round-trips; exactly 1 MiB accepted, 1 MiB + 1 byte refused (UTF-8 bytes); oversized batch refused as a whole; receive count 1, 2, 3 then DLQ on the next receive, not the third; no SQS throttling code at this rate. S3: unsigned payload accepted, 404 inside the granted prefix and 403 outside, encoded listing uses `+` for space and `%2B` for plus, multipart abort allowed, AbortMultipartUpload of an unknown upload id returns 204 (the adapter does not depend on it).
- Event fixtures (SQS standard and FIFO, function URL POST/GET/OPTIONS, EventBridge scheduled) were captured and scrubbed (account, region, hosts, IPs, user agents, ids replaced); later committed with parity and routing tests under `packages/platforms/aws-lambda`.

### Teardown

The SSO session expired mid-destroy: Terraform failed to refresh it while the AWS CLI's cached role credentials still worked, so the rest of the destroy ran with those credentials exported. The resource-tagging API kept stale entries for deleted EC2 endpoints, a NAT gateway and an event source mapping for a while; judge cleanliness by service listings, not the tagging API.

## Files

- `infra/fixtures/aws/rds-postgres/`, `scripts/infra-validate.mjs` (fixture loop), `scripts/infra-roots.mjs`.
- `infra/modules/aws/lambda-app` (CORS casing, bootstrap), `infra/modules/aws/rds-iam-access` (RDS and proxy `rds-db:connect` grants); the proxy itself is created by the fixture.
- `packages/adapters/store-sql/src/postgres*.ts` (`postgres-admin.ts`, CA defaults, `ERRTRAQ_POSTGRES_VIA_PROXY`), Lambda secret reader, esbuild banner in the Lambda build.
- `packages/platforms/aws-lambda/src/aws-events.test.ts` (real-shaped event fixtures).

## Test Coverage

Mocked `terraform test` fixture loop at both pinned provider versions; bundle-import test in a plain `node` child process; Lambda event fixture tests; real-run checks are manual and opt-in (run plans under `.agents-docs/M3H_RUN3_PLAN.md`). Remaining real-AWS checks (lifecycle expiry, Aurora IAM, contention above the account limit) are in TODO.

## Pitfalls

- Emulators echo what you sent: Title-Case CORS headers, `TreatMissingData`, `DatapointsToAlarm` and the CA trust of the published Lambda image all differed on real AWS.
- Earlier belief (corrected): a planned negative test "system CA bundle instead of the RDS bundle" assumed the system bundle does not trust RDS. On real Lambda `/etc/pki/tls/certs/ca-bundle.crt` verifies the RDS certificate although the same file in the public `public.ecr.aws/lambda/nodejs:22` image holds no `Amazon RDS` subject; do not reason about CA trust from the published image.
- In a fresh shell the generated root's `SUBNETS` / `SECURITY_GROUPS` / `ADMIN_SECRET_ARN` come from `TF_VAR_*` set by `env-from-fixture.mjs`; without them a repeat plan fails with "No value for required variable" rather than showing drift.
- `errtraq bootstrap --remote` once needed exported credentials (`aws configure export-credentials --format env`); now the CLI resolves profiles itself.
- `infra generate` refuses an output directory holding `plan.bin` ("files not owned by the generator"); keep saved plans outside the generated root.
- `terraform destroy` does not remove the bootstrap secret; delete it separately. RDS Proxy log groups survive destroy.
- The SDK e2e script waits for hot counts that a rate limit never allows; do not reuse it unchanged on a `rateRejection` stack.
- Delayed effect of disabling an event source mapping, the redrive limit for hand-moved DLQ messages and the 15-minute group hold are expected AWS behaviours, not bugs.

Sources: M3h first real AWS deployment (Claude); M3h second real AWS deployment (Claude); RDS PostgreSQL test fixture (M3h run 3); M3h run 3 in progress: fixture and stack findings (Claude); M3h run 3, part A results so far (Claude); M3h run 3: RDS Proxy needs a different CA and no startup timeouts (Claude); M3h run 3, part B results and teardown (Claude).
