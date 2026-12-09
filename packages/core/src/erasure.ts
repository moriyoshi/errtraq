import {
  ARCHIVE_BUDGET_FRACTION,
  type ArchiveLease,
  ArchiveLeaseLostError,
  type ArchiveWorker,
  DEFAULT_ARCHIVE_INVOCATION_TIMEOUT_MS,
} from "./archival.js";
import {
  type ArchiveErasureSelector,
  type Cursor,
  type ErasureId,
  type ErasureRequest,
  type ErasureStatus,
  type EventId,
  type ProjectId,
  type ReducedSubjectKey,
  type StoredEvent,
  type SubjectEventRef,
  type SubjectField,
  type SubjectSelector,
  type Timestamp,
  toTimestamp,
} from "./domain.js";
import {
  InvalidSubjectValueError,
  NotFoundError,
  UnsupportedQueryError,
  VersionConflictError,
} from "./errors.js";
import type {
  ActiveStore,
  ArchiveStore,
  BlobStore,
  Clock,
  ErasureSubjectIndex,
  IdGen,
  KV,
  Logger,
  MetaRepo,
  ProjectLeaseToken,
  Queue,
  SubjectReducer,
} from "./ports.js";
import { ownsOverflowBlob } from "./retention.js";
import { normalizeSubjectValue } from "./subject-reducer.js";

/**
 * End-user erasure (M4j): the two-phase ledger without the physical path. A request is an
 * `ErasureRequest` in `MetaRepo`; the worker moves it through
 *
 *   received -> active-purged -> archive-masked -> archive-erased -> done
 *
 * every step being a compare-and-set on the ledger version and idempotent, so a worker resumes
 * from the stored state after a crash at any point. The KV suppression list closes the gap for
 * events still queued: the consumer and the record handler drop an event of a suppressed subject
 * with `receivedAt <= requestedAt` before rate limiting and before publishing.
 */

const SUPPRESSION_PREFIX = "erasure-suppress/";
const DRAIN_PREFIX = "erasure-drain/";
/** The two erasure KV key prefixes (durable group, see `kv-groups.ts`). */
export const ERASURE_SUPPRESSION_PREFIX = SUPPRESSION_PREFIX;
export const ERASURE_DRAIN_PREFIX = DRAIN_PREFIX;
/** Blob key of the list of archive files a request touched (it can exceed a KV item). */
export const erasureFilesKey = (projectId: ProjectId, id: ErasureId) =>
  `erasure/${projectId}/${id}/files.json`;
const DEFAULT_DRAIN_MARGIN_SEC = 3600;
const MAX_VALUE_LENGTH = 1024;
export const MAX_ERASURE_EVENT_IDS = 1000;

export class InvalidErasureRequestError extends Error {
  override name = "InvalidErasureRequestError";
}

const FIELD_BY_KIND = {
  userId: "id",
  email: "email",
  username: "username",
  ipAddress: "ipAddress",
} as const satisfies Record<
  SubjectField,
  keyof NonNullable<StoredEvent["user"]>
>;

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");

/** HMAC-SHA-256 over a length-framed message; the secret is the salt of the ledger and KV keys. */
async function hmacHex(
  secret: string | Promise<string>,
  parts: readonly string[],
) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(await secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(JSON.stringify(parts)),
    ),
  );
}

/** Validate a request body into a selector; throws `InvalidErasureRequestError`. */
export function parseSubjectSelector(value: unknown): SubjectSelector {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new InvalidErasureRequestError("The selector must be an object");
  const raw = value as Record<string, unknown>;
  if (raw.kind === "eventIds") {
    const ids = raw.eventIds;
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > MAX_ERASURE_EVENT_IDS ||
      !ids.every(
        (id) =>
          typeof id === "string" &&
          id.length > 0 &&
          id.length <= MAX_VALUE_LENGTH,
      )
    )
      throw new InvalidErasureRequestError(
        `eventIds must hold 1 to ${MAX_ERASURE_EVENT_IDS} non-empty strings`,
      );
    return { kind: "eventIds", eventIds: [...new Set(ids)] as EventId[] };
  }
  if (
    typeof raw.kind === "string" &&
    Object.hasOwn(FIELD_BY_KIND, raw.kind) &&
    typeof raw.value === "string" &&
    raw.value.length > 0 &&
    raw.value.length <= MAX_VALUE_LENGTH
  )
    return {
      kind: raw.kind as SubjectField,
      value: raw.value,
    };
  throw new InvalidErasureRequestError(
    "The selector kind must be userId, email, username, ipAddress or eventIds, with a value",
  );
}

/**
 * The durable KV suppression list. Entries are keyed by the reducer's keys: a field selector is
 * reduced with `readKeys` (every active pepper version), an event is matched with its own write
 * keys, and the pair `(field, version, digest)` is hashed once more with the deployment's erasure
 * secret, so a KV key neither carries the subject nor links to an index digest.
 */
export class ErasureSuppression {
  constructor(
    private readonly kv: Pick<KV, "get" | "put" | "delete">,
    secret: string | (() => Promise<string>),
    private readonly reducer: Pick<SubjectReducer, "readKeys" | "writeKey">,
  ) {
    if (!secret) throw new Error("The erasure secret must not be empty");
    // A function reads the secret from the secret store on first use (and again after a failure).
    this.source = secret;
  }
  private readonly source: string | (() => Promise<string>);
  private cached: Promise<string> | undefined;
  private get secret(): Promise<string> {
    if (typeof this.source === "string") return Promise.resolve(this.source);
    if (!this.cached) {
      const read = this.source().then((value) => {
        if (!value) throw new Error("The erasure secret must not be empty");
        return value;
      });
      this.cached = read;
      read.catch(() => {
        if (this.cached === read) this.cached = undefined;
      });
    }
    return this.cached;
  }

  private async keyFor(
    projectId: ProjectId,
    kind: SubjectField | "eventId",
    ...value: string[]
  ) {
    return `${SUPPRESSION_PREFIX}${projectId}/${kind}/${await hmacHex(this.secret, ["suppress", projectId, kind, ...value])}`;
  }
  private async keysOf(projectId: ProjectId, selector: SubjectSelector) {
    if (selector.kind === "eventIds")
      return Promise.all(
        selector.eventIds.map((id) => this.keyFor(projectId, "eventId", id)),
      );
    const keys = await this.reducer.readKeys(
      projectId,
      selector.kind,
      selector.value,
    );
    return Promise.all(
      keys.map((key) =>
        this.keyFor(projectId, key.field, key.version, key.digest),
      ),
    );
  }
  private static parse(value: string | null): string | null {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as { r?: unknown };
      return typeof parsed.r === "string" ? parsed.r : null;
    } catch {
      return null;
    }
  }

  /**
   * Publish or re-assert a request's entries. The stored `requestedAt` only grows, so an older
   * request of the same subject never narrows a newer one. Idempotent.
   */
  async publish(
    projectId: ProjectId,
    selector: SubjectSelector,
    requestedAt: Timestamp,
    erasureId: ErasureId,
  ): Promise<void> {
    for (const key of await this.keysOf(projectId, selector)) {
      const current = ErasureSuppression.parse(await this.kv.get(key));
      if (current && current >= requestedAt) continue;
      await this.kv.put(key, JSON.stringify({ r: requestedAt, e: erasureId }));
    }
  }

  /** Drop a request's entries unless a later request of the same subject extended them. */
  async retract(
    projectId: ProjectId,
    selector: SubjectSelector,
    requestedAt: Timestamp,
  ): Promise<void> {
    for (const key of await this.keysOf(projectId, selector)) {
      const current = ErasureSuppression.parse(await this.kv.get(key));
      if (current === null || current <= requestedAt) await this.kv.delete(key);
    }
  }

  /**
   * True when the event belongs to a suppressed subject and was received before the request.
   * `keys` are the event's write keys when the caller already has them (the stored event may hold
   * only a digest or nothing); otherwise they are derived from the event's identity fields.
   */
  async matches(
    event: Pick<StoredEvent, "projectId" | "eventId" | "receivedAt" | "user">,
    keys?: readonly ReducedSubjectKey[],
  ): Promise<boolean> {
    const derived = keys ?? (await this.writeKeysOf(event));
    const probes: Promise<boolean>[] = [
      this.keyFor(event.projectId, "eventId", event.eventId).then(
        async (key) => (await this.kv.get(key)) !== null,
      ),
    ];
    for (const key of derived)
      probes.push(
        this.keyFor(event.projectId, key.field, key.version, key.digest).then(
          async (kvKey) => {
            const requestedAt = ErasureSuppression.parse(
              await this.kv.get(kvKey),
            );
            return requestedAt !== null && event.receivedAt <= requestedAt;
          },
        ),
      );
    return (await Promise.all(probes)).some(Boolean);
  }

  private async writeKeysOf(
    event: Pick<StoredEvent, "projectId" | "user">,
  ): Promise<ReducedSubjectKey[]> {
    const keys: ReducedSubjectKey[] = [];
    for (const [field, property] of Object.entries(FIELD_BY_KIND)) {
      const value = event.user?.[property];
      if (!value) continue;
      try {
        const key = await this.reducer.writeKey(
          event.projectId,
          field as SubjectField,
          value,
        );
        if (key) keys.push(key);
      } catch (error) {
        // A value the reducer rejects was never indexed, so no selector can name it.
        if (!(error instanceof InvalidSubjectValueError)) throw error;
      }
    }
    return keys;
  }

  /** Salted audit hash that replaces the selector when a request is done. */
  hashSelector(
    projectId: ProjectId,
    erasureId: ErasureId,
    selector: SubjectSelector,
  ): Promise<string> {
    return hmacHex(this.secret, [
      "selector",
      projectId,
      erasureId,
      JSON.stringify(selector),
    ]);
  }
}

export interface ErasureServiceOptions {
  meta: Pick<
    MetaRepo,
    "getErasureRequest" | "listErasureRequests" | "compareAndSetErasureRequest"
  >;
  suppression: ErasureSuppression;
  /** Rejects a request the project cannot honor (a field with no reduction). */
  reducer: Pick<SubjectReducer, "supports">;
  /** Holds the operator drain confirmations. */
  kv: Pick<KV, "put" | "get" | "delete">;
  clock: Clock;
  ids?: IdGen;
}

/** The request side of the ledger: what the HTTP API calls. */
export class ErasureService {
  constructor(private readonly options: ErasureServiceOptions) {}

  /**
   * Persist a request in `received` and publish its suppression before returning. If the
   * publication fails the request exists and the worker re-asserts it, but the caller sees the
   * error and must not assume the subject is suppressed yet.
   */
  async request(
    projectId: ProjectId,
    selector: SubjectSelector,
  ): Promise<ErasureRequest> {
    if (selector.kind !== "eventIds") {
      if (!(await this.options.reducer.supports(projectId, selector.kind)))
        throw new UnsupportedQueryError(
          `Erasure by ${selector.kind} is not available for this project`,
        );
    }
    const now = this.options.clock.now();
    const id = (this.options.ids?.next() ?? crypto.randomUUID()) as ErasureId;
    const request: ErasureRequest = {
      id,
      projectId,
      version: 0,
      requestedAt: now,
      stateChangedAt: now,
      state: "received",
      selector,
    };
    await this.options.meta.compareAndSetErasureRequest(
      projectId,
      id,
      null,
      request,
    );
    await this.options.suppression.publish(projectId, selector, now, id);
    return request;
  }

  get(projectId: ProjectId, id: ErasureId) {
    return this.options.meta.getErasureRequest(projectId, id);
  }
  list(options: {
    projectId: ProjectId;
    state?: ErasureStatus;
    cursor?: Cursor;
    limit?: number;
  }) {
    return this.options.meta.listErasureRequests(options);
  }

  /**
   * Operator override (D8 option a): declare the main queue drained, so the worker may complete
   * the request without waiting for the retention deadline. Returns false for an unknown or
   * finished request.
   */
  async confirmDrain(projectId: ProjectId, id: ErasureId): Promise<boolean> {
    const request = await this.get(projectId, id);
    if (!request || request.state === "done") return false;
    await this.options.kv.put(`${DRAIN_PREFIX}${projectId}/${id}`, "1");
    return true;
  }
}

export interface ErasureWorkerOptions {
  store: Pick<ActiveStore, "events" | "issues" | "meta" | "projects">;
  blobs: BlobStore;
  /** Absent: an active-store-only stack; the archive states pass through without side effects. */
  archive?: ArchiveStore;
  /** The archival worker's lease discipline; required with `archive`. */
  leases?: Pick<
    ArchiveWorker,
    "acquire" | "renew" | "release" | "driveBatchToCompletion"
  >;
  reducer: SubjectReducer;
  index: ErasureSubjectIndex;
  suppression: ErasureSuppression;
  kv: Pick<KV, "get" | "delete">;
  /**
   * Main queue: `retentionSec` and, with a dead-letter queue, `deadLetterRetentionSec` feed the D8
   * completion deadline.
   */
  queue: {
    capabilities: Partial<
      Pick<
        Queue["capabilities"],
        "retentionSec" | "deadLetterRetentionSec" | "dlq"
      >
    >;
  };
  /** Files per `hardErase` call (default 50); the lease is renewed between chunks. */
  hardEraseChunkSize?: number;
  logger: Pick<Logger, "info" | "warn" | "error">;
  clock: Clock;
  /** Margin added to the queue retention before `done` (default one hour). */
  drainMarginSec?: number;
  /** Invocation budget; the worker stops starting work at 60% of it. */
  invocationTimeoutMs?: number;
  /** Subject index page size (default 100). */
  purgePageSize?: number;
}

export interface ErasureRunResult {
  /** Requests examined. */
  requests: number;
  /** Ledger transitions made. */
  transitions: number;
  /** Requests that reached `done` in this run. */
  completed: number;
  /** Requests waiting for a busy lease, the drain deadline or an engine capability. */
  blocked: number;
  /** Requests left alone because their project is deleted or being deleted. */
  skipped: number;
}

const PIPELINE: readonly Exclude<ErasureStatus, "done">[] = [
  "received",
  "active-purged",
  "archive-masked",
  "archive-erased",
];

/** The `erasure-worker` job: resume every unfinished request from its stored state. */
export class ErasureWorker {
  private readonly timeoutMs: number;
  constructor(private readonly options: ErasureWorkerOptions) {
    if (options.archive && !options.leases)
      throw new Error("An archive requires the archive lease discipline");
    this.timeoutMs =
      options.invocationTimeoutMs ?? DEFAULT_ARCHIVE_INVOCATION_TIMEOUT_MS;
  }

  private now(): Timestamp {
    return this.options.clock.now();
  }

  /** Cron entry point. Failures of one request are logged and rethrown together at the end. */
  async run(firedAt: Timestamp = this.now()): Promise<ErasureRunResult> {
    const { store, logger } = this.options;
    const started = Date.parse(firedAt);
    const result: ErasureRunResult = {
      requests: 0,
      transitions: 0,
      completed: 0,
      blocked: 0,
      skipped: 0,
    };
    // A project being deleted (or already a tombstone) is the purge job's: stepping its requests
    // would mask archive rows that are about to go and recreate lease rows (plan 8.1). A project
    // with no row at all is not hidden by deletion, so its requests proceed as before.
    const hiddenProjects = new Map<string, boolean>();
    const isHidden = async (projectId: ProjectId): Promise<boolean> => {
      let hidden = hiddenProjects.get(projectId);
      if (hidden === undefined) {
        hidden = !!(await store.projects.getAny(projectId))?.deletion;
        hiddenProjects.set(projectId, hidden);
      }
      return hidden;
    };
    const failures: unknown[] = [];
    const budgetLeft = () =>
      Date.parse(this.now()) - started <
      ARCHIVE_BUDGET_FRACTION * this.timeoutMs;
    // Later states first, so a request that is nearly done is not starved by new ones.
    for (const state of [...PIPELINE].reverse()) {
      let cursor: Cursor | undefined;
      let exhausted = false;
      do {
        const page = await store.meta.listErasureRequests({
          state,
          cursor,
          limit: 50,
        });
        for (const listed of page.items) {
          if (!budgetLeft()) {
            exhausted = true;
            break;
          }
          if (await isHidden(listed.projectId)) {
            result.skipped++;
            continue;
          }
          result.requests++;
          try {
            let current: ErasureRequest | null = listed;
            while (current && current.state !== "done" && budgetLeft()) {
              const next = await this.step(current);
              if (!next) {
                result.blocked++;
                break;
              }
              result.transitions++;
              if (next.state === "done") result.completed++;
              current = next;
            }
          } catch (error) {
            logger.error("Erasure step failed", {
              erasureId: listed.id,
              projectId: listed.projectId,
              state: listed.state,
              error: String(error),
            });
            failures.push(error);
          }
        }
        cursor = exhausted ? undefined : (page.nextCursor ?? undefined);
      } while (cursor);
      if (exhausted) break;
    }
    logger.info("Erasure worker finished", { ...result });
    if (failures.length)
      throw new AggregateError(failures, "Erasure worker had failures");
    return result;
  }

  /** One transition of one request. Null when it cannot advance now (busy, waiting, lost CAS). */
  async step(request: ErasureRequest): Promise<ErasureRequest | null> {
    switch (request.state) {
      case "received":
        return this.purgeActive(request);
      case "active-purged":
        return this.mask(request);
      case "archive-masked":
        return this.erase(request);
      case "archive-erased":
        return this.complete(request);
      case "done":
        return null;
    }
  }

  /**
   * Run `work` under the project's archive lease with no batch in flight, so no batch containing
   * the subject's rows can commit after the mask (the race of Verification (e)). Null when the
   * lease is busy or was lost. Without an archive there is nothing to serialize with.
   */
  private async withLease<T>(
    projectId: ProjectId,
    work: (lease: ArchiveLease | null) => Promise<T>,
  ): Promise<T | null> {
    const { leases, logger } = this.options;
    if (!leases) return work(null);
    const lease = await leases.acquire(projectId);
    if (!lease) return null;
    try {
      if (lease.state.batch)
        await leases.driveBatchToCompletion(projectId, lease);
      const result = await work(lease);
      await leases.release(lease);
      return result;
    } catch (error) {
      if (error instanceof ArchiveLeaseLostError) {
        logger.warn("Erasure lost the archive lease", { projectId });
        return null;
      }
      // The lease is left to expire; releasing could mask the original failure.
      throw error;
    }
  }

  private token(lease: ArchiveLease | null): ProjectLeaseToken | undefined {
    if (!lease?.state.lease) return undefined;
    return {
      projectId: lease.state.projectId,
      owner: lease.owner,
      version: lease.state.version,
      until: lease.state.lease.until,
    };
  }

  /**
   * Fence, then CAS the ledger entry to `state`. Null when another worker already advanced it.
   * `patch` sets the new state's fields; the selector survives until `done`.
   */
  private async transition(
    lease: ArchiveLease | null,
    previous: ErasureRequest,
    state: Exclude<ErasureStatus, "done">,
    patch: Partial<
      Pick<
        ErasureRequest,
        "maskSnapshotId" | "rewriteSnapshotId" | "filesBlobKey"
      >
    > = {},
  ): Promise<ErasureRequest | null> {
    if (previous.state === "done") return null;
    if (lease) await this.options.leases?.renew(lease);
    const next = {
      ...previous,
      ...patch,
      state,
      version: previous.version + 1,
      stateChangedAt: this.now(),
    } as ErasureRequest;
    return this.cas(previous, next);
  }

  private async cas(
    previous: ErasureRequest,
    next: ErasureRequest,
  ): Promise<ErasureRequest | null> {
    try {
      await this.options.store.meta.compareAndSetErasureRequest(
        previous.projectId,
        previous.id,
        previous.version,
        next,
      );
    } catch (error) {
      if (error instanceof VersionConflictError) return null;
      throw error;
    }
    this.options.logger.info("Erasure transition", {
      erasureId: next.id,
      projectId: next.projectId,
      from: previous.state,
      to: next.state,
    });
    return next;
  }

  /** The reduced keys of a field selector; null for an event-id selector. */
  private async keysOf(
    request: ErasureRequest & { selector: SubjectSelector },
  ): Promise<readonly ReducedSubjectKey[] | null> {
    const { selector } = request;
    if (selector.kind === "eventIds") return null;
    const keys = await this.options.reducer.readKeys(
      request.projectId,
      selector.kind,
      selector.value,
    );
    if (!keys.length)
      throw new UnsupportedQueryError(
        `Erasure by ${selector.kind} is not available for this project`,
      );
    return keys;
  }

  private async archiveSelector(
    request: ErasureRequest & { selector: SubjectSelector },
  ): Promise<ArchiveErasureSelector> {
    const keys = await this.keysOf(request);
    const { selector } = request;
    // The archive also gets the normalized value: rows of a field kept `raw` (the default, and
    // whatever a field held before its storage mode changed) hold plaintext, never a digest, and
    // nothing else would match them. Held in memory for the match only (ArchiveErasureSelector).
    return keys
      ? selector.kind === "eventIds"
        ? { kind: "reduced", keys }
        : {
            kind: "reduced",
            keys,
            raw: [
              {
                field: selector.kind,
                value: normalizeSubjectValue(selector.kind, selector.value),
              },
            ],
          }
      : {
          kind: "eventIds",
          eventIds: (request.selector as { eventIds: EventId[] }).eventIds,
        };
  }

  /**
   * Delete the subject's active events (payload blob first, so a crash cannot strand a payload
   * that no event points to any more), then their index entries. Returns the events deleted.
   * Re-running finds nothing: an event that is gone is skipped and its stale entry removed.
   */
  private async purgeEvents(
    request: ErasureRequest & { selector: SubjectSelector },
    lease: ArchiveLease | null,
  ): Promise<number> {
    const { store, blobs, index, logger } = this.options;
    const { projectId, selector } = request;
    const pageSize = this.options.purgePageSize ?? 100;
    let deleted = 0;
    const removeRefs = async (refs: SubjectEventRef[]) => {
      for (const ref of refs) {
        const event = await store.events.get(projectId, ref.eventId);
        if (!event) continue;
        // A field selector never erases data received after the request (new data of the
        // subject); an event-id selector names its rows.
        if (
          selector.kind !== "eventIds" &&
          event.receivedAt > request.requestedAt
        )
          continue;
        if (event.payloadBlobKey) {
          if (ownsOverflowBlob(projectId, event.payloadBlobKey))
            await blobs.delete(event.payloadBlobKey);
          else
            logger.warn("Skipping unexpected overflow payload key", {
              eventId: event.eventId,
            });
        }
        await store.events.deleteBatch(projectId, [event.eventId]);
        deleted++;
      }
      // Count-preserving: only the latest-event pointer of each touched issue moves. The issues
      // come from the refs, not from the events deleted here, so a retry after a failed repair
      // (the index still returns the refs) repairs again. Idempotent end to end.
      for (const issueId of new Set(refs.map((ref) => ref.issueId)))
        try {
          await store.issues.repairAfterErasure(projectId, issueId);
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
        }
      await this.options.index.remove(projectId, refs);
    };
    if (selector.kind === "eventIds") {
      const refs: SubjectEventRef[] = [];
      for (const eventId of selector.eventIds) {
        const event = await store.events.get(projectId, eventId);
        if (event)
          refs.push({
            projectId,
            issueId: event.issueId,
            eventId,
            receivedAt: event.receivedAt,
          });
      }
      for (let offset = 0; offset < refs.length; offset += pageSize) {
        if (lease) await this.options.leases?.renew(lease);
        await removeRefs(refs.slice(offset, offset + pageSize));
      }
      return deleted;
    }
    const keys = await this.keysOf({ ...request, selector });
    if (!keys) return deleted;
    let cursor: Cursor | undefined;
    for (;;) {
      if (lease) await this.options.leases?.renew(lease);
      const page = await index.lookup(projectId, keys, request.requestedAt, {
        cursor,
        limit: pageSize,
        ...(this.token(lease) ? { lease: this.token(lease) } : {}),
      });
      if (page.items.length) {
        await removeRefs(page.items);
        // Entries were removed, so the next lookup restarts instead of following the cursor.
        cursor = undefined;
        continue;
      }
      if (!page.nextCursor) return deleted;
      cursor = page.nextCursor;
    }
  }

  private async purgeActive(
    request: ErasureRequest,
  ): Promise<ErasureRequest | null> {
    if (request.state === "done") return null;
    const { selector } = request;
    // Re-assert the suppression: the request may have been persisted before the API call that
    // created it managed to publish it. Idempotent.
    await this.options.suppression.publish(
      request.projectId,
      selector,
      request.requestedAt,
      request.id,
    );
    const outcome = await this.withLease(request.projectId, async (lease) => {
      const deleted = await this.purgeEvents({ ...request, selector }, lease);
      const next = await this.transition(lease, request, "active-purged");
      return { deleted, next };
    });
    if (!outcome) return null;
    this.options.logger.info("Erasure purged active events", {
      erasureId: request.id,
      projectId: request.projectId,
      deleted: outcome.deleted,
    });
    return outcome.next;
  }

  private async mask(request: ErasureRequest): Promise<ErasureRequest | null> {
    if (request.state === "done") return null;
    const { archive, blobs } = this.options;
    if (!archive)
      return this.withLease(request.projectId, (lease) =>
        this.transition(lease, request, "archive-masked", {
          maskSnapshotId: null,
        }),
      );
    const selector = await this.archiveSelector({
      ...request,
      selector: request.selector,
    });
    return this.withLease(request.projectId, async (lease) => {
      // Idempotent per erasure id: a rerun after a crash returns the first result.
      const masked = await archive.deleteWhere({
        erasureId: request.id,
        projectId: request.projectId,
        selector,
        before: request.requestedAt,
      });
      let filesBlobKey: string | undefined;
      if (masked.files.length) {
        filesBlobKey = erasureFilesKey(request.projectId, request.id);
        await blobs.put(
          filesBlobKey,
          encoder.encode(JSON.stringify(masked.files)),
          { contentType: "application/json" },
        );
      }
      return this.transition(lease, request, "archive-masked", {
        maskSnapshotId: masked.snapshotId,
        ...(filesBlobKey ? { filesBlobKey } : {}),
      });
    });
  }

  private async readFiles(key: string): Promise<string[]> {
    const body = await this.options.blobs.get(key);
    if (!body) throw new Error("Erasure file list is missing");
    const files: unknown = JSON.parse(await new Response(body).text());
    if (!Array.isArray(files) || !files.every((f) => typeof f === "string"))
      throw new Error("Erasure file list is malformed");
    return files;
  }

  private async erase(request: ErasureRequest): Promise<ErasureRequest | null> {
    if (request.state === "done") return null;
    const { archive } = this.options;
    return this.withLease(request.projectId, async (lease) => {
      let rewriteSnapshotId: string | null = null;
      if (archive && request.filesBlobKey) {
        // A v3 table the engine cannot rewrite rejects here until catalog maintenance applied the
        // deletion vectors (D3): the request waits (the rejection is logged by `run`), never
        // pretending to be erased.
        const files = await this.readFiles(request.filesBlobKey);
        rewriteSnapshotId = await this.hardEraseChunked(
          archive,
          request.id,
          files,
          lease,
        );
      }
      return this.transition(lease, request, "archive-erased", {
        rewriteSnapshotId,
      });
    });
  }

  /**
   * `hardErase` in chunks of `hardEraseChunkSize` files, each under a derived id (`<id>~h<n>`;
   * the plain id when one chunk suffices), renewing the lease between chunks. `hardErase` is
   * idempotent per id, so a crash resumes by repeating the chunks. Returns the last chunk's
   * snapshot id.
   */
  private async hardEraseChunked(
    archive: ArchiveStore,
    erasureId: ErasureId,
    files: string[],
    lease: ArchiveLease | null,
  ): Promise<string | null> {
    const size = Math.max(1, this.options.hardEraseChunkSize ?? 50);
    if (files.length <= size)
      return (await archive.hardErase({ erasureId, files })).snapshotId;
    let snapshotId: string | null = null;
    for (let n = 0; n * size < files.length; n++) {
      if (n > 0 && lease) await this.options.leases?.renew(lease);
      snapshotId = (
        await archive.hardErase({
          erasureId: `${erasureId}~h${n}` as ErasureId,
          files: files.slice(n * size, (n + 1) * size),
        })
      ).snapshotId;
    }
    return snapshotId;
  }

  /**
   * Earliest time the queues provably hold no pre-request message (D8), or null if unknown: the
   * later of the main queue's retention and, when the queue has a dead-letter queue (a replay
   * moves its messages back), the dead-letter retention. A dead-letter queue with no declared
   * retention is unknown.
   */
  private drainDeadline(request: ErasureRequest): number | null {
    const { retentionSec, deadLetterRetentionSec, dlq } =
      this.options.queue.capabilities;
    if (retentionSec === undefined) return null;
    if (dlq && deadLetterRetentionSec === undefined) return null;
    const retention = dlq
      ? Math.max(retentionSec, deadLetterRetentionSec ?? 0)
      : retentionSec;
    const margin = this.options.drainMarginSec ?? DEFAULT_DRAIN_MARGIN_SEC;
    return Date.parse(request.requestedAt) + (retention + margin) * 1000;
  }

  /**
   * D8: `done` only after `requestedAt + max(main-queue retention, dead-letter retention) +
   * margin` (a queued or dead-lettered message cannot outlive its queue's retention) or an operator confirmation; the suppression record is
   * retained until then. At that point a final reconcile purges late events committed past the
   * suppression check and masks the archive once more under a derived erasure id.
   */
  private async complete(
    request: ErasureRequest,
  ): Promise<ErasureRequest | null> {
    if (request.state === "done") return null;
    const { archive, logger, suppression } = this.options;
    const confirmed =
      (await this.options.kv.get(
        `${DRAIN_PREFIX}${request.projectId}/${request.id}`,
      )) !== null;
    const deadline = this.drainDeadline(request);
    if (
      !confirmed &&
      (deadline === null || Date.parse(this.now()) < deadline)
    ) {
      logger.info("Erasure waits for the main queue to drain", {
        erasureId: request.id,
        projectId: request.projectId,
        deadline:
          deadline === null ? "operator" : toTimestamp(new Date(deadline)),
      });
      return null;
    }
    const selector = request.selector;
    return this.withLease(request.projectId, async (lease) => {
      // Keep the suppression live while reconciling, then release it with the request.
      const late = await this.purgeEvents({ ...request, selector }, lease);
      let swept = false;
      if (archive) {
        const reconcileId = `${request.id}~reconcile` as ErasureId;
        const masked = await archive.deleteWhere({
          erasureId: reconcileId,
          projectId: request.projectId,
          selector: await this.archiveSelector({ ...request, selector }),
          before: request.requestedAt,
        });
        if (masked.files.length) {
          await this.hardEraseChunked(
            archive,
            reconcileId,
            masked.files,
            lease,
          );
          swept = true;
        }
        if (request.filesBlobKey || swept)
          await archive.expireSnapshots(this.now());
      }
      if (late || swept)
        logger.warn("Erasure reconciled late data", {
          erasureId: request.id,
          projectId: request.projectId,
          activeEvents: late,
          archiveRewritten: swept,
        });
      if (lease) await this.options.leases?.renew(lease);
      await suppression.retract(
        request.projectId,
        selector,
        request.requestedAt,
      );
      await this.options.kv.delete(
        `${DRAIN_PREFIX}${request.projectId}/${request.id}`,
      );
      const { selector: _selector, ...rest } = request;
      const done: ErasureRequest = {
        ...rest,
        state: "done",
        version: request.version + 1,
        stateChangedAt: this.now(),
        selectorHash: await suppression.hashSelector(
          request.projectId,
          request.id,
          selector,
        ),
        completedAt: this.now(),
      };
      return this.cas(request, done);
    });
  }
}
