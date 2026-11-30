variable "name" {
  type        = string
  description = "Prefix of every resource name and Name tag."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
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
variable "vpc_cidr" {
  type        = string
  description = "IPv4 range of the VPC; the private subnets and the optional public subnet are carved from it (a /20 slice each of a /16)."
  default     = "10.42.0.0/16"
  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && tonumber(split("/", var.vpc_cidr)[1]) >= 16 && tonumber(split("/", var.vpc_cidr)[1]) <= 20
    error_message = "vpc_cidr must be an IPv4 CIDR block between /16 and /20."
  }
}
variable "az_count" {
  type        = number
  description = "Number of availability zones, one private subnet each; ElastiCache needs at least two."
  default     = 2
  validation {
    condition     = var.az_count >= 2 && var.az_count <= 3 && floor(var.az_count) == var.az_count
    error_message = "az_count must be 2 or 3."
  }
}
variable "nat" {
  type        = bool
  description = "Create a public subnet, an internet gateway and ONE NAT gateway (in the first zone) so the private subnets can reach the internet. Off by default: a NAT gateway costs about 0.045 USD per hour (about 33 USD per month) plus 0.045 USD per GB processed, and one gateway is a single-zone dependency. Without it, functions in the subnets reach only the endpoints below and the VPC itself."
  default     = false
  validation {
    condition     = var.nat != null
    error_message = "nat must be true or false."
  }
}
variable "interface_endpoints" {
  type        = set(string)
  description = "AWS services reached through interface endpoints (private DNS on, one ENI per zone, billed hourly): the functions that hold the KV also call SQS (queue) and Secrets Manager (secrets). S3 and DynamoDB use free gateway endpoints and are always created."
  default     = ["sqs", "secretsmanager"]
  validation {
    condition     = alltrue([for service in var.interface_endpoints : can(regex("^[a-z0-9-]+$", service))])
    error_message = "interface_endpoints must be AWS service names such as sqs or secretsmanager."
  }
}
variable "cache_port" {
  type        = number
  description = "TCP port the functions may reach inside the VPC (the KV cache); the one egress rule besides HTTPS."
  default     = 6379
  validation {
    condition     = var.cache_port >= 1 && var.cache_port <= 65535 && floor(var.cache_port) == var.cache_port
    error_message = "cache_port must be a TCP port."
  }
}
