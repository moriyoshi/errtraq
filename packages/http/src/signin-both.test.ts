import {
  base64Url,
  createJwkTokenSigner,
  generateClientSecret,
  generateErrtraqKeyPair,
  importSealingKey,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
  seal,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { createIssuerApp } from "./issuer-app.js";
import { JwksKeySource, verifyJwt } from "./jwt.js";
import { SIGNIN_COOKIE } from "./signin-app.js";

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

/** GitHub and Google in one fetch: which one the issuer called is in `hosts`. */
async function fakeProviders() {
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
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "g1",
    alg: "RS256",
    use: "sig",
  };
  const hosts: string[] = [];
  let googleNonce = "";
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    hosts.push(url.host);
    if (url.host.endsWith("github.com")) {
      if (url.pathname === "/login/oauth/access_token")
        return json({ access_token: "gh-token", token_type: "bearer" });
      if (url.pathname === "/user")
        return json({ id: 42, login: "octocat", name: "The Octocat" });
      if (url.pathname === "/user/emails") return json([]);
      if (url.pathname === "/user/memberships/orgs/acme")
        return json({ state: "active" });
      return json({}, 404);
    }
    if (url.href === `${GOOGLE}/.well-known/openid-configuration`)
      return json({
        issuer: GOOGLE,
        authorization_endpoint: `${GOOGLE}/o/oauth2/v2/auth`,
        token_endpoint: "https://oauth2.googleapis.com/token",
        jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
      });
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs")
      return json({ keys: [jwk] });
    if (url.href === "https://oauth2.googleapis.com/token") {
      void init;
      const input = `${b64(JSON.stringify({ alg: "RS256", kid: "g1", typ: "JWT" }))}.${b64(
        JSON.stringify({
          iss: GOOGLE,
          aud: CLIENT,
          sub: "1100",
          email: "ann@example.com",
          email_verified: true,
          hd: "example.com",
          name: "Ann Example",
          nonce: googleNonce,
          iat: NOW,
          exp: NOW + 3600,
        }),
      )}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        new TextEncoder().encode(input),
      );
      return json({
        access_token: "g-access",
        id_token: `${input}.${b64(new Uint8Array(signature))}`,
        token_type: "Bearer",
      });
    }
    return json({}, 404);
  }) as typeof fetch;
  return {
    fetcher,
    hosts,
    setNonce: (value: string) => {
      googleNonce = value;
    },
  };
}

async function setup(
  options: { github?: boolean; google?: boolean; rules?: unknown[] } = {},
) {
  const signerKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const sealingKey = (await generateClientSecret()).secret;
  const providers = await fakeProviders();
  const app = createIssuerApp({
    settings: parseTokenIssuerSettings({
      publicUrl: ORIGIN,
      signin: {
        clientId: "errtraq-ui",
        uiOrigins: [UI],
        ...(options.github === false
          ? {}
          : { github: { clientId: "Iv1.test", clientSecret: "gh-secret" } }),
        ...(options.google === false
          ? {}
          : { google: { clientId: CLIENT, clientSecret: "g-secret" } }),
        sealingKey,
        rules: options.rules ?? [
          { githubOrg: "acme", org: "acme", scopes: ["event:read"] },
          { domain: "example.com", org: "acme", scopes: ["event:write"] },
        ],
      },
    }),
    signer,
    issuer: "errtraq:test",
    audience: "errtraq",
    fetch: providers.fetcher,
    now: () => NOW,
  });
  const request = (path: string, init?: RequestInit) =>
    app.request(`${ORIGIN}${path}`, init);
  const query = async (extra: Record<string, string> = {}) =>
    new URLSearchParams({
      client_id: "errtraq-ui",
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: await s256(VERIFIER),
      code_challenge_method: "S256",
      state: "ui-state",
      nonce: "ui-nonce",
      ...extra,
    });
  const authorize = async (extra: Record<string, string> = {}) =>
    request(`/signin/authorize?${await query(extra)}`);
  /** Follow the chooser's link for `provider`, then the provider and back. */
  const choose = async (provider: string) => {
    const page = await (await authorize()).text();
    const links = [...page.matchAll(/href="([^"]+)"/g)].map((m) =>
      (m[1] ?? "").replaceAll("&amp;", "&"),
    );
    const href = links.find((l) => l.includes(`provider=${provider}`));
    if (!href) throw new Error("no link");
    const started = await app.request(href);
    const location = new URL(started.headers.get("location") ?? "about:blank");
    providers.setNonce(location.searchParams.get("nonce") ?? "");
    const cookie = /^([^;]+)/.exec(
      started.headers.get("set-cookie") ?? "",
    )?.[1];
    const done = await request(
      `/signin/callback?${new URLSearchParams({ code: "any-code", state: location.searchParams.get("state") ?? "" })}`,
      { headers: cookie ? { cookie } : {} },
    );
    return {
      started,
      location,
      cookie,
      back: new URL(done.headers.get("location") ?? "about:blank"),
      done,
    };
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
  return {
    signer,
    sealingKey,
    providers,
    request,
    authorize,
    choose,
    exchange,
    query,
  };
}

describe("sign-in with both providers", () => {
  it("lists the providers in the discovery document for the UI's buttons", async () => {
    const both = await setup();
    const doc = (await (
      await both.request("/signin/.well-known/openid-configuration")
    ).json()) as Record<string, unknown>;
    expect(doc.errtraq_signin_providers).toEqual([
      { id: "github", label: "GitHub" },
      { id: "google", label: "Google" },
    ]);
    const one = await setup({
      github: false,
      google: true,
      rules: [{ domain: "example.com", org: "acme", scopes: ["event:read"] }],
    });
    const single = (await (
      await one.request("/signin/.well-known/openid-configuration")
    ).json()) as Record<string, unknown>;
    expect(single.errtraq_signin_providers).toEqual([
      { id: "google", label: "Google" },
    ]);
  });

  it("renders the chooser, locked down, with one link per provider", async () => {
    const t = await setup();
    const response = await t.authorize();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/style-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toContain("unsafe-inline");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const page = await response.text();
    expect(page).toContain("Sign in to Errtraq");
    expect(page).toContain("Continue with GitHub");
    expect(page).toContain("Continue with Google");
    expect(page).not.toContain("<script");
    // The style block is the hashed one.
    const style = /<style>([^<]*)<\/style>/.exec(page)?.[1] ?? "";
    const digest = btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(style),
          ),
        ),
      ),
    );
    expect(csp).toContain(`'sha256-${digest}'`);
  });

  it("escapes what it echoes into the links", async () => {
    const t = await setup();
    const page = await (
      await t.authorize({ state: `"><script>alert(1)</script>&x='` })
    ).text();
    expect(page).not.toContain("<script>alert");
    expect(page).toContain("%22%3E%3Cscript%3E");
    for (const href of page.matchAll(/href="([^"]*)"/g))
      expect(href[1]).not.toMatch(/[<>"']/);
  });

  it("validates the request before showing the chooser", async () => {
    const t = await setup();
    expect(
      (await t.authorize({ redirect_uri: "https://evil.example/" })).status,
    ).toBe(400);
    expect((await t.authorize({ client_id: "other" })).status).toBe(400);
    const noPkce = await t.authorize({ code_challenge_method: "plain" });
    expect(noPkce.status).toBe(302);
    expect(
      new URL(noPkce.headers.get("location") ?? "").searchParams.get("error"),
    ).toBe("invalid_request");
  });

  it("signs a GitHub user in through the chooser", async () => {
    const t = await setup();
    const run = await t.choose("github");
    expect(run.location.host).toBe("github.com");
    expect(run.started.headers.get("set-cookie")).toContain(SIGNIN_COOKIE);
    expect(run.back.searchParams.get("state")).toBe("ui-state");
    const body = (await (
      await t.exchange(run.back.searchParams.get("code") ?? "")
    ).json()) as Record<string, string>;
    const keys = new JwksKeySource({ jwks: { keys: [t.signer.publicJwk] } });
    const access = await verifyJwt(body.access_token ?? "", keys, {
      algorithms: ["ES256"],
      issuer: "errtraq:test",
      audience: "errtraq",
      now: () => NOW,
      maxLifetimeSec: 86400,
    });
    expect(access.claims).toMatchObject({
      sub: "github:42",
      scope: "event:read",
    });
    expect(t.providers.hosts.some((h) => h.includes("google"))).toBe(false);
  });

  it("signs a Google user in through the chooser", async () => {
    const t = await setup();
    const run = await t.choose("google");
    expect(run.location.host).toBe("accounts.google.com");
    const body = (await (
      await t.exchange(run.back.searchParams.get("code") ?? "")
    ).json()) as Record<string, string>;
    const keys = new JwksKeySource({ jwks: { keys: [t.signer.publicJwk] } });
    const access = await verifyJwt(body.access_token ?? "", keys, {
      algorithms: ["ES256"],
      issuer: "errtraq:test",
      audience: "errtraq",
      now: () => NOW,
      maxLifetimeSec: 86400,
    });
    expect(access.claims).toMatchObject({
      sub: "google:1100",
      scope: "event:write",
    });
  });

  it("skips the chooser for a valid provider hint and ignores an unknown one", async () => {
    const t = await setup();
    const hinted = await t.authorize({ provider: "google" });
    expect(hinted.status).toBe(302);
    expect(new URL(hinted.headers.get("location") ?? "").host).toBe(
      "accounts.google.com",
    );
    const unknown = await t.authorize({ provider: "gitlab" });
    expect(unknown.status).toBe(200);
  });

  it("refuses a state that names a provider that is not configured", async () => {
    const t = await setup({
      google: false,
      rules: [{ githubOrg: "acme", org: "acme", scopes: ["event:read"] }],
    });
    const key = await importSealingKey(t.sealingKey);
    const forge = async (p: string | undefined) =>
      seal(
        key,
        "errtraq-signin-state",
        {
          r: REDIRECT,
          c: await s256(VERIFIER),
          b: await s256("binding"),
          v: VERIFIER,
          un: "n",
          ...(p === undefined ? {} : { p }),
        },
        NOW + 300,
      );
    for (const p of ["google", "gitlab"]) {
      const response = await t.request(
        `/signin/callback?${new URLSearchParams({ code: "c", state: await forge(p) })}`,
        { headers: { cookie: `${SIGNIN_COOKIE}=binding` } },
      );
      expect(response.status).toBe(400);
    }
    // A state from before the chooser (no provider) means the one configured provider.
    const old = await t.request(
      `/signin/callback?${new URLSearchParams({ code: "c", state: await forge(undefined) })}`,
      { headers: { cookie: `${SIGNIN_COOKIE}=binding` } },
    );
    expect(old.status).toBe(302);
  });

  it("refuses a tampered state and a state without the browser", async () => {
    const t = await setup();
    const run = await t.choose("github");
    const state = run.location.searchParams.get("state") ?? "";
    const swapped = `${state.slice(0, -2)}${state.endsWith("AA") ? "BB" : "AA"}`;
    expect(
      (
        await t.request(
          `/signin/callback?${new URLSearchParams({ code: "c", state: swapped })}`,
          { headers: { cookie: run.cookie ?? "" } },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await t.request(
          `/signin/callback?${new URLSearchParams({ code: "c", state })}`,
        )
      ).status,
    ).toBe(400);
  });
});

describe("sign-in with one provider", () => {
  it("redirects straight to the provider, whatever the provider hint says", async () => {
    for (const only of ["github", "google"] as const) {
      const t = await setup({
        github: only === "github",
        google: only === "google",
        rules:
          only === "github"
            ? [{ githubOrg: "acme", org: "acme", scopes: ["event:read"] }]
            : [{ domain: "example.com", org: "acme", scopes: ["event:read"] }],
      });
      for (const extra of [
        {},
        { provider: only },
        { provider: "other" },
      ] as Record<string, string>[]) {
        const response = await t.authorize(extra);
        expect(response.status).toBe(302);
        expect(new URL(response.headers.get("location") ?? "").host).toBe(
          only === "github" ? "github.com" : "accounts.google.com",
        );
      }
    }
  });
});
