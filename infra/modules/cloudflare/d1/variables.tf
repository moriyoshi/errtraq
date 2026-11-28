variable "name" {
  type        = string
  description = "Stack name used as the database name prefix."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name))
    error_message = "name must be 1-40 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "account_id" {
  type        = string
  description = "Cloudflare account identifier (32 hexadecimal characters) that owns the database."
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account identifier."
  }
}
variable "purpose" {
  type        = string
  description = "Whether this database serves the active store or the KV port."
  default     = "store"
  validation {
    condition     = contains(["store", "kv"], var.purpose)
    error_message = "purpose must be store or kv."
  }
}
variable "protection" {
  type        = string
  description = "Production refuses to destroy the database; disposable permits teardown with its data."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
variable "primary_location_hint" {
  type        = string
  description = "Region hint for the primary database (wnam, enam, weur, eeur, apac, oc). Null lets Cloudflare place it near the creator. It is not changed after creation."
  default     = null
  validation {
    condition     = var.primary_location_hint == null || contains(["wnam", "enam", "weur", "eeur", "apac", "oc"], coalesce(var.primary_location_hint, "none"))
    error_message = "primary_location_hint must be null or one of wnam, enam, weur, eeur, apac, oc."
  }
}
variable "jurisdiction" {
  type        = string
  description = "Jurisdiction (eu, fedramp, us) that restricts where the database runs and stores data; the location hint is ignored when set. Null means unrestricted."
  default     = null
  validation {
    condition     = var.jurisdiction == null || contains(["eu", "fedramp", "us"], coalesce(var.jurisdiction, "none"))
    error_message = "jurisdiction must be null or one of eu, fedramp, us."
  }
}
