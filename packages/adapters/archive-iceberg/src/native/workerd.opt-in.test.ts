// Opt-in: bundle the codecs for Workers (esbuild, browser platform, no Node built-ins) and run
// their self-checks inside workerd through Miniflare, including `deflate` reading through
// DecompressionStream and WebCrypto sync markers.
//
//   ERRTRAQ_WORKERD_CHECK=1 pnpm exec vitest run packages/adapters/archive-iceberg/src/native/workerd
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { encodeAvro, ParsedAvroSchema } from "./avro.js";

const enabled = Boolean(process.env.ERRTRAQ_WORKERD_CHECK);
const here = fileURLToPath(new URL(".", import.meta.url));

/** An Avro container with one deflate block holding the records {x: 7} and {x: 8}. */
function deflateContainer(): string {
  const sync = new Uint8Array(16).fill(9);
  const schema = {
    type: "record",
    name: "r",
    fields: [{ name: "x", type: "int" }],
  };
  const header = encodeAvro(
    new ParsedAvroSchema({ type: "map", values: "bytes" }),
    new Map([
      ["avro.schema", new TextEncoder().encode(JSON.stringify(schema))],
      ["avro.codec", new TextEncoder().encode("deflate")],
    ]),
  );
  const body = new Uint8Array(deflateRawSync(new Uint8Array([14, 16]))); // zig-zag 7, 8
  const out = [
    0x4f,
    0x62,
    0x6a,
    0x01,
    ...header,
    ...sync,
    4,
    body.length * 2,
    ...body,
    ...sync,
  ];
  return Buffer.from(out).toString("base64");
}

const ENTRY = (deflated: string) => `
import {
  RoaringPositionBitmap, crc32, decodeDeletionVector, readAvroContainer, readManifest,
  readManifestList, readPuffin, writeAvroContainer, writeDeletionVectorPuffin, writeManifest,
  writeManifestList, ParsedAvroSchema,
} from "./index.ts";
export default {
  async fetch() {
    const checks = {};
    checks.crc32 = crc32(new TextEncoder().encode("123456789")) === 0xcbf43926;
    const set = new RoaringPositionBitmap();
    for (const p of [1, 5, 70000, 2n ** 33n + 7n]) set.add(p);
    const dv = writeDeletionVectorPuffin("s3://b/f.parquet", set);
    const puffin = readPuffin(dv.bytes);
    checks.puffin = decodeDeletionVector(puffin.blob(0)).cardinality === 4;
    const manifest = writeManifest({
      formatVersion: 3, content: "data",
      partitionFields: [{ fieldId: 1000, name: "d", avroType: "int" }],
      schemaJson: "{}", schemaId: 0, partitionSpecJson: "[]", partitionSpecId: 0,
      entries: [{ status: 1, snapshotId: 5n, sequenceNumber: null, fileSequenceNumber: null,
        dataFile: { content: 0, filePath: "s3://b/a.parquet", fileFormat: "parquet",
          partition: { d: 3 }, recordCount: 2n, fileSizeInBytes: 9n } }],
    });
    checks.manifest = (await readManifest(manifest)).entries[0].dataFile.filePath === "s3://b/a.parquet";
    const list = writeManifestList({ formatVersion: 3, snapshotId: 5n, sequenceNumber: 1n, manifests: [] });
    checks.list = (await readManifestList(list)).manifests.length === 0;
    const bin = Uint8Array.from(atob(${JSON.stringify(deflated)}), (c) => c.charCodeAt(0));
    const inflated = await readAvroContainer(bin);
    checks.deflate = inflated.records.map((r) => r.x).join() === "7,8";
    const schema = new ParsedAvroSchema({ type: "record", name: "r", fields: [{ name: "x", type: "int" }] });
    const plain = writeAvroContainer(schema, [{ x: 7 }, { x: 8 }]);
    const read = await readAvroContainer(plain);
    checks.container = read.records.length === 2;
    return Response.json(checks);
  },
};
`;

describe.skipIf(!enabled)("codecs in workerd", () => {
  it("bundles without Node built-ins and passes its self-checks", async () => {
    const require = createRequire(
      new URL("../../../../cli/package.json", import.meta.url),
    );
    const { build } = require("esbuild") as {
      build: (options: Record<string, unknown>) => Promise<{
        outputFiles: Array<{ text: string }>;
      }>;
    };
    const { Miniflare } = await import("miniflare");
    const result = await build({
      stdin: {
        contents: ENTRY(deflateContainer()),
        resolveDir: here,
        loader: "ts",
        sourcefile: "entry.ts",
      },
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      logLevel: "silent",
    });
    const code = result.outputFiles[0]?.text ?? "";
    // No Node built-ins: an esbuild `__require` shim for a bundled UMD helper (core's barrel) is fine.
    expect(code).not.toMatch(/node:|\brequire\("/);
    const mf = new Miniflare({
      modules: true,
      compatibilityDate: "2025-01-01",
      script: code,
    });
    try {
      const response = await mf.dispatchFetch("http://localhost/");
      expect(await response.json()).toEqual({
        crc32: true,
        puffin: true,
        manifest: true,
        list: true,
        container: true,
        deflate: true,
      });
    } finally {
      await mf.dispose();
    }
  });
});
