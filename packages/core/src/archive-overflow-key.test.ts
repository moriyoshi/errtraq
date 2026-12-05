import { describe, expect, it } from "vitest";
import { overflowManifestKey } from "./archival.js";
import { manifestProjectId } from "./archive-housekeeping.js";
import { validateBlobKey } from "./blob-key.js";

// What Supabase Storage refuses (`%`, `#`, `~`, non-ASCII) or fails to sign (`!*'()`).
const FORBIDDEN = /[%#~!*'()\u0080-￿]/u;

describe("overflowManifestKey", () => {
  const owners = [
    "w9",
    crypto.randomUUID(),
    "a/b c%2F~#!*'()",
    "owner:with:colons",
    "日本語-😀",
    "_",
    "",
  ];
  it("holds no character Supabase Storage refuses, whatever the owner", () => {
    for (const owner of owners) {
      const key = overflowManifestKey("42", 7, owner, 3);
      expect(key).not.toMatch(FORBIDDEN);
      expect(key).toMatch(/^archive-overflow\/42\/7-[A-Za-z0-9._-]*-3\.json$/);
      expect(() => validateBlobKey(key)).not.toThrow();
    }
  });
  it("is injective in the owner", () => {
    const keys = new Set(
      owners
        .concat("_5f", "%", "w9 ", "w9_")
        .map((o) => overflowManifestKey("1", 1, o, 0)),
    );
    expect(keys.size).toBe(owners.length + 4);
  });
  it("attributes a key to its project and nothing else", () => {
    // Ids the system allows: positive decimal integers, however long.
    for (const id of [
      "1",
      "9",
      "10",
      "2147483647",
      "9007199254740993",
      "123456789012345678901234567890",
    ])
      for (const owner of owners)
        expect(manifestProjectId(overflowManifestKey(id, 12, owner, 0))).toBe(
          id,
        );
  });
});

describe("manifestProjectId", () => {
  it("still reads the percent-encoded form earlier versions wrote", () => {
    expect(manifestProjectId("archive-overflow/7%2F3-w9-0.json")).toBe("7");
    expect(
      manifestProjectId(
        `archive-overflow/${encodeURIComponent("123456789012345678901234567890/12")}-${encodeURIComponent("a/b")}-1.json`,
      ),
    ).toBe("123456789012345678901234567890");
  });
  it("rejects keys it cannot attribute", () => {
    for (const key of [
      "archive-overflow/",
      "archive-overflow/junk",
      "archive-overflow/x/y/z.json",
      "archive-overflow/1/a/b.json",
      "archive-overflow/0/1-w-0.json",
      "archive-overflow/0%2F1-w-0.json",
      "archive-overflow/abc/1-w-0.json",
      "archive-overflow/abc%2F1-w-0.json",
      "archive-overflow/%E0%2F1-w-0.json",
      "archive-overflow/%2F1-w-0.json",
      "payloads/1/7-w-0.json",
    ])
      expect(manifestProjectId(key)).toBeNull();
  });
});
