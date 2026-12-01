mock_provider "aws" {
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
}
run "memorydb_policies" {
  command = apply
  variables {
    cluster_name = "existing-cluster"
    user_name    = "errtraq-user"
    region       = "eu-west-1"
  }
  assert {
    condition     = alltrue([for capability in ["read", "write", "delete"] : jsonencode(jsondecode(output.policies[capability].primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["memorydb:Connect"], Resource = ["arn:aws:memorydb:eu-west-1:123456789012:cluster/existing-cluster", "arn:aws:memorydb:eu-west-1:123456789012:user/errtraq-user"] }] })])
    error_message = "Each capability must grant only memorydb:Connect to the exact cluster and user."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete"]) && alltrue([for policies in values(output.policies) : toset(keys(policies)) == toset(["primary"])])
    error_message = "Policy output shape must match the descriptor."
  }
}
run "gov_partition" {
  command = apply
  variables {
    cluster_name = "existing-cluster"
    user_name    = "errtraq-user"
    region       = "us-gov-west-1"
  }
  override_data {
    target = data.aws_partition.current
    values = { partition = "aws-us-gov" }
  }
  assert {
    condition     = startswith(jsondecode(output.policies.read.primary).Statement[0].Resource[0], "arn:aws-us-gov:memorydb:us-gov-west-1:")
    error_message = "The partition must come from the provider."
  }
}
run "reject_wildcard_cluster" {
  command = plan
  variables {
    cluster_name = "cluster-*"
    user_name    = "u"
    region       = "us-east-1"
  }
  expect_failures = [var.cluster_name]
}
run "reject_wildcard_user" {
  command = plan
  variables {
    cluster_name = "cluster"
    user_name    = "*"
    region       = "us-east-1"
  }
  expect_failures = [var.user_name]
}
run "reject_bad_region" {
  command = plan
  variables {
    cluster_name = "cluster"
    user_name    = "u"
    region       = "*"
  }
  expect_failures = [var.region]
}
