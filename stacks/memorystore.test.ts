import type { ResolvedStack, StackConfig } from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const CA = `-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUexample\n-----END CERTIFICATE-----`;
const env = {
  ERRTRAQ_GCP_PROJECT: "example-project",
  ERRTRAQ_GCP_REGION: "europe-west1",
  ERRTRAQ_GCP_NETWORK: "errtraq-vpc",
  ERRTRAQ_GCP_SUBNETWORK: "errtraq-run",
  ERRTRAQ_GCP_MEMORYSTORE_INSTANCE: "existing-kv",
  ERRTRAQ_GCP_MEMORYSTORE_HOST: "10.0.0.5",
  ERRTRAQ_GCP_MEMORYSTORE_CA_PEM: CA,
};
afterEach(() => vi.unstubAllEnvs());

/** A fresh module graph, so the stack files read the environment this test set. */
async function fresh() {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.resetModules();
  const core = await import("@moriyoshi/errtraq-core");
  const { generate } = await import("../packages/infra-gen/src/index.js");
  const { memorystoreKv } = await import(
    "@moriyoshi/errtraq-kv-redis/memorystore/stack"
  );
  const created = (await import("./gcp-memorystore.js"))
    .default as ResolvedStack;
  const existing = (await import("./gcp-memorystore-existing.js"))
    .default as ResolvedStack;
  const createdNetwork = (await import("./gcp-memorystore-created-network.js"))
    .default as ResolvedStack;
  const { cloudRun } = await import(
    "@moriyoshi/errtraq-platform-cloud-run/stack"
  );
  const cloudflare = (await import("./cloudflare.js")).default as ResolvedStack;
  const awsLambda = (await import("./aws-elasticache.js"))
    .default as ResolvedStack;
  const standalone = (await import("./local.js")).default as ResolvedStack;
  const copy = (stack: object) =>
    Object.fromEntries(Object.entries(stack)) as StackConfig;
  const messages = (stack: StackConfig) =>
    core.validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
  function root(stack: ResolvedStack) {
    const view = core.deriveDeployment(stack);
    const result = generate(stack, {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: {},
    });
    if (result.kind !== "terraform") throw new Error("expected terraform");
    return {
      view,
      text: result.files["main.tf.json"] ?? "",
      json: JSON.parse(result.files["main.tf.json"] ?? "{}") as {
        module: Record<string, Record<string, unknown>>;
      },
    };
  }
  return {
    core,
    memorystoreKv,
    created,
    existing,
    createdNetwork,
    cloudRun,
    cloudflare,
    awsLambda,
    standalone,
    copy,
    messages,
    root,
  };
}
type FunctionJson = {
  vpc?: boolean;
  environment: Record<string, string>;
  policies: string[];
  secrets: Record<string, unknown>;
  secret_reads: unknown[];
};
const functionsOf = (json: {
  module: Record<string, Record<string, unknown>>;
}) =>
  Object.values(
    json.module.platform?.functions as Record<string, FunctionJson>,
  );
const policyOf = (reference: string) => /module\.kv\.policies/.test(reference);

describe("Memorystore KV example stacks", () => {
  it("validates the created instance and the existing endpoint on Cloud Run", async () => {
    const { created, existing, messages } = await fresh();
    expect(messages(created)).toEqual([]);
    expect(messages(existing)).toEqual([]);
    expect(created.kv.manifest.runtimes).toEqual(["node"]);
    expect(created.kv.manifest.requires).toEqual([
      "ambient-credentials",
      "vpc",
    ]);
    expect(created.kv.manifest.adapterAuthorization).toBeUndefined();
    expect(created.kv.manifest.capabilities.authorizationScope).toMatch(
      /only gate/,
    );
    expect(created.kv.runtimeModule).toBe("@moriyoshi/errtraq-kv-redis/tcp");
  });
  it("rejects Workers, Lambda and standalone, which have no GCP credentials or no route to the instance", async () => {
    const { created, copy, messages, cloudflare, awsLambda, standalone } =
      await fresh();
    for (const [name, base] of [
      ["workers", cloudflare],
      ["lambda", awsLambda],
      ["standalone", standalone],
    ] as const) {
      const issues = messages({ ...copy(base), kv: created.kv }).join("\n");
      expect(issues, name).toMatch(/ambient-credentials/);
    }
    // The Workers rejection names the runtime too: no TCP into a VPC.
    expect(
      messages({ ...copy(cloudflare), kv: created.kv }).join("\n"),
    ).toMatch(/runtime/i);
  });
  it("creates the instance on the operator's network and generates the Terraform module", async () => {
    const { created, root } = await fresh();
    const { json, text } = root(created);
    expect(json.module.kv).toEqual({
      source: "../../modules/google/memorystore",
      name: "gcp-memorystore",
      labels: { app: "errtraq" },
      project: "example-project",
      region: "europe-west1",
      network: "errtraq-vpc",
      subnetwork: "errtraq-run",
      create_connection_policy: true,
      shard_count: 1,
      replica_count: 0,
      node_type: "SHARED_CORE_NANO",
    });
    // Cloud Run reaches the instance through Direct VPC egress on the same network.
    expect(json.module.platform).toMatchObject({
      vpc_network: "errtraq-vpc",
      vpc_subnetwork: "errtraq-run",
    });
    expect(text).not.toContain("redis://");
    expect(text).not.toMatch(/password/i);
  });
  it("gives every service holding the KV the endpoint and CA bindings and the connection grant", async () => {
    const { created, root } = await fresh();
    const { json, view } = root(created);
    const holders = functionsOf(json).filter(
      (fn) => fn.environment.ERRTRAQ_KV_REDIS_HOST,
    );
    expect(holders.length).toBeGreaterThan(0);
    for (const fn of holders) {
      expect(fn.environment).toMatchObject({
        ERRTRAQ_KV_REDIS_HOST: "$" + "{module.kv.endpoint_address}",
        ERRTRAQ_KV_REDIS_PORT: "$" + "{module.kv.port}",
        ERRTRAQ_KV_REDIS_CA: "$" + "{module.kv.ca_pem}",
      });
      expect(fn.policies.some(policyOf)).toBe(true);
      expect(fn.secrets).toEqual({});
      expect(fn.secret_reads).toEqual([]);
    }
    for (const fn of functionsOf(json).filter(
      (item) => !item.environment.ERRTRAQ_KV_REDIS_HOST,
    ))
      expect(fn.policies.some(policyOf)).toBe(false);
    const grants = view.functions.flatMap((fn) =>
      fn.policies.filter((grant) => grant.selection === "kv"),
    );
    expect(grants.length).toBeGreaterThan(0);
    for (const grant of grants)
      expect(grant.policyOutput?.path?.[1]).toBe("primary");
  });
  it("matches the generated Terraform of the created instance", async () => {
    const { created, root } = await fresh();
    const { json } = root(created);
    const ingest = functionsOf(json).find(
      (fn) => fn.environment.ERRTRAQ_KV_REDIS_HOST,
    );
    expect({
      kv: json.module.kv,
      kvEnvironment: Object.fromEntries(
        Object.entries(ingest?.environment ?? {}).filter(([name]) =>
          name.startsWith("ERRTRAQ_KV_"),
        ),
      ),
      kvPolicies: ingest?.policies.filter(policyOf),
    }).toMatchSnapshot();
  });
  it("creates only the connection grant for an existing instance, with the endpoint and CA in the runtime config", async () => {
    const { existing, root } = await fresh();
    const { json, text } = root(existing);
    expect(json.module.kv).toEqual({
      source: "../../modules/google/memorystore-iam-access",
      project: "example-project",
      region: "europe-west1",
      instance_id: "existing-kv",
    });
    expect(text).not.toContain("ERRTRAQ_KV_REDIS_");
    expect(existing.kv.config).toEqual({
      transport: "tcp",
      host: "10.0.0.5",
      port: 6379,
      auth: { kind: "gcp-iam" },
      tls: { caPem: CA },
      secretDelivery: "identifier",
    });
    const holder = functionsOf(json).find((fn) => fn.policies.some(policyOf));
    expect(holder).toBeDefined();
    expect(holder?.secrets).toEqual({});
  });
  it("keeps the runtime config of a created instance free of module outputs", async () => {
    const { created } = await fresh();
    expect(created.kv.config).toEqual({
      transport: "tcp",
      endpointFrom: "bindings",
      auth: { kind: "gcp-iam" },
      tls: { caFrom: "bindings" },
      secretDelivery: "identifier",
    });
  });
  it("passes the optional settings to the module", async () => {
    const { created, copy, memorystoreKv, messages, root, core } =
      await fresh();
    const stack = core.resolveStack({
      ...copy(created),
      kv: memorystoreKv({
        name: "kvcache",
        region: "europe-west1",
        network: "projects/host-project/global/networks/shared",
        subnetwork:
          "projects/host-project/regions/europe-west1/subnetworks/run",
        createConnectionPolicy: false,
        shards: 2,
        replicas: 1,
        nodeType: "STANDARD_SMALL",
        keyPrefix: "errtraq:",
        servername: "memorystore.example.test",
      }),
    } as StackConfig);
    expect(messages(stack)).toEqual([]);
    expect(root(stack).json.module.kv).toMatchObject({
      name: "kvcache",
      project: null,
      network: "projects/host-project/global/networks/shared",
      subnetwork: "projects/host-project/regions/europe-west1/subnetworks/run",
      create_connection_policy: false,
      shard_count: 2,
      replica_count: 1,
      node_type: "STANDARD_SMALL",
    });
    expect(stack.kv.config).toMatchObject({
      keyPrefix: "errtraq:",
      tls: { caFrom: "bindings", servername: "memorystore.example.test" },
    });
  });
  it("rejects wildcard or malformed network, name and certificate inputs", async () => {
    const { memorystoreKv } = await fresh();
    const base = {
      region: "europe-west1",
      network: "vpc",
      subnetwork: "subnet",
    };
    for (const bad of [
      { ...base, network: "*" },
      { ...base, network: "projects/p/global/networks/x" },
      { ...base, subnetwork: "a/b" },
      { ...base, region: "europe west" },
      { ...base, name: "Upper" },
      { ...base, shards: 0 },
      { ...base, nodeType: "HUGE" },
      { ...base, keyPrefix: "a ~* +@all" },
      { ...base, extra: true },
    ])
      expect(() => memorystoreKv(bad as never), JSON.stringify(bad)).toThrow();
    const existing = {
      host: "10.0.0.5",
      project: "example-project",
      region: "europe-west1",
      instanceId: "existing-kv",
      caPem: CA,
    };
    for (const bad of [
      { ...existing, host: "10.0.0.1/x" },
      { ...existing, host: "h..x" },
      { ...existing, instanceId: "kv-*" },
      { ...existing, project: "P" },
      { ...existing, caPem: undefined },
      { ...existing, caPath: "/ca.pem" },
      { ...existing, caPem: "not a certificate" },
      {
        ...existing,
        caPem: "-----BEGIN PRIVATE KEY-----\nAA\n-----END CERTIFICATE-----",
      },
    ])
      expect(
        () => memorystoreKv({ existing: bad as never }),
        JSON.stringify(bad),
      ).toThrow();
    expect(() => memorystoreKv({ existing })).not.toThrow();
  });
  it("keeps attaching every service with the default vpcAttach, as the operator-network stack does", async () => {
    const { created, existing, root, copy, createdNetwork, cloudRun, core } =
      await fresh();
    for (const stack of [created, existing])
      for (const fn of functionsOf(root(stack).json))
        expect(fn.vpc).toBeUndefined();
    expect(created.platform.config).toMatchObject({ vpcAttach: "all" });
    const all = core.resolveStack({
      ...copy(createdNetwork),
      platform: cloudRun({
        ...(createdNetwork.platform.config as object),
        vpcAttach: undefined,
      } as never),
    } as StackConfig);
    for (const fn of functionsOf(root(all).json))
      expect(fn.vpc).toBeUndefined();
  });
  it("attaches only the services that hold the KV to the VPC with vpcAttach required", async () => {
    const { createdNetwork, root } = await fresh();
    const { json, view } = root(createdNetwork);
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    const holders = view.functions
      .filter((fn) => fn.policies.some((grant) => grant.selection === "kv"))
      .map((fn) => fn.id);
    expect(holders.length).toBeGreaterThan(0);
    expect(holders.length).toBeLessThan(view.functions.length);
    for (const fn of view.functions)
      expect(functions[fn.id]?.vpc, fn.id).toBe(
        holders.includes(fn.id) ? undefined : false,
      );
    const notifier = view.functions.find((fn) => fn.roles.includes("notifier"));
    expect(notifier).toBeDefined();
    expect(notifier?.requiredFeatures).not.toContain("vpc");
    expect(functions[notifier?.id ?? ""]?.vpc).toBe(false);
  });
  it("creates the network with the instance module and feeds the platform from its outputs", async () => {
    const { createdNetwork, messages, root } = await fresh();
    expect(messages(createdNetwork)).toEqual([]);
    const { json, text } = root(createdNetwork);
    expect(json.module.kv).toEqual({
      source: "../../modules/google/memorystore",
      name: "gcp-ms-created-net",
      labels: { app: "errtraq" },
      project: "example-project",
      region: "europe-west1",
      create_network: true,
      // No Cloud NAT unless asked for.
      network_nat: false,
      create_connection_policy: true,
      shard_count: 1,
      replica_count: 0,
      node_type: "SHARED_CORE_NANO",
    });
    expect(json.module.platform).toMatchObject({
      vpc_network: "$" + "{module.kv.network}",
      vpc_subnetwork: "$" + "{module.kv.subnetwork}",
    });
    // The operator's network names appear nowhere.
    expect(text).not.toContain("errtraq-vpc");
    expect(text).not.toContain("google_compute_router");
    expect(createdNetwork.platform.config).toMatchObject({
      vpc: { network: { name: "network", selection: "kv" } },
      vpcAttach: "required",
    });
    // The output reference never reaches a runtime config.
    expect(JSON.stringify(createdNetwork.kv.config)).not.toContain("network");
  });
  it("passes Cloud NAT and the subnetwork range through only when asked", async () => {
    const { createdNetwork, copy, memorystoreKv, messages, root, core } =
      await fresh();
    const stack = core.resolveStack({
      ...copy(createdNetwork),
      kv: memorystoreKv({
        project: "example-project",
        region: "europe-west1",
        vpc: { created: { nat: true, cidr: "10.99.0.0/26" } },
      }),
    } as StackConfig);
    expect(messages(stack)).toEqual([]);
    expect(root(stack).json.module.kv).toMatchObject({
      create_network: true,
      network_nat: true,
      network_cidr: "10.99.0.0/26",
    });
    const base = { region: "europe-west1" };
    for (const bad of [
      { ...base, vpc: { created: { cidr: "10.0.0.0/8" } } },
      { ...base, vpc: { created: { cidr: "10.0.0.0/27" } } },
      { ...base, vpc: { created: { cidr: "not-a-cidr" } } },
      { ...base, vpc: { created: { nat: "yes" } } },
      { ...base, vpc: { created: { extra: true } } },
      { ...base, vpc: {}, network: "vpc", subnetwork: "subnet" },
      { ...base, vpc: { created: {} }, network: "vpc" },
      { ...base },
      { ...base, network: "vpc" },
    ])
      expect(() => memorystoreKv(bad as never), JSON.stringify(bad)).toThrow();
  });
  it("requires the platform's vpc when the instance is selected, and accepts a literal, a variable or the module's output", async () => {
    const {
      created,
      createdNetwork,
      existing,
      cloudRun,
      copy,
      messages,
      core,
    } = await fresh();
    const platformWith = (vpc: unknown) =>
      cloudRun({
        ...(createdNetwork.platform.config as object),
        vpc,
      } as never);
    for (const kv of [created.kv, createdNetwork.kv, existing.kv]) {
      const bare = messages({
        ...copy(createdNetwork),
        platform: platformWith(undefined),
        kv,
      });
      expect(bare).toContain(
        "platform.config.vpc: kv requires vpc, so vpc must be set on the platform",
      );
    }
    expect(messages(created)).toEqual([]);
    expect(messages(createdNetwork)).toEqual([]);
    const withVariables = {
      ...copy(createdNetwork),
      variables: {
        ...createdNetwork.variables,
        NETWORK: { type: "string", sensitive: false },
        SUBNETWORK: { type: "string", sensitive: false },
      },
      platform: platformWith({
        network: core.variable("NETWORK"),
        subnetwork: core.variable("SUBNETWORK"),
      }),
    } as StackConfig;
    expect(messages(withVariables)).toEqual([]);
    const wrong = messages({
      ...copy(createdNetwork),
      platform: platformWith({
        network: core.output("kv", "instance_id"),
        subnetwork: core.output("kv", "missing"),
      }),
    });
    expect(wrong).toContain(
      "platform.config.vpc.subnetwork: Unknown output kv.missing",
    );
    // An output of another selection or type is not a network.
    expect(
      messages({
        ...copy(createdNetwork),
        platform: platformWith({
          network: core.output("kv", "policies"),
          subnetwork: core.output("kv", "subnetwork"),
        }),
      }),
    ).toEqual([
      "platform.config.vpc.network: Infrastructure config output must have type string",
    ]);
  });
  it("matches the generated Terraform of the created network", async () => {
    const { createdNetwork, root } = await fresh();
    const { json } = root(createdNetwork);
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    expect({
      kv: json.module.kv,
      platform: {
        vpc_network: json.module.platform?.vpc_network,
        vpc_subnetwork: json.module.platform?.vpc_subnetwork,
      },
      outsideTheVpc: Object.entries(functions)
        .filter(([, fn]) => fn.vpc === false)
        .map(([id]) => id)
        .sort(),
      insideTheVpc: Object.entries(functions)
        .filter(([, fn]) => fn.vpc !== false)
        .map(([id]) => id)
        .sort(),
    }).toMatchSnapshot();
  });
});
