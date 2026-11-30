import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  signJwt,
} from "@moriyoshi/errtraq-core";
import { JwksKeySource, verifyJwt } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { createIssuerHandler } from "./issuer-handler.js";

const NOW = 1_800_000_000;
const ORIGIN = "https://tokens-abc123-ew.a.run.app";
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
  return { handler, signer, signerKey, assertion };
}

describe("the Cloud Run issuer handler", () => {
  it("issues a token that the API's verifier accepts", async () => {
    const { handler, signerKey, assertion } = await setup();
    const response = await handler(
      new Request(`${ORIGIN}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_assertion_type: ASSERTION_TYPE,
          client_assertion: await assertion(),
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    const issued = (await response.json()) as { access_token: string };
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
      org: "acme",
      scope: "event:write",
    });
  });
  it("serves no internal route: no push, cron or bootstrap", async () => {
    const { handler } = await setup();
    for (const path of [
      "/_errtraq/push/shared",
      "/_errtraq/cron/retention",
      "/_errtraq/bootstrap",
      "/api/0/organizations/",
    ]) {
      const response = await handler(
        new Request(`${ORIGIN}${path}`, { method: "POST" }),
      );
      expect(response.status, path).toBe(404);
    }
  });
  it("fails at construction when the API's literal key set does not list the signer", async () => {
    const { signer } = await setup();
    const config = (apiKeyIds: string[]) =>
      JSON.stringify({
        issuer: "errtraq:test",
        audience: "errtraq",
        apiMaxLifetimeSec: 86_400,
        apiKeyIds,
        tokenIssuer: {
          publicUrl: ORIGIN,
          clients: [
            {
              id: "release-bot",
              org: "acme",
              scopes: ["event:write"],
              auth: {
                method: "private_key_jwt",
                jwks: { keys: [signer.publicJwk] },
              },
            },
          ],
        },
      });
    expect(() =>
      createIssuerHandler({ signer, config: config(["another"]) }),
    ).toThrow(/not listed in the jwks/);
    expect(() =>
      createIssuerHandler({ signer, config: config([signer.kid]) }),
    ).not.toThrow();
  });
  it("fails at construction without settings", async () => {
    const { signer } = await setup();
    expect(() => createIssuerHandler({ signer, config: undefined })).toThrow(
      /ERRTRAQ_ISSUER_CONFIG/,
    );
  });
});
