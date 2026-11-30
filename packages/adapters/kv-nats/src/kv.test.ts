import { InvalidCounterError } from "@moriyoshi/errtraq-core";
import {
  KVError,
  KVThrottledError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import { kvContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { assertServerVersion } from "./connect.js";
import { mapNatsError } from "./errors.js";
import { FakeKvServer } from "./fake.testing.js";
import { encodeKey } from "./keys.js";
import { NatsKV, serverTtlSec } from "./kv.js";

const immediate = () => Promise.resolve();
function setup(options: { casAttempts?: number; random?: () => number } = {}) {
  const fake = new FakeKvServer();
  const kv = new NatsKV({
    transport: fake,
    now: () => fake.now,
    sleep: immediate,
    ...options,
  });
  return { fake, kv };
}
let current = setup();
describe("kv-nats over the in-process JetStream KV fake", () => {
  kvContract(
    async () => {
      current = setup();
      return current.kv;
    },
    { advance: (ms) => current.fake.advance(ms) },
  );
});

describe("kv-nats TTL mapping", () => {
  it("rounds the server TTL up to whole seconds with a 1 s minimum", () => {
    expect(serverTtlSec(10_000, 0)).toBe(10);
    expect(serverTtlSec(10_001, 0)).toBe(11);
    expect(serverTtlSec(300, 0)).toBe(1);
    expect(serverTtlSec(1000, 0)).toBe(1);
    expect(serverTtlSec(0, 5)).toBe(1);
  });
  it("stores the exact logical expiry and a whole-second server TTL", async () => {
    const { fake, kv } = setup();
    fake.now = 1000;
    await kv.put("k", "v", { ttlSec: 0.3 });
    expect(fake.writes[0]?.options).toEqual({
      expiresAt: 1300,
      serverTtlSec: 1,
    });
    // Logical expiry is exact although the server keeps the message for a second.
    fake.advance(299);
    expect(await kv.get("k")).toBe("v");
    fake.advance(1);
    expect(await kv.get("k")).toBeNull();
    expect(fake.data.has(encodeKey("k"))).toBe(true);
  });
  it("lets the server collect the message by its own TTL", async () => {
    const { fake, kv } = setup();
    await kv.put("k", "v", { ttlSec: 5 });
    fake.advance(5000);
    expect(await kv.get("k")).toBeNull();
    expect(fake.data.has(encodeKey("k"))).toBe(false);
  });
  it("sends no TTL for a put without ttlSec, replacing a temporary value", async () => {
    const { fake, kv } = setup();
    await kv.put("k", "a", { ttlSec: 5 });
    await kv.put("k", "b");
    expect(fake.writes[1]?.options).toEqual({});
    fake.advance(60_000);
    expect(await kv.get("k")).toBe("b");
  });
  it("treats a zero TTL as already expired and rejects invalid ones", async () => {
    const { fake, kv } = setup();
    await kv.put("k", "a");
    await kv.put("k", "b", { ttlSec: 0 });
    expect(await kv.get("k")).toBeNull();
    expect(fake.writes).toHaveLength(1);
    await expect(kv.put("k", "b", { ttlSec: -1 })).rejects.toThrow(RangeError);
    await expect(kv.put("k", "b", { ttlSec: Number.NaN })).rejects.toThrow(
      RangeError,
    );
  });
  it("re-states the original expiry when a live counter is updated", async () => {
    const { fake, kv } = setup();
    expect(await kv.increment("c", 1, { ttlSec: 10 })).toBe(1);
    fake.advance(6500);
    expect(await kv.increment("c", 1, { ttlSec: 60 })).toBe(2);
    expect(fake.writes[1]?.options).toEqual({
      expectedRevision: 1,
      expiresAt: 10_000,
      serverTtlSec: 4,
    });
  });
});

describe("kv-nats compare-and-set counters", () => {
  it("creates with expected revision 0 and updates with the revision read", async () => {
    const { fake, kv } = setup();
    await kv.increment("c", 5);
    await kv.increment("c", 1);
    expect(fake.writes.map((write) => write.options.expectedRevision)).toEqual([
      0, 1,
    ]);
  });
  it("retries when a writer gets in first, then succeeds", async () => {
    const { fake, kv } = setup();
    let interfered = 0;
    fake.beforePut = (key) => {
      if (interfered++ < 3) {
        const stored = fake.data.get(key);
        // Another process increments between our read and our write.
        fake.data.set(key, {
          value: new TextEncoder().encode(
            String(
              Number(
                new TextDecoder().decode(stored?.value ?? new Uint8Array()),
              ) + 10 || 10,
            ),
          ),
          revision: (stored?.revision ?? 0) + 1000,
        });
      }
    };
    expect(await kv.increment("c", 1)).toBe(31);
    expect(interfered).toBe(4);
  });
  it("gives up with a clear error once the attempts are spent", async () => {
    const { fake, kv } = setup({ casAttempts: 3 });
    let bump = 0;
    fake.beforePut = (key) => {
      fake.data.set(key, {
        value: new TextEncoder().encode("1"),
        revision: 1000 + ++bump,
      });
    };
    const failure = await kv.increment("c", 1).catch((error) => error);
    expect(failure).toBeInstanceOf(KVThrottledError);
    expect(failure.providerCode).toBe("cas-exhausted");
    expect(bump).toBe(3);
  });
  it("gives up at the overall timeout, whatever the attempts left", async () => {
    const fake = new FakeKvServer();
    const kv = new NatsKV({
      transport: fake,
      now: () => fake.now,
      sleep: async (ms) => fake.advance(ms + 1000),
      overallTimeoutMs: 2500,
      random: () => 0.5,
    });
    fake.beforePut = (key) => {
      fake.data.set(key, {
        value: new TextEncoder().encode("1"),
        revision: Math.random() * 1e9,
      });
    };
    await expect(kv.increment("c", 1)).rejects.toBeInstanceOf(KVThrottledError);
  });
  it("replaces an expired entry the server has not collected, by its revision", async () => {
    const { fake, kv } = setup();
    await kv.increment("c", 5, { ttlSec: 1 });
    const stored = fake.data.get(encodeKey("c"));
    if (stored) stored.serverExpiresAt = undefined;
    fake.advance(1500);
    expect(await kv.increment("c", 2, { ttlSec: 10 })).toBe(2);
    expect(fake.writes[1]?.options.expectedRevision).toBe(1);
  });
  it("does not write when the counter is refused", async () => {
    const { fake, kv } = setup();
    await kv.put("c", "9007199254740991");
    await expect(kv.increment("c", 1)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    await expect(kv.increment("c", 1.5)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(fake.writes).toHaveLength(1);
  });
  it("rejects an oversized value before sending", async () => {
    const { fake, kv } = setup();
    fake.maxPayload = 4096;
    await expect(kv.put("k", "x".repeat(4096))).rejects.toThrow(RangeError);
    await kv.put("k", "x".repeat(1000));
  });
});

describe("kv-nats error mapping", () => {
  it("passes port errors through and wraps the rest", async () => {
    const error = new KVUnavailableError("down");
    expect(mapNatsError(error, true)).toBe(error);
    expect(mapNatsError(new Error("boom"), true).message).toBe("boom");
    expect(
      mapNatsError(new Error("nats: maximum payload exceeded"), true),
    ).toBeInstanceOf(KVError);
  });
});

describe("kv-nats server version check", () => {
  it("accepts 2.11 and later and rejects older servers", () => {
    for (const version of [
      "2.11.0",
      "2.12.15",
      "2.11.0-RC.1",
      "3.0.0",
      "2.20.1",
    ])
      expect(() => assertServerVersion(version)).not.toThrow();
    for (const version of ["2.10.29", "2.9.0", "1.4.1"])
      expect(() => assertServerVersion(version)).toThrow("2.11.0 or later");
    expect(() => assertServerVersion(undefined)).toThrow("Unrecognized");
  });
});
