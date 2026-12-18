import { bootstrapProject } from "@moriyoshi/errtraq-core";
import { createApiApp, createReleaseApp } from "@moriyoshi/errtraq-http";
import { beforeAll, describe, expect, it } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore, MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";
import { createTestAuth, type TestAuth } from "./test-auth.js";

const clock = new FakeClock();
let ta: TestAuth;
beforeAll(async () => {
  ta = await createTestAuth({ now: Date.parse(clock.now()) / 1000 });
});

async function setup(
  releaseUrl?: string,
  releaseElsewhere?: boolean,
  releaseUnavailable?: boolean,
) {
  const store = new MemoryActiveStore();
  const ids = new DeterministicIdGen();
  await bootstrapProject({
    store,
    kv: new MemoryKV(clock),
    ids,
    orgSlug: "org",
    projectSlug: "project",
  });
  const base = { store, clock, blobs: new MemoryBlobStore(), ids };
  const release = createReleaseApp({ ...base, auth: ta.settings });
  const api = createApiApp({
    ...base,
    auth: ta.settings,
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(releaseElsewhere ? { releaseElsewhere } : {}),
    ...(releaseUnavailable ? { releaseUnavailable } : {}),
  });
  const call = async (
    app: {
      request: (p: string, i?: RequestInit) => Response | Promise<Response>;
    },
    path: string,
    scopes: readonly string[],
    init: RequestInit = {},
  ) =>
    app.request(path, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(await ta.headers("org", scopes)),
      },
    });
  return { release, api, call };
}

const POST_RELEASE = {
  method: "POST",
  body: JSON.stringify({ version: "1.0.0", projects: ["project"] }),
};

describe("createReleaseApp", () => {
  it("serves the release surface to a release:write-only token", async () => {
    const { release, call } = await setup();
    const scopes = ["release:write"];
    expect((await call(release, "/api/0/", scopes)).status).toBe(200);
    expect(
      (
        await call(
          release,
          "/api/0/organizations/org/releases/",
          scopes,
          POST_RELEASE,
        )
      ).status,
    ).toBe(201);
    expect(
      (await call(release, "/api/0/organizations/org/releases/", scopes))
        .status,
    ).toBe(200);
    expect(
      (await call(release, "/api/0/organizations/org/chunk-upload/", scopes))
        .status,
    ).toBe(200);
    expect(
      (
        await call(
          release,
          "/api/0/projects/org/project/artifact-bundles/?query=1.0.0",
          scopes,
        )
      ).status,
    ).toBe(200);
  });
  it("answers every other path 404 in the API's error shape, before authentication", async () => {
    const { release, call } = await setup();
    for (const path of [
      "/api/0/organizations",
      "/api/0/organizations/org",
      "/api/0/projects/org/project/issues",
      "/api/0/issues/1",
      "/health",
      "/",
    ]) {
      const response = await call(release, path, ["event:read", "event:write"]);
      expect(response.status, path).toBe(404);
      expect(await response.json(), path).toEqual({ detail: "Not found" });
    }
    // Unauthenticated: the same 404, not a 401, so the surface is not probed through it.
    expect(
      (await release.request("/api/0/projects/org/project/issues")).status,
    ).toBe(404);
  });
  it("still authenticates the surface it serves", async () => {
    const { release, call } = await setup();
    expect(
      (await release.request("/api/0/organizations/org/releases/")).status,
    ).toBe(401);
    // A read-only token cannot write.
    expect(
      (
        await call(
          release,
          "/api/0/organizations/org/releases/",
          ["event:read"],
          POST_RELEASE,
        )
      ).status,
    ).toBe(403);
  });
});

describe("createApiApp with releaseUnavailable", () => {
  const scopes = ["event:read", "event:write", "release:write"];
  it("answers release-surface writes 503 saying the release role is needed", async () => {
    const { api, call } = await setup(undefined, false, true);
    for (const [path, init] of [
      ["/api/0/organizations/org/releases/", POST_RELEASE],
      [
        "/api/0/organizations/org/chunk-upload/",
        { method: "POST", body: "{}" },
      ],
      [
        "/api/0/organizations/org/artifactbundle/assemble/",
        { method: "POST", body: "{}" },
      ],
      [
        "/api/0/projects/org/project/artifact-bundles/?bundleId=x",
        { method: "DELETE" },
      ],
    ] as const) {
      const response = await call(api, path, scopes, init);
      expect(response.status, path).toBe(503);
      expect(((await response.json()) as { detail: string }).detail).toContain(
        "release role",
      );
    }
  });
  it("keeps reads and whoami working", async () => {
    const { api, call } = await setup(undefined, false, true);
    expect(
      (await call(api, "/api/0/organizations/org/releases/", ["event:read"]))
        .status,
    ).toBe(200);
    expect((await call(api, "/api/0/", ["release:write"])).status).toBe(200);
  });
  it("is off by default: the API serves release writes itself", async () => {
    const { api, call } = await setup();
    expect(
      (
        await call(
          api,
          "/api/0/organizations/org/releases/",
          ["release:write"],
          POST_RELEASE,
        )
      ).status,
    ).toBe(201);
  });
  it("leaves the 403 of a deployed release role unchanged", async () => {
    const { api, call } = await setup(
      "https://release.example.com",
      true,
      true,
    );
    const response = await call(
      api,
      "/api/0/organizations/org/releases/",
      scopes,
      POST_RELEASE,
    );
    expect(response.status).toBe(403);
    expect(((await response.json()) as { detail: string }).detail).toContain(
      "https://release.example.com",
    );
  });
});

describe("createApiApp with releaseUrl", () => {
  const url = "https://release.example.com";
  it("refuses writes on the release surface naming the release origin", async () => {
    const { api, call } = await setup(url);
    const scopes = ["event:read", "event:write", "release:write"];
    for (const [path, init] of [
      ["/api/0/organizations/org/releases/", POST_RELEASE],
      [
        "/api/0/organizations/org/chunk-upload/",
        { method: "POST", body: "{}" },
      ],
      [
        "/api/0/organizations/org/artifactbundle/assemble/",
        { method: "POST", body: "{}" },
      ],
      [
        "/api/0/projects/org/project/artifact-bundles/?bundleId=x",
        { method: "DELETE" },
      ],
      [
        "/api/0/organizations/org/releases/1.0.0/",
        { method: "PUT", body: "{}" },
      ],
    ] as const) {
      const response = await call(api, path, scopes, init);
      expect(response.status, path).toBe(403);
      const body = (await response.json()) as { detail: string };
      expect(body.detail, path).toContain(url);
    }
  });
  it("keeps reads, whoami and non-release writes working", async () => {
    const { api, call } = await setup(url);
    expect(
      (await call(api, "/api/0/organizations/org/releases/", ["event:read"]))
        .status,
    ).toBe(200);
    expect((await call(api, "/api/0/", ["release:write"])).status).toBe(200);
    expect(
      (
        await call(api, "/api/0/projects/org/project/rules", ["event:write"], {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).not.toBe(404);
  });
  it("refuses release writes when the role is deployed but its URL is unknown", async () => {
    const { api, call } = await setup(undefined, true);
    const response = await call(
      api,
      "/api/0/organizations/org/chunk-upload/",
      ["event:write"],
      { method: "POST", body: "{}" },
    );
    expect(response.status).toBe(403);
    expect(((await response.json()) as { detail: string }).detail).toContain(
      "release endpoint",
    );
    expect(
      (await call(api, "/api/0/organizations/org/releases/", ["event:read"]))
        .status,
    ).toBe(200);
  });
  it("serves release writes itself when no release origin is set", async () => {
    const { api, call } = await setup();
    expect(
      (
        await call(
          api,
          "/api/0/organizations/org/releases/",
          ["release:write"],
          POST_RELEASE,
        )
      ).status,
    ).toBe(201);
  });
});
