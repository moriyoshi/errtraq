import {
  type ArchivalOptions,
  type ArchiveLease,
  ArchiveWorker,
} from "./archival.js";
import type { Day, ProjectId, Timestamp } from "./domain.js";
import {
  ErasureService,
  ErasureSuppression,
  ErasureWorker,
} from "./erasure.js";
import type {
  ActiveStore,
  ArchiveStore,
  BlobStore,
  Clock,
  KV,
  Logger,
  ProjectLeaseToken,
  Queue,
  SecretSource,
} from "./ports.js";
import type { SubjectIndexStackConfig } from "./stack-model.js";
// Type-only: the Parquet code (`hyparquet`, `hyparquet-writer`) must stay unreachable from a
// function that never builds the index, so the runtime never imports the class itself.
import type {
  ParquetSubjectIndex,
  SubjectIndexFactory,
} from "./subject-index.js";
import {
  HmacSubjectReducer,
  type SubjectReducerConfig,
} from "./subject-reducer.js";
import {
  SUBJECT_FIELDS,
  SubjectIndexer,
  type SubjectStoragePolicy,
} from "./subject-storage.js";

const DAY_MS = 86_400_000;

/** The reducer configuration a stack's `subjectIndex` section describes. */
export function reducerConfigOf(
  config: SubjectIndexStackConfig,
): SubjectReducerConfig {
  return {
    fields: Object.fromEntries(
      SUBJECT_FIELDS.map((field) => [
        field,
        config.fields?.[field]?.index ?? "hmac",
      ]),
    ),
    peppers: config.peppers,
    writePepper: config.writePepper,
  };
}

/** The per-field storage modes of a stack's `subjectIndex` section (absent fields are raw). */
export function storagePolicyOf(
  config: SubjectIndexStackConfig,
): SubjectStoragePolicy {
  return Object.fromEntries(
    SUBJECT_FIELDS.flatMap((field) => {
      const storage = config.fields?.[field]?.storage;
      return storage ? [[field, storage]] : [];
    }),
  );
}

export interface SubjectRuntimeOptions {
  config: SubjectIndexStackConfig;
  secrets: Pick<SecretSource, "read">;
  store: Pick<ActiveStore, "meta">;
  /** The primary blob store; the index lives under `subject-index/`. */
  blobs: BlobStore;
  kv: KV;
  clock: Clock;
  logger?: Pick<Logger, "warn">;
  /**
   * Builds the Parquet index. Pass `createParquetSubjectIndex` only on a function whose roles use
   * the index (the consumer, and the host of the erasure worker and index maintenance): the index
   * module, and with it the Parquet reader and writer, is then the only thing that bundles them.
   * Without it `index` throws on use, which an API, record or ingest function never reaches.
   */
  createIndex?: SubjectIndexFactory;
}

/** The roles that build the index: they append to, look up in or maintain it. */
export const SUBJECT_INDEX_ROLES = ["consumer", "archive", "cron"] as const;

const unavailableIndex = new Proxy({} as ParquetSubjectIndex, {
  get: () => () => {
    throw new Error("The subject index is not built on this function");
  },
});

/**
 * The erasure side of a stack with a `subjectIndex` section: reducer, Parquet index, indexer (the
 * consumer's view), suppression list and the request service the API serves. Every platform
 * builds the same set from the same configuration.
 */
export function createSubjectRuntime(options: SubjectRuntimeOptions) {
  const { config } = options;
  const reducer = new HmacSubjectReducer({
    secrets: options.secrets,
    config: reducerConfigOf(config),
  });
  const index = options.createIndex
    ? options.createIndex({ blobs: options.blobs, meta: options.store.meta })
    : unavailableIndex;
  const indexer = new SubjectIndexer({
    reducer,
    storage: storagePolicyOf(config),
    logger: options.logger,
  });
  const suppression = new ErasureSuppression(
    options.kv,
    () => options.secrets.read(config.suppressionSecretId),
    reducer,
  );
  const service = new ErasureService({
    meta: options.store.meta,
    suppression,
    reducer,
    kv: options.kv,
    clock: options.clock,
  });
  return { reducer, index, indexer, suppression, service };
}

const unavailableArchive = new Proxy({} as ArchiveStore, {
  get: () => () => {
    throw new Error("No archive is selected");
  },
});

/**
 * The lease discipline without an archive. The archive worker's `acquire`, `renew` and `release`
 * only read and write the project's archive state, so a stack with a subject index but no archive
 * borrows them (the index and the erasure worker are fenced by the same lease); any use of the
 * archive itself throws. Do not call `handle` or `driveBatchToCompletion` on it.
 */
export function createLeaseHolder(
  options: Omit<ArchivalOptions, "archive">,
): ArchiveWorker {
  return new ArchiveWorker({ ...options, archive: unavailableArchive });
}

/** The fencing token of a held archive lease (what the index validates). */
export function leaseTokenOf(lease: ArchiveLease): ProjectLeaseToken | null {
  if (!lease.state.lease) return null;
  return {
    projectId: lease.state.projectId,
    owner: lease.owner,
    version: lease.state.version,
    until: lease.state.lease.until,
  };
}

export interface SubjectIndexMaintenanceOptions {
  index: ParquetSubjectIndex;
  store: Pick<ActiveStore, "projects">;
  leases: Pick<ArchiveWorker, "acquire" | "release" | "renew">;
  logger: Pick<Logger, "info" | "warn">;
  /** Days kept beyond a project's hot retention (default 1). */
  expiryMarginDays?: number;
}

/**
 * Compact every closed UTC day of every project's index and expire the days that no event can
 * still belong to (older than the project's hot retention plus a margin). Runs under the project's
 * archive lease, so it serializes with the erasure worker's lookups; a busy lease is skipped.
 */
export async function maintainSubjectIndex(
  options: SubjectIndexMaintenanceOptions,
  now: Timestamp,
): Promise<{ compacted: number; expired: number; busy: number }> {
  const result = { compacted: 0, expired: 0, busy: 0 };
  const today = now.slice(0, 10) as Day;
  let cursor: Parameters<ActiveStore["projects"]["list"]>[0];
  do {
    const page = await options.store.projects.list(cursor, 100);
    for (const project of page.items) {
      const lease = await options.leases.acquire(project.id as ProjectId);
      if (!lease) {
        result.busy++;
        continue;
      }
      try {
        const days = await options.index.days(project.id);
        const cutoff = new Date(
          Date.parse(now) -
            (project.retentionDays + (options.expiryMarginDays ?? 1)) * DAY_MS,
        )
          .toISOString()
          .slice(0, 10) as Day;
        for (const day of days) {
          if (day >= today) continue;
          await options.leases.renew(lease);
          const token = leaseTokenOf(lease);
          if (!token) throw new Error("The archive lease has no holder");
          if (day < cutoff) continue;
          await options.index.compact(project.id, day, token);
          result.compacted++;
        }
        await options.leases.renew(lease);
        const token = leaseTokenOf(lease);
        if (!token) throw new Error("The archive lease has no holder");
        const before = (await options.index.days(project.id)).length;
        await options.index.expire(project.id, cutoff, token);
        result.expired +=
          before - (await options.index.days(project.id)).length;
      } catch (error) {
        options.logger.warn("Subject index maintenance failed", {
          projectId: project.id,
          error: String(error),
        });
      } finally {
        await options.leases.release(lease).catch(() => undefined);
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  options.logger.info("Subject index maintenance finished", { ...result });
  return result;
}

export type SubjectRuntime = ReturnType<typeof createSubjectRuntime>;

export interface ErasureHostOptions {
  config: SubjectIndexStackConfig;
  subjects: Pick<SubjectRuntime, "reducer" | "index" | "suppression">;
  store: ActiveStore;
  blobs: BlobStore;
  kv: KV;
  queue: Pick<Queue, "capabilities">;
  /** Present on the archive role; absent on a host without an archive (the worker passes through). */
  archive?: ArchiveStore;
  /** The archive lease discipline: the archival worker, or `createLeaseHolder` without an archive. */
  leases: Pick<
    ArchiveWorker,
    "acquire" | "renew" | "release" | "driveBatchToCompletion"
  >;
  logger: Pick<Logger, "info" | "warn" | "error">;
  clock: Clock;
  /** The host function's timeout; the worker stops starting work at 60% of it. */
  invocationTimeoutMs?: number;
}

/**
 * The erasure worker (the `erasure-worker` cron job) and the index maintenance (compaction and
 * expiry, which the `retention` job runs) of the function that hosts them.
 */
export function createErasureHost(options: ErasureHostOptions) {
  const worker = new ErasureWorker({
    store: options.store,
    blobs: options.blobs,
    ...(options.archive ? { archive: options.archive } : {}),
    leases: options.leases,
    reducer: options.subjects.reducer,
    index: options.subjects.index,
    suppression: options.subjects.suppression,
    kv: options.kv,
    queue: options.queue,
    logger: options.logger,
    clock: options.clock,
    ...(options.invocationTimeoutMs === undefined
      ? {}
      : { invocationTimeoutMs: options.invocationTimeoutMs }),
  });
  const maintenance = (firedAt: Timestamp) =>
    maintainSubjectIndex(
      {
        index: options.subjects.index,
        store: options.store,
        leases: options.leases,
        logger: options.logger,
        expiryMarginDays: options.config.expiryMarginDays,
      },
      firedAt,
    );
  return { worker, maintenance };
}
