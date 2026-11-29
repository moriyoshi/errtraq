import type { CreateContext } from "@moriyoshi/errtraq-core";
import { createClient, ErrorReply } from "redis";
import {
  RedisKV,
  RedisReplyError,
  type RedisTransport,
  RedisTransportError,
} from "./kv.js";
import { secretReader } from "./runtime.js";
import { configSchema, type RedisKvConfig } from "./stack.js";

export interface TcpClientLike {
  connect(): Promise<unknown>;
  sendCommand(args: string[]): Promise<unknown>;
  on(event: "error", listener: (error: Error) => void): unknown;
  close(): Promise<unknown>;
  destroy(): unknown;
}
export interface TcpTransportOptions {
  /** The `redis://` or `rediss://` URL, resolved on first use. */
  url: () => Promise<string>;
  /** Replaces node-redis in tests. */
  connect?: (url: string) => TcpClientLike;
}
/** One node-redis connection, opened on the first command and rebuilt after a failed connect. */
export class TcpTransport implements RedisTransport {
  private client: Promise<TcpClientLike> | undefined;
  constructor(private readonly options: TcpTransportOptions) {}
  private open(): Promise<TcpClientLike> {
    this.client ??= (async () => {
      const url = await this.options.url();
      const client = this.options.connect
        ? this.options.connect(url)
        : (createClient({
            url,
            // Fail the command instead of retrying forever; the next command reconnects.
            socket: {
              connectTimeout: 5000,
              reconnectStrategy: (retries: number) =>
                retries >= 2 ? new Error("Redis reconnect gave up") : 100,
            },
          }) as unknown as TcpClientLike);
      // node-redis reconnects by itself; an unhandled `error` event would crash the process.
      client.on("error", () => {});
      try {
        await client.connect();
      } catch (error) {
        client.destroy();
        throw error;
      }
      return client;
    })().catch((error) => {
      this.client = undefined;
      throw error;
    });
    return this.client;
  }
  async command(args: readonly (string | number)[]): Promise<unknown> {
    const pending = this.open();
    try {
      const client = await pending;
      return await client.sendCommand(args.map(String));
    } catch (error) {
      if (error instanceof ErrorReply) throw new RedisReplyError(error.message);
      if (
        error instanceof RedisReplyError ||
        error instanceof RedisTransportError
      )
        throw error;
      // A broken connection is dropped, so the next command opens a fresh one.
      void this.discard(pending);
      throw new RedisTransportError(
        "unavailable",
        "Redis connection failed",
        undefined,
        { cause: error },
      );
    }
  }
  private async discard(pending: Promise<TcpClientLike>): Promise<void> {
    if (this.client !== pending) return;
    this.client = undefined;
    (await pending.catch(() => undefined))?.destroy();
  }
  /** Close the connection; tests and a Node process that wants to exit call this. */
  async close(): Promise<void> {
    const pending = this.client;
    this.client = undefined;
    if (pending) await (await pending.catch(() => undefined))?.close();
  }
}

/** Build the TCP-transport KV (Node only). */
export function create(
  context: CreateContext<RedisKvConfig, Record<string, unknown>>,
): RedisKV & { close(): Promise<void> } {
  const config = configSchema.parse(context.config);
  if (config.transport !== "tcp")
    throw new Error(
      "The rest transport is created by @moriyoshi/errtraq-kv-redis/runtime",
    );
  const transport = new TcpTransport({
    url: secretReader(config, context.bindings, context.secretSource),
  });
  const kv = new RedisKV({
    transport,
    ...(config.keyPrefix === undefined ? {} : { keyPrefix: config.keyPrefix }),
  });
  return Object.assign(kv, { close: () => transport.close() });
}
export { RedisKV } from "./kv.js";
