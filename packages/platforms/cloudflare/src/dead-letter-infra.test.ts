import {
  deriveDeployment,
  isOutputRef,
  resolveStack,
  type StackConfig,
} from "@moriyoshi/errtraq-core";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { describe, expect, it } from "vitest";
import shared from "../../../../stacks/cloudflare.js";
import alerts from "../../../../stacks/cloudflare-alerts.js";

const inputsOf = (stack: StackConfig) =>
  stack.platform.infra.inputs(
    stack.platform.config,
    deriveDeployment(stack),
  ) as {
    functions: Record<string, { queues: Record<string, unknown> }>;
  };
const deadLetterBindings = (queues: Record<string, unknown>) =>
  Object.keys(queues).filter((name) => name.startsWith("ERRTRAQ_DLQ_"));

describe("Cloudflare dead-letter bindings", () => {
  it("gives the cron Worker one producer binding per dead-letter queue, notifications included, and nobody else", () => {
    const stack = resolveStack(alerts);
    const { functions } = inputsOf(stack);
    const cron = Object.entries(functions).filter(([id]) => id === "cron");
    expect(cron).toHaveLength(1);
    const queues = cron[0]?.[1].queues ?? {};
    expect(deadLetterBindings(queues).sort()).toEqual([
      "ERRTRAQ_DLQ_INGEST",
      "ERRTRAQ_DLQ_NOTIFICATIONS",
    ]);
    const notifications = queues.ERRTRAQ_DLQ_NOTIFICATIONS;
    expect(isOutputRef(notifications)).toBe(true);
    expect(notifications).toMatchObject({
      selection: "queue",
      name: "queues",
      path: ["notifications", "dlq_name"],
    });
    for (const [id, fn] of Object.entries(functions))
      if (id !== "cron") expect(deadLetterBindings(fn.queues), id).toEqual([]);
  });
  it("binds the shared queue's dead-letter queue in a shared stack", () => {
    const { functions } = inputsOf(resolveStack(shared));
    expect(deadLetterBindings(functions.cron?.queues ?? {})).toEqual([
      "ERRTRAQ_DLQ_SHARED",
    ]);
  });
  it("binds nothing when the queues have no dead-letter queue", () => {
    const stack = resolveStack({
      ...Object.fromEntries(Object.entries(shared)),
      queue: cloudflareQueue({
        accountId: "0123456789abcdef0123456789abcdef",
        dlq: false,
      }),
    } as StackConfig);
    const { functions } = inputsOf(stack);
    for (const fn of Object.values(functions))
      expect(deadLetterBindings(fn.queues)).toEqual([]);
  });
  it("asks the queues module for the pull consumer the replay command needs, unless turned off", () => {
    const withQueue = (queue: StackConfig["queue"]) =>
      resolveStack({
        ...Object.fromEntries(Object.entries(shared)),
        queue,
      } as StackConfig);
    const account = "0123456789abcdef0123456789abcdef";
    const dlqPull = (queue: StackConfig["queue"]) => {
      const stack = withQueue(queue);
      return stack.queue.infra.inputs(
        stack.queue.config,
        deriveDeployment(stack),
      ).dlq_pull;
    };
    expect(dlqPull(cloudflareQueue({ accountId: account }))).toBe(true);
    expect(
      dlqPull(cloudflareQueue({ accountId: account, dlqPull: false })),
    ).toBe(false);
  });
});
