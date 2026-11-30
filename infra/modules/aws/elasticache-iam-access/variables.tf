variable "cache_name" {
  type        = string
  description = "Name of the existing ElastiCache Serverless cache the IAM token is signed for."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.cache_name))
    error_message = "cache_name must be a serverless cache name without wildcards."
  }
}
variable "user_name" {
  type        = string
  description = "Exact IAM-authenticated cache user authorized to connect (its id equals its name, verify)."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.user_name))
    error_message = "user_name must be a cache user name without wildcards."
  }
}
variable "region" {
  type        = string
  description = "AWS region containing the cache."
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$", var.region))
    error_message = "region must be an AWS region identifier."
  }
}
