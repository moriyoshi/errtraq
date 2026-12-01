variable "name" {
  type        = string
  description = "Stack name used as the resource name prefix."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,19}$", var.name))
    error_message = "name must be 1-20 lowercase letters, digits or hyphens and start with a letter."
  }
}
variable "project_id" {
  type        = string
  description = "Project that owns the catalog. Required and never defaulted."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a GCP project id."
  }
}
variable "location" {
  type        = string
  description = "Region of the Firestore database, the warehouse bucket and the Cloud Run service. Required and never defaulted: the database and the bucket cannot move."
  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]+$", var.location))
    error_message = "location must be a single region identifier such as europe-west1."
  }
}
variable "labels" {
  type        = map(string)
  description = "Labels applied to the bucket and the service."
  default     = {}
  validation {
    condition     = alltrue([for key, value in var.labels : can(regex("^[a-z][a-z0-9_-]{0,62}$", key)) && can(regex("^[a-z0-9_-]{0,63}$", value))])
    error_message = "Label keys and values must follow GCP label rules (lowercase letters, digits, underscores, hyphens)."
  }
}
variable "protection" {
  type        = string
  description = "Production keeps the database and the bucket on destroy (delete protection, abandoned database, no force_destroy); disposable permits teardown with their data."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
variable "image" {
  type        = string
  description = "The released lakekeeper-firestore image in the project's Artifact Registry (build it with the catalog repository's deploy/cloudbuild.yaml). Pinned: a sha256 digest, or a tag that is not latest."
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]*(:[0-9]+)?/[a-z0-9][a-z0-9._/-]*(@sha256:[a-f0-9]{64}|:[A-Za-z0-9_][A-Za-z0-9._-]{0,127})$", var.image)) && !endswith(var.image, ":latest")
    error_message = "image must be a registry path pinned by a sha256 digest or a tag other than latest."
  }
}
variable "warehouse_name" {
  type        = string
  description = "Name of the Lakekeeper warehouse the archive role creates at first use."
  default     = "errtraq"
  validation {
    condition     = can(regex("^[A-Za-z][A-Za-z0-9_-]{0,62}$", var.warehouse_name))
    error_message = "warehouse_name must start with a letter and use letters, digits, underscores or hyphens."
  }
}
variable "key_prefix" {
  type        = string
  description = "Object key prefix of the warehouse inside the bucket (the storage profile's key-prefix)."
  default     = "warehouse"
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", var.key_prefix))
    error_message = "key_prefix must be one path segment without slashes."
  }
}
variable "namespace" {
  type        = string
  description = "Iceberg namespace that holds the events table (created by the archive engine, not by Terraform)."
  default     = "errtraq"
  validation {
    condition     = can(regex("^[A-Za-z_][A-Za-z0-9_]*$", var.namespace))
    error_message = "namespace must be a valid Iceberg identifier."
  }
}
variable "ingress" {
  type        = string
  description = "Cloud Run ingress. all: reachable from the internet but gated by run.invoker (the catalog has no access control of its own); internal: only from the project's VPC, which needs Direct VPC egress on the callers."
  default     = "all"
  validation {
    condition     = contains(["all", "internal"], var.ingress)
    error_message = "ingress must be all or internal."
  }
}
variable "invokers" {
  type        = list(string)
  description = "Named principals (user:, group:, serviceAccount:) that may call the catalog besides the roles' service accounts, which the invoke policy document grants."
  default     = []
  validation {
    condition     = alltrue([for member in var.invokers : can(regex("^(user|group|serviceAccount):[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$", member))])
    error_message = "invokers must be user:, group: or serviceAccount: members; a public member would expose a catalog that has no access control of its own."
  }
}
variable "min_instances" {
  type        = number
  description = "At least 1 keeps the catalog's task queues and cache change log running between requests."
  default     = 1
  validation {
    condition     = var.min_instances >= 1 && floor(var.min_instances) == var.min_instances
    error_message = "min_instances must be a positive integer."
  }
}
variable "max_instances" {
  type        = number
  description = "Several instances are safe: tasks are claimed in transactions and caches follow the change log."
  default     = 3
  validation {
    condition     = var.max_instances >= 1 && floor(var.max_instances) == var.max_instances
    error_message = "max_instances must be a positive integer."
  }
}
variable "database_id" {
  type        = string
  description = "Exact Firestore database id for the catalog; null derives <name>-catalog."
  default     = null
  validation {
    condition     = var.database_id == null ? true : can(regex("^[a-z][a-z0-9-]{2,61}[a-z0-9]$", var.database_id))
    error_message = "database_id must be 4-63 lowercase letters, digits or hyphens starting with a letter."
  }
}
variable "indexes_json" {
  type        = string
  description = "Contents of the catalog's firestore.indexes.json for the image in use (the output of `lakekeeper-firestore search indexes`, no collection prefix); null uses the copy shipped in this module."
  default     = null
}
