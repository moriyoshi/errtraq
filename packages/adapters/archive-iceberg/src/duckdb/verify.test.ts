import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { ObjectStorage } from "./session.js";
import { scanForSubject } from "./verify.js";

const LOCATION = "s3://b/t";
const enc = new TextEncoder();

function puffin(blobs: Uint8Array[], footer: object = {}): Uint8Array {
  const parts: number[] = [0x50, 0x46, 0x41, 0x31];
  const listed: { offset: number; length: number }[] = [];
  for (const blob of blobs) {
    listed.push({ offset: parts.length, length: blob.length });
    parts.push(...blob);
  }
  const json = enc.encode(JSON.stringify({ blobs: listed, ...footer }));
  parts.push(0x50, 0x46, 0x41, 0x31, ...json);
  const tail = new Uint8Array(8);
  new DataView(tail.buffer).setInt32(0, json.length, true);
  parts.push(...tail, 0x50, 0x46, 0x41, 0x31);
  return new Uint8Array(parts);
}

function fixture(
  files: Record<string, Uint8Array | string>,
  rows: Record<string, unknown[]>,
) {
  const storage: ObjectStorage = {
    list: async () =>
      Object.keys(files).map((name) => ({
        uri: `${LOCATION}/${name}`,
        lastModified: 0,
      })),
    get: async (uri) => {
      const body = files[uri.slice(LOCATION.length + 1)];
      return typeof body === "string" ? enc.encode(body) : (body as Uint8Array);
    },
    delete: async () => undefined,
  };
  // the fake DuckDB answers by the file named in the statement
  const all = async (sql: string) => {
    const name = /'s3:\/\/b\/t\/([^']+)'/.exec(sql)?.[1] ?? "";
    return (
      rows[
        `${sql.includes("parquet_metadata") ? "stats:" : sql.includes("parquet_kv") ? "kv:" : ""}${name}`
      ] ?? []
    ).map((row) => ({
      j: JSON.stringify(row),
    }));
  };
  return { storage, all };
}

describe("scanForSubject", () => {
  it("decodes parquet rows and statistics, avro blobs, puffin and gzipped table metadata", async () => {
    const needle = "subject@example.org";
    const { storage, all } = fixture(
      {
        "data/a.parquet": "",
        "data/clean.parquet": "",
        "metadata/m.avro": "",
        "metadata/ml.avro": "",
        "data/dv.puffin": puffin([
          enc.encode("xx"),
          enc.encode(`..${needle}..`),
        ]),
        "data/clean.puffin": puffin([new Uint8Array([1, 2, 3])], {
          properties: { "created-by": "duckdb" },
        }),
        "metadata/00001.gz.metadata.json": gzipSync(
          JSON.stringify({ properties: { note: needle } }),
        ),
        "metadata/00002.gz.metadata.json": gzipSync(
          JSON.stringify({ properties: {} }),
        ),
        "metadata/odd.bin": "??",
      },
      {
        "a.parquet": [{ event: JSON.stringify({ user: { email: needle } }) }],
        "data/a.parquet": [
          { event: JSON.stringify({ user: { email: needle } }) },
        ],
        "stats:data/a.parquet": [{ stats_min_value: "other@example.org" }],
        "data/clean.parquet": [{ event: "{}" }],
        // DuckDB prints non-printable blob bytes as \xNN: "\xC3\xA9" is é, the rest ASCII
        "metadata/m.avro": [
          {
            data_file: { lower_bounds: [{ key: 2, value: `\\x00${needle}` }] },
          },
        ],
        "metadata/ml.avro": [{ manifest_path: "s3://b/t/metadata/m.avro" }],
      },
    );
    const report = await scanForSubject({
      all,
      storage,
      location: LOCATION,
      needles: [needle],
    });
    expect(report.unscanned).toEqual(["s3://b/t/metadata/odd.bin"]);
    expect(
      report.hits
        .map((h) => `${h.uri.slice(LOCATION.length + 1)}: ${h.where}`)
        .sort(),
    ).toEqual(
      [
        "data/a.parquet: parquet rows",
        "data/dv.puffin: puffin blob",
        "metadata/00001.gz.metadata.json: table metadata",
        "metadata/m.avro: avro entries",
      ].sort(),
    );
    expect(report.scanned).toContain("s3://b/t/data/clean.puffin");
    expect(report.scanned).toContain(
      "s3://b/t/metadata/00002.gz.metadata.json",
    );
  });
  it("reports a Puffin file it cannot decode instead of passing it", async () => {
    const { storage, all } = fixture({ "data/bad.puffin": "not puffin" }, {});
    const report = await scanForSubject({
      all,
      storage,
      location: LOCATION,
      needles: ["x"],
    });
    expect(report.unscanned).toEqual(["s3://b/t/data/bad.puffin"]);
    expect(report.scanned).toEqual([]);
  });
});
