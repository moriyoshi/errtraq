# elasticache

ElastiCache Serverless (Valkey) for the errtraq KV port, in the operator's VPC, authenticated by IAM (KV slice 2).
Used by `elasticacheKv` from `@moriyoshi/errtraq-kv-redis/elasticache/stack`; an existing cache uses the policy-only
twin `../elasticache-iam-access`. Facts that no real AWS account has confirmed yet are marked `(verify)`.

## Resources

| Resource | Notes |
| --- | --- |
| `aws_elasticache_serverless_cache` | engine `valkey`, `major_engine_version` 7 or 8 (verify which ElastiCache offers), your `subnet_ids`, the server security group, the user group, optional `kms_key_id` and `cache_usage_limits`. No snapshots (the KV is TTL data). |
| `aws_security_group` and `aws_vpc_security_group_ingress_rule` | One rule per `client_security_group_ids` entry: TCP 6379 from that security group, nothing else. No CIDR, no egress rule. The serverless reader port 6380 is not opened (verify whether it is needed). |
| `aws_elasticache_user` (IAM) | `user_id == user_name` (verify), `authentication_mode.type = "iam"`, access string below. |
| `aws_elasticache_user` (default) and `random_password` | A user group must contain a user named `default` (verify); it is created with `off -@all` and a random password that is never used. Valkey refuses `no-password-required` for any user (seen on a real account). |
| `aws_elasticache_user_group` | The two users, engine `valkey`. |

Access string: `on ~<key_prefix>* -@all +get +set +del +eval +incrby +pexpire +ping +hello +cluster|slots +cluster|shards
+client|setinfo`. `kv.ts` sends `GET`, `SET`, `DEL` and `EVAL`; the counter script runs `GET`, `INCRBY` and `PEXPIRE`
inside `EVAL`, which the ACL checks per command (verify). The remaining commands are what node-redis and its cluster client
send on connect (verify each; the `command|subcommand` syntax, and whether ElastiCache accepts every one, are unconfirmed).
`key_prefix` narrows the key pattern; an empty prefix allows every key.

## Inputs

Network: either `create_network = true` (the module calls `../private-network`, with `network_cidr` and `network_nat`,
default no NAT; leave `vpc_id`, `subnet_ids` and `client_security_group_ids` unset) or all three of those (a mix is
rejected). `name` (at most 29 characters: the longest derived id is `<name>-kv-default`, and ElastiCache ids are at most 40,
verify), `tags`, `region`, `vpc_id`, `subnet_ids`, `client_security_group_ids`, and optional `key_prefix`, `kms_key_id`,
`max_data_gb`, `max_ecpu_per_second` (at least 1000, verify), `major_engine_version`. There is no `protection` input: the
KV holds expiring data and the resource has no deletion-protection argument (verify).

## Per-role users

`role_users` (default `{}`) maps an errtraq role (`ingest`, `consumer`, `record`, `notifier`, `api`, `cron`, `archive`) to
the capabilities it holds on the KV (`read`, `write`, `delete`, at least one, distinct). Each entry creates an extra
`aws_elasticache_user` named `<name>-kv-<role>` (IAM authentication, id equal to name, verify) whose access string is
`on ~<key_prefix>* -@all <commands> +ping +hello +cluster|slots +cluster|shards +client|setinfo`, where the commands come from
the role's capabilities only: `read` is `+get`, `write` is `+get +set +eval +incrby +pexpire`, `delete` is `+del`. A read-only
user can therefore not run `SET`, `EVAL` or `DEL`. The users are added to the user group next to the shared user, which stays for the
bootstrap function and any function that hosts several roles (at most 100 users in a user group, verify).

The `policies` output gains `role-<role>.primary` per entry: `elasticache:Connect` on the cache and that role's user only (never the shared
user, never a wildcard). `role_user_names` maps each role to its user name; the stack delivers it as that role's
`ERRTRAQ_KV_REDIS_USER`. The user id `<name>-kv-<role>` must stay within 40 characters (verify), so a long `name` fails a
precondition when a long role such as `notifier` is listed.

## Outputs

`endpoint_address` and `port` (a string) of the primary endpoint, `cache_name` (what the token is signed for), `cache_arn`,
`user_name`, `server_security_group_id`, `vpc_id`, `subnet_ids` and `client_security_group_ids` (the network of the cache,
created or the operator's: the platform's `vpcSubnetIds` and `vpcSecurityGroupIds` can take the last two), and `policies`: `read`, `write` and `delete`, each `primary`, one document that
allows only `elasticache:Connect` on `arn:<partition>:elasticache:<region>:<account>:serverlesscache:<name>` and
`arn:<partition>:elasticache:<region>:<account>:user:<user>` (verify both ARN forms). IAM cannot tell a read from a
write: the ACL is the separation.

## Operator requirements

- The functions must run in `subnet_ids` or subnets that route to them, with the `client_security_group_ids` attached.
  `awsLambda({ vpcSubnetIds, vpcSecurityGroupIds })` takes the same values.
- A function in a VPC has no internet egress. With `create_network` the VPC has the endpoints for SQS, S3, DynamoDB and
  Secrets Manager and no NAT gateway unless `network_nat` (billed hourly, see `../private-network/README.md`); with your
  own network give the subnets a NAT gateway or those endpoints. Only the functions that hold the KV join the VPC.
- Connect by the DNS name `endpoint_address` over TLS; the certificate names the host.

## Unconfirmed against a real account (verify)

1. The access string syntax and that every listed command is accepted, and that `+cluster|slots` and `+client|setinfo`
   suffice for the node-redis cluster client.
2. The `default` user requirement (the RBAC guide says a Valkey group needs none; the CreateUserGroup API lists `DefaultUserRequired`).
3. `user_id == user_name` for an IAM user, and the id and name length and character limits.
4. The ARN forms in the connect policy and that no other resource is needed.
5. Valkey 7 versus 8 on Serverless, and the minimum `max_ecpu_per_second`.
6. The serverless endpoint count (`endpoint[0]` is the primary) and whether port 6380 must be open.
7. The token signing scope `elasticache` and the `ResourceType=ServerlessCache` parameter (in `aws-signing`).
8. `PEXPIRE ... NX` support (needs Valkey 7.0 or later behaviour) on the serverless proxy.
9. Per-role users: that several IAM users in one user group can each be connected to with its own token, that the `elasticache:Connect` resource for each is `...:user:<id>`, and the per-account and per-group user limits (100 users in a group).
10. That a read-only ACL (`+get` and the housekeeping) lets node-redis finish its handshake and run `GET`.
