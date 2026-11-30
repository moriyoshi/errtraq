# errtraq

A Sentry-compatible, serverless-first issue tracker with pluggable storage, queues and compute. Existing Sentry
SDKs point at an errtraq DSN unchanged. Node.js `^22.18.0 || >=23.6.0` is required for the tooling and the local stack.

The same stack file that wires the adapters at runtime also generates what provisions them: the function bundles
and the Terraform root on the cloud platforms, the Helm values on Kubernetes. User documentation is the docs site in
`docs/content/docs/` (build it with `pnpm docs:build`, or browse it with `pnpm docs:dev`); the design is in
[ARCHITECTURE.md](./ARCHITECTURE.md).

## Status

errtraq is pre-release software. What exists, and how far it has been verified:

| Platform | Backing services | Verification |
| --- | --- | --- |
| Standalone (Node.js, also as a container) | SQLite, PostgreSQL, MySQL, libSQL; in-memory queue or NATS JetStream; filesystem blobs; in-memory KV or Redis | Local runs, SDK end-to-end tests, opt-in lanes against real servers in containers |
| AWS Lambda | DynamoDB or RDS PostgreSQL, SQS, S3, DynamoDB KV | Real deployments (runtime adapters); the emulated lane (`pnpm test:aws-emulated`) covers the rest |
| Google Cloud (Cloud Run) | Firestore or Cloud SQL for PostgreSQL, Pub/Sub, Cloud Storage | Three real runs; the emulated lane (`pnpm test:gcp-emulated`) covers the rest. No archive tier yet |
| Cloudflare Workers | D1, Cloudflare Queues, R2 | Emulators only (Miniflare); never applied to a real account |
| Kubernetes (Helm chart) | PostgreSQL, MySQL or libSQL, NATS JetStream, Redis or Valkey, an S3-compatible bucket, all of which you run | Offline checks and an opt-in lane on a local cluster (`pnpm test:k8s-emulated`); never run on a managed cluster |

Also implemented: releases and JavaScript sourcemap symbolication (`sentry-cli` debug-ID uploads); the web UI;
sign-in with signed JWTs only (external OIDC, CI providers, your own key, signed proxy assertions); a
[token issuer](./docs/content/docs/auth/machine-clients.mdx) for machine clients (`private_key_jwt`, the AWS IAM
bridge, workload identity, an opt-in `client_secret` and mTLS; KMS or secret-held signing keys; the `issuer` role on
every platform); alert rules with webhook, Slack, Discord and Teams
notifications (at least once); an Iceberg archive tier with PII erasure (standalone, AWS Lambda, Cloudflare Workers
natively on R2 Data Catalog, and Kubernetes with workload identity only); per-role database users on the cloud
platforms and Kubernetes. Azure and Vercel are not built. A feature without a real-account run is offline-proven only;
`.agents-docs/TODO.md` lists the owner-run verifications that remain.

## Quick start

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm exec errtraq validate --stack stacks/local.ts
pnpm exec errtraq dev --stack stacks/local.ts
pnpm e2e
pnpm e2e --bundle
```

For the standalone container, Docker and Node.js `^22.18.0 || >=23.6.0` are required. The generated image
uses the `node:22.23-bookworm-slim` minor line, which includes `node:sqlite` without an extra flag:

```sh
pnpm exec errtraq build --stack stacks/local.ts
docker build -t errtraq-local dist/local
docker run --rm -p 127.0.0.1:8787:8787 -v errtraq-data:/data errtraq-local
pnpm container:check
```

The Dockerfile explicitly sets `ERRTRAQ_HOST=0.0.0.0` for container networking; outside the
container the default remains `127.0.0.1`. Data is stored in `/data`, and `/health` is the
unauthenticated health endpoint. A bind-mounted data directory must be writable by the container's
user. Set the standalone `publicUrl` stack option to the externally reachable HTTP(S) origin for
the printed DSN; otherwise a wildcard listener prints a localhost DSN with a note.
`container:check` needs a Docker daemon that can mount the repository's ignored temporary
workspace (for Colima, the repository should be under the user's home directory). It skips when Docker is unavailable; otherwise
it builds an image and runs the SDK e2e on a randomly assigned loopback port.
To bump the image minor, update the tag in `packages/cli/src/build.ts`, update the Dockerfile
assertion in `packages/cli/src/build.test.ts`, then run `pnpm container:check` and the gate.

Step-by-step deployment guides live in the docs site: `docs/content/docs/aws`, `gcp`, `cloudflare`, `kubernetes` and
`supabase`. The shipped example stacks are under `stacks/` (for example `aws-dynamodb.ts`, `gcp-firestore.ts`,
`cloudflare.ts`, `kubernetes.ts`). On Kubernetes `errtraq infra generate` writes Helm values for the chart in
`infra/helm/errtraq` instead of a Terraform root:

```sh
pnpm exec errtraq build --stack stacks/kubernetes.ts
pnpm exec errtraq infra generate --stack stacks/kubernetes.ts --image-digest sha256:<digest>
pnpm helm:check
```

To build an AWS stack and generate its Terraform root (without applying it):

```sh
pnpm exec errtraq build --stack stacks/aws-dynamodb.ts
pnpm exec errtraq infra generate --stack stacks/aws-dynamodb.ts
pnpm infra:validate
```

Builds default to `dist/<stack>`, and generated Terraform to `infra/generated/<stack>`; both are
ignored by Git. Use `--out` to choose a directory and `--build-dir` on `infra generate` to find a
build written elsewhere. Generation requires the build unless `--allow-missing-artifacts` is
explicitly supplied. Regeneration preserves Terraform working directories, lock files, state,
plans and crash logs. Terraform state and provider credentials remain the operator's responsibility.

Outside this repository, install `@moriyoshi/errtraq-cli`, the adapters you use and
`@moriyoshi/errtraq-core` (a peer dependency of all of them). The packages are published to GitHub
Packages, so map the scope in your project's `.npmrc` (GitHub Packages also requires a token with
`read:packages` for installs):

```
@moriyoshi:registry=https://npm.pkg.github.com
```

The project root is `--root <dir>` if given, otherwise the
nearest directory above the stack file with a `pnpm-workspace.yaml`, then a `package.json`; outputs
stay inside it. `infra generate --module-source vendor` (the default outside this repository) copies
the Terraform modules the stack uses into `<out>/modules`; `relative` points at `infra/modules` (the
default here), and `remote` (with `--module-base <git source prefix>`, e.g.
`git::https://github.com/moriyoshi/errtraq.git//infra/modules`) points at a tagged repository.
`pnpm verify:packaging` packs every public package and exercises them from a throwaway project
(opt-in; needs npm, the npm registry and Terraform).

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the design and `.agents-docs/QUALITY_GATE.md` for
verification commands.

When using `existing` resources, the function receives exactly the operator-supplied policy
documents; an empty document grants no access.

### Bootstrap a deployed AWS stack

After deploying the stack, run migrations and create the first organization, project and
credentials from the operator's machine. Supply the deployed store and KV binding names in
the environment (for the DynamoDB examples, `ERRTRAQ_STORE_TABLE` and `ERRTRAQ_KV_TABLE`),
and AWS credentials: either `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN`
for temporary credentials), which take precedence, or any profile the AWS SDK for JavaScript
resolves (`AWS_PROFILE`, shared config and credentials files, SSO sessions after `aws sso login`,
`credential_process`, assume-role profiles). `AWS_REGION` falls back to the profile's `region`.
For Postgres secret mode, supply the full existing
database-secret ARN in `ERRTRAQ_POSTGRES_SECRET`; IAM mode also needs its documented database
bindings and CA bundle. `errtraq validate` lists binding names. Use the deployed ingest URL,
without a DSN key, and a new Secrets Manager name:

```sh
pnpm exec errtraq bootstrap --stack stacks/aws-dynamodb.ts \
  --secret-name errtraq/bootstrap/example --ingest-url https://example.lambda-url.us-east-1.on.aws/ \
  --org my-org --project my-project
```

The operator needs network access to the store and AWS APIs and IAM permissions for the
selected store / KV operations plus Secrets Manager `CreateSecret`, `DescribeSecret` and
`GetSecretValue` on the chosen secret. Postgres migrations need schema-management privileges.
The command prints only the resulting secret ARN. Read its `SecretString` using Secrets Manager
after the command succeeds; it contains the DSN (there is no API token; see "Sign in to the API" below). The secret is created by
the command, outside Terraform state and outputs. Treat its value as a credential and restrict
who can read it. If interrupted, rerun with the same arguments; an existing secret must match
the deployment, and its token is registered if the earlier attempt stopped before that step.


#### Bootstrap from inside the stack's network (`--remote`)

When the database is reachable only inside the VPC, enable the optional `bootstrap` function role
and let a Lambda function inside the network do the work. The role is its own function with no
URL, queue trigger or schedule, shares the stack's VPC placement, and may write exactly one
Secrets Manager secret:

```ts
platform: awsLambda({
  roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
  bootstrapSecretName: "errtraq/bootstrap/example",
  vpcSubnetIds: variable("SUBNETS"),
  vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
}),
```

See `stacks/aws-dynamodb-bootstrap.ts`. After `terraform apply`, from any machine with AWS
credentials (environment variables or an AWS profile, as above) and a region:

```sh
pnpm exec errtraq bootstrap --remote --stack stacks/aws-dynamodb-bootstrap.ts \
  --ingest-url https://example.lambda-url.us-east-1.on.aws/ --org my-org --project my-project
```

The command invokes the function synchronously and prints ids, slugs and whether each record was
created or already existed. The DSN is written by the function to the
`bootstrapSecretName` secret and never returned or logged; read it from Secrets Manager as in
the direct path. The secret name is fixed by the deployment, so `--secret-name` is not accepted
with `--remote`. The function name defaults to `<stack name>-bootstrap` (the Terraform output
`bootstrap_function_name`); `--function-name` overrides it. Reruns are idempotent. The operator
needs only `lambda:InvokeFunction` on that function, plus `secretsmanager:GetSecretValue` on the
secret to read the result; no network path to the database is needed. Failures are reported as
an error code and, for the stack's own validation messages, their text; provider messages are
never printed, so see the function's CloudWatch log group for the error class.

The function's role has the store and KV read and write access the API role has, the module
policy `secretsmanager:CreateSecret`, `DescribeSecret` and `GetSecretValue` on
`secret:<bootstrapSecretName>-??????` only, and the VPC network-interface permissions. It runs
migrations. Its timeout defaults to 120 seconds (`settings: { bootstrap: { timeoutSec } }`). The
Lambda needs to reach Secrets Manager (a NAT or an interface endpoint) in a private network.

For RDS PostgreSQL with IAM authentication, the database user must exist with the `rds_iam` role
before IAM logins work. Give the selection an administrator secret and the bootstrap function
creates the user for you:

```ts
store: postgres({
  mode: "iam", host, database, user, region, resourceId,
  adminSecret: variable("ADMIN_SECRET_ARN"), // e.g. the RDS-managed master secret ARN
}),
```

Only the bootstrap function receives the secret (`secretsmanager:GetSecretValue` on that ARN and
its binding `ERRTRAQ_POSTGRES_ADMIN_SECRET`); runtime functions never do. The secret JSON needs
`username` and `password`. On each run the function connects as that administrator over verified
TLS (the CA bundle used for IAM logins), idempotently creates the IAM user, grants `rds_iam`,
connect and schema privileges, and then runs migrations as the IAM user, which therefore owns the
tables. The administrator must be allowed to create roles (the RDS master user is).

### Sign in to the API (JWTs only)

The API accepts no opaque tokens: every caller presents a signed JWT (or, for browsers behind a
proxy, a signed assertion). A deployment trusts one or more **issuers** (`issuers: [...]` in the
platform config; the older single `oidc` object is still accepted but deprecated): an external
OIDC provider, a CI provider (`preset: "github-actions"` or `"gitlab"`), or your own key
(`preset: "errtraq"`). A token is verified against the issuer its `iss` names and no other. Bootstrap
creates the organization, project and DSN key and writes only the DSN to the secret; to get access
afterwards, mint a token with your errtraq key or sign in through your identity provider:

```sh
pnpm exec errtraq keys generate --out ./errtraq-keys          # private key 0600, public key set
# stack: issuers: [{ preset: "errtraq", issuer: "errtraq:<stack name>", jwks: <errtraq-public.jwks.json> }]
pnpm exec errtraq token mint --key ./errtraq-keys/errtraq-private.jwk \
  --stack stacks/aws-dynamodb.ts --org my-org [--scope event:read] [--ttl 1h] [--subject ci]
```

Details, presets and rotation are in the docs site (`docs/content/docs/auth/`) and
`ARCHITECTURE.md` ("Sign-in").

### Tighten rate limits for one project

When the stack enables `rateRejection`, a project may use a lower per-issue event limit and/or
a lower new-issue cap than the stack, never a higher one, and it cannot enable a limit the stack
leaves off. The windows stay stack-wide. The operator command talks to the store directly, like
the token commands (there is no HTTP endpoint for project settings yet):

```sh
pnpm exec errtraq project rate-limits --stack stacks/aws-dynamodb.ts --org my-org --project my-project \
  [--issue-events <n|none>] [--new-issues <n|none>]
```

Without flags it prints the current limits; omitted flags keep their value and `none` clears an
override. `errtraq bootstrap` accepts `--issue-events` and `--new-issues` for a new project (a
rerun against a project with different limits fails; use this command to change them). The
per-issue override works in both record modes: with grouped recording (the Lambda plus SQS
default) the consumer is granted read-only access to project records (on DynamoDB, `GetItem` on
`PROJECT|*` keys) whenever the stack enables the per-issue limit, and the record handler enforces
the new-issue cap override.


### Bring-your-own RDS PostgreSQL

The Postgres stack helper supports RDS IAM authentication with
`postgres({ mode: "iam", host, port, database, user, region, resourceId })` from
`@moriyoshi/errtraq-store-sql/postgres/stack`. Use the actual RDS, Aurora or RDS Proxy endpoint as
`host` and the `db-`, `cluster-` or `prx-` resource ID, not the database's display name.
The AWS provider account must own the named resource. The database user is restricted to a
1-63 character ASCII identifier without IAM wildcard or path characters. A fresh 15-minute token is generated on
each new connection; RDS Proxy is recommended to limit connection fan-in. The Lambda runtime
CA bundle is the default; set `sslRootCert` to a path or stack reference for a maintained PEM
bundle if using another runtime or a proxy that needs different trust roots. TLS verifies the
certificate and hostname. Existing password-secret authentication remains available.

IAM mode uses **one PostgreSQL user** for all store capabilities. The derived read, write and
delete grants each allow only `rds-db:connect` to that same user; they do not restrict SQL
operations. Configure PostgreSQL privileges for that user, and understand that any function
with its connect grant inherits all privileges held by that user. `errtraq validate` prints
this scope. The database and user are operator-provided, including RDS IAM authentication and
appropriate database privileges.

For a private database set `vpcSubnetIds` and `vpcSecurityGroupIds` together on `awsLambda`,
as literal lists of existing IDs or `string[]` stack variables. errtraq creates no VPC,
subnets, security groups, NAT gateway or endpoints. The configured subnets and security groups
must allow reaching the database. Lambda functions attached to a VPC also need NAT or suitable
VPC endpoints, DNS, route tables and security-group rules for the HTTPS calls they make to SQS,
S3, DynamoDB and Secrets Manager. In particular, gateway endpoints for S3/DynamoDB and interface
endpoints for SQS/Secrets Manager have different routing and DNS requirements. Execution roles
receive EC2 network-interface permissions on `*`, as required by Lambda; those permissions can
also be used by function code. See [AWS VPC guidance](https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc.html)
for network access and the optional source-function deny defense. Test actual IAM, TLS and
network behavior in a real account before relying on it.

For AWS Lambda stacks, configure `awsLambda({ rateLimit: 1000 })` to allow 1,000 event items
per minute for each DSN key. The default is 60; use `rateLimit: null` to disable the limit.

## Upload sourcemaps with sentry-cli

errtraq implements the artifact bundle flow of `sentry-cli` (debug IDs). Use a JWT with the
`event:write` scope (`errtraq dev` prints one; deployed stacks use `errtraq token mint` or your
CI provider's OIDC token, see "Sign in to the API"), then:

```sh
export SENTRY_URL=https://errtraq.example.com SENTRY_AUTH_TOKEN=<jwt> SENTRY_ORG=<org> SENTRY_PROJECT=<project>
sentry-cli releases new "$VERSION"
sentry-cli sourcemaps inject ./dist          # writes debug IDs into the files and maps
sentry-cli sourcemaps upload --release "$VERSION" ./dist
sentry-cli releases finalize "$VERSION"
sentry-cli deploys new --release "$VERSION" -e production
```

Bundles must carry debug IDs (run `inject` first); legacy release-file uploads, commits and refs are
rejected with a clear error. Bundles are limited to 32 MiB.

Frames of incoming JavaScript events are symbolicated: the consumer reads the `sourcemap` entries of
`debug_meta.images` (the SDK sends them when the build was injected), finds the bundle that owns each
debug ID in the event's project, and rewrites matching frames to the original file, line, column,
function name and source context (when the map carries `sourcesContent`). The minified location stays
in each frame's `data.minified`. Grouping uses the symbolicated frames, so upload maps before the
errors arrive: an event processed without its map is grouped by its minified frames and is not
re-symbolicated later. Problems (no bundle, no map, unreadable map, per-event limits) are recorded in
the event's `errors` and never reject the event.

Pending uploads that were never assembled are cleaned by the `bundle-cleanup` job (every 15 minutes on
AWS; standalone runs it itself and also expires abandoned `artifacts/chunks/` after 7 days).
