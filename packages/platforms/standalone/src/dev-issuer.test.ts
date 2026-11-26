import { generateErrtraqKeyPair } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import {
  createDevIssuer,
  DEV_CLIENT_ID,
  DEV_ISSUER_PATH,
  UI_CALLBACK_PATH,
} from "./dev-issuer.js";
import { configSchema, devIssuerProblem } from "./stack.js";

const ORIGIN = "http://127.0.0.1:8787";
const UI = "http://localhost:5173";
const ISSUER = `${ORIGIN}${DEV_ISSUER_PATH}`;
const VERIFIER = "v".repeat(64);
async function challengeOf(verifier: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
async function fixture() {
  let now = 1_000_000;
  const { privateJwk } = await generateErrtraqKeyPair();
  const dev = createDevIssuer({
    issuer: ISSUER,
    privateJwk,
    uiOrigins: [UI],
    now: () => now,
  });
  const redirectUri = `${UI}${UI_CALLBACK_PATH}`;
  const authorize = async (overrides: Record<string, string | null> = {}) => {
    const params: Record<string, string | null> = {
      response_type: "code",
      client_id: DEV_CLIENT_ID,
      redirect_uri: redirectUri,
      state: "st",
      nonce: "nn",
      code_challenge: await challengeOf(VERIFIER),
      code_challenge_method: "S256",
      ...overrides,
    };
    const url = new URL(`${ISSUER}/authorize`);
    for (const [k, v] of Object.entries(params))
      if (v !== null) url.searchParams.set(k, v);
    return dev.app.request(url.toString());
  };
  const token = (form: Record<string, string>) =>
    dev.app.request(`${ISSUER}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    });
  const codeOf = (res: Response) =>
    new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const exchange = (code: string, extra: Record<string, string> = {}) =>
    token({
      grant_type: "authorization_code",
      code,
      client_id: DEV_CLIENT_ID,
      redirect_uri: redirectUri,
      code_verifier: VERIFIER,
      ...extra,
    });
  return {
    dev,
    authorize,
    token,
    exchange,
    codeOf,
    advance: (s: number) => {
      now += s;
    },
  };
}

describe("development issuer", () => {
  it("serves discovery and keys for its own issuer", async () => {
    const f = await fixture();
    const doc = await (
      await f.dev.app.request(`${ISSUER}/.well-known/openid-configuration`)
    ).json();
    expect(doc).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      code_challenge_methods_supported: ["S256"],
    });
    const jwks = (await (await f.dev.app.request(`${ISSUER}/jwks`)).json()) as {
      keys: Record<string, unknown>[];
    };
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });
  it("completes Authorization Code + PKCE and echoes state and nonce", async () => {
    const f = await fixture();
    const res = await f.authorize();
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location") ?? "");
    expect(`${back.origin}${back.pathname}`).toBe(`${UI}${UI_CALLBACK_PATH}`);
    expect(back.searchParams.get("state")).toBe("st");
    const done = await f.exchange(f.codeOf(res));
    expect(done.status).toBe(200);
    const body = (await done.json()) as {
      id_token: string;
      access_token: string;
    };
    const claims = JSON.parse(atob(body.id_token.split(".")[1] ?? ""));
    expect(claims).toMatchObject({
      iss: ISSUER,
      aud: DEV_CLIENT_ID,
      nonce: "nn",
    });
  });
  it("requires PKCE with S256", async () => {
    const f = await fixture();
    const cases: Record<string, string | null>[] = [
      { code_challenge: null },
      { code_challenge_method: null },
      { code_challenge_method: "plain" },
      { code_challenge: "short" },
    ];
    for (const overrides of cases) {
      const res = await f.authorize(overrides);
      expect(
        new URL(res.headers.get("location") ?? "").searchParams.get("error"),
      ).toBe("invalid_request");
    }
    const f2 = await fixture();
    const code = f2.codeOf(await f2.authorize());
    expect(
      (await f2.exchange(code, { code_verifier: "w".repeat(64) })).status,
    ).toBe(400);
  });
  it("matches the redirect URI exactly and never redirects on a bad one", async () => {
    const f = await fixture();
    for (const redirect_uri of [
      `${UI}/auth/callback/`,
      `${UI}/auth/callback?x=1`,
      "http://evil.test/auth/callback",
      `${UI}.evil.test/auth/callback`,
      UI,
    ]) {
      const res = await f.authorize({ redirect_uri });
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    expect((await f.authorize({ client_id: "other" })).status).toBe(400);
    expect((await f.authorize({ redirect_uri: null })).status).toBe(400);
  });
  it("issues single-use codes that expire quickly and are bound to the redirect URI", async () => {
    const f = await fixture();
    const code = f.codeOf(await f.authorize());
    expect((await f.exchange(code)).status).toBe(200);
    expect((await f.exchange(code)).status).toBe(400);
    const stale = f.codeOf(await f.authorize());
    f.advance(61);
    expect((await f.exchange(stale)).status).toBe(400);
    const bound = f.codeOf(await f.authorize());
    expect(
      (await f.exchange(bound, { redirect_uri: "http://localhost:5173/other" }))
        .status,
    ).toBe(400);
    // A failed attempt burns the code.
    expect((await f.exchange(bound)).status).toBe(400);
  });
  it("answers CORS only to the configured UI origins", async () => {
    const f = await fixture();
    const allowed = await f.dev.app.request(`${ISSUER}/jwks`, {
      headers: { origin: UI },
    });
    expect(allowed.headers.get("access-control-allow-origin")).toBe(UI);
    const denied = await f.dev.app.request(`${ISSUER}/jwks`, {
      headers: { origin: "http://evil.test" },
    });
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("devIssuer setting", () => {
  it("is refused unless the server binds to loopback with a fixed port", () => {
    expect(devIssuerProblem({ host: "127.0.0.1", port: 8787 })).toBeUndefined();
    expect(devIssuerProblem({ host: "localhost", port: 8787 })).toBeUndefined();
    expect(devIssuerProblem({ host: "::1", port: 8787 })).toBeUndefined();
    for (const host of ["0.0.0.0", "::", "192.168.1.5", "example.com"])
      expect(devIssuerProblem({ host, port: 8787 })).toMatch(/loopback/);
    expect(devIssuerProblem({ host: "127.0.0.1", port: 0 })).toMatch(
      /fixed port/,
    );
    expect(() =>
      configSchema.parse({ host: "0.0.0.0", devIssuer: true }),
    ).toThrow(/loopback/);
    expect(configSchema.parse({ devIssuer: true }).devIssuer).toBe(true);
  });
});
