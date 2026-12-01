mock_provider "google" {
  mock_data "google_client_config" { defaults = { project = "provider-project" } }
  mock_resource "google_compute_network" { defaults = { id = "projects/example-project/global/networks/example-net" } }
  mock_resource "google_compute_subnetwork" { defaults = { id = "projects/example-project/regions/europe-west1/subnetworks/example-run" } }
}
variables {
  name    = "example"
  project = "example-project"
  region  = "europe-west1"
}
run "private_network" {
  command = apply
  assert {
    condition     = google_compute_network.this.name == "example-net" && google_compute_network.this.auto_create_subnetworks == false && google_compute_network.this.project == "example-project"
    error_message = "A custom-mode network: no automatic subnetworks."
  }
  assert {
    condition     = google_compute_subnetwork.run.name == "example-run" && google_compute_subnetwork.run.region == "europe-west1" && google_compute_subnetwork.run.ip_cidr_range == "10.43.0.0/24" && google_compute_subnetwork.run.private_ip_google_access
    error_message = "One subnetwork in the region with Private Google Access, for Direct VPC egress and the Memorystore endpoints."
  }
  assert {
    condition     = length(google_compute_router.this) == 0 && length(google_compute_router_nat.this) == 0
    error_message = "NAT is off by default: no Cloud Router and no Cloud NAT."
  }
  assert {
    condition     = output.network == "projects/example-project/global/networks/example-net" && output.subnetwork == "projects/example-project/regions/europe-west1/subnetworks/example-run" && output.internet_egress == "none"
    error_message = "The outputs are the network and subnetwork paths and no internet egress."
  }
}
run "nat_when_asked" {
  command = apply
  variables {
    nat = true
  }
  assert {
    condition     = length(google_compute_router.this) == 1 && length(google_compute_router_nat.this) == 1 && one(google_compute_router_nat.this).router == "example-router" && one(one(google_compute_router_nat.this).subnetwork).source_ip_ranges_to_nat == toset(["ALL_IP_RANGES"]) && one(google_compute_router_nat.this).nat_ip_allocate_option == "AUTO_ONLY" && one(google_compute_router_nat.this).source_subnetwork_ip_ranges_to_nat == "LIST_OF_SUBNETWORKS"
    error_message = "One Cloud Router and one Cloud NAT with automatic addresses."
  }
  assert {
    condition     = length(one(google_compute_router_nat.this).subnetwork) == 1 && one(one(google_compute_router_nat.this).subnetwork).name == google_compute_subnetwork.run.id && one(google_compute_router_nat.this).region == "europe-west1"
    error_message = "The NAT covers the one subnetwork only."
  }
  assert {
    condition     = output.internet_egress == "nat"
    error_message = "The output must say that the internet is reachable through NAT."
  }
}
run "project_defaults_to_the_provider" {
  command = apply
  variables {
    project = null
  }
  assert {
    condition     = google_compute_network.this.project == "provider-project" && startswith(output.network, "projects/provider-project/")
    error_message = "Without a project the provider's project owns the network."
  }
}
run "subnet_range" {
  command = apply
  variables {
    subnet_cidr = "192.168.10.0/26"
  }
  assert {
    condition     = google_compute_subnetwork.run.ip_cidr_range == "192.168.10.0/26"
    error_message = "The subnetwork range must be configurable."
  }
}
run "reject_bad_name" {
  command = plan
  variables {
    name = "Upper"
  }
  expect_failures = [var.name]
}
run "reject_bad_region" {
  command = plan
  variables {
    region = "Europe"
  }
  expect_failures = [var.region]
}
run "reject_too_small_subnet" {
  command = plan
  variables {
    subnet_cidr = "10.43.0.0/28"
  }
  expect_failures = [var.subnet_cidr]
}
run "reject_bad_subnet" {
  command = plan
  variables {
    subnet_cidr = "not-a-cidr"
  }
  expect_failures = [var.subnet_cidr]
}
run "reject_null_nat" {
  command = plan
  variables {
    nat = null
  }
  expect_failures = [var.nat]
}
