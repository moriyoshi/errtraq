locals {
  config_name = "${var.name}-store"
}
# A connection pooler in front of an existing MySQL server, so Workers can reach it (the `hyperdrive`
# binding hands a Worker a local host, port, user, password and database to connect to).
#
# Query caching is switched off and must stay off: Hyperdrive would otherwise serve SELECTs from a
# cache for 60 seconds by default and writes do not invalidate it, so the store would read stale
# issues, compare-and-set on stale versions and miss its own writes.
#
# Hyperdrive pools in transaction mode: session state (SET, GET_LOCK) does not survive between
# statements, so the store's Hyperdrive runtime sets none and takes no named lock (see
# packages/adapters/store-sql/src/mysql-hyperdrive.ts).
resource "cloudflare_hyperdrive_config" "this" {
  account_id = var.account_id
  name       = local.config_name
  origin = {
    scheme   = "mysql"
    host     = var.origin_host
    port     = var.origin_port
    database = var.origin_database
    user     = var.origin_user
    password = var.origin_password
  }
  caching = {
    disabled = true
  }
  origin_connection_limit = var.origin_connection_limit
}
