import type { FunctionRole } from "@moriyoshi/errtraq-core";

/**
 * Per-role PostgreSQL users. The privilege matrix is derived from the store repositories and the
 * role compositions (see `.agents-docs/PER_ROLE_DB_USERS.md`, which carries the file references);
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
] as const satisfies readonly FunctionRole[];
export type RoleUserName = (typeof ROLE_USER_ROLES)[number];

const SELECT = ["select"] as const;
const WRITE_ROWS = ["select", "insert", "update"] as const;
const FULL = ["select", "insert", "update", "delete"] as const;
const SELECT_UPDATE = ["select", "update"] as const;
const SELECT_INSERT = ["select", "insert"] as const;
const SELECT_DELETE = ["select", "delete"] as const;
const SELECT_UPDATE_DELETE = ["select", "update", "delete"] as const;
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
} as const satisfies TablePrivileges;
/** Tables the record transaction (`recordEvent`, `recordEvents`) writes, for both write roles. */
const RECORD_TABLES = {
  issues: WRITE_ROWS,
  events: WRITE_ROWS,
  issue_stats_hourly: WRITE_ROWS,
  issue_tag_counts: WRITE_ROWS,
  issue_tag_totals: WRITE_ROWS,
} as const satisfies TablePrivileges;

/**
 * Table privileges per role. A table that is absent is refused. No role has DELETE on `keys`,
 * `orgs`, `projects`, `releases` or the `*_states`, `erasures` and `subject_manifests` tables, no
 * role owns a table, and none has TRUNCATE, REFERENCES, TRIGGER or any DDL.
 */
export const ROLE_PRIVILEGES: Readonly<Record<RoleUserName, TablePrivileges>> =
  {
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
    },
    // The grouped-mode record handler: `issues.get`, `recordEvents`, the project (rate limits,
    // readiness).
    record: { ...RECORD_TABLES, projects: SELECT },
    // The notifier loads the project, the organization, the issue and the event; it writes nothing.
    notifier: {
      projects: SELECT,
      orgs: SELECT,
      issues: SELECT,
      events: SELECT,
    },
    // The HTTP API (`api.ts`, `release-routes.ts`, `alert-routes.ts`, `artifact-bundles.ts`,
    // `event-query.ts`). `projects` needs INSERT as well as UPDATE because `projects.put`
    // (alert rules) is an upsert (`insert ... on conflict do update`), which Postgres authorizes
    // as both; the same holds for `releases.put`. `archive_states` is read only by the federated
    // event query of a stack that has an archive. No delete: nothing in the API deletes a row
    // (`deleteBundle` has no caller outside the contract suite). `erasures` is S I: the request is
    // created by the API, advanced by the worker.
    api: {
      orgs: SELECT,
      projects: WRITE_ROWS,
      keys: SELECT,
      issues: SELECT_UPDATE,
      events: SELECT,
      issue_stats_hourly: SELECT,
      issue_tag_counts: SELECT,
      issue_tag_totals: SELECT,
      releases: WRITE_ROWS,
      bundles: WRITE_ROWS,
      bundle_debug_ids: SELECT_INSERT,
      archive_states: SELECT,
      erasures: SELECT_INSERT,
    },
    // The cron role: bundle cleanup (`bundle-cleanup.ts`; always), plus, on a stack without an
    // archive, the erasure worker and the subject-index maintenance (`ERASURE_HOST`) and the
    // retention sweep (events and hourly statistics). With an archive the first three move to the
    // `archive` role and the stats sweep with them, so a split stack leaves `cron` with grants it
    // does not use; the matrix is the union because the role user cannot know the stack's shape.
    cron: {
      ...ERASURE_HOST,
      issue_stats_hourly: SELECT_DELETE,
      bundles: SELECT_UPDATE_DELETE,
      bundle_debug_ids: SELECT_DELETE,
    },
    // The archive role: the archival worker (`archival.ts`), housekeeping, the retention sweep of
    // statistics, and the erasure worker with the index maintenance (`ERASURE_HOST`).
    archive: {
      ...ERASURE_HOST,
      issue_stats_hourly: SELECT_DELETE,
    },
  };

/** Environment name of the binding that carries a role's connection secret identifier. */
export function roleSecretBinding(role: string): string {
  return `ERRTRAQ_POSTGRES_SECRET_${role.toUpperCase()}`;
}
export const SHARED_SECRET_BINDING = "ERRTRAQ_POSTGRES_SECRET";

const ROLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/** The login name a role's connection string must carry. */
export function validRoleUserName(name: string): boolean {
  return ROLE_NAME.test(name) && !name.startsWith("pg_");
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
/**
 * The statements that bring a role user to exactly its matrix, run by the schema owner after the
 * migrations. They converge: all table and sequence privileges are revoked first, then the matrix
 * is granted on the tables that exist. Re-run after every migration instead of default
 * privileges, so a table a later migration adds stays closed until the matrix names it.
 * Tables of the matrix that do not exist (an older schema version) are skipped.
 */
export function roleUserGrantStatements(
  role: RoleUserName,
  user: string,
  database: string,
  existingTables: ReadonlySet<string>,
  schema = "public",
): string[] {
  if (!validRoleUserName(user)) throw new Error("Invalid role user name");
  const who = quote(user);
  const matrix = ROLE_PRIVILEGES[role];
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
