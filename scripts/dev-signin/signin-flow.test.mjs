import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateErrtraqKeyPair } from "../../packages/core/src/index.ts";
import {
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "../../packages/testing/src/index.ts";
import { startFakeGitHub, startFakeGoogle } from "./fake-providers.mjs";

/**
 * The fakes against the real token issuer (standalone platform), over loopback HTTP: the test plays
 * the browser through /signin, picks an account at the fake's chooser, and reads the outcome.
 * It also checks that stacks/local-signin.ts validates for both providers.
 */

const cleanup = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

const CLIENT_ID = "fake-local-dev.apps.googleusercontent.com";
const providers = {
  github: {
    rule: { githubOrg: "acme", org: "default", scopes: ["event:read"] },
    start: (clientSecret) => startFakeGitHub({ clientSecret }),
    settings: (fake, clientSecret) => ({
      github: {
        clientId: "Iv1.fake",
        clientSecret,
        baseUrl: fake.url,
        apiUrl: fake.url,
      },
    }),
    allowed: "octo-member",
    denied: "octo-outsider",
  },
  google: {
    rule: { domain: "example.com", org: "default", scopes: ["event:read"] },
    start: (clientSecret) =>
      startFakeGoogle({ clientId: CLIENT_ID, clientSecret }),
    settings: (fake, clientSecret) => ({
      google: { clientId: CLIENT_ID, clientSecret, issuer: fake.url },
    }),
    allowed: "alice",
    denied: "bob",
  },
};

async function setup(provider) {
  const which = provider === "both" ? ["github", "google"] : [provider];
  const { create } = await import(
    "../../packages/platforms/standalone/src/index.ts"
  );
  const root = resolve(".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "dev-signin-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const secret = randomBytes(8).toString("hex");
  const fakes = {};
  for (const name of which) {
    fakes[name] = await providers[name].start(secret);
    cleanup.push(() => fakes[name].close());
  }
  const signer = await generateErrtraqKeyPair();
  const keyFile = join(dir, "signer.jwk");
  await writeFile(keyFile, JSON.stringify(signer.privateJwk), { mode: 0o600 });
  const issuerPort = await freePort();
  const publicUrl = `http://127.0.0.1:${issuerPort}`;
  const ui = "http://127.0.0.1:5999";
  const platform = create({
    config: {
      host: "127.0.0.1",
      port: await freePort(),
      tokenDirectory: dir,
      issuers: [
        {
          preset: "errtraq",
          issuer: "errtraq:dev-signin",
          audience: "errtraq",
          jwks: signer.publicJwks,
          algorithms: ["ES256"],
        },
      ],
      tokenIssuer: {
        publicUrl,
        port: issuerPort,
        signer: { keyFile },
        signin: {
          clientId: "errtraq-ui",
          uiOrigins: [ui],
          ...Object.assign(
            {},
            ...which.map((name) =>
              providers[name].settings(fakes[name], secret),
            ),
          ),
          sealingKey: randomBytes(32).toString("base64url"),
          rules: which.map((name) => providers[name].rule),
        },
      },
    },
    dependencies: {
      store: new MemoryActiveStore(),
      blob: new MemoryBlobStore(),
      kv: new MemoryKV(),
      queue: Object.assign(new MemoryQueue(), { idle: async () => true }),
    },
    bindings: {},
    topics: {},
    cronJobs: [],
  });
  cleanup.push(() => platform.close());
  await platform.prepare();
  const server = await platform.start();
  return { publicUrl, ui, api: `http://127.0.0.1:${server.port}`, providers };
}

/** The browser through /signin: the chooser's account link, then back to the issuer. */
async function signIn(t, choose, via) {
  const verifier = "v".repeat(43);
  const authorize = new URL(`${t.publicUrl}/signin/authorize`);
  for (const [k, v] of Object.entries({
    client_id: "errtraq-ui",
    redirect_uri: `${t.ui}/auth/callback`,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "ui-state",
    nonce: "ui-nonce",
  }))
    authorize.searchParams.set(k, v);
  let start = authorize;
  if (via) {
    // Both providers: the issuer's own chooser comes first.
    const page = await fetch(authorize, { redirect: "manual" });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Sign in to Errtraq");
    const link = new RegExp(`href="([^"]*provider=${via}[^"]*)"`).exec(
      html,
    )?.[1];
    expect(link).toBeTruthy();
    start = new URL(link.replaceAll("&amp;", "&"));
  }
  const toFake = await fetch(start, { redirect: "manual" });
  expect(toFake.status).toBe(302);
  const cookie = /^([^;]+)/.exec(toFake.headers.get("set-cookie") ?? "")?.[1];
  const chooser = new URL(toFake.headers.get("location"));
  const page = await fetch(chooser);
  expect(await page.text()).toContain("local development only");
  chooser.searchParams.set(...choose);
  const approved = await fetch(chooser, { redirect: "manual" });
  const toIssuer = new URL(approved.headers.get("location"));
  const toUi = await fetch(toIssuer, {
    redirect: "manual",
    headers: { cookie: cookie ?? "" },
  });
  const back = new URL(toUi.headers.get("location"));
  expect(back.origin + back.pathname).toBe(`${t.ui}/auth/callback`);
  return { back, verifier };
}

async function exchangeAndCallApi(t, ok) {
  const code = ok.back.searchParams.get("code");
  expect(code).toBeTruthy();
  const response = await fetch(`${t.publicUrl}/signin/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: t.ui,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: "errtraq-ui",
      redirect_uri: `${t.ui}/auth/callback`,
      code_verifier: ok.verifier,
    }),
  });
  expect(response.status).toBe(200);
  const { access_token } = await response.json();
  const whoami = await fetch(`${t.api}/api/0/`, {
    headers: { authorization: `Bearer ${access_token}` },
  });
  expect(whoami.status).toBe(200);
}

describe.each(["github", "google"])(
  "%s sign-in through the fake",
  (provider) => {
    it("signs the allowed account in and refuses the denied one", async () => {
      const t = await setup(provider);
      const p = t.providers[provider];
      const ok = await signIn(t, ["account", p.allowed]);
      expect(ok.back.searchParams.get("state")).toBe("ui-state");
      await exchangeAndCallApi(t, ok);

      const no = await signIn(t, ["account", p.denied]);
      expect(no.back.searchParams.get("error")).toBe("access_denied");
      expect(no.back.searchParams.get("code")).toBeNull();

      const cancelled = await signIn(t, ["cancel", "1"]);
      expect(cancelled.back.searchParams.get("error")).toBe("access_denied");
    });
  },
);

describe("both providers through the issuer's chooser", () => {
  it("signs a GitHub account and a Google account in, and refuses the denied ones", async () => {
    const t = await setup("both");
    for (const name of ["github", "google"]) {
      const p = t.providers[name];
      const ok = await signIn(t, ["account", p.allowed], name);
      await exchangeAndCallApi(t, ok);
      const no = await signIn(t, ["account", p.denied], name);
      expect(no.back.searchParams.get("error")).toBe("access_denied");
    }
  });
});

describe("stacks/local-signin.ts", () => {
  async function load(provider) {
    vi.resetModules();
    const env = {
      ERRTRAQ_DEV_SIGNIN_PROVIDER: provider,
      ERRTRAQ_DEV_SIGNIN_FAKE_URL: "http://127.0.0.1:9100",
      ERRTRAQ_DEV_SIGNIN_GITHUB_URL: "http://127.0.0.1:9100",
      ERRTRAQ_DEV_SIGNIN_GOOGLE_URL: "http://127.0.0.1:9102",
      ERRTRAQ_DEV_SIGNIN_UI_ORIGIN: "http://127.0.0.1:5173",
      ERRTRAQ_DEV_SIGNIN_ISSUER_URL: "http://127.0.0.1:9101",
      ERRTRAQ_DEV_SIGNIN_ISSUER_PORT: "9101",
      ERRTRAQ_DEV_SIGNIN_ISSUER_KEY_FILE: "/nonexistent/issuer-signer.jwk",
      ERRTRAQ_DEV_SIGNIN_ISSUER_JWKS: JSON.stringify({
        keys: [{ kty: "EC", crv: "P-256", x: "A", y: "B", kid: "k" }],
      }),
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const core = await import("../../packages/core/src/index.ts");
    const stack = (await import("../../stacks/local-signin.ts")).default;
    return { core, stack };
  }
  it.each(["github", "google", "both"])(
    "validates for %s",
    async (provider) => {
      const { core, stack } = await load(provider);
      expect(core.validateStack(stack)).toEqual([]);
    },
  );
  it("accepts the UI at both loopback spellings", async () => {
    const { stack } = await load("github");
    const both = ["http://127.0.0.1:5173", "http://localhost:5173"];
    expect(stack.platform.config.tokenIssuer.signin.uiOrigins).toEqual(both);
    expect(stack.platform.config.apiCorsOrigins).toEqual(both);
  });
  it("is the plain local stack when no provider is chosen", async () => {
    vi.resetModules();
    vi.stubEnv("ERRTRAQ_DEV_SIGNIN_PROVIDER", "");
    const { default: stack } = await import("../../stacks/local-signin.ts");
    expect(Object.keys(stack.platform.config)).not.toContain("tokenIssuer");
  });
});

describe("pnpm dev:signin arguments", () => {
  it("takes github (the default), google and both", async () => {
    const { parseArgs } = await import("./run.mjs");
    expect(parseArgs([]).provider).toBe("github");
    expect(parseArgs(["--provider", "google"]).provider).toBe("google");
    expect(parseArgs(["--provider=both"]).provider).toBe("both");
    expect(() => parseArgs(["--provider", "gitlab"])).toThrow(
      /github, google or both/,
    );
  });
});
