output "endpoint_address" {
  value       = local.discovery[0].ip_address
  description = "errtraq-type=string; errtraq-keys=; Address of the discovery endpoint (a private IP address from the subnetwork)"
}
output "port" {
  value       = tostring(local.discovery[0].port)
  description = "errtraq-type=string; errtraq-keys=; Port of the discovery endpoint, as a string for the env binding"
}
output "ca_pem" {
  value       = join("\n", flatten([for authority in google_memorystore_instance.this.managed_server_ca[0].ca_certs : authority.certificates]))
  description = "errtraq-type=string; errtraq-keys=; The instance's server CA certificates (PEM, public) the function verifies the TLS connection against"
}
output "instance_name" {
  value       = google_memorystore_instance.this.name
  description = "errtraq-type=string; errtraq-keys=; Full resource name of the instance (projects/<project>/locations/<region>/instances/<id>)"
}
output "instance_id" {
  value       = google_memorystore_instance.this.instance_id
  description = "errtraq-type=string; errtraq-keys=; Instance id"
}
output "policies" {
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary; JSON binding documents ({ role, resource, condition } lists); the same instance-scoped roles/memorystore.dbConnectionUser grant for each capability (IAM is the only gate: it cannot separate reads, writes and deletes)"
  value = {
    read   = { primary = local.document }
    write  = { primary = local.document }
    delete = { primary = local.document }
  }
}
output "network" {
  value       = local.network
  description = "errtraq-type=string; errtraq-keys=; The network of the instance's endpoint: the created one, or network (a full path)"
}
output "subnetwork" {
  value       = local.subnetwork
  description = "errtraq-type=string; errtraq-keys=; The subnetwork of the instance's endpoint and the one Cloud Run's Direct VPC egress uses: the created one, or subnetwork (a full path)"
}
