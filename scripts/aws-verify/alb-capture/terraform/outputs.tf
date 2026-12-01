output "capture_url" {
  value       = "https://${var.host}/__capture/"
  description = "Open this after signing in at the load balancer; the response is the redacted event."
}
output "function_name" {
  value = aws_lambda_function.capture.function_name
}
output "target_group_arn" {
  value = aws_lb_target_group.capture.arn
}
