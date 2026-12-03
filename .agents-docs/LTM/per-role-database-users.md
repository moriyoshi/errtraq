# Per-Role Database Users (K-D7)

## Summary

Each errtraq role (ingest, consumer, record, notifier, api, cron, archive) can connect to Postgres as its own least-privilege database user, with grants re-applied per migration from a static matrix (`ROLE_PRIVILEGES`, now `rolePrivileges(role, { archive })`). The mechanism is core (`Binding.dedicatedTo` and `withheldWhenDedicated`) so it works on Kubernetes (`secret` mode), Lambda and Cloud Run (`secret` mode), RDS (`iam`) and Cloud SQL (narrowing). The full matrix and reasons are in [`../PER_ROLE_DB_USERS.md`](../PER_ROLE_DB_USERS.md); architecture in [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md).

## Key Facts

- **Mechanism**: capabilities cannot tell roles apart (consumer, api and cron all hold store `read`), so `Binding.dedicatedTo` (delivered to a function whose roles are exactly that role, and to the bootstrap function) and `Binding.withheldWhenDedicated` (the shared credential a function with its own is not given) live in `stack-model.ts`, `stack-schema.ts` and `deriveAccessFor` (`stack-validation.ts`). `secretReads` is derived after pruning, so IAM secret reads follow. A function hosting several roles keeps the shared credential.
- **Grants**: re-grant per migration (not default privileges); `revoke all ... from role` first so removed or stray grants converge. A table added by a migration is closed to role users until `ROLE_PRIVILEGES` names it.
- **Stack shape is a fact**: `rolePrivileges(role, { archive })`; the shape reaches the store as `CreateContext.archive`, set by `constructDeployedPlan` for the `store` selection from `plan.archive`. With an archive cron keeps bundle cleanup only (`projects` S, `bundles` S U D, `bundle_debug_ids` S D) and api gains `archive_states` S; without one cron hosts the erasure worker and retention and api has no `archive_states`.
- **PUBLIC-CREATE hardening**: `ensureRoleUsers` revokes `create` on schema `public` from `public` and verifies through `aclexplode(nspacl)`, refusing with `public-create-open`.
- Workers with Postgres has no per-role users. No cloud account has run the Lambda, Cloud Run, RDS or Cloud SQL forms (list in `PER_ROLE_DB_USERS.md` "Unproven").

## Details

### Roles and the matrix

- Ingest, consumer, record, notifier first (K-D7). Ingest is exactly `select` on `keys`.
- **Matrices come from call sites, and the provisional tables were wrong both ways.** api needs `projects` `S I U` (alert-rules write is an upsert and Postgres authorizes `insert ... on conflict do update` as INSERT plus UPDATE), `archive_states` `S` (federated query reads the watermark, only on a stack with an archive) and `erasures` `S I`; no delete anywhere (`deleteBundle` has no caller outside the contract suite). cron needs `events` `S D` and `issues` `S U` (retention and the erasure worker's pointer repair), `bundles` `S U D`, `bundle_debug_ids` `S D`, `issue_stats_hourly` `S D`, ledger and lease tables; `erasures` is `S U` (the worker only CASes an existing version). archive hosts the erasure worker too, so it carries the same ledger grants plus `issues` `S U` and the statistics sweep.
- **Derive grants from the whole process, not the request path.** Every pod's `/ready` ran `store.projects.list`, so a keys-only ingest user would be unready forever; an ingest-only workload now probes with `getKey("errtraq-readiness-probe")`. Likewise `stats.deleteBefore` is `delete ... where (...) in (select ...)`, which needs SELECT.
- Open narrowing: column-level `UPDATE`, row-level security, matrix derived from stack features.

### Password and role handling

- `create role ... password` cannot take a bind parameter, so the literal is quoted client-side (`quoteLiteral`, `E''` form when a backslash is present); the password is set at creation only. DDL statement logging would record it (documented). An existing role with superuser, createrole, createdb, bypassrls or no login is refused rather than altered.
- PUBLIC-CREATE: found by running it. On Postgres 14 the `public` schema belongs to the bootstrap superuser, so a database owner's REVOKE is a silent no-op (warning only), and a plain owner cannot create tables once PUBLIC loses CREATE unless granted explicitly. So code checks instead of trusting the statement, and the operator step is `grant create on schema public to <owner>; revoke create on schema public from public;` as the schema owner. `PUBLIC` also keeps `TEMP` on the database; left alone (not a persistence or data-access risk).

### Kubernetes

- `stacks/kubernetes.ts` and the lane stack give api and cron users (the shared URL reaches the bootstrap Job alone); goldens, the values README snapshot and `values.test.ts` follow (every dedicated workload gets its own key and no other). The chart and generator needed no change for the first four roles. Lane (`pnpm test:k8s-emulated`) passed in 106 s: pods and CronJob templates carry their own user only, api and cron users are refused outside their matrix, and the SDK run, release path and the three CronJobs (`bundle-cleanup`, `retention`, `staged-recovery`) ran as those users.

### Cloud platforms

- **Lambda and Cloud Run in `secret` mode** needed no platform code: `dedicatedTo` and `withheldWhenDedicated` give each function its own binding and both platforms derive secret reads from delivered bindings. New stacks `aws-postgres-roles`, `gcp-postgres-roles`; `stacks/postgres-role-users.test.ts`; generated roots `postgres-secret-roles` and `gcp-postgres-roles`; 12 root mutations. Lambda's 4 KB budget: a function carries one secret ARN either way, only bootstrap carries five. The bootstrap function of a secret-mode stack has no IAM store grant (`assertBootstrapScope` expects `kv` only for it).
- **RDS `iam`**: `InfraDescriptor.rolePolicies` (role to policy output) replaces the capability's policy for a function whose roles are exactly that role. `rds-iam-access` takes `role_users` and emits `policies["role-<role>"].primary`, one `rds-db:connect` per user ARN; `postgres({ mode: "iam", roleUsers })` delivers `ERRTRAQ_POSTGRES_USER_<ROLE>` (`dedicatedTo`) and withholds the owner `ERRTRAQ_POSTGRES_USER`. `ensureIamUsers` (rds flavor) creates missing role users (plain login, `rds_iam`, refuses excess attributes) as administrator; `ensureMemberGrants` applies the matrix as owner after migrations. `noinherit` is deliberately left off: whether `rds_iam` membership works under `noinherit` is undocumented.
- **Cloud SQL**: `memberTableStatements` (blanket DML plus default privileges) was replaced by `revoke ... default privileges` plus `roleUserGrantStatements` per user over the union of its roles' matrices. The platform module also sets `ERRTRAQ_POSTGRES_GRANT_ROLES=user=role+role,...` on the bootstrap service and `gcpHostBindings` passes it through. The G8 run 2 lesson: the runtime delivers declared bindings only, so a platform-set variable must be passed by the host (`auth.ts`), pinned by a unit test. `ensureIamUsers` also closes `PUBLIC` `CREATE` when there are other users (a refusal on 14 and older until the operator revokes it; an admin in `cloudsqlsuperuser` probably can, unproven). `CLOUDSQL_USER_REMOVAL.md` got a note.

## Files

- `packages/core/src/stack-model.ts`, `stack-schema.ts`, `stack-validation.ts` (`deriveAccessFor`); the postgres store package (`ROLE_PRIVILEGES` / `rolePrivileges`, `ensureRoleUsers`, `ensureIamUsers`, `ensureMemberGrants`, `roleUserGrantStatements`, `quoteLiteral`); `infra/modules/aws/rds-iam-access`; `infra/modules/google/cloud-run-app`; `stacks/kubernetes.ts`, `stacks/aws-postgres-roles`, `stacks/gcp-postgres-roles`; [`../PER_ROLE_DB_USERS.md`](../PER_ROLE_DB_USERS.md).

## Test Coverage

- `postgres-roles.integration.test.ts` (opt-in, `pnpm test:postgres`): schema owner is `CREATEROLE` but not superuser (as on a managed service); 7 roles x every table x 7 privileges via `has_table_privilege`; each role's real store methods and repository paths; refusals as SQLSTATE 42501; the hardening case grants CREATE to PUBLIC, provisions twice and proves `create table` is refused (pinned 17.6 image and `postgres:14-alpine` via the `ERRTRAQ_TEST_POSTGRES_IMAGE` override in `scripts/test-postgres.mjs`); flipping archive shape both ways checks convergence.
- `postgres-iam-roles.integration.test.ts` (stand-in users, since an IAM login cannot be emulated): RDS creation and `rds_iam` membership, exact matrix per role and shape, convergence, stray grant and default-privilege revocation, refusal of excess attributes; Cloud SQL narrowing from the blanket state.
- Module tests for `rds-iam-access`, `cloud-run-app` (`GRANT_ROLES`); mutations `rds-role-*`, `rds-owner-policy-lost`, `run-grant-roles-*`, root mutations `pg-secret-*`, `pg-iam-*`, `gcp-pg-secret-*`. `pnpm test:cloudsql-emulated` runs the real cloudsql `create()` path over a unix socket.

## Pitfalls

- Default privileges would grant every role every future table: the opposite of least privilege.
- `drop database ... with (force)` produced unhandled pool errors; close the pools first and drop without `force`.
- `roleUserGrantStatements` initially validated names with the plain-login regex and would have refused every IAM user name (`a@p.iam`); it accepts the IAM shape and still refuses quotes and spaces.
- `z.record(role-enum, ...)` is exhaustive in zod 4, so optional `rolePolicies` needs `z.partialRecord`.
- The existing mutation `rds-iam-wildcard-resource` had to be re-pointed when the ARN prefix became a local.
- A fresh worktree needs `pnpm install --frozen-lockfile --offline` and `pnpm build` before the Kubernetes lane.
- Cron is the union of stack shapes only in the static form; with the shape-derived form its erasure and retention grants differ per shape.

Sources: 2026-11-30 Per-role database users (K-D7): ingest, consumer, record, notifier; 2026-11-30 Per-role database users: api, cron, archive, and the PUBLIC-CREATE hardening; 2026-11-30 Per-role database users on the cloud platforms: shape-derived cron, Lambda and Cloud Run `secret`, RDS `iam`, Cloud SQL narrowing.
