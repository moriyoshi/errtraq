import { KVInvalidKeyError } from "@moriyoshi/errtraq-core/kv";
import { describe, expect, it } from "vitest";
import {
  decodeKey,
  encodeKey,
  MAX_ENCODED_KEY_LENGTH,
  MAX_RAW_KEY_BYTES,
} from "./keys.js";

/** The key shapes errtraq's core writes to the KV (grep `kv.put` and `kv.increment`). */
const shapes = [
  "bootstrap:project-id",
  "ingest-rate:3f2c1a:2900001",
  "alert:sent:rule-1:issue_9",
  "alert:freq:rule-1:issue_9:1764547200000",
  "rate:issue:1:42:2900001",
  "rate:dropped:1:42:2900001",
  "rate:charged:issue:1:42:2900001",
  "rate:outcome:new:1:4f9e:2900001",
  `erasure-suppress/1/email/${"a".repeat(64)}`,
  "erasure-drain/1/er_01HZ",
  "alert/rule-1/issue_9/new-issue/0123456789abcdef",
  "subject-index/1/user/abcdef",
];
const subjectToken = /^[A-Za-z0-9_=-]+$/;

describe("NATS KV key encoding", () => {
  it("encodes every errtraq key shape to one subject token and back", () => {
    for (const key of shapes) {
      const token = encodeKey(key);
      expect(token).toMatch(subjectToken);
      expect(token).not.toMatch(/[.*>$\s]/);
      expect(decodeKey(token)).toBe(key);
    }
    expect(encodeKey("bootstrap:project-id")).toBe("bootstrap=3Aproject-id");
    expect(encodeKey("erasure-drain/1/x")).toBe("erasure-drain=2F1=2Fx");
  });
  it("escapes the escape character, dots and wildcards, so no two keys collide", () => {
    expect(encodeKey("a=b")).toBe("a=3Db");
    expect(encodeKey("a.b")).toBe("a=2Eb");
    expect(encodeKey("..")).toBe("=2E=2E");
    expect(encodeKey(".a")).toBe("=2Ea");
    expect(encodeKey("a*>")).toBe("a=2A=3E");
    // A raw key that already looks like an escape is escaped itself.
    expect(encodeKey("=41")).not.toBe(encodeKey("A"));
    const keys = ["a=2Eb", "a.b", "a=b", "a%b", "a b", "a\tb", "é", "=C3=A9"];
    expect(new Set(keys.map(encodeKey)).size).toBe(keys.length);
    for (const key of keys) expect(decodeKey(encodeKey(key))).toBe(key);
  });
  it("round-trips non-ASCII text through its UTF-8 bytes", () => {
    for (const key of ["日本語", "é", "😀:1"])
      expect(decodeKey(encodeKey(key))).toBe(key);
  });
  it("rejects empty, non-string, lone-surrogate and over-long keys", () => {
    for (const key of ["", undefined, null, 1, "\ud800"])
      expect(() => encodeKey(key as never)).toThrow(KVInvalidKeyError);
    expect(() => encodeKey("a".repeat(MAX_ENCODED_KEY_LENGTH))).not.toThrow();
    // Too long once encoded, though under the raw bound.
    expect(() => encodeKey(":".repeat(MAX_ENCODED_KEY_LENGTH / 3 + 1))).toThrow(
      KVInvalidKeyError,
    );
    expect(() => encodeKey("a".repeat(MAX_RAW_KEY_BYTES + 1))).toThrow(
      KVInvalidKeyError,
    );
  });
  it("rejects tokens it would never produce", () => {
    for (const token of ["a.b", "=", "=4", "=zz", "=c3", "a b"])
      expect(() => decodeKey(token)).toThrow(KVInvalidKeyError);
  });
});
