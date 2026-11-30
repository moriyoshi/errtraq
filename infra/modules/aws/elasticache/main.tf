data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
locals {
  cache_name = "${var.name}-kv"
  # IAM-authenticated user: its id equals its name (verify).
  user_name = "${var.name}-kv-iam"
  # The user group must contain the "default" user; it is created switched off (verify).
  default_user_id = "${var.name}-kv-default"
  key_pattern     = "~${var.key_prefix}*"
  # What kv.ts sends (GET, SET, DEL, EVAL) and what its counter script runs inside EVAL (GET,
  # INCRBY, PEXPIRE). The cluster client also asks for the topology (CLUSTER SLOTS, verify) and
  # node-redis announces itself with CLIENT SETINFO, and may send PING and HELLO (verify each
  # against a real cache; the subcommand syntax of ElastiCache access strings is unconfirmed).
  access_string = "on ${local.key_pattern} -@all +get +set +del +eval +incrby +pexpire +ping +hello +cluster|slots +cluster|shards +client|setinfo"
  arn_prefix    = "arn:${data.aws_partition.current.partition}:elasticache:${var.region}:${data.aws_caller_identity.current.account_id}"
  # Exactly two ARNs, no wildcard: the serverless cache and its IAM user (verify the forms).
  connect_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["elasticache:Connect"]
      Resource = ["${local.arn_prefix}:serverlesscache:${local.cache_name}", "${local.arn_prefix}:user:${local.user_name}"]
    }]
  })
}
resource "aws_security_group" "server" {
  name        = "${local.cache_name}-server"
  description = "errtraq KV cache: port 6379 from the function security groups only"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = "${local.cache_name}-server" })
}
resource "aws_vpc_security_group_ingress_rule" "clients" {
  for_each                     = toset(var.client_security_group_ids)
  security_group_id            = aws_security_group.server.id
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  description                  = "Valkey from a function security group"
  tags                         = var.tags
}
resource "aws_elasticache_user" "default" {
  user_id       = local.default_user_id
  user_name     = "default"
  engine        = "valkey"
  access_string = "off -@all"
  authentication_mode {
    type = "no-password-required"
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
resource "aws_elasticache_user_group" "this" {
  user_group_id = "${local.cache_name}-group"
  engine        = "valkey"
  user_ids      = [aws_elasticache_user.default.user_id, aws_elasticache_user.iam.user_id]
  tags          = var.tags
}
resource "aws_elasticache_serverless_cache" "this" {
  name                 = local.cache_name
  engine               = "valkey"
  major_engine_version = var.major_engine_version
  description          = "errtraq KV (${var.name})"
  subnet_ids           = var.subnet_ids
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
