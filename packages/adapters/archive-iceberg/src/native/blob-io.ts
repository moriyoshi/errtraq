/**
 * Object IO for the native committer over the `BlobStore` port: the same code runs over the R2
 * binding (production on Workers) and over S3 (the winterbaume lane), because both are
 * `BlobStore`s. The store is scoped to the warehouse bucket; Iceberg locations map to its keys.
 * Workers-safe.
 */
import { BlobCorruptError, type BlobStore } from "@moriyoshi/errtraq-core";
import type { MetadataIO } from "./append.js";

/** Maps the absolute locations table metadata uses to keys of the warehouse `BlobStore`. */
export interface LocationMapper {
  toKey(location: string): string;
  toLocation(key: string): string;
}

/**
 * `s3://<bucket>/<key>` locations (`s3a` and `s3n` are accepted on input). With `bucket` set,
 * a location in another bucket is rejected, so a catalog that hands out a foreign location can
 * never make the writer put an object outside the warehouse. R2 Data Catalog's URI form is not
 * documented (M6J section 1.5); another mapper plugs in here once the owner-run probe records it.
 */
export function s3LocationMapper(options: {
  bucket: string;
  /** Written locations use this scheme (default `s3`). */
  scheme?: string;
}): LocationMapper {
  const scheme = options.scheme ?? "s3";
  return {
    toKey(location) {
      const match = /^s3[an]?:\/\/([^/]+)\/(.+)$/.exec(location);
      if (!match) throw new Error(`Not an s3 location: ${location}`);
      if (match[1] !== options.bucket)
        throw new Error(
          `Location ${location} is outside the warehouse bucket ${options.bucket}`,
        );
      return match[2] as string;
    },
    toLocation: (key) => `${scheme}://${options.bucket}/${key}`,
  };
}

/**
 * `gs://<bucket>/<key>` locations, the form Lakekeeper's GCS storage profile hands out (the key keeps
 * the warehouse `key-prefix`, so the `BlobStore` is bucket-wide). A location in another bucket and any
 * other scheme (`s3://`, `gcs://`, `https://`) is rejected, so a catalog can never make the writer put
 * an object outside the warehouse bucket.
 */
export function gsLocationMapper(options: { bucket: string }): LocationMapper {
  return {
    toKey(location) {
      const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(location);
      if (!match) throw new Error(`Not a gs location: ${location}`);
      if (match[1] !== options.bucket)
        throw new Error(
          `Location ${location} is outside the warehouse bucket ${options.bucket}`,
        );
      return match[2] as string;
    },
    toLocation: (key) => `gs://${options.bucket}/${key}`,
  };
}

export async function readAllBytes(
  body: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

export function blobMetadataIO(
  blobs: BlobStore,
  mapper: LocationMapper,
): MetadataIO {
  return {
    async read(location) {
      const body = await blobs.get(mapper.toKey(location));
      if (!body) throw new BlobCorruptError(`Missing object ${location}`);
      return readAllBytes(body);
    },
    async write(location, bytes) {
      await blobs.put(mapper.toKey(location), bytes, {
        contentType: "application/octet-stream",
        size: bytes.byteLength,
      });
    },
  };
}

/** A range-reading file for `hyparquet`: footer first, then only the pages a read needs. */
export async function blobAsyncBuffer(
  blobs: BlobStore,
  key: string,
): Promise<{
  byteLength: number;
  slice(start: number, end?: number): Promise<ArrayBuffer>;
}> {
  const head = await blobs.head(key);
  if (!head) throw new BlobCorruptError(`Missing object ${key}`);
  return {
    byteLength: head.size,
    async slice(start, end) {
      const stop = Math.min(end ?? head.size, head.size);
      if (stop <= start) return new ArrayBuffer(0);
      const body = await blobs.get(key, {
        range: { offset: start, length: stop - start },
      });
      if (!body) throw new BlobCorruptError(`Object vanished: ${key}`);
      const bytes = await readAllBytes(body);
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
    },
  };
}
