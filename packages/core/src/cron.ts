import {
  type ArchiveHousekeepingOptions,
  runArchiveHousekeeping,
} from "./archive-housekeeping.js";
import { runArchivePlanner } from "./archive-planner.js";
import {
  type BundleCleanupLimits,
  runBundleCleanup,
} from "./bundle-cleanup.js";
import type { Timestamp } from "./domain.js";
import type { ErasureWorker } from "./erasure.js";
import type {
  ActiveStore,
  BlobStore,
  CronHandler,
  Logger,
  ProjectRepo,
  QueueProducer,
} from "./ports.js";
import type { ProjectDeletionWorker } from "./project-deletion.js";
import { recoverStagedEnvelopes } from "./recover-ingest.js";
import { deleteExpiredEvents } from "./retention.js";
import { CRON_JOBS } from "./stack-model.js";
import { deleteExpiredStats } from "./stats.js";

/**
 * A KV whose expired rows are not removed by the store itself (D1) may sweep them on a cron tick:
 * at most `limit` rows, returning how many were removed.
 */
export interface ExpiringKV {
  sweepExpired(limit?: number): Promise<number>;
}
export const isExpiringKV = (kv: object): kv is ExpiringKV =>
  typeof (kv as Partial<ExpiringKV>).sweepExpired === "function";

/** Job registry: known jobs acknowledge after logging until implementations land. */
export function createCronHandler(
  logger: Pick<Logger, "info" | "warn" | "error">,
  recovery?: { blobs: BlobStore; queue: QueueProducer },
  cleanup?: {
    projects: Pick<ProjectRepo, "list">;
    releases: Parameters<typeof runBundleCleanup>[0]["releases"];
    blobs: BlobStore;
    limits?: BundleCleanupLimits;
  },
  /** Present when an archive is selected: enables the `archive-planner` job. */
  archival?: { projects: Pick<ProjectRepo, "list">; queue: QueueProducer },
  /**
   * The `retention` job, the stack's housekeeping entrypoint: it runs the tasks the stack has.
   * Statistics and event retention (events are left to the archival worker with `archived`, which
   * deletes them after commit), archive housekeeping with an archive, and subject-index
   * maintenance with a `subjectIndex`. Without an archive every platform (the function
   * platforms' `cron` role included) runs the full sweep.
   */
  retention?: {
    store: Pick<ActiveStore, "projects" | "events" | "stats">;
    blobs: BlobStore;
    archived?: boolean;
    /** With `archived`: archive-side housekeeping (hard retention, orphan sweeps, lag alarm). */
    housekeeping?: Omit<ArchiveHousekeepingOptions, "logger">;
    /** Upper bound on events deleted per project per tick. */
    maxEventsPerProject?: number;
    /** Subject index compaction and expiry (`maintainSubjectIndex`), run on every tick. */
    subjectIndex?: (firedAt: Timestamp) => Promise<unknown>;
  },
  /** The `erasure-worker` job (M4j); without it the job only logs that it is not implemented. */
  erasure?: Pick<ErasureWorker, "run">,
  /** The `project-delete` job (`ProjectDeletionWorker`); without it the job only logs. */
  projectDeletion?: Pick<ProjectDeletionWorker, "run">,
): CronHandler {
  const jobs: ReadonlyMap<string, CronHandler> = new Map(
    CRON_JOBS.map((job) => [
      job.name,
      async () => logger.warn("Cron job not implemented", { job: job.name }),
    ]),
  );
  return async (name, firedAt) => {
    if (name === "staged-recovery") {
      if (!recovery)
        throw new Error("Staged envelope recovery adapters are missing");
      await recoverStagedEnvelopes(recovery.blobs, recovery.queue, logger, {
        now: firedAt,
        minimumAgeMs: 10 * 60 * 1000,
      });
      return;
    }
    if (name === "bundle-cleanup") {
      if (!cleanup) throw new Error("Bundle cleanup adapters are missing");
      await runBundleCleanup(
        { ...cleanup, logger, persistCursor: true },
        firedAt,
        cleanup.limits,
      );
      return;
    }
    if (name === "erasure-worker" && erasure) {
      await erasure.run(firedAt);
      return;
    }
    if (name === "project-delete" && projectDeletion) {
      await projectDeletion.run(firedAt);
      return;
    }
    if (name === "archive-planner" && archival) {
      await runArchivePlanner({ ...archival, logger }, firedAt);
      return;
    }
    if (name === "retention" && retention) {
      // Hourly statistics buckets are not events: they expire on the same cron in both modes.
      if (retention.store.stats?.expiry === "explicit") {
        let statsCursor: Parameters<ProjectRepo["list"]>[0];
        do {
          const page = await retention.store.projects.list(statsCursor, 100);
          for (const project of page.items) {
            const swept = await deleteExpiredStats({
              store: retention.store,
              projectId: project.id,
              now: firedAt,
            });
            if (swept.deleted)
              logger.info("Statistics bucket sweep", {
                projectId: project.id,
                deleted: swept.deleted,
                hasMore: swept.hasMore,
              });
          }
          statsCursor = page.nextCursor ?? undefined;
        } while (statsCursor);
      }
      await retention.subjectIndex?.(firedAt);
      if (retention.archived) {
        if (retention.housekeeping)
          await runArchiveHousekeeping(
            { ...retention.housekeeping, logger },
            firedAt,
          );
        else logger.info("Retention left to archival", { job: name });
        return;
      }
      let cursor: Parameters<ProjectRepo["list"]>[0];
      do {
        const page = await retention.store.projects.list(cursor, 100);
        for (const project of page.items) {
          const swept = await deleteExpiredEvents({
            store: retention.store,
            blobs: retention.blobs,
            logger,
            projectId: project.id,
            retentionDays: project.retentionDays,
            now: firedAt,
            maxEvents: retention.maxEventsPerProject,
          });
          if (swept.deleted)
            logger.info("Retention sweep", {
              projectId: project.id,
              deleted: swept.deleted,
              hasMore: swept.hasMore,
            });
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return;
    }
    const job = jobs.get(name);
    if (!job) {
      logger.error("Unknown or missing cron job");
      return;
    }
    await job(name, firedAt);
  };
}

/** Five-field UTC cron matching: wildcards, steps, comma lists and integer values. */
export function cronMatches(schedule: string, date: Date): boolean {
  const fields = schedule.trim().split(/\s+/);
  const ranges = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ] as const;
  if (
    fields.length !== 5 ||
    fields.some(
      (field, index) =>
        !field ||
        field.split(",").some((part) => {
          if (part === "*") return false;
          if (/^\*\/\d+$/.test(part)) return Number(part.slice(2)) < 1;
          if (!/^\d+$/.test(part)) return true;
          const bounds = ranges[index];
          return (
            !bounds || Number(part) < bounds[0] || Number(part) > bounds[1]
          );
        }),
    )
  )
    throw new RangeError("Unsupported cron expression");
  const values = [
    date.getUTCMinutes(),
    date.getUTCHours(),
    date.getUTCDate(),
    date.getUTCMonth() + 1,
    date.getUTCDay(),
  ];
  const matches = fields.map((field, i) =>
    field
      ?.split(",")
      .some(
        (part) =>
          part === "*" ||
          (/^\*\/\d+$/.test(part) &&
            Number(part.slice(2)) > 0 &&
            ((values[i] ?? 0) - (ranges[i]?.[0] ?? 0)) %
              Number(part.slice(2)) ===
              0) ||
          (/^\d+$/.test(part) && Number(part) === values[i]),
      ),
  );
  if (!fields[2]?.startsWith("*") && !fields[4]?.startsWith("*"))
    return !!(
      matches[0] &&
      matches[1] &&
      matches[3] &&
      (matches[2] || matches[4])
    );
  return matches.every(Boolean);
}
