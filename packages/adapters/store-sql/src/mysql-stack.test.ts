import {
  deriveDeployment,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import local from "../../../../stacks/local.js";
import { constructStack } from "../../../cli/src/construction.js";
import { formatValidation } from "../../../cli/src/validation.js";
import { mysql } from "./mysql-stack.js";

const stackOf = (store: ReturnType<typeof mysql>) => ({
  ...Object.fromEntries(Object.entries(local)),
  variables: {
    connection_secret: {
      type: "string" as const,
      sensitive: false,
      default: "MYSQL_URL",
    },
  },
  store,
});

it("selects an external MySQL database through a secret reference", async () => {
  const stack = stackOf(mysql(variable("connection_secret")));
  expect(validateStack(stack)).toEqual([]);
  expect(stack.store.manifest).toMatchObject({
    id: "mysql",
    kind: "store",
    runtimes: ["node"],
    capabilities: {
      recordEvents: true,
      textSearch: true,
      deleteStrategy: "explicit",
    },
  });
  // An external database: no module, no resources, one secret binding for every role.
  expect(stack.store.infra.resources).toEqual({ primary: "external" });
  expect(stack.store.infra.bindings).toEqual([
    expect.objectContaining({
      name: "ERRTRAQ_MYSQL_SECRET",
      kind: "secret",
      value: variable("connection_secret"),
    }),
  ]);
  const view = deriveDeployment(resolveStack(stack));
  expect(
    view.functions.some((fn) =>
      fn.secretBindings.some((item) => item.selection === "store"),
    ),
  ).toBe(true);
  const constructed = await constructStack(
    resolveStack(stack),
    ["ingest", "api", "consumer", "cron"],
    { MYSQL_URL: "mysql://user:password@127.0.0.1:3306/errtraq" },
    async (module) =>
      module === "@moriyoshi/errtraq-store-sql/mysql"
        ? import("./mysql.js")
        : { create: () => ({}) },
  );
  // The pool connects lazily, so constructing needs no server.
  expect(constructed.instances.get("store")).toHaveProperty("recordEvent");
  await constructed.close();
});

it("accepts the explicit secret form and rejects anything else", () => {
  expect(
    mysql({ mode: "secret", secret: variable("connection_secret") }).config,
  ).toEqual({ mode: "secret" });
  expect(() => mysql("MYSQL_URL" as never)).toThrow();
  expect(() =>
    mysql({
      mode: "secret",
      secret: variable("s"),
      host: "db.example",
    } as never),
  ).toThrow();
  expect(() => mysql({ mode: "iam" } as never)).toThrow();
});

const rdsBase = {
  mode: "iam" as const,
  host: "db.example.rds.amazonaws.com",
  database: "errtraq",
  user: "app_owner",
  region: "us-east-1",
  resourceId: "db-ABC123",
};

describe("RDS and Aurora MySQL IAM selection", () => {
  it("validates on an AWS stack, requires AWS credentials, and delivers the connection as bindings", async () => {
    const { default: aws } = await import("../../../../stacks/aws-dynamodb.js");
    const iam = mysql(rdsBase);
    const stack = { ...Object.fromEntries(Object.entries(aws)), store: iam };
    expect(validateStack(stack)).toEqual([]);
    expect(formatValidation(resolveStack(stack))).toContain(
      "IAM grants connection to one MySQL user; MySQL privileges enforce read, write and delete.",
    );
    expect(iam.manifest).toMatchObject({
      id: "mysql",
      requires: ["aws-credentials"],
    });
    expect(iam.config).toEqual({
      mode: "iam",
      host: "db.example.rds.amazonaws.com",
      port: 3306,
      database: "errtraq",
      user: "app_owner",
      region: "us-east-1",
      resourceId: "db-ABC123",
    });
    expect(iam.runtimeModule).toBe("@moriyoshi/errtraq-store-sql/mysql");
    const values = Object.fromEntries(
      iam.infra.bindings.map((b) => [b.name, b.value]),
    );
    expect(values).toEqual({
      ERRTRAQ_MYSQL_HOST: "db.example.rds.amazonaws.com",
      ERRTRAQ_MYSQL_PORT: "3306",
      ERRTRAQ_MYSQL_DATABASE: "errtraq",
      ERRTRAQ_MYSQL_REGION: "us-east-1",
      ERRTRAQ_MYSQL_CA_PATH: "/var/runtime/ca-cert.pem",
      ERRTRAQ_MYSQL_USER: "app_owner",
    });
    // No password and no secret travels: the token is minted at connect time.
    expect(iam.infra.bindings.some((b) => b.kind === "secret")).toBe(false);
    const view = deriveDeployment(resolveStack(stack));
    for (const fn of view.functions.filter((item) =>
      item.policies.some((grant) => grant.selection === "store"),
    ))
      expect(
        fn.policies.filter((grant) => grant.selection === "store"),
        fn.id,
      ).toHaveLength(1);
    for (const fn of view.functions.filter((item) =>
      item.roles.some((role) => ["ingest", "api", "record"].includes(role)),
    ))
      expect(
        fn.envBindings
          .filter((item) => item.selection === "store")
          .map((item) => item.binding.name),
      ).toContain("ERRTRAQ_MYSQL_HOST");
    const wrongPlatform = {
      ...Object.fromEntries(Object.entries(local)),
      store: iam,
    };
    expect(
      validateStack(wrongPlatform).some((issue) =>
        issue.message.includes("aws-credentials"),
      ),
    ).toBe(true);
  });

  it("uses the shared rds-iam-access module with the exact database user and resource", () => {
    const iam = mysql(rdsBase);
    expect(iam.infra.module).toMatchObject({
      provider: "aws",
      component: "rds-iam-access",
    });
    expect(
      iam.infra.inputs(iam.config as never, { functions: [], triggers: [] }),
    ).toEqual({
      resource_id: "db-ABC123",
      database_user: "app_owner",
      region: "us-east-1",
      role_users: {},
    });
    expect(iam.infra.capabilities["project-read"]).toEqual(
      iam.infra.capabilities.read,
    );
    expect(iam.infra.rolePolicies).toEqual({});
  });

  it("uses the system CA bundle behind an RDS Proxy and any CA path the operator gives", () => {
    const binding = (store: ReturnType<typeof mysql>, name: string) =>
      store.infra.bindings.find((item) => item.name === name)?.value;
    expect(
      binding(
        mysql({ ...rdsBase, resourceId: "prx-ABC123" }),
        "ERRTRAQ_MYSQL_CA_PATH",
      ),
    ).toBe("/etc/pki/tls/certs/ca-bundle.crt");
    expect(
      binding(
        mysql({ ...rdsBase, resourceId: "cluster-ABC123" }),
        "ERRTRAQ_MYSQL_CA_PATH",
      ),
    ).toBe("/var/runtime/ca-cert.pem");
    expect(
      binding(
        mysql({ ...rdsBase, sslRootCert: "/bundle/rds.pem" }),
        "ERRTRAQ_MYSQL_CA_PATH",
      ),
    ).toBe("/bundle/rds.pem");
  });

  it("delivers the administrator secret to the bootstrap role only", () => {
    const selection = mysql({ ...rdsBase, adminSecret: variable("ADMIN") });
    const admin = selection.infra.bindings.find(
      (b) => b.name === "ERRTRAQ_MYSQL_ADMIN_SECRET",
    );
    expect(admin).toMatchObject({
      kind: "secret",
      capabilities: ["admin"],
      value: variable("ADMIN"),
    });
    expect(selection.infra.capabilities.admin).toEqual({ primary: null });
    expect(JSON.stringify(selection.config)).not.toContain("ADMIN");
    expect(mysql(rdsBase).infra.capabilities).not.toHaveProperty("admin");
  });

  it("gives each role user its own binding and policy, and withholds the owner from it", () => {
    const selection = mysql({
      ...rdsBase,
      roleUsers: { ingest: "errtraq_ingest", api: "errtraq_api" },
    });
    expect(
      selection.infra.bindings
        .filter((b) => b.name.startsWith("ERRTRAQ_MYSQL_USER"))
        .map((b) => [b.name, b.value, b.dedicatedTo, b.withheldWhenDedicated]),
    ).toEqual([
      ["ERRTRAQ_MYSQL_USER", "app_owner", undefined, true],
      ["ERRTRAQ_MYSQL_USER_INGEST", "errtraq_ingest", "ingest", undefined],
      ["ERRTRAQ_MYSQL_USER_API", "errtraq_api", "api", undefined],
    ]);
    expect(
      Object.entries(selection.infra.rolePolicies ?? {}).map(([role, ref]) => [
        role,
        ref?.name,
        ref?.path,
      ]),
    ).toEqual([
      ["ingest", "policies", ["role-ingest", "primary"]],
      ["api", "policies", ["role-api", "primary"]],
    ]);
    expect(
      selection.infra.inputs(selection.config as never, {
        functions: [],
        triggers: [],
      }),
    ).toMatchObject({
      database_user: "app_owner",
      role_users: { ingest: "errtraq_ingest", api: "errtraq_api" },
    });
    expect(JSON.stringify(selection.config)).not.toContain("errtraq_ingest");
  });

  it("rejects bad names, duplicate users, unknown roles, mixed modes and a stray secret", () => {
    for (const bad of [
      { ...rdsBase, user: "x".repeat(33) },
      { ...rdsBase, user: "a'b" },
      { ...rdsBase, user: "a@b" },
      { ...rdsBase, roleUsers: { ingest: "app_owner" } },
      { ...rdsBase, roleUsers: { ingest: "same", api: "same" } },
      { ...rdsBase, roleUsers: { ingest: "*" } },
      { ...rdsBase, roleUsers: { issuer: "errtraq_issuer" } },
      { ...rdsBase, secret: variable("s") },
      { ...rdsBase, resourceId: "db-*" },
      { ...rdsBase, host: "db..example" },
      { ...rdsBase, port: 0 },
      { ...rdsBase, database: "d".repeat(65) },
    ])
      expect(() => mysql(bad as never)).toThrow();
  });
});

describe("Cloud SQL for MySQL IAM selection", () => {
  const base = {
    mode: "cloudsql-iam" as const,
    instanceConnectionName: "example-project:europe-west1:db",
    region: "europe-west1",
    database: "errtraq",
  };
  it("selects the instance with ambient credentials, the socket and the IAM module in engine mode mysql", () => {
    const selection = mysql({ ...base, adminSecret: variable("SQL_ADMIN") });
    expect(selection.manifest).toMatchObject({
      id: "mysql",
      requires: ["ambient-credentials"],
    });
    expect(selection.config).toEqual({
      mode: "cloudsql-iam",
      instanceConnectionName: "example-project:europe-west1:db",
      region: "europe-west1",
      database: "errtraq",
    });
    expect(selection.runtimeModule).toBe("@moriyoshi/errtraq-store-sql/mysql");
    expect(selection.infra.module).toMatchObject({
      provider: "google",
      component: "cloudsql-iam-access",
    });
    expect(
      selection.infra.inputs(selection.config as never, {
        functions: [],
        triggers: [],
      }),
    ).toEqual({
      instance_connection_name: "example-project:europe-west1:db",
      region: "europe-west1",
      transport: "unix-socket",
      engine: "mysql",
    });
    expect(
      Object.fromEntries(
        selection.infra.bindings.map((b) => [b.name, b.value]),
      ),
    ).toEqual({
      ERRTRAQ_MYSQL_INSTANCE: "example-project:europe-west1:db",
      ERRTRAQ_MYSQL_DATABASE: "errtraq",
      ERRTRAQ_MYSQL_SOCKET_DIR: "/cloudsql",
      ERRTRAQ_MYSQL_ADMIN_SECRET: variable("SQL_ADMIN"),
    });
    expect(selection.infra.capabilities.admin).toEqual({ primary: null });
    expect(
      selection.infra.bindings.find(
        (b) => b.name === "ERRTRAQ_MYSQL_ADMIN_SECRET",
      ),
    ).toMatchObject({ kind: "secret", capabilities: ["admin"] });
  });
  it("rejects a shared user, a secret, a bare IP and a malformed instance", () => {
    for (const bad of [
      { ...base, serviceAccountEmail: "a@p.iam.gserviceaccount.com" },
      { ...base, secret: variable("s") },
      { ...base, connection: { kind: "tcp", host: "10.0.0.5", serverCa: "x" } },
      { ...base, instanceConnectionName: "nope" },
      { ...base, region: "" },
    ])
      expect(() => mysql(bad as never)).toThrow();
  });
  it("validates against a stack once a provider of the module family exists", async () => {
    const { default: aws } = await import("../../../../stacks/aws-dynamodb.js");
    const store = mysql(base);
    const stack = (providers: object) =>
      ({
        ...Object.fromEntries(Object.entries(aws)),
        store,
        platform: {
          ...aws.platform,
          manifest: {
            ...aws.platform.manifest,
            provides: [
              ...aws.platform.manifest.provides,
              "ambient-credentials",
            ],
          },
        },
        providers,
      }) as never;
    expect(
      validateStack(stack(aws.providers ?? {})).map((i) => i.message),
    ).toContain("Missing provider requirement");
    expect(
      validateStack(
        stack({
          ...aws.providers,
          google: {
            source: "hashicorp/google",
            version: "~> 8.0",
            region: "europe-west1",
            project: "example-project",
          },
        }),
      ),
    ).toEqual([]);
  });
});

describe("secret mode role users", () => {
  const shared = variable("connection_secret");
  it("gives each role user its own binding, withholds the shared one, and delivers by role", () => {
    const selection = mysql({
      mode: "secret",
      secret: shared,
      roleUsers: {
        ingest: variable("INGEST_URL"),
        notifier: variable("N_URL"),
      },
    });
    expect(
      selection.infra.bindings.map((b) => [
        b.name,
        b.kind,
        b.dedicatedTo,
        b.withheldWhenDedicated,
      ]),
    ).toEqual([
      ["ERRTRAQ_MYSQL_SECRET", "secret", undefined, true],
      ["ERRTRAQ_MYSQL_SECRET_INGEST", "secret", "ingest", undefined],
      ["ERRTRAQ_MYSQL_SECRET_NOTIFIER", "secret", "notifier", undefined],
    ]);
    expect(selection.config).toEqual({ mode: "secret" });
    expect(selection.manifest.capabilities.authorizationScope).toContain(
      "ingest, notifier",
    );
  });
  it("is unchanged without roleUsers: one binding, never withheld", () => {
    for (const selection of [
      mysql(shared),
      mysql({ mode: "secret", secret: shared }),
      mysql({ mode: "secret", secret: shared, roleUsers: {} }),
    ])
      expect(selection.infra.bindings).toEqual([
        {
          name: "ERRTRAQ_MYSQL_SECRET",
          kind: "secret",
          purpose: "primary",
          value: shared,
        },
      ]);
  });
  it("refuses unknown roles, values that are not variables, and repeated secrets", () => {
    for (const roleUsers of [
      { issuer: variable("A") },
      { bootstrap: variable("A") },
      { ingest: "plain" },
      { ingest: undefined },
      { ingest: shared },
      { ingest: variable("A"), consumer: variable("A") },
      [],
      null,
    ])
      expect(() =>
        mysql({
          mode: "secret",
          secret: shared,
          roleUsers: roleUsers as never,
        }),
      ).toThrow("Invalid MySQL roleUsers");
  });
});
