data "google_client_config" "current" {}
locals {
  project = coalesce(var.project, data.google_client_config.current.project)
}
# A custom-mode network: no automatic subnetworks, and no firewall rule is created. A VPC network's
# implied rules already deny all ingress and allow all egress, which is what Direct VPC egress needs.
resource "google_compute_network" "this" {
  name                    = "${var.name}-net"
  project                 = local.project
  auto_create_subnetworks = false
  routing_mode            = "REGIONAL"
  description             = "errtraq: private network for the services that hold the KV"
}
# One subnetwork in the region: Cloud Run Direct VPC egress takes its addresses, and the Memorystore
# endpoints are created in it (the service connection policy names it). Private Google Access lets
# Google APIs (Pub/Sub, Firestore, Secret Manager, Cloud Storage) be reached without a public address.
resource "google_compute_subnetwork" "run" {
  name                     = "${var.name}-run"
  project                  = local.project
  region                   = var.region
  network                  = google_compute_network.this.id
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true
  description              = "errtraq: Cloud Run Direct VPC egress and Memorystore endpoints"
}

# ---- internet egress (only with nat = true) ----
resource "google_compute_router" "this" {
  count   = var.nat ? 1 : 0
  name    = "${var.name}-router"
  project = local.project
  region  = var.region
  network = google_compute_network.this.id
}
resource "google_compute_router_nat" "this" {
  count                              = var.nat ? 1 : 0
  name                               = "${var.name}-nat"
  project                            = local.project
  region                             = var.region
  router                             = google_compute_router.this[0].name
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"
  subnetwork {
    name                    = google_compute_subnetwork.run.id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }
  log_config {
    enable = true
    filter = "ERRORS_ONLY"
  }
}
