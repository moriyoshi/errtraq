# Winterbaume AWS Emulator Harness

## Summary

The opt-in AWS emulator harness runs the S3, SQS, DynamoDB, Lambda and Terraform-provider checks against a pinned winterbaume server (the local S3/SQS/DynamoDB/Lambda emulator; MinIO is not used). The pin has moved from a source revision through v0.2.9 and v0.2.10 to v0.2.11, and each move removed gap exceptions; the harness is built so that an exception that stops reproducing fails loudly. The emulator proves local API behaviour only, never IAM enforcement, SigV4 acceptance, real concurrency or Lambda execution.

## Key Facts

- Current pin: winterbaume-server v0.2.11 on the host binary (the v0.2.10 pin entry is the last that records tag, commit and checksums; v0.2.11 was exercised on 2026-11-28 and all emulator contracts, the Terraform apply and provider probe, and the archive smoke pass).
- Pin metadata lives in `scripts/aws-emulated/emulator-binary.mjs` (tag, commit, SHA-256 of the `aarch64-apple-darwin` prebuilt asset and of `source.tar.gz`; at v0.2.10 also the linux aarch64 asset, extracted to `bin-linux` for the M4d smoke). `install.mjs` installs the prebuilt asset on pinned hosts and otherwise builds the pinned source in the ignored workspace. `ERRTRAQ_WINTERBAUME_BINARY` overrides everything. Hosts with no pinned asset checksum fall back to a source build.
- Still open upstream at v0.2.11: #48 (Lambda Invoke), #81 (presigned SigV4), #82 (unsigned S3). #49 (bucket policy enforcement) is closed upstream as opt-in explicit-deny enforcement, off by default; the harness does not enable it.
- `gaps.json` is empty since v0.2.10. The status tables and exact requests, responses and limitations per gap are in [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md); probe scope is in [../M3_EMULATOR_SUPPORT.md](../M3_EMULATOR_SUPPORT.md).
- The emulator does not enforce SigV4, IAM, production security settings, or Lambda execution (Invoke returns a fixed response without running the ZIP). The test client refuses non-loopback endpoints and uses dummy request authorization.
- The default `pnpm test` path never needs the emulator; all of this is opt-in and skips when the service is absent.

## Details

### Harness design

- The harness derives the table and queue shapes from the Terraform modules and checks namespace cleanup. Basic Terraform control-plane create/read/delete probes pass, but they do not prove a generated root applies.
- The local real-provider workflow checks standalone modules, both generated stacks, API-visible function policies and bindings, change plans and destruction. The real AWS examples activate only the ingest topic; a feature-enabled archive/notifications fixture checks the three-topic transition.
- Exceptions are data entries with live probes and visible output. Each known gap is isolated (for example in temporary module overrides or in the repeat-plan check), and a "gap no longer reproduces" check fails the run when the emulator is fixed. `apply-emulated.mjs` collects every vanished gap before failing, so one run lists every removable exception instead of one per five-minute run. This is what caught every removal at v0.2.9 and v0.2.10.
- Since v0.2.10 the checks assert the fix instead: `assertConditionalUpdateAtomic`, `probeFifo`, VPC readback and an empty `assertRepeatPlan`. The SQS and Lambda modules apply unmodified, and the store-dynamodb contract runs in full on winterbaume (49 of 49, three runs), so its concurrency exclusion pattern is gone from `run.mjs`.
- The generated-root probe now applies inside its 90 second limit and the `lambda-app` second plan is clean (v0.2.10).

### Pin history and what each move changed

| Pin | Effect |
|---|---|
| server 0.2.6 | Ignored S3 `Range` (a separately signed AWS CLI request reproduced the full-object response). |
| source revision `69fed1d7...` | Passed the ranged-read probe; the harness verified that archive's SHA-256 and built it from source (expensive in time and disk). |
| main `79c452d2...` | Kept keys-only GSI projections; fixed lifecycle-header, deletion-protection, SSE, EventBridge retry/DLQ and Lambda partial-batch readback. S3 UTF-8 bug still needed a verified local patch; #61 (conditional-update race) and #62 (Lambda VPC readback) still reproduced. |
| v0.2.9 (commit `70006139...`) | Fixed #50 (ownership-control deletion), #51 to #54 (tag readback for DynamoDB, IAM, S3, Lambda mapping), #58 (S3 UTF-8 keys). The local S3 patch, its installer and its dedicated S3 contract runner were removed; the BlobStore contract runs inside `run.mjs` on the plain binary. Lambda permission conditions (#44), mapping `FunctionName` filter (#46) and `ScalingConfig` (#45) were found fixed by direct probes. |
| v0.2.10 (tag commit `f79b3353...`, annotated tag object `92555c36`) | Fixed #61, #62, #64 to #66, #67, #68, #69. All three downloads were hashed locally and matched the release `.sha256` files. |
| v0.2.11 | Bucket-policy explicit-deny enforcement is opt-in (since v0.2.9, off by default). All emulator contracts, Terraform apply, provider probe and archive smoke pass. |

### Provider and emulator gaps found along the way (all fixed unless noted)

- The S3 lifecycle waiter and generated root hit the bounded apply timeout because lifecycle minimum-object-size metadata was not returned.
- Table deletion protection was discarded; Lambda permissions, partial-batch and EventBridge retry settings vanished on readback.
- S3 ownership controls could not be deleted; default-tag readback was lost on several resources (DynamoDB, IAM, S3, Lambda mapping, EventBridge rule `tags_all`, the named `tags-eventbridge` exception).
- Conditional-update race (#61): four of 200 requests passed the same absent-item condition; later 19 of 100 rounds had more than one winner. Fixed at v0.2.10: it now evaluates conditions inside the write.
- FIFO queues: creation and basic deduplication worked, but high-throughput attributes were dropped, group attributes omitted and a second receive from an in-flight group permitted (fixed by v0.2.10).
- Lambda `VpcConfig` was accepted but dropped on create/readback (#62, fixed at v0.2.10).
- The pinned unmodified S3 decoder corrupted percent-encoded UTF-8 bytes (#58, fixed at v0.2.9).
- SQS: the unmodified push driver runs the queue contract in shared and per-topic modes with polling, visibility and partial acknowledgements, but does not execute Lambda.

### Provider version policy used with the harness

- AWS provider 6.30.0 and 6.32.0 plan GSI churn because their diff code lacks the `range_key` suppression; 6.32.1 adds it (hashicorp/terraform-provider-aws PR 46442). The declared AWS minimum and the lower infra-validation pin are 6.32.1; 6.73.0 is the latest-tested pin. The emulated integration was run with 6.73.0 (user-approved) while the validation gate covers both versions.

### v0.2.11 policy and upload coverage

- #84 (aws-chunked decoding of `aws_s3_object` uploads) could not be exercised locally: against a plain-HTTP endpoint the AWS CLI and SDKs sign the whole payload instead of sending aws-chunked, even for a stdin stream, so the loopback harness probably never hit the bug. The Terraform emulator fixtures use no UI static-site and no S3 artifact bucket either; the provider inventory probe uses a separate plain HTTP PUT.

## Files

- `scripts/aws-emulated/emulator-binary.mjs` ... pin: tag, commit, checksums.
- `scripts/aws-emulated/install.mjs` ... prebuilt-asset install or pinned source build.
- `scripts/aws-emulated/run.mjs`, `apply-emulated.mjs`, `gap-checks.mjs`, `gaps.json` ... contract runner, Terraform apply workflow, gap probes, exception data.
- `packages/adapters/store-dynamodb/src/contract.emulated.test.ts` ... store contract on the emulator.
- [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md), [../M3_EMULATOR_SUPPORT.md](../M3_EMULATOR_SUPPORT.md) ... gap evidence and probe scope.

## Test Coverage

- Opt-in commands: `infra:apply-emulated` (Terraform apply, provider probe, repeat-plan), the emulator contract runner (BlobStore, queue, KV, store-dynamodb contracts), `archive:smoke`. At v0.2.10 `infra:apply-emulated` stopped at the feature fixture for a reason unrelated to the emulator, and `archive:smoke` / `e2e:archive` were not run (`e2e:archive` needs Lakekeeper and does not use winterbaume directly); v0.2.11 later ran the full set clean.
- A Miniflare / workerd smoke (Miniflare 4.20260730.0) executes the S3 and SQS bundles against loopback fakes.

## Pitfalls

- Emulator readbacks do not establish real IAM enforcement, DynamoDB transaction isolation, at-rest encryption or Lambda execution; real-AWS runs remain the authority (see [aws-s3-sqs-kv-runtime.md](aws-s3-sqs-kv-runtime.md) and [dynamodb-store-design.md](dynamodb-store-design.md)).
- Do not conclude that a probabilistic race fix holds from one passing diagnostic: the #61 race did not reproduce in one run and did on retry; gap checks must tolerate runs where a probabilistic race does not occur.
- Earlier belief (do not re-adopt): that DynamoDB concurrency cases must run on DynamoDB Local because winterbaume admits several writers. That was true until v0.2.10 only.
- A fixture or product module that creates an RDS Proxy should manage the `/aws/rds/proxy/<proxy-name>` log groups in Terraform or document their removal: RDS Proxy creates them itself outside Terraform, they survive `terraform destroy` of the proxy, and a run's teardown check did not look for them (found by a final tag/IAM/S3 sweep after a real-account run).
- A full emulator rerun once failed a transient SQS redrive probe and passed on rerun; treat one-off redrive failures as noise only after rerunning.

Sources: 2026-11-21 — M3a AWS emulator harness; 2026-11-21 — M3a2 real-provider support probe; 2026-11-21 — M3a2 local provider integration; 2026-11-25 — Emulator pin moved to winterbaume-server v0.2.9; 2026-11-26 — Emulator pin moved to winterbaume-server v0.2.10; 2026-11-28 — Winterbaume policy and object-upload coverage.
