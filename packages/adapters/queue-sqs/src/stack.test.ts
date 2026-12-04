import {
  deriveDeployment,
  resolveStack,
  type StackConfig,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import alerts from "../../../../stacks/aws-dynamodb-alerts.js";
import { sqsQueue } from "./stack.js";

describe("sqsQueue archive.project settings", () => {
  it("gives the per-topic archive queue its own visibility, batch size and concurrency", () => {
    const { infra } = sqsQueue({ mode: "per-topic" });
    expect(infra.topics?.routes["archive.project"].physical).toBe(
      "archive_project",
    );
    expect(infra.topics?.settings?.archive_project).toEqual({
      visibilityTimeoutSec: 1800,
      batchSize: 1,
      maxConcurrency: 5,
      dlq: { enabled: true, maxReceiveCount: 5 },
    });
    expect(infra.topics?.settings?.ingest).toMatchObject({
      visibilityTimeoutSec: 180,
      batchSize: 10,
    });
  });
  it("applies the archive overrides and leaves the shared mode untouched", () => {
    const tuned = sqsQueue({
      mode: "per-topic",
      archiveVisibilityTimeoutSec: 600,
      archiveMaxConcurrency: 2,
    });
    expect(tuned.infra.topics?.settings?.archive_project).toMatchObject({
      visibilityTimeoutSec: 600,
      maxConcurrency: 2,
    });
    const shared = sqsQueue({});
    expect(shared.infra.topics?.settings?.shared).toMatchObject({
      visibilityTimeoutSec: 180,
      batchSize: 10,
    });
  });
});

describe("sqsQueue notifications dead-letter queue", () => {
  const notificationsQueue = (queue: ReturnType<typeof sqsQueue>) => {
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(alerts)),
      queue,
    } as StackConfig);
    const view = deriveDeployment(stack);
    const inputs = stack.queue.infra.inputs(stack.queue.config, view) as {
      physical_queues: Record<string, { dlq_enabled: boolean }>;
    };
    return inputs.physical_queues;
  };
  it("has a dead-letter queue by default, which the module alarms on", () => {
    // The module raises one `dlq-messages` alarm per dlq_enabled queue (the tftest checks that),
    // so a queue with `dlq_enabled` here has its depth alarm too.
    expect(
      notificationsQueue(sqsQueue({ mode: "per-topic" })).notifications,
    ).toMatchObject({ dlq_enabled: true });
  });
  it("has none when the stack turns dead-lettering off, and then there is no alarm to miss", () => {
    expect(
      notificationsQueue(sqsQueue({ mode: "per-topic", dlq: false }))
        .notifications,
    ).toMatchObject({ dlq_enabled: false });
  });
});
