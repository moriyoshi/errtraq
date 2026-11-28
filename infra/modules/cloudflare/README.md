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
