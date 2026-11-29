import { env, InvalidCounterError, variable } from "@moriyoshi/errtraq-core";
import {
  KVAccessDeniedError,
  KVError,
  KVInvalidKeyError,
  KVThrottledError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import { kvContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { FakeRedis } from "./fake.testing.js";
import { INCREMENT_SCRIPT, RedisKV } from "./kv.js";
import { RestTransport } from "./rest.js";
import { create } from "./runtime.js";
import {
  configSchema,
  infra,
  manifest,
  REDIS_SECRET_BINDING,
  redisKv,
} from "./stack.js";

const endpoint = "https://kv.example.test";
function setup(options: { keyPrefix?: string } = {}) {
  const fake = new FakeRedis();
  const kv = new RedisKV({
    transport: new RestTransport({
      endpoint,
      token: async () => fake.token,
      fetch: fake.fetch,
    }),
    ...options,
  });
  return { fake, kv };
}
let current = setup();
describe("kv-redis over REST (fetch fake)", () => {
  kvContract(
    async () => {
      current = setup();
      return current.kv;
    },
    { advance: (ms) => current.fake.advance(ms) },
  );
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(new URL("./stack.ts", import.meta.url));
  });
  it("increments in one EVAL request, creating the TTL once", async () => {
    const { fake, kv } = setup();
    expect(await kv.increment("c", 2, { ttlSec: 10 })).toBe(2);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.command).toEqual([
      "EVAL",
      INCREMENT_SCRIPT,
      1,
      "c",
      "2",
      "10000",
    ]);
    expect(fake.requests[0]?.authorization).toBe("Bearer test-token");
    fake.advance(5000);
    // A live counter keeps its own expiry.
    expect(await kv.increment("c", 3, { ttlSec: 100 })).toBe(5);
    fake.advance(5000);
    expect(await kv.get("c")).toBeNull();
    // Expired: a fresh counter takes the new TTL.
    expect(await kv.increment("c", 4, { ttlSec: 100 })).toBe(4);
    fake.advance(99_999);
    expect(await kv.get("c")).toBe("4");
    fake.advance(1);
    expect(await kv.get("c")).toBeNull();
  });
  it("leaves a non-counter and its TTL untouched, and refuses an overflow", async () => {
    const { fake, kv } = setup();
    await kv.put("k", "text", { ttlSec: 50 });
    await expect(kv.increment("k", 1, { ttlSec: 1 })).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    fake.advance(49_999);
    expect(await kv.get("k")).toBe("text");
    fake.advance(1);
    expect(await kv.get("k")).toBeNull();
    await kv.put("big", "9007199254740990");
    await expect(kv.increment("big", 2)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(await kv.get("big")).toBe("9007199254740990");
    expect(await kv.increment("big", 1)).toBe(9007199254740991);
    for (const by of [1.5, Number.NaN, 2 ** 60])
      await expect(kv.increment("x", by)).rejects.toBeInstanceOf(
        InvalidCounterError,
      );
  });
  it("maps a leading-zero counter to InvalidCounterError through the server's own error", async () => {
    const { kv } = setup();
    await kv.put("z", "007");
    await expect(kv.increment("z", 1)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(await kv.get("z")).toBe("007");
  });
  it("lets an overwrite reset a counter and drop its TTL", async () => {
    const { fake, kv } = setup();
    await kv.increment("c", 5, { ttlSec: 10 });
    await kv.put("c", "1");
    fake.advance(60_000);
    expect(await kv.get("c")).toBe("1");
    expect(await kv.increment("c", 1)).toBe(2);
  });
  it("treats a zero TTL as already expired and rounds fractions up to milliseconds", async () => {
    const { fake, kv } = setup();
    await kv.put("a", "v", { ttlSec: 0 });
    expect(await kv.get("a")).toBeNull();
    await kv.put("b", "v", { ttlSec: 0.0005 });
    expect(fake.requests.at(-1)?.command).toEqual(["SET", "b", "v", "PX", 1]);
    await expect(kv.put("c", "v", { ttlSec: -1 })).rejects.toBeInstanceOf(
      RangeError,
    );
  });
  it("increments in parallel and applies the key prefix", async () => {
    const { fake, kv } = setup({ keyPrefix: "p:" });
    const results = await Promise.all(
      Array.from({ length: 20 }, () => kv.increment("n", 1)),
    );
    expect(new Set(results).size).toBe(20);
    expect(fake.data.has("p:n")).toBe(true);
    expect(await kv.get("n")).toBe("20");
  });
  it("accepts a 2048-byte key and rejects anything larger or malformed", async () => {
    const { kv } = setup();
    const key = "k".repeat(2048);
    await kv.put(key, "v");
    expect(await kv.get(key)).toBe("v");
    for (const bad of ["", "k".repeat(2049), "\ud800", "é".repeat(1025)])
      await expect(kv.get(bad)).rejects.toBeInstanceOf(KVInvalidKeyError);
  });
  it("maps HTTP and reply failures to the KV errors", async () => {
    const { fake, kv } = setup();
    for (const [failure, type] of [
      [{ status: 401 }, KVAccessDeniedError],
      [{ status: 429 }, KVThrottledError],
      [{ status: 503 }, KVUnavailableError],
      [
        {
          status: 400,
          body: { error: "WRONGPASS invalid username-password pair" },
        },
        KVAccessDeniedError,
      ],
      [
        {
          status: 400,
          body: { error: "LOADING Redis is loading the dataset" },
        },
        KVUnavailableError,
      ],
      [{ status: 400, body: { error: "ERR something else" } }, KVError],
    ] as const) {
      fake.failWith.push(failure);
      await expect(kv.get("k")).rejects.toBeInstanceOf(type);
    }
    const down = new RedisKV({
      transport: new RestTransport({
        endpoint,
        token: async () => "t",
        fetch: async () => {
          throw new TypeError("network");
        },
      }),
    });
    await expect(down.get("k")).rejects.toBeInstanceOf(KVUnavailableError);
    const denied = new RedisKV({
      transport: new RestTransport({
        endpoint,
        token: async () => {
          throw new Error("no secret");
        },
        fetch: fake.fetch,
      }),
    });
    await expect(denied.get("k")).rejects.toBeInstanceOf(KVAccessDeniedError);
  });
  it("never leaks the token into an error", async () => {
    const { fake, kv } = setup();
    fake.failWith.push({ status: 401 });
    const error = await kv.get("k").catch((e: unknown) => e);
    expect(
      JSON.stringify(error, Object.getOwnPropertyNames(error)),
    ).not.toContain("test-token");
  });
});
describe("kv-redis selection and create", () => {
  it("accepts a REST or TCP configuration and rejects anything else", () => {
    const rest = { transport: "rest", endpoint, secretDelivery: "identifier" };
    expect(configSchema.parse(rest)).toEqual(rest);
    expect(configSchema.parse({ transport: "tcp" })).toEqual({
      transport: "tcp",
      secretDelivery: "identifier",
    });
    for (const bad of [
      {},
      { transport: "rest" },
      { transport: "rest", endpoint: "ftp://x.test" },
      { transport: "rest", endpoint: "not a url" },
      { transport: "tcp", endpoint },
      { transport: "udp" },
      { transport: "rest", endpoint, token: "inline-secret" },
    ])
      expect(configSchema.safeParse(bad).success).toBe(false);
  });
  it("declares a KV adapter with no Terraform module", () => {
    expect(manifest).toMatchObject({
      id: "kv-redis",
      kind: "kv",
      runtimes: ["node", "workers"],
    });
    expect(infra.module).toEqual({
      provider: "local",
      component: "kv-redis",
      outputs: {},
    });
    const rest = redisKv({
      transport: "rest",
      endpoint,
      secret: variable("token_secret"),
    });
    expect(rest).toMatchObject({
      existing: {},
      runtimeModule: "@moriyoshi/errtraq-kv-redis/runtime",
      manifest: { runtimes: ["node", "workers"] },
      config: { transport: "rest", endpoint, secretDelivery: "identifier" },
    });
    expect(rest.infra.bindings).toEqual([
      expect.objectContaining({ name: REDIS_SECRET_BINDING, kind: "secret" }),
    ]);
    const tcp = redisKv({ transport: "tcp", secret: env("REDIS_URL") });
    expect(tcp).toMatchObject({
      runtimeModule: "@moriyoshi/errtraq-kv-redis/tcp",
      manifest: { runtimes: ["node"] },
      config: { transport: "tcp", secretDelivery: "value" },
    });
    expect(tcp.infra.bindings[0]).toMatchObject({ secretDelivery: "value" });
  });
  it("rejects a literal secret and a generation-time reference", () => {
    for (const secret of ["literal", { transport: 1 }] as unknown[])
      expect(() => redisKv({ transport: "tcp", secret } as never)).toThrow();
  });
  it("reads the token lazily from the secret source and builds the REST KV", async () => {
    const fake = new FakeRedis("resolved");
    const reads: string[] = [];
    const kv = create(
      {
        config: { transport: "rest", endpoint, secretDelivery: "identifier" },
        bindings: { [REDIS_SECRET_BINDING]: "secret-id" },
        dependencies: {},
        secretSource: {
          read: async (id) => {
            reads.push(id);
            return "resolved";
          },
        },
      },
      { fetch: fake.fetch },
    );
    expect(reads).toEqual([]);
    await kv.put("a", "1");
    await kv.get("a");
    expect(reads).toEqual(["secret-id"]);
    expect(fake.requests[0]?.authorization).toBe("Bearer resolved");
  });
  it("uses a value-delivered secret as the token and refuses to start without a binding", async () => {
    const fake = new FakeRedis("direct");
    const kv = create(
      {
        config: { transport: "rest", endpoint, secretDelivery: "value" },
        bindings: { [REDIS_SECRET_BINDING]: "direct" },
        dependencies: {},
      },
      { fetch: fake.fetch },
    );
    await kv.put("a", "1");
    expect(await kv.get("a")).toBe("1");
    expect(() =>
      create({
        config: { transport: "rest", endpoint, secretDelivery: "value" },
        bindings: {},
        dependencies: {},
      }),
    ).toThrow("Missing Redis binding");
    expect(() =>
      create({
        config: { transport: "rest", endpoint, secretDelivery: "identifier" },
        bindings: { [REDIS_SECRET_BINDING]: "id" },
        dependencies: {},
      }),
    ).toThrow("secret source");
    expect(() =>
      create({
        config: { transport: "tcp", secretDelivery: "value" },
        bindings: {},
        dependencies: {},
      }),
    ).toThrow("tcp");
  });
});
