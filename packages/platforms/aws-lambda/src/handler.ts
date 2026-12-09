export {
  type BootstrapHandlerOptions,
  bootstrapSecretName,
  createBootstrapHandler,
} from "./bootstrap-handler.js";
export { awsBootstrapVault } from "./bootstrap-vault.js";
export { type LambdaCredentials, lambdaAwsCredentials } from "./credentials.js";
export {
  createIssuerHandler,
  type IssuerHandlerOptions,
} from "./issuer-handler.js";
export { createSecretsManagerSource, SecretReadError } from "./secrets.js";
export { createDirectoryUiHandler } from "./ui-files.js";

import {
  type ActiveStore,
  AlertEmitter,
  type AlertsStackConfig,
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
  type FunctionRole,
  IngestService,
  type KV,
  type Logger,
  NOTIFICATIONS_TOPIC,
  NotifierService,
  parseAuthSettings,
  projectReader,
  type Queue,
  type RateRejectionConfig,
  RecordHandler,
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
  publicApiOrigin,
  type UiHandler,
} from "@moriyoshi/errtraq-http";
import { Hono } from "hono";
import { handle, type LambdaEvent } from "hono/aws-lambda";
import { finalizeHttpResult, type HttpResult, isAlbEvent } from "./alb.js";
import { responseCompression } from "./compress.js";

export interface HandlerOptions {
  ui?: UiHandler;
  roles: readonly FunctionRole[];
  recordMode?: "direct" | "grouped";
  rateRejection?: RateRejectionConfig;
  rateLimit?: number | null;
  /**
   * Public ingest URL for the DSNs of the API's key list (`ERRTRAQ_PUBLIC_INGEST_URL`). The API
   * adds no CORS headers: the function URL's CORS block carries the browser policy.
   */
  ingestUrl?: string;
  /** Public origin of the API for `Link` and permalinks (`ERRTRAQ_PUBLIC_API_URL`). */
  publicApiUrl?: string;
  /**
   * Origin of the stack's `release` role (`ERRTRAQ_RELEASE_URL`). With it the API answers a write
   * to the release surface with a 403 naming it (R2b). Absent, the API names no URL (see `releaseElsewhere`).
   */
  releaseUrl?: string;
  /**
   * The stack deploys the `release` role (`plan.release`): the API refuses release-surface writes
   * even without `releaseUrl`, since it holds no blob write grant.
   */
  releaseElsewhere?: boolean;
  /** OIDC Bearer and proxy-assertion settings (`ERRTRAQ_AUTH_CONFIG`); absent means no JWT issuer is trusted (the API refuses every request). */
  auth?: AuthSettings;
  http: readonly FunctionRole[];
  adapters: {
    store?: ActiveStore;
    blob?: BlobStore;
    queue?: Queue;
    kv?: KV;
    /** The durable KV group (erasure, project id counter); absent means the active store's KV facet (`store.kv`) serves it. */
    durableKv?: KV;
    /**
     * Selected archive. The `archive` role runs the worker, the planner and housekeeping with it;
     * the `api` role reads it for federated queries.
     */
    archive?: ArchiveStore;
  };
  /**
   * The stack's `subjectIndex` section (M4k3). With it, the API serves `erasure-requests`, the
   * consumers suppress and index, and the function that hosts the `erasure-worker` job (the
   * archive role, or the cron role without an archive) runs it. Needs `secretSource`.
   */
  subjectIndex?: SubjectIndexStackConfig;
  /**
   * Builds the Parquet subject index (`createParquetSubjectIndex`). The generated entry passes it
   * only to a function with a consumer, archive or cron role, so the Parquet reader and writer
   * are bundled nowhere else; such a function without it fails at construction.
   */
  createSubjectIndex?: SubjectIndexFactory;
  /**
   * The stack's `alerts` section (M7d). The roles that learn a transition (the direct consumer,
   * the record handler and the API's `resolved` change) evaluate the rules and publish to
   * `notifications`; the `notifier` role consumes it and reads the channel secrets through
   * `secretSource` (Secrets Manager). Needs `secretSource` on the notifier.
   */
  alerts?: AlertsStackConfig;
  /** Reads the peppers and the suppression secret of `subjectIndex` (Secrets Manager). */
  secretSource?: Pick<SecretSource, "read">;
  /** Stack-wide bound on the life of an archived event, in days (D12); housekeeping only. */
  archiveRetentionDays?: number;
  /**
   * Whether the stack selects an archive (the deployed plan's `archive`). On a function platform an
   * archive stack hosts `archive-planner`, `retention` and `erasure-worker` on the `archive` role
   * only, so a cron-only function refuses them (it would otherwise sweep unarchived events).
   * Defaults to whether this function has the `archive` role.
   */
  stackArchive?: boolean;
  /** The archive function's timeout: the worker stops starting batches at 60% of it. */
  archiveInvocationTimeoutMs?: number;
  clock?: Clock;
  logger?: Logger;
  cronHandler?: CronHandler;
}
const logger: Logger = {
  debug: () => {},
  info: (message, fields) => console.info(message, fields ?? ""),
  warn: (message, fields) => console.warn(message, fields ?? ""),
  error: (message, fields) => console.error(message, fields ?? ""),
};
/** Parse the platform-delivered limit; missing uses the IngestService default. */
export function lambdaRateLimit(
  value: string | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === "disabled") return null;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid Lambda ingest rate limit");
  return Number(value);
}
/** Parse the platform-delivered sign-in settings JSON; missing or empty means none. */
export function lambdaAuthSettings(
  value: string | undefined,
): AuthSettings | undefined {
  if (value === undefined || value === "") return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("Invalid sign-in settings JSON");
  }
  return parseAuthSettings(raw);
}
/** Parse the operator-supplied public ingest URL; missing or empty means the key list has no `dsn`. */
export function lambdaIngestUrl(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // fall through to the error
  }
  if (!url || !["http:", "https:"].includes(url.protocol))
    throw new Error("Invalid public ingest URL");
  return value;
}
/**
 * Parse the operator-configured public API origin (`ERRTRAQ_PUBLIC_API_URL`); missing or empty
 * means absolute URLs come from the request URL. Never derived from request headers.
 */
export function lambdaPublicApiUrl(
  value: string | undefined,
): string | undefined {
  return publicApiOrigin(value);
}
/**
 * Parse the operator-configured origin of the `release` role (`ERRTRAQ_RELEASE_URL`); missing or
 * empty means the API does not redirect release writes anywhere.
 */
export function lambdaReleaseUrl(
  value: string | undefined,
): string | undefined {
  return publicApiOrigin(value);
}
/** Share successful initialization while allowing the next invocation to retry a failure. */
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
/** Lambda URLs use the Hono AWS adapter; SQS acknowledgement belongs to the queue adapter. */
export function createHandler(
  options: HandlerOptions,
): (event: unknown) => Promise<unknown> {
  const { roles, adapters } = options;
  const clock = options.clock ?? { now: () => toTimestamp(new Date()) };
  const log = options.logger ?? logger;
  const app = new Hono({ strict: false });
  // Registered first so it wraps every route; the UI's own precompressed files are exempt.
  app.use("*", responseCompression());
  if (options.http.includes("ingest")) {
    if (!adapters.store || !adapters.blob || !adapters.queue || !adapters.kv)
      throw new Error("Ingest adapters are missing");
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
        { cors: false },
      ),
    );
  }
  // Erasure by subject (M4k3). Every function whose roles touch the index, the suppression list or
  // the ledger builds the same runtime; the cron role gets the adapters only when the stack has no
  // archive (the erasure worker then runs there), so its absence elsewhere is not an error.
  const subjectRoles = ["api", "consumer", "record", "archive"] as const;
  const needsSubjects = roles.some((role) =>
    (subjectRoles as readonly FunctionRole[]).includes(role),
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
  // Alerts (M7d). The emitter exists only in the roles that learn a transition and hold what it
  // needs (store read for the project's rules, KV markers, the producer for `notifications`); the
  // notifier role never evaluates. Channel names and types reach the API, never the references.
  const alertEmitter =
    options.alerts &&
    (roles.includes("api") ||
      roles.includes("record") ||
      (roles.includes("consumer") && options.recordMode !== "grouped")) &&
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
  if (options.alerts && roles.some((r) => r === "record") && !alertEmitter)
    throw new Error("Alert adapters are missing");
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
        // The `aws-alb` assertion is the load balancer's alone. A function URL (or any other path
        // to this function) carries no `requestContext.elb`, so a genuine assertion replayed there
        // authenticates nobody. Other proxies (for example Cloudflare Access in front of a CDN)
        // are not ours to gate. The Hono adapter binds the Lambda event as `env.event`.
        ...(options.auth?.proxy?.kind === "signed" &&
        options.auth.proxy.preset === "aws-alb"
          ? {
              proxyTrusted: (env: unknown) =>
                isAlbEvent((env as { event?: unknown } | null)?.event),
            }
          : {}),
      }),
    );
  }
  if (options.http.includes("release")) {
    // R2b: the release surface and whoami on an origin of its own (sentry-cli's SENTRY_URL). It
    // holds the bundle blob write grant the API lacks; there is no UI, no ingest and no CORS.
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
      }),
    );
  }
  if (options.http.includes("api") && options.ui) {
    const ui = options.ui;
    app.use("*", async (c, next) => {
      if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
      const response = await ui(c.req.raw);
      if (!response) return next();
      response.headers.set("x-errtraq-internal-ui", "1");
      return response;
    });
  }
  const http = handle(app, {
    isContentTypeBinary: (type) =>
      !/^(text\/|application\/(json|javascript|manifest\+json))/.test(type),
  });
  // D6: the archive role hosts the per-project worker, which also feeds the planner's and the
  // housekeeping job's lease discipline.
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
          ...(options.archiveInvocationTimeoutMs === undefined
            ? {}
            : { invocationTimeoutMs: options.archiveInvocationTimeoutMs }),
        })
      : undefined;
  if (roles.includes("archive") && !archival)
    throw new Error("Archive adapters are missing");
  const stackArchive = options.stackArchive ?? roles.includes("archive");
  const hostsCron = roles.includes("cron") || roles.includes("archive");
  const hostedJobs = new Set<string>(
    CRON_JOBS.filter((job) =>
      roles.includes(cronJobRole(job, stackArchive)),
    ).map((job) => job.name),
  );
  const grouped = options.recordMode === "grouped";
  // The grouped consumer gets project reads only, and only when a per-issue limit needs them.
  if (
    grouped &&
    roles.includes("consumer") &&
    options.rateRejection?.issueRateLimit &&
    !adapters.store
  )
    throw new Error(
      "Grouped consumer adapters are missing project read access",
    );
  const consumer =
    roles.includes("consumer") &&
    adapters.blob &&
    (grouped ? adapters.queue : adapters.store)
      ? new ConsumerService({
          ...(grouped
            ? {
                projects:
                  options.rateRejection?.issueRateLimit && adapters.store
                    ? projectReader(adapters.store)
                    : undefined,
              }
            : {
                store: adapters.store,
                ...(alertEmitter ? { alerts: alertEmitter } : {}),
              }),
          // Symbolication reads debug-ID owners only (`release-read`), in both record modes.
          releases: adapters.store ? releaseReader(adapters.store) : undefined,
          blobs: adapters.blob,
          recordMode: options.recordMode,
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
  const record =
    roles.includes("record") && adapters.store && adapters.blob
      ? new RecordHandler({
          store: adapters.store,
          blobs: adapters.blob,
          kv: adapters.kv,
          rateRejection: options.rateRejection,
          logger: log,
          ...(alertEmitter ? { alerts: alertEmitter } : {}),
          ...(subjects ? { suppression: subjects.suppression } : {}),
        })
      : undefined;
  // The notifier role (M7d): consumes `notifications`, reads the channel secrets and calls out.
  const alertSecretSource = options.secretSource;
  if (roles.includes("notifier") && !(options.alerts && alertSecretSource))
    throw new Error(
      "The notifier needs the stack's alerts and a secret source",
    );
  const notifier =
    roles.includes("notifier") &&
    options.alerts &&
    alertSecretSource &&
    adapters.store &&
    adapters.queue
      ? new NotifierService({
          store: adapters.store,
          secrets: alertSecretSource as SecretSource,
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
  // The function hosting `erasure-worker`: the archive role with the archival worker's lease
  // discipline and the archive, or (no archive in the stack) the cron role with a lease-only
  // holder. `retention`, where it runs, also compacts and expires the subject index.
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
              ...(options.archiveInvocationTimeoutMs === undefined
                ? {}
                : { invocationTimeoutMs: options.archiveInvocationTimeoutMs }),
            }),
          logger: log,
          clock,
          ...(options.archiveInvocationTimeoutMs === undefined
            ? {}
            : { invocationTimeoutMs: options.archiveInvocationTimeoutMs }),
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
          ...(options.archiveInvocationTimeoutMs === undefined
            ? {}
            : { invocationTimeoutMs: options.archiveInvocationTimeoutMs }),
        })
      : undefined;
  const dispatch: BatchHandler = async (batch) => {
    const results: Awaited<ReturnType<BatchHandler>> = [];
    for (const topic of [
      "ingest",
      "record",
      ARCHIVE_PROJECT_TOPIC,
      NOTIFICATIONS_TOPIC,
    ]) {
      const selected = batch.filter((delivery) => delivery.topic === topic);
      if (!selected.length) continue;
      const handler =
        topic === "ingest"
          ? consumer?.handle
          : topic === "record"
            ? record?.handle
            : topic === NOTIFICATIONS_TOPIC
              ? notifier?.handle
              : archival?.handle;
      if (!handler)
        results.push(
          ...selected.map((delivery) => ({
            deliveryId: delivery.id,
            action: "retry" as const,
          })),
        );
      else results.push(...(await handler(selected)));
    }
    for (const delivery of batch)
      if (
        delivery.topic !== "ingest" &&
        delivery.topic !== "record" &&
        delivery.topic !== ARCHIVE_PROJECT_TOPIC &&
        delivery.topic !== NOTIFICATIONS_TOPIC
      )
        results.push({ deliveryId: delivery.id, action: "retry" });
    return results;
  };
  // A missing or unknown job fails the invocation so the Lambda Errors alarm fires; a default-shaped
  // EventBridge scheduled event (detail: {}, no job) must not be acknowledged as a success.
  const rejectCronJob = (job: string | undefined): never => {
    log.error("Unknown or missing cron job", { job: job ?? null });
    throw new Error(`Unknown or missing cron job: ${job || "none"}`);
  };
  return async (event: unknown) => {
    if (!event || typeof event !== "object") {
      if (hostsCron) return rejectCronJob(undefined);
      throw new Error("Invalid Lambda event");
    }
    if ("Records" in event) {
      if (
        (!consumer && !record && !archival && !notifier) ||
        !adapters.queue?.push
      )
        throw new Error("Queue consumer is unavailable");
      return adapters.queue.push.handle(event, dispatch);
    }
    if ("job" in event || (!("requestContext" in event) && hostsCron)) {
      const name =
        "job" in event && typeof event.job === "string" ? event.job : "";
      if (!hostsCron || !hostedJobs.has(name)) return rejectCronJob(name);
      await (
        options.cronHandler ??
        createCronHandler(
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
          // The archive role runs the planner on the queue it consumes from (a continuation is a
          // message to itself).
          archival && adapters.store && adapters.queue
            ? {
                projects: adapters.store.projects,
                queue: adapters.queue.producer,
              }
            : undefined,
          adapters.blob && adapters.store
            ? {
                store: adapters.store,
                blobs: adapters.blob,
                archived: !!archival,
                ...(erasureHost
                  ? { subjectIndex: erasureHost.maintenance }
                  : {}),
                // The lease and the engine live here, so housekeeping runs on this role (D6).
                housekeeping:
                  archival && adapters.archive
                    ? {
                        store: adapters.store,
                        blobs: adapters.blob,
                        archive: adapters.archive,
                        worker: archival,
                        ...(options.archiveRetentionDays === undefined
                          ? {}
                          : {
                              archiveRetentionDays:
                                options.archiveRetentionDays,
                            }),
                        snapshotExpiryDays: DEFAULT_SNAPSHOT_EXPIRY_DAYS,
                      }
                    : undefined,
              }
            : undefined,
          erasureHost?.worker,
          projectDeletion,
        )
      )(name, clock.now());
      return;
    }
    if (!("requestContext" in event) || !options.http.length)
      throw new Error("Unsupported Lambda event");
    // UI files are base64-encoded (in either header shape), and a response too large for a load
    // balancer target becomes a logged 502; a function URL response is returned as before.
    return finalizeHttpResult(
      (await http(event as LambdaEvent)) as HttpResult,
      event,
      log,
    );
  };
}
