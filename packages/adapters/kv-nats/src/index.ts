import type { CreateContext } from "@moriyoshi/errtraq-core";
import { connectKvTransport } from "./jetstream.js";
import { NatsKV } from "./kv.js";
import {
  type Config,
  configSchema,
  NATS_KV_CREDENTIALS_BINDING,
} from "./stack.js";

export { assertServerVersion } from "./connect.js";
export { decodeKey, encodeKey } from "./keys.js";
export { NatsKV, type NatsKVOptions } from "./kv.js";
export { infra, manifest, natsKv } from "./stack.js";
export type { KvTransport } from "./transport.js";

/** Connect to the operator's NATS servers, provision the bucket if allowed, and return the KV. */
export async function create(
  context: CreateContext<Config, Record<string, unknown>>,
): Promise<NatsKV & { close(): Promise<void> }> {
  const config = configSchema.parse(context.config);
  const credential = context.bindings[NATS_KV_CREDENTIALS_BINDING];
  const secret =
    config.auth === "none"
      ? undefined
      : async () => {
          if (typeof credential !== "string" || !credential)
            throw new Error("Missing NATS credentials binding");
          if (config.secretDelivery === "value") return credential;
          if (!context.secretSource)
            throw new Error("NATS auth requires a secret source");
          return context.secretSource.read(credential);
        };
  const servers = config.servers.filter(
    (server): server is string => typeof server === "string",
  );
  if (servers.length !== config.servers.length)
    throw new Error("NATS servers must be resolved before create");
  const transport = await connectKvTransport({
    servers,
    auth: config.auth,
    ...(secret ? { secret } : {}),
    ...(config.tlsCaPath ? { tlsCaPath: config.tlsCaPath } : {}),
    bucket: config.bucket,
    storage: config.storage,
    replicas: config.replicas,
    provision: config.provision,
  });
  const kv = new NatsKV({
    transport,
    overallTimeoutMs: config.overallTimeoutMs,
  });
  return Object.assign(kv, { close: () => transport.close() });
}
