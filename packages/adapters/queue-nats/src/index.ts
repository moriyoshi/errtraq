import type { CreateContext } from "@moriyoshi/errtraq-core";
import { connectJetStream } from "./jetstream.js";
import { NatsQueue } from "./queue.js";
import { type Config, configSchema } from "./stack.js";

export { connectJetStream } from "./jetstream.js";
export { NatsQueue } from "./queue.js";
export {
  createNatsDeadLetterReplay,
  type NatsDeadLetterReplay,
  type NatsDeadLetterReplayOptions,
  replayConsumerName,
} from "./replay.js";
export { infra, manifest, natsQueue } from "./stack.js";
export type { NatsTransport } from "./transport.js";

/** Connect to the operator's NATS servers and return the queue. */
export async function create(
  context: CreateContext<Config, Record<string, unknown>>,
): Promise<NatsQueue & { close(): Promise<void> }> {
  const config = configSchema.parse(context.config);
  const credentialName = Object.keys(context.bindings).find((name) =>
    /^ERRTRAQ_QUEUE_.+_NATS_CREDENTIALS$/.test(name),
  );
  const credential = credentialName
    ? context.bindings[credentialName]
    : undefined;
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
  const transport = await connectJetStream({
    servers: config.servers,
    auth: config.auth,
    secret,
    tls: config.tls,
  });
  const queue = new NatsQueue({
    transport,
    config,
    topics: context.topics
      ? Object.fromEntries(
          Object.entries(context.topics).flatMap(([topic, route]) =>
            route ? [[topic, { physical: route.physical }]] : [],
          ),
        )
      : undefined,
    // A role-split deployment names the queues this process consumes; the others are only produced to.
    ...(context.queueConsumers
      ? { consumes: context.queueConsumers.map((item) => item.physical) }
      : {}),
    logger: context.logger,
  });
  return Object.assign(queue, { close: () => transport.close() });
}
