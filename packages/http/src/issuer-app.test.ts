import {
  createJwkTokenSigner,
  type ErrtraqPrivateJwk,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
  publicJwksOf,
  signJwt,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { JWT_BEARER_ASSERTION_TYPE } from "./client-auth.js";
import { createIssuerApp } from "./issuer-app.js";
import { JwksKeySource, verifyJwt } from "./jwt.js";

const NOW = 1_800_000_000;
const ORIGIN = "https://tokens.example.com";
const ENDPOINT = `${ORIGIN}/token`;

const b64 = (value: unknown) =>
  btoa(JSON.stringify(value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

async function setup(
  clientExtra: Record<string, unknown> = {},
  policy: Record<string, unknown> = {},
) {
  const clientKey = await generateErrtraqKeyPair();
  const otherKey = await generateErrtraqKeyPair();
  const signerKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const settings = parseTokenIssuerSettings({
    publicUrl: ORIGIN,
    ...policy,
    clients: [
      {
        id: "release-bot",
        org: "acme",
        scopes: ["event:read", "event:write"],
        auth: { method: "private_key_jwt", jwks: clientKey.publicJwks },
        ...clientExtra,
      },
    ],
  });
  const logs: { level: string; message: string; fields?: unknown }[] = [];
  const log =
    (level: string) => (message: string, fields?: Record<string, unknown>) =>
      logs.push({ level, message, fields });
  const app = createIssuerApp({
    settings,
    signer,
    issuer: "errtraq:test",
    audience: "errtraq",
    now: () => NOW,
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  });
  const assertion = (
    overrides: Record<string, unknown> = {},
    key: ErrtraqPrivateJwk = clientKey.privateJwk,
  ) =>
    signJwt(key, {
      iss: "release-bot",
      sub: "release-bot",
      aud: ENDPOINT,
      iat: NOW,
      exp: NOW + 60,
      jti: crypto.randomUUID(),
      ...overrides,
    });
  const post = (
    fields: Record<string, string | undefined>,
    init: { type?: string; origin?: string } = {},
  ) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(fields))
      if (v !== undefined) body.set(k, v);
    return app.request("/token", {
      method: "POST",
      headers: {
        "content-type": init.type ?? "application/x-www-form-urlencoded",
        ...(init.origin ? { origin: init.origin } : {}),
      },
      body,
    });
  };
  const fetchToken = async (
    overrides: Record<string, unknown> = {},
    scope?: string,
    key?: ErrtraqPrivateJwk,
  ) =>
    post({
      grant_type: "client_credentials",
      client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
      client_assertion: await assertion(overrides, key),
      scope,
    });
  return {
    app,
    settings,
    signer,
    clientKey,
    otherKey,
    logs,
    assertion,
    post,
    fetchToken,
  };
}

describe("token endpoint: issuing", () => {
  it("issues a 12 hour errtraq JWT the API's verifier accepts, with no-store and no CORS", async () => {
    const t = await setup();
    const res = await t.fetchToken();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      token_type: "Bearer",
      expires_in: 43200,
      scope: "event:read event:write",
    });
    const verified = await verifyJwt(
      body.access_token as string,
      new JwksKeySource({ jwks: publicJwksOf(await keyOf(t.signer)) }),
      {
        algorithms: ["ES256"],
        issuer: "errtraq:test",
        audience: "errtraq",
        now: () => NOW,
        maxLifetimeSec: 86400,
      },
    );
    expect(verified.claims).toMatchObject({
      iss: "errtraq:test",
      aud: "errtraq",
      sub: "client:release-bot",
      org: "acme",
      scope: "event:read event:write",
      iat: NOW,
      exp: NOW + 43200,
    });
    expect(verified.header.kid).toBe(t.signer.kid);
  });
  it("answers a browser preflight or cross-origin call without CORS headers", async () => {
    const t = await setup();
    const res = await t.post({}, { origin: "https://spa.example.com" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const options = await t.app.request("/token", {
      method: "OPTIONS",
      headers: { origin: "https://spa.example.com" },
    });
    expect(options.headers.get("access-control-allow-origin")).toBeNull();
  });
  it("intersects the requested scope with the ceiling and refuses anything outside it", async () => {
    const t = await setup();
    const narrow = await t.fetchToken({}, "event:write");
    expect(await narrow.json()).toMatchObject({ scope: "event:write" });
    for (const scope of [
      "event:write erasure:write",
      "alerts:read",
      "event:read event:admin",
      " ",
    ]) {
      const res = await t.fetchToken({}, scope);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_scope" });
    }
  });
  it("names erasure and alerts scopes only for a client that lists them", async () => {
    const t = await setup({
      scopes: ["event:write", "erasure:read", "erasure:write"],
    });
    const res = await t.fetchToken();
    expect(await res.json()).toMatchObject({
      scope: "event:write erasure:read erasure:write",
    });
  });
  it("honours per-client lifetimes under the configured cap", async () => {
    const short = await setup({ lifetimeSec: 900 });
    expect(await (await short.fetchToken()).json()).toMatchObject({
      expires_in: 900,
    });
    const clamped = await setup(
      { maxLifetimeSec: 3600 },
      { lifetimeSec: 7200, maxLifetimeSec: 7200 },
    );
    expect(await (await clamped.fetchToken()).json()).toMatchObject({
      expires_in: 3600,
    });
  });
  it("accepts a rotated key set by kid", async () => {
    const t = await setup();
    const second = await generateErrtraqKeyPair();
    const keys = [t.clientKey.publicJwks.keys[0], second.publicJwks.keys[0]];
    const settings = parseTokenIssuerSettings({
      publicUrl: ORIGIN,
      clients: [
        {
          id: "release-bot",
          org: "acme",
          scopes: ["event:read"],
          auth: { method: "private_key_jwt", jwks: { keys } },
        },
      ],
    });
    const app = createIssuerApp({
      settings,
      signer: t.signer,
      issuer: "errtraq:test",
      audience: "errtraq",
      now: () => NOW,
    });
    for (const key of [t.clientKey.privateJwk, second.privateJwk]) {
      const res = await app.request("/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
          client_assertion: await t.assertion({}, key),
        }),
      });
      expect(res.status).toBe(200);
    }
  });
  it("audits each issuance without the assertion or the token", async () => {
    const t = await setup();
    const assertion = await t.assertion();
    const res = await t.post({
      grant_type: "client_credentials",
      client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
      client_assertion: assertion,
    });
    const { access_token: token } = (await res.json()) as {
      access_token: string;
    };
    const issued = t.logs.filter((entry) => entry.message === "Token issued");
    expect(issued).toHaveLength(1);
    expect(issued[0]?.fields).toMatchObject({
      client: "release-bot",
      method: "private_key_jwt",
      org: "acme",
      scope: "event:read event:write",
      lifetimeSec: 43200,
    });
    const text = JSON.stringify(t.logs);
    expect(text).not.toContain(token);
    expect(text).not.toContain(assertion);
    expect(text).not.toContain(token.split(".")[2] as string);
  });
});

describe("token endpoint: refusing client authentication (design section 9)", () => {
  it("refuses a wrong audience, expiry, lifetime, future iat, key, and missing claims", async () => {
    const t = await setup();
    const cases: [string, Record<string, unknown>, ErrtraqPrivateJwk?][] = [
      ["audience: another path", { aud: `${ORIGIN}/other` }],
      ["audience: another origin", { aud: "https://evil.example.com/token" }],
      ["audience: the API's token", { aud: "errtraq" }],
      ["expired", { iat: NOW - 200, exp: NOW - 100 }],
      ["over-long", { exp: NOW + 61 }],
      ["very long", { exp: NOW + 3600 }],
      ["future iat", { iat: NOW + 120, exp: NOW + 180 }],
      ["wrong key", {}, t.otherKey.privateJwk],
      ["missing jti", { jti: undefined }],
      ["empty jti", { jti: "" }],
      ["missing iat", { iat: undefined }],
      ["missing exp", { exp: undefined }],
      ["sub differs", { sub: "someone-else" }],
      ["iss differs", { iss: "someone-else", sub: "release-bot" }],
      ["unknown client", { iss: "ghost", sub: "ghost" }],
      ["errtraq prefix", { iss: "errtraq:test", sub: "errtraq:test" }],
    ];
    for (const [label, overrides, key] of cases) {
      const res = await t.fetchToken(overrides, undefined, key);
      expect(res.status, label).toBe(401);
      expect(await res.json(), label).toMatchObject({
        error: "invalid_client",
      });
    }
  });
  it("accepts an assertion within the small clock skew, refuses one just beyond it", async () => {
    const t = await setup();
    expect((await t.fetchToken({ iat: NOW + 20, exp: NOW + 80 })).status).toBe(
      200,
    );
    expect((await t.fetchToken({ iat: NOW + 31, exp: NOW + 91 })).status).toBe(
      401,
    );
    expect((await t.fetchToken({ iat: NOW - 89, exp: NOW - 29 })).status).toBe(
      200,
    );
    expect((await t.fetchToken({ iat: NOW - 90, exp: NOW - 30 })).status).toBe(
      401,
    );
  });
  it("refuses none and symmetric algorithms and a tampered assertion", async () => {
    const t = await setup();
    const claims = {
      iss: "release-bot",
      sub: "release-bot",
      aud: ENDPOINT,
      iat: NOW,
      exp: NOW + 60,
      jti: "x",
    };
    const unsigned = `${b64({ alg: "none" })}.${b64(claims)}.`;
    const hs = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.${b64("sig")}`;
    const es384 = `${b64({ alg: "ES384" })}.${b64(claims)}.${b64("sig")}`;
    const valid = await t.assertion();
    const [h, p, s] = valid.split(".") as [string, string, string];
    const tampered = `${h}.${b64({ ...claims, aud: ENDPOINT, exp: NOW + 59 })}.${s}`;
    for (const assertion of [
      unsigned,
      hs,
      es384,
      tampered,
      "not-a-jwt",
      `${p}.${h}.${s}`,
    ]) {
      const res = await t.post({
        grant_type: "client_credentials",
        client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
        client_assertion: assertion,
      });
      expect(res.status, assertion.slice(0, 12)).toBe(401);
    }
  });
  it("refuses a request with no client authentication, and a client_id that is not the assertion's", async () => {
    const t = await setup();
    const none = await t.post({ grant_type: "client_credentials" });
    expect(none.status).toBe(401);
    expect(await none.json()).toMatchObject({ error: "invalid_client" });
    const secret = await t.post({
      grant_type: "client_credentials",
      client_id: "release-bot",
      client_secret: "guess",
    });
    expect(secret.status).toBe(401);
    const mismatch = await t.post({
      grant_type: "client_credentials",
      client_id: "another",
      client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
      client_assertion: await t.assertion(),
    });
    expect(mismatch.status).toBe(401);
  });
  it("gives the same body for an unknown client and a bad proof", async () => {
    const t = await setup();
    const unknown = await t.fetchToken({ iss: "ghost", sub: "ghost" });
    const wrongKey = await t.fetchToken({}, undefined, t.otherKey.privateJwk);
    expect(await unknown.text()).toBe(await wrongKey.text());
  });
  it("does not log the rejected assertion", async () => {
    const t = await setup();
    const assertion = await t.assertion({ aud: "https://evil.example.com" });
    await t.post({
      grant_type: "client_credentials",
      client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
      client_assertion: assertion,
    });
    expect(t.logs.some((l) => l.level === "warn")).toBe(true);
    expect(JSON.stringify(t.logs)).not.toContain(assertion);
  });
});

describe("token endpoint: malformed requests", () => {
  it("answers RFC 6749 errors for a bad content type, grant, assertion type and repeated parameters", async () => {
    const t = await setup();
    const json = await t.app.request("/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials" }),
    });
    expect(json.status).toBe(400);
    expect(await json.json()).toMatchObject({ error: "invalid_request" });

    const grant = await t.post({ grant_type: "password" });
    expect(grant.status).toBe(400);
    expect(await grant.json()).toMatchObject({
      error: "unsupported_grant_type",
    });
    const exchange = await t.post({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    });
    expect(await exchange.json()).toMatchObject({
      error: "unsupported_grant_type",
    });
    const missing = await t.post({});
    expect(await missing.json()).toMatchObject({ error: "invalid_request" });

    const type = await t.post({
      grant_type: "client_credentials",
      client_assertion_type: "urn:other",
      client_assertion: await t.assertion(),
    });
    expect(type.status).toBe(400);
    expect(await type.json()).toMatchObject({ error: "invalid_request" });
    const noAssertion = await t.post({
      grant_type: "client_credentials",
      client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
    });
    expect(noAssertion.status).toBe(400);

    const assertion = await t.assertion();
    const repeated = await t.app.request("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&client_assertion_type=${encodeURIComponent(JWT_BEARER_ASSERTION_TYPE)}&client_assertion=${assertion}&scope=event:read&scope=event:write`,
    });
    expect(repeated.status).toBe(400);
    expect(await repeated.json()).toMatchObject({ error: "invalid_request" });
  });
  it("caps the body and only serves POST on /token", async () => {
    const t = await setup();
    const large = await t.app.request("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&junk=${"a".repeat(9000)}`,
    });
    expect(large.status).toBe(400);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await t.app.request("/token", { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });
});

describe("discovery", () => {
  it("serves the signer's public key and RFC 8414 metadata", async () => {
    const t = await setup();
    const jwks = await t.app.request("/.well-known/jwks.json");
    expect(await jwks.json()).toEqual({ keys: [t.signer.publicJwk] });
    const meta = await t.app.request("/.well-known/oauth-authorization-server");
    expect(await meta.json()).toEqual({
      issuer: ORIGIN,
      token_endpoint: ENDPOINT,
      jwks_uri: `${ORIGIN}/.well-known/jwks.json`,
      grant_types_supported: ["client_credentials"],
      token_endpoint_auth_methods_supported: ["private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: ["ES256"],
    });
  });
});

/** The private half is not available from a signer; tests verify with its public JWK. */
async function keyOf(signer: PublicKeyTokenSigner): Promise<ErrtraqPrivateJwk> {
  return { ...signer.publicJwk, d: "unused" };
}
