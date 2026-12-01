mock_provider "aws" {
  mock_data "aws_lb_listener" {
    defaults = {
      protocol          = "HTTPS"
      load_balancer_arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/50dc6c495c0c9188"
    }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/example-api/6d0ecf831eec9f09" }
  }
}
variables {
  name          = "example"
  tags          = { app = "errtraq" }
  listener_arn  = "arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/example/50dc6c495c0c9188/f2f7dc8efc522ab2"
  host          = "errtraq.example.com"
  priority      = 100
  function_name = "example-api"
  function_arn  = "arn:aws:lambda:us-east-1:123456789012:function:example-api"
}
run "cognito_rule_signs_in_before_it_forwards" {
  command = apply
  variables {
    auth = { cognito = { user_pool_arn = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Example", client_id = "exampleclientid", domain = "auth.example.com" } }
  }
  assert {
    condition     = aws_lb_target_group.api.target_type == "lambda" && aws_lb_target_group.api.lambda_multi_value_headers_enabled == true && aws_lb_target_group.api.name == "example-api"
    error_message = "The target group must be a Lambda target group with multi-value headers on."
  }
  assert {
    condition     = aws_lambda_permission.alb.principal == "elasticloadbalancing.amazonaws.com" && aws_lambda_permission.alb.action == "lambda:InvokeFunction" && aws_lambda_permission.alb.source_arn == aws_lb_target_group.api.arn && aws_lambda_permission.alb.function_name == "example-api" && aws_lambda_permission.alb.source_account == null
    error_message = "Only the load balancer service may invoke the function, and only on behalf of this target group."
  }
  assert {
    condition     = aws_lb_target_group_attachment.api.target_group_arn == aws_lb_target_group.api.arn && aws_lb_target_group_attachment.api.target_id == "arn:aws:lambda:us-east-1:123456789012:function:example-api"
    error_message = "The function must be the only target of the group."
  }
  assert {
    condition     = length(aws_lb_listener_rule.api) == 1 && aws_lb_listener_rule.api[0].listener_arn == var.listener_arn && aws_lb_listener_rule.api[0].priority == 100 && length(aws_lb_listener_rule.api[0].condition) == 1 && one(aws_lb_listener_rule.api[0].condition).host_header[0].values == toset(["errtraq.example.com"]) && length(one(aws_lb_listener_rule.api[0].condition).path_pattern) == 0
    error_message = "One rule on the listener matches the host."
  }
  assert {
    condition = (
      length(aws_lb_listener_rule.api[0].action) == 2 &&
      [for a in aws_lb_listener_rule.api[0].action : a.type if a.order == 1] == ["authenticate-cognito"] &&
      [for a in aws_lb_listener_rule.api[0].action : a.type if a.order == 2] == ["forward"] &&
      [for a in aws_lb_listener_rule.api[0].action : a.target_group_arn if a.type == "forward"] == [aws_lb_target_group.api.arn]
    )
    error_message = "Sign-in must be the first action and the forward the last."
  }
  assert {
    condition = (
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].on_unauthenticated_request == "authenticate" &&
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].user_pool_client_id == "exampleclientid" &&
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].user_pool_domain == "auth.example.com" &&
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].session_cookie_name == "errtraq-example"
    )
    error_message = "Unauthenticated requests must be sent to sign in, with a cookie name of this stack."
  }
  assert {
    condition     = output.target_group_arn == aws_lb_target_group.api.arn && output.load_balancer_arn == "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/50dc6c495c0c9188" && output.api_url == "https://errtraq.example.com"
    error_message = "The outputs must carry the target group, the listener's load balancer and the public origin."
  }
}
run "oidc_rule_carries_the_secret_in_the_action" {
  command = apply
  variables {
    auth = { oidc = {
      issuer                 = "https://idp.example.com"
      authorization_endpoint = "https://idp.example.com/authorize"
      token_endpoint         = "https://idp.example.com/token"
      user_info_endpoint     = "https://idp.example.com/userinfo"
      client_id              = "exampleclientid"
    } }
    oidc_client_secret = "example-secret"
  }
  assert {
    condition = (
      [for a in aws_lb_listener_rule.api[0].action : a.type if a.order == 1] == ["authenticate-oidc"] &&
      [for a in aws_lb_listener_rule.api[0].action : a.type if a.order == 2] == ["forward"] &&
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].on_unauthenticated_request == "authenticate" &&
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].scope == "openid" &&
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].session_cookie_name == "errtraq-example" &&
      one([for a in aws_lb_listener_rule.api[0].action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].user_info_endpoint == "https://idp.example.com/userinfo"
    )
    error_message = "The OIDC rule must sign in first with the issuer's endpoints, then forward."
  }
}
run "without_auth_no_rule_is_created" {
  command = apply
  assert {
    condition     = length(aws_lb_listener_rule.api) == 0 && aws_lb_target_group.api.target_type == "lambda" && aws_lb_target_group_attachment.api.target_id == var.function_arn
    error_message = "Without auth only the target group, the permission and the attachment exist."
  }
  assert {
    condition     = output.target_group_arn == aws_lb_target_group.api.arn
    error_message = "The target group must be exported for the operator's own rule."
  }
}
run "plain_http_listener_is_refused" {
  command = plan
  override_data {
    target = data.aws_lb_listener.this
    values = { protocol = "HTTP", load_balancer_arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/50dc6c495c0c9188" }
  }
  expect_failures = [aws_lb_target_group.api]
}
run "one_sign_in_method_only" {
  command = plan
  variables {
    auth = {
      cognito = { user_pool_arn = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Example", client_id = "c", domain = "auth.example.com" }
      oidc = {
        issuer                 = "https://idp.example.com"
        authorization_endpoint = "https://idp.example.com/authorize"
        token_endpoint         = "https://idp.example.com/token"
        user_info_endpoint     = "https://idp.example.com/userinfo"
        client_id              = "c"
      }
    }
    oidc_client_secret = "example-secret"
  }
  expect_failures = [var.auth]
}
run "oidc_requires_the_secret_and_cognito_refuses_one" {
  command = plan
  variables {
    auth               = { cognito = { user_pool_arn = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Example", client_id = "c", domain = "auth.example.com" } }
    oidc_client_secret = "unexpected"
  }
  expect_failures = [var.oidc_client_secret]
}
run "priority_is_bounded" {
  command = plan
  variables {
    priority = 50001
  }
  expect_failures = [var.priority]
}
run "host_must_be_a_plain_lowercase_name" {
  command = plan
  variables {
    host = "*.example.com"
  }
  expect_failures = [var.host]
}
run "listener_must_be_an_alb_listener" {
  command = plan
  variables {
    listener_arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/net/example/50dc6c495c0c9188/f2f7dc8efc522ab2"
  }
  expect_failures = [var.listener_arn]
}
