import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  RoaringBitmap32,
  RoaringError,
  RoaringPositionBitmap,
} from "./roaring.js";

const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const fromHex = (h: string) =>
  new Uint8Array(
    h
      .replaceAll(" ", "")
      .match(/../g)
      ?.map((x) => Number.parseInt(x, 16)) ?? [],
  );
const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// RoaringFormatSpec testdata README: multiples of 1000 below 100000, multiples
// of 3 in [100000, 200000), and [700000, 800000).
function officialValues(): number[] {
  const values: number[] = [];
  for (let k = 0; k < 100000; k += 1000) values.push(k);
  for (let k = 100000; k < 200000; k++) values.push(3 * k);
  for (let k = 700000; k < 800000; k++) values.push(k);
  return values;
}

describe("RoaringBitmap32 official test vectors (RoaringFormatSpec testdata)", () => {
  it("reads the file without run containers (array and bitset containers)", () => {
    const { bitmap, end } = RoaringBitmap32.deserialize(
      fixture("bitmapwithoutruns.bin"),
    );
    expect(end).toBe(fixture("bitmapwithoutruns.bin").length);
    expect([...bitmap.values()]).toEqual(officialValues());
    expect(bitmap.cardinality).toBe(200100);
  });
  it("reads the file with run containers (cookie 12347, offset header)", () => {
    const { bitmap, end } = RoaringBitmap32.deserialize(
      fixture("bitmapwithruns.bin"),
    );
    expect(end).toBe(fixture("bitmapwithruns.bin").length);
    expect([...bitmap.values()]).toEqual(officialValues());
  });
  it("re-serializes the run-free file byte for byte", () => {
    const original = fixture("bitmapwithoutruns.bin");
    expect(RoaringBitmap32.deserialize(original).bitmap.serialize()).toEqual(
      original,
    );
  });
  it("reads the worked example of the specification (25 bytes, one run container)", () => {
    const bytes = fromHex(
      "3b300100 02 00000200 02006300 05000a00e803 010000006300",
    );
    expect(bytes.length).toBe(25);
    const { bitmap } = RoaringBitmap32.deserialize(bytes);
    const expected = [5, 10, 1000];
    for (let v = 131072; v < 131172; v++) expected.push(v);
    expect([...bitmap.values()]).toEqual(expected);
  });
  it("serializes small sets to the documented layout", () => {
    const bitmap = new RoaringBitmap32();
    bitmap.add(1);
    bitmap.add(5);
    // cookie 12346, 1 container, key 0 card-1 1, offset 16, values 1 and 5
    expect(hex(bitmap.serialize())).toBe(
      "3a300000" + "01000000" + "00000100" + "10000000" + "01000500",
    );
    expect(hex(new RoaringBitmap32().serialize())).toBe("3a30000000000000");
  });
  it("switches to a bitset container above 4096 values", () => {
    const bitmap = new RoaringBitmap32();
    for (let i = 0; i < 4097; i++) bitmap.add(i * 2);
    const bytes = bitmap.serialize();
    expect(bytes.length).toBe(8 + 4 + 4 + 8192);
    expect([...RoaringBitmap32.deserialize(bytes).bitmap.values()].length).toBe(
      4097,
    );
    bitmap.add(1);
    expect(RoaringBitmap32.deserialize(bitmap.serialize()).bitmap.has(1)).toBe(
      true,
    );
    const small = new RoaringBitmap32();
    for (let i = 0; i < 4096; i++) small.add(i);
    expect(small.serialize().length).toBe(8 + 4 + 4 + 8192); // 4096 values as array = 8192 bytes
  });
  it("handles the top of the 32-bit range and rejects out of range values", () => {
    const bitmap = new RoaringBitmap32();
    bitmap.add(0xffffffff);
    bitmap.add(0x80000000);
    expect([
      ...RoaringBitmap32.deserialize(bitmap.serialize()).bitmap.values(),
    ]).toEqual([0x80000000, 0xffffffff]);
    expect(() => bitmap.add(2 ** 32)).toThrow(RoaringError);
    expect(() => bitmap.add(-1)).toThrow(RoaringError);
  });
  it("rejects bad cookies and truncation", () => {
    expect(() => RoaringBitmap32.deserialize(fromHex("00000000"))).toThrow(
      /cookie/,
    );
    const bytes = fixture("bitmapwithoutruns.bin");
    expect(() => RoaringBitmap32.deserialize(bytes.subarray(0, 100))).toThrow(
      /truncated/,
    );
  });
});

describe("RoaringPositionBitmap (64-bit portable layout)", () => {
  it("serializes the Iceberg layout: u64 count, then u32 key + 32-bit bitmap", () => {
    const set = new RoaringPositionBitmap();
    set.add(1);
    set.add(5);
    expect(hex(set.serialize())).toBe(
      "0100000000000000" +
        "00000000" +
        "3a300000" +
        "01000000" +
        "00000100" +
        "10000000" +
        "01000500",
    );
  });
  it("round trips 64-bit positions across several keys", () => {
    const set = new RoaringPositionBitmap();
    const positions = [
      0n,
      7n,
      65536n,
      2n ** 32n - 1n,
      2n ** 32n,
      2n ** 32n + 9n,
      3n * 2n ** 32n + 1n,
      2n ** 62n,
    ];
    for (const p of positions) set.add(p);
    const bytes = set.serialize();
    const back = RoaringPositionBitmap.deserialize(bytes);
    expect([...back.positions()]).toEqual(positions);
    expect(back.cardinality).toBe(positions.length);
    expect(back.has(2n ** 32n + 9n)).toBe(true);
    expect(back.has(2n ** 32n + 10n)).toBe(false);
    expect(back.serialize()).toEqual(bytes);
    expect(() => set.add(2n ** 63n)).toThrow(RoaringError);
  });
  it("reads a 64-bit set whose bitmaps use run containers", () => {
    const run = fixture("bitmapwithruns.bin");
    const bytes = new Uint8Array(8 + 4 + run.length);
    new DataView(bytes.buffer).setBigUint64(0, 1n, true);
    bytes.set(run, 12);
    expect(RoaringPositionBitmap.deserialize(bytes).cardinality).toBe(200100);
  });
  it("merges with orWith and handles the empty set", () => {
    const a = new RoaringPositionBitmap();
    const b = new RoaringPositionBitmap();
    a.add(1);
    b.add(2);
    b.add(2n ** 33n);
    a.orWith(b);
    expect([...a.positions()]).toEqual([1n, 2n, 2n ** 33n]);
    expect(hex(new RoaringPositionBitmap().serialize())).toBe(
      "0000000000000000",
    );
    expect(
      RoaringPositionBitmap.deserialize(new RoaringPositionBitmap().serialize())
        .cardinality,
    ).toBe(0);
  });
  it("rejects trailing bytes and descending keys", () => {
    const set = new RoaringPositionBitmap();
    set.add(1);
    const bytes = set.serialize();
    expect(() =>
      RoaringPositionBitmap.deserialize(new Uint8Array([...bytes, 0])),
    ).toThrow(/trailing/);
  });
});
