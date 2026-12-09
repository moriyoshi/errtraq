import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
} from "@moriyoshi/errtraq-testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHandler } from "./app.js";
import {
  cloudRunApiCors,
  cloudRunApiOptions,
  cloudRunAuthSettings,
  cloudRunIngestUrl,
} from "./env.js";

/** The shell Terraform rendered into ERRTRAQ_UI_SHELL; the file on disk is the unrendered one. */
const SHELL = "<title>errtraq</title>";
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "errtraq-cr-ui-"));
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "index.html"), "__ERRTRAQ_CONFIG__");
  await writeFile(join(dir, "assets", "a.js"), "export {};");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
const adapters = () => ({
  store: new MemoryActiveStore(),
  blob: new MemoryBlobStore(),
  kv: new MemoryKV(),
});
const html = { accept: "text/html" };
const get = (
  handler: (request: Request) => Promise<Response>,
  path: string,
  headers: Record<string, string> = {},
) => handler(new Request(`https://service.test${path}`, { headers }));

describe("Cloud Run API options from the environment", () => {
  it("is empty without settings", async () => {
    expect(await cloudRunApiOptions({})).toEqual({});
  });
  it("parses the release origin and refuses one with a path", async () => {
    expect(
      await cloudRunApiOptions({
        ERRTRAQ_RELEASE_URL: "https://release.example.test",
      }),
    ).toEqual({ releaseUrl: "https://release.example.test" });
    expect(await cloudRunApiOptions({ ERRTRAQ_RELEASE_URL: "" })).toEqual({});
    await expect(
      cloudRunApiOptions({ ERRTRAQ_RELEASE_URL: "https://x.test/path" }),
    ).rejects.toThrow();
  });
  it("parses what the module delivers", async () => {
    const options = await cloudRunApiOptions({
      ERRTRAQ_PUBLIC_INGEST_URL: "https://ingest.example.com",
      ERRTRAQ_PUBLIC_API_URL: "https://errtraq.example.com",
      ERRTRAQ_API_CORS_ORIGINS: '["https://ui.example.com"]',
      ERRTRAQ_UI_DIR: dir,
      ERRTRAQ_UI_SHELL: SHELL,
      ERRTRAQ_AUTH_CONFIG: JSON.stringify({
        proxy: {
          kind: "signed",
          preset: "google-iap",
          audience: "/projects/1/locations/r/services/s",
          grants: [
            {
              claim: "email",
              value: "a@example.com",
              org: "o",
              scopes: ["event:read"],
            },
          ],
        },
      }),
    });
    expect(options).toMatchObject({
      ingestUrl: "https://ingest.example.com",
      publicApiUrl: "https://errtraq.example.com",
      cors: { origins: ["https://ui.example.com"] },
      auth: { proxy: { preset: "google-iap" } },
    });
    expect(typeof options.ui).toBe("function");
  });
  it("rejects malformed values and a UI directory without index.html", async () => {
    expect(() => cloudRunAuthSettings("{")).toThrow("Invalid sign-in");
    expect(() => cloudRunIngestUrl("ftp://x.example.com")).toThrow();
    expect(() => cloudRunApiCors("[]")).toThrow();
    expect(() => cloudRunApiCors('"x"')).toThrow();
    await expect(
      cloudRunApiOptions({
        ERRTRAQ_UI_DIR: join(dir, "assets"),
        ERRTRAQ_UI_SHELL: SHELL,
      }),
    ).rejects.toThrow("no index.html");
    await expect(cloudRunApiOptions({ ERRTRAQ_UI_DIR: dir })).rejects.toThrow(
      "ERRTRAQ_UI_SHELL is not set",
    );
    await expect(
      cloudRunApiOptions({ ERRTRAQ_PUBLIC_API_URL: "https://x.example.com/p" }),
    ).rejects.toThrow("Invalid public API URL");
  });
});
describe("Cloud Run API service hosting the UI", () => {
  it("serves the UI after the API and internal routes, never under /api", async () => {
    const { ui } = await cloudRunApiOptions({
      ERRTRAQ_UI_DIR: dir,
      ERRTRAQ_UI_SHELL: SHELL,
    });
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: adapters(),
      ui,
    });
    expect(await (await get(handler, "/org/p/issues", html)).text()).toContain(
      "<title>",
    );
    expect(
      (await get(handler, "/assets/a.js")).headers.get("cache-control"),
    ).toContain("immutable");
    expect((await get(handler, "/_errtraq/health")).status).toBe(200);
    expect(
      (await (await get(handler, "/_errtraq/health", html)).json()) as object,
    ).toEqual({ status: "ok" });
    const api = await get(handler, "/api/0/organizations/", html);
    expect(api.status).toBe(401);
    expect(api.headers.get("content-type")).not.toContain("text/html");
    expect((await get(handler, "/api/0/nope", html)).status).not.toBe(200);
  });
  it("is never served by a service without the api role over HTTP", async () => {
    const { ui } = await cloudRunApiOptions({
      ERRTRAQ_UI_DIR: dir,
      ERRTRAQ_UI_SHELL: SHELL,
    });
    const handler = createHandler({
      roles: ["ingest"],
      http: ["ingest"],
      adapters: {
        ...adapters(),
        queue: { producer: { publish: async () => {} } } as never,
      },
      ui,
    });
    expect((await get(handler, "/", html)).status).toBe(404);
  });
  it("adds CORS headers to the API only for the configured origins", async () => {
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: adapters(),
      cors: { origins: ["https://ui.example.com"] },
    });
    const preflight = (origin: string) =>
      handler(
        new Request("https://service.test/api/0/", {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "GET",
            "access-control-request-headers": "authorization",
          },
        }),
      );
    expect(
      (await preflight("https://ui.example.com")).headers.get(
        "access-control-allow-origin",
      ),
    ).toBe("https://ui.example.com");
    expect(
      (await preflight("https://evil.example.com")).headers.get(
        "access-control-allow-origin",
      ),
    ).toBeNull();
  });
});
