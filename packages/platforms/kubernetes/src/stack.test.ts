import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { resolveStack, validateStack, variable } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { describe, expect, it } from "vitest";
import awsStack from "../../../../stacks/aws-dynamodb.ts";
import kubernetesStack from "../../../../stacks/kubernetes.ts";
import sharedStack from "../../../../stacks/kubernetes-shared.ts";
import {
  configSchema,
  hostedCronJobs,
  infra,
  kubernetes,
  manifest,
  valuesInputs,
} from "./stack.js";

const image = "registry.example.com/errtraq/errtraq";
const parse = (config: Record<string, unknown>) =>
  configSchema.safeParse({ image, ...config });
const messages = (config: Record<string, unknown>) => {
  const result = parse(config);
  return result.success ? [] : result.error.issues.map((item) => item.message);
};

describe("kubernetes platform config", () => {
  it("defaults to a role-split release", () => {
    const config = configSchema.parse({
      image,
      publicIngestUrl: "https://i.example.com",
    });
    expect(config.roles).toEqual([
      "ingest",
      "api",
      "consumer",
      "cron",
      "bootstrap",
    ]);
    expect(config.split).toEqual(config.roles);
    expect(config.http).toEqual(["ingest", "api"]);
    expect(config.rateLimit).toBe(60);
  });
  it("rejects what a cluster cannot honour", () => {
    expect(messages({})).toEqual([
      expect.stringContaining("bootstrap role needs publicIngestUrl"),
    ]);
    expect(
      messages({ publicIngestUrl: "http://i.example.com" }).join(),
    ).toContain("HTTPS public ingest URL");
    expect(
      messages({
        publicIngestUrl: "https://i.example.com",
        split: ["ingest", "api", "consumer", "cron"],
      }).join(),
    ).toContain("bootstrap role must be in split");
    expect(
      messages({
        roles: ["ingest"],
        split: ["ingest"],
        http: ["api"],
      }).join(),
    ).toContain("api role, which is not in roles");
    expect(
      messages({
        publicIngestUrl: "https://i.example.com",
        devIssuer: {},
      }).join(),
    ).toContain("standalone");
    expect(
      messages({
        image: "nginx:latest",
        publicIngestUrl: "https://i.example.com",
      }),
    ).not.toEqual([]);
  });
  it("refuses unsigned proxy headers and references in the sign-in settings", () => {
    const base = {
      roles: ["ingest", "api"],
      split: ["ingest", "api"],
    };
    expect(
      messages({ ...base, proxyAuth: { kind: "unsigned" } }).join(),
    ).toMatch(/Unsigned identity headers|proxy/);
    expect(
      messages({
        ...base,
        ui: { directory: "ui" },
        roles: ["ingest"],
        http: ["ingest"],
      }).join(),
    ).toContain("ui requires the api role");
  });
  it("requires one host mode and consistent Gateway settings", () => {
    const base = {
      roles: ["ingest", "api"],
      split: ["ingest", "api"],
    };
    expect(
      messages({
        ...base,
        exposure: {
          host: "a.example.com",
          ingestHost: "b.example.com",
          apiHost: "c.example.com",
        },
      }).length,
    ).toBeGreaterThan(0);
    expect(
      messages({
        ...base,
        exposure: { kind: "gateway-api", host: "a.example.com" },
      }).join(),
    ).toContain("needs parentRefs");
    expect(
      messages({
        ...base,
        exposure: { host: "a.example.com", parentRefs: [{ name: "gw" }] },
      }).join(),
    ).toContain("only valid with kind gateway-api");
    expect(messages({ ...base, exposure: { host: "a.example.com" } })).toEqual(
      [],
    );
  });
  it("derives the public URLs from the first host and the TLS flag", () => {
    const withTls = valuesInputs(
      {
        image,
        roles: ["ingest", "api"],
        split: ["ingest", "api"],
        exposure: { host: "e.example.com", tlsSecretName: "tls" },
      },
      { functions: [], triggers: [] },
      {},
    );
    expect((withTls.exposure as { hosts: object }).hosts).toEqual({
      ingest: "e.example.com",
      api: "e.example.com",
    });
  });
});

describe("kubernetes platform manifest and stacks", () => {
  it("is long-lived, external-state and names no writable filesystem", () => {
    expect(manifest.compute).toBe("long-lived");
    expect(manifest.provides).toEqual(["long-lived-process"]);
    expect(manifest.maxStackNameLength).toBeLessThanOrEqual(40);
    expect(
      kubernetes({ image, publicIngestUrl: "https://i.example.com" }).manifest,
    ).toBe(manifest);
    expect(infra.module.provider).toBe("local");
  });
  it("validates the example stacks, split and shared", () => {
    for (const stack of [kubernetesStack, sharedStack])
      expect(validateStack(stack)).toEqual([]);
    expect(resolveStack(sharedStack).platform.manifest.id).toBe("kubernetes");
  });
  it("schedules the cron jobs a cluster can host", () => {
    expect(hostedCronJobs({}).map((job) => job.name)).toEqual([
      "staged-recovery",
      "bundle-cleanup",
      "retention",
    ]);
    expect(
      hostedCronJobs({
        subjectIndex: {} as never,
      }).map((job) => job.name),
    ).toContain("erasure-worker");
  });
});

const issues = (stack: unknown) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const swap = (base: unknown, patch: Record<string, unknown>) =>
  ({
    ...Object.fromEntries(Object.entries(base as object)),
    ...patch,
  }) as never;

describe("queue rules on a cluster", () => {
  it("accepts a pull-only queue here and still rejects it on function platforms", () => {
    expect(issues(kubernetesStack)).toEqual([]);
    const onFunctions = swap(awsStack, {
      queue: natsQueue({
        servers: ["nats://n:4222"],
        auth: "token",
        secret: variable("TOKEN"),
      }),
    });
    expect(issues(onFunctions).join("\n")).toContain(
      "Pull-only queues require long-lived compute",
    );
  });
  it("rejects an in-process queue: replicas do not share it", () => {
    const stack = swap(sharedStack, { queue: memoryQueue(), kv: memoryKv() });
    expect(issues(stack).join("\n")).toMatch(
      /shared-process-state|long-lived-process/,
    );
  });
  it("rejects local filesystem blobs: pods do not share a volume", () => {
    const stack = swap(sharedStack, { blob: fsBlob({ root: "/data" }) });
    expect(issues(stack).join("\n")).toContain("writable-filesystem");
  });
  it("rejects grouped recording, which the queue does not offer", () => {
    expect(
      issues(swap(sharedStack, { recordMode: "grouped" })).join("\n"),
    ).toContain("Grouped recording requires per-key serial delivery");
  });
  it("needs a credential on the queue: the server account is what limits a role", () => {
    const stack = swap(sharedStack, {
      queue: natsQueue({ servers: ["nats://n:4222"] }),
    });
    expect(issues(stack).join("\n")).toContain("with an IAM policy");
  });
});
