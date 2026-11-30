import { describe, expect, it } from "vitest";
import {
  awsIamCredentials,
  cachedToken,
  gcpIamCredentials,
  keyOf,
  type StreamingListener,
} from "./iam.js";
import { INCREMENT_SCRIPT, RedisKV, type RedisTransport } from "./kv.js";

describe("cachedToken", () => {
  it("re-signs once the reuse window has passed, not before", async () => {
    let clock = 0;
    let signed = 0;
    const token = cachedToken(async () => `t${++signed}`, {
      ttlMs: 600_000,
      now: () => clock,
    });
    expect(await token()).toBe("t1");
    clock = 599_999;
    expect(await Promise.all([token(), token()])).toEqual(["t1", "t1"]);
    clock = 600_000;
    expect(await token()).toBe("t2");
    expect(signed).toBe(2);
  });
  it("does not cache a failed signing", async () => {
    let calls = 0;
    const token = cachedToken(async () => {
      if (++calls === 1) throw new Error("no credentials");
      return "ok";
    });
    await expect(token()).rejects.toThrow("no credentials");
    expect(await token()).toBe("ok");
  });
  it("reuses a token for less than its 15 minute validity by default", async () => {
    let clock = 0;
    let signed = 0;
    const token = cachedToken(async () => `t${++signed}`, { now: () => clock });
    await token();
    clock = 15 * 60 * 1000 - 1;
    expect(await token()).toBe("t2");
  });
});

describe("awsIamCredentials", () => {
  it("is an async provider whose password is the token", async () => {
    let n = 0;
    const provider = awsIamCredentials({
      user: "app",
      token: async () => `tok${++n}`,
    });
    expect(provider.type).toBe("async-credentials-provider");
    expect(await provider.credentials()).toEqual({
      username: "app",
      password: "tok1",
    });
    expect((await provider.credentials()).password).toBe("tok2");
  });
});

describe("gcpIamCredentials", () => {
  function harness(accessToken: () => Promise<string>) {
    let tick: (() => void) | undefined;
    let cleared = 0;
    const provider = gcpIamCredentials({
      accessToken,
      refreshMs: 1000,
      setInterval: (callback, ms) => {
        expect(ms).toBe(1000);
        tick = callback;
        return "handle";
      },
      clearInterval: (handle) => {
        expect(handle).toBe("handle");
        cleared++;
      },
    });
    return {
      provider,
      tick: () => tick?.(),
      cleared: () => cleared,
    };
  }
  it("pushes a fresh token on every refresh and stops when disposed", async () => {
    let n = 0;
    const h = harness(async () => `a${++n}`);
    const pushed: unknown[] = [];
    const errors: Error[] = [];
    const listener: StreamingListener = {
      onNext: (credentials) => pushed.push(credentials),
      onError: (error) => errors.push(error),
    };
    const [initial, disposable] = await h.provider.subscribe(listener);
    expect(initial).toEqual({ username: "default", password: "a1" });
    h.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pushed).toEqual([{ username: "default", password: "a2" }]);
    disposable.dispose();
    h.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pushed).toHaveLength(1);
    expect(h.cleared()).toBe(1);
  });
  it("reports a failed refresh through onError", async () => {
    let n = 0;
    const h = harness(async () => {
      if (++n > 1) throw new Error("metadata down");
      return "a";
    });
    const errors: Error[] = [];
    await h.provider.subscribe({ onNext() {}, onError: (e) => errors.push(e) });
    h.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors.map((e) => e.message)).toEqual(["metadata down"]);
  });
});

describe("keyOf", () => {
  it("returns the one key of each command shape", () => {
    expect(keyOf(["GET", "k"])).toBe("k");
    expect(keyOf(["DEL", "k"])).toBe("k");
    expect(keyOf(["SET", "k", "v", "PX", "5"])).toBe("k");
    expect(keyOf(["EVAL", "script", "1", "k", "1", ""])).toBe("k");
  });
  it("refuses multi-key and unknown commands instead of mis-routing them", () => {
    expect(() => keyOf(["DEL", "a", "b"])).toThrow();
    expect(() => keyOf(["EVAL", "s", "2", "a", "b"])).toThrow(/one key/);
    expect(() => keyOf(["MGET", "a", "b"])).toThrow(/No key rule/);
    expect(() => keyOf(["GET"])).toThrow();
  });
  it("accepts every command the KV sends (a guard against future CROSSSLOT)", async () => {
    const sent: (string | number)[][] = [];
    const transport: RedisTransport = {
      async command(args) {
        sent.push([...args]);
        return args[0] === "EVAL" ? 1 : null;
      },
    };
    const kv = new RedisKV({ transport, keyPrefix: "p:" });
    await kv.get("a");
    await kv.put("a", "v");
    await kv.put("a", "v", { ttlSec: 3 });
    await kv.put("a", "v", { ttlSec: 0 });
    await kv.delete("a");
    await kv.increment("a", 1);
    await kv.increment("a", 1, { ttlSec: 5 });
    expect(new Set(sent.map((args) => args[0]))).toEqual(
      new Set(["GET", "SET", "DEL", "EVAL"]),
    );
    for (const args of sent) {
      expect(keyOf(args.map(String))).toBe("p:a");
      if (args[0] === "EVAL") {
        expect(args[1]).toBe(INCREMENT_SCRIPT);
        // One declared key, and the script touches only KEYS[1].
        expect(args[2]).toBe(1);
        expect(INCREMENT_SCRIPT).not.toMatch(/KEYS\[[02-9]\]/);
      }
    }
  });
});
