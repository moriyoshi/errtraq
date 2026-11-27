import { describe, expect, it } from "vitest";
import {
  checkCounts,
  compare,
  options,
  percentile,
  run,
  workload,
} from "./load.mjs";
import { DEFAULT_ORDER, selectProbes } from "./run.mjs";
import { dataOf, PROJECT, routerFetch, testContext } from "./testing.mjs";

const flags = {
  project: PROJECT,
  stack: "gcp-g8",
  disposable: true,
  local: true,
  profile: "hot",
  events: "6",
  concurrency: "2",
  cardinality: "3",
  size: "20",
  timeout: "3",
};

function world({
  lose = false,
  badStats = false,
  badFacet = false,
  duplicate = false,
} = {}) {
  const saved = [];
  const fetch = routerFetch([
    [
      "GET",
      /secretmanager\.googleapis\.com/,
      () => ({
        body: {
          payload: { data: dataOf({ dsn: "https://key@ingest.test/7" }) },
        },
      }),
    ],
    [
      "POST",
      /ingest\.test\/api\/7\/envelope/,
      (_url, init) => {
        const event = JSON.parse(String(init.body).trim().split("\n")[2]);
        if (!lose || saved.length < 5) saved.push(event);
        return { body: {} };
      },
    ],
    [
      "GET",
      /api\.test\/api\/0\/projects\/.*\/issues\//,
      () => ({
        body: [...new Set(saved.map((e) => e.message))].map((title, i) => ({
          id: String(i),
          title,
          count: String(saved.filter((e) => e.message === title).length),
        })),
      }),
    ],
    [
      "GET",
      /api\.test\/api\/0\/issues\/\d+\/events\//,
      () => ({
        body: saved.map((e, i) => ({
          eventID: duplicate && i === 0 ? saved[1].event_id : e.event_id,
        })),
      }),
    ],
    [
      "GET",
      /api\.test\/api\/0\/issues\/\d+\/tags\//,
      () => ({
        body: ["server_name", "browser.name", "os.name", "runtime.name"].map(
          (key) => ({
            key,
            totalValues: saved.length + (badFacet ? 1 : 0),
            topValues: [...new Set(saved.map((e) => e.tags[key]))].map(
              (value) => ({
                value,
                count: saved.filter((e) => e.tags[key] === value).length,
              }),
            ),
          }),
        ),
      }),
    ],
    [
      "GET",
      /api\.test\/api\/0\/issues\/\d+\//,
      () => ({
        body: { stats: { "24h": [[0, saved.length + (badStats ? 1 : 0)]] } },
      }),
    ],
  ]);
  return fetch;
}

describe("Firestore load probe", () => {
  it("is explicit-only in the G8 runner", () => {
    expect(DEFAULT_ORDER).not.toContain("load");
    expect(selectProbes({ probes: "load" })[0].name).toBe("load");
  });
  it("requires explicit disposable project and stack, validates sizes and builds profiles", () => {
    const config = { project: PROJECT, stack: "gcp-g8" };
    expect(() => options({}, config)).toThrow("Explicit");
    expect(() => options({ ...flags, events: "5001" }, config)).toThrow();
    expect(() =>
      options({ ...flags, events: "5000", size: "900000" }, config),
    ).toThrow();
    expect(() =>
      options({ ...flags, profile: "hot", issues: "2" }, config),
    ).toThrow();
    const hot = workload(options(flags, config), "abc", 0);
    expect(new Set(hot.map((e) => e.title)).size).toBe(1);
    const spread = workload(
      options({ ...flags, profile: "spread", issues: "3" }, config),
      "abc",
      0,
    );
    expect(new Set(spread.map((e) => e.title)).size).toBe(3);
    expect(
      workload(options({ ...flags, profile: "wide" }, config), "abc", 0)[0].body
        .length,
    ).toBeGreaterThan(20);
    expect(percentile([1, 2, 5, 7], 0.95)).toBe(7);
    expect(percentile([], 0.5)).toBeNull();
    expect(checkCounts(hot, [{ title: hot[0].title, count: "6" }])).toBe(true);
    expect(checkCounts(hot, [{ title: hot[0].title, count: "7" }])).toBe(false);
  });
  it("polls, checks exact events and facets and writes a result", async () => {
    let saved;
    const t = await testContext({
      fetch: world(),
      flags,
      outputs: {
        ingest_url: "http://127.0.0.1:1111",
        api_url: "http://127.0.0.1:2222",
      },
      deps: {
        localOnly: true,
        writeState: async (_path, text) => {
          saved = JSON.parse(text);
        },
      },
    });
    // The router names the loopback services independently of their real hosts.
    t.ctx.url = async (fn) =>
      fn === "ingest" ? "http://127.0.0.1:1111" : "http://127.0.0.1:2222";
    const original = t.ctx.http;
    t.ctx.http = (method, url, options) =>
      original(
        method,
        url
          .replace("127.0.0.1:1111", "ingest.test")
          .replace("127.0.0.1:2222", "api.test"),
        options,
      );
    const result = await run(t.ctx);
    expect(result.metrics.acceptance).toBe(1);
    expect(result.checks).toMatchObject({
      counts: "pass",
      events: "pass",
      stats: "pass",
      facets: "pass",
      indexes: "unavailable (emulator)",
    });
    expect(saved).toEqual(result);
    expect(t.ctx.report.summary().fail).toBe(0);
  });
  it("rejects an uninjected local run before reading a bootstrap secret", async () => {
    const t = await testContext({ fetch: routerFetch([]), flags });
    await expect(run(t.ctx)).rejects.toThrow("injected loopback harness");
  });
  it.each([
    { lose: true },
    { badStats: true },
    { badFacet: true },
    { duplicate: true },
  ])("fails on missing events or incorrect stats (%j)", async (scenario) => {
    const t = await testContext({
      fetch: world(scenario),
      flags: { ...flags, local: undefined },
      outputs: {
        ingest_url: "https://ingest.test",
        api_url: "https://api.test",
      },
      deps: { writeState: async () => {} },
    });
    await run(t.ctx);
    expect(t.ctx.report.summary().fail).toBeGreaterThan(0);
  });
  it("compares numeric results and leaves missing values unknown", () => {
    expect(
      compare({ metrics: { p95Ms: 4 } }, { metrics: { p95Ms: 7 } }).find(
        (x) => x.metric === "p95Ms",
      ),
    ).toMatchObject({ delta: 3 });
    expect(compare({}, {})[0].delta).toBeNull();
    expect(() => compare({ profile: "hot" }, { profile: "spread" })).toThrow(
      "parameters",
    );
  });
  it("checks deployed indexes and TTL and reads delayed monitoring samples", async () => {
    const fallback = world();
    const fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("collectionGroups/statsFacets/indexes"))
        return Response.json({
          indexes: [
            {
              state: "READY",
              fields: [
                { fieldPath: "key", order: "ASCENDING" },
                { fieldPath: "count", order: "DESCENDING" },
                { fieldPath: "value", order: "ASCENDING" },
              ],
            },
          ],
        });
      if (url.includes("collectionGroups/statsHours/fields/expiresAt"))
        return Response.json({ ttlConfig: { state: "ACTIVE" } });
      if (url.includes("/statsHours?"))
        return Response.json({
          documents: [
            {
              fields: { expiresAt: { timestampValue: "2027-01-01T00:00:00Z" } },
            },
          ],
        });
      if (url.includes("logging.googleapis.com"))
        return Response.json({
          entries: [
            { textPayload: "Firestore transaction retrying" },
            { textPayload: "Firestore transaction aborted" },
            { textPayload: "Pub/Sub push redelivery" },
          ],
        });
      if (url.includes("monitoring.googleapis.com"))
        return Response.json({
          timeSeries: [{ points: [{ value: { int64Value: "3" } }] }],
        });
      return fallback(input, init);
    };
    const t = await testContext({
      fetch,
      flags: { ...flags, local: undefined, "metric-wait": "1" },
      outputs: {
        ingest_url: "https://ingest.test",
        api_url: "https://api.test",
      },
      deps: { writeState: async () => {} },
    });
    const result = await run(t.ctx);
    expect(result.checks).toMatchObject({
      indexes: "pass",
      ttl: "pass",
      bucket: "pass",
    });
    expect(result.metrics).toMatchObject({
      transactionAborts: 2,
      transactionRetries: 1,
      redeliveries: 1,
      deadLetters: 3,
      firestoreReads: 3,
      firestoreWrites: 3,
    });
  });
  it("does not claim statistics checks on the baseline image", async () => {
    const t = await testContext({
      fetch: world(),
      flags: { ...flags, local: undefined, baseline: true },
      outputs: {
        ingest_url: "https://ingest.test",
        api_url: "https://api.test",
      },
      deps: { writeState: async () => {} },
    });
    const result = await run(t.ctx);
    expect(result.checks).toMatchObject({
      counts: "pass",
      events: "pass",
      stats: "unavailable (baseline)",
      facets: "unavailable (baseline)",
    });
  });
});
