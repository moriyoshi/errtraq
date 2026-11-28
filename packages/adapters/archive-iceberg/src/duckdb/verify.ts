// Verification helper for physical erasure: decode every object under the table location and look
// for a subject value, instead of byte-grepping (Parquet pages are compressed and dictionary
// encoded, so a byte search proves nothing). Parquet files are read through DuckDB (rows, column
// statistics, key-value metadata), Avro manifests and manifest lists through `read_avro` (column
// bounds are bytes, decoded as UTF-8), Puffin files by their footer and blobs, table metadata as
// (possibly gzipped) JSON. An object of any other kind is reported as unscanned, never skipped.
import { gunzipSync } from "node:zlib";
import type { EngineSession, ObjectStorage } from "./session.js";
import { quoteLiteral } from "./sql.js";

export interface ScanOptions {
  all: EngineSession["all"];
  storage: ObjectStorage;
  /** The table location, `s3://bucket/prefix`. */
  location: string;
  /** Values that must not appear anywhere (an email, a user id). */
  needles: readonly string[];
}

export interface ScanHit {
  uri: string;
  /** Where in the object the value was found. */
  where: string;
  needle: string;
}

export interface ScanReport {
  /** Every object that was decoded. */
  scanned: string[];
  hits: ScanHit[];
  /** Objects of a kind the helper cannot decode (the caller should treat them as failures). */
  unscanned: string[];
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

/** DuckDB prints non-printable BLOB bytes as `\xNN`; turn those runs back into text. */
function unescapeBlob(text: string): string {
  if (!text.includes("\\x")) return text;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let index = 0;
  while (index < text.length) {
    const match = /^\\x([0-9A-Fa-f]{2})/.exec(text.slice(index, index + 4));
    if (match?.[1]) {
      bytes.push(Number.parseInt(match[1], 16));
      index += 4;
    } else {
      const point = text.codePointAt(index) ?? 0;
      const char = String.fromCodePoint(point);
      bytes.push(...encoder.encode(char));
      index += char.length;
    }
  }
  return utf8.decode(new Uint8Array(bytes));
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
    const decoded = unescapeBlob(value);
    if (decoded !== value) out.push(decoded);
  } else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      strings(item, out);
    }
  return out;
}

function parseJsonColumn(
  row: Record<string, unknown>,
  column: string,
): unknown {
  const value = row[column];
  return typeof value === "string" ? JSON.parse(value) : value;
}

function containsBytes(haystack: Uint8Array, needle: string): boolean {
  const target = new TextEncoder().encode(needle);
  if (target.length === 0) return false;
  outer: for (let i = 0; i + target.length <= haystack.length; i++) {
    for (let j = 0; j < target.length; j++)
      if (haystack[i + j] !== target[j]) continue outer;
    return true;
  }
  return false;
}

const MAGIC = [0x50, 0x46, 0x41, 0x31]; // "PFA1"

/** The footer JSON and the blobs of a Puffin file. Throws when the structure is not understood. */
function decodePuffin(bytes: Uint8Array): {
  footer: unknown;
  blobs: Uint8Array[];
} {
  const isMagic = (at: number) => MAGIC.every((b, i) => bytes[at + i] === b);
  if (bytes.length < 16 || !isMagic(0) || !isMagic(bytes.length - 4))
    throw new Error("not a Puffin file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint32(bytes.length - 8, true);
  if (flags & 1) throw new Error("compressed Puffin footer");
  const payloadSize = view.getInt32(bytes.length - 12, true);
  const payloadStart = bytes.length - 12 - payloadSize;
  if (payloadSize < 0 || payloadStart < 8) throw new Error("bad Puffin footer");
  const footer: unknown = JSON.parse(
    utf8.decode(bytes.subarray(payloadStart, payloadStart + payloadSize)),
  );
  const listed = (footer as { blobs?: { offset: number; length: number }[] })
    .blobs;
  const blobs = (listed ?? []).map((blob) => {
    if (
      !Number.isInteger(blob.offset) ||
      !Number.isInteger(blob.length) ||
      blob.offset < 0 ||
      blob.offset + blob.length > payloadStart
    )
      throw new Error("bad Puffin blob range");
    return bytes.subarray(blob.offset, blob.offset + blob.length);
  });
  return { footer, blobs };
}

export async function scanForSubject(
  options: ScanOptions,
): Promise<ScanReport> {
  const { all, storage, needles } = options;
  const report: ScanReport = { scanned: [], hits: [], unscanned: [] };
  const check = (uri: string, where: string, texts: readonly string[]) => {
    for (const needle of needles)
      for (const text of texts)
        if (text.includes(needle)) {
          report.hits.push({ uri, where, needle });
          break;
        }
  };
  const checkRows = (uri: string, where: string, rows: unknown[]) => {
    check(
      uri,
      where,
      rows.flatMap((row) => strings(row)),
    );
  };
  const prefix = `${options.location.replace(/\/+$/, "")}/`;
  for (const { uri } of await storage.list(prefix)) {
    const name = uri.slice(prefix.length);
    if (name.endsWith(".parquet")) {
      const literal = quoteLiteral(uri);
      const rows = await all(
        `SELECT CAST(to_json(t) AS VARCHAR) AS j FROM read_parquet(${literal}) t`,
      );
      checkRows(
        uri,
        "parquet rows",
        rows.map((row) => parseJsonColumn(row, "j")),
      );
      const stats = await all(
        `SELECT CAST(to_json(m) AS VARCHAR) AS j FROM (SELECT path_in_schema, stats_min, stats_max, stats_min_value, stats_max_value FROM parquet_metadata(${literal})) m`,
      );
      checkRows(
        uri,
        "parquet statistics",
        stats.map((row) => parseJsonColumn(row, "j")),
      );
      const kv = await all(
        `SELECT CAST(to_json(m) AS VARCHAR) AS j FROM (SELECT * FROM parquet_kv_metadata(${literal})) m`,
      );
      checkRows(
        uri,
        "parquet key-value metadata",
        kv.map((row) => parseJsonColumn(row, "j")),
      );
    } else if (name.endsWith(".avro")) {
      const rows = await all(
        `SELECT CAST(to_json(t) AS VARCHAR) AS j FROM read_avro(${quoteLiteral(uri)}) t`,
      );
      checkRows(
        uri,
        "avro entries",
        rows.map((row) => parseJsonColumn(row, "j")),
      );
    } else if (name.endsWith(".puffin")) {
      try {
        const { footer, blobs } = decodePuffin(await storage.get(uri));
        check(uri, "puffin footer", strings(footer));
        for (const blob of blobs)
          for (const needle of needles)
            if (containsBytes(blob, needle))
              report.hits.push({ uri, where: "puffin blob", needle });
      } catch {
        report.unscanned.push(uri);
        continue;
      }
    } else if (name.endsWith(".metadata.json")) {
      let bytes = await storage.get(uri);
      if (bytes[0] === 0x1f && bytes[1] === 0x8b)
        bytes = new Uint8Array(gunzipSync(bytes));
      check(uri, "table metadata", strings(JSON.parse(utf8.decode(bytes))));
    } else {
      report.unscanned.push(uri);
      continue;
    }
    report.scanned.push(uri);
  }
  return report;
}
