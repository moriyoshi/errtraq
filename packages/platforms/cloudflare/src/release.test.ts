import { bootstrapProject } from "@moriyoshi/errtraq-core";
import {
  createTestAuth,
  DeterministicIdGen,
  FakeClock,
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { createHandler } from "./app.js";
import { cloudflareApiOptions, cloudflareReleaseOptions } from "./env.js";
import {
  cloudflare,
  configSchema,
  manifest,
  RELEASE_URL_ENV,
} from "./stack.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ZONE = "fedcba9876543210fedcba9876543210";
const exposure = {
  ingest: { hostname: "ingest.example.com", zoneId: ZONE },
  api: { hostname: "api.example.com", zoneId: ZONE },
  release: { hostname: "release.example.com", zoneId: ZONE },
};
const config = (extra: Record<string, unknown> = {}) => ({
  accountId: ACCOUNT,
  roles: ["ingest", "api", "release"],
  exposure,
  ...extra,
});
const parse = (extra: Record<string, unknown> = {}) =>
  configSchema.safeParse(config(extra));

describe("the release role on Cloudflare (R2b)", () => {
  it("opts in, is always served over HTTP and needs a route", () => {
    expect(manifest.supportsRelease).toBe(true);
    expect(manifest.reservedBindings).toContain(RELEASE_URL_ENV);
    const platform = cloudflare(config() as never);
    expect((platform.config as { http: string[] }).http).toEqual([
      "ingest",
      "api",
      "release",
    ]);
    expect(platform.infra.module.outputs).toMatchObject({
      release_url: "string",
    });
    const { release: _release, ...without } = exposure;
    expect(parse({ exposure: without }).success).toBe(false);
    expect(
      JSON.stringify(parse({ exposure: without }).error?.issues),
    ).toContain("exposure.release is required");
    // A route without the role is refused.
    expect(parse({ roles: ["ingest", "api"] }).success).toBe(false);
  });
  it("keeps the release host out of Cloudflare Access", () => {
    const access = {
      kind: "signed",
      preset: "cloudflare-access",
      team: "acme",
      audience: "a".repeat(64),
      grants: [
        {
          claim: "email",
          value: "operator@example.com",
          org: "acme",
          scopes: ["event:read"],
        },
      ],
    };
    expect(
      parse({
        proxyAuth: access,
        exposure: {
          ...exposure,
          release: { hostname: "api.example.com", zoneId: ZONE },
        },
      }).success,
    ).toBe(false);
    expect(parse({ proxyAuth: access }).success).toBe(true);
  });
  it("reads the release origin and the sign-in settings from the delivered variables", () => {
    expect(
      cloudflareApiOptions({
        [RELEASE_URL_ENV]: "https://release.example.com",
      }),
    ).toEqual({ releaseUrl: "https://release.example.com" });
    expect(cloudflareApiOptions({})).toEqual({});
    expect(() =>
      cloudflareApiOptions({ [RELEASE_URL_ENV]: "https://x.test/path" }),
    ).toThrow();
    expect(cloudflareReleaseOptions({})).toEqual({});
  });
  it("serves the release surface and whoami from the release Worker and 404 elsewhere; the API refuses writes", async () => {
    const store = new MemoryActiveStore();
    const blob = new MemoryBlobStore();
    await bootstrapProject({
      store,
      kv: new MemoryKV(new FakeClock()),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "web",
    });
    const ta = await createTestAuth({ now: Math.floor(Date.now() / 1000) });
    const headers = await ta.headers("org", ["release:write", "event:read"]);
    const send = async (
      handler: ReturnType<typeof createHandler>,
      method: string,
      path: string,
      body?: unknown,
    ) =>
      handler.fetch(
        new Request(`https://w.test${path}`, {
          method,
          headers: { ...headers, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const release = createHandler({
      roles: ["release"],
      http: ["release"],
      auth: ta.settings,
      adapters: { store, blob },
    });
    expect((await send(release, "GET", "/api/0/")).status).toBe(200);
    expect(
      (await send(release, "GET", "/api/0/projects/org/web/keys/")).status,
    ).toBe(404);
    expect((await send(release, "POST", "/api/1/envelope/", {})).status).toBe(
      404,
    );
    expect(
      (
        await send(release, "POST", "/api/0/organizations/org/releases/", {
          version: "1.0.0",
          projects: ["web"],
        })
      ).status,
    ).toBe(201);
    expect(() =>
      createHandler({ roles: ["release"], http: ["release"], adapters: {} }),
    ).toThrow("Release adapters are missing");
    // An API Worker without the role in `http` never mounts the surface.
    const none = createHandler({
      roles: ["consumer"],
      http: [],
      adapters: { store, blob },
    });
    expect((await send(none, "GET", "/api/0/")).status).toBe(404);
    // The API names the release origin for writes and keeps the reads.
    const api = createHandler({
      roles: ["api"],
      http: ["api"],
      releaseUrl: "https://release.example.com",
      releaseElsewhere: true,
      auth: ta.settings,
      adapters: { store, blob },
    });
    const refused = await send(
      api,
      "POST",
      "/api/0/organizations/org/releases/",
      {
        version: "1.0.1",
        projects: ["web"],
      },
    );
    expect(refused.status).toBe(404);
    expect(await refused.text()).toContain("https://release.example.com");
    expect(
      (await send(api, "GET", "/api/0/organizations/org/releases/")).status,
    ).toBe(200);
    // releaseElsewhere alone (the origin unknown) refuses too, naming the stack's release endpoint.
    const unnamed = createHandler({
      roles: ["api"],
      http: ["api"],
      releaseElsewhere: true,
      auth: ta.settings,
      adapters: { store, blob },
    });
    expect(
      (
        await send(unnamed, "POST", "/api/0/organizations/org/releases/", {
          version: "1.0.2",
          projects: ["web"],
        })
      ).status,
    ).toBe(404);
    // Without the role the API serves the surface itself.
    const plain = createHandler({
      roles: ["api"],
      http: ["api"],
      auth: ta.settings,
      adapters: { store, blob },
    });
    expect(
      (
        await send(plain, "POST", "/api/0/organizations/org/releases/", {
          version: "1.0.3",
          projects: ["web"],
        })
      ).status,
    ).toBe(201);
  });
});
