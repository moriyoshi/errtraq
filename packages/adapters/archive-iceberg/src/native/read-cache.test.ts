import { describe, expect, it } from "vitest";
import { ReadCache } from "./read-cache.js";

describe("ReadCache", () => {
  const value =
    (v: string, size = 1) =>
    async () => ({
      value: v,
      bytes: () => size,
    });

  it("loads a key once, and concurrent misses share the load", async () => {
    const cache = new ReadCache({ maxBytes: 100, ttlMs: 1000 });
    let loads = 0;
    const load = async () => {
      loads++;
      await Promise.resolve();
      return { value: "a", bytes: () => 1 };
    };
    expect(
      await Promise.all([cache.get("k", load), cache.get("k", load)]),
    ).toEqual(["a", "a"]);
    expect(await cache.get("k", load)).toBe("a");
    expect(loads).toBe(1);
  });

  it("keeps no failed load", async () => {
    const cache = new ReadCache({ maxBytes: 100, ttlMs: 1000 });
    await expect(
      cache.get("k", async () => {
        throw new Error("down");
      }),
    ).rejects.toThrow("down");
    expect(await cache.get("k", value("b"))).toBe("b");
  });

  it("loads again after the age limit", async () => {
    let now = 0;
    const cache = new ReadCache({ maxBytes: 100, ttlMs: 1000, now: () => now });
    expect(await cache.get("k", value("old"))).toBe("old");
    now = 999;
    expect(await cache.get("k", value("new"))).toBe("old");
    now = 1000;
    expect(await cache.get("k", value("new"))).toBe("new");
  });

  it("evicts the least recently used past the byte bound, counting what an entry grew to", async () => {
    const cache = new ReadCache({ maxBytes: 10, ttlMs: 1000 });
    let grown = 4;
    await cache.get("a", async () => ({ value: "a", bytes: () => grown }));
    await cache.get("b", value("b", 4));
    await cache.get("a", value("a2")); // a is now the most recently used
    grown = 6;
    await cache.get("c", value("c", 1)); // 6 + 4 + 1 > 10: b goes, not a
    expect(cache.bytes()).toBe(7);
    expect(await cache.get("a", value("a3"))).toBe("a");
    expect(await cache.get("b", value("b2", 1))).toBe("b2");
  });
});
