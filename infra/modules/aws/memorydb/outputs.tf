output "endpoint_address" {
  value       = aws_memorydb_cluster.this.cluster_endpoint[0].address
  description = "errtraq-type=string; errtraq-keys=; DNS name of the cluster configuration endpoint (never connect by IP: the certificate names the host)"
}
output "port" {
  value       = tostring(aws_memorydb_cluster.this.cluster_endpoint[0].port)
  description = "errtraq-type=string; errtraq-keys=; Port of the cluster endpoint, as a string for the env binding"
}
output "cluster_name" {
  value       = aws_memorydb_cluster.this.name
  description = "errtraq-type=string; errtraq-keys=; Cluster name the IAM token is signed for"
}
output "cluster_arn" {
  value       = aws_memorydb_cluster.this.arn
  description = "errtraq-type=string; errtraq-keys=; Cluster ARN"
}
output "user_name" {
  value       = aws_memorydb_user.iam.user_name
  description = "errtraq-type=string; errtraq-keys=; The IAM-authenticated user (its id equals its name) the functions connect as"
}
output "server_security_group_id" {
  value       = aws_security_group.server.id
  description = "errtraq-type=string; errtraq-keys=; Security group of the cluster"
}
output "policies" {
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary; The same memorydb:Connect grant on the cluster and its IAM user for each capability; the user's ACL, not IAM, separates reads, writes and deletes."
  value = {
    read   = { primary = local.connect_policy }
    write  = { primary = local.connect_policy }
    delete = { primary = local.connect_policy }
  }
}
output "vpc_id" {
  value       = local.vpc_id
  description = "errtraq-type=string; errtraq-keys=; The VPC of the cluster: the created one, or vpc_id"
}
output "subnet_ids" {
  value       = local.subnet_ids
  description = "errtraq-type=string[]; errtraq-keys=; The subnets of the cluster, and the ones the functions that hold it run in"
}
output "client_security_group_ids" {
  value       = local.client_security_group_ids
  description = "errtraq-type=string[]; errtraq-keys=; The function security groups the cluster accepts: the created one, or client_security_group_ids"
}
