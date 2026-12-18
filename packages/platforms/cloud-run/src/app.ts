import {
  type ActiveStore,
  type AlertsStackConfig,
  type ArchiveStore,
  type AuthSettings,
  alertLastKvOf,
  type BlobStore,
  type Clock,
  type CronHandler,
  type FunctionRole,
  IngestService,
  type KV,
  type Logger,
  type Queue,
  type RateRejectionConfig,
  type SecretSource,
  type SubjectIndexFactory,
  type SubjectIndexStackConfig,
  toTimestamp,
} from "@moriyoshi/errtraq-core/runtime";
import {
  composeRoleWorkers,
  createApiApp,
  createIngestApp,
  createReleaseApp,
  type UiHandler,
} from "@moriyoshi/errtraq-http";
import { Hono } from "hono";
import {
  BOOTSTRAP_ROUTE,
  CRON_ROUTE_PREFIX,
  HEALTH_ROUTE,
  PUSH_ROUTE_PREFIX,
} from "./stack.js";

type Headers = globalThis.Headers;
export interface HandlerOptions {
  roles: readonly FunctionRole[];
  recordMode?: "direct" | "grouped";
  rateRejection?: RateRejectionConfig;
  rateLimit?: number | null;
  http: readonly FunctionRole[];
  adapters: {
    store?: ActiveStore;
    blob?: BlobStore;
    queue?: Queue;
    kv?: KV;
    /** The durable KV group (erasure, project id counter); absent means the active store's KV facet (`store.kv`) serves it. */
    durableKv?: KV;
    /**
     * Selected archive (`archive-iceberg-gcs`). The `archive` role runs the worker, the planner and
     * housekeeping with it; the `api` role reads it for federated queries.
     */
    archive?: ArchiveStore;
  };
  /**
   * The stack's `subjectIndex` section (M4k3). With it, the API serves `erasure-requests`, the
   * consumers suppress and index, and the function that hosts the `erasure-worker` job (the archive
   * role, or the cron role without an archive) runs it. Needs `secretSource`.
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
   * `secretSource` (Secret Manager).
   */
  alerts?: AlertsStackConfig;
  /** Reads the peppers, the suppression secret and the channel secrets (Secret Manager). */
  secretSource?: Pick<SecretSource, "read">;
  /** The function's timeout in milliseconds; the archive and erasure workers stop starting work at 60% of it. */
  invocationTimeoutMs?: number;
  /** Stack-wide bound on the life of an archived event, in days (D12); housekeeping only. */
  archiveRetentionDays?: number;
  /** Physical queues this function consumes; a push to any other path is a 404. */
  queuePhysicals?: readonly string[];
  /** Authenticates the Cloud Scheduler call of a cron route; absent rejects every cron request. */
  verifyCron?: (headers: Headers) => Promise<boolean>;
  /** Authenticates the operator call of the bootstrap route; absent rejects every request. */
  verifyOperator?: (headers: Headers) => Promise<boolean>;
  /** The bootstrap role's handler (see `createBootstrapHandler`); only that role serves the route. */
  bootstrap?: (body: unknown) => Promise<unknown>;
  /** Public ingest URL for the DSNs of the key list (`ERRTRAQ_PUBLIC_INGEST_URL`). */
  ingestUrl?: string;
  /** Configured public origin of the API, for `Link` headers and permalinks. */
  publicApiUrl?: string;
  /**
   * Origin of the stack's `release` role (`ERRTRAQ_RELEASE_URL`). With it the API answers a write
   * to the release surface with a 403 naming it (R2b).
   */
  releaseUrl?: string;
  /**
   * The stack deploys the `release` role (`plan.release`): the API refuses release-surface writes
   * even without `releaseUrl`, since it holds no blob write grant.
   */
  releaseElsewhere?: boolean;
  /**
   * The stack deploys no `release` role (`plan.release !== true`): the API answers release-surface
   * writes with 503, since it holds no blob write grant.
   */
  releaseUnavailable?: boolean;
  /** Sign-in settings (OIDC Bearer JWT, signed proxy assertions). */
  auth?: AuthSettings;
  /** Exact origins allowed to call `/api/0/*` from a browser. Cloud Run has no URL-level CORS. */
  cors?: { origins: string[] };
  /** Built UI, served after every API and internal route; only the API service gets it. */
  ui?: UiHandler;
  clock?: Clock;
  logger?: Logger;
  cronHandler?: CronHandler;
  /**
   * Whether the stack selects an archive (the deployed plan's `archive`). On a function platform an
   * archive stack hosts `archive-planner`, `retention` and `erasure-worker` on the `archive` role
   * only, so a cron-only function refuses them (it would otherwise sweep unarchived events).
   * Defaults to whether this function has the `archive` role.
   */
  stackArchive?: boolean;
}
const logger: Logger = {
  debug: () => {},
  info: (message, fields) => console.info(message, fields ?? ""),
  warn: (message, fields) => console.warn(message, fields ?? ""),
  error: (message, fields) => console.error(message, fields ?? ""),
};
/** Parse the platform-delivered limit; missing uses the IngestService default. */
export function cloudRunRateLimit(
  value: string | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === "disabled") return null;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid ingest rate limit");
  return Number(value);
}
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
/** An empty-bodied response (a 204 must not carry a body, and the Response constructor enforces it). */
const text = (status: number) => new Response(null, { status });
/**
 * The Web `fetch` handler of one Cloud Run function. Public routes are the ingest and API apps
 * (they authenticate DSN keys and tokens); the internal routes are `POST /_errtraq/push/<physical>`
 * (Pub/Sub push, authenticated by the queue adapter's `verifyPush`), `POST /_errtraq/cron/<job>`
 * (Cloud Scheduler) and `POST /_errtraq/bootstrap`, each behind its own OIDC verifier.
 */
export function createHandler(
  options: HandlerOptions,
): (request: Request) => Promise<Response> {
  const { roles, adapters } = options;
  const clock = options.clock ?? { now: () => toTimestamp(new Date()) };
  const log = options.logger ?? logger;
  const app = new Hono({ strict: false });
  app.get(HEALTH_ROUTE, (c) => c.json({ status: "ok" }));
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
  const workers = composeRoleWorkers({
    roles,
    adapters,
    clock,
    logger: log,
    ...(options.recordMode ? { recordMode: options.recordMode } : {}),
    ...(options.rateRejection ? { rateRejection: options.rateRejection } : {}),
    ...(options.subjectIndex ? { subjectIndex: options.subjectIndex } : {}),
    ...(options.createSubjectIndex
      ? { createSubjectIndex: options.createSubjectIndex }
      : {}),
    ...(options.alerts ? { alerts: options.alerts } : {}),
    ...(options.secretSource ? { secretSource: options.secretSource } : {}),
    ...(options.archiveRetentionDays === undefined
      ? {}
      : { archiveRetentionDays: options.archiveRetentionDays }),
    ...(options.stackArchive === undefined
      ? {}
      : { stackArchive: options.stackArchive }),
    ...(options.invocationTimeoutMs === undefined
      ? {}
      : { archiveInvocationTimeoutMs: options.invocationTimeoutMs }),
    ...(options.publicApiUrl ? { publicApiUrl: options.publicApiUrl } : {}),
  });
  const { subjects, alertEmitter } = workers;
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
        ...(options.releaseUnavailable ? { releaseUnavailable: true } : {}),
        ...(options.cors ? { cors: options.cors } : {}),
        ...(options.auth ? { auth: options.auth } : {}),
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
  const physicals = new Set(options.queuePhysicals ?? []);
  app.post(`${PUSH_ROUTE_PREFIX}:physical`, async (c) => {
    const physical = c.req.param("physical");
    const push = adapters.queue?.push;
    if (!push || !workers.consumes || !physicals.has(physical))
      return text(404);
    // The adapter authenticates (verifyPush), maps the `subscription` field to its consumer
    // route and answers with the status Pub/Sub understands (204 acks, anything else nacks).
    const result = await push.handle(
      {
        method: "POST",
        headers: c.req.raw.headers,
        body: await c.req.text(),
      },
      workers.dispatch,
    );
    return text((result as { status: number }).status);
  });
  app.post(`${CRON_ROUTE_PREFIX}:job`, async (c) => {
    const name = c.req.param("job");
    if (!workers.hostedJobs.has(name)) return text(404);
    if (!(await options.verifyCron?.(c.req.raw.headers))) return text(401);
    try {
      await (options.cronHandler ?? workers.cron())(name, clock.now());
      return text(204);
    } catch {
      log.error("Cron job failed", { job: name });
      // A non-2xx makes Cloud Scheduler retry per the job's retry configuration.
      return text(500);
    }
  });
  if (options.bootstrap) {
    const bootstrap = options.bootstrap;
    app.post(BOOTSTRAP_ROUTE, async (c) => {
      if (!(await options.verifyOperator?.(c.req.raw.headers)))
        return text(401);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return text(400);
      }
      return c.json((await bootstrap(body)) as object);
    });
  }
  // Registered last so the API, ingest and internal routes always win; `/api/**` never falls back.
  const ui = options.http.includes("api") ? options.ui : undefined;
  if (ui)
    app.on(
      ["GET", "HEAD"],
      "*",
      async (c, next) => (await ui(c.req.raw)) ?? next(),
    );
  return async (request) => app.fetch(request);
}
