variable "name" {
  type        = string
  description = "Stack name used as the Hyperdrive configuration name prefix."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "account_id" {
  type        = string
  description = "Cloudflare account identifier (32 hexadecimal characters) that owns the configuration."
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account identifier."
  }
}
variable "origin_host" {
  type        = string
  description = "Hostname of the MySQL server Hyperdrive connects to (a public DNS name or IP address: Hyperdrive reaches the origin over the Internet)."
  validation {
    condition     = can(regex("^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$", var.origin_host)) && !strcontains(var.origin_host, "..")
    error_message = "origin_host must be a DNS name or IP address (letters, digits, dots and hyphens, at most 253 characters)."
  }
}
variable "origin_port" {
  type        = number
  description = "TCP port of the MySQL server."
  default     = 3306
  validation {
    condition     = var.origin_port >= 1 && var.origin_port <= 65535 && floor(var.origin_port) == var.origin_port
    error_message = "origin_port must be an integer between 1 and 65535."
  }
}
variable "origin_database" {
  type        = string
  description = "Name of the MySQL database (schema) the store lives in."
  validation {
    condition     = length(var.origin_database) >= 1 && length(var.origin_database) <= 64
    error_message = "origin_database must be 1-64 characters."
  }
}
variable "origin_user" {
  type        = string
  description = "MySQL user Hyperdrive connects as. It is the one database user of every Worker that holds the binding; give it the privileges the store needs and no more."
  validation {
    condition     = length(var.origin_user) >= 1 && length(var.origin_user) <= 32
    error_message = "origin_user must be 1-32 characters (the MySQL user name limit)."
  }
}
variable "origin_password" {
  type        = string
  description = "Password of origin_user. Pass it as a sensitive variable (for example TF_VAR_origin_password through the stack's variable); it is never part of a stack file. The provider keeps it in the Terraform state, so protect the state like a secret store."
  sensitive   = true
  validation {
    condition     = length(var.origin_password) >= 1
    error_message = "origin_password must not be empty."
  }
}
variable "origin_connection_limit" {
  type        = number
  description = "Maximum connections Hyperdrive opens to the origin (5 to the plan's limit); null keeps the Cloudflare default. Keep it below the server's max_connections."
  default     = null
  validation {
    condition     = var.origin_connection_limit == null || (coalesce(var.origin_connection_limit, 5) >= 5 && floor(coalesce(var.origin_connection_limit, 5)) == coalesce(var.origin_connection_limit, 5))
    error_message = "origin_connection_limit must be null or an integer of at least 5 (Hyperdrive's floor)."
  }
}
