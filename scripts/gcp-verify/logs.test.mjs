import { describe, expect, it } from "vitest";
import {
  assembleEntries,
  classify,
  envelopeFields,
  fieldNames,
  sqlErrors,
} from "./logs.mjs";
import { routerFetch, testContext } from "./testing.mjs";

const inspect = (envelope, message) =>
  `Pub/Sub push envelope fields {\n  envelopeFields: [ ${envelope.map((n) => `'${n}'`).join(", ")} ],\n  messageFields: [ ${message.map((n) => `'${n}'`).join(", ")} ]\n}`;

const logs = (entriesFor) =>
  routerFetch([
    [
      "POST",
      /entries:list/,
      (_url, init) => ({
        body: { entries: entriesFor(JSON.parse(init.body)) },
      }),
    ],
  ]);

describe("log parsing", () => {
  it("reads field names from inspect text and from structured payloads", () => {
    const entry = {
      textPayload: inspect(
        ["message", "subscription"],
        ["data", "orderingKey"],
      ),
    };
    expect(fieldNames(entry, "envelopeFields")).toEqual([
      "message",
      "subscription",
    ]);
    expect(fieldNames(entry, "messageFields")).toEqual(["data", "orderingKey"]);
    expect(
      fieldNames(
        { jsonPayload: { envelopeFields: ["a", "b"] } },
        "envelopeFields",
      ),
    ).toEqual(["a", "b"]);
    expect(fieldNames({ textPayload: "nothing" }, "envelopeFields")).toEqual(
      [],
    );
  });
  it("classifies the Cloud SQL failure families", () => {
    expect(classify('error: password authentication failed for user "x"')).toBe(
      "login",
    );
    expect(classify("Unable to obtain a Cloud SQL login token")).toBe("login");
    expect(classify("self-signed certificate in certificate chain")).toBe(
      "tls",
    );
    expect(classify("permission denied for table issues")).toBe("privilege");
    expect(classify("ERR_TLS_CERT_ALTNAME_INVALID")).toBe("tls");
    expect(classify("Hostname/IP does not match certificate's altnames")).toBe(
      "tls",
    );
    expect(classify("connect ECONNREFUSED")).toBe("connect");
    expect(classify("something else")).toBe("other");
  });
});

describe("logs probe", () => {
  it("reports presence of orderingKey and deliveryAttempt per service, names only", async () => {
    const fetch = logs((body) =>
      body.filter.includes("-record")
        ? [
            {
              textPayload: inspect(
                ["deliveryAttempt", "message", "subscription"],
                ["data", "orderingKey"],
              ),
            },
          ]
        : [{ textPayload: inspect(["message", "subscription"], ["data"]) }],
    );
    const t = await testContext({ fetch, flags: { wait: "10" } });
    await envelopeFields(t.ctx);
    expect(t.ctx.report.summary().fail).toBe(0);
    const out = t.output();
    expect(out).toContain("record: orderingKey in the push body: present");
    expect(out).toContain("record: deliveryAttempt in the push body: present");
    expect(out).toContain("consumer: orderingKey in the push body: absent");
    expect(out).toContain("consumer: deliveryAttempt in the push body: absent");
  });
  it("fails when no entry arrives and when an entry carries values", async () => {
    const empty = await testContext({
      fetch: logs(() => []),
      flags: { wait: "5" },
    });
    await envelopeFields(empty.ctx);
    expect(empty.ctx.report.summary().fail).toBe(2);
    expect(empty.output()).toContain("ERRTRAQ_LOG_LEVEL=debug");
    const leaky = await testContext({
      fetch: logs(() => [
        {
          textPayload: `${inspect(["message"], ["data"])} projects/p/subscriptions/s`,
        },
      ]),
      flags: { wait: "5" },
    });
    await envelopeFields(leaky.ctx);
    expect(leaky.ctx.report.summary().fail).toBe(2);
  });
  it("counts error classes and fails on login, TLS and privilege errors", async () => {
    const clean = await testContext({
      fetch: logs(() => [
        { textPayload: "connect ECONNREFUSED" },
        { textPayload: "odd" },
      ]),
    });
    await sqlErrors(clean.ctx);
    expect(clean.ctx.report.summary().fail).toBe(0);
    expect(clean.output()).toContain("connect 1");
    const bad = await testContext({
      fetch: logs(() => [
        { textPayload: "password authentication failed" },
        { textPayload: "self-signed certificate" },
      ]),
    });
    await sqlErrors(bad.ctx);
    expect(bad.ctx.report.summary().fail).toBe(2);
    const denied = await testContext({
      fetch: routerFetch([["POST", /entries:list/, () => ({ status: 403 })]]),
    });
    await sqlErrors(denied.ctx);
    expect(denied.ctx.report.summary().fail).toBe(1);
  });
});

it("reassembles split console lines per instance and catches ungraded errors", async () => {
  const split = (message, instance, offset = 0) =>
    message
      .split("\n")
      .map((line, i) => ({
        textPayload: line,
        timestamp: `2026-11-27T00:00:00.${String(i + offset).padStart(6, "0")}Z`,
        insertId: String(i).padStart(3, "0"),
        resource: { labels: { revision_name: "rev" } },
        labels: { instanceId: instance },
      }))
      .reverse();
  const envelope = split(
    inspect(["deliveryAttempt", "message"], ["data", "orderingKey"]),
    "one",
  );
  const error = split(
    "Bundle cleanup cursor save failed {\n  error: 'password authentication failed for example-project'\n}",
    "two",
  );
  const fetch = logs(() => [...envelope, ...error]);
  const t = await testContext({ fetch, flags: { wait: "5" } });
  await envelopeFields(t.ctx);
  expect(t.output()).toContain("orderingKey in the push body: present");
  await sqlErrors(t.ctx);
  expect(t.output()).toContain("login 1");
  expect(t.output()).toContain("other 0");
  expect(t.output()).not.toContain("example-project");
  expect(JSON.parse(fetch.log.at(-1).init.body).filter).toContain("logName");
});

it("orders split entries at nanosecond precision and breaks equal instants by insertId", () => {
  const line = (textPayload, timestamp, insertId) => ({
    textPayload,
    timestamp,
    insertId,
    resource: { labels: { revision_name: "rev" } },
    labels: { instanceId: "one" },
  });
  const entries = [
    line("}", "2026-11-27T00:00:02.408383001Z", "z"),
    line("  error: 'timeout',", "2026-11-27T00:00:02.408383Z", "b"),
    line("  context: 'x',", "2026-11-27T00:00:02.408383000Z", "a"),
    line("failed {", "2026-11-27T00:00:02.40838Z", "z"),
  ];
  expect(assembleEntries(entries).map((entry) => entry.textPayload)).toEqual([
    "failed {\n  context: 'x',\n  error: 'timeout',\n}",
  ]);
});

it("counts warning severity, ungraded errors and known failures but excludes ordinary console messages", async () => {
  const t = await testContext({
    fetch: logs(() => [
      { severity: "INFO", textPayload: "startup complete" },
      { severity: "WARNING", textPayload: "disk pressure" },
      { severity: "ERROR", jsonPayload: { message: "unexpected condition" } },
      { textPayload: "CustomError: unexpected condition" },
      { textPayload: "permission denied" },
      { textPayload: "ECONNRESET" },
    ]),
  });
  await sqlErrors(t.ctx);
  expect(t.output()).toContain(
    "5 entries: login 0, tls 0, privilege 1, connect 1, other 3",
  );
  expect(t.output()).toContain("FAIL no privilege failures logged");
  expect(t.output()).not.toContain("startup complete");
});

it("detects a split TLS hostname failure on a later Cloud Logging page", async () => {
  const revision = {
    labels: { service_name: "gcp-g8-api", revision_name: "example-revision" },
  };
  const line = (textPayload, nanos) => ({
    resource: revision,
    labels: { instanceId: "example-instance" },
    logName: "projects/example-project/logs/run.googleapis.com%2Fstderr",
    timestamp: `2026-11-27T00:00:01.${nanos}Z`,
    textPayload,
  });
  const entries = [
    line("HTTP request failed {", "000001"),
    line(
      '  message: "Hostname/IP does not match certificate\'s altnames: example.invalid",',
      "000002",
    ),
    line(
      '  stack: "Error [ERR_TLS_CERT_ALTNAME_INVALID]: certificate mismatch",',
      "000003",
    ),
    line('  code: "ERR_TLS_CERT_ALTNAME_INVALID"', "000004"),
    line("}", "000005"),
  ];
  const fetch = routerFetch([
    [
      "POST",
      /entries:list/,
      (_url, init) => {
        const body = JSON.parse(init.body);
        if (!body.pageToken)
          return { body: { entries: [], nextPageToken: "page-2" } };
        if (body.pageToken === "page-2")
          return {
            body: {
              entries: entries.slice(2).reverse(),
              nextPageToken: "page-3",
            },
          };
        expect(body.pageToken).toBe("page-3");
        return {
          body: {
            entries: [
              ...entries.slice(0, 2).reverse(),
              {
                resource: revision,
                labels: { instanceId: "example-instance" },
                logName:
                  "projects/example-project/logs/run.googleapis.com%2Frequests",
                timestamp: "2026-11-27T00:00:00.9Z",
                severity: "ERROR",
                httpRequest: { status: 500 },
              },
            ],
          },
        };
      },
    ],
  ]);
  const t = await testContext({
    fetch,
    flags: { since: "2026-11-27T00:00:00Z" },
  });
  await sqlErrors(t.ctx);
  expect(fetch.log).toHaveLength(3);
  expect(t.output()).toContain("FAIL no tls failures logged: 1 entries");
  expect(t.output()).toContain("login 0, tls 1, privilege 0");
  const query = JSON.parse(fetch.log[0].init.body).filter;
  expect(query).toContain('timestamp>="2026-11-27T00:00:00.000Z"');
  expect(query).toContain('logName:"%2Fstderr"');
  expect(query).toContain("severity>=WARNING");
});

it("fails instead of claiming a clean scan when pagination cannot complete", async () => {
  const fetch = routerFetch([
    [
      "POST",
      /entries:list/,
      () => ({ body: { entries: [], nextPageToken: "repeat" } }),
    ],
  ]);
  const t = await testContext({ fetch });
  await sqlErrors(t.ctx);
  expect(fetch.log).toHaveLength(2);
  expect(t.output()).toContain("FAIL Cloud Logging results complete");
  expect(t.output()).toContain("SKIP no tls failures logged: scan incomplete");
  expect(t.output()).not.toContain("PASS no tls failures logged");
  expect(t.ctx.report.summary().fail).toBe(1);
});
