import {
  type ActiveStore,
  type AuthSettings,
  type BatchHandler,
  type BlobStore,
  type Clock,
  ConsumerService,
  CRON_JOBS,
  type CronHandler,
  createCronHandler,
  createErasureHost,
  createLeaseHolder,
  createSubjectRuntime,
  cronJobRole,
  FUNCTION_CRON_JOBS,
  type FunctionRole,
  IngestService,
  type KV,
  type Logger,
  type Queue,
  type RateRejectionConfig,
  releaseReader,
  type SecretSource,
  type SubjectIndexStackConfig,
  toTimestamp,
} from "@moriyoshi/errtraq-core/runtime";
import { createApiApp, createIngestApp } from "@moriyoshi/errtraq-http";
import { Hono } from "hono";
import { HEALTH_ROUTE } from "./stack.js";

/** The subset of a Workers `MessageBatch` the queue adapter's bridge reads and acts on. */
export interface QueueBatchLike {
  readonly queue: string;
  readonly messages: readonly unknown[];
}
/** The subset of a Workers `ScheduledController` the cron dispatch reads. */
export interface ScheduledControllerLike {
  /** The cron expression that fired, exactly as configured on the script. */
  readonly cron: string;
  readonly scheduledTime?: number;
}
export interface WorkerHandler {
  fetch(request: Request): Promise<Response>;
  queue(batch: QueueBatchLike): Promise<void>;
  scheduled(controller: ScheduledControllerLike): Promise<void>;
}
export interface HandlerOptions {
  roles: readonly FunctionRole[];
  http: readonly FunctionRole[];
  rateRejection?: RateRejectionConfig;
  rateLimit?: number | null;
  adapters: {
    store?: ActiveStore;
    blob?: BlobStore;
    queue?: Queue;
    kv?: KV;
  };
  /**
   * The stack's `subjectIndex` section (M4k3): the API serves `erasure-requests`, the consumer
   * suppresses and indexes, and the cron role runs the `erasure-worker` job. Needs `secretSource`.
   */
  subjectIndex?: SubjectIndexStackConfig;
  /** Reads the peppers and the suppression secret of `subjectIndex` (the Worker's own secrets). */
  secretSource?: Pick<SecretSource, "read">;
  /** Wall-clock budget of a scheduled invocation; the erasure worker stops starting work at 60% of it. */
  invocationTimeoutMs?: number;
  /** Public ingest URL for the DSNs of the key list (`ERRTRAQ_PUBLIC_INGEST_URL`). */
  ingestUrl?: string;
  /** Configured public origin of the API, for `Link` headers and permalinks. */
  publicApiUrl?: string;
  /** Sign-in settings (OIDC Bearer JWT, errtraq-signed JWTs, signed proxy assertions); none refuses every API call. */
  auth?: AuthSettings;
  clock?: Clock;
  logger?: Logger;
  cronHandler?: CronHandler;
}
const consoleLogger: Logger = {
  debug: () => {},
  info: (message, fields) => console.info(message, fields ?? ""),
  warn: (message, fields) => console.warn(message, fields ?? ""),
  error: (message, fields) => console.error(message, fields ?? ""),
};
/** Share successful initialization while allowing the next request to retry a failure. */
export function retryableInitialization<T>(
  initialize: () => Promise<T>,
): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () =>
    (pending ??= Promise.resolve()
      .then(initialize)
      .catch((error) => {
        pending = undefined;
        throw error;
      }));
}
/** The cron budget when the script sets no limit: a scheduled invocation may run for minutes. */
export const DEFAULT_CRON_BUDGET_MS = 300_000;
/**
 * The three handlers of one Worker. `fetch` serves the ingest and API apps (they authenticate DSN
 * keys and tokens) and a health route; `queue` hands the original `MessageBatch` to the queue
 * adapter, which acknowledges or retries each message itself; `scheduled` runs the cron jobs
 * this Worker hosts whose schedule fired. A role the Worker does not have is simply unserved.
 */
export function createHandler(options: HandlerOptions): WorkerHandler {
  const { roles, adapters } = options;
  if (roles.includes("archive") || roles.includes("record"))
    // TODO(M6k5): the archive role arrives with the native archive store; grouped recording is
    // never available on Cloudflare Queues (no ordering).
    throw new Error(
      `The ${roles.includes("archive") ? "archive" : "record"} role is not supported on Cloudflare`,
    );
  const clock = options.clock ?? { now: () => toTimestamp(new Date()) };
  const log = options.logger ?? consoleLogger;
  const app = new Hono({ strict: false });
  app.get(HEALTH_ROUTE, (c) => c.json({ status: "ok" }));
  if (options.http.includes("ingest")) {
    if (!adapters.store || !adapters.blob || !adapters.queue || !adapters.kv)
      throw new Error("Ingest adapters are missing");
    // No URL-level CORS layer sits in front of a Worker: the app adds the SDK headers itself.
    app.route(
      "/",
      createIngestApp(
        new IngestService({
          store: adapters.store,
          rateLimit: options.rateLimit,
          blobs: adapters.blob,
          queue: adapters.queue.producer,
          kv: adapters.kv,
          clock,
          logger: log,
        }),
        log,
      ),
    );
  }
  const needsSubjects = roles.some((role) =>
    ["api", "consumer"].includes(role),
  );
  const subjects = (() => {
    const config = options.subjectIndex;
    if (!config) return undefined;
    const ready =
      options.secretSource && adapters.store && adapters.blob && adapters.kv;
    if (!ready) {
      if (needsSubjects)
        throw new Error(
          "The subject index adapters or secret source are missing",
        );
      return undefined;
    }
    return createSubjectRuntime({
      config,
      secrets: options.secretSource as Pick<SecretSource, "read">,
      store: adapters.store as ActiveStore,
      blobs: adapters.blob as BlobStore,
      kv: adapters.kv as KV,
      clock,
      logger: log,
    });
  })();
  if (options.http.includes("api")) {
    if (!adapters.store || !adapters.blob)
      throw new Error("API adapters are missing");
    app.route(
      "/",
      createApiApp({
        store: adapters.store,
        blobs: adapters.blob,
        kv: adapters.kv,
        rateRejection: options.rateRejection,
        clock,
        logger: log,
        ...(subjects ? { erasure: subjects.service } : {}),
        ...(options.ingestUrl ? { ingestUrl: options.ingestUrl } : {}),
        ...(options.publicApiUrl ? { publicApiUrl: options.publicApiUrl } : {}),
        ...(options.auth ? { auth: options.auth } : {}),
      }),
    );
  }
  // Direct recording only: Cloudflare Queues gives no per-key ordering, so there is no `record` role.
  const consumer =
    roles.includes("consumer") && adapters.blob && adapters.store
      ? new ConsumerService({
          store: adapters.store,
          releases: releaseReader(adapters.store),
          blobs: adapters.blob,
          recordMode: "direct",
          rateRejection: options.rateRejection,
          kv: adapters.kv,
          queue: adapters.queue,
          logger: log,
          ...(subjects
            ? {
                suppression: subjects.suppression,
                subjects: { indexer: subjects.indexer, index: subjects.index },
              }
            : {}),
        })
      : undefined;
  // Without an archive the cron role hosts the erasure worker with a lease-only holder; the stack
  // only schedules the job there when it has a subject index.
  const erasureHost =
    subjects &&
    options.subjectIndex &&
    roles.includes("cron") &&
    adapters.store &&
    adapters.blob &&
    adapters.kv &&
    adapters.queue
      ? createErasureHost({
          config: options.subjectIndex,
          subjects,
          store: adapters.store,
          blobs: adapters.blob,
          kv: adapters.kv,
          queue: adapters.queue,
          leases: createLeaseHolder({
            store: adapters.store,
            blobs: adapters.blob,
            queue: adapters.queue.producer,
            logger: log,
            clock,
            invocationTimeoutMs:
              options.invocationTimeoutMs ?? DEFAULT_CRON_BUDGET_MS,
          }),
          logger: log,
          clock,
          invocationTimeoutMs:
            options.invocationTimeoutMs ?? DEFAULT_CRON_BUDGET_MS,
        })
      : undefined;
  const dispatch: BatchHandler = async (batch) => {
    const results: Awaited<ReturnType<BatchHandler>> = [];
    const ingest = batch.filter((delivery) => delivery.topic === "ingest");
    if (ingest.length)
      results.push(
        ...(consumer
          ? await consumer.handle(ingest)
          : ingest.map((delivery) => ({
              deliveryId: delivery.id,
              action: "retry" as const,
            }))),
      );
    // Other topics (notifications; archive.project until M6k5) have no consumer here: retry until
    // the dead-letter policy takes them.
    for (const delivery of batch)
      if (delivery.topic !== "ingest")
        results.push({ deliveryId: delivery.id, action: "retry" });
    return results;
  };
  // The jobs a function platform schedules without an archive.
  const hosted = roles.includes("cron")
    ? CRON_JOBS.filter(
        (job) =>
          cronJobRole(job, false) === "cron" &&
          (FUNCTION_CRON_JOBS.has(job.name) ||
            (job.name === "erasure-worker" && !!erasureHost)),
      )
    : [];
  const cron = options.cronHandler ?? defaultCron(options, log, erasureHost);
  return {
    fetch: async (request) => app.fetch(request),
    async queue(batch) {
      const push = adapters.queue?.push;
      if (!push || !consumer)
        // A throw retries the whole batch; a Worker without the consumer role is misdeployed.
        throw new Error("This Worker has no queue consumer");
      await push.handle(batch, dispatch);
    },
    async scheduled(controller) {
      const due = hosted.filter((job) => job.schedule === controller.cron);
      if (!due.length) {
        log.warn("No cron job is scheduled for this expression", {
          cron: controller.cron,
        });
        return;
      }
      const firedAt = toTimestamp(
        controller.scheduledTime === undefined
          ? new Date()
          : new Date(controller.scheduledTime),
      );
      const failed: string[] = [];
      for (const job of due)
        try {
          await cron(job.name, firedAt);
        } catch {
          log.error("Cron job failed", { job: job.name });
          failed.push(job.name);
        }
      // A throw marks the invocation failed so the failure is visible in Cloudflare's logs.
      if (failed.length)
        throw new Error(`Cron job failed: ${failed.join(", ")}`);
    },
  };
}
function defaultCron(
  options: HandlerOptions,
  log: Logger,
  erasureHost?: ReturnType<typeof createErasureHost>,
): CronHandler {
  const { adapters } = options;
  return createCronHandler(
    log,
    adapters.blob && adapters.queue
      ? { blobs: adapters.blob, queue: adapters.queue.producer }
      : undefined,
    adapters.blob && adapters.store
      ? {
          projects: adapters.store.projects,
          releases: adapters.store.releases,
          blobs: adapters.blob,
        }
      : undefined,
    undefined,
    adapters.blob && adapters.store
      ? { store: adapters.store, blobs: adapters.blob, archived: false }
      : undefined,
    erasureHost?.worker,
  );
}
