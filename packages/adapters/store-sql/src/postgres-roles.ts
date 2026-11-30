import type { FunctionRole } from "@moriyoshi/errtraq-core";

/**
 * Per-role PostgreSQL users. The privilege matrix is derived from the store repositories and the
 * role compositions (see `.agents-docs/PER_ROLE_DB_USERS.md`, which carries the file references);
 * this module is its executable form. It has no driver import so the stack side can use it.
 */
export type SqlOperation = "select" | "insert" | "update" | "delete";
export type TablePrivileges = Readonly<Record<string, readonly SqlOperation[]>>;

/** The roles that have a dedicated user today. The matrix of the other roles is still open. */
export const ROLE_USER_ROLES = [
  "ingest",
  "consumer",
  "record",
  "notifier",
] as const satisfies readonly FunctionRole[];
export type RoleUserName = (typeof ROLE_USER_ROLES)[number];

const SELECT = ["select"] as const;
const WRITE_ROWS = ["select", "insert", "update"] as const;
const FULL = ["select", "insert", "update", "delete"] as const;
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
