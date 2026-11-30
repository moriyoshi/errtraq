# memorystore-iam-access

The policy-only twin of `../memorystore`, for a Memorystore for Valkey instance the operator already runs (KV slice 4).
It creates no resource. Inputs `project`, `region` and `instance_id`, all required and validated without wildcards. Output
`policies`: `read`, `write` and `delete`, each `primary`, one document
`[{ role = "roles/memorystore.dbConnectionUser", resource = "projects/<project>", condition }]` with a condition on exactly
that instance (verify the role name, condition support and the resource type).

The operator's instance must have `authorization_mode = IAM_AUTH` and `transit_encryption_mode = SERVER_AUTHENTICATION`, a
private endpoint reachable from Cloud Run's network (Direct VPC egress), and its CA must reach the function (`caPem` or
`caPath` of the selection). IAM is the only gate: any holder of the role has full access to the instance.
