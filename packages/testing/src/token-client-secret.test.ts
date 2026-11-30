import { readFileSync } from "node:fs";
import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
  parseTokenIssuerSettings,
} from "@moriyoshi/errtraq-core";
import { createIssuerApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it } from "vitest";
import {
  fetchTokenWithClientSecret,
  generateSecret,
} from "../../cli/src/token.js";

const ORIGIN = "https://tokens.example.com";
const TOKEN_URL = `${ORIGIN}/token`;

/** `errtraq token secret generate` and `token fetch --method client-secret` against the real issuer app. */
describe("client_secret on the CLI", () => {
  async function setup() {
    const { secret, secretHash } = await generateSecret();
    const key = await generateErrtraqKeyPair();
    const signer: PublicKeyTokenSigner = {
      ...(await createJwkTokenSigner(key.privateJwk)),
      publicJwk: key.publicJwks.keys[0],
    };
    const app = createIssuerApp({
      settings: parseTokenIssuerSettings({
        publicUrl: ORIGIN,
        clients: [
          {
            id: "legacy-script",
            org: "org",
            scopes: ["event:read", "event:write"],
            auth: { method: "client_secret", secretHash },
          },
        ],
      }),
      signer,
      issuer: "errtraq:demo",
      audience: "errtraq",
    });
    const fetchFn = ((url: string, init?: RequestInit) =>
      app.request(url, init)) as typeof fetch;
    return { secret, secretHash, fetchFn };
  }

  it("generates a long random secret whose hash the issuer settings accept", async () => {
    const a = await generateSecret();
    const b = await generateSecret();
    expect(a.secret).not.toBe(b.secret);
    expect(a.secret.length).toBeGreaterThanOrEqual(32);
    expect(a.secretHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a.secretHash).not.toContain(a.secret);
  });

  it("fetches a token with the secret read from the environment", async () => {
    const t = await setup();
    const fetched = await fetchTokenWithClientSecret({
      tokenUrl: TOKEN_URL,
      clientId: "legacy-script",
      secretEnv: "ERRTRAQ_CLIENT_SECRET",
      environment: { ERRTRAQ_CLIENT_SECRET: t.secret },
      scopes: ["event:read"],
      fetch: t.fetchFn,
    });
    expect(fetched.scope).toEqual(["event:read"]);
    expect(fetched.token.split(".")).toHaveLength(3);
  });

  it("names a missing variable without a secret, and surfaces a refusal without it", async () => {
    const t = await setup();
    await expect(
      fetchTokenWithClientSecret({
        tokenUrl: TOKEN_URL,
        clientId: "legacy-script",
        secretEnv: "NOPE",
        environment: {},
        fetch: t.fetchFn,
      }),
    ).rejects.toThrow(/NOPE/);
    const wrong = "w".repeat(43);
    const error = await fetchTokenWithClientSecret({
      tokenUrl: TOKEN_URL,
      clientId: "legacy-script",
      secretEnv: "S",
      environment: { S: wrong },
      fetch: t.fetchFn,
    }).catch((e: unknown) => e);
    expect(String(error)).toContain("invalid_client");
    expect(String(error)).not.toContain(wrong);
  });
});

describe("client_secret: structure", () => {
  it("compares hashes with the constant-time helper and never with an equality operator", () => {
    const source = readFileSync(
      new URL("../../http/src/client-auth.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("export function clientSecretAuthenticator");
    const body = source.slice(start);
    expect(body).toContain("timingSafeEqual(");
    // Nothing but the helper compares a hash (comparisons with undefined are presence checks).
    const code = body.replaceAll(/[!=]==\s*undefined/g, "");
    expect(code).not.toMatch(/\b(?:known|presented|matches)\s*[!=]==/);
    expect(code).not.toMatch(/[!=]==\s*(?:known|presented)\b/);
    expect(code).not.toContain("localeCompare");
  });
});
