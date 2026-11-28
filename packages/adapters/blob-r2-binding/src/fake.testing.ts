import type {
  R2BucketBinding,
  R2MultipartUploadLike,
  R2ObjectBodyLike,
  R2ObjectLike,
  R2UploadedPartLike,
} from "./runtime.js";

const MIN_PART = 5 * 1024 * 1024;
const encoder = new TextEncoder();
const byUtf8 = (a: string, b: string) => {
  const x = encoder.encode(a),
    y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++)
    if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return x.length - y.length;
};
const bodyOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length) controller.enqueue(bytes);
      controller.close();
    },
  });
/**
 * An in-memory `R2Bucket` that applies R2's documented rules: lexicographic (UTF-8) listing of at
 * most 1000 keys per call, multipart parts of equal size (5 MiB at least) but the last, and error
 * messages ending in the numeric R2 code. Behaviour not documented is not invented.
 */
export class FakeR2Bucket implements R2BucketBinding {
  readonly objects = new Map<
    string,
    { bytes: Uint8Array; contentType?: string }
  >();
  readonly uploads = new Map<
    string,
    { key: string; parts: Map<number, Uint8Array> }
  >();
  /** Set to make the next call of a method throw this error once. */
  failNext = new Map<string, Error>();
  calls: string[] = [];
  private enter(method: string) {
    this.calls.push(method);
    const error = this.failNext.get(method);
    if (error) {
      this.failNext.delete(method);
      throw error;
    }
  }
  async head(key: string): Promise<R2ObjectLike | null> {
    this.enter("head");
    const o = this.objects.get(key);
    return o
      ? {
          key,
          size: o.bytes.length,
          httpMetadata: o.contentType ? { contentType: o.contentType } : {},
        }
      : null;
  }
  async get(
    key: string,
    options?: { range?: { offset: number; length?: number } },
  ): Promise<R2ObjectBodyLike | null> {
    this.enter("get");
    const o = this.objects.get(key);
    if (!o) return null;
    const range = options?.range;
    if (range && range.offset >= o.bytes.length && o.bytes.length > 0)
      throw new Error("get: The requested range is not satisfiable (10039)");
    const start = range?.offset ?? 0;
    const end = Math.min(
      o.bytes.length,
      range?.length === undefined ? o.bytes.length : start + range.length,
    );
    return {
      key,
      size: o.bytes.length,
      httpMetadata: o.contentType ? { contentType: o.contentType } : {},
      body: bodyOf(o.bytes.slice(start, end)),
      ...(range ? { range: { offset: start, length: end - start } } : {}),
    };
  }
  async put(
    key: string,
    value: Uint8Array,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2ObjectLike | null> {
    this.enter("put");
    this.objects.set(key, {
      bytes: value.slice(),
      contentType: options?.httpMetadata?.contentType,
    });
    return { key, size: value.length };
  }
  async delete(key: string): Promise<void> {
    this.enter("delete");
    this.objects.delete(key);
  }
  async list(options: { prefix?: string; limit?: number; cursor?: string }) {
    this.enter("list");
    const limit = Math.min(options.limit ?? 1000, 1000);
    const keys = [...this.objects.keys()]
      .filter((key) => key.startsWith(options.prefix ?? ""))
      .sort(byUtf8)
      .filter(
        (key) =>
          options.cursor === undefined || byUtf8(key, options.cursor) > 0,
      );
    const page = keys.slice(0, limit);
    const truncated = keys.length > limit;
    return {
      objects: page.map((key) => ({ key })),
      truncated,
      ...(truncated ? { cursor: page.at(-1) } : {}),
    };
  }
  async createMultipartUpload(key: string): Promise<R2MultipartUploadLike> {
    this.enter("createMultipartUpload");
    const id = `u${this.uploads.size + 1}-${this.calls.length}`;
    const upload = { key, parts: new Map<number, Uint8Array>() };
    this.uploads.set(id, upload);
    return {
      uploadPart: async (partNumber, value): Promise<R2UploadedPartLike> => {
        this.enter("uploadPart");
        upload.parts.set(partNumber, value.slice());
        return { partNumber, etag: `e${partNumber}` };
      },
      abort: async () => {
        this.enter("abort");
        this.uploads.delete(id);
      },
      complete: async (parts) => {
        this.enter("complete");
        const sizes = parts.map(
          (part) => upload.parts.get(part.partNumber)?.length ?? -1,
        );
        if (sizes.includes(-1))
          throw new Error("complete: InvalidPart (10025)");
        for (const size of sizes.slice(0, -1)) {
          if (size < MIN_PART)
            throw new Error("complete: EntityTooSmall (10011)");
          if (size !== sizes[0])
            throw new Error("complete: InvalidPart (10048)");
        }
        const total = sizes.reduce((a, b) => a + b, 0);
        const bytes = new Uint8Array(total);
        let at = 0;
        for (const part of parts) {
          const data = upload.parts.get(part.partNumber) as Uint8Array;
          bytes.set(data, at);
          at += data.length;
        }
        this.objects.set(upload.key, { bytes });
        this.uploads.delete(id);
        return { key: upload.key, size: total };
      },
    };
  }
}
