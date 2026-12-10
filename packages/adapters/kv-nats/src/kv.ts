import { InvalidCounterError, type KV } from "@moriyoshi/errtraq-core";
import { KVThrottledError } from "@moriyoshi/errtraq-core/kv";
import { encodeKey } from "./keys.js";
import {
  type KvEntry,
  KvRevisionConflict,
  type KvTransport,
} from "./transport.js";

/** Room the subject and the headers take inside the server's `max_payload`. */
const ENVELOPE_RESERVE_BYTES = 2048;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface NatsKVOptions {
  transport: KvTransport;
  /** Epoch milliseconds; the logical expiry is judged by this clock. */
  now?: () => number;
  /** Wait between counter retries; tests pass an immediate one. */
  sleep?: (ms: number) => Promise<void>;
  /** A fraction in [0, 1), for the jittered backoff. */
  random?: () => number;
  /** Most CAS attempts of one `increment` before it gives up. */
  casAttempts?: number;
  /** Longest a contended `increment` keeps retrying. */
  overallTimeoutMs?: number;
}

/**
 * Server-side TTL of a key that logically expires at `expiresAt`: whole seconds rounded up, at
 * least 1 (the `Nats-TTL` minimum). The server only collects; reads judge `expiresAt`, which has
 * millisecond precision, so the server TTL never ends a value early.
 */
export function serverTtlSec(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / 1000));
}

/** The KV port over a JetStream bucket (see `KvTransport`). */
export class NatsKV implements KV {
  private readonly transport: KvTransport;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly casAttempts: number;
  private readonly overallTimeoutMs: number;
  constructor(options: NatsKVOptions) {
    this.transport = options.transport;
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.casAttempts = options.casAttempts ?? 200;
    this.overallTimeoutMs = options.overallTimeoutMs ?? 10_000;
  }
  private ttlMs(ttlSec?: number): number | undefined {
    if (ttlSec === undefined) return undefined;
    if (!Number.isFinite(ttlSec) || ttlSec < 0)
      throw new RangeError("Invalid KV TTL");
    const ms = Math.ceil(ttlSec * 1000);
    if (!Number.isSafeInteger(ms)) throw new RangeError("Invalid KV TTL");
    return ms;
  }
  private live(entry: KvEntry | null): KvEntry | null {
    return entry &&
      (entry.expiresAt === undefined || entry.expiresAt > this.now())
      ? entry
      : null;
  }
  private bytes(value: string): Uint8Array {
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    const bytes = encoder.encode(value);
    // The server rejects an oversized publish ("maximum payload exceeded"); say so before sending.
    if (bytes.length > this.transport.maxPayload - ENVELOPE_RESERVE_BYTES)
      throw new RangeError("KV value exceeds the NATS max_payload");
    return bytes;
  }

  async get(key: string): Promise<string | null> {
    const entry = this.live(await this.transport.get(encodeKey(key)));
    return entry ? decoder.decode(entry.value) : null;
  }

  async put(
    key: string,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<void> {
    const token = encodeKey(key);
    const bytes = this.bytes(value);
    const ms = this.ttlMs(options?.ttlSec);
    if (ms === 0) {
      // Already expired is the same state as absent (and `Nats-TTL` has a 1 s minimum).
      await this.transport.remove(token);
      return;
    }
    const now = this.now();
    // An unconditional publish replaces the one message the subject holds, so the previous
    // message's TTL goes with it; a put without ttlSec carries no TTL header and no expiry
    // header, which makes the key permanent (the port's rule).
    await this.transport.put(
      token,
      bytes,
      ms === undefined
        ? {}
        : { expiresAt: now + ms, serverTtlSec: serverTtlSec(now + ms, now) },
    );
  }

  /**
   * Compare-and-swap on the key's revision (the same mechanism as `increment`): read the entry,
   * compare its live value with `expected`, publish with `Nats-Expected-Last-Subject-Sequence` set
   * to the revision read (0 when absent). A concurrent writer changes the revision, the publish
   * is refused and the loop re-reads, so the winner's value decides the outcome. An expired entry
   * the server has not collected is replaced by its revision.
   */
  async putIf(
    key: string,
    expected: string | null,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<boolean> {
    const token = encodeKey(key);
    const bytes = this.bytes(value);
    if (expected !== null && typeof expected !== "string")
      throw new TypeError("KV expected value must be a string or null");
    const ms = this.ttlMs(options?.ttlSec);
    const started = this.now();
    for (let attempt = 0; attempt < this.casAttempts; attempt++) {
      const stored = await this.transport.get(token);
      const current = this.live(stored);
      if ((current ? decoder.decode(current.value) : null) !== expected)
        return false;
      const now = this.now();
      try {
        // A zero TTL is already expired, and `Nats-TTL` has a 1 s minimum: write nothing live.
        if (ms === 0) {
          await this.transport.put(token, bytes, {
            expectedRevision: stored ? stored.revision : 0,
            expiresAt: now,
            serverTtlSec: 1,
          });
        } else
          await this.transport.put(token, bytes, {
            expectedRevision: stored ? stored.revision : 0,
            ...(ms === undefined
              ? {}
              : {
                  expiresAt: now + ms,
                  serverTtlSec: serverTtlSec(now + ms, now),
                }),
          });
        return true;
      } catch (error) {
        if (!(error instanceof KvRevisionConflict)) throw error;
      }
      if (this.now() - started >= this.overallTimeoutMs) break;
      await this.sleep(this.random() * Math.min(64, 2 ** Math.min(attempt, 6)));
    }
    throw new KVThrottledError(
      "NATS KV conditional write lost to concurrent writers too many times",
      "cas-exhausted",
    );
  }

  async delete(key: string): Promise<void> {
    await this.transport.remove(encodeKey(key));
  }

  /**
   * Add `by` atomically with a compare-and-set on the key's revision: read the entry, compute the
   * sum, publish with `Nats-Expected-Last-Subject-Sequence` set to the revision read (0 when the
   * key is absent). A concurrent writer changes the revision, the publish is refused ("wrong last
   * sequence") and the loop starts over. TTL applies on creation only: an update re-states the
   * entry's original expiry. Under contention one writer wins per round, so a hot key's throughput
   * is about one increment per round trip.
   */
  async increment(
    key: string,
    by: number,
    options?: { ttlSec?: number },
  ): Promise<number> {
    const token = encodeKey(key);
    if (!Number.isSafeInteger(by))
      throw new InvalidCounterError("Increment must be a safe integer");
    const ms = this.ttlMs(options?.ttlSec);
    const started = this.now();
    for (let attempt = 0; attempt < this.casAttempts; attempt++) {
      const stored = await this.transport.get(token);
      const current = this.live(stored);
      let next = by;
      let expiresAt: number | undefined;
      if (current) {
        const text = decoder.decode(current.value);
        if (!/^-?\d+$/.test(text))
          throw new InvalidCounterError("Counter must be a safe integer");
        const base = Number(text);
        next = base + by;
        if (!Number.isSafeInteger(base) || !Number.isSafeInteger(next))
          throw new InvalidCounterError("Counter must be a safe integer");
        expiresAt = current.expiresAt;
      } else if (ms === 0) {
        // Created and expired at once: nothing to store.
        return by;
      } else if (ms !== undefined) expiresAt = this.now() + ms;
      try {
        await this.transport.put(token, encoder.encode(String(next)), {
          // An expired entry the server has not collected yet is replaced by its revision.
          expectedRevision: stored ? stored.revision : 0,
          ...(expiresAt === undefined
            ? {}
            : { expiresAt, serverTtlSec: serverTtlSec(expiresAt, this.now()) }),
        });
        return next;
      } catch (error) {
        if (!(error instanceof KvRevisionConflict)) throw error;
      }
      if (this.now() - started >= this.overallTimeoutMs) break;
      // Full jitter, doubling up to 64 ms, so contenders spread out instead of colliding again.
      await this.sleep(this.random() * Math.min(64, 2 ** Math.min(attempt, 6)));
    }
    throw new KVThrottledError(
      "NATS KV counter update lost to concurrent writers too many times",
      "cas-exhausted",
    );
  }
}
