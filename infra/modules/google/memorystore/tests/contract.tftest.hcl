mock_provider "google" {
  mock_data "google_client_config" { defaults = { project = "provider-project" } }
  mock_resource "google_memorystore_instance" {
    defaults = {
      name = "projects/example-project/locations/europe-west1/instances/example-kv"
      endpoints = [{ connections = [{ psc_auto_connection = [
        { connection_type = "CONNECTION_TYPE_PRIMARY", forwarding_rule = "", ip_address = "10.0.0.6", network = "projects/example-project/global/networks/vpc", port = 6379, project_id = "example-project", psc_connection_id = "2", service_attachment = "" },
        { connection_type = "CONNECTION_TYPE_DISCOVERY", forwarding_rule = "", ip_address = "10.0.0.5", network = "projects/example-project/global/networks/vpc", port = 6379, project_id = "example-project", psc_connection_id = "1", service_attachment = "" },
      ] }] }]
      managed_server_ca = [{ ca_certs = [{ certificates = ["-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", "-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----"] }] }]
    }
  }
}
variables {
  name       = "example"
  labels     = { app = "errtraq" }
  project    = "example-project"
  region     = "europe-west1"
  network    = "vpc"
  subnetwork = "subnet"
}
run "instance_policy_and_outputs" {
  command = apply
  assert {
    condition     = google_memorystore_instance.this.authorization_mode == "IAM_AUTH" && google_memorystore_instance.this.transit_encryption_mode == "SERVER_AUTHENTICATION"
    error_message = "The instance must use IAM authentication and encrypt the transport."
  }
  assert {
    condition     = google_memorystore_instance.this.instance_id == "example-kv" && google_memorystore_instance.this.location == "europe-west1" && google_memorystore_instance.this.mode == "CLUSTER" && google_memorystore_instance.this.shard_count == 1 && google_memorystore_instance.this.replica_count == 0 && google_memorystore_instance.this.deletion_protection_enabled == false
    error_message = "The instance must be a small cluster-mode Valkey instance in the given region."
  }
  assert {
    condition     = length(google_memorystore_instance.this.desired_auto_created_endpoints) == 1 && one(google_memorystore_instance.this.desired_auto_created_endpoints).network == "projects/example-project/global/networks/vpc" && one(google_memorystore_instance.this.desired_auto_created_endpoints).project_id == "example-project" && length(google_memorystore_instance.this.desired_psc_auto_connections) == 0
    error_message = "The only endpoint must be the private one in the operator's network, and no public one exists."
  }
  assert {
    condition     = jsonencode(jsondecode(output.policies.read.primary)) == jsonencode([{ role = "roles/memorystore.dbConnectionUser", resource = "projects/example-project", condition = { title = "errtraq Memorystore instance", description = "Limits the grant to the example-kv instance.", expression = "resource.name == 'projects/example-project/locations/europe-west1/instances/example-kv' && resource.type == 'memorystore.googleapis.com/Instance'" } }])
    error_message = "The grant must be the connection role, conditioned on exactly this instance."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete"]) && alltrue([for capability in ["read", "write", "delete"] : output.policies[capability].primary == output.policies.read.primary])
    error_message = "Every capability gets the one policy."
  }
  assert {
    condition     = output.endpoint_address == "10.0.0.5" && output.port == "6379" && output.instance_id == "example-kv" && output.instance_name == "projects/example-project/locations/europe-west1/instances/example-kv"
    error_message = "The endpoint, port (a string) and instance names must come from the instance."
  }
  assert {
    condition     = output.ca_pem == "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----"
    error_message = "The CA output must join every certificate of the server CA."
  }
}
run "connection_policy_names_the_subnetwork" {
  command = apply
  assert {
    condition     = length(google_network_connectivity_service_connection_policy.memorystore) == 1 && one(google_network_connectivity_service_connection_policy.memorystore).service_class == "gcp-memorystore" && one(google_network_connectivity_service_connection_policy.memorystore).network == "projects/example-project/global/networks/vpc" && one(google_network_connectivity_service_connection_policy.memorystore).location == "europe-west1" && one(one(google_network_connectivity_service_connection_policy.memorystore).psc_config).subnetworks == tolist(["projects/example-project/regions/europe-west1/subnetworks/subnet"])
    error_message = "The connection policy must cover the memorystore service class in the operator's subnetwork."
  }
}
run "existing_policy_is_not_duplicated" {
  command = apply
  variables {
    create_connection_policy = false
  }
  assert {
    condition     = length(google_network_connectivity_service_connection_policy.memorystore) == 0
    error_message = "An operator-owned policy must not be created again."
  }
}
run "full_resource_paths_are_kept" {
  command = apply
  variables {
    network    = "projects/network-project/global/networks/shared"
    subnetwork = "projects/network-project/regions/europe-west1/subnetworks/run"
  }
  assert {
    condition     = one(google_memorystore_instance.this.desired_auto_created_endpoints).network == "projects/network-project/global/networks/shared" && one(one(google_network_connectivity_service_connection_policy.memorystore).psc_config).subnetworks == tolist(["projects/network-project/regions/europe-west1/subnetworks/run"])
    error_message = "A shared-VPC network and subnetwork path must be used as given."
  }
}
run "project_defaults_to_the_provider" {
  command = apply
  variables {
    project = null
  }
  assert {
    condition     = google_memorystore_instance.this.project == "provider-project" && jsondecode(output.policies.read.primary)[0].resource == "projects/provider-project"
    error_message = "Without a project the provider's project names the instance and the grant."
  }
}
run "scale_and_node_type" {
  command = apply
  variables {
    shard_count    = 3
    replica_count  = 1
    node_type      = "STANDARD_SMALL"
    engine_version = "VALKEY_7_2"
  }
  assert {
    condition     = google_memorystore_instance.this.shard_count == 3 && google_memorystore_instance.this.replica_count == 1 && google_memorystore_instance.this.node_type == "STANDARD_SMALL" && google_memorystore_instance.this.engine_version == "VALKEY_7_2"
    error_message = "The scale inputs must reach the instance."
  }
}
run "reject_bad_name" {
  command = plan
  variables {
    name = "Upper"
  }
  expect_failures = [var.name]
}
run "reject_bad_network" {
  command = plan
  variables {
    network = "default/../x"
  }
  expect_failures = [var.network]
}
run "reject_bad_subnetwork" {
  command = plan
  variables {
    subnetwork = "*"
  }
  expect_failures = [var.subnetwork]
}
run "reject_bad_shard_count" {
  command = plan
  variables {
    shard_count = 0
  }
  expect_failures = [var.shard_count]
}
run "reject_bad_node_type" {
  command = plan
  variables {
    node_type = "HUGE"
  }
  expect_failures = [var.node_type]
}
