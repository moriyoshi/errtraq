/**
 * The signing port for errtraq-issued JWTs. The private key may sit in a managed key service (AWS
 * KMS, Cloud KMS) and never reach this process, so signing is asynchronous and takes the JWS signing
 * input, not a key. Web-standard APIs and plain byte handling only: it bundles for Workers.
 */
import type { z } from "zod";
import type { ErrtraqPublicJwk } from "./errtraq-jwt.js";

export interface TokenSigner {
  /** The `kid` header of every token this signer signs: the public key's thumbprint. */
  readonly kid: string;
  readonly alg: "ES256";
  /**
   * Sign the JWS signing input (`base64url(header) "." base64url(payload)`, as UTF-8 bytes) with
   * ECDSA P-256 / SHA-256 and return the raw 64-byte JOSE signature `r || s` (not DER).
   */
  sign(signingInput: Uint8Array): Promise<Uint8Array>;
}

/** A signer that also knows its public half, for `issuers[].jwks`. */
export interface PublicKeyTokenSigner extends TokenSigner {
  readonly publicJwk: ErrtraqPublicJwk;
}

const BYTES = 32;

function fail(): never {
  throw new Error("Malformed ECDSA DER signature");
}

/**
 * Convert an ASN.1 DER `ECDSA-Sig-Value` (SEQUENCE of two INTEGERs, what KMS services return) to
 * the 64-byte JOSE form (RFC 7515 appendix A.3). Each integer is stripped of its sign byte and
 * left padded to 32 bytes. Strict: only definite lengths, no trailing bytes, no negative or zero
 * values, and nothing wider than 32 bytes once the sign byte is removed.
 */
export function derToJoseSignature(der: Uint8Array): Uint8Array {
  let at = 0;
  const byte = (): number => {
    const value = der[at++];
    if (value === undefined) fail();
    return value;
  };
  const length = (): number => {
    const first = byte();
    if (first < 0x80) return first;
    // Long form: a signature never needs more than one length byte (at most 72 bytes of content).
    if (first !== 0x81) fail();
    const value = byte();
    if (value < 0x80) fail();
    return value;
  };
  if (byte() !== 0x30) fail();
  if (length() !== der.length - at) fail();
  const out = new Uint8Array(BYTES * 2);
  for (let part = 0; part < 2; part++) {
    if (byte() !== 0x02) fail();
    const size = length();
    if (size === 0 || at + size > der.length) fail();
    let value = der.subarray(at, at + size);
    at += size;
    // Minimal encoding: non-negative, and a leading zero only when the next byte needs it.
    if ((value[0] as number) & 0x80) fail();
    if (value.length > 1 && value[0] === 0 && !((value[1] as number) & 0x80))
      fail();
    if (value[0] === 0) value = value.subarray(1);
    if (value.length > BYTES || value.length === 0) fail();
    if (value.every((b) => b === 0)) fail();
    out.set(value, part * BYTES + (BYTES - value.length));
  }
  if (at !== der.length) fail();
  return out;
}

/** The DER bytes inside a PEM block (`-----BEGIN ...-----` / `-----END ...-----`). */
export function pemToDer(pem: string): Uint8Array {
  const match =
    /^\s*-----BEGIN ([A-Z ]+)-----([A-Za-z0-9+/=\s]+)-----END \1-----\s*$/.exec(
      pem,
    );
  if (!match) throw new Error("Not a PEM block");
  return base64ToBytes(match[2] as string);
}

/** Decode standard base64 (padding optional, whitespace ignored). */
export function base64ToBytes(value: string): Uint8Array {
  const clean = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new Error("Not base64");
  const binary = atob(clean.replace(/=+$/, ""));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** Standard padded base64. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * What a signer package exports as `manifest`. A signer is not a stack selection yet (TI-c adds the
 * `signer` selection and the `infra` descriptor that provisions its key), so this is the
 * adapter manifest without the infrastructure fields.
 */
export interface TokenSignerManifest<C = unknown> {
  id: string;
  kind: "signer";
  configSchema: z.ZodType<C>;
  runtimes: string[];
}
