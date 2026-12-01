output "target_group_arn" {
  value       = aws_lb_target_group.api.arn
  description = "errtraq-type=string; errtraq-keys=; Lambda target group of the API; forward to it from your own listener rule when no auth is given"
}
output "load_balancer_arn" {
  value       = data.aws_lb_listener.this.load_balancer_arn
  description = "errtraq-type=string; errtraq-keys=; ARN of the listener's load balancer, the signer of the x-amzn-oidc-data assertion"
}
output "api_url" {
  value       = "https://${var.host}"
  description = "errtraq-type=string; errtraq-keys=; Public origin of the API and the web UI behind the load balancer"
}
