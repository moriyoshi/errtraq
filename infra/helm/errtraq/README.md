# Errtraq Helm chart

The hand-written chart behind the `kubernetes` platform (`packages/platforms/kubernetes`). It is to Kubernetes what
`infra/modules/<provider>/<component>` is to Terraform: the templates are written here, and `errtraq infra generate`
writes only a values file (`values.generated.yaml`) and a release README from the stack. It never writes templates and
never a secret value.

```sh
errtraq build --stack stacks/kubernetes.ts
errtraq infra generate --stack stacks/kubernetes.ts --image-digest sha256:<digest> --out release/
helm upgrade --install errtraq infra/helm/errtraq --namespace errtraq --create-namespace \
  -f release/values.generated.yaml -f cluster.values.yaml --wait
```

## What it renders

| Object | Per | Notes |
| --- | --- | --- |
| Deployment, ServiceAccount | role workload (`workloads.<id>`) | a workload whose only role is `cron` gets a ServiceAccount but no Deployment (its CronJobs run it); non-root, read-only root filesystem, `/tmp` emptyDir, token not mounted, no Role |
| Service | HTTP workload | ClusterIP, port 8080; probes use 8081 and are never routed |
| HorizontalPodAutoscaler, PodDisruptionBudget | workload | follow `autoscaling.enabled` and `pdb.enabled` |
| CronJob | `cronJobs.<name>` | `concurrencyPolicy: Forbid`, runs `<bundle> --job <name>` |
| Job (hook) | `bootstrap` | `pre-install`, `pre-upgrade`, deleted on success (an ordinary Job on the install of a release with the quick-start subcharts); the only pod with the bootstrap role's secrets |
| NetworkPolicy | release, HTTP workload | default deny ingress; `networkPolicy.ingressFrom` is required (with `networkPolicy.trustedProxy`, set by stacks that trust unsigned identity headers, the policy must be on and every entry must select the proxy pods with a `podSelector`); with `networkPolicy.egress.enabled`, DNS for all, `egress.to` for every workload except the issuer, and `networkPolicy.issuerEgress.to` for the issuer alone |
| Ingress or HTTPRoute | release | `exposure.kind`; one Ingress per host, with `exposure.annotations` on all and `exposure.hostAnnotations.<ingest\|api\|issuer\|release>` on that host's alone; the chart installs no controller, class or Gateway; the issuer workload (role `issuer`) is routed on its own host `exposure.hosts.issuer`; the release workload (role `release`, sentry-cli uploads) on its own host `exposure.hosts.release`, at the root (sentry-cli takes a base URL without a path) |
| Secret | release | only with `secrets.mode: inline` outside production |

Secrets are `secretKeyRef` entries into the workloads that hold them (`workloads.<id>.secrets`), read from the Secret
named by `secrets.refs.<NAME>` or `<stackName>-secrets`. No secret value is in a values file.

## The token issuer workload

A stack with the `issuer` role generates a workload whose `roles` is `[issuer]`. It is a Deployment with a Service, HPA and
PodDisruptionBudget like the other HTTP workloads, on a host of its own (`exposure.hosts.issuer`, never the ingest or API
host). It receives `ERRTRAQ_ISSUER_CONFIG` and its signer (a Secret key) and no backing-service setting; no other pod
receives them. `issuer.serviceAccount.annotations` puts a cloud identity (IRSA, GKE Workload Identity) on its ServiceAccount
only, and `issuer.serviceAccount.automountToken` is the single opt-in to a mounted token (off, and never for another
workload). `networkPolicy.issuerEgress.to` lists the addresses it may reach (KMS, STS) when egress control is on. See the
Kubernetes token issuer page of the docs.

## The archive workloads and their cloud identity (K-D6)

A stack with an archive generates an `archive` workload (the `archive.project` worker as a Deployment, and the planner,
`retention` and `erasure-worker` as CronJobs) and marks it, and the API, `imageVariant: archive` and `workloadIdentity: true`.
Those two workloads run from `archiveImage` (the base image plus DuckDB and its baked extensions; the other roles keep the small
`image`), the archive one with a larger `/tmp` for DuckDB. They reach the object store and the Iceberg catalog through the cluster's
workload identity and never through a static key: `workloadIdentity.<workload>` (`mode: irsa | pod-identity | web-identity`, `roleArn`,
`region`, optionally `gcpServiceAccount`) is required for each, and the chart refuses to render without it or when the archive pod
holds anything named like an access key, secret key, session token or HMAC key. `irsa` puts `eks.amazonaws.com/role-arn` on the
workload's ServiceAccount; `web-identity` projects an audience-bound token (default `sts.amazonaws.com`) at
`/var/run/secrets/errtraq/aws/token` for AWS STS, on any cluster whose service account issuer is an IAM OIDC identity provider;
`pod-identity` renders only `AWS_REGION` (create the association for the ServiceAccount). No pod mounts the default ServiceAccount
token. `networkPolicy.archiveEgress.to` is the extra egress of those workloads (object store, catalog, STS, the Pod Identity agent).
`node scripts/helm-check.mjs` asserts all of it (fixtures `archive` and `archive-web-identity`).

## Values

`values.yaml` documents the defaults; `values.schema.json` is checked by `helm lint` and by `helm install`. With
`global.environment: production` (the default) the schema requires `image.digest`, forbids a tag and `secrets.mode:
inline`, and keeps the quick-start subcharts off.

## Extra volumes, mounts and environment

`extraVolumes`, `extraVolumeMounts` and `extraEnv` mount your own Secrets or ConfigMaps (for example a cert-manager CA
bundle or client certificate) and set your own environment variables. The top-level lists reach every pod (the role
Deployments, the CronJobs and the bootstrap Job); `workloads.<id>.extra*` and `bootstrap.extra*` add to one pod. Merge
semantics: the pod gets the global list, then its own, appended and never merged by name (Helm replaces a list when a
later `-f` file sets the same key). The render fails, with a message, on a duplicate volume name, mount path or env
name, a mount whose volume is in neither list, and a chart-owned name: the volumes `tmp`, `errtraq-aws-token`,
`errtraq-issuer-tls` and `errtraq-issuer-client-ca`, the paths `/tmp`, `/var/run/errtraq` and `/var/run/secrets/errtraq`,
any `ERRTRAQ_*` env name, and the names in the workload's `env`, `secrets` or cloud identity. The schema also refuses
`hostPath` volumes. The root filesystem stays read-only: mount with `readOnly: true`. The generated values never set
these keys. See `values.yaml` for an example.

## Database users per role

With `roleUsers` on the stack's `postgres` store (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`) the generated values give the ingest,
api, consumer, record, notifier or cron workload its own Secret key (a connection string of a user of its own) instead of the shared one, and
only the bootstrap Job holds the shared (schema owner) key together with every role key. The chart needs no template for this: a
workload's Secret keys come from its `secrets` list. `scripts/helm-check.mjs` fails a render in which a pod with a role credential
also holds the shared one.

## Quick-start subcharts (not for production)

`charts/postgresql`, `charts/valkey` and `charts/nats` are small, pinned (by image digest) dependencies that are off
by default (`postgresql.enabled`, `valkey.enabled`, `nats.enabled`). They are **not for production**: one replica, no
backups, no TLS, no upgrade path. Each takes its password or token from a Secret you create first
(`<name>.auth.existingSecret`), so no credential is ever a value. Use a managed or operated service for anything that
matters. `ci/quickstart.values.yaml` shows them together; they need `global.environment: development`.

The NATS subchart can also run with no authentication: `nats.auth.enabled: false` with no `nats.auth.existingSecret`
(`ci/quickstart-nats-noauth.values.yaml`). **Development only**: any client that reaches the port has full access. It
renders only with `global.environment: development`; with `enabled: false` plus an `existingSecret`, a non-boolean
`enabled`, or authentication left on without a Secret, the render fails. The stack then uses `auth: "none"` on `natsQueue`
and `natsKv`, so the generated values name no NATS Secret key and no pod holds a NATS credential.

A `pre-install` hook runs before the subcharts exist, so on the install of a release with any of them the bootstrap
Job is not a hook whatever `bootstrap.hook` says: it is an ordinary release resource (named per revision,
garbage-collected after `bootstrap.ttlSecondsAfterFinished`) that retries until the database answers. Upgrades then run
it as the `pre-upgrade` hook, since the services exist by then. `bootstrap.hook: false` keeps the ordinary Job on every
revision.

## Checks (offline)

`node scripts/helm-check.mjs` runs `helm lint`, `helm template` over the `ci/` fixtures, assertions on the rendered
objects (security contexts, digests, secret key sets, HPA and PDB presence, CronJob schedules, hook annotations,
routes), the golden manifests in `ci/golden/`, fixtures that must fail to render, and the chart mutations in
`scripts/helm-mutations.json` that the assertions must catch. It prints `SKIP` without `helm`. `--update` rewrites the
goldens after a reviewed change. `ci/generated-*.values.yaml` are also the golden output of the values generator
(`packages/platforms/kubernetes/src/values.test.ts`), so the two cannot drift.

## Local-cluster lane

`pnpm test:k8s-emulated` installs this chart with the subcharts into a run-named namespace of a local cluster and
runs the real SDK end to end (see `.agents-docs/QUALITY_GATE.md`). It needs `ERRTRAQ_K8S_CONTEXT` and
`ERRTRAQ_K8S_IMAGE_LOAD`; the current kubectl context is never used.
