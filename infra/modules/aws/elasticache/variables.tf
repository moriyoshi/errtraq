variable "name" {
  type        = string
  description = "Stack name; prefix of the cache, user, user group and security group names."
  validation {
    # The longest derived id is "<name>-kv-default"; ElastiCache ids are at most 40 characters (verify).
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}$", var.name))
    error_message = "name must be 1-29 lowercase letters, digits or hyphens and start with a letter (ElastiCache ids are at most 40 characters and lowercase, verify)."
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
  description = "AWS region of the cache; it names the ARNs of the connect policy."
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
  description = "The operator's VPC; the cache's security group is created in it. Leave unset with create_network."
  default     = null
  validation {
    condition     = var.vpc_id == null || can(regex("^vpc-[a-f0-9]{8}([a-f0-9]{9})?$", var.vpc_id))
    error_message = "vpc_id must be a VPC id."
  }
}
variable "subnet_ids" {
  type        = list(string)
  description = "Subnets the cache is placed in; two or more availability zones (verify). Leave empty with create_network."
  default     = []
  validation {
    condition     = var.create_network ? length(var.subnet_ids) == 0 : (length(var.subnet_ids) >= 1 && length(var.subnet_ids) <= 16 && alltrue([for id in var.subnet_ids : can(regex("^subnet-[a-f0-9]{8}([a-f0-9]{9})?$", id))]))
    error_message = "subnet_ids must list 1-16 subnet ids (and be empty with create_network)."
  }
}
variable "client_security_group_ids" {
  type        = list(string)
  description = "Security groups of the functions that connect; each may reach the cache on port 6379 and nothing else. Leave empty with create_network."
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
variable "kms_key_id" {
  type        = string
  description = "Customer-managed KMS key (id or ARN) for encryption at rest; null keeps the AWS-owned key. The key policy must let ElastiCache use it."
  default     = null
}
variable "max_data_gb" {
  type        = number
  description = "Upper bound of stored data in GB (a cost cap); null leaves it unlimited."
  default     = null
  validation {
    condition     = var.max_data_gb == null || (var.max_data_gb >= 1 && floor(var.max_data_gb) == var.max_data_gb)
    error_message = "max_data_gb must be a whole number of at least 1."
  }
}
variable "max_ecpu_per_second" {
  type        = number
  description = "Upper bound of ElastiCache Processing Units per second (a cost cap; the AWS minimum is 1000, verify); null leaves it unlimited."
  default     = null
  validation {
    condition     = var.max_ecpu_per_second == null || (var.max_ecpu_per_second >= 1000 && floor(var.max_ecpu_per_second) == var.max_ecpu_per_second)
    error_message = "max_ecpu_per_second must be a whole number of at least 1000."
  }
}
variable "major_engine_version" {
  type        = string
  description = "Valkey major version. The counter script needs PEXPIRE ... NX (7.0 or later); Valkey starts at 7.2 (verify)."
  default     = "8"
  validation {
    condition     = contains(["7", "8"], var.major_engine_version)
    error_message = "major_engine_version must be 7 or 8 (verify the versions ElastiCache Serverless offers)."
  }
}
variable "role_users" {
  type        = map(list(string))
  description = "Optional IAM user per errtraq role (the key is the role, the value the capabilities the role holds on the KV: read, write, delete). Each gets its own ACL limited to the commands those capabilities need, and its own elasticache:Connect policy (role-<role>.primary) naming that user alone, delivered only to the function that hosts exactly that role. The shared user remains for the bootstrap function and for functions that host several roles."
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
