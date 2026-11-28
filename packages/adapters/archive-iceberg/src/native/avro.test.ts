import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  AvroError,
  type AvroSchema,
  decodeAvro,
  encodeAvro,
  ParsedAvroSchema,
  readAvroContainer,
  writeAvroContainer,
} from "./avro.js";

const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const schema = (s: AvroSchema) => new ParsedAvroSchema(s);
const sync = new Uint8Array(16).map((_, i) => i + 1);

describe("avro datum encoding", () => {
  // Vectors from the Avro 1.11 specification: "Binary Encoding".
  it("zig-zag longs", () => {
    const long = schema("long");
    const cases: Array<[bigint, string]> = [
      [0n, "00"],
      [-1n, "01"],
      [1n, "02"],
      [-2n, "03"],
      [2n, "04"],
      [64n, "8001"],
      [-65n, "8101"],
      [-(2n ** 63n), "ffffffffffffffffff01"],
      [2n ** 63n - 1n, "feffffffffffffffff01"],
    ];
    for (const [value, expected] of cases) {
      expect(hex(encodeAvro(long, value))).toBe(expected);
      expect(decodeAvro(long, encodeAvro(long, value))).toBe(value);
    }
    expect(() => encodeAvro(long, 2n ** 63n)).toThrow(AvroError);
  });
  it("ints, strings, the spec record and union examples", () => {
    expect(hex(encodeAvro(schema("int"), -(2 ** 31)))).toBe("ffffffff0f");
    expect(
      decodeAvro(schema("int"), encodeAvro(schema("int"), -(2 ** 31))),
    ).toBe(-(2 ** 31));
    expect(hex(encodeAvro(schema("string"), "foo"))).toBe("06666f6f");
    const rec = schema({
      type: "record",
      name: "test",
      fields: [
        { name: "a", type: "long" },
        { name: "b", type: "string" },
      ],
    });
    expect(hex(encodeAvro(rec, { a: 27n, b: "foo" }))).toBe("36" + "06666f6f");
    const union = schema(["null", "string"]);
    expect(hex(encodeAvro(union, null))).toBe("00");
    expect(hex(encodeAvro(union, "a"))).toBe("020261");
    expect(decodeAvro(union, encodeAvro(union, "a"))).toBe("a");
    const arr = schema({ type: "array", items: "long" });
    expect(hex(encodeAvro(arr, [3n, 27n]))).toBe("04063600");
    expect(decodeAvro(arr, encodeAvro(arr, [3n, 27n]))).toEqual([3n, 27n]);
  });
  it("floats, bytes, fixed, enum, map, nested references", () => {
    const s = schema({
      type: "record",
      name: "all",
      fields: [
        { name: "f", type: "float" },
        { name: "d", type: "double" },
        { name: "b", type: "bytes" },
        { name: "x", type: { type: "fixed", name: "fx", size: 2 } },
        { name: "y", type: "fx" },
        { name: "e", type: { type: "enum", name: "en", symbols: ["A", "B"] } },
        { name: "m", type: { type: "map", values: "int" } },
        { name: "t", type: "boolean" },
      ],
    });
    const value = {
      f: 1.5,
      d: -2.25,
      b: new Uint8Array([1, 2, 3]),
      x: new Uint8Array([9, 8]),
      y: new Uint8Array([7, 6]),
      e: "B",
      m: new Map([["k", 5]]),
      t: true,
    };
    expect(decodeAvro(s, encodeAvro(s, value))).toEqual(value);
  });
  it("decodes negative-count blocks and rejects bad input", () => {
    const arr = schema({ type: "array", items: "int" });
    // block count -2 with byte size 2, items 1 and 2, terminator
    expect(
      decodeAvro(arr, new Uint8Array([0x03, 0x04, 0x02, 0x04, 0x00])),
    ).toEqual([1, 2]);
    expect(() =>
      decodeAvro(schema("string"), new Uint8Array([0x0a, 0x61])),
    ).toThrow(AvroError);
    expect(() =>
      decodeAvro(schema("int"), new Uint8Array([0x02, 0x00])),
    ).toThrow(/trailing/);
    expect(() => schema(["null", "int", "string"])).toThrow(AvroError);
  });
});

describe("avro object container files", () => {
  const rec = schema({
    type: "record",
    name: "r",
    fields: [
      { name: "id", type: "long" },
      { name: "name", type: ["null", "string"], default: null },
    ],
  });
  const records = [
    { id: 1n, name: "a" },
    { id: 2n, name: null },
    { id: 3n, name: "c" },
  ];

  it("writes the header layout of the specification (null codec)", () => {
    const bytes = writeAvroContainer(rec, [], { syncMarker: sync });
    expect(hex(bytes.subarray(0, 4))).toBe("4f626a01");
    expect(hex(bytes.subarray(bytes.length - 16))).toBe(hex(sync));
    expect(new TextDecoder().decode(bytes)).toContain("avro.codec");
  });
  it("round trips across blocks, with user metadata", async () => {
    const bytes = writeAvroContainer(rec, records, {
      syncMarker: sync,
      blockRecords: 2,
      metadata: { hello: "world" },
    });
    const read = await readAvroContainer(bytes);
    expect(read.records).toEqual(records);
    expect(read.metadata.get("hello")).toBe("world");
    expect(read.metadata.get("avro.codec")).toBe("null");
  });
  it("reads deflate blocks (what Spark and Iceberg Java write)", async () => {
    const body = encodeBlock(records);
    const file = containerWith(
      "deflate",
      new Uint8Array(deflateRawSync(body)),
      3,
    );
    const read = await readAvroContainer(file);
    expect(read.records).toEqual(records);
    expect(read.metadata.get("avro.codec")).toBe("deflate");
  });
  it("rejects unsupported codecs, bad magic and a corrupted sync marker", async () => {
    const bytes = writeAvroContainer(rec, records, { syncMarker: sync });
    const corrupt = bytes.slice();
    corrupt[corrupt.length - 1] ^= 0xff;
    await expect(readAvroContainer(corrupt)).rejects.toThrow(/sync/);
    await expect(
      readAvroContainer(new Uint8Array([1, 2, 3, 4])),
    ).rejects.toThrow(/not an Avro/);
    const snappy = containerWith("snappy", new Uint8Array([0, 0, 0, 0]), 1);
    await expect(readAvroContainer(snappy)).rejects.toThrow(
      /unsupported Avro codec/,
    );
  });
});

function encodeBlock(records: Array<{ id: bigint; name: string | null }>) {
  const s = schema({
    type: "record",
    name: "r",
    fields: [
      { name: "id", type: "long" },
      { name: "name", type: ["null", "string"], default: null },
    ],
  });
  const parts = records.map((r) => encodeAvro(s, r));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const recordSchemaJson = {
  type: "record",
  name: "r",
  fields: [
    { name: "id", type: "long" },
    { name: "name", type: ["null", "string"], default: null },
  ],
};

/** A container with a single block of `data` (already compressed) under `codec`. */
function containerWith(codec: string, data: Uint8Array, count: number) {
  const meta = new Map<string, Uint8Array>([
    ["avro.schema", new TextEncoder().encode(JSON.stringify(recordSchemaJson))],
    ["avro.codec", new TextEncoder().encode(codec)],
  ]);
  const header = encodeAvro(schema({ type: "map", values: "bytes" }), meta);
  const lens = [count * 2, data.length * 2]; // zig-zag, both below 64
  const out = new Uint8Array(4 + header.length + 16 + 2 + data.length + 16);
  out.set([0x4f, 0x62, 0x6a, 0x01]);
  out.set(header, 4);
  out.set(sync, 4 + header.length);
  out.set(lens, 4 + header.length + 16);
  out.set(data, 4 + header.length + 18);
  out.set(sync, 4 + header.length + 18 + data.length);
  return out;
}
