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

describe("precompressed UI representations", () => {
  const bodies = {
    identity: new TextEncoder().encode("plain"),
    br: new Uint8Array([1, 2, 3]),
    gzip: new Uint8Array([4, 5]),
  };
  const encoded = createUiHandler({
    async read(path, encoding) {
      if (path !== "index.html" && path !== "assets/app.js") return undefined;
      const body = bodies[encoding ?? "identity"];
      return { body, size: body.length, contentHash: encoding ?? "identity" };
    },
  });
  const request = (
    encoding?: string,
    method = "GET",
    extra: Record<string, string> = {},
  ) =>
    encoded(
      new Request("https://example.test/assets/app.js", {
        method,
        headers: {
          ...(encoding === undefined ? {} : { "accept-encoding": encoding }),
          ...extra,
        },
      }),
    );
  it.each([
    ["br, gzip", "br"],
    ["gzip", "gzip"],
    ["br;q=0, gzip", "gzip"],
    ["*;q=1, br;q=0", "gzip"],
    ["*;q=1, br ; q=0", "gzip"],
    ["br;q=0, gzip;q=0", null],
    [undefined, null],
    ["identity;q=0, gzip", "gzip"],
  ])("negotiates %s", async (accept, result) => {
    const response = await request(accept);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-encoding")).toBe(result);
    expect(response?.headers.get("vary")).toBe("Accept-Encoding");
  });
  it("uses identity for a reader without variants, or 406 if identity is refused", async () => {
    const raw = createUiHandler({
      async read(path, encoding) {
        if (path !== "index.html" || encoding) return undefined;
        const body = new TextEncoder().encode("raw");
        return { body, size: body.length };
      },
    });
    const response = await raw(
      new Request("https://example.test/", {
        headers: { "accept-encoding": "br, gzip" },
      }),
    );
    expect(response?.headers.get("content-encoding")).toBeNull();
    expect(response?.headers.get("vary")).toBe("Accept-Encoding");
    expect(await response?.text()).toBe("raw");
    expect(
      (
        await raw(
          new Request("https://example.test/", {
            headers: { "accept-encoding": "identity;q=0, br" },
          }),
        )
      )?.status,
    ).toBe(406);
  });
  it("returns 406 when no available representation is acceptable", async () => {
    expect((await request("identity;q=0, br;q=0, gzip;q=0"))?.status).toBe(406);
    expect((await request("*;q=0"))?.status).toBe(406);
  });
  it("uses representation-specific ETags, 304 and matching HEAD headers", async () => {
    const identity = await request();
    const br = await request("br");
    const gzip = await request("gzip");
    const tags = [identity, br, gzip].map((response) =>
      response?.headers.get("etag"),
    );
    expect(new Set(tags).size).toBe(3);
    expect(
      (await request("br", "GET", { "if-none-match": tags[1] ?? "" }))?.status,
    ).toBe(304);
    expect(
      (await request("gzip", "GET", { "if-none-match": tags[1] ?? "" }))
        ?.status,
    ).toBe(200);
    const head = await request("br", "HEAD");
    expect(head?.headers.get("content-length")).toBe("3");
    expect(head?.headers.get("content-encoding")).toBe("br");
    expect(await head?.text()).toBe("");
  });
  it("never serves variant paths directly", async () => {
    for (const path of ["/assets/app.js.br", "/assets/app.js.gz"]) {
      expect(
        await encoded(new Request(`https://example.test${path}`)),
      ).toBeUndefined();
      expect(
        (
          await encoded(
            new Request(`https://example.test${path}`, {
              headers: { accept: "text/html" },
            }),
          )
        )?.headers.get("content-type"),
      ).toContain("text/html");
    }
  });
});
