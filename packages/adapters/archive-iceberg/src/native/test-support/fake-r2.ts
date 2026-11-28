// An in-memory `R2Bucket` (the subset the warehouse store uses), with R2's semantics where they
// matter here: a range starting past the end is an error (the store must not send one), keys list
// in ascending order and a listing is truncated at the requested limit with an opaque cursor.
// Test support only.
import type { R2WarehouseBucket } from "../r2-warehouse.js";

export function fakeR2() {
  const objects = new Map<
    string,
    { bytes: Uint8Array; contentType?: string }
  >();
  const calls: string[] = [];
  const bucket: R2WarehouseBucket = {
    async head(key) {
      calls.push(`head ${key}`);
      const found = objects.get(key);
      return found
        ? {
            key,
            size: found.bytes.byteLength,
            ...(found.contentType
              ? { httpMetadata: { contentType: found.contentType } }
              : {}),
          }
        : null;
    },
    async get(key, options) {
      calls.push(`get ${key}`);
      const found = objects.get(key);
      if (!found) return null;
      const range = options?.range;
      if (range && range.offset >= found.bytes.byteLength)
        throw new Error("The requested range is not satisfiable (10039)");
      const bytes = range
        ? found.bytes.slice(
            range.offset,
            range.length === undefined
              ? undefined
              : range.offset + range.length,
          )
        : found.bytes;
      return {
        key,
        size: found.bytes.byteLength,
        body: new Response(bytes as unknown as BodyInit)
          .body as ReadableStream<Uint8Array>,
      };
    },
    async put(key, value, options) {
      calls.push(`put ${key}`);
      objects.set(key, {
        bytes: value.slice(),
        ...(options?.httpMetadata?.contentType
          ? { contentType: options.httpMetadata.contentType }
          : {}),
      });
      return { key, size: value.byteLength };
    },
    async delete(key) {
      calls.push(`delete ${key}`);
      objects.delete(key);
    },
    async list({ prefix = "", limit = 1000, cursor }) {
      calls.push(`list ${prefix}`);
      const keys = [...objects.keys()]
        .filter((key) => key.startsWith(prefix) && (!cursor || key > cursor))
        .sort();
      const page = keys.slice(0, limit);
      const truncated = keys.length > page.length;
      return {
        objects: page.map((key) => ({ key })),
        truncated,
        ...(truncated ? { cursor: page.at(-1) as string } : {}),
      };
    },
  };
  return { bucket, objects, calls };
}
