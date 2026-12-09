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
/** Stream metadata key: the `groupPartitions` a grouped stream was created with. */
export const PARTITIONS_METADATA = "errtraq_group_partitions";

export interface Names {
  stream: string;
  consumer: string;
  dlqStream: string;
  /** Plain messages are stored here, and the consumer filters on it. */
  subject: string;
  /** Scheduled messages sit here until due; unique token per message. */
  scheduleSubject(token: string): string;
  dlqSubject: string;
  /** A grouped queue stores a message on one partition subject and has a consumer per partition. */
  partitionSubject(partition: number): string;
  partitionConsumer(partition: number): string;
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
    partitionSubject: (partition) => `${subjects}.msg.${partition}`,
    partitionConsumer: (partition) => `${base}_pull_${partition}`,
  };
}

/** FNV-1a over the UTF-8 bytes: stable across processes, versions and languages. */
export function partitionOf(groupKey: string, partitions: number): number {
  let hash = 0x811c9dc5;
  for (const byte of encoder.encode(groupKey)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % partitions;
}

/** Does the subject pattern (`*` one token, `>` the rest) cover the literal subject? */
function covers(pattern: string, subject: string): boolean {
  const p = pattern.split("."),
    s = subject.split(".");
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ">") return s.length > i;
    if (i >= s.length || (p[i] !== "*" && p[i] !== s[i])) return false;
  }
  return p.length === s.length;
}

type TopicMap = Record<
  string,
  { physical: string; grouping?: "per-key-serial" | "none" }
>;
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
/** What one physical queue is: its names, and whether it is serialized per group. */
interface Physical {
  names: Names;
  grouped: boolean;
  /** Dead-letter stream present: configured, and always for a grouped queue. */
  dlq: boolean;
}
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
  private readonly ready = new Map<string, Promise<void>>();
  private readonly groupedPhysicals: ReadonlySet<string>;
  /** Handler invocations running in this process (`idle`). */
  private running = 0;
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
    const grouping = new Map<string, boolean>();
    for (const route of Object.values(this.topics ?? {})) {
      const grouped = route.grouping === "per-key-serial";
      const old = grouping.get(route.physical);
      if (old !== undefined && old !== grouped)
        throw new Error("Conflicting physical queue grouping");
      grouping.set(route.physical, grouped);
    }
    this.groupedPhysicals = new Set(
      [...grouping].flatMap(([physical, grouped]) =>
        grouped ? [physical] : [],
      ),
    );
    this.capabilities = {
      delivery: "pull",
      maxBytes: this.transport.maxPayload - NATS_ENVELOPE_RESERVE_BYTES,
      delay: true,
      dlq: this.config.dlq,
      grouping: this.groupedPhysicals.size ? "per-key-serial" : "none",
      retentionSec: this.config.retentionSec,
      ...(this.config.dlq
        ? { deadLetterRetentionSec: this.config.dlqRetentionSec }
        : {}),
      ...(this.groupedPhysicals.size
        ? {
            physicalQueues: Object.fromEntries(
              this.physicals().map((physical) => {
                const grouped = this.groupedPhysicals.has(physical);
                return [
                  physical,
                  {
                    grouping: grouped
                      ? ("per-key-serial" as const)
                      : ("none" as const),
                    // A scheduled message would overtake the ones sent after it.
                    delay: !grouped,
                  },
                ];
              }),
            ),
          }
        : {}),
    };
  }
  private describe(physical: string): Physical {
    const grouped = this.groupedPhysicals.has(physical);
    return {
      names: namesFor(this.config.streamPrefix, physical),
      grouped,
      dlq: this.config.dlq || grouped,
    };
  }
  /** True when no message is stored or in flight on the queues this process consumes. */
  async idle(): Promise<boolean> {
    if (this.running > 0) return false;
    for (const physical of this.consumes ?? this.physicals())
      if (
        (await this.transport.streamMessages(
          this.describe(physical).names.stream,
        )) > 0
      )
        return false;
    return true;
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
  /** Create what is absent, once per physical queue. Existing streams and consumers are left as the operator has them. */
  private ensure(physical: string, consuming = false): Promise<void> {
    // An operator-provisioned grouped queue is checked, read-only, by the processes that consume
    // it (a producer may lack the permission to inspect consumers).
    const check =
      !this.config.provision && consuming && this.describe(physical).grouped;
    if (!this.config.provision && !check) return Promise.resolve();
    let ready = this.ready.get(physical);
    if (!ready) {
      ready = (check ? this.inspect(physical) : this.provision(physical)).catch(
        (error) => {
          this.ready.delete(physical);
          throw error;
        },
      );
      this.ready.set(physical, ready);
    }
    return ready;
  }

  /**
   * The partition count the stream was set up for against `groupPartitions`. Changing the count
   * re-maps group keys: a stored message sits on the old partition's subject, and a new producer
   * would send the next message of its group to another one, so order breaks silently. Refuse
   * unless the queue is empty and the adapter owns it, in which case it is re-recorded.
   */
  private async checkPartitions(
    { names }: Physical,
    owned: boolean,
  ): Promise<void> {
    const wanted = this.config.groupPartitions;
    const stream = await this.transport.describeStream(names.stream);
    if (!stream)
      throw new Error(
        `NATS stream ${names.stream} does not exist and provision is off: create it first`,
      );
    const recorded = stream.metadata[PARTITIONS_METADATA];
    const indexes = (await this.transport.listConsumers(names.stream)).flatMap(
      (name) => {
        const match = name.startsWith(`${names.consumer}_`)
          ? /^\d+$/.exec(name.slice(names.consumer.length + 1))
          : null;
        return match ? [Number(match[0])] : [];
      },
    );
    const extra = indexes.filter((index) => index >= wanted);
    if (
      (recorded === undefined || recorded === String(wanted)) &&
      extra.length === 0
    )
      return;
    const was =
      recorded ?? `${Math.max(...indexes) + 1} or more (from its consumers)`;
    const refusal = (why: string) =>
      new Error(
        `NATS stream ${names.stream} was set up for ${was} partitions but groupPartitions is ${wanted}: ${why} ` +
          "Changing the partition count re-maps group keys and would break per-key order for stored messages. " +
          "Drain first: stop the producers, let the record stage empty the queue, then change groupPartitions and restart.",
      );
    if (!owned)
      throw refusal(
        "the queue is operator-provisioned, so errtraq will not change it; recreate the partition consumers for the new count.",
      );
    if (stream.messages > 0)
      throw refusal(`${stream.messages} messages are still stored.`);
    for (const index of extra)
      await this.transport.deleteConsumer(
        names.stream,
        names.partitionConsumer(index),
      );
    await this.transport.setStreamMetadata(names.stream, {
      ...stream.metadata,
      [PARTITIONS_METADATA]: String(wanted),
    });
    this.logger.warn("Re-partitioned an empty grouped NATS queue", {
      stream: names.stream,
      from: recorded ?? null,
      to: wanted,
      removedConsumers: extra.length,
    });
  }

  /** Read-only: every partition has its consumer, filtered on its subject, one message in flight. */
  private async verifyPartitions({ names }: Physical): Promise<void> {
    const stream = await this.transport.describeStream(names.stream);
    if (!stream) throw new Error(`NATS stream ${names.stream} does not exist`);
    for (
      let partition = 0;
      partition < this.config.groupPartitions;
      partition++
    ) {
      const subject = names.partitionSubject(partition);
      const name = names.partitionConsumer(partition);
      const where = `NATS consumer ${names.stream}/${name}`;
      if (!stream.subjects.some((pattern) => covers(pattern, subject)))
        throw new Error(
          `NATS stream ${names.stream} does not store ${subject} (its subjects are ${stream.subjects.join(", ") || "none"}): grouped delivery needs ${names.subject}.*`,
        );
      const consumer = await this.transport.describeConsumer(
        names.stream,
        name,
      );
      if (!consumer)
        throw new Error(
          `${where} is missing: grouped delivery needs one consumer per partition (groupPartitions ${this.config.groupPartitions})`,
        );
      if (consumer.filterSubject !== subject)
        throw new Error(
          `${where} filters ${consumer.filterSubject ?? "no single subject"}, expected ${subject}`,
        );
      if (consumer.maxAckPending !== 1)
        throw new Error(
          `${where} has max_ack_pending ${consumer.maxAckPending}, expected 1: grouped delivery depends on it`,
        );
    }
  }

  /** The checks for a queue the operator provisioned: nothing is created or changed. */
  private async inspect(physical: string): Promise<void> {
    const description = this.describe(physical);
    await this.checkPartitions(description, false);
    await this.verifyPartitions(description);
  }
  private async provision(physical: string): Promise<void> {
    const description = this.describe(physical);
    const { names, grouped, dlq } = description;
    const base: Omit<StreamSpec, "name" | "subjects" | "maxAgeSec"> = {
      storage: this.config.storage,
      replicas: this.config.replicas,
      workQueue: true,
      schedules: !grouped,
    };
    await this.transport.ensureStream({
      ...base,
      name: names.stream,
      subjects: grouped
        ? [`${names.subject}.*`]
        : [names.subject, names.scheduleSubject("*")],
      maxAgeSec: this.config.retentionSec,
      ...(grouped
        ? {
            metadata: {
              [PARTITIONS_METADATA]: String(this.config.groupPartitions),
            },
          }
        : {}),
    });
    if (grouped) await this.checkPartitions(description, true);
    if (dlq)
      await this.transport.ensureStream({
        ...base,
        name: names.dlqStream,
        subjects: [names.dlqSubject],
        maxAgeSec: this.config.dlqRetentionSec,
        workQueue: false,
        schedules: false,
      });
    const consumer = {
      stream: names.stream,
      ackWaitSec: this.config.ackWaitSec,
      // One more than the dead-letter attempt: a worker that dies on the last attempt, or a
      // failed dead-letter move, is retried by one more delivery that goes straight to the DLQ.
      maxDeliver: this.config.maxDeliveryAttempts + 1,
    };
    if (grouped)
      // One consumer per partition, one message in flight on it: that is the serial delivery.
      for (
        let partition = 0;
        partition < this.config.groupPartitions;
        partition++
      )
        await this.transport.ensureConsumer({
          ...consumer,
          name: names.partitionConsumer(partition),
          filterSubject: names.partitionSubject(partition),
          maxAckPending: 1,
        });
    else
      await this.transport.ensureConsumer({
        ...consumer,
        name: names.consumer,
        filterSubject: names.subject,
      });
    if (grouped) await this.verifyPartitions(description);
  }

  producer: Queue["producer"] = {
    send: async (topic, messages, options) => {
      const physical = this.physical(topic);
      const { names, grouped } = this.describe(physical);
      const delay = options?.delaySec ?? 0;
      if (!Number.isFinite(delay) || delay < 0)
        throw new RangeError("Invalid queue delay");
      if (grouped && delay > 0)
        throw new RangeError("A grouped queue does not support delay");
      const encoded = messages.map((message) => {
        validateQueueBody(message.body);
        if (
          message.groupKey !== undefined &&
          (typeof message.groupKey !== "string" || !message.groupKey)
        )
          throw new TypeError("Invalid group key");
        if (grouped && !message.groupKey)
          throw new TypeError("Grouped topic requires a group key");
        const json = JSON.stringify(message);
        const bytes = encoder.encode(json ?? "");
        if (json === undefined || bytes.byteLength > this.capabilities.maxBytes)
          throw new Error("Message exceeds queue maxBytes");
        return {
          bytes,
          subject: grouped
            ? names.partitionSubject(
                partitionOf(
                  message.groupKey as string,
                  this.config.groupPartitions,
                ),
              )
            : names.subject,
        };
      });
      await this.ensure(physical);
      const headers = { [TOPIC_HEADER]: topic };
      if (grouped) {
        // Acceptance order within a group is the send order: one publish at a time per partition
        // (the groups' partitions are independent, so those run side by side).
        const byPartition = new Map<string, Uint8Array[]>();
        for (const { bytes, subject } of encoded)
          byPartition.set(subject, [
            ...(byPartition.get(subject) ?? []),
            bytes,
          ]);
        await Promise.all(
          [...byPartition].map(async ([subject, items]) => {
            for (const data of items)
              await this.transport.publish(subject, data, { headers });
          }),
        );
        return;
      }
      const at = delay > 0 ? new Date(Date.now() + delay * 1000) : undefined;
      for (let i = 0; i < encoded.length; i += 32)
        await Promise.all(
          encoded
            .slice(i, i + 32)
            .map(({ bytes: data }) =>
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
      const physicals = this.consumes ?? this.physicals();
      await Promise.all(
        physicals.map((physical) => this.ensure(physical, true)),
      );
      await Promise.all(
        physicals.flatMap((physical) => {
          const description = this.describe(physical);
          return description.grouped
            ? Array.from({ length: this.config.groupPartitions }, (_, p) =>
                this.loop(
                  description,
                  physical,
                  description.names.partitionConsumer(p),
                  1,
                  handler,
                  signal,
                ),
              )
            : [
                this.loop(
                  description,
                  physical,
                  description.names.consumer,
                  this.config.batchSize,
                  handler,
                  signal,
                ),
              ];
        }),
      );
    },
  };

  private async loop(
    description: Physical,
    physical: string,
    consumer: string,
    batch: number,
    handler: BatchHandler,
    signal: AbortSignal,
  ): Promise<void> {
    const { names } = description;
    while (!signal.aborted) {
      let fetched: FetchedMessage[];
      try {
        fetched = await this.transport.fetch(names.stream, consumer, {
          max: batch,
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
      if (fetched.length)
        await this.process(description, fetched, handler, signal);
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
    description: Physical,
    fetched: FetchedMessage[],
    handler: BatchHandler,
    signal: AbortSignal,
  ): Promise<void> {
    const { names } = description;
    this.running++;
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
        if (!entry) await this.exhaust(description, message, "undecodable");
        else if (message.deliveryCount > this.config.maxDeliveryAttempts)
          await this.exhaust(description, message, "attempts exhausted");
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
          await this.settle(description, [entry], single);
        }
        return;
      }
      await this.settle(description, entries, outcome);
    } finally {
      clearInterval(heartbeat);
      this.running--;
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
    description: Physical,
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
        acks.push(
          this.exhaust(description, message, "handler failed", delivery),
        );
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
    { names, dlq }: Physical,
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
    if (!dlq) {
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
