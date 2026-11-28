/**
 * The proof helper for physical erasure on the native store (M6l2, M6J section 5.5): list every
 * object under the table location and look for a subject value in what it holds, decoded, not only
 * as raw bytes (Parquet pages are compressed and dictionary encoded, so a byte search on them
 * proves little). Per kind:
 *
 * - Parquet: every row of every column, the footer's column statistics and its key-value metadata;
 * - Avro (manifests, manifest lists): header metadata and every record, bytes as UTF-8 (the column
 *   bounds of a manifest entry are bytes);
 * - Puffin: the footer JSON and every blob (raw);
 * - JSON (table metadata, erasure records, gzip accepted);
 * - anything else is reported as unscanned, never skipped.
 *
 * Every object is also searched as raw bytes. A hit names the object and where the value was
 * found. Tests use it through `NativeArchiveStore.scanForSubject`; it needs only the `BlobStore`
 * port and Web APIs, so it also runs inside workerd. Workers-safe.
 */
import type { BlobStore, Cursor } from "@moriyoshi/errtraq-core";
import { parquetMetadata, parquetReadObjects } from "hyparquet/src/index.js";
import { readAvroContainer } from "./avro.js";
import { type LocationMapper, readAllBytes } from "./blob-io.js";
import { readPuffin } from "./puffin.js";

export interface ScanHit {
  key: string;
  /** Where in the object the value was found. */
  where: string;
  needle: string;
}

export interface ScanReport {
  /** Every object that was decoded. */
  scanned: string[];
  hits: ScanHit[];
  /** Objects of a kind the helper cannot decode (a caller should treat them as failures). */
  unscanned: string[];
}

export interface ScanOptions {
  blobs: BlobStore;
  locations: LocationMapper;
  /** The table location (`s3://bucket/prefix`). */
  location: string;
  /** Values that must not appear anywhere (an email, a user id). */
  needles: readonly string[];
}

const utf8 = new TextDecoder("utf-8", { fatal: false });
const encoder = new TextEncoder();

function containsBytes(haystack: Uint8Array, needle: string): boolean {
  const target = encoder.encode(needle);
  if (target.length === 0) return false;
  outer: for (let i = 0; i + target.length <= haystack.length; i++) {
    for (let j = 0; j < target.length; j++)
      if (haystack[i + j] !== target[j]) continue outer;
    return true;
  }
  return false;
}

/** Every string a decoded value holds: text, object keys, bytes read as UTF-8, map entries. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (value instanceof Uint8Array) out.push(utf8.decode(value));
  else if (value instanceof ArrayBuffer) out.push(utf8.decode(value));
  else if (value instanceof Map)
    for (const [key, item] of value) {
      strings(key, out);
      strings(item, out);
    }
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === "object" && !(value instanceof Date))
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      strings(item, out);
    }
  return out;
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function scanTableForSubject(
  options: ScanOptions,
): Promise<ScanReport> {
  const { blobs, needles } = options;
  const report: ScanReport = { scanned: [], hits: [], unscanned: [] };
  const check = (key: string, where: string, texts: readonly string[]) => {
    for (const needle of needles)
      if (texts.some((text) => text.includes(needle)))
        report.hits.push({ key, where, needle });
  };
  const prefix = options.locations.toKey(
    `${options.location.replace(/\/+$/, "")}/x`,
  );
  const base = prefix.slice(0, -1);
  let cursor: Cursor | undefined;
  do {
    const page = await blobs.list(base, cursor, 1000);
    for (const key of page.items) {
      const body = await blobs.get(key);
      if (!body) continue;
      const bytes = await readAllBytes(body);
      for (const needle of needles)
        if (containsBytes(bytes, needle))
          report.hits.push({ key, where: "raw bytes", needle });
      try {
        if (key.endsWith(".parquet")) {
          const buffer = bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ) as ArrayBuffer;
          const rows = await parquetReadObjects({ file: buffer });
          check(key, "parquet rows", strings(rows));
          const footer = parquetMetadata(buffer);
          check(
            key,
            "parquet statistics",
            strings(
              footer.row_groups.flatMap((group) =>
                group.columns.map((chunk) => chunk.meta_data?.statistics),
              ),
            ),
          );
          check(
            key,
            "parquet key-value metadata",
            strings(footer.key_value_metadata ?? []),
          );
        } else if (key.endsWith(".avro")) {
          const container = await readAvroContainer(bytes);
          check(key, "avro header", strings(container.metadata));
          check(key, "avro entries", strings(container.records));
        } else if (key.endsWith(".puffin")) {
          const puffin = readPuffin(bytes);
          check(key, "puffin footer", strings(puffin.metadata));
          for (let i = 0; i < puffin.metadata.blobs.length; i++)
            for (const needle of needles)
              if (containsBytes(puffin.blob(i), needle))
                report.hits.push({ key, where: "puffin blob", needle });
        } else if (key.endsWith(".json")) {
          const text =
            bytes[0] === 0x1f && bytes[1] === 0x8b
              ? utf8.decode(await gunzip(bytes))
              : utf8.decode(bytes);
          check(key, "json", [text]);
        } else {
          report.unscanned.push(key);
          continue;
        }
      } catch {
        report.unscanned.push(key);
        continue;
      }
      report.scanned.push(key);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return report;
}
