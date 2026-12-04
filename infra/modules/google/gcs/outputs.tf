output "bucket_name" {
  value       = google_storage_bucket.this.name
  description = "errtraq-type=string; errtraq-keys=; Private GCS bucket name"
}
output "bucket_id" {
  value       = google_storage_bucket.this.id
  description = "errtraq-type=string; errtraq-keys=; Private GCS bucket resource id"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,read.subject-index,read.cron,write.primary,write.subject-index,write.cron,delete.primary,delete.subject-index,delete.cron,list.primary,list.subject-index,list.cron; JSON binding documents ({ role, resource, condition? } lists) keyed by capability and resource purpose"
}
