import { describe, expect, it } from "vitest";
import { createUiHandler, type UiFileReader } from "./static-ui.js";

const files = new Map<string, string>([
  ["index.html", "<!doctype html><title>errtraq</title>"],
  ["assets/app-1.js", "export {};"],
  ["favicon.svg", "<svg/>"],
]);
const reader: UiFileReader = {
  async read(path) {
    const text = files.get(path);
    if (text === undefined) return undefined;
    const body = new TextEncoder().encode(text);
    return { body, size: body.byteLength };
  },
};
const handler = createUiHandler(reader);
const html = { accept: "text/html" };
const get = (
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) => handler(new Request(`https://x.test${path}`, { method, headers }));

describe("createUiHandler", () => {
  it("serves the shell with no-cache and framing headers, and assets as immutable", async () => {
    const root = await get("/");
    expect(root?.headers.get("cache-control")).toBe("no-cache");
    expect(root?.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'",
    );
    expect(root?.headers.get("referrer-policy")).toBe("no-referrer");
    const asset = await get("/assets/app-1.js");
    expect(asset?.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(asset?.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(asset?.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await get("/favicon.svg"))?.headers.get("cache-control")).toBe(
      "no-cache",
    );
    const head = await get("/assets/app-1.js", {}, "HEAD");
    expect(await head?.text()).toBe("");
    expect(head?.headers.get("content-length")).toBe("10");
  });
  it("falls back to the shell for navigations only, never under /api", async () => {
    expect(await (await get("/a/b", html))?.text()).toContain("<title>");
    expect(await get("/assets/missing.js")).toBeUndefined();
    expect(await get("/a/b", { accept: "*/*" })).toBeUndefined();
    expect(await get("/api/0/x", html)).toBeUndefined();
    expect(await get("/api", html)).toBeUndefined();
    expect(await get("/a", html, "POST")).toBeUndefined();
  });
  it("refuses dot segments, NUL and backslashes before reading", async () => {
    for (const path of ["/.hidden", "/a/..%5cb", "/%00", "/%E0"])
      expect(await get(path, html), path).toBeUndefined();
  });
});
