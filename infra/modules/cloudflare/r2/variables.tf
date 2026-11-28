variable "name" {
  type        = string
  description = "Stack name used as the bucket name prefix."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "account_id" {
  type        = string
  description = "Cloudflare account identifier (32 hexadecimal characters) that owns the bucket."
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account identifier."
  }
}
variable "protection" {
  type        = string
  description = "Production refuses to destroy the bucket; disposable permits teardown (R2 still refuses to delete a bucket that holds objects)."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
variable "location" {
  type        = string
  description = "Location hint (apac, eeur, enam, weur, wnam, oc). Best effort, and honored only the first time a bucket of that name is created. Null lets Cloudflare choose."
  default     = null
  validation {
    condition     = var.location == null || contains(["apac", "eeur", "enam", "weur", "wnam", "oc"], coalesce(var.location, "none"))
    error_message = "location must be null or one of apac, eeur, enam, weur, wnam, oc."
  }
}
variable "jurisdiction" {
  type        = string
  description = "Jurisdiction (default, eu, fedramp, us) in which objects are guaranteed to be stored. Null means the provider default."
  default     = null
  validation {
    condition     = var.jurisdiction == null || contains(["default", "eu", "fedramp", "us"], coalesce(var.jurisdiction, "none"))
    error_message = "jurisdiction must be null or one of default, eu, fedramp, us."
  }
}
variable "storage_class" {
  type        = string
  description = "Storage class for newly uploaded objects (Standard or InfrequentAccess). Null means the provider default."
  default     = null
  validation {
    condition     = var.storage_class == null || contains(["Standard", "InfrequentAccess"], coalesce(var.storage_class, "none"))
    error_message = "storage_class must be null, Standard or InfrequentAccess."
  }
}
variable "raw_retention_days" {
  type        = number
  description = "Days before abandoned raw envelopes under envelopes/ expire; size this for the maximum recovery window."
  default     = 14
  validation {
    condition     = var.raw_retention_days >= 1 && floor(var.raw_retention_days) == var.raw_retention_days
    error_message = "raw_retention_days must be a positive integer."
  }
}
variable "artifact_chunk_retention_days" {
  type        = number
  description = "Days before uploaded but never assembled sourcemap chunks under artifacts/chunks/ expire."
  default     = 7
  validation {
    condition     = var.artifact_chunk_retention_days >= 1 && floor(var.artifact_chunk_retention_days) == var.artifact_chunk_retention_days
    error_message = "artifact_chunk_retention_days must be a positive integer."
  }
}
variable "record_claim_retention_days" {
  type        = number
  description = "Days before grouped-record claim checks under payloads/records/ expire. Kept at least 15 so the meaning matches the other blob modules (a queue redelivers for up to 14 days)."
  default     = 30
  validation {
    condition     = var.record_claim_retention_days >= 15 && floor(var.record_claim_retention_days) == var.record_claim_retention_days
    error_message = "record_claim_retention_days must be an integer of at least 15."
  }
}
variable "max_event_retention_days" {
  type        = number
  description = "Longest per-project event retention in the stack. Orphaned overflow payloads never expire before this plus overflow_orphan_margin_days."
  default     = 30
  validation {
    condition     = var.max_event_retention_days >= 1 && floor(var.max_event_retention_days) == var.max_event_retention_days
    error_message = "max_event_retention_days must be a positive integer."
  }
}
variable "overflow_orphan_margin_days" {
  type        = number
  description = "Days added to max_event_retention_days before orphaned overflow payloads expire."
  default     = 7
  validation {
    condition     = var.overflow_orphan_margin_days >= 1 && floor(var.overflow_orphan_margin_days) == var.overflow_orphan_margin_days
    error_message = "overflow_orphan_margin_days must be a positive integer."
  }
}
