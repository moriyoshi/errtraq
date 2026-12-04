# Errtraq

A Sentry-compatible, serverless-first issue tracker. Existing Sentry SDKs point at an Errtraq DSN unchanged. Every
backing service (active store, queue, blob store, archive, compute platform) is a pluggable adapter behind a port, and
one stack config both wires the adapters at runtime and generates what provisions them: the function bundles and the
Terraform root on the cloud platforms, the Helm values on Kubernetes.

Errtraq is pre-release software. Node.js `^22.18.0 || >=23.6.0` is required for the tooling and the local stack.

## Status

What exists, and how far it has been verified:

| Platform | Backing services | Verification |
| --- | --- | --- |
| Standalone (Node.js, also as a container) | SQLite, PostgreSQL, MySQL, libSQL; in-memory queue or NATS JetStream; filesystem blobs; in-memory KV or Redis | Local runs, SDK end-to-end tests, opt-in lanes against real servers in containers |
| AWS Lambda | DynamoDB or RDS PostgreSQL, SQS, S3, DynamoDB KV | Real deployments (runtime adapters); the emulated lane (`pnpm test:aws-emulated`) covers the rest |
| Google Cloud (Cloud Run) | Firestore or Cloud SQL for PostgreSQL, Pub/Sub, Cloud Storage | Three real runs; the emulated lane (`pnpm test:gcp-emulated`) covers the rest. No archive tier yet |
| Cloudflare Workers | D1, Cloudflare Queues, R2 | Emulators only (Miniflare); never applied to a real account |
| Kubernetes (Helm chart) | PostgreSQL, MySQL or libSQL, NATS JetStream, Redis or Valkey, an S3-compatible bucket, all of which you run | Offline checks and an opt-in lane on a local cluster (`pnpm test:k8s-emulated`); never run on a managed cluster |

Also implemented: releases and JavaScript sourcemap symbolication (`sentry-cli` debug-ID uploads); the web UI; sign-in
with signed JWTs only (external OIDC, CI providers, your own key, signed proxy assertions); a token issuer for machine
clients (`private_key_jwt`, the AWS IAM bridge, workload identity, an opt-in `client_secret` and mTLS; KMS or
secret-held signing keys; the `issuer` role on every platform); alert rules with webhook, Slack, Discord and Teams
notifications (at least once); an Iceberg archive tier with PII erasure (standalone, AWS Lambda, Cloudflare Workers
natively on R2 Data Catalog, and Kubernetes with workload identity only); per-role database users on the cloud
platforms and Kubernetes. Azure and Vercel are not built. A feature without a real-account run is offline-proven only;
`.agents-docs/TODO.md` lists the owner-run verifications that remain.

## Try it locally

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm exec errtraq dev --stack stacks/local.ts
```

`dev` keeps running and prints a DSN, a JWT and the listen address (`http://127.0.0.1:8787`). In another terminal, send
an event with any Sentry SDK pointed at that DSN, or with curl, then read it back with the JWT:

```sh
printf '{"event_id":"00000000000000000000000000000001"}\n{"type":"event"}\n{"message":"hello errtraq","level":"error"}\n' |
  curl -s -X POST "http://127.0.0.1:8787/api/<project-id>/envelope/" \
    -H "X-Sentry-Auth: Sentry sentry_key=<public-key>, sentry_version=7" --data-binary @-
curl -H "Authorization: Bearer <jwt>" http://127.0.0.1:8787/api/0/projects/default/default/issues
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

No license file is present in the repository yet.
