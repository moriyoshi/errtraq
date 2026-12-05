import {
  createJwkTokenSigner,
  generateClientSecret,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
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

async function s256(value: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

interface FakeUser {
  id: number;
  login: string;
  name?: string;
  emails?: { email: string; primary: boolean; verified: boolean }[];
  orgs?: Record<string, string>;
  teams?: Record<string, string>;
}

/** An in-process GitHub: the token endpoint and the four REST calls the sign-in makes. */
function fakeGitHub(user: FakeUser, options: { down?: boolean } = {}) {
  const calls: { url: string; body?: string; authorization?: string }[] = [];
  const codes = new Map<string, string>([["gh-code", "gh-token"]]);
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      url: url.toString(),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
      ...(headers.get("authorization")
        ? { authorization: headers.get("authorization") as string }
        : {}),
    });
    if (options.down) throw new TypeError("fetch failed");
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.href === "https://github.com/login/oauth/access_token") {
      const form = new URLSearchParams(init?.body as string);
      const token = codes.get(form.get("code") ?? "");
      return token && form.get("client_secret") === "gh-secret"
        ? json(200, { access_token: token, token_type: "bearer" })
        : json(200, { error: "bad_verification_code" });
    }
    if (headers.get("authorization") !== "Bearer gh-token")
      return json(401, { message: "Bad credentials" });
    const path = url.pathname;
    if (path === "/user")
      return json(200, {
        id: user.id,
        login: user.login,
        name: user.name ?? null,
      });
    if (path === "/user/emails")
      return user.emails ? json(200, user.emails) : json(403, {});
    const org = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(path)?.[1];
    if (org) {
      const state = user.orgs?.[org];
      return state ? json(200, { state }) : json(404, {});
    }
    const team = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/memberships\/([^/]+)$/.exec(
      path,
    );
    if (team && team[3] === user.login) {
      const state = user.teams?.[`${team[1]}/${team[2]}`];
      return state ? json(200, { state }) : json(404, {});
    }
    return json(500, {});
  }) as typeof fetch;
  return { fetcher, calls };
}

async function setup(
  user: FakeUser,
  options: { down?: boolean; rules?: unknown[] } = {},
) {
  const signerKey = await generateErrtraqKeyPair();
  const signer: PublicKeyTokenSigner = {
    ...(await createJwkTokenSigner(signerKey.privateJwk)),
    publicJwk: signerKey.publicJwks.keys[0],
  };
  const settings = parseTokenIssuerSettings({
    publicUrl: ORIGIN,
    signin: {
      clientId: "errtraq-ui",
      uiOrigins: [UI],
      github: { clientId: "Iv1.test", clientSecret: "gh-secret" },
      sealingKey: (await generateClientSecret()).secret,
      rules: options.rules ?? [
        { githubOrg: "acme", org: "acme", scopes: ["event:read"] },
        { team: "acme/oncall", org: "acme", scopes: ["event:write"] },
      ],
    },
  });
  const github = fakeGitHub(user, options);
  const logs: { level: string; message: string; fields?: unknown }[] = [];
  const log =
    (level: string) => (message: string, fields?: Record<string, unknown>) =>
      logs.push({ level, message, fields });
  let now = NOW;
  const app = createIssuerApp({
    settings,
    signer,
    issuer: "errtraq:test",
    audience: "errtraq",
    fetch: github.fetcher,
    now: () => now,
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  });
  const request = (path: string, init?: RequestInit) =>
    app.request(`${ORIGIN}${path}`, init);
  const authorizeQuery = async (extra: Record<string, string> = {}) =>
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
  /** `/authorize`: GitHub's sealed state and the browser-binding cookie. */
  const authorize = async (extra: Record<string, string> = {}) => {
    const response = await request(
      `/signin/authorize?${await authorizeQuery(extra)}`,
    );
    const location = new URL(response.headers.get("location") ?? "about:blank");
    const cookie = /^([^;]+)/.exec(
      response.headers.get("set-cookie") ?? "",
    )?.[1];
    return {
      response,
      location,
      cookie,
      state: location.searchParams.get("state") ?? "",
    };
  };
  const callback = (query: Record<string, string>, cookie?: string) =>
    request(`/signin/callback?${new URLSearchParams(query)}`, {
      headers: cookie ? { cookie } : {},
    });
  /** The whole browser round trip to the UI's redirect. */
  const signIn = async () => {
    const started = await authorize();
    const done = await callback(
      { code: "gh-code", state: started.state },
      started.cookie,
    );
    return new URL(done.headers.get("location") ?? "");
  };
  const token = (form: Record<string, string>, origin = UI) =>
    request("/signin/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin,
      },
      body: new URLSearchParams(form).toString(),
    });
  const exchange = (code: string, extra: Record<string, string> = {}) =>
    token({
      grant_type: "authorization_code",
      code,
      client_id: "errtraq-ui",
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      ...extra,
    });
  return {
    signer,
    github,
    logs,
    request,
    authorize,
    callback,
    signIn,
    token,
    exchange,
    advance: (seconds: number) => {
      now += seconds;
    },
  };
}

const member: FakeUser = {
  id: 42,
  login: "octocat",
  name: "The Octocat",
  emails: [
    { email: "old@example.com", primary: false, verified: true },
    { email: "octo@example.com", primary: true, verified: true },
  ],
  orgs: { acme: "active" },
  teams: { "acme/oncall": "active" },
};

describe("GitHub sign-in", () => {
  it("publishes discovery for the UI, with CORS for its origin only", async () => {
    const t = await setup(member);
    const response = await t.request(
      "/signin/.well-known/openid-configuration",
      { headers: { origin: UI } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(UI);
    expect(await response.json()).toMatchObject({
      issuer: `${ORIGIN}/signin`,
      authorization_endpoint: `${ORIGIN}/signin/authorize`,
      token_endpoint: `${ORIGIN}/signin/token`,
      code_challenge_methods_supported: ["S256"],
    });
    const other = await t.request("/signin/.well-known/openid-configuration", {
      headers: { origin: "https://evil.example.com" },
    });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("signs a member in end to end: Errtraq access token, ID token with the nonce", async () => {
    const t = await setup(member);
    const started = await t.authorize();
    expect(started.response.status).toBe(302);
    expect(started.location.origin + started.location.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(started.location.searchParams.get("client_id")).toBe("Iv1.test");
    expect(started.location.searchParams.get("redirect_uri")).toBe(
      `${ORIGIN}/signin/callback`,
    );
    expect(started.location.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(started.response.headers.get("set-cookie")).toMatch(
      new RegExp(
        `^${SIGNIN_COOKIE}=.+; Path=/; .*HttpOnly; Secure; SameSite=Lax`,
      ),
    );
    const done = await t.callback(
      { code: "gh-code", state: started.state },
      started.cookie,
    );
    expect(done.status).toBe(302);
    expect(done.headers.get("set-cookie")).toMatch(/Max-Age=0/);
    const back = new URL(done.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("ui-state");
    // GitHub got its own PKCE verifier, and the token never went anywhere but api.github.com.
    const exchange = t.github.calls.find((c) =>
      c.url.endsWith("/access_token"),
    );
    expect(new URLSearchParams(exchange?.body).get("code_verifier")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    for (const call of t.github.calls.filter((c) => c.authorization))
      expect(new URL(call.url).origin).toBe("https://api.github.com");

    const response = await t.exchange(back.searchParams.get("code") ?? "");
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(UI);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.expires_in).toBe(8 * 3600);
    const keys = new JwksKeySource({ jwks: { keys: [t.signer.publicJwk] } });
    const access = await verifyJwt(body.access_token as string, keys, {
      algorithms: ["ES256"],
      issuer: "errtraq:test",
      audience: "errtraq",
      now: () => NOW,
      maxLifetimeSec: 86400,
    });
    expect(access.claims).toMatchObject({
      sub: "github:42",
      org: "acme",
      scope: "event:read event:write",
      preferred_username: "octocat",
      name: "The Octocat",
      email: "octo@example.com",
      email_verified: true,
      exp: NOW + 8 * 3600,
    });
    const id = await verifyJwt(body.id_token as string, keys, {
      algorithms: ["ES256"],
      issuer: `${ORIGIN}/signin`,
      audience: "errtraq-ui",
      now: () => NOW,
      maxLifetimeSec: 86400,
    });
    expect(id.claims).toMatchObject({ sub: "github:42", nonce: "ui-nonce" });
    const issued = t.logs.find((l) => l.message === "Sign-in token issued");
    expect(issued?.fields).toMatchObject({ login: "octocat", rules: [0, 1] });
    expect(JSON.stringify(t.logs)).not.toContain(body.access_token as string);
    expect(JSON.stringify(t.logs)).not.toContain("gh-token");
  });

  it("refuses a bad redirect URI or client with a page, never a redirect", async () => {
    const t = await setup(member);
    for (const extra of [
      { redirect_uri: "https://evil.example.com/auth/callback" },
      { redirect_uri: `${UI}/elsewhere` },
      { client_id: "someone-else" },
    ] as Record<string, string>[]) {
      const { response } = await t.authorize(extra);
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  it("sends a request without PKCE back to the UI with an error", async () => {
    const t = await setup(member);
    const { response } = await t.authorize({ code_challenge_method: "plain" });
    const back = new URL(response.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("error")).toBe("invalid_request");
    expect(back.searchParams.get("state")).toBe("ui-state");
  });

  it("refuses a callback from another browser, a tampered state and an expired one", async () => {
    const t = await setup(member);
    const started = await t.authorize();
    const other = await t.authorize();
    // Another browser's cookie, no cookie, an altered state.
    for (const [state, cookie] of [
      [started.state, other.cookie],
      [started.state, undefined],
      [`${started.state.slice(0, -2)}AA`, started.cookie],
    ] as const) {
      const response = await t.callback({ code: "gh-code", state }, cookie);
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
    t.advance(601);
    const late = await t.callback(
      { code: "gh-code", state: started.state },
      started.cookie,
    );
    expect(late.status).toBe(400);
    // Nothing reached GitHub for any of them.
    expect(t.github.calls).toEqual([]);
  });

  it("refuses a user no rule admits, and a pending membership", async () => {
    for (const user of [
      { id: 7, login: "stranger" },
      { id: 8, login: "invitee", orgs: { acme: "pending" } },
    ]) {
      const t = await setup(user);
      const back = await t.signIn();
      expect(back.searchParams.get("error")).toBe("access_denied");
      expect(back.searchParams.get("code")).toBeNull();
      expect(
        t.logs.find((l) => l.message === "Sign-in refused")?.fields,
      ).toMatchObject({ reason: "no_rule" });
    }
  });

  it("refuses an account whose rules name two organizations", async () => {
    const t = await setup(member, {
      rules: [
        { githubOrg: "acme", org: "acme", scopes: ["event:read"] },
        { user: "octocat", org: "other", scopes: ["event:read"] },
      ],
    });
    const back = await t.signIn();
    expect(back.searchParams.get("error")).toBe("access_denied");
  });

  it("asks GitHub only about memberships some rule names", async () => {
    const t = await setup(member, {
      rules: [{ user: "octocat", org: "acme", scopes: ["event:read"] }],
    });
    await t.signIn();
    expect(t.github.calls.map((c) => new URL(c.url).pathname).sort()).toEqual([
      "/login/oauth/access_token",
      "/user",
      "/user/emails",
    ]);
  });

  it("signs in without an email when GitHub withholds it", async () => {
    const t = await setup({ ...member, emails: undefined });
    const back = await t.signIn();
    const body = (await (
      await t.exchange(back.searchParams.get("code") ?? "")
    ).json()) as { access_token: string };
    const claims = JSON.parse(
      atob(
        body.access_token
          .split(".")[1]
          ?.replaceAll("-", "+")
          .replaceAll("_", "/") ?? "",
      ),
    );
    expect(claims.email).toBeUndefined();
    expect(claims.preferred_username).toBe("octocat");
  });

  it("reports GitHub being unreachable to the UI", async () => {
    const t = await setup(member, { down: true });
    const back = await t.signIn();
    expect(back.searchParams.get("error")).toBe("temporarily_unavailable");
    expect(back.searchParams.get("state")).toBe("ui-state");
  });

  it("refuses a code with the wrong verifier, client, redirect URI, or after 60 s", async () => {
    const t = await setup(member);
    const code = (await t.signIn()).searchParams.get("code") ?? "";
    for (const extra of [
      { code_verifier: "w".repeat(43) },
      { client_id: "someone-else" },
      { redirect_uri: `${UI}/other` },
      { grant_type: "client_credentials" },
    ] as Record<string, string>[]) {
      const response = await t.exchange(code, extra);
      expect(response.status).toBe(400);
    }
    t.advance(61);
    const late = await t.exchange(code);
    expect(late.status).toBe(400);
    expect(await late.json()).toEqual({ error: "invalid_grant" });
  });

  it("never takes a sealed GitHub state as a code", async () => {
    const t = await setup(member);
    const { state } = await t.authorize();
    expect((await t.exchange(state)).status).toBe(400);
  });

  it("leaves the machine token endpoint without CORS", async () => {
    const t = await setup(member);
    const response = await t.request("/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: UI,
      },
      body: "grant_type=client_credentials",
    });
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});
