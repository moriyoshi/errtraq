import { type DeadLetterSource, QueueServiceError } from "./dlq-replay.js";

/** A message pulled from the dead-letter queue. */
export interface CloudflareDeadLetter {
  leaseId: string;
  body: string;
}
export interface CloudflareDeadLetterOptions {
  accountId: string;
  /** The Cloudflare API token (`CLOUDFLARE_API_TOKEN`); it is only ever sent as a bearer header. */
  token: string;
  /** `<stack>-<physical with hyphens>`; the dead-letter queue is `<name>-dlq`. */
  sourceName: string;
  deadLetterName: string;
  fetch?: typeof fetch;
  /** API origin override (a test double). */
  endpoint?: string;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
/** A pull returns at most 100 messages and a batch send takes at most 100. */
const BATCH = 100;
/** Long enough to send and acknowledge a batch; a crash returns the messages after it. */
const LEASE_MS = 120_000;

/**
 * The dead letters of one Cloudflare queue, through the Queues HTTP API. The dead-letter queue
 * needs the HTTP pull consumer the `queues` Terraform module attaches (`dlqPull`, on by
 * default): only a queue with that consumer can be pulled. The token needs Queues Write.
 */
export async function createCloudflareDeadLetterSource(
  options: CloudflareDeadLetterOptions,
): Promise<DeadLetterSource<CloudflareDeadLetter>> {
  const fetcher = options.fetch ?? fetch;
  const origin = (
    options.endpoint ?? "https://api.cloudflare.com/client/v4"
  ).replace(/\/+$/, "");
  const call = async (
    action: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      response = await fetcher(
        `${origin}/accounts/${encodeURIComponent(options.accountId)}${path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${options.token}`,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
        },
      );
    } catch {
      throw new QueueServiceError("Cloudflare Queues", action);
    }
    const parsed = object(await response.json().catch(() => undefined));
    if (!response.ok || parsed?.success === false) {
      const first = object(
        Array.isArray(parsed?.errors) ? parsed.errors[0] : undefined,
      );
      const code = first?.code;
      throw new QueueServiceError(
        "Cloudflare Queues",
        action,
        response.status,
        typeof code === "number" && Number.isSafeInteger(code)
          ? `code ${code}`
          : undefined,
      );
    }
    return parsed ?? {};
  };
  const idOf = async (name: string): Promise<string> => {
    for (let page = 1; page <= 50; page++) {
      const result = await call(
        "list queues",
        "GET",
        `/queues?page=${page}&per_page=100`,
      );
      const queues = Array.isArray(result.result) ? result.result : [];
      for (const raw of queues) {
        const queue = object(raw);
        if (queue?.queue_name === name && typeof queue.queue_id === "string")
          return queue.queue_id;
      }
      const totalPages = Number(object(result.result_info)?.total_pages);
      if (!queues.length || !(totalPages > page)) break;
    }
    throw new QueueServiceError("Cloudflare Queues", "find queue", 404);
  };
  const deadLetterId = await idOf(options.deadLetterName);
  const sourceId = await idOf(options.sourceName);
  const pull = async (max: number): Promise<CloudflareDeadLetter[]> => {
    const result = await call(
      "pull messages",
      "POST",
      `/queues/${deadLetterId}/messages/pull`,
      { batch_size: Math.min(max, BATCH), visibility_timeout_ms: LEASE_MS },
    );
    const messages = object(result.result)?.messages;
    return (Array.isArray(messages) ? messages : []).flatMap((raw) => {
      const message = object(raw);
      if (typeof message?.lease_id !== "string") return [];
      const body = message.body;
      return [
        {
          leaseId: message.lease_id,
          // Producers send text envelopes; a JSON body is forwarded as its text.
          body: typeof body === "string" ? body : JSON.stringify(body ?? null),
        },
      ];
    });
  };
  const acknowledge = (
    action: string,
    acks: CloudflareDeadLetter[],
    retries: CloudflareDeadLetter[],
  ) =>
    call(action, "POST", `/queues/${deadLetterId}/messages/ack`, {
      acks: acks.map((message) => ({ lease_id: message.leaseId })),
      retries: retries.map((message) => ({
        lease_id: message.leaseId,
        delay_seconds: 0,
      })),
    });
  const release = async (batch: CloudflareDeadLetter[]) => {
    if (batch.length) await acknowledge("return messages", [], batch);
  };
  return {
    description: `Cloudflare Queues: ${options.deadLetterName} -> ${options.sourceName}`,
    batchSize: BATCH,
    async peek(limit) {
      // The API has no depth call: pull, count, return (the consumer's max_retries is 100, so a
      // dry run costs a message one of its attempts, never its place in the queue).
      const leased: CloudflareDeadLetter[] = [];
      try {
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
        note: "Counting pulls the messages and returns them; each count uses one of a message's 100 attempts.",
      };
    },
    async lease(max) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const page = await pull(max);
        if (page.length) return page;
      }
      return [];
    },
    async resend(batch) {
      await call(
        "send messages",
        "POST",
        `/queues/${sourceId}/messages/batch`,
        {
          messages: batch.map((message) => ({
            body: message.body,
            content_type: "text",
          })),
        },
      );
      return { sent: batch, failed: [] };
    },
    async remove(batch) {
      const result = await acknowledge("acknowledge messages", batch, []);
      const unacked = object(result.result)?.ackCount;
      return typeof unacked === "number" && unacked < batch.length
        ? batch.length - unacked
        : 0;
    },
    release,
  };
}
