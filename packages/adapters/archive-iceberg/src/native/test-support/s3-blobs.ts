// A `BlobStore` over the S3 API (path style) for the emulator lanes (winterbaume). Test support only.
import { awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type { BlobStore, Cursor } from "@moriyoshi/errtraq-core";

const credentials = { accessKeyId: "test", secretAccessKey: "test" };

/** A `BlobStore` over the S3 API (path style), for the emulator lane. */
export function s3BlobStore(endpoint: string, name: string): BlobStore {
  const url = (key: string) =>
    `http://${endpoint}/${name}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const request = (
    method: string,
    target: string,
    extra: { body?: Uint8Array; headers?: Record<string, string> } = {},
  ) =>
    awsRequest({
      service: "s3",
      region: "us-east-1",
      method,
      url: target,
      protocol: "s3",
      credentials: async () => credentials,
      allowHttpErrors: true,
      ...extra,
    });
  const ok = async (response: Response, what: string) => {
    if (response.status >= 300)
      throw new Error(`${what}: ${response.status} ${await response.text()}`);
  };
  return {
    async put(key, body) {
      const bytes =
        body instanceof Uint8Array
          ? body
          : new Uint8Array(await new Response(body).arrayBuffer());
      await ok(await request("PUT", url(key), { body: bytes }), `put ${key}`);
    },
    async get(key, options) {
      const range = options?.range;
      const response = await request("GET", url(key), {
        ...(range
          ? {
              headers: {
                Range: `bytes=${range.offset}-${range.length === undefined ? "" : range.offset + range.length - 1}`,
              },
            }
          : {}),
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      await ok(response, `get ${key}`);
      return response.body as ReadableStream<Uint8Array>;
    },
    async head(key) {
      const response = await request("HEAD", url(key));
      if (response.status === 404) return null;
      await ok(response, `head ${key}`);
      return { size: Number(response.headers.get("content-length")) };
    },
    async list(prefix, cursor, limit = 1000) {
      const query = new URLSearchParams({
        "list-type": "2",
        prefix,
        "max-keys": String(Math.min(limit, 1000)),
      });
      if (cursor) query.set("continuation-token", String(cursor));
      const response = await request(
        "GET",
        `http://${endpoint}/${name}?${query.toString()}`,
      );
      const text = await response.text();
      if (response.status >= 300) throw new Error(`list: ${text}`);
      const items = [...text.matchAll(/<Key>([^<]*)<\/Key>/g)].map(
        (m) => m[1] as string,
      );
      const next = /<NextContinuationToken>([^<]*)</.exec(text)?.[1];
      return { items, nextCursor: (next ?? null) as Cursor | null };
    },
    async delete(key) {
      await ok(await request("DELETE", url(key)), `delete ${key}`);
    },
  };
}
