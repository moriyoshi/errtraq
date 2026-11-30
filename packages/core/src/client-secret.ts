/**
 * Client secrets of the token issuer's `client_secret` method (design D13, section 4.2). A secret
 * is 32 random bytes, so an unsalted, unstretched SHA-256 is adequate and a slow password hash is
 * not needed: there is nothing to guess. Web-standard APIs only (WebCrypto), so the CLI that mints
 * the secret and the issuer on every platform compute the same value.
 */

/** Shortest secret the issuer accepts; `generateClientSecret` produces 43 characters. */
export const CLIENT_SECRET_MIN_LENGTH = 32;
/** Longest secret the issuer reads (a bound on the work an unauthenticated caller can cause). */
export const CLIENT_SECRET_MAX_LENGTH = 256;
/** The stored form: `sha256:` and 64 lowercase hex digits. */
export const CLIENT_SECRET_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The `secretHash` setting for a secret. */
export async function hashClientSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return `sha256:${hex(new Uint8Array(digest))}`;
}

/** A new secret (base64url of 32 random bytes) and its `secretHash`. Show the secret once. */
export async function generateClientSecret(): Promise<{
  secret: string;
  secretHash: string;
}> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const secret = btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return { secret, secretHash: await hashClientSecret(secret) };
}

/** Whether a secret is long enough to be accepted (and short enough to be read). */
export function clientSecretLengthOk(secret: string): boolean {
  return (
    secret.length >= CLIENT_SECRET_MIN_LENGTH &&
    secret.length <= CLIENT_SECRET_MAX_LENGTH
  );
}
