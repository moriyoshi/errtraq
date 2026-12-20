import {
  type RoleUserName,
  type StackShape,
  type TablePrivileges,
  unionPrivileges,
} from "./postgres-roles.js";

/**
 * Per-role MySQL users for the IAM modes (RDS and Aurora `iam`, Cloud SQL `cloudsql-iam`) and for
 * `secret` mode (one connection URI per role, created by the bootstrap role). The
 * privilege matrix is the Postgres one (`postgres-roles.ts`, derived from the store repositories;
 * see `.agents-docs/LTM/PER_ROLE_DB_USERS.md`); this module is its MySQL form. It has no driver import
 * so the stack side can use it.
 *
 * MySQL differs from Postgres in three ways that shape the statements: there is no schema inside
 * a database, so a table privilege is `db.table`; there is no table owner, so the schema owner
 * holds `ALL` on the database `WITH GRANT OPTION`; and `REVOKE` fails when the grant does not
 * exist (errors 1141 and 1147), which the converging revoke tolerates.
 */

/** Binding that delivers the administrator secret to the bootstrap role only. */
export const MYSQL_ADMIN_SECRET_BINDING = "ERRTRAQ_MYSQL_ADMIN_SECRET";
/** RDS `iam` mode: the schema owner's database user. */
export const MYSQL_SHARED_USER_BINDING = "ERRTRAQ_MYSQL_USER";
/** RDS `iam` mode: the database user of one role (`dedicatedTo` that role). */
export function mysqlRoleUserBinding(role: string): string {
  return `ERRTRAQ_MYSQL_USER_${role.toUpperCase()}`;
}

/**
 * `secret` mode: the binding that delivers one role's own connection URI (`dedicatedTo` that
 * role); the schema owner's is `ERRTRAQ_MYSQL_SECRET` (`MYSQL_SECRET_BINDING`, `mysql-stack.ts`).
 */
export function mysqlRoleSecretBinding(role: string): string {
  return `ERRTRAQ_MYSQL_SECRET_${role.toUpperCase()}`;
}

/** The lock rows `store.lock` takes with `select ... for update` (see `mysql-dialect.ts`). */
export const MYSQL_LOCK_TABLE = "errtraq_locks";
/** The host part of every account: IAM users are not tied to a client address. */
export const ACCOUNT_HOST = "%";
/** MySQL 8.4 limits a user name to 32 characters; this also keeps the name free of quotes. */
export const MYSQL_USER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;
export function validMysqlUserName(name: string): boolean {
  return MYSQL_USER_PATTERN.test(name);
}

/** Backtick-quote an identifier. */
export function quoteMysqlIdentifier(name: string): string {
  if (!name || name.includes("\0")) throw new Error("Invalid MySQL identifier");
  return `\`${name.replaceAll("`", "``")}\``;
}
/** The account literal of a user name: `'name'@'%'`. */
export function mysqlAccount(user: string): string {
  if (!validMysqlUserName(user)) throw new Error("Invalid MySQL user name");
  return `'${user}'@'${ACCOUNT_HOST}'`;
}

/** One statement, and the MySQL error numbers that mean "already as wanted". */
export interface GrantStep {
  sql: string;
  tolerate?: readonly number[];
}
/** `ER_NONEXISTING_GRANT`: no such grant for the user at the database level. */
export const ER_NONEXISTING_GRANT = 1141;
/** `ER_NONEXISTING_TABLE_GRANT`: no such grant for the user on the table. */
export const ER_NONEXISTING_TABLE_GRANT = 1147;

/**
 * The matrix of the roles one user serves, plus what `store.lock` needs. `select ... for update`
 * on a lock row needs SELECT and one of UPDATE, DELETE or LOCK TABLES, so every role that can
 * write a table gets SELECT and UPDATE on the lock table; a read-only role never locks.
 */
export function mysqlMatrix(
  roles: readonly RoleUserName[],
  shape: StackShape,
): TablePrivileges {
  const matrix = unionPrivileges(roles, shape);
  const writes = Object.values(matrix).some((operations) =>
    operations.some((operation) => operation !== "select"),
  );
  return writes
    ? { ...matrix, [MYSQL_LOCK_TABLE]: ["select", "update"] }
    : matrix;
}

/**
 * The statements that bring a role user to exactly its matrix, run by the schema owner after the
 * migrations. They converge as the Postgres ones do: every table-level and database-level grant of
 * the user is revoked first, then the matrix is granted on the tables that exist. Re-run after
 * every migration instead of anything default-like (MySQL has no default privileges), so a table a
 * later migration adds stays closed until the matrix names it. Tables of the matrix that do not
 * exist (an older schema) are skipped.
 */
export function mysqlGrantSteps(
  roles: RoleUserName | readonly RoleUserName[],
  user: string,
  database: string,
  existingTables: ReadonlySet<string>,
  shape: StackShape,
): GrantStep[] {
  const who = mysqlAccount(user);
  const db = quoteMysqlIdentifier(database);
  const matrix = mysqlMatrix(
    typeof roles === "string" ? [roles] : roles,
    shape,
  );
  return [
    ...[...existingTables].sort().map((table) => ({
      sql: `revoke all privileges on ${db}.${quoteMysqlIdentifier(table)} from ${who}`,
      tolerate: [ER_NONEXISTING_TABLE_GRANT],
    })),
    {
      sql: `revoke all privileges on ${db}.* from ${who}`,
      tolerate: [ER_NONEXISTING_GRANT],
    },
    ...Object.entries(matrix)
      .filter(([table]) => existingTables.has(table))
      .map(([table, operations]) => ({
        sql: `grant ${operations.join(", ")} on ${db}.${quoteMysqlIdentifier(table)} to ${who}`,
      })),
  ];
}

/** What the schema owner holds: everything in its own database, and the right to pass it on. */
export function mysqlOwnerGrantStep(user: string, database: string): GrantStep {
  return {
    sql: `grant all privileges on ${quoteMysqlIdentifier(database)}.* to ${mysqlAccount(user)} with grant option`,
  };
}
