import type {
  BlobMetadata,
  BlobStore,
  CreateContext,
  Cursor,
} from "@moriyoshi/errtraq-core";
import {
  BlobAccessDeniedError,
  BlobBucketNotFoundError,
  BlobCorruptError,
  BlobError,
  BlobInvalidKeyError,
  BlobPreconditionError,
  BlobThrottledError,
  BlobUnavailableError,
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  pageLimit,
  validateBlobKey,
} from "@moriyoshi/errtraq-core/blob";
import { type Config, R2_BLOB_BINDING, R2_BLOB_PREFIXES } from "./stack.js";

/** The subset of the Workers `R2Object` this adapter reads. */
export interface R2ObjectLike {
  key: string;
  size: number;
  httpMetadata?: { contentType?: string };
}
export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream<Uint8Array>;
  range?: { offset?: number; length?: number };
}
export interface R2UploadedPartLike {
  partNumber: number;
  etag: string;
}
export interface R2MultipartUploadLike {
  uploadPart(
    partNumber: number,
    value: Uint8Array,
  ): Promise<R2UploadedPartLike>;
  abort(): Promise<void>;
  complete(parts: R2UploadedPartLike[]): Promise<R2ObjectLike>;
}
/** The subset of the Workers `R2Bucket` binding this adapter uses. */
export interface R2BucketBinding {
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
  createMultipartUpload(
    key: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2MultipartUploadLike>;
}

/**
 * R2 multipart rules (Workers API reference, "R2MultipartUpload"; error codes 10011 and 10048):
 * every part but the last is at least 5 MiB and all parts but the last have the same size, with
 * at most 10 000 parts. Streams are buffered into 8 MiB parts, so memory stays bounded and a
 * stream of unknown length needs no `FixedLengthStream` (R2 `put` rejects a stream of unknown
 * length). 8 MiB x 10 000 parts allows streams of about 78 GiB.
 */
export const PART_SIZE = 8 * 1024 * 1024;
export const MAX_PARTS = 10_000;
const MAX_LIST = 1000;
const MAX_EMPTY_PAGES = 5;

function compareUtf8(a: string, b: string): number {
  const encoder = new TextEncoder();
  const left = encoder.encode(a),
    right = encoder.encode(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return left.length - right.length;
}
function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
}
function checkedStream(
  body: ReadableStream<Uint8Array>,
  expected: number | undefined,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let count = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) {
          reader.releaseLock();
          if (expected !== undefined && count !== expected)
            controller.error(
              new BlobCorruptError("R2 response length mismatch"),
            );
          else controller.close();
        } else {
          count += item.value.byteLength;
          controller.enqueue(item.value);
        }
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
}
/**
 * R2 errors carry the numeric code in the message, `... (10006)` (R2 error codes reference).
 * Errors without a known code are programming or runtime faults and pass through unchanged.
 */
function mapError(error: unknown): unknown {
  if (error instanceof BlobError) return error;
  const text = error instanceof Error ? error.message : "";
  const code = text.match(/\((\d{5,6})\)\s*$/)?.[1];
  if (!code) return error;
  const message = `R2 request failed (${code}): ${text}`;
  switch (code) {
    case "10006":
      return new BlobBucketNotFoundError(message, code);
    case "10002":
    case "10003":
    case "10018":
    case "10035":
    case "10042":
      return new BlobAccessDeniedError(message, code);
    case "10020":
      return new BlobInvalidKeyError(message, code);
    case "10031":
      return new BlobPreconditionError(message, code);
    case "10058":
      return new BlobThrottledError(message, code);
    case "10001":
    case "10043":
    case "10054":
      return new BlobUnavailableError(message, code);
    default:
      return new BlobError(message, code);
  }
}
async function guard<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw mapError(error);
  }
}

export interface R2BlobOptions {
  bucket: R2BucketBinding;
  /** The binding is the whole bucket: only keys under these prefixes are served. */
  allowedPrefixes?: readonly string[];
}
/**
 * BlobStore over a Workers R2 binding. There is no presign (a binding cannot sign) and no
 * conditional write (the port has none): `put` is unconditional.
 */
export class R2BlobStore implements BlobStore {
  private readonly bucket: R2BucketBinding;
  private readonly allowedPrefixes: readonly string[];
  constructor(options: R2BlobOptions) {
    this.bucket = options.bucket;
    this.allowedPrefixes = options.allowedPrefixes ?? R2_BLOB_PREFIXES;
  }
  private checkKey(key: string): void {
    validateBlobKey(key);
    if (!this.allowedPrefixes.some((prefix) => key.startsWith(prefix)))
      throw new BlobAccessDeniedError(
        "R2 key is outside delivered blob purposes",
      );
  }
  async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    metadata?: { contentType?: string; size?: number },
  ): Promise<void> {
    this.checkKey(key);
    if (
      metadata?.size !== undefined &&
      (!Number.isSafeInteger(metadata.size) || metadata.size < 0)
    )
      throw new RangeError("Invalid blob size");
    const options = metadata?.contentType
      ? { httpMetadata: { contentType: metadata.contentType } }
      : undefined;
    if (body instanceof Uint8Array) {
      if (metadata?.size !== undefined && metadata.size !== body.byteLength)
        throw new Error("Size mismatch");
      await guard(() => this.bucket.put(key, body, options));
      return;
    }
    const reader = body.getReader();
    let upload: R2MultipartUploadLike | undefined;
    const parts: R2UploadedPartLike[] = [];
    let total = 0,
      used = 0;
    const buffer = new Uint8Array(PART_SIZE);
    const flush = async (chunk: Uint8Array) => {
      if (!upload)
        upload = await guard(() =>
          this.bucket.createMultipartUpload(key, options),
        );
      if (parts.length >= MAX_PARTS)
        throw new Error("R2 multipart upload exceeds 10000 parts");
      const current = upload;
      parts.push(
        await guard(() => current.uploadPart(parts.length + 1, chunk)),
      );
    };
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        if (!(item.value instanceof Uint8Array))
          throw new TypeError("Blob stream must yield bytes");
        total += item.value.byteLength;
        if (
          !Number.isSafeInteger(total) ||
          (metadata?.size !== undefined && total > metadata.size)
        )
          throw new Error("Size mismatch");
        for (let offset = 0; offset < item.value.length; ) {
          // A full buffer is flushed only when more bytes arrive, so the last part is never empty.
          if (used === PART_SIZE) {
            await flush(buffer);
            used = 0;
          }
          const length = Math.min(PART_SIZE - used, item.value.length - offset);
          buffer.set(item.value.subarray(offset, offset + length), used);
          used += length;
          offset += length;
        }
      }
      if (metadata?.size !== undefined && metadata.size !== total)
        throw new Error("Size mismatch");
      if (!upload) {
        // Copy: the buffer is not reused after this, but a binding may read it lazily.
        const whole = buffer.slice(0, used);
        await guard(() => this.bucket.put(key, whole, options));
        return;
      }
      if (used) await flush(buffer.subarray(0, used));
      const done = upload;
      await guard(() => done.complete(parts));
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      if (upload) {
        const failed = upload;
        try {
          await guard(() => failed.abort());
        } catch (abortError) {
          throw new AggregateError(
            [error, abortError],
            "R2 upload and multipart abort failed",
          );
        }
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
  }
  async get(
    key: string,
    options?: { range?: { offset: number; length?: number } },
  ): Promise<ReadableStream<Uint8Array> | null> {
    this.checkKey(key);
    const range = options?.range;
    if (
      range &&
      (!Number.isSafeInteger(range.offset) ||
        range.offset < 0 ||
        (range.length !== undefined &&
          (!Number.isSafeInteger(range.length) ||
            range.length < 0 ||
            !Number.isSafeInteger(range.offset + range.length))))
    )
      throw new RangeError("Invalid byte range");
    if (range?.length === 0)
      return (await this.head(key)) ? emptyStream() : null;
    let object: R2ObjectBodyLike | null;
    try {
      object = await this.bucket.get(
        key,
        range ? { range: { ...range } } : undefined,
      );
    } catch (error) {
      if (!range) throw mapError(error);
      // An unsatisfiable range (offset at or past the end) reads as empty, as for the other adapters.
      const head = await this.head(key);
      if (!head) return null;
      if (range.offset >= head.size) return emptyStream();
      throw mapError(error);
    }
    if (!object) return null;
    if (!object.body) throw new BlobCorruptError("R2 object has no body");
    let expected: number | undefined;
    if (!range) expected = object.size;
    else if (object.range?.length !== undefined) expected = object.range.length;
    else if (object.size >= range.offset)
      expected = Math.min(
        object.size - range.offset,
        range.length ?? Number.POSITIVE_INFINITY,
      );
    return checkedStream(object.body, expected);
  }
  async head(key: string): Promise<BlobMetadata | null> {
    this.checkKey(key);
    const object = await guard(() => this.bucket.head(key));
    if (!object) return null;
    if (!Number.isSafeInteger(object.size) || object.size < 0)
      throw new BlobCorruptError("Invalid R2 object size");
    const contentType = object.httpMetadata?.contentType;
    return { size: object.size, ...(contentType ? { contentType } : {}) };
  }
  async list(prefix: string, cursor?: Cursor, limit?: number) {
    if (!this.allowedPrefixes.some((allowed) => prefix.startsWith(allowed)))
      throw new BlobAccessDeniedError(
        "R2 list prefix is outside delivered blob purposes",
      );
    const size = pageLimit(limit),
      scope = JSON.stringify(["blob", prefix]),
      decoded = decodeCursor(cursor, scope);
    if (decoded && (decoded.length !== 1 || typeof decoded[0] !== "string"))
      throw new InvalidCursorError("Invalid blob cursor");
    let after = decoded?.[0] as string | undefined;
    const items: string[] = [];
    let truncated = false,
      empty = 0;
    // R2 returns at most 1000 keys per call and may return fewer, so `truncated` decides.
    while (items.length < size) {
      const page = await guard(() =>
        this.bucket.list({
          prefix,
          limit: Math.min(MAX_LIST, size - items.length),
          ...(after === undefined ? {} : { cursor: after }),
        }),
      );
      for (const { key } of page.objects) {
        const last = items.at(-1);
        if (
          !key.startsWith(prefix) ||
          (last !== undefined && compareUtf8(key, last) <= 0)
        )
          throw new BlobCorruptError(
            "R2 listing did not advance in UTF-8 order",
          );
        items.push(key);
      }
      truncated = page.truncated;
      if (!truncated) break;
      if (typeof page.cursor !== "string" || !page.cursor)
        throw new BlobCorruptError("R2 truncated listing has no cursor");
      after = page.cursor;
      empty = page.objects.length === 0 ? empty + 1 : 0;
      if (empty >= MAX_EMPTY_PAGES)
        throw new BlobCorruptError("R2 listing did not advance");
    }
    return {
      items,
      nextCursor:
        truncated && after !== undefined ? encodeCursor(scope, [after]) : null,
    };
  }
  async delete(key: string): Promise<void> {
    this.checkKey(key);
    await guard(() => this.bucket.delete(key));
  }
}
export function create({
  bindings,
}: CreateContext<Config, Record<string, unknown>>): R2BlobStore {
  const bucket = bindings[R2_BLOB_BINDING] as R2BucketBinding | undefined;
  if (
    !bucket ||
    typeof bucket.get !== "function" ||
    typeof bucket.put !== "function" ||
    typeof bucket.list !== "function"
  )
    throw new Error(`Missing R2 bucket binding ${R2_BLOB_BINDING}`);
  return new R2BlobStore({ bucket });
}
