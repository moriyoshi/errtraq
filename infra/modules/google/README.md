# Google module contracts

These modules are declarative infrastructure for the `google` provider family (`hashicorp/google`,
never `google-beta`). The provider floor is 8.0.0 (`>= 8.0.0, < 9.0`): the 8.0 upgrade guide removes
or changes none of the resources used here. `pnpm infra:validate` validates and tests every module and
both example roots at 8.0.0 and at a recent 8.x release. Project and region are always explicit inputs;
no module defaults either (GCP_PLAN D7, D8). The required APIs (Cloud Run, Pub/Sub, Cloud Scheduler,
Firestore, Secret Manager, Cloud SQL Admin, IAM, and Memorystore and Network Connectivity for the Memorystore KV) are enabled by the operator.

## Binding documents

GCP IAM binds a member to a role on a resource, so the `policies` outputs are JSON lists of
`{ role, resource, condition?, iam_database_user? }` instead of policy documents. `cloud-run-app` binds
each entry to the service account of the function that holds the grant. The `resource` form selects the
Terraform resource, and an unknown form fails the plan:

| `resource` | Applied with |
|---|---|
| `projects/<project>` | `google_project_iam_member` (conditions allowed) |
| `projects/_/buckets/<bucket>` | `google_storage_bucket_iam_member` |
| `projects/<project>/topics/<topic>` | `google_pubsub_topic_iam_member` |
| `projects/<project>/locations/<region>/services/<service>` | `google_cloud_run_v2_service_iam_member` (the catalog's `roles/run.invoker`; no wildcard names) |

Documents are built only from configured attributes (names and ids), so they are known at plan time:
`cloud-run-app` derives `for_each` keys from them, and the generated-root test plans with every
resource still computed. Custom roles are referenced by `projects/<project>/roles/<id>`, which also orders
each grant after its role.

## Modules

* `gcs`: private bucket named `<stack>-<project>-blob` (uniform access, public access prevention
  enforced, no versioning, no soft delete), lifecycle rules that mirror the S3 module, and custom roles
  `read` (`storage.objects.get`), `list` (`storage.objects.list`), `write` (`create` and `delete`, since an
  overwrite deletes) and `delete`, bound on the bucket. No staging prefix. The `primary` documents are
  the whole bucket; the `subject-index` (`subject-index/`, `erasure/`), `cron` (`cron/`, the
  `bundle-cleanup` cursor) and `archive-overflow` (`archive-overflow/`, the archive worker's batch manifests)
  documents carry an object-name prefix condition.
* `lakekeeper-firestore`: the GCP archive tier's Iceberg REST catalog (M7g2): the owner's lakekeeper-firestore image as a private Cloud Run
  service (`run.invoker` only) with a Firestore database of its own (the catalog's composite indexes, exemptions and TTL policy), the
  warehouse bucket `<stack>-<project>-archive` and custom roles `read`, `write` and `delete` on it. `read` also carries
  `roles/run.invoker` on the service (every read goes through the catalog), and an `invoke` document grants it alone. The archive
  stack is `stacks/gcp-firestore-archive.ts`. See its README.
* `pubsub`: topics `<stack>-<physical>` and, with a dead-letter queue, `<stack>-<physical>-dlq` plus a
  retaining pull subscription of the same name (14 days, never expires). The push subscription name
  `projects/<project>/subscriptions/<stack>-<physical>` is only reserved here; `cloud-run-app` creates it.
  `produce` binds `roles/pubsub.publisher` on the topic; `consume` is empty because push uses `run.invoker`. Each dead-letter
  subscription (the `notifications` one included) has a Cloud Monitoring alert policy `<stack>-<physical>-dlq-messages` on
  `num_undelivered_messages > 0` (`dlq_alert_enabled`, default on; it needs `monitoring.googleapis.com` and
  `roles/monitoring.alertPolicyEditor` for the applying identity) that notifies `alert_notification_channels` (existing channels,
  none by default, in which case it opens an incident in the console). `errtraq queue replay-dlq` pulls the subscription.
* `firestore`: one native Standard database per purpose (`<stack>-store`, `<stack>-kv`), with composite
  indexes, field exemptions and TTL policies from the adapters. The location is required and immutable.
  Custom roles `read`, `write` and `delete` (`datastore.databases.get` for transactions) are bound at the project
  with the condition `resource.name == "projects/<project>/databases/<id>"`, so the store role cannot reach
  the KV database and the reverse. `metadata-delete` is the `delete` role. Creating many indexes at once can hit
  Firestore's concurrent index limit; apply with `-parallelism=1` if it does.
* `cloudsql-iam-access`: existing instance only. `roles/cloudsql.instanceUser` (and `roles/cloudsql.client`
  for the unix socket), conditioned on the instance. The login grant carries `iam_database_user`, so
  `cloud-run-app` creates one `CLOUD_IAM_SERVICE_ACCOUNT` user per function service account (named without
  `.gserviceaccount.com`; `engine = "mysql"` marks the request so MySQL users are named by the email truncated at the `@`, and
  the MySQL socket and grant settings are recognised). SQL privileges for those users are the bootstrap role's job, not Terraform's.
* `memorystore`: Memorystore for Valkey (KV slice 4) on the operator's network: a service connection policy (`gcp-memorystore`, omitted with `create_connection_policy = false`) and a cluster-mode instance with `IAM_AUTH`, `SERVER_AUTHENTICATION` and one automatically created private endpoint (no public one). Outputs the discovery `endpoint_address` and `port`, the server CA (`ca_pem`), the instance name and id, and `policies`: one instance-conditioned `roles/memorystore.dbConnectionUser` grant for read, write and delete. `memorystore-iam-access` is the policy-only twin for an existing instance. With `create_network = true` it calls `private-network` (KV slice 5) and outputs the `network` and `subnetwork` the platform reads; otherwise it uses the operator's. See each module's README.
* `private-network`: a custom-mode VPC network and one subnetwork (`subnet_cidr`, default `10.43.0.0/24`) with Private Google Access, for Direct VPC egress and the Memorystore endpoints. No firewall rule. A Cloud Router and one Cloud NAT exist only with `nat = true` (off by default: billed by the hour plus per GB, and without it a service with `all-traffic` egress has no internet access). Outputs `network`, `subnetwork` (full paths, known at plan time) and `internet_egress`.
* `cloud-run-app`: a service account and a `google_cloud_run_v2_service` per function (a per-function `vpc` flag, default true, keeps a service out of the network when `vpc_network` is set; the Cloud SQL
  socket volume only where bindings name an instance), `custom_audiences` set to the OIDC audience,
  `invoker_iam_disabled` on HTTP ingest and API only (no `allUsers` binding: organization policies that
  restrict IAM members to a domain reject it), the push and scheduler service accounts (created from their
  ids) as invoker only on the services they trigger, push subscriptions (OIDC, ack deadline, retry policy,
  dead-letter policy, ordering) under the reserved names, the Pub/Sub service agent grants dead-lettering needs,
  Cloud Scheduler jobs, secret accessor per declared secret, and a custom role limited by name for the bootstrap
  secret. Outputs `ingest_url`, `api_url`, `bootstrap_url` (empty when the role is absent).
  The service agent address derives from the project number because `google_project_service_identity` is
  beta-only; the agent exists once the Pub/Sub API is enabled.
  Projects whose Pub/Sub service agent predates April 2021 may need `roles/iam.serviceAccountTokenCreator`
  granted manually to that agent on the push service account.
* `kms-signing-key`: the token issuer signing key (TI-a): a key ring and one `EC_SIGN_P256_SHA256` key (non-exportable, `ASYMMETRIC_SIGN`), outputs `key_version` (version 1), `public_key` (PEM) and a `policies.sign` binding of `roles/cloudkms.signerVerifier` on the one key. Not referenced by any generated root yet (TODO(TI-c); `cloud-run-app` gains the cryptoKeys resource form then). Destroying it only schedules destruction after `destroy_scheduled_duration`.
* `artifact-registry`: optional and operator-owned (GCP_PLAN D12), not referenced by any generated root.

Output shapes are pinned in `output-shapes.json` and compared by `pnpm infra:validate`.
