import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import {
  bootstrapProject,
  ConsumerService,
  WebCryptoIdGen,
} from "@moriyoshi/errtraq-core";
import { createApiApp, createReleaseApp } from "@moriyoshi/errtraq-http";
import {
  createTestAuth,
  FakeClock,
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
} from "@moriyoshi/errtraq-testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Opt-in: set ERRTRAQ_SENTRY_CLI to a sentry-cli executable (or `sentry-cli` on PATH) to run the
 * real client against the API app on a loopback port. It never leaves the machine.
 */
const cli = process.env.ERRTRAQ_SENTRY_CLI;
const run = promisify(execFile);

describe.skipIf(!cli)("sentry-cli against the API app", () => {
  const store = new MemoryActiveStore();
  const blobs = new MemoryBlobStore();
  let server: ReturnType<typeof serve>;
  let dir: string;
  let env: Record<string, string>;
  let projectId: string;
  let token: string;
  let publicApi: ReturnType<typeof createApiApp>;

  beforeAll(async () => {
    const clock = new FakeClock();
    const boot = await bootstrapProject({
      store,
      kv: new MemoryKV(clock),
      ids: new WebCryptoIdGen(),
      orgSlug: "org",
      projectSlug: "project",
    });
    projectId = boot.project.id;
    // The JWT is an errtraq-signed token minted for the API's clock; sentry-cli sends it as is.
    const ta = await createTestAuth({ now: Date.parse(clock.now()) / 1000 });
    token = await ta.mint("org", ["event:read", "event:write"]);
    const app = createApiApp({ store, clock, blobs, auth: ta.settings });
    publicApi = app;
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    dir = await mkdtemp(join(tmpdir(), "errtraq-sentry-cli-"));
    env = {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      SENTRY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      SENTRY_AUTH_TOKEN: token,
      SENTRY_ORG: "org",
      SENTRY_PROJECT: "project",
      SENTRY_DISABLE_UPDATE_CHECK: "1",
    };
    await mkdir(join(dir, "dist"));
    await writeFile(
      join(dir, "dist", "app.js"),
      "console.log('hi');\n//# sourceMappingURL=app.js.map\n",
    );
    await writeFile(
      join(dir, "dist", "app.js.map"),
      JSON.stringify({
        version: 3,
        file: "app.js",
        sources: ["src/app.ts"],
        sourcesContent: ["console.log('hi');"],
        names: [],
        mappings: "AAAA",
      }),
    );
  });
  afterAll(async () => {
    server?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const sentry = (...args: string[]) =>
    run(cli as string, args, { env, cwd: dir, timeout: 60_000 });

  it("creates, uploads, finalizes and lists a release", async () => {
    await sentry("releases", "new", "v1");
    await sentry("sourcemaps", "inject", "dist");
    const injected = await readFile(join(dir, "dist", "app.js"), "utf8");
    const debugId = /debugId=([0-9a-f-]{36})/.exec(injected)?.[1];
    expect(debugId).toBeTruthy();
    await sentry("sourcemaps", "upload", "--release", "v1", "dist");
    const bundle = await store.releases.findBundleByDebugId(
      projectId as never,
      debugId as string,
    );
    expect(bundle?.state).toBe("active");
    // Uploading the same build again is a no-op rather than a debug ID conflict.
    await sentry("sourcemaps", "upload", "--release", "v1", "dist");
    await sentry("releases", "finalize", "v1");
    await sentry("deploys", "new", "--release", "v1", "-e", "production");
    const listed = await sentry("releases", "list");
    expect(listed.stdout).toContain("v1");
    await symbolicates(debugId as string, injected);
    expect(
      (await store.releases.getReleaseByVersion(projectId as never, "v1"))
        ?.finalizedAt,
    ).toBeTruthy();
  });

  /** A minified-stack event processed by the consumer comes back symbolicated through the API. */
  async function symbolicates(debugId: string, injected: string) {
    // `inject` prepends a snippet and shifts the map, so locate the original code in the file.
    const lines = injected.split("\n");
    const lineIndex = lines.findIndex((line) =>
      line.includes("console.log('hi')"),
    );
    expect(lineIndex).toBeGreaterThanOrEqual(0);
    const column = (lines[lineIndex] ?? "").indexOf("console.log('hi')");
    const eventId = "0123456789abcdef0123456789abcdef";
    const script = "https://example.com/dist/app.js";
    const event = {
      event_id: eventId,
      platform: "javascript",
      exception: {
        values: [
          {
            type: "Error",
            value: "boom",
            stacktrace: {
              frames: [
                {
                  abs_path: script,
                  filename: "/dist/app.js",
                  function: "?",
                  lineno: lineIndex + 1,
                  colno: column + 1,
                  in_app: true,
                },
              ],
            },
          },
        ],
      },
      debug_meta: {
        images: [{ type: "sourcemap", code_file: script, debug_id: debugId }],
      },
    };
    const blobKey = `envelopes/${projectId}/e2e`;
    await blobs.put(
      blobKey,
      new TextEncoder().encode(
        `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}\n`,
      ),
    );
    const consumer = new ConsumerService({
      store,
      blobs,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const result = await consumer.handle([
      {
        id: "e2e",
        topic: "ingest",
        attempt: 1,
        message: {
          key: eventId,
          body: {
            projectId,
            blobKey,
            receivedAt: new Date().toISOString(),
          },
        },
      },
    ]);
    expect(result).toEqual([{ deliveryId: "e2e", action: "ack" }]);
    const response = await publicApi.request(
      `http://errtraq.test/api/0/projects/org/project/events/${eventId}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(response.status).toBe(200);
    const body = JSON.stringify(await response.json());
    expect(body).toContain("src/app.ts");
    expect(body).toContain("console.log('hi');");
    expect(body).toContain('"symbolicated":true');
  }
});

/**
 * The `release` role: `createReleaseApp` on its own origin with a token that carries only
 * `release:write` (a CI token), and an API app that refuses the same upload and names that origin.
 */
describe.skipIf(!cli)("sentry-cli against the release app", () => {
  const store = new MemoryActiveStore();
  const blobs = new MemoryBlobStore();
  const servers: ReturnType<typeof serve>[] = [];
  let dir: string;
  let projectId: string;
  let releaseEnv: Record<string, string>;
  let apiEnv: Record<string, string>;
  let releaseUrl: string;
  let debugId: string;

  const listen = async (app: {
    fetch: Parameters<typeof serve>[0]["fetch"];
  }) => {
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    servers.push(server);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    const clock = new FakeClock();
    const boot = await bootstrapProject({
      store,
      kv: new MemoryKV(clock),
      ids: new WebCryptoIdGen(),
      orgSlug: "org",
      projectSlug: "project",
    });
    projectId = boot.project.id;
    const ta = await createTestAuth({ now: Date.parse(clock.now()) / 1000 });
    const releaseToken = await ta.mint("org", ["release:write"]);
    const apiToken = await ta.mint("org", ["event:read", "event:write"]);
    const common = { store, clock, blobs, auth: ta.settings };
    releaseUrl = await listen(createReleaseApp(common));
    const apiOrigin = await listen(
      createApiApp({ ...common, releaseElsewhere: true, releaseUrl }),
    );
    dir = await mkdtemp(join(tmpdir(), "errtraq-sentry-cli-release-"));
    const base = {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      SENTRY_ORG: "org",
      SENTRY_PROJECT: "project",
      SENTRY_DISABLE_UPDATE_CHECK: "1",
    };
    releaseEnv = {
      ...base,
      SENTRY_URL: releaseUrl,
      SENTRY_AUTH_TOKEN: releaseToken,
    };
    apiEnv = { ...base, SENTRY_URL: apiOrigin, SENTRY_AUTH_TOKEN: apiToken };
    await mkdir(join(dir, "dist"));
    await writeFile(
      join(dir, "dist", "app.js"),
      "console.log('hi');\n//# sourceMappingURL=app.js.map\n",
    );
    await writeFile(
      join(dir, "dist", "app.js.map"),
      JSON.stringify({
        version: 3,
        file: "app.js",
        sources: ["src/app.ts"],
        sourcesContent: ["console.log('hi');"],
        names: [],
        mappings: "AAAA",
      }),
    );
  });
  afterAll(async () => {
    for (const server of servers) server.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const sentryWith = (env: Record<string, string>, ...args: string[]) =>
    run(cli as string, args, { env, cwd: dir, timeout: 60_000 });

  it("runs the release flow with a release:write-only token", async () => {
    const sentry = (...args: string[]) => sentryWith(releaseEnv, ...args);
    await sentry("releases", "new", "v1");
    await sentry("sourcemaps", "inject", "dist");
    const injected = await readFile(join(dir, "dist", "app.js"), "utf8");
    debugId = /debugId=([0-9a-f-]{36})/.exec(injected)?.[1] as string;
    expect(debugId).toBeTruthy();
    await sentry("sourcemaps", "upload", "--release", "v1", "dist");
    const bundle = await store.releases.findBundleByDebugId(
      projectId as never,
      debugId,
    );
    expect(bundle?.state).toBe("active");
    await sentry("releases", "finalize", "v1");
    await sentry("deploys", "new", "--release", "v1", "-e", "production");
    expect(
      (await store.releases.getReleaseByVersion(projectId as never, "v1"))
        ?.finalizedAt,
    ).toBeTruthy();
  });

  it("serves nothing but the release surface on the release origin", async () => {
    const response = await fetch(
      `${releaseUrl}/api/0/projects/org/project/issues/`,
      { headers: { authorization: `Bearer ${releaseEnv.SENTRY_AUTH_TOKEN}` } },
    );
    expect(response.status).toBe(404);
  });

  it("refuses an upload on the API origin and names the release URL, reads still work", async () => {
    await writeFile(
      join(dir, "dist", "other.js"),
      "console.log('other');\n//# sourceMappingURL=other.js.map\n",
    );
    await writeFile(
      join(dir, "dist", "other.js.map"),
      JSON.stringify({
        version: 3,
        file: "other.js",
        sources: ["src/other.ts"],
        sourcesContent: ["console.log('other');"],
        names: [],
        mappings: "AAAA",
      }),
    );
    await sentryWith(apiEnv, "sourcemaps", "inject", "dist");
    const failure = await sentryWith(
      apiEnv,
      "sourcemaps",
      "upload",
      "--release",
      "v1",
      "dist",
    ).then(
      () => undefined,
      (error: { code?: number; stdout?: string; stderr?: string }) => error,
    );
    expect(failure).toBeDefined();
    expect(failure?.code).not.toBe(0);
    // The refusal is a 403, not a 404: sentry-cli replaces a 404 with its own "Release not
    // found" and drops the body, but prints the `detail` of any other 4xx, so the CI user sees it.
    expect(`${failure?.stdout ?? ""}${failure?.stderr ?? ""}`).toContain(
      releaseUrl,
    );
    // And on the wire, for a release write the CLI did not get to.
    const direct = await fetch(
      `${apiEnv.SENTRY_URL}/api/0/organizations/org/releases/`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiEnv.SENTRY_AUTH_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: "v2", projects: ["project"] }),
      },
    );
    expect(direct.status).toBe(403);
    expect(JSON.stringify(await direct.json())).toContain(releaseUrl);
    const listed = await sentryWith(apiEnv, "releases", "list");
    expect(listed.stdout).toContain("v1");
  });
});
