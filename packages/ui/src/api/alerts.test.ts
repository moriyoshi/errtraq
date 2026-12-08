import { describe, expect, it } from "vitest";
import {
  ACTION_NOTIFY,
  bodyOf,
  COND_FREQUENCY,
  COND_NEW,
  draftOf,
  emptyDraft,
  FILTER_LEVEL,
  ruleSchema,
} from "./alerts";

const rule = ruleSchema.parse({
  id: "r1",
  name: "Frequent",
  status: "active",
  conditions: [{ id: COND_FREQUENCY, value: 99, interval: "15m" }],
  filters: [
    { id: FILTER_LEVEL, match: "gte", level: "40" },
    {
      id: "sentry.rules.filters.tagged_event.TaggedEventFilter",
      key: "browser",
      match: "eq",
      value: "firefox",
    },
  ],
  actions: [{ id: ACTION_NOTIFY, service: "ops" }],
  frequency: 30,
  environment: "production",
  projects: ["p"],
});

describe("alert rule drafts", () => {
  it("edits the level and environment and carries the other filters through", () => {
    const draft = draftOf(rule);
    expect(draft).toMatchObject({
      condition: COND_FREQUENCY,
      value: 99,
      interval: "15m",
      minLevel: "error",
      environment: "production",
      channels: ["ops"],
      frequency: 30,
    });
    expect(draft.keptFilters.map((f) => f.key)).toEqual(["browser"]);
    const body = bodyOf({ ...draft, enabled: false });
    expect(body).toMatchObject({
      status: "disabled",
      frequency: 30,
      environment: "production",
      conditions: [{ id: COND_FREQUENCY, value: 99, interval: "15m" }],
      actions: [{ id: ACTION_NOTIFY, service: "ops" }],
    });
    expect(body.filters).toEqual([
      { id: FILTER_LEVEL, match: "gte", level: "40" },
      rule.filters[1],
    ]);
  });

  it("keeps a level filter the form cannot show and omits empty ones", () => {
    const eq = ruleSchema.parse({
      ...rule,
      filters: [{ id: FILTER_LEVEL, match: "eq", level: "40" }],
    });
    expect(draftOf(eq).minLevel).toBe("");
    expect(draftOf(eq).keptFilters).toHaveLength(1);
    const fresh = bodyOf({ ...emptyDraft(["ops", "hook"]), name: " New " });
    expect(fresh).toMatchObject({
      name: "New",
      conditions: [{ id: COND_NEW }],
      filters: [],
      environment: null,
      actions: [{ id: ACTION_NOTIFY, service: "ops" }],
    });
  });
});

describe("lastTriggered", () => {
  const base = {
    id: "r2",
    name: "Seen",
    conditions: [{ id: COND_NEW }],
    actions: [{ id: ACTION_NOTIFY, service: "ops" }],
    frequency: 30,
  };
  it("keeps the ISO time of the last firing", () => {
    const parsed = ruleSchema.parse({
      ...base,
      lastTriggered: "2026-12-01T10:00:00.000Z",
    });
    expect(parsed.lastTriggered).toBe("2026-12-01T10:00:00.000Z");
  });
  it("keeps null (never fired or not recorded) and tolerates absence", () => {
    expect(
      ruleSchema.parse({ ...base, lastTriggered: null }).lastTriggered,
    ).toBeNull();
    expect(ruleSchema.parse(base).lastTriggered).toBeUndefined();
  });
});
