import { describe, expect, it } from "vitest";
import { routerFetch, testContext } from "./testing.mjs";
import { check, plant, ttlPolicy, watch } from "./ttl.mjs";

function setup(deleteAfterMs, flags = {}) {
  let saved;
  let clock;
  const fetch = routerFetch([
    [
      "GET",
      /collectionGroups\/kv\/fields\/expireAt$/,
      () => ({ body: { ttlConfig: { state: "ACTIVE" } } }),
    ],
    ["PATCH", /documents\/kv\/g8-ttl-lag-abc123$/, () => ({ body: {} })],
    [
      "GET",
      /documents\/kv\/g8-ttl-lag-abc123$/,
      () => (clock() >= deleteAfterMs ? { status: 404 } : { body: {} }),
    ],
  ]);
  return testContext({
    fetch,
    flags,
    deps: {
      readState: async () => {
        if (!saved) throw new Error("none");
        return saved;
      },
      writeState: async (_path, text) => {
        saved = text;
      },
    },
  }).then((t) => {
    clock = () => t.ctx.clock.now();
    return t;
  });
}

describe("ttl probe", () => {
  it("checks the policy and plants without printing a value", async () => {
    const t = await setup(Infinity);
    await ttlPolicy(t.ctx);
    await plant(t.ctx);
    expect(t.ctx.report.summary().fail).toBe(0);
    expect(t.output()).toContain("PASS TTL document planted");
  });
  it("skips while the document exists and brackets the lag once it is gone", async () => {
    const t = await setup(50 * 60_000);
    await plant(t.ctx);
    await t.ctx.clock.sleep(20 * 60_000);
    expect(await check(t.ctx)).toBe(false);
    expect(t.output()).toContain(
      "SKIP TTL deletion: the document still exists 20 minutes",
    );
    await t.ctx.clock.sleep(40 * 60_000);
    expect(await check(t.ctx)).toBe(true);
    expect(t.output()).toContain("lag between 20 and 60 minutes");
  });
  it("skips without a planted document", async () => {
    const none = await testContext({
      fetch: routerFetch([]),
      deps: {
        readState: async () => {
          throw new Error("x");
        },
      },
    });
    expect(await check(none.ctx)).toBe(false);
    expect(none.output()).toContain("SKIP TTL deletion: no planted");
  });
  it("watches until the deletion or the limit", async () => {
    const t = await setup(12 * 60_000, { minutes: "30", interval: "300" });
    await plant(t.ctx);
    await watch(t.ctx);
    expect(t.output()).toContain("PASS TTL deleted");
    expect(t.output()).not.toContain("SKIP");
    const late = await setup(Infinity, { minutes: "10", interval: "300" });
    await plant(late.ctx);
    await watch(late.ctx);
    expect(late.output()).toContain("SKIP TTL deletion");
  });
});
