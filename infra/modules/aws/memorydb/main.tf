data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
locals {
  cluster_name = "${var.name}-kv"
  # IAM-authenticated user: its id equals its name (verify).
  user_name   = "${var.name}-kv-iam"
  acl_name    = "${var.name}-kv-acl"
  key_pattern = "~${var.key_prefix}*"
  # What kv.ts sends (GET, SET, DEL, EVAL) and what its counter script runs inside EVAL (GET,
  # INCRBY, PEXPIRE). The cluster client also asks for the topology (CLUSTER SLOTS, verify) and
  # node-redis announces itself with CLIENT SETINFO, and may send PING and HELLO (verify each
  # against a real cluster; the subcommand syntax of MemoryDB access strings is unconfirmed).
  access_string = "on ${local.key_pattern} -@all +get +set +del +eval +incrby +pexpire +ping +hello +cluster|slots +cluster|shards +client|setinfo"
  arn_prefix    = "arn:${data.aws_partition.current.partition}:memorydb:${var.region}:${data.aws_caller_identity.current.account_id}"
  # The network the cluster and the functions share: created here (create_network) or the operator's.
  vpc_id                    = var.create_network ? module.network[0].vpc_id : var.vpc_id
  subnet_ids                = var.create_network ? module.network[0].subnet_ids : var.subnet_ids
  client_security_group_ids = var.create_network ? [module.network[0].function_security_group_id] : var.client_security_group_ids
  # Exactly two ARNs, no wildcard: the cluster and its IAM user (verify the forms).
  connect_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["memorydb:Connect"]
      Resource = ["${local.arn_prefix}:cluster/${local.cluster_name}", "${local.arn_prefix}:user/${local.user_name}"]
    }]
  })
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
  name        = "${local.cluster_name}-server"
  description = "errtraq KV cluster: port 6379 from the function security groups only"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "${local.cluster_name}-server" })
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
resource "aws_memorydb_subnet_group" "this" {
  name        = "${local.cluster_name}-subnets"
  description = "errtraq KV (${var.name})"
  subnet_ids  = local.subnet_ids
  tags        = var.tags
}
resource "aws_memorydb_user" "iam" {
  user_name     = local.user_name
  access_string = local.access_string
  authentication_mode {
    type = "iam"
  }
  tags = var.tags
}
# A cluster must have an ACL; the built-in open-access ACL is incompatible with IAM users (verify).
resource "aws_memorydb_acl" "this" {
  name       = local.acl_name
  user_names = [aws_memorydb_user.iam.user_name]
  tags       = var.tags
}
resource "aws_memorydb_cluster" "this" {
  name                     = local.cluster_name
  description              = "errtraq KV (${var.name})"
  engine                   = "valkey"
  engine_version           = var.engine_version
  node_type                = var.node_type
  num_shards               = var.num_shards
  num_replicas_per_shard   = var.num_replicas_per_shard
  acl_name                 = aws_memorydb_acl.this.name
  subnet_group_name        = aws_memorydb_subnet_group.this.name
  security_group_ids       = [aws_security_group.server.id]
  tls_enabled              = true
  data_tiering             = false
  snapshot_retention_limit = var.snapshot_retention_limit
  kms_key_arn              = var.kms_key_arn
  tags                     = var.tags
  # TODO(kv-durable): a backend persistence flag (MemoryDB is durable via its Multi-AZ transaction log) is declared by the descriptor once the durable-KV group lands.
}
