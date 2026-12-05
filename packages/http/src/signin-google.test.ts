import {
  base64Url,
  createJwkTokenSigner,
  generateClientSecret,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { createIssuerApp } from "./issuer-app.js";
import { JwksKeySource, verifyJwt } from "./jwt.js";

const NOW = 1_800_000_000;
const ORIGIN = "https://tokens.example.com";
const UI = "https://errtraq.example.com";
const REDIRECT = `${UI}/auth/callback`;
const VERIFIER = "v".repeat(43);
const GOOGLE = "https://accounts.google.com";
const CLIENT = "123-abc.apps.googleusercontent.com";

const b64 = (bytes: Uint8Array | string) =>
  base64Url(
    typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
  );
async function s256(value: string) {
  return b64(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  );
}

/** Google's discovery, keys and token endpoint; the ID token's claims are the test's to choose. */
async function fakeGoogle(
  claims: (nonce: string) => Record<string, unknown>,
  options: { otherKey?: boolean } = {},
) {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const forger = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "g1",
    alg: "RS256",
    use: "sig",
  };
  const sign = async (payload: Record<string, unknown>) => {
    const input = `${b64(JSON.stringify({ alg: "RS256", kid: "g1", typ: "JWT" }))}.${b64(JSON.stringify(payload))}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      (options.otherKey ? forger : pair).privateKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${b64(new Uint8Array(signature))}`;
  };
  const exchanges: URLSearchParams[] = [];
  let nonce = "";
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url === `${GOOGLE}/.well-known/openid-configuration`)
      return json({
        issuer: GOOGLE,
        authorization_endpoint: `${GOOGLE}/o/oauth2/v2/auth`,
        token_endpoint: "https://oauth2.googleapis.com/token",
        jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
      });
    if (url === "https://www.googleapis.com/oauth2/v3/certs")
      return json({ keys: [jwk] });
    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(init?.body as string);
      exchanges.push(form);
      if (
        form.get("code") !== "g-code" ||
        form.get("client_secret") !== "g-secret"
      )
        return json({ error: "invalid_grant" }, 400);
      return json({
        access_token: "g-access",
        id_token: await sign(claims(nonce)),
        token_type: "Bearer",
      });
    }
    return json({}, 404);
  }) as typeof fetch;
  return {
    fetcher,
    exchanges,
    /** The nonce the issuer sent with the authorization request. */
    setNonce: (value: string) => {
      nonce = value;
    },
  };
}

const claimsOf =
  (extra: Record<string, unknown> = {}) =>
  (nonce: string) => ({
    iss: GOOGLE,
    aud: CLIENT,
    sub: "110169484474386276334",
    email: "ann@example.com",
    email_verified: true,
    hd: "example.com",
    name: "Ann Example",
    nonce,
    iat: NOW,
    exp: NOW + 3600,
    ...extra,
  });

async function setup(
  claims = claimsOf(),
  options: { otherKey?: boolean; rules?: unknown[] } = {},
) {
  const signerKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const google = await fakeGoogle(claims, options);
  const logs: { level: string; message: string; fields?: unknown }[] = [];
  const log =
    (level: string) => (message: string, fields?: Record<string, unknown>) =>
      logs.push({ level, message, fields });
  const app = createIssuerApp({
    settings: parseTokenIssuerSettings({
      publicUrl: ORIGIN,
      signin: {
        clientId: "errtraq-ui",
        uiOrigins: [UI],
        google: { clientId: CLIENT, clientSecret: "g-secret" },
        sealingKey: (await generateClientSecret()).secret,
        rules: options.rules ?? [
          { domain: "example.com", org: "acme", scopes: ["event:read"] },
        ],
      },
    }),
    signer,
    issuer: "errtraq:test",
    audience: "errtraq",
    fetch: google.fetcher,
    now: () => NOW,
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  });
  const request = (path: string, init?: RequestInit) =>
    app.request(`${ORIGIN}${path}`, init);
  /** UI, issuer, Google (approves), issuer: the redirect back to the UI. */
  const signIn = async () => {
    const query = new URLSearchParams({
      client_id: "errtraq-ui",
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: await s256(VERIFIER),
      code_challenge_method: "S256",
      state: "ui-state",
      nonce: "ui-nonce",
    });
    const started = await request(`/signin/authorize?${query}`);
    const location = new URL(started.headers.get("location") ?? "about:blank");
    google.setNonce(location.searchParams.get("nonce") ?? "");
    const cookie = /^([^;]+)/.exec(
      started.headers.get("set-cookie") ?? "",
    )?.[1];
    const done = await request(
      `/signin/callback?${new URLSearchParams({ code: "g-code", state: location.searchParams.get("state") ?? "" })}`,
      { headers: cookie ? { cookie } : {} },
    );
    return { location, back: new URL(done.headers.get("location") ?? "") };
  };
  const exchange = (code: string) =>
    request("/signin/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: "errtraq-ui",
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
      }).toString(),
    });
  return { signer, google, logs, signIn, exchange };
}

describe("Google sign-in", () => {
  it("signs a Workspace user in: Google's endpoints from discovery, an Errtraq token from its ID token", async () => {
    const t = await setup();
    const { location, back } = await t.signIn();
    expect(location.origin + location.pathname).toBe(
      `${GOOGLE}/o/oauth2/v2/auth`,
    );
    const param = (name: string) => location.searchParams.get(name);
    expect({
      client_id: param("client_id"),
      redirect_uri: param("redirect_uri"),
      response_type: param("response_type"),
      scope: param("scope"),
      code_challenge_method: param("code_challenge_method"),
    }).toEqual({
      client_id: CLIENT,
      redirect_uri: `${ORIGIN}/signin/callback`,
      response_type: "code",
      scope: "openid email profile",
      code_challenge_method: "S256",
    });
    // The issuer's own nonce, not the UI's.
    expect(location.searchParams.get("nonce")).not.toBe("ui-nonce");
    expect(t.google.exchanges[0]?.get("code_verifier")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(back.searchParams.get("state")).toBe("ui-state");
    const response = await t.exchange(back.searchParams.get("code") ?? "");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, string>;
    const keys = new JwksKeySource({ jwks: { keys: [t.signer.publicJwk] } });
    const access = await verifyJwt(body.access_token ?? "", keys, {
      algorithms: ["ES256"],
      issuer: "errtraq:test",
      audience: "errtraq",
      now: () => NOW,
      maxLifetimeSec: 86400,
    });
    expect(access.claims).toMatchObject({
      sub: "google:110169484474386276334",
      org: "acme",
      scope: "event:read",
      name: "Ann Example",
      email: "ann@example.com",
      email_verified: true,
    });
    expect(access.claims.preferred_username).toBeUndefined();
    const id = await verifyJwt(body.id_token ?? "", keys, {
      algorithms: ["ES256"],
      issuer: `${ORIGIN}/signin`,
      audience: "errtraq-ui",
      now: () => NOW,
      maxLifetimeSec: 86400,
    });
    expect(id.claims.nonce).toBe("ui-nonce");
    expect(JSON.stringify(t.logs)).not.toContain("g-access");
  });

  it("accepts Google's scheme-less issuer", async () => {
    const t = await setup(claimsOf({ iss: "accounts.google.com" }));
    expect((await t.signIn()).back.searchParams.get("code")).toBeTruthy();
  });

  it("refuses an ID token Google did not sign, or for another client, issuer or nonce", async () => {
    for (const [claims, options] of [
      [claimsOf(), { otherKey: true }],
      [claimsOf({ aud: "someone-else" }), {}],
      [claimsOf({ iss: "https://evil.example.com" }), {}],
      [() => claimsOf()("replayed-nonce"), {}],
      [claimsOf({ exp: NOW - 120 }), {}],
    ] as const) {
      const t = await setup(claims, options);
      const { back } = await t.signIn();
      expect(back.searchParams.get("error")).toBe("temporarily_unavailable");
      expect(back.searchParams.get("code")).toBeNull();
    }
  });

  it("refuses a personal account at the domain: no hd, no access", async () => {
    const t = await setup(claimsOf({ hd: undefined }));
    const { back } = await t.signIn();
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(
      t.logs.find((l) => l.message === "Sign-in refused")?.fields,
    ).toMatchObject({ reason: "no_rule", sub: "google:110169484474386276334" });
  });

  it("matches an email rule only on a verified address", async () => {
    const rules = [
      { email: "ann@example.com", org: "acme", scopes: ["event:read"] },
    ];
    const verified = await setup(claimsOf({ hd: undefined }), { rules });
    expect(
      (await verified.signIn()).back.searchParams.get("code"),
    ).toBeTruthy();
    const unverified = await setup(
      claimsOf({ hd: undefined, email_verified: false }),
      { rules },
    );
    expect((await unverified.signIn()).back.searchParams.get("error")).toBe(
      "access_denied",
    );
  });
});
