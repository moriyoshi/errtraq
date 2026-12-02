data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
locals {
  cache_name = "${var.name}-kv"
  # IAM-authenticated user: its id equals its name (verify).
  user_name = "${var.name}-kv-iam"
  # The user group must contain the "default" user (the RBAC guide says Valkey groups need none, the
  # CreateUserGroup API still lists DefaultUserRequired); it is created switched off, with a password (verify).
  default_user_id = "${var.name}-kv-default"
  key_pattern     = "~${var.key_prefix}*"
  # What kv.ts sends (GET, SET, DEL, EVAL) and what its counter script runs inside EVAL (GET,
  # INCRBY, PEXPIRE). The cluster client also asks for the topology (CLUSTER SLOTS, verify) and
  # node-redis announces itself with CLIENT SETINFO, and may send PING and HELLO (verify each
  # against a real cache; the subcommand syntax of ElastiCache access strings is unconfirmed).
  access_string = "on ${local.key_pattern} -@all +get +set +del +eval +incrby +pexpire +ping +hello +cluster|slots +cluster|shards +client|setinfo"
  # Per-role users (KV slice 6): the commands a role's capabilities need, and nothing else. A role
  # that reads only gets GET; writing and incrementing (the counter script) is SET and EVAL with
  # its INCRBY and PEXPIRE; deleting is DEL. The connection housekeeping is the same as above.
  role_commands = {
    read   = ["+get"]
    write  = ["+get", "+set", "+eval", "+incrby", "+pexpire"]
    delete = ["+del"]
  }
  role_housekeeping = "+ping +hello +cluster|slots +cluster|shards +client|setinfo"
  role_user_names   = { for role, capabilities in var.role_users : role => "${var.name}-kv-${role}" }
  role_access_strings = {
    for role, capabilities in var.role_users : role => "on ${local.key_pattern} -@all ${join(" ", distinct(flatten([for capability in capabilities : local.role_commands[capability]])))} ${local.role_housekeeping}"
  }
  arn_prefix = "arn:${data.aws_partition.current.partition}:elasticache:${var.region}:${data.aws_caller_identity.current.account_id}"
  # The network the cache and the functions share: created here (create_network) or the operator's.
  vpc_id                    = var.create_network ? module.network[0].vpc_id : var.vpc_id
  subnet_ids                = var.create_network ? module.network[0].subnet_ids : var.subnet_ids
  client_security_group_ids = var.create_network ? [module.network[0].function_security_group_id] : var.client_security_group_ids
  # Exactly two ARNs, no wildcard: the serverless cache and its IAM user (verify the forms).
  connect_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["elasticache:Connect"]
      Resource = ["${local.arn_prefix}:serverlesscache:${local.cache_name}", "${local.arn_prefix}:user:${local.user_name}"]
    }]
  })
  # One policy per role user, each naming the cache and exactly that user (no wildcard).
  role_connect_policies = {
    for role, user in local.role_user_names : "role-${role}" => jsonencode({
      Version = "2012-10-17"
      Statement = [{
        Effect   = "Allow"
        Action   = ["elasticache:Connect"]
        Resource = ["${local.arn_prefix}:serverlesscache:${local.cache_name}", "${local.arn_prefix}:user:${user}"]
      }]
    })
  }
}
module "network" {
  count    = var.create_network ? 1 : 0
  source   = "../private-network"
  name     = var.name
  tags     = var.tags
  vpc_cidr = var.network_cidr
  nat      = var.network_nat
}
resource "aws_security_group" "server" {
  name        = "${local.cache_name}-server"
  description = "errtraq KV cache: port 6379 from the function security groups only"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "${local.cache_name}-server" })
  lifecycle {
    precondition {
      condition     = var.create_network ? (var.vpc_id == null && length(var.subnet_ids) == 0 && length(var.client_security_group_ids) == 0) : (var.vpc_id != null && length(var.subnet_ids) >= 1 && length(var.client_security_group_ids) >= 1)
      error_message = "Set create_network, or set vpc_id, subnet_ids and client_security_group_ids; never a mix of both."
    }
  }
}
# Keyed by position: with a created network the group ids are unknown until apply, so they cannot be keys.
resource "aws_vpc_security_group_ingress_rule" "clients" {
  for_each                     = { for index, id in local.client_security_group_ids : tostring(index) => id }
  security_group_id            = aws_security_group.server.id
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  description                  = "Valkey from a function security group"
  tags                         = var.tags
}
# Valkey refuses `no-password-required` ("InvalidParameterCombination: No-password-required is not
# allowed for a user with engine Valkey", KV run A). The user is switched off, so its random password
# is never used; it sits in the state like any other secret.
resource "random_password" "default_user" {
  length  = 32
  special = false
}
resource "aws_elasticache_user" "default" {
  user_id       = local.default_user_id
  user_name     = "default"
  engine        = "valkey"
  access_string = "off -@all"
  authentication_mode {
    type      = "password"
    passwords = [random_password.default_user.result]
  }
  tags = var.tags
}
resource "aws_elasticache_user" "iam" {
  user_id       = local.user_name
  user_name     = local.user_name
  engine        = "valkey"
  access_string = local.access_string
  authentication_mode {
    type = "iam"
  }
  tags = var.tags
}
# One IAM user per role (role_users), each with its own ACL; the shared user above stays for the
# bootstrap function and for functions that host several roles.
resource "aws_elasticache_user" "role" {
  for_each      = var.role_users
  user_id       = local.role_user_names[each.key]
  user_name     = local.role_user_names[each.key]
  engine        = "valkey"
  access_string = local.role_access_strings[each.key]
  authentication_mode {
    type = "iam"
  }
  tags = var.tags
  lifecycle {
    precondition {
      # ElastiCache ids are at most 40 characters (verify).
      condition     = length(local.role_user_names[each.key]) <= 40
      error_message = "The role user id <name>-kv-<role> must be at most 40 characters; shorten name."
    }
  }
}
# A user group holds at most 100 users (verify): the default user, the shared user and one per role.
resource "aws_elasticache_user_group" "this" {
  user_group_id = "${local.cache_name}-group"
  engine        = "valkey"
  user_ids      = concat([aws_elasticache_user.default.user_id, aws_elasticache_user.iam.user_id], [for role, user in aws_elasticache_user.role : user.user_id])
  tags          = var.tags
}
resource "aws_elasticache_serverless_cache" "this" {
  name                 = local.cache_name
  engine               = "valkey"
  major_engine_version = var.major_engine_version
  description          = "errtraq KV (${var.name})"
  subnet_ids           = local.subnet_ids
  security_group_ids   = [aws_security_group.server.id]
  user_group_id        = aws_elasticache_user_group.this.user_group_id
  kms_key_id           = var.kms_key_id
  tags                 = var.tags
  dynamic "cache_usage_limits" {
    for_each = var.max_data_gb == null && var.max_ecpu_per_second == null ? [] : [1]
    content {
      dynamic "data_storage" {
        for_each = var.max_data_gb == null ? [] : [1]
        content {
          maximum = var.max_data_gb
          unit    = "GB"
        }
      }
      dynamic "ecpu_per_second" {
        for_each = var.max_ecpu_per_second == null ? [] : [1]
        content {
          maximum = var.max_ecpu_per_second
        }
      }
    }
  }
}
