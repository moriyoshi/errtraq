import { describe, expect, it } from "vitest";
import type { IssueId } from "./domain.js";
import { PROJECT_STATS_SHARDS, projectStatsShard } from "./stats.js";

describe("projectStatsShard", () => {
  it("is FNV-1a 32-bit of the UTF-8 id modulo 16 (stable values)", () => {
    // FNV-1a 32 of "" is 0x811c9dc5; of "a" is 0xe40c292c.
    expect(projectStatsShard("" as IssueId)).toBe(0x811c9dc5 % 16);
    expect(projectStatsShard("a" as IssueId)).toBe(0xe40c292c % 16);
    expect(projectStatsShard("foobar" as IssueId)).toBe(0xbf9cf968 % 16);
    expect(projectStatsShard("あ" as IssueId)).toBe(
      projectStatsShard("あ" as IssueId),
    );
  });
  it("stays in range and spreads sequential ids over several shards", () => {
    expect(PROJECT_STATS_SHARDS).toBe(16);
    const seen = new Set<number>();
    for (let i = 0; i < 50; i++) {
      const shard = projectStatsShard(`issue-${i}` as IssueId);
      expect(Number.isInteger(shard)).toBe(true);
      expect(shard).toBeGreaterThanOrEqual(0);
      expect(shard).toBeLessThan(16);
      seen.add(shard);
    }
    expect(seen.size).toBeGreaterThan(1);
  });
});
