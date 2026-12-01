# lakekeeper-firestore

The Iceberg REST catalog of the GCP archive tier (M7g2, decision D9): the owner's
[lakekeeper-firestore](https://github.com/moriyoshi/lakekeeper-firestore) (Lakekeeper with a Firestore catalog store) as a
private Cloud Run service, with its own Firestore database and the GCS warehouse bucket. Facts that no real project has confirmed for
this module yet are marked `(verify)`; the catalog itself was checked on a sandbox project on 2026-11-25 with the owner's own
Terraform stack (`deploy/terraform`), which this module follows.

## Resources

| Resource | Notes |
| --- | --- |
| `google_firestore_database.catalog` | Native, Standard, `<name>-catalog` (or `database_id`): a database of its own, so the catalog's indexes, exemptions and TTL policy never mix with the store's. Delete-protected and abandoned on destroy in production. |
| `google_firestore_index.catalog`, `google_firestore_field.catalog` | The 34 composite indexes, 16 single-field exemptions and the TTL policy on `idempotency_records.expire_at` of `indexes.json`, a copy of the catalog repository's `firestore.indexes.json` for the image the README of the release names (no collection prefix). A different image needs `indexes_json` (`lakekeeper-firestore search indexes`). Indexes build in the background, so the first apply takes about half an hour (`timeouts.create = 60m`); the service waits for them. |
| `google_storage_bucket.warehouse` | `<name>-<project>-archive`: uniform access, public access prevention enforced, no versioning and no soft delete (an erasure must remove the only copy, as in the `gcs` module), `force_destroy` only when disposable. |
| `google_project_iam_custom_role.capability` | `read` (`get`, `list`), `write` (`create`, `delete`: an overwrite deletes) and `delete` on the warehouse bucket, for the archive and api roles (the native archive engine reaches the data with the role's own identity, no vended credentials). |
| `google_service_account.catalog` and its grants | `roles/datastore.user` limited to the catalog database by an IAM condition (verify: the condition on `datastore.user`), and `roles/storage.objectUser` on the warehouse bucket. |
| `google_cloud_run_v2_service.catalog` | The pinned image, port 8181, 1 CPU, 1 GiB, CPU always allocated and `min_instances = 1` (the catalog runs task queues and a cache change log between requests), `/health` startup probe, `LAKEKEEPER__BASE_URI` unset. `ingress` is `all` by default (gated by `run.invoker`, which the owner verified: 403 without a token) or `internal`, which needs Direct VPC egress on the callers. |
| `google_cloud_run_v2_service_iam_member.invoker` | `roles/run.invoker` for `invokers` (named users, groups and service accounts only). |

The catalog runs Lakekeeper's allow-all authorizer: anyone who reaches the server administers every warehouse, so Cloud Run IAM is
the only gate. The module never grants `allUsers` and refuses it in `invokers`. The archive and api service accounts get
`roles/run.invoker` through the `read` policy document (the capability both roles hold: every read goes through the catalog, so
`read` is the bucket's read role plus the invoker), which `cloud-run-app` binds with the
`projects/<project>/locations/<region>/services/<service>` resource form, applied with
`google_cloud_run_v2_service_iam_member`. The `invoke` document grants the same role alone, for any other caller.

## Inputs

`name`, `project_id`, `location` (required, never defaulted), `image` (required, pinned: a sha256 digest or a tag other than
`latest`; build it with the catalog repository's `deploy/cloudbuild.yaml` into the stack's Artifact Registry repository, the
module builds nothing), `labels`, `protection` (`production` default, or `disposable`), `warehouse_name` (`errtraq`), `key_prefix`
(`warehouse`), `namespace` (`errtraq`), `ingress` (`all`), `invokers`, `min_instances` (1), `max_instances` (3), `database_id`,
`indexes_json`.

## Outputs

`service_url` (the audience of the Google ID token), `catalog_uri` (`<service_url>/catalog`), `warehouse`, `bucket_name`,
`key_prefix`, `namespace`, `database_id`, `service_account_email`, and `policies` keyed by capability: `read`, `write` and
`delete` (each `primary`: the bucket binding documents; `read` adds `roles/run.invoker` on the service) and `invoke` (`primary`: `roles/run.invoker` on the service alone).

## What the module does not do

* It creates no warehouse and no table. The archive engine bootstraps the catalog and creates the warehouse and the `events` table
  at first use (`ensureWarehouse`, idempotent), the way it creates the table on S3 Tables. An operator who wants to do it by hand, with a Google ID token
  for the service URL (`gcloud auth print-identity-token --audiences=$URL`, or an impersonated service account):

  ```sh
  curl -sS --fail-with-body -X POST "$URL/management/v1/bootstrap" -H "Authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' -d '{"accept-terms-of-use": true}'
  curl -sS --fail-with-body -X POST "$URL/management/v1/warehouse" -H "Authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' -d '{
      "warehouse-name": "errtraq",
      "storage-profile": {"type": "gcs", "bucket": "<bucket_name>", "key-prefix": "warehouse", "sts-enabled": false},
      "storage-credential": {"type": "gcs", "credential-type": "gcp-system-identity"}}'
  ```

  `"sts-enabled": false` makes clients read and write the bucket with their own credentials, which the archive and api roles
  hold through the capability roles above. The owner's run checked vended tokens (`true`); `false` is documented but unchecked
  there (verify).
* It builds no image and creates no Artifact Registry repository (the `artifact-registry` module does).
* It sets no `LAKEKEEPER__FIRESTORE__COLLECTION_PREFIX`: the catalog has a database of its own.

## Checks to run against a real project (verify)

* The IAM condition on `roles/datastore.user` (`resource.name == "projects/<p>/databases/<db>"`) is accepted by Firestore.
* Cold start with the 34 indexes `READY`: no `FAILED_PRECONDITION` on the first listing.
* `write` without more than `create` and `delete`, and `read` with `list` only for orphan sweeps, are enough for the native engine.
* The warehouse is created with `sts-enabled: false` and the archive role's own bucket grants carry every read and write.
* An identity without `run.invoker` gets 403 from Cloud Run, and one with it reaches `/catalog/v1/config`.
