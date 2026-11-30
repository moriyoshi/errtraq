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
| `aws_elasticache_user` (default) | A user group must contain a user named `default` (verify); it is created with `off` and no password. |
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
2. The `default` user requirement and that `no-password-required` with `off` is accepted for it.
3. `user_id == user_name` for an IAM user, and the id and name length and character limits.
4. The ARN forms in the connect policy and that no other resource is needed.
5. Valkey 7 versus 8 on Serverless, and the minimum `max_ecpu_per_second`.
6. The serverless endpoint count (`endpoint[0]` is the primary) and whether port 6380 must be open.
7. The token signing scope `elasticache` and the `ResourceType=ServerlessCache` parameter (in `aws-signing`).
8. `PEXPIRE ... NX` support (needs Valkey 7.0 or later behaviour) on the serverless proxy.
