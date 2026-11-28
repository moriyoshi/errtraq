/**
 * Object names the native writer gives everything it puts in the warehouse. Every name carries a
 * random nonce (M6J section 6.3): a rebuilt batch can hold different rows than the attempt before
 * it, so a name is never reused, which also avoids R2's one-write-per-second-per-key limit. The
 * nonce starts with the creation time (12 hex digits of epoch milliseconds) because `BlobStore`
 * listings carry no modification time: the orphan sweep reads an object's age from its name, and
 * never touches an object whose name does not follow this scheme (DuckDB's, the catalog's).
 * Workers-safe.
 */

/** `<12 hex digits of epoch ms>-<uuid>`. */
export function objectNonce(nowMs: number = Date.now()): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0)
    throw new Error(`Invalid object timestamp ${nowMs}`);
  return `${nowMs.toString(16).padStart(12, "0")}-${crypto.randomUUID()}`;
}

const NONCE_NAME =
  /[/-]([0-9a-f]{12})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-m0)?\.(?:parquet|avro|puffin)$/;

/**
 * The creation time (epoch ms) encoded in an object key or location written by this module, or
 * undefined for any other name (including every `*.metadata.json`).
 */
export function nonceTimestamp(name: string): number | undefined {
  const match = NONCE_NAME.exec(name);
  return match ? Number.parseInt(match[1] as string, 16) : undefined;
}
