import type {
  ConsumerDescription,
  ConsumerSpec,
  FetchedMessage,
  NatsTransport,
  PublishOptions,
  StreamDescription,
  StreamSpec,
} from "./transport.js";

interface Stored {
  sequence: number;
  subject: string;
  data: Uint8Array;
  headers: Record<string, string>;
  /** Epoch ms; the message is invisible before it. */
  availableAt: number;
  deliveries: number;
  leaseUntil: number;
}
interface FakeStream {
  spec: StreamSpec;
  messages: Stored[];
  next: number;
}
interface FakeConsumer {
  spec: ConsumerSpec;
}

/**
 * An in-process stand-in for the parts of JetStream the queue uses: work-queue streams, a durable
 * pull consumer with explicit acks, ack wait, `max_deliver`, nak with delay, in-progress acks and
 * scheduled publishes. Real timers: it has no controllable clock.
 */
export class FakeJetStream implements NatsTransport {
  maxPayload = 1_048_576;
  readonly streams = new Map<string, FakeStream>();
  readonly consumers = new Map<string, FakeConsumer>();
  readonly created: string[] = [];
  failPublishTo: string | undefined;
  async ensureStream(spec: StreamSpec): Promise<void> {
    if (this.streams.has(spec.name)) return;
    this.streams.set(spec.name, { spec, messages: [], next: 1 });
    this.created.push(`stream:${spec.name}`);
  }
  async ensureConsumer(spec: ConsumerSpec): Promise<void> {
    const key = `${spec.stream}/${spec.name}`;
    const existing = this.consumers.get(key);
    if (existing) {
      if (
        spec.maxAckPending !== undefined &&
        existing.spec.maxAckPending !== spec.maxAckPending
      )
        throw new Error(`consumer ${key} has another max_ack_pending`);
      return;
    }
    this.consumers.set(key, { spec });
    this.created.push(`consumer:${key}`);
  }
  async describeStream(name: string): Promise<StreamDescription | undefined> {
    const stream = this.streams.get(name);
    return stream
      ? {
          subjects: [...stream.spec.subjects],
          metadata: { ...stream.spec.metadata },
          messages: stream.messages.length,
        }
      : undefined;
  }
  async describeConsumer(
    stream: string,
    name: string,
  ): Promise<ConsumerDescription | undefined> {
    const consumer = this.consumers.get(`${stream}/${name}`);
    return consumer
      ? {
          filterSubject: consumer.spec.filterSubject,
          // The server default when unset.
          maxAckPending: consumer.spec.maxAckPending ?? 1000,
        }
      : undefined;
  }
  async listConsumers(stream: string): Promise<string[]> {
    return [...this.consumers.values()]
      .filter((consumer) => consumer.spec.stream === stream)
      .map((consumer) => consumer.spec.name);
  }
  async setStreamMetadata(
    stream: string,
    metadata: Record<string, string>,
  ): Promise<void> {
    const found = this.streams.get(stream);
    if (!found) throw new Error(`no stream ${stream}`);
    found.spec = { ...found.spec, metadata };
  }
  async deleteConsumer(stream: string, name: string): Promise<void> {
    this.consumers.delete(`${stream}/${name}`);
  }
  async publish(
    subject: string,
    data: Uint8Array,
    options: PublishOptions = {},
  ): Promise<void> {
    if (this.failPublishTo === subject) throw new Error("publish refused");
    const target = options.schedule?.target ?? subject;
    const stream = [...this.streams.values()].find((s) =>
      s.spec.subjects.some((pattern) => matches(pattern, subject)),
    );
    if (!stream) throw new Error(`no stream for ${subject}`);
    stream.messages.push({
      sequence: stream.next++,
      subject: target,
      data: data.slice(),
      headers: Object.fromEntries(
        Object.entries(options.headers ?? {}).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      ),
      availableAt: options.schedule?.at.getTime() ?? 0,
      deliveries: 0,
      leaseUntil: 0,
    });
  }
  /** Messages still stored in a stream (acknowledged ones are gone). */
  stored(stream: string, subject?: string): Stored[] {
    return (this.streams.get(stream)?.messages ?? []).filter(
      (m) => subject === undefined || m.subject === subject,
    );
  }
  async fetch(
    streamName: string,
    consumerName: string,
    options: { max: number; expiresMs: number; signal: AbortSignal },
  ): Promise<FetchedMessage[]> {
    const stream = this.streams.get(streamName);
    const consumer = this.consumers.get(`${streamName}/${consumerName}`);
    if (!stream || !consumer) throw new Error("no such consumer");
    const { spec } = consumer;
    const deadline = Date.now() + options.expiresMs;
    const out: FetchedMessage[] = [];
    while (!options.signal.aborted && Date.now() < deadline) {
      const now = Date.now();
      // Like the server: a delivered message stays pending (also while a nak delay runs) until it
      // is acknowledged or exhausted, and a redelivery goes before a message not yet delivered.
      const pending = () =>
        stream.messages.filter(
          (m) =>
            m.subject === spec.filterSubject &&
            m.deliveries > 0 &&
            m.deliveries < spec.maxDeliver + (m.leaseUntil > now ? 1 : 0),
        ).length;
      const redeliveries = stream.messages.filter(
        (m) => m.subject === spec.filterSubject && m.deliveries > 0,
      );
      const candidates = [
        ...redeliveries,
        ...stream.messages.filter(
          (m) => m.subject === spec.filterSubject && m.deliveries === 0,
        ),
      ];
      for (const stored of candidates) {
        if (out.length >= options.max) break;
        if (
          stored.availableAt > now ||
          stored.leaseUntil > now ||
          stored.deliveries >= spec.maxDeliver
        )
          continue;
        if (
          spec.maxAckPending !== undefined &&
          stored.deliveries === 0 &&
          pending() >= spec.maxAckPending
        )
          break;
        if (
          spec.maxAckPending !== undefined &&
          stored.deliveries > 0 &&
          out.length >= spec.maxAckPending
        )
          break;
        stored.deliveries++;
        stored.leaseUntil = now + spec.ackWaitSec * 1000;
        out.push(this.wrap(stream, stored, spec));
      }
      if (out.length) return out;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return out;
  }
  private wrap(
    stream: FakeStream,
    stored: Stored,
    spec: ConsumerSpec,
  ): FetchedMessage {
    const delivery = stored.deliveries;
    const current = () => stored.deliveries === delivery;
    return {
      data: stored.data,
      headers: stored.headers,
      sequence: stored.sequence,
      deliveryCount: delivery,
      ack: async () => {
        if (!current()) return;
        stream.messages.splice(stream.messages.indexOf(stored), 1);
      },
      nak: (delayMs) => {
        if (!current()) return;
        stored.leaseUntil = 0;
        stored.availableAt = Date.now() + (delayMs ?? 0);
      },
      working: () => {
        if (current()) stored.leaseUntil = Date.now() + spec.ackWaitSec * 1000;
      },
    };
  }
  async streamMessages(stream: string): Promise<number> {
    return this.streams.get(stream)?.messages.length ?? 0;
  }
  async close(): Promise<void> {}
}

function matches(pattern: string, subject: string): boolean {
  const p = pattern.split("."),
    s = subject.split(".");
  return (
    p.length === s.length &&
    p.every((token, i) => token === "*" || token === s[i])
  );
}
