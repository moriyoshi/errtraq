# Exposes the API function through an existing Application Load Balancer listener. The load balancer,
# its listener, the certificate and the DNS record belong to the operator; this module adds a Lambda
# target group, the permission for the load balancer to invoke the function and, with `auth`, one
# listener rule that signs the user in before it forwards. Without `auth` no rule is created and the
# operator's own rule forwards to the target group output.
data "aws_lb_listener" "this" {
  arn = var.listener_arn
}
locals {
  # The target group name is at most 32 characters and may not begin or end with a hyphen.
  target_group_name = trimsuffix(substr("${var.name}-api", 0, 32), "-")
  # Distinct per stack so two stacks on one load balancer do not share (and overwrite) a session.
  session_cookie_name = "errtraq-${var.name}"
}
resource "aws_lb_target_group" "api" {
  name        = local.target_group_name
  target_type = "lambda"
  # Repeated headers and cookies arrive as arrays instead of the last value winning.
  lambda_multi_value_headers_enabled = true
  tags                               = var.tags
  lifecycle {
    precondition {
      condition     = data.aws_lb_listener.this.protocol == "HTTPS"
      error_message = "The listener must use HTTPS: authenticate-cognito and authenticate-oidc work on HTTPS listeners only, and the assertion must not travel in the clear."
    }
  }
}
# The load balancer may invoke the function on behalf of this target group only.
resource "aws_lambda_permission" "alb" {
  statement_id  = "AllowInvokeFromAlbTargetGroup"
  action        = "lambda:InvokeFunction"
  function_name = var.function_name
  principal     = "elasticloadbalancing.amazonaws.com"
  source_arn    = aws_lb_target_group.api.arn
}
resource "aws_lb_target_group_attachment" "api" {
  target_group_arn = aws_lb_target_group.api.arn
  target_id        = var.function_arn
  depends_on       = [aws_lambda_permission.alb]
}
resource "aws_lb_listener_rule" "api" {
  count        = var.auth == null ? 0 : 1
  listener_arn = var.listener_arn
  priority     = var.priority
  condition {
    host_header {
      values = [var.host]
    }
  }
  # Sign-in comes first (order 1); the request reaches the function only after it.
  dynamic "action" {
    for_each = var.auth.cognito == null ? [] : [var.auth.cognito]
    content {
      order = 1
      type  = "authenticate-cognito"
      authenticate_cognito {
        user_pool_arn              = action.value.user_pool_arn
        user_pool_client_id        = action.value.client_id
        user_pool_domain           = action.value.domain
        on_unauthenticated_request = "authenticate"
        scope                      = "openid"
        session_cookie_name        = local.session_cookie_name
      }
    }
  }
  dynamic "action" {
    for_each = var.auth.oidc == null ? [] : [var.auth.oidc]
    content {
      order = 1
      type  = "authenticate-oidc"
      authenticate_oidc {
        issuer                     = action.value.issuer
        authorization_endpoint     = action.value.authorization_endpoint
        token_endpoint             = action.value.token_endpoint
        user_info_endpoint         = action.value.user_info_endpoint
        client_id                  = action.value.client_id
        client_secret              = var.oidc_client_secret
        on_unauthenticated_request = "authenticate"
        scope                      = action.value.scope
        session_cookie_name        = local.session_cookie_name
      }
    }
  }
  action {
    order            = 2
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
  tags = var.tags
  # The rule reaches the target group, whose precondition refuses a listener that is not HTTPS.
  depends_on = [aws_lb_target_group_attachment.api]
}
