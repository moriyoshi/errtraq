import { describe, expect, it } from "vitest";
import { UnsupportedQueryError } from "./errors.js";
import {
  ISSUE_SEARCH_MAX_WORD_LENGTH,
  ISSUE_SEARCH_MAX_WORDS,
  issueSearchWords,
} from "./issue-search.js";

describe("issueSearchWords", () => {
  it("splits on every character that is not a letter, digit or underscore", () => {
    expect(issueSearchWords("TypeError: Cannot read foo.bar")).toEqual([
      "typeerror",
      "cannot",
      "read",
      "foo",
      "bar",
    ]);
    expect(issueSearchWords("my_func 日本語 3rd")).toEqual([
      "my_func",
      "日本語",
      "3rd",
    ]);
  });
  it("removes the operators of a store's own search syntax", () => {
    expect(issueSearchWords('+needle -hay* "stack" (a) <b> ~c @d')).toEqual([
      "needle",
      "hay",
      "stack",
      "a",
      "b",
      "c",
      "d",
    ]);
  });
  it("lowers case, normalizes and drops repeats keeping the first order", () => {
    expect(issueSearchWords("B a A b é")).toEqual(["b", "a", "é"]);
  });
  it("rejects text without a word, with too many words or with an overlong word", () => {
    for (const text of ["", "   ", '+-*"()'])
      expect(() => issueSearchWords(text)).toThrow(UnsupportedQueryError);
    expect(() =>
      issueSearchWords(
        Array.from(
          { length: ISSUE_SEARCH_MAX_WORDS + 1 },
          (_, i) => `w${i}`,
        ).join(" "),
      ),
    ).toThrow(UnsupportedQueryError);
    expect(
      issueSearchWords(
        Array.from({ length: ISSUE_SEARCH_MAX_WORDS }, (_, i) => `w${i}`).join(
          " ",
        ),
      ),
    ).toHaveLength(ISSUE_SEARCH_MAX_WORDS);
    expect(() =>
      issueSearchWords("a".repeat(ISSUE_SEARCH_MAX_WORD_LENGTH + 1)),
    ).toThrow(UnsupportedQueryError);
    expect(
      issueSearchWords("a".repeat(ISSUE_SEARCH_MAX_WORD_LENGTH)),
    ).toHaveLength(1);
  });
});
