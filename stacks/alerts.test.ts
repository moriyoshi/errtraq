import {
  deriveDeployment,
  output,
  type ResolvedStack,
  resolveStack,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import aws from "./aws-dynamodb-alerts.js";
import cloudflare from "./cloudflare-alerts.js";

/** M7d: the alerts example stacks validate, schedule the notifier and grant only it the channel secrets. */
afterEach(() => vi.unstubAllEnvs());
const options = (ids: string[]) => ({
  outputDirectory: "infra/generated/example",
  modulesDirectory: "infra/modules",
  generationEnv: {},
  artifactPaths: Object.fromEntries(ids.map((id) => [id, `build/${id}.zip`])),
});
type Generated = {
  functions: Record<
    string,
    {
      roles: string[];
      http: string[];
      secret_reads?: string[];
      secret_names?: string[];
      policies?: string[];
    }
  >;
  queue_triggers?: Record<string, { function_id: string; topics: string[] }>;
  queue_consumers?: Record<string, { function_id: string }>;
};
const generated = (stack: ResolvedStack): Generated => {
  const ids = deriveDeployment(stack).functions.map((fn) => fn.id);
  const result = generate(stack, options(ids));
  if (result.kind !== "terraform") throw new Error(result.reason);
  return (
    JSON.parse(result.files["main.tf.json"] ?? "{}") as {
      module: { platform: Generated };
    }
  ).module.platform;
};
const secretsOf = (fn: Generated["functions"][string] | undefined) =>
  fn?.secret_reads ?? fn?.secret_names ?? [];
const others = (platform: Generated) =>
  Object.entries(platform.functions).filter(([id]) => id !== "notifier");

describe("AWS Lambda alerts stack", () => {
  it("runs the notifier as an unexposed function with the consume grant and the secrets", () => {
    expect(validateStack(aws)).toEqual([]);
    const view = deriveDeployment(aws);
    expect(view.functions.map((fn) => fn.id).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "notifier",
      "record",
    ]);
    const platform = generated(aws);
    const notifier = platform.functions.notifier;
    expect(notifier).toMatchObject({ roles: ["notifier"], http: [] });
    expect(secretsOf(notifier)).toHaveLength(3);
    // One module input; the module delivers it to the API and notifier functions (contract test).
    expect(
      (platform as unknown as Record<string, unknown>).public_api_url,
    ).toBe("https://errtraq.example.com");
    for (const [, fn] of others(platform)) expect(secretsOf(fn)).toEqual([]);
    // Store read, the store's `kv-write` (the durable KV group's last-fired time lives in the
    // store's KV facet: PutItem and UpdateItem on `KV|*` alone) and the queue's consume grant only:
    // no blob, no volatile KV, no produce, no generic store write.
    expect(notifier?.policies).toEqual([
      `\${module.store.policies["read"]["primary"]}`,
      `\${module.store.policies["kv-write"]["primary"]}`,
      `\${module.queue.policies["consume"]["notifications"]}`,
    ]);
    expect(platform.queue_triggers?.notifications).toMatchObject({
      function_id: "notifier",
      topics: ["notifications"],
    });
    expect({
      function: notifier,
      trigger: platform.queue_triggers?.notifications,
    }).toMatchSnapshot();
    // The evaluating roles publish to it and hold the KV markers.
    for (const id of ["api", "record"]) {
      const policies = platform.functions[id]?.policies ?? [];
      expect(policies).toContain(
        `\${module.queue.policies["produce"]["notifications"]}`,
      );
      expect(policies.some((policy) => policy.includes('["kv"]'))).toBe(false);
    }
    expect(
      view.functions
        .find((fn) => fn.id === "api")
        ?.policies.map((p) => p.selection),
    ).toContain("kv");
    expect(
      view.functions
        .find((fn) => fn.id === "consumer")
        ?.policies.map((p) => p.policyOutput),
    ).not.toContainEqual(
      output("queue", "policies", "produce", "notifications"),
    );
  });
});

describe("Cloudflare Workers alerts stack", () => {
  it("runs the notifier Worker with the channel secret names and its queue consumer", () => {
    expect(validateStack(cloudflare)).toEqual([]);
    const platform = generated(cloudflare);
    const notifier = platform.functions.notifier;
    expect(notifier).toMatchObject({ roles: ["notifier"], http: [] });
    expect(secretsOf(notifier)).toEqual([
      "ERRTRAQ_SECRET_ALERTS_HOOK",
      "ERRTRAQ_SECRET_ALERTS_HOOK_SIGNING",
      "ERRTRAQ_SECRET_ALERTS_OPS",
    ]);
    for (const [, fn] of others(platform))
      expect(secretsOf(fn)).not.toContain("ERRTRAQ_SECRET_ALERTS_OPS");
    // The notifier renders issue links, so it carries the public API origin like the API does.
    const varsOf = (id: string) =>
      (platform.functions[id] as unknown as { vars: Record<string, string> })
        .vars;
    expect(varsOf("notifier").ERRTRAQ_PUBLIC_API_URL).toBe(
      "https://errtraq.example.com",
    );
    expect(varsOf("api").ERRTRAQ_PUBLIC_API_URL).toBe(
      "https://errtraq.example.com",
    );
    expect(varsOf("consumer").ERRTRAQ_PUBLIC_API_URL).toBeUndefined();
    const consumers = (platform as unknown as Record<string, unknown>)
      .queue_consumers as Record<string, { function_id: string }>;
    expect(consumers.notifications?.function_id).toBe("notifier");
    expect({
      function: notifier,
      consumer: consumers.notifications,
    }).toMatchSnapshot();
    expect(consumers.ingest?.function_id).toBe("consumer");
  });
});

describe("Cloud Run alerts stack", () => {
  it("runs the notifier service with push and the Secret Manager reads", async () => {
    vi.stubEnv("ERRTRAQ_GCP_PROJECT", "example-project");
    vi.stubEnv("ERRTRAQ_GCP_REGION", "europe-west1");
    vi.resetModules();
    const core = await import("@moriyoshi/errtraq-core");
    const { generate: gen } = await import(
      "../packages/infra-gen/src/index.js"
    );
    const stack = (await import("./gcp-firestore-alerts.js"))
      .default as ResolvedStack;
    expect(core.validateStack(stack)).toEqual([]);
    const ids = core.deriveDeployment(stack).functions.map((fn) => fn.id);
    const result = gen(stack, options(ids));
    if (result.kind !== "terraform") throw new Error(result.reason);
    const platform = (
      JSON.parse(result.files["main.tf.json"] ?? "{}") as {
        module: { platform: Generated };
      }
    ).module.platform;
    expect(platform.functions.notifier).toMatchObject({
      roles: ["notifier"],
      http: [],
    });
    expect(secretsOf(platform.functions.notifier).sort()).toEqual([
      "projects/example-project/secrets/errtraq-alerts-hook",
      "projects/example-project/secrets/errtraq-alerts-hook-signing",
      "projects/example-project/secrets/errtraq-alerts-ops",
    ]);
    for (const [, fn] of others(platform)) expect(secretsOf(fn)).toEqual([]);
    // One module input; the module delivers it to the API and notifier services (contract test).
    expect(
      (platform as unknown as Record<string, unknown>).public_api_url,
    ).toBe("https://errtraq.example.com");
    expect(platform.queue_triggers?.notifications).toMatchObject({
      function_id: "notifier",
      topics: ["notifications"],
    });
    expect({
      function: platform.functions.notifier,
      trigger: platform.queue_triggers?.notifications,
    }).toMatchSnapshot();
  });
});

describe("alert channel references follow the platform's secretReference pattern", () => {
  const arn =
    "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/ops-AbCdEf";
  const channelsOf = (urlRef: string, sign?: string) => ({
    channels: {
      hook: {
        type: "webhook" as const,
        urlRef,
        ...(sign === undefined ? {} : { signingSecretRef: sign }),
      },
    },
  });
  // `resolveStack` validates and throws one message naming every issue path.
  const resolveWith = (
    resolve: typeof resolveStack,
    base: ResolvedStack,
    alerts: ReturnType<typeof channelsOf>,
  ) =>
    resolve({
      ...Object.fromEntries(Object.entries(base)),
      alerts,
    } as Parameters<typeof resolveStack>[0]);
  it("AWS Lambda rejects a reference that is not a Secrets Manager ARN", () => {
    expect(() =>
      resolveWith(resolveStack, aws, channelsOf("alerts/ops")),
    ).toThrow(/alerts\.channels\.hook\.urlRef: .*Secrets Manager secret ARN/);
    expect(() =>
      resolveWith(resolveStack, aws, channelsOf(arn, "HOOK_KEY")),
    ).toThrow(/alerts\.channels\.hook\.signingSecretRef: /);
    expect(() =>
      resolveWith(resolveStack, aws, channelsOf(arn, arn)),
    ).not.toThrow();
  });
  it("Cloud Run rejects a reference that is not a Secret Manager resource name", async () => {
    vi.stubEnv("ERRTRAQ_GCP_PROJECT", "example-project");
    vi.stubEnv("ERRTRAQ_GCP_REGION", "europe-west1");
    vi.resetModules();
    const core = await import("@moriyoshi/errtraq-core");
    const base = (await import("./gcp-firestore-alerts.js"))
      .default as ResolvedStack;
    const good = "projects/example-project/secrets/ops/versions/latest";
    expect(() =>
      resolveWith(core.resolveStack, base, channelsOf("ERRTRAQ_ALERTS_OPS")),
    ).toThrow(/alerts\.channels\.hook\.urlRef: .*Secret Manager resource name/);
    expect(() =>
      resolveWith(core.resolveStack, base, channelsOf(good, "hook-key")),
    ).toThrow(/alerts\.channels\.hook\.signingSecretRef: /);
    expect(() =>
      resolveWith(core.resolveStack, base, channelsOf(good, good)),
    ).not.toThrow();
  });
  it("Workers still reject a name that is not a plain secret name", () => {
    expect(() =>
      resolveWith(resolveStack, cloudflare, channelsOf("alerts/ops")),
    ).toThrow(/alerts\.channels\.hook\.urlRef: .*name of a Worker secret/);
    expect(() =>
      resolveWith(resolveStack, cloudflare, channelsOf("HOOK_URL", "HOOK_KEY")),
    ).not.toThrow();
  });
});
