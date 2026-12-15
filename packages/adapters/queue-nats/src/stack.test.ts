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
import localNats from "../../../../stacks/local-nats.js";
import { natsTlsOptions } from "./jetstream.js";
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

describe("queue-nats tls files", () => {
  const tlsServers = ["tls://nats.internal:4222"];
  it("accepts and refuses the config forms", () => {
    expect(
      natsQueue({
        servers: tlsServers,
        tls: { caPath: "/ca.pem", certPath: "/c.pem", keyPath: "/k.pem" },
      }).config,
    ).toMatchObject({ tls: { caPath: "/ca.pem", keyPath: "/k.pem" } });
    expect(
      configSchema.parse({ servers: tlsServers, tls: { caPath: "/ca" } }),
    ).toMatchObject({ tls: { caPath: "/ca" } });
    expect(() =>
      configSchema.parse({ servers: tlsServers, tls: { certPath: "/c" } }),
    ).toThrow("together");
    expect(() =>
      configSchema.parse({ servers: tlsServers, tls: { keyPath: "/k" } }),
    ).toThrow("together");
    expect(() =>
      configSchema.parse({ servers: tlsServers, tls: { x: "y" } }),
    ).toThrow();
    expect(() =>
      configSchema.parse({ servers, tls: { caPath: "/ca" } }),
    ).toThrow("tls:// server");
  });
  it("puts the paths in the client connect options", () => {
    expect(natsTlsOptions({ servers: tlsServers })).toEqual({ tls: {} });
    expect(natsTlsOptions({ servers })).toEqual({});
    expect(
      natsTlsOptions({
        servers: tlsServers,
        tls: { caPath: "/ca", certPath: "/c", keyPath: "/k" },
      }),
    ).toEqual({ tls: { caFile: "/ca", certFile: "/c", keyFile: "/k" } });
  });
});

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
  it("accepts grouped recording on a long-lived platform: the record queue is its own, serialized per key", () => {
    expect(issues(localNats)).toEqual([]);
    expect(localNats.recordMode).toBe("grouped");
    // Without the record role the stack is refused, never silently direct.
    expect(
      issues({
        ...withQueue(local, natsQueue({ servers })),
        recordMode: "grouped",
      } as StackConfig).join("\n"),
    ).toContain("Grouped recording requires the record role");
    const selection = natsQueue({ servers });
    expect(selection.manifest.capabilities.grouping).toBe("per-key-serial");
    expect(selection.infra.topics?.routes.record).toEqual({
      physical: "record",
      producerBinding: natsStreamBinding("record"),
      grouping: "per-key-serial",
    });
    expect(selection.infra.topics?.settings?.record).toEqual({
      batchSize: 1,
      dlq: { enabled: true, maxReceiveCount: 5 },
    });
    // Only the record queue is serialized; no other topic shares its physical queue.
    for (const [topic, route] of Object.entries(
      selection.infra.topics?.routes ?? {},
    ))
      if (topic !== "record") {
        expect(route.grouping).toBeUndefined();
        expect(route.physical).not.toBe("record");
      }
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
      {
        name: natsStreamBinding("record"),
        kind: "env",
        purpose: "record",
        value: "errtraq_record",
      },
    ]);
    expect(selection.infra.topics?.routes.ingest.producerBinding).toBe(
      natsStreamBinding("shared"),
    );
    expect(selection.infra.topics?.settings?.shared).toEqual({
      batchSize: 10,
      dlq: { enabled: true, maxReceiveCount: 5 },
    });
  });
  it("delivers a credential as a secret binding, by identifier or by value", () => {
    const byId = natsQueue({
      servers,
      auth: "token",
      secret: variable("nats_token"),
    });
    expect(byId.infra.bindings).toHaveLength(4);
    expect(byId.infra.bindings[2]).toMatchObject({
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
    ).toEqual(["ingest", "archive_project", "notifications", "record"]);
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
  it("bounds the partition count", () => {
    expect(configSchema.parse({ servers }).groupPartitions).toBe(16);
    expect(() => configSchema.parse({ servers, groupPartitions: 0 })).toThrow();
    expect(() =>
      configSchema.parse({ servers, groupPartitions: 257 }),
    ).toThrow();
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
