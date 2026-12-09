output "ingest_url" {
  value       = local.role_urls.ingest
  description = "errtraq-type=string; errtraq-keys=; Ingest function URL or an empty string when unexposed"
}
output "api_url" {
  value       = local.role_urls.api
  description = "errtraq-type=string; errtraq-keys=; API function URL or an empty string when unexposed"
}
output "issuer_url" {
  value       = local.role_urls.issuer
  description = "errtraq-type=string; errtraq-keys=; Token issuer function URL or an empty string when the issuer role is not deployed"
}
output "release_url" {
  value       = local.role_urls.release
  description = "errtraq-type=string; errtraq-keys=; Release role function URL (sentry-cli's SENTRY_URL) or an empty string when the release role is not deployed"
}
output "bootstrap_function_name" {
  value       = length(local.bootstrap_functions) > 0 ? aws_lambda_function.function[keys(local.bootstrap_functions)[0]].function_name : ""
  description = "errtraq-type=string; errtraq-keys=; Bootstrap function name for lambda:InvokeFunction, or an empty string when the role is not deployed"
}
output "bootstrap_function_arn" {
  value       = length(local.bootstrap_functions) > 0 ? aws_lambda_function.function[keys(local.bootstrap_functions)[0]].arn : ""
  description = "errtraq-type=string; errtraq-keys=; Bootstrap function ARN, or an empty string when the role is not deployed"
}
output "image_repository_url" {
  value       = length(aws_ecr_repository.image) > 0 ? aws_ecr_repository.image[0].repository_url : ""
  description = "errtraq-type=string; errtraq-keys=; ECR repository URL for the container-image functions, or an empty string when none exist"
}
output "ui_domain_name" {
  value       = length(module.static_site) > 0 ? module.static_site[0].domain_name : (var.ui == null ? "" : (var.alb == null ? local.role_urls.api : module.alb_target[0].api_url))
  description = "errtraq-type=string; errtraq-keys=; CloudFront domain name in CDN mode, the load balancer origin with alb, API function URL in Lambda-hosted mode, or an empty string without ui"
}
output "ui_distribution_id" {
  value       = length(module.static_site) > 0 ? module.static_site[0].distribution_id : ""
  description = "errtraq-type=string; errtraq-keys=; CloudFront distribution ID of the web UI, or an empty string without ui"
}
output "ui_bucket_name" {
  value       = length(module.static_site) > 0 ? module.static_site[0].bucket_name : ""
  description = "errtraq-type=string; errtraq-keys=; S3 bucket that holds the web UI assets, or an empty string without ui"
}
output "alb_target_group_arn" {
  value       = length(module.alb_target) > 0 ? module.alb_target[0].target_group_arn : ""
  description = "errtraq-type=string; errtraq-keys=; Lambda target group of the API behind the load balancer (forward to it from your own listener rule when alb has no auth), or an empty string without alb"
}
output "alb_load_balancer_arn" {
  value       = length(module.alb_target) > 0 ? module.alb_target[0].load_balancer_arn : ""
  description = "errtraq-type=string; errtraq-keys=; ARN of the listener's load balancer (the signer of the x-amzn-oidc-data assertion), or an empty string without alb"
}
output "alb_api_url" {
  value       = length(module.alb_target) > 0 ? module.alb_target[0].api_url : ""
  description = "errtraq-type=string; errtraq-keys=; https origin of the API and the web UI behind the load balancer, or an empty string without alb"
}
