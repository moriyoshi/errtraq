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
import { postgres } from "./postgres-stack.js";

it("constructs a bring-your-own Postgres using a local secret identifier", async () => {
  const stack = {
    ...Object.fromEntries(Object.entries(local)),
    variables: {
      connection_secret: {
        type: "string" as const,
        sensitive: false,
        default: "DATABASE_URL",
      },
    },
    store: postgres(variable("connection_secret")),
  };
  expect(validateStack(stack)).toEqual([]);
  const constructed = await constructStack(
    resolveStack(stack),
    ["ingest", "api", "consumer", "cron"],
    { DATABASE_URL: "postgresql://user:password@localhost/db" },
    async (module) =>
      module === "@moriyoshi/errtraq-store-sql/postgres"
        ? import("./postgres.js")
        : { create: () => ({}) },
  );
  expect(constructed.instances.get("store")).toHaveProperty("recordEvent");
  await constructed.close();
});

it("validates IAM configuration and requires AWS credentials from the platform", async () => {
  const { default: aws } = await import("../../../../stacks/aws-dynamodb.js");
  const iam = postgres({
    mode: "iam",
    host: "db.example.rds.amazonaws.com",
    port: 5432,
    database: "errtraq",
    user: "app",
    region: "us-east-1",
    resourceId: "db-ABC123",
  });
  const stack = { ...Object.fromEntries(Object.entries(aws)), store: iam };
  expect(validateStack(stack)).toEqual([]);
  expect(formatValidation(resolveStack(stack))).toContain(
    "IAM grants connection to one PostgreSQL user; PostgreSQL privileges enforce read, write and delete.",
  );
  // PostgreSQL roles are not per function: project-read is the same connect grant as read.
  expect(iam.infra.capabilities["project-read"]).toEqual(
    iam.infra.capabilities.read,
  );
  expect(
    postgres(variable("secret")).infra.capabilities["project-read"],
  ).toEqual({ primary: null });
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
  )) {
    expect(
      fn.envBindings
        .filter((item) => item.selection === "store")
        .map((item) => item.binding.name),
    ).toContain("ERRTRAQ_POSTGRES_HOST");
    expect(
      fn.secretBindings.filter((item) => item.selection === "store"),
    ).toHaveLength(0);
  }
  const withCaRef = {
    ...stack,
    variables: {
      ...aws.variables,
      ca_path: { type: "string", sensitive: false, default: "/bundle/rds.pem" },
    },
    store: postgres({
      mode: "iam",
      host: "db.example.rds.amazonaws.com",
      database: "errtraq",
      user: "app",
      region: "us-east-1",
      resourceId: "prx-ABC123",
      sslRootCert: variable("ca_path"),
    }),
  };
  expect(validateStack(withCaRef)).toEqual([]);
  expect(
    withCaRef.store.infra.bindings.find(
      (binding) => binding.name === "ERRTRAQ_POSTGRES_CA_PATH",
    )?.value,
  ).toEqual(variable("ca_path"));
  // Run 3: RDS Proxy certificates chain to the public Amazon roots, absent from the RDS bundle,
  // and the proxy refuses session timeouts as startup options.
  const binding = (store: ReturnType<typeof postgres>, name: string) =>
    store.infra.bindings.find((item) => item.name === name)?.value;
  const viaProxy = postgres({
    mode: "iam",
    host: "proxy.proxy-example.us-east-1.rds.amazonaws.com",
    database: "errtraq",
    user: "app",
    region: "us-east-1",
    resourceId: "prx-ABC123",
  });
  expect(binding(viaProxy, "ERRTRAQ_POSTGRES_CA_PATH")).toBe(
    "/etc/pki/tls/certs/ca-bundle.crt",
  );
  expect(binding(viaProxy, "ERRTRAQ_POSTGRES_VIA_PROXY")).toBe("true");
  expect(binding(iam, "ERRTRAQ_POSTGRES_CA_PATH")).toBe(
    "/var/runtime/ca-cert.pem",
  );
  expect(binding(iam, "ERRTRAQ_POSTGRES_VIA_PROXY")).toBeUndefined();
  const wrongPlatform = {
    ...Object.fromEntries(Object.entries(local)),
    store: iam,
  };
  expect(
    validateStack(wrongPlatform).some((issue) =>
      issue.message.includes("aws-credentials"),
    ),
  ).toBe(true);
  const mixed = {
    ...stack,
    store: {
      ...iam,
      config: { ...(iam.config as object), secret: variable("secret") },
    },
  };
  expect(validateStack(mixed).length).toBeGreaterThan(0);
  expect(() =>
    postgres({
      mode: "iam",
      host: "db.example",
      database: "db",
      user: "app",
      region: "us-east-1",
      resourceId: "db-ABC",
      secret: variable("s"),
    } as never),
  ).toThrow();
});

it("gives each role user its own binding, withholds the shared one, and validates roleUsers", () => {
  const selection = postgres({
    mode: "secret",
    secret: variable("SHARED_URL"),
    roleUsers: { ingest: variable("INGEST_URL"), notifier: variable("N_URL") },
  });
  expect(
    selection.infra.bindings.map((b) => [
      b.name,
      b.dedicatedTo,
      b.withheldWhenDedicated,
    ]),
  ).toEqual([
    ["ERRTRAQ_POSTGRES_SECRET", undefined, true],
    ["ERRTRAQ_POSTGRES_SECRET_INGEST", "ingest", undefined],
    ["ERRTRAQ_POSTGRES_SECRET_NOTIFIER", "notifier", undefined],
  ]);
  // Without roleUsers nothing changes: one binding, never withheld.
  expect(postgres(variable("SHARED_URL")).infra.bindings).toEqual([
    {
      name: "ERRTRAQ_POSTGRES_SECRET",
      kind: "secret",
      purpose: "primary",
      value: variable("SHARED_URL"),
    },
  ]);
  for (const roleUsers of [
    { issuer: variable("A") },
    { ingest: "plain" },
    { ingest: variable("SHARED_URL") },
    { ingest: variable("A"), consumer: variable("A") },
    [],
  ])
    expect(() =>
      postgres({
        mode: "secret",
        secret: variable("SHARED_URL"),
        roleUsers: roleUsers as never,
      }),
    ).toThrow("Invalid Postgres roleUsers");
});

describe("RDS IAM role users", () => {
  const base = {
    mode: "iam" as const,
    host: "db.example.rds.amazonaws.com",
    database: "errtraq",
    user: "app_owner",
    region: "us-east-1",
    resourceId: "db-ABC123",
  };
  const selection = postgres({
    ...base,
    roleUsers: { ingest: "errtraq_ingest", api: "errtraq_api" },
  });
  it("delivers one user name per role, withholds the owner from a function with its own, and points each role at its own policy", () => {
    const users = selection.infra.bindings.filter((b) =>
      b.name.startsWith("ERRTRAQ_POSTGRES_USER"),
    );
    expect(
      users.map((b) => [
        b.name,
        b.value,
        b.dedicatedTo,
        b.withheldWhenDedicated,
      ]),
    ).toEqual([
      ["ERRTRAQ_POSTGRES_USER", "app_owner", undefined, true],
      ["ERRTRAQ_POSTGRES_USER_INGEST", "errtraq_ingest", "ingest", undefined],
      ["ERRTRAQ_POSTGRES_USER_API", "errtraq_api", "api", undefined],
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
    // The role users never reach the runtime configuration: they travel as bindings.
    expect(JSON.stringify(selection.config)).not.toContain("errtraq_ingest");
  });
  it("is unchanged without roleUsers: one shared user, never withheld, no role policy", () => {
    const plain = postgres(base);
    const user = plain.infra.bindings.find(
      (b) => b.name === "ERRTRAQ_POSTGRES_USER",
    );
    expect(user).toEqual({
      name: "ERRTRAQ_POSTGRES_USER",
      kind: "env",
      purpose: "primary",
      value: "app_owner",
    });
    expect(plain.infra.rolePolicies).toEqual({});
    expect(
      plain.infra.inputs(plain.config as never, {
        functions: [],
        triggers: [],
      }),
    ).toMatchObject({ role_users: {} });
  });
  it("rejects names that are not distinct, not safe, or for an unknown role", () => {
    for (const roleUsers of [
      { ingest: "app_owner" },
      { ingest: "same", api: "same" },
      { ingest: "*" },
      { ingest: 'a"b' },
      { issuer: "errtraq_issuer" },
    ])
      expect(() => postgres({ ...base, roleUsers } as never)).toThrow();
  });
});
