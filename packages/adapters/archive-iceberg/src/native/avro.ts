/**
 * A small, schema-driven Apache Avro codec (Avro 1.11 specification:
 * https://avro.apache.org/docs/1.11.1/specification/), sized for the Iceberg
 * manifest and manifest list files. Workers-safe: no Node APIs.
 *
 * Supported: every primitive, fixed, enum, array, map, record, unions of
 * `null` and one other branch (the only union Iceberg allows, Iceberg table
 * spec Appendix A "Avro"), and the object container file (write: `null`
 * codec; read: `null` and `deflate`). Logical types are ignored (values are
 * the underlying physical type). Not supported: `snappy`, `zstd`, `bzip2` and
 * `xz` codecs, general unions, schema resolution (a file is decoded with the
 * writer schema stored in its header), the single-object and JSON encodings.
 *
 * Value model: `long` decodes to `bigint` (snapshot ids exceed 2^53) and
 * encodes from `bigint` or integral `number`; `int` is `number`; `bytes` and
 * `fixed` are `Uint8Array`; `array` is `AvroValue[]`; `map` is
 * `Map<string, AvroValue>`; `record` is a plain object keyed by field name;
 * a null union branch is `null`.
 */
export type AvroSchema =
  | string
  | AvroSchema[]
  | { readonly type: string | AvroSchema; readonly [key: string]: unknown };

export type AvroValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | AvroValue[]
  | Map<string, AvroValue>
  | AvroRecord;
export interface AvroRecord {
  [field: string]: AvroValue | undefined;
}

type Primitive =
  | "null"
  | "boolean"
  | "int"
  | "long"
  | "float"
  | "double"
  | "bytes"
  | "string";
type Node =
  | { t: Primitive }
  | { t: "fixed"; size: number }
  | { t: "enum"; symbols: string[] }
  | { t: "array"; items: Node }
  | { t: "map"; values: Node }
  | { t: "union"; branches: Node[] }
  | { t: "record"; name: string; fields: FieldNode[] };
interface FieldNode {
  name: string;
  type: Node;
  hasDefault: boolean;
  default: unknown;
}

const PRIMITIVES = new Set<string>([
  "null",
  "boolean",
  "int",
  "long",
  "float",
  "double",
  "bytes",
  "string",
]);

export class AvroError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AvroError";
  }
}

/** A parsed schema; keep it to reuse across many encode or decode calls. */
export class ParsedAvroSchema {
  readonly json: AvroSchema;
  /** @internal */
  readonly root: Node;
  constructor(json: AvroSchema) {
    this.json = json;
    this.root = parse(json, new Map());
  }
}

function parse(schema: AvroSchema, names: Map<string, Node>): Node {
  if (typeof schema === "string") {
    if (PRIMITIVES.has(schema)) return { t: schema as Primitive };
    const named = names.get(schema);
    if (!named) throw new AvroError(`unknown Avro type "${schema}"`);
    return named;
  }
  if (Array.isArray(schema)) {
    const branches = schema.map((branch) => parse(branch, names));
    if (
      branches.length !== 2 ||
      branches.filter((branch) => branch.t === "null").length !== 1
    )
      throw new AvroError(
        "only unions of null and one other type are supported",
      );
    return { t: "union", branches };
  }
  const type = schema.type;
  if (typeof type !== "string") return parse(type, names);
  switch (type) {
    case "record": {
      const name = String(schema.name);
      const node: Node & { t: "record" } = { t: "record", name, fields: [] };
      names.set(name, node);
      for (const field of schema.fields as Array<
        Record<string, unknown> & { name: string; type: AvroSchema }
      >)
        node.fields.push({
          name: field.name,
          type: parse(field.type, names),
          hasDefault: "default" in field,
          default: field.default,
        });
      return node;
    }
    case "fixed": {
      const node: Node = { t: "fixed", size: Number(schema.size) };
      names.set(String(schema.name), node);
      return node;
    }
    case "enum": {
      const node: Node = { t: "enum", symbols: schema.symbols as string[] };
      names.set(String(schema.name), node);
      return node;
    }
    case "array":
      return { t: "array", items: parse(schema.items as AvroSchema, names) };
    case "map":
      return { t: "map", values: parse(schema.values as AvroSchema, names) };
    default:
      return parse(type, names);
  }
}

// ---------------------------------------------------------------- encoding

const utf8 = new TextEncoder();
const utf8d = new TextDecoder("utf-8", { fatal: true });

class ByteWriter {
  buf = new Uint8Array(1024);
  len = 0;
  private reserve(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  byte(b: number): void {
    this.reserve(1);
    this.buf[this.len++] = b;
  }
  bytes(data: Uint8Array): void {
    this.reserve(data.length);
    this.buf.set(data, this.len);
    this.len += data.length;
  }
  /** Zig-zag variable-length encoding of a 64-bit integer. */
  long(value: bigint): void {
    if (value < -(1n << 63n) || value >= 1n << 63n)
      throw new AvroError(`long out of range: ${value}`);
    let n = BigInt.asUintN(64, (value << 1n) ^ (value >> 63n));
    while (n >= 0x80n) {
      this.byte(Number(n & 0x7fn) | 0x80);
      n >>= 7n;
    }
    this.byte(Number(n));
  }
  int(value: number): void {
    if (!Number.isInteger(value) || value < -(2 ** 31) || value >= 2 ** 31)
      throw new AvroError(`int out of range: ${value}`);
    let n = ((value << 1) ^ (value >> 31)) >>> 0;
    while (n >= 0x80) {
      this.byte((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    this.byte(n);
  }
  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function toLong(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value))
    return BigInt(value);
  throw new AvroError(`expected a long, got ${String(value)}`);
}

function encode(node: Node, value: unknown, out: ByteWriter): void {
  switch (node.t) {
    case "null":
      if (value !== null && value !== undefined)
        throw new AvroError("expected null");
      return;
    case "boolean":
      if (typeof value !== "boolean") throw new AvroError("expected boolean");
      out.byte(value ? 1 : 0);
      return;
    case "int":
      if (typeof value !== "number") throw new AvroError("expected int");
      out.int(value);
      return;
    case "long":
      out.long(toLong(value));
      return;
    case "float":
    case "double": {
      if (typeof value !== "number") throw new AvroError(`expected ${node.t}`);
      const view = new DataView(new ArrayBuffer(node.t === "float" ? 4 : 8));
      if (node.t === "float") view.setFloat32(0, value, true);
      else view.setFloat64(0, value, true);
      out.bytes(new Uint8Array(view.buffer));
      return;
    }
    case "string": {
      if (typeof value !== "string") throw new AvroError("expected string");
      const data = utf8.encode(value);
      out.long(BigInt(data.length));
      out.bytes(data);
      return;
    }
    case "bytes":
      if (!(value instanceof Uint8Array)) throw new AvroError("expected bytes");
      out.long(BigInt(value.length));
      out.bytes(value);
      return;
    case "fixed":
      if (!(value instanceof Uint8Array) || value.length !== node.size)
        throw new AvroError(`expected fixed(${node.size})`);
      out.bytes(value);
      return;
    case "enum": {
      const index = node.symbols.indexOf(String(value));
      if (index < 0)
        throw new AvroError(`unknown enum symbol ${String(value)}`);
      out.int(index);
      return;
    }
    case "union": {
      const isNull = value === null || value === undefined;
      const index = node.branches.findIndex((b) =>
        isNull ? b.t === "null" : b.t !== "null",
      );
      if (index < 0) throw new AvroError("null is not allowed here");
      out.int(index);
      encode(node.branches[index] as Node, isNull ? null : value, out);
      return;
    }
    case "array": {
      if (!Array.isArray(value)) throw new AvroError("expected array");
      if (value.length > 0) {
        out.long(BigInt(value.length));
        for (const item of value) encode(node.items, item, out);
      }
      out.long(0n);
      return;
    }
    case "map": {
      if (!(value instanceof Map)) throw new AvroError("expected Map");
      if (value.size > 0) {
        out.long(BigInt(value.size));
        for (const [key, item] of value) {
          encode({ t: "string" }, key, out);
          encode(node.values, item, out);
        }
      }
      out.long(0n);
      return;
    }
    case "record": {
      if (typeof value !== "object" || value === null)
        throw new AvroError(`expected record ${node.name}`);
      const record = value as Record<string, unknown>;
      for (const field of node.fields) {
        let item = record[field.name];
        if (item === undefined && field.hasDefault) item = field.default;
        try {
          encode(field.type, item, out);
        } catch (error) {
          if (error instanceof AvroError)
            throw new AvroError(`${node.name}.${field.name}: ${error.message}`);
          throw error;
        }
      }
      return;
    }
  }
}

/** Encode one datum (no framing). */
export function encodeAvro(
  schema: ParsedAvroSchema,
  value: unknown,
): Uint8Array {
  const out = new ByteWriter();
  encode(schema.root, value, out);
  return out.result();
}

// ---------------------------------------------------------------- decoding

class ByteReader {
  pos = 0;
  readonly view: DataView;
  constructor(readonly data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  private need(n: number): void {
    if (n < 0 || this.pos + n > this.data.length)
      throw new AvroError("unexpected end of Avro data");
  }
  byte(): number {
    this.need(1);
    return this.data[this.pos++] as number;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const out = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  long(): bigint {
    let shift = 0n;
    let n = 0n;
    for (;;) {
      const b = this.byte();
      n |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) break;
      shift += 7n;
      if (shift > 63n) throw new AvroError("varint too long");
    }
    return (n >> 1n) ^ -(n & 1n);
  }
  int(): number {
    let n = 0;
    let shift = 0;
    for (;;) {
      const b = this.byte();
      n |= (b & 0x7f) << shift;
      if (b < 0x80) break;
      shift += 7;
      if (shift > 28) throw new AvroError("varint too long");
    }
    return (n >>> 1) ^ -(n & 1);
  }
  length(): number {
    const n = this.long();
    if (n < 0n || n > BigInt(this.data.length))
      throw new AvroError(`invalid length ${n}`);
    return Number(n);
  }
  get done(): boolean {
    return this.pos >= this.data.length;
  }
}

function decode(node: Node, input: ByteReader): AvroValue {
  switch (node.t) {
    case "null":
      return null;
    case "boolean":
      return input.byte() !== 0;
    case "int":
      return input.int();
    case "long":
      return input.long();
    case "float": {
      const v = input.view.getFloat32(input.pos, true);
      input.take(4);
      return v;
    }
    case "double": {
      const v = input.view.getFloat64(input.pos, true);
      input.take(8);
      return v;
    }
    case "string":
      return utf8d.decode(input.take(input.length()));
    case "bytes":
      return input.take(input.length()).slice();
    case "fixed":
      return input.take(node.size).slice();
    case "enum": {
      const symbol = node.symbols[input.int()];
      if (symbol === undefined) throw new AvroError("enum index out of range");
      return symbol;
    }
    case "union": {
      const branch = node.branches[input.int()];
      if (!branch) throw new AvroError("union index out of range");
      return decode(branch, input);
    }
    case "array": {
      const items: AvroValue[] = [];
      for (;;) {
        let count = input.long();
        if (count === 0n) return items;
        if (count < 0n) {
          count = -count;
          input.long(); // block byte size, not needed
        }
        if (count > BigInt(input.data.length))
          throw new AvroError("implausible array block");
        for (let i = 0n; i < count; i++) items.push(decode(node.items, input));
      }
    }
    case "map": {
      const map = new Map<string, AvroValue>();
      for (;;) {
        let count = input.long();
        if (count === 0n) return map;
        if (count < 0n) {
          count = -count;
          input.long();
        }
        if (count > BigInt(input.data.length))
          throw new AvroError("implausible map block");
        for (let i = 0n; i < count; i++) {
          const key = utf8d.decode(input.take(input.length()));
          map.set(key, decode(node.values, input));
        }
      }
    }
    case "record": {
      const record: AvroRecord = {};
      for (const field of node.fields)
        record[field.name] = decode(field.type, input);
      return record;
    }
  }
}

/** Decode one datum (no framing); trailing bytes are an error. */
export function decodeAvro(
  schema: ParsedAvroSchema,
  data: Uint8Array,
): AvroValue {
  const input = new ByteReader(data);
  const value = decode(schema.root, input);
  if (!input.done) throw new AvroError("trailing bytes after Avro datum");
  return value;
}

// --------------------------------------------------- object container file

const MAGIC = new Uint8Array([0x4f, 0x62, 0x6a, 0x01]); // "Obj" 1
const SYNC_LENGTH = 16;
const METADATA_SCHEMA = new ParsedAvroSchema({ type: "map", values: "bytes" });

export interface WriteContainerOptions {
  /** User metadata (string values); `avro.schema` and `avro.codec` are added. */
  metadata?: Record<string, string>;
  /** 16-byte sync marker; random (WebCrypto) when omitted. */
  syncMarker?: Uint8Array;
  /** Records per data block (default 1000). */
  blockRecords?: number;
}

/** Write an object container file with the `null` codec. */
export function writeAvroContainer(
  schema: ParsedAvroSchema,
  records: readonly unknown[],
  options: WriteContainerOptions = {},
): Uint8Array {
  const sync =
    options.syncMarker ?? crypto.getRandomValues(new Uint8Array(SYNC_LENGTH));
  if (sync.length !== SYNC_LENGTH)
    throw new AvroError("sync marker must be 16 bytes");
  const meta = new Map<string, AvroValue>();
  meta.set("avro.schema", utf8.encode(JSON.stringify(schema.json)));
  meta.set("avro.codec", utf8.encode("null"));
  for (const [key, value] of Object.entries(options.metadata ?? {}))
    meta.set(key, utf8.encode(value));
  const out = new ByteWriter();
  out.bytes(MAGIC);
  encode(METADATA_SCHEMA.root, meta, out);
  out.bytes(sync);
  const blockSize = Math.max(1, options.blockRecords ?? 1000);
  for (let i = 0; i < records.length; i += blockSize) {
    const slice = records.slice(i, i + blockSize);
    const block = new ByteWriter();
    for (const record of slice) encode(schema.root, record, block);
    out.long(BigInt(slice.length));
    out.long(BigInt(block.len));
    out.bytes(block.result());
    out.bytes(sync);
  }
  return out.result();
}

export interface AvroContainer {
  schema: ParsedAvroSchema;
  /** Header metadata with string values (`avro.schema`, `avro.codec`, ...). */
  metadata: Map<string, string>;
  records: AvroValue[];
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Read an object container file (codecs `null` and `deflate`). */
export async function readAvroContainer(
  data: Uint8Array,
): Promise<AvroContainer> {
  const input = new ByteReader(data);
  const magic = input.take(4);
  if (!MAGIC.every((b, i) => magic[i] === b))
    throw new AvroError("not an Avro object container file");
  const rawMeta = decode(METADATA_SCHEMA.root, input) as Map<
    string,
    Uint8Array
  >;
  const metadata = new Map<string, string>();
  for (const [key, value] of rawMeta) metadata.set(key, utf8d.decode(value));
  const sync = input.take(SYNC_LENGTH);
  const schemaText = metadata.get("avro.schema");
  if (schemaText === undefined) throw new AvroError("missing avro.schema");
  const schema = new ParsedAvroSchema(JSON.parse(schemaText) as AvroSchema);
  const codec = metadata.get("avro.codec") ?? "null";
  if (codec !== "null" && codec !== "deflate")
    throw new AvroError(`unsupported Avro codec "${codec}"`);
  const records: AvroValue[] = [];
  while (!input.done) {
    const count = input.long();
    const size = input.length();
    let block = input.take(size);
    const marker = input.take(SYNC_LENGTH);
    if (!marker.every((b, i) => b === sync[i]))
      throw new AvroError("sync marker mismatch");
    if (codec === "deflate") block = await inflateRaw(block);
    const reader = new ByteReader(block);
    for (let i = 0n; i < count; i++) records.push(decode(schema.root, reader));
    if (!reader.done) throw new AvroError("trailing bytes in data block");
  }
  return { schema, metadata, records };
}
