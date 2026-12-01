import { describe, expect, it } from "vitest";
import { alertFrequencyKey, alertSentKey } from "./alerts.js";
import { ERASURE_DRAIN_PREFIX, ERASURE_SUPPRESSION_PREFIX } from "./erasure.js";
import { durableKvOf, KV_KEY_FAMILIES, kvGroupOf } from "./kv-groups.js";
import type { KV } from "./ports.js";

describe("KV key families", () => {
  it("classifies the erasure and counter families as durable", () => {
    expect(kvGroupOf(`${ERASURE_SUPPRESSION_PREFIX}abc`)).toBe("durable");
    expect(kvGroupOf(`${ERASURE_DRAIN_PREFIX}1/e`)).toBe("durable");
    expect(kvGroupOf("bootstrap:project-id")).toBe("durable");
    expect(kvGroupOf("bootstrap/dsn")).toBe("durable");
  });
  it("classifies throttles, window counters and markers as volatile", () => {
    for (const key of [
      "ingest-rate:key:1",
      "rate:issue:1:2:3",
      "rate:dropped:1:2:3",
      "rate:charged:new:1:e:3",
      "rate:outcome:new:1:e:3",
      alertSentKey("r", "i"),
      alertFrequencyKey("r", "i", 5),
      "errtraq/ready",
    ])
      expect(kvGroupOf(key)).toBe("volatile");
  });
  it("refuses a key no family claims", () => {
    expect(() => kvGroupOf("something:new")).toThrow(/Unclassified/);
  });
  it("has no overlapping prefixes with different groups", () => {
    for (const a of KV_KEY_FAMILIES)
      for (const b of KV_KEY_FAMILIES)
        if (a !== b && a.prefix.startsWith(b.prefix))
          expect(a.group).toBe(b.group);
  });
});
describe("durableKvOf", () => {
  const kv = { id: "kv" } as unknown as KV;
  const durable = { id: "durable" } as unknown as KV;
  const facet = { id: "store-facet" } as unknown as KV;
  it("prefers durableKv and falls back to the store's KV facet, never to kv", () => {
    expect(durableKvOf({ durableKv: durable, store: { kv: facet } })).toBe(
      durable,
    );
    expect(durableKvOf({ store: { kv: facet } })).toBe(facet);
    expect(durableKvOf({ durableKv: durable })).toBe(durable);
    expect(durableKvOf({ ...{ kv }, store: { kv: facet } })).toBe(facet);
    expect(durableKvOf({})).toBeUndefined();
  });
});
