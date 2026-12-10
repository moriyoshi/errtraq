import type { Clock, KV } from "@moriyoshi/errtraq-core";
import { InvalidCounterError, toTimestamp } from "@moriyoshi/errtraq-core";

/** The durable KV facet of the in-memory store. */
export class MemoryKV implements KV {
  private values = new Map<string, { value: string; expires?: number }>();
  constructor(private clock: Clock = { now: () => toTimestamp(new Date()) }) {}
  async increment(
    key: string,
    by: number,
    options?: { ttlSec?: number },
  ): Promise<number> {
    const row = this.values.get(key);
    const now = Date.parse(this.clock.now());
    const current =
      row && (row.expires === undefined || row.expires > now) ? row : undefined;
    if (
      current &&
      (!/^-?\d+$/.test(current.value) ||
        !Number.isSafeInteger(Number(current.value)))
    )
      throw new InvalidCounterError("Counter must be decimal");
    if (!Number.isSafeInteger(by))
      throw new InvalidCounterError("Increment must be a safe integer");
    const result = Number(current?.value ?? "0") + by;
    if (!Number.isSafeInteger(result))
      throw new InvalidCounterError("Value must be an integer");
    this.values.set(key, {
      value: String(result),
      ...(current?.expires !== undefined
        ? { expires: current.expires }
        : !current && options?.ttlSec !== undefined
          ? { expires: now + options.ttlSec * 1000 }
          : {}),
    });
    return result;
  }
  async get(key: string) {
    const row = this.values.get(key);
    if (!row) return null;
    if (
      row.expires !== undefined &&
      Date.parse(this.clock.now()) >= row.expires
    ) {
      this.values.delete(key);
      return null;
    }
    return row.value;
  }
  async put(key: string, value: string, options?: { ttlSec?: number }) {
    this.values.set(key, {
      value,
      ...(options?.ttlSec === undefined
        ? {}
        : { expires: Date.parse(this.clock.now()) + options.ttlSec * 1000 }),
    });
  }
  async putIf(
    key: string,
    expected: string | null,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<boolean> {
    const row = this.values.get(key);
    const live =
      row &&
      (row.expires === undefined || Date.parse(this.clock.now()) < row.expires);
    // No await between the read and the write, so nothing interleaves.
    if ((live ? row.value : null) !== expected) return false;
    this.values.set(key, {
      value,
      ...(options?.ttlSec === undefined
        ? {}
        : { expires: Date.parse(this.clock.now()) + options.ttlSec * 1000 }),
    });
    return true;
  }
  async delete(key: string) {
    this.values.delete(key);
  }
}
