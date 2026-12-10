import type { Clock, KV } from "@moriyoshi/errtraq-core";
import {
  InvalidCounterError,
  KVAccessDeniedError,
  KVError,
  KVInvalidKeyError,
  KVThrottledError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import {
  encodeFields,
  FirestoreAbortedError,
  FirestoreAccessDeniedError,
  type FirestoreClient,
  FirestoreError,
  FirestoreThrottledError,
  FirestoreUnavailableError,
  FsTimestamp,
  type RawDocument,
} from "@moriyoshi/errtraq-firestore-rest";

/** Collection and TTL field of the durable KV documents (the store's TTL policy names them). */
export const KV_COLLECTION = "kv";
export const KV_TTL_FIELD = "expireAt";

const decimal = (value: string): boolean =>
  /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));

/**
 * The durable KV facet: documents `kv/{key}` of the store's database with `v` (the string
 * value), `n` (an integer, present while the value is a decimal safe integer) and `expireAt`
 * (a timestamp the database's TTL policy deletes up to a day late, so every read compares it to
 * the clock). `increment` is one transaction (a read and a write), so concurrent increments
 * serialize through Firestore's retry; a live counter keeps its original expiry.
 */
export class FirestoreStoreKV implements KV {
  constructor(
    private readonly client: FirestoreClient,
    private readonly clock?: Clock,
  ) {}
  private now(): number {
    const time = this.clock ? Date.parse(this.clock.now()) : Date.now();
    if (!Number.isFinite(time)) throw new Error("Invalid KV clock");
    return time;
  }
  private path(key: string): string {
    if (typeof key !== "string" || key.length === 0)
      throw new KVInvalidKeyError("Invalid Firestore KV key");
    const bytes = new TextEncoder().encode(key);
    if (new TextDecoder().decode(bytes) !== key)
      throw new KVInvalidKeyError("Invalid Firestore KV key");
    let encoded = "";
    for (const byte of bytes) {
      const char = String.fromCharCode(byte);
      encoded += /[A-Za-z0-9_:@=+,-]/.test(char)
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
    // Firestore forbids ids starting and ending with `__`; `.` never appears unescaped.
    if (encoded.startsWith("__")) encoded = `%5F${encoded.slice(1)}`;
    if (encoded.length > 1500)
      throw new KVInvalidKeyError("Firestore KV key is too long");
    return `${KV_COLLECTION}/${encoded}`;
  }
  private expiry(ttlSec?: number): number | undefined {
    if (ttlSec === undefined) return undefined;
    if (!Number.isFinite(ttlSec) || ttlSec < 0)
      throw new RangeError("Invalid KV TTL");
    const ms = Math.ceil(this.now() + ttlSec * 1000);
    if (!Number.isSafeInteger(ms)) throw new RangeError("Invalid KV TTL");
    return ms;
  }
  private expiresAt(doc: RawDocument): string | undefined {
    const at = doc.fields[KV_TTL_FIELD];
    return at !== undefined && "timestampValue" in at
      ? at.timestampValue
      : undefined;
  }
  private expired(doc: RawDocument): boolean {
    const at = this.expiresAt(doc);
    return at !== undefined && Date.parse(at) <= this.now();
  }
  private value(doc: RawDocument): string {
    const value = doc.fields.v;
    if (!value || !("stringValue" in value))
      throw new KVError("Invalid Firestore KV document");
    return value.stringValue;
  }
  private async guard<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof FirestoreError)) throw error;
      const args = [error.message, error.status, error.ambiguous] as const;
      let mapped: KVError;
      if (error instanceof FirestoreAccessDeniedError)
        mapped = new KVAccessDeniedError(...args);
      else if (error instanceof FirestoreThrottledError)
        mapped = new KVThrottledError(...args);
      else if (
        error instanceof FirestoreUnavailableError ||
        error instanceof FirestoreAbortedError
      )
        mapped = new KVUnavailableError(...args);
      else mapped = new KVError(...args);
      Object.defineProperty(mapped, "cause", { value: error });
      throw mapped;
    }
  }
  private fields(value: string, expiresAtIso?: string) {
    return encodeFields({
      v: value,
      ...(decimal(value) ? { n: Number(value) } : {}),
      ...(expiresAtIso === undefined
        ? {}
        : { [KV_TTL_FIELD]: new FsTimestamp(expiresAtIso) }),
    });
  }

  async get(key: string): Promise<string | null> {
    const path = this.path(key);
    return this.guard(async () => {
      const doc = await this.client.get(path);
      return !doc || this.expired(doc) ? null : this.value(doc);
    });
  }
  async put(
    key: string,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<void> {
    const path = this.path(key);
    const expiry = this.expiry(options?.ttlSec);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    await this.guard(() =>
      this.client.commit([
        {
          kind: "set",
          path,
          fields: this.fields(
            value,
            expiry === undefined ? undefined : new Date(expiry).toISOString(),
          ),
        },
      ]),
    );
  }
  async putIf(
    key: string,
    expected: string | null,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<boolean> {
    const path = this.path(key);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    if (expected !== null && typeof expected !== "string")
      throw new TypeError("KV expected value must be a string or null");
    this.expiry(options?.ttlSec); // validate before any request
    // One transaction (a read and a write): Firestore fails the commit of a transaction whose
    // read document changed and retries it, so the compare and the write cannot interleave.
    return this.guard(() =>
      this.client.runTransaction(async (tx) => {
        const doc = await tx.get(path);
        const live = doc && !this.expired(doc) ? doc : undefined;
        if ((live ? this.value(live) : null) !== expected) return false;
        const expiry = this.expiry(options?.ttlSec);
        await tx.commit([
          {
            kind: "set",
            path,
            fields: this.fields(
              value,
              expiry === undefined ? undefined : new Date(expiry).toISOString(),
            ),
          },
        ]);
        return true;
      }),
    );
  }
  async delete(key: string): Promise<void> {
    const path = this.path(key);
    await this.guard(() => this.client.commit([{ kind: "delete", path }]));
  }
  async increment(
    key: string,
    by: number,
    options?: { ttlSec?: number },
  ): Promise<number> {
    const path = this.path(key);
    if (!Number.isSafeInteger(by))
      throw new InvalidCounterError("Increment must be a safe integer");
    this.expiry(options?.ttlSec); // validate before any request
    return this.guard(() =>
      this.client.runTransaction(async (tx) => {
        const doc = await tx.get(path);
        const live = doc && !this.expired(doc) ? doc : undefined;
        const current = live ? this.value(live) : "0";
        if (!decimal(current))
          throw new InvalidCounterError("Counter must be decimal");
        const next = Number(current) + by;
        if (!Number.isSafeInteger(next))
          throw new InvalidCounterError("Counter must be a safe integer");
        // A live counter keeps its expiry; a fresh one takes the new TTL.
        const expiry = live ? undefined : this.expiry(options?.ttlSec);
        const at = live
          ? this.expiresAt(live)
          : expiry === undefined
            ? undefined
            : new Date(expiry).toISOString();
        await tx.commit([
          {
            kind: "set",
            path,
            fields: this.fields(String(next), at),
          },
        ]);
        return next;
      }),
    );
  }
}
