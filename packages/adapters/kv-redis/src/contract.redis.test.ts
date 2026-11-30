import { randomUUID } from "node:crypto";
import { InvalidCounterError } from "@moriyoshi/errtraq-core";
import {
  KVAccessDeniedError,
  KVInvalidKeyError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import { kvContract } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it } from "vitest";
import { RedisKV } from "./kv.js";
import { REDIS_SECRET_BINDING } from "./stack.js";
import { create, type TcpEndpoint, TcpTransport } from "./tcp.js";

// Opt-in: `pnpm test:redis` starts a Valkey container and sets ERRTRAQ_TEST_REDIS to its URL.
const url = process.env.ERRTRAQ_TEST_REDIS;
const opened: { close(): Promise<void> }[] = [];
function open(options: { url?: string; keyPrefix?: string } = {}) {
  const kv = create({
    config: {
      transport: "tcp",
      secretDelivery: "value",
      keyPrefix: options.keyPrefix ?? `t:${randomUUID()}:`,
    },
    bindings: { [REDIS_SECRET_BINDING]: options.url ?? url },
    dependencies: {},
  });
  opened.push(kv);
  return kv;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
describe.skipIf(!url)("kv-redis over TCP (Valkey)", () => {
  afterEach(async () => {
    for (const kv of opened.splice(0)) await kv.close();
  });
  // The server owns the clock, so the contract's controllable-clock TTL case is covered below.
  kvContract(async () => open(), { skip: { ttl: true } });
  it("expires values at their TTL in real time and keeps permanent ones", async () => {
    const kv = open();
    await kv.put("expiring", "v", { ttlSec: 0.3 });
    await kv.put("permanent", "p");
    expect(await kv.get("expiring")).toBe("v");
    await sleep(450);
    expect(await kv.get("expiring")).toBeNull();
    expect(await kv.get("permanent")).toBe("p");
  });
  it("applies the TTL on creation only, atomically with the increment", async () => {
    const kv = open();
    expect(await kv.increment("c", 2, { ttlSec: 0.4 })).toBe(2);
    await sleep(150);
    // A live counter keeps its own expiry: this longer TTL must not extend it.
    expect(await kv.increment("c", 3, { ttlSec: 60 })).toBe(5);
    await sleep(350);
    expect(await kv.get("c")).toBeNull();
    // Expired: the next increment starts again at `by` and takes the new TTL.
    expect(await kv.increment("c", 4, { ttlSec: 0.3 })).toBe(4);
    await sleep(450);
    expect(await kv.get("c")).toBeNull();
    // No TTL means permanent.
    await kv.increment("p", 1);
    await sleep(100);
    expect(await kv.get("p")).toBe("1");
  });
  it("increments atomically from two connections", async () => {
    const prefix = `t:${randomUUID()}:`;
    const [a, b] = [open({ keyPrefix: prefix }), open({ keyPrefix: prefix })];
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, index) =>
        (index % 2 ? a : b).increment("n", 1, { ttlSec: 60 }),
      ),
    );
    expect(new Set(results).size).toBe(200);
    expect(await a.get("n")).toBe("200");
  });
  it("rejects non-counters and unsafe sums without changing the value or its TTL", async () => {
    const kv = open();
    await kv.put("k", "text", { ttlSec: 60 });
    await expect(kv.increment("k", 1, { ttlSec: 1 })).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(await kv.get("k")).toBe("text");
    for (const value of [
      "",
      " 5 ",
      "0x10",
      "1.5",
      "007",
      "9007199254740993",
      "-9007199254740992",
      "99999999999999999999",
    ]) {
      await kv.put("c", value);
      await expect(kv.increment("c", 1)).rejects.toBeInstanceOf(
        InvalidCounterError,
      );
      expect(await kv.get("c")).toBe(value);
    }
    await kv.put("big", "9007199254740990");
    await expect(kv.increment("big", 2)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(await kv.get("big")).toBe("9007199254740990");
    expect(await kv.increment("big", 1)).toBe(9007199254740991);
    await expect(kv.increment("big", 1)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(await kv.increment("neg", -5)).toBe(-5);
    expect(await kv.increment("neg", 2)).toBe(-3);
  });
  it("lets an overwrite reset a counter and drop its TTL", async () => {
    const kv = open();
    await kv.increment("c", 5, { ttlSec: 0.3 });
    await kv.put("c", "1");
    await sleep(450);
    expect(await kv.get("c")).toBe("1");
    expect(await kv.increment("c", 1)).toBe(2);
  });
  it("round-trips empty, multi-byte and large values and large keys", async () => {
    const kv = open();
    const big = "あ𠮷".repeat(50_000);
    for (const value of ["", "日本語 𠮷", big]) {
      await kv.put("v", value);
      expect(await kv.get("v")).toBe(value);
    }
    const key = "k".repeat(2048);
    await kv.put(key, "x");
    expect(await kv.get(key)).toBe("x");
    await expect(kv.get("k".repeat(2049))).rejects.toBeInstanceOf(
      KVInvalidKeyError,
    );
  });
  it("reports an unreachable server as unavailable", async () => {
    const kv = open({ url: "redis://127.0.0.1:1" });
    await expect(kv.get("k")).rejects.toBeInstanceOf(KVUnavailableError);
  });
});

// The credentials-provider path: `pnpm test:redis` also starts Valkey servers whose only usable user
// is an ACL user (`default` is switched off), so every connection must AUTH through the provider.
// `ERRTRAQ_TEST_REDIS_ACL` is `host:port:user:password` of a standalone server and
// `ERRTRAQ_TEST_REDIS_CLUSTER` the same for a single-node cluster-mode server.
function acl(value: string | undefined) {
  if (!value) return undefined;
  const [host, port, user, password] = value.split(":") as [
    string,
    string,
    string,
    string,
  ];
  return { host, port: Number(port), user, password };
}
function viaProvider(
  server: NonNullable<ReturnType<typeof acl>>,
  options: {
    cluster: boolean;
    password?: string;
    maxAgeMs?: number;
    now?: () => number;
  },
) {
  const asked = { count: 0 };
  const endpoint = async (): Promise<TcpEndpoint> => ({
    host: server.host,
    port: server.port,
    // The test servers have no certificate; TLS and host names are covered by unit tests.
    tls: false,
    credentials: {
      type: "async-credentials-provider",
      credentials: async () => {
        asked.count++;
        return {
          username: server.user,
          password: options.password ?? server.password,
        };
      },
    },
  });
  const transport = new TcpTransport({
    endpoint,
    cluster: options.cluster,
    ...(options.maxAgeMs === undefined ? {} : { maxAgeMs: options.maxAgeMs }),
    ...(options.now ? { now: options.now } : {}),
  });
  opened.push(transport);
  return {
    asked,
    transport,
    kv: new RedisKV({ transport, keyPrefix: `t:${randomUUID()}:` }),
  };
}
for (const [label, server, cluster] of [
  [
    "ACL user via a credentials provider",
    acl(process.env.ERRTRAQ_TEST_REDIS_ACL),
    false,
  ],
  [
    "cluster client, ACL user via a credentials provider",
    acl(process.env.ERRTRAQ_TEST_REDIS_CLUSTER),
    true,
  ],
] as const) {
  describe.skipIf(!server)(`kv-redis over TCP: ${label}`, () => {
    const target = server as NonNullable<typeof server>;
    afterEach(async () => {
      for (const kv of opened.splice(0)) await kv.close();
    });
    kvContract(async () => viaProvider(target, { cluster }).kv, {
      skip: { ttl: true },
    });
    it("runs the counter script and TTLs through the provider", async () => {
      const { kv } = viaProvider(target, { cluster });
      expect(await kv.increment("c", 2, { ttlSec: 0.3 })).toBe(2);
      expect(await kv.increment("c", 3, { ttlSec: 60 })).toBe(5);
      await sleep(450);
      expect(await kv.get("c")).toBeNull();
    });
    it("is refused with a wrong token as access denied, and asks again next time", async () => {
      const { kv, asked } = viaProvider(target, {
        cluster,
        password: "wrong",
      });
      await expect(kv.get("k")).rejects.toBeInstanceOf(KVAccessDeniedError);
      await expect(kv.get("k")).rejects.toBeInstanceOf(KVAccessDeniedError);
      expect(asked.count).toBeGreaterThanOrEqual(2);
    });
    it("recycles the connection and asks the provider again", async () => {
      let clock = 0;
      const { kv, asked } = viaProvider(target, {
        cluster,
        maxAgeMs: 1000,
        now: () => clock,
      });
      await kv.put("a", "1");
      const before = asked.count;
      clock = 1000;
      expect(await kv.get("a")).toBe("1");
      expect(asked.count).toBeGreaterThan(before);
    });
  });
}
