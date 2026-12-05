/**
 * Sealed values: short-lived JSON encrypted and authenticated with AES-256-GCM under an operator
 * key, so a stateless service can hand state to a browser and take it back unchanged (the GitHub
 * sign-in's round-trip state and authorization codes, GITHUB_SIGNIN_PLAN.md section 3.5). WebCrypto
 * only. The purpose is bound as additional data, so a value sealed for one use never opens as
 * another.
 */
import { base64Url } from "./errtraq-jwt.js";

/** A sealing key as configured: base64url of 32 random bytes (`errtraq token secret generate` makes one). */
export const SEALING_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** Longest sealed value `unseal` reads: a bound on the work an unauthenticated caller can cause. */
export const MAX_SEALED_LENGTH = 4096;
const IV_BYTES = 12;
const utf8 = new TextEncoder();

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  let binary: string;
  try {
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Import the configured key once; it is never extractable. */
export async function importSealingKey(text: string): Promise<CryptoKey> {
  const bytes = SEALING_KEY_PATTERN.test(text)
    ? fromBase64Url(text)
    : undefined;
  if (bytes?.length !== 32)
    throw new Error(
      "The sealing key must be base64url of 32 random bytes (43 characters)",
    );
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Seal `payload` for `purpose` until `expiresAt` (seconds since the epoch). */
export async function seal(
  key: CryptoKey,
  purpose: string,
  payload: Record<string, unknown>,
  expiresAt: number,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: utf8.encode(purpose) },
      key,
      utf8.encode(JSON.stringify({ exp: expiresAt, p: payload })),
    ),
  );
  const out = new Uint8Array(IV_BYTES + sealed.length);
  out.set(iv);
  out.set(sealed, IV_BYTES);
  return base64Url(out);
}

/**
 * The payload, or undefined when the value is malformed, too long, sealed under another key or for
 * another purpose, altered, or expired at `now`. The caller learns nothing about which.
 */
export async function unseal(
  key: CryptoKey,
  purpose: string,
  value: string,
  now: number,
): Promise<Record<string, unknown> | undefined> {
  if (value.length > MAX_SEALED_LENGTH) return undefined;
  const bytes = fromBase64Url(value);
  if (!bytes || bytes.length <= IV_BYTES + 16) return undefined;
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.subarray(0, IV_BYTES),
        additionalData: utf8.encode(purpose),
      },
      key,
      bytes.subarray(IV_BYTES),
    );
  } catch {
    return undefined;
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { exp?: unknown }).exp !== "number" ||
    (parsed as { exp: number }).exp <= now
  )
    return undefined;
  const payload = (parsed as { p?: unknown }).p;
  return payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : undefined;
}
