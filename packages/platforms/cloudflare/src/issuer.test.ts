import {
  createJwkTokenSigner,
  type DeployedPlan,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  signJwt,
} from "@moriyoshi/errtraq-core";
import { JwksKeySource, verifyJwt } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { defineWorker } from "./worker.js";

const NOW = Math.floor(Date.now() / 1000);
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
  const env = {
    ERRTRAQ_ISSUER_CONFIG: JSON.stringify({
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
    }),
    ERRTRAQ_SIGNER_JWK: "delivered-to-the-signer-adapter-only",
  };
  // The issuer Worker's plan has the signer and nothing else.
  const plan: DeployedPlan = {
    variables: undefined,
    selections: [
      {
        path: "signer",
        id: "signer-secret",
        kind: "signer",
        runtimeModule: "fake-signer",
        config: { secretDelivery: "value" },
        dependsOn: {},
        bindings: [{ name: "ERRTRAQ_SIGNER_JWK", kind: "secret" }],
      },
    ],
    topics: {},
    queueConsumers: [],
  };
  const seen: Record<string, unknown>[] = [];
  const worker = defineWorker({
    plan,
    modules: {
      "fake-signer": {
        create: async (context: { bindings: Record<string, unknown> }) => {
          seen.push(context.bindings);
          return signer;
        },
      },
    },
    kinds: { signer: "signer" },
    roles: ["issuer"],
    http: ["issuer"],
  });
  const assertion = () =>
    signJwt(clientKey.privateJwk, {
      iss: "release-bot",
      sub: "release-bot",
      aud: `${ORIGIN}/token`,
      iat: NOW,
      exp: NOW + 60,
      jti: crypto.randomUUID(),
    });
  return { worker, env, signerKey, assertion, seen };
}

describe("the Cloudflare issuer Worker", () => {
  it("builds only the signer from its secret binding and issues tokens", async () => {
    const { worker, env, signerKey, assertion, seen } = await setup();
    const response = await worker.fetch(
      new Request(`${ORIGIN}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_assertion_type: ASSERTION_TYPE,
          client_assertion: await assertion(),
        }),
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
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
    // The adapter got its one secret binding, nothing else of the environment.
    expect(seen).toEqual([
      { ERRTRAQ_SIGNER_JWK: "delivered-to-the-signer-adapter-only" },
    ]);
  });
  it("has no queue consumer and no schedule", async () => {
    const { worker, env } = await setup();
    await expect(
      worker.queue({ messages: [], queue: "q" } as never, env),
    ).rejects.toThrow(/no queue consumer/);
    await expect(
      worker.scheduled({ cron: "* * * * *", scheduledTime: 0 } as never, env),
    ).resolves.toBeUndefined();
  });
  it("answers 503 and no detail when the settings are missing", async () => {
    const { worker, env } = await setup();
    const { ERRTRAQ_ISSUER_CONFIG: _dropped, ...without } = env;
    const response = await worker.fetch(
      new Request(`${ORIGIN}/health`),
      without,
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
  });
  it("serves the provider chooser when both sign-in providers are configured", async () => {
    const { worker, env } = await setup();
    const response = await worker.fetch(new Request(CHOOSER_URL), {
      ...env,
      ERRTRAQ_ISSUER_CONFIG: BOTH_PROVIDERS_CONFIG,
    });
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain("Continue with GitHub");
    expect(page).toContain("Continue with Google");
  });
});
