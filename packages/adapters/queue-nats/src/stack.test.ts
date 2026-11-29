import {
  env,
  type StackConfig,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { assertStackHelper } from "../../../../scripts/adapter-stack-check.js";
import aws from "../../../../stacks/aws-dynamodb.js";
import local from "../../../../stacks/local.js";
import {
  configSchema,
  natsCredentialsBinding,
  natsQueue,
  natsStreamBinding,
} from "./stack.js";

const servers = ["nats://nats.internal:4222"];
const issues = (stack: StackConfig) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const withQueue = (base: unknown, queue: StackConfig["queue"]) =>
  ({
    ...Object.fromEntries(Object.entries(base as object)),
    queue,
  }) as StackConfig;

describe("queue-nats in a stack", () => {
  it("validates the stack helper without importing runtime code", async () => {
    await assertStackHelper(
      natsQueue({ servers }),
      new URL("./stack.ts", import.meta.url),
    );
  });
  it("validates on a long-lived platform", () => {
    expect(issues(withQueue(local, natsQueue({ servers })))).toEqual([]);
    expect(
      issues(
        withQueue(local, natsQueue({ servers, mode: "per-topic", dlq: false })),
      ),
    ).toEqual([]);
  });
  it("rejects a pull-only queue on function compute", () => {
    expect(issues(withQueue(aws, natsQueue({ servers })))).toContainEqual(
      "queue: Pull-only queues require long-lived compute",
    );
  });
  it("rejects grouped recording, which the queue does not offer", () => {
    const stack = {
      ...withQueue(local, natsQueue({ servers })),
      recordMode: "grouped",
    } as StackConfig;
    expect(issues(stack).join("\n")).toMatch(
      /Grouped recording requires per-key serial delivery/,
    );
  });
  it("describes an existing service: no module outputs, one stream binding per queue and no secret", () => {
    const selection = natsQueue({ servers });
    expect(selection.existing).toEqual({});
    expect(selection.infra.module.outputs).toEqual({});
    expect(selection.infra.bindings).toEqual([
      {
        name: natsStreamBinding("shared"),
        kind: "env",
        purpose: "shared",
        value: "errtraq_shared",
      },
    ]);
    expect(selection.infra.topics?.routes.ingest.producerBinding).toBe(
      natsStreamBinding("shared"),
    );
    expect(selection.infra.topics?.settings?.shared).toEqual({
      batchSize: 10,
      dlq: { enabled: true, maxReceiveCount: 5 },
    });
    expect(selection.infra.topics?.routes.record).toBeUndefined();
  });
  it("delivers a credential as a secret binding, by identifier or by value", () => {
    const byId = natsQueue({
      servers,
      auth: "token",
      secret: variable("nats_token"),
    });
    expect(byId.infra.bindings).toHaveLength(2);
    expect(byId.infra.bindings[1]).toMatchObject({
      name: natsCredentialsBinding("shared"),
      kind: "secret",
      purpose: "shared",
    });
    expect(
      natsQueue({
        servers,
        mode: "per-topic",
        auth: "token",
        secret: variable("nats_token"),
      })
        .infra.bindings.filter((b) => b.kind === "secret")
        .map((b) => b.purpose),
    ).toEqual(["ingest", "archive_project", "notifications"]);
    expect(byId.config).toMatchObject({ secretDelivery: "identifier" });
    const byValue = natsQueue({
      servers,
      auth: "creds",
      secret: env("NATS_CREDS"),
    });
    expect(byValue.config).toMatchObject({ secretDelivery: "value" });
    expect(byValue.infra.bindings.at(-1)).toMatchObject({
      secretDelivery: "value",
    });
  });
  it("rejects a credential that does not match the auth mode", () => {
    expect(() => natsQueue({ servers, auth: "token" } as never)).toThrow(
      "requires a secret",
    );
    expect(() => natsQueue({ servers, secret: variable("x") })).toThrow(
      '"none" takes no secret',
    );
  });
  it("validates the config", () => {
    expect(() => configSchema.parse({ servers: ["http://x"] })).toThrow();
    expect(() => configSchema.parse({ servers: [] })).toThrow();
    expect(() =>
      configSchema.parse({ servers, streamPrefix: "a.b" }),
    ).toThrow();
    expect(() => configSchema.parse({ servers, extra: 1 })).toThrow();
  });
});
