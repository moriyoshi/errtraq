import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import {
  generateClientSecret,
  generateErrtraqKeyPair,
} from "@moriyoshi/errtraq-core";
import {
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it } from "vitest";
import { create as createAdapter } from "./index.js";
import { configSchema } from "./stack.js";

/**
 * GH-d: the GitHub sign-in on the standalone platform, over real HTTP. A fake GitHub on a loopback
 * port approves at once; the test plays the browser (following redirects by hand, carrying the
 * binding cookie) and the UI (PKCE, the token request), then calls the API with the token.
 */

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? done(address.port)
          : fail(new Error("no port")),
      );
    });
  });
}
async function s256(value: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return Buffer.from(digest).toString("base64url");
}

/** GitHub's authorize page (approves at once), token endpoint and the REST calls the sign-in makes. */
async function startFakeGitHub(): Promise<{ url: string; server: Server }> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = createHttpServer(async (req, res) => {
    const target = new URL(req.url ?? "/", url);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (target.pathname === "/login/oauth/authorize") {
      const back = new URL(target.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "gh-code");
      back.searchParams.set("state", target.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (target.pathname === "/login/oauth/access_token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      return form.get("code") === "gh-code" &&
        form.get("client_secret") === "gh-secret" &&
        form.get("code_verifier")
        ? json(200, { access_token: "gh-token", token_type: "bearer" })
        : json(200, { error: "bad_verification_code" });
    }
    if (req.headers.authorization !== "Bearer gh-token")
      return json(401, { message: "Bad credentials" });
    if (target.pathname === "/user")
      return json(200, { id: 42, login: "octocat", name: "The Octocat" });
    if (target.pathname === "/user/emails")
      return json(200, [
        { email: "octo@example.com", primary: true, verified: true },
      ]);
    if (target.pathname === "/user/memberships/orgs/acme")
      return json(200, { state: "active" });
    return json(404, {});
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return { url, server };
}

const running: { close(): Promise<void> }[] = [];
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const item of running.splice(0)) await item.close();
  for (const step of cleanup.splice(0)) await step();
});

async function setup(options: { both?: boolean } = {}) {
  const root = resolve(".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "signin-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const github = await startFakeGitHub();
  cleanup.push(
    () => new Promise<void>((done) => github.server.close(() => done())),
  );
  const signer = await generateErrtraqKeyPair();
  const keyFile = join(dir, "signer.jwk");
  await writeFile(keyFile, JSON.stringify(signer.privateJwk), { mode: 0o600 });
  const issuerPort = await freePort();
  const publicUrl = `http://127.0.0.1:${issuerPort}`;
  const ui = "http://127.0.0.1:5999";
  const config = {
    host: "127.0.0.1",
    port: await freePort(),
    tokenDirectory: dir,
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:e2e",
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
        github: {
          clientId: "Iv1.test",
          clientSecret: "gh-secret",
          baseUrl: github.url,
          apiUrl: github.url,
        },
        ...(options.both
          ? {
              google: {
                clientId: "123-abc.apps.googleusercontent.com",
                clientSecret: "g-secret",
              },
            }
          : {}),
        sealingKey: (await generateClientSecret()).secret,
        rules: [
          { githubOrg: "acme", org: "default", scopes: ["event:read"] },
          ...(options.both
            ? [
                {
                  domain: "example.com",
                  org: "default",
                  scopes: ["event:read"],
                },
              ]
            : []),
        ],
      },
    },
  };
  const platform = createAdapter({
    config: config as never,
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
  running.push(platform);
  await platform.prepare();
  const server = await platform.start();
  return {
    config,
    publicUrl,
    ui,
    api: `http://127.0.0.1:${server.port}`,
  };
}

describe("GitHub sign-in on the standalone platform", () => {
  it("validates as a stack setting", () => {
    expect(
      configSchema.safeParse({
        tokenIssuer: {
          publicUrl: "https://tokens.example.com",
          signer: { keyFile: "signer.jwk" },
          signin: {
            clientId: "errtraq-ui",
            uiOrigins: ["https://errtraq.example.com"],
            github: { clientId: "Iv1.test", clientSecret: "s" },
            sealingKey: "k".repeat(43),
            rules: [
              { user: "octocat", org: "default", scopes: ["event:read"] },
            ],
          },
        },
        issuers: [
          {
            preset: "errtraq",
            issuer: "errtraq:e2e",
            jwks: { keys: [{ kty: "EC", crv: "P-256", x: "A", y: "B" }] },
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("signs a GitHub user in, and the API accepts the token and shows the user", async () => {
    const t = await setup();
    const discovery = await fetch(
      `${t.publicUrl}/signin/.well-known/openid-configuration`,
      { headers: { origin: t.ui } },
    );
    expect(discovery.headers.get("access-control-allow-origin")).toBe(t.ui);
    const provider = (await discovery.json()) as Record<string, string>;
    expect(provider.issuer).toBe(`${t.publicUrl}/signin`);

    // The browser: the UI's authorization request, then GitHub, then back to the issuer.
    const verifier = "v".repeat(43);
    const authorize = new URL(provider.authorization_endpoint ?? "");
    for (const [name, value] of Object.entries({
      client_id: "errtraq-ui",
      redirect_uri: `${t.ui}/auth/callback`,
      response_type: "code",
      code_challenge: await s256(verifier),
      code_challenge_method: "S256",
      state: "ui-state",
      nonce: "ui-nonce",
    }))
      authorize.searchParams.set(name, value);
    const toGitHub = await fetch(authorize, { redirect: "manual" });
    expect(toGitHub.status).toBe(302);
    const cookie = /^([^;]+)/.exec(
      toGitHub.headers.get("set-cookie") ?? "",
    )?.[1];
    const approved = await fetch(toGitHub.headers.get("location") ?? "", {
      redirect: "manual",
    });
    const toUi = await fetch(approved.headers.get("location") ?? "", {
      redirect: "manual",
      headers: { cookie: cookie ?? "" },
    });
    const back = new URL(toUi.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(`${t.ui}/auth/callback`);
    expect(back.searchParams.get("state")).toBe("ui-state");

    // The UI: the token request.
    const response = await fetch(provider.token_endpoint ?? "", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: t.ui,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.searchParams.get("code") ?? "",
        client_id: "errtraq-ui",
        redirect_uri: `${t.ui}/auth/callback`,
        code_verifier: verifier,
      }),
    });
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as { access_token: string };

    const whoami = await fetch(`${t.api}/api/0/`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(whoami.status).toBe(200);
    expect(await whoami.json()).toMatchObject({
      user: { name: "The Octocat", email: "octo@example.com" },
    });
    // Read only: the rule grants event:read.
    const write = await fetch(
      `${t.api}/api/0/projects/default/default/issues/?id=x`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${tokens.access_token}` },
      },
    );
    expect(write.status).toBe(403);
  });

  it("puts a chooser in front of GitHub and Google when both are configured", async () => {
    const t = await setup({ both: true });
    const verifier = "v".repeat(43);
    const authorize = new URL(`${t.publicUrl}/signin/authorize`);
    for (const [name, value] of Object.entries({
      client_id: "errtraq-ui",
      redirect_uri: `${t.ui}/auth/callback`,
      response_type: "code",
      code_challenge: await s256(verifier),
      code_challenge_method: "S256",
      state: "ui-state",
    }))
      authorize.searchParams.set(name, value);
    const chooser = await fetch(authorize, { redirect: "manual" });
    expect(chooser.status).toBe(200);
    expect(chooser.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    const page = await chooser.text();
    expect(page).toContain("Continue with Google");
    const href = /href="([^"]*provider=github[^"]*)"/.exec(page)?.[1] ?? "";
    const toGitHub = await fetch(href.replaceAll("&amp;", "&"), {
      redirect: "manual",
    });
    expect(toGitHub.status).toBe(302);
    const cookie = /^([^;]+)/.exec(
      toGitHub.headers.get("set-cookie") ?? "",
    )?.[1];
    const approved = await fetch(toGitHub.headers.get("location") ?? "", {
      redirect: "manual",
    });
    const toUi = await fetch(approved.headers.get("location") ?? "", {
      redirect: "manual",
      headers: { cookie: cookie ?? "" },
    });
    const back = new URL(toUi.headers.get("location") ?? "");
    expect(back.searchParams.get("code")).toBeTruthy();
    expect(back.searchParams.get("state")).toBe("ui-state");
  });
});
