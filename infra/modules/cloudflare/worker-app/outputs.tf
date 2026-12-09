output "ingest_url" {
  value       = length(local.ingest_urls) > 0 ? local.ingest_urls[0] : ""
  description = "errtraq-type=string; HTTPS URL of the Worker that serves ingest (a custom domain, or the workers.dev address); empty when no Worker serves it or it has no route"
}
output "api_url" {
  value       = length(local.api_urls) > 0 ? local.api_urls[0] : ""
  description = "errtraq-type=string; HTTPS URL of the Worker that serves the API; empty when no Worker serves it or it has no route"
}
output "issuer_url" {
  value       = length(local.issuer_urls) > 0 ? local.issuer_urls[0] : ""
  description = "errtraq-type=string; HTTPS URL of the token issuer Worker; empty when the role is absent or the operator gave it no route"
}
output "release_url" {
  value       = length(local.release_urls) > 0 ? local.release_urls[0] : ""
  description = "errtraq-type=string; HTTPS URL of the release Worker (sentry-cli's SENTRY_URL); empty when the role is absent or the operator gave it no route"
}
output "bootstrap_url" {
  value       = length(local.bootstrap_urls) > 0 ? local.bootstrap_urls[0] : ""
  description = "errtraq-type=string; HTTPS URL of the bootstrap Worker; empty when the role is absent or the operator gave it no route"
}
output "script_names" {
  value       = local.script_names
  description = "errtraq-type=map(string); errtraq-keys=*; Worker script name by physical function id"
}
output "secret_names" {
  value       = { for id, fn in var.functions : id => sort(fn.secret_names) }
  description = "errtraq-type=map(list(string)); errtraq-keys=*; secret_text bindings the operator must set on each script outside Terraform (keep_bindings keeps them across applies)"
}
