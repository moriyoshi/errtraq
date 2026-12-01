variable "name" {
  type        = string
  description = "Stack name; prefix of the cluster, user, ACL, subnet group and security group names."
  validation {
    # The longest derived id is "<name>-kv-subnets"; MemoryDB names are at most 40 characters (verify).
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}$", var.name))
    error_message = "name must be 1-29 lowercase letters, digits or hyphens and start with a letter (MemoryDB names are at most 40 characters and lowercase, verify)."
  }
}
variable "tags" {
  type        = map(string)
  description = "Tags applied to supported resources."
  validation {
    condition     = alltrue([for key in keys(var.tags) : length(key) > 0 && length(key) <= 128 && !startswith(lower(key), "aws:")])
    error_message = "Tag keys must be nonempty, at most 128 characters, and not start with aws:."
  }
}
variable "region" {
  type        = string
  description = "AWS region of the cluster; it names the ARNs of the connect policy."
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$", var.region))
    error_message = "region must be an AWS region identifier."
  }
}
variable "create_network" {
  type        = bool
  description = "Create the VPC with ../private-network (private subnets in two zones, gateway and interface endpoints, a security group for the functions, no NAT unless network_nat) instead of using vpc_id, subnet_ids and client_security_group_ids, which must then be left unset. The platform takes the network from the subnet_ids and client_security_group_ids outputs."
  default     = false
  validation {
    condition     = var.create_network != null
    error_message = "create_network must be true or false."
  }
}
variable "network_cidr" {
  type        = string
  description = "IPv4 range of the created VPC (create_network only)."
  default     = "10.42.0.0/16"
  validation {
    condition     = can(cidrhost(var.network_cidr, 0)) && tonumber(split("/", var.network_cidr)[1]) >= 16 && tonumber(split("/", var.network_cidr)[1]) <= 20
    error_message = "network_cidr must be an IPv4 CIDR block between /16 and /20."
  }
}
variable "network_nat" {
  type        = bool
  description = "Add one NAT gateway to the created VPC (create_network only). Off by default: it costs about 0.045 USD per hour plus per-GB charges, and without it the functions in the VPC have no internet egress (alert webhooks, OIDC JWKS fetches, any external API)."
  default     = false
  validation {
    condition     = var.network_nat != null
    error_message = "network_nat must be true or false."
  }
}
variable "vpc_id" {
  type        = string
  description = "The operator's VPC; the cluster's security group is created in it. Leave unset with create_network."
  default     = null
  validation {
    condition     = var.vpc_id == null || can(regex("^vpc-[a-f0-9]{8}([a-f0-9]{9})?$", var.vpc_id))
    error_message = "vpc_id must be a VPC id."
  }
}
variable "subnet_ids" {
  type        = list(string)
  description = "Subnets the cluster is placed in (its subnet group); two or more availability zones for a Multi-AZ cluster (verify). Leave empty with create_network."
  default     = []
  validation {
    condition     = var.create_network ? length(var.subnet_ids) == 0 : (length(var.subnet_ids) >= 1 && length(var.subnet_ids) <= 16 && alltrue([for id in var.subnet_ids : can(regex("^subnet-[a-f0-9]{8}([a-f0-9]{9})?$", id))]))
    error_message = "subnet_ids must list 1-16 subnet ids (and be empty with create_network)."
  }
}
variable "client_security_group_ids" {
  type        = list(string)
  description = "Security groups of the functions that connect; each may reach the cluster on port 6379 and nothing else. Leave empty with create_network."
  default     = []
  validation {
    condition     = var.create_network ? length(var.client_security_group_ids) == 0 : (length(var.client_security_group_ids) >= 1 && length(var.client_security_group_ids) <= 5 && alltrue([for id in var.client_security_group_ids : can(regex("^sg-[a-f0-9]{8}([a-f0-9]{9})?$", id))]))
    error_message = "client_security_group_ids must list 1-5 security group ids (and be empty with create_network); there is no open ingress."
  }
}
variable "key_prefix" {
  type        = string
  description = "Key prefix of the stack's keys. The IAM user's ACL then allows only keys that start with it; empty allows every key."
  default     = ""
  validation {
    condition     = can(regex("^[A-Za-z0-9:_./-]{0,64}$", var.key_prefix))
    error_message = "key_prefix must be at most 64 characters of letters, digits and : _ . / - (no ACL metacharacters)."
  }
}
variable "kms_key_arn" {
  type        = string
  description = "Customer-managed KMS key ARN for encryption at rest; null keeps the AWS-owned key. The key policy must let MemoryDB use it."
  default     = null
}
variable "node_type" {
  type        = string
  description = "Node type of every node. db.t4g.small is the smallest sensible one (verify the smallest MemoryDB offers and its price); nodes bill per hour whether used or not."
  default     = "db.t4g.small"
  validation {
    condition     = can(regex("^db\\.[a-z0-9]+\\.[a-z0-9]+$", var.node_type))
    error_message = "node_type must be a MemoryDB node type such as db.t4g.small."
  }
}
variable "num_shards" {
  type        = number
  description = "Number of shards. One is enough for the KV; more shards need the cluster client, which the adapter uses anyway."
  default     = 1
  validation {
    condition     = var.num_shards >= 1 && var.num_shards <= 500 && floor(var.num_shards) == var.num_shards
    error_message = "num_shards must be a whole number from 1 to 500."
  }
}
variable "num_replicas_per_shard" {
  type        = number
  description = "Replicas per shard. One keeps the data available across an availability-zone failure; zero is cheaper but a node failure then interrupts the KV (the data still survives in the transaction log, verify)."
  default     = 1
  validation {
    condition     = var.num_replicas_per_shard >= 0 && var.num_replicas_per_shard <= 5 && floor(var.num_replicas_per_shard) == var.num_replicas_per_shard
    error_message = "num_replicas_per_shard must be a whole number from 0 to 5."
  }
}
variable "snapshot_retention_limit" {
  type        = number
  description = "Days to keep automatic snapshots; 0 disables them. The Multi-AZ transaction log already makes acknowledged writes durable; snapshots add point-in-time restore."
  default     = 1
  validation {
    condition     = var.snapshot_retention_limit >= 0 && var.snapshot_retention_limit <= 35 && floor(var.snapshot_retention_limit) == var.snapshot_retention_limit
    error_message = "snapshot_retention_limit must be a whole number from 0 to 35."
  }
}
variable "engine_version" {
  type        = string
  description = "Valkey engine version. The counter script needs PEXPIRE ... NX (7.0 or later) and IAM authentication needs a recent engine (verify the versions MemoryDB offers for Valkey)."
  default     = "7.3"
  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+$", var.engine_version)) && tonumber(split(".", var.engine_version)[0]) >= 7
    error_message = "engine_version must be a Valkey version of 7.0 or later such as 7.3."
  }
}
variable "role_users" {
  type        = map(list(string))
  description = "Optional IAM user per errtraq role (the key is the role, the value the capabilities the role holds on the KV: read, write, delete). Each gets its own ACL limited to the commands those capabilities need, and its own memorydb:Connect policy (role-<role>.primary) naming that user alone, delivered only to the function that hosts exactly that role. The shared user remains for the bootstrap function and for functions that host several roles."
  default     = {}
  validation {
    condition     = alltrue([for role, capabilities in var.role_users : contains(["ingest", "consumer", "record", "notifier", "api", "cron", "archive"], role) && length(capabilities) >= 1 && length(distinct(capabilities)) == length(capabilities) && alltrue([for capability in capabilities : contains(["read", "write", "delete"], capability)])])
    error_message = "role_users must map errtraq roles (ingest, consumer, record, notifier, api, cron, archive) to distinct capabilities among read, write and delete."
  }
  validation {
    # The default user, the shared user and one per role must fit one user group (100, verify).
    condition     = length(var.role_users) <= 7
    error_message = "role_users has at most one entry per role."
  }
}
