variable "name" {
  type        = string
  description = "Prefix of the network, subnetwork, router and NAT names."
  validation {
    # "<name>-net" and "<name>-run" are 1-63 characters starting with a letter.
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "project" {
  type        = string
  description = "Project of the network; null uses the provider's project."
  default     = null
  validation {
    condition     = var.project == null ? true : can(regex("^[a-z][a-z0-9.:-]{4,60}[a-z0-9]$", var.project))
    error_message = "project must be a GCP project id."
  }
}
variable "region" {
  type        = string
  description = "Region of the subnetwork, the router and the NAT. Required and never defaulted; Cloud Run and the instance must run in it (verify)."
  validation {
    condition     = can(regex("^[a-z]+(-[a-z]+)?[0-9]+(-[a-z0-9]+)*$", var.region))
    error_message = "region must be a GCP region identifier."
  }
}
variable "subnet_cidr" {
  type        = string
  description = "IPv4 range of the one subnetwork: Cloud Run Direct VPC egress takes addresses from it per instance (a /26 is the smallest Cloud Run accepts, verify) and the Memorystore endpoints take a few more, so the default /24 leaves headroom (verify). Give it a range that does not overlap your other networks."
  default     = "10.43.0.0/24"
  validation {
    condition     = can(cidrhost(var.subnet_cidr, 0)) && tonumber(split("/", var.subnet_cidr)[1]) >= 16 && tonumber(split("/", var.subnet_cidr)[1]) <= 26
    error_message = "subnet_cidr must be an IPv4 CIDR block between /16 and /26."
  }
}
variable "nat" {
  type        = bool
  description = "Create a Cloud Router and a Cloud NAT gateway for the subnetwork so services with all-traffic egress (and the workloads that need the public internet) can leave the VPC. Off by default: Cloud NAT is billed by the hour while it exists plus per GB processed (verify the current prices). Without it, only Google APIs (Private Google Access) and the VPC itself are reachable from the subnetwork."
  default     = false
  validation {
    condition     = var.nat != null
    error_message = "nat must be true or false."
  }
}
