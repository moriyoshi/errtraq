mock_provider "aws" {
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
}
run "rds_connect_policies" {
  command = apply
  variables {
    resource_id   = "db-ABCDEFGHI"
    database_user = "app_user"
    region        = "us-east-1"
  }
  assert {
    condition     = alltrue([for capability in ["read", "write", "delete"] : jsonencode(jsondecode(output.policies[capability].primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["rds-db:connect"], Resource = ["arn:aws:rds-db:us-east-1:123456789012:dbuser:db-ABCDEFGHI/app_user"] }] })])
    error_message = "Each capability must grant only rds-db:connect to the exact database resource and user."
  }
}
run "proxy" {
  command = apply
  variables {
    resource_id   = "prx-ABCD"
    database_user = "worker"
    region        = "us-west-2"
  }
  assert {
    condition     = jsondecode(output.policies.read.primary).Statement[0].Resource[0] == "arn:aws:rds-db:us-west-2:123456789012:dbuser:prx-ABCD/worker"
    error_message = "Proxy access must use the proxy resource ID."
  }
}
run "cluster" {
  command = apply
  variables {
    resource_id   = "cluster-ABCD"
    database_user = "app"
    region        = "us-east-1"
  }
  assert {
    condition     = jsondecode(output.policies.read.primary).Statement[0].Resource[0] == "arn:aws:rds-db:us-east-1:123456789012:dbuser:cluster-ABCD/app"
    error_message = "Aurora access must use the cluster resource ID."
  }
}
run "reject_wildcard_user" {
  command = plan
  variables {
    resource_id   = "db-ABCD"
    database_user = "*"
    region        = "us-east-1"
  }
  expect_failures = [var.database_user]
}
run "reject_wildcard_resource" {
  command = plan
  variables {
    resource_id   = "db-*"
    database_user = "app"
    region        = "us-east-1"
  }
  expect_failures = [var.resource_id]
}
run "role_users_get_one_policy_each" {
  command = apply
  variables {
    resource_id   = "db-ABCDEFGHI"
    database_user = "owner_user"
    region        = "us-east-1"
    role_users = {
      ingest   = "errtraq_ingest"
      consumer = "errtraq_consumer"
    }
  }
  assert {
    condition     = jsonencode(jsondecode(output.policies["role-ingest"].primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["rds-db:connect"], Resource = ["arn:aws:rds-db:us-east-1:123456789012:dbuser:db-ABCDEFGHI/errtraq_ingest"] }] })
    error_message = "A role policy must allow rds-db:connect to that role's user alone."
  }
  assert {
    condition     = jsondecode(output.policies["role-consumer"].primary).Statement[0].Resource[0] == "arn:aws:rds-db:us-east-1:123456789012:dbuser:db-ABCDEFGHI/errtraq_consumer"
    error_message = "Each role has its own user ARN."
  }
  assert {
    condition     = alltrue([for capability in ["read", "write", "delete"] : jsondecode(output.policies[capability].primary).Statement[0].Resource[0] == "arn:aws:rds-db:us-east-1:123456789012:dbuser:db-ABCDEFGHI/owner_user"])
    error_message = "The capability policies keep naming the owner user, for the bootstrap and multi-role functions."
  }
  assert {
    condition     = length(output.policies) == 5 && alltrue([for key, policy in output.policies : length(jsondecode(policy.primary).Statement) == 1 && length(jsondecode(policy.primary).Statement[0].Resource) == 1 && !strcontains(jsondecode(policy.primary).Statement[0].Resource[0], "*")])
    error_message = "Exactly one single-user, wildcard-free statement per policy."
  }
}
run "no_role_users_is_unchanged" {
  command = apply
  variables {
    resource_id   = "db-ABCDEFGHI"
    database_user = "app_user"
    region        = "us-east-1"
  }
  assert {
    condition     = length(output.policies) == 3
    error_message = "Without role_users only the three capability policies exist."
  }
}
run "reject_duplicate_role_user" {
  command = plan
  variables {
    resource_id   = "db-ABCD"
    database_user = "app"
    region        = "us-east-1"
    role_users    = { ingest = "app" }
  }
  expect_failures = [var.role_users]
}
run "reject_wildcard_role_user" {
  command = plan
  variables {
    resource_id   = "db-ABCD"
    database_user = "app"
    region        = "us-east-1"
    role_users    = { ingest = "*" }
  }
  expect_failures = [var.role_users]
}
run "reject_shared_role_user" {
  command = plan
  variables {
    resource_id   = "db-ABCD"
    database_user = "app"
    region        = "us-east-1"
    role_users    = { ingest = "same", api = "same" }
  }
  expect_failures = [var.role_users]
}
# The same module serves RDS and Aurora MySQL: the dbuser ARN is the same, a MySQL user name (at most
# 32 characters, hyphens allowed) is a valid database user, and the role users get one policy each.
run "mysql_user_names" {
  command = apply
  variables {
    resource_id   = "cluster-ABCDEFGHI"
    database_user = "errtraq-owner"
    region        = "eu-west-1"
    role_users = {
      ingest = "errtraq-ingest"
      api    = "abcdefghijklmnopqrstuvwxyz012345"
    }
  }
  assert {
    condition = alltrue([
      jsondecode(output.policies.read.primary).Statement[0].Resource[0] == "arn:aws:rds-db:eu-west-1:123456789012:dbuser:cluster-ABCDEFGHI/errtraq-owner",
      jsondecode(output.policies["role-ingest"].primary).Statement[0].Resource == ["arn:aws:rds-db:eu-west-1:123456789012:dbuser:cluster-ABCDEFGHI/errtraq-ingest"],
      jsondecode(output.policies["role-api"].primary).Statement[0].Resource == ["arn:aws:rds-db:eu-west-1:123456789012:dbuser:cluster-ABCDEFGHI/abcdefghijklmnopqrstuvwxyz012345"],
    ])
    error_message = "A MySQL database user is authorised by the same exact dbuser ARN, per user."
  }
}
