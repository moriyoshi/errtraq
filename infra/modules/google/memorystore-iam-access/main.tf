locals {
  condition = {
    title       = "errtraq Memorystore instance"
    description = "Limits the grant to the ${var.instance_id} instance."
    expression  = "resource.name == 'projects/${var.project}/locations/${var.region}/instances/${var.instance_id}' && resource.type == 'memorystore.googleapis.com/Instance'"
  }
  # IAM is the only gate and cannot tell a read from a write: every capability has the same grant.
  document = jsonencode([{
    role      = "roles/memorystore.dbConnectionUser"
    resource  = "projects/${var.project}"
    condition = local.condition
  }])
}
