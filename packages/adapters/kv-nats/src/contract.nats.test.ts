import { randomUUID } from "node:crypto";
import { InvalidCounterError } from "@moriyoshi/errtraq-core";
import { kvContract } from "@moriyoshi/errtraq-testing";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { afterAll, describe, expect, it } from "vitest";
import { create } from "./index.js";
import { connectKvTransport } from "./jetstream.js";
import { encodeKey } from "./keys.js";
import { NatsKV } from "./kv.js";
import type { KvTransport } from "./transport.js";

/**
 * Opt-in: ERRTRAQ_TEST_NATS=<nats://host:port> of a JetStream-enabled server (2.11 or later).
 * `pnpm test:nats-kv` starts a pinned container and sets it.
 */
const url = process.env.ERRTRAQ_TEST_NATS;
const closers: (() => Promise<void>)[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const freshBucket = () => `t${randomUUID().replaceAll("-", "").slice(0, 12)}`;
async function open(bucket = freshBucket(), overrides: object = {}) {
  const kv = await create({
    config: {
      servers: [url as string],
      bucket,
      storage: "memory",
      ...overrides,
    },
    bindings: {},
    dependencies: {},
  } as never);
  closers.push(() => kv.close());
  return kv;
}
async function transport(bucket: string): Promise<KvTransport> {
  const t = await connectKvTransport({
    servers: [url as string],
    auth: "none",
    bucket,
    storage: "memory",
    replicas: 1,
    provision: true,
  });
  closers.push(() => t.close());
  return t;
}

describe.skipIf(!url)(
  "kv-nats on a real JetStream server",
  { timeout: 30000 },
  () => {
    afterAll(async () => {
      await Promise.all(closers.map((close) => close()));
    });
    // The server owns the clock for real TTLs, so the contract's controllable-clock cases are
    // replaced by the real-time ones below.
    kvContract(() => open(), { skip: { ttl: true } });
    it("expires values at their TTL in real time and keeps permanent ones", async () => {
      const kv = await open();
      await kv.put("expiring", "v", { ttlSec: 0.4 });
      await kv.put("permanent", "p");
      expect(await kv.get("expiring")).toBe("v");
      await sleep(550);
      expect(await kv.get("expiring")).toBeNull();
      expect(await kv.get("permanent")).toBe("p");
    });
    it("has the server drop the message by its Nats-TTL (allow_msg_ttl is honoured)", async () => {
      const bucket = freshBucket();
      const kv = new NatsKV({ transport: await transport(bucket) });
      const raw = await transport(bucket);
      await kv.put("short", "v", { ttlSec: 1 });
      await kv.put("long", "v", { ttlSec: 60 });
      expect(await raw.get(encodeKey("short"))).not.toBeNull();
      await sleep(2500);
      // Read below the adapter: the message itself is gone, not merely judged expired.
      expect(await raw.get(encodeKey("short"))).toBeNull();
      expect((await raw.get(encodeKey("long")))?.expiresAt).toBeGreaterThan(
        Date.now(),
      );
    });
    it("applies the TTL on creation only", async () => {
      const kv = await open();
      expect(await kv.increment("c", 2, { ttlSec: 0.5 })).toBe(2);
      await sleep(150);
      // A live counter keeps its own expiry: this longer TTL must not extend it.
      expect(await kv.increment("c", 3, { ttlSec: 60 })).toBe(5);
      await sleep(450);
      expect(await kv.get("c")).toBeNull();
      expect(await kv.increment("c", 4, { ttlSec: 0.3 })).toBe(4);
      await sleep(450);
      expect(await kv.get("c")).toBeNull();
      await kv.increment("p", 1);
      await sleep(100);
      expect(await kv.get("p")).toBe("1");
    });
    it("clears a TTL when put has none", async () => {
      const kv = await open();
      await kv.put("k", "temporary", { ttlSec: 1 });
      await kv.put("k", "permanent");
      await sleep(2500);
      expect(await kv.get("k")).toBe("permanent");
    });
    it("increments atomically from two connections", async () => {
      const bucket = freshBucket();
      const [a, b] = [await open(bucket), await open(bucket)];
      const results = await Promise.all(
        Array.from({ length: 100 }, (_, index) =>
          (index % 2 ? a : b).increment("n", 1, { ttlSec: 60 }),
        ),
      );
      expect(new Set(results).size).toBe(100);
      expect(await a.get("n")).toBe("100");
    });
    it("refuses non-counters without changing the value", async () => {
      const kv = await open();
      await kv.put("k", "text", { ttlSec: 60 });
      await expect(kv.increment("k", 1)).rejects.toBeInstanceOf(
        InvalidCounterError,
      );
      expect(await kv.get("k")).toBe("text");
    });
    it("stores every key shape errtraq uses, and unusual characters", async () => {
      const kv = await open();
      const keys = [
        "bootstrap:project-id",
        "ingest-rate:3f2c1a:2900001",
        "alert:sent:rule-1:issue_9",
        "rate:charged:issue:1:42:2900001",
        `erasure-suppress/1/email/${"a".repeat(64)}`,
        "erasure-drain/1/er_01HZ",
        "alert/rule-1/issue_9/new-issue/0123",
        "a.b",
        "..",
        "a=b",
        "a b>*",
        "日本語😀",
        "x".repeat(1000),
      ];
      for (const [index, key] of keys.entries()) await kv.put(key, `v${index}`);
      for (const [index, key] of keys.entries())
        expect(await kv.get(key)).toBe(`v${index}`);
      await kv.delete(keys[0] as string);
      expect(await kv.get(keys[0] as string)).toBeNull();
      expect(await kv.get(keys[1] as string)).toBe("v1");
    });
    it("round-trips a value near max_payload and rejects one over it", async () => {
      const kv = await open();
      const big = "x".repeat(900_000);
      await kv.put("big", big);
      expect(await kv.get("big")).toBe(big);
      await expect(kv.put("big", "x".repeat(1_100_000))).rejects.toThrow(
        RangeError,
      );
    });
    it("creates the bucket as a KV-shaped stream and reports an unusable existing one", async () => {
      const bucket = freshBucket();
      await open(bucket);
      const nc = await connect({ servers: [url as string] });
      closers.push(() => nc.close());
      const jsm = await jetstreamManager(nc);
      const info = await jsm.streams.info(`KV_${bucket}`);
      expect(info.config).toMatchObject({
        subjects: [`$KV.${bucket}.>`],
        max_msgs_per_subject: 1,
        allow_msg_ttl: true,
        allow_direct: true,
      });
      // A bucket without per-message TTL cannot honour expiry: reported, not adopted.
      const bad = freshBucket();
      await jsm.streams.add({
        name: `KV_${bad}`,
        subjects: [`$KV.${bad}.>`],
        max_msgs_per_subject: 1,
      });
      await expect(open(bad)).rejects.toThrow("allow_msg_ttl");
      await expect(open(freshBucket(), { provision: false })).rejects.toThrow(
        "provisioning is off",
      );
    });
  },
);
