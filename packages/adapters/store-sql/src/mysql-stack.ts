import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  out,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import {
  type CloudSqlMysqlIamConfig,
  cloudSqlMysqlEnvBindings,
  cloudSqlMysqlIamSchema,
  cloudSqlMysqlInfra,
  cloudSqlMysqlRuntimeSchema,
} from "./mysql-cloudsql.js";
import {
  MYSQL_ADMIN_SECRET_BINDING,
  MYSQL_SHARED_USER_BINDING,
  MYSQL_USER_PATTERN,
  mysqlRoleUserBinding,
} from "./mysql-roles.js";
import { ROLE_USER_ROLES, type RoleUserName } from "./postgres-roles.js";

/** The binding that delivers the secret identifier holding the connection URI. */
export const MYSQL_SECRET_BINDING = "ERRTRAQ_MYSQL_SECRET";
export { MYSQL_ADMIN_SECRET_BINDING };
/** RDS and Aurora MySQL bindings of the `iam` mode (the user bindings are in `mysql-roles.ts`). */
export const MYSQL_RDS_BINDINGS = {
  host: "ERRTRAQ_MYSQL_HOST",
  port: "ERRTRAQ_MYSQL_PORT",
  database: "ERRTRAQ_MYSQL_DATABASE",
  region: "ERRTRAQ_MYSQL_REGION",
  caPath: "ERRTRAQ_MYSQL_CA_PATH",
} as const;
const stringRef = z.custom<VariableRef | EnvRef>(
  (v) =>
    isVariableRef(v) ||
    (isEnvRef(v) && v.phase === "runtime" && v.valueType === undefined),
);
const mysqlUser = z.string().regex(MYSQL_USER_PATTERN);
const iamSchema = z.strictObject({
  mode: z.literal("iam"),
  host: z
    .string()
    .min(1)
    .regex(/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/)
    .refine((v) => !v.includes("..")),
  port: z.number().int().min(1).max(65535).default(3306),
  database: z.string().min(1).max(64),
  /** The schema owner: it migrates, owns the tables' grant option and is the shared user. */
  user: mysqlUser,
  region: z.string().regex(/^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$/),
  /** The database instance (`db-`), Aurora cluster (`cluster-`) or RDS Proxy (`prx-`) resource ID. */
  resourceId: z.string().regex(/^(db|cluster|prx)-[A-Za-z0-9]+$/),
  sslRootCert: z.union([z.string().min(1), stringRef]).optional(),
  /**
   * Secrets Manager secret holding administrator credentials (`username`, `password`), for
   * example the RDS-managed master secret. Only the optional bootstrap role is given it, to
   * create the IAM users and grant the owner its privileges; runtime roles never receive it.
   */
  adminSecret: z.custom<VariableRef>(isVariableRef).optional(),
  /**
   * One IAM database user per role, each limited by table privileges to what the role's code
   * uses (see `PER_ROLE_DB_USERS.md`). The function that hosts exactly that role connects as it;
   * the bootstrap function connects as `user` and creates and grants the others. Names are
   * distinct from each other and from `user`.
   */
  roleUsers: z.partialRecord(z.enum(ROLE_USER_ROLES), mysqlUser).optional(),
});
const secretModeSchema = z.strictObject({ mode: z.literal("secret") });
const iamModeSchema = iamSchema.omit({
  sslRootCert: true,
  adminSecret: true,
  roleUsers: true,
});
const modeSchema = z.discriminatedUnion("mode", [
  secretModeSchema,
  iamModeSchema,
  cloudSqlMysqlRuntimeSchema,
]);
type Config = z.infer<typeof modeSchema>;
export const manifest: AdapterManifest = {
  id: "mysql",
  kind: "store",
  configSchema: secretModeSchema,
  runtimes: ["node"],
  requires: [],
  capabilities: {
    deleteStrategy: "explicit",
    // No FULLTEXT index in M7: search is not served, so it is rejected, never scanned.
    textSearch: false,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    issueStats: true,
    tagFacets: true,
  },
};
export const infra: InfraDescriptor<Config> = {
  module: { provider: "local", component: "mysql", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: {
    "key-read": { primary: null },
    "project-read": { primary: null },
    "release-read": { primary: null },
    read: { primary: null },
    write: { primary: null },
    delete: { primary: null },
    "metadata-delete": { primary: null },
    "kv-delete": { primary: null },
  },
  bindings: [],
};
export type { CloudSqlMysqlIamConfig } from "./mysql-cloudsql.js";
export type MysqlIamConfig = z.input<typeof iamSchema>;
// TODO(M7f): per-role connection secrets (`roleUsers`, as `postgres({ mode: "secret" })` has them)
// for the MySQL secret mode; only the IAM modes have per-role users so far.
export type MysqlSecretConfig = { mode: "secret"; secret: VariableRef };
/**
 * An existing MySQL 8.4 (or later 8.x or 9.x LTS) database: a `mysql://user:password@host/db`
 * URI held in a secret, an RDS or Aurora MySQL database with IAM authentication (`mode: "iam"`),
 * or a Cloud SQL for MySQL instance with IAM authentication (`mode: "cloudsql-iam"`). MySQL
 * privileges enforce read, write and delete. MariaDB is not supported.
 */
export function mysql(
  input:
    | VariableRef
    | MysqlSecretConfig
    | MysqlIamConfig
    | CloudSqlMysqlIamConfig,
): AdapterSelection {
  if (!isVariableRef(input) && input && typeof input === "object") {
    if (input.mode === "iam") return rdsSelection(input);
    if (input.mode === "cloudsql-iam") return cloudSqlSelection(input);
  }
  const secret = isVariableRef(input)
    ? input
    : (input as MysqlSecretConfig).secret;
  if (
    !isVariableRef(secret) ||
    (!isVariableRef(input) &&
      Object.keys(input).some((key) => !["mode", "secret"].includes(key))) ||
    (!isVariableRef(input) && input.mode !== "secret")
  )
    throw new Error("Invalid MySQL secret authentication configuration");
  return {
    manifest: {
      ...manifest,
      adapterAuthorization: "secret-binding",
      capabilities: {
        ...manifest.capabilities,
        authorizationScope:
          "A secret supplies one MySQL user; MySQL privileges enforce read, write and delete.",
      },
    },
    infra: {
      ...infra,
      bindings: [
        {
          name: MYSQL_SECRET_BINDING,
          kind: "secret",
          purpose: "primary",
          value: secret,
        },
      ],
    },
    runtimeModule: "@moriyoshi/errtraq-store-sql/mysql",
    config: { mode: "secret" },
    existing: {},
  };
}

/**
 * RDS or Aurora MySQL with IAM database authentication. The functions' IAM policy allows
 * `rds-db:connect` for the exact database user (the `rds-iam-access` module is shared with
 * Postgres: the `dbuser` ARN does not depend on the engine); the IAM database user itself is
 * created with `AWSAuthenticationPlugin` by the bootstrap role when it holds an administrator
 * secret, else by the operator.
 */
function rdsSelection(input: MysqlIamConfig): AdapterSelection {
  const config = iamSchema.parse(input);
  const roleUsers = Object.entries(config.roleUsers ?? {}).flatMap(
    ([role, name]) => (name ? [{ role: role as RoleUserName, name }] : []),
  );
  if (
    new Set([config.user, ...roleUsers.map((item) => item.name)]).size !==
    roleUsers.length + 1
  )
    throw new Error(
      "Invalid MySQL roleUsers: every database user must be distinct, and different from user",
    );
  const b = MYSQL_RDS_BINDINGS;
  // An RDS Proxy endpoint presents an ACM certificate chained to the public Amazon roots, which
  // the Lambda RDS bundle (/var/runtime/ca-cert.pem) lacks; the system bundle has them.
  const viaProxy = config.resourceId.startsWith("prx-");
  const names = {
    [b.host]: config.host,
    [b.port]: String(config.port),
    [b.database]: config.database,
    [b.region]: config.region,
    [b.caPath]:
      config.sslRootCert ??
      (viaProxy
        ? "/etc/pki/tls/certs/ca-bundle.crt"
        : "/var/runtime/ca-cert.pem"),
  };
  const iamInfra: InfraDescriptor<Config> = {
    module: {
      provider: "aws",
      component: "rds-iam-access",
      outputs: { policies: { map: { map: "json-document" } } },
    },
    inputs: () => ({
      resource_id: config.resourceId,
      database_user: config.user,
      region: config.region,
      role_users: Object.fromEntries(
        roleUsers.map(({ role, name }) => [role, name]),
      ),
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
      // Delivered only as the secret binding below, to the bootstrap role: no policy output.
      ...(config.adminSecret ? { admin: { primary: null } } : {}),
    },
    // A function that hosts exactly one of these roles connects as its own database user.
    rolePolicies: Object.fromEntries(
      roleUsers.map(({ role }) => [
        role,
        out("policies", `role-${role}`, "primary"),
      ]),
    ),
    bindings: [
      ...Object.entries(names).map(([name, value]) => ({
        name,
        kind: "env" as const,
        purpose: "primary",
        value,
      })),
      {
        name: MYSQL_SHARED_USER_BINDING,
        kind: "env" as const,
        purpose: "primary",
        value: config.user,
        ...(roleUsers.length ? { withheldWhenDedicated: true } : {}),
      },
      ...roleUsers.map(({ role, name }) => ({
        name: mysqlRoleUserBinding(role),
        kind: "env" as const,
        purpose: "primary",
        value: name,
        dedicatedTo: role,
      })),
      ...(config.adminSecret
        ? [
            {
              name: MYSQL_ADMIN_SECRET_BINDING,
              kind: "secret" as const,
              purpose: "primary",
              value: config.adminSecret,
              capabilities: ["admin"],
            },
          ]
        : []),
    ],
  };
  return {
    manifest: {
      ...manifest,
      configSchema: iamModeSchema,
      capabilities: {
        ...manifest.capabilities,
        authorizationScope: roleUsers.length
          ? `IAM grants each of the roles ${roleUsers.map((item) => item.role).join(", ")} connection to its own MySQL user, limited by table privileges to what the role's code uses; the other roles share one user.`
          : "IAM grants connection to one MySQL user; MySQL privileges enforce read, write and delete.",
      },
      requires: ["aws-credentials"],
    },
    infra: iamInfra,
    runtimeModule: "@moriyoshi/errtraq-store-sql/mysql",
    config: {
      mode: "iam",
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      region: config.region,
      resourceId: config.resourceId,
    },
  };
}

/**
 * Cloud SQL for MySQL with IAM database authentication. The functions' service accounts need
 * `roles/cloudsql.instanceUser` (login) and, on the unix socket, `roles/cloudsql.client`; the IAM
 * database user of each function is created by Terraform (the platform module), and given its
 * table privileges by the bootstrap role when it holds an administrator secret.
 */
function cloudSqlSelection(input: CloudSqlMysqlIamConfig): AdapterSelection {
  const config = cloudSqlMysqlIamSchema.parse(input);
  const bindings: Binding[] = [
    ...cloudSqlMysqlEnvBindings(config),
    ...(config.adminSecret
      ? [
          {
            name: MYSQL_ADMIN_SECRET_BINDING,
            kind: "secret" as const,
            purpose: "primary",
            value: config.adminSecret,
            capabilities: ["admin"],
          },
        ]
      : []),
  ];
  return {
    manifest: {
      ...manifest,
      configSchema: cloudSqlMysqlRuntimeSchema,
      capabilities: {
        ...manifest.capabilities,
        authorizationScope:
          "IAM grants login to one MySQL user per function; MySQL privileges enforce read, write and delete.",
      },
      // The login token comes from the host's ambient credentials (metadata server on Cloud Run).
      requires: ["ambient-credentials"],
    },
    infra: cloudSqlMysqlInfra(config, bindings) as InfraDescriptor<unknown>,
    runtimeModule: "@moriyoshi/errtraq-store-sql/mysql",
    config: {
      mode: "cloudsql-iam",
      instanceConnectionName: config.instanceConnectionName,
      region: config.region,
      database: config.database,
    },
  };
}
