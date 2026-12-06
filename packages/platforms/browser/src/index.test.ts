import { afterEach, describe, expect, it } from "vitest";
import {
  type BrowserBackendOptions,
  createBrowserBackend,
  type DemoAlert,
  type DemoBackend,
  SEED_EVENT_COUNT,
} from "./index.js";
import { buildEnvelope } from "./seed.js";

const BASE = "https://errtraq.test/demo";
const started: DemoBackend[] = [];
async function start(options: Partial<BrowserBackendOptions> = {}) {
  const backend = await createBrowserBackend({
    baseUrl: BASE,
    seed: false,
    ...options,
  });
  started.push(backend);
  return backend;
}
afterEach(() => {
  for (const backend of started.splice(0)) backend.stop();
});

const call = (
  backend: DemoBackend,
  path: string,
  init: RequestInit = {},
  token: string | null = backend.token,
) =>
  backend.fetch(
    new Request(`${BASE}${path}`, {
      ...init,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    }),
  );
// biome-ignore lint/suspicious/noExplicitAny: test helper over untyped JSON
const json = async (response: Response) => response.json() as Promise<any>;

const projectId = (backend: DemoBackend) =>
  new URL(backend.dsn).pathname.split("/").at(-1) as string;
const postEvent = (
  backend: DemoBackend,
  spec: Parameters<typeof buildEnvelope>[0],
) => {
  const url = new URL(backend.dsn);
  return backend.fetch(
    new Request(`${BASE}/api/${projectId(backend)}/envelope/`, {
      method: "POST",
      headers: {
        "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${url.username}`,
      },
      body: buildEnvelope(
        spec,
        new Date().toISOString(),
        backend.dsn,
      ) as BodyInit,
    }),
  );
};
const settle = async (backend: DemoBackend) => {
  // The queue is internal; polling the API until the work shows is what a page does too.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return backend;
};
const failing = (type: string, value: string, fn: string) => ({
  exceptions: [
    {
      type,
      value,
      frames: [{ function: fn, filename: "app/x.js", lineno: 1 }],
    },
  ],
});
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("browser backend", () => {
  it("exposes the identity, a DSN under the base URL and a working token", async () => {
    const backend = await start();
    expect(backend.issuer).toBe("errtraq:demo");
    expect(backend.baseUrl).toBe(BASE);
    const dsn = new URL(backend.dsn);
    expect(dsn.origin).toBe("https://errtraq.test");
    expect(dsn.pathname).toMatch(/^\/demo\/[^/]+$/);
    expect(dsn.username).not.toBe("");
    expect(backend.publicJwks.keys).toHaveLength(1);
    expect(backend.privateJwk).toHaveProperty("d");
    expect(backend.publicJwks.keys[0]).not.toHaveProperty("d");
    const whoami = await call(backend, "/api/0/");
    expect(whoami.status).toBe(200);
    expect((await json(whoami)).auth.scopes).toEqual(
      expect.arrayContaining(["event:read", "alerts:write"]),
    );
    expect((await call(backend, "/api/0/", {}, null)).status).toBe(401);
    // The key list carries the DSN.
    const keys = await json(
      await call(backend, "/api/0/projects/default/default/keys/"),
    );
    expect(keys[0].dsn.public).toBe(backend.dsn);
  });

  it("answers 404 for requests outside the base URL", async () => {
    const backend = await start();
    for (const url of [
      "https://errtraq.test/api/0/",
      "https://errtraq.test/demoapp/api/0/",
      "https://other.test/demo/api/0/",
    ])
      expect(
        (
          await backend.fetch(
            new Request(url, {
              headers: { authorization: `Bearer ${backend.token}` },
            }),
          )
        ).status,
      ).toBe(404);
  });

  it("records an envelope posted to ingest and lists the issue and its events", async () => {
    const backend = await start();
    const response = await postEvent(
      backend,
      failing("TypeError", "boom in checkout", "checkout"),
    );
    expect(response.status).toBe(200);
    const issues = await until(
      async () =>
        json(await call(backend, "/api/0/projects/default/default/issues/")),
      (list) => list.length > 0,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].title).toBe("TypeError: boom in checkout");
    const events = await json(
      await call(backend, `/api/0/issues/${issues[0].id}/events/`),
    );
    expect(events).toHaveLength(1);
    // Free text works (textSearch).
    const found = await json(
      await call(
        backend,
        "/api/0/projects/default/default/issues/?query=CHECKOUT",
      ),
    );
    expect(found).toHaveLength(1);
  });

  it("rejects an envelope with a wrong key", async () => {
    const backend = await start();
    const response = await backend.fetch(
      new Request(`${BASE}/api/${projectId(backend)}/envelope/`, {
        method: "POST",
        headers: { "x-sentry-auth": "Sentry sentry_key=nope" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(403);
  });

  it("delivers a firing alert rule to the log channel and its listeners", async () => {
    const backend = await start();
    const alerts: DemoAlert[] = [];
    const off = backend.onAlert((alert) => alerts.push(alert));
    const rules = "/api/0/projects/default/default/rules/";
    const etag = (await call(backend, rules)).headers.get("etag") as string;
    const rule = await call(backend, rules, {
      method: "POST",
      headers: { "if-match": etag },
      body: JSON.stringify({
        name: "New issues",
        frequency: 5,
        actionMatch: "all",
        conditions: [
          {
            id: "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition",
          },
        ],
        actions: [
          {
            id: "sentry.rules.actions.notify_event_service.NotifyEventServiceAction",
            service: "log",
          },
        ],
      }),
    });
    expect(rule.status).toBe(201);
    await postEvent(backend, failing("RangeError", "alert me", "alerting"));
    await until(
      async () => alerts.length,
      (count) => count > 0,
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      channel: "log",
      title: "RangeError: alert me",
    });
    expect(alerts[0]?.body).toMatchObject({ action: "triggered" });
    off();
    await postEvent(backend, failing("RangeError", "again", "alerting2"));
    await settle(backend);
    expect(alerts).toHaveLength(1);
  });

  it("runs the cron jobs on schedule and stops them with stop()", async () => {
    let time = Date.parse("2024-05-01T12:04:59.000Z");
    const ran: string[] = [];
    const backend = await start({
      clock: { now: () => new Date(time).toISOString() as never },
      cronTickMs: 5,
      onCronJob: (name) => ran.push(name),
    });
    await settle(backend);
    // 12:04 matches no job at the first look except the every-minute ones; none exist.
    expect(ran).not.toContain("staged-recovery");
    time = Date.parse("2024-05-01T12:05:00.000Z");
    await until(
      async () => ran.length,
      (count) => count >= 1,
    );
    expect(ran).toContain("staged-recovery");
    backend.stop();
    const before = ran.length;
    time = Date.parse("2024-05-01T12:15:00.000Z");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ran).toHaveLength(before);
  });

  it("stop() ends the queue loop: a posted event stays unprocessed", async () => {
    const backend = await start();
    backend.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      (await postEvent(backend, failing("Error", "late", "late"))).status,
    ).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const issues = await json(
      await call(backend, "/api/0/projects/default/default/issues/"),
    );
    expect(issues).toEqual([]);
  });

  it("seeds the scenario over the last days", async () => {
    const backend = await start({ seed: true });
    const list = async (query: string) =>
      json(
        await call(
          backend,
          `/api/0/projects/default/default/issues/?limit=100${query}`,
        ),
      );
    const all = await list("&query=");
    expect(all.length).toBeGreaterThanOrEqual(35);
    expect(
      all.reduce(
        (sum: number, issue: { count: string }) => sum + Number(issue.count),
        0,
      ),
    ).toBe(SEED_EVENT_COUNT);
    const hot = all.reduce((a: { count: string }, b: { count: string }) =>
      Number(b.count) > Number(a.count) ? b : a,
    );
    expect(Number(hot.count)).toBeGreaterThanOrEqual(40);
    const span = Date.parse(hot.lastSeen) - Date.parse(hot.firstSeen);
    expect(span).toBeGreaterThan(3 * 86_400_000);
    const byStatus = async (status: string) =>
      (await list(`&query=is:${status}`)).length;
    expect(await byStatus("resolved")).toBeGreaterThanOrEqual(3);
    expect(await byStatus("ignored")).toBe(2);
    const regressed = all.find(
      (issue: { title: string; status: string }) =>
        issue.title === "RangeError: widget layout exceeded the grid" &&
        issue.status === "unresolved",
    );
    expect(regressed).toBeDefined();
    const releases = await json(
      await call(backend, "/api/0/organizations/default/releases/"),
    );
    expect(releases).toHaveLength(3);
    const rules = await json(
      await call(backend, "/api/0/projects/default/default/rules/"),
    );
    expect(rules).toHaveLength(1);
  }, 30_000);
});
