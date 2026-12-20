import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  out,
  stackValue,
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
  mysqlRoleSecretBinding,
  mysqlRoleUserBinding,
} from "./mysql-roles.js";
import { ROLE_USER_ROLES, type RoleUserName } from "./postgres-roles.js";
import { refuseTls, type SqlTlsConfig, sqlTlsSchema } from "./tls-config.js";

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
/** Runtime binding name of the Hyperdrive binding, delivered by the Cloudflare platform. */
export const MYSQL_HYPERDRIVE_BINDING = "ERRTRAQ_STORE_HYPERDRIVE";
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
   * uses (see `.agents-docs/LTM/PER_ROLE_DB_USERS.md`). The function that hosts exactly that role connects as it;
   * the bootstrap function connects as `user` and creates and grants the others. Names are
   * distinct from each other and from `user`.
   */
  roleUsers: z.partialRecord(z.enum(ROLE_USER_ROLES), mysqlUser).optional(),
});
/** Cloudflare Hyperdrive (Workers): the origin the pooler connects to; the password is a variable. */
const hyperdriveSchema = z.strictObject({
  mode: z.literal("hyperdrive"),
  /** Cloudflare account that owns the Hyperdrive configuration (32 lowercase hexadecimal characters). */
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  origin: z.strictObject({
    host: iamSchema.shape.host,
    port: z.number().int().min(1).max(65535).default(3306),
    database: z.string().min(1).max(64),
    user: mysqlUser.max(32),
    /** A sensitive Terraform variable: the password is never a value in the stack file. */
    password: z.custom<VariableRef>(isVariableRef),
  }),
  /** Maximum connections Hyperdrive opens to the origin (at least 5; below the server's max_connections). */
  originConnectionLimit: z.number().int().min(5).optional(),
});
const hyperdriveRuntimeSchema = z.strictObject({
  mode: z.literal("hyperdrive"),
});
const secretModeSchema = z.strictObject({
  mode: z.literal("secret"),
  tls: sqlTlsSchema.optional(),
});
const iamModeSchema = iamSchema.omit({
  sslRootCert: true,
  adminSecret: true,
  roleUsers: true,
});
const modeSchema = z.discriminatedUnion("mode", [
  secretModeSchema,
  iamModeSchema,
  cloudSqlMysqlRuntimeSchema,
  hyperdriveRuntimeSchema,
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
    // A FULLTEXT index over the issues' title and culprit (migration 11) serves `IssueQuery.text`.
    textSearch: true,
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
export type MysqlHyperdriveConfig = z.input<typeof hyperdriveSchema>;
export type MysqlSecretConfig = {
  mode: "secret";
  secret: VariableRef;
  /**
   * One connection secret per role, each a `mysql://user:password@host/db` URI naming its own
   * database user. The workload that hosts exactly that role receives it instead of `secret`; the
   * bootstrap workload receives all of them (it creates and grants the users), and a workload that
   * hosts several roles keeps `secret`.
   */
  roleUsers?: Partial<Record<RoleUserName, VariableRef>>;
  /**
   * A private CA and/or a client certificate, as PEM file paths read on the Node.js runtime each
   * time a connection opens (so a rotated mounted Secret is picked up). Server certificate
   * verification stays on. Only in secret mode; the other modes pin their own TLS.
   */
  tls?: SqlTlsConfig;
};
/**
 * An existing MySQL 8.4 (or later 8.x or 9.x LTS) database: a `mysql://user:password@host/db`
 * URI held in a secret, an RDS or Aurora MySQL database with IAM authentication (`mode: "iam"`),
 * a Cloud SQL for MySQL instance with IAM authentication (`mode: "cloudsql-iam"`), or, on
 * Cloudflare Workers, a Hyperdrive configuration in front of a publicly reachable MySQL
 * (`mode: "hyperdrive"`). MySQL privileges enforce read, write and delete. MariaDB is not
 * supported.
 */
export function mysql(
  input:
    | VariableRef
    | MysqlSecretConfig
    | MysqlIamConfig
    | CloudSqlMysqlIamConfig
    | MysqlHyperdriveConfig,
): AdapterSelection {
  if (!isVariableRef(input) && input && typeof input === "object") {
    if (input.mode === "iam") {
      refuseTls(input, "with RDS IAM (use sslRootCert for the CA)");
      return rdsSelection(input);
    }
    if (input.mode === "cloudsql-iam") {
      refuseTls(input, "with Cloud SQL IAM (the connection sets its own CA)");
      return cloudSqlSelection(input);
    }
    if (input.mode === "hyperdrive") {
      refuseTls(
        input,
        "on Cloudflare Workers (Hyperdrive holds the origin connection)",
      );
      return hyperdriveSelection(input);
    }
  }
  const secret = isVariableRef(input)
    ? input
    : (input as MysqlSecretConfig).secret;
  if (
    !isVariableRef(secret) ||
    (!isVariableRef(input) &&
      Object.keys(input).some(
        (key) => !["mode", "secret", "roleUsers", "tls"].includes(key),
      )) ||
    (!isVariableRef(input) && input.mode !== "secret")
  )
    throw new Error("Invalid MySQL secret authentication configuration");
  const roleUsers = isVariableRef(input) ? undefined : input.roleUsers;
  const tls = isVariableRef(input) ? undefined : input.tls;
  if (tls !== undefined) sqlTlsSchema.parse(tls);
  if (roleUsers !== undefined) {
    const entries =
      typeof roleUsers === "object" &&
      roleUsers !== null &&
      !Array.isArray(roleUsers)
        ? Object.entries(roleUsers)
        : undefined;
    if (
      !entries ||
      entries.some(
        ([role, ref]) =>
          !(ROLE_USER_ROLES as readonly string[]).includes(role) ||
          !isVariableRef(ref),
      ) ||
      new Set([secret.name, ...entries.map(([, ref]) => ref?.name)]).size !==
        entries.length + 1
    )
      throw new Error(
        `Invalid MySQL roleUsers: keys must be among ${ROLE_USER_ROLES.join(", ")}, values variables, and every secret distinct`,
      );
  }
  const dedicatedRoles = ROLE_USER_ROLES.filter((role) => roleUsers?.[role]);
  return {
    manifest: {
      ...manifest,
      adapterAuthorization: "secret-binding",
      capabilities: {
        ...manifest.capabilities,
        authorizationScope: dedicatedRoles.length
          ? `Each of the roles ${dedicatedRoles.join(", ")} has its own MySQL user, limited by table privileges to what the role's code uses; the other roles share one user.`
          : "A secret supplies one MySQL user; MySQL privileges enforce read, write and delete.",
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
          ...(dedicatedRoles.length ? { withheldWhenDedicated: true } : {}),
        },
        ...dedicatedRoles.flatMap((role) => {
          const ref = roleUsers?.[role];
          return ref
            ? [
                {
                  name: mysqlRoleSecretBinding(role),
                  kind: "secret" as const,
                  purpose: "primary",
                  value: ref,
                  dedicatedTo: role,
                },
              ]
            : [];
        }),
      ],
    },
    runtimeModule: "@moriyoshi/errtraq-store-sql/mysql",
    config: { mode: "secret", ...(tls === undefined ? {} : { tls }) },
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
      // The RDS module's outputs all grant the same connect permission; SQL privileges enforce
      // the operations. One reference keeps the attachment unique.
      write: { primary: out("policies", "read", "primary") },
      delete: { primary: out("policies", "read", "primary") },
      "metadata-delete": { primary: out("policies", "read", "primary") },
      "kv-delete": { primary: out("policies", "read", "primary") },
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

/**
 * Cloudflare Workers through Hyperdrive, the connection pooler for MySQL. The module creates the
 * Hyperdrive configuration (query caching off, the password from a sensitive variable); the
 * platform gives each Worker that holds the store the binding, with `nodejs_compat`. One MySQL
 * user serves every Worker (Hyperdrive holds the only credential), so privileges cannot be split
 * per role. The schema is migrated over a direct connection, not through Hyperdrive.
 */
function hyperdriveSelection(input: MysqlHyperdriveConfig): AdapterSelection {
  const config = hyperdriveSchema.parse(input);
  const hyperdriveInfra: InfraDescriptor<Config> = {
    module: {
      provider: "cloudflare",
      component: "hyperdrive",
      outputs: { hyperdrive_id: "string" },
      // The module's one sensitive input; the stack must declare the variable sensitive.
      sensitiveInputs: ["origin_password"],
    },
    inputs: () => ({
      name: stackValue("name"),
      account_id: config.accountId,
      origin_host: config.origin.host,
      origin_port: config.origin.port,
      origin_database: config.origin.database,
      origin_user: config.origin.user,
      origin_password: config.origin.password,
      origin_connection_limit: config.originConnectionLimit ?? null,
    }),
    resources: { primary: out("hyperdrive_id") },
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
    bindings: [
      {
        name: MYSQL_HYPERDRIVE_BINDING,
        kind: "platform",
        platformType: "hyperdrive",
        purpose: "primary",
        value: out("hyperdrive_id"),
      },
    ],
  };
  return {
    manifest: {
      ...manifest,
      configSchema: hyperdriveRuntimeSchema,
      // Workers only: this mode's runtime is a Worker-safe module and the other modes' are Node.
      runtimes: ["workers"],
      adapterAuthorization: "secret-binding",
      capabilities: {
        ...manifest.capabilities,
        authorizationScope:
          "Hyperdrive holds one MySQL user for every Worker that has the binding; MySQL privileges enforce read, write and delete for all of them alike.",
      },
    },
    infra: hyperdriveInfra,
    runtimeModule: "@moriyoshi/errtraq-store-sql/mysql/hyperdrive",
    config: { mode: "hyperdrive" },
  };
}
