import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/errtraq-aws-signing";
import { type DeadLetterSource, QueueServiceError } from "./dlq-replay.js";

/** A message received from the dead-letter queue. */
export interface SqsDeadLetter {
  messageId: string;
  receiptHandle: string;
  body: string;
}
export interface SqsDeadLetterOptions {
  region: string;
  /** The operator's credentials (see `resolveOperatorAwsEnvironment`); read on every call. */
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  /** `<stack>-<physical>` with `.fifo` for a FIFO queue. */
  sourceName: string;
  /** The queue's dead-letter queue, named `<stack>-<physical>-dlq` (`.fifo` for a FIFO queue). */
  deadLetterName: string;
  fetch?: typeof fetch;
  /** Endpoint override (an emulator). */
  endpoint?: string;
  sleep?: (ms: number) => Promise<void>;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
/** SQS accepts message deduplication ids of 128 visible characters. */
const DEDUPLICATION_ID = /^[\x21-\x7e]{1,128}$/;

/**
 * The dead letters of one SQS queue, moved by receive, send, delete rather than by
 * `StartMessageMoveTask`: the task cannot stop after `--max` messages, reports its progress only
 * by polling, and a dry run could not tell what it would move. The operator needs
 * `sqs:GetQueueUrl` on both queues, `sqs:ReceiveMessage`, `sqs:DeleteMessage`,
 * `sqs:ChangeMessageVisibility` and `sqs:GetQueueAttributes` on the dead-letter queue and
 * `sqs:SendMessage` on the source queue.
 */
export async function createSqsDeadLetterSource(
  options: SqsDeadLetterOptions,
): Promise<DeadLetterSource<SqsDeadLetter>> {
  const endpoint = (
    options.endpoint ??
    `https://sqs.${options.region}.${options.region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}`
  ).replace(/\/+$/, "");
  const call = async (
    action: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    try {
      const response = await awsRequest({
        service: "sqs",
        region: options.region,
        url: `${endpoint}/`,
        method: "POST",
        body: JSON.stringify(input),
        protocol: "json",
        headers: {
          "content-type": "application/x-amz-json-1.0",
          "x-amz-target": `AmazonSQS.${action}`,
        },
        credentials: options.credentials,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
      });
      const parsed = object(await response.json());
      if (!parsed) throw new QueueServiceError("SQS", action);
      return parsed;
    } catch (error) {
      if (error instanceof QueueServiceError) throw error;
      if (error instanceof AwsRequestError)
        throw new QueueServiceError(
          "SQS",
          action,
          error.status,
          error.code && /^[A-Za-z0-9_.]{1,80}$/.test(error.code)
            ? error.code
            : undefined,
        );
      throw new QueueServiceError("SQS", action);
    }
  };
  const urlOf = async (name: string): Promise<string> => {
    const result = await call("GetQueueUrl", { QueueName: name });
    if (typeof result.QueueUrl !== "string" || !result.QueueUrl)
      throw new QueueServiceError("SQS", "GetQueueUrl");
    return result.QueueUrl;
  };
  const deadLetterUrl = await urlOf(options.deadLetterName);
  const sourceUrl = await urlOf(options.sourceName);
  const fifo = options.sourceName.endsWith(".fifo");
  const nonce = Date.now().toString(36);
  return {
    description: `AWS SQS: ${options.deadLetterName} -> ${options.sourceName}`,
    batchSize: 10,
    async peek() {
      const result = await call("GetQueueAttributes", {
        QueueUrl: deadLetterUrl,
        AttributeNames: [
          "ApproximateNumberOfMessages",
          "ApproximateNumberOfMessagesNotVisible",
        ],
      });
      const attributes = object(result.Attributes);
      const visible = Number(attributes?.ApproximateNumberOfMessages);
      const hidden = Number(attributes?.ApproximateNumberOfMessagesNotVisible);
      if (!Number.isSafeInteger(visible) || visible < 0)
        throw new QueueServiceError("SQS", "GetQueueAttributes");
      const total = visible + (Number.isSafeInteger(hidden) ? hidden : 0);
      return {
        count: total,
        exact: false,
        note: "SQS reports an approximate count; messages another reader has leased are included.",
      };
    },
    async lease(max) {
      const result = await call("ReceiveMessage", {
        QueueUrl: deadLetterUrl,
        MaxNumberOfMessages: Math.min(max, 10),
        // Long polling: a short poll can come back empty while messages remain.
        WaitTimeSeconds: 2,
        // Long enough to send and delete a batch; a crash returns the messages after this.
        VisibilityTimeout: 120,
      });
      const messages = Array.isArray(result.Messages) ? result.Messages : [];
      return messages.flatMap((raw) => {
        const message = object(raw);
        if (
          typeof message?.MessageId !== "string" ||
          typeof message.ReceiptHandle !== "string" ||
          typeof message.Body !== "string"
        )
          return [];
        return [
          {
            messageId: message.MessageId,
            receiptHandle: message.ReceiptHandle,
            body: message.Body,
          },
        ];
      });
    },
    async resend(batch) {
      const entries = batch.map((message, index) => {
        let groupKey: string | undefined;
        if (fifo) {
          try {
            const decoded = object(object(JSON.parse(message.body))?.message);
            if (typeof decoded?.groupKey === "string")
              groupKey = decoded.groupKey;
          } catch {
            // refused below: a FIFO queue needs the group
          }
        }
        return {
          Id: String(index),
          MessageBody: message.body,
          ...(fifo && groupKey
            ? {
                MessageGroupId: groupKey,
                // A fresh id: the original may still sit inside the five-minute deduplication window,
                // and a send SQS silently drops would then be followed by deleting the only copy.
                MessageDeduplicationId:
                  `replay-${nonce}-${message.messageId}`.slice(0, 128),
              }
            : {}),
        };
      });
      const unsendable = new Set<number>(
        entries.flatMap((entry, index) =>
          fifo && !("MessageGroupId" in entry) ? [index] : [],
        ),
      );
      for (const entry of entries)
        if ("MessageDeduplicationId" in entry)
          if (!DEDUPLICATION_ID.test(String(entry.MessageDeduplicationId)))
            unsendable.add(Number(entry.Id));
      const sendable = entries.filter(
        (entry) => !unsendable.has(Number(entry.Id)),
      );
      const accepted = new Set<number>();
      if (sendable.length) {
        const result = await call("SendMessageBatch", {
          QueueUrl: sourceUrl,
          Entries: sendable,
        });
        for (const raw of Array.isArray(result.Successful)
          ? result.Successful
          : []) {
          const id = Number(object(raw)?.Id);
          if (Number.isInteger(id)) accepted.add(id);
        }
      }
      return {
        sent: batch.filter((_, index) => accepted.has(index)),
        failed: batch.filter((_, index) => !accepted.has(index)),
      };
    },
    async remove(batch) {
      const result = await call("DeleteMessageBatch", {
        QueueUrl: deadLetterUrl,
        Entries: batch.map((message, index) => ({
          Id: String(index),
          ReceiptHandle: message.receiptHandle,
        })),
      });
      return Array.isArray(result.Failed) ? result.Failed.length : 0;
    },
    async release(batch) {
      await call("ChangeMessageVisibilityBatch", {
        QueueUrl: deadLetterUrl,
        Entries: batch.map((message, index) => ({
          Id: String(index),
          ReceiptHandle: message.receiptHandle,
          VisibilityTimeout: 0,
        })),
      });
    },
  };
}
