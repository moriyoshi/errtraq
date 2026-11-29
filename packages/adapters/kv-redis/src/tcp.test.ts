import { KVUnavailableError } from "@moriyoshi/errtraq-core/kv";
import { describe, expect, it } from "vitest";
import { RedisKV } from "./kv.js";
import { type TcpClientLike, TcpTransport } from "./tcp.js";

function client(script: (args: string[]) => unknown): TcpClientLike & {
  sent: string[][];
  closed: number;
  destroyed: number;
} {
  return {
    sent: [],
    closed: 0,
    destroyed: 0,
    async connect() {},
    on() {},
    async sendCommand(args) {
      this.sent.push(args);
      return script(args);
    },
    async close() {
      this.closed++;
    },
    destroy() {
      this.destroyed++;
    },
  };
}
describe("TCP transport", () => {
  it("connects once, on first use, stringifying arguments", async () => {
    const fake = client(() => "v");
    const urls: string[] = [];
    const transport = new TcpTransport({
      url: async () => "redis://secret@host",
      connect: (url) => {
        urls.push(url);
        return fake;
      },
    });
    const kv = new RedisKV({ transport, keyPrefix: "p:" });
    expect(urls).toEqual([]);
    expect(await kv.get("a")).toBe("v");
    await kv.put("b", "x", { ttlSec: 2 });
    expect(urls).toEqual(["redis://secret@host"]);
    expect(fake.sent).toEqual([
      ["GET", "p:a"],
      ["SET", "p:b", "x", "PX", "2000"],
    ]);
    await transport.close();
    expect(fake.closed).toBe(1);
  });
  it("drops a broken connection so the next command reconnects", async () => {
    const clients = [
      client(() => {
        throw new Error("socket closed");
      }),
      client(() => "ok"),
    ];
    const transport = new TcpTransport({
      url: async () => "redis://host",
      connect: () => clients.shift() as TcpClientLike,
    });
    const kv = new RedisKV({ transport });
    await expect(kv.get("a")).rejects.toBeInstanceOf(KVUnavailableError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await kv.get("a")).toBe("ok");
  });
});
