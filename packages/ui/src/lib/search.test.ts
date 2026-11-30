import { describe, expect, it } from "vitest";
import {
  formatEventTerms,
  parseEventTerms,
  parseSearch,
  stringifySearch,
  validateEventsSearch,
  validateIssueEventsSearch,
  validateIssueSearch,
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

  it("accepts a bare * as the whole value, and nothing else with *", () => {
    expect(parseEventTerms("browser.name:* environment:prod")).toEqual([
      { key: "browser.name", value: "*" },
      { key: "environment", value: "prod" },
    ]);
    expect(formatEventTerms([{ key: "release", value: "*" }])).toBe(
      "release:*",
    );
    for (const text of ['a:"*"', "a:**", "a:*b", "*:b"])
      expect(parseEventTerms(text), text).toBeUndefined();
  });

  it("rejects what the server would reject", () => {
    for (const text of [
      "boom",
      "!a:b",
      "a:!b",
      "a:b*",
      "a:[b,c]",
      ":b",
      "a:",
      'a:"b',
      'a:"b"c',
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
