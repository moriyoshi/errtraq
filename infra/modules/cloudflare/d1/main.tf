locals {
  database_name = "${var.name}-${var.purpose}"
  # Provider 5.29 plans an update of the computed file_size, num_tables and version on every plan
  # while read_replication (optional and computed) is left unset; stating the API's default keeps
  # a second plan empty (verified on a real account, 2026-12-01). The store reads the primary
  # through the binding and opens no D1 session, so replicas would not be used anyway.
  read_replication = { mode = "disabled" }
}
# prevent_destroy must be a literal, so production and disposable are separate resources and
# exactly one exists. Switching protection mode therefore replaces the database: change it only
# on an empty database, or after exporting the data.
resource "cloudflare_d1_database" "production" {
  count                 = var.protection == "production" ? 1 : 0
  account_id            = var.account_id
  name                  = local.database_name
  primary_location_hint = var.primary_location_hint
  jurisdiction          = var.jurisdiction
  read_replication      = local.read_replication
  lifecycle {
    prevent_destroy = true
  }
}
resource "cloudflare_d1_database" "disposable" {
  count                 = var.protection == "disposable" ? 1 : 0
  account_id            = var.account_id
  name                  = local.database_name
  primary_location_hint = var.primary_location_hint
  jurisdiction          = var.jurisdiction
  read_replication      = local.read_replication
}
