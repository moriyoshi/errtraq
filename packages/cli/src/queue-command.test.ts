import { resolveStack, type StackConfig } from "@moriyoshi/errtraq-core";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { describe, expect, it, vi } from "vitest";
import aws from "../../../stacks/aws-dynamodb.js";
import awsAlerts from "../../../stacks/aws-dynamodb-alerts.js";
import cloudflare from "../../../stacks/cloudflare.js";
import cloudflareAlerts from "../../../stacks/cloudflare-alerts.js";
import gcpAlerts from "../../../stacks/gcp-firestore-alerts.js";
import local from "../../../stacks/local.js";
import localNats from "../../../stacks/local-nats.js";
import type { DeadLetterSource } from "./dlq-replay.js";
import {
  cloudflareNames,
  parseReplayArgs,
  pubsubNames,
  resolveReplayTarget,
  runQueueCommand,
  sqsNames,
} from "./queue-command.js";

vi.hoisted(() => {
  process.env.ERRTRAQ_GCP_PROJECT = "example-project";
  process.env.ERRTRAQ_GCP_REGION = "europe-west1";
});
const resolved = (stack: unknown) => resolveStack(stack as StackConfig);
const awsStack = resolved(awsAlerts);
const gcpStack = resolved(gcpAlerts);
const cloudflareStack = resolved(cloudflareAlerts);

describe("queue replay-dlq arguments", () => {
  it("parses the documented flags", () => {
    expect(
      parseReplayArgs(["--stack", "s.ts", "--queue", "notifications"]),
    ).toEqual({
      stack: "s.ts",
      queue: "notifications",
      max: 1000,
      execute: false,
    });
    expect(
      parseReplayArgs([
        "--stack",
        "s.ts",
        "--queue",
        "ingest",
        "--max",
        "25",
        "--execute",
      ]),
    ).toMatchObject({ max: 25, execute: true });
  });
  it("rejects a missing, repeated, unknown or malformed flag", () => {
    for (const args of [
      ["--queue", "ingest"],
      ["--stack", "s.ts"],
      ["--stack", "s.ts", "--queue", "ingest", "--queue", "record"],
      ["--stack", "s.ts", "--queue", "ingest", "--force"],
      ["--stack", "s.ts", "--queue", "ingest", "--execute", "--execute"],
      ["--stack", "s.ts", "--queue", "ingest", "--max", "0"],
      ["--stack", "s.ts", "--queue", "ingest", "--max", "ten"],
      ["--stack", "s.ts", "--queue", "ingest", "--max", "1.5"],
    ])
      expect(() => parseReplayArgs(args)).toThrow();
  });
});

describe("resolving the queue to replay", () => {
  it("maps the notifications topic to the shared physical queue of a shared stack", () => {
    const target = resolveReplayTarget(awsStack, "notifications");
    expect(target).toMatchObject({
      adapter: "queue-sqs",
      physical: expect.any(String),
    });
    expect(target.topics).toContain("notifications");
    expect(sqsNames(target).deadLetterName).toBe(
      `${awsStack.name}-${target.physical}-dlq`,
    );
  });
  it("accepts a physical key as well as a topic", () => {
    const byTopic = resolveReplayTarget(awsStack, "ingest");
    expect(resolveReplayTarget(awsStack, byTopic.physical).physical).toBe(
      byTopic.physical,
    );
  });
  it("names the notifications queue of a per-topic stack, and the FIFO record queue", () => {
    const perTopic = resolveReplayTarget(cloudflareStack, "notifications");
    expect(perTopic.physical).toBe("notifications");
    expect(cloudflareNames(perTopic)).toEqual({
      sourceName: `${cloudflareStack.name}-notifications`,
      deadLetterName: `${cloudflareStack.name}-notifications-dlq`,
    });
    const target = {
      adapter: "queue-sqs",
      stackName: "app",
      physical: "record",
      topics: ["record"],
      config: {},
    };
    expect(sqsNames(target)).toEqual({
      sourceName: "app-record.fifo",
      deadLetterName: "app-record-dlq.fifo",
    });
    expect(cloudflareNames({ ...target, physical: "archive_project" })).toEqual(
      {
        sourceName: "app-archive-project",
        deadLetterName: "app-archive-project-dlq",
      },
    );
    expect(pubsubNames(target, "example-project")).toEqual({
      topic: "projects/example-project/topics/app-record",
      subscription: "projects/example-project/subscriptions/app-record-dlq",
    });
  });
  it("resolves the Pub/Sub and Cloudflare stacks", () => {
    expect(resolveReplayTarget(gcpStack, "notifications").adapter).toBe(
      "queue-pubsub",
    );
    expect(resolveReplayTarget(cloudflareStack, "notifications").adapter).toBe(
      "queue-cf",
    );
  });
  it("refuses a queue that is not deployed, listing the ones that are", () => {
    expect(() => resolveReplayTarget(resolved(aws), "nonesuch")).toThrow(
      /No queue nonesuch in this stack; the deployed queues are/,
    );
    // Cloudflare cannot serialize per key: there is no record queue there.
    expect(() => resolveReplayTarget(resolved(cloudflare), "record")).toThrow(
      /No queue record/,
    );
  });
  it("refuses a queue whose dead-letter queue is off", () => {
    const noDlq = resolveStack({
      ...Object.fromEntries(Object.entries(aws)),
      queue: sqsQueue({ dlq: false }),
    } as StackConfig);
    expect(() => resolveReplayTarget(noDlq, "ingest")).toThrow(
      /has no dead-letter queue/,
    );
  });
});

function fakeSource(report: { count: number }) {
  const source: DeadLetterSource<string> = {
    description: "fake: dlq -> main",
    batchSize: 10,
    peek: vi.fn(async () => ({ count: report.count, exact: true })),
    lease: vi.fn(async () => []),
    resend: vi.fn(async () => ({ sent: [], failed: [] })),
    remove: vi.fn(async () => 0),
    release: vi.fn(async () => undefined),
  };
  return source;
}
describe("errtraq queue replay-dlq", () => {
  const loadStack = async () => ({ stack: awsStack });
  it("a dry run reports the queue and the count and changes nothing", async () => {
    const source = fakeSource({ count: 4 });
    const result = await runQueueCommand(
      ["replay-dlq", "--stack", "s.ts", "--queue", "notifications"],
      {},
      {
        loadStack,
        createSource: async () => ({
          source: source as DeadLetterSource<unknown>,
        }),
      },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("notifications");
    expect(result.output).toContain("fake: dlq -> main");
    expect(result.output).toContain("4 dead-lettered messages would be moved");
    expect(result.output).toContain("Nothing was changed");
    expect(source.lease).not.toHaveBeenCalled();
    expect(source.resend).not.toHaveBeenCalled();
    expect(source.remove).not.toHaveBeenCalled();
  });
  it("--execute drives the lease, send and removal and closes the source", async () => {
    const source = fakeSource({ count: 0 });
    const close = vi.fn(async () => undefined);
    const result = await runQueueCommand(
      ["replay-dlq", "--stack", "s.ts", "--queue", "ingest", "--execute"],
      {},
      {
        loadStack,
        createSource: async () => ({
          source: source as DeadLetterSource<unknown>,
          close,
        }),
      },
    );
    expect(result.output).toContain("Moved 0 messages");
    expect(source.lease).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
  it("exits non-zero when the run stopped early", async () => {
    const source = fakeSource({ count: 0 });
    source.lease = vi.fn(async () => {
      throw new Error("boom: credential-text");
    });
    const result = await runQueueCommand(
      ["replay-dlq", "--stack", "s.ts", "--queue", "ingest", "--execute"],
      {},
      {
        loadStack,
        createSource: async () => ({
          source: source as DeadLetterSource<unknown>,
        }),
      },
    );
    expect(result.ok).toBe(false);
    expect(result.output).not.toContain("credential-text");
  });
  it("needs a Cloudflare API token and never prints one", async () => {
    await expect(
      runQueueCommand(
        ["replay-dlq", "--stack", "s.ts", "--queue", "notifications"],
        {},
        { loadStack: async () => ({ stack: cloudflareStack }) },
      ),
    ).rejects.toThrow(/Set CLOUDFLARE_API_TOKEN/);
  });
  it("refuses an in-process queue, which keeps nothing to replay", async () => {
    await expect(
      runQueueCommand(
        ["replay-dlq", "--stack", "s.ts", "--queue", "ingest"],
        {},
        { loadStack: async () => ({ stack: resolved(local) }) },
      ),
    ).rejects.toThrow(/has no dead-letter queue/);
  });
  it("connects to NATS with the credential from the environment and closes it", async () => {
    const close = vi.fn(async () => undefined);
    const connectJetStream = vi.fn(async () => ({ close }));
    const createNatsDeadLetterReplay = vi.fn(() => fakeSource({ count: 2 }));
    const result = await runQueueCommand(
      ["replay-dlq", "--stack", "s.ts", "--queue", "record"],
      {},
      {
        loadStack: async () => ({ stack: resolved(localNats) }),
        loadNats: async () => ({
          connectJetStream,
          createNatsDeadLetterReplay,
        }),
      },
    );
    expect(result.output).toContain("2 dead-lettered messages would be moved");
    expect(connectJetStream).toHaveBeenCalledWith(
      expect.objectContaining({ auth: "none" }),
    );
    expect(createNatsDeadLetterReplay).toHaveBeenCalledWith(
      expect.objectContaining({ physical: "record", grouped: true }),
    );
    expect(close).toHaveBeenCalled();
  });
  it("rejects an unknown subcommand", async () => {
    await expect(runQueueCommand(["purge"], {}, { loadStack })).rejects.toThrow(
      /Usage: errtraq queue replay-dlq/,
    );
  });
});
