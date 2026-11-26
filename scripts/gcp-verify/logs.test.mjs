import { describe, expect, it } from "vitest";
import { classify, envelopeFields, fieldNames, sqlErrors } from "./logs.mjs";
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
    expect(fetch.log[0].init.body).toContain("Pub/Sub push envelope fields");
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
