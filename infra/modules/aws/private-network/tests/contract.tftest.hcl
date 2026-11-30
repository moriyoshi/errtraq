mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] }
  }
  mock_data "aws_region" {
    defaults = { region = "us-east-1" }
  }
}
variables {
  name = "example"
  tags = { app = "errtraq" }
}
run "private_network" {
  command = apply
  assert {
    condition     = aws_vpc.this.cidr_block == "10.42.0.0/16" && aws_vpc.this.enable_dns_support && aws_vpc.this.enable_dns_hostnames
    error_message = "The VPC needs DNS support and hostnames (interface endpoints and the cache endpoint resolve through them)."
  }
  assert {
    condition     = length(aws_subnet.private) == 2 && aws_subnet.private[0].availability_zone != aws_subnet.private[1].availability_zone && alltrue([for subnet in aws_subnet.private : !subnet.map_public_ip_on_launch && subnet.vpc_id == aws_vpc.this.id])
    error_message = "Two private subnets in different availability zones."
  }
  assert {
    condition     = length(aws_route_table_association.private) == 2 && alltrue([for association in aws_route_table_association.private : association.route_table_id == aws_route_table.private.id])
    error_message = "Every private subnet uses the private route table."
  }
  assert {
    condition     = length(aws_internet_gateway.this) == 0 && length(aws_nat_gateway.this) == 0 && length(aws_eip.nat) == 0 && length(aws_subnet.public) == 0 && length(aws_route.private_nat) == 0 && length(aws_route.public_internet) == 0 && length(aws_vpc_security_group_egress_rule.function_internet) == 0
    error_message = "NAT is off by default: no internet gateway, NAT gateway, public subnet, default route or internet egress."
  }
  assert {
    condition     = toset(keys(aws_vpc_endpoint.gateway)) == toset(["s3", "dynamodb"]) && alltrue([for endpoint in values(aws_vpc_endpoint.gateway) : endpoint.vpc_endpoint_type == "Gateway" && toset(endpoint.route_table_ids) == toset([aws_route_table.private.id])]) && aws_vpc_endpoint.gateway["s3"].service_name == "com.amazonaws.us-east-1.s3" && aws_vpc_endpoint.gateway["dynamodb"].service_name == "com.amazonaws.us-east-1.dynamodb"
    error_message = "Gateway endpoints for S3 and DynamoDB on the private route table."
  }
  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["sqs", "secretsmanager"]) && alltrue([for endpoint in values(aws_vpc_endpoint.interface) : endpoint.vpc_endpoint_type == "Interface" && endpoint.private_dns_enabled && toset(endpoint.subnet_ids) == toset(aws_subnet.private[*].id) && toset(endpoint.security_group_ids) == toset([aws_security_group.endpoints[0].id])])
    error_message = "Interface endpoints for SQS and Secrets Manager with private DNS, in the private subnets, behind the endpoint security group."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.endpoints_https) == 1 && aws_vpc_security_group_ingress_rule.endpoints_https[0].referenced_security_group_id == aws_security_group.function.id && aws_vpc_security_group_ingress_rule.endpoints_https[0].from_port == 443 && aws_vpc_security_group_ingress_rule.endpoints_https[0].to_port == 443 && aws_vpc_security_group_ingress_rule.endpoints_https[0].cidr_ipv4 == null
    error_message = "The endpoints accept HTTPS from the function security group only."
  }
  assert {
    condition     = output.internet_egress == "none" && output.vpc_id == aws_vpc.this.id && output.function_security_group_id == aws_security_group.function.id && toset(output.subnet_ids) == toset(aws_subnet.private[*].id) && length(output.subnet_ids) == 2
    error_message = "The outputs are the VPC, the private subnets and the function security group."
  }
}
run "function_security_group_has_no_ingress_and_narrow_egress" {
  command = apply
  assert {
    condition     = length(aws_security_group.function.ingress) == 0
    error_message = "The function security group has no inline ingress."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.endpoints_https) == 1 && alltrue([for rule in [aws_vpc_security_group_ingress_rule.endpoints_https[0]] : rule.security_group_id != aws_security_group.function.id])
    error_message = "No ingress rule is attached to the function security group."
  }
  assert {
    condition     = aws_vpc_security_group_egress_rule.function_https_vpc.cidr_ipv4 == "10.42.0.0/16" && aws_vpc_security_group_egress_rule.function_https_vpc.from_port == 443 && aws_vpc_security_group_egress_rule.function_https_vpc.to_port == 443 && aws_vpc_security_group_egress_rule.function_cache.cidr_ipv4 == "10.42.0.0/16" && aws_vpc_security_group_egress_rule.function_cache.from_port == 6379 && aws_vpc_security_group_egress_rule.function_cache.to_port == 6379
    error_message = "Egress is HTTPS and the cache port, inside the VPC range."
  }
  assert {
    condition     = toset(keys(aws_vpc_security_group_egress_rule.function_gateway)) == toset(["s3", "dynamodb"]) && alltrue([for rule in values(aws_vpc_security_group_egress_rule.function_gateway) : rule.from_port == 443 && rule.to_port == 443 && rule.cidr_ipv4 == null && rule.prefix_list_id != null])
    error_message = "The gateway endpoints are reached through their prefix lists, on HTTPS."
  }
  assert {
    condition     = alltrue([for rule in concat([aws_vpc_security_group_egress_rule.function_https_vpc, aws_vpc_security_group_egress_rule.function_cache], values(aws_vpc_security_group_egress_rule.function_gateway)) : rule.cidr_ipv4 != "0.0.0.0/0" && rule.ip_protocol == "tcp"])
    error_message = "Without NAT no egress rule reaches the internet, and every rule is TCP."
  }
}
run "nat_adds_one_gateway_and_a_default_route" {
  command = apply
  variables {
    nat = true
  }
  assert {
    condition     = length(aws_subnet.public) == 1 && length(aws_internet_gateway.this) == 1 && length(aws_eip.nat) == 1 && length(aws_nat_gateway.this) == 1 && aws_nat_gateway.this[0].subnet_id == aws_subnet.public[0].id && aws_subnet.public[0].availability_zone == aws_subnet.private[0].availability_zone
    error_message = "nat = true adds one public subnet, one internet gateway and ONE NAT gateway in the first zone."
  }
  assert {
    condition     = aws_route.private_nat[0].route_table_id == aws_route_table.private.id && aws_route.private_nat[0].destination_cidr_block == "0.0.0.0/0" && aws_route.private_nat[0].nat_gateway_id == aws_nat_gateway.this[0].id && aws_route.public_internet[0].gateway_id == aws_internet_gateway.this[0].id && aws_route.public_internet[0].route_table_id == aws_route_table.public[0].id
    error_message = "The private route table sends the default route to the NAT gateway; only the public one reaches the internet gateway."
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.function_internet) == 1 && aws_vpc_security_group_egress_rule.function_internet[0].cidr_ipv4 == "0.0.0.0/0" && aws_vpc_security_group_egress_rule.function_internet[0].from_port == 443 && aws_vpc_security_group_egress_rule.function_internet[0].to_port == 443
    error_message = "With NAT the functions may reach the internet on HTTPS only."
  }
  assert {
    condition     = output.internet_egress == "nat"
    error_message = "The internet_egress output reports the NAT gateway."
  }
  assert {
    condition     = length(output.subnet_ids) == 2 && !contains(output.subnet_ids, aws_subnet.public[0].id)
    error_message = "The public subnet is never offered to the functions."
  }
}
run "three_zones_and_no_interface_endpoints" {
  command = apply
  variables {
    az_count            = 3
    interface_endpoints = []
    cache_port          = 6380
  }
  assert {
    condition     = length(aws_subnet.private) == 3 && length(output.subnet_ids) == 3 && length(distinct(aws_subnet.private[*].availability_zone)) == 3
    error_message = "az_count = 3 gives three subnets in three zones."
  }
  assert {
    condition     = length(aws_vpc_endpoint.interface) == 0 && length(aws_security_group.endpoints) == 0 && length(aws_vpc_security_group_ingress_rule.endpoints_https) == 0 && aws_vpc_security_group_egress_rule.function_cache.from_port == 6380
    error_message = "Without interface endpoints there is no endpoint security group, and the cache port follows the input."
  }
}
run "rejects_a_single_zone" {
  command = plan
  variables {
    az_count = 1
  }
  expect_failures = [var.az_count]
}
run "rejects_a_wide_cidr" {
  command = plan
  variables {
    vpc_cidr = "10.0.0.0/8"
  }
  expect_failures = [var.vpc_cidr]
}
run "rejects_a_bad_name" {
  command = plan
  variables {
    name = "Bad_Name"
  }
  expect_failures = [var.name]
}
