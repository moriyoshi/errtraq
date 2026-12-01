/** What the queue needs from JetStream, so tests can stand in for a server. */
export interface StreamSpec {
  name: string;
  subjects: string[];
  maxAgeSec: number;
  storage: "file" | "memory";
  replicas: number;
  /** Work-queue retention: a message is removed once acknowledged. */
  workQueue: boolean;
  /** Enable message scheduling (`Nats-Schedule`) and per-message TTL on the stream. */
  schedules: boolean;
  /** Stream metadata written at creation (the grouped queue records its partition count here). */
  metadata?: Record<string, string>;
}
/** What a stream is configured as and holds, read back. */
export interface StreamDescription {
  subjects: string[];
  metadata: Record<string, string>;
  /** Messages stored: undelivered, unacknowledged and scheduled. */
  messages: number;
}
/** What a consumer is configured as, read back. */
export interface ConsumerDescription {
  /** The one filter subject; absent when the consumer has none or several. */
  filterSubject: string | undefined;
  maxAckPending: number;
}
export interface ConsumerSpec {
  stream: string;
  name: string;
  filterSubject: string;
  ackWaitSec: number;
  maxDeliver: number;
  /**
   * Consumer `max_ack_pending`; absent, the server default. A consumer that exists with another
   * value is a configuration error, not something to adopt (`ensureConsumer` rejects it).
   */
  maxAckPending?: number;
}
export interface FetchedMessage {
  data: Uint8Array;
  /** Header names are lowercased. */
  headers: Readonly<Record<string, string>>;
  /** Stream sequence, unique per stored message. */
  sequence: number;
  /** One for the first delivery; counts nak and ack-wait redeliveries. */
  deliveryCount: number;
  /** Acknowledge and wait for the server to confirm; rejects when the confirmation is lost. */
  ack(): Promise<void>;
  /** Redeliver after `delayMs` (immediately when absent or zero). */
  nak(delayMs?: number): void;
  /** In-progress: extend the ack wait. */
  working(): void;
}
export interface PublishOptions {
  headers?: Record<string, string>;
  /** Hold the message back until `at`, then store it on `target` (server-side scheduling). */
  schedule?: { at: Date; target: string };
}
export interface NatsTransport {
  /** The connected server's `max_payload`. */
  readonly maxPayload: number;
  /** Create the stream when absent; an existing stream is never modified. */
  ensureStream(spec: StreamSpec): Promise<void>;
  /**
   * Create the durable pull consumer when absent; an existing consumer is never modified, but one
   * whose `max_ack_pending` differs from `spec.maxAckPending` (when given) is rejected.
   */
  ensureConsumer(spec: ConsumerSpec): Promise<void>;
  /** Read-only: the stream's configuration, or undefined when it does not exist. */
  describeStream(name: string): Promise<StreamDescription | undefined>;
  /** Read-only: the consumer's configuration, or undefined when it does not exist. */
  describeConsumer(
    stream: string,
    name: string,
  ): Promise<ConsumerDescription | undefined>;
  /** Read-only: the names of the stream's durable consumers. */
  listConsumers(stream: string): Promise<string[]>;
  /** Modifies a stream the adapter owns: replaces its metadata. Never used on `provision: false`. */
  setStreamMetadata(
    stream: string,
    metadata: Record<string, string>,
  ): Promise<void>;
  /** Removes a consumer the adapter owns (a partition left over from a larger `groupPartitions`). */
  deleteConsumer(stream: string, name: string): Promise<void>;
  publish(
    subject: string,
    data: Uint8Array,
    options?: PublishOptions,
  ): Promise<void>;
  /**
   * One pull request: resolves with the messages that arrived, waiting at most `expiresMs` for the
   * first, or with none when it expires or `signal` aborts.
   */
  fetch(
    stream: string,
    consumer: string,
    options: { max: number; expiresMs: number; signal: AbortSignal },
  ): Promise<FetchedMessage[]>;
  /** Messages the stream still holds (unacknowledged, undelivered or scheduled); 0 when it is absent. */
  streamMessages(stream: string): Promise<number>;
  close(): Promise<void>;
}
