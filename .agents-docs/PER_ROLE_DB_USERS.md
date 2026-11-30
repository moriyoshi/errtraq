# Per-role database users (Postgres)

Status: ingest, consumer, record and notifier have a user of their own (landed 2026-11-30). api, cron and archive do not yet; the
bootstrap role is the schema owner by design. Owner decision, K-D7 in `KUBERNETES_DESIGN.md`, verbatim: "Land ingestion role and
others first."

## Why

In Postgres `secret` mode (Kubernetes, standalone, any password stack) and in RDS `iam` mode, every role logs in as one user that
owns the schema. A compromised internet-facing pod (ingest takes untrusted bytes from the public internet) could therefore read,
change or delete everything: events, issues and the project keys in the store. It is defence in
depth, not a functional need: the code of the ingest role only ever reads one table. Cloud SQL `cloudsql-iam` already has one IAM
user per function (`postgres-cloudsql.ts`, `memberTableStatements`); it stays as is, with the gap noted below.

## Design

- The **schema owner** stays the bootstrap/migration user: the shared connection string (`secret` mode), the RDS IAM user, the
  Cloud SQL bootstrap user. Runtime roles never own a table and never have DDL.
- A role user is a plain `LOGIN` role (`nosuperuser nocreatedb nocreaterole noinherit nobypassrls`) with `CONNECT` on the
  database, `USAGE` (never `CREATE`) on the schema, and the table privileges of the matrix below, nothing else (no `TRUNCATE`,
  `REFERENCES`, `TRIGGER`, no sequences, no default privileges).
- **Provisioning** runs in the bootstrap workload, after the migrations, as the schema owner (`ensureRoleUsers` in
  `postgres-admin.ts`, called from `create()` in `postgres.ts`). It creates a missing user (this needs `CREATEROLE` on the owner;
  an operator can create the users first with `LOGIN` and no other attribute, and then the owner needs nothing extra), and
  refuses an existing user that is superuser, creates roles or databases, bypasses row security or cannot log in. The password
  comes from the role's own connection string and is set at creation only: rotate it with `ALTER ROLE` and then the Secret, never
  by re-running bootstrap. (Statement logging that includes DDL would record the password at creation; keep `log_statement` below
  `ddl` on the owner's session, or create the users yourself.)
- **Grants converge after every migration, instead of default privileges.** Each bootstrap run revokes every table and sequence
  privilege of the role in the schema and grants the matrix on the tables that exist. A table a later migration adds therefore
  stays closed to every role user until the matrix (`ROLE_PRIVILEGES` in `postgres-roles.ts`) names it; default privileges would
  hand ingest every future table. A stray manual grant is revoked at the next bootstrap. Cost: one revoke and a handful of grants
  per role per bootstrap, which is negligible next to the migration lock. A schema that is newer than the code (a rollback) keeps
  the role's matrix tables only.
- **Delivery.** `postgres({ mode: "secret", secret, roleUsers: { ingest: variable(...), ... } })` (`postgres-stack.ts`). Each entry
  is one more secret binding `ERRTRAQ_POSTGRES_SECRET_<ROLE>` with `dedicatedTo: <role>`; the shared binding gets
  `withheldWhenDedicated`. Core (`deriveAccessFor` in `stack-validation.ts`) delivers a dedicated binding to a function whose roles
  are exactly that role, and to the bootstrap function; it withholds the shared binding from a function that has its own. A
  function that hosts several roles (standalone, a grouped function) keeps the shared credential: it needs the union anyway. At
  runtime `create()` connects with the shared credential if it has it, else with the single role credential; only a workload that
  has both (bootstrap) provisions.
- **Readiness.** The pods' `/ready` probe used `projects.list`, which would have forced a `projects` grant on ingest. An
  ingest-only workload now probes with a key lookup that finds nothing (`getKey` in `packages/platforms/kubernetes/src/app.ts`).
- **Kubernetes**: the chart needed no change. The values generator already puts each Secret key only in the workloads whose
  bindings carry it, so ingest's `secretKeyRef` set is its own URL only. `scripts/helm-check.mjs` (`assertRoleUsers`, plus the
  mutation `shared-database-secret-for-every-workload`) fails a render in which a pod holding a role credential also holds the
  shared one; `packages/platforms/kubernetes/src/values.test.ts` asserts the same on the generated values; the live lane checks the
  ingest pod's environment and that the database refuses the ingest user.

## Privilege matrix

Derived from the store repositories (`packages/adapters/store-sql/src/store.ts`, one row per method) and from which role calls which
method (`packages/core/src/*.ts`, `packages/http/src/*.ts`, `packages/platforms/kubernetes/src/app.ts`). S select, I insert, U update,
D delete. `ROLE_PRIVILEGES` in `postgres-roles.ts` is the executable form; `postgres-roles.integration.test.ts` checks every cell
(every table, every operation, per role) against a real server and exercises each role's store.

| Table | ingest | consumer | record | notifier |
| --- | --- | --- | --- | --- |
| `keys` | S | - | - | - |
| `projects` | - | S | S | S |
| `orgs` | - | - | - | S |
| `issues` | - | S I U | S I U | S |
| `events` | - | S I U D | S I U | S |
| `issue_stats_hourly` | - | S I U | S I U | - |
| `issue_tag_counts` | - | S I U | S I U | - |
| `issue_tag_totals` | - | S I U | S I U | - |
| `bundle_debug_ids` | - | S | - | - |
| `bundles` | - | S | - | - |
| every other table | - | - | - | - |

Where each cell comes from:

- **ingest**: `IngestService.authenticate` calls `store.projects.getKey` (`core/src/ingest.ts`), which is
  `select ... from keys where lookup = $1` (`store.ts`, `projects.getKey`). The rate limit lives in KV, the envelope in the blob
  store, the claim check in the queue: nothing else is in SQL. The readiness probe is the same lookup (see above).
- **consumer** (direct mode; the grouped consumer needs less, the direct one is the superset): `recordEvent` (`recordOne`,
  `writeStats`, `addCounters`: insert-if-absent on `events`, select and upsert on `issues`, counter upserts on the three stats
  tables, hence S I U), `events.get`, `events.deleteBatch` (D on `events`), `issues.get`, `issues.repairAfterErasure` (S on
  `events`, U on `issues`), `projects.get` (rate limits, subject runtime `projects.list`, readiness), `releases.findBundleByDebugId`
  (a join of `bundle_debug_ids` and `bundles`). `consumer.ts`, `erasure.ts` (`deleteBatch`, `repairAfterErasure`).
- **record** (grouped mode): `issues.get`, `recordEvents` (same tables as the consumer's record path), `projects.get` for the
  per-project limits and the readiness probe. `record-handler.ts`. It never deletes.
- **notifier**: `events.get`, `issues.get`, `projects.get`, `projects.getOrg` (`notifier.ts`). Read only.
- **bootstrap**: the schema owner (shared credential), DDL, `schema_version`, creates org, project and key through the ordinary
  repositories. Not a role user.
- **issuer**: no store access at all (`ISSUER_ROWS` in `core/src/stack-requirements.ts`); it never receives a database binding.

Still open (provisional reading of the code, to be verified role by role before they land, each with a live test as above):

| Table | api | cron | archive |
| --- | --- | --- | --- |
| `orgs`, `projects` | S, U on `projects` (`alert-routes.ts` `projects.put`; `getOrCreateActiveKey` is bootstrap only) | S | S |
| `keys` | S (`listKeys`) | - | - |
| `issues` | S U (`issues.update`) | S U (`repairAfterErasure` through the erasure worker) | - |
| `events` | S | S D (`retention.ts`, `erasure.ts`) | S D (`archival.ts`) |
| stats tables | S | `issue_stats_hourly` S D (`stats.deleteBefore`) | - |
| `releases`, `bundles`, `bundle_debug_ids` | S I U, D on bundles and ids (`release-routes.ts`, `deleteBundle`) | S U D (`bundle-cleanup.ts`) | - |
| `archive_states`, `erasures`, `subject_manifests` | S, I U on `erasures` | S I U | S I U |

Why they wait: the api and cron roles run several features (erasure, archive, retention, bundle cleanup, alerts), each conditioned
on stack features, and a wrong cell fails a request or a job at runtime, so each gets the same live test (a real call per
repository method) before it ships. Adding one is: a matrix entry in `ROLE_PRIVILEGES`, the role name in `ROLE_USER_ROLES`, the live
test; no core, platform or chart change.

## Other modes

- **Cloud SQL `cloudsql-iam`**: unchanged. One IAM user per function, created by Terraform; the bootstrap user owns the tables and
  grants the others full DML on every table plus default privileges (`memberTableStatements`). It could reuse `ROLE_PRIVILEGES`
  and the revoke-then-grant statements (`roleUserGrantStatements`) per function role instead of blanket DML; not done because the
  function-to-role map there is by service account, and a wrong cell would again fail at runtime. Gap, open.
- **RDS `iam`**: one IAM database user per stack (`rds-iam-access` takes one `database_user`, the policy grants `rds-db:connect`
  for that user). Per-role users do not fit without changing that module to emit one policy per role user and per function, and
  `ensureIamUsers` to create them with `rds_iam` (the member path of Cloud SQL, `members`, is the pattern). Gap, open; no cloud
  account was used.
- **Standalone, libSQL, D1, MySQL**: one process hosts every role (or the store has no users); nothing to split.
