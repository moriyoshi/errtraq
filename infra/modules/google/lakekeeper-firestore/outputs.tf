output "service_url" {
  value       = google_cloud_run_v2_service.catalog.uri
  description = "errtraq-type=string; errtraq-keys=; Cloud Run URL of the catalog, the audience of the Google ID token"
}
output "catalog_uri" {
  value       = "${google_cloud_run_v2_service.catalog.uri}/catalog"
  description = "errtraq-type=string; errtraq-keys=; Iceberg REST catalog base URI"
}
output "warehouse" {
  value       = var.warehouse_name
  description = "errtraq-type=string; errtraq-keys=; Lakekeeper warehouse name, created by the archive engine at first use"
}
output "bucket_name" {
  value       = google_storage_bucket.warehouse.name
  description = "errtraq-type=string; errtraq-keys=; Warehouse bucket (gs:// locations of the tables)"
}
output "key_prefix" {
  value       = var.key_prefix
  description = "errtraq-type=string; errtraq-keys=; Object key prefix of the warehouse in the bucket"
}
output "namespace" {
  value       = var.namespace
  description = "errtraq-type=string; errtraq-keys=; Iceberg namespace that holds the events table"
}
output "database_id" {
  value       = google_firestore_database.catalog.name
  description = "errtraq-type=string; errtraq-keys=; Firestore database of the catalog"
}
output "service_account_email" {
  value       = google_service_account.catalog.email
  description = "errtraq-type=string; errtraq-keys=; Identity of the catalog service"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary,invoke.primary; JSON binding documents ({ role, resource } lists): bucket capabilities on the warehouse bucket, and run.invoker on the catalog service"
}
