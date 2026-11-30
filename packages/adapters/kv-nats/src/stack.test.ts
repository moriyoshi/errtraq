import { env, variable } from "@moriyoshi/errtraq-core";
import {
  KVAccessDeniedError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import {
  NoRespondersError,
  PermissionViolationError,
  TimeoutError,
} from "@nats-io/transport-node";
import { describe, expect, it } from "vitest";
import { assertStackHelper } from "../../../../scripts/adapter-stack-check.js";
import local from "../../../../stacks/local-nats-kv.js";
import { mapNatsError } from "./errors.js";
import {
  configSchema,
  NATS_KV_BUCKET_BINDING,
  NATS_KV_CREDENTIALS_BINDING,
  natsKv,
} from "./stack.js";

const servers = ["nats://nats.internal:4222"];

describe("kv-nats in a stack", () => {
  it("validates the stack helper without importing runtime code", async () => {
    await assertStackHelper(
      natsKv({ servers }),
      new URL("./stack.ts", import.meta.url),
    );
  });
  it("describes an existing service: no module outputs, a bucket binding and no secret", () => {
    const selection = natsKv({ servers, bucket: "mine" });
    expect(selection.existing).toEqual({});
    expect(selection.infra.module.outputs).toEqual({});
    expect(selection.infra.bindings).toEqual([
      {
        name: NATS_KV_BUCKET_BINDING,
        kind: "env",
        purpose: "primary",
        value: "mine",
      },
    ]);
    expect(selection.manifest.runtimes).toEqual(["node"]);
    expect(selection.manifest.adapterAuthorization).toBeUndefined();
    expect(selection.runtimeModule).toBe("@moriyoshi/errtraq-kv-nats");
  });
  it("needs a long-lived process unless the operator declares the server reachable", () => {
    expect(natsKv({ servers }).manifest.requires).toEqual([
      "long-lived-process",
    ]);
    expect(
      natsKv({ servers, reachableFromFunctions: true }).manifest.requires,
    ).toEqual([]);
  });
  it("delivers a credential as a secret binding, by identifier or by value", () => {
    const byId = natsKv({
      servers,
      auth: "token",
      secret: variable("nats_token"),
    });
    expect(byId.infra.bindings.at(-1)).toMatchObject({
      name: NATS_KV_CREDENTIALS_BINDING,
      kind: "secret",
    });
    expect(byId.config).toMatchObject({ secretDelivery: "identifier" });
    expect(byId.manifest.adapterAuthorization).toBe("secret-binding");
    const byValue = natsKv({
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
    expect(() => natsKv({ servers, auth: "token" } as never)).toThrow(
      "requires a secret",
    );
    expect(() => natsKv({ servers, secret: variable("x") })).toThrow(
      '"none" takes no secret',
    );
  });
  it("accepts references for the servers and validates the config", () => {
    expect(natsKv({ servers: [env("NATS_URL")] }).config).toMatchObject({
      servers: [{ name: "NATS_URL" }],
    });
    expect(() => configSchema.parse({ servers: ["http://x"] })).toThrow();
    expect(() => configSchema.parse({ servers: [] })).toThrow();
    expect(() => configSchema.parse({ servers, bucket: "a.b" })).toThrow();
    expect(() => configSchema.parse({ servers, extra: 1 })).toThrow();
    expect(configSchema.parse({ servers })).toMatchObject({
      bucket: "errtraq_kv",
      storage: "file",
      provision: true,
    });
  });
  it("is used by the standalone example stack", () => {
    expect((local.kv as { manifest: { id: string } }).manifest.id).toBe(
      "kv-nats",
    );
  });
});

describe("kv-nats error mapping of NATS client errors", () => {
  it("maps unreachable servers to KVUnavailableError, ambiguous for a write", () => {
    for (const error of [new NoRespondersError("x"), new TimeoutError()]) {
      const read = mapNatsError(error, false) as KVUnavailableError;
      expect(read).toBeInstanceOf(KVUnavailableError);
      expect(read.ambiguous).toBe(false);
      expect((mapNatsError(error, true) as KVUnavailableError).ambiguous).toBe(
        true,
      );
    }
  });
  it("maps permission violations to KVAccessDeniedError without leaking the subject", () => {
    const mapped = mapNatsError(
      new PermissionViolationError("denied", "publish", "$KV.secret.k"),
      true,
    );
    expect(mapped).toBeInstanceOf(KVAccessDeniedError);
    expect(mapped.message).not.toContain("secret");
  });
});
