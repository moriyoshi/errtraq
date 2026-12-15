import {
  AckPolicy,
  DeliverPolicy,
  JetStreamApiError,
  type JetStreamClient,
  type JetStreamManager,
  type JsMsg,
  jetstream,
  jetstreamManager,
  RetentionPolicy,
  StorageType,
} from "@nats-io/jetstream";
import {
  connect,
  credsAuthenticator,
  type NatsConnection,
  nanos,
  headers as natsHeaders,
} from "@nats-io/transport-node";
import type {
  ConsumerDescription,
  ConsumerSpec,
  FetchedMessage,
  NatsTransport,
  PublishOptions,
  StreamDescription,
  StreamSpec,
} from "./transport.js";

export interface ConnectOptions {
  servers: string[];
  auth: "none" | "token" | "userpass" | "creds";
  /** Read when `auth` is not "none". */
  secret?: () => Promise<string>;
  /** CA and client certificate files, read by the client (`tls://` servers). */
  tls?: { caPath?: string; certPath?: string; keyPath?: string } | undefined;
  name?: string;
}

/** The client's `tls` connect option: empty (system roots) unless files are configured. */
export function natsTlsOptions(
  options: Pick<ConnectOptions, "servers" | "tls">,
): { tls?: Record<string, string> } {
  if (!options.servers.some((server) => server.startsWith("tls://"))) return {};
  const { caPath, certPath, keyPath } = options.tls ?? {};
  return {
    tls: {
      ...(caPath ? { caFile: caPath } : {}),
      ...(certPath ? { certFile: certPath } : {}),
      ...(keyPath ? { keyFile: keyPath } : {}),
    },
  };
}

const STREAM_NOT_FOUND = 10059;
const CONSUMER_NOT_FOUND = 10014;
const isApiError = (error: unknown, code: number): boolean =>
  error instanceof JetStreamApiError && error.code === code;

function assertAckPending(spec: ConsumerSpec, actual: number | undefined) {
  if (spec.maxAckPending !== undefined && actual !== spec.maxAckPending)
    throw new Error(
      `NATS consumer ${spec.stream}/${spec.name} has max_ack_pending ${actual}, expected ${spec.maxAckPending}: grouped delivery depends on it`,
    );
}

/** Return a pull request's messages shortly after the first (a batch window). */
const BATCH_WINDOW_MS = 15;

interface Pull {
  /** Delivered, not yet handed out. */
  buffer: JsMsg[];
  /** Until the server ends the request (filled or expired) or it is closed. */
  open: boolean;
  error: unknown;
  close(): void;
  /** Settles on the next delivery, the end of the request or the abort. */
  arrival(signal: AbortSignal): Promise<void>;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

class JetStreamTransport implements NatsTransport {
  readonly maxPayload: number;
  private readonly jsm: JetStreamManager;
  private readonly js: JetStreamClient;
  private readonly consumers = new Map<
    string,
    Awaited<ReturnType<JetStreamClient["consumers"]["get"]>>
  >();
  /**
   * The open pull request per consumer, read to its end (filled or expired on the server). A fetch
   * takes what it has delivered and opens a new one only once it has ended: closing it client-side
   * after a batch window would leave it open on the server, and what it delivered next would wait
   * for `ack_wait`.
   */
  private readonly pulls = new Map<string, Pull>();
  constructor(
    private readonly nc: NatsConnection,
    jsm: JetStreamManager,
  ) {
    this.jsm = jsm;
    this.js = jetstream(nc);
    this.maxPayload = nc.info?.max_payload ?? 1_048_576;
  }
  async ensureStream(spec: StreamSpec): Promise<void> {
    try {
      await this.jsm.streams.info(spec.name);
      return;
    } catch (error) {
      if (!isApiError(error, STREAM_NOT_FOUND)) throw error;
    }
    try {
      await this.jsm.streams.add({
        name: spec.name,
        subjects: spec.subjects,
        retention: spec.workQueue
          ? RetentionPolicy.Workqueue
          : RetentionPolicy.Limits,
        storage:
          spec.storage === "file" ? StorageType.File : StorageType.Memory,
        num_replicas: spec.replicas,
        ...(spec.metadata ? { metadata: spec.metadata } : {}),
        max_age: nanos(spec.maxAgeSec * 1000),
        ...(spec.schedules
          ? { allow_msg_schedules: true, allow_msg_ttl: true }
          : {}),
      });
    } catch (error) {
      // Another instance created it first with the same configuration.
      await this.jsm.streams.info(spec.name).catch(() => {
        throw error;
      });
    }
  }
  async ensureConsumer(spec: ConsumerSpec): Promise<void> {
    try {
      const info = await this.jsm.consumers.info(spec.stream, spec.name);
      assertAckPending(spec, info.config.max_ack_pending);
      return;
    } catch (error) {
      if (!isApiError(error, CONSUMER_NOT_FOUND)) throw error;
    }
    try {
      await this.jsm.consumers.add(spec.stream, {
        durable_name: spec.name,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: DeliverPolicy.All,
        filter_subject: spec.filterSubject,
        ack_wait: nanos(spec.ackWaitSec * 1000),
        max_deliver: spec.maxDeliver,
        ...(spec.maxAckPending === undefined
          ? {}
          : { max_ack_pending: spec.maxAckPending }),
      });
    } catch (error) {
      const info = await this.jsm.consumers
        .info(spec.stream, spec.name)
        .catch(() => {
          throw error;
        });
      assertAckPending(spec, info.config.max_ack_pending);
    }
  }
  async describeStream(name: string): Promise<StreamDescription | undefined> {
    try {
      const info = await this.jsm.streams.info(name);
      return {
        subjects: info.config.subjects ?? [],
        metadata: info.config.metadata ?? {},
        messages: info.state.messages,
      };
    } catch (error) {
      if (isApiError(error, STREAM_NOT_FOUND)) return undefined;
      throw error;
    }
  }
  async describeConsumer(
    stream: string,
    name: string,
  ): Promise<ConsumerDescription | undefined> {
    try {
      const { config } = await this.jsm.consumers.info(stream, name);
      const filters = config.filter_subjects ?? [];
      return {
        filterSubject:
          config.filter_subject ||
          (filters.length === 1 ? filters[0] : undefined),
        maxAckPending: config.max_ack_pending ?? 0,
      };
    } catch (error) {
      if (
        isApiError(error, CONSUMER_NOT_FOUND) ||
        isApiError(error, STREAM_NOT_FOUND)
      )
        return undefined;
      throw error;
    }
  }
  async listConsumers(stream: string): Promise<string[]> {
    const names: string[] = [];
    try {
      for await (const info of this.jsm.consumers.list(stream))
        names.push(info.name);
    } catch (error) {
      if (!isApiError(error, STREAM_NOT_FOUND)) throw error;
    }
    return names;
  }
  async setStreamMetadata(
    stream: string,
    metadata: Record<string, string>,
  ): Promise<void> {
    await this.jsm.streams.update(stream, { metadata });
  }
  async deleteConsumer(stream: string, name: string): Promise<void> {
    await this.jsm.consumers.delete(stream, name);
  }
  async publish(
    subject: string,
    data: Uint8Array,
    options: PublishOptions = {},
  ): Promise<void> {
    const headers = natsHeaders();
    for (const [name, value] of Object.entries(options.headers ?? {}))
      headers.set(name, value);
    await this.js.publish(subject, data, {
      headers,
      ...(options.schedule
        ? {
            schedule: {
              specification: options.schedule.at,
              target: options.schedule.target,
            },
          }
        : {}),
    });
  }
  async fetch(
    stream: string,
    consumer: string,
    options: { max: number; expiresMs: number; signal: AbortSignal },
  ): Promise<FetchedMessage[]> {
    const { signal } = options;
    const key = `${stream}/${consumer}`;
    let pull = this.pulls.get(key);
    const abort = () => {
      if (!pull) return;
      pull.close();
      for (const message of pull.buffer.splice(0)) message.nak();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) return [];
        if (pull?.buffer.length) {
          // A batch window for more of the same request.
          if (pull.buffer.length < options.max && pull.open)
            await pause(BATCH_WINDOW_MS, signal);
          if (signal.aborted) return [];
          return pull.buffer.splice(0, options.max).map(wrap);
        }
        if (pull?.error !== undefined) {
          const { error } = pull;
          pull.error = undefined;
          throw error;
        }
        if (!pull?.open) {
          pull = await this.request(key, stream, consumer, options);
          continue;
        }
        await pull.arrival(signal);
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  private async request(
    key: string,
    stream: string,
    consumer: string,
    options: { max: number; expiresMs: number },
  ): Promise<Pull> {
    let handle = this.consumers.get(key);
    if (!handle) {
      handle = await this.js.consumers.get(stream, consumer);
      this.consumers.set(key, handle);
    }
    const messages = await handle.fetch({
      max_messages: options.max,
      expires: options.expiresMs,
    });
    const waiting = new Set<() => void>();
    const wake = () => {
      for (const done of [...waiting]) done();
    };
    const pull: Pull = {
      buffer: [],
      open: true,
      error: undefined,
      // close() settles only once the iterator is drained, so it is never awaited here.
      close: () => void messages.close().catch(() => {}),
      arrival: (signal) =>
        new Promise<void>((resolve) => {
          const done = () => {
            waiting.delete(done);
            signal.removeEventListener("abort", done);
            resolve();
          };
          waiting.add(done);
          signal.addEventListener("abort", done, { once: true });
        }),
    };
    this.pulls.set(key, pull);
    void (async () => {
      try {
        for await (const message of messages) {
          pull.buffer.push(message);
          wake();
        }
      } catch (error) {
        pull.error = error;
      } finally {
        pull.open = false;
        wake();
      }
    })();
    return pull;
  }
  async streamMessages(stream: string): Promise<number> {
    try {
      return (await this.jsm.streams.info(stream)).state.messages;
    } catch (error) {
      if (isApiError(error, STREAM_NOT_FOUND)) return 0;
      throw error;
    }
  }
  async close(): Promise<void> {
    // Delivered but never handed out: back to the server at once rather than after ack_wait.
    for (const pull of this.pulls.values()) {
      pull.close();
      for (const message of pull.buffer.splice(0)) message.nak();
    }
    await this.nc.drain();
  }
}

function wrap(message: JsMsg): FetchedMessage {
  const headers: Record<string, string> = {};
  if (message.headers)
    for (const name of message.headers.keys())
      headers[name.toLowerCase()] = message.headers.get(name);
  return {
    data: message.data,
    headers,
    sequence: message.info.streamSequence,
    deliveryCount: message.info.deliveryCount,
    ack: async () => {
      if (!(await message.ackAck())) throw new Error("Ack not confirmed");
    },
    nak: (delayMs) => (delayMs ? message.nak(delayMs) : message.nak()),
    working: () => message.working(),
  };
}

export async function connectJetStream(
  options: ConnectOptions,
): Promise<NatsTransport> {
  const secret = options.auth === "none" ? undefined : await options.secret?.();
  if (options.auth !== "none" && !secret)
    throw new Error(`NATS auth "${options.auth}" needs a credential`);
  const credentials: Record<string, unknown> = {};
  if (options.auth === "token") credentials.token = secret;
  else if (options.auth === "userpass") {
    const split = (secret ?? "").indexOf(":");
    if (split < 1)
      throw new Error("NATS userpass secret must be user:password");
    credentials.user = (secret ?? "").slice(0, split);
    credentials.pass = (secret ?? "").slice(split + 1);
  } else if (options.auth === "creds")
    credentials.authenticator = credsAuthenticator(
      new TextEncoder().encode(secret),
    );
  const nc = await connect({
    servers: options.servers,
    name: options.name ?? "errtraq-queue-nats",
    maxReconnectAttempts: -1,
    ...natsTlsOptions(options),
    ...credentials,
  });
  try {
    return new JetStreamTransport(nc, await jetstreamManager(nc));
  } catch (error) {
    await nc.close();
    throw error;
  }
}
