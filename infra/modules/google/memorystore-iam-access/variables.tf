variable "project" {
  type        = string
  description = "Project of the existing instance. Required and never defaulted."
  validation {
    condition     = can(regex("^[a-z][a-z0-9.:-]{4,60}[a-z0-9]$", var.project))
    error_message = "project must be a GCP project id."
  }
}
variable "region" {
  type        = string
  description = "Region of the existing instance. Required and never defaulted."
  validation {
    condition     = can(regex("^[a-z]+(-[a-z]+)?[0-9]+(-[a-z0-9]+)*$", var.region))
    error_message = "region must be a GCP region identifier."
  }
}
variable "instance_id" {
  type        = string
  description = "Id of the existing Memorystore for Valkey instance. The module never creates an instance."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,61}[a-z0-9]$", var.instance_id))
    error_message = "instance_id must be an instance id (4-63 lowercase letters, digits and hyphens; verify)."
  }
}
