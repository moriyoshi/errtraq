import { FACET_KEYS, statsIncrements } from "@moriyoshi/errtraq-core/store";
import type { Transaction } from "@moriyoshi/errtraq-firestore-rest";
import { describe, expect, it } from "vitest";
import { MAX_COMMIT_WRITES } from "./base.js";
import { compositeIndexes } from "./indexes.js";
import { infra } from "./stack.js";
import {
  bucketPath,
  facetPath,
  MAX_RECORD_WRITES,
  statsWrites,
  totalPath,
} from "./stats.js";

describe("Firestore statistics layout", () => {
  it("fits the conservative commit budget at the full record group width", async () => {
    expect(MAX_RECORD_WRITES).toBe(
      10 + 2 + 10 + 10 * FACET_KEYS.length + FACET_KEYS.length,
    );
    expect(MAX_RECORD_WRITES).toBeLessThanOrEqual(MAX_COMMIT_WRITES);
    const events = Array.from({ length: 10 }, (_, i) => ({
      receivedAt: new Date(Date.UTC(2026, 0, 1, i)).toISOString() as never,
      level: `level-${i}` as never,
      environment: `env-${i}`,
      release: `release-${i}`,
      tags: Object.fromEntries(
        FACET_KEYS.slice(3).map((key) => [key, `${key}-${i}`]),
      ),
    }));
    const tx = {
      batchGet: async (paths: readonly string[]) => paths.map(() => null),
    } as Transaction;
    const writes = await statsWrites(tx, "p", "i", statsIncrements(events));
    expect(writes).toHaveLength(MAX_RECORD_WRITES - 12);
    expect(new Set(writes.map((write) => write.path)).size).toBe(writes.length);
    expect(writes[0]).toMatchObject({
      fields: { expiresAt: { timestampValue: "2026-02-01T01:00:00.000Z" } },
    });
  });
  it("keeps buckets and distinct, safely hashed values under the issue", async () => {
    expect(bucketPath("p", "i", "2026-01-01T00:00:00.000Z")).toBe(
      "projects/p/issues/i/statsHours/2026-01-01T00:00:00.000Z",
    );
    expect(totalPath("p", "i", "level")).toBe(
      "projects/p/issues/i/statsFacetTotals/level",
    );
    const a = await facetPath("p", "i", "level", "a/b");
    expect(a).toMatch(/^projects\/p\/issues\/i\/statsFacets\/[0-9a-f]{64}$/);
    expect(a).not.toBe(await facetPath("p", "i", "level", "a"));
    expect(a).not.toBe(await facetPath("p", "i", "release", "a/b"));
  });
  it("declares the ordered facet index and the bucket TTL", () => {
    expect(compositeIndexes).toContainEqual({
      collection: "statsFacets",
      fields: [
        { field: "key", direction: "ASC" },
        { field: "count", direction: "DESC" },
        { field: "value", direction: "ASC" },
      ],
    });
    expect(
      infra.inputs({ projectId: "p", location: "us" }, {} as never),
    ).toMatchObject({
      ttl_policies: [
        { collection: "statsHours", field: "expiresAt" },
        { collection: "kv", field: "expireAt" },
      ],
    });
  });
});
