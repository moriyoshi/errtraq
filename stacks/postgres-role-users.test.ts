import {
  type DeploymentFunction,
  deriveDeployment,
  isVariableRef,
  type ResolvedStack,
  type SecretReadRequirement,
} from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import awsIam from "./aws-postgres-iam-roles.js";
import awsSecret from "./aws-postgres-roles.js";

// Per-role database users on the function platforms (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`): each
// function's environment, secret reads and IAM policies carry only its own credential.

const SHARED = "ERRTRAQ_POSTGRES_SECRET";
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
    // The environment names exactly one store secret: this function's own.
    expect(storeSecretNames(fn), fn.id).toEqual([binding]);
    const own = fn.secretBindings.find((item) => item.binding.name === binding);
    expect(variableName(own?.binding.value), fn.id).toBe(roleVariables[role]);
    // And so does its secret-read grant: no other role's credential, not the owner's.
    expect(
      storeReads(fn).map((item) => variableName(item.identifier)),
      fn.id,
    ).toEqual([roleVariables[role]]);
    expect(
      storeReads(fn).map((item) => item.bindingName),
      fn.id,
    ).toEqual([binding]);
  }
  // The bootstrap function holds the owner's and every role credential.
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
  // Nobody else may read the owner's credential.
  for (const fn of view.functions)
    if (fn !== boot)
      expect(
        storeReads(fn).some((item) => item.bindingName === SHARED),
        fn.id,
      ).toBe(false);
}

describe("AWS Lambda: roleUsers in secret mode", () => {
  const roleVariables = {
    ingest: "POSTGRES_INGEST_SECRET_ARN",
    api: "POSTGRES_API_SECRET_ARN",
    consumer: "POSTGRES_CONSUMER_SECRET_ARN",
    cron: "POSTGRES_CRON_SECRET_ARN",
  };

  it("gives every function its own secret in its environment and its secret reads, and the owner's to bootstrap alone", () => {
    assertOwnCredentialOnly(
      deriveDeployment(awsSecret),
      roleVariables,
      "POSTGRES_OWNER_SECRET_ARN",
    );
  });
  it("renders each function's secret reads into the module input as its own ARN only", () => {
    const view = deriveDeployment(awsSecret);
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
      const secrets = Object.keys(functions[id]?.secrets ?? {}).filter((name) =>
        name.startsWith(SHARED),
      );
      expect(secrets, id).toEqual([`${SHARED}_${role}`]);
      const reads = (functions[id]?.secret_reads ?? []).map(variableName);
      expect(
        reads.filter((name) => name?.startsWith("POSTGRES_")),
        id,
      ).toEqual([`POSTGRES_${role}_SECRET_ARN`]);
    }
    const boot = Object.keys(functions.bootstrap?.secrets ?? {}).filter(
      (name) => name.startsWith(SHARED),
    );
    expect(boot).toHaveLength(5);
  });
  it("stays inside Lambda's 4 KB environment limit with a role secret per function", () => {
    // Building the module input runs the budget check for every function.
    const view = deriveDeployment(awsSecret);
    expect(() =>
      awsSecret.platform.infra.inputs(awsSecret.platform.config, view),
    ).not.toThrow();
    const functions = awsSecret.platform.infra.inputs(
      awsSecret.platform.config,
      view,
    ).functions as Record<
      string,
      {
        environment: Record<string, string>;
        secrets: Record<string, unknown>;
      }
    >;
    const size = (id: string) => {
      const fn = functions[id];
      const encoder = new TextEncoder();
      return [
        ...Object.entries(fn?.environment ?? {}),
        ...Object.entries(fn?.secrets ?? {}),
      ].reduce(
        (sum, [name, value]) =>
          sum +
          encoder.encode(name).length +
          (typeof value === "string" ? encoder.encode(value).length : 256),
        0,
      );
    };
    // The role secret replaces the shared one (a few bytes longer); the bootstrap function
    // carries five (the owner's and four), the one function that does.
    for (const id of ["ingest", "api", "consumer", "cron"])
      expect(size(id), id).toBeLessThan(2048);
    expect(size("bootstrap")).toBeLessThan(4096);
  });
});

describe("AWS Lambda: roleUsers in IAM mode (RDS)", () => {
  const view = deriveDeployment(awsIam);
  const policyOutputs = (fn: DeploymentFunction) =>
    fn.policies
      .filter((grant) => grant.selection === "store" && grant.policyOutput)
      .map((grant) => grant.policyOutput?.path?.join("/"));
  it("gives each single-role function the policy of its own database user, the bootstrap function the owner's", () => {
    for (const fn of view.functions) {
      const paths = policyOutputs(fn);
      expect(paths.length, fn.id).toBeGreaterThan(0);
      if (fn.roles.includes("bootstrap"))
        expect(
          paths.every((path) =>
            /^(read|write|delete)\/primary$/.test(path ?? ""),
          ),
          fn.id,
        ).toBe(true);
      else
        expect(new Set(paths), fn.id).toEqual(
          new Set([`role-${fn.roles[0]}/primary`]),
        );
    }
  });
  it("delivers each function its own database user name and never another's", () => {
    const userBindings = (fn: DeploymentFunction) =>
      fn.envBindings
        .filter((item) => item.selection === "store")
        .map((item) => item.binding.name)
        .filter((name) => name.startsWith("ERRTRAQ_POSTGRES_USER"))
        .sort();
    for (const fn of view.functions) {
      if (fn.roles.includes("bootstrap")) {
        expect(userBindings(fn)).toEqual([
          "ERRTRAQ_POSTGRES_USER",
          "ERRTRAQ_POSTGRES_USER_API",
          "ERRTRAQ_POSTGRES_USER_CONSUMER",
          "ERRTRAQ_POSTGRES_USER_CRON",
          "ERRTRAQ_POSTGRES_USER_INGEST",
        ]);
        continue;
      }
      expect(userBindings(fn), fn.id).toEqual([
        `ERRTRAQ_POSTGRES_USER_${String(fn.roles[0]).toUpperCase()}`,
      ]);
    }
  });
  it("hands the administrator secret to the bootstrap function alone", () => {
    for (const fn of view.functions) {
      const holds = fn.secretBindings.some(
        (item) => item.binding.name === "ERRTRAQ_POSTGRES_ADMIN_SECRET",
      );
      expect(holds, fn.id).toBe(fn.roles.includes("bootstrap"));
    }
  });
  it("passes the role users to the RDS module, one policy each, and stays under 4 KB", () => {
    const inputs = awsIam.store.infra.inputs(awsIam.store.config, view);
    expect(inputs.role_users).toEqual({
      ingest: "errtraq_ingest",
      api: "errtraq_api",
      consumer: "errtraq_consumer",
      cron: "errtraq_cron",
    });
    expect(inputs.database_user).toBe("app_owner");
    expect(() =>
      awsIam.platform.infra.inputs(awsIam.platform.config, view),
    ).not.toThrow();
  });
});

describe("Cloud Run: roleUsers in secret mode", () => {
  async function load() {
    for (const [key, value] of Object.entries(gcpEnv)) vi.stubEnv(key, value);
    vi.resetModules();
    const core = await import("@moriyoshi/errtraq-core");
    const stack = (await import("./gcp-postgres-roles.js"))
      .default as ResolvedStack;
    return { stack, view: core.deriveDeployment(stack) };
  }
  it("gives every service its own secret in its environment and its Secret Manager access, and the owner's to bootstrap alone", async () => {
    const { view } = await load();
    assertOwnCredentialOnly(
      view,
      {
        ingest: "POSTGRES_INGEST_SECRET",
        api: "POSTGRES_API_SECRET",
        consumer: "POSTGRES_CONSUMER_SECRET",
        cron: "POSTGRES_CRON_SECRET",
      },
      "POSTGRES_OWNER_SECRET",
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
          .filter((name) => name?.startsWith("POSTGRES_")),
        id,
      ).toEqual([`POSTGRES_${role}_SECRET`]);
    }
  });
});
