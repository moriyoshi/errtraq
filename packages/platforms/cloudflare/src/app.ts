import {
  type ActiveStore,
  AlertEmitter,
  type AlertsStackConfig,
  ARCHIVE_LEASE_FACTOR,
  ARCHIVE_PROJECT_TOPIC,
  type ArchiveStore,
  ArchiveWorker,
  type AuthSettings,
  alertLastKvOf,
  type BatchHandler,
  type BlobStore,
  type Clock,
  ConsumerService,
  CRON_JOBS,
  type CronHandler,
  createCronHandler,
  createErasureHost,
  createLeaseHolder,
  createProjectDeletionHost,
  createSubjectRuntime,
  cronJobRole,
  DEFAULT_SNAPSHOT_EXPIRY_DAYS,
  durableKvOf,
  type ExpiringKV,
  FUNCTION_CRON_JOBS,
  type FunctionRole,
  IngestService,
  isExpiringKV,
  type KV,
  type Logger,
  NOTIFICATIONS_TOPIC,
  NotifierService,
  type ProjectDeletionWorker,
  type Queue,
  type RateRejectionConfig,
  releaseReader,
  type SecretSource,
  SUBJECT_INDEX_ROLES,
  type SubjectIndexFactory,
  type SubjectIndexStackConfig,
  toTimestamp,
} from "@moriyoshi/errtraq-core/runtime";
import {
  createApiApp,
  createIngestApp,
  createReleaseApp,
  type FetchLike,
} from "@moriyoshi/errtraq-http";
import { Hono } from "hono";
import { checkDeadLetters, type DeadLetterBinding } from "./dead-letters.js";
import { HEALTH_ROUTE } from "./stack.js";
import { uiShell } from "./ui-assets.js";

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
    /** The durable KV group (erasure, project id counter); absent means the active store's KV facet (`store.kv`) serves it. */
    durableKv?: KV;
    /**
     * Selected archive (the native one, M6k5). The `archive` role runs the per-project worker, the
     * planner and housekeeping with it; the `api` role reads it for federated queries.
     */
    archive?: ArchiveStore;
  };
  /**
   * The stack's `subjectIndex` section (M4k3): the API serves `erasure-requests`, the consumer
   * suppresses and indexes, and the `archive` role (the `cron` role without an archive) runs the
   * `erasure-worker` job. Needs `secretSource`.
   */
  subjectIndex?: SubjectIndexStackConfig;
  /**
   * Builds the Parquet subject index (`createParquetSubjectIndex`). The generated entry passes it
   * only to a function with a consumer, archive or cron role, so the Parquet reader and writer
   * are bundled nowhere else; such a function without it fails at construction.
   */
  createSubjectIndex?: SubjectIndexFactory;
  /**
   * The stack's `alerts` section (M7d). The consumer (direct recording only here) and the API's
   * `resolved` change evaluate the rules and publish to `notifications`; the `notifier` role
   * consumes it and reads the channel secrets through `secretSource`.
   */
  alerts?: AlertsStackConfig;
  /** Reads the peppers, the suppression secret and the channel secrets (the Worker's own secrets). */
  secretSource?: Pick<SecretSource, "read">;
  /**
   * The dead-letter queues of the stack's queues, keyed by physical queue (only the cron Worker
   * is given them). The `bundle-cleanup` tick reads each one's depth and logs an error naming
   * every queue whose dead-letter queue is not empty.
   */
  deadLetters?: Readonly<Record<string, DeadLetterBinding>>;
  /** Wall-clock budget of a scheduled invocation; the erasure worker stops starting work at 60% of it. */
  invocationTimeoutMs?: number;
  /** Stack-wide bound on the life of an archived event, in days (D12); housekeeping only. */
  archiveRetentionDays?: number;
  /**
   * Whether the stack selects an archive (the deployed plan's `archive`). On a function platform an
   * archive stack hosts `archive-planner`, `retention` and `erasure-worker` on the `archive` role
   * only, so a cron-only function refuses them (it would otherwise sweep unarchived events).
   * Defaults to whether this function has the `archive` role.
   */
  stackArchive?: boolean;
  /**
   * The archive role's invocation budget: its worker stops starting batches at 60% of it and
   * its lease lasts twice as long. Defaults to `invocationTimeoutMs`, then `DEFAULT_CRON_BUDGET_MS`.
   */
  archiveInvocationTimeoutMs?: number;
  /**
   * Minimum age of an orphaned archive object before the sweep deletes it. Raised to the lease
   * timeout plus a margin when lower, so an upload whose commit has not landed is never swept.
   */
  archiveOrphanGraceMs?: number;
  /** Public ingest URL for the DSNs of the key list (`ERRTRAQ_PUBLIC_INGEST_URL`). */
  ingestUrl?: string;
  /** Configured public origin of the API, for `Link` headers and permalinks. */
  publicApiUrl?: string;
  /**
   * Origin of the stack's `release` role (`ERRTRAQ_RELEASE_URL`); the API names it when it refuses
   * a write to the release surface (R2b).
   */
  releaseUrl?: string;
  /** The stack deploys the `release` role (`plan.release`): the API refuses release-surface writes. */
  releaseElsewhere?: boolean;
  /** Sign-in settings (OIDC Bearer JWT, errtraq-signed JWTs, signed proxy assertions); none refuses every API call. */
  auth?: AuthSettings;
  /**
   * The hostnames the Cloudflare Access application covers. With the `cloudflare-access` preset
   * the Access assertion authenticates a request only when its host is one of these (a genuine
   * token replayed to `workers.dev` or an uncovered route is ignored, leaving the Bearer JWT);
   * absent or empty, no request is trusted. Other proxy presets are not gated by host.
   */
  proxyHostnames?: readonly string[];
  /** Exact origins allowed to call `/api/0/*` from a browser; a Worker has no URL-level CORS. */
  cors?: { origins: string[] };
  /**
   * The web UI's rendered shell (ERRTRAQ_UI_SHELL) on the Worker with its static assets. Files are
   * answered by Cloudflare before this Worker runs; `/` and a navigation to an application route
   * that matches no file get this (see `uiShell`). Never served for `/api` or `/_errtraq`.
   */
  uiShell?: string;
  /** Fetches the keys of a `jwksUri` issuer or proxy (the Worker's own `fetch`); a test injects one. */
  authFetch?: FetchLike;
  clock?: Clock;
  logger?: Logger;
  cronHandler?: CronHandler;
}
/** What `fetch` hands the apps as their bindings: the host the edge routed the request to. */
interface RequestHost {
  hostname: string;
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
/** Added to the lease timeout to get the least age of an archive object the sweep may delete. */
export const ORPHAN_GRACE_MARGIN_MS = 10 * 60 * 1000;
/** The cron budget when the script sets no limit: a scheduled invocation may run for minutes. */
export const DEFAULT_CRON_BUDGET_MS = 300_000;
/** The archive role's invocation budget: its own setting, else the function's, else the cron default. */
export function archiveTimeoutBudgetMs(
  options: Pick<
    HandlerOptions,
    "archiveInvocationTimeoutMs" | "invocationTimeoutMs"
  >,
): number {
  return (
    options.archiveInvocationTimeoutMs ??
    options.invocationTimeoutMs ??
    DEFAULT_CRON_BUDGET_MS
  );
}
/**
 * The least age of an archive object anything may delete as an orphan: the lease an archive run
 * holds (twice its budget) plus a margin. Both the cron sweep and the store's own snapshot expiry
 * clamp their configured grace to it, so a file an in-flight run just uploaded is never deleted.
 */
export function archiveOrphanGraceFloorMs(archiveTimeoutMs: number): number {
  return ARCHIVE_LEASE_FACTOR * archiveTimeoutMs + ORPHAN_GRACE_MARGIN_MS;
}
/** Expired KV rows removed per `bundle-cleanup` tick (every 15 minutes). */
const KV_SWEEP_LIMIT = 500;
/**
 * The three handlers of one Worker. `fetch` serves the ingest and API apps (they authenticate DSN
 * keys and tokens) and a health route; `queue` hands the original `MessageBatch` to the queue
 * adapter, which acknowledges or retries each message itself; `scheduled` runs the cron jobs
 * this Worker hosts whose schedule fired. A role the Worker does not have is simply unserved.
 */
export function createHandler(options: HandlerOptions): WorkerHandler {
  const { roles, adapters } = options;
  const stackArchive = options.stackArchive ?? roles.includes("archive");
  if (roles.includes("record"))
    // Grouped recording is never available on Cloudflare Queues (no ordering).
    throw new Error("The record role is not supported on Cloudflare");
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
    ["api", "consumer", "archive"].includes(role),
  );
  const subjects = (() => {
    const config = options.subjectIndex;
    if (!config) return undefined;
    // Every function holds the store, and with it the durable KV facet, so the adapters no longer
    // tell which functions use erasure: the roles do (the cron role hosts the worker only
    // in a stack without an archive).
    if (
      !needsSubjects &&
      !(
        roles.includes("cron") &&
        !(options.stackArchive ?? roles.includes("archive"))
      )
    )
      return undefined;
    const ready =
      options.secretSource &&
      adapters.store &&
      adapters.blob &&
      durableKvOf(adapters);
    if (!ready) {
      if (needsSubjects)
        throw new Error(
          "The subject index adapters or secret source are missing",
        );
      return undefined;
    }
    const needsIndex = roles.some((role) =>
      (SUBJECT_INDEX_ROLES as readonly string[]).includes(role),
    );
    if (needsIndex && !options.createSubjectIndex)
      throw new Error("The subject index factory is missing");
    return createSubjectRuntime({
      config,
      ...(needsIndex ? { createIndex: options.createSubjectIndex } : {}),
      secrets: options.secretSource as Pick<SecretSource, "read">,
      store: adapters.store as ActiveStore,
      blobs: adapters.blob as BlobStore,
      kv: durableKvOf(adapters) as KV,
      clock,
      logger: log,
    });
  })();
  // Alerts (M7d): the emitter exists only in the roles that learn a transition and hold the
  // store, the KV and the producer; the notifier never evaluates. The API gets channel names and
  // types, never the secret references.
  const alertEmitter =
    options.alerts &&
    (roles.includes("api") || roles.includes("consumer")) &&
    adapters.store &&
    adapters.kv &&
    adapters.queue
      ? new AlertEmitter({
          kv: adapters.kv,
          clock,
          producer: adapters.queue.producer,
          projects: adapters.store.projects,
          logger: log,
        })
      : undefined;
  // Access signs for its own application only, but a Worker answers on every route it has: the
  // assertion is honoured on the covered hostnames, decided from the request URL the edge routed
  // (never a header the client controls), and the others fall through to the Bearer JWT.
  const accessGate =
    options.auth?.proxy?.kind === "signed" &&
    options.auth.proxy.preset === "cloudflare-access"
      ? new Set(options.proxyHostnames ?? [])
      : undefined;
  if (options.http.includes("api")) {
    if (!adapters.store || !adapters.blob)
      throw new Error("API adapters are missing");
    app.route(
      "/",
      createApiApp({
        store: adapters.store,
        blobs: adapters.blob,
        kv: adapters.kv,
        alertLastKv: alertLastKvOf(adapters, options.alerts),
        rateRejection: options.rateRejection,
        clock,
        logger: log,
        archive: adapters.archive,
        ...(subjects ? { erasure: subjects.service } : {}),
        ...(alertEmitter ? { alerts: alertEmitter } : {}),
        ...(options.alerts
          ? {
              alertChannels: Object.fromEntries(
                Object.entries(options.alerts.channels).map(([name, ch]) => [
                  name,
                  { type: ch.type },
                ]),
              ),
            }
          : {}),
        ...(options.ingestUrl ? { ingestUrl: options.ingestUrl } : {}),
        ...(options.publicApiUrl ? { publicApiUrl: options.publicApiUrl } : {}),
        ...(options.releaseUrl ? { releaseUrl: options.releaseUrl } : {}),
        ...(options.releaseElsewhere ? { releaseElsewhere: true } : {}),
        ...(options.auth ? { auth: options.auth } : {}),
        ...(options.cors ? { cors: options.cors } : {}),
        ...(options.authFetch ? { authFetch: options.authFetch } : {}),
        ...(accessGate
          ? {
              proxyTrusted: (env: unknown) =>
                accessGate.has(
                  (env as RequestHost | undefined)?.hostname ?? "",
                ),
            }
          : {}),
      }),
    );
  }
  if (options.http.includes("release")) {
    // R2b: the release surface and whoami on an origin of its own (sentry-cli's SENTRY_URL), outside
    // Cloudflare Access: no proxy trust, no UI, no CORS. It holds the bundle blob write the API lacks.
    if (!adapters.store || !adapters.blob)
      throw new Error("Release adapters are missing");
    app.route(
      "/",
      createReleaseApp({
        store: adapters.store,
        blobs: adapters.blob,
        clock,
        logger: log,
        ...(options.publicApiUrl ? { publicApiUrl: options.publicApiUrl } : {}),
        ...(options.auth ? { auth: options.auth } : {}),
        ...(options.authFetch ? { authFetch: options.authFetch } : {}),
      }),
    );
  }
  // Last among the routes: the API, the ingest app and health win over the shell.
  if (options.http.includes("api") && options.uiShell !== undefined)
    app.get("*", uiShell(options.uiShell));
  // D6: the archive role hosts the per-project worker, which also supplies the lease discipline of
  // the housekeeping and erasure jobs. Its budget is the invocation it runs in (a queue consumer
  // or a scheduled run), never the 30 s of a request.
  const archiveTimeoutMs = archiveTimeoutBudgetMs(options);
  const archival =
    roles.includes("archive") &&
    adapters.archive &&
    adapters.store &&
    adapters.blob &&
    adapters.queue
      ? new ArchiveWorker({
          store: adapters.store,
          blobs: adapters.blob,
          archive: adapters.archive,
          queue: adapters.queue.producer,
          logger: log,
          clock,
          invocationTimeoutMs: archiveTimeoutMs,
          // The store's own bound (8 MiB / 10,000 rows on Workers); the DuckDB-era default does not fit an isolate.
          ...(adapters.archive.batchLimits
            ? { batchLimits: adapters.archive.batchLimits }
            : {}),
        })
      : undefined;
  if (roles.includes("archive") && !archival)
    throw new Error("Archive adapters are missing");
  // Direct recording only: Cloudflare Queues gives no per-key ordering, so there is no `record` role.
  const consumer =
    roles.includes("consumer") && adapters.blob && adapters.store
      ? new ConsumerService({
          store: adapters.store,
          ...(alertEmitter ? { alerts: alertEmitter } : {}),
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
  // The notifier role (M7d): consumes `notifications`, reads the channel secrets and calls out.
  if (roles.includes("notifier") && !(options.alerts && options.secretSource))
    throw new Error(
      "The notifier needs the stack's alerts and a secret source",
    );
  const notifier =
    roles.includes("notifier") &&
    options.alerts &&
    options.secretSource &&
    adapters.store &&
    adapters.queue
      ? new NotifierService({
          store: adapters.store,
          secrets: options.secretSource as SecretSource,
          channels: options.alerts.channels,
          logger: log,
          ...(alertLastKvOf(adapters, options.alerts)
            ? { kv: alertLastKvOf(adapters, options.alerts) as KV }
            : {}),
          ...(options.publicApiUrl ? { publicUrl: options.publicApiUrl } : {}),
          retryDelay: adapters.queue.capabilities.delay,
        })
      : undefined;
  if (roles.includes("notifier") && !notifier)
    throw new Error("Notifier adapters are missing");
  // The erasure worker runs on the archive role with the archival worker's lease discipline and the
  // archive, or (no archive in the stack) on the cron role with a lease-only holder; the stack
  // only schedules the job where it has a subject index.
  const erasureHost =
    subjects &&
    options.subjectIndex &&
    adapters.store &&
    adapters.blob &&
    durableKvOf(adapters) &&
    adapters.queue &&
    (archival || (roles.includes("cron") && !stackArchive))
      ? createErasureHost({
          config: options.subjectIndex,
          subjects,
          store: adapters.store,
          blobs: adapters.blob,
          kv: durableKvOf(adapters) as KV,
          queue: adapters.queue,
          ...(archival && adapters.archive
            ? { archive: adapters.archive }
            : {}),
          leases:
            archival ??
            createLeaseHolder({
              store: adapters.store,
              clock,
              invocationTimeoutMs:
                options.invocationTimeoutMs ?? DEFAULT_CRON_BUDGET_MS,
            }),
          logger: log,
          clock,
          invocationTimeoutMs: archival
            ? archiveTimeoutMs
            : (options.invocationTimeoutMs ?? DEFAULT_CRON_BUDGET_MS),
        })
      : undefined;
  // `project-delete` runs on the erasure host's role: the archive role with the archive, or the
  // cron role of a stack without one.
  const projectDeletion =
    adapters.store &&
    adapters.blob &&
    (archival || (roles.includes("cron") && !stackArchive))
      ? createProjectDeletionHost({
          store: adapters.store,
          blobs: adapters.blob,
          logger: log,
          clock,
          ...(archival && adapters.archive
            ? { archive: adapters.archive }
            : {}),
          ...(archival ? { leases: archival } : {}),
          ...(subjects && durableKvOf(adapters)
            ? {
                subjects: {
                  suppression: subjects.suppression,
                  kv: durableKvOf(adapters) as KV,
                },
              }
            : {}),
          invocationTimeoutMs: archival
            ? archiveTimeoutMs
            : (options.invocationTimeoutMs ?? DEFAULT_CRON_BUDGET_MS),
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
    const archive = batch.filter(
      (delivery) => delivery.topic === ARCHIVE_PROJECT_TOPIC,
    );
    if (archive.length)
      results.push(
        ...(archival
          ? await archival.handle(archive)
          : archive.map((delivery) => ({
              deliveryId: delivery.id,
              action: "retry" as const,
            }))),
      );
    const notifications = batch.filter(
      (delivery) => delivery.topic === NOTIFICATIONS_TOPIC,
    );
    if (notifications.length)
      results.push(
        ...(notifier
          ? await notifier.handle(notifications)
          : notifications.map((delivery) => ({
              deliveryId: delivery.id,
              action: "retry" as const,
            }))),
      );
    // Any other topic has no consumer here: retry until the dead-letter policy takes it.
    for (const delivery of batch)
      if (
        delivery.topic !== "ingest" &&
        delivery.topic !== ARCHIVE_PROJECT_TOPIC &&
        delivery.topic !== NOTIFICATIONS_TOPIC
      )
        results.push({ deliveryId: delivery.id, action: "retry" });
    return results;
  };
  // The jobs this Worker's schedules can fire: the archive role hosts the archive jobs (planner,
  // retention housekeeping, erasure worker), the cron role the function-platform jobs and, with no
  // archive in the stack, the erasure worker.
  const hosted = CRON_JOBS.filter((job) => {
    if (roles.includes("archive") && cronJobRole(job, true) === "archive")
      return (
        (job.name !== "erasure-worker" || !!erasureHost) &&
        (job.name !== "project-delete" || !!projectDeletion)
      );
    return (
      roles.includes("cron") &&
      cronJobRole(job, stackArchive) === "cron" &&
      (FUNCTION_CRON_JOBS.has(job.name) ||
        job.name === "retention" ||
        (job.name === "erasure-worker" && !!erasureHost) ||
        (job.name === "project-delete" && !!projectDeletion))
    );
  });
  const cron =
    options.cronHandler ??
    defaultCron(
      options,
      log,
      erasureHost,
      projectDeletion,
      archival,
      archiveTimeoutMs,
    );
  return {
    fetch: async (request) =>
      app.fetch(request, {
        hostname: new URL(request.url).hostname,
      } satisfies RequestHost),
    async queue(batch) {
      const push = adapters.queue?.push;
      if (!push || (!consumer && !archival && !notifier))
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
  erasureHost: ReturnType<typeof createErasureHost> | undefined,
  projectDeletion: ProjectDeletionWorker | undefined,
  archival: ArchiveWorker | undefined,
  archiveTimeoutMs: number,
): CronHandler {
  const { adapters } = options;
  const { archive } = adapters;
  // The sweep is safe only past the lease timeout: an upload of another project whose commit has
  // not landed yet is as old as the batch run that wrote it, and a run holds its lease for twice
  // its budget. The margin covers clock skew and a run that overshoots.
  const sweepOrphans = archive?.sweepOrphans?.bind(archive);
  const graceMs = Math.max(
    options.archiveOrphanGraceMs ?? 0,
    archiveOrphanGraceFloorMs(archiveTimeoutMs),
  );
  const handler = createCronHandler(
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
    // The archive role runs the planner on the queue it consumes from (a continuation is a message
    // to itself).
    archival && adapters.store && adapters.queue
      ? { projects: adapters.store.projects, queue: adapters.queue.producer }
      : undefined,
    adapters.blob && adapters.store
      ? {
          store: adapters.store,
          blobs: adapters.blob,
          archived: !!archival,
          ...(erasureHost ? { subjectIndex: erasureHost.maintenance } : {}),
          // The lease and the store live here, so housekeeping runs on this role (D6): hard
          // retention, snapshot expiry and the orphan sweep of the native archive.
          housekeeping:
            archival && archive
              ? {
                  store: adapters.store,
                  blobs: adapters.blob,
                  archive,
                  worker: archival,
                  ...(options.archiveRetentionDays === undefined
                    ? {}
                    : { archiveRetentionDays: options.archiveRetentionDays }),
                  snapshotExpiryDays: DEFAULT_SNAPSHOT_EXPIRY_DAYS,
                  ...(sweepOrphans
                    ? { sweepOrphans: { graceMs, run: sweepOrphans } }
                    : {}),
                }
              : undefined,
        }
      : undefined,
    erasureHost?.worker,
    projectDeletion,
  );
  // The volatile `kv` and an explicit `durableKv` may be a kv-d1; the store's own KV facet needs no sweep.
  const expiring = [adapters.kv, adapters.durableKv].filter(
    (kv, index, all): kv is KV & ExpiringKV =>
      kv !== undefined && isExpiringKV(kv) && all.indexOf(kv) === index,
  );
  const deadLetters = options.deadLetters ?? {};
  if (!expiring.length && !Object.keys(deadLetters).length) return handler;
  // A KV that removes expired rows only on writes (kv-d1) is swept here, bounded per run, and the
  // dead-letter queues' depth is read. The `bundle-cleanup` job is the carrier because every Workers
  // stack schedules it on the cron role; `retention` exists only with an archive or a subject index.
  return async (name, firedAt) => {
    if (name !== "bundle-cleanup") return handler(name, firedAt);
    let failure: unknown;
    try {
      await handler(name, firedAt);
    } catch (error) {
      failure = error;
    }
    for (const kv of expiring)
      try {
        const removed = await kv.sweepExpired(KV_SWEEP_LIMIT);
        if (removed)
          log.info("KV expiry sweep", {
            removed,
            hasMore: removed >= KV_SWEEP_LIMIT,
          });
      } catch {
        log.error("KV expiry sweep failed", { job: name });
        failure ??= new Error("KV expiry sweep failed");
      }
    // Every tick (15 minutes) a non-empty dead-letter queue is logged again, until it is replayed.
    await checkDeadLetters(deadLetters, log);
    if (failure) throw failure;
  };
}
