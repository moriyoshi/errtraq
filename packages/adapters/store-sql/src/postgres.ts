import { readFile } from "node:fs/promises";
import type { CreateContext } from "@moriyoshi/errtraq-core";
import { CompiledQuery, Kysely, sql } from "kysely";
import {
  ensureMemberGrants,
  ensureRoleUsers,
  type MemberGrant,
  parseAdminSecret,
  parseRoleConnectionString,
  provisionIamUser,
} from "./postgres-admin.js";
import {
  type CloudSqlPoolOptions,
  CLOUDSQL_BINDINGS as CS,
  cloudSqlIamPoolConfig,
  cloudSqlIamUserName,
  cloudSqlTransport,
  parseGrantRoles,
  parseGrantUsers,
} from "./postgres-cloudsql.js";
import {
  postgresDialect,
  postgresStoreDialect,
  rdsIamPoolConfig,
} from "./postgres-dialect.js";
import {
  ROLE_USER_ROLES,
  roleSecretBinding,
  roleUserBinding,
  SHARED_SECRET_BINDING,
  SHARED_USER_BINDING,
  type StackShape,
} from "./postgres-roles.js";
import { ADMIN_SECRET_BINDING } from "./postgres-stack.js";
import { isSupabaseTransactionPooler } from "./postgres-supabase.js";
import type { SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";
import { type SqlTlsConfig, sqlTlsOptions, sqlTlsSchema } from "./tls.js";

export { infra, manifest } from "./postgres-stack.js";

/**
 * With configured TLS files the connection string may not also steer TLS: `pg` lets the URL's
 * `ssl*` parameters override the `ssl` option. Parameters that only ask for TLS are dropped
 * (the configured verification applies); ones that disable it or name other files are refused.
 */
function withoutSslParameters(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("Invalid Postgres connection string");
  }
  for (const name of [...url.searchParams.keys()]) {
    if (!/^ssl|^uselibpqcompat$/i.test(name)) continue;
    const value = url.searchParams.get(name) ?? "";
    if (
      name.toLowerCase() !== "sslmode" ||
      !["require", "verify-ca", "verify-full"].includes(value)
    )
      throw new Error(
        `The Postgres connection string must not set ${name} together with tls`,
      );
    url.searchParams.delete(name);
  }
  return url.toString();
}

/** Run statements through a Kysely connection (the migrating user's own). */
function queryableOf(db: SqlDatabase) {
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
  let dialect: ReturnType<typeof postgresDialect>;
  let provision: (() => Promise<void>) | undefined;
  // Table-level grants for the other function users, run as the migrating user that owns the tables.
  let members: string[] = [];
  let memberGrants: MemberGrant[] = [];
  // Secret mode with per-role users: run by the workload that holds the shared credential.
  let roleUsers: ((db: SqlDatabase) => Promise<void>) | undefined;
  if (mode === "iam") {
    const required = (name: string) => {
      const value = bindings[name];
      if (typeof value !== "string" || !value)
        throw new Error(`Missing Postgres binding ${name}`);
      return value;
    };
    const optional = (name: string) => {
      const value = bindings[name];
      return typeof value === "string" && value ? value : undefined;
    };
    const host = required("ERRTRAQ_POSTGRES_HOST"),
      port = Number(required("ERRTRAQ_POSTGRES_PORT"));
    const database = required("ERRTRAQ_POSTGRES_DATABASE");
    // The shared user (the schema owner), or, in a workload that hosts exactly one role with an
    // IAM database user of its own, that user. The bootstrap workload holds both: it connects as
    // the owner and creates and grants the role users.
    const sharedUser = optional(SHARED_USER_BINDING);
    const iamRoleUsers = ROLE_USER_ROLES.flatMap((role) => {
      const name = optional(roleUserBinding(role));
      return name ? [{ role, user: name }] : [];
    });
    const user =
      sharedUser ??
      (iamRoleUsers.length === 1 ? iamRoleUsers[0]?.user : undefined);
    if (!user)
      throw new Error(`Missing Postgres binding ${SHARED_USER_BINDING}`);
    if (iamRoleUsers.some((item) => item.user === sharedUser))
      throw new Error("A role database user must not be the schema owner");
    if (sharedUser && iamRoleUsers.length)
      memberGrants = iamRoleUsers.map(({ role, user: name }) => ({
        user: name,
        roles: [role],
      }));
    const region = required("ERRTRAQ_POSTGRES_REGION"),
      path = required("ERRTRAQ_POSTGRES_CA_PATH");
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Invalid Postgres port");
    let ca: string;
    try {
      ca = await readFile(path, "utf8");
    } catch {
      throw new Error("Cannot read RDS CA bundle");
    }
    // Only the bootstrap role is delivered the administrator secret; every other role connects
    // as the IAM user alone.
    const adminSecret = bindings[ADMIN_SECRET_BINDING];
    if (typeof adminSecret === "string" && adminSecret) {
      if (!secretSource)
        throw new Error("Postgres administration requires a secret source");
      const owner = user;
      members = memberGrants.map((member) => member.user);
      provision = async () =>
        provisionIamUser({
          host,
          port,
          database,
          user: owner,
          members,
          ca,
          admin: parseAdminSecret(await secretSource.read(adminSecret)),
        });
    }
    dialect = postgresDialect(
      rdsIamPoolConfig({
        host,
        port,
        database,
        user,
        region,
        ca,
        environment: environment ?? process.env,
      }),
      undefined,
      { viaProxy: bindings.ERRTRAQ_POSTGRES_VIA_PROXY === "true" },
    );
  } else if (mode === "cloudsql-iam") {
    const text = (name: string) => {
      const value = bindings[name];
      return typeof value === "string" && value ? value : undefined;
    };
    const required = (name: string) => {
      const value = text(name);
      if (!value) throw new Error(`Missing Postgres binding ${name}`);
      return value;
    };
    const instanceConnectionName = required(CS.instance),
      database = required(CS.database);
    // The token source is injected, never fetched here (the Cloud Run platform supplies it
    // from the G0 package, with the Cloud SQL login scope, to verify in G8).
    const accessToken = bindings.accessToken;
    if (typeof accessToken !== "function")
      throw new Error("Cloud SQL IAM requires an access token source");
    const identity = bindings.serviceAccountEmail;
    let user = text(CS.user);
    if (!user) {
      if (typeof identity !== "function")
        throw new Error(`Missing Postgres binding ${CS.user}`);
      try {
        user = cloudSqlIamUserName(await identity());
      } catch {
        throw new Error("Cannot derive the Cloud SQL IAM user");
      }
    }
    const host = text(CS.host);
    const connection: CloudSqlPoolOptions["connection"] = host
      ? {
          kind: "tcp",
          host,
          port: Number(text(CS.port) ?? 5432),
          serverCa: required(CS.serverCa),
          ...(text(CS.serverName) ? { serverName: text(CS.serverName) } : {}),
        }
      : {
          kind: "unix-socket",
          ...(text(CS.socketDir) ? { socketDir: text(CS.socketDir) } : {}),
        };
    if (
      connection.kind === "tcp" &&
      (!Number.isInteger(connection.port) ||
        (connection.port ?? 0) < 1 ||
        (connection.port ?? 0) > 65535)
    )
      throw new Error("Invalid Postgres port");
    const adminSecret = bindings[ADMIN_SECRET_BINDING];
    if (typeof adminSecret === "string" && adminSecret) {
      if (!secretSource)
        throw new Error("Postgres administration requires a secret source");
      const runtimeUser = user;
      // The users of the other functions, from the platform; the migrating user owns the tables.
      members = parseGrantUsers(text(CS.grantUsers)).filter(
        (member) => member !== runtimeUser,
      );
      // The store roles each function hosts: its user gets the matrix of exactly those.
      const hosted = parseGrantRoles(text(CS.grantRoles));
      memberGrants = members.map((member) => ({
        user: member,
        roles: hosted.get(member) ?? [],
      }));
      provision = async () => {
        const transport = cloudSqlTransport({
          instanceConnectionName,
          connection,
        });
        await provisionIamUser({
          host: transport.host ?? "",
          port: transport.port ?? 5432,
          database,
          user: runtimeUser,
          members,
          ssl: transport.ssl,
          flavor: "cloudsql",
          admin: parseAdminSecret(await secretSource.read(adminSecret)),
        });
      };
    }
    dialect = postgresDialect(
      // The shared pool settings keep `max` at 4: a Cloud Run instance may open at most 100
      // Cloud SQL connections, and idle connections close after 10 s, before any token expires.
      cloudSqlIamPoolConfig({
        instanceConnectionName,
        database,
        user,
        accessToken: accessToken as () => Promise<string>,
        connection,
      }),
    );
  } else if (
    mode === "secret" ||
    (mode === undefined &&
      config !== null &&
      typeof config === "object" &&
      Object.keys(config).length === 0)
  ) {
    // The shared credential, or (a workload that hosts exactly one role) that role's own user.
    const text = (name: string) => {
      const value = bindings[name];
      return typeof value === "string" && value ? value : undefined;
    };
    const shared = text(SHARED_SECRET_BINDING);
    const dedicated = ROLE_USER_ROLES.filter((role) =>
      text(roleSecretBinding(role)),
    );
    if (!shared && dedicated.length !== 1)
      throw new Error("Postgres secret binding is missing");
    const first = dedicated[0];
    const identifier = shared ?? (first ? text(roleSecretBinding(first)) : "");
    if (!identifier) throw new Error("Postgres secret binding is missing");
    if (!secretSource)
      throw new Error(
        "Postgres requires a secret source to resolve its connection string",
      );
    const connectionString = await secretSource.read(identifier);
    // Behind Supabase's transaction pooler the server-side timeouts cannot be set (startup
    // parameters are ignored there), so the statement bound is the client's, as through RDS Proxy.
    const tlsConfig =
      config && typeof config === "object" && "tls" in config
        ? (sqlTlsSchema.parse(config.tls) as SqlTlsConfig)
        : undefined;
    dialect = postgresDialect(
      tlsConfig
        ? {
            connectionString: withoutSslParameters(connectionString),
            ssl: sqlTlsOptions(tlsConfig),
          }
        : connectionString,
      undefined,
      { viaProxy: isSupabaseTransactionPooler(connectionString) },
    );
    // A workload that holds the shared credential and the role credentials is the bootstrap one:
    // after migrating it creates the role users and grants each exactly its matrix.
    if (shared && dedicated.length) {
      const owner = (() => {
        try {
          return decodeURIComponent(new URL(connectionString).username);
        } catch {
          throw new Error("Invalid Postgres connection string");
        }
      })();
      roleUsers = async (db) => {
        const credentials = [];
        for (const role of dedicated) {
          const identifierOfRole = text(roleSecretBinding(role));
          if (!identifierOfRole) continue;
          credentials.push(
            parseRoleConnectionString(
              role,
              await secretSource.read(identifierOfRole),
            ),
          );
        }
        const database = await sql<{
          name: string;
        }>`select current_database() as name`.execute(db);
        await ensureRoleUsers(
          queryableOf(db),
          owner,
          credentials,
          database.rows[0]?.name ?? "",
          shape,
        );
      };
    }
  } else throw new Error("Invalid Postgres authentication mode");
  const db: SqlDatabase = new Kysely({ dialect });
  const store = createSqlStore({ db, dialect: postgresStoreDialect });
  const migrate = store.migrate;
  const withRoleUsers = roleUsers;
  const grantMembers = memberGrants.length
    ? async () => {
        const named = await sql<{
          name: string;
        }>`select current_database() as name`.execute(db);
        await ensureMemberGrants(
          queryableOf(db),
          memberGrants,
          named.rows[0]?.name ?? "",
          shape,
        );
      }
    : undefined;
  return Object.assign(store, {
    // With administrator credentials, migration first makes sure the IAM user exists with the
    // privileges to create and own the schema, then migrates as that user, then (the other
    // function users, one per role or function) grants each exactly its matrix.
    migrate:
      provision || withRoleUsers || grantMembers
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
