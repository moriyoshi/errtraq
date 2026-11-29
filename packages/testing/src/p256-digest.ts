/**
 * ECDSA P-256 over a precomputed digest, for fakes only. WebCrypto cannot sign a prehashed message,
 * and Cloud KMS `asymmetricSign` receives only the SHA-256 digest, so the fake endpoint signs the
 * digest with plain BigInt curve arithmetic. Nothing here is constant time: never use it for a real
 * key. The signatures it produces are verified by WebCrypto in the tests, which is the real check.
 */
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;
type Point = { x: bigint; y: bigint } | null;

const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;
function invert(a: bigint, m: bigint): bigint {
  let [low, high] = [mod(a, m), m];
  let [lm, hm] = [1n, 0n];
  while (low > 1n) {
    const ratio = high / low;
    [lm, hm] = [hm - lm * ratio, lm];
    [low, high] = [high - low * ratio, low];
  }
  return mod(lm, m);
}
function add(a: Point, b: Point): Point {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x) {
    if (mod(a.y + b.y, P) === 0n) return null;
    const slope = mod((3n * a.x * a.x - 3n) * invert(2n * a.y, P), P);
    const x = mod(slope * slope - 2n * a.x, P);
    return { x, y: mod(slope * (a.x - x) - a.y, P) };
  }
  const slope = mod((b.y - a.y) * invert(b.x - a.x, P), P);
  const x = mod(slope * slope - a.x - b.x, P);
  return { x, y: mod(slope * (a.x - x) - a.y, P) };
}
function multiply(k: bigint, point: Point): Point {
  let result: Point = null;
  let addend = point;
  for (let n = k; n > 0n; n >>= 1n) {
    if (n & 1n) result = add(result, addend);
    addend = add(addend, addend);
  }
  return result;
}
const toBigInt = (bytes: Uint8Array) =>
  BigInt(
    `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("") || "0"}`,
  );
function toBytes(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

/** Sign a 32-byte digest with the private scalar `d` (JWK `d`, 32 bytes); returns the raw 64-byte `r || s`. */
export function signP256Digest(
  privateScalar: Uint8Array,
  digest: Uint8Array,
): Uint8Array {
  if (digest.length !== 32) throw new Error("A SHA-256 digest is 32 bytes");
  const d = toBigInt(privateScalar);
  const z = toBigInt(digest);
  for (;;) {
    const k = mod(toBigInt(crypto.getRandomValues(new Uint8Array(32))), N);
    if (k === 0n) continue;
    const point = multiply(k, { x: GX, y: GY });
    const r = mod(point?.x ?? 0n, N);
    if (r === 0n) continue;
    const s = mod(invert(k, N) * (z + r * d), N);
    if (s === 0n) continue;
    const out = new Uint8Array(64);
    out.set(toBytes(r), 0);
    out.set(toBytes(s), 32);
    return out;
  }
}

/** Encode a raw `r || s` signature as the minimal ASN.1 DER `ECDSA-Sig-Value` a KMS returns. */
export function joseToDer(raw: Uint8Array): Uint8Array {
  const integer = (half: Uint8Array) => {
    let start = 0;
    while (start < half.length - 1 && half[start] === 0) start++;
    const body = half.subarray(start);
    const padded =
      (body[0] as number) & 0x80 ? Uint8Array.of(0, ...body) : body;
    return Uint8Array.of(0x02, padded.length, ...padded);
  };
  const body = Uint8Array.of(
    ...integer(raw.subarray(0, 32)),
    ...integer(raw.subarray(32)),
  );
  return Uint8Array.of(
    0x30,
    ...(body.length >= 0x80 ? [0x81] : []),
    body.length,
    ...body,
  );
}
