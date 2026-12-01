locals {
  database_name = "${var.name}-${var.purpose}"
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
}
