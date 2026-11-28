import { describe, expect, it } from "vitest";
import { crc32 } from "./crc32.js";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("crc32", () => {
  // Reference values from the CRC-32/ISO-HDLC catalogue and Python zlib.crc32.
  it("matches known values", () => {
    expect(crc32(new Uint8Array())).toBe(0);
    expect(crc32(bytes("123456789"))).toBe(0xcbf43926);
    expect(crc32(bytes("a"))).toBe(0xe8b7be43);
    expect(crc32(bytes("The quick brown fox jumps over the lazy dog"))).toBe(
      0x414fa339,
    );
  });
  it("continues from a seed", () => {
    expect(crc32(bytes("789"), crc32(bytes("123456")))).toBe(0xcbf43926);
  });
});
