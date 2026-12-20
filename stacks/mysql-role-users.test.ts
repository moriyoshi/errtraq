import {
  type DeploymentFunction,
  deriveDeployment,
  isVariableRef,
  type ResolvedStack,
  type SecretReadRequirement,
} from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import awsSecret from "./aws-mysql-roles.js";

// Per-role database users on the function platforms, MySQL `secret` mode
// (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`): each function's environment and secret reads carry only
// its own credential, and the owner's reaches the bootstrap function alone.

const SHARED = "ERRTRAQ_MYSQL_SECRET";
const gcpEnv = {
  ERRTRAQ_GCP_PROJECT: "example-project",
  ERRTRAQ_GCP_REGION: "europe-west1",
  ERRTRAQ_GCP_SQL_INSTANCE: "example-sql",
  ERRTRAQ_GCP_OPERATOR_MEMBER: "user:operator@example.com",
};
afterEach(() => vi.unstubAllEnvs());

const storeSecretNames = (fn: DeploymentFunction) =>
  fn.secretBindings
    .filter((item) => item.selection === "store")
    .map((item) => item.binding.name)
    .sort();
const storeReads = (fn: DeploymentFunction): SecretReadRequirement[] =>
  fn.secretReads.filter((item) => item.selection === "store");
const variableName = (value: unknown) =>
  isVariableRef(value) ? value.name : undefined;
const bootstrapOf = (view: ReturnType<typeof deriveDeployment>) => {
  const fn = view.functions.find((item) => item.roles.includes("bootstrap"));
  if (!fn) throw new Error("no bootstrap function");
  return fn;
};

function assertOwnCredentialOnly(
  view: ReturnType<typeof deriveDeployment>,
  roleVariables: Record<string, string>,
  ownerVariable: string,
) {
  expect(view.functions.map((fn) => fn.id).sort()).toEqual([
    "api",
    "bootstrap",
    "consumer",
    "cron",
    "ingest",
  ]);
  for (const fn of view.functions) {
    if (fn.roles.includes("bootstrap")) continue;
    const role = String(fn.roles[0]);
    expect(fn.roles, fn.id).toHaveLength(1);
    const binding = `${SHARED}_${role.toUpperCase()}`;
    expect(storeSecretNames(fn), fn.id).toEqual([binding]);
    const own = fn.secretBindings.find((item) => item.binding.name === binding);
    expect(variableName(own?.binding.value), fn.id).toBe(roleVariables[role]);
    expect(
      storeReads(fn).map((item) => variableName(item.identifier)),
      fn.id,
    ).toEqual([roleVariables[role]]);
    expect(
      storeReads(fn).map((item) => item.bindingName),
      fn.id,
    ).toEqual([binding]);
  }
  const boot = bootstrapOf(view);
  expect(storeSecretNames(boot)).toEqual(
    [
      SHARED,
      ...Object.keys(roleVariables).map(
        (role) => `${SHARED}_${role.toUpperCase()}`,
      ),
    ].sort(),
  );
  expect(
    storeReads(boot)
      .map((item) => variableName(item.identifier))
      .sort(),
  ).toEqual([ownerVariable, ...Object.values(roleVariables)].sort());
  for (const fn of view.functions)
    if (fn !== boot)
      expect(
        storeReads(fn).some((item) => item.bindingName === SHARED),
        fn.id,
      ).toBe(false);
}

describe("AWS Lambda: MySQL roleUsers in secret mode", () => {
  const roleVariables = {
    ingest: "MYSQL_INGEST_SECRET_ARN",
    api: "MYSQL_API_SECRET_ARN",
    consumer: "MYSQL_CONSUMER_SECRET_ARN",
    cron: "MYSQL_CRON_SECRET_ARN",
  };
  it("gives every function its own secret in its environment and its secret reads, and the owner's to bootstrap alone", () => {
    assertOwnCredentialOnly(
      deriveDeployment(awsSecret),
      roleVariables,
      "MYSQL_OWNER_SECRET_ARN",
    );
  });
  it("renders each function's secret reads into the module input as its own ARN only, within the 4 KB budget", () => {
    const view = deriveDeployment(awsSecret);
    // Building the module input runs the environment budget check for every function.
    const inputs = awsSecret.platform.infra.inputs(
      awsSecret.platform.config,
      view,
    );
    const functions = inputs.functions as Record<
      string,
      { secrets: Record<string, unknown>; secret_reads: unknown[] }
    >;
    for (const id of ["ingest", "api", "consumer", "cron"]) {
      const role = id.toUpperCase();
      expect(
        Object.keys(functions[id]?.secrets ?? {}).filter((name) =>
          name.startsWith(SHARED),
        ),
        id,
      ).toEqual([`${SHARED}_${role}`]);
      expect(
        (functions[id]?.secret_reads ?? [])
          .map(variableName)
          .filter((name) => name?.startsWith("MYSQL_")),
        id,
      ).toEqual([`MYSQL_${role}_SECRET_ARN`]);
    }
    expect(
      Object.keys(functions.bootstrap?.secrets ?? {}).filter((name) =>
        name.startsWith(SHARED),
      ),
    ).toHaveLength(5);
  });
});

describe("Cloud Run: MySQL roleUsers in secret mode", () => {
  async function load() {
    for (const [key, value] of Object.entries(gcpEnv)) vi.stubEnv(key, value);
    vi.resetModules();
    const core = await import("@moriyoshi/errtraq-core");
    const stack = (await import("./gcp-mysql-roles.js"))
      .default as ResolvedStack;
    return { stack, view: core.deriveDeployment(stack) };
  }
  it("gives every service its own secret in its environment and its Secret Manager access, and the owner's to bootstrap alone", async () => {
    const { view } = await load();
    assertOwnCredentialOnly(
      view,
      {
        ingest: "MYSQL_INGEST_SECRET",
        api: "MYSQL_API_SECRET",
        consumer: "MYSQL_CONSUMER_SECRET",
        cron: "MYSQL_CRON_SECRET",
      },
      "MYSQL_OWNER_SECRET",
    );
  });
  it("renders the secret reads the module binds per service: its own secret only", async () => {
    const { stack, view } = await load();
    const inputs = stack.platform.infra.inputs(stack.platform.config, view);
    const functions = inputs.functions as Record<
      string,
      { secrets: Record<string, unknown>; secret_reads: unknown[] }
    >;
    for (const id of ["ingest", "api", "consumer", "cron"]) {
      const role = id.toUpperCase();
      expect(
        Object.keys(functions[id]?.secrets ?? {}).filter((name) =>
          name.startsWith(SHARED),
        ),
        id,
      ).toEqual([`${SHARED}_${role}`]);
      expect(
        (functions[id]?.secret_reads ?? [])
          .map(variableName)
          .filter((name) => name?.startsWith("MYSQL_")),
        id,
      ).toEqual([`MYSQL_${role}_SECRET`]);
    }
  });
});
