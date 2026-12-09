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
  type CronHandler,
  createCronHandler,
  createErasureHost,
  createLeaseHolder,
  createProjectDeletionHost,
  createSubjectRuntime,
  DEFAULT_SNAPSHOT_EXPIRY_DAYS,
  durableKvOf,
  errorFields,
  type FunctionRole,
  IngestService,
  type KV,
  type Logger,
  NOTIFICATIONS_TOPIC,
  NotifierService,
  type PublicKeyTokenSigner,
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
  type UiHandler,
} from "@moriyoshi/errtraq-http";
import { Hono } from "hono";
import {
  createIssuerHandler,
  type IssuerHandlerOptions,
} from "./issuer-handler.js";
import { hostedCronJobs } from "./stack.js";

export interface RoleRuntimeOptions {
  roles: readonly FunctionRole[];
  http: readonly FunctionRole[];
  recordMode?: "direct" | "grouped";
  rateRejection?: RateRejectionConfig;
  rateLimit?: number | null;
  adapters: {
    store?: ActiveStore;
    blob?: BlobStore;
    queue?: Queue;
    kv?: KV;
    /** The durable KV group (erasure, project id counter); absent means the active store's KV facet (`store.kv`) serves it. */
    durableKv?: KV;
    /** Selected archive: the `archive` role writes it, the `api` role reads it for federated queries. */
    archive?: ArchiveStore;
  };
  /** The stack selects an archive: its jobs belong to the `archive` role, never to `cron`. */
  stackArchive?: boolean;
  /** Stack-wide bound on the life of an archived event, in days (housekeeping only). */
  archiveRetentionDays?: number;
  subjectIndex?: SubjectIndexStackConfig;
  createSubjectIndex?: SubjectIndexFactory;
  alerts?: AlertsStackConfig;
  secretSource?: Pick<SecretSource, "read">;
  /** The `issuer` role's signer and delivered settings; no other adapter is built for that role. */
  issuer?: {
    signer: PublicKeyTokenSigner;
    config: string | undefined;
    /** Set when the issuer terminates TLS itself (`ERRTRAQ_ISSUER_TLS`). */
    peerCertificate?: IssuerHandlerOptions["peerCertificate"];
  };
  /** The worker timeout in milliseconds; the erasure worker stops starting work at 60% of it. */
  invocationTimeoutMs?: number;
  ingestUrl?: string;
  publicApiUrl?: string;
  /** Origin of the `release` role: the API names it when it refuses a release-surface write. */
  releaseUrl?: string;
  /** The stack deploys the `release` role (`plan.release`): the API refuses release writes even without `releaseUrl`. */
  releaseElsewhere?: boolean;
  auth?: AuthSettings;
  cors?: { origins: string[] };
  ui?: UiHandler;
  clock?: Clock;
  logger: Logger;
  cronHandler?: CronHandler;
}

export interface RoleRuntime {
  /** The public HTTP application; absent for a role without HTTP. */
  fetch?: (request: Request, env?: unknown) => Promise<Response>;
  /** Pulls and handles deliveries until aborted; absent for a role that consumes no queue. */
  pull?: (signal: AbortSignal) => Promise<void>;
  /** Jobs the `--job` entry mode may run on this function. */
  jobs: ReadonlySet<string>;
  runJob(name: string): Promise<void>;
  /** Store, KV and blob reachability, cached briefly so probes do not hammer the backends. */
  ready(): Promise<boolean>;
}

const READY_CACHE_MS = 5000;
const READY_TIMEOUT_MS = 2000;

/** Whether the roles consume a queue: only those have a pull loop. */
const consumes = (roles: readonly FunctionRole[]) =>
  roles.some((role) =>
    ["consumer", "record", "notifier", "archive"].includes(role),
  );

/**
 * Compose the services of one function (a workload) from its roles. The public application serves
 * only the ingest and API routes; probes are answered by the platform's own listener, so no
 * external route can reach them.
 */
export function createRoleRuntime(options: RoleRuntimeOptions): RoleRuntime {
  const { roles, adapters } = options;
  if (roles.includes("archive") && roles.length > 1)
    throw new Error("The archive role runs in a workload of its own");
  const clock = options.clock ?? { now: () => toTimestamp(new Date()) };
  const log = options.logger;
  if (roles.includes("issuer")) {
    // The issuer holds the signer and nothing else, and never shares a workload (validation).
    if (roles.length > 1)
      throw new Error("The issuer role runs in a workload of its own");
    if (!options.issuer) throw new Error("The issuer needs its signer");
    return {
      fetch: createIssuerHandler({ ...options.issuer, logger: log }),
      jobs: new Set<string>(),
      async runJob() {
        throw new Error("The issuer workload runs no jobs");
      },
      // The signer was built (and, for KMS, its public key read) before this runtime existed.
      async ready() {
        return true;
      },
    };
  }
  const app = new Hono({ strict: false });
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
  const needsSubjects = roles.some((role) =>
    ["api", "consumer", "record", "archive"].includes(role),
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
        alertLastKv: alertLastKvOf(adapters, options.alerts),
        rateRejection: options.rateRejection,
        clock,
        logger: log,
        ...(adapters.archive ? { archive: adapters.archive } : {}),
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
        ...(options.cors ? { cors: options.cors } : {}),
        ...(options.auth ? { auth: options.auth } : {}),
      }),
    );
  }
  if (options.http.includes("release")) {
    // R2b: the release surface and whoami on an origin of its own; the bundle blob write grant
    // lives here. No UI, no ingest, no CORS.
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
  const grouped = options.recordMode === "grouped";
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
  if (roles.includes("consumer") && !consumer)
    throw new Error("Consumer adapters are missing");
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
  if (roles.includes("record") && !record)
    throw new Error("Record adapters are missing");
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
  // The archive role hosts the per-project worker, which also feeds the planner's and the
  // housekeeping job's lease discipline (the same split as Lambda, D6).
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
          ...(options.invocationTimeoutMs === undefined
            ? {}
            : { invocationTimeoutMs: options.invocationTimeoutMs }),
        })
      : undefined;
  if (roles.includes("archive") && !archival)
    throw new Error("Archive adapters are missing");
  const stackArchive = options.stackArchive ?? roles.includes("archive");
  // `erasure-worker` runs on the archive role (with the archive and the worker's lease discipline)
  // or, without an archive in the stack, on the cron role with a lease-only holder.
  const erasureHost =
    subjects &&
    options.subjectIndex &&
    (archival || (roles.includes("cron") && !stackArchive)) &&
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
          ...(archival && adapters.archive
            ? { archive: adapters.archive }
            : {}),
          leases:
            archival ??
            createLeaseHolder({
              store: adapters.store,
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
          ...(options.invocationTimeoutMs === undefined
            ? {}
            : { invocationTimeoutMs: options.invocationTimeoutMs }),
        })
      : undefined;
  // A delivery for a topic this function does not own is retried (never dropped); with one queue
  // per topic (`per-topic` mode) the queue adapter pulls only the queues this function owns.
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
            : topic === ARCHIVE_PROJECT_TOPIC
              ? archival?.handle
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
    const handled = new Set<string>([
      "ingest",
      "record",
      ARCHIVE_PROJECT_TOPIC,
      NOTIFICATIONS_TOPIC,
    ]);
    for (const delivery of batch)
      if (!handled.has(delivery.topic))
        results.push({ deliveryId: delivery.id, action: "retry" });
    return results;
  };
  const jobs = new Set<string>(
    hostedCronJobs({
      ...(options.subjectIndex ? { subjectIndex: options.subjectIndex } : {}),
      ...(stackArchive ? { archive: true } : {}),
    })
      .filter((job) => roles.includes(job.role))
      .filter(
        (job) => job.name !== "erasure-worker" || erasureHost !== undefined,
      )
      .filter(
        (job) => job.name !== "project-delete" || projectDeletion !== undefined,
      )
      .map((job) => job.name),
  );
  const cron =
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
            ...(erasureHost ? { subjectIndex: erasureHost.maintenance } : {}),
            // The lease and the engine live here, so housekeeping runs on this role.
            housekeeping:
              archival && adapters.archive
                ? {
                    store: adapters.store,
                    blobs: adapters.blob,
                    archive: adapters.archive,
                    worker: archival,
                    ...(options.archiveRetentionDays === undefined
                      ? {}
                      : { archiveRetentionDays: options.archiveRetentionDays }),
                    snapshotExpiryDays: DEFAULT_SNAPSHOT_EXPIRY_DAYS,
                  }
                : undefined,
          }
        : undefined,
      erasureHost?.worker,
      projectDeletion,
    );
  const ui = options.http.includes("api") ? options.ui : undefined;
  if (ui)
    app.on(
      ["GET", "HEAD"],
      "*",
      async (c, next) => (await ui(c.req.raw)) ?? next(),
    );
  const pull = adapters.queue?.pull;
  if (consumes(roles) && !pull)
    throw new Error("The queue adapter has no pull source");
  let readiness: { at: number; ok: boolean } | undefined;
  return {
    ...(options.http.length
      ? {
          fetch: async (request: Request) =>
            app.fetch(request) as Promise<Response>,
        }
      : {}),
    ...(consumes(roles) && pull
      ? { pull: (signal: AbortSignal) => pull.run(dispatch, signal) }
      : {}),
    jobs,
    async runJob(name) {
      if (!jobs.has(name)) throw new Error(`Unknown job ${name}`);
      await cron(name, clock.now());
    },
    async ready() {
      const now = Date.now();
      if (readiness && now - readiness.at < READY_CACHE_MS) return readiness.ok;
      let ok = true;
      const probes: Promise<unknown>[] = [];
      // Each probe names itself when it fails, so the one log line says which backend.
      const probe = (backend: string, run: () => Promise<unknown>) =>
        run().catch((error: unknown) => {
          throw Object.assign(new Error(backend), { cause: error });
        });
      const { store, kv, durableKv, blob } = adapters;
      // An ingest-only workload may hold a database user that reads project keys and nothing else
      // (per-role database users), so its probe is a key lookup that finds nothing.
      const keysOnly = roles.length === 1 && roles[0] === "ingest";
      if (store)
        probes.push(
          probe("store", () =>
            keysOnly
              ? store.projects.getKey("errtraq-readiness-probe")
              : store.projects.list(undefined, 1),
          ),
        );
      if (kv) probes.push(probe("kv", () => kv.get("errtraq/ready")));
      if (durableKv)
        probes.push(probe("durableKv", () => durableKv.get("errtraq/ready")));
      if (blob) probes.push(probe("blob", () => blob.head("cron/ready")));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(probes),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("timeout")),
              READY_TIMEOUT_MS,
            );
          }),
        ]);
      } catch (error) {
        ok = false;
        // On a state change only: a probe runs every few seconds. Names and codes, no messages.
        if (readiness?.ok !== false)
          log.warn("Readiness probe failed", {
            backend:
              error instanceof Error ? error.message.slice(0, 16) : "timeout",
            ...errorFields(
              error instanceof Error && error.cause ? error.cause : error,
            ),
          });
      } finally {
        clearTimeout(timer);
      }
      readiness = { at: now, ok };
      return ok;
    },
  };
}
