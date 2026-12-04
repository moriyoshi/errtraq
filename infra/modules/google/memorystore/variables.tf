variable "name" {
  type        = string
  description = "Stack name; prefix of the instance and connection policy ids."
  validation {
    # The instance id is "<name>-kv": 4-63 lowercase characters starting with a letter (verify).
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "labels" {
  type        = map(string)
  description = "Labels applied to the instance."
  validation {
    condition     = alltrue([for key, value in var.labels : can(regex("^[a-z][a-z0-9_-]{0,62}$", key)) && can(regex("^[a-z0-9_-]{0,63}$", value))])
    error_message = "Label keys and values must be lowercase GCP labels."
  }
}
variable "project" {
  type        = string
  description = "Project of the instance and the IAM grants; null uses the provider's project."
  default     = null
  validation {
    condition     = var.project == null ? true : can(regex("^[a-z][a-z0-9.:-]{4,60}[a-z0-9]$", var.project))
    error_message = "project must be a GCP project id."
  }
}
variable "region" {
  type        = string
  description = "Region of the instance. Required and never defaulted; Cloud Run must run in the same region (verify)."
  validation {
    condition     = can(regex("^[a-z]+(-[a-z]+)?[0-9]+(-[a-z0-9]+)*$", var.region))
    error_message = "region must be a GCP region identifier."
  }
}
variable "create_network" {
  type        = bool
  description = "Create the VPC with ../private-network (a custom-mode network and one subnetwork with Private Google Access, no firewall rule, no Cloud NAT unless network_nat) instead of using network and subnetwork, which must then be left unset. The platform takes the network from the network and subnetwork outputs."
  default     = false
  validation {
    condition     = var.create_network != null
    error_message = "create_network must be true or false."
  }
}
variable "network_cidr" {
  type        = string
  description = "IPv4 range of the created subnetwork (create_network only): Cloud Run Direct VPC egress takes addresses from it per instance and the instance's endpoints take a few more (verify)."
  default     = "10.43.0.0/24"
  validation {
    condition     = can(cidrhost(var.network_cidr, 0)) && tonumber(split("/", var.network_cidr)[1]) >= 16 && tonumber(split("/", var.network_cidr)[1]) <= 26
    error_message = "network_cidr must be an IPv4 CIDR block between /16 and /26."
  }
}
variable "network_nat" {
  type        = bool
  description = "Add a Cloud Router and Cloud NAT to the created network (create_network only). Off by default: Cloud NAT is billed by the hour plus per GB (verify), and without it a service whose traffic goes through the VPC (all-traffic egress) has no internet access (alert webhooks, OIDC JWKS fetches, any external API)."
  default     = false
  validation {
    condition     = var.network_nat != null
    error_message = "network_nat must be true or false."
  }
}
variable "network" {
  type        = string
  description = "The operator's VPC network (the one Cloud Run's Direct VPC egress uses): a name, or projects/<project>/global/networks/<name>. Leave unset with create_network."
  default     = null
  validation {
    condition     = var.network == null ? true : can(regex("^([a-z]([-a-z0-9]{0,61}[a-z0-9])?|projects/[a-z][a-z0-9.:-]{4,60}[a-z0-9]/global/networks/[a-z]([-a-z0-9]{0,61}[a-z0-9])?)$", var.network))
    error_message = "network must be a network name or projects/<project>/global/networks/<name>."
  }
}
variable "subnetwork" {
  type        = string
  description = "Subnetwork of that network and region: the instance's private endpoint address comes from it. A name, or projects/<project>/regions/<region>/subnetworks/<name>. Leave unset with create_network."
  default     = null
  validation {
    condition     = var.subnetwork == null ? true : can(regex("^([a-z]([-a-z0-9]{0,61}[a-z0-9])?|projects/[a-z][a-z0-9.:-]{4,60}[a-z0-9]/regions/[a-z0-9-]+/subnetworks/[a-z]([-a-z0-9]{0,61}[a-z0-9])?)$", var.subnetwork))
    error_message = "subnetwork must be a subnetwork name or projects/<project>/regions/<region>/subnetworks/<name>."
  }
}
variable "create_connection_policy" {
  type        = bool
  description = "Create the Private Service Connect service connection policy (service class gcp-memorystore) on the network and region. Set false when the operator already has one: a second policy for the same network, region and class is rejected (verify)."
  default     = true
}
variable "shard_count" {
  type        = number
  description = "Number of shards (cluster mode). 1 is the smallest instance (verify the allowed range for the node type)."
  default     = 1
  validation {
    condition     = var.shard_count >= 1 && var.shard_count <= 250 && floor(var.shard_count) == var.shard_count
    error_message = "shard_count must be a whole number from 1 to 250 (verify the upper bound)."
  }
}
variable "replica_count" {
  type        = number
  description = "Replicas per shard; 0 is cheapest and has no failover (the KV holds expiring data)."
  default     = 0
  validation {
    condition     = var.replica_count >= 0 && var.replica_count <= 5 && floor(var.replica_count) == var.replica_count
    error_message = "replica_count must be a whole number from 0 to 5."
  }
}
variable "node_type" {
  type        = string
  description = "Node type, the main cost driver (verify the names: SHARED_CORE_NANO, STANDARD_SMALL, HIGHMEM_MEDIUM, HIGHMEM_XLARGE)."
  default     = "SHARED_CORE_NANO"
  validation {
    condition     = contains(["SHARED_CORE_NANO", "STANDARD_SMALL", "HIGHMEM_MEDIUM", "HIGHMEM_XLARGE"], var.node_type)
    error_message = "node_type must be SHARED_CORE_NANO, STANDARD_SMALL, HIGHMEM_MEDIUM or HIGHMEM_XLARGE (verify)."
  }
}
variable "engine_version" {
  type        = string
  description = "Valkey engine version. The counter script needs PEXPIRE ... NX (7.0 or later behaviour); (verify) the identifiers the API offers."
  default     = "VALKEY_8_0"
  validation {
    condition     = contains(["VALKEY_7_2", "VALKEY_8_0"], var.engine_version)
    error_message = "engine_version must be VALKEY_7_2 or VALKEY_8_0 (verify)."
  }
}
variable "persistence_mode" {
  type        = string
  description = "Persistence of the instance: DISABLED (the default, a cache: a restart or failover loses the data), RDB (periodic snapshots; writes since the last snapshot are lost on a failure) or AOF (an append-only log; with append_fsync EVERY_SEC at most about a second of writes is lost, with ALWAYS none). RDB and AOF are exclusive in the provider's persistence_config. Turn it on only to use the instance as the durable KV group (verify the behaviour on a failover with no replica)."
  default     = "DISABLED"
  validation {
    condition     = contains(["DISABLED", "RDB", "AOF"], var.persistence_mode)
    error_message = "persistence_mode must be DISABLED, RDB or AOF."
  }
}
variable "rdb_snapshot_period" {
  type        = string
  description = "Period between RDB snapshots (persistence_mode RDB only): ONE_HOUR, SIX_HOURS, TWELVE_HOURS or TWENTY_FOUR_HOURS. Null leaves the provider's default (verify what it is)."
  default     = null
  validation {
    condition     = var.rdb_snapshot_period == null ? true : (var.persistence_mode == "RDB" && contains(["ONE_HOUR", "SIX_HOURS", "TWELVE_HOURS", "TWENTY_FOUR_HOURS"], var.rdb_snapshot_period))
    error_message = "rdb_snapshot_period applies to persistence_mode RDB only and must be ONE_HOUR, SIX_HOURS, TWELVE_HOURS or TWENTY_FOUR_HOURS."
  }
}
variable "aof_append_fsync" {
  type        = string
  description = "When AOF writes reach disk (persistence_mode AOF only): NEVER, EVERY_SEC or ALWAYS. Null leaves the provider's default (verify what it is)."
  default     = null
  validation {
    condition     = var.aof_append_fsync == null ? true : (var.persistence_mode == "AOF" && contains(["NEVER", "EVERY_SEC", "ALWAYS"], var.aof_append_fsync))
    error_message = "aof_append_fsync applies to persistence_mode AOF only and must be NEVER, EVERY_SEC or ALWAYS."
  }
}
