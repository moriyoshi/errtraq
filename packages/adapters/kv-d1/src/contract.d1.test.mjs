import { InvalidCounterError } from "@moriyoshi/errtraq-core";
import { FakeClock, kvContract } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it } from "vitest";
import { createD1Proxy } from "../../../../scripts/d1-proof/d1-proxy.mjs";
import { create } from "./runtime.ts";

const opened = [];
const accountId = "0123456789abcdef0123456789abcdef";
// Opt-in: `pnpm test:d1` starts Miniflare and sets ERRTRAQ_D1=1.
describe.skipIf(process.env.ERRTRAQ_D1 !== "1")("D1 KV", () => {
  afterEach(async () => {
    for (const db of opened.splice(0)) await db.dispose();
  });
  const clock = new FakeClock();
  const open = async (options = {}) => {
    const binding = createD1Proxy();
    opened.push(binding);
    const kv = create({
      config: { accountId },
      bindings: { ERRTRAQ_KV_D1: binding, clock },
      dependencies: {},
      topics: {},
      ...options,
    });
    await kv.migrate();
    return { kv, binding };
  };
  const rows = async (binding, where = "1=1") =>
    (
      await binding
        .prepare(`SELECT key, value, expires_ms FROM errtraq_kv WHERE ${where}`)
        .all()
    ).results;
  kvContract(async () => (await open()).kv, {
    clock,
    advance: (ms) => clock.advance(ms),
  });
  it("totals exactly under 200 racing increments of one key", async () => {
    const { kv } = await open();
    const results = await Promise.all(
      Array.from({ length: 200 }, () => kv.increment("race", 1)),
    );
    expect(new Set(results).size).toBe(200);
    expect(Math.max(...results)).toBe(200);
    expect(await kv.get("race")).toBe("200");
  });
  it("keeps independent keys independent while racing mixed operations", async () => {
    const { kv } = await open();
    await Promise.all([
      ...Array.from({ length: 40 }, () => kv.increment("a", 2)),
      ...Array.from({ length: 40 }, () => kv.increment("b", -1)),
      ...Array.from({ length: 10 }, (_, i) => kv.put(`p${i}`, String(i))),
    ]);
    expect(await kv.get("a")).toBe("80");
    expect(await kv.get("b")).toBe("-40");
    expect(await kv.get("p9")).toBe("9");
  });
  it("makes migrate idempotent and concurrent-safe", async () => {
    const { kv, binding } = await open();
    await Promise.all([kv.migrate(), kv.migrate()]);
    await kv.migrate();
    expect(
      (
        await binding
          .prepare("SELECT version FROM errtraq_kv_schema_version")
          .all()
      ).results,
    ).toEqual([{ version: 1 }]);
  });
  it("rejects an unsupported newer schema version", async () => {
    const { kv, binding } = await open();
    await binding
      .prepare("INSERT INTO errtraq_kv_schema_version (version) VALUES (99)")
      .all();
    await expect(kv.migrate()).rejects.toThrow(/Unsupported KV schema/);
  });
  it("rejects invalid and overflowing stored values and leaves them unchanged", async () => {
    const { kv } = await open();
    for (const value of [
      "",
      "-",
      " 5",
      "5 ",
      "+5",
      "1e3",
      "1.0",
      "０",
      "abc",
      "9007199254740992",
      "-9007199254740992",
      "99999999999999999999999999",
    ]) {
      await kv.put("bad", value);
      await expect(kv.increment("bad", 1)).rejects.toBeInstanceOf(
        InvalidCounterError,
      );
      expect(await kv.get("bad")).toBe(value);
    }
    await kv.put("max", "9007199254740991");
    await expect(kv.increment("max", 1)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(await kv.get("max")).toBe("9007199254740991");
    expect(await kv.increment("max", -1)).toBe(9007199254740990);
    await kv.put("min", "-9007199254740991");
    await expect(kv.increment("min", -1)).rejects.toBeInstanceOf(
      InvalidCounterError,
    );
    expect(await kv.increment("min", 1)).toBe(-9007199254740990);
    for (const by of [1.5, Number.NaN, 2 ** 53, Number.POSITIVE_INFINITY])
      await expect(kv.increment("fresh", by)).rejects.toBeInstanceOf(
        InvalidCounterError,
      );
    expect(await kv.get("fresh")).toBeNull();
  });
  it("accepts counters the other adapters accept", async () => {
    const { kv } = await open();
    await kv.put("c", "-0");
    expect(await kv.increment("c", 1)).toBe(1);
    await kv.put("c", "0007");
    expect(await kv.increment("c", 3)).toBe(10);
    expect(await kv.increment("z", 0)).toBe(0);
    expect(await kv.get("z")).toBe("0");
  });
  it("applies the TTL only when the counter is created", async () => {
    const { kv } = await open();
    await kv.increment("ttl", 1, { ttlSec: 10 });
    clock.advance(5000);
    await kv.increment("ttl", 1, { ttlSec: 30 });
    expect(await kv.get("ttl")).toBe("2");
    clock.advance(5000);
    expect(await kv.get("ttl")).toBeNull();
    await kv.increment("forever", 1);
    await kv.increment("forever", 1, { ttlSec: 1 });
    clock.advance(10_000);
    expect(await kv.get("forever")).toBe("2");
  });
  it("restarts an expired counter at the boundary with the new TTL", async () => {
    const { kv, binding } = await open();
    await kv.increment("edge", 5, { ttlSec: 10 });
    clock.advance(9999);
    expect(await kv.increment("edge", 1, { ttlSec: 100 })).toBe(6);
    clock.advance(1);
    // Still the first counter's expiry: the second TTL was ignored.
    expect(await kv.get("edge")).toBeNull();
    // The row is still physically present; increment recreates it from `by`.
    expect(await rows(binding, "key='edge'")).toHaveLength(1);
    expect(await kv.increment("edge", 7, { ttlSec: 100 })).toBe(7);
    clock.advance(99_999);
    expect(await kv.get("edge")).toBe("7");
    clock.advance(1);
    expect(await kv.get("edge")).toBeNull();
    // An expired row holding garbage is replaced, not rejected.
    await kv.put("junk", "oops", { ttlSec: 1 });
    clock.advance(1000);
    expect(await kv.increment("junk", 3)).toBe(3);
    // And an expired row recreated without a TTL becomes permanent.
    await kv.increment("perm", 1, { ttlSec: 1 });
    clock.advance(1000);
    expect(await kv.increment("perm", 1)).toBe(1);
    clock.advance(10_000_000);
    expect(await kv.get("perm")).toBe("1");
  });
  it("honours logical expiry on get, put and delete before physical removal", async () => {
    const { kv, binding } = await open();
    await kv.put("x", "old", { ttlSec: 1 });
    clock.advance(1000);
    expect(await kv.get("x")).toBeNull();
    expect(await rows(binding, "key='x'")).toHaveLength(1);
    await kv.put("x", "new");
    expect(await kv.get("x")).toBe("new");
    clock.advance(10_000_000);
    expect(await kv.get("x")).toBe("new");
    await kv.put("y", "old", { ttlSec: 1 });
    clock.advance(1000);
    await kv.delete("y");
    expect(await rows(binding, "key='y'")).toHaveLength(0);
    await kv.put("z", "v", { ttlSec: 1 });
    await kv.put("z", "w");
    clock.advance(10_000_000);
    expect(await kv.get("z")).toBe("w");
  });
  it("removes expired rows on write, a bounded number at a time", async () => {
    const { kv, binding } = await open();
    for (let i = 0; i < 20; i++) await kv.put(`e${i}`, "v", { ttlSec: 1 });
    await kv.put("live", "v");
    clock.advance(1000);
    await kv.put("other", "v");
    expect(await rows(binding, "expires_ms IS NOT NULL")).toHaveLength(4);
    await kv.increment("other", 0).catch(() => {});
    await kv.put("another", "v");
    expect(await rows(binding, "expires_ms IS NOT NULL")).toHaveLength(0);
    expect(await kv.get("live")).toBe("v");
  });
  it("sweeps expired rows on demand, oldest first and never more than the limit", async () => {
    const { kv, binding } = await open();
    for (let i = 0; i < 40; i++)
      await kv.put(`s${i}`, "v", { ttlSec: 1 + (i % 2) });
    await kv.put("live", "v", { ttlSec: 100000 });
    await kv.put("forever", "v");
    clock.advance(2000);
    // Writes sweep 16 at a time; read the count back instead of assuming it.
    const before = (await rows(binding, "expires_ms IS NOT NULL")).length;
    expect(before).toBeGreaterThan(6);
    expect(await kv.sweepExpired(5)).toBe(5);
    expect(await rows(binding, "expires_ms IS NOT NULL")).toHaveLength(
      before - 5,
    );
    expect(await kv.sweepExpired()).toBe(before - 5 - 1);
    expect(await kv.sweepExpired()).toBe(0);
    expect(await kv.get("live")).toBe("v");
    expect(await kv.get("forever")).toBe("v");
    await expect(kv.sweepExpired(0)).rejects.toThrow(RangeError);
  });
  it("uses the expiry index for the sweep and the key index for the rest", async () => {
    const { binding } = await open();
    const plan = async (sql, ...values) =>
      JSON.stringify(
        (
          await binding
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .bind(...values)
            .all()
        ).results,
      );
    expect(
      await plan(
        "SELECT key FROM errtraq_kv WHERE expires_ms IS NOT NULL AND expires_ms<=? ORDER BY expires_ms LIMIT 16",
        1,
      ),
    ).toContain("errtraq_kv_expiry");
    expect(
      await plan("SELECT value FROM errtraq_kv WHERE key=?", "k"),
    ).toContain("sqlite_autoindex_errtraq_kv");
  });
  it("rejects invalid keys and TTLs", async () => {
    const { kv } = await open();
    for (const key of ["", "a".repeat(2049), "\ud800"])
      await expect(kv.get(key)).rejects.toThrow(/Invalid D1 KV key/);
    await expect(kv.put("k", "v", { ttlSec: -1 })).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(
      kv.increment("k", 1, { ttlSec: Number.NaN }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await kv.get("a".repeat(2048))).toBeNull();
  });
});
