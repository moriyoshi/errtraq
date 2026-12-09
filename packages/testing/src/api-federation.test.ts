import {
  bootstrapProject,
  type EventId,
  type IssueId,
  summarizeBatch,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import {
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
} from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

async function setup(
  withArchive: boolean,
  firstEvent: { platform?: string | null; logger?: string | null } = {},
) {
  const store = new MemoryActiveStore();
  const archive = new MemoryArchiveStore();
  const clock = new FakeClock();
  const boot = await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const ta = await createTestAuth({ now: Date.parse(clock.now()) / 1000 });
  headers = await ta.headers("org", ["event:read"]);
  const projectId = boot.project.id;
  const rows = [1, 2, 3, 4].map((n) => {
    const receivedAt = new Date(
      Date.parse(clock.now()) + n * 1000,
    ).toISOString() as Timestamp;
    return {
      projectId,
      issueId: "issue-1" as IssueId,
      eventId: `event-${n}` as EventId,
      receivedAt,
      timestamp: receivedAt,
      level: "error" as const,
      tags: {},
      payload: { message: `event ${n}`, platform: "go" },
    };
  });
  for (const row of rows)
    await store.recordEvent(
      {
        projectId,
        issueId: row.issueId,
        eventId: row.eventId,
        receivedAt: row.receivedAt,
        timestamp: row.timestamp,
        fingerprint: "fp",
        title: "error",
        culprit: "test",
        type: "Error",
        metadata: {},
        level: "error",
        ...firstEvent,
      },
      row,
    );
  const app = createApiApp({
    auth: ta.settings,
    store,
    clock,
    blobs: new MemoryBlobStore(),
    ...(withArchive ? { archive } : {}),
  });
  return { store, archive, app, rows, projectId };
}
let headers: { authorization: string } = { authorization: "" };
const nextCursor = (response: Response) =>
  /rel="next"; results="true"; cursor="([^"]+)"/.exec(
    response.headers.get("link") ?? "",
  )?.[1];

it("serves events, latest and detail across the watermark through the API", async () => {
  const c = await setup(true);
  // archive the three oldest, but keep the third in both tiers (DELETE-step window)
  const old = c.rows.slice(0, 3);
  await c.archive.append({
    batchId: "b",
    dayRange: summarizeBatch(old).dayRange,
    rows: old,
  });
  await c.store.events.deleteBatch(c.projectId, [
    old[0]?.eventId as EventId,
    old[1]?.eventId as EventId,
  ]);
  await c.store.meta.compareAndSetArchiveState(c.projectId, null, {
    projectId: c.projectId,
    version: 0,
    archivedThrough: c.rows[2]?.receivedAt as Timestamp,
    seq: 1,
  });
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 10; guard++) {
    const url = `/api/0/issues/issue-1/events/?limit=2${cursor ? `&cursor=${cursor}` : ""}`;
    const response = await c.app.request(url, { headers });
    expect(response.status).toBe(200);
    ids.push(
      ...(await response.json()).map((e: { eventID: string }) => e.eventID),
    );
    cursor = nextCursor(response);
    if (!cursor) break;
  }
  expect(ids).toEqual(["event-4", "event-3", "event-2", "event-1"]);
  const detail = await c.app.request("/api/0/issues/issue-1/events/event-1/", {
    headers,
  });
  expect(detail.status).toBe(200);
  // the newest event leaves the active store: latest still resolves through the archive
  const newest = c.rows[3];
  if (!newest) throw new Error("rows");
  await c.archive.append({
    batchId: "b2",
    dayRange: summarizeBatch([newest]).dayRange,
    rows: [newest],
  });
  await c.store.events.deleteBatch(c.projectId, [newest.eventId]);
  const latest = await c.app.request("/api/0/issues/issue-1/events/latest/", {
    headers,
  });
  expect(latest.status).toBe(200);
  expect((await latest.json()).eventID).toBe("event-4");
  const byProject = await c.app.request(
    "/api/0/projects/org/project/events/event-4/",
    { headers },
  );
  expect(byProject.status).toBe(200);
});

it("falls back to the newest remaining event when the pointer's event is gone", async () => {
  const c = await setup(false);
  await c.store.events.deleteBatch(c.projectId, [
    c.rows[3]?.eventId as EventId,
  ]);
  const latest = await c.app.request("/api/0/issues/issue-1/events/latest/", {
    headers,
  });
  expect(latest.status).toBe(200);
  expect((await latest.json()).eventID).toBe("event-3");
});

it("returns not found for latest when no event remains and no archive is configured", async () => {
  const c = await setup(false);
  await c.store.events.deleteBatch(
    c.projectId,
    c.rows.map((r) => r.eventId),
  );
  const latest = await c.app.request("/api/0/issues/issue-1/events/latest/", {
    headers,
  });
  expect(latest.status).toBe(404);
});

it("lists issues with their own platform and logger, reading no event from the archive", async () => {
  const c = await setup(true, { platform: "python", logger: null });
  await c.archive.append({
    batchId: "b",
    dayRange: summarizeBatch(c.rows).dayRange,
    rows: c.rows,
  });
  await c.store.events.deleteBatch(
    c.projectId,
    c.rows.map((row) => row.eventId),
  );
  const second = { ...(c.rows[0] as (typeof c.rows)[number]) };
  second.issueId = "issue-2" as IssueId;
  second.eventId = "event-2a" as EventId;
  await c.store.recordEvent(
    {
      projectId: c.projectId,
      issueId: second.issueId,
      eventId: second.eventId,
      receivedAt: second.receivedAt,
      timestamp: second.timestamp,
      fingerprint: "fp-2",
      title: "other",
      culprit: "test",
      type: "Error",
      metadata: {},
      level: "error",
      platform: "node",
      logger: "app",
    },
    second,
  );
  const reads = vi.spyOn(c.archive, "getEvent");
  const queries = vi.spyOn(c.archive, "query");
  const events = vi.spyOn(c.store.events, "get");
  const orgs = vi.spyOn(c.store.projects, "getOrg");
  const bySlug = vi.spyOn(c.store.projects, "getOrgBySlug");
  const list = await c.app.request("/api/0/projects/org/project/issues/", {
    headers,
  });
  expect(list.status).toBe(200);
  expect(
    (await list.json())
      .map((i: { platform: unknown; logger: unknown }) => [
        i.platform,
        i.logger,
      ])
      .sort(),
  ).toEqual([
    ["node", "app"],
    ["python", null],
  ]);
  // authentication reads the organization once and the route reuses it: no per-issue read
  // and no event read
  expect(bySlug).toHaveBeenCalledTimes(1);
  expect(orgs).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
  const one = await c.app.request("/api/0/issues/issue-1/", { headers });
  expect(await one.json()).toMatchObject({ platform: "python", logger: null });
  expect(reads).not.toHaveBeenCalled();
  expect(queries).not.toHaveBeenCalled();
});

it("renders an issue recorded without them from its last event in the active store alone, and without them in a list", async () => {
  const c = await setup(true);
  const reads = vi.spyOn(c.archive, "getEvent");
  const listed = await (
    await c.app.request("/api/0/projects/org/project/issues/", { headers })
  ).json();
  expect(listed[0]).toMatchObject({ platform: null, logger: null });
  const platform = async () =>
    (await (await c.app.request("/api/0/issues/issue-1/", { headers })).json())
      .platform;
  expect(await platform()).toBe("go");
  const newest = c.rows[3];
  if (!newest) throw new Error("rows");
  await c.archive.append({
    batchId: "b",
    dayRange: summarizeBatch([newest]).dayRange,
    rows: [newest],
  });
  await c.store.events.deleteBatch(c.projectId, [newest.eventId]);
  expect(await platform()).toBeNull();
  expect(reads).not.toHaveBeenCalled();
});
