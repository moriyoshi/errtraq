import { readFile } from "node:fs/promises";
import type { CreateContext } from "@moriyoshi/errtraq-core";
import { CompiledQuery, Kysely, sql } from "kysely";
import type mysql from "mysql2";
import {
  ensureMysqlMemberGrants,
  ensureMysqlRoleUsers,
  type MysqlMemberGrant,
  type MysqlQueryable,
  type MysqlTlsOptions,
  parseMysqlAdminSecret,
  parseMysqlRoleConnectionString,
  provisionMysqlIamUser,
} from "./mysql-admin.js";
import {
  type CloudSqlMysqlConnection,
  MYSQL_CLOUDSQL_BINDINGS as CS,
  cloudSqlMysqlIamPoolConfig,
  cloudSqlMysqlIamUserName,
  cloudSqlMysqlTransport,
  parseMysqlGrantRoles,
  parseMysqlGrantUsers,
} from "./mysql-cloudsql.js";
import { mysqlDialect, mysqlStoreDialect } from "./mysql-dialect.js";
import { rdsIamPoolConfig } from "./mysql-rds.js";
import {
  MYSQL_ADMIN_SECRET_BINDING,
  MYSQL_SHARED_USER_BINDING,
  mysqlRoleSecretBinding,
  mysqlRoleUserBinding,
} from "./mysql-roles.js";
import {
  MYSQL_SECRET_BINDING,
  MYSQL_RDS_BINDINGS as RDS,
} from "./mysql-stack.js";
import { ROLE_USER_ROLES, type StackShape } from "./postgres-roles.js";
import type { SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";
import { sqlTlsOptions, sqlTlsSchema } from "./tls.js";

export { infra, manifest } from "./mysql-stack.js";

/** Run statements through a Kysely connection (the migrating user's own). */
function queryableOf(db: SqlDatabase): MysqlQueryable {
  return {
    query: async (statement: string, values?: unknown[]) => {
      const result = await db.executeQuery(
        CompiledQuery.raw(statement, values ?? []),
      );
      return { rows: [...result.rows] };
    },
  };
}

export async function create({
  config,
  bindings,
  secretSource,
  environment,
  archive,
  release,
}: CreateContext) {
  // The stack's shape decides which role hosts the erasure worker and the retention sweep, and so
  // each role user's grants. It comes from the stack (the deployed plan), never from a guess.
  const shape: StackShape = {
    archive: archive === true,
    release: release === true,
  };
  const mode =
    config && typeof config === "object" && "mode" in config
      ? config.mode
      : undefined;
  const text = (name: string) => {
    const value = bindings[name];
    return typeof value === "string" && value ? value : undefined;
  };
  const required = (name: string) => {
    const value = text(name);
    if (!value) throw new Error(`Missing MySQL binding ${name}`);
    return value;
  };
  let connection: string | mysql.PoolOptions;
  let provision: (() => Promise<void>) | undefined;
  // Table-level grants for the other function users, run as the migrating user.
  let memberGrants: MysqlMemberGrant[] = [];
  let database = "";
  // Secret mode with per-role users: run by the workload that holds the shared credential.
  let roleUsers: ((db: SqlDatabase) => Promise<void>) | undefined;
  if (mode === "iam") {
    const host = required(RDS.host),
      port = Number(required(RDS.port));
    database = required(RDS.database);
    // The shared user (the schema owner), or, in a workload that hosts exactly one role with an
    // IAM database user of its own, that user. The bootstrap workload holds both: it connects as
    // the owner and creates and grants the role users.
    const sharedUser = text(MYSQL_SHARED_USER_BINDING);
    const roleUsers = ROLE_USER_ROLES.flatMap((role) => {
      const name = text(mysqlRoleUserBinding(role));
      return name ? [{ role, user: name }] : [];
    });
    const user =
      sharedUser ?? (roleUsers.length === 1 ? roleUsers[0]?.user : undefined);
    if (!user)
      throw new Error(`Missing MySQL binding ${MYSQL_SHARED_USER_BINDING}`);
    if (roleUsers.some((item) => item.user === sharedUser))
      throw new Error("A role database user must not be the schema owner");
    if (sharedUser)
      memberGrants = roleUsers.map(({ role, user: name }) => ({
        user: name,
        roles: [role],
      }));
    const region = required(RDS.region),
      path = required(RDS.caPath);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Invalid MySQL port");
    let ca: string;
    try {
      ca = await readFile(path, "utf8");
    } catch {
      throw new Error("Cannot read RDS CA bundle");
    }
    // Only the bootstrap role is delivered the administrator secret; every other role connects
    // as the IAM user alone.
    const adminSecret = text(MYSQL_ADMIN_SECRET_BINDING);
    if (adminSecret) {
      if (!secretSource)
        throw new Error("MySQL administration requires a secret source");
      const owner = user;
      const members = memberGrants.map((member) => member.user);
      provision = async () =>
        provisionMysqlIamUser({
          host,
          port,
          database,
          user: owner,
          members,
          ssl: { ca, rejectUnauthorized: true, verifyIdentity: true },
          flavor: "rds",
          admin: parseMysqlAdminSecret(await secretSource.read(adminSecret)),
        });
    }
    connection = rdsIamPoolConfig({
      host,
      port,
      database,
      user,
      region,
      ca,
      environment: environment ?? process.env,
    });
  } else if (mode === "cloudsql-iam") {
    const instanceConnectionName = required(CS.instance);
    database = required(CS.database);
    // The token source is injected, never fetched here (the Cloud Run platform supplies it
    // with the Cloud SQL login scope).
    const accessToken = bindings.accessToken;
    if (typeof accessToken !== "function")
      throw new Error("Cloud SQL IAM requires an access token source");
    const identity = bindings.serviceAccountEmail;
    let user = text(CS.user);
    if (!user) {
      if (typeof identity !== "function")
        throw new Error(`Missing MySQL binding ${CS.user}`);
      try {
        user = cloudSqlMysqlIamUserName(await identity());
      } catch {
        throw new Error("Cannot derive the Cloud SQL IAM user");
      }
    }
    const host = text(CS.host);
    const cloudConnection: CloudSqlMysqlConnection = host
      ? {
          kind: "tcp",
          host,
          port: Number(text(CS.port) ?? 3306),
          serverCa: required(CS.serverCa),
        }
      : {
          kind: "unix-socket",
          ...(text(CS.socketDir) ? { socketDir: text(CS.socketDir) } : {}),
        };
    if (
      cloudConnection.kind === "tcp" &&
      (!Number.isInteger(cloudConnection.port) ||
        (cloudConnection.port ?? 0) < 1 ||
        (cloudConnection.port ?? 0) > 65535)
    )
      throw new Error("Invalid MySQL port");
    const adminSecret = text(MYSQL_ADMIN_SECRET_BINDING);
    if (adminSecret) {
      if (!secretSource)
        throw new Error("MySQL administration requires a secret source");
      const runtimeUser = user;
      // The users of the other functions, from the platform; the migrating user holds the grant option.
      const members = parseMysqlGrantUsers(text(CS.grantUsers)).filter(
        (member) => member !== runtimeUser,
      );
      // The store roles each function hosts: its user gets the matrix of exactly those.
      const hosted = parseMysqlGrantRoles(text(CS.grantRoles));
      memberGrants = members.map((member) => ({
        user: member,
        roles: hosted.get(member) ?? [],
      }));
      provision = async () => {
        const transport = cloudSqlMysqlTransport({
          instanceConnectionName,
          connection: cloudConnection,
        });
        await provisionMysqlIamUser({
          ...(transport.socketPath
            ? { socketPath: transport.socketPath }
            : {
                host: transport.host,
                port: transport.port,
                ssl: transport.ssl as MysqlTlsOptions,
              }),
          database,
          user: runtimeUser,
          members,
          flavor: "cloudsql",
          admin: parseMysqlAdminSecret(await secretSource.read(adminSecret)),
        });
      };
    }
    // The shared pool settings keep `connectionLimit` at 4: a Cloud Run instance may open at
    // most 100 Cloud SQL connections, and idle connections close after 10 s, before any token
    // expires.
    connection = cloudSqlMysqlIamPoolConfig({
      instanceConnectionName,
      database,
      user,
      accessToken: accessToken as () => Promise<string>,
      connection: cloudConnection,
    });
  } else if (
    mode === "secret" ||
    (mode === undefined &&
      config !== null &&
      typeof config === "object" &&
      Object.keys(config).length === 0)
  ) {
    // The shared credential, or (a workload that hosts exactly one role) that role's own user.
    const shared = text(MYSQL_SECRET_BINDING);
    const dedicated = ROLE_USER_ROLES.filter((role) =>
      text(mysqlRoleSecretBinding(role)),
    );
    const first = dedicated[0];
    const identifier =
      shared ??
      (dedicated.length === 1 && first
        ? text(mysqlRoleSecretBinding(first))
        : undefined);
    if (!identifier) throw new Error("MySQL secret binding is missing");
    if (!secretSource)
      throw new Error(
        "MySQL requires a secret source to resolve its connection string",
      );
    const connectionString = await secretSource.read(identifier);
    const tlsConfig =
      config && typeof config === "object" && "tls" in config
        ? sqlTlsSchema.parse(config.tls)
        : undefined;
    if (tlsConfig) {
      // The URI's own `ssl` parameter would override the option.
      let hasSsl: boolean;
      try {
        hasSsl = new URL(connectionString).searchParams.has("ssl");
      } catch {
        throw new Error("Invalid MySQL connection string");
      }
      if (hasSsl)
        throw new Error(
          "The MySQL connection string must not set ssl together with tls",
        );
    }
    connection = tlsConfig
      ? { uri: connectionString, ssl: sqlTlsOptions(tlsConfig) }
      : connectionString;
    // A workload that holds the shared credential and the role credentials is the bootstrap one:
    // after migrating it creates the role users and grants each exactly its matrix.
    if (shared && dedicated.length) {
      const owner = (() => {
        try {
          return decodeURIComponent(new URL(connectionString).username);
        } catch {
          throw new Error("Invalid MySQL connection string");
        }
      })();
      roleUsers = async (db) => {
        const credentials = [];
        for (const role of dedicated) {
          const identifierOfRole = text(mysqlRoleSecretBinding(role));
          if (!identifierOfRole) continue;
          credentials.push(
            parseMysqlRoleConnectionString(
              role,
              await secretSource.read(identifierOfRole),
            ),
          );
        }
        const named = (
          await sql<{
            name: string | null;
          }>`select database() as name`.execute(db)
        ).rows[0]?.name;
        if (!named) throw new Error("The MySQL connection selects no database");
        await ensureMysqlRoleUsers(
          queryableOf(db),
          owner,
          credentials,
          named,
          shape,
        );
      };
    }
  } else throw new Error("Invalid MySQL authentication mode");
  const db: SqlDatabase = new Kysely({ dialect: mysqlDialect(connection) });
  const store = createSqlStore({ db, dialect: mysqlStoreDialect });
  const migrate = store.migrate;
  const withRoleUsers = roleUsers;
  const grantMembers = memberGrants.length
    ? async () =>
        ensureMysqlMemberGrants(queryableOf(db), memberGrants, database, shape)
    : undefined;
  return Object.assign(store, {
    // With administrator credentials, migration first makes sure the IAM user exists with the
    // privileges to create the schema, then migrates as that user, then (the other function
    // users, one per role or function) grants each exactly its matrix. In secret mode with role
    // secrets the owner creates the role users and grants them after the migration.
    migrate:
      provision || grantMembers || withRoleUsers
        ? async () => {
            await provision?.();
            await migrate();
            await grantMembers?.();
            await withRoleUsers?.(db);
          }
        : migrate,
    close: () => db.destroy(),
  });
}
