import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { bootstrapProject } from "@moriyoshi/errtraq-core";
import {
  createTestAuth,
  DeterministicIdGen,
  FakeClock,
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  type TestAuth,
} from "@moriyoshi/errtraq-testing";
import { beforeAll, describe, expect, it } from "vitest";
import type { HttpResult } from "./alb.js";
import { albEvent, functionUrlEvent } from "./aws-event-fixtures.js";
import { COMPRESSION_THRESHOLD_BYTES } from "./compress.js";
import { createHandler } from "./handler.js";

let ta: TestAuth;
beforeAll(async () => {
  ta = await createTestAuth({ now: Math.floor(Date.now() / 1000) });
});

/** An org with enough projects that its list is well above the compression threshold. */
async function api(projects: number) {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const kv = new MemoryKV(clock);
  const ids = new DeterministicIdGen();
  for (let i = 0; i < projects; i++)
    await bootstrapProject({
      store,
      kv,
      ids,
      orgSlug: "org",
      projectSlug: `project-${i}`,
    });
  return createHandler({
    roles: ["api"],
    http: ["api"],
    auth: ta.settings,
    adapters: { store, blob: new MemoryBlobStore(), kv },
  });
}
const PATH = "/api/0/organizations/org/projects/";

type Shape = "function-url" | "alb" | "alb-multi";
/** Send a request in one of the three event shapes and flatten the response headers. */
async function send(
  handler: (event: unknown) => Promise<unknown>,
  shape: Shape,
  options: { method?: string; encoding?: string; path?: string } = {},
) {
  const auth = await ta.headers("org", ["event:read"]);
  const headers = {
    ...auth,
    ...(options.encoding === undefined
      ? {}
      : { "accept-encoding": options.encoding }),
  };
  const method = options.method ?? "GET";
  const path = options.path ?? PATH;
  const event =
    shape === "function-url"
      ? functionUrlEvent({ method, rawPath: path, headers })
      : albEvent({
          method,
          path,
          headers,
          multiValue: shape === "alb-multi",
        });
  const result = (await handler(event)) as HttpResult;
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(result.headers ?? {}))
    flat[name.toLowerCase()] = value;
  for (const [name, values] of Object.entries(result.multiValueHeaders ?? {}))
    flat[name.toLowerCase()] = values.join(", ");
  const raw = result.isBase64Encoded
    ? Buffer.from(result.body ?? "", "base64")
    : Buffer.from(result.body ?? "", "utf8");
  return { result, headers: flat, raw };
}

describe.each(["function-url", "alb", "alb-multi"] as const)(
  "API response compression (%s events)",
  (shape) => {
    it("answers identity without Accept-Encoding, but still declares the variance", async () => {
      const handler = await api(20);
      const { result, headers, raw } = await send(handler, shape);
      expect(result.statusCode).toBe(200);
      expect(headers["content-encoding"]).toBeUndefined();
      expect(headers.vary).toContain("Accept-Encoding");
      expect(raw.byteLength).toBeGreaterThan(COMPRESSION_THRESHOLD_BYTES);
      expect(JSON.parse(raw.toString()).length).toBe(20);
    });

    it("compresses with gzip and round-trips to the identity body", async () => {
      const handler = await api(20);
      const plain = await send(handler, shape);
      const gz = await send(handler, shape, { encoding: "gzip" });
      expect(gz.result.statusCode).toBe(200);
      expect(gz.result.isBase64Encoded).toBe(true);
      expect(gz.headers["content-encoding"]).toBe("gzip");
      expect(gz.headers.vary).toContain("Accept-Encoding");
      expect(gz.headers["content-type"]).toContain("application/json");
      expect(gz.headers["content-length"]).toBe(String(gz.raw.byteLength));
      expect(gz.raw.byteLength).toBeLessThan(plain.raw.byteLength);
      expect(gunzipSync(gz.raw).toString()).toBe(plain.raw.toString());
    });

    it("prefers brotli when it is accepted at least as well as gzip", async () => {
      const handler = await api(20);
      const plain = await send(handler, shape);
      const br = await send(handler, shape, { encoding: "gzip, deflate, br" });
      expect(br.headers["content-encoding"]).toBe("br");
      expect(br.headers["content-length"]).toBe(String(br.raw.byteLength));
      expect(brotliDecompressSync(br.raw).toString()).toBe(
        plain.raw.toString(),
      );
      const weighted = await send(handler, shape, {
        encoding: "br;q=0.2, gzip;q=0.8",
      });
      expect(weighted.headers["content-encoding"]).toBe("gzip");
      const wildcard = await send(handler, shape, { encoding: "*" });
      expect(wildcard.headers["content-encoding"]).toBe("br");
    });

    it("stays identity when the client refuses every supported coding", async () => {
      const handler = await api(20);
      for (const encoding of [
        "identity",
        "gzip;q=0, br;q=0",
        "deflate",
        "*;q=0",
      ]) {
        const { headers, result, raw } = await send(handler, shape, {
          encoding,
        });
        expect(headers["content-encoding"], encoding).toBeUndefined();
        expect(result.isBase64Encoded).toBe(false);
        expect(headers.vary).toContain("Accept-Encoding");
        expect(JSON.parse(raw.toString()).length).toBe(20);
      }
    });

    it("leaves bodies under the threshold untouched", async () => {
      const handler = await api(1);
      const { headers, raw, result } = await send(handler, shape, {
        encoding: "gzip, br",
      });
      expect(result.statusCode).toBe(200);
      expect(raw.byteLength).toBeLessThan(COMPRESSION_THRESHOLD_BYTES);
      expect(headers["content-encoding"]).toBeUndefined();
      expect(result.isBase64Encoded).toBe(false);
      expect(JSON.parse(raw.toString()).length).toBe(1);
    });

    it("answers a HEAD request with the headers a GET would carry and no body", async () => {
      const handler = await api(20);
      const head = await send(handler, shape, {
        method: "HEAD",
        encoding: "gzip",
      });
      expect(head.result.statusCode).toBe(200);
      expect(head.headers["content-encoding"]).toBe("gzip");
      expect(head.headers.vary).toContain("Accept-Encoding");
      expect(head.raw.byteLength).toBe(0);
      const get = await send(handler, shape, { encoding: "gzip" });
      expect(head.headers["content-length"]).toBe(
        get.headers["content-length"],
      );
    });

    it("leaves a small error body alone", async () => {
      const handler = await api(1);
      const small = await send(handler, shape, {
        encoding: "gzip",
        path: "/api/0/organizations/nope/projects/",
      });
      expect(small.result.statusCode).not.toBe(200);
      expect(small.headers["content-encoding"]).toBeUndefined();
    });
  },
);

describe("API response compression: the cases it must skip", () => {
  it("does not touch the UI handler's responses, which negotiate their own files", async () => {
    const html = `<html>${"x".repeat(4000)}</html>`;
    const handler = createHandler({
      roles: ["api"],
      http: ["api"],
      adapters: { store: new MemoryActiveStore(), blob: new MemoryBlobStore() },
      ui: async () =>
        new Response(html, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            etag: '"abc"',
            "x-errtraq-internal-ui": "1",
          },
        }),
    });
    const result = (await handler(
      functionUrlEvent({
        method: "GET",
        rawPath: "/",
        headers: { "accept-encoding": "gzip, br", accept: "text/html" },
      }),
    )) as HttpResult;
    expect(result.headers?.["content-encoding"]).toBeUndefined();
    expect(result.headers?.etag).toBe('"abc"');
    expect(Buffer.from(result.body ?? "", "base64").toString()).toBe(html);
  });
});
