import {
  type ActiveStore,
  AlertEmitter,
  type AlertsStackConfig,
  ARCHIVE_PROJECT_TOPIC,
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
  durableKvOf,
  FUNCTION_CRON_JOBS,
  type FunctionRole,
  IngestService,
  type KV,
  type Logger,
  NOTIFICATIONS_TOPIC,
  NotifierService,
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
  };
  /**
   * The stack's `subjectIndex` section (M4k3). With it, the API serves `erasure-requests`, the
   * consumers suppress and index, and the cron role runs the `erasure-worker` job (Cloud Run has
   * no archive role). Needs `secretSource`.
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
  /** The function's timeout in milliseconds; the erasure worker stops starting work at 60% of it. */
  invocationTimeoutMs?: number;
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
   * Defaults to false (Cloud Run hosts no archive role yet).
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
  if (roles.includes("archive"))
    // TODO(G-archive): the archive tier on GCP is deferred (GCP_PLAN D14).
    throw new Error("The archive role is not supported on Cloud Run yet");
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
  // Erasure by subject (M4k3): the same runtime on every function whose roles use it.
  const needsSubjects = roles.some((role) =>
    ["api", "consumer", "record"].includes(role),
  );
  const subjects = (() => {
    const config = options.subjectIndex;
    if (!config) return undefined;
    // Every function holds the store, and with it the durable KV facet, so the adapters no longer
    // tell which functions use erasure: the roles do (the cron role hosts the worker only
    // in a stack without an archive).
    if (
      !needsSubjects &&
      !(roles.includes("cron") && !(options.stackArchive ?? false))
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
  // Alerts (M7d): the emitter exists only in the roles that learn a transition and hold store
  // read, KV and the producer; the notifier never evaluates. The API gets channel names and
  // types, never the secret references.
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
  if (options.alerts && roles.includes("record") && !alertEmitter)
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
        rateRejection: options.rateRejection,
        clock,
        logger: log,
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
        ...(options.cors ? { cors: options.cors } : {}),
        ...(options.auth ? { auth: options.auth } : {}),
      }),
    );
  }
  const grouped = options.recordMode === "grouped";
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
          ...(options.publicApiUrl ? { publicUrl: options.publicApiUrl } : {}),
          retryDelay: adapters.queue.capabilities.delay,
        })
      : undefined;
  if (roles.includes("notifier") && !notifier)
    throw new Error("Notifier adapters are missing");
  // Without an archive (Cloud Run has none) the cron role hosts the erasure worker with a
  // lease-only holder; the stack only schedules the job there when it has a subject index.
  const erasureHost =
    subjects &&
    options.subjectIndex &&
    roles.includes("cron") &&
    adapters.store &&
    adapters.blob &&
    durableKvOf(adapters) &&
    adapters.queue
      ? createErasureHost({
          config: options.subjectIndex,
          subjects,
          store: adapters.store,
          blobs: adapters.blob,
          kv: durableKvOf(adapters) as KV,
          queue: adapters.queue,
          leases: createLeaseHolder({
            store: adapters.store,
            blobs: adapters.blob,
            queue: adapters.queue.producer,
            logger: log,
            clock,
            ...(options.invocationTimeoutMs === undefined
              ? {}
              : { invocationTimeoutMs: options.invocationTimeoutMs }),
          }),
          logger: log,
          clock,
          ...(options.invocationTimeoutMs === undefined
            ? {}
            : { invocationTimeoutMs: options.invocationTimeoutMs }),
        })
      : undefined;
  const dispatch: BatchHandler = async (batch) => {
    const results: Awaited<ReturnType<BatchHandler>> = [];
    for (const topic of ["ingest", "record", NOTIFICATIONS_TOPIC]) {
      const selected = batch.filter((delivery) => delivery.topic === topic);
      if (!selected.length) continue;
      const handler =
        topic === "ingest"
          ? consumer?.handle
          : topic === "record"
            ? record?.handle
            : notifier?.handle;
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
        delivery.topic !== NOTIFICATIONS_TOPIC &&
        delivery.topic !== ARCHIVE_PROJECT_TOPIC
      )
        results.push({ deliveryId: delivery.id, action: "retry" });
    // The archive topic has no consumer here; retry until the dead-letter policy takes it.
    for (const delivery of batch)
      if (delivery.topic === ARCHIVE_PROJECT_TOPIC)
        results.push({ deliveryId: delivery.id, action: "retry" });
    return results;
  };
  // The jobs a function platform schedules without an archive (the others need the archive tier).
  const hostedJobs = new Set<string>(
    roles.includes("cron")
      ? CRON_JOBS.filter(
          (job) =>
            cronJobRole(job, options.stackArchive ?? false) === "cron" &&
            (FUNCTION_CRON_JOBS.has(job.name) ||
              job.name === "retention" ||
              (job.name === "erasure-worker" && !!erasureHost)),
        ).map((job) => job.name)
      : [],
  );
  const physicals = new Set(options.queuePhysicals ?? []);
  app.post(`${PUSH_ROUTE_PREFIX}:physical`, async (c) => {
    const physical = c.req.param("physical");
    const push = adapters.queue?.push;
    if (
      !push ||
      (!consumer && !record && !notifier) ||
      !physicals.has(physical)
    )
      return text(404);
    // The adapter authenticates (verifyPush), maps the `subscription` field to its consumer
    // route and answers with the status Pub/Sub understands (204 acks, anything else nacks).
    const result = await push.handle(
      {
        method: "POST",
        headers: c.req.raw.headers,
        body: await c.req.text(),
      },
      dispatch,
    );
    return text((result as { status: number }).status);
  });
  app.post(`${CRON_ROUTE_PREFIX}:job`, async (c) => {
    const name = c.req.param("job");
    if (!hostedJobs.has(name)) return text(404);
    if (!(await options.verifyCron?.(c.req.raw.headers))) return text(401);
    try {
      await (options.cronHandler ?? defaultCron(options, log, erasureHost))(
        name,
        clock.now(),
      );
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
      ? {
          store: adapters.store,
          blobs: adapters.blob,
          archived: false,
          ...(erasureHost ? { subjectIndex: erasureHost.maintenance } : {}),
        }
      : undefined,
    erasureHost?.worker,
  );
}
