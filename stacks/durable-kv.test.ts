import {
  deriveAccess,
  deriveDeployment,
  type ResolvedStack,
  resolveStack,
  type StackConfig,
  stackWarnings,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { memorydbKv } from "@moriyoshi/errtraq-kv-redis/memorydb/stack";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import single from "./aws-elasticache.js";
import durable from "./aws-elasticache-durable.js";

/** Stack warnings other than the release-role one (every Lambda stack here lacks that role). */
const otherWarnings = (stack: Parameters<typeof stackWarnings>[0]) =>
  stackWarnings(stack).filter(
    (issue) => issue.path !== "platform.config.roles",
  );

const copy = (stack: object) =>
  Object.fromEntries(Object.entries(stack)) as StackConfig;
const messages = (stack: StackConfig) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const warnings = (stack: StackConfig) =>
  otherWarnings(stack).map((issue) => `${issue.path}: ${issue.message}`);
const without = (stack: object, ...keys: string[]) => {
  const result = copy(stack) as unknown as Record<string, unknown>;
  for (const key of keys) delete result[key];
  return result as unknown as StackConfig;
};
function root(stack: ResolvedStack) {
  const view = deriveDeployment(stack);
  const result = generate(stack, {
    outputDirectory: "infra/generated/example",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: Object.fromEntries(
      view.functions.map((fn) => [fn.id, `build/${fn.id}.mjs`]),
    ),
  });
  if (result.kind !== "terraform") throw new Error("expected terraform");
  return {
    view,
    json: JSON.parse(result.files["main.tf.json"] ?? "{}") as {
      module: Record<string, Record<string, unknown>>;
    },
  };
}
type FunctionJson = {
  roles: string[];
  vpc?: boolean;
  environment: Record<string, string>;
  policies: string[];
};
const functionsOf = (json: ReturnType<typeof root>["json"]) =>
  Object.entries(
    json.module.platform?.functions as Record<string, FunctionJson>,
  );

describe("the durable KV group on AWS (ElastiCache plus DynamoDB)", () => {
  it("validates and does not warn: the durable backend persists", () => {
    expect(messages(durable)).toEqual([]);
    expect(warnings(durable)).toEqual([]);
    expect(durable.kv.manifest.capabilities.kvPersistence).toBe("volatile");
    expect(durable.durableKv?.manifest.capabilities.kvPersistence).toBe(
      "persistent",
    );
  });
  it("generates a module of its own for each group", () => {
    const { json } = root(durable);
    expect(Object.keys(json.module).sort()).toEqual(
      expect.arrayContaining(["durable_kv", "kv"]),
    );
    expect(json.module.durable_kv).toMatchObject({
      source: "../../modules/aws/dynamodb",
      purpose: "kv",
    });
    expect(String(json.module.kv?.source)).toMatch(/elasticache$/);
  });
  it("grants the durable rows on durableKv and the rest on kv", () => {
    const grants = deriveAccess(durable).grants;
    const bySelection = (selection: string) =>
      new Set(
        grants
          .filter((grant) => grant.selection === selection)
          .map((grant) => grant.functionId),
      );
    // Erasure is durable; ingest and the rate rejection windows stay volatile. (This stack has
    // no archive and no bootstrap function.)
    expect(bySelection("durableKv")).toEqual(
      new Set(["api", "consumer", "record", "cron"]),
    );
    expect(bySelection("kv")).toEqual(new Set(["ingest", "consumer", "api"]));
    const durableGrantsOfApi = grants.filter(
      (grant) => grant.selection === "durableKv" && grant.functionId === "api",
    );
    expect(durableGrantsOfApi.map((grant) => grant.capability).sort()).toEqual([
      "read",
      "write",
    ]);
  });
  it("keeps the KV-free functions out of the VPC and names both policies where used", () => {
    const { json } = root(durable);
    for (const [id, fn] of functionsOf(json)) {
      const kvPolicies = fn.policies.filter((p) =>
        /module\.kv\.policies/.test(p),
      );
      const durablePolicies = fn.policies.filter((p) =>
        /module\.durable_kv\.policies/.test(p),
      );
      // A function without a volatile-KV policy does not join the VPC (vpcAttach required).
      if (kvPolicies.length === 0) expect(fn.vpc, id).toBe(false);
      else expect(fn.vpc, id).not.toBe(false);
      if (fn.roles.includes("archive") || fn.roles.includes("cron"))
        expect(durablePolicies.length, id).toBeGreaterThan(0);
    }
  });
  it("delivers each group's own binding", () => {
    const { json } = root(durable);
    const envs = functionsOf(json).map(([, fn]) => fn.environment);
    expect(envs.some((env) => "ERRTRAQ_KV_REDIS_HOST" in env)).toBe(true);
    expect(envs.some((env) => "ERRTRAQ_KV_TABLE" in env)).toBe(true);
    const both = envs.filter(
      (env) => "ERRTRAQ_KV_REDIS_HOST" in env && "ERRTRAQ_KV_TABLE" in env,
    );
    expect(both.length).toBeGreaterThan(0);
  });
  it("matches the generated modules and function wiring", () => {
    const { json } = root(durable);
    expect({
      kv: json.module.kv,
      durable_kv: json.module.durable_kv,
      functions: Object.fromEntries(
        functionsOf(json).map(([id, fn]) => [
          id,
          {
            roles: fn.roles,
            vpc: fn.vpc ?? null,
            kvEnv: Object.keys(fn.environment)
              .filter((name) => name.startsWith("ERRTRAQ_KV_"))
              .sort(),
            policies: fn.policies.filter((p) =>
              /module\.(durable_)?kv\./.test(p),
            ),
          },
        ]),
      ),
    }).toMatchSnapshot();
  });
  it("serves the durable group from the store when durableKv is absent", () => {
    const base = copy(single);
    expect(messages(base)).toEqual([]);
    const { json } = root(single);
    expect(json.module.durable_kv).toBeUndefined();
    expect(
      deriveAccess(single).grants.some((g) => g.selection === "durableKv"),
    ).toBe(false);
    // The explicit example without its durableKv: every durable grant moves to the store.
    const explicit = deriveAccess(durable).grants.filter(
      (grant) => grant.selection === "durableKv",
    );
    expect(explicit.length).toBeGreaterThan(0);
    const fallback = resolveStack(without(durable, "durableKv"));
    expect(messages(fallback)).toEqual([]);
    const grants = deriveAccess(fallback).grants;
    expect(grants.some((grant) => grant.selection === "durableKv")).toBe(false);
    for (const grant of explicit) {
      const capability =
        grant.capability === "delete" ? "kv-delete" : grant.capability;
      expect(
        grants.some(
          (item) =>
            item.selection === "store" &&
            item.functionId === grant.functionId &&
            item.capability === capability,
        ),
        `${grant.functionId} ${grant.capability}`,
      ).toBe(true);
    }
    // Only the volatile rows are left on kv: the cron role (the erasure worker's host) has none.
    expect(
      grants.some(
        (grant) => grant.selection === "kv" && grant.functionId === "cron",
      ),
    ).toBe(false);
    expect(Object.keys(root(fallback).json.module)).not.toContain("durable_kv");
  });
});

describe("persistence warnings", () => {
  const withErasure = {
    ...copy(durable),
    durableKv: undefined,
  } as unknown as StackConfig;
  const fallback = (stack: StackConfig) =>
    resolveStack(without(stack, "durableKv"));
  it("does not warn for a volatile kv: without durableKv the store serves the durable group", () => {
    const stack = fallback(withErasure);
    expect(validateStack(stack)).toEqual([]);
    expect(stack.kv.manifest.capabilities.kvPersistence).toBe("volatile");
    expect(warnings(stack)).toEqual([]);
  });
  it("does not warn for a volatile kv when erasure is off either", () => {
    expect(warnings(without(durable, "durableKv", "subjectIndex"))).toEqual([]);
  });
  it("warns for an explicit volatile durableKv even without erasure", () => {
    const stack = {
      ...without(durable, "subjectIndex"),
      durableKv: memoryKv(),
    } as StackConfig;
    const found = warnings(stack);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^durableKv: /);
    expect(found[0]).toMatch(/kv-memory does not persist/);
  });
  it("words an undeclared persistence (a plain Redis) differently", () => {
    const plain = redisKv({
      transport: "rest",
      endpoint: "https://example.upstash.io",
      secret: variable("redis_token"),
    });
    expect(plain.manifest.capabilities.kvPersistence).toBe("unknown");
  });
  it("does not warn when the durable backend persists, whatever kv is", () => {
    const stack = { ...copy(durable), kv: memoryKv() } as StackConfig;
    expect(warnings(stack)).toEqual([]);
  });
  it("treats MemoryDB as persistent", () => {
    const stack = { ...copy(durable), kv: durable.kv } as StackConfig;
    expect(
      memorydbKv({
        region: "us-east-1",
        vpc: { created: {} },
      }).manifest.capabilities.kvPersistence,
    ).toBe("persistent");
    expect(warnings(stack)).toEqual([]);
  });
});

describe("slot validation", () => {
  it("rejects a durableKv that is not a KV adapter", () => {
    const stack = { ...copy(durable), durableKv: durable.store } as StackConfig;
    expect(messages(stack).join("\n")).toMatch(
      /durableKv: Expected kv adapter/,
    );
  });
  it("rejects two DynamoDB KVs for the same reason", () => {
    const stack = {
      ...copy(durable),
      kv: dynamoKv(),
      durableKv: dynamoKv(),
    } as StackConfig;
    expect(messages(stack).join("\n")).toMatch(/ERRTRAQ_KV_TABLE/);
  });
});

describe("the GCP example (Memorystore plus Firestore)", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("validates without warnings and splits the modules", async () => {
    vi.stubEnv("ERRTRAQ_GCP_PROJECT", "example-project");
    vi.stubEnv("ERRTRAQ_GCP_REGION", "europe-west1");
    vi.stubEnv("ERRTRAQ_GCP_NETWORK", "errtraq-vpc");
    vi.stubEnv("ERRTRAQ_GCP_SUBNETWORK", "errtraq-run");
    vi.resetModules();
    const core = await import("@moriyoshi/errtraq-core");
    const stack = (await import("./gcp-memorystore-durable.js"))
      .default as ResolvedStack;
    expect(
      core.validateStack(stack).map((i) => `${i.path}: ${i.message}`),
    ).toEqual([]);
    expect(otherWarnings(stack)).toEqual([]);
    const { generate: generateFresh } = await import(
      "../packages/infra-gen/src/index.js"
    );
    const result = generateFresh(stack, {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: {},
    });
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const json = JSON.parse(result.files["main.tf.json"] ?? "{}") as {
      module: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(json.module)).toEqual(
      expect.arrayContaining(["kv", "durable_kv"]),
    );
    expect(json.module.durable_kv?.source).toMatch(/google\/firestore$/);
  });
  it("fills both slots with Memorystore when the durable one persists", async () => {
    vi.stubEnv("ERRTRAQ_GCP_PROJECT", "example-project");
    vi.stubEnv("ERRTRAQ_GCP_REGION", "europe-west1");
    vi.stubEnv("ERRTRAQ_GCP_NETWORK", "errtraq-vpc");
    vi.stubEnv("ERRTRAQ_GCP_SUBNETWORK", "errtraq-run");
    vi.resetModules();
    const core = await import("@moriyoshi/errtraq-core");
    const { memorystoreKv } = await import(
      "@moriyoshi/errtraq-kv-redis/memorystore/stack"
    );
    const base = (await import("./gcp-memorystore-durable.js"))
      .default as ResolvedStack;
    const memorystore = (options: object) =>
      memorystoreKv({
        project: "example-project",
        region: "europe-west1",
        network: "errtraq-vpc",
        subnetwork: "errtraq-run",
        ...options,
      } as never);
    const stack = {
      ...Object.fromEntries(Object.entries(base)),
      // The policy exists once per network, so the second instance does not create it again.
      durableKv: memorystore({
        name: "gcp-mstore-durable-d",
        createConnectionPolicy: false,
        persistence: { mode: "aof", appendFsync: "EVERY_SEC" },
      }),
    } as StackConfig;
    expect(
      core.validateStack(stack).map((i) => `${i.path}: ${i.message}`),
    ).toEqual([]);
    expect(otherWarnings(stack)).toEqual([]);
    // Without persistence the same selection is a volatile durable KV, which warns.
    const volatile = {
      ...stack,
      durableKv: memorystore({
        name: "gcp-mstore-durable-d",
        createConnectionPolicy: false,
      }),
    } as StackConfig;
    expect(otherWarnings(volatile).map((i) => i.path)).toEqual(["durableKv"]);
    const { generate: generateFresh } = await import(
      "../packages/infra-gen/src/index.js"
    );
    const result = generateFresh(core.resolveStack(stack), {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: {},
    });
    if (result.kind !== "terraform") throw new Error("expected terraform");
    const text = result.files["main.tf.json"] ?? "";
    const json = JSON.parse(text) as {
      module: Record<string, Record<string, unknown>>;
    };
    expect(json.module.durable_kv).toMatchObject({
      source: expect.stringMatching(/google\/memorystore$/),
      persistence_mode: "AOF",
      aof_append_fsync: "EVERY_SEC",
    });
    expect(json.module.kv).not.toHaveProperty("persistence_mode");
    expect(text).toContain("ERRTRAQ_DURABLE_KV_REDIS_HOST");
    expect(text).toContain("ERRTRAQ_KV_REDIS_HOST");
    expect(text).toContain("$" + "{module.durable_kv.endpoint_address}");
  });
});
