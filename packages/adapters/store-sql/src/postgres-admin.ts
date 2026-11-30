import pg from "pg";
import {
  type RoleUserName,
  roleUserGrantStatements,
  validRoleUserName,
} from "./postgres-roles.js";

/** The PostgreSQL schema the store's tables live in (the default search path of the user). */
const SCHEMA = "public";

/** Double-quote an identifier; the only character that needs escaping is the quote itself. */
export function quoteIdentifier(name: string): string {
  if (!name || name.includes("\0"))
    throw new Error("Invalid PostgreSQL identifier");
  return `"${name.replaceAll('"', '""')}"`;
}
/** Failure with a fixed message: driver messages can name hosts and users, so none is kept. */
export class PostgresProvisionError extends Error {
  override name = "PostgresProvisionError";
  constructor(readonly code?: string) {
    super("Unable to provision the PostgreSQL IAM user");
  }
}
export interface AdminCredentials {
  username: string;
  password: string;
}
/** Parse the RDS-managed master secret document (`username` and `password`). */
export function parseAdminSecret(raw: string): AdminCredentials {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid PostgreSQL administrator secret");
  }
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const { username, password } = record;
  if (
    typeof username !== "string" ||
    !username ||
    typeof password !== "string" ||
    !password
  )
    throw new Error("Invalid PostgreSQL administrator secret");
  return { username, password };
}
/**
 * Privileges the runtime user needs. It owns what it creates, so it runs migrations itself
 * and later migrations need no further grants. Tables an administrator created earlier (for
 * example by a direct migration run) are granted per object by {@link adminOwnedGrants}.
 */
export function privilegeStatements(
  user: string,
  database: string,
  flavor: ProvisionFlavor = "rds",
): string[] {
  const role = quoteIdentifier(user);
  return [
    // Cloud SQL makes an IAM user a member of `cloudsqliamuser` when it is created.
    ...(flavor === "rds" ? [`grant rds_iam to ${role}`] : []),
    `grant connect on database ${quoteIdentifier(database)} to ${role}`,
    `grant usage, create on schema ${SCHEMA} to ${role}`,
  ];
}
/** Tables and sequences in the schema owned by the connected administrator. */
export const ADMIN_OWNED_OBJECTS = `select c.relname as name, c.relkind as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${SCHEMA}' and c.relkind in ('r', 'p', 'S') and c.relowner = (select oid from pg_roles where rolname = current_user) order by c.relname`;
/**
 * Grants on the objects the administrator owns. Not `grant ... on all tables in schema`: Cloud
 * SQL's `cloudsqlsuperuser` and RDS's `rds_superuser` are not superusers and cannot grant on
 * tables another user owns, and after the first migration the runtime user owns every table, so
 * that form failed every bootstrap after the first with SQLSTATE 42501 (G8 run 2).
 */
export function adminOwnedGrants(
  user: string,
  objects: readonly { name: string; kind: string }[],
): string[] {
  const role = quoteIdentifier(user);
  return objects.map(
    ({ name, kind }) =>
      `grant all on ${kind === "S" ? "sequence" : "table"} ${SCHEMA}.${quoteIdentifier(name)} to ${role}`,
  );
}
/**
 * What a user that does not own the schema needs before the owner grants table privileges:
 * connect to the database and use (not create in) the schema. Table and sequence privileges
 * follow from {@link memberTableStatements}, run by the owner after the migration.
 */
export function memberPrivilegeStatements(
  user: string,
  database: string,
): string[] {
  const role = quoteIdentifier(user);
  return [
    `grant connect on database ${quoteIdentifier(database)} to ${role}`,
    `grant usage on schema ${SCHEMA} to ${role}`,
  ];
}
/**
 * Table-level privileges of the other users, run by the migrating user: it owns the tables and
 * can therefore grant on them. Data access only (no DDL, no truncate), existing objects and,
 * through default privileges of the migrating user, every object a later migration creates.
 */
export function memberTableStatements(users: readonly string[]): string[] {
  return users.flatMap((user) => {
    const role = quoteIdentifier(user);
    return [
      `grant select, insert, update, delete on all tables in schema ${SCHEMA} to ${role}`,
      `grant usage, select on all sequences in schema ${SCHEMA} to ${role}`,
      `alter default privileges in schema ${SCHEMA} grant select, insert, update, delete on tables to ${role}`,
      `alter default privileges in schema ${SCHEMA} grant usage, select on sequences to ${role}`,
    ];
  });
}
/**
 * `rds`: create the login role and grant `rds_iam`. `cloudsql`: the IAM user is created through
 * the Cloud SQL Admin API (Terraform), `create role` cannot make one, so it must exist already.
 */
export type ProvisionFlavor = "rds" | "cloudsql";
export interface Queryable {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount?: number | null }>;
}
const DUPLICATE_OBJECT = "42710";
/** Idempotently create the login role and grant it everything the runtime needs. */
export async function ensureIamUser(
  client: Queryable,
  user: string,
  database: string,
  flavor: ProvisionFlavor = "rds",
): Promise<void> {
  const exists = await client.query(
    "select 1 from pg_roles where rolname = $1",
    [user],
  );
  if (!exists.rows.length && flavor === "cloudsql")
    throw Object.assign(new Error("IAM database user is missing"), {
      code: "ROLE_MISSING",
    });
  if (!exists.rows.length)
    try {
      await client.query(`create role ${quoteIdentifier(user)} login`);
    } catch (error) {
      // A concurrent bootstrap created it first.
      if ((error as { code?: unknown }).code !== DUPLICATE_OBJECT) throw error;
    }
  for (const statement of privilegeStatements(user, database, flavor))
    await client.query(statement);
  const owned = await client.query(ADMIN_OWNED_OBJECTS);
  for (const statement of adminOwnedGrants(
    user,
    owned.rows as { name: string; kind: string }[],
  ))
    await client.query(statement);
}
/**
 * {@link ensureIamUser} for the migrating user, plus the connection-level grants of the other
 * users of the same database (each must exist already: Terraform creates the IAM users).
 */
export async function ensureIamUsers(
  client: Queryable,
  migrator: string,
  members: readonly string[],
  database: string,
  flavor: ProvisionFlavor = "rds",
): Promise<void> {
  await ensureIamUser(client, migrator, database, flavor);
  for (const member of new Set(members)) {
    if (member === migrator) continue;
    const exists = await client.query(
      "select 1 from pg_roles where rolname = $1",
      [member],
    );
    if (!exists.rows.length)
      throw Object.assign(new Error("IAM database user is missing"), {
        code: "ROLE_MISSING",
      });
    for (const statement of memberPrivilegeStatements(member, database))
      await client.query(statement);
  }
}
function safeCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{4,32}$/.test(code)
    ? code
    : undefined;
}
export interface AdminConnection {
  host: string;
  port: number;
  database: string;
  /** The runtime IAM database user to create; it migrates and owns the tables. */
  user: string;
  /** Other IAM database users (one per function service account) that get data access. */
  members?: readonly string[];
  ca?: string;
  /** Overrides the TLS settings derived from `ca`; `false` for a mounted unix socket. */
  ssl?: pg.ClientConfig["ssl"];
  flavor?: ProvisionFlavor;
  admin: AdminCredentials;
  /** Test seam; the default opens a TLS-verified `pg` client. */
  connect?: (
    config: pg.ClientConfig,
  ) => Promise<Queryable & { end(): Promise<void> }>;
}
/** Connect as the administrator over verified TLS, run {@link ensureIamUser}, disconnect. */
export async function provisionIamUser(
  options: AdminConnection,
): Promise<void> {
  const config: pg.ClientConfig = {
    host: options.host,
    port: options.port,
    database: options.database,
    user: options.admin.username,
    password: options.admin.password,
    ssl:
      options.ssl !== undefined
        ? options.ssl
        : {
            ca: options.ca,
            rejectUnauthorized: true,
            servername: options.host,
          },
    connectionTimeoutMillis: 5000,
    statement_timeout: 30000,
  };
  let client: (Queryable & { end(): Promise<void> }) | undefined;
  try {
    client = options.connect
      ? await options.connect(config)
      : await (async () => {
          const real = new pg.Client(config);
          await real.connect();
          return real;
        })();
    await ensureIamUsers(
      client,
      options.user,
      options.members ?? [],
      options.database,
      options.flavor,
    );
  } catch (error) {
    throw new PostgresProvisionError(safeCode(error));
  } finally {
    await client?.end().catch(() => undefined);
  }
}

/** One per-role login: the user and password come from the role's own connection string. */
export interface RoleUserCredential {
  role: RoleUserName;
  user: string;
  password: string;
}
/** Failure with a fixed message: neither the user, the password nor a driver message is kept. */
export class RoleUserProvisionError extends Error {
  override name = "RoleUserProvisionError";
  constructor(
    readonly reason:
      | "invalid-connection-string"
      | "same-as-owner"
      | "excess-attributes"
      | "create-refused"
      | "public-create-open",
    readonly role: string,
  ) {
    super(`Unable to provision the ${role} database user: ${reason}`);
  }
}
/** The login and password of a `postgres://user:password@host/db` connection string. */
export function parseRoleConnectionString(
  role: RoleUserName,
  connectionString: string,
): RoleUserCredential {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new RoleUserProvisionError("invalid-connection-string", role);
  }
  let user: string, password: string;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new RoleUserProvisionError("invalid-connection-string", role);
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !validRoleUserName(user) ||
    !password ||
    password.includes("\0")
  )
    throw new RoleUserProvisionError("invalid-connection-string", role);
  return { role, user, password };
}
/** A string literal for a statement that cannot take a bind parameter (`create role ... password`). */
export function quoteLiteral(value: string): string {
  const escaped = value.replaceAll("'", "''");
  return value.includes("\\")
    ? `E'${escaped.replaceAll("\\", "\\\\")}'`
    : `'${escaped}'`;
}
/** Does `PUBLIC` hold `CREATE` on the schema? (A server older than 15 grants it by default.) */
export const PUBLIC_CREATE_OPEN = `select exists (select 1 from pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a where n.nspname = '${SCHEMA}' and a.grantee = 0 and a.privilege_type = 'CREATE') as open`;
/**
 * Close `CREATE` on the schema to `PUBLIC`, which every role user inherits (a server older than 15
 * grants it by default; 15 and newer do not, so this is a no-op there). Idempotent. Only the
 * schema's owner can revoke it: when the owner is someone else (on 14 the schema belongs to the
 * bootstrap superuser) the revoke changes nothing, and the check refuses instead of leaving the
 * role users able to create tables. The operator revokes it once as that owner.
 */
export async function closePublicCreate(client: Queryable): Promise<void> {
  await client.query(`revoke create on schema ${SCHEMA} from public`);
  const open = (await client.query(PUBLIC_CREATE_OPEN)).rows[0] as
    | { open?: boolean }
    | undefined;
  if (open?.open) throw new RoleUserProvisionError("public-create-open", "all");
}
/** Tables of the schema, to grant on those of the matrix that exist. */
export const SCHEMA_TABLES = `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${SCHEMA}' and c.relkind in ('r', 'p')`;
/**
 * Create the per-role login users and bring each to exactly its privilege matrix. Run by the
 * schema owner (the shared credential) after the migrations, on every bootstrap, so it converges
 * after a new migration too. A missing user is created without superuser, database, role-creation
 * or row-security-bypass attributes, which needs CREATEROLE; an existing user is only granted
 * (so an operator can create the users and keep CREATEROLE away from the owner) and is refused
 * when it has any of those attributes. The password is set at creation only: rotate it with
 * `alter role` and the Secret, never by re-running this.
 */
export async function ensureRoleUsers(
  client: Queryable,
  owner: string,
  credentials: readonly RoleUserCredential[],
  database: string,
): Promise<void> {
  await closePublicCreate(client);
  const tables = new Set(
    ((await client.query(SCHEMA_TABLES)).rows as { name: string }[]).map(
      (row) => row.name,
    ),
  );
  for (const { role, user, password } of credentials) {
    if (user === owner) throw new RoleUserProvisionError("same-as-owner", role);
    const found = await client.query(
      "select rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin from pg_roles where rolname = $1",
      [user],
    );
    const existing = found.rows[0] as
      | Record<string, boolean | undefined>
      | undefined;
    if (existing) {
      if (
        existing.rolsuper ||
        existing.rolcreaterole ||
        existing.rolcreatedb ||
        existing.rolbypassrls ||
        !existing.rolcanlogin
      )
        throw new RoleUserProvisionError("excess-attributes", role);
    } else
      try {
        await client.query(
          `create role ${quoteIdentifier(user)} login nosuperuser nocreatedb nocreaterole noinherit nobypassrls password ${quoteLiteral(password)}`,
        );
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        // A concurrent bootstrap created it first.
        if (code !== DUPLICATE_OBJECT)
          throw new RoleUserProvisionError("create-refused", role);
      }
    for (const statement of roleUserGrantStatements(
      role,
      user,
      database,
      tables,
      SCHEMA,
    ))
      await client.query(statement);
  }
}
