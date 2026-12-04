import type {
  EventId,
  IssueId,
  Occurrence,
  ProjectId,
  RecordInput,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { RecordGroupTooLarge } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { COMMIT_BUDGET_BYTES, commitBytes, writeBytes } from "./commit-size.js";
import { makeFakeStore } from "./test-store.js";

const project = "1" as ProjectId;
const t = (n: number) =>
  `2024-01-01T00:00:${String(n).padStart(2, "0")}.000Z` as Timestamp;
const input = (
  id: string,
  n: number,
  payload: Record<string, unknown> = {},
): RecordInput => {
  const occurrence: Occurrence = {
    projectId: project,
    issueId: "i1" as IssueId,
    eventId: id as EventId,
    fingerprint: "fp",
    receivedAt: t(n),
    timestamp: t(n),
    title: "t",
    culprit: "c",
    level: "error",
    type: "error",
    metadata: {},
  };
  const event: StoredEvent = {
    projectId: project,
    eventId: id as EventId,
    issueId: "i1" as IssueId,
    timestamp: t(n),
    receivedAt: t(n),
    level: "error",
    tags: {},
    payload,
  };
  return { occurrence, event };
};
/** An incompressible payload that gzips to roughly 780 KB: one event nearly fills a document. */
const wide = () =>
  Array.from({ length: 13 }, () =>
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(60000)))),
  ).join("");
const largeGroup = () =>
  Array.from({ length: 10 }, (_, i) => input(`large${i}`, i, { wide: wide() }));
const commitSizes = (requests: { action: string; body?: unknown }[]) =>
  requests
    .filter((r) => r.action === "commit")
    .map((r) => new TextEncoder().encode(JSON.stringify(r.body)).length);

/** The caller's split: at the store's prefix hint, else in half (what the record handler does). */
async function recordSplit(
  record: (group: readonly RecordInput[]) => Promise<readonly unknown[]>,
  group: readonly RecordInput[],
  parts: number[] = [],
): Promise<number[]> {
  try {
    await record(group);
    parts.push(group.length);
  } catch (error) {
    if (!(error instanceof RecordGroupTooLarge) || group.length < 2)
      throw error;
    const hint = error.fitCount;
    const at =
      hint !== undefined && hint >= 1 && hint < group.length
        ? hint
        : Math.floor(group.length / 2);
    await recordSplit(record, group.slice(0, at), parts);
    await recordSplit(record, group.slice(at), parts);
  }
  return parts;
}

describe("byte-aware Firestore record groups", { timeout: 60000 }, () => {
  it("rejects a near-maximum group before any commit and says how many leading events fit", async () => {
    const { store, fake } = makeFakeStore();
    const group = largeGroup();
    const error = await store.recordEvents(group).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RecordGroupTooLarge);
    const { groupLength, fitCount } = error as RecordGroupTooLarge;
    expect(groupLength).toBe(10);
    expect(fitCount).toBeGreaterThanOrEqual(2);
    expect(fitCount).toBeLessThan(10);
    expect(fake.requests.filter((r) => r.action === "commit")).toHaveLength(0);
    expect(fake.docs.size).toBe(0);
    // The hinted prefix really fits one commit.
    await store.recordEvents(group.slice(0, fitCount));
    const [size] = commitSizes(fake.requests);
    expect(size).toBeLessThanOrEqual(COMMIT_BUDGET_BYTES);
    // ... and the estimate does not waste the budget: one more event would not have fit.
    expect(size).toBeGreaterThan(COMMIT_BUDGET_BYTES * 0.8);
  });

  it("splits a near-maximum group into ordered commits that each stay under the budget", async () => {
    const { store, fake } = makeFakeStore();
    const group = largeGroup();
    const parts = await recordSplit((g) => store.recordEvents(g), group);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(10);
    const sizes = commitSizes(fake.requests);
    expect(sizes).toHaveLength(parts.length);
    for (const size of sizes)
      expect(size).toBeLessThanOrEqual(COMMIT_BUDGET_BYTES);
    // Contiguous, in order: the first part holds the first events.
    for (let i = 0; i < 10; i++)
      expect(
        await store.events.get(project, `large${i}` as EventId),
      ).not.toBeNull();
    expect((await store.issues.get(project, "i1" as IssueId))?.count).toBe(10);
    // Statistics counted every event exactly once across the commits.
    const series = await store.stats.series(project, ["i1" as IssueId], {
      from: "2024-01-01T00:00:00.000Z" as Timestamp,
      to: "2024-01-02T00:00:00.000Z" as Timestamp,
    });
    expect(series[0]?.buckets.reduce((n, bucket) => n + bucket.count, 0)).toBe(
      10,
    );
    expect(parts[0]).toBeGreaterThanOrEqual(2);
  });

  it("is idempotent when the whole group is replayed or a part is redelivered", async () => {
    const { store, fake } = makeFakeStore();
    const group = largeGroup();
    await recordSplit((g) => store.recordEvents(g), group);
    const commits = commitSizes(fake.requests).length;
    // A full replay is all duplicates: no commit, no size rejection, every result a no-op.
    const replay = await store.recordEvents(group);
    expect(replay.map((r) => r.inserted)).toEqual(Array(10).fill(false));
    expect(commitSizes(fake.requests)).toHaveLength(commits);
    expect((await store.issues.get(project, "i1" as IssueId))?.count).toBe(10);
    // A crash after the first part committed: redelivering everything records only the rest.
    const second = makeFakeStore();
    const parts = await recordSplit(
      (g) => second.store.recordEvents(g),
      group.slice(0, 2),
    );
    expect(parts).toEqual([2]);
    await recordSplit((g) => second.store.recordEvents(g), group);
    expect(
      (await second.store.issues.get(project, "i1" as IssueId))?.count,
    ).toBe(10);
  });

  it("keeps a small group in one commit", async () => {
    const { store, fake } = makeFakeStore();
    const group = Array.from({ length: 10 }, (_, i) => input(`small${i}`, i));
    const results = await store.recordEvents(group);
    expect(results.map((r) => r.inserted)).toEqual(Array(10).fill(true));
    expect(commitSizes(fake.requests)).toHaveLength(1);
  });

  it("leaves one near-maximum event to the single-event path", async () => {
    const { store, fake } = makeFakeStore();
    const [only] = largeGroup() as [RecordInput];
    const [result] = await store.recordEvents([only]);
    expect(result?.inserted).toBe(true);
    expect(commitSizes(fake.requests)).toHaveLength(1);
    await store.recordEvent(
      input("direct", 11).occurrence,
      input("direct", 11).event,
    );
    expect((await store.issues.get(project, "i1" as IssueId))?.count).toBe(2);
  });

  it("estimates a write at least as large as its JSON and sums with a request reserve", () => {
    const write = {
      kind: "set" as const,
      path: "projects/1/events/e",
      fields: { a: { stringValue: "x".repeat(1000) } },
      increments: [{ field: "count", by: 3 }],
    };
    expect(writeBytes(write)).toBeGreaterThan(1000);
    expect(commitBytes([write, write])).toBeGreaterThan(2 * writeBytes(write));
  });
});
