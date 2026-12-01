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
    condition = (
      length(aws_lb_listener_rule.api) == 2 &&
      alltrue([for r in aws_lb_listener_rule.api : r.listener_arn == var.listener_arn && length(r.condition) >= 1 && alltrue([for c in r.condition : length(c.host_header) == 0 || (length(c.host_header) == 1 && c.host_header[0].values == toset(["errtraq.example.com"]))])]) &&
      aws_lb_listener_rule.api["api_calls"].priority == 100 &&
      aws_lb_listener_rule.api["catch_all"].priority == 101
    )
    error_message = "Two rules cover the host: the API rule at the priority and the catch-all right after it."
  }
  assert {
    condition = (
      length(aws_lb_listener_rule.api["api_calls"].condition) == 2 &&
      length([for c in aws_lb_listener_rule.api["api_calls"].condition : c if length(c.host_header) == 1 && c.host_header[0].values == toset(["errtraq.example.com"])]) == 1 &&
      [for c in aws_lb_listener_rule.api["api_calls"].condition : c.path_pattern[0].values if length(c.path_pattern) == 1] == [toset(["/api/0/*"])] &&
      length(aws_lb_listener_rule.api["catch_all"].condition) == 1 &&
      one(aws_lb_listener_rule.api["catch_all"].condition).host_header[0].values == toset(["errtraq.example.com"]) &&
      length(one(aws_lb_listener_rule.api["catch_all"].condition).path_pattern) == 0
    )
    error_message = "The API rule adds the /api/0/* path to the host; the catch-all matches the host only."
  }
  assert {
    condition = alltrue([
      for r in aws_lb_listener_rule.api : (
        length(r.action) == 2 &&
        [for a in r.action : a.type if a.order == 1] == ["authenticate-cognito"] &&
        [for a in r.action : a.type if a.order == 2] == ["forward"] &&
        [for a in r.action : a.target_group_arn if a.type == "forward"] == [aws_lb_target_group.api.arn]
      )
    ])
    error_message = "In both rules sign-in must be the first action and the forward the last, to the one target group."
  }
  assert {
    condition = (
      one([for a in aws_lb_listener_rule.api["api_calls"].action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].on_unauthenticated_request == "deny" &&
      one([for a in aws_lb_listener_rule.api["catch_all"].action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].on_unauthenticated_request == "authenticate"
    )
    error_message = "An API call without a session must get a 401 (deny); a page navigation must be sent to sign in (authenticate)."
  }
  assert {
    condition = alltrue([
      for r in aws_lb_listener_rule.api : (
        one([for a in r.action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].user_pool_client_id == "exampleclientid" &&
        one([for a in r.action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].user_pool_domain == "auth.example.com" &&
        one([for a in r.action : a if a.type == "authenticate-cognito"]).authenticate_cognito[0].session_cookie_name == "errtraq-example"
      )
    ])
    error_message = "Both rules must share the stack's own session cookie, so a sign-in on a page covers its API calls."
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
    condition = alltrue([
      for r in aws_lb_listener_rule.api : (
        [for a in r.action : a.type if a.order == 1] == ["authenticate-oidc"] &&
        [for a in r.action : a.type if a.order == 2] == ["forward"] &&
        one([for a in r.action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].scope == "openid" &&
        one([for a in r.action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].session_cookie_name == "errtraq-example" &&
        one([for a in r.action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].user_info_endpoint == "https://idp.example.com/userinfo"
      )
    ])
    error_message = "Both OIDC rules must sign in first with the issuer's endpoints and the shared cookie, then forward."
  }
  assert {
    condition = (
      one([for a in aws_lb_listener_rule.api["api_calls"].action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].on_unauthenticated_request == "deny" &&
      one([for a in aws_lb_listener_rule.api["catch_all"].action : a if a.type == "authenticate-oidc"]).authenticate_oidc[0].on_unauthenticated_request == "authenticate"
    )
    error_message = "The OIDC API rule must deny and the catch-all must authenticate."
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
run "forward_only_adds_one_rule_that_only_forwards" {
  command = apply
  variables {
    forward_only = true
  }
  assert {
    condition     = length(aws_lb_listener_rule.api) == 1 && contains(keys(aws_lb_listener_rule.api), "forward")
    error_message = "Forward-only mode adds exactly one rule."
  }
  assert {
    condition = (
      aws_lb_listener_rule.api["forward"].priority == 100 &&
      aws_lb_listener_rule.api["forward"].listener_arn == var.listener_arn &&
      length(aws_lb_listener_rule.api["forward"].condition) == 1 &&
      one(aws_lb_listener_rule.api["forward"].condition).host_header[0].values == toset(["errtraq.example.com"]) &&
      length(one(aws_lb_listener_rule.api["forward"].condition).path_pattern) == 0
    )
    error_message = "The forward-only rule matches the host at the stack's priority."
  }
  assert {
    condition = (
      length(aws_lb_listener_rule.api["forward"].action) == 1 &&
      one(aws_lb_listener_rule.api["forward"].action).type == "forward" &&
      one(aws_lb_listener_rule.api["forward"].action).target_group_arn == aws_lb_target_group.api.arn &&
      length(one(aws_lb_listener_rule.api["forward"].action).authenticate_cognito) == 0 &&
      length(one(aws_lb_listener_rule.api["forward"].action).authenticate_oidc) == 0
    )
    error_message = "The forward-only rule's only action is a forward to the target group: no sign-in action."
  }
}
run "forward_only_still_requires_https" {
  command = plan
  variables {
    forward_only = true
  }
  override_data {
    target = data.aws_lb_listener.this
    values = { protocol = "HTTP", load_balancer_arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/50dc6c495c0c9188" }
  }
  expect_failures = [aws_lb_target_group.api]
}
run "forward_only_excludes_a_sign_in_method" {
  command = plan
  variables {
    forward_only = true
    auth         = { cognito = { user_pool_arn = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Example", client_id = "c", domain = "auth.example.com" } }
  }
  expect_failures = [var.forward_only]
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
run "the_catch_all_priority_must_fit_too" {
  command = plan
  variables {
    priority = 50000
  }
  expect_failures = [var.priority]
}
run "priority_zero_is_refused" {
  command = plan
  variables {
    priority = 0
  }
  expect_failures = [var.priority]
}
run "the_highest_pair_is_accepted" {
  command = apply
  variables {
    priority = 49999
    auth     = { cognito = { user_pool_arn = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Example", client_id = "c", domain = "auth.example.com" } }
  }
  assert {
    condition     = aws_lb_listener_rule.api["api_calls"].priority == 49999 && aws_lb_listener_rule.api["catch_all"].priority == 50000
    error_message = "The pair must be 49999 and 50000."
  }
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
