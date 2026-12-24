import {
  bootstrapProject,
  type EventId,
  type IssueId,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

/**
 * GF-a (GRAFANA_PLAN.md): the requests Grafana's Sentry data source (grafana/sentry-datasource,
 * `pkg/sentry`, read 2026-12-06) makes for "Save & test", the Issues query and its editor's
 * pickers, replayed as it sends them: trailing slashes, `Bearer`, its User-Agent, zone-less
 * times, `limit=10000`, repeated `project` and `environment`.
 */
const AGENT = { "user-agent": "grafana-sentry-datasource/2.2.1" };

async function setup() {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const kv = new MemoryKV(clock);
  const boot = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const ta = await createTestAuth();
  const app = createApiApp({ store, clock, kv, auth: ta.settings });
  // A dashboard's token: read only.
  const headers = { ...(await ta.headers("org", ["event:read"])), ...AGENT };
  const get = (path: string, extra: Record<string, string> = {}) =>
    app.request(path, { headers: { ...headers, ...extra } });
  for (const n of [1, 2]) {
    const at = toTimestamp(new Date(Date.parse(clock.now()) + n * 1000));
    await store.recordEvent(
      {
        projectId: boot.project.id,
        issueId: `issue-${n}` as IssueId,
        eventId: `event-${n}` as EventId,
        receivedAt: at,
        timestamp: at,
        fingerprint: `fp-${n}`,
        title: `error ${n}`,
        culprit: "test",
        type: "Error",
        metadata: {},
        level: "error",
      },
      {
        projectId: boot.project.id,
        issueId: `issue-${n}` as IssueId,
        eventId: `event-${n}` as EventId,
        receivedAt: at,
        timestamp: at,
        level: n === 1 ? "error" : "warning",
        environment: n === 1 ? "production" : "staging",
        tags: { "browser.name": n === 1 ? "Chrome" : "Firefox" },
        payload: { message: `event ${n}` },
      },
    );
  }
  return { store, clock, boot, ta, get };
}

/** Grafana's zone-less time format (`2006-01-02T15:04:05`), in UTC. */
const plain = (ms: number) => new Date(ms).toISOString().slice(0, 19);

describe("Grafana's Sentry data source", () => {
  it("passes Save & test: the organization's projects, with environments", async () => {
    const t = await setup();
    const response = await t.get("/api/0/organizations/org/projects/");
    expect(response.status).toBe(200);
    const projects = (await response.json()) as Record<string, unknown>[];
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      id: t.boot.project.id,
      slug: "project",
      environments: [],
    });
  });

  it("answers the Issues query with its 10000 limit and zone-less UTC times", async () => {
    const t = await setup();
    const now = Date.parse(t.clock.now());
    const query = (from: number, to: number, extra = "") =>
      t.get(
        `/api/0/organizations/org/issues/?query=is:unresolved&start=${plain(from)}&end=${plain(to)}&limit=10000&project=${t.boot.project.id}${extra}`,
      );
    const response = await query(now - 3600_000, now + 3600_000);
    expect(response.status).toBe(200);
    const issues = (await response.json()) as Record<string, unknown>[];
    expect(issues.map((i) => i.id).sort()).toEqual(["issue-1", "issue-2"]);
    // The fields the plugin decodes strictly: count as a string, the dates as RFC 3339.
    expect(issues[0]).toMatchObject({
      count: "1",
      level: "error",
      status: "unresolved",
      project: { slug: "project" },
    });
    expect(Number.isNaN(Date.parse(String(issues[0]?.lastSeen)))).toBe(false);
    // The times are UTC: a window that ends just before the events (in UTC) finds nothing,
    // whatever the server's own zone is.
    const before = await query(now - 3600_000, now);
    expect(await before.json()).toEqual([]);
  });

  it("serves at most 100 issues for any limit up to 10000, and refuses more", async () => {
    const t = await setup();
    const spy = vi.spyOn(t.store.issues, "list");
    const at = (limit: number) =>
      t.get(
        `/api/0/organizations/org/issues/?query=&limit=${limit}&project=${t.boot.project.id}`,
      );
    expect((await at(10000)).status).toBe(200);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ limit: 100 });
    expect((await at(25)).status).toBe(200);
    expect(spy.mock.calls[1]?.[0]).toMatchObject({ limit: 25 });
    expect((await at(10001)).status).toBe(400);
  });

  it("refuses an environment filter on issues with a detail the panel shows", async () => {
    const t = await setup();
    const response = await t.get(
      `/api/0/organizations/org/issues/?query=&project=${t.boot.project.id}&environment=production`,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      detail: "Issues cannot be filtered by environment",
    });
  });

  it("lists no teams and the counted tag keys for the editor's pickers", async () => {
    const t = await setup();
    const teams = await t.get("/api/0/organizations/org/teams/");
    expect(teams.status).toBe(200);
    expect(await teams.json()).toEqual([]);
    expect(teams.headers.get("link")).toBeNull();
    const tags = await t.get("/api/0/organizations/org/tags/");
    expect(tags.status).toBe(200);
    expect(await tags.json()).toContainEqual({
      key: "environment",
      name: "environment",
    });
    // Teams are organization metadata: an org:read token is enough.
    const metadataOnly = await t.ta.headers("org", ["org:read"]);
    expect(
      (
        await t.get("/api/0/organizations/org/teams/", {
          authorization: metadataOnly.authorization ?? "",
        })
      ).status,
    ).toBe(200);
    expect((await t.get("/api/0/organizations/other/teams/")).status).toBe(404);
  });

  describe("Events query", () => {
    const events = async (
      t: Awaited<ReturnType<typeof setup>>,
      extra: string,
    ) => {
      const now = Date.parse(t.clock.now());
      return t.get(
        `/api/0/organizations/org/events/?start=${plain(now - 3600_000)}&end=${plain(now + 3600_000)}&per_page=100&project=${t.boot.project.id}${extra}`,
      );
    };

    it("answers the requested columns, newest first", async () => {
      const t = await setup();
      const response = await events(
        t,
        "&query=&field=id&field=title&field=timestamp&field=level&field=environment&field=tags[browser.name]&field=issue&field=message",
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: Record<string, unknown>[];
      };
      expect(body.data.map((row) => row.id)).toEqual(["event-2", "event-1"]);
      expect(body.data[1]).toEqual({
        id: "event-1",
        title: "error 1",
        timestamp: expect.any(String),
        level: "error",
        environment: "production",
        "tags[browser.name]": "Chrome",
        issue: "issue-1",
        message: "event 1",
      });
    });

    it("filters with the query grammar, issue:<id> and the plugin's environment", async () => {
      const t = await setup();
      const ids = async (extra: string) =>
        (
          (await (await events(t, `&field=id${extra}`)).json()) as {
            data: { id: string }[];
          }
        ).data.map((row) => row.id);
      expect(await ids("&query=level:warning")).toEqual(["event-2"]);
      expect(await ids("&query=issue:issue-1")).toEqual(["event-1"]);
      expect(await ids("&environment=production")).toEqual(["event-1"]);
      expect(await ids("&environment=production&environment=staging")).toEqual([
        "event-2",
        "event-1",
      ]);
      expect(await ids("&sort=timestamp")).toEqual(["event-1", "event-2"]);
    });

    it("refuses aggregates, personal data, unknown sorts and a missing project", async () => {
      const t = await setup();
      for (const extra of [
        "&field=count()",
        "&field=user.email",
        "&sort=-count",
        "&query=free text",
      ]) {
        const response = await events(t, extra);
        expect(response.status, extra).toBe(400);
        expect(
          ((await response.json()) as { detail: string }).detail,
          extra,
        ).toMatch(/^Unsupported/);
      }
      expect(
        (await t.get("/api/0/organizations/org/events/?field=id")).status,
      ).toBe(400);
    });
  });

  describe("Events Stats query", () => {
    type Series = { data: [number, [{ count: number }]][]; order?: number };
    const stats = (
      t: Awaited<ReturnType<typeof setup>>,
      extra: string,
      hours = 2,
    ) => {
      const now = Date.parse(t.clock.now());
      // RFC 3339 with a zone, as the plugin sends for events-stats.
      const start = new Date(now - hours * 3600_000).toISOString().slice(0, 19);
      const end = new Date(now + 3600_000).toISOString().slice(0, 19);
      return t.get(
        `/api/0/organizations/org/events-stats/?start=${start}Z&end=${end}Z&interval=30s&partial=1&excludeOther=1&project=${t.boot.project.id}${extra}`,
      );
    };

    it("draws the top issues on shared hourly timestamps, as the plugin parses them", async () => {
      const t = await setup();
      const response = await stats(
        t,
        "&query=&field=count()&field=issue&yAxis=count()&topEvents=5",
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, Series>;
      expect(Object.keys(body).sort()).toEqual(["issue-1", "issue-2"]);
      const one = body["issue-1"] as Series;
      const two = body["issue-2"] as Series;
      // A 30 s interval is widened to whole hours; every series has the same timestamps (seconds).
      expect(one.data.map(([t]) => t)).toEqual(two.data.map(([t]) => t));
      expect(one.data.length).toBeGreaterThanOrEqual(3);
      expect(one.data.length).toBeLessThanOrEqual(4);
      for (const [time, cell] of one.data) {
        expect(time % 3600).toBe(0);
        expect(cell).toHaveLength(1);
      }
      const total = (s: Series) =>
        s.data.reduce((sum, [, [cell]]) => sum + cell.count, 0);
      expect(total(one)).toBe(1);
      expect(total(two)).toBe(1);
      expect(new Set([one.order, two.order])).toEqual(new Set([0, 1]));
    });

    it("keeps only the top N, and names series by title when grouped by title", async () => {
      const t = await setup();
      const topOne = (await (
        await stats(t, "&field=count()&field=issue&yAxis=count()&topEvents=1")
      ).json()) as Record<string, Series>;
      expect(Object.keys(topOne)).toHaveLength(1);
      const byTitle = (await (
        await stats(t, "&field=count()&field=title&yAxis=count()")
      ).json()) as Record<string, Series>;
      expect(Object.keys(byTitle).sort()).toEqual(["error 1", "error 2"]);
    });

    it("draws one issue without a group-by", async () => {
      const t = await setup();
      const response = await stats(t, "&yAxis=count()&query=issue:issue-1");
      expect(response.status).toBe(200);
      const body = (await response.json()) as Series;
      expect(body.data.length).toBeGreaterThanOrEqual(3);
      expect(body.data.reduce((sum, [, [cell]]) => sum + cell.count, 0)).toBe(
        1,
      );
    });

    it("draws the project-wide total as one series, the sum of the issues", async () => {
      const t = await setup();
      for (const extra of ["&yAxis=count()", "&field=count()", ""]) {
        const response = await stats(t, extra);
        expect(response.status, extra).toBe(200);
        const body = (await response.json()) as Series;
        const one = (await (
          await stats(t, "&yAxis=count()&query=issue:issue-1")
        ).json()) as Series;
        const two = (await (
          await stats(t, "&yAxis=count()&query=issue:issue-2")
        ).json()) as Series;
        expect(body.order).toBeUndefined();
        expect(body.data.map(([time]) => time)).toEqual(
          one.data.map(([time]) => time),
        );
        expect(body.data.map(([, [cell]]) => cell.count)).toEqual(
          one.data.map(
            ([, [cell]], i) => cell.count + (two.data[i]?.[1][0]?.count ?? 0),
          ),
        );
        expect(body.data.reduce((sum, [, [cell]]) => sum + cell.count, 0)).toBe(
          2,
        );
      }
    });

    it("answers zero buckets on the same timestamps for a project-wide range without events", async () => {
      const t = await setup();
      const now = Date.parse(t.clock.now());
      const start = new Date(now - 10 * 86_400_000).toISOString();
      const end = new Date(now - 10 * 86_400_000 + 3 * 3600_000).toISOString();
      const response = await t.get(
        `/api/0/organizations/org/events-stats/?yAxis=count()&start=${start}&end=${end}&project=${t.boot.project.id}`,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Series;
      expect(body.data.length).toBeGreaterThanOrEqual(3);
      expect(
        body.data.every(
          ([time, [cell]]) => time % 3600 === 0 && cell.count === 0,
        ),
      ).toBe(true);
    });

    it("answers no series for a range without events", async () => {
      const t = await setup();
      const now = Date.parse(t.clock.now());
      const start = new Date(now - 10 * 86_400_000).toISOString();
      const end = new Date(now - 9 * 86_400_000).toISOString();
      const response = await t.get(
        `/api/0/organizations/org/events-stats/?field=count()&field=issue&yAxis=count()&start=${start}&end=${end}&project=${t.boot.project.id}`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    });

    it("refuses what it cannot count exactly, with a detail", async () => {
      const t = await setup();
      for (const extra of [
        "&yAxis=count_unique(user)",
        "&yAxis=count()&environment=production",
        "&yAxis=count()&query=level:error",
        "&field=count()&field=issue&yAxis=count_unique(user)",
        "&field=count()&field=issue&field=release&yAxis=count()",
        "&field=count()&field=issue&yAxis=count()&environment=production",
        "&field=count()&field=issue&yAxis=count()&query=level:error",
        "&field=count()&field=issue&yAxis=count()&topEvents=11",
      ]) {
        const response = await stats(t, extra);
        expect(response.status, extra).toBe(400);
        expect(
          typeof ((await response.json()) as { detail?: unknown }).detail,
          extra,
        ).toBe("string");
      }
      expect((await stats(t, "&field=issue", 32 * 24)).status).toBe(400);
      expect((await stats(t, "&yAxis=count()", 32 * 24)).status).toBe(400);
      (t.store.capabilities as { issueStats: boolean }).issueStats = false;
      expect((await stats(t, "&field=issue")).status).toBe(400);
      expect((await stats(t, "&yAxis=count()")).status).toBe(400);
    });
  });
});
