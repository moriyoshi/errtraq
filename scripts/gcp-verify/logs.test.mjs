import { describe, expect, it } from "vitest";
import {
  assembleEntries,
  auditUsage,
  classify,
  coldStarts,
  envelopeFields,
  fieldNames,
  pushTokenAge,
  sqlErrors,
  tokenAge,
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

it("reads only well-formed verified token ages", async () => {
  const entry = {
    textPayload:
      'Pub/Sub push token verification {"ageSeconds":12,"audienceMatch":true};',
  };
  expect(tokenAge(entry)).toBe(12);
  expect(
    tokenAge({
      textPayload:
        'Pub/Sub push token verification {"ageSeconds":12,"audienceMatch":false};',
    }),
  ).toBeNull();
  const t = await testContext({ fetch: logs(() => [entry]) });
  await pushTokenAge(t.ctx);
  expect(t.output()).toContain("12 seconds; audience matched");
});

it("requires the specific Cloud SQL instance identity error for that negative control", async () => {
  const generic = await testContext({
    fetch: logs(() => [{ textPayload: "certificate expired" }]),
    flags: { expect: "identity", wait: "5" },
  });
  await sqlErrors(generic.ctx);
  expect(generic.output()).toContain("FAIL expected identity failure logged");
  const specific = await testContext({
    fetch: logs(() => [
      {
        textPayload:
          "Cloud SQL server certificate has an invalid instance identity",
      },
    ]),
    flags: { expect: "identity", wait: "5" },
  });
  await sqlErrors(specific.ctx);
  expect(specific.output()).toContain("PASS expected identity failure logged");
  expect(specific.ctx.report.summary().fail).toBe(0);
});

it("reports request latency and only correlates the same instance startup", async () => {
  const t = await testContext({
    fetch: logs((body) => {
      const fn = ["consumer", "record", "cron"].find((name) =>
        body.filter.includes(`-${name}`),
      );
      const resource = {
        labels: { service_name: `gcp-g8-${fn}`, revision_name: "rev" },
      };
      return [
        {
          resource,
          labels: { instanceId: "i" },
          timestamp: "2026-11-28T00:00:01Z",
          httpRequest: { requestMethod: "POST", status: 204, latency: "1.25s" },
        },
        {
          resource,
          labels: { instanceId: fn === "cron" ? "other" : "i" },
          timestamp: "2026-11-28T00:00:01.5Z",
          textPayload: "Starting new instance. Reason: AUTOSCALING",
        },
      ];
    }),
  });
  await coldStarts(t.ctx);
  expect(t.output()).toContain("consumer: first request latency: 1.25s");
  expect(t.output()).toContain("consumer: startup evidence: matching revision");
  expect(t.output()).toContain("SKIP cron: startup evidence");
});

it("explains an empty cold-start reading by what the window held", async () => {
  const t = await testContext({
    fetch: logs((body) =>
      body.filter.includes("-cron")
        ? [
            {
              resource: { labels: { service_name: "gcp-g8-cron" } },
              timestamp: "2026-11-28T00:00:01Z",
              httpRequest: { requestMethod: "POST", status: 500 },
            },
            {
              resource: { labels: { service_name: "gcp-g8-cron" } },
              timestamp: "2026-11-28T00:00:02Z",
              httpRequest: { requestMethod: "POST", status: 204 },
            },
          ]
        : [],
    ),
  });
  await coldStarts(t.ctx);
  expect(t.output()).toContain(
    "cron: first request: no successful request with latency in window; 2 POST request entries (statuses [204, 500], 2 without latency)",
  );
});

it("scopes audit reads to accounts and compares recorded permissions with custom roles", async () => {
  const state = {
    values: {
      root_module: {
        resources: [
          {
            type: "google_project_iam_custom_role",
            values: {
              name: "projects/p/roles/r",
              permissions: ["storage.objects.get", "storage.objects.list"],
            },
          },
          {
            type: "google_project_iam_member",
            values: {
              member:
                "serviceAccount:gcp-g8-consumer@example-project.iam.gserviceaccount.com",
              role: "projects/p/roles/r",
            },
          },
        ],
      },
    },
  };
  const fetch = logs(() => [
    {
      protoPayload: {
        authenticationInfo: {
          principalEmail:
            "gcp-g8-consumer@example-project.iam.gserviceaccount.com",
        },
        authorizationInfo: [
          { permission: "storage.objects.get", granted: true },
        ],
      },
    },
  ]);
  const t = await testContext({
    fetch,
    flags: { state: "state.json" },
    deps: { readFile: async () => JSON.stringify(state) },
  });
  await auditUsage(t.ctx);
  expect(t.output()).toContain("storage.objects.get");
  expect(t.output()).toContain("storage.objects.list");
  expect(JSON.parse(fetch.log[0].init.body).filter).toContain("principalEmail");
  expect(t.output()).not.toContain("@example-project.iam");
});

describe("log parsing", () => {
  it("parses bounded names and dropped counts from the single-line format", () => {
    const entry = {
      textPayload:
        'Pub/Sub push envelope fields {"envelopeFields":["message","subscription"],"messageFields":["data","message_id"],"envelopeDropped":2,"messageDropped":3};',
    };
    expect(fieldNames(entry, "envelopeFields")).toEqual([
      "message",
      "subscription",
    ]);
    expect(fieldNames(entry, "messageFields")).toEqual(["data", "message_id"]);
  });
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
    expect(fieldNames({ textPayload: "nothing" }, "envelopeFields")).toBeNull();
    expect(
      fieldNames({ textPayload: "envelopeFields: []" }, "envelopeFields"),
    ).toEqual([]);
    expect(
      fieldNames(
        { textPayload: "envelopeFields: [ 'message', broken ]" },
        "envelopeFields",
      ),
    ).toBeNull();
    expect(
      fieldNames(
        {
          textPayload:
            'Pub/Sub push envelope fields {"envelopeFields":["message"]',
        },
        "envelopeFields",
      ),
    ).toBeNull();
  });
  it("classifies the Cloud SQL failure families", () => {
    expect(classify('error: password authentication failed for user "x"')).toBe(
      "login",
    );
    expect(classify("Unable to obtain a Cloud SQL login token")).toBe("login");
    expect(
      classify(
        'Cloud SQL IAM service account authentication failed for user "app@example-project.iam"',
      ),
    ).toBe("login");
    expect(
      classify('Cloud SQL IAM user authentication failed for user "x"'),
    ).toBe("login");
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

it("retries rate limits on later pages and honors Retry-After", async () => {
  const waits = [];
  let at = 0;
  let second = 0;
  const fetch = routerFetch([
    [
      "POST",
      /entries:list/,
      (_url, init) => {
        const body = JSON.parse(init.body);
        if (!body.pageToken)
          return { body: { entries: [], nextPageToken: "next" } };
        if (second++ === 0)
          return {
            status: 429,
            headers: { "Retry-After": "3" },
            body: { error: { status: "RESOURCE_EXHAUSTED" } },
          };
        return {
          body: { entries: [{ textPayload: "ERR_TLS_CERT_ALTNAME_INVALID" }] },
        };
      },
    ],
  ]);
  const t = await testContext({
    fetch,
    flags: { settle: "0" },
    deps: {
      clock: {
        now: () => at,
        sleep: async (ms) => {
          waits.push(ms);
          at += ms;
        },
      },
    },
  });
  await sqlErrors(t.ctx);
  expect(waits).toContain(3000);
  expect(fetch.log).toHaveLength(3);
  expect(t.output()).toContain("FAIL no tls failures logged");
});

it("settles clean scans and bounds repeated 429 responses", async () => {
  let at = 0;
  const waits = [];
  const fetch = routerFetch([
    [
      "POST",
      /entries:list/,
      () => ({
        status: 429,
        body: { error: { status: "RESOURCE_EXHAUSTED" } },
      }),
    ],
  ]);
  const t = await testContext({
    fetch,
    flags: { settle: "5" },
    deps: {
      clock: {
        now: () => at,
        sleep: async (ms) => {
          waits.push(ms);
          at += ms;
        },
      },
    },
  });
  await sqlErrors(t.ctx);
  expect(waits[0]).toBe(5000);
  expect(at).toBeLessThanOrEqual(125000);
  expect(t.output()).toMatch(
    /(?:rate limit|quota).*(?:exhausted|timed out|gave up)/i,
  );
  expect(t.ctx.report.summary().fail).toBe(1);
});

it("polls negative controls until the expected error appears and fails if absent", async () => {
  let reads = 0;
  const found = await testContext({
    fetch: logs(() =>
      ++reads === 1 ? [] : [{ textPayload: "ERR_TLS_CERT_ALTNAME_INVALID" }],
    ),
    flags: { expect: "tls", wait: "20" },
  });
  await sqlErrors(found.ctx);
  expect(reads).toBeGreaterThan(1);
  expect(found.output()).toContain("PASS expected tls failure logged");
  expect(found.ctx.report.summary().fail).toBe(0);
  const absent = await testContext({
    fetch: logs(() => []),
    flags: { expect: "tls", wait: "20" },
  });
  await sqlErrors(absent.ctx);
  expect(absent.output()).toContain("FAIL expected tls failure logged");
});

it("retries quota exhaustion for the envelope scan, including Retry-After dates", async () => {
  let at = 0;
  const waits = [];
  let requests = 0;
  const fetch = routerFetch([
    [
      "POST",
      /entries:list/,
      () => {
        if (requests++ === 0)
          return {
            status: 403,
            headers: { "Retry-After": "Thu, 01 Jan 1970 00:00:04 GMT" },
            body: { error: { status: "RESOURCE_EXHAUSTED" } },
          };
        return {
          body: {
            entries: [{ textPayload: inspect(["message"], ["orderingKey"]) }],
          },
        };
      },
    ],
  ]);
  const t = await testContext({
    fetch,
    flags: { wait: "20" },
    deps: {
      clock: {
        now: () => at,
        sleep: async (ms) => {
          waits.push(ms);
          at += ms;
        },
      },
    },
  });
  await envelopeFields(t.ctx);
  expect(waits).toEqual([4000]);
  expect(t.ctx.report.summary().fail).toBe(0);
  expect(requests).toBe(3);
});

it("fails negative controls on unrelated errors, invalid flags, and incomplete scans", async () => {
  const unrelated = await testContext({
    fetch: logs(() => [
      { textPayload: "permission denied" },
      { textPayload: "ERR_TLS_CERT_ALTNAME_INVALID" },
    ]),
    flags: { expect: "tls", wait: "20" },
  });
  await sqlErrors(unrelated.ctx);
  expect(unrelated.output()).toContain("PASS expected tls failure logged");
  expect(unrelated.output()).toContain("FAIL no privilege failures logged");
  const invalid = await testContext({ flags: { expect: "other" } });
  await expect(sqlErrors(invalid.ctx)).rejects.toThrow("--expect must be");
  const incomplete = await testContext({
    fetch: routerFetch([
      [
        "POST",
        /entries:list/,
        () => ({ body: { entries: [], nextPageToken: "same" } }),
      ],
    ]),
    flags: { expect: "login", wait: "20" },
  });
  await sqlErrors(incomplete.ctx);
  expect(incomplete.output()).toContain("FAIL expected login failure logged");
  expect(incomplete.output()).toContain("FAIL Cloud Logging results complete");
});

it("honors long Retry-After without exceeding the scan budget", async () => {
  let at = 0;
  let calls = 0;
  const fetch = routerFetch([
    [
      "POST",
      /entries:list/,
      () => {
        calls++;
        return { status: 429, headers: { "Retry-After": "300" } };
      },
    ],
  ]);
  const t = await testContext({
    fetch,
    flags: { expect: "tls", wait: "5" },
    deps: {
      clock: {
        now: () => at,
        sleep: async (ms) => {
          at += ms;
        },
      },
    },
  });
  await sqlErrors(t.ctx);
  expect(calls).toBe(1);
  expect(at).toBeLessThanOrEqual(5000);
  expect(t.output()).toContain("rate limit retry budget exhausted");
  expect(t.ctx.report.summary().fail).toBe(1);
});

it("settles by default without moving the three-hour query window", async () => {
  let at = 1_000_000_000;
  const started = at;
  const sleeps = [];
  const fetch = logs(() => []);
  const t = await testContext({
    fetch,
    deps: {
      clock: {
        now: () => at,
        sleep: async (ms) => {
          sleeps.push(ms);
          at += ms;
        },
      },
    },
  });
  await sqlErrors(t.ctx);
  expect(sleeps).toEqual([60_000]);
  expect(t.output()).toContain("maximum 180 seconds");
  expect(JSON.parse(fetch.log[0].init.body).filter).toContain(
    new Date(started - 3 * 3_600_000).toISOString(),
  );
});

it("polls at least twice within a short negative-control window", async () => {
  let reads = 0;
  const t = await testContext({
    fetch: logs(() =>
      ++reads === 1 ? [] : [{ textPayload: "permission denied" }],
    ),
    flags: { expect: "privilege", wait: "5" },
  });
  await sqlErrors(t.ctx);
  expect(reads).toBe(2);
  expect(t.output()).toContain("PASS expected privilege failure logged");
});

it("refuses incomplete split captures instead of reporting field absence", async () => {
  const t = await testContext({
    fetch: logs(() => [
      {
        textPayload: "Pub/Sub push envelope fields {",
        resource: { labels: { revision_name: "example-revision" } },
        labels: { instanceId: "example-instance" },
        timestamp: "2026-11-28T00:00:00Z",
      },
    ]),
    flags: { wait: "5" },
  });
  await envelopeFields(t.ctx);
  expect(t.ctx.report.summary().fail).toBe(2);
  expect(t.output()).toContain("field names could not be parsed");
  expect(t.output()).not.toContain("in the push body: absent");
});

it("accepts complete single-line JSON and reconstructed split inspect output", async () => {
  const lines = [
    "Pub/Sub push envelope fields {",
    "  envelopeFields: [ 'deliveryAttempt', 'message' ],",
    "  messageFields: [",
    "    'data',",
    "    'orderingKey'",
    "  ]",
    "}",
  ];
  const entries = lines
    .map((textPayload, index) => ({
      textPayload,
      timestamp: `2026-11-28T00:00:00.${String(index).padStart(6, "0")}Z`,
      resource: { labels: { revision_name: "example-revision" } },
      labels: { instanceId: "example-instance" },
    }))
    .reverse();
  const fetch = logs((body) =>
    body.filter.includes("-record")
      ? [
          {
            textPayload:
              'Pub/Sub push envelope fields {"envelopeFields":["deliveryAttempt","message"],"messageFields":["orderingKey"]}; {}',
          },
        ]
      : entries,
  );
  const t = await testContext({ fetch, flags: { wait: "5" } });
  await envelopeFields(t.ctx);
  expect(t.ctx.report.summary().fail).toBe(0);
  expect(t.output()).toContain(
    "consumer: orderingKey in the push body: present",
  );
  expect(t.output()).toContain(
    "record: deliveryAttempt in the push body: present",
  );
});
