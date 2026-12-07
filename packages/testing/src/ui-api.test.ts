import {
  bootstrapProject,
  type EventId,
  type IssueId,
  type OrgId,
  type Page,
  type Project,
  type ProjectKeyId,
  summarizeBatch,
  type Timestamp,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import {
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
} from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

type Requester = {
  app: {
    request(path: string, init?: RequestInit): Response | Promise<Response>;
  };
};
let auth: { authorization: string } = { authorization: "" };

async function setup(
  options: {
    archive?: boolean;
    ingestUrl?: string;
    cors?: { origins: string[]; maxAgeSec?: number };
    events?: number;
    logger?: { error(m: string): void; warn(m: string, f?: object): void };
  } = {},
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
  auth = await ta.headers("org", ["event:read", "event:write"]);
  const projectId = boot.project.id;
  const rows = [];
  for (let n = 1; n <= (options.events ?? 3); n++) {
    const receivedAt = toTimestamp(
      new Date(Date.parse(clock.now()) + n * 1000),
    );
    const row = {
      projectId,
      issueId: "issue-1" as IssueId,
      eventId: `event-${n}` as EventId,
      receivedAt,
      timestamp: receivedAt,
      level: "error" as const,
      tags: {},
      payload: { message: `event ${n}` },
    };
    rows.push(row);
    await store.recordEvent(
      {
        projectId,
        issueId: row.issueId,
        eventId: row.eventId,
        receivedAt,
        timestamp: receivedAt,
        fingerprint: "fp",
        title: "error",
        culprit: "test",
        type: "Error",
        metadata: {},
        level: "error",
      },
      row,
    );
  }
  const blobs = new MemoryBlobStore();
  const app = createApiApp({
    auth: ta.settings,
    store,
    clock,
    blobs,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.archive ? { archive } : {}),
    ...(options.ingestUrl ? { ingestUrl: options.ingestUrl } : {}),
    ...(options.cors ? { cors: options.cors } : {}),
  });
  return { store, archive, app, boot, rows, projectId, clock, blobs };
}
const get = (c: Requester, path: string) =>
  Promise.resolve(c.app.request(path, { headers: auth }));

describe("organization and project routes", () => {
  it("serves the token organization and 404s on another one", async () => {
    const c = await setup();
    await c.store.projects.putOrg({
      id: "other-org" as OrgId,
      slug: "other",
      name: "Other",
    });
    const list = await (await get(c, "/api/0/organizations/")).json();
    expect(list).toEqual([
      { id: c.boot.org.id, slug: "org", name: c.boot.org.name },
    ]);
    expect((await get(c, "/api/0/organizations/org/")).status).toBe(200);
    for (const path of [
      "/api/0/organizations/other/",
      "/api/0/organizations/other/projects/",
      "/api/0/organizations/missing/projects/",
    ])
      expect((await get(c, path)).status).toBe(404);
    const projects = await (
      await get(c, "/api/0/organizations/org/projects/")
    ).json();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      id: c.projectId,
      slug: "project",
      organization: { slug: "org" },
      errtraq: { retentionDays: c.boot.project.retentionDays },
    });
    const one = await (await get(c, "/api/0/projects/org/project/")).json();
    expect(one).toEqual(projects[0]);
    expect((await get(c, "/api/0/projects/other/project/")).status).toBe(404);
    expect((await get(c, "/api/0/projects/org/nope/")).status).toBe(404);
  });

  it("passes an empty page with a cursor through instead of looping", async () => {
    const c = await setup();
    const spy = vi.spyOn(c.store.projects, "listByOrg").mockImplementation(
      async (): Promise<Page<Project>> => ({
        items: [],
        nextCursor: "next-page" as never,
      }),
    );
    const response = await get(c, "/api/0/organizations/org/projects/?limit=5");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    expect(response.headers.get("link")).toContain(
      'rel="next"; results="true"; cursor="next-page"',
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[2]).toBe(5);
    expect(
      (await get(c, "/api/0/organizations/org/projects/?bogus=1")).status,
    ).toBe(400);
  });
});

describe("capabilities on the root route", () => {
  it("keeps auth and user and adds errtraq capabilities", async () => {
    for (const archive of [false, true]) {
      const c = await setup({ archive });
      const json = await (await get(c, "/api/0/")).json();
      expect(json.auth).toEqual({ scopes: ["event:read", "event:write"] });
      expect(json.user).toEqual({ id: "errtraq" });
      expect(json.errtraq.capabilities).toEqual({
        textSearch: c.store.capabilities.textSearch,
        lastSeenRangeOnOtherSort: c.store.capabilities.lastSeenRangeOnOtherSort,
        archive,
        issueStats: true,
        tagFacets: true,
      });
    }
  });
});

describe("event navigation", () => {
  it("serves oldest and previous / next ids, null at both ends", async () => {
    const c = await setup();
    const oldest = await (
      await get(c, "/api/0/issues/issue-1/events/oldest/")
    ).json();
    expect(oldest.eventID).toBe("event-1");
    expect(oldest.previousEventID).toBeNull();
    expect(oldest.nextEventID).toBe("event-2");
    const middle = await (
      await get(c, "/api/0/issues/issue-1/events/event-2/")
    ).json();
    expect([middle.previousEventID, middle.nextEventID]).toEqual([
      "event-1",
      "event-3",
    ]);
    const latest = await (
      await get(c, "/api/0/issues/issue-1/events/latest/")
    ).json();
    expect([latest.previousEventID, latest.nextEventID]).toEqual([
      "event-2",
      null,
    ]);
    const byProject = await (
      await get(c, "/api/0/projects/org/project/events/event-3/")
    ).json();
    expect([byProject.previousEventID, byProject.nextEventID]).toEqual([
      "event-2",
      null,
    ]);
    const list = await (await get(c, "/api/0/issues/issue-1/events/")).json();
    expect(list[0]).not.toHaveProperty("previousEventID");
    expect((await get(c, "/api/0/issues/nope/events/oldest/")).status).toBe(
      404,
    );
  });

  it("lists the project's events newest first with Link paging, start/end and no per-issue scope", async () => {
    const c = await setup({ events: 5 });
    const first = await get(c, "/api/0/projects/org/project/events/?limit=2");
    expect(first.status).toBe(200);
    const page = await first.json();
    expect(page.map((e: { eventID: string }) => e.eventID)).toEqual([
      "event-5",
      "event-4",
    ]);
    expect(page[0]).toMatchObject({
      id: "event-5",
      groupID: "issue-1",
      title: "error",
      message: "event 5",
      level: "error",
      environment: null,
      release: null,
      projectID: c.projectId,
    });
    const next = /cursor="([^"]+)"/.exec(
      (first.headers.get("link") ?? "").split(", ")[1] ?? "",
    )?.[1];
    expect(next).toBeTruthy();
    const second = await (
      await get(
        c,
        `/api/0/projects/org/project/events/?limit=2&cursor=${encodeURIComponent(next ?? "")}`,
      )
    ).json();
    expect(second.map((e: { eventID: string }) => e.eventID)).toEqual([
      "event-3",
      "event-2",
    ]);
    const start = c.rows[2]?.receivedAt ?? "";
    const end = c.rows[4]?.receivedAt ?? "";
    const range = await (
      await get(
        c,
        `/api/0/projects/org/project/events/?start=${start}&end=${end}`,
      )
    ).json();
    expect(range.map((e: { eventID: string }) => e.eventID)).toEqual([
      "event-4",
      "event-3",
    ]);
    for (const query of ["full=true", "sample=1", "start=nope"])
      expect(
        (await get(c, `/api/0/projects/org/project/events/?${query}`)).status,
      ).toBe(400);
    expect((await get(c, "/api/0/projects/org/missing/events/")).status).toBe(
      404,
    );
  });

  it("narrows the project's events with statsPeriod, exclusive with start and end", async () => {
    const c = await setup({ events: 5 });
    // Events were received 1 to 5 seconds after the clock's start; now is 3.5 seconds in.
    c.clock.advance(3500);
    const ids = async (query: string) =>
      (
        (await (
          await get(c, `/api/0/projects/org/project/events/?${query}`)
        ).json()) as { eventID: string }[]
      ).map((e) => e.eventID);
    expect(await ids("statsPeriod=2s")).toEqual([
      "event-5",
      "event-4",
      "event-3",
      "event-2",
    ]);
    expect(await ids("statsPeriod=24h")).toHaveLength(5);
    expect(await ids("statsPeriod=1w")).toHaveLength(5);
    expect(await ids("statsPeriod=")).toHaveLength(5);
    for (const query of [
      "statsPeriod=nope",
      "statsPeriod=24",
      "statsPeriod=0h",
      "statsPeriod=-1h",
      "statsPeriod=1y",
      "statsPeriod=24h&start=2024-01-01T00:00:00Z",
      "statsPeriod=24h&end=2030-01-01T00:00:00Z",
    ]) {
      const response = await get(
        c,
        `/api/0/projects/org/project/events/?${query}`,
      );
      expect(response.status, query).toBe(400);
      expect(await response.json()).toHaveProperty("detail");
    }
  });

  it("pages a statsPeriod list over the window its first page resolved, as time moves on", async () => {
    const c = await setup({ events: 5 });
    c.clock.advance(3500);
    const nextOf = (response: Response) =>
      /cursor="([^"]*)"/.exec(
        (response.headers.get("link") ?? "").split(", ")[1] ?? "",
      )?.[1] ?? "";
    for (const base of [
      "/api/0/projects/org/project/events/",
      "/api/0/issues/issue-1/events/",
    ]) {
      // The window starts 1.5 s in: events 2 to 5.
      const first = await get(c, `${base}?statsPeriod=2s&limit=2`);
      expect(first.status, base).toBe(200);
      const cursor = encodeURIComponent(nextOf(first));
      // A second later "the last 2 s" would start past event 2; the cursor keeps the first window.
      c.clock.advance(1000);
      const second = await get(
        c,
        `${base}?statsPeriod=2s&limit=2&cursor=${cursor}`,
      );
      expect(second.status, base).toBe(200);
      expect(
        ((await second.json()) as { eventID: string }[]).map((e) => e.eventID),
        base,
      ).toEqual(["event-3", "event-2"]);
      expect(nextOf(second), base).toBe("");
      // The cursor is bound to its period and to statsPeriod.
      for (const query of [
        `statsPeriod=1w&cursor=${cursor}`,
        `cursor=${cursor}`,
      ])
        expect((await get(c, `${base}?limit=2&${query}`)).status, query).toBe(
          400,
        );
      c.clock.advance(-1000);
    }
  });

  it("returns the message of overflow-payload events and degrades when the blob is gone", async () => {
    const warn = vi.fn();
    const c = await setup({ events: 2, logger: { error: vi.fn(), warn } });
    const receivedAt = toTimestamp(new Date(Date.parse(c.clock.now()) + 9000));
    let n = 0;
    for (const [eventId, key, body] of [
      ["big-1", "overflow/big-1", '{"message":"large body 1"}'],
      ["big-2", "overflow/big-2", '{"logentry":{"formatted":"large body 2"}}'],
      ["big-3", "overflow/big-3", "not json"],
      ["big-4", "overflow/gone", ""],
    ] as const) {
      n++;
      const at = toTimestamp(new Date(Date.parse(receivedAt) + n * 1000));
      if (eventId !== "big-4")
        await c.blobs.put(key, new TextEncoder().encode(body));
      await c.store.recordEvent(
        {
          projectId: c.projectId,
          issueId: "issue-1" as IssueId,
          eventId: eventId as EventId,
          receivedAt: at,
          timestamp: at,
          fingerprint: "fp",
          title: "error",
          culprit: "test",
          type: "Error",
          metadata: {},
          level: "error",
        },
        {
          projectId: c.projectId,
          issueId: "issue-1" as IssueId,
          eventId: eventId as EventId,
          receivedAt: at,
          timestamp: at,
          level: "error",
          tags: {},
          payload: {},
          payloadBlobKey: key,
        },
      );
    }
    const response = await get(c, "/api/0/projects/org/project/events/");
    expect(response.status).toBe(200);
    const byId = Object.fromEntries(
      (
        (await response.json()) as {
          eventID: string;
          message: string;
          title: string;
        }[]
      ).map((e) => [e.eventID, e]),
    );
    expect(byId["big-1"]?.message).toBe("large body 1");
    expect(byId["big-2"]?.message).toBe("large body 2");
    expect(byId["big-3"]).toMatchObject({ message: "", title: "error" });
    expect(byId["big-4"]).toMatchObject({ message: "", title: "error" });
    // Inline rows on the same page are unaffected.
    expect(byId["event-2"]?.message).toBe("event 2");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("follows empty source pages that carry a cursor", async () => {
    const c = await setup();
    const real = c.store.events.listByIssue.bind(c.store.events);
    const original = new Map<string, Parameters<typeof real>[0]>();
    let injected = 0;
    vi.spyOn(c.store.events, "listByIssue").mockImplementation(async (q) => {
      const held = q.cursor ? original.get(q.cursor) : undefined;
      if (held) return real(held);
      if (!q.cursor && injected < 2) {
        // An empty page whose cursor resumes the same query.
        const token = `skip-${injected++}`;
        original.set(token, q);
        return { items: [], hasMore: true, nextCursor: token as never };
      }
      return real(q);
    });
    const body = await (
      await get(c, "/api/0/issues/issue-1/events/event-2/")
    ).json();
    expect(injected).toBe(2);
    expect([body.previousEventID, body.nextEventID]).toEqual([
      "event-1",
      "event-3",
    ]);
  });

  it("crosses the archive watermark in both directions", async () => {
    const c = await setup({ archive: true, events: 4 });
    const old = c.rows.slice(0, 2);
    await c.archive.append({
      batchId: "b",
      dayRange: summarizeBatch(old).dayRange,
      rows: old,
    });
    await c.store.events.deleteBatch(
      c.projectId,
      old.map((r) => r.eventId),
    );
    await c.store.meta.compareAndSetArchiveState(c.projectId, null, {
      projectId: c.projectId,
      version: 0,
      archivedThrough: c.rows[1]?.receivedAt as Timestamp,
      seq: 1,
    });
    const third = await (
      await get(c, "/api/0/issues/issue-1/events/event-3/")
    ).json();
    expect([third.previousEventID, third.nextEventID]).toEqual([
      "event-2",
      "event-4",
    ]);
    const oldest = await (
      await get(c, "/api/0/issues/issue-1/events/oldest/")
    ).json();
    expect(oldest.eventID).toBe("event-1");
    expect(oldest.nextEventID).toBe("event-2");
    const second = await (
      await get(c, "/api/0/issues/issue-1/events/event-2/")
    ).json();
    expect([second.previousEventID, second.nextEventID]).toEqual([
      "event-1",
      "event-3",
    ]);
  });
});

describe("bulk status update", () => {
  async function twoIssues() {
    const c = await setup();
    const row = c.rows[0];
    if (!row) throw new Error("rows");
    await c.store.recordEvent(
      {
        projectId: c.projectId,
        issueId: "issue-2" as IssueId,
        eventId: "event-x" as EventId,
        receivedAt: row.receivedAt,
        timestamp: row.timestamp,
        fingerprint: "fp2",
        title: "second",
        culprit: "test",
        type: "Error",
        metadata: {},
        level: "error",
      },
      { ...row, issueId: "issue-2" as IssueId, eventId: "event-x" as EventId },
    );
    return c;
  }
  const put = async (c: Requester, query: string, body: unknown) =>
    c.app.request(`/api/0/projects/org/project/issues/${query}`, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const statusOf = async (c: Awaited<ReturnType<typeof setup>>, id: string) =>
    (await c.store.issues.get(c.projectId, id as IssueId))?.status;

  it("updates every listed issue", async () => {
    const c = await twoIssues();
    const response = await put(c, "?id=issue-1&id=issue-2", {
      status: "resolved",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "resolved",
      statusDetails: {},
    });
    expect(await statusOf(c, "issue-1")).toBe("resolved");
    expect(await statusOf(c, "issue-2")).toBe("resolved");
  });

  it("writes nothing when any id is unknown", async () => {
    const c = await twoIssues();
    const response = await put(c, "?id=issue-1&id=missing", {
      status: "ignored",
    });
    expect(response.status).toBe(404);
    expect(await statusOf(c, "issue-1")).toBe("unresolved");
  });

  it("validates the id count, query parameters and body", async () => {
    const c = await twoIssues();
    const many = (n: number) =>
      `?${Array.from({ length: n }, () => "id=issue-1").join("&")}`;
    expect((await put(c, "", { status: "resolved" })).status).toBe(400);
    expect((await put(c, many(101), { status: "resolved" })).status).toBe(400);
    expect((await put(c, many(100), { status: "resolved" })).status).toBe(200);
    expect(
      (await put(c, "?id=issue-1&status=x", { status: "resolved" })).status,
    ).toBe(400);
    expect((await put(c, "?id=issue-1", { status: "bogus" })).status).toBe(400);
  });

  it("does not reach another organization's project", async () => {
    const c = await twoIssues();
    const response = await c.app.request(
      "/api/0/projects/other/project/issues/?id=issue-1",
      {
        method: "PUT",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      },
    );
    expect(response.status).toBe(404);
  });
});

describe("DSN keys", () => {
  it("omits dsn without ingestUrl and never emits the secret", async () => {
    const c = await setup();
    const keys = await (
      await get(c, "/api/0/projects/org/project/keys/")
    ).json();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ name: "Default", isActive: true });
    expect(keys[0]).not.toHaveProperty("dsn");
    expect(keys[0]).not.toHaveProperty("secret");
    expect(typeof keys[0].public).toBe("string");
    expect((await get(c, "/api/0/projects/other/project/keys/")).status).toBe(
      404,
    );
  });

  it("builds the public DSN from ingestUrl and flags revoked keys", async () => {
    const c = await setup({ ingestUrl: "https://ingest.example.com" });
    const [key] = await c.store.projects.listKeys(c.projectId);
    if (!key) throw new Error("key");
    await c.store.projects.putKey({
      id: "revoked" as ProjectKeyId,
      projectId: c.projectId,
      publicKey: "deadbeef",
      revokedAt: c.clock.now(),
    });
    const keys = await (
      await get(c, "/api/0/projects/org/project/keys/")
    ).json();
    const active = keys.find(
      (k: { public: string }) => k.public === key.publicKey,
    );
    expect(active.dsn.public).toBe(
      `https://${key.publicKey}@ingest.example.com/${c.projectId}`,
    );
    const revoked = keys.find((k: { id: string }) => k.id === "revoked");
    expect(revoked.isActive).toBe(false);
  });

  it("keeps an ingest path prefix in front of the project ID", async () => {
    const c = await setup({ ingestUrl: "https://example.com/errtraq/" });
    const [key] = await c.store.projects.listKeys(c.projectId);
    if (!key) throw new Error("key");
    const [listed] = await (
      await get(c, "/api/0/projects/org/project/keys/")
    ).json();
    expect(listed.dsn.public).toBe(
      `https://${key.publicKey}@example.com/errtraq/${c.projectId}`,
    );
  });
});

describe("CORS", () => {
  const origin = "https://ui.example.com";
  it("is off by default", async () => {
    const c = await setup();
    const response = await c.app.request("/api/0/", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET" },
    });
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers a preflight without a token and exposes Link", async () => {
    const c = await setup({ cors: { origins: [origin] } });
    const response = await c.app.request(
      "/api/0/projects/org/project/issues/",
      {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "PUT",
          "access-control-request-headers": "authorization,content-type",
        },
      },
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(response.headers.get("access-control-max-age")).toBe("86400");
    expect(response.headers.get("access-control-allow-methods")).toContain(
      "PUT",
    );
    const allowed = response.headers.get("access-control-allow-headers") ?? "";
    expect(allowed.toLowerCase()).toContain("authorization");
    const real = await c.app.request("/api/0/issues/issue-1/events/", {
      headers: { ...auth, origin },
    });
    expect(real.headers.get("access-control-allow-origin")).toBe(origin);
    expect(real.headers.get("access-control-expose-headers")).toContain("Link");
    const unauthenticated = await c.app.request("/api/0/", {
      headers: { origin },
    });
    expect(unauthenticated.status).toBe(401);
  });

  it("does not allow other origins", async () => {
    const c = await setup({ cors: { origins: [origin], maxAgeSec: 60 } });
    const response = await c.app.request("/api/0/", {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example.com",
        "access-control-request-method": "GET",
      },
    });
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rejects wildcards and malformed origins at construction", async () => {
    for (const bad of [
      "*",
      "https://ui.example.com/path",
      "ui.example.com",
      "",
    ])
      await expect(setup({ cors: { origins: [bad] } })).rejects.toThrow();
    await expect(setup({ cors: { origins: [] } })).rejects.toThrow();
  });
});

describe("issue events filter", () => {
  /** 12 events, 1 to 12 seconds in: even ones prod, every third a Firefox, every 4th r1. */
  async function filtered() {
    const c = await setup({ events: 0 });
    for (let n = 1; n <= 12; n++) {
      const receivedAt = toTimestamp(
        new Date(Date.parse(c.clock.now()) + n * 1000),
      );
      await c.store.recordEvent(
        {
          projectId: c.projectId,
          issueId: "issue-1" as IssueId,
          eventId: `event-${n}` as EventId,
          receivedAt,
          timestamp: receivedAt,
          fingerprint: "fp",
          title: "error",
          culprit: "test",
          type: "Error",
          metadata: {},
          level: "error",
        },
        {
          projectId: c.projectId,
          issueId: "issue-1" as IssueId,
          eventId: `event-${n}` as EventId,
          receivedAt,
          timestamp: receivedAt,
          level: n === 12 ? "fatal" : "error",
          environment: n % 2 === 0 ? "prod" : "staging",
          ...(n % 4 === 0 ? { release: "r1" } : {}),
          tags: {
            browser: n % 3 === 0 ? "Firefox" : "Chrome",
            ua: "a b",
          },
          payload: { message: `event ${n}` },
        },
      );
    }
    c.clock.advance(12_500);
    return c;
  }
  const ids = async (c: Awaited<ReturnType<typeof filtered>>, q: string) => {
    const response = await get(c, `/api/0/issues/issue-1/events/?${q}`);
    expect(response.status, q).toBe(200);
    return {
      ids: ((await response.json()) as { eventID: string }[]).map(
        (e) => e.eventID.split("-")[1],
      ),
      link: response.headers.get("link") ?? "",
    };
  };

  it("narrows by statsPeriod and start/end with the project route's semantics", async () => {
    const c = await filtered();
    expect((await ids(c, "statsPeriod=3s")).ids).toEqual(["12", "11", "10"]);
    expect((await ids(c, "statsPeriod=24h")).ids).toHaveLength(12);
    expect((await ids(c, "statsPeriod=")).ids).toHaveLength(12);
    const start = new Date(Date.parse(c.clock.now()) - 12_500 + 10_000);
    expect((await ids(c, `start=${start.toISOString()}`)).ids).toEqual([
      "12",
      "11",
      "10",
    ]);
    for (const q of [
      "statsPeriod=nope",
      "statsPeriod=0h",
      "statsPeriod=24h&start=2024-01-01T00:00:00Z",
      "start=nope",
    ]) {
      const response = await get(c, `/api/0/issues/issue-1/events/?${q}`);
      expect(response.status, q).toBe(400);
      expect(await response.json()).toHaveProperty("detail");
    }
  });

  it("ANDs query terms over fields and tags, with quoted values", async () => {
    const c = await filtered();
    const q = (text: string) => `query=${encodeURIComponent(text)}`;
    expect((await ids(c, q("environment:prod browser:Firefox"))).ids).toEqual([
      "12",
      "6",
    ]);
    expect((await ids(c, q("level:fatal"))).ids).toEqual(["12"]);
    expect((await ids(c, q("release:r1 environment:prod"))).ids).toEqual([
      "12",
      "8",
      "4",
    ]);
    expect((await ids(c, q('ua:"a b"'))).ids).toHaveLength(12);
    expect((await ids(c, q('ua:"a c"'))).ids).toHaveLength(0);
    expect((await ids(c, q("browser:firefox"))).ids).toEqual([]);
    expect(
      (await ids(c, `${q("environment:prod")}&statsPeriod=6s`)).ids,
    ).toEqual(["12", "10", "8"]);
    // No query is the unfiltered list.
    expect((await ids(c, "query=")).ids).toHaveLength(12);
  });

  it("pages single events within the list's filter", async () => {
    const c = await filtered();
    const one = async (path: string) => {
      const response = await get(c, path);
      expect(response.status, `${path} ${await response.clone().text()}`).toBe(
        200,
      );
      return (await response.json()) as {
        eventID: string;
        previousEventID: string | null;
        nextEventID: string | null;
      };
    };
    const base = "/api/0/issues/issue-1/events";
    // Unfiltered: the issue's own order (event-n is n seconds in).
    expect(await one(`${base}/event-4/`)).toMatchObject({
      previousEventID: "event-3",
      nextEventID: "event-5",
    });
    // Even events are prod: the neighbours of event-4 skip the staging ones.
    const prod = `query=${encodeURIComponent("environment:prod")}`;
    expect(await one(`${base}/event-4/?${prod}`)).toMatchObject({
      previousEventID: "event-2",
      nextEventID: "event-6",
    });
    expect(await one(`${base}/latest/?${prod}`)).toMatchObject({
      eventID: "event-12",
      nextEventID: null,
    });
    expect(await one(`${base}/oldest/?${prod}`)).toMatchObject({
      eventID: "event-2",
      previousEventID: null,
    });
    const firefox = `query=${encodeURIComponent("browser:Firefox")}`;
    expect(await one(`${base}/event-6/?${firefox}`)).toMatchObject({
      previousEventID: "event-3",
      nextEventID: "event-9",
    });
    expect(await one(`${base}/latest/?${firefox}`)).toMatchObject({
      eventID: "event-12",
    });
    // Nothing matches: latest and oldest are 404, an id still shows with no neighbours.
    const none = `query=${encodeURIComponent("environment:nowhere")}`;
    expect((await get(c, `${base}/latest/?${none}`)).status).toBe(404);
    expect(await one(`${base}/event-4/?${none}`)).toMatchObject({
      previousEventID: null,
      nextEventID: null,
    });
    expect((await get(c, `${base}/event-4/?query=boom`)).status).toBe(400);
  });

  it("counts filtered events per bucket for the trend chart", async () => {
    const c = await filtered();
    const counts = async (query: string, period?: string) => {
      const params = new URLSearchParams({ query });
      if (period) params.set("statsPeriod", period);
      const response = await get(
        c,
        `/api/0/issues/issue-1/event-counts/?${params}`,
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        step: number;
        points: [number, number][];
        examined: number;
        complete: boolean;
      };
    };
    const daily = await counts("environment:prod");
    expect(daily.step).toBe(86_400);
    expect(daily.points).toHaveLength(30);
    expect(daily.complete).toBe(true);
    expect(daily.examined).toBe(12);
    expect(daily.points.reduce((sum, [, n]) => sum + n, 0)).toBe(6);
    // Points are the window's bucket starts, ascending and evenly spaced.
    for (let i = 1; i < daily.points.length; i++)
      expect(
        (daily.points[i]?.[0] ?? 0) - (daily.points[i - 1]?.[0] ?? 0),
      ).toBe(86_400);
    const hourly = await counts("browser:Firefox release:*", "24h");
    expect(hourly.step).toBe(3600);
    expect(hourly.points).toHaveLength(24);
    expect(hourly.points.reduce((sum, [, n]) => sum + n, 0)).toBe(1);
    expect((await counts("", "7d")).points).toHaveLength(7);
    for (const bad of [
      "/api/0/issues/issue-1/event-counts/?statsPeriod=1y",
      "/api/0/issues/issue-1/event-counts/?query=boom",
      "/api/0/issues/issue-1/event-counts/?bogus=1",
    ])
      expect((await get(c, bad)).status, bad).toBe(400);
    expect((await get(c, "/api/0/issues/nope/event-counts/")).status).toBe(404);
  });

  it("rejects free text, malformed terms and lists, empties and limits", async () => {
    const c = await filtered();
    const many = Array.from({ length: 11 }, (_, i) => `k${i}:v`).join(" ");
    const items = Array.from({ length: 51 }, (_, i) => `v${i}`).join(",");
    for (const text of [
      "boom",
      "environment:prod boom",
      "!boom",
      "!environment:!prod",
      "environment:!!prod",
      "!!environment:prod",
      "*:x",
      "!*:x",
      "browser:[Firefox,Chrome",
      "browser:[]",
      "browser:[Firefox,,Chrome]",
      "browser:[Firefox]x",
      ":prod",
      "!:prod",
      "environment:",
      "!environment:",
      'environment:"',
      'environment:"prod"x',
      `browser:${"x".repeat(257)}`,
      `browser:[${items}]`,
      many,
    ]) {
      const response = await get(
        c,
        `/api/0/issues/issue-1/events/?query=${encodeURIComponent(text)}`,
      );
      expect(response.status, text).toBe(400);
      expect(await response.json()).toEqual({
        detail: expect.stringMatching(/^Unsupported query: /),
      });
    }
    // A bare `*` is the key present with any value.
    const count = async (text: string) => {
      const response = await get(
        c,
        `/api/0/issues/issue-1/events/?limit=100&query=${encodeURIComponent(text)}`,
      );
      expect(response.status, text).toBe(200);
      return ((await response.json()) as unknown[]).length;
    };
    expect(await count("browser:*")).toBe(12);
    expect(await count("release:*")).toBe(3);
    expect(await count("release:* environment:prod")).toBe(3);
    expect(await count("missing:*")).toBe(0);
    // Negation, wildcards and lists (see also "filters by negation, wildcards and lists").
    expect(await count("!environment:prod")).toBe(6);
    expect(await count("environment:!prod")).toBe(6);
    expect(await count("browser:Fire*")).toBe(4);
    expect(await count("browser:[Firefox,Chrome]")).toBe(12);
    const ten = Array.from({ length: 10 }, (_, i) => `k${i}:v`).join(" ");
    expect(
      (
        await get(
          c,
          `/api/0/issues/issue-1/events/?query=${encodeURIComponent(ten)}`,
        )
      ).status,
    ).toBe(200);
    expect((await get(c, "/api/0/issues/issue-1/events/?bogus=1")).status).toBe(
      400,
    );
  });

  it("filters by negation, wildcards and lists", async () => {
    const c = await filtered();
    const q = (text: string) => `query=${encodeURIComponent(text)}`;
    const only = async (text: string) => (await ids(c, q(text))).ids;
    expect(await only("!environment:prod")).toEqual([
      "11",
      "9",
      "7",
      "5",
      "3",
      "1",
    ]);
    // A missing release satisfies a negation; `!key:*` is "has no value".
    expect(await only("!release:r1")).toHaveLength(9);
    expect(await only("!release:*")).toEqual([
      "11",
      "10",
      "9",
      "7",
      "6",
      "5",
      "3",
      "2",
      "1",
    ]);
    expect(await only("release:r*")).toEqual(["12", "8", "4"]);
    expect(await only("browser:*refox environment:*")).toEqual([
      "12",
      "9",
      "6",
      "3",
    ]);
    expect(await only("browser:Fire* !environment:prod")).toEqual(["9", "3"]);
    expect(await only("browser:firefox*")).toEqual([]);
    expect(await only('ua:"a *"')).toHaveLength(12);
    expect(await only('ua:"a \\*"')).toHaveLength(0);
    expect(await only("browser:[Firefox,Safari]")).toEqual([
      "12",
      "9",
      "6",
      "3",
    ]);
    expect(await only("level:[fatal,warning] environment:[prod, dev]")).toEqual(
      ["12"],
    );
    expect(await only("!browser:[Firefox,Chrome]")).toEqual([]);
    expect(await only("!level:[fatal,warning] release:[r1,r2]")).toEqual([
      "8",
      "4",
    ]);
    expect(await only('!ua:["a b","c"]')).toEqual([]);
    // The single-event routes and the trend share the grammar.
    const base = "/api/0/issues/issue-1/events";
    const latest = await get(c, `${base}/latest/?${q("!environment:prod")}`);
    expect(await latest.json()).toMatchObject({ eventID: "event-11" });
    const oldest = await get(c, `${base}/oldest/?${q("browser:Fire*")}`);
    expect(await oldest.json()).toMatchObject({ eventID: "event-3" });
    const trend = await get(
      c,
      `/api/0/issues/issue-1/event-counts/?${q("!environment:prod browser:[Chrome]")}`,
    );
    expect(trend.status).toBe(200);
    const body = (await trend.json()) as { points: [number, number][] };
    expect(body.points.reduce((sum, [, n]) => sum + n, 0)).toBe(4);
  });

  it("says results=true on a short page whose cursor continues", async () => {
    const c = await filtered();
    // The store keeps handing back empty pages that continue, as when stale keys are examined.
    const spy = vi
      .spyOn(c.store.events, "listByIssue")
      .mockImplementation(async () => ({
        items: [],
        hasMore: true,
        nextCursor: "more" as never,
      }));
    const response = await get(
      c,
      `/api/0/issues/issue-1/events/?limit=5&query=${encodeURIComponent("browser:Firefox")}`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    // The walk is bounded: 20 underlying requests, not an unbounded loop.
    expect(spy).toHaveBeenCalledTimes(20);
    expect(response.headers.get("link")).toMatch(
      /rel="next"; results="true"; cursor="[^"]+"/,
    );
  });
});
