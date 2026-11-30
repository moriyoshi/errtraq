output "vpc_id" {
  value       = aws_vpc.this.id
  description = "errtraq-type=string; errtraq-keys=; The created VPC"
}
output "subnet_ids" {
  value       = aws_subnet.private[*].id
  description = "errtraq-type=string[]; errtraq-keys=; The private subnets, one per availability zone, for the functions and the cache"
}
output "function_security_group_id" {
  value       = aws_security_group.function.id
  description = "errtraq-type=string; errtraq-keys=; Security group of the functions: no ingress, egress only to the VPC, the gateway endpoints and (nat) the internet"
}
output "internet_egress" {
  value       = var.nat ? "nat" : "none"
  description = "errtraq-type=string; errtraq-keys=; nat when the private subnets reach the internet through the NAT gateway, none when only the endpoints and the VPC are reachable"
}
