# Cloudflare module contracts

These modules are declarative infrastructure for the `cloudflare` provider (`cloudflare/cloudflare`).
The provider is pinned `~> 5.29` (5.x minors can change resource schemas), `pnpm infra:validate`
validates and tests every module at 5.29.0, and the lockfile is not committed (as for the other
families). The operator supplies the API token through `CLOUDFLARE_API_TOKEN`; no module takes a
credential.

## Modules

* `d1`: one D1 database named `<stack>-<purpose>` (`store` or `kv`) built from the
  [`cloudflare_d1_database`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/d1_database)
  resource (provider 5.29.0 schema: required `account_id` and `name`; optional `primary_location_hint`
  of `wnam`, `enam`, `weur`, `eeur`, `apac`, `oc`; optional `jurisdiction` of `eu`, `fedramp`, `us`, which
  makes the location hint ignored; computed `id`; the provider accepts the `D1 Read` and `D1 Write`
  token permissions). Outputs: `database_id` (the UUID a Worker `d1_databases` binding needs) and
  `database_name`. There are no `policies` outputs: a Worker either has the binding or not, so the
  descriptor reports every capability as whole-database access.

  `protection = "production"` (the default) creates the database with `prevent_destroy`; `disposable`
  creates an unprotected one. `prevent_destroy` must be a literal, so these are two resources of
  which exactly one exists, and changing the mode replaces the database: switch only an empty
  database. Placement (`primary_location_hint`, `jurisdiction`) is immutable in practice; choose it
  at creation. The schema is not Terraform's: the bootstrap role's `store.migrate()` creates it.
  Read replication is left to the provider default.
* `hyperdrive`: one Hyperdrive configuration named `<stack>-store` in front of an existing MySQL server, for the
  `mysql` store's `hyperdrive` mode, built from
  [`cloudflare_hyperdrive_config`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/hyperdrive_config)
  (provider 5.29.0 schema: required `account_id`, `name` and `origin` with `scheme`, `database`, `user` and the
  sensitive `password`; optional `host`, `port`, `caching`, `origin_connection_limit`). The origin password is the
  sensitive variable `origin_password` (never a stack-file value; the provider keeps it in state), the scheme is `mysql`,
  and `caching.disabled` is always `true`: Hyperdrive would otherwise serve `SELECT`s from a 60 second cache that writes
  do not invalidate, which breaks compare-and-set. Output `hyperdrive_id` (the identifier a Worker `hyperdrive` binding
  needs). No `policies` output: a Worker either has the binding or not. The `worker-app` module attaches the binding and
  adds the `nodejs_compat` flag to exactly the Workers that have one.
* `queues`: one queue per physical key named `<stack>-<key>` (underscores become hyphens), plus a
  dead-letter queue `<stack>-<key>-dlq` when `dlq_enabled`. Built from
  [`cloudflare_queue`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/queue)
  (provider 5.29.0 schema: required `account_id` and `queue_name`; optional `jurisdiction` and
  `settings` with `delivery_delay`, `delivery_paused`, `message_retention_period`) and
  [`cloudflare_queue_consumer`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/queue_consumer)
  (required `account_id`, `queue_id`, `type`; optional `script_name`, `dead_letter_queue`, and
  `settings` with `batch_size`, `max_wait_time_ms`, `max_concurrency`, `max_retries`,
  `retry_delay`). The consumer is created only when `consumer_script_name` is set. The generated
  stacks leave it unset: the `worker-app` module attaches the consumers beside the script (a consumer needs an
  existing script, and this module cannot take the script name from `worker-app` without a module cycle,
  because the script's producer bindings need the queue names).
  `max_retries` counts redeliveries (a message is delivered at most `max_retries + 1` times); once
  exhausted it goes to the dead-letter queue, or is deleted when there is none. Limits are those of
  the [Queues limits](https://developers.cloudflare.com/queues/platform/limits/) page (batch 1-100,
  wait 0-60 s, 0-100 retries, delays up to 24 h) and
  [batching and retries](https://developers.cloudflare.com/queues/configuration/batching-retries/).
  `dlq_retention_sec` sets the retention of dead-letter queues (above one day needs a paid plan).
  With `dlq_pull` (default on) every dead-letter queue also gets an `http_pull` consumer (batch 100, visibility 120 s, 100 retries,
  no script), the only way to read a Cloudflare queue from outside a Worker: `errtraq queue replay-dlq` pulls through it. It reads
  nothing by itself. A pulled message that is returned uses one attempt and there is no further dead-letter queue, hence the
  maximum 100 retries.
  Output `queues`: per key `name`, `id` and, with a DLQ, `dlq_name` and `dlq_id`. No `policies`
  output: a Worker either has the queue binding or not, so every capability is whole-binding access.
* `r2`: one R2 bucket named `<stack>-blob` and its lifecycle rules, for the `blob-r2-binding` adapter.
  Built from
  [`cloudflare_r2_bucket`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/r2_bucket)
  (provider 5.29.0 schema: required `account_id` and `name`; optional `location` of `apac`, `eeur`,
  `enam`, `weur`, `wnam`, `oc`, honored only the first time a bucket of that name is created and
  best effort; optional `jurisdiction` of `default`, `eu`, `fedramp`, `us`; optional `storage_class`
  of `Standard` or `InfrequentAccess`) and
  [`cloudflare_r2_bucket_lifecycle`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/r2_bucket_lifecycle)
  (required `account_id`, `bucket_name`; optional `jurisdiction`; `rules` with `id`, `enabled`,
  `conditions.prefix` and either `abort_multipart_uploads_transition` or
  `delete_objects_transition`, each with an `Age` condition in seconds). `protection` works as for
  `d1` (two resources, exactly one exists, `prevent_destroy` on the production one).

  Lifecycle keeps the meaning of `infra/modules/aws/s3`: incomplete multipart uploads abort after 7
  days (whole bucket; R2 also auto-aborts after 7 days); `envelopes/` expires after
  `raw_retention_days` (14), `payloads/records/` after `record_claim_retention_days` (30, at least
  15), `artifacts/chunks/` after `artifact_chunk_retention_days` (7), and orphaned overflow
  payloads (`payloads/0` to `payloads/9`, one rule per leading project digit so `payloads/records/`
  is left to its own rule) after `max_event_retention_days + overflow_orphan_margin_days` (37). Live
  artifacts, `archive-overflow/` and `cron/` have no expiry, and R2 has no versioning, so erasure
  deletes bytes directly and lifecycle never stands in for it. Output `bucket_name`. There is no
  `policies` output: a Worker either has the R2 binding or not, so every capability is whole-bucket
  access and the adapter enforces purpose prefixes itself. No public access, custom domain or
  `r2.dev` URL is configured (a bucket is private unless those are enabled).
* `r2-data-catalog`: the warehouse of the native archive (M6k5). One R2 bucket `<stack>-archive` (no lifecycle rules:
  nothing in a table may expire on its own) built from `cloudflare_r2_bucket`, and the R2 Data Catalog on it, built from
  [`cloudflare_r2_data_catalog`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/r2_data_catalog)
  (provider 5.29.0 schema: required `account_id` and `bucket_name`; optional `credential.token`, which this module never sets
  so that no API token enters state; computed `id`, `name`, `status`, `jurisdiction` and `maintenance_config`). `protection`
  works as for `r2` (production and disposable variants of both resources, `prevent_destroy` on production). The provider
  exports neither the catalog URI nor the warehouse name and Cloudflare documents neither, so the outputs `catalog_uri`
  (`https://catalog.cloudflarestorage.com/<account>/<bucket>`) and `warehouse` (`<account>_<bucket>`) are the forms the
  owner-run probe (`.agents-docs/LTM/M6K0_PROBE_RUNBOOK.md`) must confirm; `catalog_uri` and `warehouse` inputs override
  them. Outputs: `bucket_name`, `catalog_uri`, `warehouse`. There is no `policies` output (whole-bucket binding access). The
  catalog's API token is set on the `archive` and `api` Workers as the `ERRTRAQ_ARCHIVE_CATALOG_TOKEN` secret outside
  Terraform. Catalog maintenance (compaction, snapshot expiration) stays at the service defaults, which the provider reports
  read-only; the archive's own housekeeping expires snapshots and sweeps orphans.
* `worker-app`: the Workers platform's compute module. One
  [`cloudflare_workers_script`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_script)
  per physical function, named `<stack>-<function id>`, uploading the ES module `errtraq build` wrote (`content_file`
  with `content_sha256 = filesha256(...)`, `main_module = "index.mjs"`, the stack's `compatibility_date`). Its
  `bindings` are `plain_text` variables, `d1` (database id), `r2_bucket` (bucket name) and `queue` (queue name)
  bindings, named as the adapters name them (`ERRTRAQ_STORE_D1`, `ERRTRAQ_KV_D1`, `ERRTRAQ_BLOB_R2`,
  `ERRTRAQ_QUEUE_<KEY>`). `limits` (`cpu_ms`, `subrequests`) are set only when configured.

  Secrets never pass through Terraform. `secret_names` (a variable of each function, an output of the module)
  lists the `secret_text` bindings the operator sets on each script (the Workers script secrets API or the dashboard);
  `keep_bindings = ["secret_text"]` stops the next apply from removing them. They are the bootstrap Worker's
  `ERRTRAQ_BOOTSTRAP_TOKEN` and, with erasure by subject, the suppression secret and the peppers (the stack's
  `subjectIndex` secret ids are these names).

  Exposure is explicit. Every script has `cloudflare_workers_script_subdomain` with `enabled = false` (previews off)
  unless its exposure is `workers_dev`; a `custom_domain` exposure creates a
  [`cloudflare_workers_custom_domain`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_custom_domain)
  for a zone. A function without either is not reachable at all, which is the default of the bootstrap Worker (it
  serves no ingest or API role and always needs its bearer token). Consumers are
  [`cloudflare_queue_consumer`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/queue_consumer)
  resources (`batch_size`, `max_wait_time_ms`, `max_concurrency`, `max_retries`, `retry_delay`, the dead-letter
  queue) attached to the consuming script; cron triggers are one
  [`cloudflare_workers_cron_trigger`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_cron_trigger)
  per script listing its distinct schedules (the Worker runs every hosted job whose schedule fired). `auth_config`
  (the sign-in settings) is delivered as the JSON variable `ERRTRAQ_AUTH_CONFIG` to the Workers that serve the API
  only. Outputs: `ingest_url`, `api_url`, `bootstrap_url` (a custom domain or `https://<script>.<subdomain>.workers.dev`;
  empty when unrouted), `script_names` and `secret_names`. There is no `policies` output: a Worker either has a
  binding or not, so every capability is whole-resource access. The Worker that hosts the `cron` role alone also gets a queue
  binding `ERRTRAQ_DLQ_<KEY>` to each dead-letter queue (named by `dlq_name`): it reads the queue's `metrics()` on the
  `bundle-cleanup` tick and logs an error when the dead-letter queue is not empty. No other Worker holds one.
