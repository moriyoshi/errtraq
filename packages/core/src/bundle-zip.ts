import { inflateSync, strFromU8 } from "fflate";
import { BundleRejectedError } from "./artifact-bundles.js";

/**
 * Reading single members out of a stored artifact bundle by ranged reads.
 *
 * A bundle is a ZIP of a manifest, minified files and source maps, up to tens of megabytes, and
 * symbolicating one frame needs the manifest and one map. The reader fetches the tail of the
 * object (it holds the end-of-central-directory record, usually the central directory and, for a
 * small bundle, everything), then the central directory if it did not fit, then each wanted
 * member's local header and data in one read. ZIP64 (records, locator and extra fields) is
 * supported.
 *
 * The same blob semantics apply to every adapter: `BlobStore.get` takes a byte range, a short or
 * oversized answer is an error here, and nothing falls back to a whole-object read.
 */

/** A readable object of a known size; `read` resolves to exactly `length` bytes at `offset`. */
export interface RangedSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** Raised when the bytes are not a readable ZIP (as opposed to an I/O failure, which propagates). */
export class ZipFormatError extends Error {
  override name = "ZipFormatError";
}

export interface ZipMember {
  name: string;
  /** Compressed size in bytes. */
  size: number;
  originalSize: number;
  /** ZIP compression method: 0 stored, 8 deflate. */
  compression: number;
}

export interface BundleArchive {
  /** Members in central directory order. */
  readonly members: readonly ZipMember[];
  /** Whether a member with this name exists. */
  has(name: string): boolean;
  /**
   * Inflate the member `name` (the last one when the name repeats); undefined when absent.
   * Raises BundleRejectedError, before reading or inflating, when it would inflate to more than
   * `maxBytes`, and ZipFormatError when its data cannot be read as a ZIP member.
   */
  extract(name: string, maxBytes?: number): Promise<Uint8Array | undefined>;
}

export interface OpenBundleOptions {
  /** First read of the object's tail; 64 KiB reaches every typical directory in one read. */
  tailBytes?: number;
  /** Largest central directory read; a bigger one is treated as a bad ZIP. */
  maxDirectoryBytes?: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const EOCD_SIZE = 22;
const LOCATOR64_SIZE = 20;
const EOCD64_SIZE = 56;
/** The EOCD record is followed by a comment of at most 65535 bytes. */
const MAX_EOCD_DISTANCE = 65535 + EOCD_SIZE + 1;
const DEFAULT_TAIL_BYTES = 64 * 1024;
const DEFAULT_MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
/**
 * A local header's extra field may be longer than the central directory's copy; reading this many
 * spare bytes after the entry makes the second read the exception.
 */
const LOCAL_SLACK = 512;
const ZIP32_MAX = 0xffffffff;

/** A byte range already fetched, which later reads are served from. */
interface Segment {
  start: number;
  bytes: Uint8Array;
}

class CachedSource {
  private readonly segments: Segment[] = [];
  constructor(private readonly source: RangedSource) {}
  get size() {
    return this.source.size;
  }
  remember(start: number, bytes: Uint8Array) {
    this.segments.push({ start, bytes });
  }
  /** Serve `[offset, offset + length)` from memory when one segment covers it. */
  private cached(offset: number, length: number): Uint8Array | undefined {
    for (const s of this.segments)
      if (offset >= s.start && offset + length <= s.start + s.bytes.length)
        return s.bytes.subarray(offset - s.start, offset - s.start + length);
    return undefined;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    if (length === 0) return new Uint8Array(0);
    if (offset < 0 || offset + length > this.size)
      throw new ZipFormatError("ZIP offset is outside the object");
    const hit = this.cached(offset, length);
    if (hit) return hit;
    const bytes = await this.source.read(offset, length);
    if (bytes.length !== length)
      throw new ZipFormatError("Object is shorter than its recorded size");
    this.remember(offset, bytes);
    return bytes;
  }
}

const view = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
function u64(v: DataView, at: number): number {
  const high = v.getUint32(at + 4, true);
  if (high > 0x1fffff) throw new ZipFormatError("ZIP64 value is too large");
  return high * 0x100000000 + v.getUint32(at, true);
}

interface Directory {
  members: ZipMember[];
  /** Absolute position of each member's local header, parallel to `members`. */
  offsets: number[];
  /** Name plus extra field length recorded centrally, parallel to `members`; a read estimate. */
  headerHints: number[];
}

function parseMembers(
  dir: Uint8Array,
  count: number,
  base: number,
  objectSize: number,
): Directory {
  const v = view(dir);
  const members: ZipMember[] = [];
  const offsets: number[] = [];
  const headerHints: number[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > dir.length || v.getUint32(at, true) !== SIG_CENTRAL)
      throw new ZipFormatError("Bad central directory entry");
    const flags = v.getUint16(at + 8, true);
    const compression = v.getUint16(at + 10, true);
    let size = v.getUint32(at + 20, true);
    let originalSize = v.getUint32(at + 24, true);
    const nameLength = v.getUint16(at + 28, true);
    const extraLength = v.getUint16(at + 30, true);
    const commentLength = v.getUint16(at + 32, true);
    let offset = v.getUint32(at + 42, true);
    const nameAt = at + 46;
    const extraAt = nameAt + nameLength;
    const next = extraAt + extraLength + commentLength;
    if (next > dir.length) throw new ZipFormatError("Bad central directory");
    if (flags & 1) throw new ZipFormatError("Encrypted ZIP member");
    if (
      size === ZIP32_MAX ||
      originalSize === ZIP32_MAX ||
      offset === ZIP32_MAX
    ) {
      // ZIP64 extra field (id 1): only the saturated fields appear, in this order.
      for (let x = extraAt; x + 4 <= extraAt + extraLength; ) {
        const id = v.getUint16(x, true);
        const length = v.getUint16(x + 2, true);
        if (id === 1) {
          let y = x + 4;
          const end = Math.min(y + length, extraAt + extraLength);
          const take = () => {
            if (y + 8 > end) throw new ZipFormatError("Bad ZIP64 extra field");
            const value = u64(v, y);
            y += 8;
            return value;
          };
          if (originalSize === ZIP32_MAX) originalSize = take();
          if (size === ZIP32_MAX) size = take();
          if (offset === ZIP32_MAX) offset = take();
          break;
        }
        x += 4 + length;
      }
    }
    const name = strFromU8(dir.subarray(nameAt, extraAt), !(flags & 2048));
    if (base + offset + 30 > objectSize)
      throw new ZipFormatError("Member is outside the object");
    members.push({ name, size, originalSize, compression });
    offsets.push(base + offset);
    headerHints.push(nameLength + extraLength);
    at = next;
  }
  return { members, offsets, headerHints };
}

async function locateEndRecord(
  source: CachedSource,
  tailBytes: number,
): Promise<{ tail: Uint8Array; tailStart: number; eocd: number }> {
  const { size } = source;
  const window = Math.min(size, MAX_EOCD_DISTANCE);
  let start = Math.max(0, size - Math.max(tailBytes, EOCD_SIZE));
  let tail = await source.read(start, size - start);
  const search = (): number => {
    const v = view(tail);
    for (let e = tail.length - EOCD_SIZE; e >= 0; e--) {
      if (size - (start + e) > MAX_EOCD_DISTANCE) break;
      if (v.getUint32(e, true) === SIG_EOCD) return start + e;
    }
    return -1;
  };
  let eocd = search();
  if (eocd < 0 && size - start < window) {
    // The first read stopped short of the longest comment the record may carry.
    const more = Math.max(0, size - window);
    const head = await source.read(more, start - more);
    const merged = new Uint8Array(tail.length + head.length);
    merged.set(head, 0);
    merged.set(tail, head.length);
    tail = merged;
    start = more;
    eocd = search();
  }
  if (eocd < 0) throw new ZipFormatError("No ZIP end-of-central-directory");
  return { tail, tailStart: start, eocd };
}

async function readDirectory(
  source: CachedSource,
  located: { tail: Uint8Array; tailStart: number; eocd: number },
  base: number,
  maxDirectoryBytes: number,
): Promise<Directory> {
  const { tail, tailStart, eocd } = located;
  const v = view(tail);
  const at = eocd - tailStart;
  let count = v.getUint16(at + 10, true);
  let directoryStart = v.getUint32(at + 16, true);
  let directoryEnd = eocd;
  if (!count) return { members: [], offsets: [], headerHints: [] };
  if (directoryStart === ZIP32_MAX || count === 0xffff) {
    // The locator sits right before the EOCD record and names the ZIP64 end record. Both
    // are optional in practice: without them the 32-bit fields stand.
    const locator = at - LOCATOR64_SIZE;
    if (locator >= 0 && v.getUint32(locator, true) === SIG_LOCATOR64) {
      const end64 = base + u64(v, locator + 8);
      if (end64 + EOCD64_SIZE <= source.size) {
        const record = view(await source.read(end64, EOCD64_SIZE));
        if (record.getUint32(0, true) === SIG_EOCD64) {
          count = u64(record, 32);
          directoryStart = u64(record, 48);
          directoryEnd = end64;
        }
      }
    }
  }
  const start = base + directoryStart;
  // The directory ends where the end records begin, so a wrong size field cannot misguide us.
  const length = directoryEnd - start;
  if (length < 0 || length > maxDirectoryBytes)
    throw new ZipFormatError("Bad central directory range");
  if (count * 46 > length)
    throw new ZipFormatError("Bad central directory entry count");
  return parseMembers(
    await source.read(start, length),
    count,
    base,
    source.size,
  );
}

class RangedArchive implements BundleArchive {
  private readonly byName = new Map<string, number>();
  constructor(
    private readonly source: CachedSource,
    private readonly directory: Directory,
  ) {
    directory.members.forEach((member, index) => {
      this.byName.set(member.name, index);
    });
  }
  get members() {
    return this.directory.members;
  }
  has(name: string) {
    return this.byName.has(name);
  }
  async extract(name: string, maxBytes?: number) {
    const index = this.byName.get(name);
    if (index === undefined) return undefined;
    const member = this.directory.members[index] as ZipMember;
    if (maxBytes !== undefined && member.originalSize > maxBytes)
      throw new BundleRejectedError("Bundle member is too large");
    const position = this.directory.offsets[index] as number;
    const { size } = this.source;
    const wanted = Math.min(
      size - position,
      30 +
        (this.directory.headerHints[index] as number) +
        member.size +
        LOCAL_SLACK,
    );
    let bytes = await this.source.read(position, wanted);
    let local = view(bytes);
    if (local.getUint32(0, true) !== SIG_LOCAL)
      throw new ZipFormatError("Bad local header");
    const dataAt = 30 + local.getUint16(26, true) + local.getUint16(28, true);
    if (position + dataAt + member.size > size)
      throw new ZipFormatError("Member data is outside the object");
    if (dataAt + member.size > bytes.length) {
      bytes = await this.source.read(position, dataAt + member.size);
      local = view(bytes);
    }
    const data = bytes.subarray(dataAt, dataAt + member.size);
    if (member.compression === 0) return data.slice();
    if (member.compression !== 8)
      throw new ZipFormatError(
        `Unknown ZIP compression type ${member.compression}`,
      );
    try {
      return inflateSync(data, { out: new Uint8Array(member.originalSize) });
    } catch {
      throw new ZipFormatError("Member data is corrupt");
    }
  }
}

/**
 * Open a stored bundle for member reads. A source bundle may start with the 8-byte `SYSB` header
 * that `symbolic` writes before the ZIP; the ZIP is first read as is (the writer records absolute
 * offsets) and then without it, exactly as `openBundleZip` does for bytes in memory, and the
 * first reading that holds a `manifest.json` wins. Resolves to null when neither reading is a ZIP.
 * I/O failures of the source propagate.
 */
export async function openBundleArchive(
  source: RangedSource,
  options: OpenBundleOptions = {},
): Promise<BundleArchive | null> {
  const cached = new CachedSource(source);
  let located: Awaited<ReturnType<typeof locateEndRecord>>;
  try {
    if (source.size < EOCD_SIZE) return null;
    located = await locateEndRecord(
      cached,
      options.tailBytes ?? DEFAULT_TAIL_BYTES,
    );
  } catch (error) {
    if (error instanceof ZipFormatError) return null;
    throw error;
  }
  let found: BundleArchive | null = null;
  for (const base of [0, 8]) {
    try {
      const directory = await readDirectory(
        cached,
        located,
        base,
        options.maxDirectoryBytes ?? DEFAULT_MAX_DIRECTORY_BYTES,
      );
      found = new RangedArchive(cached, directory);
      if (found.has("manifest.json")) break;
    } catch (error) {
      if (!(error instanceof ZipFormatError)) throw error;
    }
  }
  return found;
}
