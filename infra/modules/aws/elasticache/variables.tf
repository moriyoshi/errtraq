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
variable "vpc_id" {
  type        = string
  description = "The operator's VPC; the cache's security group is created in it."
  validation {
    condition     = can(regex("^vpc-[a-f0-9]{8}([a-f0-9]{9})?$", var.vpc_id))
    error_message = "vpc_id must be a VPC id."
  }
}
variable "subnet_ids" {
  type        = list(string)
  description = "Subnets the cache is placed in; two or more availability zones (verify)."
  validation {
    condition     = length(var.subnet_ids) >= 1 && length(var.subnet_ids) <= 16 && alltrue([for id in var.subnet_ids : can(regex("^subnet-[a-f0-9]{8}([a-f0-9]{9})?$", id))])
    error_message = "subnet_ids must list 1-16 subnet ids."
  }
}
variable "client_security_group_ids" {
  type        = list(string)
  description = "Security groups of the functions that connect; each may reach the cache on port 6379 and nothing else."
  validation {
    condition     = length(var.client_security_group_ids) >= 1 && length(var.client_security_group_ids) <= 5 && alltrue([for id in var.client_security_group_ids : can(regex("^sg-[a-f0-9]{8}([a-f0-9]{9})?$", id))])
    error_message = "client_security_group_ids must list 1-5 security group ids; there is no open ingress."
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
