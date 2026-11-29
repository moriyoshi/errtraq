import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  bootstrapProject,
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
} from "@moriyoshi/errtraq-core";
import { createApiApp, createIssuerApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import { fetchToken, generateKeys } from "../../cli/src/token.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const ORIGIN = "https://tokens.example.com";
const TOKEN_URL = `${ORIGIN}/token`;

/** `errtraq token fetch` against the real issuer app (in process) and the real API verifier. */
describe("errtraq token fetch", () => {
  async function setup() {
    const root = resolve(".agents-workspace/tmp");
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "token-fetch-"));
    const clientKeys = await generateKeys(join(dir, "client"));
    const clientPublic = JSON.parse(
      await (await import("node:fs/promises")).readFile(
        clientKeys.publicPath,
        "utf8",
      ),
    );
    const signerKey = await generateErrtraqKeyPair();
    const signer: PublicKeyTokenSigner = {
      ...(await createJwkTokenSigner(signerKey.privateJwk)),
      publicJwk: signerKey.publicJwks.keys[0],
    };
    const clock = new FakeClock();
    const now = () => Math.floor(Date.parse(clock.now()) / 1000);
    const issuer = createIssuerApp({
      settings: parseTokenIssuerSettings({
        publicUrl: ORIGIN,
        clients: [
          {
            id: "release-bot",
            org: "org",
            scopes: ["event:read", "event:write"],
            auth: { method: "private_key_jwt", jwks: clientPublic },
          },
        ],
      }),
      signer,
      issuer: "errtraq:demo",
      audience: "errtraq",
      now,
    });
    const store = new MemoryActiveStore();
    await bootstrapProject({
      store,
      kv: new MemoryKV(clock),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "project",
    });
    const api = createApiApp({
      store,
      clock,
      auth: {
        issuers: [
          {
            preset: "errtraq",
            issuer: "errtraq:demo",
            audience: "errtraq",
            jwks: signerKey.publicJwks,
            algorithms: ["ES256"],
          },
        ],
      },
    });
    const fetchFn = ((url: string, init: RequestInit) =>
      issuer.request(new URL(url).pathname, init)) as typeof fetch;
    return { dir, clientKeys, clientPublic, api, fetchFn, now };
  }

  it("fetches a token the API accepts, with the requested scopes, from a key file", async () => {
    const t = await setup();
    try {
      const fetched = await fetchToken({
        keyFile: t.clientKeys.privatePath,
        tokenUrl: TOKEN_URL,
        clientId: "release-bot",
        scopes: ["event:read"],
        fetch: t.fetchFn,
        now: () => t.now() * 1000,
      });
      expect(fetched.scope).toEqual(["event:read"]);
      expect(fetched.token.split(".")).toHaveLength(3);
      expect(fetched.expiresAt).toBe(
        new Date((t.now() + 43200) * 1000).toISOString(),
      );
      const whoami = await t.api.request("/api/0/", {
        headers: { authorization: `Bearer ${fetched.token}` },
      });
      expect(whoami.status).toBe(200);
      expect(await whoami.json()).toMatchObject({
        auth: { scopes: ["event:read"] },
        user: { id: "client:release-bot" },
      });
    } finally {
      await rm(t.dir, { recursive: true, force: true });
    }
  });
  it("signs with a supplied signer, and surfaces the issuer's refusal without the assertion", async () => {
    const t = await setup();
    try {
      const { privateJwk } = await generateErrtraqKeyPair();
      const signer = await createJwkTokenSigner(privateJwk);
      const refused = await fetchToken({
        signer,
        tokenUrl: TOKEN_URL,
        clientId: "release-bot",
        fetch: t.fetchFn,
        now: () => t.now() * 1000,
      }).catch((error: unknown) => error as Error);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toMatch(/401 invalid_client/);
      expect((refused as Error).message).not.toContain(".");
      await expect(
        fetchToken({
          keyFile: t.clientKeys.privatePath,
          tokenUrl: TOKEN_URL,
          clientId: "release-bot",
          scopes: ["erasure:write"],
          fetch: t.fetchFn,
          now: () => t.now() * 1000,
        }),
      ).rejects.toThrow(/400 invalid_scope/);
    } finally {
      await rm(t.dir, { recursive: true, force: true });
    }
  });
  it("refuses a key file other users can read", async () => {
    const t = await setup();
    try {
      await chmod(t.clientKeys.privatePath, 0o644);
      await expect(
        fetchToken({
          keyFile: t.clientKeys.privatePath,
          tokenUrl: TOKEN_URL,
          clientId: "release-bot",
          fetch: t.fetchFn,
        }),
      ).rejects.toThrow(/readable by other users/);
    } finally {
      await rm(t.dir, { recursive: true, force: true });
    }
  });
});
