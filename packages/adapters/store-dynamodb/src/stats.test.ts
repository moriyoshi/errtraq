import type { IssueId, ProjectId } from "@moriyoshi/errtraq-core";
import {
  PROJECT_STATS_SHARDS,
  projectStatsShard,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { partition } from "./keys.js";
import { type Driver, type Item, s } from "./repository-base.js";
import {
  bucketKey,
  planStats,
  projectBucketKey,
  projectBucketKeys,
  statsRepository,
} from "./stats.js";

const project = "p1" as ProjectId;

describe("project stats keys", () => {
  it("uses a reserved ~<n> issue segment under the HB| prefix", () => {
    expect(projectBucketKey(project, 0)).toBe(`${partition("HB", project)}|~0`);
    expect(projectBucketKey(project, 15)).toMatch(/^HB\|[0-9a-f]+!\|~15$/);
    expect(projectBucketKeys(project)).toHaveLength(PROJECT_STATS_SHARDS);
    expect(new Set(projectBucketKeys(project)).size).toBe(PROJECT_STATS_SHARDS);
    expect(() => projectBucketKey(project, 16)).toThrow(RangeError);
    expect(() => projectBucketKey(project, -1)).toThrow(RangeError);
  });
  it("cannot collide with any issue key: components are hex plus a terminator", () => {
    const reserved = new Set(projectBucketKeys(project));
    for (const id of ["~0", "~1", "0", "a", "issue-1", "~", "~15"])
      expect(reserved.has(bucketKey(project, id))).toBe(false);
    for (const key of reserved) expect(key.split("|")[2]).toMatch(/^~\d+$/);
    expect(bucketKey(project, "~3").split("|")[2]).toMatch(/^[0-9a-f]+!$/);
  });
});

function plan(issueId: string, hours: string[]) {
  const d = { table: "t" } as unknown as Driver;
  return planStats(d, project, issueId, {
    hours: hours.map((hour) => ({ hour: hour as never, count: 1 })),
    facets: [],
  });
}

describe("planStats project counter", () => {
  it("adds one shard update per distinct day, in the issue's shard", async () => {
    const { writes } = await plan("issue-a", [
      "2026-01-01T01:00:00.000Z",
      "2026-01-01T05:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    ]);
    const keys = writes.map(
      (w) =>
        (w as { Update: { Key: { PK: { S: string }; SK: { S: string } } } })
          .Update.Key,
    );
    expect(keys).toHaveLength(4);
    const shard = projectBucketKey(
      project,
      projectStatsShard("issue-a" as IssueId),
    );
    expect(keys.filter((k) => k.PK.S === shard).map((k) => k.SK.S)).toEqual([
      "2026-01-01",
      "2026-01-02",
    ]);
    expect(
      keys.filter((k) => k.PK.S === bucketKey(project, "issue-a")),
    ).toHaveLength(2);
    const update = (writes[1] as { Update: Record<string, unknown> }).Update;
    expect(update.UpdateExpression).toContain("ADD");
    expect(JSON.stringify(update.ExpressionAttributeValues)).toContain(":ttl");
  });
  it("spreads issues over shards", async () => {
    const seen = new Set<number>();
    for (let i = 0; i < 200; i++)
      seen.add(projectStatsShard(`issue-${i}` as IssueId));
    expect(seen.size).toBe(PROJECT_STATS_SHARDS);
  });
  it("adds at most one extra action per distinct day for a ten-day group", async () => {
    const days = Array.from(
      { length: 10 },
      (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
    );
    expect((await plan("i", days)).writes).toHaveLength(20);
    expect((await plan("i", [days[0] as string])).writes).toHaveLength(2);
  });
});

function fakeDriver(items: Item[]) {
  const calls: Array<Record<string, unknown>> = [];
  const d: Driver = {
    table: "t",
    async request(action, input) {
      calls.push({ action, ...input });
      if (action !== "Query") throw new Error(`Unexpected ${action}`);
      const values = input.ExpressionAttributeValues as Record<
        string,
        { S: string }
      >;
      return {
        Items: items.filter(
          (i) =>
            i.PK?.S === values[":pk"]?.S &&
            (i.SK?.S ?? "") >= (values[":first"]?.S ?? "") &&
            (i.SK?.S ?? "") <= (values[":last"]?.S ?? ""),
        ),
      };
    },
  };
  return { d, calls };
}

describe("projectSeries and deleteBefore", () => {
  const day = (
    pk: string,
    sk: string,
    hours: Record<string, number>,
  ): Item => ({
    PK: s(pk),
    SK: s(sk),
    ...Object.fromEntries(
      Object.entries(hours).map(([h, n]) => [h, { N: String(n) }]),
    ),
  });
  it("sums the shard partitions per hour, ascending, within [from, to)", async () => {
    const { d, calls } = fakeDriver([
      day(projectBucketKey(project, 1), "2026-01-01", { h01: 2, h05: 1 }),
      day(projectBucketKey(project, 9), "2026-01-01", { h01: 3 }),
      day(projectBucketKey(project, 9), "2026-01-02", { h00: 4 }),
      day(bucketKey(project, "issue-a"), "2026-01-01", { h01: 99 }),
      day(projectBucketKey("other" as ProjectId, 1), "2026-01-01", { h01: 99 }),
    ]);
    const stats = statsRepository(d);
    expect(
      await stats.projectSeries(project, {
        from: "2026-01-01T00:00:00.000Z" as never,
        to: "2026-01-02T01:00:00.000Z" as never,
      }),
    ).toEqual([
      { hour: "2026-01-01T01:00:00.000Z", count: 5 },
      { hour: "2026-01-01T05:00:00.000Z", count: 1 },
      { hour: "2026-01-02T00:00:00.000Z", count: 4 },
    ]);
    expect(calls).toHaveLength(PROJECT_STATS_SHARDS);
    expect(
      await stats.projectSeries(project, {
        from: "2026-01-01T02:00:00.000Z" as never,
        to: "2026-01-01T05:00:00.000Z" as never,
      }),
    ).toEqual([]);
    expect(
      await stats.projectSeries(project, {
        from: "2026-01-01T01:00:00.000Z" as never,
        to: "2026-01-01T01:00:00.000Z" as never,
      }),
    ).toEqual([]);
    await expect(
      stats.projectSeries(project, {
        from: "x" as never,
        to: "2026-01-01T01:00:00.000Z" as never,
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });
  it("expires by TTL: deleteBefore is a no-op that touches no table", async () => {
    const { d, calls } = fakeDriver([]);
    const stats = statsRepository(d);
    expect(stats.expiry).toBe("ttl");
    expect(
      await stats.deleteBefore(project, "2026-01-01T00:00:00.000Z" as never),
    ).toEqual({ deleted: 0, hasMore: false });
    expect(calls).toHaveLength(0);
  });
});
