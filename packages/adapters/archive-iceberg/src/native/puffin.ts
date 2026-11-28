/**
 * Puffin files (https://iceberg.apache.org/puffin-spec/) with
 * `deletion-vector-v1` blobs. Workers-safe.
 *
 * File: `Magic Blob1..BlobN Footer`; footer: `Magic FooterPayload
 * FooterPayloadSize(i32 LE) Flags(4) Magic`. The footer payload is JSON
 * (`FileMetadata`). Supported: uncompressed footers and blobs. Not
 * supported: LZ4 footer payloads and `lz4` / `zstd` blobs (rejected with an
 * error; deletion vectors are never compressed).
 *
 * Deletion vector blob: `length(4, BE) | D1 D3 39 64 | vector | crc32(4, BE)`,
 * where `length` counts magic plus vector and the CRC covers the same bytes.
 */
import { crc32 } from "./crc32.js";
import { RoaringPositionBitmap } from "./roaring.js";

export const PUFFIN_MAGIC = new Uint8Array([0x50, 0x46, 0x41, 0x31]); // "PFA1"
const DV_MAGIC = new Uint8Array([0xd1, 0xd3, 0x39, 0x64]);
export const DELETION_VECTOR_V1 = "deletion-vector-v1";

export class PuffinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PuffinError";
  }
}

export interface BlobMetadata {
  type: string;
  fields: number[];
  "snapshot-id": number;
  "sequence-number": number;
  offset: number;
  length: number;
  "compression-codec"?: string;
  properties?: Record<string, string>;
}

export interface FileMetadata {
  blobs: BlobMetadata[];
  properties?: Record<string, string>;
}

export interface PuffinBlobInput {
  type: string;
  fields?: number[];
  /** -1 when unknown (always for deletion vectors). */
  snapshotId?: number;
  sequenceNumber?: number;
  properties?: Record<string, string>;
  data: Uint8Array;
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder("utf-8", { fatal: true });
const eq = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Assemble a Puffin file; returns its bytes and the metadata with offsets. */
export function writePuffin(
  blobs: readonly PuffinBlobInput[],
  properties?: Record<string, string>,
): { bytes: Uint8Array; metadata: FileMetadata } {
  const chunks: Uint8Array[] = [PUFFIN_MAGIC];
  let offset = PUFFIN_MAGIC.length;
  const metas: BlobMetadata[] = blobs.map((blob) => {
    const meta: BlobMetadata = {
      type: blob.type,
      fields: blob.fields ?? [],
      "snapshot-id": blob.snapshotId ?? -1,
      "sequence-number": blob.sequenceNumber ?? -1,
      offset,
      length: blob.data.length,
      ...(blob.properties ? { properties: blob.properties } : {}),
    };
    chunks.push(blob.data);
    offset += blob.data.length;
    return meta;
  });
  const metadata: FileMetadata = {
    blobs: metas,
    ...(properties ? { properties } : {}),
  };
  const payload = utf8.encode(JSON.stringify(metadata));
  const trailer = new Uint8Array(4 + payload.length + 12);
  const view = new DataView(trailer.buffer);
  trailer.set(PUFFIN_MAGIC, 0);
  trailer.set(payload, 4);
  view.setInt32(4 + payload.length, payload.length, true);
  // flags (4 bytes) stay zero: footer payload uncompressed
  trailer.set(PUFFIN_MAGIC, 4 + payload.length + 8);
  chunks.push(trailer);
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, metadata };
}

/** Bytes of footer trailer past the payload: size(4) + flags(4) + magic(4). */
export const PUFFIN_FOOTER_TAIL = 12;

/**
 * Given the last 12 bytes of a file, the total footer length (opening magic
 * through closing magic), to size a ranged read of the footer.
 */
export function puffinFooterLength(tail: Uint8Array): number {
  if (tail.length < PUFFIN_FOOTER_TAIL)
    throw new PuffinError("truncated Puffin tail");
  const end = tail.subarray(tail.length - PUFFIN_FOOTER_TAIL);
  if (!eq(end.subarray(8), PUFFIN_MAGIC))
    throw new PuffinError("bad Puffin trailing magic");
  const size = new DataView(end.buffer, end.byteOffset, 12).getInt32(0, true);
  if (size < 0) throw new PuffinError("negative Puffin footer size");
  return 4 + size + PUFFIN_FOOTER_TAIL;
}

/** Parse a footer (as sized by {@link puffinFooterLength}); `footer` may be the whole file. */
export function parsePuffinFooter(footer: Uint8Array): FileMetadata {
  const length = puffinFooterLength(footer);
  if (footer.length < length) throw new PuffinError("truncated Puffin footer");
  const start = footer.length - length;
  const part = footer.subarray(start);
  if (!eq(part.subarray(0, 4), PUFFIN_MAGIC))
    throw new PuffinError("bad Puffin footer magic");
  const flags = part[part.length - 8] as number;
  if (flags & 1)
    throw new PuffinError("compressed Puffin footers (lz4) are not supported");
  const payload = part.subarray(4, part.length - PUFFIN_FOOTER_TAIL);
  const metadata = JSON.parse(utf8d.decode(payload)) as FileMetadata;
  if (!Array.isArray(metadata.blobs))
    throw new PuffinError("Puffin footer has no blobs");
  return metadata;
}

/** Parse a whole Puffin file: verify the magic, read the footer, return each blob's bytes. */
export function readPuffin(file: Uint8Array): {
  metadata: FileMetadata;
  blob(index: number): Uint8Array;
} {
  if (file.length < 4 + 16 || !eq(file.subarray(0, 4), PUFFIN_MAGIC))
    throw new PuffinError("not a Puffin file");
  const metadata = parsePuffinFooter(file);
  return {
    metadata,
    blob(index: number): Uint8Array {
      const meta = metadata.blobs[index];
      if (!meta) throw new PuffinError(`no blob ${index}`);
      if (meta["compression-codec"])
        throw new PuffinError(
          `unsupported blob codec ${meta["compression-codec"]}`,
        );
      if (
        meta.offset < 4 ||
        meta.length < 0 ||
        meta.offset + meta.length > file.length
      )
        throw new PuffinError("blob range outside the file");
      return file.subarray(meta.offset, meta.offset + meta.length);
    },
  };
}

/** Serialize a `deletion-vector-v1` blob. */
export function encodeDeletionVector(
  positions: RoaringPositionBitmap,
): Uint8Array {
  const vector = positions.serialize();
  const out = new Uint8Array(4 + 4 + vector.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, 4 + vector.length, false);
  out.set(DV_MAGIC, 4);
  out.set(vector, 8);
  view.setUint32(
    8 + vector.length,
    crc32(out.subarray(4, 8 + vector.length)),
    false,
  );
  return out;
}

/** Parse a `deletion-vector-v1` blob, verifying length, magic and CRC-32. */
export function decodeDeletionVector(blob: Uint8Array): RoaringPositionBitmap {
  if (blob.length < 12) throw new PuffinError("truncated deletion vector");
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const length = view.getUint32(0, false);
  if (length + 8 !== blob.length)
    throw new PuffinError("deletion vector length mismatch");
  if (!eq(blob.subarray(4, 8), DV_MAGIC))
    throw new PuffinError("bad deletion vector magic");
  const expected = view.getUint32(blob.length - 4, false);
  if (crc32(blob.subarray(4, blob.length - 4)) !== expected)
    throw new PuffinError("deletion vector CRC-32 mismatch");
  return RoaringPositionBitmap.deserialize(blob.subarray(8, blob.length - 4));
}

/** A one-blob deletion vector Puffin file for `referencedDataFile`. */
export function writeDeletionVectorPuffin(
  referencedDataFile: string,
  positions: RoaringPositionBitmap,
  createdBy = "errtraq",
): { bytes: Uint8Array; offset: number; length: number; cardinality: number } {
  const cardinality = positions.cardinality;
  const { bytes, metadata } = writePuffin(
    [
      {
        type: DELETION_VECTOR_V1,
        data: encodeDeletionVector(positions),
        properties: {
          "referenced-data-file": referencedDataFile,
          cardinality: String(cardinality),
        },
      },
    ],
    { "created-by": createdBy },
  );
  const blob = metadata.blobs[0] as BlobMetadata;
  return { bytes, offset: blob.offset, length: blob.length, cardinality };
}
