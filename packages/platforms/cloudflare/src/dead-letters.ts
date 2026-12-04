import type { Logger } from "@moriyoshi/errtraq-core/runtime";
import type { WorkerEnv } from "./env.js";
import { DEAD_LETTER_BINDING_PREFIX } from "./stack.js";

/**
 * What a Worker can see of a queue it holds a producer binding to: `metrics()` of the Queues
 * binding (backlog count and bytes, and the oldest message's timestamp). It reads no message, so
 * the check cannot disturb a replay or a retention clock.
 */
export interface DeadLetterBinding {
  metrics(): Promise<{
    backlogCount?: unknown;
    backlogBytes?: unknown;
    oldestMessageTimestamp?: unknown;
  }>;
}
const isBinding = (value: unknown): value is DeadLetterBinding =>
  !!value &&
  typeof value === "object" &&
  typeof (value as { metrics?: unknown }).metrics === "function";

/**
 * The dead-letter bindings of a Worker's `env`, keyed by the physical queue they belong to
 * (`ERRTRAQ_DLQ_ARCHIVE_PROJECT` is `archive_project`). Only the cron Worker is given them.
 */
export function deadLetterBindings(
  env: WorkerEnv,
): Record<string, DeadLetterBinding> {
  return Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) =>
      name.startsWith(DEAD_LETTER_BINDING_PREFIX) && isBinding(value)
        ? [[name.slice(DEAD_LETTER_BINDING_PREFIX.length).toLowerCase(), value]]
        : [],
    ),
  );
}

export interface DeadLetterCheck {
  /** Queues whose dead-letter queue holds messages. */
  nonEmpty: string[];
  /** Queues whose depth could not be read. */
  unreadable: string[];
}
/**
 * Log an error naming each queue whose dead-letter queue is not empty, and stay quiet about an
 * empty one. A queue whose depth cannot be read is logged too, as an error: a check that silently
 * sees nothing is no check. Never throws, so it cannot fail the cron job that carries it.
 */
export async function checkDeadLetters(
  bindings: Readonly<Record<string, DeadLetterBinding>>,
  log: Pick<Logger, "error">,
): Promise<DeadLetterCheck> {
  const result: DeadLetterCheck = { nonEmpty: [], unreadable: [] };
  for (const [queue, binding] of Object.entries(bindings).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    try {
      const metrics = await binding.metrics();
      const backlog = metrics.backlogCount;
      if (typeof backlog !== "number" || !Number.isFinite(backlog))
        throw new Error("no backlog count");
      if (backlog <= 0) continue;
      result.nonEmpty.push(queue);
      log.error("Dead-letter queue is not empty", {
        queue,
        backlog,
        ...(typeof metrics.backlogBytes === "number"
          ? { backlogBytes: metrics.backlogBytes }
          : {}),
        ...(typeof metrics.oldestMessageTimestamp === "number"
          ? { oldestMessageTimestamp: metrics.oldestMessageTimestamp }
          : {}),
        action: "inspect and replay with `errtraq queue replay-dlq`",
      });
    } catch {
      result.unreadable.push(queue);
      log.error("Dead-letter queue depth could not be read", { queue });
    }
  }
  return result;
}
