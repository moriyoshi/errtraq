import { describe, expect, it } from "vitest";
import { configSchema } from "../stack.js";
import {
  createS3ObjectStorage,
  normalizeS3Uri,
  parseListPage,
  parseS3Uri,
} from "./objects.js";

const engine = (s3: object = {}) =>
  configSchema.parse({
    catalog: { uri: "http://lk", warehouse: "w" },
    engine: { s3 },
  }).engine;
const credentials = async () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret",
});

describe("S3 URIs", () => {
  it("splits and normalizes the schemes the catalogs write", () => {
    expect(parseS3Uri("s3://b/a/b c.parquet")).toEqual({
      bucket: "b",
      key: "a/b c.parquet",
    });
    expect(normalizeS3Uri("s3a://b/k")).toBe("s3://b/k");
    expect(() => parseS3Uri("https://b/k")).toThrow(TypeError);
  });
});

describe("listing", () => {
  it("parses entries, entities and the continuation token", () => {
    const page = parseListPage(
      `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t&amp;1</NextContinuationToken>
       <Contents><Key>a&amp;b/c.parquet</Key><LastModified>2026-11-28T10:00:00.000Z</LastModified></Contents>
       <Contents><Key>d.avro</Key><LastModified>2026-11-28T11:00:00.000Z</LastModified></Contents></ListBucketResult>`,
    );
    expect(page.next).toBe("t&1");
    expect(page.entries).toEqual([
      {
        key: "a&b/c.parquet",
        lastModified: Date.parse("2026-11-28T10:00:00.000Z"),
      },
      { key: "d.avro", lastModified: Date.parse("2026-11-28T11:00:00.000Z") },
    ]);
    expect(
      parseListPage(
        "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
      ),
    ).toEqual({ entries: [], next: undefined });
    expect(() =>
      parseListPage(
        "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
      ),
    ).toThrow(/token/);
  });
});

describe("object storage", () => {
  it("lists every page of a prefix, reads and deletes with signed path-style requests", async () => {
    const requests: { method: string; url: string; auth: string | null }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push({
        method,
        url,
        auth: new Headers(init?.headers).get("authorization"),
      });
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (url.includes("list-type=2")) {
        const second = url.includes("continuation-token");
        return new Response(
          `<ListBucketResult><IsTruncated>${second ? "false" : "true"}</IsTruncated>${
            second ? "" : "<NextContinuationToken>next</NextContinuationToken>"
          }<Contents><Key>t/${second ? "two" : "one"}.parquet</Key><LastModified>2026-11-28T10:00:00.000Z</LastModified></Contents></ListBucketResult>`,
        );
      }
      return new Response(new Uint8Array([1, 2, 3]));
    }) as typeof fetch;
    const storage = createS3ObjectStorage({
      engine: engine({
        endpoint: "127.0.0.1:15555",
        urlStyle: "path",
        useSsl: false,
      }),
      region: "us-east-1",
      credentials,
      fetch: fetchImpl,
    });
    expect((await storage.list("s3://bkt/t/")).map((o) => o.uri)).toEqual([
      "s3://bkt/t/one.parquet",
      "s3://bkt/t/two.parquet",
    ]);
    expect(await storage.get("s3://bkt/t/a b.parquet")).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    await storage.delete(["s3://bkt/t/one.parquet"]);
    expect(
      requests.map((r) => `${r.method} ${new URL(r.url).pathname}`),
    ).toEqual([
      "GET /bkt",
      "GET /bkt",
      "GET /bkt/t/a%20b.parquet",
      "DELETE /bkt/t/one.parquet",
    ]);
    expect(requests.every((r) => r.auth?.startsWith("AWS4-HMAC-SHA256"))).toBe(
      true,
    );
    expect(requests[0]?.url).toContain("prefix=t%2F");
    expect(requests[1]?.url).toContain("continuation-token=next");
  });
  it("uses virtual-host addressing on AWS", async () => {
    const urls: string[] = [];
    const storage = createS3ObjectStorage({
      engine: engine({ urlStyle: "vhost" }),
      region: "eu-west-1",
      credentials,
      fetch: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    await storage.delete(["s3://bkt/k/x.avro"]);
    expect(urls).toEqual(["https://bkt.s3.eu-west-1.amazonaws.com/k/x.avro"]);
  });
});
