/**
 * Roaring bitmaps in the portable serialization
 * (https://github.com/RoaringBitmap/RoaringFormatSpec) and the 64-bit
 * extension Iceberg deletion vectors use (Puffin spec, `deletion-vector-v1`).
 * Workers-safe.
 *
 * Read: every container kind (array, bitset, run) and both cookies (12346
 * and 12347). Write: array and bitset containers with cookie 12346 (no run
 * containers), so a bitmap read from a run-free file serializes byte for byte
 * to the same bytes. In memory every 65536-wide container is a bitset
 * (`Uint32Array(2048)`, 8 KiB): a position set of N rows costs at most
 * about N/8 bytes plus 8 KiB per touched window.
 *
 * Positions are JavaScript numbers (safe integers, in practice file row
 * ordinals) or bigints below 2^63.
 */
const COOKIE_NO_RUN = 12346;
const COOKIE_RUN = 12347;
const NO_OFFSET_THRESHOLD = 4;
const ARRAY_MAX = 4096;
const WORDS = 2048; // 65536 bits in 32-bit words
const TWO32 = 2 ** 32;

export class RoaringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoaringError";
  }
}

function popcount(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

function containerCardinality(words: Uint32Array): number {
  let n = 0;
  for (let i = 0; i < WORDS; i++) n += popcount(words[i] as number);
  return n;
}

/** A set of unsigned 32-bit integers. */
export class RoaringBitmap32 {
  /** key (high 16 bits) -> bitset of the low 16 bits */
  private readonly containers = new Map<number, Uint32Array>();

  add(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value >= TWO32)
      throw new RoaringError(`value out of 32-bit range: ${value}`);
    const key = value >>> 16;
    let words = this.containers.get(key);
    if (!words) {
      words = new Uint32Array(WORDS);
      this.containers.set(key, words);
    }
    const low = value & 0xffff;
    words[low >>> 5] = (words[low >>> 5] as number) | (1 << (low & 31));
  }

  has(value: number): boolean {
    const words = this.containers.get(value >>> 16);
    if (!words) return false;
    const low = value & 0xffff;
    return ((words[low >>> 5] as number) & (1 << (low & 31))) !== 0;
  }

  get cardinality(): number {
    let n = 0;
    for (const words of this.containers.values())
      n += containerCardinality(words);
    return n;
  }

  /** Values in ascending order. */
  *values(): IterableIterator<number> {
    for (const key of [...this.containers.keys()].sort((a, b) => a - b)) {
      const words = this.containers.get(key) as Uint32Array;
      for (let w = 0; w < WORDS; w++) {
        let word = words[w] as number;
        while (word !== 0) {
          const bit = 31 - Math.clz32(word & -word);
          yield key * 65536 + w * 32 + bit;
          word &= word - 1;
        }
      }
    }
  }

  /** Add every value of `other`. */
  orWith(other: RoaringBitmap32): void {
    for (const [key, source] of other.containers) {
      let words = this.containers.get(key);
      if (!words) {
        words = new Uint32Array(WORDS);
        this.containers.set(key, words);
      }
      for (let i = 0; i < WORDS; i++)
        words[i] = (words[i] as number) | (source[i] as number);
    }
  }

  /** Portable serialization (cookie 12346: array and bitset containers). */
  serialize(): Uint8Array {
    const keys = [...this.containers.keys()]
      .filter(
        (k) => containerCardinality(this.containers.get(k) as Uint32Array) > 0,
      )
      .sort((a, b) => a - b);
    const cards = keys.map((k) =>
      containerCardinality(this.containers.get(k) as Uint32Array),
    );
    const header = 8 + keys.length * 8;
    let total = header;
    for (const c of cards) total += c <= ARRAY_MAX ? c * 2 : 8192;
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    view.setUint32(0, COOKIE_NO_RUN, true);
    view.setUint32(4, keys.length, true);
    let offset = header;
    keys.forEach((key, i) => {
      const card = cards[i] as number;
      const words = this.containers.get(key) as Uint32Array;
      view.setUint16(8 + i * 4, key, true);
      view.setUint16(10 + i * 4, card - 1, true);
      view.setUint32(8 + keys.length * 4 + i * 4, offset, true);
      if (card <= ARRAY_MAX) {
        for (let w = 0; w < WORDS; w++) {
          let word = words[w] as number;
          while (word !== 0) {
            view.setUint16(
              offset,
              w * 32 + 31 - Math.clz32(word & -word),
              true,
            );
            offset += 2;
            word &= word - 1;
          }
        }
      } else {
        for (let w = 0; w < WORDS; w++) {
          view.setUint32(offset, words[w] as number, true);
          offset += 4;
        }
      }
    });
    return out;
  }

  /**
   * Parse one portable 32-bit bitmap starting at `offset`; returns the bitmap
   * and the offset just past it.
   */
  static deserialize(
    data: Uint8Array,
    offset = 0,
  ): { bitmap: RoaringBitmap32; end: number } {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const need = (end: number): void => {
      if (end > data.length) throw new RoaringError("truncated roaring bitmap");
    };
    need(offset + 4);
    const cookie = view.getUint32(offset, true);
    let size: number;
    let runFlags: Uint8Array | null = null;
    offset += 4;
    if (cookie === COOKIE_NO_RUN) {
      need(offset + 4);
      size = view.getUint32(offset, true);
      offset += 4;
    } else if ((cookie & 0xffff) === COOKIE_RUN) {
      size = (cookie >>> 16) + 1;
      const flagBytes = (size + 7) >>> 3;
      need(offset + flagBytes);
      runFlags = data.subarray(offset, offset + flagBytes);
      offset += flagBytes;
    } else throw new RoaringError(`bad roaring cookie ${cookie}`);
    if (size > 65536) throw new RoaringError("too many containers");
    need(offset + size * 4);
    const descriptors = offset;
    offset += size * 4;
    // The offset header only locates containers; they are stored in order, so
    // it is skipped and containers are read sequentially.
    if (runFlags === null || size >= NO_OFFSET_THRESHOLD) {
      need(offset + size * 4);
      offset += size * 4;
    }
    const bitmap = new RoaringBitmap32();
    let previousKey = -1;
    for (let i = 0; i < size; i++) {
      const key = view.getUint16(descriptors + i * 4, true);
      if (key <= previousKey)
        throw new RoaringError("container keys not ascending");
      previousKey = key;
      const card = view.getUint16(descriptors + i * 4 + 2, true) + 1;
      const words = new Uint32Array(WORDS);
      const setBit = (low: number): void => {
        words[low >>> 5] = (words[low >>> 5] as number) | (1 << (low & 31));
      };
      if (
        runFlags !== null &&
        ((runFlags[i >>> 3] as number) >>> (i & 7)) & 1
      ) {
        need(offset + 2);
        const runs = view.getUint16(offset, true);
        offset += 2;
        need(offset + runs * 4);
        for (let r = 0; r < runs; r++) {
          const first = view.getUint16(offset, true);
          const last = first + view.getUint16(offset + 2, true);
          offset += 4;
          if (last > 0xffff) throw new RoaringError("run past container end");
          for (let low = first; low <= last; low++) setBit(low);
        }
      } else if (card > ARRAY_MAX) {
        need(offset + 8192);
        for (let w = 0; w < WORDS; w++)
          words[w] = view.getUint32(offset + w * 4, true);
        offset += 8192;
      } else {
        need(offset + card * 2);
        for (let j = 0; j < card; j++)
          setBit(view.getUint16(offset + j * 2, true));
        offset += card * 2;
      }
      bitmap.containers.set(key, words);
    }
    return { bitmap, end: offset };
  }
}

/** A set of non-negative 63-bit positions: 32-bit roaring bitmaps keyed by the high 32 bits. */
export class RoaringPositionBitmap {
  private readonly bitmaps = new Map<number, RoaringBitmap32>();

  add(position: number | bigint): void {
    const p = BigInt(position);
    if (p < 0n || p >= 1n << 63n)
      throw new RoaringError(`position out of range: ${position}`);
    const key = Number(p >> 32n);
    let bitmap = this.bitmaps.get(key);
    if (!bitmap) {
      bitmap = new RoaringBitmap32();
      this.bitmaps.set(key, bitmap);
    }
    bitmap.add(Number(p & 0xffffffffn));
  }

  has(position: number | bigint): boolean {
    const p = BigInt(position);
    if (p < 0n) return false;
    const bitmap = this.bitmaps.get(Number(p >> 32n));
    return bitmap ? bitmap.has(Number(p & 0xffffffffn)) : false;
  }

  get cardinality(): number {
    let n = 0;
    for (const bitmap of this.bitmaps.values()) n += bitmap.cardinality;
    return n;
  }

  /** Positions ascending, as bigint (keys at or above 2^21 exceed safe integers). */
  *positions(): IterableIterator<bigint> {
    for (const key of [...this.bitmaps.keys()].sort((a, b) => a - b))
      for (const low of (this.bitmaps.get(key) as RoaringBitmap32).values())
        yield (BigInt(key) << 32n) | BigInt(low);
  }

  orWith(other: RoaringPositionBitmap): void {
    for (const [key, source] of other.bitmaps) {
      let bitmap = this.bitmaps.get(key);
      if (!bitmap) {
        bitmap = new RoaringBitmap32();
        this.bitmaps.set(key, bitmap);
      }
      bitmap.orWith(source);
    }
  }

  /** The "portable" 64-bit layout: u64 LE count, then (u32 LE key, 32-bit bitmap) ascending. */
  serialize(): Uint8Array {
    const keys = [...this.bitmaps.keys()]
      .filter((k) => (this.bitmaps.get(k) as RoaringBitmap32).cardinality > 0)
      .sort((a, b) => a - b);
    const parts = keys.map((k) =>
      (this.bitmaps.get(k) as RoaringBitmap32).serialize(),
    );
    const total = 8 + parts.reduce((n, p) => n + 4 + p.length, 0);
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    view.setBigUint64(0, BigInt(keys.length), true);
    let offset = 8;
    keys.forEach((key, i) => {
      view.setUint32(offset, key, true);
      out.set(parts[i] as Uint8Array, offset + 4);
      offset += 4 + (parts[i] as Uint8Array).length;
    });
    return out;
  }

  static deserialize(data: Uint8Array): RoaringPositionBitmap {
    if (data.length < 8) throw new RoaringError("truncated position bitmap");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const count = view.getBigUint64(0, true);
    if (count > BigInt(data.length))
      throw new RoaringError("implausible bitmap count");
    const result = new RoaringPositionBitmap();
    let offset = 8;
    let previous = -1;
    for (let i = 0n; i < count; i++) {
      if (offset + 4 > data.length)
        throw new RoaringError("truncated position bitmap");
      const key = view.getUint32(offset, true);
      if (key <= previous) throw new RoaringError("bitmap keys not ascending");
      if (key >= 2 ** 31) throw new RoaringError("position key out of range");
      previous = key;
      const { bitmap, end } = RoaringBitmap32.deserialize(data, offset + 4);
      result.bitmaps.set(key, bitmap);
      offset = end;
    }
    if (offset !== data.length)
      throw new RoaringError("trailing bytes after position bitmap");
    return result;
  }
}
