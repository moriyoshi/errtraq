import {
  type ActiveStore,
  type Cursor,
  type EventFilterTerm,
  type EventId,
  EventQueryService,
  type IssueId,
  matchesEventFilter,
  type ProjectId,
  parseEventFilter,
  type StoredEvent,
  summarizeBatch,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryArchiveStore } from "./memory-other.js";

const projectId = "1" as ProjectId;
const issueId = "i1" as IssueId;
const BASE = Date.parse("2024-01-01T00:00:00.000Z");

function row(n: number): StoredEvent {
  const receivedAt = new Date(BASE + n * 1000).toISOString() as Timestamp;
  return {
    projectId,
    eventId: `e${String(n).padStart(3, "0")}` as EventId,
    issueId,
    timestamp: receivedAt,
    receivedAt,
    level: n % 5 === 0 ? "warning" : "error",
    environment: n % 2 === 0 ? "prod" : "staging",
    release: n % 3 === 0 ? "r1" : "r2",
    tags: n % 7 === 0 ? { browser: "Firefox" } : { browser: "Chrome" },
    payload: {},
  };
}

async function put(store: ActiveStore, e: StoredEvent) {
  await store.recordEvent(
    {
      projectId,
      issueId,
      eventId: e.eventId,
      fingerprint: "fp",
      timestamp: e.timestamp,
      receivedAt: e.receivedAt,
      title: "t",
      culprit: "",
      level: e.level,
      type: "error",
      metadata: {},
    },
    e,
  );
}

/** `count` events, the oldest `cold` of them only in the archive. */
async function world(count: number, cold = 0) {
  const store = new MemoryActiveStore();
  const archive = new MemoryArchiveStore();
  const all = Array.from({ length: count }, (_, i) => row(i + 1));
  for (const e of all.slice(cold)) await put(store, e);
  if (cold > 0) {
    const rows = all.slice(0, cold);
    await archive.append({
      batchId: "b",
      dayRange: summarizeBatch(rows).dayRange,
      rows,
    });
    await store.meta.compareAndSetArchiveState(projectId, null, {
      projectId,
      version: 0,
      archivedThrough: new Date(
        BASE + (cold + 1) * 1000,
      ).toISOString() as Timestamp,
      seq: 1,
    });
  }
  const service = new EventQueryService(
    cold > 0 ? { store, archive } : { store },
  );
  return { service, all: [...all].reverse() };
}

async function pages(
  service: EventQueryService,
  filter: EventFilterTerm[],
  limit: number,
  options?: { examineRows?: number; examineRequests?: number },
) {
  const out: StoredEvent[][] = [];
  const cursors: (Cursor | null)[] = [];
  let cursor: Cursor | undefined;
  for (let guard = 0; guard < 1000; guard++) {
    const page = await service.listByIssueFiltered(
      {
        projectId,
        issueId,
        order: "desc",
        limit,
        ...(cursor ? { cursor } : {}),
      },
      filter,
      options,
    );
    out.push(page.items);
    cursors.push(page.nextCursor);
    if (!page.nextCursor) return { pages: out, cursors };
    cursor = page.nextCursor;
  }
  throw new Error("did not terminate");
}

describe("matchesEventFilter", () => {
  it("matches fields and tags exactly, case-sensitively, ANDed", () => {
    const e = row(2); // error, prod, r2, Chrome
    expect(matchesEventFilter(e, [{ key: "level", value: "error" }])).toBe(
      true,
    );
    expect(matchesEventFilter(e, [{ key: "level", value: "Error" }])).toBe(
      false,
    );
    expect(
      matchesEventFilter(e, [
        { key: "environment", value: "prod" },
        { key: "browser", value: "Chrome" },
      ]),
    ).toBe(true);
    expect(
      matchesEventFilter(e, [
        { key: "environment", value: "prod" },
        { key: "browser", value: "Firefox" },
      ]),
    ).toBe(false);
    expect(matchesEventFilter(e, [{ key: "browser", value: "chrome" }])).toBe(
      false,
    );
    // A tag named like an Object.prototype member is not a match.
    expect(matchesEventFilter(e, [{ key: "toString", value: "x" }])).toBe(
      false,
    );
  });

  it("treats a bare * as presence with any non-empty value", () => {
    const e = row(2); // error, prod, r2, Chrome
    const has = (key: string, event = e) =>
      matchesEventFilter(event, [{ key, value: "*" }]);
    expect(has("level")).toBe(true);
    expect(has("environment")).toBe(true);
    expect(has("release")).toBe(true);
    expect(has("browser")).toBe(true);
    expect(has("os")).toBe(false);
    expect(has("toString")).toBe(false);
    const bare = { ...e, release: undefined, tags: { browser: "" } };
    expect(has("release", bare)).toBe(false);
    expect(has("browser", bare)).toBe(false);
    expect(
      matchesEventFilter(e, [
        { key: "browser", value: "*" },
        { key: "environment", value: "staging" },
      ]),
    ).toBe(false);
  });
});

describe.each([
  ["a single tier", 0],
  ["the active store and the archive", 40],
])("EventQueryService.listByIssueFiltered over %s", (_name, cold) => {
  const filter: EventFilterTerm[] = [
    { key: "environment", value: "prod" },
    { key: "release", value: "r1" },
  ];
  const expected = (all: StoredEvent[], f: EventFilterTerm[]) =>
    all.filter((e) => matchesEventFilter(e, f)).map((e) => e.eventId);

  it("ANDs fields and tags", async () => {
    const { service, all } = await world(100, cold);
    const f: EventFilterTerm[] = [
      { key: "level", value: "warning" },
      { key: "environment", value: "prod" },
      { key: "browser", value: "Chrome" },
    ];
    const { pages: p } = await pages(service, f, 100);
    expect(p.flat().map((e) => e.eventId)).toEqual(expected(all, f));
    expect(p.flat().length).toBeGreaterThan(0);
  });

  it("pages are exact: concatenated they equal the filtered list, no gaps or repeats", async () => {
    const { service, all } = await world(100, cold);
    for (const limit of [1, 3, 7, 100]) {
      const { pages: p } = await pages(service, filter, limit);
      const ids = p.flat().map((e) => e.eventId);
      expect(ids).toEqual(expected(all, filter));
      expect(new Set(ids).size).toBe(ids.length);
      for (const page of p) expect(page.length).toBeLessThanOrEqual(limit);
    }
  });

  it("walks on from an `after` position across continuations", async () => {
    const { service, all } = await world(100, cold);
    // Firefox every 7th event: sparse, so the walk needs continuations past `after`.
    const f: EventFilterTerm[] = [{ key: "browser", value: "Firefox" }];
    const start = all[10] as StoredEvent; // the 11th newest
    const after = { receivedAt: start.receivedAt, eventId: start.eventId };
    const seen: string[] = [];
    let cursor: Cursor | undefined;
    for (let guard = 0; guard < 200; guard++) {
      const page = await service.listByIssueFiltered(
        {
          projectId,
          issueId,
          order: "desc",
          limit: 1,
          after,
          ...(cursor ? { cursor } : {}),
        },
        f,
        { examineRows: 3 },
      );
      seen.push(...page.items.map((e) => e.eventId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expected(all.slice(11), f));
  });

  it("returns short and empty pages with a cursor when the budget is spent", async () => {
    const { service, all } = await world(100, cold);
    // Only every 42nd event matches both; a tiny budget leaves pages short or empty.
    const rare: EventFilterTerm[] = [
      { key: "environment", value: "prod" },
      { key: "release", value: "r1" },
      { key: "browser", value: "Firefox" },
    ];
    const { pages: p, cursors } = await pages(service, rare, 5, {
      examineRows: 10,
    });
    expect(p.flat().map((e) => e.eventId)).toEqual(expected(all, rare));
    expect(p.some((page) => page.length === 0)).toBe(true);
    // Every page but the last carries a cursor, even the empty ones.
    expect(cursors.slice(0, -1).every((c) => c !== null)).toBe(true);
    expect(cursors.at(-1)).toBeNull();
  });

  it("stops at the examine budget and at the request budget", async () => {
    const { service } = await world(100, cold);
    const none: EventFilterTerm[] = [{ key: "level", value: "fatal" }];
    const q = { projectId, issueId, order: "desc" as const, limit: 10 };
    const rows = await service.listByIssueFiltered(q, none, {
      examineRows: 25,
    });
    expect(rows.items).toEqual([]);
    expect(rows.nextCursor).not.toBeNull();
    const reqs = await service.listByIssueFiltered(q, none, {
      examineRequests: 2,
    });
    expect(reqs.nextCursor).not.toBeNull();
    // Unbounded by the defaults for this small issue: the walk reaches the end.
    const done = await service.listByIssueFiltered(q, none);
    expect(done).toEqual({ items: [], hasMore: false, nextCursor: null });
  });

  it("pages negated, wildcard and list filters exactly", async () => {
    const { service, all } = await world(100, cold);
    for (const query of [
      "!environment:prod",
      "release:r* !browser:Firefox",
      "browser:[Firefox,Safari] environment:[prod,dev]",
      "!release:[r1,r3] browser:Chr*",
      "!environment:prod !release:r2 !browser:Chrome",
    ]) {
      const f = parseEventFilter(query);
      const want = expected(all, f);
      expect(want.length, query).toBeGreaterThan(0);
      for (const limit of [1, 4, 100]) {
        const { pages: p } = await pages(service, f, limit, {
          examineRows: 7,
        });
        const ids = p.flat().map((e) => e.eventId);
        expect(ids, query).toEqual(want);
        expect(new Set(ids).size).toBe(ids.length);
      }
    }
    // The examine budget still applies to a wildcard filter that matches nothing.
    const none = parseEventFilter("release:zz*");
    const page = await service.listByIssueFiltered(
      { projectId, issueId, order: "desc", limit: 10 },
      none,
      { examineRows: 25 },
    );
    expect(page.items).toEqual([]);
    expect(page.nextCursor).not.toBeNull();
  });

  it("an empty filter is listByIssue", async () => {
    const { service } = await world(20, cold > 0 ? 10 : 0);
    const q = { projectId, issueId, order: "desc" as const, limit: 7 };
    expect(await service.listByIssueFiltered(q, [])).toEqual(
      await service.listByIssue(q),
    );
  });

  it("honours the period", async () => {
    const { service, all } = await world(100, cold);
    const from = new Date(BASE + 50 * 1000).toISOString() as Timestamp;
    const page = await service.listByIssueFiltered(
      { projectId, issueId, order: "desc", limit: 100, from },
      [{ key: "environment", value: "prod" }],
    );
    expect(page.items.map((e) => e.eventId)).toEqual(
      expected(
        all.filter((e) => e.receivedAt >= from),
        [{ key: "environment", value: "prod" }],
      ),
    );
  });
});

describe.each([
  ["a single tier", 0],
  ["the active store and the archive", 40],
])("EventQueryService.countByIssueFiltered over %s", (_name, cold) => {
  const filter: EventFilterTerm[] = [{ key: "environment", value: "prod" }];
  const from = new Date(BASE).toISOString() as Timestamp;
  // Rows are one second apart from BASE: 60-second buckets hold 60 rows each.
  const expectedCounts = (all: StoredEvent[], f: EventFilterTerm[]) => {
    const out = new Map<number, number>();
    for (const e of all.filter((x) => matchesEventFilter(x, f))) {
      const b = Math.floor(Date.parse(e.receivedAt) / 1000 / 60) * 60;
      out.set(b, (out.get(b) ?? 0) + 1);
    }
    return out;
  };

  it("counts every matching event per bucket when the walk completes", async () => {
    const { service, all } = await world(150, cold);
    const result = await service.countByIssueFiltered(
      { projectId, issueId, from },
      filter,
      { step: 60 },
    );
    expect(result.complete).toBe(true);
    expect(result.examined).toBe(150);
    expect(result.counts).toEqual(expectedCounts(all, filter));
  });

  it("honours `from` and presence terms", async () => {
    const { service, all } = await world(150, cold);
    const later = new Date(BASE + 100_000).toISOString() as Timestamp;
    const f: EventFilterTerm[] = [{ key: "browser", value: "*" }];
    const result = await service.countByIssueFiltered(
      { projectId, issueId, from: later },
      f,
      { step: 60 },
    );
    expect(result.complete).toBe(true);
    const total = [...result.counts.values()].reduce((a, b) => a + b, 0);
    expect(total).toBe(
      all.filter((e) => Date.parse(e.receivedAt) >= Date.parse(later)).length,
    );
  });

  it("says when the budget ran out, counting only the newest rows", async () => {
    const { service, all } = await world(150, cold);
    const result = await service.countByIssueFiltered(
      { projectId, issueId, from },
      filter,
      { step: 60, examineRows: 50 },
    );
    expect(result.complete).toBe(false);
    expect(result.examined).toBe(50);
    expect(result.counts).toEqual(expectedCounts(all.slice(0, 50), filter));
    const byRequests = await service.countByIssueFiltered(
      { projectId, issueId, from },
      filter,
      { step: 60, examineRequests: 1 },
    );
    expect(byRequests.complete).toBe(false);
    expect(byRequests.examined).toBe(100);
  });
});
