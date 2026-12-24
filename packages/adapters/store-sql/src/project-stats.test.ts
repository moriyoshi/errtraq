import { createClient } from "@libsql/client";
import {
  type EventId,
  type IssueId,
  PROJECT_STATS_SHARDS,
  type ProjectId,
  projectStatsShard,
  type StoredActiveStore,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { Kysely, sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { createLibsqlStore } from "./libsql/store.js";
import { PROJECT_STATS_IDS, projectStatsId } from "./project-stats.js";
import type { SqlDatabase } from "./schema.js";
import { sqliteDialect, sqliteStoreDialect } from "./sqlite.js";
import { createSqlStore } from "./store.js";

const project = "p1" as ProjectId;
const at = (hour: number, minute = 0) =>
  new Date(Date.UTC(2024, 2, 10, hour, minute)).toISOString() as Timestamp;

/** Two issue ids in different project counter shards, and two in the same one. */
function pickIssues() {
  const byShard = new Map<number, string[]>();
  for (let i = 0; i < 200; i++) {
    const id = `ps-${i}`;
    const shard = projectStatsShard(id as IssueId);
    byShard.set(shard, [...(byShard.get(shard) ?? []), id]);
  }
  const lists = [...byShard.values()];
  const apart = [lists[0]?.[0], lists[1]?.[0]] as string[];
  const same = lists.find((l) => l.length >= 2)?.slice(0, 2) as string[];
  return { apart, same };
}

async function put(
  store: StoredActiveStore,
  issueId: string,
  eventId: string,
  receivedAt: Timestamp,
) {
  const base = {
    projectId: project,
    issueId: issueId as IssueId,
    eventId: eventId as EventId,
    receivedAt,
    timestamp: receivedAt,
    level: "error" as const,
  };
  await store.recordEvent(
    {
      ...base,
      fingerprint: issueId,
      title: "t",
      culprit: "c",
      type: "Error",
      metadata: {},
    },
    { ...base, tags: {}, payload: {} },
  );
}

type Rows = () => Promise<
  Array<{ issue_id: string; hour: string; count: number }>
>;

function suite(
  name: string,
  make: () => Promise<{ store: StoredActiveStore; rows: Rows }>,
) {
  describe(`${name}: project counter rows`, () => {
    it("uses reserved ids that no real issue id can have", () => {
      expect(PROJECT_STATS_IDS).toHaveLength(PROJECT_STATS_SHARDS);
      expect(new Set(PROJECT_STATS_IDS).size).toBe(PROJECT_STATS_SHARDS);
      // A real identifier starts with a letter or digit (core/identifier-limits.ts).
      for (const id of PROJECT_STATS_IDS) expect(id).toMatch(/^[^A-Za-z0-9]/);
      expect(projectStatsId("ps-1" as IssueId)).toBe(
        PROJECT_STATS_IDS[projectStatsShard("ps-1" as IssueId)],
      );
    });

    it("spreads issues of different shards over different rows and shares one for the same shard", async () => {
      const { store, rows } = await make();
      const { apart, same } = pickIssues();
      await put(store, apart[0] as string, "a1", at(1));
      await put(store, apart[1] as string, "a2", at(1, 5));
      await put(store, same[0] as string, "s1", at(2));
      await put(store, same[1] as string, "s2", at(2, 5));
      const reserved = (await rows()).filter((r) =>
        PROJECT_STATS_IDS.includes(r.issue_id),
      );
      const forHour = (hour: Timestamp) =>
        reserved.filter((r) => r.hour === hour);
      expect(
        forHour(at(1))
          .map((r) => r.issue_id)
          .sort(),
      ).toEqual(apart.map((id) => projectStatsId(id as IssueId)).sort());
      expect(forHour(at(1)).every((r) => r.count === 1)).toBe(true);
      expect(forHour(at(2))).toEqual([
        { issue_id: projectStatsId(same[0] as IssueId), hour: at(2), count: 2 },
      ]);
      expect(
        await store.stats?.projectSeries(project, { from: at(0), to: at(24) }),
      ).toEqual([
        { hour: at(1), count: 2 },
        { hour: at(2), count: 2 },
      ]);
    });

    it("never returns a reserved id from the per-issue series, even when asked for it", async () => {
      const { store } = await make();
      const { apart } = pickIssues();
      await put(store, apart[0] as string, "r1", at(1));
      const range = { from: at(0), to: at(24) };
      const rows = await store.stats?.series(
        project,
        [apart[0] as IssueId],
        range,
      );
      expect(rows).toEqual([
        { issueId: apart[0], buckets: [{ hour: at(1), count: 1 }] },
      ]);
    });

    it("deleteBefore with limit 1 removes every expired bucket, counts per-issue ones and keeps newer rows", async () => {
      const { store, rows } = await make();
      const { apart } = pickIssues();
      let n = 0;
      for (const id of apart)
        for (const hour of [1, 2, 3, 70])
          await put(store, id, `d${n++}`, at(hour));
      let deleted = 0;
      let calls = 0;
      for (let more = true; more; calls++) {
        const r = await store.stats?.deleteBefore(project, at(48), {
          limit: 1,
        });
        deleted += r?.deleted ?? 0;
        more = r?.hasMore ?? false;
        expect(calls).toBeLessThan(100);
      }
      expect(deleted).toBe(6);
      const left = await rows();
      expect(left.every((r) => r.hour === at(70))).toBe(true);
      // Two issues' buckets and two project shards' buckets of the newest hour.
      expect(left).toHaveLength(4);
      expect(
        await store.stats?.projectSeries(project, { from: at(0), to: at(100) }),
      ).toEqual([{ hour: at(70), count: 2 }]);
    });

    it("the issues-family purge removes the reserved rows", async () => {
      const { store, rows } = await make();
      const { apart } = pickIssues();
      await put(store, apart[0] as string, "pg1", at(1));
      await put(store, apart[1] as string, "pg2", at(1));
      expect(
        (await rows()).filter((r) => PROJECT_STATS_IDS.includes(r.issue_id)),
      ).not.toHaveLength(0);
      await store.purge.deleteFamily(project, "issues", { limit: 100 });
      expect(await rows()).toEqual([]);
      expect(
        await store.stats?.projectSeries(project, { from: at(0), to: at(24) }),
      ).toEqual([]);
    });
  });
}

const opened: SqlDatabase[] = [];
const closers: Array<{ close(): void }> = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.destroy();
  for (const c of closers.splice(0)) c.close();
});

// The shared SQL path (a transaction per record).
suite("SQLite", async () => {
  const db: SqlDatabase = new Kysely({ dialect: sqliteDialect(":memory:") });
  opened.push(db);
  const store = createSqlStore({ db, dialect: sqliteStoreDialect });
  await store.migrate();
  return {
    store,
    rows: async () =>
      (
        await sql<{
          issue_id: string;
          hour: string;
          count: number;
        }>`select issue_id, hour, count from issue_stats_hourly order by hour, issue_id`.execute(
          db,
        )
      ).rows,
  };
});

// The D1 batch path (`recordD1`: trigger plus the project counter statement).
suite("libSQL (D1 batch path)", async () => {
  const client = createClient({ url: ":memory:" });
  closers.push(client);
  const store = createLibsqlStore(client);
  await store.migrate();
  return {
    store,
    rows: async () =>
      (
        await client.execute(
          "select issue_id, hour, count from issue_stats_hourly order by hour, issue_id",
        )
      ).rows.map((r) => ({
        issue_id: String(r.issue_id),
        hour: String(r.hour),
        count: Number(r.count),
      })),
  };
});
