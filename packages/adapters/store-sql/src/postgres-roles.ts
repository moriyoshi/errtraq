import type { FunctionRole } from "@moriyoshi/errtraq-core";

/**
 * Per-role PostgreSQL users. The privilege matrix is derived from the store repositories and the
 * role compositions (see `.agents-docs/LTM/PER_ROLE_DB_USERS.md`, which carries the file references);
 * this module is its executable form. It has no driver import so the stack side can use it.
 */
export type SqlOperation = "select" | "insert" | "update" | "delete";
export type TablePrivileges = Readonly<Record<string, readonly SqlOperation[]>>;

/** The roles that have a dedicated user. Every role that touches the store has one. */
export const ROLE_USER_ROLES = [
  "ingest",
  "consumer",
  "record",
  "notifier",
  "api",
  "cron",
  "archive",
  "release",
] as const satisfies readonly FunctionRole[];
export type RoleUserName = (typeof ROLE_USER_ROLES)[number];

const SELECT = ["select"] as const;
const WRITE_ROWS = ["select", "insert", "update"] as const;
const FULL = ["select", "insert", "update", "delete"] as const;
const SELECT_UPDATE = ["select", "update"] as const;
const SELECT_INSERT = ["select", "insert"] as const;
const SELECT_DELETE = ["select", "delete"] as const;
const SELECT_UPDATE_DELETE = ["select", "update", "delete"] as const;
const SELECT_INSERT_DELETE = ["select", "insert", "delete"] as const;
/**
 * What the erasure worker and the archive lease take, wherever the worker is hosted (the `cron`
 * role without an archive, the `archive` role with one): the project, the latest-event pointer
 * repair (`issues` U, `events` S), the purge (`events` D), the lease (`archive_states`, created at
 * version 0 by the first `acquire`), the ledger (`erasures`, only ever advanced by the worker) and
 * the subject-index manifests (`subject_manifests`). The ledger rows are created by the API.
 */
const ERASURE_HOST = {
  projects: SELECT,
  issues: SELECT_UPDATE,
  events: SELECT_DELETE,
  archive_states: WRITE_ROWS,
  erasures: SELECT_UPDATE,
  subject_manifests: WRITE_ROWS,
  // The durable KV facet (`store.kv`): the worker's host reads, writes and deletes the erasure
  // suppression and drain markers; every write also sweeps a few expired rows, hence DELETE.
  kv_entries: FULL,
} as const satisfies TablePrivileges;
/**
 * What the project deletion adds on the host role (`project-delete`, hosted like the erasure
 * worker: the `cron` role without an archive, the `archive` role with one; `purge.ts`,
 * `.agents-docs/PROJECT_DELETE_PLAN.md` section 6.2): the walk and the progress/tombstone
 * `projects.put` (an upsert, so INSERT with UPDATE), the DSN key revoke (an upsert) and the final
 * key delete, and the family deletes. Every table the purge deletes from also needs SELECT (the
 * keyed `where` and the primary-row selection).
 */
const PROJECT_DELETE_HOST = {
  projects: WRITE_ROWS,
  keys: FULL,
  issues: SELECT_UPDATE_DELETE,
  issue_stats_hourly: SELECT_DELETE,
  issue_tag_counts: SELECT_DELETE,
  issue_tag_totals: SELECT_DELETE,
  releases: SELECT_DELETE,
  bundles: SELECT_UPDATE_DELETE,
  bundle_debug_ids: SELECT_DELETE,
  archive_states: FULL,
  erasures: SELECT_UPDATE_DELETE,
  subject_manifests: FULL,
} as const satisfies TablePrivileges;
/** The union of privilege tables, per table. */
function mergePrivileges(...matrices: TablePrivileges[]): TablePrivileges {
  const order: SqlOperation[] = ["select", "insert", "update", "delete"];
  const merged = new Map<string, Set<SqlOperation>>();
  for (const matrix of matrices)
    for (const [table, operations] of Object.entries(matrix)) {
      const set = merged.get(table) ?? new Set<SqlOperation>();
      for (const operation of operations) set.add(operation);
      merged.set(table, set);
    }
  return Object.fromEntries(
    [...merged].map(([table, set]) => [
      table,
      order.filter((operation) => set.has(operation)),
    ]),
  );
}
/** The host of the erasure worker and of the project deletion. */
const PROJECT_HOST: TablePrivileges = mergePrivileges(
  ERASURE_HOST,
  PROJECT_DELETE_HOST,
  { issue_stats_hourly: SELECT_DELETE },
);
/** Tables the record transaction (`recordEvent`, `recordEvents`) writes, for both write roles. */
const RECORD_TABLES = {
  issues: WRITE_ROWS,
  events: WRITE_ROWS,
  issue_stats_hourly: WRITE_ROWS,
  issue_tag_counts: WRITE_ROWS,
  issue_tag_totals: WRITE_ROWS,
} as const satisfies TablePrivileges;

/**
 * The facts of the stack that decide which role hosts what. With an archive the erasure worker,
 * the retention sweep and the index maintenance move from `cron` to `archive`, and the API reads
 * the archive watermark; without one `cron` hosts them and the API never touches `archive_states`.
 * Delivered to the store at construction (`CreateContext.archive`), never guessed at runtime.
 */
export interface StackShape {
  readonly archive: boolean;
  /**
   * The stack deploys the `release` role (R2a): it alone writes releases and artifact bundles, so
   * the `api` user keeps SELECT on those tables and loses INSERT, UPDATE and DELETE.
   */
  readonly release: boolean;
}

/** The matrix of a role that does not depend on the stack's shape. */
const STATIC_PRIVILEGES: Readonly<
  Record<Exclude<RoleUserName, "api" | "cron">, TablePrivileges>
> = {
  // `ingest.authenticate` reads the key by its public part. The readiness probe of an
  // ingest-only workload is the same lookup (packages/platforms/kubernetes/src/app.ts).
  ingest: { keys: SELECT },
  // Direct-mode consumer: the record transaction, the erasure repair (`deleteBatch`,
  // `repairAfterErasure`), the project (rate limits, readiness) and the debug-ID resolution
  // (`findBundleByDebugId` joins bundle_debug_ids and bundles).
  consumer: {
    ...RECORD_TABLES,
    events: FULL,
    projects: SELECT,
    bundle_debug_ids: SELECT,
    bundles: SELECT,
    // The durable KV facet: the consumer only reads the erasure suppression list.
    kv_entries: SELECT,
  },
  // The grouped-mode record handler: `issues.get`, `recordEvents`, the project (rate limits,
  // readiness).
  record: { ...RECORD_TABLES, projects: SELECT, kv_entries: SELECT },
  // The notifier loads the project, the organization, the issue and the event; it writes only the
  // last-fired time of a rule (`alert:last:<ruleId>`) to the durable KV facet (`store.kv`), when the
  // stack grants it (`alerts-last-fired`). A KV write also sweeps a few expired rows, hence DELETE.
  notifier: {
    projects: SELECT,
    orgs: SELECT,
    issues: SELECT,
    events: SELECT,
    kv_entries: FULL,
  },
  // The release role (R2a): the release surface and whoami only. Authentication reads the
  // organization (`getOrgBySlug`), and the routes resolve the project (`getProjectBySlug`,
  // `get`, `listByOrg`). `releases.put` is an upsert, so it needs INSERT with UPDATE. A bundle is
  // begun (`bundles` I), its debug IDs are written (`bundle_debug_ids` I, read back for the
  // duplicate check), it is activated (`bundles` U) and deleted with its markers (`bundles` D,
  // `bundle_debug_ids` D). It has no `keys` (no DSN routes), no events, no KV and no issue tables.
  release: {
    orgs: SELECT,
    projects: SELECT,
    releases: WRITE_ROWS,
    bundles: FULL,
    bundle_debug_ids: SELECT_INSERT_DELETE,
  },
  // The archive role: the archival worker (`archival.ts`), housekeeping, the retention sweep of
  // statistics, and the erasure worker with the index maintenance (`ERASURE_HOST`).
  archive: PROJECT_HOST,
};
/**
 * The HTTP API (`api.ts`, `release-routes.ts`, `alert-routes.ts`, `artifact-bundles.ts`,
 * `event-query.ts`). `projects` needs INSERT as well as UPDATE because `projects.put` (alert
 * rules) is an upsert (`insert ... on conflict do update`), which Postgres authorizes as both;
 * the same holds for `releases.put`. `archive_states` is read only by the federated event query of
 * a stack that has an archive. The only deletes are an artifact bundle's row and debug-ID markers
 * (`DELETE .../files/artifact-bundles`, `ReleaseRepo.deleteBundle`). `erasures` is S I: the request
 * is created by the API, advanced by the worker.
 */
const API_PRIVILEGES: TablePrivileges = {
  orgs: SELECT,
  projects: WRITE_ROWS,
  // INSERT and UPDATE: the DELETE request revokes the project's DSN keys (`putKey`, an upsert).
  keys: WRITE_ROWS,
  issues: SELECT_UPDATE,
  events: SELECT,
  issue_stats_hourly: SELECT,
  issue_tag_counts: SELECT,
  issue_tag_totals: SELECT,
  releases: WRITE_ROWS,
  bundles: FULL,
  bundle_debug_ids: SELECT_INSERT_DELETE,
  erasures: SELECT_INSERT,
  // The durable KV facet: the API writes the erasure suppression list (and sweeps expired rows).
  kv_entries: FULL,
};
/**
 * The release and bundle tables the API only reads in a stack that deploys the `release` role
 * (R2a): every write of the surface (a release, a deploy, chunk-upload, assemble, bundle delete)
 * is served by that role and refused by the API (`releaseUrl`), so SELECT is all the UI's lists need.
 */
const API_RELEASE_READ_ONLY = {
  releases: SELECT,
  bundles: SELECT,
  bundle_debug_ids: SELECT,
} as const satisfies TablePrivileges;
/** Bundle cleanup (`bundle-cleanup.ts`): what the cron role runs on every stack. */
const CRON_ALWAYS: TablePrivileges = {
  projects: SELECT,
  bundles: SELECT_UPDATE_DELETE,
  bundle_debug_ids: SELECT_DELETE,
};

/**
 * Table privileges of a role in a stack of the given shape. A table that is absent is refused.
 * Only the project-deletion host (`cron` without an archive, `archive` with one) has DELETE on
 * `keys`, `releases`, `archive_states`, `erasures` and `subject_manifests`; no role has DELETE on
 * `orgs` or `projects`, no role owns a table, and none has TRUNCATE, REFERENCES, TRIGGER or any DDL.
 *
 * - `api` reads `archive_states` (the federated watermark) only in a stack with an archive, and
 *   has SELECT alone on `releases`, `bundles` and `bundle_debug_ids` in a stack with a `release` role.
 * - `cron` runs bundle cleanup always. Without an archive it also hosts the erasure worker, the
 *   subject-index maintenance (`ERASURE_HOST`) and the retention sweep (events and hourly
 *   statistics). With an archive those move to the `archive` role, so `cron` keeps bundle cleanup
 *   alone.
 */
export function rolePrivileges(
  role: RoleUserName,
  shape: StackShape,
): TablePrivileges {
  if (role === "api")
    return {
      ...API_PRIVILEGES,
      ...(shape.release ? API_RELEASE_READ_ONLY : {}),
      ...(shape.archive ? { archive_states: SELECT } : {}),
    };
  if (role === "cron")
    return shape.archive
      ? CRON_ALWAYS
      : mergePrivileges(PROJECT_HOST, CRON_ALWAYS);
  return STATIC_PRIVILEGES[role];
}
/** The union of the matrices of the roles one function hosts (a grouped function, a Cloud SQL user). */
export function unionPrivileges(
  roles: readonly RoleUserName[],
  shape: StackShape,
): TablePrivileges {
  const merged = new Map<string, Set<SqlOperation>>();
  for (const role of roles)
    for (const [table, operations] of Object.entries(
      rolePrivileges(role, shape),
    ))
      for (const operation of operations) {
        const set = merged.get(table) ?? new Set<SqlOperation>();
        set.add(operation);
        merged.set(table, set);
      }
  const order: SqlOperation[] = ["select", "insert", "update", "delete"];
  return Object.fromEntries(
    [...merged].map(([table, set]) => [
      table,
      order.filter((operation) => set.has(operation)),
    ]),
  );
}
/** Is this one of the roles that has a matrix (a function may also host `bootstrap` or `issuer`)? */
export function isRoleUserRole(role: string): role is RoleUserName {
  return (ROLE_USER_ROLES as readonly string[]).includes(role);
}

/** Environment name of the binding that carries a role's connection secret identifier. */
export function roleSecretBinding(role: string): string {
  return `ERRTRAQ_POSTGRES_SECRET_${role.toUpperCase()}`;
}
export const SHARED_SECRET_BINDING = "ERRTRAQ_POSTGRES_SECRET";
/**
 * RDS `iam` mode: the schema owner's database user, and one more binding per role that carries
 * that role's own IAM database user name.
 */
export const SHARED_USER_BINDING = "ERRTRAQ_POSTGRES_USER";
export function roleUserBinding(role: string): string {
  return `ERRTRAQ_POSTGRES_USER_${role.toUpperCase()}`;
}

const ROLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/** The login name a role's connection string must carry. */
export function validRoleUserName(name: string): boolean {
  return ROLE_NAME.test(name) && !name.startsWith("pg_");
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** A user name safe to quote: a plain login, or a cloud IAM database user (`name@project.iam`). */
const GRANTABLE_USER = /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;
/**
 * The statements that bring a role user to exactly its matrix, run by the schema owner after the
 * migrations. They converge: all table and sequence privileges are revoked first, then the matrix
 * is granted on the tables that exist. Re-run after every migration instead of default
 * privileges, so a table a later migration adds stays closed until the matrix names it.
 * Tables of the matrix that do not exist (an older schema version) are skipped. A user that
 * serves several roles (a grouped function on a cloud platform) gets the union of their matrices.
 */
export function roleUserGrantStatements(
  roles: RoleUserName | readonly RoleUserName[],
  user: string,
  database: string,
  existingTables: ReadonlySet<string>,
  shape: StackShape,
  schema = "public",
): string[] {
  if (!GRANTABLE_USER.test(user) || user.startsWith("pg_"))
    throw new Error("Invalid role user name");
  const who = quote(user);
  const matrix = unionPrivileges(
    typeof roles === "string" ? [roles] : roles,
    shape,
  );
  return [
    `revoke all on all tables in schema ${quote(schema)} from ${who}`,
    `revoke all on all sequences in schema ${quote(schema)} from ${who}`,
    `grant connect on database ${quote(database)} to ${who}`,
    `grant usage on schema ${quote(schema)} to ${who}`,
    ...Object.entries(matrix)
      .filter(([table]) => existingTables.has(table))
      .map(
        ([table, operations]) =>
          `grant ${operations.join(", ")} on table ${quote(schema)}.${quote(table)} to ${who}`,
      ),
  ];
}
/**
 * Cloud SQL and RDS IAM deployments before the matrix granted the schema owner's default
 * privileges to every function user (`alter default privileges ... grant ... to user`); revoke
 * them so a later table does not reach a user the matrix does not name it for. Idempotent.
 */
export function revokeDefaultPrivilegeStatements(
  user: string,
  schema = "public",
): string[] {
  if (!GRANTABLE_USER.test(user)) throw new Error("Invalid role user name");
  const who = quote(user);
  return [
    `alter default privileges in schema ${quote(schema)} revoke all on tables from ${who}`,
    `alter default privileges in schema ${quote(schema)} revoke all on sequences from ${who}`,
  ];
}
