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
run "created_network_feeds_the_policy_instance_and_outputs" {
  command = apply
  variables {
    create_network = true
    network        = null
    subnetwork     = null
  }
  assert {
    condition     = length(module.network) == 1 && module.network[0].network == "projects/example-project/global/networks/example-net" && module.network[0].subnetwork == "projects/example-project/regions/europe-west1/subnetworks/example-run"
    error_message = "The private-network module must create the network of the example stack."
  }
  assert {
    condition     = one(google_memorystore_instance.this.desired_auto_created_endpoints).network == output.network && one(one(google_network_connectivity_service_connection_policy.memorystore).psc_config).subnetworks == tolist([output.subnetwork]) && one(google_network_connectivity_service_connection_policy.memorystore).network == output.network
    error_message = "The endpoint and the connection policy must use the created network and subnetwork."
  }
  assert {
    condition     = module.network[0].internet_egress == "none"
    error_message = "A created network has no Cloud NAT unless network_nat is set."
  }
  assert {
    condition     = output.network == "projects/example-project/global/networks/example-net" && output.subnetwork == "projects/example-project/regions/europe-west1/subnetworks/example-run"
    error_message = "The outputs the platform reads must be the created network and subnetwork."
  }
}
run "created_network_with_nat_and_range" {
  command = apply
  variables {
    create_network = true
    network        = null
    subnetwork     = null
    network_nat    = true
    network_cidr   = "10.99.0.0/24"
  }
  assert {
    condition     = module.network[0].internet_egress == "nat" && length(module.network[0].subnetwork) > 0
    error_message = "network_nat must reach the private-network module."
  }
}
run "operator_network_creates_none_and_is_echoed" {
  command = apply
  assert {
    condition     = length(module.network) == 0 && output.network == "projects/example-project/global/networks/vpc" && output.subnetwork == "projects/example-project/regions/europe-west1/subnetworks/subnet"
    error_message = "With an operator network no network module exists and the outputs are the operator's paths."
  }
}
run "reject_created_network_with_operator_network" {
  command = plan
  variables {
    create_network = true
  }
  expect_failures = [google_memorystore_instance.this]
}
run "reject_missing_network" {
  command = plan
  variables {
    network    = null
    subnetwork = null
  }
  expect_failures = [google_memorystore_instance.this]
}
run "reject_bad_network_cidr" {
  command = plan
  variables {
    network_cidr = "10.0.0.0/30"
  }
  expect_failures = [var.network_cidr]
}
run "persistence_is_off_by_default" {
  command = apply
  assert {
    condition     = length(google_memorystore_instance.this.persistence_config) == 0
    error_message = "A default instance must carry no persistence_config block."
  }
}
run "rdb_persistence" {
  command = apply
  variables {
    persistence_mode    = "RDB"
    rdb_snapshot_period = "SIX_HOURS"
  }
  assert {
    condition     = length(google_memorystore_instance.this.persistence_config) == 1 && one(google_memorystore_instance.this.persistence_config).mode == "RDB" && one(one(google_memorystore_instance.this.persistence_config).rdb_config).rdb_snapshot_period == "SIX_HOURS" && length(one(google_memorystore_instance.this.persistence_config).aof_config) == 0
    error_message = "RDB persistence must set the mode and the snapshot period, and no AOF block."
  }
}
run "aof_persistence" {
  command = apply
  variables {
    persistence_mode = "AOF"
    aof_append_fsync = "EVERY_SEC"
  }
  assert {
    condition     = length(google_memorystore_instance.this.persistence_config) == 1 && one(google_memorystore_instance.this.persistence_config).mode == "AOF" && one(one(google_memorystore_instance.this.persistence_config).aof_config).append_fsync == "EVERY_SEC" && length(one(google_memorystore_instance.this.persistence_config).rdb_config) == 0
    error_message = "AOF persistence must set the mode and the fsync policy, and no RDB block."
  }
}
run "persistence_settings_match_the_mode" {
  command = plan
  variables {
    persistence_mode    = "AOF"
    rdb_snapshot_period = "ONE_HOUR"
  }
  expect_failures = [var.rdb_snapshot_period]
}
run "persistence_mode_is_checked" {
  command = plan
  variables {
    persistence_mode = "SNAPSHOT"
  }
  expect_failures = [var.persistence_mode]
}
