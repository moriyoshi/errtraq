import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { JwksKeySource, verifyJwt } from "../../packages/http/src/jwt.ts";
import { startFakeGitHub, startFakeGoogle } from "./fake-providers.mjs";

const running = [];
afterEach(async () => {
  for (const item of running.splice(0)) await item.close();
});
const track = (fake) => {
  running.push(fake);
  return fake;
};

const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const back = "http://127.0.0.1:5999/callback";

function authorizeUrl(base, path, extra = {}) {
  const url = new URL(path, base);
  for (const [k, v] of Object.entries({
    client_id: "cid",
    redirect_uri: back,
    state: "st<&>",
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
    nonce: "n-1",
    ...extra,
  }))
    url.searchParams.set(k, v);
  return url;
}
const get = (url) => fetch(url, { redirect: "manual" });
async function codeFor(base, path, account, extra) {
  const url = authorizeUrl(base, path, { account, ...extra });
  const response = await get(url);
  expect(response.status).toBe(302);
  const target = new URL(response.headers.get("location"));
  expect(target.origin + target.pathname).toBe(back);
  expect(target.searchParams.get("state")).toBe("st<&>");
  return target.searchParams.get("code");
}
const form = (values) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(values),
});

describe("fake GitHub", () => {
  const start = () => startFakeGitHub({ clientSecret: "s3cret" }).then(track);
  const exchange = (gh, code, over = {}) =>
    fetch(
      `${gh.url}/login/oauth/access_token`,
      form({
        client_id: "cid",
        client_secret: "s3cret",
        code,
        redirect_uri: back,
        code_verifier: verifier,
        ...over,
      }),
    ).then((r) => r.json());

  it("shows a labelled chooser that lists the accounts and escapes the request", async () => {
    const gh = await start();
    const url = authorizeUrl(gh.url, "/login/oauth/authorize", {
      redirect_uri: "http://127.0.0.1:5999/cb?x=<script>alert(1)</script>",
    });
    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    const html = await page.text();
    expect(html).toContain("Fake GitHub");
    expect(html).toContain("local development only");
    for (const account of gh.accounts) expect(html).toContain(account.login);
    expect(html).toContain("Cancel");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/);
  });

  it("cancels with access_denied and rejects a request without PKCE", async () => {
    const gh = await start();
    const cancelled = await get(
      authorizeUrl(gh.url, "/login/oauth/authorize", { cancel: "1" }),
    );
    const target = new URL(cancelled.headers.get("location"));
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.get("state")).toBe("st<&>");
    const plain = authorizeUrl(gh.url, "/login/oauth/authorize");
    plain.searchParams.delete("code_challenge");
    expect((await get(plain)).status).toBe(400);
    const bad = authorizeUrl(gh.url, "/login/oauth/authorize", {
      redirect_uri: "javascript:alert(1)",
    });
    expect((await get(bad)).status).toBe(400);
  });

  it("exchanges a code for the chosen account only with the secret and verifier", async () => {
    const gh = await start();
    const code = await codeFor(gh.url, "/login/oauth/authorize", "octo-member");
    const wrongSecret = await exchange(gh, code, { client_secret: "nope" });
    expect(wrongSecret.error).toBeTruthy();
    // The failed attempt used the code up.
    expect((await exchange(gh, code)).error).toBeTruthy();

    const wrongVerifier = await codeFor(
      gh.url,
      "/login/oauth/authorize",
      "octo-member",
    );
    expect(
      (await exchange(gh, wrongVerifier, { code_verifier: "x".repeat(43) }))
        .error,
    ).toBeTruthy();
    const wrongRedirect = await codeFor(
      gh.url,
      "/login/oauth/authorize",
      "octo-member",
    );
    expect(
      (
        await exchange(gh, wrongRedirect, {
          redirect_uri: "http://127.0.0.1:1/x",
        })
      ).error,
    ).toBeTruthy();

    const good = await codeFor(gh.url, "/login/oauth/authorize", "octo-member");
    const { access_token } = await exchange(gh, good);
    expect(access_token).toBeTruthy();
    expect((await exchange(gh, good)).error).toBeTruthy();

    const api = (path) =>
      fetch(`${gh.url}${path}`, {
        headers: { authorization: `Bearer ${access_token}` },
      });
    expect(await (await api("/user")).json()).toMatchObject({
      login: "octo-member",
    });
    expect((await api("/user/memberships/orgs/acme")).status).toBe(200);
    expect((await api("/user/memberships/orgs/other")).status).toBe(404);
    expect((await fetch(`${gh.url}/user`)).status).toBe(401);
  });

  it("does not make the outsider a member of acme", async () => {
    const gh = await start();
    const code = await codeFor(
      gh.url,
      "/login/oauth/authorize",
      "octo-outsider",
    );
    const { access_token } = await exchange(gh, code);
    const response = await fetch(`${gh.url}/user/memberships/orgs/acme`, {
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(response.status).toBe(404);
  });
});

describe("fake Google", () => {
  const clientId = "fake.apps.googleusercontent.com";
  const start = () =>
    startFakeGoogle({ clientId, clientSecret: "s3cret" }).then(track);
  const path = "/o/oauth2/v2/auth";
  const exchange = (g, code, over = {}) =>
    fetch(
      `${g.url}/token`,
      form({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: "s3cret",
        code,
        redirect_uri: back,
        code_verifier: verifier,
        ...over,
      }),
    );

  it("publishes discovery whose issuer is its own origin", async () => {
    const g = await start();
    const doc = await (
      await fetch(`${g.url}/.well-known/openid-configuration`)
    ).json();
    expect(doc.issuer).toBe(g.url);
    expect(doc.authorization_endpoint).toBe(`${g.url}${path}`);
    expect((await (await fetch(doc.jwks_uri)).json()).keys).toHaveLength(1);
  });

  it("shows a chooser listing the accounts, escaped", async () => {
    const g = await start();
    const html = await (
      await fetch(authorizeUrl(g.url, path, { client_id: clientId }))
    ).text();
    expect(html).toContain("Fake Google");
    for (const account of g.accounts) expect(html).toContain(account.email);
    expect(html).not.toMatch(/<alice/);
    expect(html).toContain("&lt;alice@example.com&gt;");
  });

  it("issues a verifiable RS256 ID token with nonce, aud, iss, exp, hd", async () => {
    const g = await start();
    const code = await codeFor(g.url, path, "alice", { client_id: clientId });
    const response = await exchange(g, code);
    expect(response.status).toBe(200);
    const { id_token } = await response.json();
    const keys = new JwksKeySource({ jwksUri: `${g.url}/jwks` });
    const { claims } = await verifyJwt(id_token, keys, {
      algorithms: ["RS256"],
      audience: clientId,
      now: () => Math.floor(Date.now() / 1000),
    });
    expect(claims).toMatchObject({
      iss: g.url,
      aud: clientId,
      nonce: "n-1",
      email: "alice@example.com",
      email_verified: true,
      hd: "example.com",
    });
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
    // Single use.
    expect((await exchange(g, code)).status).toBe(400);
  });

  it("requires the secret, the verifier and the registered client; omits hd for personal accounts", async () => {
    const g = await start();
    const mk = (account) =>
      codeFor(g.url, path, account, { client_id: clientId });
    expect(
      (await exchange(g, await mk("alice"), { client_secret: "x" })).status,
    ).toBe(400);
    expect(
      (await exchange(g, await mk("alice"), { code_verifier: "y".repeat(43) }))
        .status,
    ).toBe(400);
    expect(
      (await exchange(g, await mk("alice"), { client_id: "other" })).status,
    ).toBe(400);
    const wrongClient = authorizeUrl(g.url, path, {
      client_id: "other",
      account: "alice",
    });
    expect((await get(wrongClient)).status).toBe(400);
    const { id_token } = await (await exchange(g, await mk("carol"))).json();
    const claims = JSON.parse(Buffer.from(id_token.split(".")[1], "base64url"));
    expect(claims.email_verified).toBe(false);
    expect(claims.hd).toBeUndefined();
  });

  it("cancels with access_denied", async () => {
    const g = await start();
    const response = await get(
      authorizeUrl(g.url, path, { client_id: clientId, cancel: "1" }),
    );
    expect(
      new URL(response.headers.get("location")).searchParams.get("error"),
    ).toBe("access_denied");
  });
});
