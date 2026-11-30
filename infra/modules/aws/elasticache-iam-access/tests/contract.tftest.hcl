mock_provider "aws" {
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
}
run "elasticache_policies" {
  command = apply
  variables {
    cache_name = "existing-cache"
    user_name  = "errtraq-user"
    region     = "eu-west-1"
  }
  assert {
    condition     = alltrue([for capability in ["read", "write", "delete"] : jsonencode(jsondecode(output.policies[capability].primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["elasticache:Connect"], Resource = ["arn:aws:elasticache:eu-west-1:123456789012:serverlesscache:existing-cache", "arn:aws:elasticache:eu-west-1:123456789012:user:errtraq-user"] }] })])
    error_message = "Each capability must grant only elasticache:Connect to the exact cache and user."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete"]) && alltrue([for policies in values(output.policies) : toset(keys(policies)) == toset(["primary"])])
    error_message = "Policy output shape must match the descriptor."
  }
}
run "gov_partition" {
  command = apply
  variables {
    cache_name = "existing-cache"
    user_name  = "errtraq-user"
    region     = "us-gov-west-1"
  }
  override_data {
    target = data.aws_partition.current
    values = { partition = "aws-us-gov" }
  }
  assert {
    condition     = startswith(jsondecode(output.policies.read.primary).Statement[0].Resource[0], "arn:aws-us-gov:elasticache:us-gov-west-1:")
    error_message = "The partition must come from the provider."
  }
}
run "reject_wildcard_cache" {
  command = plan
  variables {
    cache_name = "cache-*"
    user_name  = "u"
    region     = "us-east-1"
  }
  expect_failures = [var.cache_name]
}
run "reject_wildcard_user" {
  command = plan
  variables {
    cache_name = "cache"
    user_name  = "*"
    region     = "us-east-1"
  }
  expect_failures = [var.user_name]
}
run "reject_bad_region" {
  command = plan
  variables {
    cache_name = "cache"
    user_name  = "u"
    region     = "*"
  }
  expect_failures = [var.region]
}
