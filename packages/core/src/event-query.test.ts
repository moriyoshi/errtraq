import { describe, expect, it } from "vitest";
import type {
  EventId,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "./domain.js";
import { UnsupportedQueryError } from "./errors.js";
import {
  EVENT_QUERY_MAX_LIST_ITEMS,
  EVENT_QUERY_MAX_PATTERN_LENGTH,
  EVENT_QUERY_MAX_TERMS,
  type EventFilterTerm,
  matchesEventFilter,
  parseEventFilter,
} from "./event-query.js";

const event = (over: Partial<StoredEvent> = {}): StoredEvent => ({
  projectId: "1" as ProjectId,
  eventId: "e1" as EventId,
  issueId: "i1" as IssueId,
  timestamp: "2024-01-01T00:00:00.000Z" as Timestamp,
  receivedAt: "2024-01-01T00:00:00.000Z" as Timestamp,
  level: "error",
  environment: "prod",
  release: "1.2.3",
  tags: {
    browser: "Firefox 120",
    url: "https://x.test/checkout/cart",
    odd: "a*b\\c",
  },
  payload: {},
  ...over,
});

const matches = (query: string, e = event()) =>
  matchesEventFilter(e, parseEventFilter(query));

describe("parseEventFilter", () => {
  it("reads plain, quoted, negated and list terms", () => {
    expect(
      parseEventFilter('a:b !c:d e:"f g" h:[i,j] !k:[l, "m n"] o:*p* q:[r,r]'),
    ).toEqual([
      { key: "a", value: "b" },
      { key: "c", value: "d", negate: true },
      { key: "e", value: "f g" },
      { key: "h", value: ["i", "j"] },
      { key: "k", value: ["l", "m n"], negate: true },
      { key: "o", value: "*p*" },
      { key: "q", value: ["r"] },
    ]);
    expect(parseEventFilter("")).toEqual([]);
    expect(parseEventFilter("   ")).toEqual([]);
  });

  it("keeps escapes for the pattern and decodes only an escaped quote", () => {
    expect(parseEventFilter('a:b\\*c a:"d\\"e" a:"\\\\" a:[x\\,y]')).toEqual([
      { key: "a", value: "b\\*c" },
      { key: "a", value: 'd"e' },
      { key: "a", value: "\\\\" },
      { key: "a", value: ["x\\,y"] },
    ]);
  });

  it("reads key:!value as the same negation as !key:value", () => {
    for (const [short, long] of [
      ["a:!b", "!a:b"],
      ["a:!1.*", "!a:1.*"],
      ['a:!"b c"', '!a:"b c"'],
      ['a:![b,"c d"]', '!a:[b,"c d"]'],
      ["a:!*", "!a:*"],
    ])
      expect(parseEventFilter(short as string)).toEqual(
        parseEventFilter(long as string),
      );
    // A quoted value that starts with `!` stays a literal value.
    expect(parseEventFilter('a:"!b"')).toEqual([{ key: "a", value: "!b" }]);
  });

  it("rejects free text, bad keys, empties and malformed values with a message", () => {
    for (const text of [
      "boom",
      "environment:prod boom",
      "!",
      "!!a:b",
      "!a:!b",
      "a:!!b",
      "a:!",
      "a:![]",
      "*:x",
      '"a":x',
      ":prod",
      "!:prod",
      "environment:",
      'environment:"',
      'environment:"prod"x',
      'a:b"c',
      "a:[",
      "a:[b",
      "a:[b,",
      "a:[]",
      "a:[b,,c]",
      'a:[b "c"]',
      "a:[b]c",
      'a:[b,"c]',
      'a:""',
    ]) {
      expect(() => parseEventFilter(text), text).toThrow(UnsupportedQueryError);
      expect(() => parseEventFilter(text), text).toThrow(
        /^Unsupported query: /,
      );
    }
  });

  it("bounds terms, list items and pattern length", () => {
    const terms = (n: number) =>
      Array.from({ length: n }, (_, i) => `k${i}:v`).join(" ");
    expect(parseEventFilter(terms(EVENT_QUERY_MAX_TERMS))).toHaveLength(
      EVENT_QUERY_MAX_TERMS,
    );
    expect(() => parseEventFilter(terms(EVENT_QUERY_MAX_TERMS + 1))).toThrow(
      /more than 10 terms/,
    );
    const list = (n: number) =>
      `a:[${Array.from({ length: n }, (_, i) => `v${i}`).join(",")}]`;
    expect(
      parseEventFilter(list(EVENT_QUERY_MAX_LIST_ITEMS))[0]?.value,
    ).toHaveLength(EVENT_QUERY_MAX_LIST_ITEMS);
    expect(() =>
      parseEventFilter(list(EVENT_QUERY_MAX_LIST_ITEMS + 1)),
    ).toThrow(/list items/);
    const long = (n: number) => "x".repeat(n);
    expect(
      parseEventFilter(`a:${long(EVENT_QUERY_MAX_PATTERN_LENGTH)}`),
    ).toHaveLength(1);
    expect(() =>
      parseEventFilter(`a:${long(EVENT_QUERY_MAX_PATTERN_LENGTH + 1)}`),
    ).toThrow(/longer than 256/);
    expect(() =>
      parseEventFilter(`a:"${long(EVENT_QUERY_MAX_PATTERN_LENGTH + 1)}"`),
    ).toThrow(/longer than 256/);
    expect(() =>
      parseEventFilter(`a:[b,${long(EVENT_QUERY_MAX_PATTERN_LENGTH + 1)}]`),
    ).toThrow(/longer than 256/);
  });
});

describe("matchesEventFilter patterns", () => {
  it("globs with * anywhere, case-sensitively", () => {
    expect(matches("release:1.*")).toBe(true);
    expect(matches("release:*.3")).toBe(true);
    expect(matches("release:1.*.3")).toBe(true);
    expect(matches("release:*2*")).toBe(true);
    expect(matches("release:1.2.3*")).toBe(true);
    expect(matches("release:2.*")).toBe(false);
    expect(matches("release:1.2.3.*")).toBe(false);
    expect(matches("browser:Firefox*")).toBe(true);
    expect(matches("browser:firefox*")).toBe(false);
    expect(matches("url:*checkout*")).toBe(true);
    expect(matches("url:*CHECKOUT*")).toBe(false);
    expect(matches('browser:"Firefox *"')).toBe(true);
    expect(matches('url:"https://*/cart"')).toBe(true);
    // Pieces must not overlap or reuse characters: ab*ba needs four characters.
    expect(matches("level:err*or*r", event({ level: "error" }))).toBe(false);
    expect(matches("level:e*r*r", event({ level: "error" }))).toBe(true);
    expect(matches("level:err*rror", event({ level: "error" }))).toBe(false);
    expect(matches("level:e**r", event({ level: "error" }))).toBe(true);
  });

  it("treats a bare * (or only stars) as presence of a non-empty value", () => {
    expect(matches("browser:*")).toBe(true);
    expect(matches("browser:**")).toBe(true);
    expect(matches("nope:*")).toBe(false);
    expect(matches("toString:*")).toBe(false);
    expect(matches("release:*", event({ release: "" }))).toBe(false);
    expect(matches("release:*", event({ release: undefined }))).toBe(false);
  });

  it("matches an escaped star and backslash literally", () => {
    expect(matches("odd:a\\*b\\\\c")).toBe(true);
    expect(matches("odd:a\\*b*")).toBe(true);
    expect(matches("odd:a\\*")).toBe(false);
    expect(matches("odd:axb\\\\c")).toBe(false);
    expect(matches('odd:"a\\*b\\\\c"')).toBe(true);
    expect(matches("odd:\\*")).toBe(false);
    expect(matches("odd:\\*", event({ tags: { odd: "*" } }))).toBe(true);
  });

  it("lists match any item, items being patterns", () => {
    expect(matches("level:[error,fatal]")).toBe(true);
    expect(matches("level:[warning,fatal]")).toBe(false);
    expect(matches("release:[9.*,1.*]")).toBe(true);
    expect(matches('browser:["Chrome","Firefox *"]')).toBe(true);
    expect(matches("nope:[a,b]")).toBe(false);
  });

  it("negates, an absent field or tag satisfying the negation", () => {
    expect(matches("!environment:prod")).toBe(false);
    expect(matches("!environment:staging")).toBe(true);
    expect(matches("!nope:x")).toBe(true);
    expect(matches("!release:1.*")).toBe(false);
    expect(matches("!release:2.*")).toBe(true);
    expect(matches("!level:[error,fatal]")).toBe(false);
    expect(matches("!level:[warning,fatal]")).toBe(true);
    expect(matches("!nope:[a,b]")).toBe(true);
    // `!key:*` is "no value": absent or empty.
    expect(matches("!nope:*")).toBe(true);
    expect(matches("!release:*", event({ release: undefined }))).toBe(true);
    expect(matches("!release:*", event({ release: "" }))).toBe(true);
    expect(matches("!release:*")).toBe(false);
    expect(matches("!environment:staging release:1.* url:*cart")).toBe(true);
    expect(matches("environment:!prod")).toBe(false);
    expect(matches("level:![warning,fatal]")).toBe(true);
    expect(matches("!environment:staging release:2.*")).toBe(false);
  });

  it("still takes programmatic terms of the plain shape", () => {
    const term: EventFilterTerm = { key: "environment", value: "prod" };
    expect(matchesEventFilter(event(), [term])).toBe(true);
    expect(matchesEventFilter(event(), [{ ...term, negate: true }])).toBe(
      false,
    );
  });

  it("does not backtrack catastrophically", () => {
    const pattern = `${"a*".repeat(100)}b`;
    const value = "a".repeat(5000);
    const started = Date.now();
    expect(
      matchesEventFilter(event({ tags: { t: value } }), [
        { key: "t", value: pattern },
      ]),
    ).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
