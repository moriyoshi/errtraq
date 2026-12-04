import {
  BundleRejectedError,
  openBundleArchive,
  openBundleZip,
  type RangedSource,
  ZipFormatError,
} from "@moriyoshi/errtraq-core";
import { strToU8, unzipSync, type Zippable, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

/** A source over bytes in memory that records every ranged read. */
function counting(data: Uint8Array) {
  const reads: Array<{ offset: number; length: number }> = [];
  const source: RangedSource = {
    size: data.length,
    read: async (offset, length) => {
      reads.push({ offset, length });
      return data.slice(offset, offset + length);
    },
  };
  return {
    source,
    reads,
    bytes: () => reads.reduce((sum, r) => sum + r.length, 0),
  };
}

/** Deterministic bytes that do not compress. */
function noise(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** `toEqual` on megabytes of typed array is far too slow. */
function sameBytes(actual: Uint8Array | undefined, expected: Uint8Array) {
  expect(actual?.length).toBe(expected.length);
  expect(actual?.every((byte, i) => byte === expected[i])).toBe(true);
}

const MANIFEST = strToU8(JSON.stringify({ files: { a: { type: "x" } } }));

function bundleZip(extra: Zippable = {}, comment?: string) {
  return zipSync(
    {
      "manifest.json": MANIFEST,
      "files/_/_/app.js": strToU8("minified();"),
      "files/_/_/app.js.map": strToU8('{"version":3}'.repeat(50)),
      ...extra,
    },
    comment === undefined ? undefined : ({ comment } as never),
  );
}

describe("openBundleArchive", () => {
  it("serves a bundle smaller than the first tail read from one read", async () => {
    const data = bundleZip();
    const s = counting(data);
    const archive = await openBundleArchive(s.source);
    if (!archive) throw new Error("not a ZIP");
    expect(archive.members.map((m) => m.name)).toEqual([
      "manifest.json",
      "files/_/_/app.js",
      "files/_/_/app.js.map",
    ]);
    const expected = unzipSync(data);
    for (const [name, content] of Object.entries(expected))
      expect(await archive.extract(name)).toEqual(content);
    expect(await archive.extract("absent")).toBeUndefined();
    expect(s.reads).toHaveLength(1);
  });

  it("reads a large bundle's directory and one member, not the whole object", async () => {
    const big = noise(8 * 1024 * 1024);
    const data = bundleZip({ "files/_/_/big.js": [big, { level: 0 }] });
    expect(data.length).toBeGreaterThan(8 * 1024 * 1024);
    const s = counting(data);
    const archive = await openBundleArchive(s.source);
    if (!archive) throw new Error("not a ZIP");
    const manifest = await archive.extract("manifest.json");
    const map = await archive.extract("files/_/_/app.js.map");
    const expected = unzipSync(data);
    expect(manifest).toEqual(expected["manifest.json"]);
    expect(map).toEqual(expected["files/_/_/app.js.map"]);
    // One tail read (it holds the directory), then one read per member.
    expect(s.reads).toHaveLength(3);
    expect(s.bytes()).toBeLessThan(200 * 1024);
    expect(s.reads.every((r) => r.length < data.length)).toBe(true);
    // The big member itself comes out byte for byte.
    sameBytes(await archive.extract("files/_/_/big.js"), big);
  });

  it("reads a central directory larger than the first tail read", async () => {
    const extra: Zippable = {};
    for (let i = 0; i < 3000; i++)
      extra[`files/_/_/chunks/${"x".repeat(40)}-${i}.js`] = strToU8(`c${i}`);
    const data = bundleZip(extra);
    const s = counting(data);
    const archive = await openBundleArchive(s.source, { tailBytes: 4096 });
    if (!archive) throw new Error("not a ZIP");
    expect(archive.members).toHaveLength(3003);
    const expected = unzipSync(data);
    for (const name of [
      "manifest.json",
      `files/_/_/chunks/${"x".repeat(40)}-2999.js`,
    ])
      expect(await archive.extract(name)).toEqual(expected[name]);
    // Tail, then the directory in one read, then the two members.
    expect(s.reads.length).toBeLessThanOrEqual(4);
    const directoryRead = s.reads[1];
    expect(directoryRead?.length).toBeGreaterThan(4096);
  });

  it("finds an end record buried under a long archive comment", async () => {
    const data = bundleZip({}, "c".repeat(3000));
    const s = counting(data);
    const archive = await openBundleArchive(s.source, { tailBytes: 512 });
    if (!archive) throw new Error("not a ZIP");
    expect(await archive.extract("manifest.json")).toEqual(MANIFEST);
    expect(s.reads[0]?.length).toBe(512);
    expect(s.reads).toHaveLength(3);
  });

  it("refuses members past the limit before reading them", async () => {
    const data = bundleZip({ "files/_/_/big.js": noise(100_000) });
    const s = counting(data);
    const archive = await openBundleArchive(s.source, { tailBytes: 1024 });
    if (!archive) throw new Error("not a ZIP");
    const before = s.reads.length;
    await expect(archive.extract("files/_/_/big.js", 1000)).rejects.toThrow(
      BundleRejectedError,
    );
    expect(s.reads).toHaveLength(before);
  });

  it("returns null for data that is not a ZIP", async () => {
    for (const data of [
      new Uint8Array(0),
      strToU8("not a zip at all, but long enough to hold a record"),
      noise(100_000),
      bundleZip().subarray(0, 40),
    ])
      expect(await openBundleArchive(counting(data).source)).toBeNull();
  });

  it("reports corrupt member data as a ZIP error", async () => {
    const data = bundleZip();
    const probe = await openBundleArchive(counting(data).source);
    if (!probe) throw new Error("not a ZIP");
    const v = new DataView(data.buffer);
    const directory = v.getUint32(data.length - 22 + 16, true);
    // Walk the central directory to the map's entry and overwrite the start of its data.
    let at = directory;
    for (let i = 0; i < 2; i++)
      at += 46 + v.getUint16(at + 28, true) + v.getUint16(at + 30, true);
    const local = v.getUint32(at + 42, true);
    const dataAt =
      local +
      30 +
      v.getUint16(local + 26, true) +
      v.getUint16(local + 28, true);
    const broken = data.slice();
    broken.fill(0xff, dataAt, dataAt + 8);
    const archive = await openBundleArchive(counting(broken).source);
    if (!archive) throw new Error("not a ZIP");
    await expect(
      archive.extract("files/_/_/app.js.map"),
    ).rejects.toBeInstanceOf(ZipFormatError);
    expect(await archive.extract("manifest.json")).toEqual(MANIFEST);
  });

  it("propagates I/O failures instead of calling the bundle unreadable", async () => {
    const data = bundleZip();
    const failing: RangedSource = {
      size: data.length,
      read: async () => {
        throw new Error("blob store down");
      },
    };
    await expect(openBundleArchive(failing)).rejects.toThrow("blob store down");
    // A short answer from the store is a ZIP error, not a wrong archive.
    const short: RangedSource = {
      size: data.length,
      read: async (offset, length) => data.slice(offset, offset + length - 1),
    };
    expect(await openBundleArchive(short)).toBeNull();
  });
});

describe("openBundleArchive and the SYSB header", () => {
  const sysb = strToU8("SYSB\u0002\u0000\u0000\u0000");

  it("reads a ZIP whose offsets exclude the prefix", async () => {
    const zip = bundleZip();
    const data = new Uint8Array(8 + zip.length);
    data.set(sysb, 0);
    data.set(zip, 8);
    const archive = await openBundleArchive(counting(data).source);
    if (!archive) throw new Error("not a ZIP");
    const sync = openBundleZip(data, (f) => f.name === "manifest.json");
    expect(await archive.extract("manifest.json")).toEqual(
      sync.files["manifest.json"],
    );
    expect(await archive.extract("files/_/_/app.js")).toEqual(
      strToU8("minified();"),
    );
  });

  it("reads a ZIP whose writer recorded absolute offsets", async () => {
    const zip = bundleZip();
    const data = new Uint8Array(8 + zip.length);
    data.set(sysb, 0);
    data.set(zip, 8);
    const v = new DataView(data.buffer);
    // Shift the recorded offsets by the prefix: the EOCD directory offset and each entry's
    // local header offset.
    const eocd = data.length - 22;
    const directory = v.getUint32(eocd + 16, true);
    v.setUint32(eocd + 16, directory + 8, true);
    for (let at = directory + 8; v.getUint32(at, true) === 0x02014b50; ) {
      v.setUint32(at + 42, v.getUint32(at + 42, true) + 8, true);
      at += 46 + v.getUint16(at + 28, true) + v.getUint16(at + 30, true);
    }
    const archive = await openBundleArchive(counting(data).source);
    if (!archive) throw new Error("not a ZIP");
    expect(await archive.extract("manifest.json")).toEqual(MANIFEST);
    expect(await archive.extract("files/_/_/app.js")).toEqual(
      strToU8("minified();"),
    );
  });
});

/** Build a ZIP whose every size and offset lives in ZIP64 extra fields (all fields saturated). */
function zip64(members: Record<string, Uint8Array>): Uint8Array {
  const parts: Uint8Array[] = [];
  const entries: Array<{
    name: Uint8Array;
    method: number;
    crc: number;
    csize: number;
    usize: number;
    offset: number;
  }> = [];
  let position = 0;
  const push = (bytes: Uint8Array) => {
    parts.push(bytes);
    position += bytes.length;
  };
  const u16 = (n: number) => new Uint8Array([n & 255, (n >> 8) & 255]);
  const u32 = (n: number) =>
    new Uint8Array([
      n & 255,
      (n >>> 8) & 255,
      (n >>> 16) & 255,
      (n >>> 24) & 255,
    ]);
  const u64 = (n: number) => {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(n), true);
    return out;
  };
  const cat = (...a: Uint8Array[]) => {
    const out = new Uint8Array(a.reduce((s, x) => s + x.length, 0));
    let at = 0;
    for (const x of a) {
      out.set(x, at);
      at += x.length;
    }
    return out;
  };
  for (const [name, content] of Object.entries(members)) {
    // Each member's own single-member ZIP supplies the deflate stream and CRC.
    const single = zipSync({ [name]: content });
    const v = new DataView(single.buffer, single.byteOffset);
    const nameBytes = strToU8(name);
    const dataAt = 30 + v.getUint16(26, true) + v.getUint16(28, true);
    const csize = v.getUint32(18, true);
    const entry = {
      name: nameBytes,
      method: v.getUint16(8, true),
      crc: v.getUint32(14, true),
      csize,
      usize: content.length,
      offset: position,
    };
    entries.push(entry);
    push(
      cat(
        u32(0x04034b50),
        u16(45),
        u16(0),
        u16(entry.method),
        u16(0),
        u16(0),
        u32(entry.crc),
        u32(0xffffffff),
        u32(0xffffffff),
        u16(nameBytes.length),
        u16(20),
        nameBytes,
        u16(1),
        u16(16),
        u64(entry.usize),
        u64(entry.csize),
        single.subarray(dataAt, dataAt + csize),
      ),
    );
  }
  const directoryStart = position;
  for (const e of entries)
    push(
      cat(
        u32(0x02014b50),
        u16(45),
        u16(45),
        u16(0),
        u16(e.method),
        u16(0),
        u16(0),
        u32(e.crc),
        u32(0xffffffff),
        u32(0xffffffff),
        u16(e.name.length),
        u16(28),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(0xffffffff),
        e.name,
        u16(1),
        u16(24),
        u64(e.usize),
        u64(e.csize),
        u64(e.offset),
      ),
    );
  const directorySize = position - directoryStart;
  const end64 = position;
  push(
    cat(
      u32(0x06064b50),
      u64(44),
      u16(45),
      u16(45),
      u32(0),
      u32(0),
      u64(entries.length),
      u64(entries.length),
      u64(directorySize),
      u64(directoryStart),
    ),
  );
  push(cat(u32(0x07064b50), u32(0), u64(end64), u32(1)));
  push(
    cat(
      u32(0x06054b50),
      u16(0xffff),
      u16(0xffff),
      u16(0xffff),
      u16(0xffff),
      u32(0xffffffff),
      u32(0xffffffff),
      u16(0),
    ),
  );
  return cat(...parts);
}

describe("openBundleArchive and ZIP64", () => {
  it("reads sizes and offsets from the ZIP64 records and extra fields", async () => {
    const members = {
      "manifest.json": MANIFEST,
      "files/_/_/app.js.map": strToU8('{"version":3}'.repeat(500)),
      "files/_/_/big.js": noise(40_000),
    };
    const data = zip64(members);
    // The hand-built archive is itself valid: fflate agrees on every member.
    expect(unzipSync(data)).toEqual(members);
    const s = counting(data);
    const archive = await openBundleArchive(s.source, { tailBytes: 1024 });
    if (!archive) throw new Error("not a ZIP");
    expect(archive.members.map((m) => m.originalSize)).toEqual(
      Object.values(members).map((m) => m.length),
    );
    for (const [name, content] of Object.entries(members))
      expect(await archive.extract(name)).toEqual(content);
    // The ZIP64 end record sat in the first tail read, so the directory is one more read.
    expect(s.reads[0]?.length).toBe(1024);
  });
});
