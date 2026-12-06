import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  signJwt,
} from "@moriyoshi/errtraq-core";
import { JwksKeySource, verifyJwt } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { createRoleRuntime } from "./app.js";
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
const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

async function setup(apiKeyIds?: (kid: string) => string[]) {
  const signerKey = await generateErrtraqKeyPair();
  const clientKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const delivered = {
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
    ...(apiKeyIds ? { apiKeyIds: apiKeyIds(signer.kid) } : {}),
  };
  const config = JSON.stringify(delivered);
  const assertion = () =>
    signJwt(clientKey.privateJwk, {
      iss: "release-bot",
      sub: "release-bot",
      aud: `${ORIGIN}/token`,
      iat: NOW,
      exp: NOW + 60,
      jti: crypto.randomUUID(),
    });
  return { signer, signerKey, config, assertion };
}

describe("the Kubernetes issuer handler", () => {
  it("issues a token that the API's verifier accepts, with the signer listed in the API's keys", async () => {
    const { signer, signerKey, config, assertion } = await setup((kid) => [
      "older",
      kid,
    ]);
    const handler = createIssuerHandler({
      signer,
      config,
      now: () => NOW,
    });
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
  it("refuses to start with a signer the API's jwks does not list", async () => {
    const { signer, config } = await setup(() => ["some-other-key"]);
    expect(() => createIssuerHandler({ signer, config })).toThrow(
      /not listed in the jwks/,
    );
  });
  it("starts when the API's key ids are not known at stack time", async () => {
    const { signer, config } = await setup();
    expect(() => createIssuerHandler({ signer, config })).not.toThrow();
  });
  it("serves no internal route and fails without settings", async () => {
    const { signer, config } = await setup();
    const handler = createIssuerHandler({ signer, config });
    for (const path of ["/_errtraq/push/shared", "/api/0/organizations/"])
      expect(
        (await handler(new Request(`${ORIGIN}${path}`, { method: "POST" })))
          .status,
        path,
      ).toBe(404);
    expect(() => createIssuerHandler({ signer, config: undefined })).toThrow(
      /ERRTRAQ_ISSUER_CONFIG/,
    );
  });
});

describe("the issuer workload runtime", () => {
  it("serves the issuer alone, with no jobs and no pull loop, and is ready", async () => {
    const { signer, config } = await setup();
    const runtime = createRoleRuntime({
      roles: ["issuer"],
      http: ["issuer"],
      adapters: {},
      issuer: { signer, config },
      logger,
    });
    expect(runtime.fetch).toBeDefined();
    expect(runtime.pull).toBeUndefined();
    expect(runtime.jobs.size).toBe(0);
    expect(await runtime.ready()).toBe(true);
    await expect(runtime.runJob("retention")).rejects.toThrow(/no jobs/);
  });
  it("never shares a workload and needs its signer", async () => {
    const { signer, config } = await setup();
    expect(() =>
      createRoleRuntime({
        roles: ["issuer", "api"],
        http: ["issuer", "api"],
        adapters: {},
        issuer: { signer, config },
        logger,
      }),
    ).toThrow(/workload of its own/);
    expect(() =>
      createRoleRuntime({
        roles: ["issuer"],
        http: ["issuer"],
        adapters: {},
        logger,
      }),
    ).toThrow(/needs its signer/);
  });
  it("serves the provider chooser when both sign-in providers are configured", async () => {
    const { signer } = await setup();
    const handler = createIssuerHandler({
      signer,
      config: BOTH_PROVIDERS_CONFIG,
      now: () => NOW,
    });
    const response = await handler(new Request(CHOOSER_URL));
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain("Continue with GitHub");
    expect(page).toContain("Continue with Google");
  });
});
