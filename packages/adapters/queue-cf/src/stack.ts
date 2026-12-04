import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  type InfraDescriptor,
  mapTopicRoutes,
  out,
  type RoutedTopic,
  stackValue,
  type TopicMapping,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import { CF_MAX_DELAY_SEC, CF_QUEUE_MAX_BYTES } from "./constants.js";

export { CF_QUEUE_MAX_BYTES } from "./constants.js";

export const configSchema = z.strictObject({
  /** Cloudflare account that owns the queues (32 lowercase hexadecimal characters). */
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  /** Restricts where the queues run and store data. */
  jurisdiction: z.enum(["eu", "fedramp"]).optional(),
  mode: z.enum(["shared", "per-topic"]).default("shared"),
  /** Messages per consumer invocation (1 to 100). */
  batchSize: z.number().int().min(1).max(100).default(10),
  /** Longest wait to fill a batch (0 to 60 s). */
  maxBatchWaitSec: z.number().int().min(0).max(60).default(5),
  /** Concurrent consumer invocations; unset lets Cloudflare scale. */
  maxConcurrency: z.number().int().min(1).max(250).optional(),
  /**
   * Total deliveries of one message before it is dead-lettered. Cloudflare counts retries
   * (`max_retries`), so the module is given this value minus one (at most 100 retries).
   */
  maxDeliveryAttempts: z.number().int().min(1).max(101).default(5),
  /** Default delay before a retried message is redelivered; per-retry delays override it. */
  retryDelaySec: z.number().int().min(0).max(CF_MAX_DELAY_SEC).optional(),
  /** Create a dead-letter queue per queue. Without one, an exhausted message is deleted. */
  dlq: z.boolean().default(true),
  /**
   * Attach an HTTP pull consumer to each dead-letter queue, which is what lets
   * `errtraq queue replay-dlq` read it through the Queues API (it reads nothing by itself).
   */
  dlqPull: z.boolean().default(true),
  /** Retention of dead-lettered messages (60 to 1209600 s; above a day needs a paid plan). */
  dlqRetentionSec: z.number().int().min(60).max(1_209_600).optional(),
});
export type Config = z.input<typeof configSchema>;
type ResolvedConfig = z.output<typeof configSchema>;
/** Runtime binding name of the queue producer binding for a physical queue key. */
export const queueBindingName = (key: string) =>
  `ERRTRAQ_QUEUE_${key.toUpperCase()}`;
export const manifest: AdapterManifest = {
  id: "queue-cf",
  kind: "queue",
  configSchema,
  runtimes: ["workers"],
  requires: [],
  capabilities: {
    delivery: "push",
    maxBytes: CF_QUEUE_MAX_BYTES,
    delay: true,
    dlq: true,
    visibilityTimeout: false,
    // Cloudflare Queues gives no ordering guarantee: grouped record mode is never selectable.
    grouping: "none",
  },
};
function descriptor(config: ResolvedConfig): InfraDescriptor<Config> {
  const physical: Record<
    Exclude<RoutedTopic, "record">,
    string
  > = config.mode === "shared"
    ? {
        ingest: "shared",
        "archive.project": "shared",
        notifications: "shared",
      }
    : {
        ingest: "ingest",
        "archive.project": "archive_project",
        notifications: "notifications",
      };
  const keys = [...new Set(Object.values(physical))];
  // The archive worker runs one project per message against its own time budget, so its queue
  // delivers one message at a time (the SQS descriptor does the same).
  const archiveQueue = (key: string) =>
    config.mode === "per-topic" && key === physical["archive.project"];
  const bindings: Binding[] = keys.map((key) => ({
    name: queueBindingName(key),
    kind: "platform",
    platformType: "queue",
    purpose: key,
    capabilities: ["produce"],
    value: out("queues", key, "name"),
  }));
  const topics: TopicMapping = {
    mode: config.mode,
    // No `record` route: Cloudflare Queues cannot provide per-key serial delivery.
    routes: mapTopicRoutes((topic) => {
      const key = physical[topic as Exclude<RoutedTopic, "record">];
      return { physical: key, producerBinding: queueBindingName(key) };
    }),
    settings: Object.fromEntries(
      keys.map((key) => [
        key,
        {
          batchSize: archiveQueue(key) ? 1 : config.batchSize,
          ...(config.maxConcurrency === undefined
            ? {}
            : { maxConcurrency: config.maxConcurrency }),
          dlq: config.dlq
            ? { enabled: true, maxReceiveCount: config.maxDeliveryAttempts }
            : { enabled: false },
          // Validated by the Workers platform's queueTriggerExtrasSchema; the platform's worker-app
          // module attaches the consumer from these settings (it owns the script).
          extras: {
            maxBatchWaitSec: config.maxBatchWaitSec,
            maxDeliveryAttempts: config.maxDeliveryAttempts,
            ...(config.retryDelaySec === undefined
              ? {}
              : { retryDelaySec: config.retryDelaySec }),
          },
        },
      ]),
    ),
  };
  return {
    module: {
      provider: "cloudflare",
      component: "queues",
      outputs: { queues: { map: { map: "string" } } },
    },
    inputs: (_config, deployment) => ({
      name: stackValue("name"),
      account_id: config.accountId,
      jurisdiction: config.jurisdiction ?? null,
      dlq_retention_sec: config.dlqRetentionSec ?? null,
      dlq_pull: config.dlqPull,
      // No consumer_script_name: the Workers platform attaches the consumers in its worker-app
      // module, beside the script (a consumer needs an existing script, and this module cannot
      // depend on the platform without a module cycle).
      physical_queues: Object.fromEntries(
        [
          ...new Set(
            deployment.triggers.flatMap((trigger) =>
              trigger.kind === "queue" ? [trigger.physical] : [],
            ),
          ),
        ].map((key) => [
          key,
          {
            batch_size: archiveQueue(key) ? 1 : config.batchSize,
            max_batch_timeout_sec: config.maxBatchWaitSec,
            max_concurrency: config.maxConcurrency ?? null,
            max_retries: config.maxDeliveryAttempts - 1,
            retry_delay_sec: config.retryDelaySec ?? null,
            dlq_enabled: config.dlq,
          },
        ]),
      ),
    }),
    resources: Object.fromEntries(
      keys.map((key) => [key, out("queues", key, "name")]),
    ),
    // A Worker either has the queue binding or not: every capability is whole-binding access.
    capabilities: Object.fromEntries(
      ["produce", "consume"].map((capability) => [
        capability,
        Object.fromEntries(keys.map((key) => [key, null])),
      ]),
    ),
    bindings,
    topics,
  };
}
/** Default shared descriptor; the helper specializes it to the chosen config. */
export const infra: InfraDescriptor<Config> = descriptor(
  configSchema.parse({ accountId: "0".repeat(32) }),
);
export function cloudflareQueue(config: Config): AdapterSelection<Config> {
  const parsed = configSchema.parse(config);
  return {
    manifest,
    infra: descriptor(parsed),
    config: parsed,
    runtimeModule: "@moriyoshi/errtraq-queue-cf/runtime",
  };
}
