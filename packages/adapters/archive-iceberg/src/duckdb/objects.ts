// A minimal S3 client for the table location: list with modification times, read, delete. DuckDB's
// httpfs can neither list modification times nor delete, and no catalog maintenance runs on the
// local Lakekeeper, so orphan removal and the verification helper go through this. Node-only (it
// sits in the `./duckdb` subpath); signing and retries come from `@moriyoshi/errtraq-aws-signing`.
import { awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type {
  EngineSettings,
  ObjectStorage,
  S3Credentials,
} from "./session.js";

export interface ObjectStorageOptions {
  engine: EngineSettings;
  region: string;
  credentials: () => Promise<S3Credentials | undefined>;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

/** `s3://bucket/key` (or `s3a://`, `s3n://`) split into bucket and key. */
export function parseS3Uri(uri: string): { bucket: string; key: string } {
  const match = /^s3[an]?:\/\/([^/]+)\/?(.*)$/.exec(uri);
  if (!match?.[1]) throw new TypeError(`Not an S3 URI: ${uri}`);
  return { bucket: match[1], key: match[2] ?? "" };
}

/** The canonical `s3://` spelling the catalog and this client compare by. */
export function normalizeS3Uri(uri: string): string {
  const { bucket, key } = parseS3Uri(uri);
  return `s3://${bucket}/${key}`;
}

const XML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};
function unescapeXml(value: string): string {
  return value
    .replace(
      /&(?:amp|lt|gt|quot|apos);/g,
      (entity) => XML_ENTITIES[entity] ?? entity,
    )
    .replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCodePoint(Number(code)),
    )
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    );
}
function tag(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return match?.[1] === undefined ? undefined : unescapeXml(match[1]);
}

/** Parse one `ListObjectsV2` page (exported for tests). */
export function parseListPage(xml: string): {
  entries: { key: string; lastModified: number }[];
  next: string | undefined;
} {
  const entries = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(
    (match) => {
      const block = match[1] ?? "";
      const key = tag(block, "Key");
      const modified = Date.parse(tag(block, "LastModified") ?? "");
      if (key === undefined || !Number.isFinite(modified))
        throw new Error("archive-iceberg: malformed S3 listing entry");
      return { key, lastModified: modified };
    },
  );
  const truncated = tag(xml, "IsTruncated") === "true";
  const next = truncated ? tag(xml, "NextContinuationToken") : undefined;
  if (truncated && next === undefined)
    throw new Error("archive-iceberg: truncated S3 listing without a token");
  return { entries, next };
}

export function createS3ObjectStorage(
  options: ObjectStorageOptions,
): ObjectStorage {
  const { engine, region } = options;
  const scheme = engine.s3.useSsl ? "https" : "http";
  const host = engine.s3.endpoint ?? `s3.${region}.amazonaws.com`;
  const encodeKey = (key: string) =>
    key.split("/").map(encodeURIComponent).join("/");
  const url = (bucket: string, key: string, query = "") => {
    const base =
      engine.s3.urlStyle === "path"
        ? `${scheme}://${host}/${bucket}`
        : `${scheme}://${bucket}.${host}`;
    return `${base}/${encodeKey(key)}${query}`;
  };
  const request = (method: string, target: string) =>
    awsRequest({
      service: "s3",
      region,
      method,
      url: target,
      protocol: "s3",
      credentials: async () => {
        const credentials = await options.credentials();
        if (!credentials)
          throw new Error(
            "archive-iceberg: no S3 credentials for the object store",
          );
        return credentials;
      },
      requestTimeoutMs: 30_000,
      overallTimeoutMs: 60_000,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  return {
    async list(prefix) {
      const { bucket, key } = parseS3Uri(prefix);
      const found: { uri: string; lastModified: number }[] = [];
      let token: string | undefined;
      do {
        const query = new URLSearchParams({ "list-type": "2", prefix: key });
        if (token !== undefined) query.set("continuation-token", token);
        // The list call addresses the bucket root: the key part of the URL is empty.
        const base =
          engine.s3.urlStyle === "path"
            ? `${scheme}://${host}/${bucket}`
            : `${scheme}://${bucket}.${host}/`;
        const response = await request("GET", `${base}?${query}`);
        const page = parseListPage(await response.text());
        for (const entry of page.entries)
          found.push({
            uri: `s3://${bucket}/${entry.key}`,
            lastModified: entry.lastModified,
          });
        token = page.next;
      } while (token !== undefined);
      return found;
    },
    async get(uri) {
      const { bucket, key } = parseS3Uri(uri);
      const response = await request("GET", url(bucket, key));
      return new Uint8Array(await response.arrayBuffer());
    },
    async delete(uris) {
      for (const uri of uris) {
        const { bucket, key } = parseS3Uri(uri);
        const response = await request("DELETE", url(bucket, key));
        await response.body?.cancel();
      }
    },
  };
}
