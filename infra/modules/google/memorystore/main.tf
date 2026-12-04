data "google_client_config" "current" {}
locals {
  project     = coalesce(var.project, data.google_client_config.current.project)
  instance_id = "${var.name}-kv"
  # The network the instance's endpoint and the functions share: created here (create_network) or the operator's.
  operator_network    = var.network == null ? "" : (startswith(var.network, "projects/") ? var.network : "projects/${local.project}/global/networks/${var.network}")
  operator_subnetwork = var.subnetwork == null ? "" : (startswith(var.subnetwork, "projects/") ? var.subnetwork : "projects/${local.project}/regions/${var.region}/subnetworks/${var.subnetwork}")
  network             = var.create_network ? module.network[0].network : local.operator_network
  subnetwork          = var.create_network ? module.network[0].subnetwork : local.operator_subnetwork
  # One grant, on the one instance and nothing wider (verify the role name, that the role accepts
  # IAM conditions, and the resource type string).
  condition = {
    title       = "errtraq Memorystore instance"
    description = "Limits the grant to the ${local.instance_id} instance."
    expression  = "resource.name == 'projects/${local.project}/locations/${var.region}/instances/${local.instance_id}' && resource.type == 'memorystore.googleapis.com/Instance'"
  }
  # The discovery endpoint among the automatically created ones (`discovery_endpoints` is deprecated
  # and stays empty with `desired_auto_created_endpoints`).
  discovery = flatten([
    for endpoint in google_memorystore_instance.this.endpoints : [
      for connection in endpoint.connections : [
        for auto in connection.psc_auto_connection : auto if auto.connection_type == "CONNECTION_TYPE_DISCOVERY"
      ]
    ]
  ])
  document = jsonencode([{
    role      = "roles/memorystore.dbConnectionUser"
    resource  = "projects/${local.project}"
    condition = local.condition
  }])
}
module "network" {
  count       = var.create_network ? 1 : 0
  source      = "../private-network"
  name        = var.name
  project     = var.project
  region      = var.region
  subnet_cidr = var.network_cidr
  nat         = var.network_nat
}
# Private Service Connect: the instance's endpoint is created automatically in the subnetwork the
# policy names. The policy must exist before the instance (verify the service class name).
resource "google_network_connectivity_service_connection_policy" "memorystore" {
  count         = var.create_connection_policy ? 1 : 0
  name          = "${var.name}-kv-psc"
  project       = local.project
  location      = var.region
  service_class = "gcp-memorystore"
  network       = local.network
  description   = "errtraq KV: Memorystore private endpoints in the operator's subnetwork"
  psc_config {
    subnetworks = [local.subnetwork]
  }
}
resource "google_memorystore_instance" "this" {
  instance_id = local.instance_id
  project     = local.project
  location    = var.region
  mode        = "CLUSTER"
  # IAM is the only gate, and the transport is always encrypted (the CA is an output).
  authorization_mode          = "IAM_AUTH"
  transit_encryption_mode     = "SERVER_AUTHENTICATION"
  shard_count                 = var.shard_count
  replica_count               = var.replica_count
  node_type                   = var.node_type
  engine_version              = var.engine_version
  deletion_protection_enabled = false
  labels                      = var.labels
  # Off unless persistence_mode is RDB or AOF: the block is then omitted, so the instance keeps the
  # provider's default (no persistence) and an existing root's plan does not change.
  dynamic "persistence_config" {
    for_each = var.persistence_mode == "DISABLED" ? [] : [1]
    content {
      mode = var.persistence_mode
      dynamic "rdb_config" {
        for_each = var.persistence_mode == "RDB" ? [1] : []
        content {
          rdb_snapshot_period = var.rdb_snapshot_period
        }
      }
      dynamic "aof_config" {
        for_each = var.persistence_mode == "AOF" ? [1] : []
        content {
          append_fsync = var.aof_append_fsync
        }
      }
    }
  }
  desired_auto_created_endpoints {
    network    = local.network
    project_id = local.project
  }
  depends_on = [google_network_connectivity_service_connection_policy.memorystore]
  lifecycle {
    precondition {
      condition     = var.create_network ? (var.network == null && var.subnetwork == null) : (var.network != null && var.subnetwork != null)
      error_message = "Set create_network, or set network and subnetwork; never a mix of both."
    }
  }
}
