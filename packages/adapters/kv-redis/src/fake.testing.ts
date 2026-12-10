import { INCREMENT_SCRIPT, PUT_IF_SCRIPT } from "./kv.js";

interface Entry {
  value: string;
  /** Absolute expiry in fake milliseconds. */
  expiresAt?: number;
}
export interface FakeRedisRequest {
  url: string;
  authorization: string | null;
  command: (string | number)[];
}
/**
 * An offline model of the subset of Redis behind the Upstash REST API that the KV adapter uses
 * (`GET`, `SET [PX]`, `DEL`, and `EVAL` of `INCREMENT_SCRIPT`), served as a `fetch`. It is exact
 * where the adapter depends on it: a key expires by the fake clock, `SET` clears a TTL, `INCRBY`
 * accepts only canonical int64 text, and a script runs to completion before the next command. The
 * script is not interpreted: it is matched byte for byte against `INCREMENT_SCRIPT` and replaced by
 * the same steps in TypeScript, so the Lua itself is exercised only by the Valkey lane
 * (`pnpm test:redis`).
 */
export class FakeRedis {
  now = 0;
  readonly requests: FakeRedisRequest[] = [];
  readonly data = new Map<string, Entry>();
  /** Answer the next requests with this status instead of running them. */
  failWith: { status: number; body?: unknown }[] = [];
  constructor(readonly token = "test-token") {}
  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const command = JSON.parse(String(init?.body)) as (string | number)[];
    this.requests.push({
      url,
      authorization: headers.get("authorization"),
      command,
    });
    const failure = this.failWith.shift();
    if (failure)
      return Response.json(failure.body ?? { error: "failure" }, {
        status: failure.status,
      });
    if (headers.get("authorization") !== `Bearer ${this.token}`)
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    try {
      return Response.json({ result: this.run(command) });
    } catch (error) {
      return Response.json(
        { error: (error as Error).message },
        { status: 400 },
      );
    }
  };
  advance(ms: number): void {
    this.now += ms;
  }
  private live(key: string): Entry | undefined {
    const entry = this.data.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= this.now) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }
  private run(command: (string | number)[]): unknown {
    const [name, ...args] = command.map((part, index) =>
      index === 0 ? String(part).toUpperCase() : part,
    );
    const text = (index: number) => String(args[index]);
    switch (name) {
      case "GET":
        return this.live(text(0))?.value ?? null;
      case "SET": {
        const ms = args[2] === undefined ? undefined : Number(args[3]);
        if (
          args[2] !== undefined &&
          (String(args[2]) !== "PX" || !(Number(ms) >= 1))
        )
          throw new Error("ERR invalid expire time in 'set' command");
        this.data.set(text(0), {
          value: text(1),
          ...(ms === undefined ? {} : { expiresAt: this.now + ms }),
        });
        return "OK";
      }
      case "DEL":
        return this.data.delete(text(0)) ? 1 : 0;
      case "EVAL": {
        if (args[0] === PUT_IF_SCRIPT)
          return this.putIf(
            text(2),
            args[3] === "1",
            text(4),
            text(5),
            text(6),
          );
        if (args[0] !== INCREMENT_SCRIPT) throw new Error("ERR unknown script");
        return this.increment(text(2), Number(args[3]), text(4));
      }
      default:
        throw new Error(`ERR unknown command '${String(name)}'`);
    }
  }
  private putIf(
    key: string,
    hasExpected: boolean,
    expected: string,
    value: string,
    ttl: string,
  ): number {
    const current = this.live(key);
    if (hasExpected ? current?.value !== expected : current) return 0;
    if (ttl === "0") this.data.delete(key);
    else
      this.data.set(key, {
        value,
        ...(ttl === "" ? {} : { expiresAt: this.now + Number(ttl) }),
      });
    return 1;
  }
  private increment(key: string, by: number, ttl: string): number {
    const MAX = Number.MAX_SAFE_INTEGER;
    const current = this.live(key);
    let base = 0;
    if (current) {
      if (!/^-?\d+$/.test(current.value))
        throw new Error("ERRTRAQ_INVALID_COUNTER");
      base = Number(current.value);
      if (Math.abs(base) > MAX || Math.abs(base + by) > MAX)
        throw new Error("ERRTRAQ_INVALID_COUNTER");
      // INCRBY itself accepts only canonical int64 text (no leading zeros, no plus sign).
      if (!/^(0|-?[1-9]\d*)$/.test(current.value))
        throw new Error("ERR value is not an integer or out of range");
    }
    const next = base + by;
    const hadTtl = current?.expiresAt !== undefined;
    this.data.set(key, {
      value: String(next),
      ...(current?.expiresAt === undefined
        ? {}
        : { expiresAt: current.expiresAt }),
    });
    if (ttl !== "" && !hadTtl) {
      const entry = this.data.get(key);
      if (entry) {
        if (Number(ttl) <= 0) this.data.delete(key);
        else entry.expiresAt = this.now + Number(ttl);
      }
    }
    return next;
  }
}
