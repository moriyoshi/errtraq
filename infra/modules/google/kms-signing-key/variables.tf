variable "project_id" {
  type        = string
  description = "Project that owns the key ring. Required and never defaulted."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a GCP project id."
  }
}
variable "location" {
  type        = string
  description = "Key ring location (a region or multi-region). Required and never defaulted; a key ring cannot move or be deleted."
  validation {
    condition     = can(regex("^[a-z]+(-[a-z]+[0-9]+)?$", var.location))
    error_message = "location must be a region such as europe-west1 or a multi-region such as europe."
  }
}
variable "name" {
  type        = string
  description = "Stack name used as the key ring and key name prefix."
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$", var.name))
    error_message = "name must contain 1-40 letters, digits, or hyphens and start with a letter or digit."
  }
}
variable "labels" {
  type        = map(string)
  description = "Labels applied to the key."
  default     = {}
}
variable "protection_level" {
  type        = string
  description = "SOFTWARE (default) or HSM; the key never leaves Cloud KMS either way."
  default     = "SOFTWARE"
  validation {
    condition     = contains(["SOFTWARE", "HSM"], var.protection_level)
    error_message = "protection_level must be SOFTWARE or HSM."
  }
}
variable "destroy_scheduled_duration" {
  type        = string
  description = "How long a destroyed key version stays recoverable, in seconds with an s suffix (at least 86400s). Destroying it invalidates every token it signed. Fixed at key creation."
  default     = "2592000s"
  validation {
    condition     = can(regex("^[0-9]+s$", var.destroy_scheduled_duration)) && tonumber(trimsuffix(var.destroy_scheduled_duration, "s")) >= 86400
    error_message = "destroy_scheduled_duration must be at least 86400s."
  }
}
