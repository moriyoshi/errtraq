import {
  CLOUD_PLATFORM_SCOPE,
  type Fetch,
  type TokenSource,
} from "@moriyoshi/errtraq-gcp-auth";
import { type DeadLetterSource, QueueServiceError } from "./dlq-replay.js";

/** A message pulled from the dead-letter subscription. */
export interface PubSubDeadLetter {
  ackId: string;
  /** Base64 data, forwarded as it came. */
  data: string;
  attributes: Record<string, string>;
  orderingKey?: string;
}
export interface PubSubDeadLetterOptions {
  tokens: Pick<TokenSource, "getAccessToken">;
  /** `projects/<project>/topics/<stack>-<physical>`. */
  topic: string;
  /** `projects/<project>/subscriptions/<stack>-<physical>-dlq`: the pull subscription of the dead-letter topic. */
  subscription: string;
  /** Ordered topics publish to the regional endpoint, as the adapter's producer does. */
  region: string;
  fetch?: Fetch;
  /** Endpoint override (an emulator). */
  endpoint?: string;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
/** Pub/Sub adds these to a dead-lettered message; they describe the move, not the message. */
const DEAD_LETTER_ATTRIBUTE_PREFIX = "CloudPubSubDeadLetterSource";
/** At most 1000 messages per pull and 1000 per publish request. */
const BATCH = 100;

/**
 * The dead letters of one Pub/Sub queue: pull from the dead-letter topic's subscription, publish
 * to the source topic, and acknowledge only after the publish succeeded. The operator needs
 * `pubsub.subscriptions.consume` on the dead-letter subscription and `pubsub.topics.publish` on
 * the source topic (roles/pubsub.subscriber and roles/pubsub.publisher).
 */
export function createPubSubDeadLetterSource(
  options: PubSubDeadLetterOptions,
): DeadLetterSource<PubSubDeadLetter> {
  const fetcher = options.fetch ?? fetch;
  const base = (regional: boolean) =>
    (
      options.endpoint ??
      (regional
        ? `https://${options.region}-pubsub.googleapis.com`
        : "https://pubsub.googleapis.com")
    ).replace(/\/+$/, "");
  const call = async (
    action: string,
    resource: string,
    verb: string,
    body: unknown,
    regional = false,
  ): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      const token = await options.tokens.getAccessToken([CLOUD_PLATFORM_SCOPE]);
      response = await fetcher(`${base(regional)}/v1/${resource}:${verb}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new QueueServiceError("Pub/Sub", action);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      let status: string | undefined;
      try {
        const value = object(object(JSON.parse(detail))?.error)?.status;
        if (typeof value === "string" && /^[A-Z_]{3,40}$/.test(value))
          status = value;
      } catch {
        // not JSON: the HTTP status alone is reported
      }
      throw new QueueServiceError("Pub/Sub", action, response.status, status);
    }
    return object(await response.json().catch(() => ({}))) ?? {};
  };
  const pull = async (max: number): Promise<PubSubDeadLetter[]> => {
    const result = await call("pull", options.subscription, "pull", {
      maxMessages: max,
    });
    const received = Array.isArray(result.receivedMessages)
      ? result.receivedMessages
      : [];
    return received.flatMap((raw) => {
      const item = object(raw);
      const message = object(item?.message);
      if (typeof item?.ackId !== "string" || !message) return [];
      const attributes = Object.fromEntries(
        Object.entries(object(message.attributes) ?? {}).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" &&
            !entry[0].startsWith(DEAD_LETTER_ATTRIBUTE_PREFIX),
        ),
      );
      return [
        {
          ackId: item.ackId,
          data: typeof message.data === "string" ? message.data : "",
          attributes,
          ...(typeof message.orderingKey === "string" && message.orderingKey
            ? { orderingKey: message.orderingKey }
            : {}),
        },
      ];
    });
  };
  const release = async (batch: PubSubDeadLetter[]) => {
    if (!batch.length) return;
    await call("modifyAckDeadline", options.subscription, "modifyAckDeadline", {
      ackIds: batch.map((message) => message.ackId),
      ackDeadlineSeconds: 0,
    });
  };
  return {
    description: `GCP Pub/Sub: ${options.subscription} -> ${options.topic}`,
    batchSize: BATCH,
    async peek(limit) {
      // Pub/Sub has no depth call a reader of the subscription may use: pull, count, return.
      const leased: PubSubDeadLetter[] = [];
      try {
        // A pull may come back empty while messages remain: believe it only the second time.
        let empty = 0;
        while (leased.length < limit && empty < 2) {
          const page = await pull(Math.min(BATCH, limit - leased.length));
          if (page.length) {
            leased.push(...page);
            empty = 0;
          } else empty++;
        }
      } finally {
        for (let i = 0; i < leased.length; i += BATCH)
          await release(leased.slice(i, i + BATCH)).catch(() => undefined);
      }
      return {
        count: leased.length,
        exact: leased.length < limit,
        atLeast: leased.length >= limit,
      };
    },
    async lease(max) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const page = await pull(Math.min(max, BATCH));
        if (page.length) return page;
      }
      return [];
    },
    async resend(batch) {
      const ordered = batch.some((message) => message.orderingKey);
      await call(
        "publish",
        options.topic,
        "publish",
        {
          messages: batch.map((message) => ({
            data: message.data,
            attributes: message.attributes,
            ...(message.orderingKey
              ? { orderingKey: message.orderingKey }
              : {}),
          })),
        },
        ordered,
      ).then((result) => {
        if (
          !Array.isArray(result.messageIds) ||
          result.messageIds.length !== batch.length
        )
          throw new QueueServiceError("Pub/Sub", "publish");
      });
      return { sent: batch, failed: [] };
    },
    async remove(batch) {
      await call("acknowledge", options.subscription, "acknowledge", {
        ackIds: batch.map((message) => message.ackId),
      });
      return 0;
    },
    release,
  };
}
