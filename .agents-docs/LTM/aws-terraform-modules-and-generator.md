# AWS descriptors, HCL modules and the Terraform JSON generator (M2b)

## Summary

M2b delivered the AWS adapter infra descriptors, the hand-written HCL modules under `infra/modules/aws/*`, the pure Terraform JSON generator, and the opt-in mock-provider gate and mutation checks that guard them. This document records the contract choices, provider-version findings, review fixes and the validation machinery. Design context: [../INFRA_MODEL.md](../INFRA_MODEL.md), ARCHITECTURE.md "Stack configuration + infra abstraction", [../DYNAMODB_DESIGN.md](../DYNAMODB_DESIGN.md).

## Key Facts

- Both DynamoDB selections (store and KV) use the same module with distinct purposes. S3 uses one bucket with an `archive-staging/` purpose and separate policy outputs. Per-topic SQS mode declares three queues but only topics enabled by core get triggers.
- AWS provider: 6.28 added Lambda URL invoke permission support; 6.29 added DynamoDB GSI `key_schema` but crashes validating dynamic GSIs; 6.30 was the practical minimum at M2b. The current floor is `>= 6.32.1` (`MIN_AWS` in `packages/infra-gen/src/index.ts`, the modules' `versions.tf`), with `lambda-app` at `>= 6.73.0`; `scripts/infra-validate.mjs` validates at 6.32.1 and 6.73.0 and fails on deprecation warnings.
- Lambda function URLs use public `NONE` authorization for ordinary Sentry clients and rely on Errtraq's application authentication. Secret bindings are Secrets Manager ARNs.
- Mutation catalog: 20 module mutations (the review prose said 21; 20 distinct were listed) plus 5 generated-root mutations, all detected.
- Inline policy size: the largest sampled per-topic stack was about 2440 characters (with logging, no secrets); a Terraform precondition enforces the real 10240-character limit.
- Stack protection defaults to production; table and bucket teardown requires explicitly disposable.

## Details

### Descriptor and module contracts

- The store promises explicit deletion, not asynchronous DynamoDB TTL, and claims no unsupported search capabilities. DynamoDB uses `key_schema` and a delete-only IAM action rather than BatchWriteItem. GSIs are eventually consistent and need M3 to maintain sparse lookup items and index keys (AWS module README). PITR backups need an operational erasure policy.
- SQS: 1 MiB encoded-body limit (producer must account for its envelope), default 180 s visibility and 30 s consumer timeout, batch sizes up to 10. SQS provisions only queues present in the derived active triggers; notifications are inactive unless explicitly enabled. External EventBridge DLQs need a resource policy.
- Lambda supplies ephemeral writable storage, not a long-lived process or shared in-process state. The module accepts the UTC cron form core emits (wildcard weekday) and passes `{ "job": name }` to the entrypoint. Lambda URL authorization is per function; ingest CORS at the URL needs coordination with app CORS in the handler. Lambda rejects runtime environment and variable config references until it implements their delivery (standalone supports both).
- Module outputs: HCL has no output type declarations, so output descriptions declare contract types and key patterns for the default descriptor check; mock-provider tests verify actual shapes. Output descriptions are not type proof.
- S3 versioning is disabled for object erasure; envelope and staging expiry must exceed operational recovery windows. Blob read includes prefix-scoped list access. Overflow objects cannot use a fixed expiry without violating per-project retention. The S3 adapter must distinguish 403 from absence with an authorized prefix probe, never mapping 403 to missing.
- Deployed cron role has the read, list and queue-produce requirements for staged-envelope recovery; its scheduler and handler were M3 work. Customer-managed KMS keys need separate authorization. Existing queue settings are an operator promise, not an inspection of external resources.
- Backend settings are allowlisted non-secret scalar metadata for S3 and local; credentials come from the backend environment. Provider aliases are selection-specific; AWS regions are checked by provider source.

### Review outcomes

- Second infra review part 1: IAM `json-document` type, JSON variables as strings with `jsondecode` and object/array validation, key restrictions for Terraform JSON templates, backend allowlist, resolved-copy marker.
- Part 2: child bindings/policies rules, queue event-source bindings, exported deployed-construction API, explicit artifact manifest (path, handler, runtime, content hash; the Lambda module consumes the path and computes the hash itself), literal variable defaults (JSON defaults must be encoded as text). Module tests run on isolated copies with the plugin cache under the ignored workspace; mock-provider tests exercise resources without cloud access.
- HCL review fixes: provider-version findings above, prefix-scoped blob list, cron staged recovery, the 403 probe rule, inline-policy-size precondition.
- Follow-ups N9, N12 to N15 (2026-11-25): N9 reproduced (a depth-25 shared object exceeded the time bound); `checkValue` now records finished walks per (value, owner, mode flags) in a WeakMap so a shared sub-object is walked once per context and reported once (true cycles still hit the depth cap first, so the test asserts "some issue"). N12: policy outputs are `policies.<capability>.<purpose>` but `key-read` uses `policies.read` and `metadata-delete` uses `policies.write`, so a strict "output name equals capability" rule would reject valid descriptors; the check instead rejects a read-only capability (`read`, `key-read`, `list`) whose policy output name or key path contains `write`, `delete` or `produce` (escalation direction only; the reverse swap is not detected). A `<role>_url` stack output requires that role in `platform.config.http`. N14: a missing existing key is reported once at `<selection>.existing.<output>`, and the conflicting-settings error names the roles. N15: deployed bootstrap is the operator-run `errtraq bootstrap` (M3g); the type and trigger-setting items need a descriptor design decision and stay in TODO.md.

### Contract and mutation checks

- Terraform module tests compare exact capability policies and security-relevant settings (role-specific attachment, environment, trust, GSI schemas, protection). The default TypeScript test checks descriptor output types and reference paths against a committed snapshot; the opt-in gate captures real mock-provider outputs and compares shapes at both pinned versions.
- The mutation runner checks unmodified baselines first and uses isolated temporary copies. Terraform tests caught 19 of 20 module mutations, the live output-shape check caught the DynamoDB name type change, and both caught the SQS queue output shape change.
- Provider init uses `-plugin-dir` against the cached filesystem mirror when the exact platform binary exists, with `TF_PLUGIN_CACHE_DIR` removed so the mirror is not installed into itself. A run with unreachable HTTP proxies verified cached versions need no registry access; cache misses download the pinned version normally.

### Generator and generated roots

- The generator is pure: callers supply both directory locations, generation-time values and per-function relative artifact paths. Standalone returns an explicit not-applicable result. Provider aliases and module metadata are emitted as literal references; strings and keys are escaped as Terraform templates; JSON variables remain strings decoded at use; non-sensitive defaults go to tfvars. Shared and per-topic AWS file sets are snapshotted.
- Terraform rejects an empty JSON block for a labeled block type, so empty variable and output blocks are omitted.
- The opt-in infra gate tests generated roots with mock AWS providers at both pinned versions via a test-only output file in an isolated copy of the Lambda module, compared with expectations computed from the deployment view. The archive fixture makes cron checks non-vacuous. Generated-root mutations exercise policy assignment, bindings, triggers and escaping. The sensitive-variable fixture supplies a canary through `TF_VAR_SECRET`.
- The stack parser rejects an own `__proto__` variable key (before the fix core parsing silently dropped it).

## Files

- `infra/modules/aws/*` HCL modules and their README; AWS adapter `infra` descriptors.
- Generator and mutation scripts (`pnpm infra:validate`, `pnpm infra:mutate`).
- [../INFRA_MODEL.md](../INFRA_MODEL.md), [../DYNAMODB_DESIGN.md](../DYNAMODB_DESIGN.md).

## Test Coverage

Default: descriptor snapshot and generator snapshot tests (`pnpm test`). Opt-in: `pnpm infra:validate` (8 generated-root variants at both provider versions) and `pnpm infra:mutate` (20 module and 5 generated-root mutations).

## Pitfalls

- Provider 6.29 crashes on dynamic GSIs; do not lower the minimum below 6.30.
- Running `terraform init` by hand with `TF_PLUGIN_CACHE_DIR` pointed at the shared plugin cache overwrote a cached provider binary and left it unloadable; use the scripts or a private cache directory.
- The provider emits deprecation warnings for DynamoDB `hash_key` / `range_key`; they stay compatible across 6.x.
- Policy strings cannot be proven to be policies by core; mock tests are the only check on scopes.
- Tests written by the implementer caught 6 of about 20 seeded faults until a mutation check was required; require mutation checks for security-relevant contracts.
- Earlier belief, corrected: the review prose said 21 mutations; there are 20.

Sources: 2026-11-21 — M2b AWS descriptor contracts; 2026-11-21 — M2b AWS module contracts; 2026-11-21 — Second infra review, part 1; 2026-11-21 — Second infra review, part 2; 2026-11-21 — M2b AWS HCL review fixes; 2026-11-21 — M2b HCL contract and mutation checks; 2026-11-21 — M2b Terraform JSON generator; 2026-11-21 — M2b generated Terraform roots; 2026-11-25 — M2 review follow-ups N9, N12-N15.
