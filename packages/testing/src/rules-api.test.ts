import {
  bootstrapProject,
  type Project,
  validateAlertRules,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth } from "./test-auth.js";

const base = "/api/0/projects/org/project/rules/";
const NOTIFY =
  "sentry.rules.actions.notify_event_service.NotifyEventServiceAction";
const NEW = "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition";
const FREQ = "sentry.rules.conditions.event_frequency.EventFrequencyCondition";
const READ = ["event:read", "event:write", "alerts:read"];
const ALL = [...READ, "alerts:write"];

const rule = (extra: Record<string, unknown> = {}) => ({
  name: "New issues",
  frequency: 5,
  actionMatch: "all",
  conditions: [{ id: NEW }],
  actions: [{ id: NOTIFY, service: "ops" }],
  ...extra,
});

async function setup(options: { channels?: boolean } = {}) {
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
  const app = createApiApp({
    store,
    clock,
    kv,
    // The durable KV group, where the notifier records the last-fired time of a rule.
    alertLastKv: kv,
    auth: ta.settings,
    ids: new DeterministicIdGen(),
    ...(options.channels === false
      ? {}
      : {
          alertChannels: {
            ops: { type: "slack" as const },
            hook: { type: "webhook" as const },
          },
        }),
  });
  const admin = await ta.headers("org", ALL);
  const call = (
    method: string,
    path: string,
    init: {
      headers?: Record<string, string>;
      body?: unknown;
      etag?: string | null;
    } = {},
  ) =>
    app.request(path, {
      method,
      headers: {
        ...(init.headers ?? admin),
        ...(init.etag ? { "if-match": init.etag } : {}),
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      ...(init.body === undefined
        ? {}
        : {
            body:
              typeof init.body === "string"
                ? init.body
                : JSON.stringify(init.body),
          }),
    });
  /** Read the version, then write with it. */
  const etag = async () =>
    (await call("GET", base)).headers.get("etag") as string;
  const create = async (body: unknown = rule()) =>
    call("POST", base, { body, etag: await etag() });
  return { store, boot, ta, app, admin, call, etag, create, kv };
}

describe("the alert rules API", () => {
  it("creates, lists, reads, edits and deletes a rule, bumping the version each time", async () => {
    const c = await setup();
    const empty = await c.call("GET", base);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual([]);
    expect(empty.headers.get("etag")).toBe('"0"');

    const created = await c.create(
      rule({
        frequency: 60,
        environment: "production",
        filters: [
          {
            id: "sentry.rules.filters.level.LevelFilter",
            match: "gte",
            level: "40",
          },
          {
            id: "sentry.rules.filters.age_comparison.AgeComparisonFilter",
            comparison_type: "older",
            value: 3,
            time: "day",
          },
          {
            id: "sentry.rules.filters.tagged_event.TaggedEventFilter",
            key: "browser",
            match: "eq",
            value: "firefox",
          },
        ],
        actions: [
          { id: NOTIFY, service: "ops" },
          { id: NOTIFY, service: "hook" },
        ],
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get("etag")).toBe('"1"');
    const body = (await created.json()) as { id: string };
    expect(body).toMatchObject({
      name: "New issues",
      status: "active",
      frequency: 60,
      environment: "production",
      actionMatch: "all",
      filterMatch: "all",
      conditions: [{ id: NEW }],
      actions: [
        { id: NOTIFY, service: "ops" },
        { id: NOTIFY, service: "hook" },
      ],
      projects: ["project"],
    });
    // The stored rule is errtraq's model: minutes become throttleSec, filters the all-of record.
    const stored = (await c.store.projects.get(c.boot.project.id))?.alertRules;
    expect(stored).toEqual([
      {
        id: body.id,
        name: "New issues",
        enabled: true,
        trigger: "new-issue",
        filters: {
          environments: ["production"],
          levels: ["error", "fatal"],
          minIssueAgeSec: 3 * 86_400,
          tags: { browser: "firefox" },
        },
        channels: ["ops", "hook"],
        throttleSec: 3600,
      },
    ]);
    expect(await (await c.call("GET", `${base}${body.id}/`)).json()).toEqual(
      body,
    );
    expect(await (await c.call("GET", base)).json()).toEqual([body]);

    // Edit: disable it and change the condition to a frequency rule.
    const edited = await c.call("PUT", `${base}${body.id}/`, {
      etag: '"1"',
      body: rule({
        status: "disabled",
        conditions: [{ id: FREQ, value: 99, interval: "15m" }],
      }),
    });
    expect(edited.status).toBe(200);
    expect(edited.headers.get("etag")).toBe('"2"');
    expect(await edited.json()).toMatchObject({
      id: body.id,
      status: "disabled",
      conditions: [{ id: FREQ, value: 99, interval: "15m" }],
      frequency: 5,
    });
    // "More than 99 times" is the 100th event in errtraq's model.
    expect(
      (await c.store.projects.get(c.boot.project.id))?.alertRules?.[0],
    ).toMatchObject({
      enabled: false,
      trigger: "frequency",
      frequency: { events: 100, windowSec: 900 },
      throttleSec: 300,
    });

    const removed = await c.call("DELETE", `${base}${body.id}/`, {
      etag: '"2"',
    });
    expect(removed.status).toBe(204);
    expect(removed.headers.get("etag")).toBe('"3"');
    expect(await (await c.call("GET", base)).json()).toEqual([]);
    expect((await c.call("GET", `${base}${body.id}/`)).status).toBe(404);
  });

  it("shows the last-fired time the notifier recorded as lastTriggered, null otherwise", async () => {
    const c = await setup();
    const first = (await (await c.create()).json()) as {
      id: string;
      lastTriggered: unknown;
    };
    expect(first.lastTriggered).toBeNull();
    const second = (await (await c.create(rule({ name: "Other" }))).json()) as {
      id: string;
    };
    const firedAt = "2026-12-04T10:00:00.000Z";
    await c.kv.put(`alert:last:${first.id}`, firedAt, { ttlSec: 60 });
    const list = (await (await c.call("GET", base)).json()) as {
      id: string;
      lastTriggered: string | null;
    }[];
    expect(
      Object.fromEntries(list.map((r) => [r.id, r.lastTriggered])),
    ).toEqual({ [first.id]: firedAt, [second.id]: null });
    const one = await c.call("GET", `${base}${first.id}/`);
    expect(
      ((await one.json()) as { lastTriggered: string }).lastTriggered,
    ).toBe(firedAt);
    // Read only: a client sending it back changes nothing, and the PUT reply carries the stored value.
    const put = await c.call("PUT", `${base}${first.id}/`, {
      body: rule({ lastTriggered: "2000-01-01T00:00:00.000Z" }),
      etag: await c.etag(),
    });
    expect(put.status).toBe(200);
    expect(
      ((await put.json()) as { lastTriggered: string }).lastTriggered,
    ).toBe(firedAt);
    expect(await c.kv.get(`alert:last:${first.id}`)).toBe(firedAt);
    // A KV failure or a garbled value shows as null and does not fail the read.
    await c.kv.put(`alert:last:${first.id}`, "garbage");
    expect(
      (
        (await (await c.call("GET", `${base}${first.id}/`)).json()) as {
          lastTriggered: unknown;
        }
      ).lastTriggered,
    ).toBeNull();
    vi.spyOn(c.kv, "get").mockRejectedValue(new Error("kv down"));
    const failed = await c.call("GET", base);
    expect(failed.status).toBe(200);
    expect(
      ((await failed.json()) as { lastTriggered: unknown }[]).map(
        (r) => r.lastTriggered,
      ),
    ).toEqual([null, null]);
  });
  it("needs alerts:read for lastTriggered like the rest of the rule", async () => {
    const c = await setup();
    const created = (await (await c.create()).json()) as { id: string };
    await c.kv.put(`alert:last:${created.id}`, "2026-12-04T10:00:00.000Z");
    const noScope = await c.ta.headers("org", ["event:read", "event:write"]);
    const denied = await c.call("GET", base, { headers: noScope });
    expect(denied.status).toBe(403);
    expect(JSON.stringify(await denied.json())).not.toContain("2026-12-04");
  });
  it("round-trips every stored shape through the API", async () => {
    const c = await setup();
    const project = (await c.store.projects.get(
      c.boot.project.id,
    )) as NonNullable<Awaited<ReturnType<typeof c.store.projects.get>>>;
    await c.store.projects.put({
      ...project,
      alertRules: validateAlertRules([
        {
          id: "a",
          name: "Frequency",
          enabled: true,
          trigger: "frequency",
          frequency: { events: 10, windowSec: 3600 },
          filters: {
            levels: ["warning", "fatal"],
            environments: ["prod", "stage"],
            releases: ["1.0.0"],
            minIssueAgeSec: 120,
          },
          channels: ["ops"],
          throttleSec: 600,
        },
        {
          id: "b",
          name: "Resolved",
          enabled: false,
          trigger: "resolved",
          filters: { levels: ["debug", "info", "warning"] },
          channels: ["hook"],
          throttleSec: 60,
        },
      ]),
      alertRulesVersion: 4,
    });
    const rules = (await (await c.call("GET", base)).json()) as {
      id: string;
      name: string;
    }[];
    expect(rules.map((r) => r.id)).toEqual(["a", "b"]);
    expect(rules[0]).toMatchObject({
      conditions: [{ id: FREQ, value: 9, interval: "1h" }],
      environment: null,
      frequency: 10,
    });
    expect(
      (rules[0] as unknown as { filters: unknown[] }).filters,
    ).toContainEqual({
      id: "errtraq.rules.filters.levels.LevelsFilter",
      levels: ["warning", "fatal"],
    });
    // Writing each representation back unchanged leaves the stored rule as it was.
    for (const item of rules) {
      const response = await c.call("PUT", `${base}${item.id}/`, {
        etag: await c.etag(),
        body: item,
      });
      expect(response.status).toBe(200);
    }
    const after = (await c.store.projects.get(c.boot.project.id))?.alertRules;
    expect(after?.[1]).toMatchObject({
      trigger: "resolved",
      filters: { levels: ["debug", "info", "warning"] },
      enabled: false,
    });
    expect(after?.[0]).toMatchObject({
      filters: {
        levels: ["warning", "fatal"],
        environments: ["prod", "stage"],
        releases: ["1.0.0"],
        minIssueAgeSec: 120,
      },
      frequency: { events: 10, windowSec: 3600 },
    });
  });

  it("lists the supported ids and the stack's channel names, never a reference", async () => {
    const c = await setup();
    const response = await c.call("GET", `${base}configuration/`);
    expect(response.status).toBe(200);
    const config = (await response.json()) as {
      conditions: { id: string }[];
      actions: { services: unknown[] }[];
    };
    expect(config.conditions.map((x) => x.id)).toContain(NEW);
    expect(config.actions[0]?.services).toEqual([
      { slug: "ops", name: "ops", type: "slack" },
      { slug: "hook", name: "hook", type: "webhook" },
    ]);
  });

  describe("scopes", () => {
    it("require alerts:read to read and alerts:write to write, neither implied by event scopes", async () => {
      const c = await setup();
      const plain = await c.ta.headers("org", ["event:read", "event:write"]);
      const reader = await c.ta.headers("org", READ);
      const onlyAlerts = await c.ta.headers("org", [
        "alerts:read",
        "alerts:write",
      ]);
      for (const path of [base, `${base}configuration/`, `${base}x/`])
        expect((await c.call("GET", path, { headers: plain })).status).toBe(
          403,
        );
      expect(
        (
          await c.call("POST", base, {
            headers: reader,
            body: rule(),
            etag: '"0"',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await c.call("PUT", `${base}x/`, {
            headers: reader,
            body: rule(),
            etag: '"0"',
          })
        ).status,
      ).toBe(403);
      expect(
        (await c.call("DELETE", `${base}x/`, { headers: reader, etag: '"0"' }))
          .status,
      ).toBe(403);
      expect((await c.call("GET", base, { headers: reader })).status).toBe(200);
      // Like the erasure scopes, the alerts scopes come on top of the generic event ones.
      expect((await c.call("GET", base, { headers: onlyAlerts })).status).toBe(
        403,
      );
      // And the other direction: event:write alone cannot reach the rules.
      expect(
        (
          await c.call("POST", base, {
            headers: plain,
            body: rule(),
            etag: '"0"',
          })
        ).status,
      ).toBe(403);
    });

    it("does not reach another organization's project", async () => {
      const c = await setup();
      await c.store.projects.putOrg({
        id: "org-2" as never,
        slug: "other",
        name: "Other",
      });
      await c.store.projects.put({
        id: "project-2" as never,
        orgId: "org-2" as never,
        slug: "p2",
        name: "P2",
        retentionDays: 30,
      });
      expect(
        (await c.call("GET", "/api/0/projects/other/p2/rules/")).status,
      ).toBe(404);
    });

    it("are valid scope claims of an errtraq-signed token", async () => {
      const c = await setup();
      expect(
        (await c.call("GET", base, { headers: await c.ta.headers("org", ALL) }))
          .status,
      ).toBe(200);
    });
  });

  describe("the version", () => {
    it("answers 409 for a stale edit, accepts a write without If-Match, and accepts the current ETag", async () => {
      const c = await setup();
      const first = await c.create();
      const id = ((await first.json()) as { id: string }).id;
      // A second writer moved the version on.
      expect((await c.create(rule({ name: "Second" }))).status).toBe(201);
      const stale = await c.call("PUT", `${base}${id}/`, {
        etag: '"1"',
        body: rule(),
      });
      expect(stale.status).toBe(409);
      expect(
        (await c.call("DELETE", `${base}${id}/`, { etag: '"1"' })).status,
      ).toBe(409);
      expect(
        (await c.call("POST", base, { body: rule(), etag: '"1"' })).status,
      ).toBe(409);
      // Nothing was written by the refused calls.
      expect(
        (await c.store.projects.get(c.boot.project.id))?.alertRulesVersion,
      ).toBe(2);
      // Like Sentry, a write without If-Match is unconditional.
      expect(
        (await c.call("PUT", `${base}${id}/`, { body: rule() })).status,
      ).toBe(200);
      expect((await c.call("POST", base, { body: rule() })).status).toBe(201);
      expect(
        (
          await c.call("PUT", `${base}${id}/`, {
            etag: await c.etag(),
            body: rule(),
          })
        ).status,
      ).toBe(200);
      // A weak tag of the current version is as good as the strong one.
      expect(
        (
          await c.call("PUT", `${base}${id}/`, {
            etag: `W/${await c.etag()}`,
            body: rule(),
          })
        ).status,
      ).toBe(200);
    });
  });

  describe("the version race", () => {
    it("writes through a conditional put and answers 409 when a writer slips in after the read", async () => {
      const c = await setup();
      const tag = await c.etag();
      const projects = c.store.projects;
      const put = projects.put.bind(projects);
      const expected: Array<number | undefined> = [];
      let slipped = false;
      projects.put = async (project, options) => {
        expected.push(options?.expectedVersion);
        if (!slipped) {
          // A concurrent writer commits between this request's read and its write.
          slipped = true;
          const current = await projects.get(project.id);
          await put(
            {
              ...(current as Project),
              name: "Other writer",
              alertRulesVersion: 1,
            },
            { expectedVersion: 0 },
          );
        }
        return put(project, options);
      };
      const lost = await c.call("POST", base, { body: rule(), etag: tag });
      expect(lost.status).toBe(409);
      expect(expected).toEqual([0]);
      // Nothing of the lost write is stored: the other writer's record stands.
      const stored = await projects.get(c.boot.project.id);
      expect(stored?.name).toBe("Other writer");
      expect(stored?.alertRules ?? []).toEqual([]);
      expect(stored?.alertRulesVersion).toBe(1);
      // Retrying from the new tag succeeds, conditioned on the version it read.
      const retried = await c.create();
      expect(retried.status).toBe(201);
      expect(retried.headers.get("etag")).toBe('"2"');
      expect(expected).toEqual([0, 1]);
    });
  });

  describe("refusals", () => {
    it("answers 400 for unsupported ids and lists the supported ones", async () => {
      const c = await setup();
      const cases: [string, unknown, RegExp][] = [
        [
          "condition",
          rule({
            conditions: [
              {
                id: "sentry.rules.conditions.event_frequency.EventUniqueUserFrequencyCondition",
                value: 1,
                interval: "1h",
              },
            ],
          }),
          /Unsupported condition id .*supported condition ids: .*FirstSeenEventCondition/,
        ],
        [
          "filter",
          rule({
            filters: [
              {
                id: "sentry.rules.filters.assigned_to.AssignedToFilter",
                targetType: "Unassigned",
              },
            ],
          }),
          /Unsupported filter id .*supported filter ids: .*AgeComparisonFilter/,
        ],
        [
          "action",
          rule({
            actions: [
              {
                id: "sentry.mail.actions.NotifyEmailAction",
                targetType: "IssueOwners",
              },
            ],
          }),
          /Unsupported action id .*supported action ids: .*NotifyEventServiceAction/,
        ],
        [
          "two conditions",
          rule({ conditions: [{ id: NEW }, { id: NEW }] }),
          /exactly one condition/,
        ],
        ["actionMatch none", rule({ actionMatch: "none" }), /actionMatch/],
        ["filterMatch any", rule({ filterMatch: "any" }), /filterMatch/],
        ["an owner", rule({ owner: "team:1" }), /owner is not supported/],
        [
          "an unknown field",
          rule({ surprise: 1 }),
          /Unsupported field surprise/,
        ],
        [
          "a tag operator",
          rule({
            filters: [
              {
                id: "sentry.rules.filters.tagged_event.TaggedEventFilter",
                key: "a",
                match: "ne",
                value: "b",
              },
            ],
          }),
          /match must be eq/,
        ],
        [
          "a one week interval",
          rule({ conditions: [{ id: FREQ, value: 1, interval: "1w" }] }),
          /interval/,
        ],
        [
          "a frequency over the limit",
          rule({ frequency: 43_201 }),
          /frequency/,
        ],
        ["a missing name", rule({ name: undefined }), /name/],
      ];
      for (const [label, body, detail] of cases) {
        const response = await c.call("POST", base, {
          body,
          etag: await c.etag(),
        });
        expect(response.status, label).toBe(400);
        expect(
          ((await response.json()) as { detail: string }).detail,
          label,
        ).toMatch(detail);
      }
      expect(
        (await c.call("POST", base, { body: "not json", etag: await c.etag() }))
          .status,
      ).toBe(400);
      expect(
        (await c.store.projects.get(c.boot.project.id))?.alertRulesVersion ?? 0,
      ).toBe(0);
    });

    it("answers 400 for an unknown channel and names the defined ones", async () => {
      const c = await setup();
      const response = await c.create(
        rule({ actions: [{ id: NOTIFY, service: "nowhere" }] }),
      );
      expect(response.status).toBe(400);
      expect(((await response.json()) as { detail: string }).detail).toBe(
        "Unknown channel nowhere; defined channels: ops, hook",
      );
    });

    it("keeps writing while another rule names a channel the stack dropped", async () => {
      const c = await setup();
      const first = (await (await c.create()).json()) as { id: string };
      const second = (await (
        await c.create(rule({ name: "Second" }))
      ).json()) as { id: string };
      // The stack no longer defines "gone": seed an orphan as a redeploy would leave it.
      const orphan = async (id: string) => {
        const project = await c.store.projects.get(c.boot.project.id);
        await c.store.projects.put({
          ...(project as NonNullable<typeof project>),
          alertRules: (project?.alertRules ?? []).map((r) =>
            r.id === id ? { ...r, channels: ["gone"] } : r,
          ),
        });
      };
      await orphan(second.id);
      // GET still lists the orphan, naming its channel.
      const read = await c.call("GET", `${base}${second.id}/`);
      expect(read.status).toBe(200);
      expect(
        ((await read.json()) as { actions: { service: string }[] }).actions,
      ).toEqual([{ id: NOTIFY, service: "gone" }]);
      // Editing the other rule works.
      const edited = await c.call("PUT", `${base}${first.id}/`, {
        body: rule({ name: "Renamed" }),
        etag: await c.etag(),
      });
      expect(edited.status).toBe(200);
      // The rule being written is still checked against the defined channels.
      const bad = await c.call("PUT", `${base}${first.id}/`, {
        body: rule({ actions: [{ id: NOTIFY, service: "nowhere" }] }),
        etag: await c.etag(),
      });
      expect(bad.status).toBe(400);
      // The orphan can be repaired, and deleted.
      const repaired = await c.call("PUT", `${base}${second.id}/`, {
        body: rule({ name: "Second" }),
        etag: await c.etag(),
      });
      expect(repaired.status).toBe(200);
      await orphan(second.id);
      const deleted = await c.call("DELETE", `${base}${second.id}/`, {
        etag: await c.etag(),
      });
      expect(deleted.status).toBe(204);
    });

    it("enforces the limits: 20 rules, the body size and the throttle range", async () => {
      const c = await setup();
      for (let i = 0; i < 20; i++)
        expect((await c.create(rule({ name: `rule ${i}` }))).status).toBe(201);
      const over = await c.create(rule({ name: "one too many" }));
      expect(over.status).toBe(400);
      expect(((await over.json()) as { detail: string }).detail).toMatch(
        /At most 20 rules/,
      );
      const huge = await c.call("POST", base, {
        body: JSON.stringify(rule({ name: "x".repeat(70_000) })),
        etag: await c.etag(),
      });
      expect(huge.status).toBe(413);
    });

    it("mints rule ids on the server and ignores a client's id", async () => {
      const c = await setup();
      const response = await c.create(rule({ id: "chosen" }));
      const body = (await response.json()) as { id: string };
      expect(body.id).not.toBe("chosen");
      expect((await c.call("GET", `${base}chosen/`)).status).toBe(404);
    });

    it("answers 404 for a missing rule and project", async () => {
      const c = await setup();
      expect(
        (await c.call("PUT", `${base}missing/`, { body: rule(), etag: '"0"' }))
          .status,
      ).toBe(404);
      expect(
        (await c.call("DELETE", `${base}missing/`, { etag: '"0"' })).status,
      ).toBe(404);
      expect(
        (await c.call("GET", "/api/0/projects/org/nope/rules/")).status,
      ).toBe(404);
    });

    it("answers 501 when the stack defines no alerts", async () => {
      const c = await setup({ channels: false });
      expect((await c.call("GET", base)).status).toBe(501);
      expect(
        (await c.call("POST", base, { body: rule(), etag: '"0"' })).status,
      ).toBe(501);
    });
  });

  it("answers CORS preflight for the write methods and the version header", async () => {
    const store = new MemoryActiveStore();
    const clock = new FakeClock();
    const ta = await createTestAuth();
    const app = createApiApp({
      store,
      clock,
      auth: ta.settings,
      cors: { origins: ["https://ui.example.com"] },
    });
    const response = await app.request(`${base}x/`, {
      method: "OPTIONS",
      headers: {
        origin: "https://ui.example.com",
        "access-control-request-method": "DELETE",
        "access-control-request-headers": "authorization,if-match",
      },
    });
    expect(response.headers.get("access-control-allow-methods")).toContain(
      "DELETE",
    );
    expect(
      response.headers.get("access-control-allow-headers")?.toLowerCase(),
    ).toContain("if-match");
  });
});
