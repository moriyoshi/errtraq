import { describe, expect, it } from "vitest";
import { runProbe } from "./lib.mjs";
import { classify, FILTER_PATTERN, probe } from "./logs.mjs";
import { awsRouter, STACK, testContext } from "./testing.mjs";

const LOGS = "Logs_20140328.FilterLogEvents";
const line = (level, text) =>
  `2026-12-18T00:00:00Z\treq-1\t${level}\t${text}\n`;

describe("classification", () => {
  it("counts each class and honours the ignore pattern", () => {
    const counts = classify(
      [
        line("INFO", "ok"),
        line("ERROR", "AccessDeniedException: not allowed"),
        line("ERROR", "known benign"),
        "Runtime.ExitError: boom",
        "Task timed out after 30.00 seconds",
        "plain info line",
      ],
      /benign/,
    );
    expect(counts).toEqual({
      AccessDenied: 1,
      ERROR: 1,
      unhandled: 2,
      ignored: 1,
    });
  });
  it("classifies Lambda JSON-format records the same way", () => {
    const record = (level, message, extra = {}) =>
      JSON.stringify({
        timestamp: "2026-12-25T00:00:00.000Z",
        level,
        requestId: "req-1",
        message,
        ...extra,
      });
    const counts = classify(
      [
        record("INFO", "Request handled", { eventId: "e1" }),
        record("WARN", "slow"),
        record("ERROR", "Request failed", { reason: "AccessDeniedException" }),
        record("ERROR", "known benign"),
        JSON.stringify({
          errorType: "Runtime.UnhandledPromiseRejection",
          errorMessage: "x",
        }),
        JSON.stringify({ level: "error", message: "lower-case level" }),
      ],
      /benign/,
    );
    expect(counts).toEqual({
      AccessDenied: 1,
      ERROR: 2,
      unhandled: 1,
      ignored: 1,
    });
  });
  it("asks CloudWatch for every class in one pattern", () => {
    for (const term of [
      "AccessDenied",
      "ERROR",
      "Unhandled",
      "Task timed out",
      "Runtime.",
    ])
      expect(FILTER_PATTERN).toContain(term);
  });
});

function groups(byGroup, log = []) {
  return awsRouter(
    [
      {
        target: LOGS,
        handle: (request) => {
          const plan = byGroup[request.json.logGroupName];
          if (!plan)
            return {
              status: 400,
              body: { __type: "ResourceNotFoundException" },
            };
          const pages = plan.pages ?? [plan.events ?? []];
          const index = request.json.nextToken
            ? Number(request.json.nextToken)
            : 0;
          if (plan.throttle && !plan.thrown) {
            plan.thrown = true;
            return { status: 400, body: { __type: "ThrottlingException" } };
          }
          return {
            events: pages[index].map((message) => ({ message })),
            ...(index + 1 < pages.length
              ? { nextToken: String(index + 1) }
              : {}),
          };
        },
      },
    ],
    log,
  );
}
const group = (id) => `/aws/lambda/${STACK}-${id}`;
const clean = Object.fromEntries(
  ["api", "ingest", "consumer", "record", "cron"].map((id) => [
    group(id),
    { events: [] },
  ]),
);

describe("logs probe", () => {
  it("passes on clean logs, scanning the window after letting delivery settle", async () => {
    const log = [];
    const { ctx, output, sleeps } = await testContext({
      deps: { awsFetch: groups(clean, log) },
    });
    await runProbe(probe, ctx);
    expect(ctx.report.summary()).toEqual({ pass: 5, fail: 0, skip: 0 });
    expect(sleeps[0]).toBe(20_000);
    expect(log[0].json.startTime).toBeLessThan(log[0].json.endTime);
    expect(output()).toContain("AccessDenied 0, ERROR 0, unhandled 0");
  });
  it("fails per function on any hit across pages and never prints a log line", async () => {
    const plans = {
      ...clean,
      [group("cron")]: {
        pages: [
          [line("INFO", "x")],
          [line("ERROR", "AccessDeniedException secret-request-data")],
        ],
      },
    };
    const { ctx, output } = await testContext({
      deps: { awsFetch: groups(plans) },
    });
    await runProbe(probe, ctx);
    expect(ctx.report.summary().fail).toBe(1);
    expect(output()).toContain(
      "FAIL logs cron: no AccessDenied, ERROR or unhandled lines: AccessDenied 1, ERROR 1, unhandled 0",
    );
    expect(output()).not.toContain("secret-request-data");
  });
  it("retries a throttled call", async () => {
    const plans = { ...clean, [group("api")]: { events: [], throttle: true } };
    const { ctx, sleeps } = await testContext({
      deps: { awsFetch: groups(plans) },
    });
    await runProbe(probe, ctx);
    expect(ctx.report.summary().fail).toBe(0);
    expect(sleeps).toContain(2000);
  });
  it("fails a missing log group and honours --logs-ignore and --since", async () => {
    const { [group("record")]: _gone, ...rest } = clean;
    const plans = {
      ...rest,
      [group("api")]: { events: [line("ERROR", "benign noise")] },
    };
    const log = [];
    const { ctx, output } = await testContext({
      flags: {
        "logs-ignore": "benign",
        since: "2026-01-01T00:00:00Z",
        "logs-settle": "0",
      },
      deps: { awsFetch: groups(plans, log) },
    });
    await runProbe(probe, ctx);
    expect(output()).toContain("FAIL logs record: log group exists");
    expect(output()).toContain(
      "PASS logs api: no AccessDenied, ERROR or unhandled lines: AccessDenied 0, ERROR 0, unhandled 0, 1 ignored",
    );
    expect(log[0].json.startTime).toBe(Date.parse("2026-01-01T00:00:00Z"));
  });
  it("fails a scan that hit the page cap instead of passing silently", async () => {
    const forever = { pages: Array.from({ length: 30 }, () => []) };
    const { ctx, output } = await testContext({
      deps: { awsFetch: groups({ ...clean, [group("api")]: forever }) },
    });
    await runProbe(probe, ctx);
    expect(output()).toContain("scan stopped after 20 pages");
    expect(ctx.report.summary().fail).toBe(1);
  });
});
