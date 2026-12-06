import type { BlobStore, Cursor, Page } from "@moriyoshi/errtraq-core";
import {
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  pageLimit,
  validateBlobKey,
} from "@moriyoshi/errtraq-core";

const copy = <T>(value: T): T => structuredClone(value);

export function page<T>(
  items: T[],
  cursor: Cursor | undefined,
  limit: number | undefined,
  key: (item: T) => (string | number)[],
  scope: string,
  compare: (
    a: (string | number)[],
    b: (string | number)[],
  ) => number = compareKeys,
): Page<T> {
  const size = pageLimit(limit);
  const after = decodeCursor(cursor, scope);
  const first = items[0];
  if (
    after &&
    (first !== undefined
      ? key(first).length !== after.length
      : after.length === 0)
  )
    throw new InvalidCursorError("Invalid cursor shape");
  const rows = after
    ? items.filter((item) => compare(key(item), after) > 0)
    : items;
  const selected = rows.slice(0, size);
  const last = selected.at(-1);
  return {
    items: copy(selected),
    nextCursor:
      rows.length > size && last !== undefined
        ? encodeCursor(scope, key(last))
        : null,
  };
}
export function compareKeys(
  a: (string | number)[],
  b: (string | number)[],
): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i],
      y = b[i];
    if (x === undefined || y === undefined) return 0;
    if (typeof x === "string" && typeof y === "string") {
      const order = compareUtf8(x, y);
      if (order) return order;
    } else {
      if (x < y) return -1;
      if (x > y) return 1;
    }
  }
  return 0;
}

/** Compare strings as unsigned UTF-8 bytes. */
export function compareUtf8(a: string, b: string): number {
  const x = new TextEncoder().encode(a),
    y = new TextEncoder().encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const delta = (x[i] ?? 0) - (y[i] ?? 0);
    if (delta) return delta;
  }
  return x.length - y.length;
}
export async function bytes(
  body: Uint8Array | ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body.slice();
  const chunks: Uint8Array[] = [];
  const reader = body.getReader();
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    chunks.push(item.value);
  }
  const result = new Uint8Array(
    chunks.reduce((sum, chunk) => sum + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function stream(data: Uint8Array): ReadableStream<Uint8Array> {
  const dataCopy = data.slice();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(dataCopy);
      controller.close();
    },
  });
}

export class MemoryBlobStore implements BlobStore {
  private objects = new Map<
    string,
    { data: Uint8Array; contentType?: string }
  >();
  async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    metadata?: { contentType?: string; size?: number },
  ): Promise<void> {
    validateBlobKey(key);
    const data = await bytes(body);
    if (metadata?.size !== undefined && metadata.size !== data.length)
      throw new Error("Size mismatch");
    this.objects.set(key, { data, contentType: metadata?.contentType });
  }
  async get(
    key: string,
    options?: { range?: { offset: number; length?: number } },
  ) {
    validateBlobKey(key);
    const obj = this.objects.get(key);
    if (!obj) return null;
    const range = options?.range;
    if (!range) return stream(obj.data);
    if (range.offset < 0 || (range.length !== undefined && range.length < 0))
      throw new RangeError("Invalid range");
    return stream(
      obj.data.slice(
        range.offset,
        range.length === undefined ? undefined : range.offset + range.length,
      ),
    );
  }
  async head(key: string) {
    validateBlobKey(key);
    const obj = this.objects.get(key);
    return obj
      ? {
          size: obj.data.length,
          ...(obj.contentType === undefined
            ? {}
            : { contentType: obj.contentType }),
        }
      : null;
  }
  async list(
    prefix: string,
    cursor?: import("@moriyoshi/errtraq-core").Cursor,
    limit?: number,
  ) {
    return page(
      [...this.objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort(compareUtf8),
      cursor,
      limit,
      (key) => [key],
      JSON.stringify(["blob", prefix]),
      (a, b) => compareUtf8(String(a[0]), String(b[0])),
    );
  }
  async delete(key: string): Promise<void> {
    validateBlobKey(key);
    this.objects.delete(key);
  }
}
