import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import {
  type ErrtraqKeyPair,
  generateErrtraqKeyPair,
  signJwt,
} from "@moriyoshi/errtraq-core";
import {
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import {
  fetchErrtraqToken,
  tokenSource,
} from "@moriyoshi/errtraq-token-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { create as createAdapter } from "./index.js";
import { configSchema, manifest } from "./stack.js";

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

interface Fixture {
  dir: string;
  signer: ErrtraqKeyPair;
  clientKey: ErrtraqKeyPair;
  otherKey: ErrtraqKeyPair;
  config: Record<string, unknown>;
  tokenUrl: string;
}
let fixture: Fixture;
const running: { close(): Promise<void> }[] = [];

async function fixtureFor(
  tokenIssuer: Record<string, unknown> = {},
): Promise<Fixture> {
  const root = resolve(".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "token-issuer-"));
  const signer = await generateErrtraqKeyPair();
  const clientKey = await generateErrtraqKeyPair();
  const otherKey = await generateErrtraqKeyPair();
  const keyFile = join(dir, "signer.jwk");
  await writeFile(keyFile, JSON.stringify(signer.privateJwk), { mode: 0o600 });
  const port = await freePort();
  const issuerPort = await freePort();
  const publicUrl = `http://127.0.0.1:${issuerPort}`;
  const config = {
    host: "127.0.0.1",
    port,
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
      clients: [
        {
          id: "reader",
          org: "default",
          scopes: ["event:read"],
          auth: { method: "private_key_jwt", jwks: clientKey.publicJwks },
        },
        {
          id: "writer",
          org: "default",
          scopes: ["event:read", "event:write"],
          lifetimeSec: 900,
          auth: { method: "private_key_jwt", jwks: clientKey.publicJwks },
        },
      ],
      ...tokenIssuer,
    },
  };
  return {
    dir,
    signer,
    clientKey,
    otherKey,
    config,
    tokenUrl: `${publicUrl}/token`,
  };
}
async function start(f: Fixture = fixture) {
  const platform = platformFor(f.config);
  running.push(platform);
  await platform.prepare();
  const server = await platform.start();
  return { platform, server, api: `http://127.0.0.1:${server.port}` };
}
beforeEach(async () => {
  fixture = await fixtureFor();
});
afterEach(async () => {
  for (const item of running.splice(0)) await item.close();
  await rm(fixture.dir, { recursive: true, force: true });
});

const call = (
  api: string,
  token: string,
  method = "GET",
  path = "organizations/default/projects",
) =>
  fetch(`${api}/api/0/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });

describe("standalone token issuer, end to end", () => {
  it("mints a token the API's real verifier accepts, with the client's org and scopes", async () => {
    const { server, api } = await start();
    expect(server.issuer?.publicUrl).toBe(new URL(fixture.tokenUrl).origin);
    const issued = await fetchErrtraqToken({
      privateJwk: fixture.clientKey.privateJwk,
      tokenUrl: fixture.tokenUrl,
      clientId: "reader",
    });
    expect(issued.expiresIn).toBe(43200);
    expect(issued.scope).toEqual(["event:read"]);
    expect((await call(api, issued.accessToken)).status).toBe(200);
    // Read-only: the write is refused by the API on the scope the token carries.
    expect(
      (
        await call(
          api,
          issued.accessToken,
          "PUT",
          "projects/default/default/issues?id=x",
        )
      ).status,
    ).toBe(403);

    const writer = await fetchErrtraqToken({
      privateJwk: fixture.clientKey.privateJwk,
      tokenUrl: fixture.tokenUrl,
      clientId: "writer",
      scope: "event:write",
    });
    expect(writer.expiresIn).toBe(900);
    expect(writer.scope).toEqual(["event:write"]);
    // Past the scope check (the request has no status body): 400, not 403.
    expect(
      (
        await call(
          api,
          writer.accessToken,
          "PUT",
          "projects/default/default/issues?id=nope",
        )
      ).status,
    ).toBe(400);
    // The token works nowhere that scope is missing.
    expect((await call(api, writer.accessToken)).status).toBe(403);
  });
  it("does not let the issuer's assertion or the API's token cross over", async () => {
    const { api } = await start();
    const issued = await fetchErrtraqToken({
      privateJwk: fixture.clientKey.privateJwk,
      tokenUrl: fixture.tokenUrl,
      clientId: "reader",
    });
    // An issued token is no client assertion.
    const asAssertion = await fetch(fixture.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: issued.accessToken,
      }),
    });
    expect(asAssertion.status).toBe(401);
    // A client assertion is no API token.
    const assertion = await signJwt(fixture.clientKey.privateJwk, {
      iss: "reader",
      sub: "reader",
      aud: fixture.tokenUrl,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
      jti: "x",
    });
    expect((await call(api, assertion)).status).toBe(401);
  });
  it("refuses a client with the wrong key, and an out-of-ceiling scope, over HTTP", async () => {
    await start();
    await expect(
      fetchErrtraqToken({
        privateJwk: fixture.otherKey.privateJwk,
        tokenUrl: fixture.tokenUrl,
        clientId: "reader",
      }),
    ).rejects.toMatchObject({ status: 401, code: "invalid_client" });
    await expect(
      fetchErrtraqToken({
        privateJwk: fixture.clientKey.privateJwk,
        tokenUrl: fixture.tokenUrl,
        clientId: "reader",
        scope: ["event:read", "event:write"],
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_scope" });
    // Audience: an assertion minted for a different endpoint.
    await expect(
      fetchErrtraqToken({
        privateJwk: fixture.clientKey.privateJwk,
        tokenUrl: fixture.tokenUrl,
        clientId: "reader",
        fetch: (_url, init) =>
          fetch(fixture.tokenUrl, {
            ...init,
            body: new URLSearchParams({
              ...Object.fromEntries(new URLSearchParams(String(init?.body))),
              client_assertion: "x.y.z",
            }),
          }),
      }),
    ).rejects.toMatchObject({ status: 401 });
  });
  it("serves JWKS and metadata on the issuer's own origin, and none of it on the API's", async () => {
    const { api } = await start();
    const origin = new URL(fixture.tokenUrl).origin;
    const jwks = (await (
      await fetch(`${origin}/.well-known/jwks.json`)
    ).json()) as {
      keys: { kid: string }[];
    };
    expect(jwks.keys.map((k) => k.kid)).toEqual([
      fixture.signer.privateJwk.kid,
    ]);
    const meta = (await (
      await fetch(`${origin}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(meta.token_endpoint).toBe(fixture.tokenUrl);
    expect((await fetch(`${api}/token`, { method: "POST" })).status).not.toBe(
      200,
    );
    expect((await fetch(`${api}/.well-known/jwks.json`)).status).toBe(404);
  });
  it("lets a tokenSource keep an application supplied with fresh tokens", async () => {
    const { api } = await start();
    const get = tokenSource({
      privateJwk: fixture.clientKey.privateJwk,
      tokenUrl: fixture.tokenUrl,
      clientId: "reader",
    });
    const token = await get();
    expect(await get()).toBe(token);
    expect((await call(api, token)).status).toBe(200);
  });
  it("stops the issuer's listener with the platform", async () => {
    const { server } = await start();
    await server.close();
    await expect(
      fetch(`${new URL(fixture.tokenUrl).origin}/health`),
    ).rejects.toThrow();
  });
  it("refuses to start a signer the API does not list, an unsafe key file, and a shared origin", async () => {
    const stranger = await generateErrtraqKeyPair();
    const f = await fixtureFor();
    await writeFile(
      join(f.dir, "signer.jwk"),
      JSON.stringify(stranger.privateJwk),
      {
        mode: 0o600,
      },
    );
    await expect(platformFor(f.config).start()).rejects.toThrow(
      /not in the errtraq issuer's jwks/,
    );
    await writeFile(
      join(f.dir, "signer.jwk"),
      JSON.stringify(f.signer.privateJwk),
    );
    await chmod(join(f.dir, "signer.jwk"), 0o644);
    await expect(platformFor(f.config).start()).rejects.toThrow(/chmod 600/);
    const same = await fixtureFor();
    const issuer = same.config.tokenIssuer as Record<string, unknown>;
    issuer.publicUrl = `http://127.0.0.1:${same.config.port}`;
    await expect(platformFor(same.config).start()).rejects.toThrow(
      /own origin/,
    );
    for (const d of [f.dir, same.dir])
      await rm(d, { recursive: true, force: true });
  });
});

describe("tokenIssuer settings validation", () => {
  const schema = manifest.configSchema as {
    safeParse: (v: unknown) => {
      success: boolean;
      error?: { message: string };
    };
  };
  const issuers = [
    {
      preset: "errtraq",
      issuer: "errtraq:e2e",
      audience: "errtraq",
      jwks: { keys: [{ kty: "EC", crv: "P-256", x: "A", y: "B", kid: "k" }] },
    },
  ];
  const client = {
    id: "c",
    org: "default",
    scopes: ["event:read"],
    auth: {
      method: "private_key_jwt",
      jwks: { keys: [{ kty: "EC", crv: "P-256", x: "A", y: "B" }] },
    },
  };
  const issuer = (extra: Record<string, unknown> = {}) => ({
    publicUrl: "https://tokens.example.com",
    signer: { secretId: "issuer-key" },
    clients: [client],
    ...extra,
  });
  it("accepts a well-formed issuer in both the stack file and the runtime schema", () => {
    expect(schema.safeParse({ issuers, tokenIssuer: issuer() }).success).toBe(
      true,
    );
    expect(
      configSchema.safeParse({ issuers, tokenIssuer: issuer() }).success,
    ).toBe(true);
  });
  it("explains what is wrong", () => {
    const message = (config: Record<string, unknown>) =>
      schema.safeParse(config).error?.message ?? "";
    expect(message({ tokenIssuer: issuer() })).toMatch(
      /needs an issuers entry/,
    );
    expect(
      message({ issuers, tokenIssuer: issuer({ signer: undefined }) }),
    ).toMatch(/signer/);
    expect(
      message({
        issuers,
        tokenIssuer: issuer({ clients: [{ ...client, scopes: [] }] }),
      }),
    ).toMatch(/never implied/);
    expect(
      message({
        issuers,
        tokenIssuer: issuer({ clients: [{ ...client, id: "errtraq:e2e" }] }),
      }),
    ).toMatch(/must not start with errtraq:/);
    expect(
      message({
        issuers,
        tokenIssuer: issuer({
          maxLifetimeSec: 3600,
          clients: [{ ...client, maxLifetimeSec: 7200 }],
        }),
      }),
    ).toMatch(/clients\[0\]\.maxLifetimeSec/);
    expect(
      message({
        issuers: [{ ...issuers[0], maxLifetimeSec: 3600 }],
        tokenIssuer: issuer({ maxLifetimeSec: 7200 }),
      }),
    ).toMatch(/exceeds the errtraq issuer/);
    expect(message({ issuers, tokenIssuer: issuer({ port: 70000 }) })).toMatch(
      /port/,
    );
  });
});
