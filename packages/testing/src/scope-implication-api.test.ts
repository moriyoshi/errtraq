import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  API_SCOPES,
  type ApiScope,
  bootstrapProject,
  DEFAULT_API_SCOPES,
  parseAuthSettings,
  parseTokenIssuerSettings,
  resolveTokenGrant,
  SCOPE_IMPLICATIONS,
  scopeSatisfied,
} from "@moriyoshi/errtraq-core";
import { createApiApp } from "@moriyoshi/errtraq-http";
import { beforeAll, describe, expect, it } from "vitest";
import { generateKeys, mintToken } from "../../cli/src/token.js";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth, type TestAuth } from "./test-auth.js";

const NEW_SCOPES = ["org:read", "project:read"] as const;
const clock = new FakeClock();
const now = Date.parse(clock.now()) / 1000;
let ta: TestAuth;
beforeAll(async () => {
  ta = await createTestAuth({ now });
});

async function setup() {
  const store = new MemoryActiveStore();
  const boot = await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const app = createApiApp({ store, clock, auth: ta.settings });
  const status = async (
    path: string,
    scopes: readonly string[],
    init: RequestInit = {},
  ) =>
    (
      await app.request(path, {
        ...init,
        headers: {
          ...(await ta.headers("org", scopes)),
          ...(init.headers as object),
        },
      })
    ).status;
  return { app, store, boot, status };
}

const METADATA_READS = [
  ["/api/0/", ["org:read", "project:read"]],
  ["/api/0/organizations", ["org:read"]],
  ["/api/0/organizations/org", ["org:read"]],
  ["/api/0/organizations/org/projects", ["project:read"]],
  ["/api/0/projects/org/project", ["project:read"]],
] as const;
/** Reads that return events, issues, keys or release data keep requiring `event:read`. */
const EVENT_READS = [
  "/api/0/projects/org/project/issues",
  "/api/0/projects/org/project/events",
  "/api/0/projects/org/project/keys",
  "/api/0/organizations/org/issues?project=p",
  "/api/0/organizations/org/releases",
  "/api/0/projects/org/project/releases",
  "/api/0/organizations/org/chunk-upload/",
  "/api/0/issues/1",
];

describe("scope implication table", () => {
  it("lets event:read satisfy the new reads and nothing else", () => {
    expect(SCOPE_IMPLICATIONS).toEqual({
      "event:read": ["org:read", "project:read"],
      "event:write": ["release:write"],
    });
    for (const scope of NEW_SCOPES) {
      expect(scopeSatisfied(["event:read"], scope)).toBe(true);
      expect(scopeSatisfied([scope], scope)).toBe(true);
    }
    expect(scopeSatisfied(["org:read"], "project:read")).toBe(false);
    expect(scopeSatisfied(["project:read"], "org:read")).toBe(false);
    expect(scopeSatisfied(["project:read", "org:read"], "event:read")).toBe(
      false,
    );
    expect(scopeSatisfied(["event:write"], "org:read")).toBe(false);
    expect(scopeSatisfied([], "org:read")).toBe(false);
  });
  it("never implies the erasure or alerts scopes, or any write scope", () => {
    for (const held of API_SCOPES)
      for (const needed of [
        "event:write",
        "erasure:read",
        "erasure:write",
        "alerts:read",
        "alerts:write",
      ] as ApiScope[])
        expect(scopeSatisfied([held], needed)).toBe(held === needed);
  });
  it("never implies project:admin from, or to, any other scope", () => {
    for (const held of API_SCOPES)
      expect(scopeSatisfied([held], "project:admin")).toBe(
        held === "project:admin",
      );
    expect(scopeSatisfied(["project:admin"], "event:write")).toBe(false);
    expect(scopeSatisfied(["project:admin"], "project:read")).toBe(false);
    expect(DEFAULT_API_SCOPES).not.toContain("project:admin");
  });
  it("keeps the default token scopes unchanged", () => {
    expect([...DEFAULT_API_SCOPES]).toEqual(["event:read", "event:write"]);
  });
});

describe("API scope requirements", () => {
  it("serves org and project metadata to a project:read / org:read token only", async () => {
    const { status } = await setup();
    for (const [path, needs] of METADATA_READS) {
      for (const scope of NEW_SCOPES)
        expect(await status(path, [scope]), `${scope} ${path}`).toBe(
          (needs as readonly string[]).includes(scope) ? 200 : 403,
        );
    }
  });
  it("answers 403 to event, issue, key and release reads for a metadata-only token", async () => {
    const { status } = await setup();
    for (const path of EVENT_READS)
      expect(await status(path, ["org:read", "project:read"]), path).toBe(403);
  });
  it("does not let a metadata-only token write", async () => {
    const { status } = await setup();
    expect(
      await status("/api/0/projects/org/project/issues", NEW_SCOPES, {
        method: "PUT",
        body: "{}",
        headers: { "content-type": "application/json" },
      }),
    ).toBe(403);
  });
  it("lets an event:read-only token reach everything it reached before", async () => {
    const { status } = await setup();
    for (const [path] of METADATA_READS)
      expect(await status(path, ["event:read"]), path).toBe(200);
    for (const path of [
      "/api/0/projects/org/project/issues",
      "/api/0/projects/org/project/events",
      "/api/0/projects/org/project/keys",
      "/api/0/organizations/org/releases",
    ])
      expect(await status(path, ["event:read"]), path).toBe(200);
  });
  it("still refuses a write-only token any read outside the release surface", async () => {
    const { status } = await setup();
    // whoami is a release-surface read (sentry-cli checks a CI token with it).
    for (const [path] of METADATA_READS.filter(([p]) => p !== "/api/0/"))
      expect(await status(path, ["event:write"]), path).toBe(403);
    expect(await status("/api/0/", ["event:write"])).toBe(200);
    expect(
      await status("/api/0/projects/org/project/issues", ["event:write"]),
    ).toBe(403);
  });
  it("returns the same bodies whichever scope grants the read", async () => {
    const { app } = await setup();
    const body = async (scopes: string[]) =>
      (
        await app.request("/api/0/projects/org/project", {
          headers: await ta.headers("org", scopes),
        })
      ).json();
    expect(await body(["project:read"])).toEqual(await body(["event:read"]));
  });
  it("keeps the erasure and alerts scopes outside the implication", async () => {
    const { status } = await setup();
    // erasure:read alone is not even a metadata read, and event:read alone is not erasure:read.
    expect(await status("/api/0/projects/org/project", ["erasure:read"])).toBe(
      403,
    );
    expect(
      await status("/api/0/projects/org/project/rules", ["event:read"]),
    ).not.toBe(200);
  });
  it("lets project:admin alone delete the project, and refuses event:write alone", async () => {
    const del = { method: "DELETE" };
    for (const held of [
      ["event:write"],
      ["event:read", "event:write", "release:write"],
      ["project:read"],
    ]) {
      const { status } = await setup();
      expect(await status("/api/0/projects/org/project/", held, del)).toBe(403);
    }
    const { status } = await setup();
    // project:admin alone is no read or other write.
    expect(await status("/api/0/projects/org/project", ["project:admin"])).toBe(
      403,
    );
    expect(
      await status("/api/0/projects/org/project/issues", ["project:admin"], {
        method: "PUT",
        body: "{}",
        headers: { "content-type": "application/json" },
      }),
    ).toBe(403);
    expect(
      await status("/api/0/projects/org/project/", ["project:admin"], del),
    ).toBe(204);
  });
  it("lets a release:write token reach the release surface and nothing else", async () => {
    const { status } = await setup();
    const json = { "content-type": "application/json" };
    expect(await status("/api/0/", ["release:write"])).toBe(200);
    for (const path of [
      "/api/0/organizations/org/releases",
      "/api/0/organizations/org/releases/",
      "/api/0/projects/org/project/releases",
    ])
      expect(await status(path, ["release:write"]), path).toBe(200);
    expect(
      await status("/api/0/organizations/org/releases/", ["release:write"], {
        method: "POST",
        body: JSON.stringify({ version: "1.0.0", projects: ["project"] }),
        headers: json,
      }),
    ).toBe(201);
    expect(
      await status(
        "/api/0/projects/org/project/artifact-bundles/?query=1.0.0",
        ["release:write"],
      ),
    ).toBe(200);
    // Not configured here, but past the scope check.
    expect(
      await status("/api/0/organizations/org/chunk-upload/", ["release:write"]),
    ).toBe(501);
    for (const path of EVENT_READS.filter(
      (p) => !/releases|chunk-upload/.test(p),
    ))
      expect(await status(path, ["release:write"]), path).toBe(403);
    for (const [path] of METADATA_READS.filter(([p]) => p !== "/api/0/"))
      expect(await status(path, ["release:write"]), path).toBe(403);
    expect(
      await status("/api/0/projects/org/project/issues", ["release:write"], {
        method: "PUT",
        body: "{}",
        headers: json,
      }),
    ).toBe(403);
    expect(
      await status("/api/0/projects/org/project/rules", ["release:write"], {
        method: "POST",
        body: "{}",
        headers: json,
      }),
    ).toBe(403);
  });
  it("refuses an errtraq JWT naming an unknown scope", async () => {
    const { status } = await setup();
    expect(
      await status("/api/0/projects/org/project", ["project:read", "admin"]),
    ).toBe(403);
  });
});

describe("grants and minting accept the new scopes", () => {
  const issuer = (scopes: unknown) => ({
    issuers: [
      {
        issuer: "https://issuer.example.test",
        audience: "x",
        grants: [{ claim: "sub", value: "a", org: "o", scopes }],
      },
    ],
  });
  it("accepts org:read and project:read in grants and rejects unknown scopes", () => {
    const parsed = parseAuthSettings(issuer(["org:read", "project:read"]));
    expect(parsed.issuers[0]?.grants?.[0]?.scopes).toEqual([
      "org:read",
      "project:read",
    ]);
    expect(() => parseAuthSettings(issuer(["org:write"]))).toThrow(
      /non-empty subset/,
    );
    expect(() => parseAuthSettings(issuer(["project:read", "x"]))).toThrow(
      /non-empty subset/,
    );
  });
  it("accepts the new scopes in a token issuer client ceiling and narrows to them", () => {
    const jwk = { kty: "EC", crv: "P-256", x: "x", y: "y", kid: "k" };
    const settings = (scopes: unknown) =>
      parseTokenIssuerSettings({
        publicUrl: "https://tokens.example.com",
        clients: [
          {
            id: "ui",
            org: "acme",
            scopes,
            auth: { method: "private_key_jwt", jwks: { keys: [jwk] } },
          },
        ],
      });
    expect(() => settings(["org:read", "project:read"])).not.toThrow();
    expect(() => settings(["org:write"])).toThrow(/scopes/);
    const parsed = settings(["event:read", "org:read", "project:read"]);
    const client = parsed.clients[0] as NonNullable<
      typeof parsed.clients
    >[number];
    expect(resolveTokenGrant(parsed, client, ["project:read"])).toMatchObject({
      ok: true,
      scopes: ["project:read"],
    });
    // A client that lists only event:read may narrow to what it implies, never to anything else.
    const implied = settings(["event:read"]);
    const only = implied.clients[0] as never;
    expect(resolveTokenGrant(implied, only, ["org:read"])).toMatchObject({
      ok: true,
      scopes: ["org:read"],
    });
    expect(
      resolveTokenGrant(implied, only, ["event:read", "project:read"]),
    ).toMatchObject({ ok: true, scopes: ["event:read", "project:read"] });
    for (const outside of [["event:write"], ["alerts:read"], ["nope"]])
      expect(resolveTokenGrant(implied, only, outside)).toMatchObject({
        ok: false,
        error: "invalid_scope",
      });
    // The narrowing never runs the other way: org:read does not reach event:read.
    const metadata = settings(["org:read", "project:read"]);
    expect(
      resolveTokenGrant(metadata, metadata.clients[0] as never, ["event:read"]),
    ).toMatchObject({ ok: false, error: "invalid_scope" });
  });
  it("mints a token with only project:read that the API accepts for project reads only", async () => {
    await mkdir(resolve(".agents-workspace/tmp"), { recursive: true });
    const dir = await mkdtemp(resolve(".agents-workspace/tmp", "scope-test-"));
    try {
      const keys = await generateKeys(join(dir, "keys"));
      const publicSet = JSON.parse(await readFile(keys.publicPath, "utf8"));
      const store = new MemoryActiveStore();
      await bootstrapProject({
        store,
        kv: new MemoryKV(clock),
        ids: new DeterministicIdGen(),
        orgSlug: "org",
        projectSlug: "project",
      });
      const real = createApiApp({
        store,
        clock,
        auth: {
          issuers: [
            {
              preset: "errtraq",
              issuer: "errtraq:demo",
              audience: "errtraq",
              jwks: publicSet,
              algorithms: ["ES256"],
            },
          ],
        },
      });
      const stack = { name: "demo", platform: { config: {} } } as never;
      const minted = await mintToken({
        keyFile: keys.privatePath,
        stack,
        org: "org",
        scopes: ["project:read"],
        now,
      });
      const get = async (path: string) =>
        (
          await real.request(path, {
            headers: { authorization: `Bearer ${minted.token}` },
          })
        ).status;
      expect(await get("/api/0/projects/org/project")).toBe(200);
      expect(await get("/api/0/organizations/org")).toBe(403);
      expect(await get("/api/0/projects/org/project/issues")).toBe(403);
      await expect(
        mintToken({
          keyFile: keys.privatePath,
          stack,
          org: "org",
          scopes: ["org:read", "bogus"],
          now,
        }),
      ).rejects.toThrow(/Unknown scope bogus/);
      await expect(
        mintToken({
          keyFile: keys.privatePath,
          stack,
          org: "org",
          scopes: ["org:read", "project:read"],
          now,
        }),
      ).resolves.toHaveProperty("token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
