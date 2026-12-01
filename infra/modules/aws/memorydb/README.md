# memorydb

Amazon MemoryDB (Valkey) for the errtraq KV port, in the operator's VPC or one this module creates, authenticated by IAM
(KV slice 7). Used by `memorydbKv` from `@moriyoshi/errtraq-kv-redis/memorydb/stack`; an existing cluster uses the
policy-only twin `../memorydb-iam-access`. It is the durable sibling of `../elasticache`: acknowledged writes are kept in a
Multi-AZ transaction log, so the KV survives a node or zone failure, at a per-node-hour price (see the docs page).
Facts that no real AWS account has confirmed yet are marked `(verify)`.

## Resources

| Resource | Notes |
| --- | --- |
| `aws_memorydb_cluster` | engine `valkey`, `engine_version` (default 7.3, verify), `tls_enabled = true`, `data_tiering = false`, `node_type` (default `db.t4g.small`, verify), `num_shards` (1), `num_replicas_per_shard` (1), `snapshot_retention_limit` (1 day), optional `kms_key_arn`, your subnets through the subnet group, the server security group and the ACL. |
| `aws_memorydb_subnet_group` | The `subnet_ids`, or the created network's subnets. |
| `aws_security_group` and `aws_vpc_security_group_ingress_rule` | One rule per `client_security_group_ids` entry: TCP 6379 from that security group, nothing else. No CIDR, no egress rule. |
| `aws_memorydb_user` (IAM) | `user_name` equals the user id (verify), `authentication_mode.type = "iam"`, access string below. |
| `aws_memorydb_acl` | Lists exactly the IAM user. A cluster must have an ACL and the built-in `open-access` ACL is incompatible with IAM users (verify). There is no `default` user to disable, unlike ElastiCache. |

Access string: `on ~<key_prefix>* -@all +get +set +del +eval +incrby +pexpire +ping +hello +cluster|slots +cluster|shards
+client|setinfo`, the same as the ElastiCache module. `kv.ts` sends `GET`, `SET`, `DEL` and `EVAL`; the counter script runs
`GET`, `INCRBY` and `PEXPIRE` inside `EVAL`, which the ACL checks per command (verify). The remaining commands are what
node-redis and its cluster client send on connect (verify each; the `command|subcommand` syntax of MemoryDB access strings
is unconfirmed). `key_prefix` narrows the key pattern; an empty prefix allows every key.

## Inputs

Network: either `create_network = true` (the module calls `../private-network`, with `network_cidr` and `network_nat`,
default no NAT; leave `vpc_id`, `subnet_ids` and `client_security_group_ids` unset) or all three of those (a mix is
rejected). `name` (at most 29 characters: the longest derived name is `<name>-kv-subnets`, and MemoryDB names are at most 40,
verify), `tags`, `region`, and optional `key_prefix`, `kms_key_arn`, `node_type`, `num_shards`, `num_replicas_per_shard`,
`snapshot_retention_limit` and `engine_version`. There is no `protection` input and no `maintenance_window`.

## Outputs

`endpoint_address` and `port` (a string) of the cluster configuration endpoint, `cluster_name` (what the token is signed
for), `cluster_arn`, `user_name`, `server_security_group_id`, `vpc_id`, `subnet_ids` and `client_security_group_ids` (the
network of the cluster, created or the operator's: the platform's `vpcSubnetIds` and `vpcSecurityGroupIds` can take the last
two), and `policies`: `read`, `write` and `delete`, each `primary`, one document that allows only `memorydb:Connect` on
`arn:<partition>:memorydb:<region>:<account>:cluster/<name>` and `arn:<partition>:memorydb:<region>:<account>:user/<user>`
(verify both ARN forms). IAM cannot tell a read from a write: the ACL is the separation.

## Operator requirements

- The functions must run in `subnet_ids` or subnets that route to them, with the `client_security_group_ids` attached.
  `awsLambda({ vpcSubnetIds, vpcSecurityGroupIds })` takes the same values.
- A function in a VPC has no internet egress. With `create_network` the VPC has the endpoints for SQS, S3, DynamoDB and
  Secrets Manager and no NAT gateway unless `network_nat` (billed hourly, see `../private-network/README.md`); with your
  own network give the subnets a NAT gateway or those endpoints. Only the functions that hold the KV join the VPC.
- Connect by the DNS name `endpoint_address` over TLS; the certificate names the host.
- Nodes bill per hour from creation, used or not.

## Unconfirmed against a real account (verify)

1. IAM authentication per engine version for Valkey on MemoryDB, and the `engine_version` values on offer.
2. The access string syntax and that every listed command is accepted, and that `+cluster|slots` and `+client|setinfo`
   suffice for the node-redis cluster client.
3. `user_name` equal to the user id for an IAM user, and the name length and character limits.
4. The ARN forms in the connect policy and that no other resource is needed.
5. That `tls_enabled` is on by default and cannot be switched off with IAM users.
6. The token signing scope `memorydb` with no `ResourceType` parameter (in `kv-redis`).
7. `PEXPIRE ... NX` and `EVAL` support, and the default `maxmemory-policy` (expected `noeviction`).
8. The smallest node type, and prices (node-hours plus data written).
9. The `cluster_endpoint` attribute order (`[0]` is the configuration endpoint).
