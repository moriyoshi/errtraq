mock_provider "google" {}
run "memorystore_policies" {
  command = apply
  variables {
    project     = "example-project"
    region      = "europe-west1"
    instance_id = "existing-kv"
  }
  assert {
    condition = alltrue([for capability in ["read", "write", "delete"] : jsonencode(jsondecode(output.policies[capability].primary)) == jsonencode([
      {
        role      = "roles/memorystore.dbConnectionUser"
        resource  = "projects/example-project"
        condition = { title = "errtraq Memorystore instance", description = "Limits the grant to the existing-kv instance.", expression = "resource.name == 'projects/example-project/locations/europe-west1/instances/existing-kv' && resource.type == 'memorystore.googleapis.com/Instance'" }
      },
    ])])
    error_message = "Each capability grants only the connection role, conditioned on exactly this instance."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete"]) && alltrue([for policies in values(output.policies) : toset(keys(policies)) == toset(["primary"])])
    error_message = "Policy output shape must follow the descriptor."
  }
}
run "reject_wildcard_instance" {
  command = plan
  variables {
    project     = "example-project"
    region      = "europe-west1"
    instance_id = "kv-*"
  }
  expect_failures = [var.instance_id]
}
run "reject_malformed_project" {
  command = plan
  variables {
    project     = "Example Project"
    region      = "europe-west1"
    instance_id = "existing-kv"
  }
  expect_failures = [var.project]
}
run "reject_malformed_region" {
  command = plan
  variables {
    project     = "example-project"
    region      = "europe west1"
    instance_id = "existing-kv"
  }
  expect_failures = [var.region]
}
