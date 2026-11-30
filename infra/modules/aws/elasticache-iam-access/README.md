# elasticache-iam-access

The policy-only twin of `../elasticache`, for an ElastiCache Serverless cache the operator already runs (KV slice 2).
It creates no resource. Inputs `cache_name`, `user_name` (the IAM-authenticated user, whose id equals its name, verify) and
`region`, all validated without wildcards. Output `policies`: `read`, `write` and `delete`, each `primary`, one document that
allows only `elasticache:Connect` on the serverless cache ARN and the user ARN (verify both forms).

The operator's cache must already have the IAM user in its user group, an access string that allows `GET`, `SET`, `DEL`,
`EVAL`, `INCRBY` and `PEXPIRE` (see `../elasticache/README.md`), and accept port 6379 from the functions' security groups.
