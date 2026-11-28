locals {
  # R2 bucket names are 3-63 lowercase letters, digits and hyphens, unique within the account.
  bucket_name = "${var.name}-archive"
}
# The warehouse bucket of the native archive (the Iceberg table's data files, manifests and metadata).
# No lifecycle rules: nothing here may expire on its own, the archive's own housekeeping and the
# catalog's maintenance delete what is garbage. R2 aborts incomplete multipart uploads after 7 days.
# prevent_destroy must be a literal, so production and disposable are separate resources and exactly
# one of each exists. Switching protection mode therefore replaces the bucket and the catalog:
# change it only on an empty bucket.
resource "cloudflare_r2_bucket" "production" {
  count        = var.protection == "production" ? 1 : 0
  account_id   = var.account_id
  name         = local.bucket_name
  location     = var.location
  jurisdiction = "default"
  lifecycle {
    prevent_destroy = true
  }
}
resource "cloudflare_r2_bucket" "disposable" {
  count        = var.protection == "disposable" ? 1 : 0
  account_id   = var.account_id
  name         = local.bucket_name
  location     = var.location
  jurisdiction = "default"
}
locals {
  bucket_resource = var.protection == "production" ? cloudflare_r2_bucket.production[0] : cloudflare_r2_bucket.disposable[0]
}
# Enables the R2 Data Catalog (Basin Catalog) on the bucket. The resource has an optional
# `credential.token` for the catalog's own maintenance; it is deliberately not used here, because it
# would put an API token into Terraform state. Maintenance (compaction, snapshot expiration) stays
# at the service defaults, which the provider reports read-only (`maintenance_config` is computed).
resource "cloudflare_r2_data_catalog" "production" {
  count       = var.protection == "production" ? 1 : 0
  account_id  = var.account_id
  bucket_name = local.bucket_resource.name
  lifecycle {
    prevent_destroy = true
  }
}
resource "cloudflare_r2_data_catalog" "disposable" {
  count       = var.protection == "disposable" ? 1 : 0
  account_id  = var.account_id
  bucket_name = local.bucket_resource.name
}
locals {
  catalog_resource = var.protection == "production" ? cloudflare_r2_data_catalog.production[0] : cloudflare_r2_data_catalog.disposable[0]
  # Cloudflare documents neither the catalog URI nor the warehouse name (only placeholders), and the
  # provider does not export them. These are the forms the owner-run probe (M6k0) is told to
  # confirm; catalog_uri and warehouse override them without touching the module.
  default_catalog_uri = "https://catalog.cloudflarestorage.com/${var.account_id}/${local.catalog_resource.bucket_name}"
  default_warehouse   = "${var.account_id}_${local.catalog_resource.bucket_name}"
}
