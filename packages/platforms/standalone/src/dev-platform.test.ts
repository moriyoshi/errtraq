import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import {
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { create as createAdapter } from "./index.js";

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
async function challengeOf(verifier: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
const platformFor = (config: Record<string, unknown>) =>
  createAdapter({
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

describe("errtraq dev: development issuer and minted JWT", () => {
  it("signs in through the built-in issuer and accepts the minted JWT", async () => {
    const root = resolve(".agents-workspace/tmp");
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "dev-platform-"));
    const port = await freePort();
    const platform = platformFor({ port, tokenDirectory: dir });
    try {
      const prepared = await platform.prepare({ dev: true });
      expect(prepared.dev?.signInUrl).toBe("http://localhost:5173/login");
      expect((await stat(join(dir, "dev-oidc-key.jwk"))).mode & 0o777).toBe(
        0o600,
      );
      const server = await platform.start();
      const base = `http://127.0.0.1:${server.port}`;
      const whoami = (token: string) =>
        fetch(`${base}/api/0/`, {
          headers: { authorization: `Bearer ${token}` },
        });

      // The JWT `errtraq dev` prints works for CLI use.
      const cli = await whoami(prepared.dev?.token ?? "");
      expect(cli.status).toBe(200);
      expect(await cli.json()).toMatchObject({
        errtraq: { principal: { kind: "errtraq" } },
      });

      // The UI's flow: discovery, authorize (PKCE), token, then the API with the result.
      const issuer = prepared.dev?.issuer ?? "";
      const doc = (await (
        await fetch(`${issuer}/.well-known/openid-configuration`)
      ).json()) as { authorization_endpoint: string; token_endpoint: string };
      // The server itself, and the UI's dev (5173) and preview (4173) servers, are UI origins
      // under every loopback name; others are not.
      const corsFor = async (origin: string) =>
        (
          await fetch(`${issuer}/.well-known/openid-configuration`, {
            headers: { origin },
          })
        ).headers.get("access-control-allow-origin");
      expect(await corsFor("http://localhost:5173")).toBe(
        "http://localhost:5173",
      );
      expect(await corsFor("http://127.0.0.1:4173")).toBe(
        "http://127.0.0.1:4173",
      );
      for (const alias of [
        `http://localhost:${server.port}`,
        `http://[::1]:${server.port}`,
        "http://[::1]:5173",
      ])
        expect(await corsFor(alias)).toBe(alias);
      expect(await corsFor("http://localhost:9999")).toBeNull();
      expect(await corsFor("http://example.com:5173")).toBeNull();
      const verifier = "k".repeat(64);
      const redirectUri = "http://localhost:5173/auth/callback";
      const authorize = new URL(doc.authorization_endpoint);
      for (const [k, v] of Object.entries({
        response_type: "code",
        client_id: "errtraq-dev",
        redirect_uri: redirectUri,
        state: "s",
        nonce: "n",
        code_challenge: await challengeOf(verifier),
        code_challenge_method: "S256",
      }))
        authorize.searchParams.set(k, v);
      const redirect = await fetch(authorize, { redirect: "manual" });
      expect(redirect.status).toBe(302);
      const code =
        new URL(redirect.headers.get("location") ?? "").searchParams.get(
          "code",
        ) ?? "";
      const exchanged = await fetch(doc.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: "errtraq-dev",
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      });
      const { access_token: access } = (await exchanged.json()) as {
        access_token: string;
      };
      const signedIn = await whoami(access);
      expect(signedIn.status).toBe(200);
      expect(await signedIn.json()).toMatchObject({
        user: { id: "dev-user", name: "Local developer" },
        errtraq: { principal: { kind: "oidc" } },
      });
      // A token from a different dev key set (another data directory) is refused.
      expect((await whoami(`${access.slice(0, -4)}AAAA`)).status).toBe(401);
      await server.close();
    } finally {
      await platform.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the minted JWT but drops the sign-in issuer when the binding is not safe, and refuses devIssuer there", async () => {
    const root = resolve(".agents-workspace/tmp");
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "dev-platform-"));
    try {
      const platform = platformFor({ port: 0, tokenDirectory: dir });
      const prepared = await platform.prepare({ dev: true });
      expect(prepared.dev?.token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
      expect(prepared.dev?.signInUrl).toBeUndefined();
      expect(prepared.dev?.issuerDisabled).toMatch(/fixed port/);
      const server = await platform.start();
      const missing = await fetch(
        `http://127.0.0.1:${server.port}/_dev/oidc/jwks`,
      );
      expect(missing.status).toBe(404);
      await server.close();
      await platform.close();
      expect(() =>
        platformFor({ host: "0.0.0.0", devIssuer: true, tokenDirectory: dir }),
      ).toThrow(/loopback/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("builds Link headers on publicUrl, not the request URL, since ingest and API share it", async () => {
    const root = resolve(".agents-workspace/tmp");
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "dev-platform-"));
    try {
      // `prepare` bootstraps `default/default`, the org the minted JWT belongs to.
      const platform = platformFor({
        port: 0,
        tokenDirectory: dir,
        publicUrl: "https://errors.example",
      });
      const prepared = await platform.prepare({ dev: true });
      const server = await platform.start();
      try {
        const res = await fetch(
          `http://127.0.0.1:${server.port}/api/0/projects/default/default/issues/?limit=1`,
          { headers: { authorization: `Bearer ${prepared.dev?.token ?? ""}` } },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("link")).toContain(
          "<https://errors.example/api/0/projects/default/default/issues/?limit=1>",
        );
      } finally {
        await server.close();
        await platform.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
