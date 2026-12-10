import {
  ARCHIVE_BUDGET_FRACTION,
  type ArchiveLease,
  ArchiveLeaseLostError,
  type ArchiveWorker,
  DEFAULT_ARCHIVE_INVOCATION_TIMEOUT_MS,
} from "./archival.js";
import {
  ArchiveBusyError,
  purgeProjectArchive,
} from "./archive-housekeeping.js";
import type {
  Cursor,
  Project,
  ProjectDeletion,
  ProjectId,
  Timestamp,
} from "./domain.js";
import { ERASURE_DRAIN_PREFIX, type ErasureSuppression } from "./erasure.js";
import { VersionConflictError } from "./errors.js";
import { MAX_INDEXED_TEXT_BYTES } from "./identifier-limits.js";
import type {
  ActiveStore,
  ArchiveStore,
  BlobStore,
  Clock,
  KV,
  Logger,
  PurgeFamily,
} from "./ports.js";
import {
  projectBlobPrefixes,
  subjectIndexPrefix,
} from "./project-blob-prefixes.js";
import { ownsOverflowBlob } from "./retention.js";
import { FAR_FUTURE } from "./subject-runtime.js";

/**
 * Project deletion (`.agents-docs/PROJECT_DELETE_PLAN.md`): `requestProjectDeletion` marks a
 * project (the request side, called by the DELETE route), `ProjectDeletionWorker` removes
 * everything the project owns in the background (the `project-delete` cron job).
 */

/** Default seconds a project waits after the request before its archive is purged and it is done. */
export const DEFAULT_PROJECT_DELETE_SETTLE_SEC = 3600;
/** Default rows one step removes per pass. */
export const DEFAULT_PROJECT_DELETE_ROW_BUDGET = 500;
/** Default projects one tick works on, oldest request first. */
export const DEFAULT_PROJECT_DELETE_PROJECTS_PER_TICK = 3;
/** Default passes one project gets per tick. */
export const DEFAULT_PROJECT_DELETE_PASSES_PER_TICK = 10;
/** Default age after which a pending project raises the lag warning (`archival-lag` style). */
export const DEFAULT_PROJECT_DELETE_LAG_ALARM_MS = 7 * 86_400_000;
/** Largest delete chunk every store adapter accepts (`retention.ts`). */
const DELETE_CHUNK = 25;
const BLOB_PAGE = 100;
const encoder = new TextEncoder();

/**
 * The store cannot purge a project (`capabilities.projectPurge` is false). Thrown by
 * `requestProjectDeletion` before anything changes; the route answers 501.
 */
export class ProjectDeletionUnsupportedError extends Error {
  override name = "ProjectDeletionUnsupportedError";
}

/** The slug a project takes when it is marked: `<slug>-deleted-<id>`, within the indexed bound. */
export function deletedSlug(slug: string, id: ProjectId): string {
  const suffix = `-deleted-${id}`;
  const room = MAX_INDEXED_TEXT_BYTES - encoder.encode(suffix).length;
  let base = "";
  let bytes = 0;
  for (const char of slug) {
    const size = encoder.encode(char).length;
    if (bytes + size > room) break;
    bytes += size;
    base += char;
  }
  return `${base}${suffix}`;
}

/**
 * Request the deletion of a live project (section 3.3): revoke every DSN key (ingest answers as
 * for an unknown key from now on), then mark the project with one compare-and-set `put` that
 * renames the slug (it is free for a new project at once) and bumps `alertRulesVersion` (a
 * concurrent rules write based on the old record loses with `VersionConflictError`). Keys first
 * on purpose: a request that dies in between leaves the project visible but unable to ingest, and
 * the client's retry converges. Nothing changes when the store cannot purge.
 *
 * `marked` is false when the project was already marked (or vanished) under a concurrent request:
 * the answer is still "being deleted". Idempotent.
 */
export async function requestProjectDeletion(
  store: Pick<ActiveStore, "projects" | "capabilities">,
  project: Project,
  by: ProjectDeletion["by"],
  now: Timestamp,
): Promise<{ marked: boolean }> {
  if (!store.capabilities.projectPurge)
    throw new ProjectDeletionUnsupportedError(
      "Project deletion is not supported by this store",
    );
  if (project.deletion) return { marked: false };
  await revokeProjectKeys(store.projects, project.id, now);
  let current = project;
  for (let attempt = 0; ; attempt++) {
    const next: Project = {
      ...current,
      slug: deletedSlug(current.slug, current.id),
      alertRulesVersion: (current.alertRulesVersion ?? 0) + 1,
      deletion: {
        state: "pending",
        requestedAt: now,
        ...(by && (by.issuer !== undefined || by.subject !== undefined)
          ? { by }
          : {}),
        originalSlug: current.slug,
      },
    };
    try {
      await store.projects.put(next, {
        expectedVersion: current.alertRulesVersion ?? 0,
      });
      return { marked: true };
    } catch (error) {
      if (!(error instanceof VersionConflictError)) throw error;
      const fresh = await store.projects.getAny(project.id);
      if (!fresh || fresh.deletion) return { marked: false };
      if (attempt >= 1) throw error;
      current = fresh;
    }
  }
}

/** Revoke every unrevoked key of the project; returns how many were revoked. */
async function revokeProjectKeys(
  projects: Pick<ActiveStore["projects"], "listKeys" | "putKey">,
  projectId: ProjectId,
  now: Timestamp,
): Promise<number> {
  let revoked = 0;
  for (const key of await projects.listKeys(projectId)) {
    if (key.revokedAt) continue;
    await projects.putKey({ ...key, revokedAt: now });
    revoked++;
  }
  return revoked;
}

export interface ProjectDeletionWorkerOptions {
  store: Pick<
    ActiveStore,
    "projects" | "events" | "purge" | "meta" | "capabilities"
  >;
  blobs: BlobStore;
  logger: Pick<Logger, "info" | "warn" | "error">;
  clock: Clock;
  /** Present when the stack has an archive: the project's archive rows are masked once. */
  archive?: ArchiveStore;
  /** The archive lease discipline; required with `archive` or `subjects`. */
  leases?: Pick<
    ArchiveWorker,
    "acquire" | "renew" | "release" | "driveBatchToCompletion"
  >;
  /**
   * Present when the stack has a subject index (the erasure host): unfinished erasure requests
   * get their suppression and drain markers cleared, and the project's subject-index files are
   * deleted under its archive lease.
   */
  subjects?: {
    suppression: Pick<ErasureSuppression, "retract">;
    kv: Pick<KV, "delete">;
  };
  /** Seconds after the request before the archive is purged and the project can finish. */
  settleSec?: number;
  maxProjectsPerTick?: number;
  /** Rows one step removes per pass. */
  rowBudget?: number;
  /** Passes one project gets per tick. */
  maxPassesPerTick?: number;
  /** Invocation budget; no new step starts past 60% of it. */
  invocationTimeoutMs?: number;
  /** A project pending longer than this raises a warning. */
  lagAlarmMs?: number;
}

export interface ProjectDeletionRunResult {
  /** Pending projects worked on this tick. */
  projects: number;
  /** Projects that received their tombstone this tick. */
  completed: number;
  /** Projects waiting for the settle delay, a busy archive lease or the next tick's verify pass. */
  waiting: number;
  /** True when the store cannot purge and nothing was done. */
  skipped: boolean;
}

interface PassResult {
  /** Rows deleted or keys revoked in steps 0 to 6, or the archive purged, this pass. */
  dirty: boolean;
  /** A step stopped on its row budget or the time budget. */
  incomplete: boolean;
  /** Blocked on the settle delay, a busy lease or a lost lease. */
  waiting: boolean;
  /** Not waiting, nothing deleted, nothing left: a candidate for the two-pass verification. */
  clean: boolean;
  archivePurgedAt?: Timestamp;
}

const FAMILY_ORDER: readonly PurgeFamily[] = ["issues", "bundles", "releases"];

/**
 * The `project-delete` cron job: take the pending projects, oldest request first, and run bounded,
 * idempotent passes over each (plan section 4.3), writing progress that cannot be re-derived to
 * the project record. A project is finished by a tombstone after two consecutive clean passes on
 * different ticks, the first at least `settleSec` after the request.
 */
export class ProjectDeletionWorker {
  private readonly settleMs: number;
  private readonly rowBudget: number;
  private readonly timeoutMs: number;
  private readonly maxProjects: number;
  private readonly maxPasses: number;
  private started = 0;
  constructor(private readonly options: ProjectDeletionWorkerOptions) {
    if ((options.archive || options.subjects) && !options.leases)
      throw new Error(
        "An archive or subject index requires the lease discipline",
      );
    this.timeoutMs =
      options.invocationTimeoutMs ?? DEFAULT_ARCHIVE_INVOCATION_TIMEOUT_MS;
    this.settleMs =
      (options.settleSec ?? DEFAULT_PROJECT_DELETE_SETTLE_SEC) * 1000;
    this.rowBudget = options.rowBudget ?? DEFAULT_PROJECT_DELETE_ROW_BUDGET;
    this.maxProjects =
      options.maxProjectsPerTick ?? DEFAULT_PROJECT_DELETE_PROJECTS_PER_TICK;
    this.maxPasses =
      options.maxPassesPerTick ?? DEFAULT_PROJECT_DELETE_PASSES_PER_TICK;
    for (const value of [this.rowBudget, this.maxProjects, this.maxPasses])
      if (!Number.isSafeInteger(value) || value < 1)
        throw new RangeError(
          "Project deletion limits must be positive integers",
        );
    // The archive lease lasts twice the invocation timeout: the settle delay must outlast it so a
    // stale holder has finished or lost its lease before the archive is purged.
    if (this.settleMs <= 2 * this.timeoutMs)
      throw new RangeError(
        "settleSec must exceed the archive lease timeout (twice the invocation timeout)",
      );
  }

  private now(): Timestamp {
    return this.options.clock.now();
  }
  private expired(): boolean {
    return (
      Date.parse(this.now()) - this.started >=
      ARCHIVE_BUDGET_FRACTION * this.timeoutMs
    );
  }

  /** Cron entry point. A failing project is logged and rethrown together with the others at the end. */
  async run(
    firedAt: Timestamp = this.now(),
  ): Promise<ProjectDeletionRunResult> {
    const { store, logger } = this.options;
    const result: ProjectDeletionRunResult = {
      projects: 0,
      completed: 0,
      waiting: 0,
      skipped: false,
    };
    if (!store.capabilities.projectPurge) {
      logger.warn("Project deletion skipped: the store does not support purge");
      return { ...result, skipped: true };
    }
    this.started = Date.parse(firedAt);
    const pending: Project[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await store.projects.listPendingDeletion(cursor, 100);
      pending.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    pending.sort((a, b) => {
      const byTime = (a.deletion?.requestedAt ?? "").localeCompare(
        b.deletion?.requestedAt ?? "",
      );
      return byTime || a.id.localeCompare(b.id);
    });
    const failures: unknown[] = [];
    for (const project of pending.slice(0, this.maxProjects)) {
      if (this.expired()) break;
      result.projects++;
      try {
        const outcome = await this.purgeProject(project, firedAt);
        if (outcome === "completed") result.completed++;
        else if (outcome === "waiting") result.waiting++;
      } catch (error) {
        logger.error("Project purge failed", {
          projectId: project.id,
          error: String(error),
        });
        failures.push(error);
      }
    }
    logger.info("Project deletion finished", { ...result });
    if (failures.length)
      throw new AggregateError(failures, "Project deletion had failures");
    return result;
  }

  /** Passes over one project until it is clean or waiting, or the tick's bounds are reached. */
  private async purgeProject(
    listed: Project,
    firedAt: Timestamp,
  ): Promise<"completed" | "waiting" | "working"> {
    const { store, logger } = this.options;
    const counts: Record<string, number> = {};
    let passes = 0;
    let outcome: "waiting" | "working" = "working";
    while (passes < this.maxPasses && !this.expired()) {
      const project = await store.projects.getAny(listed.id);
      const mark = project?.deletion;
      if (!project || !mark || mark.state !== "pending") return "working";
      passes++;
      const pass = await this.pass(project, counts);
      const now = this.now();
      const before = mark.purge;
      const purge: NonNullable<ProjectDeletion["purge"]> = {
        passes: (before?.passes ?? 0) + 1,
      };
      const archivePurgedAt = pass.archivePurgedAt ?? before?.archivePurgedAt;
      if (archivePurgedAt) purge.archivePurgedAt = archivePurgedAt;
      if (pass.clean) purge.cleanPassAt = before?.cleanPassAt ?? now;
      if (
        pass.clean &&
        before?.cleanPassAt &&
        Date.parse(now) > Date.parse(before.cleanPassAt)
      ) {
        if (await this.tombstone(project, purge, now, counts, passes))
          return "completed";
        return "working";
      }
      if (!(await this.writeProgress(project, purge))) return "working";
      if (pass.clean || pass.waiting) {
        outcome = "waiting";
        break;
      }
    }
    const age =
      Date.parse(firedAt) - Date.parse(listed.deletion?.requestedAt ?? firedAt);
    logger.info("Project purge", {
      projectId: listed.id,
      passes,
      ...counts,
      ageSec: Math.round(age / 1000),
    });
    if (age > (this.options.lagAlarmMs ?? DEFAULT_PROJECT_DELETE_LAG_ALARM_MS))
      logger.warn("Project deletion is lagging", {
        projectId: listed.id,
        ageSec: Math.round(age / 1000),
      });
    return outcome;
  }

  /**
   * Record progress with a compare-and-set on the project version (bumped like every write of a
   * pending project). Another tick that wrote first wins its fields; ours are merged on top once
   * and a second conflict ends this project's tick. Returns false when the record is gone or no
   * longer pending.
   */
  private async writeProgress(
    project: Project,
    purge: NonNullable<ProjectDeletion["purge"]>,
  ): Promise<boolean> {
    const { projects } = this.options.store;
    let current = project;
    let next = purge;
    for (let attempt = 0; attempt < 2; attempt++) {
      const mark = current.deletion;
      if (mark?.state !== "pending") return false;
      try {
        await projects.put(
          {
            ...current,
            alertRulesVersion: (current.alertRulesVersion ?? 0) + 1,
            deletion: { ...mark, purge: next },
          },
          { expectedVersion: current.alertRulesVersion ?? 0 },
        );
        return true;
      } catch (error) {
        if (!(error instanceof VersionConflictError)) throw error;
        const fresh = await projects.getAny(project.id);
        if (fresh?.deletion?.state !== "pending") return false;
        const theirs = fresh.deletion.purge;
        next = {
          ...next,
          passes: Math.max(next.passes, theirs?.passes ?? 0),
        };
        const archivePurgedAt = next.archivePurgedAt ?? theirs?.archivePurgedAt;
        if (archivePurgedAt) next.archivePurgedAt = archivePurgedAt;
        current = fresh;
      }
    }
    this.options.logger.info("Project purge progress lost a race", {
      projectId: project.id,
    });
    return false;
  }

  /** Replace the record with the tombstone (section 3.5). False when another tick got there. */
  private async tombstone(
    project: Project,
    purge: NonNullable<ProjectDeletion["purge"]>,
    now: Timestamp,
    counts: Record<string, number>,
    passes: number,
  ): Promise<boolean> {
    const mark = project.deletion;
    if (!mark) return false;
    try {
      await this.options.store.projects.put(
        {
          id: project.id,
          orgId: project.orgId,
          slug: project.slug,
          name: project.slug,
          retentionDays: 1,
          alertRulesVersion: (project.alertRulesVersion ?? 0) + 1,
          deletion: { ...mark, state: "deleted", completedAt: now, purge },
        },
        { expectedVersion: project.alertRulesVersion ?? 0 },
      );
    } catch (error) {
      if (error instanceof VersionConflictError) return false;
      throw error;
    }
    this.options.logger.info("Project deleted", {
      projectId: project.id,
      passes,
      ...counts,
    });
    return true;
  }

  /** One pass over the plan's steps 0 to 8. Never writes the project record. */
  private async pass(
    project: Project,
    counts: Record<string, number>,
  ): Promise<PassResult> {
    const { store, archive } = this.options;
    const id = project.id;
    const mark = project.deletion as ProjectDeletion;
    const add = (name: string, n: number) => {
      if (n) counts[name] = (counts[name] ?? 0) + n;
    };
    const result: PassResult = {
      dirty: false,
      incomplete: false,
      waiting: false,
      clean: false,
    };
    const work = (n: number) => {
      if (n > 0) result.dirty = true;
    };

    // 0. Keys first: nothing new is accepted after this.
    const revoked = await revokeProjectKeys(store.projects, id, this.now());
    add("keysRevoked", revoked);
    work(revoked);

    // 1. Erasure side effects, before the ledger is deleted.
    await this.clearErasureMarkers(id);

    // 2-6 stop at the time budget; whatever is left is the next pass's.
    const steps: (() => Promise<void>)[] = [
      async () => {
        const n = await this.events(id, result);
        add("events", n);
        work(n);
      },
      ...FAMILY_ORDER.map((family) => async () => {
        const n = await this.family(id, family, result);
        add(family, n);
        work(n);
      }),
      async () => {
        const n = await this.blobs(id, result);
        add("blobs", n);
        work(n);
      },
      async () => {
        const n = await this.subjectIndex(id, result);
        add("subjectIndexFiles", n);
        work(n);
      },
    ];
    for (const step of steps) {
      if (this.expired()) {
        result.incomplete = true;
        break;
      }
      await step();
      // Events before issues before releases ...: a step that hit its budget ends the pass, so
      // nothing later is deleted while what points at it still exists.
      if (result.incomplete) break;
    }

    const settled =
      Date.parse(this.now()) >= Date.parse(mark.requestedAt) + this.settleMs;
    let archiveDone = !archive || !!mark.purge?.archivePurgedAt;
    // 7. Settle, then the archive, once, after a pass that found nothing in steps 2 to 6.
    if (
      archive &&
      !archiveDone &&
      !result.dirty &&
      !result.incomplete &&
      !result.waiting
    ) {
      if (!settled) result.waiting = true;
      else if (await this.purgeArchive(id)) {
        result.archivePurgedAt = this.now();
        result.dirty = true;
        archiveDone = true;
      } else result.waiting = true;
    }
    // 8. Keys and metadata, after the archive step so the lease row is not recreated.
    if (
      archiveDone &&
      !result.incomplete &&
      !result.waiting &&
      !this.expired()
    ) {
      for (const family of ["keys", "meta"] as const) {
        const n = await this.family(id, family, result);
        add(family, n);
        work(n);
      }
    } else if (archiveDone) result.incomplete = true;
    // Waiting for the settle delay only matters once nothing else is left to do this tick.
    if (!settled && !result.dirty && !result.incomplete) result.waiting = true;
    result.clean =
      settled &&
      !result.dirty &&
      !result.incomplete &&
      !result.waiting &&
      archiveDone;
    return result;
  }

  private async clearErasureMarkers(projectId: ProjectId): Promise<void> {
    const { subjects, store } = this.options;
    if (!subjects) return;
    let cursor: Cursor | undefined;
    do {
      const page = await store.meta.listErasureRequests({
        projectId,
        cursor,
        limit: 100,
      });
      for (const request of page.items) {
        if (request.state === "done") continue;
        await subjects.suppression.retract(
          projectId,
          request.selector,
          request.requestedAt,
        );
        await subjects.kv.delete(
          `${ERASURE_DRAIN_PREFIX}${projectId}/${request.id}`,
        );
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  /** Step 2: events oldest first, each batch before its overflow payloads. */
  private async events(
    projectId: ProjectId,
    result: PassResult,
  ): Promise<number> {
    const { store, blobs, logger } = this.options;
    let deleted = 0;
    while (deleted < this.rowBudget) {
      const page = await store.events.scanOlderThan(projectId, FAR_FUTURE, {
        limit: Math.min(DELETE_CHUNK, this.rowBudget - deleted),
      });
      if (!page.items.length) {
        if (!page.nextCursor) return deleted;
        throw new Error(
          "Project purge scan returned an empty page with a cursor",
        );
      }
      await store.events.deleteBatch(
        projectId,
        page.items.map((item) => item.eventId),
      );
      deleted += page.items.length;
      for (const { eventId, payloadBlobKey } of page.items) {
        if (!payloadBlobKey) continue;
        // An unexpected key is left to the prefix sweep, which lists `payloads/<p>/` anyway.
        if (!ownsOverflowBlob(projectId, payloadBlobKey)) continue;
        try {
          await blobs.delete(payloadBlobKey);
        } catch {
          logger.warn("Overflow payload deletion failed", { eventId });
        }
      }
    }
    result.incomplete = true;
    return deleted;
  }

  /** Steps 3, 4 and 8: one purge family, bounded by the row budget. */
  private async family(
    projectId: ProjectId,
    family: PurgeFamily,
    result: PassResult,
  ): Promise<number> {
    let deleted = 0;
    while (deleted < this.rowBudget) {
      const page = await this.options.store.purge.deleteFamily(
        projectId,
        family,
        { limit: this.rowBudget - deleted },
      );
      deleted += page.deleted;
      if (!page.hasMore) return deleted;
      if (!page.deleted) break;
    }
    result.incomplete = true;
    return deleted;
  }

  /** Step 5: blob prefixes by listing, envelopes first. The listing is the index: no cursor. */
  private async blobs(
    projectId: ProjectId,
    result: PassResult,
  ): Promise<number> {
    let deleted = 0;
    for (const prefix of projectBlobPrefixes(projectId, {
      archive: !!this.options.archive,
    })) {
      const n = await this.sweepPrefix(prefix, this.rowBudget - deleted);
      deleted += n.deleted;
      if (n.hasMore) {
        result.incomplete = true;
        break;
      }
    }
    return deleted;
  }

  private async sweepPrefix(
    prefix: string,
    budget: number,
    afterEach?: () => Promise<void>,
  ): Promise<{ deleted: number; hasMore: boolean }> {
    const { blobs } = this.options;
    let deleted = 0;
    while (deleted < budget) {
      const page = await blobs.list(
        prefix,
        undefined,
        Math.min(BLOB_PAGE, budget - deleted),
      );
      if (!page.items.length) return { deleted, hasMore: false };
      for (const key of page.items) await blobs.delete(key);
      deleted += page.items.length;
      await afterEach?.();
    }
    return { deleted, hasMore: true };
  }

  /** Step 6: the subject index files, under the project's archive lease. */
  private async subjectIndex(
    projectId: ProjectId,
    result: PassResult,
  ): Promise<number> {
    const { subjects, leases, blobs, logger } = this.options;
    if (!subjects || !leases) return 0;
    const prefix = subjectIndexPrefix(projectId);
    // Nothing listed: no lease needed (and none created: acquiring writes the archive state row).
    if (!(await blobs.list(prefix, undefined, 1)).items.length) return 0;
    const lease: ArchiveLease | null = await leases.acquire(projectId);
    if (!lease) {
      result.waiting = true;
      return 0;
    }
    try {
      if (lease.state.batch)
        await leases.driveBatchToCompletion(projectId, lease);
      const swept = await this.sweepPrefix(prefix, this.rowBudget, () =>
        leases.renew(lease),
      );
      if (swept.hasMore) result.incomplete = true;
      await leases.release(lease);
      return swept.deleted;
    } catch (error) {
      if (error instanceof ArchiveLeaseLostError) {
        logger.warn("Project purge lost the archive lease", { projectId });
        result.waiting = true;
        return 0;
      }
      // The lease is left to expire; releasing could mask the original failure.
      throw error;
    }
  }

  /** Step 7: false when the archive is busy (retry next tick). */
  private async purgeArchive(projectId: ProjectId): Promise<boolean> {
    const { archive, leases, logger } = this.options;
    if (!archive || !leases) return true;
    try {
      await purgeProjectArchive({ archive, worker: leases, logger }, projectId);
      return true;
    } catch (error) {
      if (!(error instanceof ArchiveBusyError)) throw error;
      logger.info("Project archive is busy; purge retries next tick", {
        projectId,
      });
      return false;
    }
  }
}
