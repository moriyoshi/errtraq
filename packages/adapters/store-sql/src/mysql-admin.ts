import mysqlPromise from "mysql2/promise";
import {
  type GrantStep,
  MYSQL_USER_PATTERN,
  mysqlAccount,
  mysqlGrantSteps,
  mysqlOwnerGrantStep,
  validMysqlUserName,
} from "./mysql-roles.js";
import {
  isRoleUserRole,
  type RoleUserName,
  type StackShape,
} from "./postgres-roles.js";

/**
 * Provisioning for the MySQL IAM modes, the counterpart of `postgres-admin.ts`. It runs in the
 * bootstrap workload only, with the administrator secret that no runtime role receives:
 *
 * 1. as the administrator, before the migrations: make sure the schema owner exists (RDS creates
 *    it with `AWSAuthenticationPlugin`; on Cloud SQL Terraform created it and it must exist) and
 *    grant it everything in the database `WITH GRANT OPTION`, plus (RDS) create the other function
 *    users;
 * 2. as the owner, after the migrations: bring each other user to exactly its matrix.
 */

/** `rds`: create the IAM login. `cloudsql`: Terraform created it, so it must exist already. */
export type MysqlProvisionFlavor = "rds" | "cloudsql";
/** The MySQL authentication plugin RDS and Aurora use for IAM database users. */
export const RDS_IAM_PLUGIN = "AWSAuthenticationPlugin";

export interface MysqlQueryable {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}
export interface MysqlAdminCredentials {
  username: string;
  password: string;
}

/** Failure with a fixed message: driver messages can name hosts and users, so none is kept. */
export class MysqlProvisionError extends Error {
  override name = "MysqlProvisionError";
  constructor(readonly code?: string) {
    super("Unable to provision the MySQL IAM user");
  }
}

/** Parse the RDS-managed master secret document (`username` and `password`). */
export function parseMysqlAdminSecret(raw: string): MysqlAdminCredentials {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid MySQL administrator secret");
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
    throw new Error("Invalid MySQL administrator secret");
  return { username, password };
}

function errno(error: unknown): number | undefined {
  const value = (error as { errno?: unknown } | null)?.errno;
  return typeof value === "number" ? value : undefined;
}
/** A MySQL error code such as `ER_ACCESS_DENIED_ERROR`; anything else is dropped. */
function safeCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{4,40}$/.test(code)
    ? code
    : undefined;
}

/** Run statements in order; an error number a step tolerates means "already as wanted". */
export async function runGrantSteps(
  client: MysqlQueryable,
  steps: readonly GrantStep[],
): Promise<void> {
  for (const step of steps)
    try {
      await client.query(step.sql);
    } catch (error) {
      const number = errno(error);
      if (number === undefined || !step.tolerate?.includes(number)) throw error;
    }
}

/** `create user ... identified with AWSAuthenticationPlugin as 'RDS' require ssl`. */
export function createIamUserStep(user: string): GrantStep {
  return {
    sql: `create user if not exists ${mysqlAccount(user)} identified with ${RDS_IAM_PLUGIN} as 'RDS' require ssl`,
  };
}

const ACCOUNT_PLUGIN =
  "select plugin from mysql.user where user = ? and host = '%'";
/**
 * Make the schema owner and the other users exist as IAM users, and give the owner the database.
 * `rds`: a missing user is created with `AWSAuthenticationPlugin` (required over TLS); an existing
 * user on any other plugin is refused, so an account that logs in with a stored password never
 * becomes a runtime identity by accident. `cloudsql`: each user must exist already.
 */
export async function ensureMysqlIamUsers(
  client: MysqlQueryable,
  owner: string,
  members: readonly string[],
  database: string,
  flavor: MysqlProvisionFlavor = "rds",
): Promise<void> {
  const users = [owner, ...new Set(members.filter((m) => m !== owner))];
  for (const user of users) {
    if (!validMysqlUserName(user))
      throw new MysqlProvisionError("INVALID_USER");
    const found = (await client.query(ACCOUNT_PLUGIN, [user])).rows[0] as
      | { plugin?: string }
      | undefined;
    if (!found) {
      if (flavor === "cloudsql") throw new MysqlProvisionError("USER_MISSING");
      await runGrantSteps(client, [createIamUserStep(user)]);
    } else if (flavor === "rds" && found.plugin !== RDS_IAM_PLUGIN)
      throw new MysqlProvisionError("WRONG_PLUGIN");
  }
  await runGrantSteps(client, [mysqlOwnerGrantStep(owner, database)]);
}

/** The tables of the connected database, to grant on those of the matrix that exist. */
export const SCHEMA_TABLES =
  "select table_name as name from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE'";

/** One function's database user and the store roles it hosts. */
export interface MysqlMemberGrant {
  user: string;
  roles: readonly string[];
}
/**
 * After the migrations, as the owner: bring each member to exactly its matrix (the union when it
 * hosts several roles; a user that hosts none keeps login only). Grants only on tables that
 * exist; the tables of a newer schema than this code stay closed.
 */
export async function ensureMysqlMemberGrants(
  client: MysqlQueryable,
  members: readonly MysqlMemberGrant[],
  database: string,
  shape: StackShape,
): Promise<void> {
  if (!members.length) return;
  const tables = new Set(
    ((await client.query(SCHEMA_TABLES)).rows as { name: string }[]).map(
      (row) => row.name,
    ),
  );
  for (const { user, roles } of members)
    await runGrantSteps(
      client,
      mysqlGrantSteps(
        roles.filter((role): role is RoleUserName => isRoleUserRole(role)),
        user,
        database,
        tables,
        shape,
      ),
    );
}

/** `ER_SPECIFIC_ACCESS_DENIED_ERROR`: the account lacks a global privilege such as `CREATE USER`. */
export const ER_SPECIFIC_ACCESS_DENIED = 1227;
/** `ER_CANT_CREATE_USER_WITH_GRANT`: `GRANT` does not create users from 8.0, so the user is missing. */
export const ER_CANT_CREATE_USER_WITH_GRANT = 1410;

/** One per-role login of `secret` mode: the user and password come from the role's own URI. */
export interface MysqlRoleUserCredential {
  role: RoleUserName;
  user: string;
  password: string;
}
/** Failure with a fixed message: neither the user, the password nor a driver message is kept. */
export class MysqlRoleUserProvisionError extends Error {
  override name = "MysqlRoleUserProvisionError";
  constructor(
    readonly reason:
      | "invalid-connection-string"
      | "same-as-owner"
      | "create-refused"
      | "user-missing"
      | "grant-refused",
    readonly role: string,
  ) {
    super(`Unable to provision the ${role} database user: ${reason}`);
  }
}
/**
 * The login and password of a `mysql://user:password@host/db` connection URI. The password goes
 * into a string literal (`create user ... identified by`), which cannot take a bind parameter in
 * a way that holds under every `sql_mode`, so it is limited to printable ASCII without a quote or
 * a backslash: a generated password (hex, base64, alphanumeric) qualifies.
 */
export function parseMysqlRoleConnectionString(
  role: RoleUserName,
  connectionString: string,
): MysqlRoleUserCredential {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new MysqlRoleUserProvisionError("invalid-connection-string", role);
  }
  let user: string, password: string;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new MysqlRoleUserProvisionError("invalid-connection-string", role);
  }
  if (
    url.protocol !== "mysql:" ||
    !MYSQL_USER_PATTERN.test(user) ||
    !password ||
    !/^[\x20-\x7e]+$/.test(password) ||
    /['\\]/.test(password)
  )
    throw new MysqlRoleUserProvisionError("invalid-connection-string", role);
  return { role, user, password };
}
/**
 * `create user if not exists` with the password of the role's connection URI. The password is set
 * at creation only: rotate it with `alter user` and then the secret, never by re-running this.
 */
export function createRoleUserStep(user: string, password: string): GrantStep {
  if (!/^[\x20-\x7e]+$/.test(password) || /['\\]/.test(password))
    throw new Error("Invalid MySQL password");
  return {
    // The user has no global privilege; 1227: the owner may not create users, so the operator did.
    sql: `create user if not exists ${mysqlAccount(user)} identified by '${password}'`,
    tolerate: [ER_SPECIFIC_ACCESS_DENIED],
  };
}
/**
 * `secret` mode, as the schema owner after the migrations, on every bootstrap: create each
 * missing role user (needs the global `CREATE USER` privilege; an operator can create the users
 * first, with no privileges, and then the owner needs nothing extra), then bring each to exactly
 * its matrix (the converging grants of {@link ensureMysqlMemberGrants}). An existing user keeps its
 * password and is not inspected for global grants or roles: create it without any.
 */
export async function ensureMysqlRoleUsers(
  client: MysqlQueryable,
  owner: string,
  credentials: readonly MysqlRoleUserCredential[],
  database: string,
  shape: StackShape,
): Promise<void> {
  for (const { role, user } of credentials)
    if (user === owner)
      throw new MysqlRoleUserProvisionError("same-as-owner", role);
  for (const { role, user, password } of credentials)
    try {
      await runGrantSteps(client, [createRoleUserStep(user, password)]);
    } catch {
      throw new MysqlRoleUserProvisionError("create-refused", role);
    }
  for (const { role, user } of credentials)
    try {
      await ensureMysqlMemberGrants(
        client,
        [{ user, roles: [role] }],
        database,
        shape,
      );
    } catch (error) {
      throw new MysqlRoleUserProvisionError(
        errno(error) === ER_CANT_CREATE_USER_WITH_GRANT
          ? "user-missing"
          : "grant-refused",
        role,
      );
    }
}

/** TLS settings of a TCP connection; verification is never turned off. */
export interface MysqlTlsOptions {
  ca: string;
  rejectUnauthorized: true;
  verifyIdentity: true;
}
export interface MysqlAdminConnection {
  /** A unix socket path (Cloud Run); otherwise `host`, `port` and verified TLS. */
  socketPath?: string;
  host?: string;
  port?: number;
  database: string;
  /** The runtime IAM database user to create; it migrates and holds the grant option. */
  user: string;
  /** Other IAM database users (one per function or role) that get a login, and later a matrix. */
  members?: readonly string[];
  ssl?: MysqlTlsOptions;
  flavor?: MysqlProvisionFlavor;
  admin: MysqlAdminCredentials;
  /** Test seam; the default opens a `mysql2` connection. */
  connect?: (
    config: mysqlPromise.ConnectionOptions,
  ) => Promise<MysqlQueryable & { end(): Promise<void> }>;
}

/** Connect as the administrator, run {@link ensureMysqlIamUsers}, disconnect. */
export async function provisionMysqlIamUser(
  options: MysqlAdminConnection,
): Promise<void> {
  if (!options.socketPath && !options.ssl)
    throw new MysqlProvisionError("NO_TRANSPORT_SECURITY");
  const config: mysqlPromise.ConnectionOptions = {
    ...(options.socketPath
      ? { socketPath: options.socketPath }
      : { host: options.host, port: options.port, ssl: options.ssl }),
    database: options.database,
    user: options.admin.username,
    password: options.admin.password,
    connectTimeout: 5000,
    multipleStatements: false,
    charset: "utf8mb4",
  };
  let client: (MysqlQueryable & { end(): Promise<void> }) | undefined;
  try {
    client = options.connect
      ? await options.connect(config)
      : await (async () => {
          const real = await mysqlPromise.createConnection(config);
          return {
            query: async (sql: string, values?: unknown[]) => {
              const [rows] = await real.query(sql, values);
              return { rows: Array.isArray(rows) ? rows : [] };
            },
            end: () => real.end(),
          };
        })();
    await ensureMysqlIamUsers(
      client,
      options.user,
      options.members ?? [],
      options.database,
      options.flavor,
    );
  } catch (error) {
    throw new MysqlProvisionError(
      error instanceof MysqlProvisionError ? error.code : safeCode(error),
    );
  } finally {
    await client?.end().catch(() => undefined);
  }
}
