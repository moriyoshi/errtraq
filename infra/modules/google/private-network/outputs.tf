# Both paths are built from the configured names, so they are known at plan time (a Cloud Run service can
# test "has a network" while the network does not exist yet); the references keep the apply order.
output "network" {
  value       = "projects/${local.project}/global/networks/${google_compute_network.this.name}"
  description = "errtraq-type=string; errtraq-keys=; The created network (projects/<project>/global/networks/<name>)"
}
output "subnetwork" {
  value       = "projects/${local.project}/regions/${google_compute_subnetwork.run.region}/subnetworks/${google_compute_subnetwork.run.name}"
  description = "errtraq-type=string; errtraq-keys=; The created subnetwork for Direct VPC egress and the Memorystore endpoints (projects/<project>/regions/<region>/subnetworks/<name>)"
}
output "internet_egress" {
  value       = var.nat ? "nat" : "none"
  description = "errtraq-type=string; errtraq-keys=; nat when the subnetwork reaches the internet through Cloud NAT, none when only Google APIs (Private Google Access) and the VPC are reachable"
}
