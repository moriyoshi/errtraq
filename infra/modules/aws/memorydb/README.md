# memorydb

Amazon MemoryDB (Valkey) for the errtraq KV port, in the operator's VPC or one this module creates, authenticated by IAM
(KV slice 7). Used by `memorydbKv` from `@moriyoshi/errtraq-kv-redis/memorydb/stack`; an existing cluster uses the
policy-only twin `../memorydb-iam-access`. It is the durable sibling of `../elasticache`: acknowledged writes are kept in a
Multi-AZ transaction log, so the KV survives a node or zone failure, at a per-node-hour price (see the docs page).
Facts that no real AWS account has confirmed yet are marked `(verify)`. Run B (2026-12-02, ap-northeast-1) confirmed most of the rest.

## Resources

| Resource | Notes |
| --- | --- |
| `aws_memorydb_cluster` | engine `valkey`, `engine_version` (default 7.3; 7.2 and 7.3 are on offer), `tls_enabled = true`, `data_tiering = false`, `node_type` (default `db.t4g.small`, 0.0518 USD per node-hour for Valkey), `num_shards` (1), `num_replicas_per_shard` (1), `snapshot_retention_limit` (1 day), optional `kms_key_arn`, your subnets through the subnet group, the server security group and the ACL. |
| `aws_memorydb_subnet_group` | The `subnet_ids`, or the created network's subnets. |
| `aws_security_group` and `aws_vpc_security_group_ingress_rule` | One rule per `client_security_group_ids` entry: TCP 6379 from that security group, nothing else. No CIDR, no egress rule. |
| `aws_memorydb_user` (IAM) | `user_name` equals the user id (confirmed), `authentication_mode.type = "iam"`, access string below. |
| `aws_memorydb_acl` | Lists exactly the IAM user. A cluster must have an ACL and the built-in `open-access` ACL is incompatible with IAM users (verify; the run did not try it). There is no `default` user to disable, unlike ElastiCache. |

Access string: `on ~<key_prefix>* resetchannels -@all +get +set +del +eval +incrby +pexpire +ping +hello +cluster|slots +cluster|shards
+client|setinfo`, the same as the ElastiCache module. `kv.ts` sends `GET`, `SET`, `DEL` and `EVAL`; the counter script runs
`GET`, `INCRBY` and `PEXPIRE` inside `EVAL`; the counter script ran under this access string, but whether the ACL checks each
inner command separately was not exercised (verify). The remaining commands are what node-redis and its cluster client send
on connect. MemoryDB accepts the `command|subcommand` entries and the node-redis cluster client works with them (run B,
2026-12-02). A standalone (non-cluster) client gets `MOVED` on MemoryDB, so the cluster client is required (ElastiCache
Serverless does not need it). `key_prefix` narrows the key pattern; an empty prefix allows every key. MemoryDB stores every access string with `resetchannels` after the key pattern (seen on a real cluster), so the module writes it that way and the plan stays clean.

## Inputs

Network: either `create_network = true` (the module calls `../private-network`, with `network_cidr` and `network_nat`,
default no NAT; leave `vpc_id`, `subnet_ids` and `client_security_group_ids` unset) or all three of those (a mix is
rejected). `name` (at most 29 characters: the longest derived name is `<name>-kv-subnets`, and MemoryDB names are at most 40,
verify), `tags`, `region`, and optional `key_prefix`, `kms_key_arn`, `node_type`, `num_shards`, `num_replicas_per_shard`,
`snapshot_retention_limit` and `engine_version`. There is no `protection` input and no `maintenance_window`.

## Per-role users

`role_users` (default `{}`) maps an errtraq role (`ingest`, `consumer`, `record`, `notifier`, `api`, `cron`, `archive`) to
the capabilities it holds on the KV (`read`, `write`, `delete`, at least one, distinct). Each entry creates an extra
`aws_memorydb_user` named `<name>-kv-<role>` (IAM authentication, id equal to name, confirmed) whose access string is
`on ~<key_prefix>* resetchannels -@all <commands> +ping +hello +cluster|slots +cluster|shards +client|setinfo`, where the commands come from
the role's capabilities only: `read` is `+get`, `write` is `+get +set +eval +incrby +pexpire`, `delete` is `+del`. A read-only
user can therefore not run `SET`, `EVAL` or `DEL`. The users are added to the ACL next to the shared user, which stays for the
bootstrap function and any function that hosts several roles (at most 100 users in a ACL, verify).

The `policies` output gains `role-<role>.primary` per entry: `memorydb:Connect` on the cluster and that role's user only (never the shared
user, never a wildcard). `role_user_names` maps each role to its user name; the stack delivers it as that role's
`ERRTRAQ_KV_REDIS_USER`. The user id `<name>-kv-<role>` must stay within 40 characters (verify), so a long `name` fails a
precondition when a long role such as `notifier` is listed.

## Outputs

`endpoint_address` and `port` (a string) of the cluster configuration endpoint, `cluster_name` (what the token is signed
for), `cluster_arn`, `user_name`, `server_security_group_id`, `vpc_id`, `subnet_ids` and `client_security_group_ids` (the
network of the cluster, created or the operator's: the platform's `vpcSubnetIds` and `vpcSecurityGroupIds` can take the last
two), and `policies`: `read`, `write` and `delete`, each `primary`, one document that allows only `memorydb:Connect` on
`arn:<partition>:memorydb:<region>:<account>:cluster/<name>` and `arn:<partition>:memorydb:<region>:<account>:user/<user>`
(both ARN forms confirmed: a policy without the user ARN is refused for new connections). IAM cannot tell a read from a
write: the ACL is the separation. IAM is checked only at `AUTH`: a connection that is already open keeps working after its
policy loses the user ARN.

## Operator requirements

- The functions must run in `subnet_ids` or subnets that route to them, with the `client_security_group_ids` attached.
  `awsLambda({ vpcSubnetIds, vpcSecurityGroupIds })` takes the same values.
- A function in a VPC has no internet egress. With `create_network` the VPC has the endpoints for SQS, S3, DynamoDB and
  Secrets Manager and no NAT gateway unless `network_nat` (billed hourly, see `../private-network/README.md`); with your
  own network give the subnets a NAT gateway or those endpoints. Only the functions that hold the KV join the VPC.
- Connect by the DNS name `endpoint_address` over TLS; the certificate names the host.
- Nodes bill per hour from creation, used or not.
- A shard failover (`failover-shard`, 1 shard with 1 replica) lost no data: a key written before it was read after it. While
  it ran, ingest answered 500 twice (about 13 s and 24 s after the request; one error was a `WRONGPASS` on the new primary,
  one an unavailable connection), then 200; the cluster reported available only after 1806 s.

## Confirmed against a real account (run B, 2026-12-02)

1. IAM authentication for Valkey on MemoryDB; the versions on offer are 7.2 and 7.3 (the default 7.3 was used).
2. The access string syntax and that every listed command is accepted, with `+cluster|slots` and `+client|setinfo` enough for
   the node-redis cluster client. MemoryDB stores the string with `resetchannels` after the key pattern.
3. `user_name` equal to the user id for an IAM user.
4. The ARN forms in the connect policy, and that no other resource is needed.
5. `tls_enabled` is on. Whether it can be switched off with IAM users was not recorded.
6. The token signing scope `memorydb` with no `ResourceType` parameter.
7. `PEXPIRE ... NX` and `EVAL` support, and `maxmemory-policy` `noeviction`.
8. The node type `db.t4g.small` and its price, 0.0518 USD per node-hour (Redis 0.074).
9. The `cluster_endpoint` attribute order: `[0]` is the configuration endpoint.
10. Per-role users: several IAM users in one ACL, each connected with its own token, and the same pass as ElastiCache for a
    read-only user (handshake and `GET`).

## Still unconfirmed (verify)

1. Whether the built-in `open-access` ACL really is incompatible with IAM users.
2. Whether the ACL checks the commands inside `EVAL` one by one.
3. The user name length limit (40 characters), the character limits, and the 100-user limit of an ACL.
4. That `tls_enabled` cannot be switched off with IAM users, and the smallest node type on offer.
