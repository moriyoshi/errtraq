# Lambda Packaging, Config Delivery and Build Hygiene

## Summary

How the AWS Lambda platform receives secrets and config, how its ZIPs are built, sized and deployed, what runtime it targets, how the deployed bootstrap function and operator credentials work, and the build and packaging findings (stale `dist/`, packaging outside the workspace, package scope). Platform composition is canonical in [../../ARCHITECTURE.md](../../ARCHITECTURE.md); packaging design is in [../M3_PACKAGING_DESIGN.md](../M3_PACKAGING_DESIGN.md).

## Key Facts

- Package names are `@moriyoshi/errtraq-<name>` (owner publishes to GitHub Packages from `github.com/moriyoshi/errtraq`; the scope must be the owning account). CLI binary is still `errtraq`. Consumers need `@moriyoshi:registry=https://npm.pkg.github.com` in `.npmrc`. Older JOURNAL entries keep the old `@errtraq/<name>` names.
- Default Lambda runtime is `nodejs26.x`; supported set is exactly `nodejs22.x` and `nodejs26.x`. The `lambda-app` module requires AWS provider `>= 6.73.0, < 7.0`.
- One Secrets Manager source per Lambda execution environment, cached five minutes, full secret ARNs only.
- `pnpm build` runs `scripts/build.mjs` (not bare `tsc -b`) because `tsc -b` ignores stale or missing outputs.
- Operator AWS credentials and profile resolution live in the CLI only (`packages/cli/src/aws-credentials.ts`).
- Lambda URLs are the only source of ingest CORS headers on Lambda; standalone still emits them itself.

## Details

### Secrets and config delivery

The Lambda secret source signs `GetSecretValue` with the ARN's region and current Lambda credentials, coalesces concurrent reads and omits provider messages and identifiers from errors. The Lambda module derives an exact-ARN `GetSecretValue` policy per receiving function; customer-managed KMS keys need separate decrypt authorization. Postgres secret mode declares authorization through its scoped secret binding; validation rejects a capability lacking both an IAM policy and a matching binding. RDS-managed secrets are named `rds!db-<uuid>`; the ARN character check allows `!` (it was rejected in a first real run, see [aws-real-run-lessons.md](aws-real-run-lessons.md)).

Runtime config references are delivered through namespaced bindings for the functions that construct each selection. `env("NAME")` becomes a Terraform string variable `errtraq_env_NAME`; stack variables keep their types, with JSON and lists encoded as text. Sensitive variables are rejected from config.

### Packaging and CORS

An optional same-region operator-owned artifact bucket makes Terraform upload encrypted, content-addressed ZIP objects and deploy Lambda from S3 (a plan change replaces the objects and updates functions in place). Without it the CLI rejects ZIPs above a conservative 50,000,000-byte direct-upload threshold. A runtime-only core entry removes Zod from Lambda bundles; minification preserves names. ZIP sizes on the shared AWS stack: ingest 213345 to 65273 bytes, API 206996 to 60467, consumer 193241 to 49057, record 211248 to 63695, cron 193203 to 49018. Real AWS S3 deployment of the ZIP path was verified in run 2.

### Packaging outside the workspace

`pnpm verify:packaging` packs the 16 public packages, installs the tarballs with npm into `.agents-workspace/tmp/pack/project` and drives the installed CLI (validate, build, vendor-mode `infra generate`, `terraform init -backend=false` plus `validate`, one envelope into the standalone bundle). Findings:

1. The throwaway project sits below the repository's `pnpm-workspace.yaml`, so root discovery picks the repository unless `--root` is passed (the check passes it).
2. An installed terraform-modules package is inside the project root, so "inside the root means relative" produced `../../../node_modules/...` sources; the default is now `relative` only outside `node_modules`.
3. `npm install a.tgz b.tgz ...` satisfies the exact `workspace:*` versions pnpm writes (`0.0.0`) from tarballs given together; no overrides.
4. A stack built by a second copy of core fails in `resolveStack` with "A resolved stack copy cannot be re-parsed" (the resolved marker is a registered symbol, the order cache is per module), so the CLI checks `stackOrigin` first.
5. The `package.json` fallback test of `projectRoot` uses the OS temp directory, since every directory under the repository has a workspace file above it.

Code that derives an adapter name from a module specifier must strip the `errtraq-` prefix from the package segment, not take the segment after the slash (a `runtimeModule` can carry a subpath).

### `tsc -b` staleness

TypeScript 5.6+ decides "up to date" from each project's `.tsbuildinfo` alone: deleting `packages/core/dist/cursor.js` and running `tsc -b` did not recreate it. So a deleted or older-replaced `dist/` stays wrong and `errtraq` (which runs from `dist/`) runs old code; this hit the second M3h run (how it went stale was not established). `scripts/build.mjs` runs `tsc -b`, checks every non-test `src/**/*.ts` of each referenced project has a `dist/**/*.js` at least as new, runs `tsc -b --force` on stale projects only, and fails if anything is still stale. A merely touched source costs one forced rebuild. Moving `tsBuildInfoFile` under `dist/` would cover deletion only, not old files restored over current ones.

### Runtime default Node.js 26

`nodejs26.x` (Amazon Linux 2023, deprecation 2029-04-30) became the default in the platform schema, build manifest, infra generation and the `lambda-app` variable; `nodejs22.x` (deprecation 2027-05-30) stays selectable. The zod schema rejects other values with a message listing both, the module variable has a `contains` validation and the build keeps a defensive check. The esbuild target follows the runtime (`node22` / `node26`; esbuild 0.28.2 accepts `node26`); the standalone build stays on `node22`. Image facts (`public.ecr.aws/lambda/nodejs:26`, Node 26.13.1): `/var/runtime/ca-cert.pem` holds the 118 RDS CAs and `/etc/pki/tls/certs/ca-bundle.crt` the public roots including Amazon Root CA 1-4 (identical to nodejs22), so Postgres CA defaults are unchanged. Changing the default alters the generated `runtime` input for stacks that did not set it; their next plan shows an in-place Lambda update. Pin `runtime: "nodejs22.x"` to avoid it. Provider 6.32.1 rejects `nodejs26.x`; 6.73.0 and 6.74.0 accept it. `scripts/infra-validate.mjs` reads each module's floor and tests only pinned versions at or above it, generated roots run on 6.73.0 only, and `scripts/infra-mutate.mjs` rewrites the constraint by pattern.

### Deployed bootstrap function

Design: ARCHITECTURE.md "Deployed bootstrap"; plan [../M3H_RUN3_PLAN.md](../M3H_RUN3_PLAN.md).

- `bootstrap` is a sixth `FunctionRole`, enabled only by listing it in Lambda platform `roles` (like `record`), with a required `bootstrapSecretName`. `ALWAYS_SPLIT_ROLES` gives it its own function regardless of `split`; the `lambda-app` module rejects a grouped, URL-exposed or triggered bootstrap function. Requirement rows are store and KV `read` and `write` only.
- It runs the create-or-read vault (`awsBootstrapVault`, moved from the CLI into the platform package), so the IAM statement is `CreateSecret`, `DescribeSecret`, `GetSecretValue` on `secret:<name>-??????`, not `PutSecretValue`. A pre-created empty secret would add a value-less Terraform resource and lose the atomic CreateSecret handoff that makes concurrent runs converge. Real AWS confirmed `CreateSecret` authorizes through the name-pattern ARN.
- `adminSecret` is a store capability `admin` with a `null` policy, a `store-admin` feature row for the bootstrap role, and a `secret` binding restricted with `capabilities: ["admin"]`, so the binding-by-capability filter delivers binding and grant to bootstrap alone. Validation accepts a `null` policy when a secret binding names the capability explicitly.
- Migration identity: with the admin binding, `migrate()` connects as admin over verified TLS, creates the IAM user, grants `rds_iam`, connect, schema usage/create and privileges, then migrates as the IAM user so it owns the tables. `rds_iam` is a hard `GRANT` (a non-RDS target is a configuration error). The integration test in `postgres.integration.test.ts` (needs `ERRTRAQ_TEST_POSTGRES`) covers this.
- No leaks: the response is built from fixed fields; failures return `{ok:false, error:{code,message}}` with our own validation text or an allowlisted prefix, otherwise fixed text; logs carry only error class and short code. The CLI prints only `errorType` for function errors; unknown request fields are refused by name only.
- Module quirks: `data.aws_region.current.region` (not `.name`) with `count`-gated data sources; the module injects `ERRTRAQ_BOOTSTRAP_SECRET_NAME` itself (reserved), so the generated-root `expected_env` adds it; root probes compare `jsondecode`d policies because Terraform re-serializes keys sorted.
- Not done: retention is not a request field (the stack's `bootstrapRetentionPolicy` is baked in); the inline-policy size precondition does not count the small bootstrap statement.

### Operator credentials

`errtraq bootstrap` (direct and `--remote`) and the token and project-limit commands once read `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` straight from the environment, so SSO and profile shells failed with `CredentialsUnavailable`. `packages/cli/src/aws-credentials.ts` resolves credentials once with `fromNodeProviderChain()` (env keys win) plus the profile region and hands adapters an environment with those values. This keeps the SDK out of the platform package and Lambda bundles and covers every environment-reading adapter (DynamoDB, KV, Secrets Manager, RDS IAM). Credentials are resolved once per command, not refreshed.

### Log levels

Lambda and standalone use the same application-side threshold filter as Cloud Run (reserved environment setting). Lambda's advanced log-level controls require JSON log format, which the module does not configure; switching it and adding a second filter would change existing logs. Pub/Sub debug field names are limited to 32 per object and a 64-character ASCII identifier pattern, with drops counted; valid-looking names are still untrusted text, so this is a bound, not a secrecy guarantee.

## Files

- `scripts/build.mjs`, `scripts/verify-packaging.mjs` (`pnpm verify:packaging`), `scripts/infra-validate.mjs`, `scripts/infra-mutate.mjs`.
- `packages/cli/src/aws-credentials.ts`.
- `packages/platforms/aws-lambda/` (entrypoints, secret source, bootstrap role, `awsBootstrapVault`), `infra/modules/aws/lambda-app`.
- `packages/adapters/store-sql/src/` Postgres files (`postgres.integration.test.ts`, `postgres-admin.ts`).

## Test Coverage

`pnpm build`, `pnpm verify:packaging`, generated-root checks for variables, secret-read policies and the bootstrap function, `runtime-bundles.test.ts`, Postgres integration test (opt-in). Bundles are also imported in a plain `node` child process (see Pitfalls in aws-real-run-lessons.md).

## Pitfalls

- Earlier belief: a `tsc -b` no-op meant `dist/` was current. It is not; use `pnpm build`.
- Changing the runtime default shows an in-place plan update on unpinned stacks.
- Bootstrap cannot run through an `IAM_AUTH` RDS Proxy (see aws-real-run-lessons.md).
- Credentials resolved once per command are not refreshed; long commands may outlive an SSO session.
- Deriving adapter names from the segment after the last slash breaks with the scoped names and subpaths.

Sources: M3g Lambda secrets and config delivery; Lambda packaging and CORS; `tsc -b` does not notice stale or missing outputs (Claude); Packaging outside the workspace implemented (Claude); Package scope renamed for GitHub Packages; Deployed bootstrap function (`bootstrap` role, `errtraq bootstrap --remote`); Operator AWS profile resolution lives in the CLI only; aws-lambda platform defaults to Node.js 26 (nodejs26.x); Lambda and standalone log levels.
