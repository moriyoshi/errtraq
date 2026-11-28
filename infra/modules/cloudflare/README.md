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
* `queues`: one queue per physical key named `<stack>-<key>` (underscores become hyphens), plus a
  dead-letter queue `<stack>-<key>-dlq` when `dlq_enabled`. Built from
  [`cloudflare_queue`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/queue)
  (provider 5.29.0 schema: required `account_id` and `queue_name`; optional `jurisdiction` and
  `settings` with `delivery_delay`, `delivery_paused`, `message_retention_period`) and
  [`cloudflare_queue_consumer`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/queue_consumer)
  (required `account_id`, `queue_id`, `type`; optional `script_name`, `dead_letter_queue`, and
  `settings` with `batch_size`, `max_wait_time_ms`, `max_concurrency`, `max_retries`,
  `retry_delay`). The consumer is created only when `consumer_script_name` is set: the Workers
  platform (M6g) supplies the script, so until then the queues exist without consumers.
  `max_retries` counts redeliveries (a message is delivered at most `max_retries + 1` times); once
  exhausted it goes to the dead-letter queue, or is deleted when there is none. Limits are those of
  the [Queues limits](https://developers.cloudflare.com/queues/platform/limits/) page (batch 1-100,
  wait 0-60 s, 0-100 retries, delays up to 24 h) and
  [batching and retries](https://developers.cloudflare.com/queues/configuration/batching-retries/).
  `dlq_retention_sec` sets the retention of dead-letter queues (above one day needs a paid plan).
  Output `queues`: per key `name`, `id` and, with a DLQ, `dlq_name` and `dlq_id`. No `policies`
  output: a Worker either has the queue binding or not, so every capability is whole-binding access.
