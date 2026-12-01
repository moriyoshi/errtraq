mock_provider "google" {}
variables {
  name       = "example"
  project_id = "example-project"
  location   = "europe-west1"
  image      = "europe-west1-docker.pkg.dev/example-project/lakekeeper/lakekeeper-firestore:0.1.0"
  labels     = { app = "errtraq" }
  invokers   = ["user:operator@example.com"]
}
run "catalog_database_bucket_and_service" {
  command = apply
  assert {
    condition     = google_firestore_database.catalog.name == "example-catalog" && google_firestore_database.catalog.location_id == "europe-west1" && google_firestore_database.catalog.type == "FIRESTORE_NATIVE" && google_firestore_database.catalog.delete_protection_state == "DELETE_PROTECTION_ENABLED" && google_firestore_database.catalog.deletion_policy == "ABANDON" && google_firestore_database.catalog.point_in_time_recovery_enablement == "POINT_IN_TIME_RECOVERY_DISABLED"
    error_message = "The catalog gets a database of its own, delete-protected and abandoned on removal in production."
  }
  assert {
    condition     = length(google_firestore_index.catalog) == 34 && alltrue([for index in values(google_firestore_index.catalog) : index.database == "example-catalog" && index.query_scope == "COLLECTION" && length(index.fields) >= 2])
    error_message = "Every composite index of the catalog's firestore.indexes.json exists, on the catalog database."
  }
  assert {
    condition     = length(google_firestore_field.catalog) == 16 && length([for field in values(google_firestore_field.catalog) : field if length(field.ttl_config) == 1]) == 1 && google_firestore_field.catalog["idempotency_records/expire_at"].collection == "idempotency_records" && length(google_firestore_field.catalog["idempotency_records/expire_at"].ttl_config) == 1 && alltrue([for field in values(google_firestore_field.catalog) : length(field.index_config) == 1])
    error_message = "Every exemption exists and exactly the idempotency records expire."
  }
  assert {
    condition     = google_storage_bucket.warehouse.name == "example-example-project-archive" && google_storage_bucket.warehouse.uniform_bucket_level_access == true && google_storage_bucket.warehouse.public_access_prevention == "enforced" && google_storage_bucket.warehouse.force_destroy == false && google_storage_bucket.warehouse.versioning[0].enabled == false && google_storage_bucket.warehouse.soft_delete_policy[0].retention_duration_seconds == 0
    error_message = "The warehouse bucket is private, uniform, unversioned and without soft delete so erasure removes the only copy."
  }
  assert {
    condition     = google_cloud_run_v2_service.catalog.name == "example-catalog" && google_cloud_run_v2_service.catalog.ingress == "INGRESS_TRAFFIC_ALL" && google_cloud_run_v2_service.catalog.deletion_protection == true && google_cloud_run_v2_service.catalog.invoker_iam_disabled != true
    error_message = "The service is named after the stack, protected and keeps the run.invoker check."
  }
  assert {
    condition     = google_cloud_run_v2_service.catalog.template[0].service_account == google_service_account.catalog.email && google_cloud_run_v2_service.catalog.template[0].containers[0].image == var.image && google_cloud_run_v2_service.catalog.template[0].scaling[0].min_instance_count == 1 && google_cloud_run_v2_service.catalog.template[0].scaling[0].max_instance_count == 3 && google_cloud_run_v2_service.catalog.template[0].containers[0].resources[0].cpu_idle == false && google_cloud_run_v2_service.catalog.template[0].containers[0].ports[0].container_port == 8181
    error_message = "The service runs the pinned image as its own account, always on with CPU allocated."
  }
  assert {
    condition     = { for env in google_cloud_run_v2_service.catalog.template[0].containers[0].env : env.name => env.value } == { LAKEKEEPER__FIRESTORE__PROJECT_ID = "example-project", LAKEKEEPER__FIRESTORE__DATABASE_ID = "example-catalog", LAKEKEEPER__ENABLE_GCP_SYSTEM_CREDENTIALS = "true" }
    error_message = "The service points at the catalog database and uses its own identity for storage; no base URI is set."
  }
  assert {
    condition     = google_project_iam_member.catalog_datastore.role == "roles/datastore.user" && google_project_iam_member.catalog_datastore.condition[0].expression == "resource.name == \"projects/example-project/databases/example-catalog\"" && google_storage_bucket_iam_member.catalog_objects.role == "roles/storage.objectUser" && google_storage_bucket_iam_member.catalog_objects.bucket == "example-example-project-archive"
    error_message = "The catalog reaches only its database and its bucket."
  }
  assert {
    condition     = toset(keys(google_cloud_run_v2_service_iam_member.invoker)) == toset(["user:operator@example.com"]) && google_cloud_run_v2_service_iam_member.invoker["user:operator@example.com"].role == "roles/run.invoker"
    error_message = "Only the named operators may invoke the catalog besides the roles bound by the invoke document."
  }
  assert {
    condition = toset(keys(google_project_iam_custom_role.capability)) == toset(["read", "write", "delete"]) && alltrue([
      toset(google_project_iam_custom_role.capability["read"].permissions) == toset(["storage.objects.get", "storage.objects.list"]),
      toset(google_project_iam_custom_role.capability["write"].permissions) == toset(["storage.objects.create", "storage.objects.delete"]),
      toset(google_project_iam_custom_role.capability["delete"].permissions) == toset(["storage.objects.delete"]),
    ])
    error_message = "Each capability role carries exactly its object permissions."
  }
  assert {
    condition = alltrue([for capability in ["read", "write", "delete"] :
      jsondecode(output.policies[capability].primary) == concat([{
        role     = "projects/example-project/roles/example_archive_${capability}"
        resource = "projects/_/buckets/example-example-project-archive"
      }], capability == "read" ? [{ role = "roles/run.invoker", resource = "projects/example-project/locations/europe-west1/services/example-catalog" }] : [])
    ])
    error_message = "Every capability document grants its custom role on the warehouse bucket; only read adds run.invoker on the catalog service (every read goes through the catalog)."
  }
  assert {
    condition     = jsondecode(output.policies["invoke"].primary) == [{ role = "roles/run.invoker", resource = "projects/example-project/locations/europe-west1/services/example-catalog" }] && toset(keys(output.policies)) == toset(["read", "write", "delete", "invoke"]) && alltrue([for policies in values(output.policies) : toset(keys(policies)) == toset(["primary"])])
    error_message = "The invoke document grants run.invoker on the catalog service alone; the output follows the descriptor shape."
  }
  assert {
    condition     = output.warehouse == "errtraq" && output.key_prefix == "warehouse" && output.namespace == "errtraq" && output.bucket_name == "example-example-project-archive" && output.database_id == "example-catalog" && endswith(output.catalog_uri, "/catalog") && startswith(output.catalog_uri, output.service_url)
    error_message = "The outputs carry the warehouse, bucket, prefix, namespace and catalog URI the archive role needs."
  }
}
run "disposable_permits_teardown_and_internal_ingress" {
  command = apply
  variables {
    protection    = "disposable"
    ingress       = "internal"
    database_id   = "scratch-catalog"
    min_instances = 2
    max_instances = 5
  }
  assert {
    condition     = google_firestore_database.catalog.delete_protection_state == "DELETE_PROTECTION_DISABLED" && google_firestore_database.catalog.deletion_policy == "DELETE" && google_storage_bucket.warehouse.force_destroy == true && google_cloud_run_v2_service.catalog.deletion_protection == false
    error_message = "A disposable catalog can be torn down with its data."
  }
  assert {
    condition     = google_cloud_run_v2_service.catalog.ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY" && google_firestore_database.catalog.name == "scratch-catalog" && google_cloud_run_v2_service.catalog.template[0].scaling[0].min_instance_count == 2 && google_cloud_run_v2_service.catalog.template[0].scaling[0].max_instance_count == 5
    error_message = "Internal ingress, the database id and the scaling are inputs."
  }
}
run "indexes_come_from_the_input_when_given" {
  command = apply
  variables {
    indexes_json = "{\"indexes\":[{\"collectionGroup\":\"tabulars\",\"queryScope\":\"COLLECTION\",\"fields\":[{\"fieldPath\":\"warehouse_id\",\"order\":\"ASCENDING\"},{\"fieldPath\":\"created_at\",\"order\":\"DESCENDING\"}]}],\"fieldOverrides\":[]}"
  }
  assert {
    condition     = length(google_firestore_index.catalog) == 1 && length(google_firestore_field.catalog) == 0
    error_message = "A different image's index set replaces the shipped one."
  }
}
run "image_must_be_pinned" {
  command = plan
  variables {
    image = "europe-west1-docker.pkg.dev/example-project/lakekeeper/lakekeeper-firestore:latest"
  }
  expect_failures = [var.image]
}
run "image_without_a_tag_is_refused" {
  command = plan
  variables {
    image = "europe-west1-docker.pkg.dev/example-project/lakekeeper/lakekeeper-firestore"
  }
  expect_failures = [var.image]
}
run "image_by_digest_is_accepted" {
  command = plan
  variables {
    image = "europe-west1-docker.pkg.dev/example-project/lakekeeper/lakekeeper-firestore@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }
}
run "public_members_are_refused" {
  command = plan
  variables {
    invokers = ["allUsers"]
  }
  expect_failures = [var.invokers]
}
