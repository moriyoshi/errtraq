import {
  MemoryActiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import { createHandler } from "./app.js";
import {
  checkDeadLetters,
  type DeadLetterBinding,
  deadLetterBindings,
} from "./dead-letters.js";
import { deadLetterBindingName } from "./stack.js";

const binding = (backlogCount: unknown, extra: object = {}) =>
  ({
    metrics: vi.fn(async () => ({ backlogCount, ...extra })),
  }) satisfies DeadLetterBinding;
const logger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

describe("dead-letter bindings", () => {
  it("names the binding after the physical queue and finds it again in env", () => {
    expect(deadLetterBindingName("archive_project")).toBe(
      "ERRTRAQ_DLQ_ARCHIVE_PROJECT",
    );
    const queue = binding(0);
    expect(
      deadLetterBindings({
        ERRTRAQ_DLQ_ARCHIVE_PROJECT: queue,
        // The producer binding of the source queue and plain variables are not dead-letter queues.
        ERRTRAQ_QUEUE_SHARED: { send() {} },
        ERRTRAQ_DLQ_BOGUS: "text",
        OTHER: queue,
      }),
    ).toEqual({ archive_project: queue });
  });
});

describe("dead-letter depth check", () => {
  it("logs an error naming the queue when its dead-letter queue is not empty", async () => {
    const log = logger();
    const result = await checkDeadLetters(
      {
        notifications: binding(3, {
          backlogBytes: 900,
          oldestMessageTimestamp: 1_700_000_000_000,
        }),
      },
      log,
    );
    expect(result).toEqual({ nonEmpty: ["notifications"], unreadable: [] });
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      "Dead-letter queue is not empty",
      expect.objectContaining({
        queue: "notifications",
        backlog: 3,
        backlogBytes: 900,
        oldestMessageTimestamp: 1_700_000_000_000,
      }),
    );
  });
  it("stays quiet when every dead-letter queue is empty", async () => {
    const log = logger();
    const result = await checkDeadLetters(
      { shared: binding(0), notifications: binding(0) },
      log,
    );
    expect(result).toEqual({ nonEmpty: [], unreadable: [] });
    expect(log.error).not.toHaveBeenCalled();
  });
  it("names only the queues that hold messages, in a stable order", async () => {
    const log = logger();
    await checkDeadLetters(
      {
        notifications: binding(1),
        ingest: binding(0),
        archive_project: binding(2),
      },
      log,
    );
    expect(log.error.mock.calls.map((call) => call[1].queue)).toEqual([
      "archive_project",
      "notifications",
    ]);
  });
  it("reports a depth it cannot read instead of passing silently, and never throws", async () => {
    const log = logger();
    const broken = {
      metrics: async () => {
        throw new Error("binding has no metrics()");
      },
    };
    const result = await checkDeadLetters(
      { shared: broken, notifications: binding("many") },
      log,
    );
    expect(result).toEqual({
      nonEmpty: [],
      unreadable: ["notifications", "shared"],
    });
    expect(log.error).toHaveBeenCalledWith(
      "Dead-letter queue depth could not be read",
      { queue: "shared" },
    );
  });
});

describe("the bundle-cleanup tick", () => {
  const cron = (deadLetters: Record<string, DeadLetterBinding> | undefined) => {
    const log = logger();
    const handler = createHandler({
      roles: ["cron"],
      http: [],
      adapters: {
        store: new MemoryActiveStore(),
        blob: new MemoryBlobStore(),
        queue: new MemoryQueue(),
        kv: new MemoryKV(),
      },
      logger: log,
      ...(deadLetters ? { deadLetters } : {}),
    });
    return { handler, log };
  };
  it("logs the non-empty dead-letter queue and still completes", async () => {
    const { handler, log } = cron({
      shared: binding(0),
      notifications: binding(2),
    });
    await expect(
      handler.scheduled({ cron: "*/15 * * * *" }),
    ).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      "Dead-letter queue is not empty",
      expect.objectContaining({ queue: "notifications", backlog: 2 }),
    );
  });
  it("is quiet on an empty dead-letter queue", async () => {
    const { handler, log } = cron({ shared: binding(0) });
    await handler.scheduled({ cron: "*/15 * * * *" });
    expect(log.error).not.toHaveBeenCalled();
  });
  it("checks only on bundle-cleanup, not on the other jobs", async () => {
    const queue = binding(5);
    const { handler } = cron({ shared: queue });
    await handler.scheduled({ cron: "*/5 * * * *" });
    expect(queue.metrics).not.toHaveBeenCalled();
    await handler.scheduled({ cron: "*/15 * * * *" });
    expect(queue.metrics).toHaveBeenCalledTimes(1);
  });
  it("a Worker given no dead-letter queue checks nothing", async () => {
    const { handler, log } = cron(undefined);
    await handler.scheduled({ cron: "*/15 * * * *" });
    expect(log.error).not.toHaveBeenCalled();
  });
});
