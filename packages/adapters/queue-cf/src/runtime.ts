import type {
  BatchHandler,
  CreateContext,
  Delivery,
  Logger,
  Message,
  Queue,
} from "@moriyoshi/errtraq-core";
import { validateQueueBody } from "@moriyoshi/errtraq-core/queue";
import {
  CF_MAX_DELAY_SEC,
  CF_METADATA_BYTES,
  CF_QUEUE_MAIN_RETENTION_SEC,
  CF_QUEUE_MAX_BYTES,
  CF_SEND_BATCH_BYTES,
  CF_SEND_BATCH_MESSAGES,
} from "./constants.js";
import type { Config } from "./stack.js";

type Route = { physical: string; producerBinding?: string };
type ConsumerRoute = {
  physical: string;
  topics: readonly string[];
  eventSource: unknown;
};
type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

/** The subset of the Workers `Queue` producer binding this adapter uses. */
export interface CfQueueBinding {
  send(
    body: unknown,
    options?: { contentType?: "text" | "json"; delaySeconds?: number },
  ): Promise<void>;
  sendBatch(
    messages: Iterable<{
      body: unknown;
      contentType?: "text" | "json";
      delaySeconds?: number;
    }>,
    options?: { delaySeconds?: number },
  ): Promise<void>;
}
/** The subset of a Workers queue `Message`; ack and retry act on the original message. */
export interface CfMessage {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}
/** The subset of a Workers `MessageBatch` handed to `queue(batch, env, ctx)`. */
export interface CfMessageBatch {
  readonly queue: string;
  readonly messages: readonly CfMessage[];
}

/** Thrown when a later chunk of a multi-chunk send fails after earlier ones were accepted. */
export class QueueSendError extends Error {
  override name = "QueueSendError";
  constructor(
    message: string,
    /** Messages accepted before the failure; resending is safe because handlers are idempotent. */
    readonly accepted: number,
    readonly total: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export interface CfQueueOptions {
  /** Retention of queues the stack did not create with the module's default (345600). */
  retentionSec?: number;
  /**
   * Retention of the dead-letter queues: the stack's `dlqRetentionSec`. A dead-letter queue is an
   * ordinary queue, so without it the module leaves the same service default as the main queues.
   */
  deadLetterRetentionSec?: number;
  bindings: Record<string, unknown>;
  topics: Record<string, Route>;
  consumers: readonly ConsumerRoute[];
  logger?: Pick<Logger, "warn" | "error">;
}
export class CfQueue implements Queue<CfMessageBatch, void> {
  readonly capabilities: Queue["capabilities"];
  private readonly logger: Pick<Logger, "warn" | "error">;
  constructor(private readonly options: CfQueueOptions) {
    this.capabilities = {
      retentionSec: options.retentionSec ?? CF_QUEUE_MAIN_RETENTION_SEC,
      deadLetterRetentionSec:
        options.deadLetterRetentionSec ?? CF_QUEUE_MAIN_RETENTION_SEC,
      delivery: "push",
      maxBytes: CF_QUEUE_MAX_BYTES,
      delay: true,
      dlq: true,
      grouping: "none",
    };
    this.logger = options.logger ?? {
      warn: (message, fields) => console.warn(message, fields ?? {}),
      error: (message, fields) => console.error(message, fields ?? {}),
    };
  }

  producer: Queue["producer"] = {
    send: async (topic, messages, options) => {
      const route = Object.hasOwn(this.options.topics, topic)
        ? this.options.topics[topic]
        : undefined;
      if (!route?.producerBinding)
        throw new Error(`Unknown or unavailable queue topic: ${topic}`);
      const binding = this.options.bindings[route.producerBinding] as
        | CfQueueBinding
        | undefined;
      if (typeof binding?.sendBatch !== "function")
        throw new Error(`Missing queue binding ${route.producerBinding}`);
      const delay = options?.delaySec ?? 0;
      if (
        typeof delay !== "number" ||
        !Number.isInteger(delay) ||
        delay < 0 ||
        delay > CF_MAX_DELAY_SEC
      )
        throw new RangeError(
          `Cloudflare Queues delay must be an integer from 0 to ${CF_MAX_DELAY_SEC} seconds`,
        );
      // Validate and encode the whole batch before anything is sent. Text bodies make the encoded
      // size exact: the UTF-8 length of the string plus Cloudflare's per-message metadata.
      const encoder = new TextEncoder();
      const entries = messages.map((message: Message) => {
        if (typeof message.key !== "string")
          throw new Error("Message key must be a string");
        validateQueueBody(message.body);
        const body = JSON.stringify({ topic, message });
        const bytes = encoder.encode(body).byteLength;
        if (bytes > CF_QUEUE_MAX_BYTES)
          throw new Error("Message exceeds queue maxBytes");
        return { body, bytes: bytes + CF_METADATA_BYTES };
      });
      const chunks: (typeof entries)[] = [];
      let current: typeof entries = [];
      let size = 0;
      for (const entry of entries) {
        if (
          current.length === CF_SEND_BATCH_MESSAGES ||
          size + entry.bytes > CF_SEND_BATCH_BYTES
        ) {
          chunks.push(current);
          current = [];
          size = 0;
        }
        current.push(entry);
        size += entry.bytes;
      }
      if (current.length) chunks.push(current);
      let accepted = 0;
      for (const chunk of chunks) {
        try {
          await binding.sendBatch(
            chunk.map(({ body }) => ({ body, contentType: "text" as const })),
            delay === 0 ? undefined : { delaySeconds: delay },
          );
        } catch (cause) {
          if (chunks.length === 1) throw cause;
          throw new QueueSendError(
            `Cloudflare Queues send failed after ${accepted} of ${entries.length} messages were accepted`,
            accepted,
            entries.length,
            { cause },
          );
        }
        accepted += chunk.length;
      }
    },
  };

  /** Decode one message, or return the reason it cannot be a delivery (a poison message). */
  private decode(
    message: CfMessage,
    topics: ReadonlySet<string> | undefined,
  ): Delivery | string {
    if (typeof message.id !== "string" || !message.id) return "invalid id";
    if (
      !Number.isSafeInteger(message.attempts) ||
      (message.attempts as number) < 1
    )
      return "invalid attempt count";
    let body = message.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        return "invalid JSON";
      }
    }
    const envelope = object(body);
    const inner = object(envelope?.message);
    const topic = envelope?.topic;
    if (
      typeof topic !== "string" ||
      (topics && !topics.has(topic)) ||
      !inner ||
      typeof inner.key !== "string" ||
      !Object.hasOwn(inner, "body")
    )
      return "invalid envelope";
    return {
      id: message.id,
      topic,
      message: {
        key: inner.key,
        body: inner.body,
        ...(typeof inner.groupKey === "string"
          ? { groupKey: inner.groupKey }
          : {}),
      },
      attempt: message.attempts,
    };
  }

  push = {
    /**
     * Handle one `queue()` invocation. Every message is acknowledged or retried through its own
     * `ack()` / `retry()` on the original batch; nothing is reconstructed. A message with no
     * unambiguous `ack` result, a thrown handler and any malformed message are retried, so a
     * failure never acknowledges. Retry exhaustion and the dead-letter queue are the consumer's
     * configuration (max_retries, dead_letter_queue), not decided here.
     */
    handle: async (
      batch: CfMessageBatch,
      handler: BatchHandler,
    ): Promise<void> => {
      const messages = Array.isArray(batch?.messages) ? batch.messages : null;
      if (!messages) throw new Error("Invalid Cloudflare queue batch");
      const retry = (message: CfMessage, delaySeconds?: number) => {
        try {
          if (delaySeconds === undefined) message.retry();
          else message.retry({ delaySeconds });
        } catch (error) {
          this.logger.error("Cloudflare queue retry failed", {
            messageId: message.id,
            reason: error instanceof Error ? error.name : "error",
          });
        }
      };
      const consumers = this.options.consumers;
      let topics: ReadonlySet<string> | undefined;
      if (consumers.length) {
        const route = consumers.find(
          (item) => item.eventSource === batch.queue,
        );
        if (!route) {
          this.logger.error("Unknown Cloudflare queue", { queue: batch.queue });
          for (const message of messages) retry(message);
          return;
        }
        topics = new Set(route.topics);
      }
      const deliveries: Delivery[] = [];
      const byId = new Map<string, CfMessage>();
      for (const message of messages) {
        const decoded = this.decode(message, topics);
        if (typeof decoded === "string" || byId.has(decoded.id)) {
          this.logger.warn("Invalid Cloudflare queue message", {
            messageId: message.id,
            reason: typeof decoded === "string" ? decoded : "duplicate id",
          });
          retry(message);
          continue;
        }
        byId.set(decoded.id, message);
        deliveries.push(decoded);
      }
      if (!deliveries.length) return;
      let results: Awaited<ReturnType<BatchHandler>>;
      try {
        results = await handler(deliveries);
      } catch {
        for (const message of byId.values()) retry(message);
        return;
      }
      for (const delivery of deliveries) {
        const message = byId.get(delivery.id);
        if (!message) continue;
        const matching = Array.isArray(results)
          ? results.filter((result) => result?.deliveryId === delivery.id)
          : [];
        const result = matching.length === 1 ? matching[0] : undefined;
        if (result?.action === "ack") {
          try {
            message.ack();
          } catch (error) {
            this.logger.error("Cloudflare queue ack failed", {
              messageId: delivery.id,
              reason: error instanceof Error ? error.name : "error",
            });
          }
          continue;
        }
        let delay: number | undefined;
        if (result?.action === "retry" && result.delaySec !== undefined) {
          const wanted = result.delaySec;
          if (typeof wanted !== "number" || !Number.isFinite(wanted))
            this.logger.warn("Invalid Cloudflare retry delay", {
              messageId: delivery.id,
              reason: "non-finite delay dropped",
            });
          else {
            delay = Math.min(CF_MAX_DELAY_SEC, Math.max(0, Math.floor(wanted)));
            if (delay !== wanted)
              this.logger.warn("Invalid Cloudflare retry delay", {
                messageId: delivery.id,
                reason: "delay clamped",
                delaySec: delay,
              });
          }
        }
        retry(message, delay);
      }
    },
  };
}
export function create({
  config,
  bindings,
  topics = {},
  queueConsumers = [],
  logger,
}: CreateContext<Config, Record<string, unknown>>): CfQueue {
  return new CfQueue({
    ...(config.dlqRetentionSec === undefined
      ? {}
      : { deadLetterRetentionSec: config.dlqRetentionSec }),
    bindings,
    topics,
    consumers: queueConsumers,
    logger,
  });
}
