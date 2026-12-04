import { namesFor, partitionOf, TOPIC_HEADER } from "./queue.js";
import type { FetchedMessage, NatsTransport } from "./transport.js";

/**
 * Operator replay of one physical queue's dead-letter stream (`<prefix>_<physical>_dlq`): each
 * message is published back to the queue's own subject and only then acknowledged on a durable
 * pull consumer of the dead-letter stream. The stream keeps its messages until
 * `dlqRetentionSec` (limits retention, for forensics); the consumer's position is what says a
 * message was replayed, so a second consumer name would replay everything again.
 */
export interface NatsDeadLetterReplayOptions {
  transport: NatsTransport;
  streamPrefix: string;
  physical: string;
  /** The queue is serialized per group (`record`): a message returns to its group's partition. */
  grouped: boolean;
  groupPartitions: number;
}
/** What the `errtraq queue replay-dlq` command drives (the shape of its `DeadLetterSource`). */
export interface NatsDeadLetterReplay {
  readonly description: string;
  readonly batchSize: number;
  peek(limit: number): Promise<{
    count: number;
    exact: boolean;
    atLeast?: boolean;
    note?: string;
  }>;
  lease(max: number): Promise<FetchedMessage[]>;
  resend(
    batch: FetchedMessage[],
  ): Promise<{ sent: FetchedMessage[]; failed: FetchedMessage[] }>;
  remove(batch: FetchedMessage[]): Promise<number>;
  release(batch: FetchedMessage[]): Promise<void>;
}

/** The durable consumer that tracks which dead letters were replayed. */
export const replayConsumerName = (streamPrefix: string, physical: string) =>
  `${streamPrefix}_${physical}_dlq_replay`;

const decoder = new TextDecoder("utf-8", { fatal: true });
const BATCH = 32;

export function createNatsDeadLetterReplay(
  options: NatsDeadLetterReplayOptions,
): NatsDeadLetterReplay {
  const names = namesFor(options.streamPrefix, options.physical);
  const consumer = replayConsumerName(options.streamPrefix, options.physical);
  const { transport } = options;
  const ensure = async () => {
    if (!(await transport.describeStream(names.dlqStream)))
      throw new Error(
        `NATS stream ${names.dlqStream} does not exist: the queue has no dead-letter stream`,
      );
    await transport.ensureConsumer({
      stream: names.dlqStream,
      name: consumer,
      filterSubject: names.dlqSubject,
      ackWaitSec: 120,
      maxDeliver: 1000,
    });
  };
  const fetchSome = (max: number) =>
    transport.fetch(names.dlqStream, consumer, {
      max,
      expiresMs: 2000,
      signal: new AbortController().signal,
    });
  /** The subject the producer would have used for this message. */
  const subjectOf = (message: FetchedMessage): string | undefined => {
    if (!options.grouped) return names.subject;
    try {
      const decoded: unknown = JSON.parse(decoder.decode(message.data));
      const groupKey =
        decoded && typeof decoded === "object"
          ? (decoded as { groupKey?: unknown }).groupKey
          : undefined;
      return typeof groupKey === "string" && groupKey
        ? names.partitionSubject(partitionOf(groupKey, options.groupPartitions))
        : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    description: `NATS JetStream: ${names.dlqStream} -> ${names.stream}`,
    batchSize: BATCH,
    async peek(limit) {
      const stream = await transport.describeStream(names.dlqStream);
      if (!stream)
        throw new Error(
          `NATS stream ${names.dlqStream} does not exist: the queue has no dead-letter stream`,
        );
      if (!(await transport.describeConsumer(names.dlqStream, consumer)))
        // Dry runs change nothing, and creating the consumer would: report the stream as it stands.
        return {
          count: stream.messages,
          exact: false,
          note: `No replay has run yet, so the count is every message the dead-letter stream retains (up to its retention), including ones an operator already inspected. The ${consumer} consumer is created by the first --execute.`,
        };
      const leased: FetchedMessage[] = [];
      try {
        let empty = 0;
        while (leased.length < limit && empty < 2) {
          const page = await fetchSome(Math.min(BATCH, limit - leased.length));
          if (page.length) {
            leased.push(...page);
            empty = 0;
          } else empty++;
        }
      } finally {
        for (const message of leased) message.nak();
      }
      return {
        count: leased.length,
        exact: leased.length < limit,
        atLeast: leased.length >= limit,
      };
    },
    async lease(max) {
      await ensure();
      return fetchSome(Math.min(max, BATCH));
    },
    async resend(batch) {
      const sent: FetchedMessage[] = [];
      const failed: FetchedMessage[] = [];
      // One at a time, in stream order: a group's messages keep the order they were dead-lettered in.
      for (const [index, message] of batch.entries()) {
        const subject = subjectOf(message);
        // An unroutable message (not JSON, or no group) stays in the dead-letter stream.
        if (!subject) {
          failed.push(message);
          continue;
        }
        const topic = message.headers[TOPIC_HEADER.toLowerCase()];
        try {
          await transport.publish(subject, message.data, {
            headers: topic ? { [TOPIC_HEADER]: topic } : {},
          });
        } catch {
          // Stop at the first refusal so a group never gets a later message ahead of an earlier one.
          return { sent, failed: [...failed, ...batch.slice(index)] };
        }
        sent.push(message);
      }
      return { sent, failed };
    },
    async remove(batch) {
      let failed = 0;
      for (const message of batch)
        await message.ack().catch(() => {
          failed++;
        });
      return failed;
    },
    async release(batch) {
      for (const message of batch) message.nak();
    },
  };
}
