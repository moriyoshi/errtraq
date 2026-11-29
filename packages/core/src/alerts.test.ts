import { describe, expect, it } from "vitest";
import {
  ALERT_LIMITS,
  AlertRuleError,
  alertFrequencyKey,
  alertMessageKey,
  alertSentKey,
  validateAlertRules,
} from "./alerts.js";
import { alertsStackSchema } from "./alerts-schema.js";

const rule = (overrides: Record<string, unknown> = {}) => ({
  id: "r1",
  name: "Rule",
  enabled: true,
  trigger: "new-issue",
  filters: {},
  channels: ["ops"],
  throttleSec: 300,
  ...overrides,
});
const rejects = (input: unknown, message: RegExp, channels?: string[]) => {
  expect(() =>
    validateAlertRules(input, channels ? { channels } : undefined),
  ).toThrow(AlertRuleError);
  expect(() =>
    validateAlertRules(input, channels ? { channels } : undefined),
  ).toThrow(message);
};

describe("validateAlertRules", () => {
  it("accepts every trigger with its filters and returns plain data", () => {
    const rules = [
      rule(),
      rule({ id: "r2", trigger: "regression", throttleSec: 60 }),
      rule({
        id: "r3",
        trigger: "frequency",
        frequency: { events: 100, windowSec: 600 },
        filters: {
          levels: ["fatal"],
          environments: ["production"],
          releases: ["1.0.0"],
          tags: { region: "eu" },
          minIssueAgeSec: 60,
        },
        channels: ["ops", "pager"],
      }),
      rule({
        id: "r4",
        trigger: "resolved",
        filters: { levels: ["error"], minIssueAgeSec: 10 },
      }),
    ];
    expect(validateAlertRules(rules)).toEqual(rules);
    expect(validateAlertRules([])).toEqual([]);
    expect(
      validateAlertRules(rules, { channels: ["ops", "pager"] }),
    ).toHaveLength(4);
  });
  it("rejects more than the maximum number of rules", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => rule({ id: `r${i}` }));
    expect(validateAlertRules(many(ALERT_LIMITS.maxRules))).toHaveLength(
      ALERT_LIMITS.maxRules,
    );
    rejects(many(ALERT_LIMITS.maxRules + 1), /At most 20 rules/);
  });
  it("rejects rules over the serialized size limit", () => {
    const big = (i: number) =>
      rule({
        id: `r${i}`,
        name: "N".repeat(100),
        filters: {
          environments: Array.from({ length: 20 }, (_, n) =>
            `${n}`.padEnd(64, "e"),
          ),
          releases: Array.from({ length: 20 }, (_, n) =>
            `${n}`.padEnd(200, "r"),
          ),
        },
      });
    const rules = Array.from({ length: ALERT_LIMITS.maxRules }, (_, i) =>
      big(i),
    );
    expect(JSON.stringify(rules).length).toBeGreaterThan(
      ALERT_LIMITS.maxRulesBytes,
    );
    rejects(rules, /exceed 16384 bytes/);
    expect(validateAlertRules(rules.slice(0, 2))).toHaveLength(2);
  });
  it("rejects structural errors with the offending path", () => {
    rejects("rules", /Invalid alert rules/);
    rejects([rule(), rule()], /Duplicate rule id/);
    rejects([rule({ id: "bad id" })], /at 0\.id/);
    rejects([rule({ name: "" })], /at 0\.name/);
    rejects([rule({ extra: 1 })], /at 0/);
    rejects([rule({ enabled: "yes" })], /at 0\.enabled/);
    rejects([rule({ trigger: "escalating" })], /at 0\.trigger/);
    rejects([rule({ channels: [] })], /at 0\.channels/);
    rejects([rule({ channels: ["ops", "ops"] })], /Duplicate channel/);
    rejects([rule({ channels: ["Ops"] })], /Invalid channel name/);
    rejects(
      [rule({ channels: Array.from({ length: 9 }, (_, i) => `c${i}`) })],
      /at 0\.channels/,
    );
  });
  it("bounds throttle, frequency and filters", () => {
    rejects([rule({ throttleSec: 59 })], /throttleSec/);
    rejects([rule({ throttleSec: 30 * 86_400 + 1 })], /throttleSec/);
    rejects([rule({ throttleSec: 60.5 })], /throttleSec/);
    expect(validateAlertRules([rule({ throttleSec: 60 })])).toHaveLength(1);
    expect(
      validateAlertRules([rule({ throttleSec: 30 * 86_400 })]),
    ).toHaveLength(1);
    const freq = (frequency: unknown) =>
      rule({ trigger: "frequency", frequency });
    rejects([freq(undefined)], /needs frequency/);
    rejects([freq({ events: 0, windowSec: 60 })], /frequency\.events/);
    rejects([freq({ events: 1, windowSec: 59 })], /frequency\.windowSec/);
    rejects([freq({ events: 1, windowSec: 86_401 })], /frequency\.windowSec/);
    rejects([freq({ events: 1_000_001, windowSec: 60 })], /frequency\.events/);
    rejects(
      [rule({ frequency: { events: 1, windowSec: 60 } })],
      /Only the frequency/,
    );
    rejects([rule({ filters: { levels: ["loud"] } })], /filters\.levels/);
    rejects([rule({ filters: { levels: [] } })], /filters\.levels/);
    rejects([rule({ filters: { minIssueAgeSec: 0 } })], /minIssueAgeSec/);
    rejects(
      [rule({ filters: { environments: Array(21).fill("e") } })],
      /filters\.environments/,
    );
    rejects(
      [
        rule({
          filters: {
            tags: Object.fromEntries(
              Array.from({ length: 11 }, (_, i) => [`k${i}`, "v"]),
            ),
          },
        }),
      ],
      /At most 10 tags/,
    );
    rejects(
      [rule({ filters: JSON.parse('{"tags":{"__proto__":"x"}}') })],
      /Reserved tag key/,
    );
    rejects([rule({ filters: { releases: ["a\nb"] } })], /control characters/);
  });
  it("limits a resolved rule to the issue-level filters", () => {
    for (const key of ["environments", "releases", "tags"]) {
      const value = key === "tags" ? { a: "b" } : ["x"];
      rejects(
        [rule({ trigger: "resolved", filters: { [key]: value } })],
        /A resolved rule has no event/,
      );
    }
  });
  it("checks channel names against the stack when it supplies them", () => {
    rejects([rule()], /Unknown channel ops/, ["pager"]);
    rejects([rule({ channels: ["ops", "nope"] })], /Unknown channel nope/, [
      "ops",
    ]);
    expect(
      validateAlertRules([rule()], { channels: new Set(["ops"]) }),
    ).toHaveLength(1);
  });
});

describe("alert KV keys and message key", () => {
  it("names the throttle marker, the window counter and the delivery", () => {
    expect(alertSentKey("r1", "i1")).toBe("alert:sent:r1:i1");
    expect(alertFrequencyKey("r1", "i1", 28_000_000)).toBe(
      "alert:freq:r1:i1:28000000",
    );
    const base = {
      version: 1 as const,
      ruleId: "r1",
      projectId: "7" as never,
      issueId: "i1" as never,
      firedAt: "2024-01-01T00:00:00.000Z" as never,
    };
    expect(
      alertMessageKey({
        ...base,
        trigger: "new-issue",
        eventId: "e1" as never,
      }),
    ).toBe("alert/r1/i1/new-issue/e1");
    expect(alertMessageKey({ ...base, trigger: "resolved" })).toBe(
      "alert/r1/i1/resolved/2024-01-01T00:00:00.000Z",
    );
  });
});

describe("alerts stack schema", () => {
  const channel = { type: "slack", urlRef: "errtraq/alerts/ops" };
  it("accepts secret references for every channel type", () => {
    const parsed = alertsStackSchema.parse({
      channels: {
        a: { type: "webhook", urlRef: "u", signingSecretRef: "k" },
        b: channel,
        c: {
          type: "discord",
          urlRef: "arn:aws:secretsmanager:eu-west-1:1:secret:x",
        },
        d: { type: "teams", urlRef: "projects/p/secrets/s/versions/1" },
      },
    });
    expect(Object.keys(parsed.channels)).toEqual(["a", "b", "c", "d"]);
  });
  it("rejects URLs, whitespace, empty sections and more than 32 channels", () => {
    const bad = (value: unknown) =>
      expect(alertsStackSchema.safeParse(value).success).toBe(false);
    for (const urlRef of [
      "https://hooks.slack.com/services/T/B/x",
      "http://localhost/x",
      "ftp://x",
      "has space",
      "tab\there",
      "",
      "x".repeat(513),
    ])
      bad({ channels: { ops: { ...channel, urlRef } } });
    bad({});
    bad({ channels: {} });
    bad({
      channels: Object.fromEntries(
        Array.from({ length: 33 }, (_, i) => [`c${i}`, channel]),
      ),
    });
    bad({ channels: { ops: channel }, extra: true });
  });
});
