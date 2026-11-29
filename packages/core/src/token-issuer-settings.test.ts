import { describe, expect, it } from "vitest";
import { env } from "./stack-model.js";
import {
  parseScopeParameter,
  parseTokenIssuerSettings,
  resolveTokenGrant,
  TOKEN_ISSUER_DEFAULT_LIFETIME_SEC,
  tokenIssuerProblem,
} from "./token-issuer-settings.js";

const jwk = {
  kty: "EC",
  crv: "P-256",
  x: "A".repeat(43),
  y: "B".repeat(43),
  kid: "k1",
};
const client = (extra: Record<string, unknown> = {}) => ({
  id: "release-bot",
  org: "acme",
  scopes: ["event:read", "event:write"],
  auth: { method: "private_key_jwt", jwks: { keys: [jwk] } },
  ...extra,
});
const base = (extra: Record<string, unknown> = {}) => ({
  publicUrl: "https://tokens.example.com",
  clients: [client()],
  ...extra,
});
const errtraqIssuer = {
  preset: "errtraq",
  issuer: "errtraq:prod",
  audience: "errtraq",
  jwks: { keys: [jwk] },
};

describe("parseTokenIssuerSettings", () => {
  it("applies the defaults: 12 hours, capped at 24 hours", () => {
    const settings = parseTokenIssuerSettings(base());
    expect(settings.lifetimeSec).toBe(TOKEN_ISSUER_DEFAULT_LIFETIME_SEC);
    expect(settings.lifetimeSec).toBe(43200);
    expect(settings.maxLifetimeSec).toBe(86400);
    expect(settings.publicUrl).toBe("https://tokens.example.com");
  });
  it("lets the lifetime and cap be configured, and clamps defaults to a lower cap", () => {
    expect(
      parseTokenIssuerSettings(
        base({ lifetimeSec: 900, maxLifetimeSec: 3600 }),
      ),
    ).toMatchObject({ lifetimeSec: 900, maxLifetimeSec: 3600 });
    expect(
      parseTokenIssuerSettings(base({ maxLifetimeSec: 3600 })).lifetimeSec,
    ).toBe(3600);
    expect(
      parseTokenIssuerSettings(base(), { apiMaxLifetimeSec: 7200 }),
    ).toMatchObject({ lifetimeSec: 7200, maxLifetimeSec: 7200 });
  });
  it("rejects a lifetime above the cap, a client max above the cap, and a cap above the API's", () => {
    expect(() =>
      parseTokenIssuerSettings(
        base({ lifetimeSec: 7200, maxLifetimeSec: 3600 }),
      ),
    ).toThrow(/lifetimeSec/);
    expect(() =>
      parseTokenIssuerSettings(
        base({
          maxLifetimeSec: 3600,
          clients: [client({ maxLifetimeSec: 7200 })],
        }),
      ),
    ).toThrow(/clients\[0\]\.maxLifetimeSec/);
    expect(() =>
      parseTokenIssuerSettings(
        base({
          maxLifetimeSec: 3600,
          clients: [client({ lifetimeSec: 7200 })],
        }),
      ),
    ).toThrow(/clients\[0\]\.lifetimeSec/);
    expect(() =>
      parseTokenIssuerSettings(base({ maxLifetimeSec: 7200 }), {
        apiMaxLifetimeSec: 3600,
      }),
    ).toThrow(/exceeds the errtraq issuer/);
    expect(() =>
      parseTokenIssuerSettings(
        base({ clients: [client({ lifetimeSec: 600, maxLifetimeSec: 300 })] }),
      ),
    ).toThrow(/must not exceed/);
    expect(() => parseTokenIssuerSettings(base({ lifetimeSec: 10 }))).toThrow(
      /from 60/,
    );
  });
  it("rejects bad clients with clear messages", () => {
    const bad = (client_: Record<string, unknown>, pattern: RegExp) =>
      expect(() =>
        parseTokenIssuerSettings(base({ clients: [client_] })),
      ).toThrow(pattern);
    bad(client({ id: "errtraq:prod" }), /must not start with errtraq:/);
    bad(client({ id: "ERRTRAQ:x" }), /must not start with errtraq:/);
    bad(client({ id: "has space" }), /letters, digits/);
    bad(client({ scopes: undefined }), /never implied/);
    bad(client({ scopes: [] }), /never implied/);
    bad(client({ scopes: ["admin"] }), /never implied/);
    bad(client({ org: "a b" }), /one organization slug/);
    bad(client({ org: ["a", "b"] }), /one organization slug/);
    bad(client({ extra: 1 }), /unknown setting extra/);
    bad(client({ auth: { method: "client_secret" } }), /private_key_jwt/);
    bad(
      client({
        auth: { method: "private_key_jwt", jwks: { keys: [] } },
      }),
      /at least one public key/,
    );
    bad(
      client({
        auth: {
          method: "private_key_jwt",
          jwks: { keys: [{ ...jwk, d: "secret" }] },
        },
      }),
      /private key material/,
    );
    bad(
      client({
        auth: {
          method: "private_key_jwt",
          jwks: { keys: [{ ...jwk, crv: "P-384" }] },
        },
      }),
      /ES256 public JWK/,
    );
    bad(
      client({
        auth: {
          method: "private_key_jwt",
          jwks: {
            keys: [
              { ...jwk, kid: undefined },
              { ...jwk, kid: "k2" },
            ],
          },
        },
      }),
      /needs a kid/,
    );
    bad(
      client({
        auth: {
          method: "private_key_jwt",
          jwks: { keys: [jwk, { ...jwk }] },
        },
      }),
      /distinct/,
    );
  });
  it("rejects duplicate ids, no clients, a missing or non-origin publicUrl, plain http off loopback", () => {
    expect(() =>
      parseTokenIssuerSettings(base({ clients: [client(), client()] })),
    ).toThrow(/appears twice/);
    expect(() => parseTokenIssuerSettings(base({ clients: [] }))).toThrow(
      /non-empty/,
    );
    expect(() =>
      parseTokenIssuerSettings(base({ publicUrl: undefined })),
    ).toThrow(/publicUrl is required/);
    expect(() =>
      parseTokenIssuerSettings(base({ publicUrl: "https://t.example/token" })),
    ).toThrow(/must not have a path/);
    expect(() =>
      parseTokenIssuerSettings(base({ publicUrl: "http://t.example.com" })),
    ).toThrow(/HTTPS/);
    expect(
      parseTokenIssuerSettings(base({ publicUrl: "http://127.0.0.1:8788" }))
        .publicUrl,
    ).toBe("http://127.0.0.1:8788");
  });
});

describe("tokenIssuerProblem", () => {
  it("is silent without tokenIssuer and requires the errtraq issuer", () => {
    expect(tokenIssuerProblem({})).toBeUndefined();
    expect(tokenIssuerProblem({ tokenIssuer: base() })).toMatch(
      /preset "errtraq"/,
    );
    expect(
      tokenIssuerProblem({ tokenIssuer: base(), issuers: [errtraqIssuer] }),
    ).toBeUndefined();
  });
  it("takes the API issuer's cap into account", () => {
    expect(
      tokenIssuerProblem({
        tokenIssuer: base({ maxLifetimeSec: 7200 }),
        issuers: [{ ...errtraqIssuer, maxLifetimeSec: 3600 }],
      }),
    ).toMatch(/exceeds the errtraq issuer/);
  });
  it("accepts config references where a stack file allows them", () => {
    expect(
      tokenIssuerProblem({
        tokenIssuer: base({
          publicUrl: env("ISSUER_URL"),
          clients: [
            client({
              auth: { method: "private_key_jwt", jwks: env("CLIENT_JWKS") },
            }),
          ],
        }),
        issuers: [errtraqIssuer],
      }),
    ).toBeUndefined();
  });
});

describe("resolveTokenGrant", () => {
  const settings = { lifetimeSec: 43200, maxLifetimeSec: 86400 };
  const configured = parseTokenIssuerSettings(base()).clients[0] as ReturnType<
    typeof parseTokenIssuerSettings
  >["clients"][number];
  it("gives the whole ceiling when no scope is requested", () => {
    expect(resolveTokenGrant(settings, configured, undefined)).toEqual({
      ok: true,
      org: "acme",
      scopes: ["event:read", "event:write"],
      lifetimeSec: 43200,
    });
  });
  it("intersects, and refuses anything outside the ceiling", () => {
    expect(
      resolveTokenGrant(settings, configured, ["event:write"]),
    ).toMatchObject({ ok: true, scopes: ["event:write"] });
    for (const requested of [
      ["event:write", "erasure:write"],
      ["alerts:read"],
      ["bogus"],
      [],
    ])
      expect(resolveTokenGrant(settings, configured, requested)).toMatchObject({
        ok: false,
        error: "invalid_scope",
      });
  });
  it("holds the lifetime under the client's cap and the issuer's", () => {
    const with_ = (extra: object) => ({ ...configured, ...extra });
    expect(
      resolveTokenGrant(settings, with_({ lifetimeSec: 900 }), undefined),
    ).toMatchObject({ lifetimeSec: 900 });
    expect(
      resolveTokenGrant(settings, with_({ maxLifetimeSec: 3600 }), undefined),
    ).toMatchObject({ lifetimeSec: 3600 });
    expect(
      resolveTokenGrant(
        { lifetimeSec: 100000, maxLifetimeSec: 86400 },
        configured,
        undefined,
      ),
    ).toMatchObject({ lifetimeSec: 86400 });
  });
  it("splits the scope parameter on spaces", () => {
    expect(parseScopeParameter(null)).toBeUndefined();
    expect(parseScopeParameter("a  b a")).toEqual(["a", "b"]);
    expect(parseScopeParameter("")).toEqual([]);
  });
});
