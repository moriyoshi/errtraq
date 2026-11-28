import { describe, expect, it } from "vitest";
import type { ProjectId } from "./domain.js";
import { InvalidSubjectValueError } from "./errors.js";
import {
  HmacSubjectReducer,
  normalizeSubjectValue,
  type SubjectReducerConfig,
} from "./subject-reducer.js";

const p1 = "p1" as ProjectId;
const p2 = "p2" as ProjectId;
const secrets = {
  read: async (id: string) => {
    if (id === "missing") throw new Error("no secret");
    return `secret-for-${id}`;
  },
};
const config: SubjectReducerConfig = {
  fields: {
    userId: "hmac",
    email: "hmac",
    username: "hmac",
    ipAddress: "hmac",
  },
  peppers: [{ id: "a", secretId: "pepper-a" }],
  writePepper: "a",
};
const reducer = (c: SubjectReducerConfig | undefined = config) =>
  new HmacSubjectReducer({ secrets, config: c });
const digestOf = async (
  r: HmacSubjectReducer,
  field: "userId" | "email" | "username" | "ipAddress",
  value: string,
  project = p1,
) => (await r.writeKey(project, field, value))?.digest;

describe("normalizeSubjectValue vectors", () => {
  it.each([
    ["userId", "  User-1  ", "User-1"],
    ["username", "é", "é"],
    ["email", " Alice@Example.COM ", "Alice@example.com"],
    ["email", "Bob@bücher.example", "Bob@xn--bcher-kva.example"],
    ["email", "x@EXAMPLE.org", "x@example.org"],
    ["email", "a@b@Example.com", "a@b@example.com"],
    ["ipAddress", "192.0.2.1", "4:c0000201"],
    ["ipAddress", "::ffff:192.0.2.1", "4:c0000201"],
    ["ipAddress", "::FFFF:c000:201", "4:c0000201"],
    ["ipAddress", "2001:DB8::1", "6:20010db8000000000000000000000001"],
    [
      "ipAddress",
      "2001:0db8:0:0:0:0:0:1",
      "6:20010db8000000000000000000000001",
    ],
    ["ipAddress", "::", "6:00000000000000000000000000000000"],
    ["ipAddress", "::1", "6:00000000000000000000000000000001"],
    ["ipAddress", "64:ff9b::192.0.2.1", "6:0064ff9b0000000000000000c0000201"],
  ] as const)("%s %j", (field, input, expected) => {
    expect(normalizeSubjectValue(field, input)).toBe(expected);
  });

  it("keeps the local part case and does not fold it", () => {
    expect(normalizeSubjectValue("email", "A@x.com")).not.toBe(
      normalizeSubjectValue("email", "a@x.com"),
    );
  });

  it.each([
    ["userId", ""],
    ["userId", "   "],
    ["userId", "x".repeat(1025)],
    ["email", "no-at-sign"],
    ["email", "@example.com"],
    ["email", "a@"],
    ["email", "a b@example.com"],
    ["email", "a@exa mple.com"],
    ["email", "a@example.com/path"],
    ["ipAddress", "192.0.2"],
    ["ipAddress", "192.0.2.256"],
    ["ipAddress", "192.000.2.1"],
    ["ipAddress", "192.0.2.1/24"],
    ["ipAddress", "[::1]"],
    ["ipAddress", "fe80::1%eth0"],
    ["ipAddress", "1:2:3:4:5:6:7"],
    ["ipAddress", "1::2::3"],
    ["ipAddress", "12345::1"],
    ["ipAddress", "not an ip"],
  ] as const)("rejects %s %j without echoing it", (field, input) => {
    let message = "";
    try {
      normalizeSubjectValue(field, input);
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidSubjectValueError);
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    if (input.length > 3) expect(message).not.toContain(input);
  });
});

describe("HmacSubjectReducer", () => {
  it("is deterministic and normalizes before hashing", async () => {
    const r = reducer();
    expect(await digestOf(r, "email", "A@Example.com")).toBe(
      await digestOf(r, "email", " A@EXAMPLE.COM "),
    );
    expect(await digestOf(r, "ipAddress", "::ffff:1.2.3.4")).toBe(
      await digestOf(r, "ipAddress", "1.2.3.4"),
    );
    const key = await r.writeKey(p1, "userId", "u");
    expect(key).toEqual({
      field: "userId",
      version: "n1.a",
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("isolates projects, fields and peppers", async () => {
    const r = reducer();
    const base = await digestOf(r, "userId", "same");
    expect(await digestOf(r, "userId", "same", p2)).not.toBe(base);
    expect(await digestOf(r, "username", "same")).not.toBe(base);
    const other = reducer({
      ...config,
      peppers: [{ id: "a", secretId: "pepper-b" }],
    });
    expect(await digestOf(other, "userId", "same")).not.toBe(base);
    // Length framing: moving a boundary between project and value changes the digest.
    expect(await digestOf(r, "userId", "1same", "p" as ProjectId)).not.toBe(
      await digestOf(r, "userId", "same", "p1" as ProjectId),
    );
  });

  it("rotates: reads every pepper, writes the current one", async () => {
    const rotated = reducer({
      ...config,
      peppers: [
        { id: "a", secretId: "pepper-a" },
        { id: "b", secretId: "pepper-b" },
      ],
      writePepper: "b",
    });
    const before = await reducer().writeKey(p1, "email", "x@y.test");
    const read = await rotated.readKeys(p1, "email", "x@y.test");
    expect(read.map((k) => k.version)).toEqual(["n1.a", "n1.b"]);
    expect(read[0]).toEqual(before);
    const written = await rotated.writeKey(p1, "email", "x@y.test");
    expect(written?.version).toBe("n1.b");
    expect(written).toEqual(read[1]);
    expect(written?.digest).not.toBe(before?.digest);
  });

  it("reports none and absent configuration as unsupported", async () => {
    const none = reducer({
      ...config,
      fields: { email: "hmac", userId: "none" },
    });
    expect(await none.supports(p1, "email")).toBe(true);
    expect(await none.supports(p1, "userId")).toBe(false);
    expect(await none.supports(p1, "ipAddress")).toBe(false);
    expect(await none.readKeys(p1, "userId", "u")).toEqual([]);
    expect(await none.writeKey(p1, "userId", "u")).toBeNull();
    const unconfigured = new HmacSubjectReducer({
      secrets,
      config: () => undefined,
    });
    expect(await unconfigured.supports(p1, "email")).toBe(false);
    expect(await unconfigured.readKeys(p1, "email", "x@y.test")).toEqual([]);
  });

  it("rejects invalid values and bad configuration", async () => {
    await expect(
      reducer().writeKey(p1, "email", "nope"),
    ).rejects.toBeInstanceOf(InvalidSubjectValueError);
    await expect(
      reducer().readKeys(p1, "ipAddress", ""),
    ).rejects.toBeInstanceOf(InvalidSubjectValueError);
    await expect(
      reducer({ ...config, writePepper: "zz" }).writeKey(p1, "userId", "u"),
    ).rejects.toThrow("write pepper");
    await expect(
      reducer({
        ...config,
        peppers: [
          { id: "a", secretId: "x" },
          { id: "a", secretId: "y" },
        ],
      }).supports(p1, "userId"),
    ).rejects.toThrow("Duplicate");
  });

  it("never discloses the pepper or the value, and retries a failed secret read", async () => {
    const flaky = reducer({
      ...config,
      peppers: [{ id: "a", secretId: "missing" }],
    });
    await expect(flaky.writeKey(p1, "userId", "secret-user")).rejects.toThrow(
      "no secret",
    );
    const r = reducer();
    const key = await r.writeKey(p1, "userId", "secret-user");
    const text = JSON.stringify(key);
    expect(text).not.toContain("secret-user");
    expect(text).not.toContain("pepper-a");
    // A later call after the secret becomes readable succeeds (failures are not cached).
    let available = false;
    const late = new HmacSubjectReducer({
      secrets: {
        read: async () => {
          if (!available) throw new Error("not yet");
          return "s";
        },
      },
      config,
    });
    await expect(late.writeKey(p1, "userId", "u")).rejects.toThrow();
    available = true;
    expect(await late.writeKey(p1, "userId", "u")).not.toBeNull();
  });
});
