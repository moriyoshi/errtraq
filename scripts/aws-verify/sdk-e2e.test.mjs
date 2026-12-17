import { describe, expect, it } from "vitest";
import { runProbe } from "./lib.mjs";
import { probe, readBootstrap } from "./sdk-e2e.mjs";
import { awsRouter, STACK, testContext } from "./testing.mjs";

const KEY = "0123456789abcdef0123456789abcdef";
const DSN = `https://${KEY}@ingest.example.test/7`;

/** Ingest and API over one in-memory store: events group by title, duplicates by event id. */
function world({ dropDuplicates = true } = {}) {
  const issues = new Map();
  const seen = new Set();
  let next = 1;
  const record = (title, eventId) => {
    if (eventId && seen.has(eventId) && dropDuplicates) return;
    if (eventId) seen.add(eventId);
    let issue = issues.get(title);
    if (!issue) {
      issue = { id: String(next++), title, count: 0, status: "unresolved" };
      issues.set(title, issue);
    }
    issue.count++;
    if (issue.status === "resolved") issue.status = "unresolved";
  };
  const fetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status, body = {}) =>
      new Response(JSON.stringify(body), { status });
    if (u.host === "ingest.example.test") {
      if (u.searchParams.get("sentry_key") !== KEY) return reply(401);
      const [, , event] = init.body
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      record(event.message, event.event_id);
      return reply(200);
    }
    if (!init.headers?.authorization) return reply(401);
    const view = (issue) => ({ ...issue, count: String(issue.count) });
    if (u.pathname.endsWith("/issues"))
      return reply(200, [...issues.values()].map(view));
    const byId = [...issues.values()].find((i) =>
      u.pathname.includes(`/issues/${i.id}`),
    );
    if (!byId) return reply(404);
    if (u.pathname.endsWith("/events/latest"))
      return reply(200, { eventID: "e1" });
    if (init.method === "PUT") {
      byId.status = JSON.parse(init.body).status;
      return reply(200, view(byId));
    }
    return reply(200, view(byId));
  };
  const sentry = async () => ({
    captureException: (error) => record(`${error.name}: grouped`),
    captureMessage: (text) => record(text),
    flush: async () => true,
    close: async () => true,
  });
  return { fetch, sentry };
}

function secrets(value = { dsn: DSN }) {
  return awsRouter([
    {
      target: "secretsmanager.GetSecretValue",
      handle: (request) =>
        request.json.SecretId === `errtraq/bootstrap/${STACK}`
          ? { SecretString: JSON.stringify(value) }
          : { status: 400, body: { __type: "ResourceNotFoundException" } },
    },
  ]);
}

describe("sdk probe", () => {
  it("passes against a store that groups, resolves, reopens and de-duplicates", async () => {
    const w = world();
    const { ctx, output } = await testContext({
      deps: { fetch: w.fetch, awsFetch: secrets(), sentry: w.sentry },
    });
    await runProbe(probe, ctx);
    expect(ctx.report.summary().fail, output()).toBe(0);
    expect(ctx.report.summary().pass).toBe(8);
    expect(output()).not.toContain(KEY);
    expect(output()).not.toContain("ingest.example.test");
  });
  it("fails the duplicate check when the store counts an envelope twice", async () => {
    const w = world({ dropDuplicates: false });
    const { ctx, output } = await testContext({
      deps: { fetch: w.fetch, awsFetch: secrets(), sentry: w.sentry },
    });
    await runProbe(probe, ctx);
    expect(output()).toContain(
      "FAIL a duplicate envelope is counted once: count 2",
    );
  });
  it("reports an unreadable bootstrap secret without echoing the error body", async () => {
    const { ctx, output } = await testContext({
      deps: {
        fetch: world().fetch,
        awsFetch: awsRouter([]),
        sentry: world().sentry,
      },
    });
    await runProbe(probe, ctx);
    expect(output()).toContain(
      "FAIL sdk: aborted: Cannot read the bootstrap secret",
    );
  });
  it("reads the DSN parts and registers them for scrubbing", async () => {
    const { ctx } = await testContext({ deps: { awsFetch: secrets() } });
    const boot = await readBootstrap(ctx);
    expect(boot).toEqual({ dsn: DSN, publicKey: KEY, projectId: "7" });
    expect(ctx.scrub(`key ${KEY} dsn ${DSN}`)).toBe("key <dsn-key> dsn <dsn>");
  });
});
