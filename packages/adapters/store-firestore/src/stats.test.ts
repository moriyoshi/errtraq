import {
  type EventId,
  type IssueId,
  PROJECT_STATS_SHARDS,
  type ProjectId,
  projectStatsShard,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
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
  projectBucketPath,
  statsWrites,
  totalPath,
} from "./stats.js";
import { makeFakeStore } from "./test-store.js";

describe("Firestore statistics layout", () => {
  it("fits the conservative commit budget at the full record group width", async () => {
    expect(MAX_RECORD_WRITES).toBe(
      10 + 2 + 10 + 10 + 10 * FACET_KEYS.length + FACET_KEYS.length,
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
    // One project-hour document per distinct hour of the (single-issue) group, in the shard of
    // the issue, and the largest group stays inside the commit write limit.
    const shard = projectStatsShard("i" as IssueId);
    const project = writes.filter((w) =>
      w.path.startsWith("projects/p/statsProjectHours/"),
    );
    expect(project).toHaveLength(10);
    expect(project[0]).toMatchObject({
      path: projectBucketPath("p", shard, "2026-01-01T00:00:00.000Z"),
      fields: {
        shard: { integerValue: String(shard) },
        hour: { stringValue: "2026-01-01T00:00:00.000Z" },
        expiresAt: { timestampValue: "2026-02-01T01:00:00.000Z" },
      },
      increments: [{ field: "count", by: 1 }],
    });
    // Before the project counter the group needed 99 writes; now 109.
    expect(MAX_RECORD_WRITES).toBe(109);
  });
  it("aggregates events of one hour into one project document", async () => {
    const at = (m: number) =>
      new Date(Date.UTC(2026, 0, 1, 5, m)).toISOString() as never;
    const tx = {
      batchGet: async (paths: readonly string[]) => paths.map(() => null),
    } as Transaction;
    const writes = await statsWrites(
      tx,
      "p",
      "i",
      statsIncrements(
        [1, 2, 3].map((m) => ({
          receivedAt: at(m),
          level: "error" as never,
          tags: {},
        })),
      ),
    );
    const project = writes.filter((w) => w.path.includes("statsProjectHours"));
    expect(project).toHaveLength(1);
    expect(project[0]?.kind === "set" && project[0].increments).toEqual([
      { field: "count", by: 3 },
    ]);
  });
  it("spreads issues over the shards and sums them in projectSeries", async () => {
    const { store, fake } = makeFakeStore();
    const shards = new Set<number>();
    const hour = "2026-01-01T03:00:00.000Z" as Timestamp;
    let n = 0;
    for (let i = 0; shards.size < PROJECT_STATS_SHARDS && i < 2000; i++) {
      const id = `spread-${i}` as IssueId;
      shards.add(projectStatsShard(id));
      const eventId = `e${n++}` as EventId;
      const base = {
        projectId: "p" as ProjectId,
        issueId: id,
        eventId,
        receivedAt: "2026-01-01T03:10:00.000Z" as Timestamp,
      };
      await store.recordEvent(
        {
          ...base,
          fingerprint: "fp",
          timestamp: base.receivedAt,
          title: "t",
          culprit: "c",
          level: "error",
          type: "error",
          metadata: {},
        },
        {
          ...base,
          timestamp: base.receivedAt,
          level: "error",
          tags: {},
          payload: {},
        },
      );
    }
    expect(shards.size).toBe(PROJECT_STATS_SHARDS);
    const docs = [...fake.docs.keys()].filter((k) =>
      k.includes("/statsProjectHours/"),
    );
    expect(docs).toHaveLength(PROJECT_STATS_SHARDS);
    expect(
      await store.stats.projectSeries("p" as ProjectId, {
        from: hour,
        to: "2026-01-01T04:00:00.000Z" as Timestamp,
      }),
    ).toEqual([{ hour, count: n }]);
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
        { collection: "statsProjectHours", field: "expiresAt" },
        { collection: "kv", field: "expireAt" },
      ],
    });
  });
  it("records the largest group in one commit, purges the project docs, and leaves deleteBefore to the TTL", async () => {
    const { store, fake } = makeFakeStore();
    const mk = (project: string, n: number) => {
      const receivedAt = new Date(
        Date.UTC(2026, 0, 1, n),
      ).toISOString() as Timestamp;
      const base = {
        projectId: project as ProjectId,
        issueId: "big" as IssueId,
        eventId: `big-${project}-${n}` as EventId,
        receivedAt,
      };
      return {
        occurrence: {
          ...base,
          fingerprint: "fp",
          timestamp: receivedAt,
          title: "t",
          culprit: "c",
          level: "error" as const,
          type: "error" as const,
          metadata: {},
        },
        event: {
          ...base,
          timestamp: receivedAt,
          level: "error" as const,
          tags: {},
          payload: {},
        },
      };
    };
    await store.recordEvents(Array.from({ length: 10 }, (_, i) => mk("p", i)));
    await store.recordEvents([mk("other", 0)]);
    const commits = fake.requests.filter((r) => r.action === "commit");
    expect(commits).toHaveLength(2);
    const projectDocs = (project: string) =>
      [...fake.docs.keys()].filter((k) =>
        k.includes(`projects/${project}/statsProjectHours/`),
      );
    expect(projectDocs("p")).toHaveLength(10);
    const range = {
      from: "2026-01-01T00:00:00.000Z" as Timestamp,
      to: "2026-01-02T00:00:00.000Z" as Timestamp,
    };
    expect(
      (await store.stats.projectSeries("p" as ProjectId, range)).map(
        (b) => b.count,
      ),
    ).toEqual(Array(10).fill(1));
    // deleteBefore is a no-op under TTL expiry: nothing is counted and nothing is deleted.
    expect(
      await store.stats.deleteBefore(
        "p" as ProjectId,
        "2027-01-01T00:00:00.000Z" as Timestamp,
      ),
    ).toEqual({ deleted: 0, hasMore: false });
    expect(projectDocs("p")).toHaveLength(10);
    // The issues-family purge removes the project's counters, counting issues only.
    const result = await store.purge.deleteFamily("p" as ProjectId, "issues", {
      limit: 100,
    });
    expect(result).toEqual({ deleted: 1, hasMore: false });
    expect(projectDocs("p")).toHaveLength(0);
    expect(projectDocs("other")).toHaveLength(1);
  });
});
