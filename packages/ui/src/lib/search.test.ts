import { describe, expect, it } from "vitest";
import {
  type EventTerm,
  escapeEventValue,
  formatEventTerms,
  parseEventTerms,
  parseSearch,
  rangeStart,
  stringifySearch,
  validateEventsSearch,
  validateIssueEventsSearch,
  validateIssueSearch,
  validateTimeRange,
  withEventTerm,
  withoutEventTerm,
} from "./search";

describe("validateIssueSearch", () => {
  it("drops defaults and unknown values", () => {
    expect(validateIssueSearch({ status: "unresolved", sort: "date" })).toEqual(
      {},
    );
    expect(validateIssueSearch({ status: "bogus", sort: 3, q: "  " })).toEqual(
      {},
    );
  });
  it("keeps valid non-default values", () => {
    expect(
      validateIssueSearch({ status: "resolved", sort: "freq", q: "timeout" }),
    ).toEqual({ status: "resolved", sort: "freq", q: "timeout" });
  });
});

describe("search params", () => {
  it("never decodes values as JSON", () => {
    const id = "12345678901234567890123456789012";
    expect(parseSearch(`?event=${id}`)).toEqual({ event: id });
    expect(parseSearch("")).toEqual({});
  });
  it("round-trips and omits empty values", () => {
    expect(stringifySearch({ event: "abc", q: undefined, s: "" })).toBe(
      "?event=abc",
    );
    expect(stringifySearch({})).toBe("");
    expect(parseSearch(stringifySearch({ q: "a b&c" }))).toEqual({
      q: "a b&c",
    });
  });
});

describe("validateEventsSearch", () => {
  it("keeps a known range and drops the default and unknown values", () => {
    expect(validateEventsSearch({ range: "24h" })).toEqual({ range: "24h" });
    expect(validateEventsSearch({ range: "all" })).toEqual({});
    expect(validateEventsSearch({ range: "2y" })).toEqual({});
    expect(validateEventsSearch({})).toEqual({});
  });
});

describe("issue events filter search", () => {
  it("round-trips terms through the query grammar", () => {
    const terms = [
      { key: "environment", value: "prod" },
      { key: "ua", value: "Mozilla Firefox" },
    ];
    const text = formatEventTerms(terms);
    expect(text).toBe('environment:prod ua:"Mozilla Firefox"');
    expect(parseEventTerms(text)).toEqual(terms);
    expect(parseEventTerms("")).toEqual([]);
  });

  it("reads negation, wildcards and lists as the server does", () => {
    expect(
      parseEventTerms(
        'browser.name:* !environment:prod release:1.* !ua:"a *" level:[error, fatal] !k:["a b",c]',
      ),
    ).toEqual([
      { key: "browser.name", value: "*" },
      { key: "environment", value: "prod", negate: true },
      { key: "release", value: "1.*" },
      { key: "ua", value: "a *", negate: true },
      { key: "level", value: ["error", "fatal"] },
      { key: "k", value: ["a b", "c"], negate: true },
    ]);
  });

  it("round-trips negation, wildcards, lists, quotes and escapes", () => {
    const terms: EventTerm[] = [
      { key: "a", value: "*" },
      { key: "b", value: "1.*", negate: true },
      { key: "c", value: "x y*" },
      { key: "d", value: ["p", "q r", "s,t", "u]v", 'w"x'] },
      { key: "e", value: ["m"], negate: true },
      { key: "f", value: 'say "hi"' },
      { key: "g", value: "a\\*b\\\\c" },
      { key: "h", value: "!bang" },
      { key: "i", value: "[x" },
    ];
    const text = formatEventTerms(terms);
    expect(parseEventTerms(text)).toEqual(terms);
    expect(formatEventTerms([{ key: "b", value: "1.*", negate: true }])).toBe(
      "!b:1.*",
    );
    expect(formatEventTerms([{ key: "d", value: ["p", "q r"] }])).toBe(
      'd:[p,"q r"]',
    );
  });

  it("escapes a literal facet value so it reads back as itself", () => {
    expect(escapeEventValue("a*b\\c")).toBe("a\\*b\\\\c");
    const [term] = parseEventTerms(
      formatEventTerms([{ key: "k", value: escapeEventValue("a*b") }]),
    ) ?? [{ key: "", value: "" }];
    expect(term?.value).toBe("a\\*b");
  });

  it("reads key:!value as the same negation as !key:value", () => {
    for (const [short, long] of [
      ["a:!b", "!a:b"],
      ["a:!1.*", "!a:1.*"],
      ['a:!"b c"', '!a:"b c"'],
      ["a:![b,c]", "!a:[b,c]"],
    ])
      expect(parseEventTerms(short as string)).toEqual(
        parseEventTerms(long as string),
      );
    expect(parseEventTerms('a:"!b"')).toEqual([{ key: "a", value: "!b" }]);
  });

  it("rejects what the server would reject", () => {
    for (const text of [
      "boom",
      "!a",
      "!a:!b",
      "a:!!b",
      "a:!",
      "!!a:b",
      "*:b",
      "a:[b,c",
      "a:[]",
      "a:[b,,c]",
      "a:[b]c",
      ":b",
      "a:",
      "!a:",
      'a:"b',
      'a:"b"c',
      'a:b"c',
      `a:${"x".repeat(257)}`,
      `a:[${Array.from({ length: 51 }, (_, i) => `v${i}`).join(",")}]`,
      Array.from({ length: 11 }, (_, i) => `k${i}:v`).join(" "),
    ])
      expect(parseEventTerms(text), text).toBeUndefined();
  });

  it("validates range and q beside event, dropping defaults and junk", () => {
    expect(
      validateIssueEventsSearch({
        event: "abc",
        range: "24h",
        q: " environment:prod   release:r1 ",
      }),
    ).toEqual({ event: "abc", range: "24h", q: "environment:prod release:r1" });
    expect(
      validateIssueEventsSearch({ event: "", range: "all", q: "  " }),
    ).toEqual({});
    expect(validateIssueEventsSearch({ range: "3y", q: "free text" })).toEqual(
      {},
    );
    expect(validateIssueEventsSearch({ event: 5, q: 7 })).toEqual({});
  });
});

describe("withoutEventTerm", () => {
  it("removes exactly that term, dropping q when none is left", () => {
    const both = { event: "e1", q: 'environment:prod release:"r 1"' };
    expect(withoutEventTerm(both, { key: "release", value: "r 1" })).toEqual({
      event: "e1",
      q: "environment:prod",
    });
    expect(withoutEventTerm(both, { key: "release", value: "other" }).q).toBe(
      'environment:prod release:"r 1"',
    );
    expect(
      withoutEventTerm(
        { event: "e1", q: "environment:prod" },
        { key: "environment", value: "prod" },
      ),
    ).toEqual({ event: "e1" });
  });
});

describe("withEventTerm", () => {
  it("adds a term, replacing one on the same key, and keeps event and range", () => {
    const first = withEventTerm(
      { event: "e1", range: "7d" },
      { key: "environment", value: "prod" },
    );
    expect(first).toEqual({ event: "e1", range: "7d", q: "environment:prod" });
    expect(withEventTerm(first, { key: "release", value: "r 1" }).q).toBe(
      'environment:prod release:"r 1"',
    );
    expect(withEventTerm(first, { key: "environment", value: "dev" }).q).toBe(
      "environment:dev",
    );
  });
});

describe("negated and list terms in the search state", () => {
  it("keeps a negated and a positive term on one key apart", () => {
    const base = { q: "!environment:staging" };
    expect(withEventTerm(base, { key: "environment", value: "prod" }).q).toBe(
      "!environment:staging environment:prod",
    );
    expect(
      withEventTerm(
        { q: "!environment:staging environment:prod" },
        { key: "environment", value: "dev", negate: true },
      ).q,
    ).toBe("environment:prod !environment:dev");
    expect(
      withoutEventTerm(
        { q: "!environment:staging environment:staging" },
        { key: "environment", value: "staging", negate: true },
      ).q,
    ).toBe("environment:staging");
    expect(
      withoutEventTerm(
        { q: "level:[error,fatal]" },
        { key: "level", value: ["error", "fatal"] },
      ).q,
    ).toBeUndefined();
    expect(
      withoutEventTerm(
        { q: "level:[error,fatal]" },
        { key: "level", value: ["error"] },
      ).q,
    ).toBe("level:[error,fatal]");
  });

  it("keeps wildcard and list q through validation", () => {
    expect(
      validateIssueEventsSearch({ q: "  !release:1.*   level:[a, b]" }),
    ).toEqual({ q: "!release:1.* level:[a,b]" });
  });
});

describe("absolute time ranges in the URL", () => {
  it("keeps both bounds canonical, and either one alone", () => {
    expect(
      validateTimeRange({
        start: "2026-12-01T09:00:00+09:00",
        end: "2026-12-02T00:00:00Z",
      }),
    ).toEqual({
      start: "2026-12-01T00:00:00.000Z",
      end: "2026-12-02T00:00:00.000Z",
    });
    expect(validateTimeRange({ end: "2026-12-02T00:00:00Z" })).toEqual({
      end: "2026-12-02T00:00:00.000Z",
    });
  });

  it("drops a bound that does not parse, and a range that is empty", () => {
    expect(validateTimeRange({ start: "yesterday" })).toEqual({});
    expect(
      validateTimeRange({
        start: "2026-12-02T00:00:00Z",
        end: "2026-12-01T00:00:00Z",
      }),
    ).toEqual({});
    expect(
      validateTimeRange({
        start: "2026-12-01T00:00:00Z",
        end: "2026-12-01T00:00:00Z",
      }),
    ).toEqual({});
  });

  it("lets an absolute range win over a period on the events lists", () => {
    expect(
      validateEventsSearch({ range: "24h", start: "2026-12-01T00:00:00Z" }),
    ).toEqual({ start: "2026-12-01T00:00:00.000Z" });
    expect(validateEventsSearch({ range: "24h" })).toEqual({ range: "24h" });
    expect(
      validateIssueEventsSearch({
        event: "e1",
        end: "2026-12-01T00:00:00Z",
        q: "level:error",
      }),
    ).toEqual({
      event: "e1",
      end: "2026-12-01T00:00:00.000Z",
      q: "level:error",
    });
  });

  it("puts the range on the issue list's URL", () => {
    expect(
      validateIssueSearch({
        sort: "freq",
        start: "2026-12-01T00:00:00Z",
        end: "nope",
      }),
    ).toEqual({ sort: "freq", start: "2026-12-01T00:00:00.000Z" });
  });

  it("keeps a last-seen preset on the issue list's URL, never beside absolute bounds", () => {
    expect(validateIssueSearch({ range: "7d" })).toEqual({ range: "7d" });
    expect(validateIssueSearch({ range: "all" })).toEqual({});
    expect(validateIssueSearch({ range: "3d" })).toEqual({});
    expect(
      validateIssueSearch({ range: "7d", start: "2026-12-01T00:00:00Z" }),
    ).toEqual({ start: "2026-12-01T00:00:00.000Z" });
  });
});

describe("rangeStart", () => {
  it("is the instant a period ending now starts at", () => {
    const now = new Date("2026-12-06T12:00:00Z");
    expect(rangeStart("1h", now)).toBe("2026-12-06T11:00:00.000Z");
    expect(rangeStart("24h", now)).toBe("2026-12-05T12:00:00.000Z");
    expect(rangeStart("7d", now)).toBe("2026-11-29T12:00:00.000Z");
    expect(rangeStart("30d", now)).toBe("2026-11-06T12:00:00.000Z");
  });
});
