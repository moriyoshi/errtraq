mock_provider "aws" {
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
  mock_data "aws_availability_zones" { defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] } }
  mock_data "aws_region" { defaults = { region = "us-east-1" } }
  mock_resource "aws_elasticache_serverless_cache" {
    defaults = {
      arn      = "arn:aws:elasticache:us-east-1:123456789012:serverlesscache:example-kv"
      endpoint = [{ address = "example-kv-abc123.serverless.use1.cache.amazonaws.com", port = 6379 }]
    }
  }
}
variables {
  name                      = "example"
  tags                      = { app = "errtraq" }
  region                    = "us-east-1"
  vpc_id                    = "vpc-12345678"
  subnet_ids                = ["subnet-12345678", "subnet-87654321"]
  client_security_group_ids = ["sg-12345678"]
}
run "cache_user_and_policies" {
  command = apply
  assert {
    condition     = jsonencode(jsondecode(output.policies.read.primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["elasticache:Connect"], Resource = ["arn:aws:elasticache:us-east-1:123456789012:serverlesscache:example-kv", "arn:aws:elasticache:us-east-1:123456789012:user:example-kv-iam"] }] })
    error_message = "The connect policy must allow only elasticache:Connect on the cache and its IAM user."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete"]) && alltrue([for capability in ["read", "write", "delete"] : output.policies[capability].primary == output.policies.read.primary && !strcontains(output.policies[capability].primary, "*")])
    error_message = "Every capability gets the one wildcard-free policy."
  }
  assert {
    condition     = aws_elasticache_serverless_cache.this.engine == "valkey" && aws_elasticache_serverless_cache.this.name == "example-kv" && aws_elasticache_serverless_cache.this.user_group_id == aws_elasticache_user_group.this.user_group_id && toset(aws_elasticache_serverless_cache.this.subnet_ids) == toset(["subnet-12345678", "subnet-87654321"]) && toset(aws_elasticache_serverless_cache.this.security_group_ids) == toset([aws_security_group.server.id])
    error_message = "The cache must be Valkey, in the operator's subnets, behind the server security group and the IAM user group."
  }
  assert {
    condition     = aws_elasticache_user.iam.user_id == aws_elasticache_user.iam.user_name && one(aws_elasticache_user.iam.authentication_mode).type == "iam" && output.user_name == "example-kv-iam" && output.cache_name == "example-kv"
    error_message = "The IAM user's id must equal its name (verify) and use IAM authentication."
  }
  assert {
    condition     = aws_elasticache_user.default.user_name == "default" && startswith(aws_elasticache_user.default.access_string, "off ") && one(aws_elasticache_user.default.authentication_mode).type == "password" && toset(aws_elasticache_user_group.this.user_ids) == toset(["example-kv-default", "example-kv-iam"])
    error_message = "The required default user must be disabled with a password (Valkey refuses no-password-required) and the group must hold exactly the two users."
  }
  assert {
    condition     = strcontains(aws_elasticache_user.iam.access_string, " ~* ") && startswith(aws_elasticache_user.iam.access_string, "on ") && strcontains(aws_elasticache_user.iam.access_string, "-@all") && alltrue([for command in ["get", "set", "del", "eval", "incrby", "pexpire"] : strcontains(aws_elasticache_user.iam.access_string, "+${command}")]) && !strcontains(aws_elasticache_user.iam.access_string, "+@")
    error_message = "The ACL must switch the user on for all keys and allow only the commands kv.ts and its counter script use."
  }
  assert {
    condition     = toset([for token in split(" ", aws_elasticache_user.iam.access_string) : token if startswith(token, "+")]) == toset(["+get", "+set", "+del", "+eval", "+incrby", "+pexpire", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"])
    error_message = "The ACL must allow exactly the listed commands and no others."
  }
  assert {
    condition     = output.endpoint_address == "example-kv-abc123.serverless.use1.cache.amazonaws.com" && output.port == "6379" && output.cache_arn == "arn:aws:elasticache:us-east-1:123456789012:serverlesscache:example-kv"
    error_message = "The endpoint, port (a string) and ARN must come from the cache."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.clients) == 1 && alltrue([for rule in values(aws_vpc_security_group_ingress_rule.clients) : rule.from_port == 6379 && rule.to_port == 6379 && rule.ip_protocol == "tcp" && rule.referenced_security_group_id == "sg-12345678" && rule.cidr_ipv4 == null && rule.cidr_ipv6 == null]) && aws_security_group.server.vpc_id == "vpc-12345678"
    error_message = "Ingress must be port 6379 from each function security group only, never a CIDR."
  }
}
run "several_client_groups_get_one_rule_each" {
  command = apply
  variables {
    client_security_group_ids = ["sg-12345678", "sg-abcdef12"]
  }
  assert {
    condition     = toset([for rule in values(aws_vpc_security_group_ingress_rule.clients) : rule.referenced_security_group_id]) == toset(["sg-12345678", "sg-abcdef12"])
    error_message = "Every function security group needs its own ingress rule."
  }
}
run "key_prefix_narrows_the_acl" {
  command = apply
  variables {
    key_prefix = "errtraq:"
  }
  assert {
    condition     = startswith(aws_elasticache_user.iam.access_string, "on ~errtraq:* ") && !strcontains(aws_elasticache_user.iam.access_string, "~* ")
    error_message = "A key prefix must restrict the user's key pattern to it."
  }
}
run "kms_and_cost_caps" {
  command = apply
  variables {
    kms_key_id          = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
    max_data_gb         = 2
    max_ecpu_per_second = 5000
  }
  assert {
    condition     = aws_elasticache_serverless_cache.this.kms_key_id == "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555" && one(one(aws_elasticache_serverless_cache.this.cache_usage_limits).data_storage).maximum == 2 && one(one(aws_elasticache_serverless_cache.this.cache_usage_limits).ecpu_per_second).maximum == 5000
    error_message = "KMS and the usage limits must reach the cache."
  }
}
run "no_kms_and_no_caps_by_default" {
  command = apply
  assert {
    condition     = aws_elasticache_serverless_cache.this.kms_key_id == null && length(aws_elasticache_serverless_cache.this.cache_usage_limits) == 0
    error_message = "Without the options the cache uses the AWS-owned key and has no caps."
  }
}
run "reject_long_name" {
  command = plan
  variables {
    name = "a-name-that-is-far-too-long-for-the-ids"
  }
  expect_failures = [var.name]
}
run "reject_uppercase_name" {
  command = plan
  variables {
    name = "Example"
  }
  expect_failures = [var.name]
}
run "reject_no_client_security_group" {
  command = plan
  variables {
    client_security_group_ids = []
  }
  expect_failures = [var.client_security_group_ids]
}
run "reject_wildcard_security_group" {
  command = plan
  variables {
    client_security_group_ids = ["*"]
  }
  expect_failures = [var.client_security_group_ids]
}
run "reject_bad_subnet" {
  command = plan
  variables {
    subnet_ids = ["not-a-subnet"]
  }
  expect_failures = [var.subnet_ids]
}
run "reject_bad_vpc" {
  command = plan
  variables {
    vpc_id = "default"
  }
  expect_failures = [var.vpc_id]
}
run "reject_acl_metacharacters_in_key_prefix" {
  command = plan
  variables {
    key_prefix = "a ~* +@all"
  }
  expect_failures = [var.key_prefix]
}
run "reject_bad_region" {
  command = plan
  variables {
    region = "us-east"
  }
  expect_failures = [var.region]
}
run "reject_small_ecpu_cap" {
  command = plan
  variables {
    max_ecpu_per_second = 10
  }
  expect_failures = [var.max_ecpu_per_second]
}
run "created_network_is_shared_with_the_functions" {
  command = apply
  variables {
    create_network            = true
    vpc_id                    = null
    subnet_ids                = []
    client_security_group_ids = []
  }
  assert {
    condition     = toset(aws_elasticache_serverless_cache.this.subnet_ids) == toset(module.network[0].subnet_ids) && length(module.network[0].subnet_ids) == 2 && aws_security_group.server.vpc_id == module.network[0].vpc_id
    error_message = "The cache and its security group live in the created network."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.clients) == 1 && aws_vpc_security_group_ingress_rule.clients["0"].referenced_security_group_id == module.network[0].function_security_group_id && aws_vpc_security_group_ingress_rule.clients["0"].from_port == 6379 && aws_vpc_security_group_ingress_rule.clients["0"].to_port == 6379 && aws_vpc_security_group_ingress_rule.clients["0"].cidr_ipv4 == null
    error_message = "The cache accepts 6379 from the created function security group only."
  }
  assert {
    condition     = output.vpc_id == module.network[0].vpc_id && toset(output.subnet_ids) == toset(module.network[0].subnet_ids) && jsonencode(output.client_security_group_ids) == jsonencode([module.network[0].function_security_group_id])
    error_message = "The outputs hand the platform the created subnets and function security group."
  }
  assert {
    condition     = module.network[0].internet_egress == "none"
    error_message = "A created network has no NAT unless network_nat is set."
  }
}
run "created_network_with_nat_only_on_request" {
  command = apply
  variables {
    create_network            = true
    network_nat               = true
    network_cidr              = "10.99.0.0/16"
    vpc_id                    = null
    subnet_ids                = []
    client_security_group_ids = []
  }
  assert {
    condition     = module.network[0].internet_egress == "nat"
    error_message = "network_nat must reach the private-network module."
  }
}
run "operator_network_creates_no_network" {
  command = apply
  assert {
    condition     = length(module.network) == 0 && output.vpc_id == "vpc-12345678" && jsonencode(output.subnet_ids) == jsonencode(["subnet-12345678", "subnet-87654321"]) && jsonencode(output.client_security_group_ids) == jsonencode(["sg-12345678"])
    error_message = "With the operator's network nothing is created and the outputs echo the inputs."
  }
}
run "reject_created_network_with_operator_network" {
  command = plan
  variables {
    create_network = true
  }
  expect_failures = [var.subnet_ids, var.client_security_group_ids]
}
run "reject_missing_network" {
  command = plan
  variables {
    vpc_id = null
  }
  expect_failures = [aws_security_group.server]
}
run "reject_created_network_with_operator_vpc" {
  command = plan
  variables {
    create_network            = true
    subnet_ids                = []
    client_security_group_ids = []
  }
  expect_failures = [aws_security_group.server]
}
run "no_role_users_by_default" {
  command = apply
  assert {
    condition     = length(aws_elasticache_user.role) == 0 && length(output.role_user_names) == 0
    error_message = "Without role_users there is no role user."
  }
}
run "role_users_get_their_own_acl_and_policy" {
  command = apply
  variables {
    key_prefix = "errtraq:"
    role_users = {
      api      = ["read"]
      ingest   = ["read", "write"]
      consumer = ["read", "write", "delete"]
      cron     = ["delete"]
    }
  }
  assert {
    condition     = toset([for token in split(" ", aws_elasticache_user.role["api"].access_string) : token if startswith(token, "+")]) == toset(["+get", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"]) && !strcontains(aws_elasticache_user.role["api"].access_string, "+set") && !strcontains(aws_elasticache_user.role["api"].access_string, "+del") && !strcontains(aws_elasticache_user.role["api"].access_string, "+eval")
    error_message = "A read-only role user may run GET and the connection housekeeping only."
  }
  assert {
    condition     = toset([for token in split(" ", aws_elasticache_user.role["ingest"].access_string) : token if startswith(token, "+")]) == toset(["+get", "+set", "+eval", "+incrby", "+pexpire", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"])
    error_message = "A writing role user may GET, SET and run the counter script, but not DEL."
  }
  assert {
    condition     = toset([for token in split(" ", aws_elasticache_user.role["consumer"].access_string) : token if startswith(token, "+")]) == toset([for token in split(" ", aws_elasticache_user.iam.access_string) : token if startswith(token, "+")])
    error_message = "A role with read, write and delete gets the shared user's commands."
  }
  assert {
    condition     = toset([for token in split(" ", aws_elasticache_user.role["cron"].access_string) : token if startswith(token, "+")]) == toset(["+del", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"])
    error_message = "A delete-only role user may run DEL and the housekeeping only."
  }
  assert {
    condition     = alltrue([for role, user in aws_elasticache_user.role : startswith(user.access_string, "on ~errtraq:* -@all ") && !strcontains(user.access_string, "+@") && user.user_id == user.user_name && one(user.authentication_mode).type == "iam" && user.engine == "valkey"])
    error_message = "Every role user is an IAM user on the key prefix, built from -@all, with its id equal to its name."
  }
  assert {
    condition     = jsonencode(output.role_user_names) == jsonencode({ api = "example-kv-api", consumer = "example-kv-consumer", cron = "example-kv-cron", ingest = "example-kv-ingest" })
    error_message = "role_user_names must map each role to its user."
  }
  assert {
    condition     = toset(aws_elasticache_user_group.this.user_ids) == toset(["example-kv-default", "example-kv-iam", "example-kv-api", "example-kv-consumer", "example-kv-cron", "example-kv-ingest"])
    error_message = "The group holds the default user, the shared user and every role user."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete", "role-api", "role-ingest", "role-consumer", "role-cron"]) && jsonencode(jsondecode(output.policies["role-api"].primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["elasticache:Connect"], Resource = ["arn:aws:elasticache:us-east-1:123456789012:serverlesscache:example-kv", "arn:aws:elasticache:us-east-1:123456789012:user:example-kv-api"] }] })
    error_message = "Each role policy allows elasticache:Connect on the cache and that role's user alone."
  }
  assert {
    condition     = alltrue([for role in ["api", "ingest", "consumer", "cron"] : !strcontains(output.policies["role-${role}"].primary, "*") && !strcontains(output.policies["role-${role}"].primary, "example-kv-iam") && strcontains(output.policies["role-${role}"].primary, ":user:example-kv-${role}\"")])
    error_message = "A role policy never names the shared user or a wildcard."
  }
  assert {
    condition     = output.policies.read.primary == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["elasticache:Connect"], Resource = ["arn:aws:elasticache:us-east-1:123456789012:serverlesscache:example-kv", "arn:aws:elasticache:us-east-1:123456789012:user:example-kv-iam"] }] })
    error_message = "The capability policies keep naming the shared user."
  }
}
run "reject_unknown_role" {
  command = plan
  variables {
    role_users = { bootstrap = ["read"] }
  }
  expect_failures = [var.role_users]
}
run "reject_unknown_capability" {
  command = plan
  variables {
    role_users = { api = ["admin"] }
  }
  expect_failures = [var.role_users]
}
run "reject_empty_capabilities" {
  command = plan
  variables {
    role_users = { api = [] }
  }
  expect_failures = [var.role_users]
}
run "reject_role_user_id_too_long" {
  command = plan
  variables {
    name       = "abcdefghijklmnopqrstuvwxyz123"
    role_users = { notifier = ["read"] }
  }
  expect_failures = [aws_elasticache_user.role["notifier"]]
}
