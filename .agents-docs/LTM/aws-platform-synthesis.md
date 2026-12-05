# AWS Platform Synthesis

## Summary

Errtraq's AWS support is a set of WebCrypto-SigV4 runtime adapters (S3 blob, SQS queue, DynamoDB KV and store, Postgres with RDS IAM), a Lambda platform, hand-written HCL modules under `infra/modules/aws/*` driven by declarative adapter `infra` descriptors and a pure Terraform JSON generator, and an opt-in winterbaume emulator harness. The same stack config wires runtime and generates the Terraform, so IAM least privilege, module contracts, mutation checks and the emulator's blind spots are shared concerns across all of them. Real AWS is the authority for IAM, SigV4, concurrency and Lambda behaviour; see [aws-real-run-lessons.md](./aws-real-run-lessons.md). Canonical design: [../../ARCHITECTURE.md](../../ARCHITECTURE.md) (Ports, Stack configuration + infra abstraction), [../INFRA_MODEL.md](../INFRA_MODEL.md), [../DYNAMODB_DESIGN.md](../DYNAMODB_DESIGN.md), [../M3_PACKAGING_DESIGN.md](../M3_PACKAGING_DESIGN.md).

## Included Documents

| Document | Focus |
|----------|-------|
| [aws-s3-sqs-kv-runtime.md](./aws-s3-sqs-kv-runtime.md) | Shared SigV4 layer, S3/SQS/DynamoDB-KV adapter rules, Lambda event fixtures |
| [dynamodb-store-design.md](./dynamodb-store-design.md) | DynamoDB `ActiveStore` decisions, bundle lifecycle, IAM shape, bootstrap, contention measurements |
| [postgres-store-and-rds-iam.md](./postgres-store-and-rds-iam.md) | Postgres store, RDS IAM token auth, Lambda VPC wiring |
| [lambda-packaging-and-config.md](./lambda-packaging-and-config.md) | Secrets/config delivery, ZIP packaging, runtime default, bootstrap role, operator credentials, `tsc -b` staleness |
| [cloudwatch-alarms-and-aws-hygiene.md](./cloudwatch-alarms-and-aws-hygiene.md) | The three alarm families, topic wiring, emulator readback gap |
| [aws-terraform-modules-and-generator.md](./aws-terraform-modules-and-generator.md) | Descriptors, HCL module contracts, generator, mock-provider gate, mutation catalog |
| [winterbaume-emulator-harness.md](./winterbaume-emulator-harness.md) | Pinned emulator, gap-exception design, pin history, provider policy |

## Stable Knowledge

### Request layer and adapters

- Internal `packages/aws-signing` (aws4fetch, WebCrypto) serves S3, SQS, DynamoDB KV/store, Secrets Manager. Defaults: 10 s per attempt, 25 s overall, full-jitter retries (500 ms base), `Retry-After` honoured, one fresh-credential retry on `ExpiredToken`, typed errors from JSON and S3 XML codes. Bind `fetch` (Worker global `fetch` needs its receiver); look credentials up per request; no Node globals in runtime code.
- Port semantics hold: queues are at-least-once. A thrown SQS batch request may have succeeded. Same-group FIFO entries never share one send request. KV increment reports an ambiguous outcome instead of double-applying (revision check).
- S3: single PUT up to one 5 MiB part, else replayable 5 MiB multipart with prefix-scoped `AbortMultipartUpload`; exact-prefix listing separates 403 from absence (never map 403 to missing; body-less HEAD 404 is treated as missing); BlobStore contract rejects empty, over-1024-byte, control-character and dot-segment keys; list `+` decodes as space, `%2B` as plus.
- SQS: 1 MiB encoded limit, batches up to 10, delay 0 to 900 s, bodies must be plain JSON; consumers use partial failures and `ChangeMessageVisibility` (up to 43200 s); construction fails when an active topic has no consumer; DLQ needs at least five receives.
- DynamoDB KV: `GetItem`, `PutItem`, `UpdateItem`, `DeleteItem` only; write role also needs `GetItem`; TTL is logical (expired row reads as absent).

### DynamoDB store

- Single table `<stack>-store-v2`; sparse eventually consistent GSIs plus strongly consistent base hydration; conditional transactions; all-time issue counts; subject index is separate Parquet-in-blob (no subject-index items in DynamoDB). Authority: [../DYNAMODB_DESIGN.md](../DYNAMODB_DESIGN.md), [../SUBJECT_INDEX_DESIGN.md](../SUBJECT_INDEX_DESIGN.md).
- Bundle lifecycle uses bounded, generation-fenced marker chunks in the bundle partition; manifests are SHA-256 digested; enumeration of chunks (strongly consistent) is the only proof markers are gone. No TTL on pending bundle metadata or manifest chunks (owner decision).
- Project-time shard count is a persisted table item. Production uses `prevent_destroy`.
- Deployed bootstrap runs from the operator CLI (store migrations first, then Secrets Manager `CreateSecret` as the atomic create-or-read handoff); `ProjectRepo.createToken` is insert-only.

### Postgres and RDS IAM

- Byte-wise `C` collation, advisory locks (per-issue lock before event write; separate locks for initial key creation and migration), server-side timeouts. RDS IAM password is a SigV4 presigned `rds-db` connect URL per new connection with hostname-verified TLS; Lambda CA default `/var/runtime/ca-cert.pem`.
- `infra/modules/aws/rds-iam-access` grants `rds-db:connect` to one resource ID and one DB user. Lambda VPC placement covers every physical function (ENI actions on `*`, paired subnet and security-group precondition).

### IAM policy shapes and least privilege (shared)

- Policies are derived per capability and purpose (`policies.<capability>.<purpose>`); read-only capabilities (`read`, `key-read`, `list`) must not expose write, delete or produce actions (the descriptor check catches that escalation direction only).
- DynamoDB: `Query`/`BatchGetItem` read; `PutItem`/`UpdateItem` write; marker/chunk deletion is a separate metadata-delete capability with LeadingKeys policy; event deletion is `BatchWriteItem` scoped to `EV|` keys, event-deleting roles only. Delete-only action rather than BatchWriteItem for the store module's plain deletes.
- S3: write includes prefix-scoped abort; read includes prefix-scoped list; one bucket with `archive-staging/` purpose; versioning disabled for erasure; expiry must exceed recovery windows.
- Secrets: exact-ARN `GetSecretValue` per receiving function; customer-managed KMS keys need separate decrypt authorization. Bootstrap role gets `CreateSecret`, `DescribeSecret`, `GetSecretValue` on `secret:<name>-??????` (not `PutSecretValue`); `adminSecret` has a `null` policy delivered only through a capability-filtered secret binding.
- A Terraform precondition enforces the 10240-character inline policy limit (largest sampled stack about 2440). Core cannot prove a string is a policy; mock-provider tests are the only scope check.

### Terraform modules, generator and checks

- Adapter `infra` descriptors are declarative; real resources are HCL. Both DynamoDB selections (store and KV) share one module. Stack protection defaults to production; teardown needs explicit disposable.
- Lambda function URLs use public `NONE` authorization (app-level auth) and are the only source of ingest CORS on Lambda. Cron passes `{ "job": name }` via a constant rule input.
- Generator is pure: callers supply directories, generation-time values and per-function artifact paths; JSON variables stay strings decoded at use; empty variable and output blocks are omitted; `__proto__` variable keys are rejected.
- Alarms (`infra/modules/aws/sqs`, `infra/modules/aws/lambda-app`): DLQ messages > 0 (Max, 300 s, 1/1), queue age > 900 s (Max, 300 s, 3/3), function `Errors` > 0 (Sum, 300 s, 1/1); `TreatMissingData=notBreaching`; optional `alarmTopicArn` as sole `alarm_actions`; no topic is created. 900 s sits above the default redrive time so the DLQ alarm fires first.
- Module conventions: output descriptions declare contract types (not proof); modules tested on isolated copies; `data.aws_region.current.region` (not `.name`); module-injected reserved env such as `ERRTRAQ_BOOTSTRAP_SECRET_NAME`; root probes compare `jsondecode`d policies (Terraform sorts keys).
- Mutation checks are mandatory for security-relevant contracts: implementer-written tests caught about 6 of about 20 seeded faults before mutation was required. Assertions must use non-empty tags.

### Lambda packaging and config

- `pnpm build` is `scripts/build.mjs`, never bare `tsc -b` (TS 5.6+ trusts `.tsbuildinfo` and ignores deleted or stale `dist/`).
- Default runtime `nodejs26.x`; supported set exactly `nodejs22.x` and `nodejs26.x`; esbuild target follows the runtime. One Secrets Manager source per execution environment, five-minute cache, full ARNs only (`!` allowed for `rds!db-<uuid>`). `env("NAME")` becomes Terraform variable `errtraq_env_NAME`; sensitive variables are rejected from config.
- Optional operator-owned artifact bucket deploys content-addressed ZIPs from S3; without it the CLI rejects ZIPs above 50,000,000 bytes. A runtime-only core entry keeps Zod out of Lambda bundles.
- `bootstrap` is a sixth `FunctionRole`, always split, never grouped, URL-exposed or triggered. Operator credentials resolve once per command in `packages/cli/src/aws-credentials.ts` (`fromNodeProviderChain()`), keeping the SDK out of platform bundles.

### Emulator (winterbaume) and its limits

- Pin v0.2.11 (last fully recorded checksums are v0.2.10), metadata in `scripts/aws-emulated/emulator-binary.mjs`; `ERRTRAQ_WINTERBAUME_BINARY` overrides. Path-style S3 only; MinIO is not used. Exceptions are data entries with live probes that fail the run when they stop reproducing (`apply-emulated.mjs` lists all vanished gaps at once); `gaps.json` is empty since v0.2.10. Details: [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md), [../M3_EMULATOR_SUPPORT.md](../M3_EMULATOR_SUPPORT.md).
- The emulator never proves IAM enforcement, SigV4 acceptance, real concurrency, transaction isolation, encryption or Lambda execution (Invoke returns a fixed response). Open upstream at v0.2.11: #48 (Invoke), #81 (presigned SigV4), #82 (unsigned S3); #49 bucket-policy enforcement is opt-in and off. #84 (aws-chunked uploads) was not exercisable locally.
- Provider versions: floor 6.32.1 for GSI `range_key` suppression (6.29 crashes on dynamic GSIs, 6.30/6.32.0 plan GSI churn); 6.73.0 latest tested; `lambda-app` requires `>= 6.73.0, < 7.0` because `nodejs26.x` is rejected by 6.32.1.

## Operational Guidance

- Start from [../../ARCHITECTURE.md](../../ARCHITECTURE.md), then the design doc for the area (`DYNAMODB_DESIGN.md`, `INFRA_MODEL.md`, `M3_PACKAGING_DESIGN.md`). Do not reintroduce superseded designs (transactional lookup items, eventual-count erasure proof, DynamoDB subject index, single shared Postgres identity, "FIFO unsupported").
- New AWS adapter work: add or extend the `packages/testing` contract suite first, keep runtime entry free of Zod/stack barrel imports, deliver the triple `manifest`, `create`, `infra`, and keep policies least privilege per capability and prefix.
- New module or policy change: edit HCL in `infra/modules/aws/<component>`, extend the module contract test with exact policy and security settings, refresh descriptor and generator snapshots, then run `pnpm infra:validate` and `pnpm infra:mutate`; add a mutation for any new security-relevant contract and assert with non-empty tags.
- Emulator work: treat every failing "gap no longer reproduces" as good news and remove the exception; never conclude from one run on probabilistic races; re-run a single transient SQS redrive failure before declaring regression. Do not call the emulator authoritative for IAM, concurrency or Lambda; plan a real-AWS run and read [aws-real-run-lessons.md](./aws-real-run-lessons.md).
- Packaging work: use `pnpm build`, then `pnpm verify:packaging`; adapter-name derivation must strip the `errtraq-` prefix from the package segment (subpaths exist). Pin `runtime: "nodejs22.x"` to avoid an in-place plan update when the default changes.
- DynamoDB contention: emulator numbers are single noisy runs, never AWS predictions; hot-issue contention is not solved by the retry cap alone.
- Never run `terraform init` by hand against the shared plugin cache (see Pitfalls); never apply Terraform (project rule).

## Files

- `packages/aws-signing` ... SigV4 path, retries, vectors.
- `packages/adapters/blob-s3`, `queue-sqs`, `kv-dynamodb`, `store-dynamodb` (with `contract.emulated.test.ts`), `store-sql` (its Postgres files `postgres*.ts`: the driver, RDS IAM signer, admin client and `postgres.integration.test.ts`; there is no separate `store-postgres` package).
- `packages/platforms/aws-lambda/` ... entrypoints, secret source, bootstrap role and `awsBootstrapVault`, `src/aws-event-fixtures.ts`, `aws-events.test.ts`, `src/fixtures/captured/`.
- `packages/cli/src/aws-credentials.ts` ... operator credential resolution.
- `infra/modules/aws/{s3,sqs,dynamodb,lambda-app,rds-iam-access}` ... HCL and README.
- `scripts/build.mjs`, `scripts/verify-packaging.mjs`, `scripts/infra-roots.mjs`, `scripts/infra-validate.mjs`, `scripts/infra-mutate.mjs`.
- `scripts/aws-emulated/` ... `emulator-binary.mjs`, `install.mjs`, `run.mjs`, `apply-emulated.mjs`, `gap-checks.mjs`, `gaps.json`.
- Docs: [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md), [../M3_EMULATOR_SUPPORT.md](../M3_EMULATOR_SUPPORT.md), [../PER_ROLE_DB_USERS.md](../PER_ROLE_DB_USERS.md), [../M3H_RUN3_PLAN.md](../M3H_RUN3_PLAN.md), [../M3_BLOB_CLEANUP_DESIGN.md](../M3_BLOB_CLEANUP_DESIGN.md).

## Tests

```
pnpm typecheck && pnpm lint && pnpm test      # default: contract suites on fakes, descriptor and generator snapshots, no daemons
pnpm build                                    # stale-aware build
pnpm verify:packaging                         # pack, npm install, drive installed CLI
pnpm infra:validate                           # opt-in: generated roots, mock providers
pnpm infra:mutate                             # opt-in: module and generated-root mutations
pnpm test:aws-emulated                        # opt-in: emulator contracts (BlobStore, queue, KV, store-dynamodb)
pnpm infra:apply-emulated                     # opt-in: Terraform apply, provider probe, repeat plan
pnpm archive:smoke                            # opt-in archive smoke on the emulator
```

- Postgres integration and bootstrap concurrency tests need `ERRTRAQ_TEST_POSTGRES` (opt-in, skip when absent). A Miniflare/workerd smoke (Miniflare 4.20260730.0) runs the S3 and SQS bundles against loopback fakes. `runtime-bundles.test.ts` and esbuild metafile tests guard bundle contents. Real alarm evaluation, IAM, SigV4 and Lambda behaviour were exercised only in the M3h real-account runs.

## Pitfalls

- Hand-run `terraform init` with `TF_PLUGIN_CACHE_DIR` on the shared cache overwrote a provider binary; use the scripts (they use `-plugin-dir` with the variable removed) or a private cache.
- A direct query-API `PutMetricAlarm` probe on the emulator drops Period and EvaluationPeriods; test alarms through the provider only.
- DLQ alarms trip about 3 minutes late (5-minute Maximum); queue age needs three periods (about 28 minutes observed).
- Provider emits `hash_key`/`range_key` deprecation warnings for DynamoDB; harmless across 6.x.
- The 255-character indexed key boundary (Postgres) and the 200,000-byte payload threshold versus full DynamoDB item size need port-level handling.
- Scheduled events without the `{ job }` input are logged as an unknown job and acknowledged silently; real function URL responses for an unknown DSN key are 403 not 401; a FIFO `MessageGroupId` differing from envelope `groupKey` fails the rest of the invocation.
- RDS Proxy: needs its own CA handling; creates `/aws/rds/proxy/<name>` log groups outside Terraform that survive destroy; bootstrap cannot run through an `IAM_AUTH` proxy.
- Operator credentials resolve once per command; long commands may outlive an SSO session.
- Planner statistics matter for ordered index plans on large Postgres tables.
- Existing bundle rows need the release/pending index backfill with a complete external inventory.

### Contradictions and stale claims between sources

- Provider floor: [aws-s3-sqs-kv-runtime.md](./aws-s3-sqs-kv-runtime.md) and [winterbaume-emulator-harness.md](./winterbaume-emulator-harness.md) say the minimum is 6.32.1; [aws-terraform-modules-and-generator.md](./aws-terraform-modules-and-generator.md) says the practical minimum is 6.30 with a gate pinning 6.30.0 and 6.73.0 (the later harness doc says 6.30.0 and 6.32.0 churn GSIs); [lambda-packaging-and-config.md](./lambda-packaging-and-config.md) says `lambda-app` needs `>= 6.73.0` and generated roots run on 6.73.0 only, while the modules doc says generated roots run at both pinned versions. Likely each is true for a different module or era; check the module `required_providers` and `scripts/infra-validate.mjs` for current truth.
- Emulator gap state: [cloudwatch-alarms-and-aws-hygiene.md](./cloudwatch-alarms-and-aws-hygiene.md) says the `cloudwatch-alarm-readback` exception (winterbaume #68) still applies and the VPC override (#62) stays until a fixed revision is pinned; [winterbaume-emulator-harness.md](./winterbaume-emulator-harness.md) and [postgres-store-and-rds-iam.md](./postgres-store-and-rds-iam.md) say #62 and #68 were fixed at v0.2.10 and `gaps.json` is empty. Treat the harness doc as newer and verify against `scripts/aws-emulated/gaps.json`.
- DynamoDB concurrency: [dynamodb-store-design.md](./dynamodb-store-design.md) still describes a DynamoDB Local fallback for CAS and active-key cases in one Test Coverage bullet, but its other bullets and the harness doc say the fallback was removed at v0.2.10 (49 of 49 on winterbaume).
- Config references: [aws-terraform-modules-and-generator.md](./aws-terraform-modules-and-generator.md) says Lambda rejects runtime environment and variable config references until delivery exists; [lambda-packaging-and-config.md](./lambda-packaging-and-config.md) says they are delivered through namespaced bindings (`errtraq_env_NAME`). The latter is newer.
- Postgres identity: [postgres-store-and-rds-iam.md](./postgres-store-and-rds-iam.md) Key Facts say read, write and delete share one identity; its own Pitfalls say per-role users (`roleUsers`) superseded that. See [../PER_ROLE_DB_USERS.md](../PER_ROLE_DB_USERS.md).
- Mutation counts: [aws-terraform-modules-and-generator.md](./aws-terraform-modules-and-generator.md) says 20 module plus 5 generated-root mutations; [cloudwatch-alarms-and-aws-hygiene.md](./cloudwatch-alarms-and-aws-hygiene.md) says 31 mutations cover the alarms alone. Probably the catalog grew; the modules doc count is dated.
- The S3 runtime doc mentions a locally patched emulator server for the seven S3 contract tests; that patch was removed at v0.2.9 (harness doc).
- Pin record: harness doc says v0.2.11 is current but only v0.2.10 has recorded tag, commit and checksums; confirm in `emulator-binary.mjs`.
