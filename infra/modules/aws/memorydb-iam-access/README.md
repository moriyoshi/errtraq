# memorydb-iam-access

The policy-only twin of `../memorydb`, for a MemoryDB cluster the operator already runs (KV slice 7). It creates no
resource. Inputs `cluster_name`, `user_name` (the IAM-authenticated user, whose id equals its name, verify) and `region`,
all validated without wildcards. Output `policies`: `read`, `write` and `delete`, each `primary`, one document that allows
only `memorydb:Connect` on the cluster ARN and the user ARN (verify both forms).

The operator's cluster must already have the IAM user in an ACL attached to it, an access string that allows `GET`, `SET`,
`DEL`, `EVAL`, `INCRBY` and `PEXPIRE` (see `../memorydb/README.md`), TLS on, and accept port 6379 from the functions'
security groups.
