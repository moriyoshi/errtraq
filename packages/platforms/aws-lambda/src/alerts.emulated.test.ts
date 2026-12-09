import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { signAwsRequest } from "@moriyoshi/errtraq-aws-signing";
import { S3BlobStore } from "@moriyoshi/errtraq-blob-s3/runtime";
import {
  bootstrapProject,
  type EventId,
  type IssueId,
  requestProjectDeletion,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { DynamoKV } from "@moriyoshi/errtraq-kv-dynamodb/runtime";
import { SqsQueue } from "@moriyoshi/errtraq-queue-sqs/runtime";
import { DynamoStore } from "@moriyoshi/errtraq-store-dynamodb/runtime";
import { DeterministicIdGen } from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { functionUrlEvent } from "./aws-event-fixtures.js";
import { createHandler } from "./handler.js";

/**
 * M7d: one alert from an ingested event to a local receiver, across the Lambda platform's real
 * wiring: the ingest function, the consumer function (direct recording) that evaluates the rule
 * and publishes to `notifications`, and the notifier function that reads the channel secrets and
 * calls out. The store, KV, blob store and queue are the real DynamoDB, S3 and SQS adapters
 * against the AWS emulator (opt-in: it runs only when `pnpm test:aws-emulated` sets
 * `ERRTRAQ_AWS_ALERTS_EMULATOR`). Test-only path to the receiver: the notifier's secret holds an
 * https channel URL (the sender's policy accepts nothing else), and the test replaces the global
 * `fetch` the sender calls with one that forwards that host to the loopback receiver; no product
 * option, stack field or environment variable is involved.
 */
const endpoint = process.env.ERRTRAQ_AWS_ALERTS_EMULATOR;
if (endpoint && new URL(endpoint).hostname !== "127.0.0.1")
  throw new Error("The AWS emulator must be loopback");
const shapes = JSON.parse(process.env.ERRTRAQ_AWS_ALERTS_SHAPES ?? "{}") as {
  table?: Record<string, unknown>;
  kv?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  queue?: Record<string, string>;
};
const environment = {
  AWS_ACCESS_KEY_ID: "emulator",
  AWS_SECRET_ACCESS_KEY: "emulator",
};
const credentials = { accessKeyId: "emulator", secretAccessKey: "emulator" };
const cleanups: (() => Promise<unknown>)[] = [];

async function json(
  service: "dynamodb" | "sqs",
  action: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const body = JSON.stringify(input);
  const signed = await signAwsRequest({
    url: `${endpoint}/`,
    method: "POST",
    body,
    service,
    region: "us-east-1",
    ...credentials,
    headers: {
      "content-type": "application/x-amz-json-1.0",
      "x-amz-target":
        service === "dynamodb"
          ? `DynamoDB_20120810.${action}`
          : `AmazonSQS.${action}`,
    },
  });
  const response = await fetch(signed.url, {
    method: "POST",
    body,
    headers: signed.headers,
  });
  if (!response.ok)
    throw new Error(`${service} ${action} failed: ${await response.text()}`);
  return (await response.json()) as Record<string, unknown>;
}
async function bucket(method: "PUT" | "DELETE", name: string) {
  const signed = await signAwsRequest({
    url: `${endpoint}/${name}`,
    method,
    ...credentials,
    service: "s3",
    region: "us-east-1",
  });
  const response = await fetch(signed.url, { method, headers: signed.headers });
  if (!response.ok) throw new Error(`Bucket ${method} failed`);
}
async function createQueue(name: string) {
  const created = await json("sqs", "CreateQueue", {
    QueueName: name,
    Attributes: { ...shapes.queue, VisibilityTimeout: "5" },
  });
  const url = created.QueueUrl as string;
  cleanups.push(() => json("sqs", "DeleteQueue", { QueueUrl: url }));
  const attributes = await json("sqs", "GetQueueAttributes", {
    QueueUrl: url,
    AttributeNames: ["QueueArn"],
  });
  return {
    url,
    arn: (attributes.Attributes as { QueueArn: string }).QueueArn,
  };
}
type Received = {
  MessageId: string;
  ReceiptHandle: string;
  Body: string;
  Attributes: Record<string, string>;
};
/** What the event source mapping does: receive, hand the batch to the function, delete the successes. */
async function pump(
  queue: { url: string; arn: string },
  invoke: (event: unknown) => Promise<unknown>,
) {
  const received = await json("sqs", "ReceiveMessage", {
    QueueUrl: queue.url,
    MaxNumberOfMessages: 10,
    WaitTimeSeconds: 1,
    AttributeNames: ["All"],
    MessageAttributeNames: ["All"],
  });
  const messages = (received.Messages ?? []) as Received[];
  if (!messages.length) return 0;
  const result = (await invoke({
    Records: messages.map((message) => ({
      messageId: message.MessageId,
      receiptHandle: message.ReceiptHandle,
      body: message.Body,
      attributes: message.Attributes,
      eventSourceARN: queue.arn,
      eventSource: "aws:sqs",
      awsRegion: "us-east-1",
      messageAttributes: {},
      md5OfBody: "",
    })),
  })) as { batchItemFailures: { itemIdentifier: string }[] };
  const failed = new Set(result.batchItemFailures.map((f) => f.itemIdentifier));
  for (const message of messages)
    if (!failed.has(message.MessageId))
      await json("sqs", "DeleteMessage", {
        QueueUrl: queue.url,
        ReceiptHandle: message.ReceiptHandle,
      });
  return messages.length;
}

describe.skipIf(!endpoint)("alerts on Lambda against the AWS emulator", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const cleanup of cleanups.splice(0).reverse())
      await cleanup().catch(() => undefined);
  });
  it("delivers a new-issue alert from an ingested event to the receiver", async () => {
    const name = `errtraq-${randomUUID().replaceAll("-", "")}`;
    // The resources Terraform creates: store and KV tables, the blob bucket, and one SQS queue per topic.
    await json("dynamodb", "CreateTable", {
      ...shapes.table,
      TableName: `${name}-store`,
    });
    cleanups.push(() =>
      json("dynamodb", "DeleteTable", { TableName: `${name}-store` }),
    );
    await json("dynamodb", "PutItem", {
      TableName: `${name}-store`,
      Item: shapes.metadata,
    });
    await json("dynamodb", "CreateTable", {
      ...shapes.kv,
      TableName: `${name}-kv`,
    });
    cleanups.push(() =>
      json("dynamodb", "DeleteTable", { TableName: `${name}-kv` }),
    );
    await bucket("PUT", name);
    cleanups.push(() => bucket("DELETE", name));
    const ingestQueue = await createQueue(`${name}-ingest`);
    const notificationsQueue = await createQueue(`${name}-notifications`);
    const store = new DynamoStore({
      table: `${name}-store`,
      region: "us-east-1",
      environment,
      endpoint,
    });
    const kv = new DynamoKV({
      table: `${name}-kv`,
      region: "us-east-1",
      environment,
      endpoint,
    });
    const blob = new S3BlobStore({
      allowedPrefixes: [""],
      bucket: name,
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: () => credentials,
    });
    cleanups.push(async () => {
      let page = await blob.list("");
      while (page.items.length) {
        for (const key of page.items) await blob.delete(key);
        page = await blob.list("");
      }
    });
    const queue = new SqsQueue({
      region: "us-east-1",
      environment,
      endpoint,
      bindings: {
        ingest: ingestQueue.url,
        notifications: notificationsQueue.url,
      },
      topics: {
        ingest: { physical: "ingest", producerBinding: "ingest" },
        notifications: {
          physical: "notifications",
          producerBinding: "notifications",
        },
      },
      consumers: [
        {
          physical: "ingest",
          eventSource: ingestQueue.arn,
          topics: ["ingest"],
        },
        {
          physical: "notifications",
          eventSource: notificationsQueue.arn,
          topics: ["notifications"],
        },
      ],
    });
    const { project, key } = await bootstrapProject({
      store,
      kv,
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "alerts",
    });
    await store.projects.put({
      ...project,
      alertRules: [
        {
          id: "new",
          name: "New issues",
          enabled: true,
          trigger: "new-issue",
          filters: {},
          channels: ["hook"],
          throttleSec: 60,
        },
      ],
    });
    // The local receiver the channel host is redirected to.
    const received: { headers: Record<string, unknown>; body: string }[] = [];
    const receiver = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) =>
      receiver.listen(0, "127.0.0.1", resolve),
    );
    cleanups.push(
      () => new Promise((resolve) => receiver.close(() => resolve(undefined))),
    );
    const port = (receiver.address() as AddressInfo).port;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : String(input));
      return url.hostname === "hooks.example.test"
        ? realFetch(`http://127.0.0.1:${port}${url.pathname}`, init)
        : realFetch(input, init);
    });
    const alerts = {
      channels: {
        hook: {
          type: "webhook" as const,
          urlRef: "alerts/hook-url",
          signingSecretRef: "alerts/hook-secret",
        },
      },
    };
    const secrets: Record<string, string> = {
      "alerts/hook-url": "https://hooks.example.test/errtraq",
      "alerts/hook-secret": "s3cret",
    };
    const ingest = createHandler({
      roles: ["ingest"],
      http: ["ingest"],
      rateLimit: null,
      adapters: { store, blob, queue, kv },
    });
    const consumer = createHandler({
      roles: ["consumer"],
      http: [],
      recordMode: "direct",
      alerts,
      adapters: { store, blob, queue, kv },
    });
    // The notifier holds the store and the queue only, as its derived grants say.
    const notifier = createHandler({
      roles: ["notifier"],
      http: [],
      publicApiUrl: "https://errtraq.example.test",
      alerts,
      secretSource: {
        read: async (identifier) => {
          const value = secrets[identifier];
          if (value === undefined) throw new Error("missing secret");
          return value;
        },
      },
      adapters: { store, queue },
    });
    const eventId = "c".repeat(32);
    const post = (await ingest(
      functionUrlEvent({
        method: "POST",
        rawPath: `/api/${project.id}/envelope/`,
        rawQueryString: `sentry_key=${key.publicKey}`,
        headers: { "content-type": "application/x-sentry-envelope" },
        body: `{"event_id":"${eventId}"}\n{"type":"event"}\n{"event_id":"${eventId}","message":"lambda emulated alert"}\n`,
      }),
    )) as { statusCode: number };
    expect(post.statusCode).toBe(200);
    // Drive the two event source mappings until the receiver has the delivery.
    const deadline = Date.now() + 40000;
    while (!received.length && Date.now() < deadline) {
      await pump(ingestQueue, consumer);
      await pump(notificationsQueue, notifier);
    }
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]?.body ?? "")).toMatchObject({
      action: "triggered",
      data: {
        event: {
          title: "lambda emulated alert",
          event_id: eventId,
          issue_url: expect.stringMatching(
            /^https:\/\/errtraq\.example\.test\/api\/0\/issues\//,
          ),
        },
      },
    });
    expect(received[0]?.headers["sentry-hook-signature"]).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(received[0]?.headers["x-errtraq-delivery"]).toMatch(/^alert\/new\//);
  }, 90000);
  it("purges a project marked for deletion when the cron function runs project-delete", async () => {
    const name = `errtraq-${randomUUID().replaceAll("-", "")}`;
    await json("dynamodb", "CreateTable", {
      ...shapes.table,
      TableName: `${name}-store`,
    });
    cleanups.push(() =>
      json("dynamodb", "DeleteTable", { TableName: `${name}-store` }),
    );
    await json("dynamodb", "PutItem", {
      TableName: `${name}-store`,
      Item: shapes.metadata,
    });
    await json("dynamodb", "CreateTable", {
      ...shapes.kv,
      TableName: `${name}-kv`,
    });
    cleanups.push(() =>
      json("dynamodb", "DeleteTable", { TableName: `${name}-kv` }),
    );
    await bucket("PUT", name);
    cleanups.push(() => bucket("DELETE", name));
    const store = new DynamoStore({
      table: `${name}-store`,
      region: "us-east-1",
      environment,
      endpoint,
    });
    const kv = new DynamoKV({
      table: `${name}-kv`,
      region: "us-east-1",
      environment,
      endpoint,
    });
    const blob = new S3BlobStore({
      allowedPrefixes: [""],
      bucket: name,
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: () => credentials,
    });
    cleanups.push(async () => {
      let page = await blob.list("");
      while (page.items.length) {
        for (const key of page.items) await blob.delete(key);
        page = await blob.list("");
      }
    });
    const { project } = await bootstrapProject({
      store,
      kv,
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "doomed",
    });
    const issueId = "issue-1" as IssueId;
    const receivedAt = "2024-01-01T00:00:00.000Z" as Timestamp;
    for (const eventId of ["a", "b"]) {
      await store.recordEvent(
        {
          projectId: project.id,
          issueId,
          eventId: eventId as EventId,
          fingerprint: "fp",
          timestamp: receivedAt,
          receivedAt,
          title: "title",
          culprit: "",
          level: "error",
          type: "error",
          metadata: {},
        },
        {
          projectId: project.id,
          eventId: eventId as EventId,
          issueId,
          timestamp: receivedAt,
          receivedAt,
          level: "error",
          tags: {},
          payload: { eventId },
        },
      );
    }
    await blob.put(
      `envelopes/${project.id}/2024/aa/bb`,
      new TextEncoder().encode("x"),
    );
    const scan = () =>
      store.events.scanOlderThan(
        project.id,
        "9999-12-31T23:59:59.999Z" as Timestamp,
        { limit: 100 },
      );
    expect((await scan()).items).toHaveLength(2);
    // The mark the DELETE route writes, requested long ago so the settle delay has passed.
    await requestProjectDeletion(
      store,
      project,
      undefined,
      "2020-01-01T00:00:00.000Z" as Timestamp,
    );
    // The cron function as EventBridge invokes it: the job is the event's `job`.
    const cron = createHandler({
      roles: ["cron"],
      http: [],
      adapters: { store, blob, kv },
    });
    const state = async () =>
      (await store.projects.getAny(project.id))?.deletion;
    for (let tick = 0; tick < 8 && (await state())?.state !== "deleted"; tick++)
      await cron({ job: "project-delete" });
    expect((await state())?.state).toBe("deleted");
    expect((await scan()).items).toHaveLength(0);
    expect(
      await store.issues.list({
        projectId: project.id,
        sort: "lastSeen",
        limit: 10,
      }),
    ).toMatchObject({ items: [] });
    expect((await blob.list(`envelopes/${project.id}/`)).items).toHaveLength(0);
    expect(await store.projects.listKeys(project.id)).toEqual([]);
  }, 90000);
});
