import { describe, expect, it } from "vitest";
import { replayDeadLetters } from "./dlq-replay.js";
import { createSqsDeadLetterSource } from "./dlq-sqs.js";

interface Input {
  QueueName: string;
  QueueUrl: string;
  MaxNumberOfMessages: number;
  Entries: Record<string, string>[];
}
interface Stored {
  id: string;
  body: string;
  receipt: string;
  hidden: boolean;
}
/** An SQS stand-in: two queues, the JSON protocol, and every call recorded in order. */
function fakeSqs(options: {
  sendFails?: boolean;
  sendRejects?: boolean;
  deleteFails?: boolean;
  fifo?: boolean;
  bodies?: string[];
}) {
  const suffix = options.fifo ? ".fifo" : "";
  const queues = new Map<string, Stored[]>([
    [
      `app-record-dlq${suffix}`,
      (options.bodies ?? ["a", "b", "c"]).map((body, i) => ({
        id: `id-${i}`,
        body,
        receipt: `rh-${i}`,
        hidden: false,
      })),
    ],
    [`app-record${suffix}`, []],
  ]);
  const calls: { target: string; input: Record<string, unknown> }[] = [];
  const urlName = (url: unknown) => String(url).split("/").at(-1) as string;
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const target = new Headers(init?.headers)
      .get("x-amz-target")
      ?.replace("AmazonSQS.", "") as string;
    const input = JSON.parse(String(init?.body)) as Input;
    calls.push({ target, input: { ...input } });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/x-amz-json-1.0" },
      });
    if (target === "GetQueueUrl") {
      if (!queues.has(input.QueueName))
        return json({ __type: "AWS.SimpleQueueService.NonExistentQueue" }, 400);
      return json({
        QueueUrl: `https://sqs.eu-west-1.amazonaws.com/123456789012/${input.QueueName}`,
      });
    }
    const queue = queues.get(urlName(input.QueueUrl)) as Stored[];
    if (target === "GetQueueAttributes")
      return json({
        Attributes: {
          ApproximateNumberOfMessages: String(
            queue.filter((m) => !m.hidden).length,
          ),
          ApproximateNumberOfMessagesNotVisible: String(
            queue.filter((m) => m.hidden).length,
          ),
        },
      });
    if (target === "ReceiveMessage") {
      const batch = queue
        .filter((m) => !m.hidden)
        .slice(0, input.MaxNumberOfMessages);
      for (const m of batch) m.hidden = true;
      return json({
        Messages: batch.map((m) => ({
          MessageId: m.id,
          ReceiptHandle: m.receipt,
          Body: m.body,
        })),
      });
    }
    if (target === "SendMessageBatch") {
      if (options.sendRejects)
        return json({ __type: "AccessDeniedException" }, 400);
      const entries = input.Entries as Record<string, string>[];
      if (options.sendFails)
        return json({
          Successful: [],
          Failed: entries.map((e) => ({ Id: e.Id, SenderFault: false })),
        });
      for (const entry of entries)
        queue.push({
          id: `sent-${queue.length}`,
          body: entry.MessageBody as string,
          receipt: "x",
          hidden: false,
        });
      return json({
        Successful: entries.map((e) => ({ Id: e.Id })),
        Failed: [],
      });
    }
    if (target === "DeleteMessageBatch") {
      const entries = input.Entries as Record<string, string>[];
      if (options.deleteFails)
        return json({
          Successful: [],
          Failed: entries.map((e) => ({ Id: e.Id })),
        });
      for (const entry of entries) {
        const at = queue.findIndex((m) => m.receipt === entry.ReceiptHandle);
        if (at >= 0) queue.splice(at, 1);
      }
      return json({
        Successful: entries.map((e) => ({ Id: e.Id })),
        Failed: [],
      });
    }
    if (target === "ChangeMessageVisibilityBatch") {
      for (const entry of input.Entries as Record<string, string>[])
        for (const m of queue)
          if (m.receipt === entry.ReceiptHandle) m.hidden = false;
      return json({ Successful: [], Failed: [] });
    }
    return json({ __type: "InvalidAction" }, 400);
  }) as unknown as typeof fetch;
  return { fetcher, queues, calls };
}
const credentials = () => ({
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secret",
});
const open = (world: ReturnType<typeof fakeSqs>, fifo = false) =>
  createSqsDeadLetterSource({
    region: "eu-west-1",
    credentials,
    sourceName: `app-record${fifo ? ".fifo" : ""}`,
    deadLetterName: `app-record-dlq${fifo ? ".fifo" : ""}`,
    fetch: world.fetcher,
    sleep: async () => {},
  });

describe("SQS dead-letter replay", () => {
  it("a dry run reads the queue attributes and changes nothing", async () => {
    const world = fakeSqs({});
    const report = await replayDeadLetters(await open(world), {
      max: 100,
      execute: false,
    });
    expect(report.found).toMatchObject({ count: 3, exact: false });
    expect(world.queues.get("app-record")).toEqual([]);
    expect(world.queues.get("app-record-dlq")).toHaveLength(3);
    expect(world.calls.map((c) => c.target)).toEqual([
      "GetQueueUrl",
      "GetQueueUrl",
      "GetQueueAttributes",
    ]);
  });

  it("execute sends to the source queue, then deletes from the dead-letter queue", async () => {
    const world = fakeSqs({});
    const report = await replayDeadLetters(await open(world), {
      max: 100,
      execute: true,
    });
    expect(report).toMatchObject({ moved: 3, duplicated: 0, returned: 0 });
    expect(world.queues.get("app-record-dlq")).toEqual([]);
    expect(world.queues.get("app-record")?.map((m) => m.body)).toEqual([
      "a",
      "b",
      "c",
    ]);
    const order = world.calls.map((c) => c.target);
    expect(order.indexOf("SendMessageBatch")).toBeLessThan(
      order.indexOf("DeleteMessageBatch"),
    );
  });

  it("respects --max by receiving no more than that", async () => {
    const world = fakeSqs({ bodies: ["a", "b", "c", "d", "e"] });
    const report = await replayDeadLetters(await open(world), {
      max: 2,
      execute: true,
    });
    expect(report.moved).toBe(2);
    expect(world.queues.get("app-record-dlq")).toHaveLength(3);
  });

  it("a send SQS refuses leaves every message in the dead-letter queue and deletes nothing", async () => {
    for (const world of [
      fakeSqs({ sendFails: true }),
      fakeSqs({ sendRejects: true }),
    ]) {
      const report = await replayDeadLetters(await open(world), {
        max: 100,
        execute: true,
      });
      expect(report.moved).toBe(0);
      expect(report.failure).toBeDefined();
      expect(world.queues.get("app-record-dlq")).toHaveLength(3);
      expect(world.queues.get("app-record")).toEqual([]);
      expect(world.calls.map((c) => c.target)).not.toContain(
        "DeleteMessageBatch",
      );
      // Released at once, not left invisible for the lease time.
      expect(world.queues.get("app-record-dlq")?.every((m) => !m.hidden)).toBe(
        true,
      );
    }
  });

  it("counts messages it sent but could not delete as duplicates", async () => {
    const world = fakeSqs({ deleteFails: true });
    const report = await replayDeadLetters(await open(world), {
      max: 100,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(report.duplicated).toBe(3);
    expect(world.queues.get("app-record")).toHaveLength(3);
  });

  it("sends a FIFO message with its own group and a fresh deduplication id", async () => {
    const body = JSON.stringify({
      topic: "record",
      message: { key: "evt-1", body: {}, groupKey: "issue-9" },
    });
    const world = fakeSqs({ fifo: true, bodies: [body] });
    await replayDeadLetters(await open(world, true), {
      max: 10,
      execute: true,
    });
    const send = world.calls.find((c) => c.target === "SendMessageBatch");
    const entry = (
      send?.input.Entries as Record<string, string>[] | undefined
    )?.[0];
    expect(entry?.MessageGroupId).toBe("issue-9");
    expect(entry?.MessageDeduplicationId).toMatch(/^replay-.+-id-0$/);
    expect(entry?.MessageDeduplicationId).not.toBe("evt-1");
    expect(world.queues.get("app-record-dlq.fifo")).toEqual([]);
  });

  it("keeps a FIFO message it cannot place in a group in the dead-letter queue", async () => {
    const world = fakeSqs({ fifo: true, bodies: ["not json"] });
    const report = await replayDeadLetters(await open(world, true), {
      max: 10,
      execute: true,
    });
    expect(report.moved).toBe(0);
    expect(report.returned).toBe(1);
    expect(world.queues.get("app-record-dlq.fifo")).toHaveLength(1);
  });

  it("fails with fixed text when the queue does not exist, naming no credential", async () => {
    const world = fakeSqs({});
    await expect(
      createSqsDeadLetterSource({
        region: "eu-west-1",
        credentials,
        sourceName: "app-missing",
        deadLetterName: "app-missing-dlq",
        fetch: world.fetcher,
        sleep: async () => {},
      }),
    ).rejects.toThrow(
      /^SQS GetQueueUrl failed \(HTTP 400 AWS\.SimpleQueueService\.NonExistentQueue\)$/,
    );
  });
});
