output "bucket_name" {
  value       = local.bucket_resource.name
  description = "errtraq-type=string; errtraq-keys=; R2 bucket name used by the Worker binding"
}
