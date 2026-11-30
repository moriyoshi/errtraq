import { describe, expect, it } from "vitest";
import { env, variable } from "./stack-model.js";
import {
  assertSignerListed,
  deliveredIssuerConfig,
  deliveredIssuerConfigBytes,
  ISSUER_CONFIG_ENV,
  MAX_ISSUER_CONFIG_BYTES,
  parseDeliveredIssuerConfig,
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
    bad(client({ auth: { method: "password" } }), /private_key_jwt/);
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

describe("the issuer settings a function platform delivers", () => {
  const delivered = () =>
    deliveredIssuerConfig({ issuers: [errtraqIssuer], tokenIssuer: base() });
  it("takes iss and aud from the errtraq entry and the cap from its maxLifetimeSec", () => {
    expect(delivered()).toMatchObject({
      issuer: "errtraq:prod",
      audience: "errtraq",
      apiMaxLifetimeSec: 86400,
    });
    expect(
      deliveredIssuerConfig({
        issuers: [{ ...errtraqIssuer, audience: "", maxLifetimeSec: 3600 }],
        tokenIssuer: base(),
      }),
    ).toMatchObject({ audience: "errtraq", apiMaxLifetimeSec: 3600 });
  });
  it("is refused without the errtraq entry or the policy", () => {
    expect(() => deliveredIssuerConfig({ tokenIssuer: base() })).toThrow(
      /errtraq/,
    );
    expect(() => deliveredIssuerConfig({ issuers: [errtraqIssuer] })).toThrow(
      /tokenIssuer/,
    );
  });
  it("round-trips through the environment value into resolved settings", () => {
    const parsed = parseDeliveredIssuerConfig(JSON.stringify(delivered()));
    expect(parsed.issuer).toBe("errtraq:prod");
    expect(parsed.audience).toBe("errtraq");
    expect(parsed.settings).toMatchObject({
      publicUrl: "https://tokens.example.com",
      lifetimeSec: TOKEN_ISSUER_DEFAULT_LIFETIME_SEC,
    });
    expect(parsed.settings.clients.map((c) => c.id)).toEqual(["release-bot"]);
  });
  it("carries the key ids of a literal jwks, and not of a reference", () => {
    const withKeys = (jwks: unknown) =>
      deliveredIssuerConfig({
        issuers: [{ ...errtraqIssuer, jwks }],
        tokenIssuer: base(),
      });
    const literal = withKeys({ keys: [jwk, { ...jwk, kid: "k2" }] });
    expect(literal.apiKeyIds).toEqual(["k1", "k2"]);
    expect(
      parseDeliveredIssuerConfig(JSON.stringify(literal)).apiKeyIds,
    ).toEqual(["k1", "k2"]);
    expect(withKeys(variable("JWKS")).apiKeyIds).toBeUndefined();
    expect(withKeys({ keys: [{ ...jwk, kid: undefined }] }).apiKeyIds).toBe(
      undefined,
    );
    expect(() =>
      parseDeliveredIssuerConfig(
        JSON.stringify({ ...delivered(), apiKeyIds: [] }),
      ),
    ).toThrow(/apiKeyIds/);
  });
  it("refuses to start with a signer the API does not trust", () => {
    expect(() => assertSignerListed({ kid: "k1" }, ["k1", "k2"])).not.toThrow();
    expect(() => assertSignerListed({ kid: "k1" }, undefined)).not.toThrow();
    expect(() => assertSignerListed({ kid: "k3" }, ["k1", "k2"])).toThrow(
      /not listed in the jwks/,
    );
  });
  it("fails closed on a missing, malformed or over-reaching value", () => {
    expect(() => parseDeliveredIssuerConfig(undefined)).toThrow(
      new RegExp(ISSUER_CONFIG_ENV),
    );
    expect(() => parseDeliveredIssuerConfig("")).toThrow(/not set/);
    expect(() => parseDeliveredIssuerConfig("[]")).toThrow(/object/);
    expect(() => parseDeliveredIssuerConfig("{")).toThrow(/valid JSON/);
    expect(() =>
      parseDeliveredIssuerConfig(
        JSON.stringify({ ...delivered(), extra: true }),
      ),
    ).toThrow(/unknown setting extra/);
    expect(() =>
      parseDeliveredIssuerConfig(
        JSON.stringify({ ...delivered(), issuer: "https://idp.example.com" }),
      ),
    ).toThrow(/errtraq issuer/);
    // A token cap above what the API accepts is refused at the runtime too.
    expect(() =>
      parseDeliveredIssuerConfig(
        JSON.stringify({
          ...delivered(),
          apiMaxLifetimeSec: 3600,
          tokenIssuer: base({ maxLifetimeSec: 7200 }),
        }),
      ),
    ).toThrow(/exceeds/);
  });
  it("counts a reference as a placeholder when sizing the value", () => {
    const small = deliveredIssuerConfigBytes(delivered());
    const withReference = deliveredIssuerConfigBytes(
      deliveredIssuerConfig({
        issuers: [errtraqIssuer],
        tokenIssuer: base({ publicUrl: variable("ISSUER_URL") }),
      }),
    );
    expect(small).toBeGreaterThan(200);
    expect(small).toBeLessThan(MAX_ISSUER_CONFIG_BYTES);
    expect(withReference).toBeGreaterThan(0);
  });
});

describe("the aws-iam client method", () => {
  const aws = (
    auth: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => ({
    publicUrl: "https://tokens.example.com",
    awsIam: { stsRegions: ["eu-west-1"] },
    ...extra,
    clients: [
      {
        id: "batch",
        org: "acme",
        scopes: ["event:read"],
        auth: {
          method: "aws-iam",
          account: "111122223333",
          role: "batch",
          ...auth,
        },
      },
    ],
  });
  it("accepts a role, an exact session name, or an explicit IAM user", () => {
    expect(parseTokenIssuerSettings(aws({})).awsIam).toEqual({
      stsRegions: ["eu-west-1"],
    });
    expect(
      parseTokenIssuerSettings(aws({ sessionName: "job-1" })).clients[0]?.auth,
    ).toMatchObject({ sessionName: "job-1" });
    expect(
      parseTokenIssuerSettings(aws({ role: undefined, user: "team/ci" }))
        .clients[0]?.auth,
    ).toMatchObject({ user: "team/ci" });
  });
  it("refuses wildcards, ARNs, both or neither of role and user, and bad accounts", () => {
    for (const auth of [
      { sessionName: "job-*" },
      { role: "arn:aws:iam::111122223333:role/batch" },
      { role: "path/batch" },
      { role: "*" },
      { user: "ci" },
      { role: undefined },
      { account: "1111" },
      { account: "arn:aws:iam::111122223333:root" },
      { unknown: true },
    ])
      expect(() => parseTokenIssuerSettings(aws(auth))).toThrow();
    expect(() =>
      parseTokenIssuerSettings(
        aws({ role: undefined, user: "ci", sessionName: "xx" }),
      ),
    ).toThrow(/roles only/);
  });
  it("requires an explicit, well-formed list of STS regions, and only with an aws-iam client", () => {
    for (const awsIam of [
      undefined,
      {},
      { stsRegions: [] },
      { stsRegions: ["*"] },
      { stsRegions: ["sts.evil.example.com/"] },
      { stsRegions: ["eu-west-1/x"] },
      { stsRegions: ["eu-west-1"], extra: 1 },
    ])
      expect(() => parseTokenIssuerSettings(aws({}, { awsIam }))).toThrow();
    expect(() =>
      parseTokenIssuerSettings({
        publicUrl: "https://tokens.example.com",
        awsIam: { stsRegions: ["eu-west-1"] },
        clients: [
          {
            id: "bot",
            org: "acme",
            scopes: ["event:read"],
            auth: {
              method: "private_key_jwt",
              jwks: { keys: [{ kty: "EC", crv: "P-256", x: "a", y: "b" }] },
            },
          },
        ],
      }),
    ).toThrow(/only for stacks with an aws-iam client/);
  });
  it("keeps one client per IAM identity (a pinned session may sit beside the role-wide client)", () => {
    const client = (id: string, auth: Record<string, unknown>) => ({
      id,
      org: "acme",
      scopes: ["event:read"],
      auth: {
        method: "aws-iam",
        account: "111122223333",
        role: "batch",
        ...auth,
      },
    });
    const settings = (clients: unknown[]) => ({
      publicUrl: "https://tokens.example.com",
      awsIam: { stsRegions: ["eu-west-1"] },
      clients,
    });
    expect(() =>
      parseTokenIssuerSettings(settings([client("a", {}), client("b", {})])),
    ).toThrow(/repeats/);
    expect(() =>
      parseTokenIssuerSettings(
        settings([
          client("a", { sessionName: "s1" }),
          client("b", { sessionName: "s1" }),
        ]),
      ),
    ).toThrow(/repeats/);
    expect(
      parseTokenIssuerSettings(
        settings([client("a", {}), client("b", { sessionName: "s1" })]),
      ).clients,
    ).toHaveLength(2);
  });
});

describe("client_secret auth setting", () => {
  const withAuth = (auth: unknown) => base({ clients: [client({ auth })] });
  it("accepts a well-formed hash and nothing else in the auth object", () => {
    const hash = `sha256:${"ab".repeat(32)}`;
    const parsed = parseTokenIssuerSettings(
      withAuth({ method: "client_secret", secretHash: hash }),
    );
    expect(parsed.clients[0]?.auth).toEqual({
      method: "client_secret",
      secretHash: hash,
    });
  });
  it("refuses a plain secret without echoing it", () => {
    const secret = "k3JdQ9sT0xv7Yc2LmN8pRz4WbHf6AeUg1iOq5XtVyDs";
    let message = "";
    try {
      parseTokenIssuerSettings(
        withAuth({ method: "client_secret", secretHash: secret }),
      );
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("secretHash");
    expect(message).not.toContain(secret);
  });
  it.each([
    ["missing", { method: "client_secret" }],
    [
      "uppercase hex",
      { method: "client_secret", secretHash: `sha256:${"AB".repeat(32)}` },
    ],
    [
      "short hex",
      { method: "client_secret", secretHash: `sha256:${"ab".repeat(31)}` },
    ],
    ["bare hex", { method: "client_secret", secretHash: "ab".repeat(32) }],
    [
      "wrong scheme",
      { method: "client_secret", secretHash: `sha1:${"ab".repeat(32)}` },
    ],
    [
      "an array",
      { method: "client_secret", secretHash: [`sha256:${"ab".repeat(32)}`] },
    ],
    [
      "a plain secret field",
      {
        method: "client_secret",
        secretHash: `sha256:${"ab".repeat(32)}`,
        secret: "x",
      },
    ],
    [
      "another method's key",
      {
        method: "client_secret",
        secretHash: `sha256:${"ab".repeat(32)}`,
        jwks: { keys: [jwk] },
      },
    ],
  ])("refuses %s", (_name, auth) => {
    expect(() => parseTokenIssuerSettings(withAuth(auth))).toThrow();
  });
  it("refuses a secretHash on another method", () => {
    expect(() =>
      parseTokenIssuerSettings(
        withAuth({
          method: "private_key_jwt",
          jwks: { keys: [jwk] },
          secretHash: `sha256:${"ab".repeat(32)}`,
        }),
      ),
    ).toThrow();
  });
});
