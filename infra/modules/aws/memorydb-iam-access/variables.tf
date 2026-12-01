variable "cluster_name" {
  type        = string
  description = "Name of the existing MemoryDB cluster the IAM token is signed for."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.cluster_name))
    error_message = "cluster_name must be a cluster name without wildcards."
  }
}
variable "user_name" {
  type        = string
  description = "Exact IAM-authenticated MemoryDB user authorized to connect (its id equals its name, verify)."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.user_name))
    error_message = "user_name must be a user name without wildcards."
  }
}
variable "region" {
  type        = string
  description = "AWS region containing the cluster."
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$", var.region))
    error_message = "region must be an AWS region identifier."
  }
}
