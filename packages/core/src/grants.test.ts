import { describe, expect, it } from "vitest";
import { grantMatches, parseAuthSettings } from "./auth-settings.js";

const K8S = {
  sub: "system:serviceaccount:apps:reporter",
  "kubernetes.io": {
    namespace: "apps",
    serviceaccount: { name: "reporter" },
  },
  groups: ["a", "b"],
  ref_protected: "true",
  flag: true,
  n: 7,
  email: "Dev@Example.test",
  email_verified: true,
};
const parse = (grant: Record<string, unknown>) =>
  parseAuthSettings({
    issuers: [
      {
        issuer: "https://issuer.example.test",
        audience: "x",
        grants: [{ org: "o", scopes: ["event:read"], ...grant }],
      },
    ],
  }).issuers[0]?.grants?.[0] as Parameters<typeof grantMatches>[0];
const m = (
  grant: Record<string, unknown>,
  claims: Record<string, unknown> = K8S,
) => grantMatches(parse(grant), claims, false);

describe("grant matching", () => {
  it("keeps a single top-level claim grant unchanged", () => {
    expect(m({ claim: "sub", value: K8S.sub })).toBe(true);
    expect(m({ claim: "sub", value: "other" })).toBe(false);
    expect(m({ claim: "groups", value: "b" })).toBe(true);
    expect(m({ claim: "groups", value: "c" })).toBe(false);
    // a plain string is one exact key: never a path
    expect(m({ claim: "kubernetes.io", value: "apps" })).toBe(false);
    expect(m({ claim: "missing", value: "x" })).toBe(false);
  });
  it("matches a conjunction only when every part matches", () => {
    const all = [
      { claim: ["kubernetes.io", "namespace"], value: "apps" },
      { claim: ["kubernetes.io", "serviceaccount", "name"], value: "reporter" },
    ];
    expect(m({ all })).toBe(true);
    expect(m({ claim: "groups", value: "a", all })).toBe(true);
    expect(m({ claim: "groups", value: "zzz", all })).toBe(false);
    expect(
      m({
        all: [
          all[0],
          { claim: ["kubernetes.io", "serviceaccount", "name"], value: "x" },
        ],
      }),
    ).toBe(false);
  });
  it("reads nested paths: present, absent and through a non-object", () => {
    expect(m({ claim: ["kubernetes.io", "namespace"], value: "apps" })).toBe(
      true,
    );
    expect(m({ claim: ["kubernetes.io", "pod", "name"], value: "p" })).toBe(
      false,
    );
    expect(m({ claim: ["sub", "x"], value: "y" })).toBe(false);
    expect(m({ claim: ["groups", "0"], value: "a" })).toBe(false);
    expect(m({ claim: ["constructor", "name"], value: "Object" })).toBe(false);
    expect(m({ claim: ["kubernetes.io"], value: "apps" })).toBe(false);
  });
  it("is type-strict and has no partial matches", () => {
    expect(m({ claim: "ref_protected", value: "true" })).toBe(true);
    expect(m({ claim: "ref_protected", value: true })).toBe(false);
    expect(m({ claim: "flag", value: true })).toBe(true);
    expect(m({ claim: "flag", value: "true" })).toBe(false);
    expect(m({ claim: "n", value: 7 })).toBe(true);
    expect(m({ claim: "n", value: "7" })).toBe(false);
    expect(m({ claim: ["kubernetes.io", "namespace"], value: "app" })).toBe(
      false,
    );
  });
  it("treats email case-insensitively and only when verified", () => {
    expect(m({ claim: "email", value: "dev@example.test" })).toBe(true);
    expect(m({ claim: ["email"], value: "dev@example.test" })).toBe(true);
    expect(
      m(
        { all: [{ claim: "email", value: "dev@example.test" }] },
        { ...K8S, email_verified: false },
      ),
    ).toBe(false);
  });
  it("matches an array-valued nested claim by membership", () => {
    expect(m({ claim: ["a", "b"], value: "y" }, { a: { b: ["x", "y"] } })).toBe(
      true,
    );
    expect(m({ claim: ["a", "b"], value: "z" }, { a: { b: ["x", "y"] } })).toBe(
      false,
    );
  });
});

describe("grant validation", () => {
  const bad = (grant: Record<string, unknown>, re: RegExp) =>
    expect(() => parse(grant)).toThrow(re);
  it("needs a condition, and claim with value together", () => {
    bad({}, /needs claim and value, or all/);
    bad({ claim: "sub" }, /go together/);
    bad({ value: "x" }, /go together/);
  });
  it("rejects empty or over-deep paths and empty segments", () => {
    bad({ claim: [], value: "x" }, /non-empty list/);
    bad({ claim: ["a", ""], value: "x" }, /claim\[1\]/);
    bad({ claim: "", value: "x" }, /claim/);
    bad(
      { claim: ["a", "b", "c", "d", "e", "f"], value: "x" },
      /more than 5 segments/,
    );
  });
  it("bounds the all list and its entries", () => {
    bad({ all: [] }, /non-empty list/);
    bad(
      { all: Array.from({ length: 11 }, () => ({ claim: "a", value: "b" })) },
      /more than 10/,
    );
    bad({ all: [{ claim: "a" }] }, /needs both/);
    bad({ all: [{ claim: "a", value: "b", extra: 1 }] }, /extra/);
  });
  it("rejects wildcards and non-finite numbers", () => {
    bad({ claim: "a", value: "x*" }, /wildcards/);
    bad({ all: [{ claim: "a", value: "x?" }] }, /wildcards/);
    bad({ claim: "a", value: Number.NaN }, /finite/);
    bad({ claim: "a", value: null }, /value/);
  });
});

describe("existing configurations", () => {
  const grants = [
    { claim: "groups", value: "admins", org: "o", scopes: ["event:read"] },
  ];
  it("parse to the same shape as before", () => {
    for (const entry of [
      { preset: "github-actions", audience: "a", grants },
      {
        preset: "gitlab",
        issuer: "https://gitlab.example.test",
        audience: "a",
        grants,
      },
      { issuer: "https://issuer.example.test", audience: "a", grants },
    ]) {
      const s = parseAuthSettings({ issuers: [entry] });
      expect(s.issuers[0]?.grants).toEqual([
        { claim: "groups", value: "admins", org: "o", scopes: ["event:read"] },
      ]);
    }
  });
});
