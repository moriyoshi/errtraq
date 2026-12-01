output "listener_arn" {
  value       = aws_lb_listener.https.arn
  description = "alb.listenerArn of the errtraq stack and listener_arn of the capture root."
}

output "alb_arn" {
  value       = aws_lb.main.arn
  description = "The load balancer ARN (the capture function's expected signer)."
}

output "alb_dns_name" {
  value = aws_lb.main.dns_name
}

output "run_host" {
  value       = local.run_host
  description = "The run host: alb.host of the errtraq stack and host of the capture root. The load balancer's own DNS name unless a Route53 host was given."
}

output "certificate_arn" {
  value = local.certificate_arn
}

output "certificate_mode" {
  value = local.use_dns ? "acm-dns" : "self-signed-imported"
}

output "vpc_id" {
  value = local.vpc_id
}

output "subnet_ids" {
  value = local.lb_subnet_ids
}

output "cognito_user_pool_id" {
  value = aws_cognito_user_pool.main.id
}

output "cognito_user_pool_arn" {
  value = aws_cognito_user_pool.main.arn
}

output "cognito_client_id" {
  value       = aws_cognito_user_pool_client.alb.id
  description = "App client 1, for authenticate-cognito."
}

output "cognito_domain" {
  value       = aws_cognito_user_pool_domain.main.domain
  description = "The hosted-UI domain prefix (what the errtraq alb.auth.cognito.domain and the listener rule take)."
}

output "cognito_domain_host" {
  value = local.cognito_host
}

output "oidc_client_id" {
  value       = aws_cognito_user_pool_client.oidc.id
  description = "App client 2, for the alb-oidc variant."
}

output "oidc_client_secret" {
  value       = aws_cognito_user_pool_client.oidc.client_secret
  sensitive   = true
  description = "App client 2's secret. In state; read it into the shell only (README), never into run.env."
}

output "oidc_issuer" {
  value = "https://cognito-idp.${var.region}.amazonaws.com/${aws_cognito_user_pool.main.id}"
}

output "oidc_authorization_endpoint" {
  value = "https://${local.cognito_host}/oauth2/authorize"
}

output "oidc_token_endpoint" {
  value = "https://${local.cognito_host}/oauth2/token"
}

output "oidc_userinfo_endpoint" {
  value = "https://${local.cognito_host}/oauth2/userInfo"
}

# Non-secret values under the shell variable names of the run plan; the README turns it into run.env.
output "run_env" {
  value = {
    AWS_REGION             = var.region
    ALB_LISTENER_ARN       = aws_lb_listener.https.arn
    ALB_ARN                = aws_lb.main.arn
    ALB_HOST               = local.run_host
    POOL_ARN               = aws_cognito_user_pool.main.arn
    POOL_CLIENT_ID         = aws_cognito_user_pool_client.alb.id
    POOL_DOMAIN            = aws_cognito_user_pool_domain.main.domain
    OIDC_ISSUER            = "https://cognito-idp.${var.region}.amazonaws.com/${aws_cognito_user_pool.main.id}"
    OIDC_AUTH_ENDPOINT     = "https://${local.cognito_host}/oauth2/authorize"
    OIDC_TOKEN_ENDPOINT    = "https://${local.cognito_host}/oauth2/token"
    OIDC_USERINFO_ENDPOINT = "https://${local.cognito_host}/oauth2/userInfo"
    OIDC_CLIENT_ID         = aws_cognito_user_pool_client.oidc.id
  }
  description = "Non-secret run values; see the README for the command that writes run.env."
}
