variable "resource_id" {
  type        = string
  description = "DbiResourceId, Aurora cluster resource ID, or RDS Proxy resource ID."
  validation {
    condition     = can(regex("^(db|cluster|prx)-[A-Za-z0-9]+$", var.resource_id))
    error_message = "resource_id must be a database, cluster, or proxy resource ID without wildcards."
  }
}
variable "database_user" {
  type        = string
  description = "Exact database user (PostgreSQL or MySQL; the dbuser ARN does not depend on the engine) authorized to connect."
  validation {
    condition     = can(regex("^[A-Za-z_][A-Za-z0-9_.@-]{0,62}$", var.database_user))
    error_message = "database_user must be a safe PostgreSQL or MySQL user name without IAM wildcards."
  }
}
variable "region" {
  type        = string
  description = "AWS region containing the database or proxy."
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$", var.region))
    error_message = "region must be an AWS region identifier."
  }
}
variable "role_users" {
  type        = map(string)
  description = "Optional database user per errtraq role (the key is the role). Each gets its own rds-db:connect policy naming that user alone, delivered only to the function that hosts exactly that role; database_user remains the schema owner for the bootstrap and multi-role functions."
  default     = {}
  validation {
    condition     = alltrue([for role, user in var.role_users : can(regex("^[a-z][a-z0-9-]{0,31}$", role)) && can(regex("^[A-Za-z_][A-Za-z0-9_.@-]{0,62}$", user))])
    error_message = "role_users must map role names to safe PostgreSQL or MySQL user names without IAM wildcards."
  }
  validation {
    condition     = length(distinct(concat([var.database_user], values(var.role_users)))) == length(var.role_users) + 1
    error_message = "role_users must be distinct from each other and from database_user."
  }
}
