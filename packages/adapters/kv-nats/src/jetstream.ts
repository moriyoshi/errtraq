import {
  JetStreamApiError,
  type JetStreamClient,
  type JetStreamManager,
  jetstream,
  jetstreamManager,
  StorageType,
} from "@nats-io/jetstream";
import {
  type NatsConnection,
  headers as natsHeaders,
} from "@nats-io/transport-node";
import { type ConnectOptions, connectNats } from "./connect.js";
import { mapNatsError } from "./errors.js";
import {
  type BucketSpec,
  type KvEntry,
  type KvPutOptions,
  KvRevisionConflict,
  type KvTransport,
} from "./transport.js";

/** JetStream API error codes (`err_code`). */
const STREAM_NOT_FOUND = 10059;
const NO_MESSAGE_FOUND = 10037;
/** "wrong last sequence": a `Nats-Expected-Last-Subject-Sequence` that did not hold. */
const WRONG_LAST_SEQUENCE = 10071;
/** The header carrying the logical expiry (epoch ms) beside the value. */
export const EXPIRES_HEADER = "Errtraq-Expires-At";

const isApiError = (error: unknown, code: number): boolean =>
  error instanceof JetStreamApiError && error.code === code;

/**
 * The bucket is a JetStream stream laid out as the `nats kv` tooling lays it out, so the data stays
 * inspectable with it: stream `KV_<bucket>`, subjects `$KV.<bucket>.>`, one message kept per
 * subject (`max_msgs_per_subject: 1`, so history is 1 and a replaced value does not linger).
 * Beyond that layout it needs `allow_msg_ttl` (NATS 2.11: the `Nats-TTL` header is ignored
 * without it) and a purgeable subject (delete is a per-subject purge, which leaves no marker).
 */
export const streamName = (bucket: string) => `KV_${bucket}`;
export const subjectOf = (bucket: string, key: string) =>
  `$KV.${bucket}.${key}`;

class JetStreamKvTransport implements KvTransport {
  readonly maxPayload: number;
  private bucket = "";
  private readonly js: JetStreamClient;
  constructor(
    private readonly nc: NatsConnection,
    private readonly jsm: JetStreamManager,
  ) {
    this.js = jetstream(nc);
    this.maxPayload = nc.info?.max_payload ?? 1_048_576;
  }
  async ensureBucket(spec: BucketSpec): Promise<void> {
    this.bucket = spec.bucket;
    const name = streamName(spec.bucket);
    const subject = `$KV.${spec.bucket}.>`;
    try {
      const info = await this.jsm.streams.info(name).catch(async (error) => {
        if (!isApiError(error, STREAM_NOT_FOUND) || !spec.provision)
          throw error;
        try {
          return await this.jsm.streams.add({
            name,
            subjects: [subject],
            storage:
              spec.storage === "file" ? StorageType.File : StorageType.Memory,
            num_replicas: spec.replicas,
            max_msgs_per_subject: 1,
            // As `nats kv add`: direct get, rollup headers allowed, no per-message delete.
            allow_direct: true,
            allow_rollup_hdrs: true,
            deny_delete: true,
            // Per-message TTL: without it the server drops the Nats-TTL header silently.
            allow_msg_ttl: true,
          });
        } catch (addError) {
          // Another instance created it first.
          return this.jsm.streams.info(name).catch(() => {
            throw addError;
          });
        }
      });
      const config = info.config;
      const problems: string[] = [];
      if (!config.subjects?.includes(subject))
        problems.push(`subjects must include ${subject}`);
      if (config.max_msgs_per_subject !== 1)
        problems.push("max_msgs_per_subject must be 1");
      if (!config.allow_msg_ttl)
        problems.push("allow_msg_ttl must be true (NATS 2.11 per-message TTL)");
      if (config.deny_purge) problems.push("deny_purge must be false");
      if (problems.length)
        throw new Error(
          `NATS KV bucket ${spec.bucket} (stream ${name}) is not usable: ${problems.join("; ")}`,
        );
    } catch (error) {
      if (isApiError(error, STREAM_NOT_FOUND))
        throw new Error(
          `NATS KV bucket ${spec.bucket} does not exist and provisioning is off`,
        );
      throw mapNatsError(error, false);
    }
  }
  async get(key: string): Promise<KvEntry | null> {
    try {
      // A read through the stream leader (not `allow_direct`, which may be served by a lagging
      // replica), so a compare-and-set that follows sees the latest revision.
      const message = await this.jsm.streams.getMessage(
        streamName(this.bucket),
        { last_by_subj: subjectOf(this.bucket, key) },
      );
      if (!message) return null;
      let expiresAt: number | undefined;
      for (const name of message.header?.keys() ?? [])
        if (name.toLowerCase() === EXPIRES_HEADER.toLowerCase()) {
          const parsed = Number(message.header.get(name));
          if (Number.isSafeInteger(parsed)) expiresAt = parsed;
        }
      return {
        value: message.data,
        revision: message.seq,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      };
    } catch (error) {
      if (isApiError(error, NO_MESSAGE_FOUND)) return null;
      throw mapNatsError(error, false);
    }
  }
  async put(
    key: string,
    value: Uint8Array,
    options: KvPutOptions = {},
  ): Promise<number> {
    const hdrs = natsHeaders();
    if (options.expiresAt !== undefined)
      hdrs.set(EXPIRES_HEADER, String(options.expiresAt));
    try {
      const ack = await this.js.publish(subjectOf(this.bucket, key), value, {
        headers: hdrs,
        // `Nats-TTL`: whole seconds (the minimum is 1), honoured on streams with allow_msg_ttl.
        ...(options.serverTtlSec === undefined
          ? {}
          : { ttl: `${options.serverTtlSec}s` }),
        // `Nats-Expected-Last-Subject-Sequence`: 0 means "no message on the subject yet", which
        // is how a create is made atomic; otherwise the revision read earlier.
        ...(options.expectedRevision === undefined
          ? {}
          : { expect: { lastSubjectSequence: options.expectedRevision } }),
      });
      return ack.seq;
    } catch (error) {
      if (isApiError(error, WRONG_LAST_SEQUENCE))
        throw new KvRevisionConflict("Revision changed");
      throw mapNatsError(error, true);
    }
  }
  async remove(key: string): Promise<void> {
    try {
      // Purging a subject with no message succeeds, so deleting an absent key is a no-op.
      await this.jsm.streams.purge(streamName(this.bucket), {
        filter: subjectOf(this.bucket, key),
      });
    } catch (error) {
      throw mapNatsError(error, true);
    }
  }
  async close(): Promise<void> {
    await this.nc.drain().catch(() => this.nc.close());
  }
}

/** Connect, check the server version, and bind the transport to its (provisioned) bucket. */
export async function connectKvTransport(
  options: ConnectOptions & BucketSpec,
): Promise<KvTransport> {
  const nc = await connectNats(options);
  try {
    const transport = new JetStreamKvTransport(nc, await jetstreamManager(nc));
    await transport.ensureBucket(options);
    return transport;
  } catch (error) {
    await nc.close();
    throw error;
  }
}
