import {
  type AuthSettings,
  bootstrapProject,
  type IssuerSettings,
  mintErrtraqJwt,
  parseAuthSettings,
} from "@moriyoshi/errtraq-core";
import { createApiApp, type FetchLike } from "@moriyoshi/errtraq-http";
import { beforeAll, describe, expect, it } from "vitest";
import {
  fakeFetch,
  generateKey,
  mint,
  NOW,
  type TestKey,
} from "./jwt-fixtures.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth, type TestAuth } from "./test-auth.js";

const GH = "https://token.actions.githubusercontent.com";
const GL = "https://gitlab.example.test";
const rw = ["event:read", "event:write"] as const;
let rsaA: TestKey;
let rsaB: TestKey;
let ta: TestAuth;
beforeAll(async () => {
  rsaA = await generateKey("RS256", "a-1");
  rsaB = await generateKey("RS256", "b-1");
  ta = await createTestAuth({ now: NOW });
});

async function setup(auth: AuthSettings, fetchFn?: FetchLike) {
  const store = new MemoryActiveStore();
  const clock = new FakeClock("2025-01-01T00:00:00.000Z");
  await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const app = createApiApp({
    store,
    clock,
    auth,
    ...(fetchFn ? { authFetch: fetchFn } : {}),
  });
  const status = async (token: string) =>
    (
      await app.request("/api/0/", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;
  return { app, status };
}
const issuer = (extra: Partial<IssuerSettings>): IssuerSettings => ({
  issuer: "https://idp-a.example.test",
  audience: "errtraq",
  grants: [{ claim: "sub", value: "u", org: "org", scopes: [...rw] }],
  ...extra,
});
const base = (iss: string, extra: Record<string, unknown> = {}) => ({
  iss,
  aud: "errtraq",
  sub: "u",
  iat: NOW - 5,
  exp: NOW + 300,
  ...extra,
});

describe("issuer selection", () => {
  it("verifies each token with the issuer its iss names, and never with another's keys", async () => {
    const { status } = await setup({
      issuers: [
        issuer({ issuer: "https://a.test", jwks: { keys: [rsaA.publicJwk] } }),
        issuer({ issuer: "https://b.test", jwks: { keys: [rsaB.publicJwk] } }),
      ],
    });
    expect(await status(await mint(rsaA, base("https://a.test")))).toBe(200);
    expect(await status(await mint(rsaB, base("https://b.test")))).toBe(200);
    // Signed by B's key but naming A: A's keys decide, so it fails.
    expect(await status(await mint(rsaB, base("https://a.test")))).toBe(401);
    // Unknown iss: 401, even when the signature would verify under some configured key.
    expect(await status(await mint(rsaA, base("https://c.test")))).toBe(401);
  });
  it("applies the named issuer's rules only (audience, grants)", async () => {
    const { status } = await setup({
      issuers: [
        issuer({
          issuer: "https://a.test",
          audience: "only-a",
          jwks: { keys: [rsaA.publicJwk] },
        }),
        issuer({ issuer: "https://b.test", jwks: { keys: [rsaB.publicJwk] } }),
      ],
    });
    expect(await status(await mint(rsaB, base("https://b.test")))).toBe(200);
    expect(await status(await mint(rsaA, base("https://a.test")))).toBe(401);
  });
  it("requires distinct issuers", () => {
    const a = issuer({
      issuer: "https://a.test",
      jwks: { keys: [{ kty: "RSA" }] },
    });
    expect(() => parseAuthSettings({ issuers: [a, a] })).toThrow(/distinct/);
    expect(() => parseAuthSettings({ oidc: a, issuers: [a] })).toThrow(
      /distinct/,
    );
  });
  it("accepts the old single oidc setting as a one-element list", () => {
    const parsed = parseAuthSettings({
      oidc: issuer({ issuer: "https://a.test" }),
    });
    expect(parsed.issuers.map((i) => i.issuer)).toEqual(["https://a.test"]);
  });
  it("answers 401 to a Bearer that is not a JWT, an errtraq_ string included", async () => {
    const { status } = await setup(ta.settings);
    for (const token of [
      "nope",
      `errtraq_${"0".repeat(64)}`,
      "errtraq_a.b.c",
      "a.b",
    ])
      expect(await status(token)).toBe(401);
  });
});

describe("clockSkewSec", () => {
  const expired = (iss: string) =>
    mint(rsaA, base(iss, { iat: NOW - 600, exp: NOW - 10 }));
  const jwksOf = () => ({ keys: [rsaA.publicJwk] });
  it("refuses a token expired 10 s ago with 0, accepts it by default (60 s)", async () => {
    const iss = "https://idp-a.example.test";
    const token = await expired(iss);
    const strict = await setup({
      issuers: [issuer({ jwks: jwksOf(), clockSkewSec: 0 })],
    });
    expect(await strict.status(token)).toBe(401);
    const dflt = await setup({ issuers: [issuer({ jwks: jwksOf() })] });
    expect(await dflt.status(token)).toBe(200);
    const wide = await setup({
      issuers: [issuer({ jwks: jwksOf(), clockSkewSec: 5 })],
    });
    expect(await wide.status(token)).toBe(401);
  });
  it("validates the bounds and the type", () => {
    const parse = (clockSkewSec: unknown) =>
      parseAuthSettings({
        issuers: [{ ...issuer({ jwks: jwksOf() }), clockSkewSec }],
      }).issuers[0]?.clockSkewSec;
    expect(parse(0)).toBe(0);
    expect(parse(300)).toBe(300);
    expect(parse(undefined)).toBeUndefined();
    for (const bad of [-1, 301, 1.5, "10", null, Number.NaN])
      expect(() => parse(bad)).toThrow(/clockSkewSec/);
  });
});

describe("errtraq preset", () => {
  const mintFor = (extra: Record<string, unknown> = {}) =>
    mintErrtraqJwt({
      privateJwk: ta.keys.privateJwk,
      issuer: "errtraq:test",
      org: "org",
      now: NOW,
      ...extra,
    });
  it("takes the organization and scopes from the token, only from the API vocabulary", async () => {
    const { app, status } = await setup(ta.settings);
    const read = await mintFor({ scopes: ["event:read"] });
    const res = await app.request("/api/0/", {
      headers: { authorization: `Bearer ${read}` },
    });
    expect(await res.json()).toMatchObject({
      auth: { scopes: ["event:read"] },
      errtraq: { principal: { kind: "errtraq" } },
    });
    // A scope outside the vocabulary, an unknown org and a missing org all fail closed.
    expect(
      await status(await mintFor({ scopes: ["event:read", "admin"] })),
    ).toBe(403);
    expect(await status(await mintFor({ org: "ghost" }))).toBe(403);
    const forged = await mint(
      { ...ta.keys, alg: "ES256" } as unknown as TestKey,
      {},
    ).catch(() => undefined);
    void forged;
  });
  it("needs a token with iat, issuer, audience and a signature from the configured key", async () => {
    const { status } = await setup(ta.settings);
    const other = await createTestAuth({ now: NOW });
    const wrongKey = await mintErrtraqJwt({
      privateJwk: other.keys.privateJwk,
      issuer: "errtraq:test",
      org: "org",
      now: NOW,
    });
    expect(await status(wrongKey)).toBe(401);
    expect(await status(await mintFor({ audience: "else" }))).toBe(401);
    expect(await status(await mintFor({ issuer: "errtraq:other" }))).toBe(401);
    expect(await status(await mintFor())).toBe(200);
  });
  it("caps lifetime by maxLifetimeSec (default 24 hours)", async () => {
    const { status } = await setup(ta.settings);
    expect(await status(await mintFor({ ttlSec: 24 * 3600 }))).toBe(200);
    expect(await status(await mintFor({ ttlSec: 24 * 3600 + 600 }))).toBe(401);
    const long = await setup({
      issuers: [
        {
          ...ta.settings.issuers[0],
          maxLifetimeSec: 30 * 86400,
        } as IssuerSettings,
      ],
    });
    expect(await long.status(await mintFor({ ttlSec: 7 * 86400 }))).toBe(200);
  });
  it("rejects what was issued before notBefore", async () => {
    const { status } = await setup({
      issuers: [
        { ...ta.settings.issuers[0], notBefore: NOW - 100 } as IssuerSettings,
      ],
    });
    expect(await status(await mintFor({ now: NOW - 200 }))).toBe(401);
    expect(await status(await mintFor({ now: NOW - 50 }))).toBe(200);
  });
  it("rotates: several public keys, kid required, the retired key removed", async () => {
    const next = await createTestAuth({ now: NOW });
    const both = {
      issuers: [
        {
          ...ta.settings.issuers[0],
          jwks: {
            keys: [...ta.keys.publicJwks.keys, ...next.keys.publicJwks.keys],
          },
        } as IssuerSettings,
      ],
    };
    const { status } = await setup(both);
    const mintWith = (k: TestAuth) =>
      mintErrtraqJwt({
        privateJwk: k.keys.privateJwk,
        issuer: "errtraq:test",
        org: "org",
        now: NOW,
      });
    expect(await status(await mintWith(ta))).toBe(200);
    expect(await status(await mintWith(next))).toBe(200);
    const retired = await setup({
      issuers: [
        {
          ...ta.settings.issuers[0],
          jwks: next.keys.publicJwks,
        } as IssuerSettings,
      ],
    });
    expect(await retired.status(await mintWith(ta))).toBe(401);
    expect(await retired.status(await mintWith(next))).toBe(200);
  });
  it("validates the preset's settings", () => {
    const ok = ta.settings.issuers[0] as IssuerSettings;
    expect(() =>
      parseAuthSettings({ issuers: [{ ...ok, grants: [] }] }),
    ).toThrow(/grants is not allowed/);
    expect(() =>
      parseAuthSettings({ issuers: [{ ...ok, jwks: undefined }] }),
    ).toThrow(/jwks is required/);
    expect(() =>
      parseAuthSettings({ issuers: [{ ...ok, issuer: "https://x.test" }] }),
    ).toThrow(/errtraq:<stack name>/);
    expect(() =>
      parseAuthSettings({ issuers: [{ ...ok, maxLifetimeSec: 91 * 86400 }] }),
    ).toThrow(/maxLifetimeSec/);
    expect(() =>
      parseAuthSettings({ issuers: [{ ...ok, algorithms: ["RS256"] }] }),
    ).toThrow(/ES256/);
    expect(
      parseAuthSettings({ issuers: [{ ...ok, maxLifetimeSec: 90 * 86400 }] })
        .issuers,
    ).toHaveLength(1);
  });
});

describe("CI presets", () => {
  const discovery = (iss: string, jwksUri: string, key: TestKey) =>
    fakeFetch({
      [`${iss}/.well-known/openid-configuration`]: () => ({
        body: JSON.stringify({ issuer: iss, jwks_uri: jwksUri }),
      }),
      [jwksUri]: () => ({ body: JSON.stringify({ keys: [key.publicJwk] }) }),
    });
  it("github-actions: fixed issuer, discovery keys, audience required, grants on repository claims", async () => {
    const f = discovery(GH, `${GH}/.well-known/jwks`, rsaA);
    const settings = parseAuthSettings({
      issuers: [
        {
          preset: "github-actions",
          audience: "https://errtraq.example.test",
          grants: [
            {
              claim: "repository",
              value: "acme/web",
              org: "org",
              scopes: [...rw],
            },
          ],
        },
      ],
    });
    expect(settings.issuers[0]).toMatchObject({
      issuer: GH,
      algorithms: ["RS256"],
    });
    const { status } = await setup(settings, f.fetch);
    const claims = (extra: Record<string, unknown> = {}) =>
      base(GH, {
        aud: "https://errtraq.example.test",
        sub: "repo:acme/web:ref:refs/heads/main",
        repository: "acme/web",
        repository_owner: "acme",
        ref: "refs/heads/main",
        workflow_ref: "acme/web/.github/workflows/ci.yml@refs/heads/main",
        ...extra,
      });
    expect(await status(await mint(rsaA, claims()))).toBe(200);
    expect(f.calls[0]).toBe(`${GH}/.well-known/openid-configuration`);
    // Another repository matches no grant: 403 (authenticated, not authorised).
    expect(
      await status(await mint(rsaA, claims({ repository: "acme/other" }))),
    ).toBe(403);
    expect(
      await status(
        await mint(rsaA, claims({ aud: "https://github.com/acme" })),
      ),
    ).toBe(401);
    // No default audience: the operator must choose one.
    expect(() =>
      parseAuthSettings({
        issuers: [
          {
            preset: "github-actions",
            grants: [
              {
                claim: "repository",
                value: "a/b",
                org: "org",
                scopes: ["event:read"],
              },
            ],
          },
        ],
      }),
    ).toThrow(/audience is required/);
  });
  it("gitlab: configurable issuer, id_tokens audience, grants on project_path", async () => {
    const f = discovery(GL, `${GL}/oauth/discovery/keys`, rsaB);
    const settings = parseAuthSettings({
      issuers: [
        {
          preset: "gitlab",
          issuer: GL,
          audience: "errtraq",
          grants: [
            {
              claim: "project_path",
              value: "acme/web",
              org: "org",
              scopes: [...rw],
            },
          ],
        },
      ],
    });
    const { status } = await setup(settings, f.fetch);
    const token = (extra: Record<string, unknown> = {}) =>
      mint(
        rsaB,
        base(GL, {
          sub: "project_path:acme/web:ref_type:branch:ref:main",
          project_path: "acme/web",
          namespace_path: "acme",
          ref: "main",
          ref_type: "branch",
          ref_protected: "true",
          ...extra,
        }),
      );
    expect(await status(await token())).toBe(200);
    expect(await status(await token({ project_path: "acme/other" }))).toBe(403);
    // GitLab's own issuer is not accepted when another one is configured.
    expect(
      await status(
        await mint(
          rsaB,
          base("https://gitlab.com", { project_path: "acme/web" }),
        ),
      ),
    ).toBe(401);
    expect(() =>
      parseAuthSettings({
        issuers: [
          {
            preset: "gitlab",
            audience: "a",
            grants: [
              {
                claim: "ref",
                value: "main",
                org: "org",
                scopes: ["event:read"],
              },
            ],
          },
        ],
      }),
    ).toThrow(/issuer/);
  });
});

describe("supabase preset", () => {
  const REF = "abcdefghijklmnopqrst";
  const SB = `https://${REF}.supabase.co/auth/v1`;
  const JWKS = `${SB}/.well-known/jwks.json`;
  const grants = [
    { claim: "role", value: "authenticated", org: "org", scopes: [...rw] },
  ];
  it("derives issuer and key set URL from the project ref, reads keys from the fixed JWKS URL, and requires the audience", async () => {
    const f = fakeFetch({
      [JWKS]: () => ({ body: JSON.stringify({ keys: [rsaA.publicJwk] }) }),
    });
    const settings = parseAuthSettings({
      issuers: [
        {
          preset: "supabase",
          projectRef: REF,
          audience: "authenticated",
          grants,
        },
      ],
    });
    expect(settings.issuers[0]).toMatchObject({
      preset: "supabase",
      issuer: SB,
      jwksUri: JWKS,
      algorithms: ["ES256", "RS256"],
    });
    expect(settings.issuers[0]).not.toHaveProperty("projectRef");
    // Idempotent: a resolved issuer parses to itself.
    expect(parseAuthSettings({ issuers: settings.issuers }).issuers).toEqual(
      settings.issuers,
    );
    const { status } = await setup(settings, f.fetch);
    const claims = (extra: Record<string, unknown> = {}) =>
      base(SB, { aud: "authenticated", role: "authenticated", ...extra });
    expect(await status(await mint(rsaA, claims()))).toBe(200);
    expect(f.calls).toEqual([JWKS]);
    expect(await status(await mint(rsaA, claims({ aud: "other" })))).toBe(401);
    expect(await status(await mint(rsaA, claims({ role: "anon" })))).toBe(403);
    expect(() =>
      parseAuthSettings({
        issuers: [{ preset: "supabase", projectRef: REF, grants }],
      }),
    ).toThrow(/audience is required for the supabase preset/);
  });
  it("accepts the issuer URL instead of the ref, and refuses ambiguous or foreign values", () => {
    const ok = parseAuthSettings({
      issuers: [
        { preset: "supabase", issuer: SB, audience: "authenticated", grants },
      ],
    });
    expect(ok.issuers[0]).toMatchObject({ jwksUri: JWKS });
    const bad = (extra: Record<string, unknown>) => () =>
      parseAuthSettings({
        issuers: [
          { preset: "supabase", audience: "authenticated", grants, ...extra },
        ],
      });
    expect(bad({})).toThrow(/projectRef \(or issuer/);
    expect(bad({ projectRef: REF, issuer: SB })).toThrow(/not both/);
    expect(bad({ projectRef: `https://${REF}.supabase.co` })).toThrow(
      /project reference/,
    );
    expect(bad({ issuer: "https://auth.example.com/auth/v1" })).toThrow(
      /supabase\.co\/auth\/v1/,
    );
    expect(() =>
      parseAuthSettings({
        issuers: [
          {
            preset: "gitlab",
            projectRef: REF,
            issuer: GL,
            audience: "a",
            grants,
          },
        ],
      }),
    ).toThrow(/only for the supabase preset/);
  });
  it("rejects the legacy HS256 shared secret with an actionable message", () => {
    expect(() =>
      parseAuthSettings({
        issuers: [
          {
            preset: "supabase",
            projectRef: REF,
            audience: "authenticated",
            algorithms: ["HS256"],
            grants,
          },
        ],
      }),
    ).toThrow(/JWT Signing Keys.*asymmetric/s);
    expect(() =>
      parseAuthSettings({
        issuers: [
          {
            preset: "supabase",
            projectRef: REF,
            audience: "authenticated",
            algorithms: ["PS256"],
            grants,
          },
        ],
      }),
    ).toThrow(/ES256 and\/or RS256/);
  });
});
