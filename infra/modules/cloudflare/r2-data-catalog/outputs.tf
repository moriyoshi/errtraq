output "bucket_name" {
  value       = local.catalog_resource.bucket_name
  description = "errtraq-type=string; errtraq-keys=; warehouse R2 bucket name used by the archive Worker's R2 binding"
}
output "catalog_uri" {
  value       = coalesce(var.catalog_uri, local.default_catalog_uri)
  description = "errtraq-type=string; errtraq-keys=; Iceberg REST base URI of the R2 Data Catalog (the default form is unverified until the M6k0 probe)"
}
output "warehouse" {
  value       = coalesce(var.warehouse, local.default_warehouse)
  description = "errtraq-type=string; errtraq-keys=; warehouse name sent to the catalog (the default form is unverified until the M6k0 probe)"
}
