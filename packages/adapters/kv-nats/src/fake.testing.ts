import {
  type BucketSpec,
  type KvEntry,
  type KvPutOptions,
  KvRevisionConflict,
  type KvTransport,
} from "./transport.js";

interface Stored {
  value: Uint8Array;
  revision: number;
  expiresAt?: number;
  /** When the server drops the message by its own TTL. */
  serverExpiresAt?: number;
}
export interface FakeWrite {
  key: string;
  value: string;
  options: KvPutOptions;
}

/**
 * An in-process stand-in for the parts of a JetStream KV bucket the adapter uses: one message per
 * subject, a stream sequence per write as the revision, `Nats-Expected-Last-Subject-Sequence`
 * compare-and-set (0 means absent), a per-message TTL the server applies by the shared clock, and
 * purge-style delete. Calls yield first, so concurrent callers interleave as they do over a
 * network.
 */
export class FakeKvServer implements KvTransport {
  now = 0;
  maxPayload = 1_048_576;
  readonly data = new Map<string, Stored>();
  readonly writes: FakeWrite[] = [];
  readonly buckets: BucketSpec[] = [];
  /** Runs before each write is judged, to model a writer that got in first. */
  beforePut: ((key: string) => void) | undefined;
  /** Fail the next calls with these errors. */
  failNext: Error[] = [];
  private sequence = 0;
  advance(ms: number): void {
    this.now += ms;
  }
  private async enter(): Promise<void> {
    await Promise.resolve();
    const failure = this.failNext.shift();
    if (failure) throw failure;
  }
  private live(key: string): Stored | undefined {
    const stored = this.data.get(key);
    if (
      stored?.serverExpiresAt !== undefined &&
      stored.serverExpiresAt <= this.now
    ) {
      this.data.delete(key);
      return undefined;
    }
    return stored;
  }
  async ensureBucket(spec: BucketSpec): Promise<void> {
    this.buckets.push(spec);
  }
  async get(key: string): Promise<KvEntry | null> {
    await this.enter();
    const stored = this.live(key);
    return stored
      ? {
          value: stored.value.slice(),
          revision: stored.revision,
          ...(stored.expiresAt === undefined
            ? {}
            : { expiresAt: stored.expiresAt }),
        }
      : null;
  }
  async put(
    key: string,
    value: Uint8Array,
    options: KvPutOptions = {},
  ): Promise<number> {
    await this.enter();
    this.beforePut?.(key);
    const current = this.live(key);
    if (
      options.expectedRevision !== undefined &&
      (current?.revision ?? 0) !== options.expectedRevision
    )
      throw new KvRevisionConflict("wrong last sequence");
    if (options.serverTtlSec !== undefined && options.serverTtlSec < 1)
      throw new Error("Nats-TTL below the 1 s minimum");
    this.writes.push({ key, value: new TextDecoder().decode(value), options });
    const revision = ++this.sequence;
    this.data.set(key, {
      value: value.slice(),
      revision,
      ...(options.expiresAt === undefined
        ? {}
        : { expiresAt: options.expiresAt }),
      ...(options.serverTtlSec === undefined
        ? {}
        : { serverExpiresAt: this.now + options.serverTtlSec * 1000 }),
    });
    return revision;
  }
  async remove(key: string): Promise<void> {
    await this.enter();
    this.data.delete(key);
  }
  async close(): Promise<void> {}
}
