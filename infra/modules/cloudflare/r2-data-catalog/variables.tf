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
  description = "Cloudflare account identifier (32 hexadecimal characters) that owns the bucket and its catalog."
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account identifier."
  }
}
variable "protection" {
  type        = string
  description = "Production refuses to destroy the bucket and the catalog; disposable permits teardown (R2 still refuses to delete a bucket that holds objects)."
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
variable "catalog_uri" {
  type        = string
  description = "The catalog's Iceberg REST base URI when it differs from https://catalog.cloudflarestorage.com/<account>/<bucket>. Null uses that form, which is unverified until the owner-run probe (M6k0) confirms it."
  default     = null
  validation {
    condition     = var.catalog_uri == null || can(regex("^https://", coalesce(var.catalog_uri, "none")))
    error_message = "catalog_uri must be null or an https URL."
  }
}
variable "warehouse" {
  type        = string
  description = "The warehouse name when it differs from <account>_<bucket>. Null uses that form, which is unverified until the owner-run probe (M6k0) confirms it."
  default     = null
}
