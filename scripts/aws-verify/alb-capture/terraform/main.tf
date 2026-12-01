provider "aws" {
  region = var.region
  default_tags {
    tags = { app = "errtraq-alb-capture", temporary = "true" }
  }
}
locals {
  function_name = "${var.name}-capture"
  # At most 32 characters, no leading or trailing hyphen.
  target_group_name   = trimsuffix(substr("${var.name}-capture", 0, 32), "-")
  session_cookie_name = "errtraq-${var.name}"
}
data "archive_file" "function" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda"
  output_path = "${path.module}/capture.zip"
  excludes    = []
}
# One day of logs: the function logs the class of a failure only, never an event.
resource "aws_cloudwatch_log_group" "capture" {
  name              = "/aws/lambda/${local.function_name}"
  retention_in_days = 1
}
resource "aws_iam_role" "capture" {
  name = local.function_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}
# Log writing to this function's own group, and nothing else.
resource "aws_iam_role_policy" "logs" {
  name = "logs"
  role = aws_iam_role.capture.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.capture.arn}:*"
    }]
  })
}
resource "aws_lambda_function" "capture" {
  function_name                  = local.function_name
  role                           = aws_iam_role.capture.arn
  runtime                        = "nodejs22.x"
  handler                        = "index.handler"
  filename                       = data.archive_file.function.output_path
  source_code_hash               = data.archive_file.function.output_base64sha256
  timeout                        = 10
  memory_size                    = 256
  reserved_concurrent_executions = var.reserved_concurrent_executions
  environment {
    variables = {
      EXPECTED_SIGNER = var.expected_signer
    }
  }
  depends_on = [aws_cloudwatch_log_group.capture, aws_iam_role_policy.logs]
}
# The same target group settings as errtraq's: multi-value headers on, so the event has the shape the API sees.
resource "aws_lb_target_group" "capture" {
  name                               = local.target_group_name
  target_type                        = "lambda"
  lambda_multi_value_headers_enabled = true
}
resource "aws_lambda_permission" "alb" {
  statement_id  = "AllowInvokeFromCaptureTargetGroup"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.capture.function_name
  principal     = "elasticloadbalancing.amazonaws.com"
  source_arn    = aws_lb_target_group.capture.arn
}
resource "aws_lb_target_group_attachment" "capture" {
  target_group_arn = aws_lb_target_group.capture.arn
  target_id        = aws_lambda_function.capture.arn
  depends_on       = [aws_lambda_permission.alb]
}
# The one temporary rule on the owner's listener: the run host plus /__capture/*, with the same sign-in action
# and session cookie as errtraq's rules, evaluated before them.
resource "aws_lb_listener_rule" "capture" {
  listener_arn = var.listener_arn
  priority     = var.priority
  condition {
    host_header {
      values = [var.host]
    }
  }
  condition {
    path_pattern {
      values = ["/__capture/*"]
    }
  }
  action {
    order = 1
    type  = "authenticate-cognito"
    authenticate_cognito {
      user_pool_arn              = var.cognito.user_pool_arn
      user_pool_client_id        = var.cognito.client_id
      user_pool_domain           = var.cognito.domain
      on_unauthenticated_request = "authenticate"
      scope                      = "openid"
      session_cookie_name        = local.session_cookie_name
    }
  }
  action {
    order            = 2
    type             = "forward"
    target_group_arn = aws_lb_target_group.capture.arn
  }
  lifecycle {
    precondition {
      condition     = var.priority < var.errtraq_priority
      error_message = "The capture rule must come before the errtraq rules: priority must be lower than errtraq_priority."
    }
  }
  depends_on = [aws_lb_target_group_attachment.capture]
}
