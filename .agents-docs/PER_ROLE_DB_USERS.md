# Per-role database users (Postgres)

Status: every role that touches the store has a user of its own in `secret` mode: ingest, consumer, record and notifier (landed
2026-11-30), api, cron and archive (landed 2026-11-30, second slice). The bootstrap role is the schema owner by design. Owner
decision, K-D7 in `KUBERNETES_DESIGN.md`, verbatim: "Land ingestion role and others first."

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
- **Kubernetes**: the chart needed no change; `stacks/kubernetes.ts` and the lane stack give ingest, api, consumer, cron (and notifier in
  the first) a user each, so the shared credential reaches the bootstrap Job alone. The values generator already puts each Secret key only in the workloads whose
  bindings carry it, so ingest's `secretKeyRef` set is its own URL only. `scripts/helm-check.mjs` (`assertRoleUsers`, plus the
  mutation `shared-database-secret-for-every-workload`) fails a render in which a pod holding a role credential also holds the
  shared one; `packages/platforms/kubernetes/src/values.test.ts` asserts the same on the generated values; the live lane checks the
  ingest pod's environment and that the database refuses the ingest user.

## Privilege matrix

Derived from the store repositories (`packages/adapters/store-sql/src/store.ts`, one row per method) and from which role calls which
method (`packages/core/src/*.ts`, `packages/http/src/*.ts`, `packages/platforms/kubernetes/src/app.ts`). S select, I insert, U update,
D delete. `ROLE_PRIVILEGES` in `postgres-roles.ts` is the executable form; `postgres-roles.integration.test.ts` checks every cell
(every table, every operation, per role) against a real server and exercises each role's store.

| Table | ingest | consumer | record | notifier | api | cron | archive |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `keys` | S | - | - | - | S | - | - |
| `orgs` | - | - | - | S | S | - | - |
| `projects` | - | S | S | S | S I U | S | S |
| `issues` | - | S I U | S I U | S | S U | S U | S U |
| `events` | - | S I U D | S I U | S | S | S D | S D |
| `issue_stats_hourly` | - | S I U | S I U | - | S | S D | S D |
| `issue_tag_counts` | - | S I U | S I U | - | S | - | - |
| `issue_tag_totals` | - | S I U | S I U | - | S | - | - |
| `releases` | - | - | - | - | S I U | - | - |
| `bundles` | - | S | - | - | S I U | S U D | - |
| `bundle_debug_ids` | - | S | - | - | S I | S D | - |
| `archive_states` | - | - | - | - | S | S I U | S I U |
| `erasures` | - | - | - | - | S I | S U | S U |
| `subject_manifests` | - | - | - | - | - | S I U | S I U |
| `schema_version` | - | - | - | - | - | - | - |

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

- **api** (`packages/http/src/api.ts`, `release-routes.ts`, `alert-routes.ts`, `core/src/artifact-bundles.ts`, `core/src/event-query.ts`,
  `core/src/erasure.ts` `ErasureService`): the project, organization, key and issue reads; `issues.update` (status; `S U`);
  `events.get` and `listByIssue`; the three statistics tables (`series`, `tagFacets`, `tagValues`); releases (`put` is an upsert,
  hence `I`) and the bundle upload protocol (`beginBundle` inserts into `bundles`, `putBundleDebugIds` inserts markers,
  `verifyAndActivateBundle` updates the bundle, `findBundleByDebugId` joins the two); `projects.put` for the alert rules; the
  erasure requests (`compareAndSetErasureRequest` with `expected = null` inserts, `get` and `list` read); and
  `EventQueryService` reading `archive_states` for the federated watermark (only a stack with an archive does; the grant is
  there for it).
- **cron** (`core/src/cron.ts`): `bundle-cleanup` (`listPendingBundles`, `claimPendingBundleCleanup`,
  `clearPendingBundleDebugIds`, `finishPendingBundleCleanup`: `bundles` S U D, `bundle_debug_ids` S D, `projects.list`); on a stack
  without an archive also `retention` (`projects.list`, `events.scanOlderThan` and `deleteBatch`, `stats.deleteBefore`, which is
  `delete ... where (issue_id, hour) in (select ...)` and needs S) and the erasure worker with the subject-index maintenance
  (`erasure.ts`: lease on `archive_states` through `createLeaseHolder`, ledger `erasures` list and CAS update,
  `events.get` and `deleteBatch`, `issues.repairAfterErasure` which reads `issues` and `events` and updates `issues`,
  `subject_manifests` through `SubjectIndex.compact` and `expire`).
- **archive** (`core/src/archival.ts`, `archive-housekeeping.ts`, `archive-planner.ts`, the erasure host of `subject-runtime.ts`):
  `projects.get` and `list`, `events.scanOlderThan` and `deleteBatch`, the lease and watermark in `archive_states`
  (`acquire` inserts at version 0), and, as the erasure host on a function platform with an archive, the same ledger,
  repair and manifest calls as cron, plus the statistics sweep (`retention` moves to the archive role there).

### Corrections to the provisional tables

The provisional tables of the first slice were derived from the repository names, not from the call sites. Corrected:

- **api**: no `D` on `bundles` or `bundle_debug_ids` (`deleteBundle` has no caller outside the contract suite; a future delete route
  must extend the matrix and its live test); `erasures` is `S I`, not `S I U` (the API only creates requests and reads them; the
  worker advances them); `archive_states` `S` was missing (federated watermark); `projects` is `S I U`, not `S U`, because
  `projects.put` is `insert ... on conflict do update`, which Postgres authorizes as INSERT plus UPDATE; no `subject_manifests`.
- **cron**: it needs `events` `S D` and `issues` `S U` for the erasure worker and the retention sweep (the table had `events` for
  `retention.ts` but not the repair); `bundle_debug_ids` is `S D` and `bundles` `S U D` (the table had `releases` and `U` on the
  marker table, neither is used); `issue_stats_hourly` `S D`; `erasures` is `S U` (the worker never creates a request, it CASes
  an existing version); no `orgs`.
- **archive**: it also hosts the erasure worker (`issues` `S U`, `erasures` `S U`) and the statistics sweep (`issue_stats_hourly` `S D`);
  `orgs` is not read; `erasures` is `S U`.

### What the table-level model cannot express

- `projects` `S I U` for api: the API writes only the alert rules (one JSON column) and never creates a project, but the upsert needs
  INSERT, and UPDATE covers every column and row. A column-level grant (`UPDATE (data)`) would not remove INSERT.
- `issues` `U` for api, cron and archive: api changes `status` and `data`, cron and archive only move the latest-event pointer in
  `data`. Postgres could grant `UPDATE (status, data)`; the model is table-level, so it stays table-level.
- `events` `D` for cron and archive: they delete only rows older than retention (or the erased subject's). Row-level security
  could express that and would add a policy per table; not done.
- **cron is the union.** With an archive on a function platform the erasure host, the retention sweep and the index maintenance move
  to the `archive` role, so there `cron` keeps `S D` on `events`, `S U` on `issues` and the ledger grants it does not use; the role
  user cannot know the stack's shape (`ROLE_PRIVILEGES` is static). On Kubernetes the archive role is its own workload (K-D6), so there too, with an archive, cron's erasure and retention grants go unused. A later
  slice could derive the matrix from the stack features (`stack-requirements.ts` already does for IAM).
- `archive_states` `S` for api is unused on a stack without an archive.
- `keys` is `S` for api although the API lists only keys of one project; the public part is not secret (it is in every DSN), and the
  project key table holds nothing else.

## Hardening: `PUBLIC` and `CREATE` on schema `public`

Before Postgres 15, `PUBLIC` holds `CREATE` on the schema `public` by default, so every role user could create tables despite having
no `CREATE` of its own. `ensureRoleUsers` therefore runs `revoke create on schema public from public` first, on every bootstrap
(idempotent; a no-op on 15 and newer, where the default is already closed), then checks `aclexplode(nspacl)` and refuses with
`RoleUserProvisionError("public-create-open")` when `PUBLIC` still holds it. The revoke works only for the schema's owner: on 14
the schema belongs to the bootstrap superuser, so a plain database owner's revoke changes nothing and bootstrap refuses instead of
silently leaving the hole. The operator then runs once, as that superuser, in the application database:

    grant create on schema public to <schema owner>;
    revoke create on schema public from public;

(on 15 and newer the database owner owns the schema and nothing is needed). The live test covers both: it grants `CREATE` to
`PUBLIC` first, runs the provisioning twice, and proves the role user's `create table` fails with 42501. It ran on the pinned
17.6 image and on `postgres:14-alpine` (`ERRTRAQ_TEST_POSTGRES_IMAGE=postgres:14-alpine pnpm test:postgres`; on 14 it also proves the
refusal path before the operator step). The default lane stays on the one pinned image.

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
