# Errtraq

<p align="center"><img src="assets/mascot-and-text.webp" width="400" /></p>

A Sentry-compatible, serverless-first issue tracker. Existing Sentry SDKs point at an Errtraq DSN unchanged. Every
backing service (active store, queue, blob store, archive, compute platform) is a pluggable adapter behind a port, and
one stack config both wires the adapters at runtime and generates what provisions them: the function bundles and the
Terraform root on the cloud platforms, the Helm values on Kubernetes.

Errtraq is pre-release software. Node.js `^22.18.0 || >=23.6.0` is required for the tooling and the local stack.

## Status

All milestones through M7 are built: the five platforms below, the Iceberg archive tier with PII erasure, alerts, the
token issuer and the durable KV. Azure, Vercel and an alert outbox (M8) are built only on request.

| Platform | Backing services | Verified on a real account | Not yet run for real |
| --- | --- | --- | --- |
| Standalone (Node.js, also as a container) | SQLite, PostgreSQL (also Supabase), MySQL or libSQL; in-memory queue or NATS JetStream; filesystem blobs; in-memory KV, Redis or NATS KV | Not applicable: local runs, SDK end-to-end tests, opt-in lanes against real servers in containers | A real Supabase project, Turso |
| AWS Lambda | DynamoDB, RDS PostgreSQL or MySQL; SQS; S3; DynamoDB KV, ElastiCache, MemoryDB or NATS KV | DynamoDB and RDS PostgreSQL with IAM and RDS Proxy (three runs), the managed KV stacks, the ALB exposure | Per-role database users on RDS, the archive on S3 Tables, the token issuer with KMS |
| Google Cloud (Cloud Run) | Firestore, Cloud SQL for PostgreSQL or MySQL; Pub/Sub; Cloud Storage; Firestore KV or Memorystore | Firestore and Cloud SQL (three runs), Memorystore, the archive tier with erasure on [lakekeeper-firestore](https://github.com/moriyoshi/lakekeeper-firestore) (one run) | Per-role users on Cloud SQL |
| Cloudflare Workers | D1, MySQL over Hyperdrive or libSQL; Cloudflare Queues; R2; D1 KV | Apply, load, Access and CORS, archive and erasure on R2 Data Catalog, destroy and recreate | Alert delivery from Workers |
| Kubernetes (Helm chart) | PostgreSQL, MySQL or libSQL, NATS JetStream, Redis or Valkey, an S3-compatible bucket, all of which you run | An opt-in lane on a local k3s cluster (`pnpm test:k8s-emulated`) | Any managed cluster (EKS, GKE), archive pods under real workload identity |

Also implemented: releases and JavaScript sourcemap symbolication (`sentry-cli` debug-ID uploads); the web UI; sign-in
with signed JWTs only (external OIDC, CI providers, your own key, signed proxy assertions, and the token issuer's
built-in GitHub and Google sign-in, either or both); a token issuer for machine
clients (`private_key_jwt`, the AWS IAM bridge, workload identity, an opt-in `client_secret` and mTLS; KMS or
secret-held signing keys); alert rules with webhook, Slack, Discord and Teams notifications (at least once); dead-letter
replay (`errtraq queue replay-dlq`); per-role database users on the cloud platforms and Kubernetes. Real Slack or webhook
delivery and MySQL on managed services are not yet verified either. Everything not run on a real account rests on the
default gate and the emulated lanes; `.agents-docs/TODO.md` lists the owner-run verifications that remain.

## Try it in the browser

The [in-browser demo](https://errtraq.dev/demo/) runs the real Errtraq (API, ingest, pipeline, web UI) in one tab, in
memory, with an instrumented sample app and a bash terminal with `curl` and the `errtraq` CLI. Build it locally with
`pnpm --filter @moriyoshi/errtraq-demo build` (or `dev`).

## Try it locally

You need Node.js `^22.18.0` or `>=23.6.0` and a GitHub token with `read:packages` (GitHub Packages asks for one even for
public packages); no checkout of this repository. Install the `errtraq` command once, then make a project with the
packages of the local stack (SQLite, an in-memory queue, filesystem blobs):

```sh
cat >> ~/.npmrc <<'NPMRC'
@moriyoshi:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
NPMRC
npm install --global @moriyoshi/errtraq-cli

mkdir errtraq-local && cd errtraq-local && npm init -y
npm install @moriyoshi/errtraq-cli @moriyoshi/errtraq-core @moriyoshi/errtraq-platform-standalone \
  @moriyoshi/errtraq-store-sql @moriyoshi/errtraq-queue-memory @moriyoshi/errtraq-blob-fs \
  @moriyoshi/errtraq-kv-memory @moriyoshi/errtraq-ui
```

Save the stack file from [run locally](./docs/content/docs/getting-started/local.mdx#the-local-stack-file) as
`stack.ts`, then:

```sh
errtraq dev --stack stack.ts
```

`dev` keeps running and prints a DSN, a JWT, a sign-in link for the web UI and the listen address
(`http://127.0.0.1:8787`). In another terminal, send an event with any Sentry SDK pointed at that DSN, or with curl,
then read it back with the JWT:

```sh
printf '{"event_id":"00000000000000000000000000000001"}\n{"type":"event"}\n{"message":"hello errtraq","level":"error"}\n' |
  curl -s -X POST "http://127.0.0.1:8787/api/<project-id>/envelope/" \
    -H "X-Sentry-Auth: Sentry sentry_key=<public-key>, sentry_version=7" --data-binary @-
curl -H "Authorization: Bearer <jwt>" http://127.0.0.1:8787/api/0/projects/default/default/issues
```

## Documentation

The user documentation is the docs site in [`docs/`](./docs) (a Fumadocs site; run `pnpm docs:dev` to browse it or
`pnpm docs:build` to build it). The repository has no published URL for it yet. The pages:

* Getting started: [run locally](./docs/content/docs/getting-started/local.mdx),
  [send an event](./docs/content/docs/getting-started/send-an-event.mdx),
  [upload sourcemaps](./docs/content/docs/getting-started/sourcemaps.mdx),
  [install the packages](./docs/content/docs/getting-started/installing.mdx)
* Deploy: [AWS](./docs/content/docs/aws/index.mdx), [Google Cloud](./docs/content/docs/gcp/index.mdx),
  [Cloudflare](./docs/content/docs/cloudflare/index.mdx), [Kubernetes](./docs/content/docs/kubernetes/index.mdx),
  [Supabase](./docs/content/docs/supabase/index.mdx)
* Sign in: [signing in to the API](./docs/content/docs/auth/index.mdx) (JWTs only),
  [machine clients and the token issuer](./docs/content/docs/auth/machine-clients.mdx),
  [CI](./docs/content/docs/auth/ci.mdx)
* Configure: [stack configuration](./docs/content/docs/stack-config/index.mdx),
  [adapters](./docs/content/docs/adapters/index.mdx), [CLI reference](./docs/content/docs/cli/index.mdx),
  [Sentry compatibility](./docs/content/docs/compatibility.mdx)
* Design: [concepts](./docs/content/docs/concepts/index.mdx) and [ARCHITECTURE.md](./ARCHITECTURE.md)

## Development

This is a pnpm workspace (TypeScript strict, ESM only): `packages/core` and `packages/http` are Web-standard only,
`packages/adapters/*` implement the ports, `packages/platforms/*` compose them, and `stacks/` holds example stacks.
The standard gate before declaring a change complete:

```sh
pnpm typecheck
pnpm lint
pnpm test
```

The default `pnpm test` needs no daemons, network access or cloud credentials; emulator lanes are opt-in. See
[.agents-docs/QUALITY_GATE.md](./.agents-docs/QUALITY_GATE.md) for the deeper levels, [ARCHITECTURE.md](./ARCHITECTURE.md)
for the design, and [CLAUDE.md](./CLAUDE.md) and [AGENTS.md](./AGENTS.md) for the conventions that coding agents and
contributors follow.

### Running a checkout

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/cli/dist/errtraq.js dev --stack stacks/local.ts
```

To work on the web UI, start the server with `pnpm dev:local` instead. It runs the same command with
`--write-env .env.local`, which writes the DSN, the JWT and the development sign-in issuer to `.env.local` in the
repository root (mode 0600, git-ignored, replaced on every run). The UI dev server and the smoke-data seeder read that
file, so neither needs flags:

```sh
pnpm dev:local                            # terminal 1: the server
pnpm seed:ui                              # terminal 2: about 105 events, releases and issue statuses
pnpm --filter @moriyoshi/errtraq-ui dev   # http://localhost:5173, "Sign in with single sign-on"
```

## License

Errtraq is released under the [MIT License](./LICENSE), copyright 2026 Moriyoshi Koizumi. Third-party material it
includes or bundles is listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
