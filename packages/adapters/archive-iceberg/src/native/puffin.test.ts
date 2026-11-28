import { describe, expect, it } from "vitest";
import { crc32 } from "./crc32.js";
import {
  type BlobMetadata,
  decodeDeletionVector,
  encodeDeletionVector,
  PUFFIN_MAGIC,
  PuffinError,
  parsePuffinFooter,
  puffinFooterLength,
  readPuffin,
  writeDeletionVectorPuffin,
  writePuffin,
} from "./puffin.js";
import { RoaringPositionBitmap } from "./roaring.js";

const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const positions = (...values: Array<number | bigint>) => {
  const set = new RoaringPositionBitmap();
  for (const v of values) set.add(v);
  return set;
};

describe("deletion-vector-v1 blob", () => {
  // Hand-assembled from the Puffin spec; the CRC-32 (0x3e6e302f) comes from
  // Python zlib.crc32 over magic + vector, independent of this codebase.
  const GOLDEN =
    "00000024" + // length of magic + vector, big endian
    "d1d33964" + // magic
    "0100000000000000" + // one 32-bit bitmap
    "00000000" + // key 0
    "3a300000010000000000010010000000" +
    "01000500" + // bitmap {1, 5}
    "3e6e302f"; // crc-32, big endian

  it("encodes to the golden bytes", () => {
    expect(hex(encodeDeletionVector(positions(1, 5)))).toBe(GOLDEN);
  });
  it("decodes the golden bytes", () => {
    const bytes = new Uint8Array(
      GOLDEN.match(/../g)?.map((x) => Number.parseInt(x, 16)) ?? [],
    );
    expect([...decodeDeletionVector(bytes).positions()]).toEqual([1n, 5n]);
    expect(crc32(bytes.subarray(4, bytes.length - 4))).toBe(0x3e6e302f);
  });
  it("detects a corrupted vector, magic and length", () => {
    const good = encodeDeletionVector(positions(1, 5));
    const flip = (i: number) => {
      const copy = good.slice();
      copy[i] ^= 1;
      return copy;
    };
    expect(() => decodeDeletionVector(flip(20))).toThrow(/CRC/);
    expect(() => decodeDeletionVector(flip(5))).toThrow(/magic/);
    expect(() => decodeDeletionVector(flip(3))).toThrow(/length/);
    expect(() => decodeDeletionVector(good.subarray(0, 10))).toThrow(
      PuffinError,
    );
  });
  it("round trips large sparse and dense vectors", () => {
    const set = positions(
      ...Array.from({ length: 10000 }, (_, i) => i * 7),
      2n ** 33n + 3n,
    );
    const back = decodeDeletionVector(encodeDeletionVector(set));
    expect(back.cardinality).toBe(10001);
    expect(back.has(7)).toBe(true);
    expect(back.has(8)).toBe(false);
  });
});

describe("Puffin file", () => {
  it("lays out magic, blob, footer, size, flags, magic", () => {
    const { bytes, metadata } = writePuffin(
      [
        {
          type: "test",
          data: new Uint8Array([1, 2, 3]),
          properties: { k: "v" },
        },
      ],
      { "created-by": "t" },
    );
    expect(hex(bytes.subarray(0, 7))).toBe("50464131010203");
    expect(metadata.blobs[0]).toMatchObject({
      offset: 4,
      length: 3,
      "snapshot-id": -1,
      "sequence-number": -1,
      fields: [],
    });
    const tail = bytes.subarray(bytes.length - 12);
    expect(hex(tail.subarray(4, 8))).toBe("00000000"); // flags
    expect(hex(tail.subarray(8))).toBe(hex(PUFFIN_MAGIC));
    const payloadSize = new DataView(tail.buffer, tail.byteOffset).getInt32(
      0,
      true,
    );
    expect(puffinFooterLength(tail)).toBe(4 + payloadSize + 12);
    const footerStart = bytes.length - puffinFooterLength(tail);
    expect(footerStart).toBe(7);
    expect(hex(bytes.subarray(footerStart, footerStart + 4))).toBe(
      hex(PUFFIN_MAGIC),
    );
    expect(parsePuffinFooter(bytes.subarray(footerStart))).toEqual(metadata);
  });
  it("writes and reads a deletion vector file with the required properties", () => {
    const written = writeDeletionVectorPuffin(
      "s3://b/data/f.parquet",
      positions(3, 9, 70000),
    );
    expect(written.offset).toBe(4);
    expect(written.cardinality).toBe(3);
    const file = readPuffin(written.bytes);
    const meta = file.metadata.blobs[0] as BlobMetadata;
    expect(meta).toMatchObject({
      type: "deletion-vector-v1",
      "snapshot-id": -1,
      "sequence-number": -1,
      offset: written.offset,
      length: written.length,
      properties: {
        "referenced-data-file": "s3://b/data/f.parquet",
        cardinality: "3",
      },
    });
    expect(meta["compression-codec"]).toBeUndefined();
    expect([...decodeDeletionVector(file.blob(0)).positions()]).toEqual([
      3n,
      9n,
      70000n,
    ]);
  });
  it("holds several blobs at the offsets its footer states", () => {
    const { bytes, metadata } = writePuffin([
      { type: "a", data: new Uint8Array([1]) },
      { type: "b", data: new Uint8Array([2, 2]) },
    ]);
    expect(metadata.blobs.map((b) => [b.offset, b.length])).toEqual([
      [4, 1],
      [5, 2],
    ]);
    expect(readPuffin(bytes).blob(1)).toEqual(new Uint8Array([2, 2]));
  });
  it("rejects malformed files and unsupported compression", () => {
    const { bytes } = writePuffin([{ type: "a", data: new Uint8Array([1]) }]);
    expect(() => readPuffin(new Uint8Array(20))).toThrow(/not a Puffin/);
    const badTail = bytes.slice();
    badTail[badTail.length - 1] ^= 1;
    expect(() => readPuffin(badTail)).toThrow(/magic/);
    const compressed = bytes.slice();
    compressed[compressed.length - 8] = 1;
    expect(() => readPuffin(compressed)).toThrow(/compressed/);
  });
});
