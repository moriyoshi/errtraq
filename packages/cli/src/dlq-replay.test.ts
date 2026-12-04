import { describe, expect, it } from "vitest";
import {
  type DeadLetterSource,
  formatReplay,
  QueueServiceError,
  replayDeadLetters,
} from "./dlq-replay.js";

/** An in-memory dead-letter queue and source queue that records every call in order. */
function memory(
  options: { fail?: "send" | "throw" | "remove" | "lease" } = {},
) {
  const deadLetters = Array.from({ length: 7 }, (_, i) => `m${i}`);
  const leased = new Set<string>();
  const source: string[] = [];
  const calls: string[] = [];
  const queue: DeadLetterSource<string> = {
    description: "memory: dlq -> main",
    batchSize: 3,
    async peek(limit) {
      calls.push("peek");
      const count = Math.min(deadLetters.length, limit);
      return { count, exact: count < limit, atLeast: count >= limit };
    },
    async lease(max) {
      calls.push("lease");
      if (options.fail === "lease")
        throw new QueueServiceError("Fake", "lease", 503);
      const batch = deadLetters.filter((m) => !leased.has(m)).slice(0, max);
      for (const m of batch) leased.add(m);
      return batch;
    },
    async resend(batch) {
      calls.push(`resend:${batch.join(",")}`);
      if (options.fail === "throw")
        throw new Error("network down: secret-host");
      if (options.fail === "send") return { sent: [], failed: batch };
      source.push(...batch);
      return { sent: batch, failed: [] };
    },
    async remove(batch) {
      calls.push(`remove:${batch.join(",")}`);
      if (options.fail === "remove") return batch.length;
      for (const m of batch) deadLetters.splice(deadLetters.indexOf(m), 1);
      return 0;
    },
    async release(batch) {
      calls.push(`release:${batch.join(",")}`);
      for (const m of batch) leased.delete(m);
    },
  };
  return { queue, deadLetters, source, calls };
}

describe("replayDeadLetters", () => {
  it("a dry run only counts: nothing is sent or removed", async () => {
    const world = memory();
    const report = await replayDeadLetters(world.queue, {
      max: 100,
      execute: false,
    });
    expect(report.found).toEqual({ count: 7, exact: true, atLeast: false });
    expect(report.moved).toBe(0);
    expect(world.calls).toEqual(["peek"]);
    expect(world.source).toEqual([]);
    expect(world.deadLetters).toHaveLength(7);
    expect(formatReplay(report)).toContain("Nothing was changed");
    expect(formatReplay(report)).toContain(
      "7 dead-lettered messages would be moved",
    );
  });

  it("execute re-sends every batch before removing it, and drains the queue", async () => {
    const world = memory();
    const report = await replayDeadLetters(world.queue, {
      max: 100,
      execute: true,
    });
    expect(report).toMatchObject({ moved: 7, duplicated: 0, returned: 0 });
    expect(report.failure).toBeUndefined();
    expect(world.source).toEqual(world.source.slice().sort());
    expect(world.source).toHaveLength(7);
    expect(world.deadLetters).toEqual([]);
    // For every batch the removal comes after its own send.
    for (const call of world.calls.filter((c) => c.startsWith("remove:"))) {
      const ids = call.slice("remove:".length);
      expect(world.calls.indexOf(`resend:${ids}`)).toBeLessThan(
        world.calls.indexOf(call),
      );
    }
  });

  it("stops at --max and leaves the rest", async () => {
    const world = memory();
    const report = await replayDeadLetters(world.queue, {
      max: 4,
      execute: true,
    });
    expect(report.moved).toBe(4);
    expect(world.source).toHaveLength(4);
    expect(world.deadLetters).toHaveLength(3);
  });

  it("a refused send leaves the message in the dead-letter queue and removes nothing", async () => {
    const world = memory({ fail: "send" });
    const report = await replayDeadLetters(world.queue, {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(report.returned).toBe(3);
    expect(report.failure).toBeDefined();
    expect(world.source).toEqual([]);
    expect(world.deadLetters).toHaveLength(7);
    expect(world.calls.some((c) => c.startsWith("remove:"))).toBe(false);
    expect(world.calls).toContain("release:m0,m1,m2");
  });

  it("a send that throws keeps the batch and never prints the error's own text", async () => {
    const world = memory({ fail: "throw" });
    const report = await replayDeadLetters(world.queue, {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(world.deadLetters).toHaveLength(7);
    expect(world.calls.some((c) => c.startsWith("remove:"))).toBe(false);
    expect(JSON.stringify(report)).not.toContain("secret-host");
    expect(formatReplay(report)).not.toContain("secret-host");
  });

  it("counts a message re-sent but not deleted as a duplicate to be sent again", async () => {
    const world = memory({ fail: "remove" });
    const report = await replayDeadLetters(world.queue, {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(report.duplicated).toBeGreaterThan(0);
    expect(world.source.length).toBeGreaterThan(0);
    expect(formatReplay(report)).toContain("sends them again");
  });

  it("reports a failing lease without moving anything", async () => {
    const world = memory({ fail: "lease" });
    const report = await replayDeadLetters(world.queue, {
      max: 100,
      execute: true,
    });
    expect(report.failure).toBe("Fake lease failed (HTTP 503)");
    expect(world.source).toEqual([]);
  });
});
