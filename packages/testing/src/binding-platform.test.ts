import {
  type AdapterSelection,
  deriveDeployment,
  env,
  mapTopicRoutes,
  out,
  PORT_REQUIREMENTS,
  resolveStack,
  type StackConfig,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { r2Blob } from "../../adapters/blob-r2-binding/src/stack.js";
import { d1Kv } from "../../adapters/kv-d1/src/stack.js";
import { cloudflareQueue } from "../../adapters/queue-cf/src/stack.js";
import { d1Store } from "../../adapters/store-sql/src/d1-stack.js";
import { generate } from "../../infra-gen/src/index.js";
import { bindingPlatform } from "./binding-platform.js";

function example(
  store?: AdapterSelection,
  kv?: AdapterSelection,
  queue?: AdapterSelection,
  blob?: AdapterSelection,
): StackConfig {
  const configSchema = z.object({
    roles: z.array(z.string()),
    split: z.array(z.string()),
  });
  // The extras the queue-cf descriptor hands to a Workers platform (see its queueTriggerExtrasSchema).
  const extraSchema = z.strictObject({
    maxBatchWaitSec: z.number().int().min(0).max(60),
    maxDeliveryAttempts: z.number().int().min(1).max(101).optional(),
    retryDelaySec: z.number().int().min(0).optional(),
  });
  const platform = bindingPlatform(configSchema, extraSchema);
  const adapter = (
    kind: "store" | "blob" | "kv" | "queue",
  ): AdapterSelection => {
    const capabilities =
      kind === "store"
        ? ["key-read", "read", "write", "delete", "metadata-delete"]
        : kind === "blob"
          ? ["read", "write", "delete", "list"]
          : kind === "kv"
            ? ["read", "write"]
            : ["produce", "consume"];
    const purpose = kind === "queue" ? "shared" : "primary";
    return {
      manifest: {
        id: kind,
        kind,
        configSchema: z.object({}),
        runtimes: ["test"],
        requires: [],
        capabilities:
          kind === "store"
            ? {
                textSearch: false,
                recordEvents: false,
                issueStats: true,
                tagFacets: true,
                lastSeenRangeOnOtherSort: false,
                deleteStrategy: "explicit",
              }
            : kind === "queue"
              ? {
                  delivery: "push",
                  grouping: "none",
                  maxBytes: 100,
                  delay: true,
                  dlq: false,
                  visibilityTimeout: false,
                }
              : {},
      },
      config: {},
      runtimeModule: `test-${kind}`,
      infra: {
        module: {
          provider: "test",
          component: kind,
          outputs: { id: "string" },
        },
        inputs: () => ({}),
        resources: { [purpose]: kind === "queue" ? "my-queue" : out("id") },
        capabilities: Object.fromEntries(
          capabilities.map((key) => [key, { [purpose]: null }]),
        ),
        bindings: [
          {
            name: kind.toUpperCase(),
            kind: "platform",
            platformType: kind,
            purpose,
            value: out("id"),
          },
        ],
        ...(kind === "queue"
          ? {
              topics: {
                mode: "shared" as const,
                routes: mapTopicRoutes(() => ({
                  physical: "shared",
                  producerBinding: "QUEUE",
                })),
                settings: { shared: { extras: { maxBatchWaitSec: 10 } } },
              },
            }
          : {}),
      },
    };
  };
  return {
    name: "test",
    providers: { test: { source: "example/test", version: "~> 1" } },
    platform,
    store: store ?? adapter("store"),
    queue: queue ?? adapter("queue"),
    blob: blob ?? adapter("blob"),
    kv: kv ?? adapter("kv"),
  };
}

describe("presence with env bindings (presenceBindingKinds)", () => {
  /** A queue whose only binding is an env entry, as queue-nats without a credential. */
  const envQueue = (kind: "env" | "secret" = "env") => {
    const stack = example();
    stack.queue.infra = {
      ...stack.queue.infra,
      bindings: [{ name: "QUEUE", kind, purpose: "shared", value: "stream" }],
    } as never;
    return stack;
  };
  const admit = (stack: StackConfig, kinds: ("env" | "secret")[]) => {
    stack.platform.manifest = {
      ...stack.platform.manifest,
      bindingKinds: ["platform", "secret", "env"],
      presenceBindingKinds: kinds,
    };
    return stack;
  };
  const issues = (stack: StackConfig) =>
    validateStack(stack).map((item) => `${item.path}: ${item.message}`);
  it("keeps rejecting an env producer binding when the platform does not declare the kind (Cloudflare)", () => {
    const stack = envQueue();
    stack.platform.manifest = {
      ...stack.platform.manifest,
      bindingKinds: ["platform", "secret", "env"],
    };
    const found = issues(stack).join("\n");
    expect(found).toContain(
      "Binding authorization requires a platform binding",
    );
    expect(found).toContain("requires a binding for produce");
  });
  it("keeps rejecting a secret producer binding unless the platform declares it", () => {
    const stack = envQueue("secret");
    expect(issues(stack).join("\n")).toContain(
      "Binding authorization requires a platform binding",
    );
  });
  it("accepts an env producer binding when the platform declares env", () => {
    expect(issues(admit(envQueue(), ["env"]))).toEqual([]);
  });
  it("does not let an undeclared kind through", () => {
    const stack = admit(envQueue("secret"), ["env"]);
    // A secret binding already proves presence for roles, but a producer binding must be platform
    // or a declared kind.
    expect(issues(stack).join("\n")).toContain(
      "Binding authorization requires a platform binding",
    );
  });
  it("rejects presenceBindingKinds without presence authorization", () => {
    const stack = admit(example(), ["env"]);
    stack.platform.manifest = {
      ...stack.platform.manifest,
      authorization: "iam",
      bindingAuthorization: undefined,
    };
    expect(issues(stack).join("\n")).toContain(
      "Presence binding kinds require binding presence",
    );
  });
});

describe("binding presence platform", () => {
  it("reports whole-resource grants and accepts valid literal queues and owned trigger extras", () => {
    const stack = example();
    expect(validateStack(stack)).toEqual([]);
    const api = deriveDeployment(stack).functions.find(
      (item) => item.id === "api",
    );
    expect(api?.bindingGrants).toContainEqual(
      expect.objectContaining({
        selection: "store",
        capability: "metadata-delete",
        enforcement: "whole-binding",
      }),
    );
  });
  it("rejects an explicitly required narrow grant", () => {
    const stack = example();
    stack.store.infra.bindings[0].requireScopedCapabilities = [
      "metadata-delete",
    ];
    expect(
      validateStack(stack).some((issue) =>
        issue.message.includes("cannot enforce"),
      ),
    ).toBe(true);
  });
  it("rejects a requirement row that mandates scoped enforcement", () => {
    const row = PORT_REQUIREMENTS.find(
      (item) =>
        item.kind === "store" &&
        item.role === "api" &&
        item.capability === "metadata-delete",
    );
    if (!row) throw new Error("missing requirement");
    try {
      row.requireScoped = true;
      expect(
        validateStack(example()).some((issue) =>
          issue.message.includes("cannot enforce"),
        ),
      ).toBe(true);
    } finally {
      delete row.requireScoped;
    }
  });
  it("rejects an enforced narrow capability on a child binding", () => {
    const stack = example();
    const child = example().store;
    child.infra.bindings[0].name = "CHILD_STORE";
    child.infra.bindings[0].requireScopedCapabilities = ["metadata-delete"];
    stack.store.manifest.childKinds = { child: "store" };
    stack.store.children = { child };
    expect(
      validateStack(stack).some((issue) =>
        issue.message.includes("Child capability requires enforced scope"),
      ),
    ).toBe(true);
  });
  it("rejects invalid literal queues and trigger extras", () => {
    const stack = example();
    stack.queue.infra.resources.shared = "bad/queue";
    if (stack.queue.infra.topics?.settings?.shared)
      stack.queue.infra.topics.settings.shared.extras = { maxBatchWaitSec: 61 };
    const issues = validateStack(stack);
    expect(
      issues.some((issue) => issue.message.includes("output reference")),
    ).toBe(true);
    expect(
      issues.some((issue) => issue.message.includes("trigger extras")),
    ).toBe(true);
  });
  it("rejects literal secret values and platforms that cannot keep them external", () => {
    const stack = example();
    stack.store.infra.bindings.push({
      name: "SECRET",
      kind: "secret",
      purpose: "primary",
      value: "never-snapshot-this",
      secretDelivery: "value",
    });
    let issues = validateStack(stack);
    expect(
      issues.some((issue) =>
        issue.message.includes("runtime environment reference"),
      ),
    ).toBe(true);
    expect(JSON.stringify(issues)).not.toContain("never-snapshot-this");
    expect(() => resolveStack(stack)).toThrow();
    stack.store.infra.bindings[1].value = env("VALUE_SECRET");
    expect(validateStack(stack)).toEqual([]);
    const result = generate(resolveStack(stack), {
      outputDirectory: "infra/generated/test",
      modulesDirectory: "infra/modules",
      generationEnv: { VALUE_SECRET: "never-snapshot-this" },
      artifactPaths: {},
    });
    expect(JSON.stringify(result)).not.toContain("never-snapshot-this");
    expect(
      deriveDeployment(stack).functions.flatMap((fn) => fn.secretReads),
    ).toEqual([]);
    stack.platform.manifest.valueSecrets = undefined;
    issues = validateStack(stack);
    expect(
      issues.some((issue) => issue.message.includes("generated files")),
    ).toBe(true);
  });
  it("scrubs descriptor exceptions while value secrets are selected", () => {
    const stack = example();
    stack.store.infra.bindings.push({
      name: "SECRET",
      kind: "secret",
      purpose: "primary",
      value: env("SECRET"),
      secretDelivery: "value",
    });
    stack.store.infra.inputs = () => {
      throw new Error("never-log-this-secret");
    };
    expect(JSON.stringify(validateStack(stack))).not.toContain(
      "never-log-this-secret",
    );
    stack.store.infra.bindings[1].kind = "env";
    expect(JSON.stringify(validateStack(stack))).not.toContain(
      "never-log-this-secret",
    );
  });
  describe("D1 store", () => {
    const d1Example = () => {
      const stack = example(
        d1Store({ accountId: "0123456789abcdef0123456789abcdef" }),
      );
      // The other adapters in this fixture declare the test runtime.
      stack.store.manifest = { ...stack.store.manifest, runtimes: ["test"] };
      stack.providers = {
        ...stack.providers,
        cloudflare: { source: "cloudflare/cloudflare", version: "~> 5.29" },
      };
      return stack;
    };
    it("validates and reports every capability as whole-binding access", () => {
      const stack = d1Example();
      expect(validateStack(stack)).toEqual([]);
      const functions = deriveDeployment(stack).functions;
      for (const id of ["ingest", "api", "consumer", "cron"]) {
        const fn = functions.find((item) => item.id === id);
        expect(fn?.platformBindings).toContainEqual(
          expect.objectContaining({
            selection: "store",
            binding: expect.objectContaining({
              name: "ERRTRAQ_STORE_D1",
              platformType: "d1",
            }),
          }),
        );
        expect(fn?.bindingGrants?.length).toBeGreaterThan(0);
        for (const grant of fn?.bindingGrants ?? [])
          if (grant.selection === "store")
            expect(grant.enforcement).toBe("whole-binding");
      }
    });
    it("rejects a scoped narrowing of the whole-database binding", () => {
      const stack = d1Example();
      const [binding] = stack.store.infra.bindings;
      if (!binding) throw new Error("missing binding");
      stack.store.infra = {
        ...stack.store.infra,
        bindings: [{ ...binding, requireScopedCapabilities: ["read"] }],
      };
      expect(
        validateStack(stack).some((issue) =>
          issue.message.includes("cannot enforce"),
        ),
      ).toBe(true);
    });
    it("renders the cloudflare/d1 module call and provider pin", () => {
      const result = generate(resolveStack(d1Example()), {
        outputDirectory: "infra/generated/test",
        modulesDirectory: "infra/modules",
        generationEnv: {},
        artifactPaths: {},
      });
      const text = JSON.stringify(result);
      expect(text).toContain("../../modules/cloudflare/d1");
      expect(text).toContain("0123456789abcdef0123456789abcdef");
      expect(text).toContain("~> 5.29");
    });
  });
  describe("D1 KV", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const kvExample = (withStore = false) => {
      const stack = example(
        withStore ? d1Store({ accountId }) : undefined,
        d1Kv({ accountId }),
      );
      // The other adapters in this fixture declare the test runtime.
      stack.kv.manifest = { ...stack.kv.manifest, runtimes: ["test"] };
      if (withStore)
        stack.store.manifest = { ...stack.store.manifest, runtimes: ["test"] };
      stack.providers = {
        ...stack.providers,
        cloudflare: { source: "cloudflare/cloudflare", version: "~> 5.29" },
      };
      return stack;
    };
    it("validates and reports every capability as whole-binding access", () => {
      const stack = kvExample();
      expect(validateStack(stack)).toEqual([]);
      const functions = deriveDeployment(stack).functions;
      const users = functions.filter((fn) =>
        fn.platformBindings?.some((item) => item.selection === "kv"),
      );
      expect(users.length).toBeGreaterThan(0);
      for (const fn of users) {
        expect(fn.platformBindings).toContainEqual(
          expect.objectContaining({
            selection: "kv",
            binding: expect.objectContaining({
              name: "ERRTRAQ_KV_D1",
              platformType: "d1",
            }),
          }),
        );
        const grants = (fn.bindingGrants ?? []).filter(
          (grant) => grant.selection === "kv",
        );
        expect(grants.length).toBeGreaterThan(0);
        for (const grant of grants)
          expect(grant.enforcement).toBe("whole-binding");
      }
    });
    it("renders a separate cloudflare/d1 module call with purpose kv", () => {
      for (const withStore of [false, true]) {
        const result = generate(resolveStack(kvExample(withStore)), {
          outputDirectory: "infra/generated/test",
          modulesDirectory: "infra/modules",
          generationEnv: {},
          artifactPaths: {},
        });
        const text = JSON.stringify(result);
        expect(text).toContain("../../modules/cloudflare/d1");
        expect(text).toMatch(/purpose[^a-z]+kv/);
        if (withStore) expect(text).toMatch(/purpose[^a-z]+store/);
      }
    });
  });
  describe("Cloudflare Queues", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const queueExample = (mode: "shared" | "per-topic" = "shared") => {
      const stack = example(
        undefined,
        undefined,
        cloudflareQueue({ accountId, mode }),
      );
      stack.queue.manifest = { ...stack.queue.manifest, runtimes: ["test"] };
      stack.providers = {
        ...stack.providers,
        cloudflare: { source: "cloudflare/cloudflare", version: "~> 5.29" },
      };
      return stack;
    };
    it("validates, with queue bindings reported as whole-binding access", () => {
      for (const mode of ["shared", "per-topic"] as const) {
        const stack = queueExample(mode);
        expect(validateStack(stack)).toEqual([]);
        const functions = deriveDeployment(stack).functions;
        const users = functions.filter((fn) =>
          fn.platformBindings?.some((item) => item.selection === "queue"),
        );
        expect(users.length).toBeGreaterThan(0);
        for (const fn of users)
          for (const grant of (fn.bindingGrants ?? []).filter(
            (item) => item.selection === "queue",
          ))
            expect(grant.enforcement).toBe("whole-binding");
      }
    });
    it("rejects queue trigger extras the platform does not own", () => {
      const stack = queueExample();
      const setting = stack.queue.infra.topics?.settings?.shared;
      if (!setting) throw new Error("missing settings");
      setting.extras = { maxBatchWaitSec: 61 };
      expect(
        validateStack(stack).some((issue) =>
          issue.message.includes("trigger extras"),
        ),
      ).toBe(true);
    });
    it("rejects grouped record mode: Cloudflare Queues has no per-key ordering", () => {
      const stack = queueExample();
      stack.recordMode = "grouped";
      stack.store.manifest = {
        ...stack.store.manifest,
        capabilities: {
          ...stack.store.manifest.capabilities,
          recordEvents: true,
        },
      };
      const issues = validateStack(stack);
      expect(
        issues.some((issue) =>
          issue.message.includes("Grouped recording requires per-key serial"),
        ),
      ).toBe(true);
    });
    it("is never selected as grouped by a platform that lists it", () => {
      const stack = queueExample();
      expect(stack.queue.manifest.capabilities.grouping).toBe("none");
      expect(stack.queue.infra.topics?.routes.record).toBeUndefined();
    });
    it("renders a cloudflare/queues module call and provider pin", () => {
      const result = generate(resolveStack(queueExample("per-topic")), {
        outputDirectory: "infra/generated/test",
        modulesDirectory: "infra/modules",
        generationEnv: {},
        artifactPaths: {},
      });
      const text = JSON.stringify(result);
      expect(text).toContain("../../modules/cloudflare/queues");
      expect(text).toContain(accountId);
      expect(text).toContain("max_retries");
    });
  });
  describe("R2 blob", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const blobExample = () => {
      const stack = example(
        undefined,
        undefined,
        undefined,
        r2Blob({ accountId }),
      );
      stack.blob.manifest = { ...stack.blob.manifest, runtimes: ["test"] };
      stack.providers = {
        ...stack.providers,
        cloudflare: { source: "cloudflare/cloudflare", version: "~> 5.29" },
      };
      return stack;
    };
    it("validates, with the bucket binding reported as whole-binding access", () => {
      const stack = blobExample();
      expect(validateStack(stack)).toEqual([]);
      const functions = deriveDeployment(stack).functions;
      const users = functions.filter((fn) =>
        fn.platformBindings?.some((item) => item.selection === "blob"),
      );
      expect(users.length).toBeGreaterThan(0);
      for (const fn of users) {
        expect(fn.platformBindings).toContainEqual(
          expect.objectContaining({
            selection: "blob",
            binding: expect.objectContaining({
              name: "ERRTRAQ_BLOB_R2",
              platformType: "r2",
            }),
          }),
        );
        for (const grant of (fn.bindingGrants ?? []).filter(
          (item) => item.selection === "blob",
        ))
          expect(grant.enforcement).toBe("whole-binding");
      }
    });
    it("rejects a scoped narrowing of the whole-bucket binding", () => {
      const stack = blobExample();
      const [binding] = stack.blob.infra.bindings;
      if (!binding) throw new Error("missing binding");
      stack.blob.infra = {
        ...stack.blob.infra,
        bindings: [{ ...binding, requireScopedCapabilities: ["read"] }],
      };
      expect(
        validateStack(stack).some((issue) =>
          issue.message.includes("cannot enforce"),
        ),
      ).toBe(true);
    });
    it("renders the cloudflare/r2 module call with account and retention", () => {
      const result = generate(resolveStack(blobExample()), {
        outputDirectory: "infra/generated/test",
        modulesDirectory: "infra/modules",
        generationEnv: {},
        artifactPaths: {},
      });
      const text = JSON.stringify(result);
      expect(text).toContain("../../modules/cloudflare/r2");
      expect(text).toContain(accountId);
      expect(text).toContain("raw_retention_days");
    });
  });
});
