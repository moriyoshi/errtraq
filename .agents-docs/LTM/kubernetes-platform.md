# Kubernetes Platform and Chart

## Summary

The `kubernetes` platform (`packages/platforms/kubernetes`) plus its Helm chart run Errtraq's roles as long-lived pods (Deployments, CronJobs, a bootstrap Job) against operator-provided or quick-start backing services, using `queue-nats`, a SQL store and S3 blob. This document records the non-obvious platform and chart decisions, the local-cluster lane (`pnpm test:k8s-emulated`) with the real bugs it found, the archive role under workload identity only (K-D6), and the final authorization form (K-D8). Design is canonical in [`../KUBERNETES_DESIGN.md`](../KUBERNETES_DESIGN.md); layering in [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md).

## Key Facts

- **Authorization (final, K-D8)**: `authorization: "bindings"`, `bindingAuthorization: "presence"`, `presenceBindingKinds: ["env"]`, plus `literalQueueNamePattern`. The earlier `iam` with all-null policies is gone (see Pitfalls).
- **Probes** listen on a second port, so no public route exposes them. `/ready` reads the store, kv and blob.
- **Bootstrap** is a Helm hook (`pre-install,pre-upgrade`) by default; `bootstrap.hook: false` renders it as an ordinary release resource with `ttlSecondsAfterFinished` that retries until the database answers.
- **Cron-only workloads get no Deployment.** The generator keeps the cron function in `workloads` (CronJobs borrow its command, env and secrets), and the chart skips a workload whose only role is `cron`.
- **Archive role is workload identity only (K-D6)**: no static AWS keys in an archive pod; `automountServiceAccountToken` is `false` everywhere except an opted-in issuer.
- **Local lane**: `ERRTRAQ_K8S_CONTEXT=colima ERRTRAQ_K8S_IMAGE_LOAD=docker-shared pnpm test:k8s-emulated`; passes in about 43 s of assertions, about 113 s with teardown (later steps raise this, see [token-issuer.md](token-issuer.md) and [queue-nats-and-kv-nats.md](queue-nats-and-kv-nats.md)).
- Subcharts (Postgres, Valkey, NATS, S3) are vendored into the chart because `helm lint` fails on missing remote dependencies offline; they are quick-start only. `ui.directory` resolves against the stack file's directory (`../packages/ui/dist` under `stacks/`).

## Details

### Platform behaviour (K8s-c)

- **Secret reads**: core reports `secretReads` for erasure peppers and alert channels only for function compute, so the platform derives them itself in `stackSecretReads`.
- **Notifier role**: core adds `notifier` without adding it to `split`, so a stack with alerts must list it in both `roles` and `split`.
- **queue-nats consumers** take `consumes` from `queueConsumers` (they used to pull every physical queue they knew).
- Bootstrap hook rationale: `/ready` reads the store, so `helm --wait` would block on a store not yet migrated if bootstrap were an ordinary resource.

### Local-cluster lane (K8s-d)

- **Cluster is configuration, not a constant** (owner decision): `ERRTRAQ_K8S_CONTEXT`, `ERRTRAQ_K8S_IMAGE_LOAD=docker-shared|kind|k3d|registry`, `ERRTRAQ_K8S_REGISTRY`. No implicit current context, no hard-coded Colima. Everything missing SKIPs; only a started run fails. `scripts/k8s-emulated/preflight.mjs` decides (unit-tested offline), `run.mjs` runs, `stacks/kubernetes-lane.ts` is the lane stack (the run's public JWKS comes in `ERRTRAQ_K8S_LANE_JWKS`, with a throwaway fallback key so the stack still loads).
- **Bootstrap hook ordering bug (found by reading the design against the subcharts)**: a `pre-install` hook runs before Helm creates any release resource, so with quick-start subcharts the Job would run before Postgres exists. Fix: value `bootstrap.hook` (default true); false renders the Job as a normal resource named per revision. `ci/bootstrap-job.values.yaml`, a golden and assertions in `scripts/helm-check.mjs` cover it. The lane installs in that form and then runs `helm upgrade` with the hook form, exercising the hook path against live services.
- **S3 store**: winterbaume has no Linux container build and MinIO is excluded, so the lane runs the pinned `versity/versitygw` (posix backend, `--nometa`, bucket made by `mkdir`) as a test Deployment.
- **Image delivery**: generated values need no digest (`infra generate` without `--image-digest`); the lane passes repository, tag and `pullPolicy: Never` with `global.environment: development` (the chart accepts a tag outside production), or the pushed digest for `registry`. Under `docker-shared` the kubelet's image garbage collection can remove an unused local image (seen under disk pressure); not an error.
- **Cluster health preflight**: the lane SKIPs when no node can take pods. A shared Colima k3s node with `DiskPressure=True` leaves every pod `Pending` on the untolerated `disk-pressure` taint; about 3 GB must be freed in the Colima VM (an agent may not prune it).
- **Build coupling**: the lane runs `pnpm build` first (`--no-build` skips), so it fails while the workspace does not compile.
- Lane stack uses one replica and no autoscaling for ingest, api and consumer: k3s has no metrics-server (HPAs only warn `FailedGetResourceMetric`), and the default minimum of 2 broke the restart test's single-consumer assumption.

### Live bugs found by the first passing run

- **ENOTFOUND is a start-up race, not a naming bug.** Quick-start subcharts publish headless Services, which resolve only once their pod is Ready; Errtraq pods start in parallel, so the first bootstrap pod (and any role connecting at start) got ENOTFOUND, exited and recovered on the kubelet or Job retry (about 20 s). The generated hosts (`errtraq-postgresql`, `-valkey`, `-nats`, `-s3`) were right. The entry now logs `errorCode` for init, pull and bootstrap failures (`errorFields`).
- **Readiness never true on S3**: `/ready` probed the blob store with `head("errtraq/ready")`, a key outside the S3 adapter's delivered purposes (`envelopes/`, `cron/`, ...), so every pod answered 503 with `BlobAccessDeniedError` (fakes enforce no prefixes). The probe key is now `cron/ready`; a failure logs `Readiness probe failed` once per state change with `backend` (store, kv, blob) and the error name and code. `entry.test.ts` uses a blob fake with the adapter's prefix guard.
- **Deployment for the cron-only workload**: it has no pull loop and no HTTP, so nothing wrote the heartbeat file and the exec startup probe killed it forever. `scripts/helm-check.mjs` asserts the skip; goldens `split` and `bootstrap-job` lost the Deployment.
- Operational notes: macOS has no `timeout`; prezto NO_CLOBBER makes `> file` fail on an existing log (use `>|`). A failed lane run costs the 8 minute `helm --wait` plus teardown, so reading `kubectl logs` while it waits is the quick diagnosis.

### Archive role on Kubernetes, workload identity only (K-D6, K8s-e2)

Design details are in `KUBERNETES_DESIGN.md` section 3.4; what was non-obvious:

- **Core keyed everything on `compute === "function"`** (the `archive.project` route, `cronJobRole(job, split)`, the auto-added role, the "one queue, one consumer function" rule). A platform manifest flag `dedicatedArchiveRole` and helper `dedicatesArchiveRole` replace those tests; `topicRoute` takes the flag as a third parameter. On a long-lived platform with the flag the archive jobs move off `cron` (retention runs in the archive workload with an archive, in the cron workload without).
- **`adapterAuthorization: "workload-identity"`** plus platform flag `workloadIdentity` express "the grant is the operator's cloud IAM"; only a platform that says so accepts a null policy for such a selection, so Lambda still refuses `icebergArchive` without a module. `icebergArchive(config, { workloadIdentity: true })` opts in.
- **The blob store was the real K-D6 problem.** `existingS3Blob` delivers one key pair to every role holding a blob grant; a shared pair in the archive pod would break the decision. `Binding.withheldFrom` (core, next to `dedicatedTo`) drops a binding from the function hosting a named role; `existingS3Blob({ withholdKeysFrom: ["archive"] })` sets it; `blob-s3`'s `create` uses a host `awsCredentials` binding when key bindings are not delivered. The platform, chart and `helm-check` refuse any key-looking name in that workload. Consequence: with an archive the event bucket must be on AWS S3.
- **Credential chain moved, not copied**: `credentials.ts` of `signer-aws-kms` is now `credentialProvider` in `@moriyoshi/errtraq-aws-signing` (no `node:*`, file reads injected, `roleSessionName` option) and returns the expiry so the engine renews its S3 secret ahead of it. The kubernetes platform depends on `aws-signing` (shared package, not another adapter). Static `AWS_*` keys are closed off in the archive chain and refused when asked.
- **GCS cannot work**: `engine.s3` is S3 only and DuckDB's GCS support is HMAC keys, so a GCS warehouse is refused; the GKE annotation (`iam.gke.io/gcp-service-account`, `gcpServiceAccount` in the chart) has no consumer in the archive path (on GKE the working form is `web-identity`, a projected audience-bound token exchanged with AWS STS). Vended credentials are not wired (`attachSql` hardcodes `ACCESS_DELEGATION_MODE 'none'`, and the orphan sweep needs its own credentials); Lakekeeper with `auth none` over an AWS bucket works because the engine's S3 secret carries the pod's identity.
- **Deviation from the brief**: the default ServiceAccount token is not mounted on archive pods. IRSA and Pod Identity inject their own projected volumes and the generic mode projects an audience-bound token explicitly (`sts.amazonaws.com`, mode 0644 because the pod is non-root with no `fsGroup`). Assertion: no pod mounts the default token except an opted-in issuer; the projected token exists in web-identity pods (archive, and API only in that mode) and nowhere else.
- **The API needs the engine too** (federated queries run through DuckDB in the API process), so the API workload of an archive stack uses the archive image and has an identity (read-only role). Image split: `archive` + `api` on `Dockerfile.archive`, everything else on the base one; `errtraq build` writes both and `infra generate` takes `--archive-image-digest`.
- Tests: a fake STS (`AssumeRoleWithWebIdentity`) and a fake Pod Identity agent drive the chain; the GKE case is a test that a metadata server alone yields no AWS credentials. `helm-check` fixtures `archive` (IRSA) and `archive-web-identity`, two negative renders, mutations for the annotation, image variant, audience, token on every pod, egress selector, writable token mount and a static key in Secret refs. A CLI build test proves the engine import and native binding appear only in archive and API bundles.
- Lane: a local cluster has no workload identity, so the lane does not start archive pods; step 8 renders the archive release with `helm template`, applies with `kubectl apply --dry-run=server` and asserts the returned objects (archive image, ServiceAccount annotation, audience-bound token volume, no static key, CronJobs, egress policy). It proves what the API server accepts, nothing about the identity. No real EKS, GKE, STS, S3 Tables or Lakekeeper was used.

### Bindings with presence (K-D8, final form)

- New optional `PlatformManifest.presenceBindingKinds` (`("env" | "secret")[]`, valid only with `bindingAuthorization: "presence"`). It does two things: a binding of a listed kind proves a role's use of a resource (the "requires a binding for X" row check and the `bindingGrants` report), and a queue route's producer binding may be of a listed kind besides `platform` (the "requires a platform binding" check). Absent means the old rule, so Cloudflare, the test binding platform and standalone (`none`) are unchanged; `packages/testing/src/binding-platform.test.ts` asserts that an env or secret producer binding is still rejected without the declaration.
- Workload identity under presence: the archive selection has no policy and no binding; the platform's `workloadIdentity` exemption now also applies to the presence binding row check (without it archive and api failed with "requires a binding for read/write/delete").
- `literalQueueNamePattern` stays (NATS queue names are literals; the "Queue resource requires an output reference" check applies to every platform but `none`). `queue-nats` is unchanged: `auth: "none"` declares only env stream bindings; a credential adds secret bindings. `withheldFrom`, `dedicatedTo`, `rolePolicies` and the signer binding needed no change (values, goldens and every helm-check mutation are byte-identical).
- The lane stack keeps its NATS token: the vendored NATS subchart is quick-start only and refuses to render without `auth.existingSecret`; the no-credential path is covered offline. A running unauthenticated NATS under the chart is not exercised.

## Files

- `packages/platforms/kubernetes`: platform, `stack.ts`, entry (`entry.ts`, `server.ts`), chart generator; the Helm chart under the platform's chart directory; `scripts/helm-check.mjs` (`pnpm helm:check`).
- `scripts/k8s-emulated/preflight.mjs`, `scripts/k8s-emulated/run.mjs`; `stacks/kubernetes-lane.ts`, `stacks/kubernetes.ts`.
- `packages/aws-signing` (`credentialProvider`); `packages/core` (`dedicatedArchiveRole`, `withheldFrom`, `presenceBindingKinds`).
- `ci/bootstrap-job.values.yaml`, goldens under the chart's fixtures.

## Test Coverage

- Offline: `pnpm helm:check` (fixtures, negatives, mutations), platform unit tests, `entry.test.ts` (readiness prefix guard), `packages/testing/src/binding-platform.test.ts`.
- Live and opt-in: `ERRTRAQ_K8S_CONTEXT=<ctx> ERRTRAQ_K8S_IMAGE_LOAD=<mode> pnpm test:k8s-emulated` (SKIPs without a healthy cluster). A fresh worktree needs `pnpm install --frozen-lockfile --offline` and `pnpm build` first.

## Pitfalls

- **Superseded belief (K-D8)**: K8s-c shipped `authorization: "iam"` with all-null policies because `"bindings"` with presence could not validate queue-nats (core demanded a `platform`-kind producer binding and standalone rejects platform bindings). That workaround was replaced by `presenceBindingKinds`; do not reintroduce `iam` for Kubernetes.
- Do not read `ENOTFOUND` at first start as a wrong host name; it is the headless-Service race.
- A readiness probe must use a key within the blob adapter's delivered purposes; fakes without prefix guards hide this.
- A `pre-install` hook cannot depend on release resources created by subcharts.
- Mounting the default ServiceAccount token on archive pods adds a Kubernetes API credential for no use.
- GKE annotations and Lakekeeper vended credentials are not supported archive combinations today.

Sources: 2026-11-29 K8s-c: the kubernetes platform and chart; 2026-11-30 K8s-d: the local-cluster lane (`pnpm test:k8s-emulated`); 2026-11-30 K8s-d live pass: the three real bugs; 2026-11-30 K8s-e2: the archive role on Kubernetes, workload identity only (K-D6); 2026-11-30 K-D8: the kubernetes platform is back on `bindings` with presence.
