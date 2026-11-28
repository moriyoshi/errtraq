output "database_id" {
  value       = var.protection == "production" ? cloudflare_d1_database.production[0].id : cloudflare_d1_database.disposable[0].id
  description = "errtraq-type=string; errtraq-keys=; D1 database identifier (UUID) used by the Worker binding"
}
output "database_name" {
  value       = local.database_name
  description = "errtraq-type=string; errtraq-keys=; D1 database name"
}
