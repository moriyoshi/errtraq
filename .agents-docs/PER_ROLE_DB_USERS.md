# Per-role database users (Postgres and MySQL)

Status: every role that touches the store has a user of its own in `secret` mode: ingest, consumer, record and notifier (landed
2026-11-30), api, cron and archive (landed 2026-11-30, second slice). Third slice (2026-11-30): the grants follow the stack's
shape (archive or not), the same mechanism on AWS Lambda and Cloud Run in `secret` mode (offline-proven), one IAM database user
per role on RDS `iam` mode, and the Cloud SQL `cloudsql-iam` users narrowed from blanket DML to the role matrix. The cloud
paths are proven offline and against stand-in users on a real Postgres only, never on a real cloud (see "Unproven"). The
bootstrap role is the schema owner by design. Owner decision, K-D7 in `KUBERNETES_DESIGN.md`, verbatim: "Land ingestion role
and others first."

## Why

In Postgres `secret` mode (Kubernetes, standalone, any password stack) and in RDS `iam` mode, every role logs in as one user that
owns the schema. A compromised internet-facing pod (ingest takes untrusted bytes from the public internet) could therefore read,
change or delete everything: events, issues and the project keys in the store. It is defence in
depth, not a functional need: the code of the ingest role only ever reads one table. Cloud SQL `cloudsql-iam` already had one IAM
user per function; it now gets the matrix of the roles that function hosts instead of blanket DML (below).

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
  stays closed to every role user until the matrix (`rolePrivileges` in `postgres-roles.ts`) names it; default privileges would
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
D delete. `rolePrivileges(role, shape)` in `postgres-roles.ts` is the executable form; `postgres-roles.integration.test.ts` checks every cell
(every table, every operation, per role) against a real server and exercises each role's store.

The table is the stack without an archive. With an archive (`StackShape.archive`) two columns change: `api` also has `archive_states` S
(the federated watermark), and `cron` keeps only `projects` S, `bundles` S U D and `bundle_debug_ids` S D (bundle cleanup), because
the erasure worker, the retention sweep and the index maintenance run in the `archive` role.

| Table | ingest | consumer | record | notifier | api | cron | archive |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `keys` | S | - | - | - | S I U | S I U D (- with an archive) | S I U D |
| `orgs` | - | - | - | S | S | - | - |
| `projects` | - | S | S | S | S I U | S I U (S with an archive) | S I U |
| `issues` | - | S I U | S I U | S | S U | S U D (- with an archive) | S U D |
| `events` | - | S I U D | S I U | S | S | S D | S D |
| `issue_stats_hourly` | - | S I U | S I U | - | S | S D | S D |
| `issue_tag_counts` | - | S I U | S I U | - | S | S D (- with an archive) | S D |
| `issue_tag_totals` | - | S I U | S I U | - | S | S D (- with an archive) | S D |
| `releases` | - | - | - | - | S I U | S D (- with an archive) | S D |
| `bundles` | - | S | - | - | S I U | S U D | S U D |
| `bundle_debug_ids` | - | S | - | - | S I | S D | S D |
| `archive_states` | - | - | - | - | - (S with an archive) | S I U D (- with an archive) | S I U D |
| `erasures` | - | - | - | - | S I | S U D (- with an archive) | S U D |
| `subject_manifests` | - | - | - | - | - | S I U D (- with an archive) | S I U D |

### Project deletion (2026-12-10)

The purge (`purge.ts`, `ProjectPurgeRepo.deleteFamily`) and the rest of the deletion flow are hosted like the erasure worker: `cron`
without an archive, `archive` with one (`PROJECT_DELETE_HOST` in `postgres-roles.ts`, merged into both). New cells, by table: `projects`
I U (the progress and tombstone `put` is an upsert); `keys` S I U D (the key revoke is an upsert, the purge deletes the rows);
`issues` D, `releases` S D, `issue_tag_counts` and `issue_tag_totals` S D, `bundles` and `bundle_debug_ids` S D (the `archive` role had
none), and D on `archive_states`, `erasures` and `subject_manifests` (SELECT is needed by every keyed delete and by the primary-row
selection). `api` `keys` becomes S I U (owner decision Q3: the DELETE request revokes the DSN keys through `putKey`; never D).
`ingest` stays S. The purge adds one index (migration 13, `subject_manifests (project_id, pk)`); the other families are served by
existing indexes. Workers (D1, libsql) has no per-role users.
| `schema_version` | - | - | - | - | - | - | - |

### The `release` role (R2a, 2026-12-09)

An eighth user, `release`, for a stack that deploys the optional `release` function role (the release surface and whoami from
its own origin; `RELEASE_UPLOAD_PLAN.md`). It is not a column above because it is tiny and static:

| Table | release | api without the role | api with the role (`StackShape.release`) |
| --- | --- | --- | --- |
| `orgs` | S | S | S |
| `projects` | S | S I U | S I U |
| `releases` | S I U | S I U | S |
| `bundles` | S I U D | S I U D | S |
| `bundle_debug_ids` | S I D | S I D | S |

- `orgs` and `projects`: the authentication path (`getOrgBySlug`) and the project and organization resolution of the routes
  (`getProjectBySlug`, `get`, `listByOrg`, `getOrg`). `release` writes neither: the alert-rule upsert is the API's.
- `releases` S I U: `releases.put` is an upsert. `bundles` and `bundle_debug_ids`: `beginBundle`, `putBundleDebugIds`,
  `verifyAndActivateBundle`, the duplicate-marker read, and `deleteBundle` (bundle row and markers, hence D).
- No `keys` (no DSN routes), no `events`, `issues`, statistics, `erasures` or `kv_entries`: the surface reads none of them. The
  plan lists `deploys` too, but this schema has no such table (a deploy is not stored separately).
- With the role the API only lists releases and bundles, because every write of the surface answers 404 there (`releaseUrl`),
  so it keeps SELECT on those three tables and loses INSERT, UPDATE and DELETE. `projects` stays S I U for the alert rules.
  MySQL reuses the same matrix and adds the lock rows to any role that writes.
- Delivery follows the other roles: `ROLE_USER_ROLES` carries `release`, the binding is `ERRTRAQ_POSTGRES_SECRET_RELEASE`
  (`..._USER_RELEASE` in IAM mode), and the store learns the shape from `CreateContext.release` (set from `DeployedPlan.release`).
  TODO(R2b): the platforms deliver the binding and set the flag.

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
- **notifier**: `events.get`, `issues.get`, `projects.get`, `projects.getOrg` (`notifier.ts`), read only on those
  tables; since 2026-12-04 (6add673) it also writes the rule's last-fired time (`alert:last:<ruleId>`) to the durable KV,
  which on a SQL store is `store.kv`, so it holds `kv_entries` FULL (a put sweeps expired rows, so it deletes too; on
  MySQL that brings the lock-table rows).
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
- `keys` is `S I U` for api (the DELETE request revokes keys; see "Project deletion") although the API lists only keys of one project; the public part is not secret (it is in every DSN), and the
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

## The stack's shape reaches the store as a stack fact

`ROLE_PRIVILEGES` was one static table; `cron` carried the union of the stack shapes. `rolePrivileges(role, { archive })` now takes
the shape. The bootstrap workload learns it the same way every adapter learns stack facts: `deployedPlan` already carries
`archive: true` for a stack that selects an archive, and `constructDeployedPlan` passes `archive` to the **store** selection's
`create()` (`CreateContext.archive`, core `deployed-execution.ts`). Nothing is guessed at runtime and nothing new is delivered through
the environment. Every bootstrap re-grants, so toggling the archive in the stack converges at the next bootstrap (live test: the
shape changes both ways on one database and every cell of the matrix is checked). Platforms that dedicate the archive role
(function platforms, Kubernetes) are the only ones that use per-role users, so `archive` always means the archive role exists.

## Function platforms (AWS Lambda, Cloud Run), `secret` mode

The mechanism is platform-independent and needed no platform code: `Binding.dedicatedTo` and `withheldWhenDedicated` decide delivery,
and the platforms derive their secret reads from the delivered bindings. `stacks/aws-postgres-roles.ts` and
`stacks/gcp-postgres-roles.ts` are the examples. Tests: `stacks/postgres-role-users.test.ts` (each function's environment and secret
reads name only its own credential, the owner's only the bootstrap function, the Lambda 4 KB budget holds; a function's environment
carries one secret ARN, not five, so the budget does not grow except for the bootstrap function), and generated roots
`postgres-secret-roles` (AWS) and `gcp-postgres-roles` (Cloud Run) whose HCL tests compare the module's per-function secret grants
(IAM `secretsmanager:GetSecretValue` on Lambda, Secret Manager `secretAccessor` bindings on Cloud Run) with the deployment view and
with an independent expectation; root mutations try to hand a function another role's secret, the owner's, or drop its own.

## RDS `iam` mode: one IAM database user per role

`postgres({ mode: "iam", ..., user: <owner>, roleUsers: { ingest: "errtraq_ingest", ... } })`.

- **Delivery.** The owner name stays in `ERRTRAQ_POSTGRES_USER` (`withheldWhenDedicated`); each role user is
  `ERRTRAQ_POSTGRES_USER_<ROLE>` with `dedicatedTo`. A function that hosts exactly one such role receives its user name only; the
  bootstrap function receives the owner and all of them; a multi-role function keeps the owner.
- **IAM.** `InfraDescriptor.rolePolicies` (core) names, per role, a policy output that replaces the capability's own for a function that
  hosts exactly that role. `rds-iam-access` takes `role_users` and emits `policies["role-<role>"].primary`: one `rds-db:connect`
  policy per database user, resource `arn:...:dbuser:<resource id>/<user>` (no wildcard). The three capability policies keep naming the
  owner (bootstrap and multi-role functions). So a role's function can sign in as its own user and no other.
- **Provisioning** (`ensureIamUsers`, `flavor: "rds"`, as the administrator): a missing role user is created as a plain `LOGIN`
  (`nosuperuser nocreatedb nocreaterole nobypassrls`; `noinherit` is left off so `rds_iam` membership is unaffected, to confirm on RDS)
  and granted `rds_iam`, `CONNECT` and schema `USAGE`; an existing one with excess attributes is refused. `CREATE` on `public` is closed
  to `PUBLIC` first (refuses on 14 and older until the operator does it once).
- **Grants** (`ensureMemberGrants`, as the owner, after the migrations): revoke everything the user holds in the schema, revoke the owner's
  default privileges for it, grant the matrix for the stack shape on the tables that exist.
- **Tests.** Module contract tests (one policy per user, exact ARN, no wildcard, distinctness, validations); generated root
  `postgres-iam-roles` with an independent per-function assertion of the one `rds-db:connect` ARN; descriptor and runtime unit tests;
  `postgres-iam-roles.integration.test.ts` on a real Postgres with stand-in users (an IAM login cannot be emulated): creation and
  `rds_iam` membership, the exact matrix per role and shape, convergence, refusal of excess attributes, a later table staying closed.
  Mutations: 9 module and 8 root mutations (see `infra-mutations.json`, ids `rds-role-*` and `pg-iam-*`).

## Cloud SQL `cloudsql-iam`: the matrix instead of blanket DML

Cloud SQL already had one IAM database user per function (`google_sql_user` in `cloud-run-app`). The bootstrap service now receives, next to
`ERRTRAQ_POSTGRES_GRANT_USERS`, `ERRTRAQ_POSTGRES_GRANT_ROLES` (`user=role+role,...`, built by the module from each function's `roles`;
the Cloud Run host passes it to the postgres adapter like the user list). After the migrations the owner runs `ensureMemberGrants`: per
user the union of the matrices of its roles for the stack shape; roles without a matrix (`bootstrap`, `issuer`) grant nothing; a user
absent from the list keeps login and schema usage only. The default privileges of the earlier model are revoked
(`alter default privileges ... revoke all`), so a later table is closed. `CLOUDSQL_USER_REMOVAL.md` stays valid: removing a user still needs
`REVOKE CONNECT`, the schema grant and ownership clean-up; the table and default-privilege grants it lists are now smaller and already
narrowed, and re-running bootstrap never re-grants a user that left the function list.

## Unproven (no cloud account was used)

- RDS: that `rds_iam` membership works with the created role without `noinherit`, that a real `rds_superuser` can create the role users and
  revoke `CREATE` from `PUBLIC` on 14 and older, and IAM login as each role user through an RDS Proxy (the role users and the policies
  are per user; Proxy IAM authentication is by user too).
- Cloud SQL: that the owner (a `CLOUD_IAM_SERVICE_ACCOUNT` user) can `REVOKE` and `GRANT` on its own tables for other IAM users and alter its
  own default privileges, and that `cloudsqlsuperuser` can revoke `CREATE` from `PUBLIC`.
- Lambda and Cloud Run `secret` mode: the real IAM and Secret Manager evaluation of the per-function secret grants.
- A hostile-user probe per function on a real cloud (each role's function trying the others' tables).

## MySQL: RDS and Aurora `iam`, Cloud SQL `cloudsql-iam`, and `secret`

`mysql({ mode: "iam" | "cloudsql-iam", ... })` mirrors the two Postgres IAM modes with the same matrix (`rolePrivileges` is reused;
`mysql-roles.ts` is its MySQL form). Differences that shaped the code:

- No schema inside a database and no table owner. The owner holds `ALL PRIVILEGES ON db.* WITH GRANT OPTION` (granted by the
  administrator in `ensureMysqlIamUsers`, `mysql-admin.ts`); a role user holds table grants only, on `db.table`.
- `REVOKE` fails when the grant is absent (1141 database level, 1147 table level), so the converging revoke tolerates exactly those
  two errors. Convergence is "revoke every table and database grant, then grant the matrix on tables that exist", after every migration.
  Global (`*.*`) grants and roles are not inspected; role users must be created without any.
- `store.lock` is `select ... for update` on `errtraq_locks`, which needs `SELECT` plus `UPDATE`, so a role that writes anything gets
  `S U` on `errtraq_locks` (`mysqlMatrix`); a read-only role never locks and gets nothing on it.
- RDS: `CREATE USER ... IDENTIFIED WITH AWSAuthenticationPlugin AS 'RDS' REQUIRE SSL`; an existing user on another plugin is refused
  (`WRONG_PLUGIN`). Cloud SQL: the user is the service account email truncated at the `@` (Terraform creates it, `engine = "mysql"` in the
  `iam_database_user` request), and must exist (`USER_MISSING`). Bindings are `ERRTRAQ_MYSQL_*` (`ERRTRAQ_MYSQL_USER_<ROLE>`,
  `ERRTRAQ_MYSQL_GRANT_USERS`, `ERRTRAQ_MYSQL_GRANT_ROLES`, `ERRTRAQ_MYSQL_ADMIN_SECRET`).
- Login: the token is the password sent with `mysql_clear_password` (a custom `authPlugins` entry, minted per connection, never a
  `password` option); TLS verifies the chain and host name (`verifyIdentity`) on RDS and on Cloud SQL TCP, the Cloud SQL socket has none.
  `mysql2` cannot take a custom identity check, so Cloud SQL TCP needs a DNS name the certificate carries, not an IP address.
- Tests: `mysql-roles.test.ts`, `mysql-admin.test.ts` (statements, tolerated errors, refusals), `mysql-iam-handshake.test.ts` (the real driver
  against a stand-in server: the token and a NUL as the clear-password answer, nothing sent when no token), and the opt-in
  `mysql-iam-roles.integration.test.ts` (`pnpm test:mysql`; the matrix read back from `information_schema.table_privileges`, convergence, a
  later table closed, the consumer's store running on its matrix). The integration file was written without a server to run it on.
- Unproven (no cloud account): `AWSAuthenticationPlugin` DDL and the master user's `GRANT OPTION` flow on RDS and Aurora; the Cloud SQL naming
  rule (email truncated at `@`, 32 characters), the `cloudsql_iam_authentication` flag, the clear-password plugin on the Cloud Run socket,
  and the built-in administrator granting with `GRANT OPTION`; RDS Proxy with MySQL (the session `SET` pins connections).
- Not done: a `PUBLIC`-like hardening step (MySQL has no `PUBLIC` privilege) and any inspection of a user's global (`*.*`) grants and roles.

### MySQL `secret` mode: one connection URI per role

`mysql({ mode: "secret", secret, roleUsers: { ingest: variable(...), ... } })` (`mysql-stack.ts`), the counterpart of the Postgres secret mode.

- **Delivery** is the Postgres one with `ERRTRAQ_MYSQL_SECRET` (owner, `withheldWhenDedicated`) and `ERRTRAQ_MYSQL_SECRET_<ROLE>`
  (`dedicatedTo`); `mysqlRoleSecretBinding` is in `mysql-roles.ts`. Core, Lambda, Cloud Run and Kubernetes needed no change: the platforms read
  the delivered bindings. Validation mirrors Postgres: keys among `ROLE_USER_ROLES` (so not `bootstrap` or `issuer`), values `variable(...)`,
  every secret distinct including the owner's, else `Invalid MySQL roleUsers`.
- **Runtime** (`create()` in `mysql.ts`): the shared secret wins; a workload with exactly one role secret connects with it; several role
  secrets and no shared one is "secret binding is missing". Only a workload with the shared and role secrets (bootstrap) provisions, after
  `migrate()`: `ensureMysqlRoleUsers` (`mysql-admin.ts`).
- **Provisioning**: refuse a role user equal to the owner (`same-as-owner`); `create user if not exists '<user>'@'%' identified by '<password of
  the URI>'` for each (no global privilege; error 1227, the owner lacking `CREATE USER`, is tolerated because the operator may have created
  the users); then, per user, the converging `mysqlGrantSteps` of the IAM modes. A user that does not exist when `GRANT` runs fails with 1410
  (`user-missing`); other failures are `create-refused` or `grant-refused`. `MysqlRoleUserProvisionError` carries a reason and the role only:
  never the user, the password or the driver message. The password is set at creation only (`alter user`, then the secret, to rotate).
- **The password is a string literal** in the statement, because `create user ... identified by` cannot take a bind that holds under every
  `sql_mode` (`NO_BACKSLASH_ESCAPES` would make `mysql2`'s client-side escaping an injection). So `parseMysqlRoleConnectionString` only
  accepts printable ASCII without a quote or a backslash, and `createRoleUserStep` checks again. The statement carries the password: keep the
  general log off, or create the users yourself.
- **Owner privileges**: `ALL ... WITH GRANT OPTION` on the database (the operator's, as `ensureMysqlIamUsers` does it in the IAM modes) and,
  to create users, the global `CREATE USER`. `SHOW GRANTS FOR` another user needs `SELECT` on `mysql`, which the owner does not have, so
  existing users are not inspected (same stance as the IAM modes).
- **Examples and tests**: `stacks/aws-mysql-roles.ts` (Lambda, VPC-attached) and `stacks/gcp-mysql-roles.ts` (Cloud Run);
  `stacks/mysql-role-users.test.ts` (each function's environment and secret reads name only its own secret, the owner's only the bootstrap
  function, the Lambda budget holds); `mysql-stack.test.ts` (bindings, validation), `mysql-admin.test.ts` (parse, statements, ordering,
  tolerated and refused errors, fixed messages), `mysql-secret-roles.test.ts` (which credential a workload connects with), and the opt-in
  `mysql-secret-roles.integration.test.ts` (`pnpm test:mysql`: the bootstrap against a real server, matrices read from `information_schema`,
  the role's own login with the URI's password, nothing beyond `USAGE` globally, convergence and a changed shape, a rotated URI not changing the
  password, operator-created users, `user-missing` and `same-as-owner`); `packages/platforms/kubernetes/src/values.test.ts` (the Kubernetes
  values and README for a MySQL stack). Added 2026-12-05: generated Terraform roots `aws-mysql-roles` and `gcp-mysql-roles` (`scripts/infra-roots.mjs`,
  `infra-gcp-roots.mjs`) with an independent per-function secret-read assertion each, six mutations per root in `infra-mutations.json`
  (`mysql-secret-*`, `gcp-mysql-secret-*`; the operations are shared with the Postgres ones through `roleSecret` in `infra-mutate.mjs`), and the
  Kubernetes example `stacks/kubernetes-mysql.ts` (golden values `generated-mysql.values.yaml`, helm-check fixture `mysql-roles`).
  `assertRoleUsers` moved to `scripts/helm-role-users.mjs` and judges `ERRTRAQ_POSTGRES_SECRET*` and `ERRTRAQ_MYSQL_SECRET*` separately
  (unit-tested in `scripts/helm-check.test.mjs`); a fixture's `roleUsers` engine must be the only one rendered.
- Unproven: Lambda and Cloud Run IAM evaluation of the per-function secret grants (as for Postgres), and a managed MySQL (RDS, Cloud SQL) whose
  user may not hold `CREATE USER` or `GRANT OPTION` the way a self-managed owner can.

## Other modes

- **Standalone, libSQL, D1**: one process hosts every role (or the store has no users); nothing to split.
- **MySQL `secret` mode**: per-role secrets exist (see above); without `roleUsers` it is one shared user.
- Still open: a function that hosts several roles keeps the owner in `secret` and RDS modes by design (Cloud SQL gives it the union).
