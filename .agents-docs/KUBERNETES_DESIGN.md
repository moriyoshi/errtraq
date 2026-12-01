# Kubernetes platform, deployed with Helm: design proposal

Status: proposal, 2026-11-29. Owner request: "start supporting Kubernetes stack backed by helm". Design only: no code,
and `ARCHITECTURE.md` is not edited until the owner decides (section 10). Companion documents: `INFRA_MODEL.md` (descriptor
model), `TOKEN_ISSUER_DESIGN.md` (D9: Kubernetes service-account tokens are trusted by the API directly), `GCP_PLAN.md` and
`M3_PACKAGING_DESIGN.md` (the closest prior art for a per-role image).

## Decisions (owner, 2026-11-29)

- K-D1. Mechanism: the hand-written chart plus generated values (option b, as recommended).
- K-D2. First deliverable, verbatim: the full platform first ("2. with a local Kubernetes cluster using k3s, kind,
  etc."), not the single-pod chart. So the order becomes: `queue-nats` (the split workers need it), then the
  `kubernetes` platform with per-role Deployments, CronJobs and the hook Job, verified on a local cluster (kind, k3d or
  k3s) from the start; the K8s-a single-pod chart is folded into or dropped from that path. The local-cluster lane stays
  opt-in and skipped without the tool, so the default `pnpm test` keeps needing no daemons.
- K-D3. Queue: `queue-nats` (JetStream) first, as recommended.
- K-D4. Backing services, verbatim: "Optional subcharts". The chart can optionally install Postgres, Redis and NATS as
  subcharts for quick starts (off by default, pinned versions, never for production by default); connecting to existing
  services stays the default. This replaces the "connect to existing only, no subcharts" recommendation of Q4.
- K-D5 (2026-11-30). KEDA scaling values: postponed (owner: "postpone it").
- K-D6 (2026-11-30). Archive role on Kubernetes: "support only workload identity scenarios". The archive workload reaches
  its object store and catalog only through the cluster's workload identity (EKS IRSA or Pod Identity, GKE Workload
  Identity), never through static access keys in a Secret. **Implemented 2026-11-30 (K8s-e2)**: see section 3.4.
- K-D7 (2026-11-30). Per-role database users: open. The owner asked what necessitates them; the answer given is that it
  is defence in depth (today every role shares one database user, so a compromised internet-facing pod could read or
  delete everything), not a functional need. Decided the same day, verbatim: "Land ingestion role and others first."
  So per-role database users are built, starting with the internet-facing ingest role and then the other roles. Landed
  2026-11-30 for ingest, consumer, record, notifier, api, cron and archive (`roleUsers`, design and matrix in `PER_ROLE_DB_USERS.md`).
- K-D8 (2026-11-30). Authorization: "Restore bindings". The platform returns to `bindings` with presence semantics, with
  the core change that lets a queue-nats producer binding validate under presence, so queue-nats without credentials
  works on Kubernetes again (replacing the `iam`-with-null-policies deviation of K8s-c). Implemented 2026-11-30 as
  `PlatformManifest.presenceBindingKinds: ["env"]`; the deviation note is gone.

## 0. Recommendation in brief

1. **One new platform, `kubernetes`** (`packages/platforms/kubernetes`, compute `long-lived`, authorization `bindings` with
   presence semantics, like Cloudflare), plus **a hand-written Helm chart in the repo** (`infra/helm/errtraq`). The chart is
   to Kubernetes what `infra/modules/<provider>/<component>` HCL is to Terraform. `errtraq infra generate` emits only a
   **values file, a values schema check and a release README** from the stack config, never templates (option b below).
2. **First slice (K8s-a) needs no new runtime code**: a chart that runs the existing `standalone` platform image as one pod
   (one Deployment, one replica, `Recreate`, optional PVC), with Postgres and S3 or the filesystem as the stack chooses. It is
   useful (a real install path next to Docker) and fully offline-testable. The multi-replica, per-role platform follows.
3. **The queue is the gap and decides everything after K8s-a**: build `queue-nats` (JetStream) first, `queue-redis` (Streams)
   second only if an owner prefers one fewer dependency. Rationale in section 3.5.
4. **Connect to existing** backing services (Postgres, Redis or NATS, S3-compatible, OIDC issuers). The chart installs no
   databases.

## 1. Goals, non-goals and shape

Goal: self-hosted errtraq on any conformant Kubernetes cluster (k3s, kind, EKS, GKE, AKS, on-prem), installed with
`helm upgrade --install`, scaled with an HPA, upgraded with a rollout, with the same stack config that selects the adapters
also producing the chart values. It is the "run it yourself" target: the cheapest way to leave per-request serverless pricing
and the one that needs no cloud-specific IaC.

Non-goals (the operator owns these): creating or upgrading the cluster, installing an ingress controller or Gateway API
implementation, cert-manager or other TLS issuance, running the database (no operator for Postgres, Redis or NATS is
shipped or depended on), DNS, and backups of the stateful services. The chart must work with whatever the cluster provides and
fail with a clear message when a required piece is absent.

### 1.1 Roles as workloads

`physicalFunctions` (`packages/core/src/stack-validation.ts`) already works for `compute: "long-lived"` with several functions
when `authorization` is not `none` (the `none` check at the "No authorization requires a single long-lived process" rule only
binds standalone). So a physical function maps one to one to a Kubernetes workload:

| Role | Workload | Notes |
|---|---|---|
| `ingest` | Deployment + Service (ClusterIP) | HTTP, stateless, HPA on CPU (and optionally a request-rate metric) |
| `api` | Deployment + Service | HTTP, serves the web UI from the image as on Cloud Run (`ERRTRAQ_UI_DIR`) |
| `consumer`, `record`, `notifier` | Deployment, no Service | long-lived pull workers (`PullSource.run`); HPA on CPU, or on queue depth through KEDA when the operator has it (optional values, not a dependency) |
| `cron` | **CronJob per job** in `CRON_JOBS` (`stack-model.ts`) | each runs one job and exits; `concurrencyPolicy: Forbid` gives mutual exclusion without leader election |
| `bootstrap` | Helm hook Job (`post-install`, `pre-upgrade`) | runs `bootstrapDeployed` (migrations, first org, project, DSN key); see 1.3 |
| `archive` | Deployment (the `archive.project` worker) plus CronJobs (`archive-planner`, `retention`, `erasure-worker`) | its own workload, never shared; runs from the archive image with a workload identity, section 3.4 |

Default split: `ingest`, `api`, `consumer` separate, `cron` as CronJobs, `bootstrap` as a hook. `split: []` collapses all
long-lived roles into one Deployment named `shared` (the same physical-function rule as on Lambda); that is the small-install
mode and the only mode in which an in-process queue could work (see 3.5).

### 1.2 Cron as CronJobs, which needs one new entry mode

The standalone process schedules jobs in-process (`cronMatches` and a timer, `standalone/src/index.ts`); Cloud Run exposes
`/_errtraq/cron/<name>` for Cloud Scheduler. Neither fits a Kubernetes CronJob cleanly (an in-process timer run by N replicas
fires N times; an HTTP endpoint would need the cron secret and a curl image). The generated entry gets a third mode:
`node /app/<function id>/index.mjs --job <name>` runs the job once through the same `cronHandler` and exits non-zero on
failure, so `backoffLimit` and `failedJobsHistoryLimit` give retries and visibility. Schedules come from `CRON_JOBS` (the
generated values carry them; the chart never hard-codes a schedule). Jobs are already idempotent by design (staged-envelope
recovery skips fresh claims; archive jobs are crash-safe), so an overlapping run (for example after a node clock skew defeats `Forbid`) is harmless.

### 1.3 Bootstrap as a Helm hook

On Lambda, `errtraq bootstrap --remote` invokes a `bootstrap` role because the store is in a VPC; the same problem exists on
a cluster (the database is usually reachable only inside it). The chart runs the existing idempotent `bootstrapDeployed`
as a `post-install,pre-upgrade` hook Job: `pre-upgrade` so migrations run before the new pods roll; `post-install` because
nothing can migrate before the Secret and ConfigMap exist (hook weights order them). The bootstrap Job is the only pod that
receives the administrator database credential (`admin` capability binding, as for Postgres IAM `adminSecret`); runtime
Deployments never mount it. The DSN is written to a Secret named by `bootstrap.dsnSecretName` (the create-or-read convergence
rule from "Deployed bootstrap"), or printed by `errtraq bootstrap` run from outside; the Job's output never contains the
secret key. Migrations are forward-only and old pods keep running during a rolling upgrade, so a migration that breaks the
previous version must be marked in the changelog as requiring `strategy: Recreate` (open question Q8).

### 1.4 Scaling and disruption

Per workload: `resources.requests` always set (defaults in the chart, overridable per role; limits for memory only, no CPU
limit by default to avoid throttling), HPA `autoscaling/v2` for `ingest`, `api` and the consumers (min 2, max configurable;
consumer scaling is safe because queue handlers are at-least-once and idempotent on `eventId`), a PodDisruptionBudget
(`maxUnavailable: 1`, rendered only when `replicas >= 2` or the HPA minimum is), `topologySpreadConstraints` by zone as a
soft preference, `terminationGracePeriodSeconds` above the consumer batch timeout, and a `preStop` sleep on HTTP roles so
endpoints drain before SIGTERM. The runtime must stop pulling on SIGTERM and finish or release in-flight deliveries (the
`AbortSignal` of `PullSource.run`; standalone already aborts it).

## 2. Infra output: which mechanism

The existing model: a stack selects adapters; each selection has an `infra` descriptor (`module`, `inputs`, `resources`,
`capabilities`, `bindings`, `topics`) and `existing` substitutions; the platform descriptor receives the frozen
`DeploymentView` (functions, bindings, grants, triggers, artifacts); the generator renders Terraform module blocks with
references (`out`, `variable`, `env`, `artifact`) rendered per phase (`INFRA_MODEL.md`).

### 2.1 Options

| | (a) `infra generate` emits a Helm chart (templates and values) | (b) hand-written chart in the repo, CLI fills values | (c) Terraform with `helm` and `kubernetes` providers |
|---|---|---|---|
| Fits the "descriptor is declarative, real resources are hand-written" rule | No: TypeScript would author Go templates, i.e. logic in TS | **Yes**: chart is the hand-written layer, descriptor stays declarative | Yes for the module, but see below |
| Operators who only know Helm | Chart is generated, awkward to fork or version | **Idiomatic**: `helm install errtraq oci://... -f values.generated.yaml`, standard `helm diff`, GitOps (Argo CD, Flux) work on a published chart | Chart installed through state, hides Helm release history |
| Testability offline | Snapshot of generated text only | `helm lint`, `helm template` plus golden snapshots of the chart itself, independent of any stack | `terraform validate` only; the kubernetes provider needs a cluster to plan most resources |
| Versioning | Chart version tied to CLI version, every stack differs | Chart has its own semver and `appVersion` (the image tag); stacks pin it | Two version axes plus providers |
| Owner asked for | "backed by helm" | **matches** | indirection the owner did not ask for |

(c) is the worst fit: it adds Terraform state around a tool that has its own release state, needs a reachable cluster at plan
time, and the owner asked for Helm. It stays possible later as a thin wrapper around (b) (`infra/modules/kubernetes/helm-release`),
not designed here.

**Recommendation: (b).** The chart lives at `infra/helm/errtraq` next to `infra/modules/`, with `README.md`, `values.yaml`
(documented defaults), `values.schema.json` (JSON Schema, validated by `helm lint` and `helm install` itself), `templates/`,
and `ci/*.yaml` value fixtures. `errtraq infra generate` for a `kubernetes` stack writes, under the output directory:

- `values.generated.yaml`: everything derived from the stack (image reference by digest, per-role settings, cron job schedules,
  non-secret adapter config, public URLs, issuers, the list of required secret keys) and **no secret value**;
- `values.generated.schema-check.json`: the resolved values validated against the chart's `values.schema.json` by the CLI
  (so a stack that cannot render fails at generate time, not at `helm install`);
- `README.md` (the install, upgrade and rollback commands, the Secret keys the operator must create, the digest and chart
  version used);
- the same `manifest.json` conventions as the other roots (relative paths, marked directory, no overwrite of foreign files).

### 2.2 How the descriptor model maps

| Descriptor concept | Kubernetes mapping |
|---|---|
| `module` (provider, component, outputs) | Platform descriptor: `{ provider: "helm", component: "errtraq", outputs: {} }`; the generator target is "helm values", not a Terraform block. Adapters of a cluster stack are all `existing` selections or declare `module.provider: "none"` (no infrastructure of their own), so adapter `inputs`/`resources` are not rendered |
| `inputs(config, deployment)` | The values tree. `deployment.functions[]` becomes `workloads.<id>`; `triggers` become CronJobs (cron) or nothing (pull queues need no trigger) |
| `resources`, `existing`, output references | Resolved at generation: a reference to an `existing` value becomes a literal in values (non-secret) or a Secret key reference |
| `bindings` (kinds `env`, `secret`, `platform`) | `env` binding: a literal env entry in the workload; `secret` binding: `valueFrom.secretKeyRef` (section 2.3); `platform` binding: not used |
| `grants` / `capabilities` policies | Not applicable as policy documents: `authorization: "bindings"` with `bindingAuthorization: "presence"`. A role receives a resource when it holds the binding, as on Workers (`cloudflare/src/stack.ts` manifest). The model says plainly that this is whole-resource access and rejects stacks that require scope enforcement the platform cannot give |
| `triggers` (queue, cron) | Cron: CronJob per job. Queue: none for pull delivery; push delivery is not offered |
| `variable(...)` | Helm values keys; `env(...)` config references: delivered through the ConfigMap or Secret (platform declares `configReferenceKinds: ["env", "variable"]`, `deliversConfigBindings: true`) |
| `artifact(functionId)` | The image: `image.repository` plus `image.digest`; a platform input only |

### 2.3 Secrets

Hard rule from the model ("Values do not enter generated Terraform; platforms must provision them outside generated files"),
applied unchanged: **no secret value reaches generated files, the chart's values file or Helm release history.** Two modes,
selected by `secrets.mode`:

1. `existingSecret` (default): the operator creates Kubernetes Secrets (or an External Secrets Operator, Sealed Secrets or
   CSI driver creates them) and the values name them: `secrets.refs: [{ env: ERRTRAQ_PG_URL, secretName, key }]`. The generated
   values list every required reference (derived from `secret` bindings and value-delivered `env` references), and the chart
   renders each as `valueFrom.secretKeyRef` into only the workloads whose function holds the binding. A missing Secret leaves
   the pod in `CreateContainerConfigError`, which `helm --wait` reports; `NOTES.txt` lists the keys.
2. `inline` (opt-in, development only): `secrets.values.<ENV>` rendered into one chart-owned Secret. Warned about in the schema
   description and refused when `global.environment: production` (a values field), because Helm stores rendered values in the
   release Secret.

Platform `secretSource`: secrets are delivered as environment variables (the "value" delivery that `kv-redis` and `blob-s3`
`existing*` selections already support) or as files mounted at `/var/run/secrets/errtraq/<name>` (for PEM keys and the signer
secret of the token issuer, where an env var is poor). No Kubernetes API access from the app: no `get secrets` RBAC, which
keeps a compromised pod from reading siblings. The platform manifest therefore declares external delivery
(`bindingKinds: ["env", "secret"]`) and does not need a `SecretSource` that calls the API (unlike Lambda and Cloud Run).

Other objects:

- **ConfigMap** per release: non-secret config (public URLs, `ERRTRAQ_LOG_LEVEL`, the `issuers` JSON; size is far below the 1 MiB
  limit, and the Cloud Run 30 KB per-variable check is not needed, though `assertEnvironmentFits` stays as a sanity bound).
  Pods carry a `checksum/config` annotation so a config change rolls them.
- **ServiceAccount per role** (`errtraq-<release>-<role>`), `automountServiceAccountToken: false` except where the role
  deliberately uses its token (section 4). No Role or RoleBinding is created: the app needs no Kubernetes API.
- **NetworkPolicy** (default on, `networkPolicy.enabled`): default deny ingress for the release; allow ingress to `ingest` and
  `api` from `networkPolicy.ingressFrom` (the ingress controller namespace selector, a required value, no wildcard default),
  nothing to consumers and cron; egress only to DNS, the backing-service CIDRs or selectors given in values
  (`networkPolicy.egress.<service>`), and the notifier's channel hosts (a chart value, since channel URLs are operator
  defined). NetworkPolicy needs a CNI that enforces it; the NOTES say so. Egress is the part operators will turn off first, so
  it is a separate switch from ingress isolation.
- **Pod and container security**: `runAsNonRoot`, `runAsUser: 1000` (the `node` user of the existing images), `readOnlyRootFilesystem: true`
  with `emptyDir` at `/tmp` and, only for the archive role, a scratch volume, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`,
  `seccompProfile: RuntimeDefault`. The chart is compatible with the `restricted` Pod Security Standard and the schema keeps
  the namespace label example in the README.
- **Probes**: `/health` exists on the standalone HTTP server (`standalone/src/index.ts`). HTTP roles: `startupProbe` and
  `livenessProbe` on `/health` (process up), `readinessProbe` on a new `/ready` that checks store, KV and blob reachability
  with a short timeout, cached for a few seconds so probes do not hammer the database (a new route, K8s-b). Workers have no HTTP
  server: liveness is an exec probe reading a heartbeat file touched by the pull loop (`/tmp/errtraq-alive`), so a stuck loop is
  restarted; readiness is not set (they are not behind a Service).
- **Image reference by digest**: `image.repository` and `image.digest` (`sha256:...`) are required in production values; `tag`
  is permitted only when `global.environment` is not `production`. `errtraq build` writes the image digest into the build
  manifest after the operator pushes, or `errtraq infra generate --image-digest <digest>` takes it, mirroring how Cloud Run takes
  the digest through a stack variable. `imagePullPolicy: IfNotPresent`; `imagePullSecrets` is a pass-through value.

## 3. Backing services

The stack selects exactly the adapters that exist; this section says what each port can use on a cluster and what is missing.
For a `kubernetes` stack every adapter is configured as an existing service (`existing*` selections), so the cluster platform
never creates databases.

### 3.1 Store

`store-sql` with Postgres (`packages/adapters/store-sql/src/postgres-stack.ts`, `mode: "secret"`): a connection URL in a
Secret, one database user shared by roles by default. This is the supported store. The operator points at an in-cluster
Postgres (CloudNativePG, Zalando, a plain StatefulSet) or an external one (RDS, Cloud SQL, Supabase). `adapterAuthorization:
"secret-binding"` already models "the external service's privileges enforce the operation". MySQL (`mysql-stack.ts`) and libSQL
are also valid and need no chart change. SQLite works only in K8s-a single-pod mode (PVC).

Extension for least privilege (K8s-c): per-role database users (section 4), landed for ingest, consumer, record and notifier.

### 3.2 KV

`kv-redis` (`packages/adapters/kv-redis`, TCP transport through node-redis, REST for Upstash). Redis or Valkey in or outside the
cluster, URL and password in a Secret. KV is needed by ingest (counters, rate limits) and the API, so it must be shared state
across replicas: `kv-memory` is rejected for split deployments (`shared-process-state`). If the owner picks Redis for the queue
too (3.5), one Redis serves both, with the persistence caveat below.

### 3.3 Blob

`blob-s3` (`forcePathStyle`, custom `endpoint`; `existingS3Blob` delivers an access key pair as secret bindings): works against
MinIO-compatible stores, Ceph RGW, SeaweedFS or a cloud S3. The repo bans MinIO for tests (winterbaume is the local S3), not
for deployments; the chart documents "any S3-compatible store with path-style addressing". Lifecycle rules (claim-check and
overflow expiry, `M3_BLOB_CLEANUP_DESIGN.md`) are a bucket property the chart cannot set portably; the README states the
required rules and the generated values include the computed day counts (`recordClaimRetentionDays`,
`maxEventRetentionDays`, `overflowOrphanMarginDays`) for the operator to apply. Silent absence of the rules means orphaned
objects accumulate, not data loss.

`blob-fs` on a PVC is valid only in single-pod mode (K8s-a): a ReadWriteOnce volume cannot be shared by the split Deployments.

### 3.4 Archive (K-D6, implemented as K8s-e2)

`archive-iceberg` needs an Iceberg REST catalog (Lakekeeper, Polaris, a cloud catalog) and an object store; it runs the DuckDB
engine. Owner decision K-D6: workload identity only. What was built:

- **Workloads.** The `archive` role is its own workload (the platform manifest sets `dedicatedArchiveRole`, so core routes the
  `archive.project` topic to it and adds the role to `roles` and `split`, as on function platforms; `topicRoute` and the cron
  job roles take the flag). The Deployment is the pull worker (heartbeat probe, `memoryMb` 1024, `timeoutSec` 300 sizing the lease
  and the termination grace). `archive-planner`, `retention` and `erasure-worker` are CronJobs that run in the archive workload,
  the split Lambda uses; `cron` keeps `staged-recovery` and `bundle-cleanup`. The archive entry creates the Iceberg table once at
  start (`ensureTable`). The API of a stack with an archive reads it for federated queries.
- **Image.** Two images: the base image, and `Dockerfile.archive` (base plus the pinned `@duckdb/node-api` and the extensions baked
  with the Lambda recipe, `extensionMode: "preinstalled"`), holding only the `archive` and `api` bundles. One image was rejected:
  the engine is a native binding the internet-facing ingest pod would carry for nothing. The chart picks the image per workload
  (`imageVariant: archive`, `archiveImage`).
- **No static credential, by construction.** (1) `archiveProblem` (a platform hook in core, run during stack validation) refuses
  a catalog bearer token or OAuth2 client secret, `engine.s3` secret identifiers, an S3 endpoint outside AWS, GCS, extensions not
  baked, and a selection that did not opt in with `icebergArchive(config, { workloadIdentity: true })` (the new
  `adapterAuthorization: "workload-identity"`, which lets validation accept a selection with no policy and no binding where the platform
  says `workloadIdentity`, under `presence` as it did under `iam`). (2) A binding can be withheld from a role (`Binding.withheldFrom`): `existingS3Blob({ withholdKeysFrom:
  ["archive"] })` keeps its key pair out of the archive pod, whose blob store then signs with the host's credentials
  (`bindings.awsCredentials`). (3) The values generator throws if an archive workload would receive a name that looks like a key,
  the chart refuses the same, `helm-check` asserts it on the render. (4) The runtime refuses static `AWS_*` keys in the pod.
- **Credentials.** The chain of `signer-aws-kms` (Pod Identity agent, `AssumeRoleWithWebIdentity`) moved to
  `@moriyoshi/errtraq-aws-signing` (`credentialProvider`) and both use it; it now carries the expiry so the engine renews its S3
  secret. The entry gives `archive-iceberg` (SigV4 catalog and S3 secret) and, for the archive role, `blob-s3` that provider.
- **Identity in the chart.** `workloadIdentity.<workload>` (required for the archive and API workloads): `irsa` (annotation),
  `pod-identity` (association is out of band), `web-identity` (an audience-bound projected token, mounted in those pods only).
  The default ServiceAccount token is mounted nowhere: the owner brief asked for it on archive pods, but nothing there reads it
  (IRSA and Pod Identity inject their own volumes), so only the audience-bound token exists. `networkPolicy.archiveEgress.to` is the
  extra egress of those two workloads.
- **Supported:** S3 Tables over SigV4, and an unauthenticated REST catalog (Lakekeeper) over an AWS S3 bucket, both with the pod's
  AWS identity (from GKE through `web-identity`). **Refused:** everything that needs a static key, GCS (the engine speaks the S3 API;
  GCS takes it only with HMAC keys), vended credentials (the engine attaches with `ACCESS_DELEGATION_MODE 'none'`).
- **Not proven** (no cloud account): the real STS exchange, EKS Pod Identity, an IAM role and trust setup, S3 Tables, Lakekeeper
  over S3, the NetworkPolicy addresses. The lane does a server-side dry-run of the archive release and does not start the pods.

### 3.5 Queue: the gap

Pull delivery is mandatory on a cluster that has no push endpoint a managed queue can call. Today `queue-memory` is the only
pull adapter, and it requires `long-lived-process` and `shared-process-state` (in-process, lost on restart; only valid with one
physical function). `queue-sqs` and `queue-pubsub` declare `delivery: "push"` only (`stack.ts` of each); stack validation
rejects pull-only queue plus function compute, and a push-only queue plus a Kubernetes consumer, so none of the existing queues
works with split Deployments. The ARCHITECTURE note says Redis Streams, NATS JetStream and Service Bus were dropped or deferred;
this proposal revisits the first two because Kubernetes is the first target where they pay off.

Requirements from the `Queue` port: at-least-once, idempotent on `eventId`; `capabilities` of `delivery: "pull"`, `maxBytes`,
`delay`, `dlq`, `visibilityTimeout`, `grouping`. Grouped recording (`recordMode: "grouped"`, `record` topic) needs
`per-key-serial`. It was not offered by the first slice of `queue-nats` (direct mode only, like `queue-cf`) and is offered since the
follow-up below ("Grouped delivery on JetStream"); never emulated on a queue that cannot serialize. Claim-check keeps messages tiny.

| | `queue-redis` (Streams, consumer groups) | `queue-nats` (JetStream) | SQS or Pub/Sub pulled from the cluster |
|---|---|---|---|
| Dependency on the cluster | Redis, which `kv-redis` needs anyway | one more service (NATS), clustered with R3 streams | cloud account, credentials in the cluster, egress; defeats "self-hosted" |
| Delivery semantics | `XADD`, `XREADGROUP`, `XACK`, `XAUTOCLAIM` after an idle time as the visibility timeout; at-least-once | pull consumer, `AckWait`, `MaxDeliver`, `Ack`/`Nak`/`NakWithDelay`; at-least-once natively | native, but adapters are push-only: need a new `PullSource` over `ReceiveMessage` / Pub/Sub pull |
| Retry delay | needs a delayed set (`ZADD` score, mover) or a requeue: custom code | `NakWithDelay` (a native retry delay) | SQS visibility change (works); Pub/Sub none |
| DLQ | custom: attempt count from `XPENDING`, move to a dead stream | `MaxDeliver` plus advisory subject or a republish: configurable stream | native redrive / dead-letter topic |
| Durability | Redis AOF, async replication: acknowledged messages can be lost on failover; acceptable only because claim-check recovery republishes staged envelopes | replicated, `file` storage, fsync policy: stronger | cloud-grade |
| Per-key serial | hard (one stream per partition, consumer pinned) | subject partitioning, `max_ack_pending: 1` per partition consumer (implemented, see "Grouped delivery on JetStream") | SQS FIFO only |
| Client | `node-redis` already used by `kv-redis` TCP, no new dependency | `nats` (nats.js), pure JS, Node-only here | existing `aws-signing` / `gcp-auth` for REST |
| Emulator test | Valkey container exists (`pnpm test:redis`) | `nats:2` container (single binary, `-js`) | winterbaume has SQS; Pub/Sub emulator exists |

**Recommendation: `queue-nats` first.** The queue is the component whose loss-of-message and retry behaviours the whole
pipeline's correctness narrative leans on ("at-least-once", DLQ, delayed retry for backoff); JetStream provides each natively,
so the adapter is thin and its failure modes are well understood, whereas Redis Streams would need hand-built delay, DLQ and
reclaim logic (more code in the part that must not lose messages) on a store the architecture elsewhere treats as best-effort
KV. If the owner values "fewer moving parts" over durability for small installs, `queue-redis` is the right second adapter and
the contract suite makes the tradeoff measurable. Reusing cloud queues is rejected for the first slice.

Contract suite and tests (CLAUDE.md: new port behaviour extends the contract suite first):

- `queueContract` in `packages/testing` already covers delivery, ack, retry, delay and DLQ behaviour gated by `capabilities`;
  extend it first with (i) a **pull redelivery after a visibility lapse** case (a delivery not acked within the timeout comes
  back with `attempt + 1`, for adapters declaring `visibilityTimeout: true`), (ii) a **competing consumers** case (two
  `PullSource.run` instances share one subscription; every message handled at least once, none after ack), (iii) an **abort
  drains cleanly** case. These run against `queue-memory` unchanged where it declares the capability.
- Adapter tests: unit tests with a faked client (subject naming, ack mapping, capability declaration, config schema), always
  on. The real-server contract run is a separate lane, `pnpm test:nats` (container `nats:2` with `-js`), which **prints `SKIP`
  when Docker or the image is absent**, like `test:redis` and `test:postgres`. It is not part of `pnpm test`.
- Stack tests: validation accepts `queue-nats` with a long-lived platform and rejects it with function compute
  (`Pull-only queues require long-lived compute`), accepts `recordMode: "grouped"` with the `record` role, and rejects it
  without the role.

**Grouped delivery on JetStream (follow-up to K8s-b).** What the port requires: messages with one `groupKey` are delivered in
queue acceptance order, and no second live batch for that key is dispatched until the first is settled or its lease (ack wait)
lapses; other keys proceed; a batch may hold several keys; still at-least-once (expired lease, crash, redelivery can overlap).
The record handler tolerates this and fails a poison record plus the later unprocessed ones of its group.

Options compared:

| | A. Partitioned subjects, one consumer per partition, `max_ack_pending: 1` (chosen) | B. One consumer, ordering by `max_ack_pending` alone | C. Leases in a KV bucket (one owner per partition) | D. Pinned-client priority groups |
|---|---|---|---|---|
| Serial guarantee | server-enforced: at most one unacknowledged message per partition, across every connection | none: `max_ack_pending: 1` on one consumer serializes everything, there is no per-key notion | adapter-enforced, fenced by a lease that can expire under a running handler | one puller per partition, but `max_ack_pending` must be above one to batch, which breaks order on a partial nak |
| Throughput | partitions x one message at a time; `groupPartitions` (default 16, max 256) is the concurrency | one message at a time in all | batches of many, per partition | batches, per partition |
| Pods come and go | nothing to rebalance: every replica pulls every partition, the server hands the next message to whichever pull request waits; a dead pod's message returns after ack wait | same | ownership must be moved on join, leave and crash (lease expiry), with fencing | pin moves after `priority_timeout`; a new pin can take new messages while the old batch is still pending |
| Poison message | blocks its partition (the keys that hash to it) through `maxDeliveryAttempts` deliveries with the existing backoff (250 ms doubling), then moves to the DLQ and the key continues | blocks everything | blocks the owned partition | blocks the partition |
| New code | partition hash, N consumers, `max_ack_pending` check | none | lease protocol and fencing | needs a newer server and client |

A is chosen: the only option where the server, not errtraq, guarantees the serialization, and nothing outside JetStream is needed.
Costs, stated plainly: (1) a partition serializes all keys that hash to it, so two issues can delay each other (false sharing);
(2) every message is its own handler call (no multi-record `recordEvents` groups, which is only an optimization of the record
stage); (3) throughput is bounded by `groupPartitions` divided by the handler latency; (4) changing `groupPartitions` re-maps keys,
so it is fixed once messages are stored (drain first). A redelivery (nak, with or without delay) stays pending and so precedes
any later message of the partition: order holds across retries, which the grouped contract case checks against a real server.

Mapping: the `record` topic is its own physical queue `record` (stream `<prefix>_record`, subjects `<prefix>.record.msg.<p>`,
`p = fnv1a(groupKey) mod groupPartitions`, consumers `<prefix>_record_pull_<p>` filtered on one partition subject with
`max_ack_pending: 1`). Producers publish a group's messages one at a time per partition so the stream order is the send order. The
record queue has no scheduled messages (a producer `delaySec` is a `RangeError`: a delayed message would overtake later ones;
`capabilities.physicalQueues.record.delay` is false), always has a dead-letter stream (like SQS FIFO and Pub/Sub ordered queues:
it is what unblocks a key), and a missing `groupKey` is rejected as on the memory queue. An existing consumer whose
`max_ack_pending` is not 1 is refused, not adopted. Other physical queues are unchanged (one work-queue stream, one consumer,
unordered), so `capabilities.grouping` is `per-key-serial` with `physicalQueues` telling which.

Start-up checks (2026-12-01). (1) An operator-provisioned grouped queue (`provision: false`) is verified, read-only, by every
process that consumes it (producers do not inspect: they may lack the permission): the stream exists and stores every partition
subject (`<subject>.*`, or any covering wildcard), and each of the `groupPartitions` consumers exists, filters on exactly its
partition's subject and has `max_ack_pending` 1; a failure names the consumer, the expected and the actual value, and the
process refuses to consume. The adapter never modifies an object it did not create. (2) The partition count is recorded in the
stream's metadata (`errtraq_group_partitions`) when the adapter creates the stream. At start (producer and consumer, both
modes) a stream whose recorded count, or whose partition consumers (an index at or above `groupPartitions`), disagree with the
configured count is refused with the drain procedure in the message. If the adapter provisions the queue and the stream holds no
message, the change is adopted instead: consumers beyond the new count are deleted, the metadata is rewritten and a warning is
logged. Drain procedure: stop the producers, let the record stage empty the partitions, change `groupPartitions`, restart.
Limits, stated plainly: online re-partitioning (moving stored messages, or draining one partition mapping into another while
producers run) is out of scope; a stream created before the metadata existed has no recorded count, so only a shrink (extra
consumers) is detected there, not growth; a rolling update that starts new pods while old ones run with the old count, with the
queue momentarily empty, is adopted (old pods then fail on their deleted consumers, loudly, and must be stopped before the
change); two processes that start concurrently with different counts are a configuration error the checks do not arbitrate.

Measurements (2026-12-01, `pnpm test:nats --bench`, `packages/adapters/queue-nats/src/bench.nats.test.ts`): a real nats 2.12.15
server in Docker on one laptop (memory storage, localhost), 2000 messages over 64 group keys into the `record` queue, one
message per handler call; the consumers are separate adapter sets (own connection) in one Node process. Handler time 0 ms or 5 ms
(a stand-in for the store write):

| handler | partitions | consumers | msg/s | cycle p50 / p95 (ms) |
|---|---|---|---|---|
| 0 ms | 1 | 1 | 805 | 1.1 / 1.8 |
| 0 ms | 1 | 2 | 1659 | 0.6 / 0.8 |
| 0 ms | 4 | 1 | 3065 | 1.2 / 1.5 |
| 0 ms | 4 | 2 | 4653 | 0.8 / 1.2 |
| 0 ms | 16 | 1 | 7197 | 1.8 / 2.9 |
| 0 ms | 16 | 2 | 10244 | 1.2 / 2.2 |
| 5 ms | 1 | 1 | 139 | 7.2 / 8.0 |
| 5 ms | 1 | 2 | 142 | 6.8 / 8.9 |
| 5 ms | 4 | 1 | 304 | 8.7 / 31.5 |
| 5 ms | 4 | 2 | 514 | 7.1 / 9.6 |
| 5 ms | 16 | 1 | 1535 | 8.0 / 12.8 |
| 5 ms | 16 | 2 | 1674 | 7.3 / 11.7 |

"Cycle" is the time between two handler starts on one backlogged partition: handler time plus one fetch and one ack round trip,
about 1 to 2 ms here, so a partition does about `1000 / (handler + 1.5)` messages a second and the stage `groupPartitions` times
that. At the default 16 partitions and a 5 ms write that is about 1500 messages a second per stack, well above what a record
stage is asked for (a record message is one event); throughput grew with partitions, and a second consumer helped when the single
Node thread was the limit (0 ms) and not when the handler slept (5 ms, one partition: the partition, not the consumers, is the
bound). The numbers do not show a clear problem, so the one-message-per-call delivery stays. They are an upper bound for
a network: the round trip rises with latency and, on a replicated `file` stream, with the quorum write, and then
`groupPartitions` is the knob (raise it; up to 256). Not measured: the real record handler and store (the handler here only
sleeps), a replicated file store, a real network. If a deployment shows the cycle dominated by the round trip, the options
remain pinned-client priority groups, lease-owned partitions, or batching within a partition while keeping per-key order
(a batch of consecutive messages of one partition acknowledged in order, which needs `max_ack_pending` above 1 and the
partial-failure handling that comparison table calls out).

`Queue.idle`: used by the standalone platform for its bounded graceful shutdown (it refuses a queue without it). Implemented by
`queue-nats` as "no handler running in this process and no message left in the streams this process consumes" (a stream's
message count covers undelivered, unacknowledged and scheduled messages).

## 4. Identity and grants

**Authorization style**: `authorization: "bindings"`, `bindingAuthorization: "presence"` (precedent: `cloudflare/src/stack.ts`).
Kubernetes has no per-resource IAM that the platform can write for external services, so the grant model is "a role receives
exactly the bindings (env entries and Secret references) its requirement rows need". The platform declares
`presenceBindingKinds: ["env"]` (K-D8): an `env` binding proves a role's use of a resource, and a queue's producer binding may
be one, so queue-nats without a credential (its `ERRTRAQ_QUEUE_<KEY>_NATS_STREAM` env binding) validates; a credential adds a
`secret` binding as before. A workload-identity selection (archive) needs no binding. The deployment view reports each capability
delivered by a binding as whole-resource access; the validator already rejects a stack whose requirement rows or bindings demand
scope enforcement the platform cannot supply. This is stated in the generated README so no one reads least privilege into it
where it does not exist.

Least privilege that Kubernetes can enforce:

- **ServiceAccount per role** with no token mounted, no RBAC, so a pod compromise yields no API access (section 8).
- **Secrets per role**: separate Secret keys for separate credentials, mounted only into the roles whose binding list contains
  them. The administrator database credential goes to the bootstrap hook Job only; the notifier's channel secrets to the
  notifier only; the issuer signing material (token issuer role) to that role only. This is the same derivation core already does
  (`deriveAccess`, `bindingsForRoles`, `SecretReadRequirement`), rendered as env entries instead of IAM statements.
- **Database users per role** where the store supports it: Postgres `secret` mode takes `roleUsers: { ingest: variable(...), ... }`
  (one connection Secret key per role, each naming its own user). Bootstrap creates the users and grants each exactly the matrix
  of its role's code after the migrations, reusing the administrator path of `postgres-admin.ts`; the workload that hosts exactly
  that role receives its credential instead of the shared one (`PER_ROLE_DB_USERS.md`). Roles without an entry keep the shared
  user, and the README of a release says which workloads have their own.
- **Network policy** (section 2.3) is the enforced boundary between roles.

**Kubernetes service-account tokens as API credentials** (token issuer D9, `TOKEN_ISSUER_DESIGN.md`): another workload in the
cluster (CI runner, a Sentry-compatible job, an operator script) can call the API with a projected service-account token whose
audience is errtraq's. The cluster's issuer (`https://kubernetes.default.svc` or the cloud's OIDC URL) is trusted through an
`issuers` entry with `jwks` (an inline set, because the in-cluster discovery endpoint requires cluster credentials; a managed
cluster's public issuer URL can use discovery) and `grants` mapping the claim `kubernetes.io.namespace` and
`kubernetes.io.serviceaccount.name` to an organization and scopes. The chart exposes `issuers` as values, not as a special
feature, and the docs get the recipe (TI-e territory, same as GCP and GitHub). Two cautions recorded for the recipe: bound
tokens (projected volumes) have short lifetimes and an `aud`, so `audience` is required; the legacy non-expiring Secret-based
tokens have no `aud` and are refused by an issuer entry with `audience` set.

## 5. Ingress and sign-in

- **Services**: ClusterIP for `ingest` and `api`; one Service port each, named. No LoadBalancer by default.
- **Exposure**: `ingress.enabled` renders an `Ingress` (`networking.k8s.io/v1`) with `className`, hosts, paths and
  `tls[].secretName` all from values and **no controller-specific annotation baked in** (an `annotations` pass-through).
  `gatewayApi.enabled` renders `HTTPRoute`s for `ingest` and `api` against an operator-supplied `parentRefs`; the two are
  mutually exclusive in the schema. Both use the Service names the chart owns. Neither installs a controller or an
  `IngressClass`, and TLS is left to the cluster (cert-manager annotation pass-through, or a pre-created Secret).
- **Hosts**: one host for both (`/api/0/*` to `api`, `/api/<project>/envelope/` and `/api/<project>/store/` to `ingest`) or two
  hosts; this matters because the DSN's public origin differs from the API's. `publicIngestUrl` and `publicApiUrl` are
  platform settings, delivered as `ERRTRAQ_PUBLIC_INGEST_URL` and `ERRTRAQ_PUBLIC_API_URL`, exactly as on Lambda and Cloud Run
  (never `X-Forwarded-Host`). When omitted but `ingress.hosts` is set, the generator derives them from the first host and the
  TLS flag, and the README says so.
- **Web UI**: the `api` role serves it from the image at `/app/ui` as on Cloud Run (`cloudRunDockerfile` copies the Vite build,
  `ERRTRAQ_UI_DIR`); there is no separate static workload. CORS (`apiCorsOrigins`) is the same platform setting.
- **Sign-in**: unchanged. `issuers` and `proxyAuth` are values; a cluster that fronts errtraq with oauth2-proxy, Pomerium or an
  ingress-level auth uses the existing `proxyAuth` presets (Pomerium is one). `proxyAuth` plain headers mode needs the
  shared secret and must be paired with the NetworkPolicy so only the proxy can reach `api`: the chart's schema refuses
  `proxyAuth` header mode with `networkPolicy.enabled: false`.
- **Rate limits and body size**: the ingest limits stay the application's; ingress body-size annotations are operator
  concerns noted in the README (the envelope limit is set in `packages/core`).

## 6. Build and image

Reuse the Cloud Run approach, not standalone's: `cloudRunDockerfile` (`packages/cli/src/build.ts`) already builds one
non-root Node image carrying every function bundle at `/app/<function id>/index.mjs`, the UI at `/app/ui`, and no
entrypoint, with the container command selecting the bundle. Kubernetes uses it nearly as is:

- one image, `command: ["node", "/app/<function id>/index.mjs"]` per workload (and `--job <name>` for CronJobs, 1.2),
  `args` otherwise;
- listening port from `ERRTRAQ_PORT` (default 8080 for the image, set by the chart) and host `0.0.0.0`; Cloud Run's `PORT`
  contract is not used;
- no `VOLUME`, no `HEALTHCHECK` (Kubernetes probes replace it; Docker's `HEALTHCHECK` is ignored by it), read-only root
  filesystem compatible;
- **multi-arch** (`linux/amd64`, `linux/arm64`): the bundles are pure JS and the DuckDB layer is the only native piece, so
  the base image and `buildx` manifest list give both without code changes; `FunctionSettings.architecture` maps to a
  `nodeSelector` / `kubernetes.io/arch` affinity only when the operator pins one. The CLI does not push images (as today:
  "the operator pushes it"); a documented `docker buildx build --platform ... --push` recipe and a CI-style script
  (`scripts/container-check.mjs` precedent) cover verification. The digest feeds `image.digest`.
- K8s-a uses the existing standalone Dockerfile (its `ERRTRAQ_HOST=0.0.0.0`, `/data` volume, `HEALTHCHECK`) unchanged.
- Chart distribution: `helm package` and push to an OCI registry (`oci://<registry>/errtraq`); `appVersion` is the errtraq
  version the chart was tested with, and the values require `image.digest` so a chart upgrade never silently changes the
  image.

## 7. Testing

Default `pnpm test` stays daemon-free. Layers, cheapest first:

1. **Pure TypeScript, always on**: platform config schema tests and validation negative tests (pull-only queue with function
   compute, grouped recording without the `record` role, `proxyAuth` plain headers without a shared secret, a role requiring scope
   enforcement), the values generator (stack in, values object out), and snapshot tests of `values.generated.yaml` per example
   stack under `stacks/` (a `stacks/kubernetes.ts`, `kubernetes-split.ts`, `kubernetes-single-pod.ts`), in the style of the
   Terraform root snapshots. A **no-secret-in-output** test greps generated files for the canary secrets used by the other
   security-contract tests (`scripts/infra-security-contract.mjs` precedent).
2. **Chart rendering, `helm` present or skipped**: `scripts/helm-check.mjs` runs `helm lint` and `helm template` over the chart
   with each `ci/*.yaml` fixture and the generated values of the example stacks, then asserts on the rendered manifests with a
   small YAML parser: every workload has `securityContext` as designed, no `latest` or tag-only image in production fixtures,
   every `secretKeyRef` refers to a key listed in the values, ServiceAccount tokens off, PDB and HPA present when expected,
   CronJob schedules equal `CRON_JOBS`. Golden snapshots of the rendered manifests live beside the fixtures. The script prints
   `SKIP` when `helm` is not on `PATH` (it is installed on this machine at `/opt/homebrew/bin/helm`, v4.2.2; the lane must not
   assume it), and the vitest wrapper calls it only through that check. Add `kubeconform`
   (schema validation of rendered YAML against the Kubernetes OpenAPI) as an optional second step, also skipped when absent;
   do not vendor either.
3. **Mutation checks**: like `infra-mutations.json`, a small set of edits to the chart (drop `readOnlyRootFilesystem`, add
   `automountServiceAccountToken: true`, replace a secretKeyRef by a literal) that the render checks must catch.
4. **Opt-in emulated lane, `pnpm test:k8s-emulated`**: creates a `kind` (or `k3d`) cluster, loads the built image
   (`kind load image-archive`, no registry), installs the chart with Postgres, Valkey (or NATS) and winterbaume as plain test
   manifests in the same cluster, waits for the hook Job and rollouts, then runs the existing real-SDK E2E (`scripts/e2e.mjs`)
   through a port-forward. It prints `SKIP` when `kind`/`k3d`, `helm`, `kubectl` or Docker is absent (neither `kind` nor
   `k3d` is installed here, so this lane cannot be run in this checkout without the owner installing one). It proves rollout
   order, the bootstrap hook, probes, a CronJob run, and a consumer restart losing no message (the at-least-once claim).
5. A CI note, not code: the lane in 4 is the only one needing a daemon; add it to the opt-in table in ARCHITECTURE.md
   "Opt-in and emulated lanes" when it exists.

No real cluster is touched by any default command, and no command in this repo runs `helm install` against a context taken from
the user's kubeconfig: the emulated lane uses `--kube-context kind-errtraq-test` explicitly and refuses to run otherwise.

## 8. Security analysis and threat model for clusters

Assets: event payloads (can contain PII), DSN keys, the database credential, signing keys (token issuer), JWT issuer trust
configuration, channel webhook URLs and secrets.

| Threat | Mitigation in the design |
|---|---|
| Secret exposure through Helm release history, `helm get values`, CI logs | No secret in generated files; `existingSecret` mode default; `inline` refused in production; secrets never in `ConfigMap`; docs advise `helm --history-max` and release Secret RBAC |
| Pod compromise reads other secrets | No Kubernetes API access, token not mounted, per-role Secret keys, no `get secrets` RBAC anywhere; admin DB credential only in the hook Job (which is deleted on success via `hook-delete-policy`) |
| Lateral movement in the cluster | NetworkPolicy default deny with explicit egress; Service type ClusterIP; no `hostNetwork`, `hostPort` or privileged pods |
| Supply chain: tag mutation | Image by digest required in production; chart `values.schema.json` forbids `latest`; OCI chart provenance (`helm push` signing, cosign) is a recipe, not code |
| Ingress path confusion exposing internal endpoints | Consumers and CronJobs have no Service; `/_errtraq/*` operator endpoints (Cloud Run's cron endpoint) do not exist in the pull and job modes; the ingress template routes only the named public paths and never `/` to ingest; `/health` and `/ready` are excluded from external routes |
| Spoofed identity headers (`proxyAuth` plain mode) | Schema couples it with NetworkPolicy and a shared secret; signed assertion presets preferred |
| Forged JWT from a hostile in-cluster workload | `issuers` verify signature, audience and grants per issuer; an unknown `iss` is a 401; Kubernetes issuer entries require `audience` and a namespaced grant claim; no wildcard grant |
| Poisoned queue message (anyone who can reach NATS or Redis can enqueue) | Queue credentials in per-role Secrets, NetworkPolicy to the queue, a credential when the server is reachable beyond the namespace (K-D8: `auth: "none"` is accepted, so the NetworkPolicy is then the only barrier); handlers treat messages as claim checks and re-read the blob; the envelope is revalidated, so a forged message cannot inject data it cannot also write to the blob store |
| SSRF from the notifier, symbolication fetches | The existing URL policy (private ranges refused) applies; on a cluster the cluster-internal and metadata ranges are the sensitive ones, so the NetworkPolicy egress for the notifier role allows only DNS and the channel hosts the operator lists; the app's allow-loopback test switch is never set by the chart |
| Resource exhaustion by a hostile SDK | Ingest rate limiting (KV) unchanged; requests, memory limits, HPA max, PDB; `ResourceQuota` and `LimitRange` are the operator's |
| Stale pods after secret rotation | `checksum` annotations for ConfigMap; for Secrets the README states "rollout restart" (the chart cannot see external Secret content); a reloader is not bundled |
| Erasure and retention obligations | Unchanged: same ports. Pods keep no event data beyond `emptyDir` scratch (`/tmp`, wiped with the pod); PVCs (single-pod mode only) hold event data and are documented as such; node and volume encryption at rest is the operator's |

Residual risks stated plainly: presence-based grants mean any pod with a role's bindings has that role's whole access; a single
database user is shared until K8s-c; Redis-as-queue durability (if built) is weaker than the store it protects; and the chart
cannot enforce that the operator's Postgres, Redis or bucket are encrypted or not publicly exposed.

## 9. Milestone slicing

Names `K8s-a` to `K8s-e`. Each is independently useful and offline-testable unless stated.

- **K8s-a, single-pod chart for the existing `standalone` platform.** `infra/helm/errtraq` with one Deployment (`replicas: 1`,
  `strategy: Recreate`), Service, optional Ingress and Gateway HTTPRoute, ConfigMap, Secret references, optional PVC for
  `ERRTRAQ_DATA_DIR`, probes on `/health`, security contexts, NetworkPolicy, `values.schema.json`, `ci/` fixtures,
  `scripts/helm-check.mjs` (skips without helm), CLI `errtraq infra generate` support for **standalone stacks** emitting
  `values.generated.yaml` (small: image digest, public URL, issuers, adapter env), README. No new adapter, no new platform.
  Standalone's `authorization: "none"` and the single process remain. This is the useful minimal slice: a documented Kubernetes
  install of what already works, with Postgres plus S3 or SQLite plus PVC. The bootstrap is the standalone start-up (`prepare`)
  as today; the hook Job is not needed yet.
- **K8s-b, `queue-nats` adapter and its contract extensions** (section 3.5): contract suite additions first, adapter,
  `pnpm test:nats` opt-in lane, stack validation tests. Independently valuable (also for standalone multi-process use).
- **K8s-c, the `kubernetes` platform**: manifest, config schema (roles, split, http, settings with `replicas`, `resources`,
  `autoscaling`, `pdb`, `publicIngestUrl`, `publicApiUrl`, `issuers`, `ingress`), the `--job` entry mode and a pull-worker
  entry, `/ready`, the values generator and `infra generate` support, the multi-Deployment chart templates, CronJobs, the
  bootstrap hook Job, HPA, PDB, `snapshot` tests of rendered charts, the no-secret and mutation checks.
- **K8s-d, the emulated lane** `pnpm test:k8s-emulated` (kind, Postgres, Valkey or NATS, winterbaume, real-SDK E2E, a consumer
  restart test), documented in `ARCHITECTURE.md` "Opt-in and emulated lanes". Can be done together with K8s-c if the owner has
  `kind`.
- **K8s-e, hardening and breadth**: per-role database users (`roleUsers`; every store-touching role done in Postgres `secret` mode; RDS iam and Cloud SQL narrowing open), KEDA scaler values, `queue-redis` if wanted,
  the issuer role (token issuer) as a workload (done as K8s-e1, 2026-11-30), the archive role workload (done as K8s-e2, 2026-11-30, K-D6), a
  `helm test` hook, signed chart and image recipes, a Terraform `helm-release` wrapper module if requested.

## 10. Open questions for the owner, with recommended answers

Q1. **Chart mechanism: generated templates, hand-written chart plus generated values, or Terraform helm provider?**
Recommended: hand-written chart in `infra/helm/errtraq`, the CLI generates values and a README only (section 2.1).

Q2. **Is the first slice the chart for the existing standalone image (K8s-a), before any new platform or adapter?**
Recommended: yes. It ships an install path in the smallest diff and gives the chart a real test surface; the platform and queue
follow.

Q3. **Which queue first: `queue-nats` or `queue-redis`?** Recommended: `queue-nats` (native retry delay, `MaxDeliver`,
replication); `queue-redis` later only if "one dependency" matters more than durability. Redis Streams and JetStream were
deferred in earlier decisions; this reverses that for them only on this platform.

Q4. **Does the chart install backing services (Bitnami-style subcharts)?** Recommended: no, connect to existing. Subcharts bind
the project to third-party chart lifecycles (and the licensing changes of the popular ones), hide upgrade and backup risk
behind a `helm upgrade`, and the cluster operators who want these already have operators. For trying it out, `ci/` fixtures
and a documented example manifest install throwaway Postgres, Valkey and a winterbaume or MinIO pod; clearly marked as not
for production. Revisit only if a "demo" chart is requested.

Q5. **Cron: CronJob per job (a new `--job` entry mode), or one single-replica scheduler Deployment?** Recommended: CronJobs;
`Forbid` replaces leader election and the pod restarts clean. The cost is a Node start (about a second) per run, acceptable at
the existing schedules (five minutes at the shortest).

Q6. **Authorization model: `bindings` with presence, accepted as whole-resource access?** Recommended: yes, state it plainly,
and spend least-privilege effort on Secret scoping, network policy and per-role database users (K8s-e).

Q7. **Image publishing: who pushes, and to where?** Recommended: unchanged principle, the operator builds and pushes
(`errtraq build` produces the context and Dockerfile); the repo may later publish an official multi-arch image and OCI chart
under a project registry, an owner and CI decision outside this design. The chart requires a digest either way.

Q8. **Upgrade policy for migrations during rolling updates.** Recommended: migrations stay forward-compatible by the existing
rule (expand then contract across two releases), the `pre-upgrade` hook runs them, and a release note flags a breaking one as
requiring `strategy: Recreate`. Do not introduce a downtime-by-default strategy.

Q9. **Gateway API in the first chart cut, or Ingress only?** Recommended: both templates in K8s-a (they are small and
independent), Ingress documented as the default.

Q10. **Archive on Kubernetes, and when?** Decided (K-D6): workload identity only; done as K8s-e2 (section 3.4). A catalog
(Lakekeeper) deployment recipe is still not shipped: bring your own catalog.

Q11. **Namespace and cluster scope.** Recommended: the chart is namespace-scoped, creates no cluster-scoped objects (no
ClusterRole, CRD or namespace), needs no CRDs of its own (HPA, PDB and NetworkPolicy are core; Gateway API objects only when
enabled); KEDA or ESO objects are never rendered, the values only document how to point at them.

Q12. **Platform name and package.** Recommended: platform id `kubernetes`, package `@moriyoshi/errtraq-platform-kubernetes`,
config function `kubernetes({...})`; the Helm chart name `errtraq`. Naming leaves room for other packagers on the same
platform (a Kustomize base) because the platform describes workloads and values, not a packager.
