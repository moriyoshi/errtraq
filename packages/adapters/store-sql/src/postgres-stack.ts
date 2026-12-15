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
  type CloudSqlIamConfig,
  cloudSqlEnvBindings,
  cloudSqlIamSchema,
  cloudSqlInfra,
  cloudSqlRuntimeSchema,
} from "./postgres-cloudsql.js";
import {
  ROLE_USER_ROLES,
  type RoleUserName,
  roleSecretBinding,
  roleUserBinding,
  SHARED_SECRET_BINDING,
  SHARED_USER_BINDING,
} from "./postgres-roles.js";
import { refuseTls, type SqlTlsConfig, sqlTlsSchema } from "./tls-config.js";

/** Binding that delivers the administrator secret ARN to the bootstrap role only. */
export const ADMIN_SECRET_BINDING = "ERRTRAQ_POSTGRES_ADMIN_SECRET";
const stringRef = z.custom<VariableRef | EnvRef>(
  (v) =>
    isVariableRef(v) ||
    (isEnvRef(v) && v.phase === "runtime" && v.valueType === undefined),
);
const iamSchema = z.strictObject({
  mode: z.literal("iam"),
  host: z
    .string()
    .min(1)
    .regex(/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/)
    .refine((v) => !v.includes("..")),
  port: z.number().int().min(1).max(65535).default(5432),
  database: z.string().min(1),
  user: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.@-]{0,62}$/),
  region: z.string().regex(/^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$/),
  resourceId: z.string().regex(/^(db|cluster|prx)-[A-Za-z0-9]+$/),
  sslRootCert: z.union([z.string().min(1), stringRef]).optional(),
  /**
   * Secrets Manager secret holding administrator credentials (`username`, `password`), for
   * example the RDS-managed master secret. Only the optional bootstrap role is given it, to
   * create the IAM user; runtime roles never receive it.
   */
  adminSecret: z.custom<VariableRef>(isVariableRef).optional(),
  /**
   * One IAM database user per role, each limited by table privileges to what the role's code
   * uses. The function that hosts exactly that role connects as it (its IAM policy allows
   * `rds-db:connect` for that user alone); the bootstrap function connects as `user`, which owns
   * the schema, and creates and grants the others. A function that hosts several roles keeps
   * `user`. Names are distinct from each other and from `user`.
   */
  roleUsers: z
    .partialRecord(
      z.enum(ROLE_USER_ROLES),
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_.@-]{0,62}$/),
    )
    .optional(),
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
  cloudSqlRuntimeSchema,
]);
type Config = z.infer<typeof modeSchema>;
export const manifest: AdapterManifest = {
  id: "postgres",
  kind: "store",
  configSchema: secretModeSchema,
  runtimes: ["node"],
  requires: [],
  capabilities: {
    deleteStrategy: "explicit",
    textSearch: false,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    issueStats: true,
    tagFacets: true,
  },
};
export const infra: InfraDescriptor<Config> = {
  module: { provider: "local", component: "postgres", outputs: {} },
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
export type { CloudSqlIamConfig } from "./postgres-cloudsql.js";
export type PostgresIamConfig = z.input<typeof iamSchema>;
export type PostgresSecretConfig = {
  mode: "secret";
  secret: VariableRef;
  /**
   * One connection secret per role, each naming its own database user. The workload that hosts
   * exactly that role receives it instead of `secret`; the bootstrap workload receives all of them
   * (it creates and grants the users), and a workload that hosts several roles keeps `secret`.
   */
  roleUsers?: Partial<Record<RoleUserName, VariableRef>>;
  /**
   * A private CA and/or a client certificate, as PEM file paths read on the Node.js runtime each
   * time a connection opens (so a rotated mounted Secret is picked up). Server certificate
   * verification stays on. Only in secret mode; the IAM modes pin their own TLS.
   */
  tls?: SqlTlsConfig;
};
/** Existing database: a secret identifier or a role-bound RDS IAM identity. */
export function postgres(
  input:
    | VariableRef
    | PostgresSecretConfig
    | PostgresIamConfig
    | CloudSqlIamConfig,
): AdapterSelection {
  if (isVariableRef(input) || input.mode === "secret") {
    const secret = isVariableRef(input) ? input : input.secret;
    if (
      !isVariableRef(secret) ||
      (!isVariableRef(input) &&
        Object.keys(input).some(
          (key) => !["mode", "secret", "roleUsers", "tls"].includes(key),
        ))
    )
      throw new Error("Invalid Postgres secret authentication configuration");
    const roleUsers = isVariableRef(input) ? undefined : input.roleUsers;
    const tls = isVariableRef(input) ? undefined : input.tls;
    if (tls !== undefined) sqlTlsSchema.parse(tls);
    if (roleUsers !== undefined) {
      const entries = Object.entries(roleUsers);
      if (
        typeof roleUsers !== "object" ||
        roleUsers === null ||
        Array.isArray(roleUsers) ||
        entries.some(
          ([role, ref]) =>
            !(ROLE_USER_ROLES as readonly string[]).includes(role) ||
            !isVariableRef(ref),
        ) ||
        new Set([secret.name, ...entries.map(([, ref]) => ref.name)]).size !==
          entries.length + 1
      )
        throw new Error(
          `Invalid Postgres roleUsers: keys must be among ${ROLE_USER_ROLES.join(", ")}, values variables, and every secret distinct`,
        );
    }
    return {
      manifest: {
        ...manifest,
        adapterAuthorization: "secret-binding",
        capabilities: {
          ...manifest.capabilities,
          authorizationScope:
            roleUsers && Object.keys(roleUsers).length
              ? `Each of the roles ${Object.keys(roleUsers).join(", ")} has its own PostgreSQL user, limited by table privileges to what the role's code uses; the other roles share one user.`
              : "Secrets Manager supplies one PostgreSQL user; PostgreSQL privileges enforce read, write and delete.",
        },
      },
      infra: {
        ...infra,
        bindings: [
          {
            name: SHARED_SECRET_BINDING,
            kind: "secret",
            purpose: "primary",
            value: secret,
            ...(roleUsers && Object.keys(roleUsers).length
              ? { withheldWhenDedicated: true }
              : {}),
          },
          ...ROLE_USER_ROLES.flatMap((role) => {
            const ref = roleUsers?.[role];
            return ref
              ? [
                  {
                    name: roleSecretBinding(role),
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
      runtimeModule: "@moriyoshi/errtraq-store-sql/postgres",
      config: { mode: "secret", ...(tls === undefined ? {} : { tls }) },
      existing: {},
    };
  }
  if (input.mode === "cloudsql-iam") {
    refuseTls(input, "with Cloud SQL IAM (the connection sets its own CA)");
    return cloudSqlSelection(input);
  }
  refuseTls(input, "with RDS IAM (use sslRootCert for the CA)");
  const config = iamSchema.parse(input);
  const roleUsers = Object.entries(config.roleUsers ?? {}).flatMap(
    ([role, name]) => (name ? [{ role: role as RoleUserName, name }] : []),
  );
  if (
    new Set([config.user, ...roleUsers.map((item) => item.name)]).size !==
    roleUsers.length + 1
  )
    throw new Error(
      "Invalid Postgres roleUsers: every database user must be distinct, and different from user",
    );
  // An RDS Proxy endpoint presents an ACM certificate chained to the public Amazon roots, which
  // the Lambda RDS bundle (/var/runtime/ca-cert.pem) lacks; the system bundle has them.
  const viaProxy = config.resourceId.startsWith("prx-");
  const names = {
    ERRTRAQ_POSTGRES_HOST: config.host,
    ERRTRAQ_POSTGRES_PORT: String(config.port),
    ERRTRAQ_POSTGRES_DATABASE: config.database,
    ERRTRAQ_POSTGRES_REGION: config.region,
    ERRTRAQ_POSTGRES_CA_PATH:
      config.sslRootCert ??
      (viaProxy
        ? "/etc/pki/tls/certs/ca-bundle.crt"
        : "/var/runtime/ca-cert.pem"),
    ...(viaProxy ? { ERRTRAQ_POSTGRES_VIA_PROXY: "true" } : {}),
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
      // All module outputs grant the same rds-db:connect permission; database privileges
      // distinguish operations. One reference keeps the attachment unique.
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
        name: SHARED_USER_BINDING,
        kind: "env" as const,
        purpose: "primary",
        value: config.user,
        ...(roleUsers.length ? { withheldWhenDedicated: true } : {}),
      },
      ...roleUsers.map(({ role, name }) => ({
        name: roleUserBinding(role),
        kind: "env" as const,
        purpose: "primary",
        value: name,
        dedicatedTo: role,
      })),
      ...(config.adminSecret
        ? [
            {
              name: ADMIN_SECRET_BINDING,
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
          ? `IAM grants each of the roles ${roleUsers.map((item) => item.role).join(", ")} connection to its own PostgreSQL user, limited by table privileges to what the role's code uses; the other roles share one user.`
          : "IAM grants connection to one PostgreSQL user; PostgreSQL privileges enforce read, write and delete.",
      },
      requires: ["aws-credentials"],
    },
    infra: iamInfra,
    runtimeModule: "@moriyoshi/errtraq-store-sql/postgres",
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
 * Cloud SQL for PostgreSQL with IAM database authentication. The functions' service accounts
 * need `roles/cloudsql.instanceUser` (login) and, on the unix socket, `roles/cloudsql.client`;
 * the IAM database user itself is created by Terraform, not by SQL.
 */
function cloudSqlSelection(input: CloudSqlIamConfig): AdapterSelection {
  const config = cloudSqlIamSchema.parse(input);
  const bindings: Binding[] = [
    ...cloudSqlEnvBindings(config),
    ...(config.adminSecret
      ? [
          {
            name: ADMIN_SECRET_BINDING,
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
      configSchema: cloudSqlRuntimeSchema,
      capabilities: {
        ...manifest.capabilities,
        authorizationScope:
          "IAM grants login to one PostgreSQL user; PostgreSQL privileges enforce read, write and delete.",
      },
      // The login token comes from the host's ambient credentials (metadata server on Cloud Run).
      requires: ["ambient-credentials"],
    },
    infra: cloudSqlInfra(config, bindings) as InfraDescriptor<unknown>,
    runtimeModule: "@moriyoshi/errtraq-store-sql/postgres",
    config: {
      mode: "cloudsql-iam",
      instanceConnectionName: config.instanceConnectionName,
      region: config.region,
      database: config.database,
    },
  };
}
