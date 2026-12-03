# Postgres SQL Store and RDS IAM Authentication

## Summary

The SQL store runs on Postgres with byte-wise collation, advisory locks and a small reusable `pg` pool. On AWS the pool authenticates to RDS with SigV4 IAM tokens, and the Terraform module grants `rds-db:connect` for one database user; Lambda VPC placement is wired by a platform variable. Per-role database users were added later and refine the single-identity model recorded here (see Pitfalls and [../PER_ROLE_DB_USERS.md](../PER_ROLE_DB_USERS.md)).

## Key Facts

- Postgres: byte-wise `C` collation, bigint decoding, transaction-scoped advisory locks, server-side statement and idle-transaction timeouts (Postgres cancels work before a connection returns to the pool).
- Record insertion takes the per-issue advisory lock before the event write, so concurrent issue updates do not lose bumps. Same-project initial key creation and schema migration each have separate locks.
- RDS IAM password = SigV4 presigned `rds-db` connect URL, signed on each new pool connection with the current environment credentials; hostname-verified TLS. Lambda ZIP default CA file: `/var/runtime/ca-cert.pem`; other runtimes must supply a maintained PEM path (including ACM/ATS roots for RDS Proxy). IAM selection requires a platform that guarantees AWS credentials.
- The RDS IAM access module grants `rds-db:connect` only to the configured resource ID and one PostgreSQL user in the provider's account. In this first design read, write and delete share that single identity: IAM controls the connection, PostgreSQL privileges determine operations, and validation reports this scope.
- Lambda VPC placement applies to every physical function, with the AWS-required EC2 network-interface actions on `*` and an explicit paired subnet / security-group precondition.
- Infrastructure-only platform variable references are declared separately from runtime config references, so VPC inputs do not silently enable undelivered adapter config variables.

## Details

- Statistics: Postgres correlation statistics on event issue and bundle scope are necessary for the tested large-table distributions to choose ordered index paths under default planner settings. Other statistics or settings can still yield other plans.
- Token verification: the independently computed HMAC vector was cross-checked against an offline AWS CLI token using dummy session credentials.
- Winterbaume accepted but dropped `VpcConfig` on Lambda create/readback (#62); the emulated Postgres fixture re-probed before excluding the block in its temporary module copy. This was fixed at v0.2.10 and the exclusion is gone (see [winterbaume-emulator-harness.md](winterbaume-emulator-harness.md)).
- Standalone secret identifiers resolve through the supplied environment; deployed secret resolution is done by the Lambda secrets source (M3g).
- Real networking, IAM authentication, token expiry and the Lambda CA bundle were M3h checks, later verified on real AWS; see [aws-real-run-lessons.md](aws-real-run-lessons.md).

## Files

- `packages/adapters/store-sql/` (Postgres driver, pool, migrations) and its RDS IAM token signer.
- `infra/modules/aws/rds-iam-access` (policy module) and `infra/modules/aws/lambda-app` (VPC wiring).
- [../PER_ROLE_DB_USERS.md](../PER_ROLE_DB_USERS.md), [../../ARCHITECTURE.md](../../ARCHITECTURE.md).

## Test Coverage

- The shared store contract runs against Postgres (opt-in, needs a database server); Postgres separate-pool bootstrap concurrency tests; Terraform contract tests for the IAM grant and VPC preconditions; emulated Postgres fixture for the module.
- Planner-sensitive large-table distributions are tested with the statistics above.

## Pitfalls

- The 255-character indexed key boundary needs a deliberate port-level treatment.
- Earlier belief (superseded later): one shared PostgreSQL identity for read, write and delete roles. Per-role users (K-D7, `roleUsers` in Postgres `secret` mode) now give each store-touching role its own user; check `PER_ROLE_DB_USERS.md` before assuming the single-identity model.
- RDS Proxy requires its own CA handling and refuses some startup options; see TODO.md for the admin-client `statement_timeout` item.
- The planner can choose unexpected plans when statistics differ; do not rely on default planner choices for ordered access in new queries without testing large tables.

Sources: 2026-11-21 — M3f Postgres SQL store; 2026-11-21 — M3f2 RDS IAM authentication, part 1; 2026-11-21 — M3f2 RDS IAM policy and Lambda VPC.
