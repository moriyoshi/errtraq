/**
 * The warehouse bucket as a `BlobStore` over a Workers R2 binding (M6k5). The native archive store
 * reads and writes its table (data files, manifests, Puffin files, the erasure records) through the
 * port, and on Workers that is the warehouse bucket's own binding, a different bucket from the
 * stack's blob store (the catalog owns its layout, the blob adapter's purpose prefixes would reject
 * it). Adapters cannot depend on each other, so this is the small subset the native store uses
 * rather than `blob-r2-binding`'s `R2BlobStore`: whole-object puts (a batch is bounded by
 * `WORKERS_BATCH_LIMITS`, so bytes are buffered anyway), range reads, heads, ascending listings and
 * deletes. Workers-safe: Web APIs only.
 */
import type { BlobMetadata, BlobStore, Cursor } from "@moriyoshi/errtraq-core";
import {
  BlobCorruptError,
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  pageLimit,
  validateBlobKey,
} from "@moriyoshi/errtraq-core/blob";

interface R2ObjectLike {
  key: string;
  size: number;
  httpMetadata?: { contentType?: string };
}
interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream<Uint8Array>;
}
/** The subset of the Workers `R2Bucket` binding the warehouse store uses. */
export interface R2WarehouseBucket {
  head(key: string): Promise<R2ObjectLike | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length?: number } },
  ): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: Uint8Array,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
}

const MAX_LIST = 1000;
const MAX_EMPTY_PAGES = 5;
const empty = (): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.close();
    },
  });

/** True when the host object looks like an R2 bucket binding. */
export function isR2Bucket(value: unknown): value is R2WarehouseBucket {
  return (
    !!value &&
    typeof value === "object" &&
    ["get", "put", "head", "list", "delete"].every(
      (name) => typeof (value as Record<string, unknown>)[name] === "function",
    )
  );
}

export class R2WarehouseBlobStore implements BlobStore {
  constructor(private readonly bucket: R2WarehouseBucket) {}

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
    await this.bucket.put(
      key,
      bytes,
      metadata?.contentType
        ? { httpMetadata: { contentType: metadata.contentType } }
        : undefined,
    );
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
    let object: R2ObjectBodyLike | null;
    try {
      object = await this.bucket.get(
        key,
        range ? { range: { ...range } } : undefined,
      );
    } catch (error) {
      // R2 rejects a range that starts at or past the end; read it as empty, as the other stores
      // do. Checked only after a refusal: a head before every ranged read doubled each cold read
      // of the archive (about 200 ms per call from a Worker far from the bucket).
      if (!range) throw error;
      const head = await this.head(key);
      if (!head) return null;
      if (range.offset >= head.size) return empty();
      throw error;
    }
    if (!object) return null;
    if (!object.body) throw new BlobCorruptError("R2 object has no body");
    return object.body;
  }

  async head(key: string): Promise<BlobMetadata | null> {
    validateBlobKey(key);
    const object = await this.bucket.head(key);
    if (!object) return null;
    if (!Number.isSafeInteger(object.size) || object.size < 0)
      throw new BlobCorruptError("Invalid R2 object size");
    const contentType = object.httpMetadata?.contentType;
    return { size: object.size, ...(contentType ? { contentType } : {}) };
  }

  async list(prefix: string, cursor?: Cursor, limit?: number) {
    const size = pageLimit(limit);
    const scope = JSON.stringify(["warehouse", prefix]);
    const decoded = decodeCursor(cursor, scope);
    if (decoded && (decoded.length !== 1 || typeof decoded[0] !== "string"))
      throw new InvalidCursorError("Invalid blob cursor");
    let after = decoded?.[0] as string | undefined;
    const items: string[] = [];
    let truncated = false;
    let emptyPages = 0;
    // R2 returns at most 1000 keys per call and may return fewer, so `truncated` decides.
    while (items.length < size) {
      const page = await this.bucket.list({
        prefix,
        limit: Math.min(MAX_LIST, size - items.length),
        ...(after === undefined ? {} : { cursor: after }),
      });
      for (const { key } of page.objects) {
        if (!key.startsWith(prefix))
          throw new BlobCorruptError("R2 listing left the prefix");
        items.push(key);
      }
      truncated = page.truncated;
      if (!truncated) break;
      if (typeof page.cursor !== "string" || !page.cursor)
        throw new BlobCorruptError("R2 truncated listing has no cursor");
      after = page.cursor;
      emptyPages = page.objects.length === 0 ? emptyPages + 1 : 0;
      if (emptyPages >= MAX_EMPTY_PAGES)
        throw new BlobCorruptError("R2 listing did not advance");
    }
    return {
      items,
      nextCursor:
        truncated && after !== undefined ? encodeCursor(scope, [after]) : null,
    };
  }

  async delete(key: string): Promise<void> {
    validateBlobKey(key);
    await this.bucket.delete(key);
  }
}
