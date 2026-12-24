import type {
  ArchiveErasureSelector,
  ArchiveState,
  ArtifactBundle,
  BundleManifest,
  Cursor,
  Day,
  ErasureId,
  ErasureRequest,
  ErasureStatus,
  EventId,
  EventPage,
  EventPosition,
  Issue,
  IssueId,
  IssueStatus,
  Occurrence,
  Org,
  OrgId,
  Page,
  Project,
  ProjectId,
  ProjectKey,
  ReducedSubjectKey,
  Release,
  ReleaseId,
  StoredEvent,
  SubjectEntry,
  SubjectEventRef,
  SubjectField,
  SubjectManifestRef,
  Timestamp,
} from "./domain.js";
import type { FunctionRole } from "./stack.js";
import type { FacetKey } from "./stats.js";

export interface IssueQuery {
  projectId: ProjectId;
  status?: IssueStatus;
  from?: Timestamp;
  to?: Timestamp;
  sort: "lastSeen" | "firstSeen" | "count";
  cursor?: Cursor;
  limit?: number;
  /**
   * Free-text search, served only when `capabilities.textSearch` is true (else the store rejects
   * with `UnsupportedQueryError`). Its words (`issueSearchWords`: letters, digits and
   * underscores, case-insensitive) must all appear in the issue's title or culprit, each as a
   * word or the start of one, in either field. No other character carries meaning (a store's
   * own operators cannot be injected), and the order is the query's `sort`, never relevance.
   * A word the store cannot search (shorter than its minimum token length, or a stop word)
   * rejects with `UnsupportedQueryError` instead of matching nothing.
   */
  text?: string;
}

export interface EventQuery {
  projectId: ProjectId;
  issueId?: IssueId;
  from?: Timestamp;
  to?: Timestamp;
  /** Source-local examined-key cursor; independent of the federation after position. */
  cursor?: Cursor;
  after?: EventPosition;
  order?: "asc" | "desc";
  limit?: number;
}

/** Precondition of a conditional `ProjectRepo.put`. */
export interface ProjectPutOptions {
  /** The stored record's `alertRulesVersion` (absent counts as 0) the write is based on. */
  expectedVersion?: number;
}

/**
 * What a store adapter implements for projects: every read returns the stored record whatever its
 * `deletion` mark. Callers never see this type; `withProjectLifecycle` turns it into `ProjectRepo`.
 * Puts update the same ID; a natural key owned by another ID raises ConflictError.
 */
export interface StoredProjectRepo {
  getOrg(id: OrgId): Promise<Org | null>;
  /** Lookup organization by its slug. */
  getOrgBySlug(slug: string): Promise<Org | null>;
  putOrg(org: Org): Promise<void>;
  get(id: ProjectId): Promise<Project | null>;
  /** Lookup within the given organization. */
  getProjectBySlug(orgId: OrgId, slug: string): Promise<Project | null>;
  /**
   * Create or replace a project. With `options.expectedVersion` the write is conditional: it
   * succeeds only when the stored record exists and its `alertRulesVersion` (absent counts as 0)
   * equals it, as one atomic step in the store. Otherwise it writes nothing and rejects with
   * `VersionConflictError`. Without options the write is unconditional (last write wins).
   */
  put(project: Project, options?: ProjectPutOptions): Promise<void>;
  list(cursor?: Cursor, limit?: number): Promise<Page<Project>>;
  /** Projects of one organization, ascending by project ID. Cursors advance over examined index
   * keys, so an adapter that filters a shared index may return a short page (even an empty one)
   * with a cursor; callers page until `nextCursor` is null. */
  listByOrg(
    orgId: OrgId,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Page<Project>>;
  getKey(publicKey: string): Promise<ProjectKey | null>;
  putKey(key: ProjectKey): Promise<void>;
  /** Atomically return an existing active key for the project or create and return the supplied key. */
  getOrCreateActiveKey(key: ProjectKey): Promise<ProjectKey>;
  /** List keys belonging to a project. */
  listKeys(projectId: ProjectId): Promise<ProjectKey[]>;
}

/**
 * The project repository every caller sees. It is `StoredProjectRepo` as decorated by
 * `withProjectLifecycle` (applied by every store factory): a project whose `deletion` mark is set
 * (any state, pending or tombstone) is hidden from `get`, `getProjectBySlug`, `list` and
 * `listByOrg`, as if it did not exist. Writes (`put`, `putKey`, `getKey`, `listKeys`, ...) are not
 * filtered. Only the project-deletion flow and the id allocator read through `getAny` and
 * `listPendingDeletion`.
 */
export interface ProjectRepo extends StoredProjectRepo {
  /** The stored record including a pending or tombstone one (the unfiltered `get`). */
  getAny(id: ProjectId): Promise<Project | null>;
  /**
   * Projects with `deletion.state === "pending"`, ascending by project ID, keyset-paged over the
   * unfiltered `list` (no extra index): a page may be short or empty with a cursor, so callers page
   * until `nextCursor` is null. Tombstones are not returned.
   */
  listPendingDeletion(cursor?: Cursor, limit?: number): Promise<Page<Project>>;
}

/**
 * The project families `ProjectPurgeRepo.deleteFamily` removes. Events are not a family: they
 * go through `EventRepo.scanOlderThan` and `deleteBatch`. The deletion flow purges in the order
 * "issues", "bundles", "releases", "keys", "meta".
 */
export type PurgeFamily = "issues" | "releases" | "bundles" | "keys" | "meta";

/**
 * Bulk deletion of the data one project owns, for project deletion. Served only when
 * `ActiveStore.capabilities.projectPurge` is true; a store declaring false rejects every call with
 * `UnsupportedQueryError` and never falls back to a scan.
 */
export interface ProjectPurgeRepo {
  /**
   * Delete up to `limit` primary rows of one family of the project and report whether more remain.
   *
   * Common rules:
   * - `limit` is a positive integer (anything else rejects with RangeError). It counts PRIMARY rows
   *   only, named per family below; the dependent rows listed with each primary row are deleted in
   *   the same call and are not counted, so one call may remove more than `limit` physical rows.
   * - Only rows of `projectId` are touched; every other project is left byte-for-byte intact. The
   *   project record, events, blobs and KV are never touched (the project record is written by
   *   `ProjectRepo.put`, events go through `EventRepo`).
   * - `deleted` is the number of primary rows removed by this call. Rows already gone count 0.
   * - `hasMore` is true only if a primary row of the family still existed when the call finished
   *   (an adapter reading an eventually consistent index may report false for a row it cannot see
   *   yet; the caller's two-clean-pass rule covers that). A call with `deleted === 0` always has
   *   `hasMore === false`, so `while (hasMore)` terminates. Reporting `hasMore: true` after
   *   deleting the very last rows is allowed (the next call returns `{ deleted: 0, hasMore: false }`).
   * - Idempotent and resumable: a missing project, an unknown id or an empty family is
   *   `{ deleted: 0, hasMore: false }`; a call interrupted anywhere leaves a state a later call
   *   completes. Row order inside a family is the dependency order below, so the primary row
   *   remains as the index of any dependent rows left behind by a crash.
   * - Reads see the effect at once (read-after-write): after the family reports `hasMore: false`
   *   the matching reads of `ActiveStore` return nothing for this project.
   *
   * Families:
   * - "issues": primary row = one issue (`IssueRepo`). Per issue, in this order: its hourly
   *   statistics buckets, facet counters and facet totals (`IssueStatsRepo`; also on a store that
   *   declares `issueStats` false, if it holds any), then the global id pointer (`issues.getById`),
   *   then the issue row last. Afterwards `issues.get`, `issues.getById`, `issues.list`,
   *   `stats.series`, `stats.tagFacets` and `stats.tagValues` find nothing for the project.
   * - "bundles": primary row = one artifact bundle row in ANY state (pending, active, claimed for
   *   cleanup; no cleanup-claim protocol). Per bundle, first its debug-ID ownership markers and
   *   any manifest chunk items, then the bundle row last. Afterwards `releases.getBundle`,
   *   `listBundles`, `listPendingBundles` and `findBundleByDebugId` find nothing for the project.
   *   Bundle blobs are not touched.
   * - "releases": primary row = one release (`ReleaseRepo`) with its version marker (the natural
   *   key `getReleaseByVersion` uses), marker last. Run it after "bundles": a release that still
   *   has bundles is deleted anyway and the bundles stay reachable only through "bundles".
   * - "keys": primary row = one DSN key row of the project (`ProjectRepo.listKeys`, revoked or
   *   not) with its public-key lookup and key-id markers. Afterwards `getKey(publicKey)` is null
   *   for every key of the project and `listKeys` is empty.
   * - "meta": primary row = one of, in this order: erasure ledger requests (`MetaRepo`, ALL
   *   states including `done`), then subject manifest references (all days), then the project's
   *   `ArchiveState` (the archive watermark and lease) last. The order matters: the lease row goes
   *   last so a holder fenced by it cannot publish a manifest after the manifests are gone. Each
   *   erasure request, each manifest reference and the state row count 1.
   */
  deleteFamily(
    projectId: ProjectId,
    family: PurgeFamily,
    options: { limit: number },
  ): Promise<{ deleted: number; hasMore: boolean }>;
}

export interface IssueRepo {
  /** Look up issue IDs across projects using an index; callers must apply organization access checks. */
  getById(issueId: IssueId): Promise<Issue[]>;
  /** Read the latest committed issue, with read-after-write consistency. */
  get(projectId: ProjectId, issueId: IssueId): Promise<Issue | null>;
  /** Descending sort key, ascending issue ID tie-break; lastSeen uses [from, to).
   * Range with a non-lastSeen sort throws UnsupportedQueryError unless supported by capability.
   * Keysets do not provide a snapshot: changes crossing the cursor can be missed or repeated. */
  list(query: IssueQuery): Promise<Page<Issue>>;
  /**
   * Best-effort, idempotent pointer repair after erasure removed events of the issue. When the
   * event named by `lastEventId` no longer exists in the store, `lastEventId` and
   * `lastEventReceivedAt` move to the newest remaining event (by receivedAt, then eventId); when
   * none remains the pointer is left as it is (readers tolerate a missing event: `/events/latest`
   * falls back to the newest event through the federated reader and 404s only when none remains). It never
   * changes `count`, `firstSeen`, `lastSeen` or the status, and never decrements anything.
   * Throws NotFoundError if the project/issue pair is absent.
   */
  repairAfterErasure(projectId: ProjectId, issueId: IssueId): Promise<Issue>;
  /** Throws NotFoundError if the project/issue pair is absent. */
  update(
    projectId: ProjectId,
    issueId: IssueId,
    patch: Partial<Pick<Issue, "status" | "resolvedAt">>,
  ): Promise<Issue>;
}

export interface EventRepo {
  readonly capabilities: {
    deleteStrategy: "explicit" | "ttl";
  };

  get(projectId: ProjectId, eventId: EventId): Promise<StoredEvent | null>;
  /** Exclusive federation keyset after; order defaults to descending (receivedAt, eventId), range [from, to).
   * The independent cursor advances by examined source keys, including stale rows; empty pages can continue. */
  listByIssue(query: EventQuery): Promise<EventPage>;

  /** Ascending (receivedAt, eventId); cutoff is exclusive, with cursor and limit for paging. */
  scanOlderThan(
    projectId: ProjectId,
    cutoff: Timestamp,
    options?: { cursor?: Cursor; limit?: number },
  ): Promise<Page<StoredEvent>>;
  deleteBatch(projectId: ProjectId, ids: EventId[]): Promise<void>;
}

/** A release version already owned by another ID raises ConflictError. */
export interface ReleaseRepo {
  get(projectId: ProjectId, id: ReleaseId): Promise<Release | null>;
  put(release: Release): Promise<void>;
  /** Lookup a release by version within a project. */
  getReleaseByVersion(
    projectId: ProjectId,
    version: string,
  ): Promise<Release | null>;
  list(
    projectId: ProjectId,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Page<Release>>;
  /** Read one bundle in any state (pending, active, or claimed for cleanup); null when absent
   * or being deleted. Read-after-write consistent. */
  getBundle(
    projectId: ProjectId,
    bundleId: ArtifactBundle["id"],
  ): Promise<ArtifactBundle | null>;
  /** Begin or retry an identical pending bundle; competing IDs are rejected. */
  beginBundle(bundle: ArtifactBundle, manifest: BundleManifest): Promise<void>;
  /** Claim at most 100 IDs from the verified immutable manifest. A debug ID has one owner per project. */
  putBundleDebugIds(
    projectId: ProjectId,
    bundleId: ArtifactBundle["id"],
    debugIds: readonly string[],
    manifestIds: readonly string[],
  ): Promise<void>;
  /** Caller loads the immutable manifest from BlobStore and supplies its IDs for verification. */
  verifyAndActivateBundle(
    projectId: ProjectId,
    bundleId: ArtifactBundle["id"],
    debugIds: readonly string[],
  ): Promise<void>;
  /** List expired pending bundles for cleanup; caller removes each manifest after deleting its markers. */
  listPendingBundles(
    projectId: ProjectId,
    before: Timestamp,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Page<ArtifactBundle>>;
  /** Atomically claim an expired pending bundle; null means missing, active or not expired.
   * Clear markers, delete the manifest, then finish the claim; interrupted claims remain listed. */
  claimPendingBundleCleanup(
    projectId: ProjectId,
    bundleId: ArtifactBundle["id"],
    before: Timestamp,
  ): Promise<ArtifactBundle | null>;
  /** After claiming cleanup, remove this bundle's markers in retryable bounded chunks, then persist completion. */
  clearPendingBundleDebugIds(
    projectId: ProjectId,
    bundleId: ArtifactBundle["id"],
    debugIds: readonly string[],
    cleanupId: string,
  ): Promise<void>;
  /** Finalize only the matching cleanup claim. */
  finishPendingBundleCleanup(
    projectId: ProjectId,
    bundleId: ArtifactBundle["id"],
    cleanupId: string,
  ): Promise<void>;
  /** List bundles for a project and release. */
  listBundles(
    projectId: ProjectId,
    releaseId: ReleaseId,
    cursor?: Cursor,
    limit?: number,
  ): Promise<Page<ArtifactBundle>>;
  /** Delete an active bundle; missing is a no-op. Pending bundles use the cleanup protocol. */
  deleteBundle(
    projectId: ProjectId,
    bundleId: ArtifactBundle["id"],
  ): Promise<void>;
  findBundleByDebugId(
    projectId: ProjectId,
    debugId: string,
  ): Promise<ArtifactBundle | null>;
}

/** CAS creates at version 0 with expected null; updates require next.version = expected + 1.
 * A missing record or mismatched expected version raises VersionConflictError. */
export interface MetaRepo {
  getArchiveState(projectId: ProjectId): Promise<ArchiveState | null>;
  compareAndSetArchiveState(
    projectId: ProjectId,
    expectedVersion: number | null,
    next: ArchiveState,
  ): Promise<void>;
  getErasureRequest(
    projectId: ProjectId,
    id: ErasureId,
  ): Promise<ErasureRequest | null>;
  /** Filter by project and/or state; state-only queries support cross-project cron work. */
  listErasureRequests(options: {
    projectId?: ProjectId;
    state?: ErasureStatus;
    cursor?: Cursor;
    limit?: number;
  }): Promise<Page<ErasureRequest>>;
  compareAndSetErasureRequest(
    projectId: ProjectId,
    id: ErasureId,
    expectedVersion: number | null,
    next: ErasureRequest,
  ): Promise<void>;
  /** The published manifest reference of one project and UTC day of the subject index. */
  getSubjectManifest(
    projectId: ProjectId,
    day: Day,
  ): Promise<SubjectManifestRef | null>;
  /**
   * Compare-and-set the manifest reference, fenced by the archive lease: in the same atomic step
   * the project's `ArchiveState` must still be at `lease.version` and held by `lease.owner`,
   * otherwise SubjectLeaseLostError (checked first); then CAS creates at version 0 with expected
   * null and updates require next.version = expected + 1 (VersionConflictError). A manifest
   * CAS alone cannot fence a stale holder after a lease takeover.
   */
  compareAndSetSubjectManifest(
    projectId: ProjectId,
    day: Day,
    expectedVersion: number | null,
    next: SubjectManifestRef,
    lease: ProjectLeaseToken,
  ): Promise<void>;
}

/** One non-zero hourly bucket: `hour` is the UTC hour start (an hour-aligned Timestamp). */
export interface StatsBucket {
  hour: Timestamp;
  count: number;
}
export interface IssueStatsSeries {
  issueId: IssueId;
  buckets: StatsBucket[];
}
export interface FacetValueCount {
  value: string;
  count: number;
}
export interface FacetSummary {
  key: FacetKey;
  /** Number of distinct values ever counted for the key. */
  totalValues: number;
  /** Sum of all value counts of the key (events that carried the key). */
  totalCount: number;
  topValues: FacetValueCount[];
}

/**
 * Per-issue hourly counts and tag facets, written inside `recordEvent` / `recordEvents` in the
 * same atomic operation as the event insertion: a duplicate event changes no counter (also not
 * a duplicate inside one group), a new one adds exactly one to its UTC `receivedAt` hour bucket
 * and to each allow-listed facet value it carries (see `facetsOf`). Like `Issue.count` they are
 * all-time insertion counts: event deletion, archival and erasure never decrement them. Issues
 * recorded before a store gained the feature simply have no earlier counts.
 *
 * Methods reject with UnsupportedQueryError when the matching capability is false. Facet values are
 * never personal data (fixed key allow-list) and have no expiry; hourly buckets are kept 31 days.
 */
export interface IssueStatsRepo {
  /** `explicit`: `deleteBefore` removes buckets (retention cron). `ttl`: the store expires them
   * itself and `deleteBefore` is a bounded no-op. */
  readonly expiry: "explicit" | "ttl";
  /**
   * Non-zero hourly buckets with `from <= hour < to`, ascending by hour, one entry per distinct
   * requested issue in first-occurrence order (empty `buckets` when none). At most 100 issues
   * and a range of at most 31 days; `from` and `to` are canonical timestamps with `from <= to`.
   * Violations reject with RangeError. Reads are read-after-write consistent for a committed
   * record call (adapters may serve them from indexes that lag, in which case they say so).
   */
  series(
    projectId: ProjectId,
    issueIds: readonly IssueId[],
    range: { from: Timestamp; to: Timestamp },
  ): Promise<IssueStatsSeries[]>;
  /**
   * The project-wide total: non-zero hourly buckets of ALL events of the project with
   * `from <= hour < to`, ascending by hour. The same range rules as `series` (a range over
   * 31 days, `from > to` or a non-canonical timestamp rejects with RangeError; no issue limit
   * applies).
   *
   * Written in the same atomic operation as the per-issue bucket: a new event adds exactly one
   * to its UTC `receivedAt` hour; a duplicate event (also inside one group) adds nothing. Like
   * the per-issue buckets these are all-time insertion counts, never decremented by deletion,
   * archival or erasure, so for any range the result equals the per-issue series summed over
   * every issue of the project. Hourly buckets are kept 31 days and removed by `deleteBefore`
   * together with the per-issue ones. Events recorded before a store gained this feature have
   * no project counts. Read-after-write consistent like `series`. Rejects with
   * UnsupportedQueryError when `capabilities.issueStats` is false.
   *
   * Contention: no store may funnel every event of a project into one row, document or item.
   * The counter is sharded: an event adds to shard `projectStatsShard(issueId)` of its hour
   * (`PROJECT_STATS_SHARDS` = 16, from core) and this method sums the shards.
   */
  projectSeries(
    projectId: ProjectId,
    range: { from: Timestamp; to: Timestamp },
  ): Promise<StatsBucket[]>;
  /**
   * For each allow-listed key that has values (allow-list order): its top `limit` (1..10)
   * values by count descending then value ascending (UTF-8 byte order), with the key's
   * distinct-value and total counts. Never scans every value.
   */
  tagFacets(
    projectId: ProjectId,
    issueId: IssueId,
    options: { limit: number },
  ): Promise<FacetSummary[]>;
  /** All values of one allow-listed key, count descending then value ascending, keyset-paged;
   * an unknown key rejects with RangeError. */
  tagValues(
    projectId: ProjectId,
    issueId: IssueId,
    key: FacetKey,
    options?: { cursor?: Cursor; limit?: number },
  ): Promise<Page<FacetValueCount>>;
  /** Housekeeping for the retention cron: delete one project's hourly buckets with
   * `hour < cutoff`, at most `limit` per call. Facet counters are never deleted. `deleted`
   * counts per-issue buckets only; the project-wide buckets (see `projectSeries`) with
   * `hour < cutoff` are removed by the same call but are not counted, and `hasMore: false`
   * means they are gone too. */
  deleteBefore(
    projectId: ProjectId,
    cutoff: Timestamp,
    options?: { limit?: number },
  ): Promise<{ deleted: number; hasMore: boolean }>;
}

export interface RecordInput {
  occurrence: Occurrence;
  event: StoredEvent;
}
export interface RecordResult {
  inserted: boolean;
  issue: Issue;
  isNew: boolean;
  isRegression: boolean;
}
export interface ActiveStore {
  /** Atomically insert the event and create/bump the issue; duplicate (projectId, eventId)
   * changes nothing. Use a SQL transaction, D1 batch, DynamoDB TransactWriteItems with
   * an event-item condition, or a Firestore transaction. Regression uses receivedAt;
   * latest event is the maximum (receivedAt, eventId). The same atomic operation adds the
   * event's hourly bucket and allow-listed facet counters (see IssueStatsRepo). */
  recordEvent(
    occurrence: Occurrence,
    event: StoredEvent,
  ): Promise<RecordResult>;
  /** Atomically record 1..10 events for one project, issue and fingerprint.
   * Results follow input order; duplicate IDs are no-ops. All new events commit
   * together or none do, except an ambiguous response may require a retry.
   * Rejects with RecordGroupTooLarge before writing if the group exceeds a store's budget.
   * Adapters declaring recordEvents false reject this operation. */
  recordEvents(group: readonly RecordInput[]): Promise<readonly RecordResult[]>;
  projects: ProjectRepo;
  /** Project deletion; every method rejects with UnsupportedQueryError unless
   * `capabilities.projectPurge` is true. */
  purge: ProjectPurgeRepo;
  issues: IssueRepo;
  events: EventRepo;
  releases: ReleaseRepo;
  meta: MetaRepo;
  /** Per-issue hourly counts and tag facets; methods reject when unsupported. */
  stats: IssueStatsRepo;
  /**
   * The durable KV facet: the same `KV` contract, held in the store's own persistent medium. It
   * serves the durable key group (erasure suppression and drain markers, the project id counter,
   * the bootstrap vault; see `kv-groups.ts`) when a stack has no `durableKv` selection.
   */
  kv: KV;
  capabilities: {
    lastSeenRangeOnOtherSort: boolean;
    /** `IssueQuery.text` is served (an index backs it); false rejects it, never scans. */
    textSearch: boolean;
    /** Whether atomic grouped recording is supported. */
    recordEvents: boolean;
    /** Hourly per-issue counts (`stats.series`). */
    issueStats: boolean;
    /** Allow-listed tag facets (`stats.tagFacets`, `tagValues`). */
    tagFacets: boolean;
    /** `purge.deleteFamily` is served (project deletion); false rejects it, never scans. */
    projectPurge: boolean;
  };
  migrate(): Promise<void>;
}

/**
 * What a store adapter builds before the factory decorates it: an `ActiveStore` whose `projects`
 * is the unfiltered `StoredProjectRepo`. `withIdentifierLimits` and `withProjectLifecycle` accept
 * it; the factory returns the decorated `ActiveStore`.
 */
export type StoredActiveStore = Omit<ActiveStore, "projects"> & {
  projects: StoredProjectRepo;
};

export type Topic = string;

/** Body must be plain JSON data: null, booleans, finite numbers, strings, arrays and plain objects. */
export interface Message {
  key: string;
  body: unknown;
  /** Ordered delivery key; required for a topic using grouped delivery. */
  groupKey?: string;
}

export interface Delivery {
  id: string;
  topic: Topic;
  message: Message;
  attempt: number;
}

export type BatchResult = Array<
  | { deliveryId: string; action: "ack" }
  | { deliveryId: string; action: "retry"; delaySec?: number }
>;

/** Deliveries are at-least-once. Grouped queues preserve acceptance order per
 * key and do not intentionally dispatch another batch for a key while its lease
 * is live. Lease expiry, retries and redelivery can overlap: this is not a lock.
 * Different groups can run concurrently. Handlers must be idempotent and must
 * stop processing a FIFO group after its first failure, returning retries for
 * that delivery and every later unprocessed delivery in the group. */
export type BatchHandler = (batch: Delivery[]) => Promise<BatchResult>;

export interface QueueProducer {
  /** Validate the whole batch before publishing; delaySec must be finite and non-negative. */
  send(
    topic: Topic,
    messages: Message[],
    options?: { delaySec?: number },
  ): Promise<void>;
}

export interface PushSource<E, R = unknown> {
  /** Converts and handles the platform event, applying per-message ack/retry asynchronously. */
  handle(event: E, handler: BatchHandler): Promise<R>;
}

export interface PullSource {
  run(handler: BatchHandler, signal: AbortSignal): Promise<void>;
}

export interface QueueCapabilities {
  /**
   * How long the physical main queue keeps an undelivered message, in seconds. The erasure
   * worker (D8) does not complete a request before `requestedAt + retentionSec + margin`; absent,
   * completion waits for an operator confirmation.
   */
  retentionSec?: number;
  /**
   * How long the dead-letter queue keeps a message, in seconds; meaningful when `dlq` is true. A
   * dead-lettered message can be replayed into the main queue (`errtraq queue replay-dlq`) after
   * its erasure request completed, so the erasure worker (D8) waits for
   * `max(retentionSec, deadLetterRetentionSec)`. A queue with `dlq: true` that declares none makes
   * completion wait for an operator confirmation.
   */
  deadLetterRetentionSec?: number;
  delivery: "push" | "pull" | "both";
  maxBytes: number;
  delay: boolean;
  dlq: boolean;
  /** Explicit support for per-key serial delivery. */
  grouping: "per-key-serial" | "none";
  /** Physical queues may differ, notably FIFO queues without per-message delay. */
  physicalQueues?: Readonly<
    Record<string, { grouping: "per-key-serial" | "none"; delay: boolean }>
  >;
}

/** Sources must match capabilities.delivery: push, pull, or both. */
export interface Queue<E = unknown, R = unknown> {
  /** Optional local observation for bounded graceful shutdown; true only when no messages are pending or in flight. */
  idle?(): Promise<boolean>;
  producer: QueueProducer;
  capabilities: QueueCapabilities;
  pull?: PullSource;
  push?: PushSource<E, R>;
}

export interface BlobMetadata {
  size: number;
  contentType?: string;
}

/** Blob keys are nonempty, at most 1024 UTF-8 bytes, contain no control characters,
 * and contain no `.` or `..` path segments. Invalid keys raise BlobInvalidKeyError.
 * Read capability includes prefix-scoped listing for missing-key disambiguation. */
export interface BlobStore {
  put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    metadata?: { contentType?: string; size?: number },
  ): Promise<void>;
  /** Optional byte range starts at offset and spans at most length bytes. Corrupt data raises BlobCorruptError. */
  get(
    key: string,
    options?: { range?: { offset: number; length?: number } },
  ): Promise<ReadableStream<Uint8Array> | null>;
  head(key: string): Promise<BlobMetadata | null>;
  /** Keys matching prefix in ascending UTF-8 byte order; cursor and limits are validated. */
  list(prefix: string, cursor?: Cursor, limit?: number): Promise<Page<string>>;
  delete(key: string): Promise<void>;
  presign?(
    key: string,
    options: { method: "GET" | "PUT"; expiresInSec: number },
  ): Promise<string>;
}

export interface ArchiveStore {
  /**
   * Commit the rows as one snapshot, tagged `archive_batch = batchId`. Repeating a batchId is safe
   * and must not append its rows twice (the first append wins); an empty batch is rejected.
   * Rows are complete events (overflow payloads already inlined). `dayRange` is the inclusive UTC
   * day range of the rows' receivedAt (see `summarizeBatch`).
   */
  append(batch: {
    batchId: string;
    dayRange: [Day, Day];
    rows: StoredEvent[];
  }): Promise<{ snapshotId: string; rowCount: number }>;
  /** Partition-pruned by dayRange; true when a row tagged with batchId is committed. */
  hasBatch(batchId: string, dayRange: [Day, Day]): Promise<boolean>;
  /**
   * The ids of one project's rows tagged with batchId (pruned by dayRange), for the archival
   * DELETE step: the committed snapshot is the record of what to delete. Empty when unknown.
   */
  batchEventIds(
    projectId: ProjectId,
    batchId: string,
    dayRange: [Day, Day],
  ): Promise<EventId[]>;
  /** Same exclusive keyset and ordering as EventRepo.listByIssue. */
  query(query: EventQuery): Promise<EventPage>;
  getEvent(
    projectId: ProjectId,
    eventId: EventId,
    hintTs?: Timestamp,
  ): Promise<StoredEvent | null>;
  /**
   * Logical erasure: mask the project's rows matching the selector with `receivedAt <= before`
   * (rows received after the request are new data, not the subject's erased data). Idempotent per
   * `erasureId`: repeating an id returns the first result and masks nothing more. The selector is
   * reduced (the archive stores reduced subject columns), never a plaintext field value.
   */
  deleteWhere(request: {
    erasureId: ErasureId;
    projectId: ProjectId;
    selector: ArchiveErasureSelector;
    before: Timestamp;
  }): Promise<{
    snapshotId: string | null;
    rowsDeleted: number;
    files: string[];
  }>;
  hardErase(request: {
    erasureId: ErasureId;
    files: string[];
  }): Promise<{ snapshotId: string }>;
  /**
   * Housekeeping: remove the snapshots committed at or before `olderThan` (the current snapshot and
   * any ref excepted) and the objects only they reference. A snapshot's commit time is the writer's
   * clock at commit and the orphan grace runs on the store's own clock, not the caller's, so a
   * skewed caller shifts the cutoff by its skew.
   */
  expireSnapshots(olderThan: Timestamp): Promise<void>;
  /**
   * Housekeeping: delete one project's rows with `receivedAt < cutoff` (exclusive, so a row at the
   * cutoff survives). Idempotent; other projects are untouched. Rows go through the table's delete
   * mode (deletion vectors on v3), so the bytes stay until compaction and snapshot expiry; this
   * is retention, not erasure. Callers hold the project's archive lease.
   */
  deleteOlderThan(
    projectId: ProjectId,
    cutoff: Timestamp,
  ): Promise<{ rowsDeleted: number }>;
  /** Housekeeping: delete every row of one project (project deletion). Idempotent; same caveats. */
  deleteProject(projectId: ProjectId): Promise<{ rowsDeleted: number }>;
  capabilities: {
    rowDelete: "deletion-vector" | "position-delete" | "copy-on-write";
  };
  /**
   * The largest batch `append` accepts, in the terms of `BatchLimits`; the archive worker selects
   * its batches within it. Absent: the engine takes `DEFAULT_BATCH_LIMITS`. The native Workers store
   * declares the smaller bound its isolate memory allows.
   */
  readonly batchLimits?: { maxRows: number; maxBytes: number };
  /**
   * Housekeeping, for a store whose failed or lost attempts leave unreferenced objects the catalog
   * never removes (the native Workers store): delete the objects of attempts that never committed
   * that are older than `graceMs` (which must exceed the archive lease timeout, since an upload
   * whose commit has not landed looks the same). Callers hold a project's archive lease. Absent
   * when the engine or catalog cleans up itself.
   */
  sweepOrphans?(options?: {
    graceMs?: number;
    maxDeletes?: number;
  }): Promise<{ deleted: readonly string[] }>;
}

/** The archive lease as the erasure worker holds it; the index fences its operations with it. */
export interface ProjectLeaseToken {
  projectId: ProjectId;
  owner: string;
  /** The `ArchiveState.version` the holder last wrote. */
  version: number;
  until: Timestamp;
}

/**
 * Turns a subject value into the keys the subject index and the archive match on. The read and
 * write selections are separate methods so ingestion can never be given the erasure fan-out.
 */
export interface SubjectReducer {
  /** Every key under which this value may be stored (all active read versions), for erasure
   * selectors and lookups. Empty when the field is unsupported. Rejects an invalid value. */
  readKeys(
    projectId: ProjectId,
    field: SubjectField,
    value: string,
  ): Promise<readonly ReducedSubjectKey[]>;
  /** The single key (current write version) ingestion stores and indexes; null when the field is
   * not indexed. Rejects an invalid value. */
  writeKey(
    projectId: ProjectId,
    field: SubjectField,
    value: string,
  ): Promise<ReducedSubjectKey | null>;
  /** The version `writeKey` stamps on this field, or null when it is not indexed. Lets a
   * reduced stored value (a bare digest) be re-indexed without the plaintext. */
  writeVersion(
    projectId: ProjectId,
    field: SubjectField,
  ): Promise<string | null>;
  /** False when the project has no way to match this field (no pepper, `none` indexing). */
  supports(projectId: ProjectId, field: SubjectField): Promise<boolean>;
}

/**
 * The subject index (SUBJECT_INDEX_DESIGN.md): reduced identity keys per event, written inline by
 * the consumer and read by the erasure worker. Entries are personal data to erase and carry only
 * digests. The default implementation is `ParquetSubjectIndex` (subject-index.ts); the in-memory
 * one lives in the testing package.
 */
export interface SubjectIndex {
  /**
   * Idempotent by logical entry `(project, field, version, digest, eventId)`, even when queue
   * batches are regrouped on retry; `deliveryIds` name the source deliveries (they are not an
   * idempotency key by themselves). An entry whose event was `remove`d stays removed.
   */
  append(
    entries: readonly SubjectEntry[],
    deliveryIds: readonly string[],
  ): Promise<void>;
  /**
   * Event references matching any key (exact field, version and digest) with
   * `receivedAt <= before`, deduplicated by event across fields and versions, ascending by
   * (receivedAt, eventId); page until `nextCursor` is null. A cursor is scoped to project, keys
   * and cutoff, and a malformed or foreign cursor raises InvalidCursorError. `lease` is the
   * archive lease the caller holds; implementations that serialize with compaction validate it.
   */
  lookup(
    projectId: ProjectId,
    keys: readonly ReducedSubjectKey[],
    before: Timestamp,
    options: { lease?: ProjectLeaseToken; cursor?: Cursor; limit?: number },
  ): Promise<Page<SubjectEventRef>>;
  /** Idempotent logical removal of these events across all fields and versions. */
  remove(projectId: ProjectId, refs: readonly SubjectEventRef[]): Promise<void>;
  /** Publish compacted output for a closed UTC day. May be a no-op for implementations without files. */
  compact(
    projectId: ProjectId,
    day: Day,
    lease: ProjectLeaseToken,
  ): Promise<void>;
  /** Drop days strictly older than `beforeDay`; resolves to the number of days this call expired. */
  expire(
    projectId: ProjectId,
    beforeDay: Day,
    lease: ProjectLeaseToken,
  ): Promise<number>;
}

/** The part of the index the erasure worker (M4j) uses. */
export type ErasureSubjectIndex = Pick<SubjectIndex, "lookup" | "remove">;

export interface KV {
  /** Atomically add by and return the new safe integer; TTL applies on creation.
   * Existing values must match /^-?\d+$/ and fit a safe integer, otherwise InvalidCounterError. */
  increment(
    key: string,
    by: number,
    options?: { ttlSec?: number },
  ): Promise<number>;
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { ttlSec?: number }): Promise<void>;
  /**
   * Compare-and-swap: atomically write `value` only when the key's current value equals
   * `expected` (`null` matches an absent or TTL-expired key); resolves to whether it wrote. A
   * refusal is `false`, not an error, and writes nothing. Like `put`, the write replaces the value
   * and the expiry together (no `ttlSec` makes the key permanent). Required of every KV: an
   * implementation that cannot do it atomically does not exist, it does not approximate it.
   */
  putIf(
    key: string,
    expected: string | null,
    value: string,
    options?: { ttlSec?: number },
  ): Promise<boolean>;
  delete(key: string): Promise<void>;
}

export interface CronJob {
  name: string;
  schedule: string;
  role: FunctionRole;
}

export type CronHandler = (name: string, firedAt: Timestamp) => Promise<void>;

export interface Clock {
  now(): Timestamp;
}

export interface IdGen {
  next(): string;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}
/** Retrieves the value of an identifier held by an external secret store. */
export interface SecretSource {
  read(identifier: string): Promise<string>;
}
