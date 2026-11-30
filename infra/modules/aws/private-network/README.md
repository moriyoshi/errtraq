# private-network

A VPC for the functions that hold the KV (KV slice 3). Used by the `elasticache` module with `create_network = true`
(`elasticacheKv({ vpc: { created: {} } })`); it can also be used alone. Create-only: to use your own network, pass
`vpc_id`, `subnet_ids` and `client_security_group_ids` to the consumer instead.

## Resources

- A VPC (`vpc_cidr`, default `10.42.0.0/16`, DNS support and hostnames on) and `az_count` (2 or 3) private subnets, one
  per availability zone, with one private route table. No subnet assigns public addresses.
- Gateway endpoints for S3 and DynamoDB on the private route table (free).
- Interface endpoints (private DNS, one ENI per zone, behind a security group that admits 443 from the function
  security group only) for the services in `interface_endpoints`, default SQS and Secrets Manager: the functions that
  hold the KV also use the queue and secrets. Add more only when a role needs them.
- A function security group: **no ingress**; egress TCP 443 to the VPC range, TCP `cache_port` (6379) to the VPC range,
  443 to the S3 and DynamoDB prefix lists. Without `nat` no rule reaches the internet.

## NAT: off by default, and what that means

`nat = false` (default). Functions in these subnets then reach AWS only through the endpoints above and cannot reach the
internet: no alert webhooks, no OIDC / JWKS fetch, no external API. The notifier does not hold the KV, so the stack does
not attach it to this VPC. A role that holds the KV and also calls out (the `api` role verifying a remote JWKS) needs
`nat = true`, inline `jwks`, or more endpoints.

`nat = true` adds a public subnet (first zone), an internet gateway, an Elastic IP, ONE NAT gateway and the default
route of the private route table to it, plus HTTPS egress to `0.0.0.0/0` on the function security group. **Cost**
(us-east-1, verify): about 0.045 USD per hour (roughly 33 USD per month) per gateway plus 0.045 USD per GB processed.
One gateway is a single-zone dependency: if its zone fails, functions in the other zones lose internet egress. Each
interface endpoint costs about 0.01 USD per hour per zone.

## Inputs and outputs

Inputs: `name`, `tags`, optional `vpc_cidr` (/16 to /20), `az_count`, `nat`, `interface_endpoints`, `cache_port`.
Outputs: `vpc_id`, `subnet_ids` (the private subnets), `function_security_group_id`, and `internet_egress` (`nat` or
`none`).

## Verification

`tests/contract.tftest.hcl` (mock provider, offline) covers the output shapes, the default without NAT, the NAT
variant, the security group, the endpoints and input validation. `scripts/infra-security-contract.mjs`
(`privateNetworkContract`) checks the source rules, and `scripts/infra-mutations.json` holds the `private-network-*`
mutations. Not confirmed against a real account (verify): interface endpoint availability in every zone of a region,
and that the cache and Lambda ENIs resolve each other through the VPC resolver.
