import { BlobInvalidKeyError } from "./errors.js";

/** Portable object keys must survive both S3 and Web URL path handling. */
export function validateBlobKey(key: string): void {
  if (
    !key ||
    new TextEncoder().encode(key).length > 1024 ||
    [...key].some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 32 || (code >= 127 && code <= 159);
    }) ||
    key.split("/").some((segment) => segment === "." || segment === "..")
  )
    throw new BlobInvalidKeyError("Invalid blob key");
}

/**
 * The key segment for an ISO timestamp. It stays literal (`:` is legal in object keys), so no `%`
 * enters the key: Supabase Storage rejects keys that contain one, while S3, GCS, R2 and the file
 * store take either form. A value that is not a plain timestamp is percent-encoded as before, and
 * `decodeURIComponent` reads both forms (keys written earlier hold `%3A`).
 */
export function timestampKeySegment(value: string): string {
  return /^[0-9TZ:.+-]+$/.test(value) ? value : encodeURIComponent(value);
}
