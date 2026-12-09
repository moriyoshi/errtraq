/**
 * The role-to-worker composition shared by the function platforms (M7g2b): which workers a
 * function with a given set of roles hosts (subject runtime, alert emitter, consumer, record
 * handler, notifier, archive worker, erasure host), the queue dispatch over them and the cron
 * handler over the jobs the function hosts. Only the transport stays in the platform: the Lambda
 * event router and Cloud Run's push and cron routes adapt their requests to `dispatch` and `cron`.
 * Workers-safe: no Node, no cloud SDK.
 *
 * TODO(G-archive): `aws-lambda` `createHandler` still carries its own copy of this composition (it
 * was left alone while another change touched it); it should adopt `composeRoleWorkers`, which
 * differs only in hosting a cron job only where its worker exists (a function with the `cron` role
 * in a stack without an archive hosts no `archive-planner`).
 */
import type {
  ActiveStore,
  AlertsStackConfig,
  ArchiveStore,
  BatchHandler,
  BlobStore,
  Clock,
  CronHandler,
  FunctionRole,
  KV,
  Logger,
  Queue,
  RateRejectionConfig,
  SecretSource,
  SubjectIndexFactory,
  SubjectIndexStackConfig,
} from "@moriyoshi/errtraq-core/runtime";
import {
  AlertEmitter,
  ARCHIVE_PROJECT_TOPIC,
  ArchiveWorker,
  alertLastKvOf,
  ConsumerService,
  CRON_JOBS,
  createCronHandler,
  createErasureHost,
  createLeaseHolder,
  createProjectDeletionHost,
  createSubjectRuntime,
  cronJobRole,
  DEFAULT_SNAPSHOT_EXPIRY_DAYS,
  durableKvOf,
  FUNCTION_CRON_JOBS,
  NOTIFICATIONS_TOPIC,
  NotifierService,
  projectReader,
  RecordHandler,
  releaseReader,
  SUBJECT_INDEX_ROLES,
} from "@moriyoshi/errtraq-core/runtime";

export interface RoleWorkerOptions {
  roles: readonly FunctionRole[];
  recordMode?: "direct" | "grouped";
  rateRejection?: RateRejectionConfig;
  adapters: {
    store?: ActiveStore;
    blob?: BlobStore;
    queue?: Queue;
    kv?: KV;
    /** The durable KV group; absent means the active store's KV facet (`store.kv`) serves it. */
    durableKv?: KV;
    /** Selected archive: the `archive` role runs the worker, planner and housekeeping with it. */
    archive?: ArchiveStore;
  };
  subjectIndex?: SubjectIndexStackConfig;
  createSubjectIndex?: SubjectIndexFactory;
  alerts?: AlertsStackConfig;
  /** Reads the peppers, the suppression secret and the channel secrets. */
  secretSource?: Pick<SecretSource, "read">;
  /** Stack-wide bound on the life of an archived event, in days (housekeeping only). */
  archiveRetentionDays?: number;
  /** Whether the stack selects an archive; defaults to whether this function has the `archive` role. */
  stackArchive?: boolean;
  /** The archive function's timeout: the worker and the erasure worker stop starting work at 60% of it. */
  archiveInvocationTimeoutMs?: number;
  /** Public origin of the API, for the notifier's issue links. */
  publicApiUrl?: string;
  clock: Clock;
  logger: Logger;
}

export interface RoleWorkers {
  /** The erasure runtime, for the API's `erasure-requests` route; absent without a `subjectIndex`. */
  subjects: ReturnType<typeof createSubjectRuntime> | undefined;
  /** Evaluates alert rules where a transition is learnt; the API shares it. */
  alertEmitter: AlertEmitter | undefined;
  consumer: ConsumerService | undefined;
  record: RecordHandler | undefined;
  notifier: NotifierService | undefined;
  archival: ArchiveWorker | undefined;
  erasureHost: ReturnType<typeof createErasureHost> | undefined;
  stackArchive: boolean;
  /** Whether any queue worker is present; a push to a function without one is refused. */
  consumes: boolean;
  /** Names of the cron jobs this function hosts. */
  hostedJobs: ReadonlySet<string>;
  /** Handles one queue batch across the topics this function consumes; the rest are retried. */
  dispatch: BatchHandler;
  /** The cron handler over the hosted jobs (`createCronHandler` with this function's workers). */
  cron(): CronHandler;
}

/** Build the workers a function hosts from its roles and adapters; throws when a role lacks its adapters. */
export function composeRoleWorkers(options: RoleWorkerOptions): RoleWorkers {
  const { roles, adapters, clock } = options;
  const log = options.logger;
  const has = (role: FunctionRole) => roles.includes(role);
  const stackArchive = options.stackArchive ?? has("archive");
  // Erasure by subject (M4k3). Every function whose roles touch the index, the suppression list or
  // the ledger builds the same runtime; the cron role gets the adapters only when the stack has no
  // archive (the erasure worker then runs there), so its absence elsewhere is not an error.
  const needsSubjects = roles.some((role) =>
    (
      ["api", "consumer", "record", "archive"] as readonly FunctionRole[]
    ).includes(role),
  );
  const subjects = (() => {
    const config = options.subjectIndex;
    if (!config) return undefined;
    if (!needsSubjects && !(has("cron") && !stackArchive)) return undefined;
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
  // Alerts (M7d): the emitter exists only in the roles that learn a transition and hold what it
  // needs (store read for the project's rules, KV markers, the producer for `notifications`).
  const alertEmitter =
    options.alerts &&
    (has("api") ||
      has("record") ||
      (has("consumer") && options.recordMode !== "grouped")) &&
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
  if (options.alerts && has("record") && !alertEmitter)
    throw new Error("Alert adapters are missing");
  // The archive role hosts the per-project worker, which also feeds the planner's and the
  // housekeeping job's lease discipline.
  const archival =
    has("archive") &&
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
  if (has("archive") && !archival)
    throw new Error("Archive adapters are missing");
  const grouped = options.recordMode === "grouped";
  if (
    grouped &&
    has("consumer") &&
    options.rateRejection?.issueRateLimit &&
    !adapters.store
  )
    throw new Error(
      "Grouped consumer adapters are missing project read access",
    );
  const consumer =
    has("consumer") &&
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
    has("record") && adapters.store && adapters.blob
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
  if (has("notifier") && !(options.alerts && options.secretSource))
    throw new Error(
      "The notifier needs the stack's alerts and a secret source",
    );
  const notifier =
    has("notifier") &&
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
  if (has("notifier") && !notifier)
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
    (archival || (has("cron") && !stackArchive))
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
  // The `project-delete` host is the erasure host's role: the archive role with the archive, or
  // the cron role of a stack without one.
  const projectDeletion =
    adapters.store &&
    adapters.blob &&
    (archival || (has("cron") && !stackArchive))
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
  // A job is hosted where its role is and where its worker exists: the planner needs the archive
  // worker, `erasure-worker` the erasure host (a stack without a `subjectIndex` schedules none).
  const hostedJobs = new Set<string>(
    CRON_JOBS.filter(
      (job) =>
        roles.includes(cronJobRole(job, stackArchive)) &&
        (FUNCTION_CRON_JOBS.has(job.name) ||
          job.name === "retention" ||
          (job.name === "archive-planner" && !!archival) ||
          (job.name === "erasure-worker" && !!erasureHost) ||
          (job.name === "project-delete" && !!projectDeletion)),
    ).map((job) => job.name),
  );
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
  const cron = (): CronHandler =>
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
                      : { archiveRetentionDays: options.archiveRetentionDays }),
                    snapshotExpiryDays: DEFAULT_SNAPSHOT_EXPIRY_DAYS,
                  }
                : undefined,
          }
        : undefined,
      erasureHost?.worker,
      projectDeletion,
    );
  return {
    subjects,
    alertEmitter,
    consumer,
    record,
    notifier,
    archival,
    erasureHost,
    stackArchive,
    consumes: !!(consumer || record || archival || notifier),
    hostedJobs,
    dispatch,
    cron,
  };
}
