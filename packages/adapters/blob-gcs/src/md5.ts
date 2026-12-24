const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
  9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
  16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15,
  21,
];
const K = Uint32Array.from(
  { length: 64 },
  (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0,
);
/**
 * Incremental MD5 (RFC 1321). WebCrypto has no MD5, and GCS reports one in `x-goog-hash`. It is an
 * integrity check against transport corruption only, never a security primitive.
 */
export class Md5 {
  private a = 0x67452301;
  private b = 0xefcdab89 | 0;
  private c = 0x98badcfe | 0;
  private d = 0x10325476;
  private readonly buffer = new Uint8Array(64);
  private filled = 0;
  private length = 0;
  update(bytes: Uint8Array): void {
    this.length += bytes.length;
    let offset = 0;
    if (this.filled > 0) {
      const take = Math.min(64 - this.filled, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.filled);
      this.filled += take;
      offset = take;
      if (this.filled < 64) return;
      this.block(this.buffer, 0);
      this.filled = 0;
    }
    for (; offset + 64 <= bytes.length; offset += 64) this.block(bytes, offset);
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset), 0);
      this.filled = bytes.length - offset;
    }
  }
  private block(bytes: Uint8Array, at: number): void {
    const m = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      const p = at + i * 4;
      m[i] =
        ((bytes[p] as number) |
          ((bytes[p + 1] as number) << 8) |
          ((bytes[p + 2] as number) << 16) |
          ((bytes[p + 3] as number) << 24)) >>>
        0;
    }
    let a = this.a,
      b = this.b,
      c = this.c,
      d = this.d;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      f = (f + a + (K[i] as number) + (m[g] as number)) | 0;
      a = d;
      d = c;
      c = b;
      const s = S[i] as number;
      b = (b + ((f << s) | (f >>> (32 - s)))) | 0;
    }
    this.a = (this.a + a) | 0;
    this.b = (this.b + b) | 0;
    this.c = (this.c + c) | 0;
    this.d = (this.d + d) | 0;
  }
  /** The 16-byte digest. Call once, after the last `update`. */
  digest(): Uint8Array {
    const bits = this.length * 8;
    const padLength = (this.filled < 56 ? 56 : 120) - this.filled;
    const tail = new Uint8Array(padLength + 8);
    tail[0] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(padLength, bits >>> 0, true);
    view.setUint32(padLength + 4, Math.floor(bits / 2 ** 32) >>> 0, true);
    this.update(tail);
    const out = new Uint8Array(16);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, this.a >>> 0, true);
    dv.setUint32(4, this.b >>> 0, true);
    dv.setUint32(8, this.c >>> 0, true);
    dv.setUint32(12, this.d >>> 0, true);
    return out;
  }
  digestBase64(): string {
    return btoa(String.fromCharCode(...this.digest()));
  }
  digestHex(): string {
    return Array.from(this.digest(), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  }
}
