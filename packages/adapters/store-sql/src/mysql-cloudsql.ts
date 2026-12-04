import {
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  out,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import type mysql from "mysql2";
import { z } from "zod";
import { iamTokenAuthPlugins } from "./mysql-auth.js";
import { MYSQL_USER_PATTERN } from "./mysql-roles.js";
import {
  DEFAULT_SOCKET_DIR,
  instanceConnectionName,
  parseGrantRoles,
  parseGrantUsers,
  serviceAccountEmail,
} from "./postgres-cloudsql.js";

/**
 * Cloud SQL for MySQL with IAM database authentication. The transport and the token source are
 * the Postgres ones (`postgres-cloudsql.ts`); what differs is here.
 *
 * Facts from the Cloud SQL documentation and what is not confirmed offline:
 * - the password is an OAuth 2.0 access token of the IAM identity, sent with the
 *   `mysql_clear_password` plugin (the `mysql` client's `--enable-cleartext-plugin`). The instance
 *   needs the `cloudsql_iam_authentication` flag (the operator's instance, never created here);
 * - the database user of a service account is its email truncated at the `@` (Postgres uses the
 *   email without `.gserviceaccount.com`), and a MySQL user name is at most 32 characters
 *   (verify, both against a real instance);
 * - Cloud Run mounts the instance at `/cloudsql/INSTANCE_CONNECTION_NAME` and, for MySQL, that
 *   path is the unix socket itself (Postgres has a directory with `.s.PGSQL.5432` inside it);
 *   the socket is encrypted by the platform, so the login needs no client TLS there (verify the
 *   server accepts the clear-password plugin on the proxy socket);
 * - a private IP or DNS connection is plain TCP to the instance, so the client verifies the
 *   server certificate itself. The driver (`mysql2`) checks the host name it connects to against
 *   the certificate and cannot take a custom identity check, so unlike Postgres the host must be a
 *   DNS name the certificate carries (the instance's DNS name); a bare IP address is refused
 *   instead of connecting unverified.
 */

const stringRef = z.custom<VariableRef | EnvRef>(
  (v) =>
    isVariableRef(v) ||
    (isEnvRef(v) && v.phase === "runtime" && v.valueType === undefined),
);
const MAX_SOCKET_PATH = 107; // sockaddr_un limit of 108 including the terminator

/** The user name pattern of one Cloud SQL MySQL IAM database user. */
const mysqlUserName = z.string().regex(MYSQL_USER_PATTERN);

/** The database user of a service account on MySQL: its email truncated at `@`. */
export function cloudSqlMysqlIamUserName(email: string): string {
  if (!serviceAccountEmail.safeParse(email).success)
    throw new Error("Invalid service account email");
  const name = email.slice(0, email.indexOf("@"));
  if (!mysqlUserName.safeParse(name).success)
    throw new Error("Invalid Cloud SQL IAM user name");
  return name;
}
export function parseMysqlGrantUsers(raw: string | undefined): string[] {
  return parseGrantUsers(raw, mysqlUserName);
}
export function parseMysqlGrantRoles(raw: string | undefined) {
  return parseGrantRoles(raw, mysqlUserName);
}

const unixSocket = z.strictObject({
  kind: z.literal("unix-socket"),
  /** Where the platform mounts instances; Cloud Run uses `/cloudsql`. */
  socketDir: z
    .string()
    .regex(/^\/[A-Za-z0-9_./-]*$/)
    .refine((v) => !v.includes(".."))
    .default(DEFAULT_SOCKET_DIR),
});
const tcp = z.strictObject({
  kind: z.literal("tcp"),
  /** The DNS name of the instance, which its server certificate carries. Not an IP address. */
  host: z
    .string()
    .regex(/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/)
    .refine((v) => !v.includes(".."))
    .refine((v) => !/^[0-9.]+$/.test(v), {
      error:
        "a MySQL TCP connection verifies the host name, so the host must be the DNS name in the server certificate, not an IP address",
    }),
  port: z.number().int().min(1).max(65535).default(3306),
  /** PEM of the instance's server CA (`serverCaCert.cert`); public data, carried inline. */
  serverCa: z.union([z.string().min(1), stringRef]),
});
export const mysqlConnectionSchema = z.discriminatedUnion("kind", [
  unixSocket,
  tcp,
]);

export const cloudSqlMysqlIamSchema = z.strictObject({
  mode: z.literal("cloudsql-iam"),
  /** `project:region:instance` (a domain-scoped project adds a fourth part). */
  instanceConnectionName,
  /** Explicit, as everywhere: the region of the instance. */
  region: z.string().regex(/^[a-z]+(-[a-z]+)?[0-9]+(-[a-z0-9]+)*$/),
  database: z.string().min(1).max(64),
  /** Not accepted: every function logs in as its own service account's IAM database user. */
  serviceAccountEmail: z
    .never({
      error:
        "serviceAccountEmail is not supported: every function logs in as its own service account's IAM database user",
    })
    .optional(),
  connection: mysqlConnectionSchema.default({
    kind: "unix-socket",
    socketDir: DEFAULT_SOCKET_DIR,
  }),
  /**
   * Secret Manager secret holding `{ "username", "password" }` of a built-in administrator user
   * (for example `root`), for the bootstrap role only: it grants the schema owner its privileges
   * and, after the migrations, each other function user its matrix.
   */
  adminSecret: z.custom<VariableRef>(isVariableRef).optional(),
});
export type CloudSqlMysqlIamConfig = z.input<typeof cloudSqlMysqlIamSchema>;
/** What a runtime function receives as plain configuration (no admin secret, no CA text). */
export const cloudSqlMysqlRuntimeSchema = cloudSqlMysqlIamSchema.omit({
  adminSecret: true,
  connection: true,
  serviceAccountEmail: true,
});
export type CloudSqlMysqlRuntimeConfig = z.infer<
  typeof cloudSqlMysqlRuntimeSchema
>;

export const MYSQL_CLOUDSQL_BINDINGS = {
  instance: "ERRTRAQ_MYSQL_INSTANCE",
  database: "ERRTRAQ_MYSQL_DATABASE",
  user: "ERRTRAQ_MYSQL_USER",
  socketDir: "ERRTRAQ_MYSQL_SOCKET_DIR",
  host: "ERRTRAQ_MYSQL_HOST",
  port: "ERRTRAQ_MYSQL_PORT",
  serverCa: "ERRTRAQ_MYSQL_SERVER_CA",
  /** Set by the platform module on the bootstrap role: the function users that get data access. */
  grantUsers: "ERRTRAQ_MYSQL_GRANT_USERS",
  /** Set with it: `user=role+role,...`, the roles each of those users' functions hosts. */
  grantRoles: "ERRTRAQ_MYSQL_GRANT_ROLES",
} as const;

export type CloudSqlMysqlConnection =
  | { kind: "unix-socket"; socketDir?: string }
  | { kind: "tcp"; host: string; port?: number; serverCa: string };

export interface CloudSqlMysqlPoolOptions {
  instanceConnectionName: string;
  database: string;
  user: string;
  /** Supplies a fresh login token (scope `sqlservice.login`), once per new connection. */
  accessToken: () => Promise<string>;
  connection: CloudSqlMysqlConnection;
}

/** The transport: the mounted unix socket without TLS, or verified TLS to the instance's DNS name. */
export function cloudSqlMysqlTransport(
  options: Pick<
    CloudSqlMysqlPoolOptions,
    "instanceConnectionName" | "connection"
  >,
): Pick<mysql.PoolOptions, "host" | "port" | "socketPath" | "ssl"> {
  if (!instanceConnectionName.safeParse(options.instanceConnectionName).success)
    throw new Error("Invalid Cloud SQL instance connection name");
  const connection = options.connection;
  if (connection.kind === "unix-socket") {
    const path = `${(connection.socketDir ?? DEFAULT_SOCKET_DIR).replace(/\/+$/, "")}/${options.instanceConnectionName}`;
    if (path.length > MAX_SOCKET_PATH)
      throw new Error("Cloud SQL socket path exceeds the 108 character limit");
    return { socketPath: path };
  }
  if (!connection.serverCa.includes("-----BEGIN CERTIFICATE-----"))
    throw new Error("Invalid Cloud SQL server CA");
  if (!tcp.shape.host.safeParse(connection.host).success)
    throw new Error("Invalid Cloud SQL host name");
  return {
    host: connection.host,
    port: connection.port ?? 3306,
    ssl: {
      ca: connection.serverCa,
      rejectUnauthorized: true,
      verifyIdentity: true,
    },
  };
}

/** A fresh token is asked for on each new connection; there is no password. */
export function cloudSqlMysqlIamPoolConfig(
  options: CloudSqlMysqlPoolOptions,
): mysql.PoolOptions {
  return {
    ...cloudSqlMysqlTransport(options),
    database: options.database,
    user: options.user,
    authPlugins: iamTokenAuthPlugins(options.accessToken, "cloudsql"),
  };
}

/**
 * Infra for the selection: the Postgres IAM binding document module (`roles/cloudsql.instanceUser`
 * for the login, `roles/cloudsql.client` where the proxy socket is used), with `engine: "mysql"` so
 * the platform module creates the MySQL-named IAM database users. The HCL module is
 * `infra/modules/google/cloudsql-iam-access`.
 */
export function cloudSqlMysqlInfra(
  config: z.output<typeof cloudSqlMysqlIamSchema>,
  bindings: Binding[],
): InfraDescriptor<CloudSqlMysqlRuntimeConfig> {
  return {
    module: {
      provider: "google",
      component: "cloudsql-iam-access",
      outputs: { policies: { map: { map: "json-document" } } },
    },
    inputs: () => ({
      instance_connection_name: config.instanceConnectionName,
      region: config.region,
      transport: config.connection.kind,
      engine: "mysql",
    }),
    resources: { primary: "external" },
    capabilities: {
      "key-read": { primary: out("policies", "read", "primary") },
      "project-read": { primary: out("policies", "read", "primary") },
      "release-read": { primary: out("policies", "read", "primary") },
      read: { primary: out("policies", "read", "primary") },
      write: { primary: out("policies", "write", "primary") },
      delete: { primary: out("policies", "delete", "primary") },
      "metadata-delete": { primary: out("policies", "write", "primary") },
      "kv-delete": { primary: out("policies", "write", "primary") },
      ...(config.adminSecret ? { admin: { primary: null } } : {}),
    },
    bindings,
  };
}

/** Environment bindings of a validated selection. */
export function cloudSqlMysqlEnvBindings(
  config: z.output<typeof cloudSqlMysqlIamSchema>,
): Binding[] {
  const b = MYSQL_CLOUDSQL_BINDINGS;
  const connection = config.connection;
  const env = (name: string, value: Binding["value"]): Binding => ({
    name,
    kind: "env",
    purpose: "primary",
    value,
  });
  return [
    env(b.instance, config.instanceConnectionName),
    env(b.database, config.database),
    ...(connection.kind === "unix-socket"
      ? [env(b.socketDir, connection.socketDir)]
      : [
          env(b.host, connection.host),
          env(b.port, String(connection.port)),
          env(b.serverCa, connection.serverCa),
        ]),
  ];
}
