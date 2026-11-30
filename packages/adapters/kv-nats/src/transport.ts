/** What the KV needs from JetStream, so tests can stand in for a server. */
export interface BucketSpec {
  bucket: string;
  storage: "file" | "memory";
  replicas: number;
  /** Create the bucket's stream when absent; with false, only verify an existing one. */
  provision: boolean;
}
export interface KvEntry {
  value: Uint8Array;
  /**
   * The stream sequence of the message holding the value: the revision a compare-and-set names.
   * Unique per write, so it also detects a delete and re-create (ABA).
   */
  revision: number;
  /** Absolute logical expiry in epoch milliseconds, absent for a permanent key. */
  expiresAt?: number;
}
export interface KvPutOptions {
  /**
   * Compare-and-set: the write succeeds only when the key's current revision is this (0 for
   * "absent"). Absent, the write is unconditional.
   */
  expectedRevision?: number;
  /** Stored with the value as the logical expiry. */
  expiresAt?: number;
  /** Server-side per-message TTL in whole seconds (at least 1), the garbage-collection backstop. */
  serverTtlSec?: number;
}
/** A compare-and-set lost to a concurrent writer. */
export class KvRevisionConflict extends Error {
  override name = "KvRevisionConflict";
}
/** Keys passed here are already encoded (`encodeKey`); the transport owns the subject layout. */
export interface KvTransport {
  /** The connected server's `max_payload`. */
  readonly maxPayload: number;
  /** Create the bucket when absent (if allowed); an existing one is verified, never modified. */
  ensureBucket(spec: BucketSpec): Promise<void>;
  /** The live message of the key, or null when none is stored (a server-expired one is gone). */
  get(key: string): Promise<KvEntry | null>;
  /** Returns the new revision; rejects with `KvRevisionConflict` when the expectation fails. */
  put(key: string, value: Uint8Array, options?: KvPutOptions): Promise<number>;
  /** Remove the key entirely; succeeds when it is absent. */
  remove(key: string): Promise<void>;
  close(): Promise<void>;
}
