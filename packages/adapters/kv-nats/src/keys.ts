import { KVInvalidKeyError } from "@moriyoshi/errtraq-core/kv";

/**
 * Raw keys are up to 2048 UTF-8 bytes, as kv-redis allows. The encoded token is bounded much
 * lower: it becomes the last token of the subject `$KV.<bucket>.<token>`, and a NATS server's
 * default `max_control_line` is 4096 bytes, which also holds the publish verb, the reply inbox and
 * the lengths. 1024 leaves room for the bucket name and the rest.
 */
export const MAX_RAW_KEY_BYTES = 2048;
export const MAX_ENCODED_KEY_LENGTH = 1024;

const HEX = "0123456789ABCDEF";
const SAFE = /[A-Za-z0-9_-]/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Map a key to one NATS subject token. The KV key charset is `[-/_=.A-Za-z0-9]+` (the same
 * characters a bucket name uses plus `/ = .`), and a subject splits on `.` into tokens that
 * must not be empty, so `.` can neither lead, trail nor repeat. A KV key may span tokens; this
 * adapter never wants that, because it never lists or watches. So every UTF-8 byte outside
 * `[A-Za-z0-9_-]` becomes `=XX` (upper-case hex), `=` included: `=` is the escape character, so the
 * mapping is injective (two keys never share a token) and reversible, and the token contains no
 * `.`, `*`, `>`, `$` or whitespace, which the subject grammar reserves.
 */
export function encodeKey(key: string): string {
  if (typeof key !== "string" || !key)
    throw new KVInvalidKeyError("Invalid NATS KV key");
  const bytes = encoder.encode(key);
  // A lone surrogate does not survive UTF-8; refuse it rather than collide on U+FFFD.
  if (bytes.length > MAX_RAW_KEY_BYTES || decoder.decode(bytes) !== key)
    throw new KVInvalidKeyError("Invalid NATS KV key");
  let token = "";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    token +=
      byte < 0x80 && SAFE.test(char)
        ? char
        : `=${HEX[byte >> 4]}${HEX[byte & 15]}`;
  }
  if (token.length > MAX_ENCODED_KEY_LENGTH)
    throw new KVInvalidKeyError("NATS KV key is too long once encoded");
  return token;
}

/** The inverse of `encodeKey`; throws on a token this adapter would never produce. */
export function decodeKey(token: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < token.length; index++) {
    const char = token.charAt(index);
    if (char === "=") {
      const hex = token.slice(index + 1, index + 3);
      if (!/^[0-9A-F]{2}$/.test(hex))
        throw new KVInvalidKeyError("Malformed encoded NATS KV key");
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else if (SAFE.test(char)) bytes.push(char.charCodeAt(0));
    else throw new KVInvalidKeyError("Malformed encoded NATS KV key");
  }
  try {
    return decoder.decode(Uint8Array.from(bytes));
  } catch {
    throw new KVInvalidKeyError("Malformed encoded NATS KV key");
  }
}
