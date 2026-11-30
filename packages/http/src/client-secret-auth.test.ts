import {
  CLIENT_SECRET_MIN_LENGTH,
  createJwkTokenSigner,
  generateClientSecret,
  generateErrtraqKeyPair,
  hashClientSecret,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { JWT_BEARER_ASSERTION_TYPE } from "./client-auth.js";
import { createIssuerApp } from "./issuer-app.js";

const NOW = 1_800_000_000;
const ORIGIN = "https://tokens.example.com";

async function setup() {
  const signerKey = await generateErrtraqKeyPair();
  const clientKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const generated = await generateClientSecret();
  const settings = parseTokenIssuerSettings({
    publicUrl: ORIGIN,
    clients: [
      {
        id: "legacy-script",
        org: "acme",
        scopes: ["event:read"],
        auth: { method: "client_secret", secretHash: generated.secretHash },
      },
      {
        id: "release-bot",
        org: "acme",
        scopes: ["event:read"],
        auth: { method: "private_key_jwt", jwks: clientKey.publicJwks },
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
  const post = (
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    app.request("/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        ...fields,
      }),
    });
  const basic = (id: string, secret: string) =>
    `Basic ${btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)}`;
  return { app, post, basic, logs, secret: generated.secret, settings };
}

describe("client_secret: accepted", () => {
  it("issues a token for client_secret_post", async () => {
    const t = await setup();
    const res = await t.post({
      client_id: "legacy-script",
      client_secret: t.secret,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      token_type: "Bearer",
      scope: "event:read",
    });
  });
  it("issues a token for client_secret_basic, with or without client_id in the body", async () => {
    const t = await setup();
    const header = { authorization: t.basic("legacy-script", t.secret) };
    expect((await t.post({}, header)).status).toBe(200);
    expect((await t.post({ client_id: "legacy-script" }, header)).status).toBe(
      200,
    );
  });
  it("form-decodes the Basic parts (RFC 6749 2.3.1)", async () => {
    const t = await setup();
    const odd = await generateClientSecret();
    // A secret with characters that form-encoding changes still has to round trip.
    const secret = `${odd.secret}+/= &%`;
    const settings = parseTokenIssuerSettings({
      publicUrl: ORIGIN,
      clients: [
        {
          id: "legacy-script",
          org: "acme",
          scopes: ["event:read"],
          auth: {
            method: "client_secret",
            secretHash: await hashClientSecret(secret),
          },
        },
      ],
    });
    const key = await generateErrtraqKeyPair();
    const app = createIssuerApp({
      settings,
      signer: {
        ...(await createJwkTokenSigner(key.privateJwk)),
        publicJwk: key.publicJwks.keys[0],
      },
      issuer: "errtraq:test",
      audience: "errtraq",
      now: () => NOW,
    });
    const res = await app.request("/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: t.basic("legacy-script", secret),
      },
      body: "grant_type=client_credentials",
    });
    expect(res.status).toBe(200);
  });
  it("advertises both secret methods in the metadata", async () => {
    const t = await setup();
    const meta = (await (
      await t.app.request("/.well-known/oauth-authorization-server")
    ).json()) as { token_endpoint_auth_methods_supported: string[] };
    expect(meta.token_endpoint_auth_methods_supported).toEqual(
      expect.arrayContaining([
        "private_key_jwt",
        "client_secret_basic",
        "client_secret_post",
      ]),
    );
  });
});

describe("client_secret: refused", () => {
  const generic = { error: "invalid_client" };
  it("refuses a wrong secret, an unknown client and a short secret with the same body", async () => {
    const t = await setup();
    const wrong = await t.post({
      client_id: "legacy-script",
      client_secret: `${"x".repeat(CLIENT_SECRET_MIN_LENGTH + 11)}`,
    });
    const unknown = await t.post({
      client_id: "ghost",
      client_secret: t.secret,
    });
    const short = await t.post({
      client_id: "legacy-script",
      client_secret: "short",
    });
    for (const res of [wrong, unknown, short]) expect(res.status).toBe(401);
    const bodies = await Promise.all(
      [wrong, unknown, short].map((r) => r.text()),
    );
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0] as string)).toMatchObject(generic);
  });
  it("refuses a secret of a client configured for another method", async () => {
    const t = await setup();
    const res = await t.post({
      client_id: "release-bot",
      client_secret: t.secret,
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject(generic);
  });
  it("refuses a missing secret or id", async () => {
    const t = await setup();
    expect((await t.post({ client_secret: t.secret })).status).toBe(401);
    expect(
      (await t.post({}, { authorization: `Basic ${btoa("legacy-script:")}` }))
        .status,
    ).toBe(401);
  });
  it("refuses credentials for two methods, and for both secret locations", async () => {
    const t = await setup();
    const both = await t.post(
      {
        client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
        client_assertion: "a.b.c",
      },
      { authorization: t.basic("legacy-script", t.secret) },
    );
    expect(both.status).toBe(400);
    expect(await both.json()).toMatchObject({ error: "invalid_request" });
    const twice = await t.post(
      { client_id: "legacy-script", client_secret: t.secret },
      { authorization: t.basic("legacy-script", t.secret) },
    );
    expect(twice.status).toBe(400);
    const postAndAssertion = await t.post({
      client_id: "legacy-script",
      client_secret: t.secret,
      client_assertion_type: JWT_BEARER_ASSERTION_TYPE,
      client_assertion: "a.b.c",
    });
    expect(postAndAssertion.status).toBe(400);
  });
  it("refuses malformed Basic headers with 401 and a challenge", async () => {
    const t = await setup();
    for (const authorization of [
      "Basic",
      "Basic !!!not-base64!!!",
      `Basic ${btoa("no-colon")}`,
      `Basic ${btoa("legacy-script:%E0%A4%A")}`,
      "Basic /w==", // invalid UTF-8
    ]) {
      const res = await t.post({}, { authorization });
      expect(res.status, authorization).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Basic realm="token"');
      expect(await res.json()).toMatchObject(generic);
    }
  });
  it("refuses a client_id in the body that differs from the Basic id", async () => {
    const t = await setup();
    const res = await t.post(
      { client_id: "release-bot" },
      { authorization: t.basic("legacy-script", t.secret) },
    );
    expect(res.status).toBe(401);
  });
  it("never logs the secret or the Basic header", async () => {
    const t = await setup();
    await t.post({
      client_id: "legacy-script",
      client_secret: "wrong".repeat(10),
    });
    await t.post(
      {},
      { authorization: t.basic("legacy-script", "wrong".repeat(10)) },
    );
    await t.post({ client_id: "legacy-script", client_secret: t.secret });
    await t.post({}, { authorization: t.basic("legacy-script", t.secret) });
    const text = JSON.stringify(t.logs);
    expect(t.logs.length).toBeGreaterThan(0);
    expect(text).not.toContain(t.secret);
    expect(text).not.toContain("wrongwrong");
    expect(text).not.toMatch(/basic /i);
    expect(t.logs.some((l) => l.message === "Token issued")).toBe(true);
    expect(text).toContain("client_secret");
  });
});
