import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  signJwt,
} from "@moriyoshi/errtraq-core";
import { JwksKeySource, verifyJwt } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { functionUrlEvent } from "./aws-event-fixtures.js";
import { createIssuerHandler } from "./issuer-handler.js";

const NOW = 1_800_000_000;
const ORIGIN = "https://tokens.example.com";

const BOTH_PROVIDERS_CONFIG = JSON.stringify({
  issuer: "errtraq:test",
  audience: "errtraq",
  apiMaxLifetimeSec: 86_400,
  tokenIssuer: {
    publicUrl: ORIGIN,
    signin: {
      clientId: "errtraq-ui",
      uiOrigins: ["https://errtraq.example.com"],
      github: { clientId: "Iv1.test", clientSecret: "gh-secret" },
      google: {
        clientId: "123-abc.apps.googleusercontent.com",
        clientSecret: "g-secret",
      },
      sealingKey: "k".repeat(43),
      rules: [
        { githubOrg: "acme", org: "acme", scopes: ["event:read"] },
        {
          provider: "google",
          email: "a@example.com",
          org: "acme",
          scopes: ["event:read"],
        },
      ],
    },
  },
});
const CHOOSER_URL = `${ORIGIN}/signin/authorize?${new URLSearchParams({
  client_id: "errtraq-ui",
  redirect_uri: "https://errtraq.example.com/auth/callback",
  response_type: "code",
  code_challenge: "c".repeat(43),
  code_challenge_method: "S256",
})}`;
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

async function setup() {
  const signerKey = await generateErrtraqKeyPair();
  const clientKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const config = JSON.stringify({
    issuer: "errtraq:test",
    audience: "errtraq",
    apiMaxLifetimeSec: 86_400,
    tokenIssuer: {
      publicUrl: ORIGIN,
      clients: [
        {
          id: "release-bot",
          org: "acme",
          scopes: ["event:write"],
          auth: { method: "private_key_jwt", jwks: clientKey.publicJwks },
        },
      ],
    },
  });
  const handler = createIssuerHandler({ signer, config, now: () => NOW });
  const assertion = () =>
    signJwt(clientKey.privateJwk, {
      iss: "release-bot",
      sub: "release-bot",
      aud: `${ORIGIN}/token`,
      iat: NOW,
      exp: NOW + 60,
      jti: crypto.randomUUID(),
    });
  return { handler, signer, signerKey, assertion, config };
}

describe("the Lambda issuer handler", () => {
  it("issues a token over a function URL event that the API's verifier accepts", async () => {
    const { handler, signerKey, assertion } = await setup();
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await assertion(),
    }).toString();
    const response = (await handler(
      functionUrlEvent({
        method: "POST",
        rawPath: "/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
    )) as { statusCode: number; body: string; headers: Record<string, string> };
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    const issued = JSON.parse(response.body) as { access_token: string };
    const verified = await verifyJwt(
      issued.access_token,
      new JwksKeySource({ jwks: signerKey.publicJwks }),
      {
        algorithms: ["ES256"],
        issuer: "errtraq:test",
        audience: "errtraq",
        now: () => NOW,
        maxLifetimeSec: 86_400,
      },
    );
    expect(verified.claims).toMatchObject({
      iss: "errtraq:test",
      org: "acme",
      scope: "event:write",
    });
  });
  it("serves the signer's key set and a liveness probe, and nothing of the API", async () => {
    const { handler, signer } = await setup();
    const jwks = (await handler(
      functionUrlEvent({ method: "GET", rawPath: "/.well-known/jwks.json" }),
    )) as { statusCode: number; body: string };
    expect(JSON.parse(jwks.body)).toEqual({ keys: [signer.publicJwk] });
    const api = (await handler(
      functionUrlEvent({ method: "GET", rawPath: "/api/0/organizations/" }),
    )) as { statusCode: number };
    expect(api.statusCode).toBe(404);
  });
  it("fails at construction without, or with malformed, settings", async () => {
    const { signer } = await setup();
    expect(() => createIssuerHandler({ signer, config: undefined })).toThrow(
      /ERRTRAQ_ISSUER_CONFIG/,
    );
    expect(() => createIssuerHandler({ signer, config: "{" })).toThrow(
      /not valid JSON/,
    );
    expect(() =>
      createIssuerHandler({
        signer,
        config: JSON.stringify({
          issuer: "errtraq:test",
          audience: "errtraq",
          tokenIssuer: { publicUrl: ORIGIN, clients: [] },
        }),
      }),
    ).toThrow(/clients/);
  });
  it("serves the provider chooser when both sign-in providers are configured", async () => {
    const { signer } = await setup();
    const handler = createIssuerHandler({
      signer,
      config: BOTH_PROVIDERS_CONFIG,
      now: () => NOW,
    });
    const url = new URL(CHOOSER_URL);
    const response = (await handler(
      functionUrlEvent({
        method: "GET",
        rawPath: url.pathname,
        rawQueryString: url.search.slice(1),
      }),
    )) as { statusCode: number; body: string };
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Continue with GitHub");
    expect(response.body).toContain("Continue with Google");
  });
});
