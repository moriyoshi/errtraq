mock_provider "aws" {
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
  mock_data "aws_availability_zones" { defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] } }
  mock_data "aws_region" { defaults = { region = "us-east-1" } }
  mock_resource "aws_memorydb_cluster" {
    defaults = {
      arn              = "arn:aws:memorydb:us-east-1:123456789012:cluster/example-kv"
      cluster_endpoint = [{ address = "clustercfg.example-kv.abc123.memorydb.us-east-1.amazonaws.com", port = 6379 }]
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
run "cluster_user_acl_and_policies" {
  command = apply
  assert {
    condition     = jsonencode(jsondecode(output.policies.read.primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["memorydb:Connect"], Resource = ["arn:aws:memorydb:us-east-1:123456789012:cluster/example-kv", "arn:aws:memorydb:us-east-1:123456789012:user/example-kv-iam"] }] })
    error_message = "The connect policy must allow only memorydb:Connect on the cluster and its IAM user."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete"]) && alltrue([for capability in ["read", "write", "delete"] : output.policies[capability].primary == output.policies.read.primary && !strcontains(output.policies[capability].primary, "*")])
    error_message = "Every capability gets the one wildcard-free policy."
  }
  assert {
    condition     = aws_memorydb_cluster.this.engine == "valkey" && aws_memorydb_cluster.this.name == "example-kv" && aws_memorydb_cluster.this.acl_name == aws_memorydb_acl.this.name && toset(aws_memorydb_cluster.this.security_group_ids) == toset([aws_security_group.server.id]) && aws_memorydb_cluster.this.subnet_group_name == aws_memorydb_subnet_group.this.name
    error_message = "The cluster must be Valkey, behind the server security group, its subnet group and the IAM ACL."
  }
  assert {
    condition     = toset(aws_memorydb_subnet_group.this.subnet_ids) == toset(["subnet-12345678", "subnet-87654321"])
    error_message = "The subnet group must hold the operator's subnets."
  }
  assert {
    condition     = aws_memorydb_cluster.this.tls_enabled == true && aws_memorydb_cluster.this.data_tiering == false
    error_message = "TLS must be on (IAM authentication requires it) and data tiering off."
  }
  assert {
    condition     = aws_memorydb_cluster.this.node_type == "db.t4g.small" && aws_memorydb_cluster.this.num_shards == 1 && aws_memorydb_cluster.this.num_replicas_per_shard == 1 && aws_memorydb_cluster.this.snapshot_retention_limit == 1 && aws_memorydb_cluster.this.kms_key_arn == null
    error_message = "Defaults: one small shard with one replica, one day of snapshots, the AWS-owned key."
  }
  assert {
    condition     = one(aws_memorydb_user.iam.authentication_mode).type == "iam" && output.user_name == "example-kv-iam" && output.cluster_name == "example-kv"
    error_message = "The IAM user must use IAM authentication."
  }
  assert {
    condition     = toset(aws_memorydb_acl.this.user_names) == toset(["example-kv-iam"]) && aws_memorydb_acl.this.name != "open-access"
    error_message = "The ACL must list exactly the IAM user and never be open-access."
  }
  assert {
    condition     = strcontains(aws_memorydb_user.iam.access_string, " ~* ") && startswith(aws_memorydb_user.iam.access_string, "on ") && strcontains(aws_memorydb_user.iam.access_string, "-@all") && !strcontains(aws_memorydb_user.iam.access_string, "+@")
    error_message = "The ACL must switch the user on for all keys and grant no command category."
  }
  assert {
    condition     = toset([for token in split(" ", aws_memorydb_user.iam.access_string) : token if startswith(token, "+")]) == toset(["+get", "+set", "+del", "+eval", "+incrby", "+pexpire", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"])
    error_message = "The ACL must allow exactly the listed commands and no others."
  }
  assert {
    condition     = output.endpoint_address == "clustercfg.example-kv.abc123.memorydb.us-east-1.amazonaws.com" && output.port == "6379" && output.cluster_arn == "arn:aws:memorydb:us-east-1:123456789012:cluster/example-kv"
    error_message = "The endpoint, port (a string) and ARN must come from the cluster."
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
    condition     = startswith(aws_memorydb_user.iam.access_string, "on ~errtraq:* ") && !strcontains(aws_memorydb_user.iam.access_string, "~* ")
    error_message = "A key prefix must restrict the user's key pattern to it."
  }
}
run "sizing_and_kms_reach_the_cluster" {
  command = apply
  variables {
    kms_key_arn              = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
    node_type                = "db.r7g.large"
    num_shards               = 2
    num_replicas_per_shard   = 2
    snapshot_retention_limit = 7
  }
  assert {
    condition     = aws_memorydb_cluster.this.kms_key_arn == "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555" && aws_memorydb_cluster.this.node_type == "db.r7g.large" && aws_memorydb_cluster.this.num_shards == 2 && aws_memorydb_cluster.this.num_replicas_per_shard == 2 && aws_memorydb_cluster.this.snapshot_retention_limit == 7
    error_message = "KMS and the sizing inputs must reach the cluster."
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
run "reject_bad_node_type" {
  command = plan
  variables {
    node_type = "cache.t4g.small"
  }
  expect_failures = [var.node_type]
}
run "reject_old_engine" {
  command = plan
  variables {
    engine_version = "6.2"
  }
  expect_failures = [var.engine_version]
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
    condition     = toset(aws_memorydb_subnet_group.this.subnet_ids) == toset(module.network[0].subnet_ids) && length(module.network[0].subnet_ids) == 2 && aws_security_group.server.vpc_id == module.network[0].vpc_id
    error_message = "The cluster and its security group live in the created network."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.clients) == 1 && aws_vpc_security_group_ingress_rule.clients["0"].referenced_security_group_id == module.network[0].function_security_group_id && aws_vpc_security_group_ingress_rule.clients["0"].from_port == 6379 && aws_vpc_security_group_ingress_rule.clients["0"].to_port == 6379 && aws_vpc_security_group_ingress_rule.clients["0"].cidr_ipv4 == null
    error_message = "The cluster accepts 6379 from the created function security group only."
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
    condition     = length(aws_memorydb_user.role) == 0 && length(output.role_user_names) == 0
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
    condition     = toset([for token in split(" ", aws_memorydb_user.role["api"].access_string) : token if startswith(token, "+")]) == toset(["+get", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"]) && !strcontains(aws_memorydb_user.role["api"].access_string, "+set") && !strcontains(aws_memorydb_user.role["api"].access_string, "+del") && !strcontains(aws_memorydb_user.role["api"].access_string, "+eval")
    error_message = "A read-only role user may run GET and the connection housekeeping only."
  }
  assert {
    condition     = toset([for token in split(" ", aws_memorydb_user.role["ingest"].access_string) : token if startswith(token, "+")]) == toset(["+get", "+set", "+eval", "+incrby", "+pexpire", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"])
    error_message = "A writing role user may GET, SET and run the counter script, but not DEL."
  }
  assert {
    condition     = toset([for token in split(" ", aws_memorydb_user.role["consumer"].access_string) : token if startswith(token, "+")]) == toset([for token in split(" ", aws_memorydb_user.iam.access_string) : token if startswith(token, "+")])
    error_message = "A role with read, write and delete gets the shared user's commands."
  }
  assert {
    condition     = toset([for token in split(" ", aws_memorydb_user.role["cron"].access_string) : token if startswith(token, "+")]) == toset(["+del", "+ping", "+hello", "+cluster|slots", "+cluster|shards", "+client|setinfo"])
    error_message = "A delete-only role user may run DEL and the housekeeping only."
  }
  assert {
    condition     = alltrue([for role, user in aws_memorydb_user.role : startswith(user.access_string, "on ~errtraq:* -@all ") && !strcontains(user.access_string, "+@") && one(user.authentication_mode).type == "iam"])
    error_message = "Every role user is an IAM user on the key prefix, built from -@all, with its id equal to its name."
  }
  assert {
    condition     = jsonencode(output.role_user_names) == jsonencode({ api = "example-kv-api", consumer = "example-kv-consumer", cron = "example-kv-cron", ingest = "example-kv-ingest" })
    error_message = "role_user_names must map each role to its user."
  }
  assert {
    condition     = toset(aws_memorydb_acl.this.user_names) == toset(["example-kv-iam", "example-kv-api", "example-kv-consumer", "example-kv-cron", "example-kv-ingest"])
    error_message = "The ACL lists the shared user and every role user."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete", "role-api", "role-ingest", "role-consumer", "role-cron"]) && jsonencode(jsondecode(output.policies["role-api"].primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["memorydb:Connect"], Resource = ["arn:aws:memorydb:us-east-1:123456789012:cluster/example-kv", "arn:aws:memorydb:us-east-1:123456789012:user/example-kv-api"] }] })
    error_message = "Each role policy allows memorydb:Connect on the cache and that role's user alone."
  }
  assert {
    condition     = alltrue([for role in ["api", "ingest", "consumer", "cron"] : !strcontains(output.policies["role-${role}"].primary, "*") && !strcontains(output.policies["role-${role}"].primary, "example-kv-iam") && strcontains(output.policies["role-${role}"].primary, "/example-kv-${role}\"")])
    error_message = "A role policy never names the shared user or a wildcard."
  }
  assert {
    condition     = output.policies.read.primary == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["memorydb:Connect"], Resource = ["arn:aws:memorydb:us-east-1:123456789012:cluster/example-kv", "arn:aws:memorydb:us-east-1:123456789012:user/example-kv-iam"] }] })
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
  expect_failures = [aws_memorydb_user.role["notifier"]]
}
