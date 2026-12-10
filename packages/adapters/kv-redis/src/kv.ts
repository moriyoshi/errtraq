import type { KV } from "@moriyoshi/errtraq-core";
import {
  InvalidCounterError,
  KVAccessDeniedError,
  KVError,
  KVInvalidKeyError,
  KVThrottledError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";

/** The server answered with an error reply (`-ERR ...`, or `{"error": ...}` over REST). */
export class RedisReplyError extends Error {
  override name = "RedisReplyError";
}
/** The command could not be delivered or answered. */
export class RedisTransportError extends Error {
  override name = "RedisTransportError";
  constructor(
    readonly kind: "access-denied" | "throttled" | "unavailable" | "other",
    message: string,
    readonly providerCode?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
/** One command, as the arguments of the wire command. Replies are plain strings, numbers or null. */
export interface RedisTransport {
  command(args: readonly (string | number)[]): Promise<unknown>;
}

const MAX_KEY_BYTES = 2048;
const MAX_SAFE = 9007199254740991;
const COUNTER_ERROR = "ERRTRAQ_INVALID_COUNTER";
/**
 * One atomic step, so a crash can never leave a counter without its TTL and a value that is not a
 * counter is never touched. KEYS[1] key; ARGV[1] by; ARGV[2] TTL in milliseconds or "".
 * `INCRBY` alone would accept any int64 (the contract wants a safe integer) and `MULTI` cannot
 * branch, so the guard needs a script. `PEXPIRE ... NX` (7.0) sets a TTL only when none exists, so
 * a live counter keeps its own. Redis' own `INCRBY` error covers text that is not an integer
 * (including leading zeros and spaces); the script adds the safe-integer bounds.
 */
export const INCREMENT_SCRIPT = `local by = tonumber(ARGV[1])
local cur = redis.call('GET', KEYS[1])
if cur then
  if not string.match(cur, '^-?%d+$') then return redis.error_reply('${COUNTER_ERROR}') end
  local base = tonumber(cur)
  if math.abs(base) > ${MAX_SAFE} or math.abs(base + by) > ${MAX_SAFE} then return redis.error_reply('${COUNTER_ERROR}') end
end
local n = redis.call('INCRBY', KEYS[1], ARGV[1])
if ARGV[2] ~= '' then redis.call('PEXPIRE', KEYS[1], ARGV[2], 'NX') end
return n`;

/**
 * Compare-and-swap in one atomic step. KEYS[1] key; ARGV[1] "1" when a value is expected and "0"
 * when the key must be absent; ARGV[2] the expected value; ARGV[3] the new value; ARGV[4] TTL in
 * milliseconds or "". Returns 1 when it wrote, 0 when the key did not match. A plain `SET` clears
 * any previous TTL, so the write replaces the value and the expiry together; a zero TTL is already
 * expired (`SET ... PX 0` is an error) and leaves the key absent. The script touches the one
 * key, so it is valid on a cluster, and it needs only the commands put and increment use.
 */
export const PUT_IF_SCRIPT = `local cur = redis.call('GET', KEYS[1])
if ARGV[1] == '1' then
  if cur ~= ARGV[2] then return 0 end
elseif cur then return 0 end
if ARGV[4] == '0' then redis.call('DEL', KEYS[1])
elseif ARGV[4] ~= '' then redis.call('SET', KEYS[1], ARGV[3], 'PX', ARGV[4])
else redis.call('SET', KEYS[1], ARGV[3]) end
return 1`;

export interface RedisKVOptions {
  transport: RedisTransport;
  keyPrefix?: string;
}
export class RedisKV implements KV {
  private readonly prefix: string;
  private readonly transport: RedisTransport;
  constructor(options: RedisKVOptions) {
    this.transport = options.transport;
    this.prefix = options.keyPrefix ?? "";
  }
  private key(key: string): string {
    if (typeof key !== "string" || !key)
      throw new KVInvalidKeyError("Invalid Redis KV key");
    const bytes = new TextEncoder().encode(key);
    if (bytes.length > MAX_KEY_BYTES || new TextDecoder().decode(bytes) !== key)
      throw new KVInvalidKeyError("Invalid Redis KV key");
    return this.prefix + key;
  }
  private ttlMs(ttlSec?: number): number | undefined {
    if (ttlSec === undefined) return undefined;
    if (!Number.isFinite(ttlSec) || ttlSec < 0)
      throw new RangeError("Invalid KV TTL");
    const ms = Math.ceil(ttlSec * 1000);
    if (!Number.isSafeInteger(ms)) throw new RangeError("Invalid KV TTL");
    return ms;
  }
  private async send(args: readonly (string | number)[]): Promise<unknown> {
    try {
      return await this.transport.command(args);
    } catch (error) {
      throw mapError(error);
    }
  }
  async get(key: string): Promise<string | null> {
    const reply = await this.send(["GET", this.key(key)]);
    if (reply === null || reply === undefined) return null;
    if (typeof reply !== "string")
      throw new KVError("Unexpected Redis GET reply");
    return reply;
  }
  async put(
    key: string,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<void> {
    const k = this.key(key);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    const ms = this.ttlMs(options?.ttlSec);
    // A zero TTL means already expired, which `SET ... PX 0` rejects; absent is the same state.
    if (ms === 0) await this.send(["DEL", k]);
    // Plain SET clears any TTL the key had, so an overwrite with no TTL is permanent.
    else
      await this.send(
        ms === undefined ? ["SET", k, value] : ["SET", k, value, "PX", ms],
      );
  }
  async putIf(
    key: string,
    expected: string | null,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<boolean> {
    const k = this.key(key);
    if (typeof value !== "string")
      throw new TypeError("KV value must be a string");
    if (expected !== null && typeof expected !== "string")
      throw new TypeError("KV expected value must be a string or null");
    const ms = this.ttlMs(options?.ttlSec);
    const reply = await this.send([
      "EVAL",
      PUT_IF_SCRIPT,
      1,
      k,
      expected === null ? "0" : "1",
      expected ?? "",
      value,
      ms === undefined ? "" : String(ms),
    ]);
    const wrote = typeof reply === "string" ? Number(reply) : reply;
    if (wrote !== 0 && wrote !== 1)
      throw new KVError("Unexpected Redis putIf reply");
    return wrote === 1;
  }
  async delete(key: string): Promise<void> {
    await this.send(["DEL", this.key(key)]);
  }
  async increment(
    key: string,
    by: number,
    options?: { ttlSec?: number },
  ): Promise<number> {
    const k = this.key(key);
    if (!Number.isSafeInteger(by))
      throw new InvalidCounterError("Increment must be a safe integer");
    const ms = this.ttlMs(options?.ttlSec);
    const reply = await this.send([
      "EVAL",
      INCREMENT_SCRIPT,
      1,
      k,
      String(by),
      ms === undefined ? "" : String(ms),
    ]);
    const value = typeof reply === "string" ? Number(reply) : reply;
    if (typeof value !== "number" || !Number.isSafeInteger(value))
      throw new InvalidCounterError("Counter must be a safe integer");
    return value;
  }
}

/** Map a transport failure to the KV port's errors; a provider response never carries secrets. */
export function mapError(error: unknown): Error {
  if (error instanceof RedisReplyError) {
    const text = error.message;
    if (
      text.includes(COUNTER_ERROR) ||
      /not an integer|out of range/i.test(text)
    )
      return withCause(
        new InvalidCounterError("Counter must be a safe integer"),
        error,
      );
    const code = /^[A-Z]+/.exec(text)?.[0];
    if (code && ["WRONGPASS", "NOAUTH", "NOPERM"].includes(code))
      return withCause(
        new KVAccessDeniedError("Redis access denied", code),
        error,
      );
    if (
      code === "LOADING" ||
      code === "READONLY" ||
      code === "MASTERDOWN" ||
      code === "TRYAGAIN"
    )
      return withCause(
        new KVUnavailableError("Redis unavailable", code),
        error,
      );
    if (/max (number of )?(clients|requests)|rate limit|quota/i.test(text))
      return withCause(new KVThrottledError("Redis throttled", code), error);
    return withCause(new KVError("Redis command failed", code), error);
  }
  if (error instanceof RedisTransportError) {
    // A request that may have reached the server is ambiguous for a write.
    const args = [error.message, error.providerCode, true] as const;
    const mapped =
      error.kind === "access-denied"
        ? new KVAccessDeniedError(error.message, error.providerCode)
        : error.kind === "throttled"
          ? new KVThrottledError(...args)
          : error.kind === "unavailable"
            ? new KVUnavailableError(...args)
            : new KVError(...args);
    return withCause(mapped, error);
  }
  return error instanceof Error ? error : new KVError(String(error));
}
function withCause<T extends Error>(mapped: T, cause: unknown): T {
  Object.defineProperty(mapped, "cause", { value: cause });
  return mapped;
}
