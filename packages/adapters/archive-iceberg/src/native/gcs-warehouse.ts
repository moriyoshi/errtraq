/**
 * The warehouse bucket as a `BlobStore` over the GCS JSON API (M7g2b). The Lakekeeper catalog owns
 * the bucket's layout (`<key-prefix>/<table>/...`), so the blob adapter's purpose prefixes would
 * reject it, and adapters cannot import each other: this is the small subset the native store uses
 * (whole-object put, range get, head, ascending list, delete), `fetch` plus an access-token function,
 * no SDK. Workers-safe: Web APIs only.
 */
import type { BlobMetadata, BlobStore, Cursor } from "@moriyoshi/errtraq-core";
import {
  BlobAccessDeniedError,
  BlobBucketNotFoundError,
  BlobCorruptError,
  BlobError,
  BlobThrottledError,
  BlobUnavailableError,
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  pageLimit,
  validateBlobKey,
} from "@moriyoshi/errtraq-core/blob";

export const GCS_DEFAULT_ENDPOINT = "https://storage.googleapis.com";
/** The scope the role's own identity needs for objects; `cloud-platform` also works. */
export const GCS_READ_WRITE_SCOPE =
  "https://www.googleapis.com/auth/devstorage.read_write";
const MAX_LIST = 1000;
const MAX_ATTEMPTS = 3;

export interface GcsWarehouseOptions {
  bucket: string;
  /** Bearer token of the caller's own identity (metadata server); read per request, cached by the host. */
  accessToken: () => string | Promise<string>;
  /** JSON API root; overriding it is for emulators. */
  endpoint?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  requestTimeoutMs?: number;
}

const empty = (): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.close();
    },
  });

export class GcsWarehouseBlobStore implements BlobStore {
  private readonly endpoint: string;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly options: GcsWarehouseOptions) {
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(options.bucket))
      throw new TypeError("Invalid GCS bucket name");
    this.endpoint = (options.endpoint ?? GCS_DEFAULT_ENDPOINT).replace(
      /\/+$/,
      "",
    );
    this.fetcher = options.fetch ?? ((...args) => fetch(...args));
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private objectUrl(key: string): string {
    return `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.options.bucket)}/o/${encodeURIComponent(key)}`;
  }

  /** One request with bounded retries on 429, 5xx and network errors; the token never reaches an error message. */
  private async request(
    url: string,
    init: {
      method: string;
      headers?: Record<string, string>;
      body?: Uint8Array;
    },
  ): Promise<Response> {
    let lastStatus = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let response: Response | undefined;
      try {
        const token = await this.options.accessToken();
        response = await this.fetcher(url, {
          method: init.method,
          headers: { ...init.headers, authorization: `Bearer ${token}` },
          ...(init.body ? { body: init.body as Uint8Array<ArrayBuffer> } : {}),
          signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 60_000),
        });
      } catch {
        if (attempt === MAX_ATTEMPTS)
          throw new BlobUnavailableError("GCS is unreachable");
      }
      if (response) {
        if (response.status !== 429 && response.status < 500) return response;
        lastStatus = response.status;
        await response.body?.cancel();
        if (attempt === MAX_ATTEMPTS) break;
      }
      await this.sleep(100 * 2 ** (attempt - 1));
    }
    throw lastStatus === 429
      ? new BlobThrottledError("GCS throttled the request", "429")
      : new BlobUnavailableError(
          `GCS failed (${lastStatus})`,
          String(lastStatus),
        );
  }

  private async fail(response: Response, what: string): Promise<never> {
    await response.body?.cancel();
    const status = String(response.status);
    if (response.status === 401 || response.status === 403)
      throw new BlobAccessDeniedError(`GCS denied ${what}`, status);
    if (response.status === 404)
      throw new BlobBucketNotFoundError(
        `GCS bucket not found (${what})`,
        status,
      );
    throw new BlobError(`GCS ${what} failed (${response.status})`, status);
  }

  async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    metadata?: { contentType?: string; size?: number },
  ): Promise<void> {
    validateBlobKey(key);
    const bytes =
      body instanceof Uint8Array
        ? body
        : new Uint8Array(await new Response(body).arrayBuffer());
    if (metadata?.size !== undefined && metadata.size !== bytes.byteLength)
      throw new Error("Size mismatch");
    const url = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.options.bucket)}/o?uploadType=media&name=${encodeURIComponent(key)}`;
    const response = await this.request(url, {
      method: "POST",
      headers: {
        "content-type": metadata?.contentType ?? "application/octet-stream",
      },
      body: bytes,
    });
    if (!response.ok) await this.fail(response, "upload");
    await response.body?.cancel();
  }

  async get(
    key: string,
    options?: { range?: { offset: number; length?: number } },
  ): Promise<ReadableStream<Uint8Array> | null> {
    validateBlobKey(key);
    const range = options?.range;
    if (
      range &&
      (!Number.isSafeInteger(range.offset) ||
        range.offset < 0 ||
        (range.length !== undefined &&
          (!Number.isSafeInteger(range.length) || range.length < 0)))
    )
      throw new RangeError("Invalid byte range");
    if (range?.length === 0) return (await this.head(key)) ? empty() : null;
    const headers: Record<string, string> = {};
    if (range)
      headers.range = `bytes=${range.offset}-${range.length === undefined ? "" : range.offset + range.length - 1}`;
    const response = await this.request(`${this.objectUrl(key)}?alt=media`, {
      method: "GET",
      headers,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    // A range at or past the end is an empty read, as the other stores answer it.
    if (response.status === 416) {
      await response.body?.cancel();
      return (await this.head(key)) ? empty() : null;
    }
    if (!response.ok) await this.fail(response, "read");
    if (!response.body) throw new BlobCorruptError("GCS object has no body");
    return response.body;
  }

  async head(key: string): Promise<BlobMetadata | null> {
    validateBlobKey(key);
    const response = await this.request(this.objectUrl(key), {
      method: "GET",
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) await this.fail(response, "head");
    const body = (await response.json().catch(() => null)) as {
      size?: unknown;
      contentType?: unknown;
    } | null;
    const size = Number(body?.size);
    if (!body || !Number.isSafeInteger(size) || size < 0)
      throw new BlobCorruptError("Invalid GCS object size");
    return {
      size,
      ...(typeof body.contentType === "string" && body.contentType
        ? { contentType: body.contentType }
        : {}),
    };
  }

  async list(prefix: string, cursor?: Cursor, limit?: number) {
    const size = pageLimit(limit);
    const scope = JSON.stringify(["warehouse", prefix]);
    const decoded = decodeCursor(cursor, scope);
    if (decoded && (decoded.length !== 1 || typeof decoded[0] !== "string"))
      throw new InvalidCursorError("Invalid blob cursor");
    let token = decoded?.[0] as string | undefined;
    const items: string[] = [];
    let more = false;
    while (items.length < size) {
      const query = new URLSearchParams({
        prefix,
        maxResults: String(Math.min(MAX_LIST, size - items.length)),
        fields: "items(name),nextPageToken",
      });
      if (token !== undefined) query.set("pageToken", token);
      const response = await this.request(
        `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.options.bucket)}/o?${query}`,
        { method: "GET" },
      );
      if (!response.ok) await this.fail(response, "list");
      const page = (await response.json().catch(() => null)) as {
        items?: { name?: unknown }[];
        nextPageToken?: unknown;
      } | null;
      if (!page) throw new BlobCorruptError("Malformed GCS listing");
      for (const item of page.items ?? []) {
        if (typeof item.name !== "string" || !item.name.startsWith(prefix))
          throw new BlobCorruptError("GCS listing left the prefix");
        items.push(item.name);
      }
      more = typeof page.nextPageToken === "string" && !!page.nextPageToken;
      if (!more) break;
      token = page.nextPageToken as string;
    }
    return {
      items,
      nextCursor:
        more && token !== undefined ? encodeCursor(scope, [token]) : null,
    };
  }

  async delete(key: string): Promise<void> {
    validateBlobKey(key);
    const response = await this.request(this.objectUrl(key), {
      method: "DELETE",
    });
    // A missing object is already deleted (the port's delete is idempotent).
    if (!response.ok && response.status !== 404)
      await this.fail(response, "delete");
    await response.body?.cancel();
  }
}
