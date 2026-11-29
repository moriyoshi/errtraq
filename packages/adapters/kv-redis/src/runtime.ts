import type { CreateContext, SecretSource } from "@moriyoshi/errtraq-core";
import { RedisKV } from "./kv.js";
import { RestTransport } from "./rest.js";
import {
  configSchema,
  REDIS_SECRET_BINDING,
  type RedisKvConfig,
} from "./stack.js";

export {
  INCREMENT_SCRIPT,
  mapError,
  RedisKV,
  RedisReplyError,
  type RedisTransport,
  RedisTransportError,
} from "./kv.js";
export { RestTransport, type RestTransportOptions } from "./rest.js";

/**
 * The secret behind the binding, read on first use and kept. A failed read is not cached. The
 * binding holds the secret value itself (`secretDelivery: "value"`) or the identifier of it.
 */
export function secretReader(
  config: { secretDelivery: "identifier" | "value" },
  bindings: Record<string, unknown>,
  secretSource: SecretSource | undefined,
): () => Promise<string> {
  const bound = bindings[REDIS_SECRET_BINDING];
  if (typeof bound !== "string" || !bound)
    throw new Error(`Missing Redis binding ${REDIS_SECRET_BINDING}`);
  if (config.secretDelivery === "value") return async () => bound;
  if (!secretSource) throw new Error("Redis KV requires a secret source");
  let cached: Promise<string> | undefined;
  return () => {
    cached ??= secretSource.read(bound).catch((error) => {
      cached = undefined;
      throw error;
    });
    return cached;
  };
}

/** Build the REST-transport KV. A TCP selection runs from `@moriyoshi/errtraq-kv-redis/tcp`. */
export function create(
  context: CreateContext<RedisKvConfig, Record<string, unknown>>,
  options: { fetch?: typeof fetch } = {},
): RedisKV {
  const config = configSchema.parse(context.config);
  if (config.transport !== "rest")
    throw new Error(
      "The tcp transport is created by @moriyoshi/errtraq-kv-redis/tcp",
    );
  const transport = new RestTransport({
    endpoint: config.endpoint,
    token: secretReader(config, context.bindings, context.secretSource),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(config.requestTimeoutMs ? { timeoutMs: config.requestTimeoutMs } : {}),
  });
  return new RedisKV({
    transport,
    ...(config.keyPrefix === undefined ? {} : { keyPrefix: config.keyPrefix }),
  });
}
