import type {
  BatchHandler,
  BatchResult,
  Delivery,
  Logger,
  Message,
  Queue,
} from "@moriyoshi/errtraq-core";
import { validateQueueBody } from "@moriyoshi/errtraq-core/queue";
import { NATS_ENVELOPE_RESERVE_BYTES, type ResolvedConfig } from "./stack.js";
import type { FetchedMessage, NatsTransport, StreamSpec } from "./transport.js";

export const TOPIC_HEADER = "Errtraq-Topic";
export const DEAD_REASON_HEADER = "Errtraq-Dead-Reason";
export const ATTEMPTS_HEADER = "Errtraq-Attempts";

export interface Names {
  stream: string;
  consumer: string;
  dlqStream: string;
  /** Plain messages are stored here, and the consumer filters on it. */
  subject: string;
  /** Scheduled messages sit here until due; unique token per message. */
  scheduleSubject(token: string): string;
  dlqSubject: string;
}
/** Names derived from the prefix and the physical queue, the way the other queues derive theirs. */
export function namesFor(prefix: string, physical: string): Names {
  const base = `${prefix}_${physical}`;
  const subjects = `${prefix}.${physical}`;
  return {
    stream: base,
    consumer: `${base}_pull`,
    dlqStream: `${base}_dlq`,
    subject: `${subjects}.msg`,
    scheduleSubject: (token) => `${subjects}.sched.${token}`,
    dlqSubject: `${subjects}.dlq`,
  };
}

type TopicMap = Record<string, { physical: string }>;
export interface NatsQueueOptions {
  transport: NatsTransport;
  config: ResolvedConfig;
  /** Routed topic to physical queue; absent, every topic is carried by "shared". */
  topics?: TopicMap;
  /**
   * The physical queues this process pulls from (a role-split deployment); absent, every queue of
   * `topics`. Producing still routes every topic.
   */
  consumes?: readonly string[];
  logger?: Pick<Logger, "error" | "warn">;
  token?: () => string;
}
type Outcome =
  | { kind: "done"; results: BatchResult }
  | { kind: "failed" }
  | { kind: "abandoned" };
interface Entry {
  message: FetchedMessage;
  delivery: Delivery;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const errorBackoffMs = (attempt: number) =>
  Math.min(30_000, 250 * 2 ** Math.min(attempt - 1, 10));

export class NatsQueue implements Queue {
  readonly capabilities: Queue["capabilities"];
  private readonly transport: NatsTransport;
  private readonly config: ResolvedConfig;
  private readonly topics: TopicMap | undefined;
  private readonly consumes: readonly string[] | undefined;
  private readonly logger: Pick<Logger, "error" | "warn">;
  private readonly token: () => string;
  private ready: Promise<void> | undefined;
  constructor(options: NatsQueueOptions) {
    this.transport = options.transport;
    this.config = options.config;
    this.topics =
      options.topics && Object.keys(options.topics).length
        ? options.topics
        : undefined;
    this.consumes = options.consumes;
    this.logger = options.logger ?? {
      error: (message, fields) => console.error(message, fields),
      warn: (message, fields) => console.warn(message, fields),
    };
    this.token = options.token ?? (() => crypto.randomUUID());
    this.capabilities = {
      delivery: "pull",
      maxBytes: this.transport.maxPayload - NATS_ENVELOPE_RESERVE_BYTES,
      delay: true,
      dlq: this.config.dlq,
      grouping: "none",
      retentionSec: this.config.retentionSec,
    };
  }
  private physical(topic: string): string {
    if (!this.topics) return "shared";
    const route = Object.hasOwn(this.topics, topic)
      ? this.topics[topic]
      : undefined;
    if (!route) throw new Error(`Unknown queue topic: ${topic}`);
    return route.physical;
  }
  private physicals(): string[] {
    return this.topics
      ? [...new Set(Object.values(this.topics).map((t) => t.physical))]
      : ["shared"];
  }
  /** Create what is absent, once. Existing streams and consumers are left as the operator has them. */
  private ensure(): Promise<void> {
    if (!this.config.provision) return Promise.resolve();
    this.ready ??= (async () => {
      for (const physical of this.physicals()) {
        const names = namesFor(this.config.streamPrefix, physical);
        const base: Omit<StreamSpec, "name" | "subjects" | "maxAgeSec"> = {
          storage: this.config.storage,
          replicas: this.config.replicas,
          workQueue: true,
          schedules: true,
        };
        await this.transport.ensureStream({
          ...base,
          name: names.stream,
          subjects: [names.subject, names.scheduleSubject("*")],
          maxAgeSec: this.config.retentionSec,
        });
        if (this.config.dlq)
          await this.transport.ensureStream({
            ...base,
            name: names.dlqStream,
            subjects: [names.dlqSubject],
            maxAgeSec: this.config.dlqRetentionSec,
            workQueue: false,
            schedules: false,
          });
        await this.transport.ensureConsumer({
          stream: names.stream,
          name: names.consumer,
          filterSubject: names.subject,
          ackWaitSec: this.config.ackWaitSec,
          // One more than the dead-letter attempt: a worker that dies on the last attempt, or a
          // failed dead-letter move, is retried by one more delivery that goes straight to the DLQ.
          maxDeliver: this.config.maxDeliveryAttempts + 1,
        });
      }
    })().catch((error) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  producer: Queue["producer"] = {
    send: async (topic, messages, options) => {
      const physical = this.physical(topic);
      const delay = options?.delaySec ?? 0;
      if (!Number.isFinite(delay) || delay < 0)
        throw new RangeError("Invalid queue delay");
      const encoded = messages.map((message) => {
        validateQueueBody(message.body);
        if (
          message.groupKey !== undefined &&
          (typeof message.groupKey !== "string" || !message.groupKey)
        )
          throw new TypeError("Invalid group key");
        const json = JSON.stringify(message);
        const bytes = encoder.encode(json ?? "");
        if (json === undefined || bytes.byteLength > this.capabilities.maxBytes)
          throw new Error("Message exceeds queue maxBytes");
        return bytes;
      });
      await this.ensure();
      const names = namesFor(this.config.streamPrefix, physical);
      const headers = { [TOPIC_HEADER]: topic };
      const at = delay > 0 ? new Date(Date.now() + delay * 1000) : undefined;
      for (let i = 0; i < encoded.length; i += 32)
        await Promise.all(
          encoded
            .slice(i, i + 32)
            .map((data) =>
              at
                ? this.transport.publish(
                    names.scheduleSubject(this.token()),
                    data,
                    { headers, schedule: { at, target: names.subject } },
                  )
                : this.transport.publish(names.subject, data, { headers }),
            ),
        );
    },
  };

  pull: NonNullable<Queue["pull"]> = {
    run: async (handler, signal) => {
      if (signal.aborted) return;
      await this.ensure();
      await Promise.all(
        (this.consumes ?? this.physicals()).map((physical) =>
          this.loop(physical, handler, signal),
        ),
      );
    },
  };

  private async loop(
    physical: string,
    handler: BatchHandler,
    signal: AbortSignal,
  ): Promise<void> {
    const names = namesFor(this.config.streamPrefix, physical);
    while (!signal.aborted) {
      let fetched: FetchedMessage[];
      try {
        fetched = await this.transport.fetch(names.stream, names.consumer, {
          max: this.config.batchSize,
          expiresMs: 5000,
          signal,
        });
      } catch (error) {
        if (signal.aborted) return;
        this.logger.warn("NATS fetch failed; retrying", {
          physical,
          error: String(error),
        });
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, 1000);
          function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          }
          signal.addEventListener("abort", done, { once: true });
        });
        continue;
      }
      if (fetched.length) await this.process(names, fetched, handler, signal);
    }
  }

  private decode(names: Names, message: FetchedMessage): Entry | undefined {
    try {
      const parsed = JSON.parse(decoder.decode(message.data)) as Message;
      const topic = message.headers[TOPIC_HEADER.toLowerCase()];
      if (
        !topic ||
        typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.key !== "string"
      )
        return undefined;
      return {
        message,
        delivery: {
          id: `${names.stream}:${message.sequence}:${message.deliveryCount}`,
          topic,
          message: parsed,
          attempt: message.deliveryCount,
        },
      };
    } catch {
      return undefined;
    }
  }

  private async process(
    names: Names,
    fetched: FetchedMessage[],
    handler: BatchHandler,
    signal: AbortSignal,
  ): Promise<void> {
    const heartbeat = setInterval(
      () => {
        for (const message of fetched) message.working();
      },
      Math.max(1000, (this.config.ackWaitSec * 1000) / 3),
    );
    try {
      const entries: Entry[] = [];
      for (const message of fetched) {
        const entry = this.decode(names, message);
        if (!entry) await this.exhaust(names, message, "undecodable");
        else if (message.deliveryCount > this.config.maxDeliveryAttempts)
          await this.exhaust(names, message, "attempts exhausted");
        else entries.push(entry);
      }
      if (!entries.length) return;
      const outcome = await this.invoke(
        handler,
        entries.map((e) => e.delivery),
        signal,
      );
      if (outcome.kind === "abandoned") return;
      if (outcome.kind === "failed" && entries.length > 1) {
        // One poisoned message must not hold the others back: handle them one at a time. Handlers
        // are idempotent on the message key, so the repeat is safe.
        for (const entry of entries) {
          const single = await this.invoke(handler, [entry.delivery], signal);
          if (single.kind === "abandoned") return;
          await this.settle(names, [entry], single);
        }
        return;
      }
      await this.settle(names, entries, outcome);
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Run the handler; after an abort, wait only `shutdownGraceMs` for it. */
  private async invoke(
    handler: BatchHandler,
    deliveries: Delivery[],
    signal: AbortSignal,
  ): Promise<Outcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const abandoned = new Promise<Outcome>((resolve) => {
      onAbort = () => {
        timer = setTimeout(
          () => resolve({ kind: "abandoned" }),
          this.config.shutdownGraceMs,
        );
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([
        Promise.resolve()
          .then(() => handler(deliveries))
          .then(
            (results): Outcome => ({ kind: "done", results }),
            (error): Outcome => {
              this.logger.error("Queue handler failed", {
                error: String(error),
              });
              return { kind: "failed" };
            },
          ),
        abandoned,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private async settle(
    names: Names,
    entries: Entry[],
    outcome: Outcome,
  ): Promise<void> {
    const acks: Promise<unknown>[] = [];
    for (const { message, delivery } of entries) {
      const result =
        outcome.kind === "done"
          ? outcome.results.find((r) => r.deliveryId === delivery.id)
          : undefined;
      if (result?.action === "ack") {
        // A lost confirmation only means a redelivery, which handlers tolerate.
        acks.push(message.ack().catch(() => {}));
      } else if (delivery.attempt >= this.config.maxDeliveryAttempts) {
        acks.push(this.exhaust(names, message, "handler failed", delivery));
      } else if (result?.action === "retry") {
        message.nak(Math.round((result.delaySec ?? 0) * 1000));
      } else {
        message.nak(errorBackoffMs(delivery.attempt));
      }
    }
    await Promise.all(acks);
  }

  /** Move to the dead-letter stream, then acknowledge; without a DLQ the message is dropped loudly. */
  private async exhaust(
    names: Names,
    message: FetchedMessage,
    reason: string,
    delivery?: Delivery,
  ): Promise<void> {
    const fields = {
      stream: names.stream,
      sequence: message.sequence,
      attempts: message.deliveryCount,
      reason,
      ...(delivery ? { topic: delivery.topic, key: delivery.message.key } : {}),
    };
    if (!this.config.dlq) {
      this.logger.error(
        "Dropping queue message after maximum attempts",
        fields,
      );
      await message.ack().catch(() => {});
      return;
    }
    try {
      await this.transport.publish(names.dlqSubject, message.data, {
        headers: {
          ...message.headers,
          [DEAD_REASON_HEADER]: reason,
          [ATTEMPTS_HEADER]: String(message.deliveryCount),
        },
      });
    } catch (error) {
      // Left unacknowledged: the one extra delivery retries the move.
      this.logger.error("Dead-letter publish failed", {
        ...fields,
        error: String(error),
      });
      return;
    }
    this.logger.error("Dead-lettered queue message", fields);
    await message.ack().catch(() => {});
  }
}
