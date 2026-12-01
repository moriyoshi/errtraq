# The owner's lakekeeper-firestore catalog (Lakekeeper with a Firestore store) as a private Cloud Run
# service: the Iceberg REST catalog of the GCP archive tier (D9). The catalog has no access control of its
# own (the allow-all authorizer), so Cloud Run IAM is the only gate: run.invoker goes to the archive and api
# service accounts through the `invoke` policy document (bound by cloud-run-app) and to var.invokers.
# The warehouse and the events table are not created here: the archive engine bootstraps the catalog and
# creates the warehouse and table at first use (see README), as it creates the table on S3 Tables.
locals {
  database_id   = coalesce(var.database_id, "${var.name}-catalog")
  service_name  = "${var.name}-catalog"
  bucket_name   = "${var.name}-${var.project_id}-archive"
  production    = var.protection == "production"
  role_prefix   = "${replace(var.name, "-", "_")}_archive"
  indexes_file  = jsondecode(coalesce(var.indexes_json, file("${path.module}/indexes.json")))
  ingress       = { all = "INGRESS_TRAFFIC_ALL", internal = "INGRESS_TRAFFIC_INTERNAL_ONLY" }
  catalog_agent = "serviceAccount:${google_service_account.catalog.email}"
  # Keyed by collection and fields, which identify an index, so reordering never replaces one.
  indexes = {
    for index in local.indexes_file.indexes :
    join("|", concat([index.collectionGroup], [for field in index.fields : "${field.fieldPath}:${try(field.order, field.arrayConfig)}"])) => index
  }
  fields = {
    for override in local.indexes_file.fieldOverrides : "${override.collectionGroup}/${override.fieldPath}" => override
  }
  # The data plane of the native archive engine: whole-object put, range get, head, ascending list, delete.
  permissions = {
    read   = ["storage.objects.get", "storage.objects.list"]
    write  = ["storage.objects.create", "storage.objects.delete"]
    delete = ["storage.objects.delete"]
  }
  bucket_resource  = "projects/_/buckets/${local.bucket_name}"
  service_resource = "projects/${var.project_id}/locations/${var.location}/services/${local.service_name}"
  role_names = {
    for capability in keys(local.permissions) : capability => "projects/${google_project_iam_custom_role.capability[capability].project}/roles/${google_project_iam_custom_role.capability[capability].role_id}"
  }
  invoker = { role = "roles/run.invoker", resource = local.service_resource }
  # Every read of the archive goes through the catalog (it names the files), so the `read` capability, which the
  # archive and api roles both hold, also carries run.invoker on the catalog service; write and delete add only
  # bucket access. The `invoke` document is the same grant on its own, for any other caller.
  policies = merge(
    {
      for capability in keys(local.permissions) : capability => {
        primary = jsonencode(concat([{ role = local.role_names[capability], resource = local.bucket_resource }], capability == "read" ? [local.invoker] : []))
      }
    },
    { invoke = { primary = jsonencode([local.invoker]) } },
  )
}
# --- Firestore: a database of its own, so the indexes and the TTL policy never mix with the store's ---
resource "google_firestore_database" "catalog" {
  project                           = var.project_id
  name                              = local.database_id
  location_id                       = var.location
  type                              = "FIRESTORE_NATIVE"
  database_edition                  = "STANDARD"
  concurrency_mode                  = "PESSIMISTIC"
  app_engine_integration_mode       = "DISABLED"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_DISABLED"
  delete_protection_state           = local.production ? "DELETE_PROTECTION_ENABLED" : "DELETE_PROTECTION_DISABLED"
  deletion_policy                   = local.production ? "ABANDON" : "DELETE"
}
resource "google_firestore_index" "catalog" {
  for_each    = local.indexes
  project     = var.project_id
  database    = google_firestore_database.catalog.name
  collection  = each.value.collectionGroup
  query_scope = each.value.queryScope
  dynamic "fields" {
    for_each = each.value.fields
    content {
      field_path   = fields.value.fieldPath
      order        = try(fields.value.order, null)
      array_config = try(fields.value.arrayConfig, null)
    }
  }
  timeouts {
    create = "60m"
  }
}
# Exemptions from single-field indexing (an empty index_config) and the TTL policy on idempotency records.
resource "google_firestore_field" "catalog" {
  for_each   = local.fields
  project    = var.project_id
  database   = google_firestore_database.catalog.name
  collection = each.value.collectionGroup
  field      = each.value.fieldPath
  dynamic "index_config" {
    for_each = length(each.value.indexes) == 0 ? [1] : []
    content {}
  }
  dynamic "ttl_config" {
    for_each = try(each.value.ttl, false) ? [1] : []
    content {}
  }
}
# --- The warehouse bucket: no versioning and no soft delete, so an erasure removes the only copy ---
resource "google_storage_bucket" "warehouse" {
  name                        = local.bucket_name
  project                     = var.project_id
  location                    = var.location
  labels                      = var.labels
  force_destroy               = !local.production
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  versioning {
    enabled = false
  }
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  lifecycle {
    precondition {
      condition     = can(regex("^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$", local.bucket_name))
      error_message = "The derived bucket name must be a valid GCS bucket name (the project id must not contain a domain prefix)."
    }
  }
}
resource "google_project_iam_custom_role" "capability" {
  for_each    = local.permissions
  project     = var.project_id
  role_id     = "${local.role_prefix}_${each.key}"
  title       = "errtraq ${var.name} archive ${each.key}"
  description = "Object permissions for the errtraq ${each.key} capability on the ${var.name} archive warehouse bucket."
  permissions = each.value
}
# --- The catalog's own identity ---
resource "google_service_account" "catalog" {
  project      = var.project_id
  account_id   = local.service_name
  display_name = "errtraq ${var.name} Lakekeeper catalog"
}
resource "google_project_iam_member" "catalog_datastore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = local.catalog_agent
  condition {
    title       = "errtraq ${var.name} catalog database"
    description = "Limits the grant to the ${local.database_id} database."
    expression  = "resource.name == \"projects/${var.project_id}/databases/${local.database_id}\""
  }
}
# Table data and metadata, and the check object Lakekeeper writes when a warehouse is created.
resource "google_storage_bucket_iam_member" "catalog_objects" {
  bucket = google_storage_bucket.warehouse.name
  role   = "roles/storage.objectUser"
  member = local.catalog_agent
}
# --- The private service ---
resource "google_cloud_run_v2_service" "catalog" {
  project             = var.project_id
  location            = var.location
  name                = local.service_name
  labels              = var.labels
  ingress             = local.ingress[var.ingress]
  deletion_protection = local.production
  template {
    service_account = google_service_account.catalog.email
    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }
    containers {
      image = var.image
      args  = ["serve"]
      ports {
        container_port = 8181
      }
      # Between requests the server runs its task queues and listens to the cache change log.
      resources {
        cpu_idle = false
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }
      env {
        name  = "LAKEKEEPER__FIRESTORE__PROJECT_ID"
        value = var.project_id
      }
      env {
        name  = "LAKEKEEPER__FIRESTORE__DATABASE_ID"
        value = google_firestore_database.catalog.name
      }
      env {
        name  = "LAKEKEEPER__ENABLE_GCP_SYSTEM_CREDENTIALS"
        value = "true"
      }
      startup_probe {
        http_get {
          path = "/health"
          port = 8181
        }
        period_seconds    = 5
        failure_threshold = 24
      }
    }
  }
  depends_on = [
    google_project_iam_member.catalog_datastore,
    google_storage_bucket_iam_member.catalog_objects,
    google_firestore_index.catalog,
    google_firestore_field.catalog,
  ]
}
resource "google_cloud_run_v2_service_iam_member" "invoker" {
  for_each = toset(var.invokers)
  project  = var.project_id
  location = var.location
  name     = google_cloud_run_v2_service.catalog.name
  role     = "roles/run.invoker"
  member   = each.value
}
